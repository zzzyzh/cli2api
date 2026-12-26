/**
 * HTTP gateway: OpenAI Chat Completions / Responses and Anthropic Messages endpoints
 * on top of a single provider. Every endpoint renders the same provider event stream.
 */

import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { AGY_EFFORTS, type GatewayConfig } from "./config.js";
import {
  AnthropicMessagesRequestSchema,
  anthropicErrorResponse,
  anthropicRequestToChatRequest,
  anthropicStopReason,
  anthropicStreamContentBlockDelta,
  anthropicStreamContentBlockDeltaForToolUse,
  anthropicStreamContentBlockStart,
  anthropicStreamContentBlockStartForToolUse,
  anthropicStreamContentBlockStop,
  anthropicStreamMessageDelta,
  anthropicStreamMessageStart,
  anthropicStreamMessageStop,
  anthropicStreamPing,
  chatCompletionToAnthropicResponse,
} from "./lib/anthropic-compat.js";
import { log } from "./lib/log.js";
import {
  ChatCompletionRequestCompatSchema,
  ResponsesRequestSchema,
  ToolMarkerFilter,
  buildCliPrompt,
  compatChatRequestToChatRequest,
  responsesRequestToChatRequest,
  type ChatCompletionRequest,
} from "./lib/openai-compat.js";
import type { GatewayEvent, Provider, ProviderRequest, ToolCall, Usage } from "./providers/types.js";

export interface RequestRecord {
  endpoint: string;
  model: string;
  stream: boolean;
  ok: boolean;
  ms: number;
  usage: Usage | null;
  account: string | null;
  promptChars: number;
  outputChars: number;
  error?: string;
}

export interface GatewayHooks {
  onRequest?(record: RequestRecord): void;
}

/** Accumulated result of one provider run. */
interface RunState {
  text: string;
  reasoning: string;
  toolCalls: ToolCall[];
  usage: Usage | null;
  account: string | null;
}

function applyEvent(state: RunState, evt: GatewayEvent): void {
  if (evt.type === "text") state.text += evt.delta;
  else if (evt.type === "reasoning") state.reasoning += evt.delta;
  else if (evt.type === "tool_calls") state.toolCalls.push(...evt.calls);
  else if (evt.type === "usage") state.usage = evt.usage;
  else if (evt.type === "account") state.account = evt.label;
}

class Semaphore {
  private active = 0;
  private readonly waiters: (() => void)[] = [];
  constructor(private readonly max: number) {}

  snapshot(): { active: number; queued: number; limit: number } {
    return { active: this.active, queued: this.waiters.length, limit: this.max };
  }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active--;
  }
}

async function* parseToolMarkers(events: AsyncIterable<GatewayEvent>, allowInvokeXml: boolean): AsyncGenerator<GatewayEvent> {
  const filter = new ToolMarkerFilter(allowInvokeXml);
  for await (const evt of events) {
    if (evt.type !== "text") {
      yield evt;
      continue;
    }
    const out = filter.push(evt.delta);
    if (out) yield { type: "text", delta: out };
  }
  const { text, toolCalls } = filter.finish();
  if (text) yield { type: "text", delta: text };
  if (toolCalls) yield { type: "tool_calls", calls: toolCalls };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errorStatus(err: unknown): number {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === "number" && status >= 400 && status <= 599) return status;
  const m = /(?:API Error:\s*|failed:\s*|status\s*[=:]\s*)(\d{3})\b/.exec(errorMessage(err));
  const code = m ? Number(m[1]) : 0;
  return code >= 400 && code <= 599 ? code : 502;
}

function openaiError(message: string, status: number): Response {
  return new Response(JSON.stringify({ error: { message, type: "cli2api_error", param: null, code: null } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

export function advertisedModelId(provider: Provider): string {
  const base = provider.model ?? `${provider.id}-default`;
  if (!provider.effort || base.endsWith(`-${provider.effort}`)) return base;
  return `${base}-${provider.effort}`;
}

export function createApp(config: GatewayConfig, provider: Provider, hooks: GatewayHooks = {}): Hono {
  const app = new Hono();
  const semaphore = new Semaphore(Math.max(config.maxConcurrency, 1));
  const modelId = advertisedModelId(provider);
  const keepaliveMs = Math.max(config.keepaliveSeconds, 0) * 1000;

  if (config.corsOrigins.length) {
    app.use("/*", cors({ origin: config.corsOrigins, credentials: true }));
  }

  const authorized = (c: Context): boolean => {
    if (!config.token) return true;
    const bearer = c.req.header("authorization")?.replace(/^Bearer\s+/i, "").trim();
    return bearer === config.token || c.req.header("x-api-key")?.trim() === config.token;
  };

  // ─── Request preparation ────────────────────────────────────────────────────

  function toProviderRequest(c: Context, req: ChatCompletionRequest, signal: AbortSignal): ProviderRequest {
    const raw = req as Record<string, unknown>;
    const extra = (raw.model_extra as Record<string, unknown> | undefined) ?? {};
    const field = (key: string) => raw[key] ?? extra[key];
    const tools = Array.isArray(field("tools")) ? (field("tools") as unknown[]) : [];

    const reasoning = field("reasoning") as Record<string, unknown> | undefined;
    const clientEffort = [field("reasoning_effort"), reasoning?.effort].find((e) => typeof e === "string" && e) as string | undefined;
    const clientModel = (req.model ?? "").trim();
    const overrideModel = config.allowModelOverride && clientModel && clientModel !== modelId && clientModel !== "default";
    const sessionId = [c.req.header("session_id"), c.req.header("x-session-id"), field("prompt_cache_key")]
      .find((v) => typeof v === "string" && v) as string | undefined;

    return {
      messages: req.messages,
      prompt: provider.nativeTools ? "" : buildCliPrompt(req.messages, tools),
      tools,
      toolChoice: field("tool_choice"),
      parallelToolCalls: field("parallel_tool_calls"),
      model: overrideModel ? clientModel : provider.model,
      effort: config.allowModelOverride && clientEffort ? clientEffort : overrideModel ? null : provider.effort,
      sessionId: sessionId?.slice(0, 128) ?? null,
      signal,
    };
  }

  function promptChars(preq: ProviderRequest): number {
    return provider.nativeTools ? JSON.stringify(preq.messages).length : preq.prompt.length;
  }

  async function* runEvents(preq: ProviderRequest): AsyncGenerator<GatewayEvent> {
    await semaphore.acquire();
    try {
      const events = provider.run(preq);
      yield* provider.nativeTools || !preq.tools.length ? events : parseToolMarkers(events, provider.allowInvokeXml);
    } finally {
      semaphore.release();
    }
  }

  function finishRecord(endpoint: string, preq: ProviderRequest, stream: boolean, t0: number, state: RunState, err: unknown): void {
    const record: RequestRecord = {
      endpoint,
      model: preq.model ?? modelId,
      stream,
      ok: !err,
      ms: Date.now() - t0,
      usage: state.usage,
      account: state.account,
      promptChars: promptChars(preq),
      outputChars: state.text.length + state.reasoning.length,
      error: err ? errorMessage(err).slice(0, 300) : undefined,
    };
    const tokens = state.usage ? `in=${state.usage.prompt_tokens} out=${state.usage.completion_tokens}` : `chars=${record.outputChars}`;
    const account = state.account ? ` account=${state.account}` : "";
    const line = `${endpoint} model=${record.model}${account} stream=${stream} ${record.ms}ms ${tokens}`;
    if (err) log.error(`${line} error=${record.error}`);
    else log.info(line);
    try {
      hooks.onRequest?.(record);
    } catch {
      /* stats are best-effort */
    }
  }

  /** Run the provider to completion (non-streaming endpoints). */
  async function collect(endpoint: string, preq: ProviderRequest): Promise<RunState> {
    const t0 = Date.now();
    const state: RunState = { text: "", reasoning: "", toolCalls: [], usage: null, account: null };
    try {
      for await (const evt of runEvents(preq)) applyEvent(state, evt);
      finishRecord(endpoint, preq, false, t0, state, null);
      return state;
    } catch (err) {
      finishRecord(endpoint, preq, false, t0, state, err);
      throw err;
    }
  }

  /** Stream provider events as SSE, with keepalive pings while the CLI is busy. */
  function sse(opts: {
    endpoint: string;
    preq: ProviderRequest;
    abort: AbortController;
    start: () => string;
    render: (evt: GatewayEvent, state: RunState) => string;
    end: (state: RunState) => string;
    error: (message: string) => string;
    ping: string;
  }): Response {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let lastSent = Date.now();
        const send = (s: string) => {
          if (!s || closed) return;
          try {
            controller.enqueue(encoder.encode(s));
            lastSent = Date.now();
          } catch {
            closed = true;
          }
        };
        const timer = keepaliveMs > 0
          ? setInterval(() => Date.now() - lastSent >= keepaliveMs && send(opts.ping), Math.min(keepaliveMs, 1000))
          : null;

        const t0 = Date.now();
        const state: RunState = { text: "", reasoning: "", toolCalls: [], usage: null, account: null };
        let failure: unknown = null;
        try {
          send(opts.start());
          for await (const evt of runEvents(opts.preq)) {
            applyEvent(state, evt);
            send(opts.render(evt, state));
          }
          send(opts.end(state));
        } catch (err) {
          failure = err;
          if (!opts.abort.signal.aborted) send(opts.error(errorMessage(err)));
        } finally {
          if (timer) clearInterval(timer);
          finishRecord(opts.endpoint, opts.preq, true, t0, state, failure);
          if (!closed) {
            closed = true;
            try {
              controller.close();
            } catch {
              /* already closed */
            }
          }
        }
      },
      cancel() {
        opts.abort.abort();
      },
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  function requestAbort(c: Context): AbortController {
    const abort = new AbortController();
    const signal = c.req.raw.signal;
    if (signal) {
      if (signal.aborted) abort.abort();
      else signal.addEventListener("abort", () => abort.abort(), { once: true });
    }
    return abort;
  }

  function tooLarge(preq: ProviderRequest): string | null {
    const chars = promptChars(preq);
    return chars > config.maxPromptChars ? `Prompt too large (${chars} chars > ${config.maxPromptChars})` : null;
  }

  // ─── OpenAI Chat Completions ────────────────────────────────────────────────

  function chatCompletion(id: string, created: number, state: RunState): Record<string, unknown> {
    const message: Record<string, unknown> = { role: "assistant", content: state.text };
    if (state.reasoning) message.reasoning_content = state.reasoning;
    if (state.toolCalls.length) message.tool_calls = state.toolCalls;
    return {
      id,
      object: "chat.completion",
      created,
      model: modelId,
      choices: [{ index: 0, message, finish_reason: state.toolCalls.length ? "tool_calls" : "stop" }],
      ...(state.usage ? { usage: state.usage } : {}),
    };
  }

  async function handleChat(c: Context, endpoint: string, req: ChatCompletionRequest): Promise<Response> {
    const abort = requestAbort(c);
    const preq = toProviderRequest(c, req, abort.signal);
    const oversized = tooLarge(preq);
    if (oversized) return openaiError(oversized, 413);

    const id = `chatcmpl-${randomUUID().replace(/-/g, "")}`;
    const created = Math.floor(Date.now() / 1000);

    if (!req.stream) {
      try {
        return c.json(chatCompletion(id, created, await collect(endpoint, preq)));
      } catch (err) {
        return openaiError(errorMessage(err), errorStatus(err));
      }
    }

    const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: modelId, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;

    return sse({
      endpoint,
      preq,
      abort,
      ping: ": ping\n\n",
      start: () => chunk({ role: "assistant" }),
      render: (evt) => {
        if (evt.type === "text") return chunk({ content: evt.delta });
        if (evt.type === "reasoning") return chunk({ reasoning_content: evt.delta });
        return "";
      },
      end: (state) => {
        const tools = state.toolCalls.length
          ? chunk({ tool_calls: state.toolCalls.map((call, index) => ({ index, ...call })) })
          : "";
        const finish = chunk({}, state.toolCalls.length ? "tool_calls" : "stop", state.usage ? { usage: state.usage } : {});
        return `${tools}${finish}data: [DONE]\n\n`;
      },
      error: (message) =>
        `data: ${JSON.stringify({ error: { message, type: "upstream_error" } })}\n\ndata: [DONE]\n\n`,
    });
  }

  // ─── Routes ─────────────────────────────────────────────────────────────────

  app.get("/healthz", (c) => {
    const usage = semaphore.snapshot();
    return c.json({ ok: true, name: config.name, provider: provider.transport, model: modelId,
      active_requests: usage.active, queued_requests: usage.queued, max_concurrency: usage.limit });
  });

  const listModels = (c: Context) => {
    if (!authorized(c)) return openaiError("Invalid or missing API key", 401);
    return c.json({ object: "list", data: [{ id: modelId, object: "model", created: 0, owned_by: provider.id }] });
  };
  app.get("/v1/models", listModels);
  app.get("/models", listModels);

  // Agent deployments run a task inside the CLI's own tool loop. They don't
  // advertise model endpoints or accept tool definitions from a client.
  if (provider.id === "agy") {
    const taskSchema = z.object({
      task: z.string().refine((s) => !!s.trim(), "task is required"),
      model: z.string().optional(),
      reasoning_effort: z.string().optional(),
      session_id: z.string().trim().min(1).max(128).optional(),
      prompt_cache_key: z.string().trim().min(1).max(128).optional(),
      stream: z.boolean().default(false),
    }).strict();
    const endpoint = "/v1/tasks";
    const taskRoute = async (c: Context) => {
      if (!authorized(c)) return openaiError("Invalid or missing API key", 401);
      if (c.req.header("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return openaiError("Expected application/json", 415);
      }
      const parsed = taskSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return openaiError(parsed.error.message, 422);
      const { task, session_id, prompt_cache_key, ...request } = parsed.data;
      const keys = [c.req.header("session_id"), c.req.header("x-session-id"), session_id, prompt_cache_key]
        .filter((key): key is string => key !== undefined);
      // This identifies live, mutable agent state. Never truncate it or merge different keys.
      if (new Set(keys).size > 1 || keys.some((key) => !key.trim() || key.length > 128)) {
        return openaiError("Supply a single session id of 1 to 128 characters", 422);
      }
      const abort = requestAbort(c);
      const preq = toProviderRequest(c, { ...request, messages: [] }, abort.signal);
      preq.prompt = task;
      preq.sessionId = keys[0] ?? randomUUID();
      if (preq.effort && !AGY_EFFORTS.includes(preq.effort)) return openaiError("Invalid agy effort", 422);
      const oversized = tooLarge(preq);
      if (oversized) return openaiError(oversized, 413);
      const meta = { session_id: preq.sessionId, model: preq.model ?? modelId, effort: preq.effort };
      if (!request.stream) {
        try {
          const state = await collect(endpoint, preq);
          return c.json({ ...meta, status: "completed", response: state.text, usage: state.usage });
        } catch (err) {
          return openaiError(errorMessage(err), errorStatus(err));
        }
      }
      const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      return sse({
        endpoint, preq, abort, ping: ": ping\n\n",
        start: () => frame("start", meta),
        render: (evt) => {
          if (evt.type === "text") return frame("delta", { text: evt.delta });
          if (evt.type === "progress") return frame("progress", { tool: evt.tool, state: evt.state });
          return "";
        },
        end: (state) => frame("result", { ...meta, status: "completed", usage: state.usage }),
        error: (message) => frame("error", { message }),
      });
    };
    app.post(endpoint, taskRoute);
    app.post("/tasks", taskRoute);
    return app;
  }

  const chatRoute = async (c: Context) => {
    if (!authorized(c)) return openaiError("Invalid or missing API key", 401);
    const body = await c.req.json().catch(() => null);
    const parsed = ChatCompletionRequestCompatSchema.safeParse(body);
    if (!parsed.success) return openaiError(`Invalid request: ${parsed.error.message}`, 422);
    let req: ChatCompletionRequest;
    try {
      req = compatChatRequestToChatRequest(parsed.data);
    } catch (err) {
      return openaiError(errorMessage(err), 422);
    }
    return handleChat(c, "/v1/chat/completions", req);
  };
  app.post("/v1/chat/completions", chatRoute);
  app.post("/chat/completions", chatRoute);

  const responsesRoute = async (c: Context) => {
    if (!authorized(c)) return openaiError("Invalid or missing API key", 401);
    const body = await c.req.json().catch(() => null);
    const parsed = ResponsesRequestSchema.safeParse(body);
    if (!parsed.success) return openaiError(`Invalid request: ${parsed.error.message}`, 422);
    const req = responsesRequestToChatRequest(parsed.data);
    if (!req.messages.length) return openaiError("Missing input", 422);
    if (req.stream) return openaiError("Streaming is not supported on /v1/responses; use /v1/chat/completions", 400);

    const preq = toProviderRequest(c, req, requestAbort(c).signal);
    const oversized = tooLarge(preq);
    if (oversized) return openaiError(oversized, 413);
    try {
      const state = await collect("/v1/responses", preq);
      const output: Record<string, unknown>[] = [];
      if (state.text) {
        output.push({ id: `msg_${randomUUID().slice(0, 24)}`, type: "message", role: "assistant", content: [{ type: "output_text", text: state.text }] });
      }
      for (const call of state.toolCalls) {
        output.push({ type: "function_call", call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
      const usage = state.usage
        ? { input_tokens: state.usage.prompt_tokens, output_tokens: state.usage.completion_tokens, total_tokens: state.usage.total_tokens }
        : undefined;
      return c.json({
        id: `resp_${randomUUID().slice(0, 24)}`,
        object: "response",
        created: Math.floor(Date.now() / 1000),
        model: modelId,
        status: "completed",
        output,
        ...(usage ? { usage } : {}),
      });
    } catch (err) {
      return openaiError(errorMessage(err), errorStatus(err));
    }
  };
  app.post("/v1/responses", responsesRoute);
  app.post("/responses", responsesRoute);

  const messagesRoute = async (c: Context) => {
    if (!authorized(c)) return anthropicErrorResponse("Invalid or missing API key", 401);
    const body = await c.req.json().catch(() => null);
    const parsed = AnthropicMessagesRequestSchema.safeParse(body);
    if (!parsed.success) return anthropicErrorResponse(`Invalid request: ${parsed.error.message}`, 400);
    const req = anthropicRequestToChatRequest(parsed.data);
    const abort = requestAbort(c);
    const preq = toProviderRequest(c, req, abort.signal);
    const oversized = tooLarge(preq);
    if (oversized) return anthropicErrorResponse(oversized, 413);

    if (!req.stream) {
      try {
        const state = await collect("/v1/messages", preq);
        const chat = chatCompletion("", 0, state);
        return c.json(chatCompletionToAnthropicResponse(chat, parsed.data.model));
      } catch (err) {
        return anthropicErrorResponse(errorMessage(err), errorStatus(err));
      }
    }

    const messageId = `msg_${randomUUID().replace(/-/g, "").slice(0, 24)}`;
    let blockIndex = 0;
    let textOpen = false;
    const closeText = () => {
      if (!textOpen) return "";
      textOpen = false;
      return anthropicStreamContentBlockStop(blockIndex++);
    };
    return sse({
      endpoint: "/v1/messages",
      preq,
      abort,
      ping: anthropicStreamPing(),
      start: () => anthropicStreamMessageStart(messageId, parsed.data.model, 0) + anthropicStreamPing(),
      render: (evt) => {
        if (evt.type === "text") {
          const open = textOpen ? "" : ((textOpen = true), anthropicStreamContentBlockStart(blockIndex));
          return open + anthropicStreamContentBlockDelta(blockIndex, evt.delta);
        }
        if (evt.type === "tool_calls") {
          let out = closeText();
          for (const call of evt.calls) {
            out += anthropicStreamContentBlockStartForToolUse(blockIndex, call.id, call.function.name);
            out += anthropicStreamContentBlockDeltaForToolUse(blockIndex, call.function.arguments);
            out += anthropicStreamContentBlockStop(blockIndex++);
          }
          return out;
        }
        return "";
      },
      end: (state) => {
        const outputTokens = state.usage?.completion_tokens ?? estimateTokens(state.text.length);
        const stop = anthropicStopReason(state.toolCalls.length ? "tool_calls" : "stop");
        return closeText() + anthropicStreamMessageDelta(stop, outputTokens) + anthropicStreamMessageStop();
      },
      error: (message) =>
        `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "api_error", message } })}\n\n`,
    });
  };
  app.post("/v1/messages", messagesRoute);
  app.post("/messages", messagesRoute);

  return app;
}
