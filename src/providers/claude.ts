/**
 * Claude Code provider (`claude -p --output-format stream-json`), local or over SSH.
 * Built-in tools are disabled so the CLI behaves like a plain model endpoint.
 */

import type { GatewayConfig } from "../config.js";
import { accountEnv, AccountPool } from "../lib/accounts.js";
import { buildCommand } from "../lib/command.js";
import {
  TextAssembler,
  extractClaudeDelta,
  extractClaudeThinkingDelta,
  extractUsageFromResult,
  iterStreamJsonEvents,
  throwIfResultError,
} from "./stream-json-cli.js";
import type { GatewayEvent, Provider, ProviderRequest } from "./types.js";

export class ClaudeProvider implements Provider {
  readonly id = "claude" as const;
  readonly nativeTools = false;
  readonly allowInvokeXml = true;
  readonly transport: string;
  model: string | null;
  effort: string | null;
  private readonly pool: AccountPool;

  constructor(private readonly config: GatewayConfig) {
    this.pool = new AccountPool(config.accounts);
    this.model = config.model;
    this.effort = config.effort;
    this.transport = config.remote ? `claude @ ${config.remote.host}` : "claude";
  }

  async prepare(): Promise<void> {}

  async *run(req: ProviderRequest): AsyncGenerator<GatewayEvent> {
    const account = this.pool.pick(req.sessionId);
    if (account) yield { type: "account", label: account.label };
    const args = [
      "-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages",
      "--tools", "", "--no-session-persistence", "--disable-slash-commands",
    ];
    if (req.model) args.push("--model", req.model);
    if (req.effort) args.push("--effort", req.effort);
    args.push(...this.config.extraArgs);
    const spec = buildCommand(this.config, [this.config.bin, ...args]);

    const text = new TextAssembler();
    const thinking = new TextAssembler();
    for await (const evt of iterStreamJsonEvents({
      cmd: spec.argv,
      cwd: spec.cwd,
      env: accountEnv(this.id, account),
      stdinData: req.prompt,
      timeoutMs: this.config.timeoutSeconds * 1000,
      totalTimeoutMs: this.config.timeoutSeconds * 1000,
      signal: req.signal,
    })) {
      throwIfResultError(evt);
      const reasoning = extractClaudeThinkingDelta(evt, thinking);
      if (reasoning) yield { type: "reasoning", delta: reasoning };
      const delta = extractClaudeDelta(evt, text);
      if (delta) yield { type: "text", delta };
      if (evt.type === "result") {
        if (!text.text && typeof evt.result === "string" && evt.result) yield { type: "text", delta: evt.result };
        const usage = extractUsageFromResult(evt);
        if (usage) yield { type: "usage", usage };
      }
    }
  }
}
