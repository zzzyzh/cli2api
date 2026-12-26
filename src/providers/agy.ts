/**
 * Headless Antigravity agent. Each gateway session owns one CLI conversation.
 * Send only the new task, keeping stdin open for fast follow-ups. After idle
 * eviction, resume the same conversation with the ID issued by agy itself.
 */
import type { Writable } from "node:stream";
import { AGY_EFFORTS, type Account, type GatewayConfig } from "../config.js";
import { accountEnv, AccountPool } from "../lib/accounts.js";
import { buildCommand } from "../lib/command.js";
import { iterStreamJsonEvents } from "./stream-json-cli.js";
import type { GatewayEvent, Provider, ProviderRequest, Usage } from "./types.js";

const IDLE_MS = 5 * 60_000;
const MAX_SESSIONS = 1024;

interface Worker {
  events: ReturnType<typeof iterStreamJsonEvents>;
  abort: AbortController;
  input?: Writable;
  idle?: NodeJS.Timeout;
}

interface Session {
  account?: Account;
  conversation?: string;
  usage?: Counters;
  worker?: Worker;
}

interface Counters {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  thinking_tokens: number;
}

// agy 1.6 reports cumulative counters even after --conversation. Its input
// excludes cache reads, whereas the gateway includes them in prompt_tokens.
function turnUsage(now: Counters, before?: Counters): Usage {
  const diff = (key: keyof Counters) => Math.max(0, (now[key] ?? 0) - (before?.[key] ?? 0));
  const cached = diff("cache_read_tokens");
  const prompt = diff("input_tokens") + cached;
  const completion = diff("output_tokens");
  return {
    prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: diff("thinking_tokens") },
  };
}

function closeWorker(session: Session): void {
  const worker = session.worker;
  if (!worker) return;
  session.worker = undefined;
  clearTimeout(worker.idle);
  worker.input?.end();
  // Drain to EOF so the shared reader also releases its listeners and timers.
  void worker.events.next().catch(() => {}).finally(() => worker.events.return(undefined));
}

export class AgyProvider implements Provider {
  readonly id = "agy" as const;
  readonly nativeTools = false;
  readonly allowInvokeXml = false;
  readonly transport: string;
  readonly model: string | null;
  readonly effort: string | null;
  private readonly sessions = new Map<string, Session>();
  private readonly pool: AccountPool;
  private readonly busy = new Set<string>();

  constructor(private readonly config: GatewayConfig) {
    this.pool = new AccountPool(config.accounts);
    this.model = config.model;
    this.effort = config.effort;
    this.transport = config.remote ? `agy @ ${config.remote.host}` : "agy";
  }

  async prepare(): Promise<void> {
    if (this.effort && !AGY_EFFORTS.includes(this.effort)) {
      throw new Error(`agy: invalid effort "${this.effort}" (expected ${AGY_EFFORTS.join(", ")})`);
    }
  }

  private start(req: ProviderRequest, session: Session, line: string): Worker {
    const args = ["--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands"];
    if (req.model) args.push("--model", req.model);
    if (req.effort) args.push("--effort", req.effort);
    if (session.conversation) args.push("--conversation", session.conversation);
    if (session.account) args.push("--no-server");
    const spec = buildCommand(this.config, [this.config.bin, ...args, ...this.config.extraArgs]);
    const abort = new AbortController();
    const worker: Worker = {
      abort,
      events: iterStreamJsonEvents({
        cmd: spec.argv, cwd: spec.cwd, env: accountEnv(this.id, session.account),
        timeoutMs: this.config.timeoutSeconds * 1000, signal: abort.signal,
        stdinData(input) {
          worker.input = input;
          input.write(line);
        },
      }),
    };
    return worker;
  }

  // Only idle sessions live in the LRU. Busy ones cannot be evicted.
  private park(key: string, session: Session): void {
    const worker = session.worker!;
    worker.idle = setTimeout(() => closeWorker(session), IDLE_MS);
    worker.idle.unref();
    this.sessions.set(key, session);
    let warm = 0;
    for (const entry of this.sessions.values()) if (entry.worker) warm++;
    if (warm > this.config.maxConcurrency) {
      for (const entry of this.sessions.values()) {
        if (entry.worker) { closeWorker(entry); break; }
      }
    }
    if (this.sessions.size > MAX_SESSIONS) {
      const [oldest, entry] = this.sessions.entries().next().value!;
      closeWorker(entry);
      this.sessions.delete(oldest);
    }
  }

  async *run(req: ProviderRequest): AsyncGenerator<GatewayEvent> {
    req.signal.throwIfAborted();
    const key = JSON.stringify([req.sessionId, req.model, req.effort]);
    if (this.busy.has(key)) throw Object.assign(new Error("agy session already in use"), { status: 409 });
    this.busy.add(key);
    const session: Session = this.sessions.get(key) ?? { account: this.pool.pick() };
    this.sessions.delete(key);
    const line = JSON.stringify({ event: "user", message: { content: req.prompt } }) + "\n";
    let timedOut = false;
    const cancel = () => session.worker?.abort.abort();
    const timer = setTimeout(() => { timedOut = true; cancel(); }, this.config.timeoutSeconds * 1000);
    req.signal.addEventListener("abort", cancel, { once: true });
    let success = false;
    try {
      if (session.account) yield { type: "account", label: session.account.label };
      req.signal.throwIfAborted();
      if (session.worker?.input?.writable) {
        clearTimeout(session.worker.idle);
        session.worker.input.write(line);
      } else {
        closeWorker(session);
        session.worker = this.start(req, session, line);
      }

      let text = "";
      // A for-await break would close the generator and lose the warm process.
      while (true) {
        const { done, value: event } = await session.worker.events.next();
        if (done) throw new Error("agy exited before the terminal result");
        if (event.event === "step_update") {
          const step = event.step_update as Record<string, unknown>;
          if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta) {
            text += step.text_delta;
            yield { type: "text", delta: step.text_delta };
          } else if (step.step_type === "tool" && typeof step.tool_name === "string") {
            yield { type: "progress", tool: step.tool_name, state: String(step.state ?? "") };
          }
        } else if (event.event === "result") {
          const result = event.result as Record<string, unknown>;
          if (result?.status !== "SUCCESS") throw new Error(String(result?.error || `agy status: ${result?.status}`));
          const id = result.conversation_id;
          if (typeof id !== "string" || !id || (session.conversation && id !== session.conversation)) {
            throw new Error("agy did not return the expected conversation");
          }
          session.conversation = id;
          const response = result.response;
          if (!text && !response) throw new Error("agy returned an empty result");
          if (typeof response === "string" && response.startsWith(text) && response.length > text.length) {
            yield { type: "text", delta: response.slice(text.length) };
          }
          if (result.usage) {
            const counters = result.usage as Counters;
            yield { type: "usage", usage: turnUsage(counters, session.usage) };
            session.usage = counters;
          }
          success = true;
          return;
        }
      }
    } catch (err) {
      if (timedOut) throw new Error(`agy task timed out after ${this.config.timeoutSeconds}s`);
      throw err;
    } finally {
      clearTimeout(timer);
      req.signal.removeEventListener("abort", cancel);
      this.busy.delete(key);
      if (success && req.sessionId) this.park(key, session);
      else closeWorker(session);
    }
  }
}
