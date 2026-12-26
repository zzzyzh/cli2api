import type { ProviderId } from "../config.js";
import type { ChatMessage } from "../lib/openai-compat.js";

export interface Usage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  [key: string]: unknown;
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

/** Provider-neutral stream that both the OpenAI and Anthropic endpoints render. */
export type GatewayEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool_calls"; calls: ToolCall[] }
  | { type: "usage"; usage: Usage }
  /** Progress of tools run by an agent. Never a request for the client to execute a tool. */
  | { type: "progress"; tool: string; state: string }
  /** Which local alias served the request. */
  | { type: "account"; label: string };

export interface ProviderRequest {
  messages: ChatMessage[];
  /** Flattened prompt (tool instructions included) for providers without native tool calling. */
  prompt: string;
  tools: unknown[];
  toolChoice?: unknown;
  parallelToolCalls?: unknown;
  model: string | null;
  effort: string | null;
  sessionId: string | null;
  signal: AbortSignal;
}

export interface Provider {
  readonly id: ProviderId;
  /** Human-readable backend description for logs and records, e.g. `codex api`. */
  readonly transport: string;
  /** True when the backend returns tool calls itself (no prompt-based tool simulation needed). */
  readonly nativeTools: boolean;
  /** Claude sometimes answers with its native `<invoke>` XML instead of the marker format. */
  readonly allowInvokeXml: boolean;
  /** Resolve the default model / effort and warn about unknown values before serving. */
  prepare(): Promise<void>;
  /** Model actually sent to the CLI or backend (null = CLI default). */
  readonly model: string | null;
  readonly effort: string | null;
  run(req: ProviderRequest): AsyncIterable<GatewayEvent>;
}
