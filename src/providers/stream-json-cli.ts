/**
 * Spawns CLI subprocesses, yields the NDJSON events they print on stdout,
 * and extracts text / thinking / usage from Cursor Agent and Claude Code events.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Writable } from "node:stream";
import { normalizeMessageContent } from "../lib/openai-compat.js";
import type { Usage } from "./types.js";

const children = new Set<ChildProcess>();

/** Kill every CLI subprocess still running (used on gateway shutdown). */
export function killAllChildren(): void {
  for (const proc of children) proc.kill("SIGKILL");
}

/** Turns mixed partial/full-snapshot text streams into clean deltas. */
export class TextAssembler {
  text = "";
  private messageText = "";

  append(delta: string): string {
    if (delta) {
      this.text += delta;
      this.messageText += delta;
    }
    return delta;
  }

  resetMessage(): void {
    this.messageText = "";
  }

  /** Reconcile Claude's final snapshot for one assistant message with its partial deltas. */
  finishMessage(incoming: string): string {
    const snapshot = incoming ?? "";
    const delta = snapshot.startsWith(this.messageText) ? snapshot.slice(this.messageText.length) : snapshot;
    this.text += delta;
    this.messageText = "";
    return delta;
  }

  feed(incoming: string): string {
    const s = incoming ?? "";
    if (!s || s === this.text) return "";
    if (s.startsWith(this.text)) {
      const delta = s.slice(this.text.length);
      this.text = s;
      return delta;
    }
    this.text += s;
    return s;
  }
}

export interface IterStreamJsonEventsOptions {
  cmd: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Idle timeout: maximum wait for the next stdout line. */
  timeoutMs?: number;
  /** Wall-clock timeout for the whole subprocess. */
  totalTimeoutMs?: number;
  /** Stop after the first `result` event (for CLIs that don't exit on their own). */
  killOnResult?: boolean;
  /** One-shot input closes stdin. Interactive NDJSON sessions keep the pipe for subsequent turns. */
  stdinData?: string | ((input: Writable) => void) | null;
  /** Kills the subprocess when aborted (e.g. client disconnect). */
  signal?: AbortSignal;
}

function errorHint(evt: Record<string, unknown>): string | null {
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  const nested = (v: unknown) => (v && typeof v === "object" ? str((v as Record<string, unknown>).message) : null);
  if (evt.type === "result") return str(evt.result);
  if (evt.type === "error") return str(evt.message) ?? nested(evt.error);
  if (evt.type === "turn.failed") return nested(evt.error);
  return null;
}

export async function* iterStreamJsonEvents(
  opts: IterStreamJsonEventsOptions
): AsyncGenerator<Record<string, unknown>> {
  const { cmd, cwd, env, timeoutMs = 60_000, totalTimeoutMs, killOnResult = false, stdinData = null, signal } = opts;
  if (signal?.aborted) throw new Error("aborted");

  const proc = spawn(cmd[0], cmd.slice(1), {
    cwd,
    stdio: [stdinData != null ? "pipe" : "ignore", "pipe", "pipe"],
    env: { ...process.env, ...env },
  });
  children.add(proc);

  let exitInfo: { code: number | null; signal: NodeJS.Signals | null; error?: Error } | null = null;
  const exited = new Promise<void>((resolve) => {
    const done = (info: NonNullable<typeof exitInfo>) => {
      if (!exitInfo) exitInfo = info;
      children.delete(proc);
      resolve();
    };
    proc.once("close", (code, sig) => done({ code, signal: sig }));
    proc.once("error", (error) => done({ code: null, signal: null, error }));
  });

  if (stdinData != null && proc.stdin) {
    proc.stdin.on("error", () => {});
    if (typeof stdinData === "function") stdinData(proc.stdin);
    else proc.stdin.end(stdinData);
  }

  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk);
    stderrBytes += chunk.length;
    while (stderrBytes > 64_000 && stderrChunks.length > 1) stderrBytes -= stderrChunks.shift()!.length;
  });

  let killedReason: string | null = null;
  const kill = (reason: string) => {
    killedReason ??= reason;
    proc.kill("SIGKILL");
  };
  const totalTimer = totalTimeoutMs
    ? setTimeout(() => kill(`subprocess total timeout after ${totalTimeoutMs}ms`), totalTimeoutMs)
    : null;
  const onAbort = () => kill("aborted");
  signal?.addEventListener("abort", onAbort, { once: true });

  // Buffer every line as it arrives: one stdout chunk often carries several events.
  const rl = createInterface({ input: proc.stdout!, crlfDelay: Infinity });
  const lines: string[] = [];
  let stdoutClosed = false;
  let wake: (() => void) | null = null;
  rl.on("line", (line) => {
    lines.push(line);
    wake?.();
  });
  rl.on("close", () => {
    stdoutClosed = true;
    wake?.();
  });

  let lastHint: string | null = null;
  try {
    while (true) {
      if (lines.length === 0 && !stdoutClosed) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            wake = null;
            kill(`subprocess idle timeout after ${timeoutMs}ms`);
            resolve();
          }, timeoutMs);
          wake = () => {
            clearTimeout(timer);
            wake = null;
            resolve();
          };
        });
      }
      if (killedReason) throw new Error(killedReason);
      if (lines.length === 0) {
        if (stdoutClosed) break;
        continue;
      }

      const raw = lines.shift()!.trim();
      if (!raw) continue;
      let evt: unknown;
      try {
        evt = JSON.parse(raw);
      } catch {
        continue;
      }
      if (!evt || typeof evt !== "object" || Array.isArray(evt)) continue;
      const record = evt as Record<string, unknown>;
      lastHint = errorHint(record) ?? lastHint;
      yield record;
      if (killOnResult && record.type === "result") return;
    }

    await exited;
    if (killedReason) throw new Error(killedReason);
    const info = exitInfo!;
    if (info.error) throw new Error(`failed to start ${cmd[0]}: ${info.error.message}`);
    if (info.code !== 0) {
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      const status = info.code != null ? `exit code ${info.code}` : `signal ${info.signal ?? "unknown"}`;
      throw new Error(stderr || lastHint || `${cmd[0]} failed (${status})`);
    }
  } finally {
    if (totalTimer) clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onAbort);
    rl.close();
    if (!exitInfo) {
      proc.kill("SIGKILL");
      await exited;
    }
  }
}

// ─── Event extractors ────────────────────────────────────────────────────────

/** Result events with an error flag carry the failure message as `result`. */
export function throwIfResultError(evt: Record<string, unknown>): void {
  if (evt.type !== "result") return;
  const failed = evt.is_error === true || (typeof evt.subtype === "string" && evt.subtype !== "success");
  if (failed) throw new Error(typeof evt.result === "string" && evt.result ? evt.result : `CLI result: ${String(evt.subtype)}`);
}

export function extractCursorAgentDelta(evt: Record<string, unknown>, assembler: TextAssembler): string {
  if (evt.type !== "assistant") return "";
  const message = evt.message;
  if (!message || typeof message !== "object") return "";
  return assembler.feed(normalizeMessageContent((message as Record<string, unknown>).content));
}

export function extractCursorThinkingDelta(evt: Record<string, unknown>): string {
  if (evt.type !== "thinking" || evt.subtype !== "delta") return "";
  return typeof evt.text === "string" ? evt.text : "";
}

export function extractClaudeDelta(evt: Record<string, unknown>, assembler: TextAssembler): string {
  if (evt.type === "stream_event") {
    const event = evt.event as Record<string, unknown> | undefined;
    if (event?.type === "message_start") assembler.resetMessage();
    const delta = event?.delta as Record<string, unknown> | undefined;
    if (event?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
      return assembler.append(delta.text);
    }
  }
  if (evt.type !== "assistant") return "";
  const message = evt.message;
  if (!message || typeof message !== "object") return "";
  return assembler.finishMessage(normalizeMessageContent((message as Record<string, unknown>).content));
}

/** Only the thinking that Claude Code actually exposes in its stream. */
export function extractClaudeThinkingDelta(evt: Record<string, unknown>, assembler: TextAssembler): string {
  if (evt.type === "stream_event") {
    const event = evt.event as Record<string, unknown> | undefined;
    if (event?.type === "message_start") assembler.resetMessage();
    const delta = event?.delta as Record<string, unknown> | undefined;
    if (event?.type === "content_block_delta" && delta?.type === "thinking_delta" && typeof delta.thinking === "string") {
      return assembler.append(delta.thinking);
    }
  }
  if (evt.type !== "assistant") return "";
  const content = (evt.message as Record<string, unknown> | undefined)?.content;
  if (!Array.isArray(content)) return "";
  const thinking = content
    .filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null)
    .filter((block) => block.type === "thinking" && typeof block.thinking === "string")
    .map((block) => block.thinking as string)
    .join("");
  return assembler.finishMessage(thinking);
}

/** Usage from a `result` event; cached input tokens count toward the prompt. */
export function extractUsageFromResult(evt: Record<string, unknown>): Usage | null {
  if (evt.type !== "result") return null;
  const u = evt.usage;
  if (!u || typeof u !== "object") return null;
  const usage = u as Record<string, unknown>;
  const sum = (...keys: string[]) => keys.reduce((acc, k) => acc + (Math.floor(Number(usage[k])) || 0), 0);
  const input = sum(
    "input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens",
    "inputTokens", "cacheWriteTokens", "cacheReadTokens",
  );
  const output = sum("output_tokens", "outputTokens");
  if (!input && !output) return null;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

export const extractUsageFromClaudeResult = extractUsageFromResult;
