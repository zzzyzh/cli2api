/**
 * Cursor Agent provider (`cursor-agent -p --output-format stream-json`).
 */

import { spawnSync } from "node:child_process";
import type { GatewayConfig } from "../config.js";
import { accountEnv, AccountPool } from "../lib/accounts.js";
import { buildCommand } from "../lib/command.js";
import { log } from "../lib/log.js";
import {
  TextAssembler,
  extractCursorAgentDelta,
  extractCursorThinkingDelta,
  extractUsageFromResult,
  iterStreamJsonEvents,
  throwIfResultError,
} from "./stream-json-cli.js";
import type { GatewayEvent, Provider, ProviderRequest } from "./types.js";

/** Prompts longer than this go through stdin instead of argv (remote: one `sh -c` argument). */
const MAX_ARG_PROMPT = { local: 100 * 1024, remote: 32 * 1024 };

/** Cursor encodes reasoning effort in the model name, e.g. `gpt-5.6-sol` + `xhigh` → `gpt-5.6-sol-xhigh`. */
export function cursorModelName(model: string | null, effort: string | null): string {
  const m = model || "auto";
  if (!effort || m === "auto" || m.includes("[") || m.endsWith(`-${effort}`)) return m;
  return `${m}-${effort}`;
}

function listCursorModels(config: GatewayConfig): string[] | null {
  const spec = buildCommand(config, [config.bin, "--list-models"]);
  const env = { ...process.env, ...accountEnv("cursor", config.accounts[0]) };
  const out = spawnSync(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, encoding: "utf-8", timeout: 45_000 });
  if (out.status !== 0) return null;
  const models = (out.stdout ?? "")
    .split("\n")
    .map((line) => /^(\S+) - /.exec(line.trim())?.[1])
    .filter((m): m is string => Boolean(m));
  return models.length ? models : null;
}

export class CursorProvider implements Provider {
  readonly id = "cursor" as const;
  readonly nativeTools = false;
  readonly allowInvokeXml = false;
  readonly transport: string;
  model: string | null;
  effort: string | null;
  private readonly pool: AccountPool;

  constructor(private readonly config: GatewayConfig) {
    this.pool = new AccountPool(config.accounts);
    this.model = config.model ?? "auto";
    this.effort = config.effort;
    this.transport = config.remote ? `cursor-agent @ ${config.remote.host}` : "cursor-agent";
  }

  async prepare(): Promise<void> {
    if (this.effort && this.model === "auto") {
      log.warn("cursor: effort is ignored for `auto`; pass a model, e.g. `cli2api cursor gpt-5.6-sol xhigh`");
      this.effort = null;
    }
    const name = cursorModelName(this.model, this.effort);
    if (name === "auto" || name.includes("[")) return;
    const models = listCursorModels(this.config);
    if (models && !models.includes(name)) {
      const base = this.model ?? "";
      const similar = models.filter((m) => m.startsWith(base)).slice(0, 12);
      throw new Error(
        `Cursor model "${name}" is not in \`${this.config.bin} --list-models\`` +
          (similar.length ? `; similar: ${similar.join(", ")}` : "")
      );
    }
  }

  async *run(req: ProviderRequest): AsyncGenerator<GatewayEvent> {
    const account = this.pool.pick(req.sessionId);
    if (account) yield { type: "account", label: account.label };
    const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--force", "--trust", "--approve-mcps"];
    args.push("--model", cursorModelName(req.model, req.effort));
    args.push(...this.config.extraArgs);

    const limit = this.config.remote ? MAX_ARG_PROMPT.remote : MAX_ARG_PROMPT.local;
    const viaStdin = req.prompt.length >= limit;
    const spec = buildCommand(this.config, [this.config.bin, ...args, ...(viaStdin ? [] : [req.prompt])]);

    const assembler = new TextAssembler();
    for await (const evt of iterStreamJsonEvents({
      cmd: spec.argv,
      cwd: spec.cwd,
      env: accountEnv(this.id, account),
      stdinData: viaStdin ? req.prompt : null,
      timeoutMs: this.config.timeoutSeconds * 1000,
      totalTimeoutMs: this.config.timeoutSeconds * 1000,
      killOnResult: true,
      signal: req.signal,
    })) {
      throwIfResultError(evt);
      const thinking = extractCursorThinkingDelta(evt);
      if (thinking) yield { type: "reasoning", delta: thinking };
      const delta = extractCursorAgentDelta(evt, assembler);
      if (delta) yield { type: "text", delta };
      if (evt.type === "result") {
        if (!assembler.text && typeof evt.result === "string" && evt.result) yield { type: "text", delta: evt.result };
        const usage = extractUsageFromResult(evt);
        if (usage) yield { type: "usage", usage };
      }
    }
  }
}
