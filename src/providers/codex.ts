/**
 * Codex provider.
 *  - `api`:  ChatGPT Codex backend over HTTP (true streaming, native tool calls, multi-account).
 *  - `exec`: `codex exec --json` subprocess (also used for remote hosts over SSH).
 */

import { spawnSync } from "node:child_process";
import { codexHome, type Account, type GatewayConfig } from "../config.js";
import { accountEnv } from "../lib/accounts.js";
import { buildCommand } from "../lib/command.js";
import { log } from "../lib/log.js";
import {
  CodexHttpError,
  buildCodexPayload,
  codexHeaders,
  codexTokenState,
  deriveStableSessionId,
  getCodexCredentials,
  readCodexConfigDefaults,
  readCodexModels,
  stableAccountIndex,
  streamCodexResponses,
  toolCallFromItem,
  usageFromResponse,
  type CodexModelInfo,
} from "./codex-responses.js";
import { iterStreamJsonEvents } from "./stream-json-cli.js";
import type { GatewayEvent, Provider, ProviderRequest, ToolCall, Usage } from "./types.js";

const DEFAULT_INSTRUCTIONS = "You are a helpful assistant.";
const FALLBACK_CLIENT_VERSION = "0.171.0";

function codexCliVersion(bin: string): string | null {
  const out = spawnSync(bin, ["--version"], { encoding: "utf-8", timeout: 10_000 });
  return /(\d+\.\d+\.\d+)/.exec(out.stdout ?? "")?.[1] ?? null;
}

/**
 * Start with the session’s preferred account. A request falls through to the next account when the
 * current one fails with a quota / auth error before producing any output.
 */
async function* withAccountRotation(
  accounts: Account[],
  start: number,
  attempt: (account: Account) => AsyncIterable<GatewayEvent>,
  retryable: (err: unknown) => boolean
): AsyncGenerator<GatewayEvent> {
  for (let i = 0; i < accounts.length; i++) {
    const account = accounts[(start + i) % accounts.length];
    let started = false;
    try {
      for await (const evt of attempt(account)) {
        if (!started) {
          started = true;
          yield { type: "account", label: account.label };
        }
        yield evt;
      }
      if (!started) yield { type: "account", label: account.label };
      return;
    } catch (err) {
      if (started || i === accounts.length - 1 || !retryable(err)) throw err;
      log.warn(`codex account ${account.label} failed (${String(err).slice(0, 200)}); trying the next account`);
    }
  }
}

async function* mapResponsesEvents(events: AsyncIterable<Record<string, unknown>>): AsyncGenerator<GatewayEvent> {
  const calls: ToolCall[] = [];
  let usage: Usage | null = null;
  let sawText = false;
  let summaryParts = 0;
  for await (const evt of events) {
    switch (evt.type) {
      case "response.output_text.delta":
        if (typeof evt.delta === "string" && evt.delta) {
          sawText = true;
          yield { type: "text", delta: evt.delta };
        }
        break;
      case "response.reasoning_summary_part.added":
        if (summaryParts++ > 0) yield { type: "reasoning", delta: "\n\n" };
        break;
      case "response.reasoning_summary_text.delta":
        if (typeof evt.delta === "string" && evt.delta) yield { type: "reasoning", delta: evt.delta };
        break;
      case "response.output_item.done": {
        const call = toolCallFromItem((evt.item ?? {}) as Record<string, unknown>, calls.length);
        if (call) calls.push(call);
        break;
      }
      case "response.completed":
      case "response.incomplete": {
        const resp = (evt.response ?? {}) as Record<string, unknown>;
        usage = usageFromResponse(resp);
        const output = Array.isArray(resp.output) ? (resp.output as Record<string, unknown>[]) : [];
        if (!calls.length) {
          for (const item of output) {
            const call = toolCallFromItem(item, calls.length);
            if (call) calls.push(call);
          }
        }
        if (!sawText) {
          const text = output
            .filter((item) => item.type === "message" && Array.isArray(item.content))
            .flatMap((item) => item.content as Record<string, unknown>[])
            .filter((part) => part.type === "output_text" && typeof part.text === "string")
            .map((part) => part.text as string)
            .join("");
          if (text) yield { type: "text", delta: text };
        }
        break;
      }
      case "response.failed": {
        const error = ((evt.response as Record<string, unknown> | undefined)?.error ?? {}) as Record<string, unknown>;
        throw new Error(`codex response failed: ${String(error.message ?? JSON.stringify(error))}`);
      }
      case "error": {
        const error = (evt.error ?? {}) as Record<string, unknown>;
        throw new Error(`codex error: ${String(evt.message ?? error.message ?? JSON.stringify(evt))}`);
      }
    }
  }
  if (calls.length) yield { type: "tool_calls", calls };
  if (usage) yield { type: "usage", usage };
}

class CodexApiProvider implements Provider {
  readonly id = "codex" as const;
  readonly nativeTools = true;
  readonly allowInvokeXml = false;
  readonly transport: string;
  model: string | null;
  effort: string | null;
  private readonly accounts: Account[];
  private models: CodexModelInfo[] = [];
  private version = FALLBACK_CLIENT_VERSION;
  private useCodexInstructions = process.env.CLI2API_CODEX_INSTRUCTIONS === "codex";

  constructor(private readonly config: GatewayConfig) {
    this.model = config.model;
    this.effort = config.effort;
    this.accounts = config.accounts.length ? config.accounts : [{ label: "default", home: codexHome() }];
    this.transport = config.accounts.length ? `codex api [${config.accounts.map((a) => a.label).join(", ")}]` : "codex api";
  }

  async prepare(): Promise<void> {
    const home = this.accounts[0].home;
    const local = readCodexModels(home);
    const cache = local.models.length || !this.config.accounts.length ? local : readCodexModels(codexHome());
    this.models = cache.models;
    this.version = cache.clientVersion ?? codexCliVersion(this.config.bin) ?? FALLBACK_CLIENT_VERSION;

    const defaults = readCodexConfigDefaults(home);
    const fallback = this.config.accounts.length ? readCodexConfigDefaults(codexHome()) : defaults;
    this.model ??= defaults.model ?? fallback.model ?? this.models[0]?.slug ?? null;
    if (!this.model) throw new Error("No Codex model given and none set in ~/.codex/config.toml; run `cli2api codex <model>`");
    this.effort ??= defaults.effort ?? fallback.effort;

    const info = this.models.find((m) => m.slug === this.model);
    if (this.models.length && !info) {
      log.warn(`codex: "${this.model}" is not in ~/.codex/models_cache.json (known: ${this.models.map((m) => m.slug).join(", ")})`);
    }
    if (info && this.effort && info.efforts.length && !info.efforts.includes(this.effort)) {
      log.warn(`codex: ${this.model} supports effort ${info.efforts.join("/")}, got "${this.effort}"`);
    }
    for (const account of this.accounts) {
      if (codexTokenState(account.home) === "missing") {
        throw new Error(`Codex account ${account.label} is not logged in (no tokens in ${account.home}); run \`codex login\``);
      }
    }
  }

  private resolveSessionId(req: ProviderRequest): string {
    if (req.sessionId) return req.sessionId;
    const model = req.model ?? this.model ?? "";
    return deriveStableSessionId({
      model,
      effort: req.effort,
      instructions: this.instructions(model),
      messages: req.messages,
      tools: req.tools,
    });
  }

  run(req: ProviderRequest): AsyncIterable<GatewayEvent> {
    const sessionId = this.resolveSessionId(req);
    if (!this.config.accounts.length) return this.runAccount(this.accounts[0], req, sessionId);
    const start = stableAccountIndex(sessionId, this.accounts.length);
    return withAccountRotation(
      this.accounts,
      start,
      (account) => this.runAccount(account, req, sessionId),
      (err) => err instanceof CodexHttpError && ([401, 403, 429].includes(err.status) || err.status >= 500)
    );
  }

  private instructions(model: string): string {
    if (!this.useCodexInstructions) return DEFAULT_INSTRUCTIONS;
    return this.models.find((m) => m.slug === model)?.instructions ?? DEFAULT_INSTRUCTIONS;
  }

  private async *runAccount(account: Account, req: ProviderRequest, sessionId: string): AsyncGenerator<GatewayEvent> {
    const model = req.model ?? this.model!;
    let rejectedToken: string | undefined;
    while (true) {
      const creds = await getCodexCredentials(account.home, rejectedToken);
      const payload = buildCodexPayload({
        model,
        effort: req.effort,
        instructions: this.instructions(model),
        messages: req.messages,
        tools: req.tools,
        toolChoice: req.toolChoice,
        parallelToolCalls: req.parallelToolCalls,
        sessionId,
      });
      try {
        // HTTP errors are raised before the first event, so retrying here never duplicates output.
        yield* mapResponsesEvents(streamCodexResponses({
          creds,
          quotaHome: this.config.accounts.length ? account.home : undefined,
          headers: codexHeaders(creds, sessionId, this.version),
          payload,
          timeoutMs: this.config.timeoutSeconds * 1000,
          signal: req.signal,
        }));
        return;
      } catch (err) {
        if (!(err instanceof CodexHttpError)) throw err;
        if (err.status === 401 && !rejectedToken) {
          rejectedToken = creds.token;
          continue;
        }
        if (err.status === 400 && !this.useCodexInstructions && /instruction/i.test(err.body)) {
          this.useCodexInstructions = true;
          log.warn("codex: backend rejected custom instructions; switching to the Codex CLI instructions");
          continue;
        }
        throw err;
      }
    }
  }
}

class CodexExecProvider implements Provider {
  readonly id = "codex" as const;
  readonly nativeTools = false;
  readonly allowInvokeXml = false;
  readonly transport: string;
  model: string | null;
  effort: string | null;
  private next = 0;

  constructor(private readonly config: GatewayConfig) {
    this.model = config.model;
    this.effort = config.effort;
    const accounts = config.accounts.length ? ` [${config.accounts.map((a) => a.label).join(", ")}]` : "";
    this.transport = config.remote ? `codex exec @ ${config.remote.host}` : `codex exec${accounts}`;
  }

  async prepare(): Promise<void> {
    if (this.config.remote || this.model) return;
    const defaults = readCodexConfigDefaults(this.config.accounts[0]?.home ?? codexHome());
    this.model = defaults.model ?? readCodexConfigDefaults(codexHome()).model;
    this.effort ??= defaults.effort;
  }

  run(req: ProviderRequest): AsyncIterable<GatewayEvent> {
    const accounts = this.config.accounts;
    if (!accounts.length) return this.runOnce(req, null);
    return withAccountRotation(
      accounts,
      req.sessionId ? stableAccountIndex(req.sessionId, accounts.length) : this.next++ % accounts.length,
      (account) => this.runOnce(req, account),
      (err) => /usage limit|rate limit|\b(429|401|403)\b|unauthori[sz]ed|log ?in/i.test(String(err))
    );
  }

  private async *runOnce(req: ProviderRequest, account: Account | null): AsyncGenerator<GatewayEvent> {
    const args = [
      "exec", "--json", "--color", "never", "--ephemeral", "--skip-git-repo-check",
      "--sandbox", "read-only", "-c", 'approval_policy="never"',
    ];
    if (req.model) args.push("--model", req.model);
    if (req.effort) args.push("-c", `model_reasoning_effort="${req.effort}"`);
    if (account) args.push("-c", 'cli_auth_credentials_store="file"');
    args.push(...this.config.extraArgs, "-");
    const spec = buildCommand(this.config, [this.config.bin, ...args]);

    const emitted = new Map<string, string>();
    let lastTextItem: string | null = null;
    for await (const evt of iterStreamJsonEvents({
      cmd: spec.argv,
      cwd: spec.cwd,
      env: accountEnv(this.id, account ?? undefined),
      stdinData: req.prompt,
      timeoutMs: this.config.timeoutSeconds * 1000,
      totalTimeoutMs: this.config.timeoutSeconds * 1000,
      signal: req.signal,
    })) {
      if (evt.type === "item.started" || evt.type === "item.updated" || evt.type === "item.completed") {
        const item = (evt.item ?? {}) as Record<string, unknown>;
        if ((item.type !== "agent_message" && item.type !== "reasoning") || typeof item.text !== "string") continue;
        const id = String(item.id ?? "");
        const prev = emitted.get(id) ?? "";
        if (!item.text.startsWith(prev)) continue;
        let delta = item.text.slice(prev.length);
        emitted.set(id, item.text);
        if (!delta) continue;
        if (item.type === "reasoning") {
          yield { type: "reasoning", delta };
          continue;
        }
        if (lastTextItem !== null && lastTextItem !== id) delta = `\n\n${delta}`;
        lastTextItem = id;
        yield { type: "text", delta };
      } else if (evt.type === "turn.completed") {
        const u = (evt.usage ?? {}) as Record<string, unknown>;
        const input = Math.floor(Number(u.input_tokens) || 0);
        const output = Math.floor(Number(u.output_tokens) || 0);
        const usage: Usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
        if (u.cached_input_tokens) usage.prompt_tokens_details = { cached_tokens: Number(u.cached_input_tokens) || 0 };
        yield { type: "usage", usage };
      } else if (evt.type === "turn.failed") {
        const error = (evt.error ?? {}) as Record<string, unknown>;
        throw new Error(`codex turn failed: ${String(error.message ?? JSON.stringify(error))}`);
      }
    }
  }
}

export function createCodexProvider(config: GatewayConfig): Provider {
  return config.codexTransport === "exec" || config.remote ? new CodexExecProvider(config) : new CodexApiProvider(config);
}
