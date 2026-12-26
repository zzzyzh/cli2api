/**
 * Deployment records in `<repo>/deployments/` (git-ignored): one JSON file per gateway with
 * connection details and usage counters, plus the self-refreshing `index.html` dashboard.
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { REPO_ROOT, expandHome } from "./config.js";
import { renderDashboard } from "./dashboard.js";
import { listAccounts } from "./lib/accounts.js";
import { log } from "./lib/log.js";
import type { RequestRecord } from "./server.js";

export interface UsageTotals {
  requests: number;
  errors: number;
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens: number;
  /** Requests whose token counts were estimated from characters (CLI reported no usage). */
  estimated_requests: number;
}

export interface RecentRequest {
  at: string;
  endpoint: string;
  model: string;
  account: string | null;
  stream: boolean;
  ok: boolean;
  ms: number;
  prompt_tokens: number;
  completion_tokens: number;
  estimated: boolean;
  error?: string;
}

export interface DeploymentRecord {
  name: string;
  status: "running" | "stopped";
  provider: string;
  transport: string;
  model_id: string;
  model: string | null;
  effort: string | null;
  accounts: string[];
  remote: string | null;
  base_url: string;
  anthropic_base_url: string;
  api_key: string | null;
  host: string;
  port: number;
  pid: number;
  workspace: string;
  log_file: string | null;
  command: string;
  started_at: string;
  stopped_at: string | null;
  updated_at: string;
  usage: UsageTotals & { by_account: Record<string, UsageTotals>; last_request_at: string | null };
  recent: RecentRequest[];
}

const RECENT_LIMIT = 30;

export function deploymentsDir(): string {
  const raw = process.env.CLI2API_HOME?.trim();
  return raw ? resolve(expandHome(raw)) : join(REPO_ROOT, "deployments");
}

export function logsDir(): string {
  return join(deploymentsDir(), "logs");
}

export function dashboardPath(): string {
  return join(deploymentsDir(), "index.html");
}

function recordPath(name: string): string {
  return join(deploymentsDir(), `${name}.json`);
}

function atomicWrite(path: string, content: string): void {
  mkdirSync(deploymentsDir(), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, content, { encoding: "utf-8", mode: 0o600 });
  renameSync(tmp, path);
}

export function emptyTotals(): UsageTotals {
  return { requests: 0, errors: 0, prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, estimated_requests: 0 };
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function writeRecord(record: DeploymentRecord): void {
  atomicWrite(recordPath(record.name), JSON.stringify(record, null, 2) + "\n");
}

export function readRecord(name: string): DeploymentRecord | null {
  try {
    return JSON.parse(readFileSync(recordPath(name), "utf-8")) as DeploymentRecord;
  } catch {
    return null;
  }
}

/** All records, newest first. Running records whose process is gone are marked stopped. */
export function listRecords(): DeploymentRecord[] {
  let files: string[] = [];
  try {
    files = readdirSync(deploymentsDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
  const records: DeploymentRecord[] = [];
  for (const file of files) {
    const record = readRecord(file.slice(0, -5));
    if (!record?.name) continue;
    if (record.status === "running" && !isAlive(record.pid)) {
      record.status = "stopped";
      record.stopped_at = record.updated_at;
      writeRecord(record);
    }
    records.push(record);
  }
  return records.sort((a, b) => b.started_at.localeCompare(a.started_at));
}

export function removeRecord(name: string): void {
  rmSync(recordPath(name), { force: true });
  rmSync(join(logsDir(), `${name}.log`), { force: true });
}

export function writeDashboard(): string {
  const path = dashboardPath();
  try {
    atomicWrite(path, renderDashboard(listRecords(), listAccounts()));
  } catch (err) {
    log.warn(`could not write dashboard: ${String(err)}`);
  }
  return path;
}

function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePort) => {
    const srv = createServer();
    srv.once("error", () => resolvePort(false));
    srv.listen(port, host, () => srv.close(() => resolvePort(true)));
  });
}

export async function findFreePort(host: string, start = 8000): Promise<number> {
  const taken = new Set(listRecords().filter((r) => r.status === "running").map((r) => r.port));
  for (let port = start; port < start + 500; port++) {
    if (!taken.has(port) && (await portFree(host, port))) return port;
  }
  throw new Error(`No free port found from ${start}`);
}

function addTotals(t: UsageTotals, ok: boolean, prompt: number, completion: number, cached: number, estimated: boolean): void {
  t.requests++;
  if (!ok) t.errors++;
  t.prompt_tokens += prompt;
  t.completion_tokens += completion;
  t.cached_tokens += cached;
  if (estimated) t.estimated_requests++;
}

/** Keeps one deployment's record up to date while its gateway runs. */
export class DeploymentTracker {
  private timer: NodeJS.Timeout | null = null;

  constructor(readonly record: DeploymentRecord) {}

  start(): void {
    this.flush();
  }

  onRequest(r: RequestRecord): void {
    const estimated = !r.usage;
    const prompt = r.usage?.prompt_tokens ?? Math.ceil(r.promptChars / 4);
    const completion = r.usage?.completion_tokens ?? Math.ceil(r.outputChars / 4);
    const details = r.usage?.prompt_tokens_details as Record<string, unknown> | undefined;
    const cached = Math.floor(Number(details?.cached_tokens) || 0);
    const usage = this.record.usage;
    addTotals(usage, r.ok, prompt, completion, cached, estimated);
    if (r.account) {
      if (!Object.hasOwn(usage.by_account, r.account)) usage.by_account[r.account] = emptyTotals();
      addTotals(usage.by_account[r.account], r.ok, prompt, completion, cached, estimated);
    }
    const at = new Date().toISOString();
    usage.last_request_at = at;
    this.record.recent.unshift({
      at,
      endpoint: r.endpoint,
      model: r.model,
      account: r.account,
      stream: r.stream,
      ok: r.ok,
      ms: r.ms,
      prompt_tokens: prompt,
      completion_tokens: completion,
      estimated,
      ...(r.error ? { error: r.error } : {}),
    });
    this.record.recent.length = Math.min(this.record.recent.length, RECENT_LIMIT);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.flush();
    }, 1000);
  }

  flush(): void {
    this.record.updated_at = new Date().toISOString();
    try {
      writeRecord(this.record);
    } catch (err) {
      log.warn(`could not write deployment record: ${String(err)}`);
    }
    writeDashboard();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.record.status = "stopped";
    this.record.stopped_at = new Date().toISOString();
    this.flush();
  }
}
