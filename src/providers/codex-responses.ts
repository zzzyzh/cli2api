/**
 * Client for the ChatGPT Codex backend (`/responses`), authenticated with the
 * Codex CLI login stored in ~/.codex/auth.json.
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { arch, release, type } from "node:os";
import { join } from "node:path";
import { fetch } from "undici";
import { normalizeMessageContent, type ChatMessage } from "../lib/openai-compat.js";
import { httpDispatcher } from "../lib/proxy.js";
import type { ToolCall, Usage } from "./types.js";

const OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const CHATGPT_CODEX_BASE_URL = "https://chatgpt.com/backend-api/codex";
const OPENAI_API_BASE_URL = "https://api.openai.com/v1";

// ─── Auth ────────────────────────────────────────────────────────────────────

export interface CodexAuth {
  apiKey: string | null;
  accessToken: string | null;
  refreshToken: string | null;
  accountId: string | null;
}

function authPath(home: string): string {
  return join(home, "auth.json");
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const data = JSON.parse(readFileSync(path, "utf-8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function loadCodexAuth(home: string): CodexAuth {
  const raw = readJson(authPath(home)) ?? {};
  const tokens = (raw.tokens as Record<string, unknown> | undefined) ?? {};
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
  return {
    apiKey: str(raw.OPENAI_API_KEY),
    accessToken: str(tokens.access_token),
    refreshToken: str(tokens.refresh_token),
    accountId: str(tokens.account_id),
  };
}

function jwtClaims(token: string): Record<string, unknown> | null {
  try {
    return JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf-8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function tokenExpired(token: string, skewSeconds = 120): boolean {
  const exp = jwtClaims(token)?.exp;
  return typeof exp === "number" && exp - skewSeconds < Date.now() / 1000;
}

export function codexTokenState(home: string): "ok" | "expired" | "missing" {
  const auth = loadCodexAuth(home);
  if (auth.accessToken) return tokenExpired(auth.accessToken, 60) ? "expired" : "ok";
  return auth.apiKey ? "ok" : "missing";
}

// Only persist numerical usage metadata from actual API calls to named profiles.
function saveCodexQuota(home: string, headers: { get(key: string): string | null }): void {
  const windows = ["primary", "secondary"].flatMap(name => {
    const get = (field: string) => Number(headers.get(`x-codex-${name}-${field}`) ?? NaN);
    const used = get("used-percent");
    if (!Number.isFinite(used)) return [];
    return [{ used, minutes: get("window-minutes"), reset: get("reset-at") }];
  });
  if (!windows.length) return;
  try {
    const tmp = join(home, `quota.${randomUUID()}.tmp`);
    writeFileSync(tmp, JSON.stringify({ windows, at: Date.now() }), { flag: "wx", mode: 0o600 });
    renameSync(tmp, join(home, "quota.json"));
  } catch {
    // A failed statistics write must not interrupt the response.
  }
}

export function readCodexQuota(home: string): string | undefined {
  const data = readJson(join(home, "quota.json"));
  if (!Array.isArray(data?.windows) || typeof data.at !== "number") return;
  const parts = data.windows.filter(w => Number.isFinite(w?.used)).map(w => {
    const label = w.minutes === 10080 ? "7d" : w.minutes === 300 ? "5h" :
      Number.isFinite(w.minutes) ? w.minutes + "m" : "window";
    return label + " " + (w.reset && w.reset * 1000 <= Date.now() ? "stale" : w.used + "%");
  });
  if (parts.length) return parts.join(" / ") + " · " + new Date(data.at).toLocaleString();
}

async function refreshCodexAuth(home: string, auth: CodexAuth): Promise<CodexAuth> {
  if (!auth.refreshToken) return auth;
  const resp = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: new URLSearchParams({
      client_id: OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: auth.refreshToken,
      scope: "openid profile email",
    }),
    signal: AbortSignal.timeout(30_000),
    dispatcher: httpDispatcher(),
  });
  if (!resp.ok) {
    await resp.body?.cancel();
    throw new CodexHttpError(resp.status === 400 ? 401 : resp.status, "Codex token refresh failed");
  }
  const data = (await resp.json()) as Record<string, unknown>;
  const access = typeof data.access_token === "string" ? data.access_token : null;
  if (!access) return auth;
  const refresh = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : auth.refreshToken;

  // Write back so the Codex CLI keeps working with the rotated refresh token.
  const raw = readJson(authPath(home)) ?? {};
  const tokens: Record<string, unknown> = {
    ...((raw.tokens as Record<string, unknown> | undefined) ?? {}),
    access_token: access,
    refresh_token: refresh,
  };
  if (typeof data.id_token === "string") tokens.id_token = data.id_token;
  raw.tokens = tokens;
  raw.last_refresh = new Date().toISOString();
  const tmp = join(home, `auth.${randomUUID()}.tmp`);
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, authPath(home));
  return { ...auth, accessToken: access, refreshToken: refresh };
}

export interface CodexCredentials {
  baseUrl: string;
  token: string;
  accountId: string | null;
}

// Concurrent requests for one account share a refresh. Other accounts proceed independently.
const refreshing = new Map<string, Promise<CodexAuth>>();

export async function getCodexCredentials(home: string, rejectedToken?: string): Promise<CodexCredentials> {
  let auth = loadCodexAuth(home);
  if (auth.accessToken && (auth.accessToken === rejectedToken || tokenExpired(auth.accessToken))) {
    if (!auth.refreshToken) throw new CodexHttpError(401, "Codex login expired");
    let pending = refreshing.get(home);
    if (!pending) {
      pending = refreshCodexAuth(home, auth).finally(() => refreshing.delete(home));
      refreshing.set(home, pending);
    }
    auth = await pending;
  }
  if (auth.accessToken) return { baseUrl: CHATGPT_CODEX_BASE_URL, token: auth.accessToken, accountId: auth.accountId };
  if (auth.apiKey) return { baseUrl: OPENAI_API_BASE_URL, token: auth.apiKey, accountId: null };
  throw new Error(`Codex is not logged in (no tokens in ${authPath(home)}); run \`codex login\``);
}

// ─── Local Codex CLI metadata ────────────────────────────────────────────────

export interface CodexModelInfo {
  slug: string;
  defaultEffort: string | null;
  efforts: string[];
  instructions: string | null;
}

export function readCodexModels(home: string): { clientVersion: string | null; models: CodexModelInfo[] } {
  const raw = readJson(join(home, "models_cache.json"));
  const models = Array.isArray(raw?.models) ? (raw!.models as Record<string, unknown>[]) : [];
  return {
    clientVersion: typeof raw?.client_version === "string" ? raw.client_version : null,
    models: models
      .filter((m) => typeof m.slug === "string")
      .map((m) => ({
        slug: m.slug as string,
        defaultEffort: typeof m.default_reasoning_level === "string" ? m.default_reasoning_level : null,
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? (m.supported_reasoning_levels as Record<string, unknown>[])
              .map((l) => l.effort)
              .filter((e): e is string => typeof e === "string")
          : [],
        instructions:
          typeof (m.model_messages as Record<string, unknown> | undefined)?.instructions_template === "string"
            ? ((m.model_messages as Record<string, unknown>).instructions_template as string)
            : null,
      })),
  };
}

/** Top-level `model` / `model_reasoning_effort` from ~/.codex/config.toml. */
export function readCodexConfigDefaults(home: string): { model: string | null; effort: string | null } {
  let text = "";
  try {
    text = readFileSync(join(home, "config.toml"), "utf-8");
  } catch {
    return { model: null, effort: null };
  }
  const top = text.split(/^\s*\[/m)[0];
  const get = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`, "m").exec(top)?.[1] || null;
  return { model: get("model"), effort: get("model_reasoning_effort") };
}

// ─── Request payload ─────────────────────────────────────────────────────────

function contentParts(content: unknown): Record<string, unknown>[] {
  if (content == null) return [];
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) {
    return content.filter((p): p is Record<string, unknown> => typeof p === "object" && p !== null);
  }
  if (typeof content === "object") return [content as Record<string, unknown>];
  return [{ type: "text", text: String(content) }];
}

function imageUrl(part: Record<string, unknown>): string | null {
  const image = part.image_url;
  if (typeof image === "string") return image;
  if (image && typeof image === "object" && typeof (image as Record<string, unknown>).url === "string") {
    return (image as Record<string, unknown>).url as string;
  }
  return null;
}

function messageField(message: ChatMessage, key: string): unknown {
  const raw = message as Record<string, unknown>;
  return raw[key] ?? (raw.model_extra as Record<string, unknown> | undefined)?.[key];
}

function stringifyArgs(args: unknown): string {
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args ?? {});
  } catch {
    return "{}";
  }
}

export function messagesToCodexInput(messages: ChatMessage[]): Record<string, unknown>[] {
  const input: Record<string, unknown>[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      const callId = messageField(message, "tool_call_id") ?? messageField(message, "call_id");
      if (typeof callId === "string" && callId) {
        input.push({ type: "function_call_output", call_id: callId, output: normalizeMessageContent(message.content) });
        continue;
      }
    }

    const role = message.role === "system" || message.role === "developer"
      ? "developer"
      : message.role === "assistant" ? "assistant" : "user";
    const content: Record<string, unknown>[] = [];
    for (const part of contentParts(message.content)) {
      if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
        content.push({ type: role === "assistant" ? "output_text" : "input_text", text: part.text });
      } else if ((part.type === "image_url" || part.type === "input_image") && role === "user") {
        const url = imageUrl(part);
        if (url) content.push({ type: "input_image", image_url: url });
      }
    }
    if (content.length) input.push({ type: "message", role, content });

    if (role === "assistant") {
      const toolCalls = messageField(message, "tool_calls");
      if (Array.isArray(toolCalls)) {
        toolCalls.forEach((call: Record<string, unknown>, idx) => {
          const fn = (call.function as Record<string, unknown> | undefined) ?? {};
          const name = fn.name ?? call.name;
          if (typeof name !== "string" || !name) return;
          input.push({
            type: "function_call",
            call_id: call.id ?? call.call_id ?? `call_${idx + 1}`,
            name,
            arguments: stringifyArgs(fn.arguments ?? call.arguments),
          });
        });
      }
    }
  }
  return input;
}

function convertTool(tool: unknown): Record<string, unknown> | null {
  if (!tool || typeof tool !== "object") return null;
  const t = tool as Record<string, unknown>;
  const fn = t.function as Record<string, unknown> | undefined;
  if (t.type !== "function" || !fn) return t;
  const out: Record<string, unknown> = { type: "function", name: fn.name };
  if (typeof fn.description === "string") out.description = fn.description;
  out.parameters = fn.parameters && typeof fn.parameters === "object" ? fn.parameters : { type: "object", properties: {} };
  if (typeof fn.strict === "boolean") out.strict = fn.strict;
  return out;
}

function convertToolChoice(choice: unknown): unknown {
  if (choice && typeof choice === "object") {
    const fn = (choice as Record<string, unknown>).function as Record<string, unknown> | undefined;
    if (typeof fn?.name === "string") return { type: "function", name: fn.name };
  }
  return typeof choice === "string" ? choice : "auto";
}

function stablePartFingerprint(part: Record<string, unknown>): unknown {
  if ((part.type === "text" || part.type === "input_text" || part.type === "output_text") && typeof part.text === "string") {
    return { t: "text", v: part.text };
  }
  if (part.type === "image_url" || part.type === "input_image") {
    const url = imageUrl(part);
    if (url) {
      return { t: "img", sha256: createHash("sha256").update(url).digest("hex") };
    }
  }
  return part;
}

/**
 * Derive a deterministic RFC 4122 UUIDv5 prompt-cache session key from the
 * conversation-invariant prefix (model, effort, instructions, system/developer
 * messages, first user message, and tool names) whenever the caller does not
 * provide an explicit `session_id` / `prompt_cache_key`.
 *
 * This preserves OpenAI Codex server-side KV prompt-cache hits across multi-turn
 * `/v1/chat/completions` trajectories instead of generating a fresh random UUID
 * on every turn.
 */
export function deriveStableSessionId(opts: {
  model: string;
  effort?: string | null;
  instructions?: string;
  messages: ChatMessage[];
  tools?: unknown[];
}): string {
  const sysParts: unknown[] = [];
  let firstUser: unknown = null;
  for (const msg of opts.messages) {
    if (msg.role === "system" || msg.role === "developer") {
      sysParts.push(contentParts(msg.content).map(stablePartFingerprint));
    } else if (msg.role === "user" && firstUser === null) {
      firstUser = contentParts(msg.content).map(stablePartFingerprint);
    }
  }
  if (!sysParts.length && firstUser === null) return randomUUID();

  const toolNames = (opts.tools ?? []).map((tool) => {
    if (!tool || typeof tool !== "object") return "";
    const t = tool as Record<string, unknown>;
    const fn = t.function as Record<string, unknown> | undefined;
    return String(fn?.name ?? t.name ?? "");
  });

  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        model: opts.model,
        effort: opts.effort ?? "",
        instructions: opts.instructions ?? "",
        system: sysParts,
        first_user: firstUser,
        tools: toolNames,
      })
    )
    .digest();

  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // RFC 4122 version 5
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant 1
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic starting account index for sticky per-session account affinity
 * in multi-account Codex pools (still fails over via `withAccountRotation` on
 * 401/403/429/5xx).
 */
export function stableAccountIndex(sessionId: string, accountCount: number): number {
  if (accountCount <= 1) return 0;
  return createHash("sha256").update(sessionId).digest().readUInt32BE(0) % accountCount;
}

export function buildCodexPayload(opts: {
  model: string;
  effort: string | null;
  instructions: string;
  messages: ChatMessage[];
  tools: unknown[];
  toolChoice?: unknown;
  parallelToolCalls?: unknown;
  sessionId: string;
}): Record<string, unknown> {
  return {
    model: opts.model,
    instructions: opts.instructions,
    input: messagesToCodexInput(opts.messages),
    tools: opts.tools.map(convertTool).filter(Boolean),
    tool_choice: opts.tools.length ? convertToolChoice(opts.toolChoice) : "auto",
    parallel_tool_calls: typeof opts.parallelToolCalls === "boolean" ? opts.parallelToolCalls : false,
    reasoning: opts.effort ? { effort: opts.effort, summary: "auto" } : { summary: "auto" },
    store: false,
    stream: true,
    include: ["reasoning.encrypted_content"],
    prompt_cache_key: opts.sessionId,
  };
}

// ─── Streaming ───────────────────────────────────────────────────────────────

export class CodexHttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`codex responses failed: ${status}${body ? `: ${body.slice(0, 1000)}` : ""}`);
  }
}

export function codexHeaders(creds: CodexCredentials, sessionId: string, version: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Authorization: `Bearer ${creds.token}`,
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    version,
    session_id: sessionId,
    "User-Agent": `codex_cli_rs/${version} (${type()} ${release()}; ${arch()}) cli2api`,
  };
  if (creds.accountId) headers["chatgpt-account-id"] = creds.accountId;
  return headers;
}

export async function* streamCodexResponses(opts: {
  creds: CodexCredentials;
  quotaHome?: string;
  headers: Record<string, string>;
  payload: Record<string, unknown>;
  timeoutMs: number;
  signal: AbortSignal;
}): AsyncGenerator<Record<string, unknown>> {
  const resp = await fetch(`${opts.creds.baseUrl}/responses`, {
    method: "POST",
    headers: opts.headers,
    body: JSON.stringify(opts.payload),
    signal: AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs)]),
    dispatcher: httpDispatcher(),
  });
  if (opts.quotaHome) saveCodexQuota(opts.quotaHome, resp.headers);
  if (resp.status !== 200 || !resp.body) {
    throw new CodexHttpError(resp.status, (await resp.text().catch(() => "")).trim());
  }

  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of resp.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const obj = JSON.parse(data) as unknown;
        if (obj && typeof obj === "object") yield obj as Record<string, unknown>;
      } catch {
        /* ignore malformed SSE data */
      }
    }
  }
}

export function toolCallFromItem(item: Record<string, unknown>, index: number): ToolCall | null {
  if (item.type !== "function_call" || typeof item.name !== "string") return null;
  const id = typeof item.call_id === "string" && item.call_id ? item.call_id : `call_${index + 1}`;
  return { id, type: "function", function: { name: item.name, arguments: stringifyArgs(item.arguments) } };
}

export function usageFromResponse(resp: Record<string, unknown>): Usage | null {
  const u = resp.usage as Record<string, unknown> | undefined;
  if (!u || typeof u !== "object") return null;
  const input = Math.floor(Number(u.input_tokens) || 0);
  const output = Math.floor(Number(u.output_tokens) || 0);
  const usage: Usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  if (u.input_tokens_details && typeof u.input_tokens_details === "object") usage.prompt_tokens_details = u.input_tokens_details;
  if (u.output_tokens_details && typeof u.output_tokens_details === "object") usage.completion_tokens_details = u.output_tokens_details;
  return usage;
}
