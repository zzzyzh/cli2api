#!/usr/bin/env node
/**
 * cli2api — model APIs and Antigravity agent tasks.
 *
 *   cli2api <codex|cursor|claude|agy> [model] [effort] [options]
 *   cli2api ls | stop <name> | rm <name> | dashboard | accounts | doctor
 */

import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serve } from "@hono/node-server";
import { Command, Option } from "commander";
import {
  AGY_EFFORTS,
  EFFORTS,
  PROVIDERS,
  REPO_ROOT,
  defaultBin,
  defaultWorkspace,
  envCsv,
  envInt,
  envStr,
  loadDotenv,
  parseShellArgs,
  type GatewayConfig,
  type ProviderId,
  type RemoteSpec,
} from "./config.js";
import {
  DeploymentTracker,
  dashboardPath,
  deploymentsDir,
  emptyTotals,
  findFreePort,
  isAlive,
  listRecords,
  logsDir,
  readRecord,
  removeRecord,
  writeDashboard,
  type DeploymentRecord,
} from "./deployments.js";
import { runDoctor } from "./doctor.js";
import {
  ACCOUNTS_DIR, addAccount, findAccount, listAccounts, loginAccount, removeAccount, renameAccount, resolveAccounts,
} from "./lib/accounts.js";
import { log } from "./lib/log.js";
import { createProvider } from "./providers/index.js";
import { killAllChildren } from "./providers/stream-json-cli.js";
import { advertisedModelId, createApp } from "./server.js";

loadDotenv(join(REPO_ROOT, ".env"));

const VERSION = (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8")) as { version: string }).version;

interface ServeOptions {
  host?: string;
  port?: string;
  token?: string;
  name?: string;
  detach?: boolean;
  ssh?: string;
  sshPort?: string;
  remoteEnv: string[];
  remoteProxy?: string;
  bin?: string;
  workspace?: string;
  extraArgs?: string;
  allowModelOverride?: boolean;
  timeout?: string;
  concurrency?: string;
  envFile?: string;
  transport?: "api" | "exec";
  account?: string;
}

function fail(message: string): never {
  console.error(`cli2api: ${message}`);
  process.exit(1);
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

function parsePort(raw: string, label = "port"): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`invalid ${label}: ${raw}`);
  return port;
}

function parseRemote(opts: Pick<ServeOptions, "ssh" | "sshPort" | "remoteEnv" | "remoteProxy">): RemoteSpec | null {
  if (!opts.ssh) {
    if (opts.remoteEnv.length || opts.remoteProxy) fail("--remote-env / --remote-proxy require --ssh");
    return null;
  }
  if (opts.ssh.startsWith("-")) fail(`invalid --ssh target: ${opts.ssh}`);
  const env: Record<string, string> = {};
  if (opts.remoteProxy) {
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env[key] = opts.remoteProxy;
  }
  for (const pair of opts.remoteEnv) {
    const eq = pair.indexOf("=");
    const key = eq > 0 ? pair.slice(0, eq) : "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`--remote-env expects KEY=VALUE, got: ${pair}`);
    env[key] = pair.slice(eq + 1);
  }
  return { host: opts.ssh, port: opts.sshPort ? parsePort(opts.sshPort, "--ssh-port") : null, env };
}

function addRemoteOptions(cmd: Command): Command {
  return cmd
    .option("--ssh <target>", "run the CLI on a remote host over SSH (user@host or an ~/.ssh/config alias)")
    .option("--ssh-port <port>", "SSH port")
    .option("--remote-env <KEY=VALUE>", "environment variable for the remote CLI (repeatable)", collect, [])
    .option("--remote-proxy <url>", "set HTTP(S)_PROXY for the remote CLI")
    .option("--bin <path>", "CLI executable (default: codex / cursor-agent / claude / agy)");
}

function displayHost(host: string): string {
  if (host === "0.0.0.0" || host === "::" || host === "") return "127.0.0.1";
  return host.includes(":") ? `[${host}]` : host;
}

function printRecord(record: DeploymentRecord): void {
  const lines = [
    `cli2api · ${record.name} (${record.status})`,
    `  backend    ${record.transport}`,
    `  model      ${record.model_id}`,
    ...(record.provider === "agy"
      ? [`  tasks      POST ${record.base_url}/tasks`, `  workspace  ${record.workspace}`]
      : [`  base url   ${record.base_url}        (OpenAI: /chat/completions, /responses)`,
         `             ${record.anthropic_base_url}           (Anthropic: /v1/messages)`]),
    `  api key    ${record.api_key ?? "not required (any value works)"}`,
    `  record     ${join(deploymentsDir(), `${record.name}.json`)}`,
    `  dashboard  ${dashboardPath()}`,
  ];
  if (record.log_file) lines.push(`  log        ${record.log_file}`);
  console.log(lines.join("\n") + "\n");
}

function newRecord(config: GatewayConfig, transport: string, modelId: string, logFile: string | null): DeploymentRecord {
  const host = displayHost(config.host);
  const now = new Date().toISOString();
  return {
    name: config.name,
    status: "running",
    provider: config.provider,
    transport,
    model_id: modelId,
    model: config.model,
    effort: config.effort,
    accounts: config.accounts.map((a) => a.label),
    remote: config.remote?.host ?? null,
    base_url: `http://${host}:${config.port}/v1`,
    anthropic_base_url: `http://${host}:${config.port}`,
    api_key: config.token,
    host: config.host,
    port: config.port,
    pid: process.pid,
    workspace: config.workspace,
    log_file: logFile,
    command: ["cli2api", ...process.argv.slice(2).filter((a) => a !== "-d" && a !== "--detach")].join(" "),
    started_at: now,
    stopped_at: null,
    updated_at: now,
    usage: { ...emptyTotals(), by_account: {}, last_request_at: null },
    recent: [],
  };
}

async function buildConfig(provider: ProviderId, modelArg: string | undefined, effortArg: string | undefined, opts: ServeOptions): Promise<GatewayConfig> {
  if (opts.envFile && !loadDotenv(resolve(opts.envFile))) fail(`env file not found: ${opts.envFile}`);

  let model = modelArg?.trim() || undefined;
  let effort = effortArg?.trim().toLowerCase() || undefined;
  // `cli2api codex xhigh` → keep the default model, set the effort.
  if (model && !effort && EFFORTS.includes(model.toLowerCase())) {
    effort = model.toLowerCase();
    model = undefined;
  }
  if (model === "default" || model === "-") model = undefined;
  if (effort && !EFFORTS.includes(effort)) log.warn(`unrecognised effort "${effort}" (common: ${EFFORTS.join(", ")})`);

  const remote = parseRemote(opts);
  if (remote && opts.account) fail("--account is local only. For SSH, use the remote CLI login.");
  const accounts = opts.account !== undefined ? resolveAccounts(provider, opts.account) : [];

  const host = opts.host ?? envStr("CLI2API_HOST") ?? "127.0.0.1";
  const port = opts.port ? parsePort(opts.port) : envInt("CLI2API_PORT", 0) || (await findFreePort(host));
  const alias = accounts[0]?.label;
  const suffix = remote ? "-remote" : accounts.length > 1 ? "-pool" :
    alias && /^[A-Za-z0-9._-]+$/.test(alias) ? `-${alias}` : "";
  const name = opts.name ?? `${provider}${suffix}-${port}`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) fail(`invalid deployment name: ${name}`);

  const token = opts.token ?? envStr("CLI2API_TOKEN") ?? null;
  if (!token && !["127.0.0.1", "localhost", "::1"].includes(host)) {
    if (provider === "agy") fail("agy can run tools on the host; use --token when listening outside localhost");
    log.warn(`listening on ${host} without --token: anyone who can reach this port can use the API`);
  }

  return {
    name,
    provider,
    model: model ?? null,
    effort: effort ?? null,
    host,
    port,
    token,
    allowModelOverride: Boolean(opts.allowModelOverride),
    bin: opts.bin ?? defaultBin(provider),
    extraArgs: parseShellArgs(opts.extraArgs ?? ""),
    workspace: opts.workspace ?? defaultWorkspace(Boolean(remote)),
    remote,
    codexTransport: opts.transport ?? "api",
    accounts,
    timeoutSeconds: opts.timeout ? Number(opts.timeout) || 900 : envInt("CLI2API_TIMEOUT_SECONDS", 900),
    maxConcurrency: opts.concurrency ? Number(opts.concurrency) || 8 : envInt("CLI2API_MAX_CONCURRENCY", 8),
    keepaliveSeconds: envInt("CLI2API_KEEPALIVE_SECONDS", 2),
    maxPromptChars: envInt("CLI2API_MAX_PROMPT_CHARS", 6_000_000),
    corsOrigins: envCsv("CLI2API_CORS_ORIGINS"),
  };
}

/** Re-run this command in the background and wait until its record shows it serving. */
async function detach(config: GatewayConfig): Promise<void> {
  mkdirSync(logsDir(), { recursive: true });
  const logFile = join(logsDir(), `${config.name}.log`);
  const out = openSync(logFile, "a");
  const args = process.argv.slice(2).filter((a) => a !== "-d" && a !== "--detach");
  args.push("--port", String(config.port), "--name", config.name);
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], ...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { ...process.env, CLI2API_LOG_FILE: logFile },
  });
  child.unref();

  let exited = false;
  child.once("exit", () => (exited = true));
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline && !exited) {
    const record = readRecord(config.name);
    if (record?.status === "running" && record.pid === child.pid) {
      printRecord(record);
      console.log(`running in the background (pid ${child.pid}); stop with: cli2api stop ${config.name}`);
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  const tail = readFileSync(logFile, "utf-8").trim().split("\n").slice(-15).join("\n");
  fail(`${config.name} did not start (see ${logFile}):\n${tail}`);
}

async function runServe(provider: ProviderId, modelArg: string | undefined, effortArg: string | undefined, opts: ServeOptions): Promise<void> {
  const config = await buildConfig(provider, modelArg, effortArg, opts);
  const existing = readRecord(config.name);
  if (existing?.status === "running" && isAlive(existing.pid) && existing.pid !== process.pid) {
    fail(`deployment "${config.name}" is already running (pid ${existing.pid}); stop it with: cli2api stop ${config.name}`);
  }
  if (opts.detach) return detach(config);

  const impl = createProvider(config);
  try {
    await impl.prepare();
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }

  const modelId = advertisedModelId(impl);
  const record = newRecord(config, impl.transport, modelId, process.env.CLI2API_LOG_FILE ?? null);
  if (existing?.usage) {
    // Restarting under the same name keeps the cumulative usage.
    record.usage = { ...existing.usage, by_account: existing.usage.by_account ?? {} };
    record.recent = existing.recent ?? [];
  }
  const tracker = new DeploymentTracker(record);
  const app = createApp(config, impl, { onRequest: (r) => tracker.onRequest(r) });
  const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, () => {
    tracker.start();
    printRecord(tracker.record);
    log.info(`${config.name} serving ${impl.transport} on ${config.host}:${config.port}`);
  });
  server.on("error", (err) => fail(`cannot listen on ${config.host}:${config.port}: ${err.message}`));
  server.on("clientError", (err: NodeJS.ErrnoException, socket) => {
    if (err.code !== "ECONNRESET" && err.code !== "EPIPE") log.warn(`client error: ${err.message}`);
    socket.destroy();
  });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log.info(`${config.name} shutting down`);
    killAllChildren();
    tracker.stop();
    server.close();
    setTimeout(() => process.exit(0), 300).unref();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGHUP", shutdown);
}

function pad(rows: string[][]): string {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

const fmt = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

async function stopRecord(record: DeploymentRecord): Promise<void> {
  if (record.status !== "running" || !isAlive(record.pid)) {
    console.log(`${record.name}: already stopped`);
    return;
  }
  process.kill(record.pid, "SIGTERM");
  for (let i = 0; i < 50 && isAlive(record.pid); i++) await new Promise((r) => setTimeout(r, 100));
  if (isAlive(record.pid)) process.kill(record.pid, "SIGKILL");
  console.log(`${record.name}: stopped`);
}

// ─── Commands ────────────────────────────────────────────────────────────────

const program = new Command()
  .name("cli2api")
  .description("Serve Codex, Cursor Agent and Claude Code APIs or Antigravity agent tasks locally or over SSH.")
  .version(VERSION)
  .showHelpAfterError();

const PROVIDER_INFO: Record<ProviderId, { aliases: string[]; description: string }> = {
  codex: { aliases: [], description: "serve Codex (ChatGPT login; multi-account via --account)" },
  cursor: { aliases: ["cursor-agent"], description: "serve Cursor Agent (model + effort map to e.g. gpt-5.6-sol-xhigh)" },
  claude: { aliases: ["claude-code"], description: "serve Claude Code (locally or on a remote host via --ssh)" },
  agy: { aliases: ["antigravity"], description: "serve Antigravity CLI agent tasks at POST /v1/tasks (local or --ssh)" },
};

for (const provider of PROVIDERS) {
  const cmd = program
    .command(provider)
    .aliases(PROVIDER_INFO[provider].aliases)
    .description(PROVIDER_INFO[provider].description)
    .argument("[model]", "model id (omit or `default` for the CLI default)")
    .argument("[effort]", `reasoning effort: ${(provider === "agy" ? AGY_EFFORTS : EFFORTS).join(" | ")}`)
    .option("--host <host>", "bind address (default 127.0.0.1)")
    .option("-p, --port <port>", "port (default: first free port from 8000)")
    .option("-t, --token <token>", "require this API key (Bearer or x-api-key)")
    .option("-n, --name <name>", "deployment name (default: <provider>[-account|-remote]-<port>)")
    .option("-a, --account <aliases>", "local account alias, comma-separated aliases or all")
    .option("-d, --detach", "run in the background; logs go to deployments/logs/");
  addRemoteOptions(cmd)
    .option("--workspace <dir>", "working directory for the CLI")
    .option("--extra-args <args>", "extra arguments appended to the CLI command")
    .option("--allow-model-override", "let clients choose the model / effort per request")
    .option("--timeout <seconds>", "per-request timeout (default 900)")
    .option("--concurrency <n>", "max concurrent requests (default 8)")
    .option("--env-file <path>", "load environment variables from this file");
  if (provider === "codex") {
    cmd.addOption(new Option("--transport <mode>", "api: ChatGPT Codex backend; exec: `codex exec` subprocess").choices(["api", "exec"]));
  }
  cmd.action((model: string | undefined, effort: string | undefined, opts: ServeOptions) => runServe(provider, model, effort, opts));
}

program
  .command("ls")
  .alias("list")
  .description("list deployments")
  .option("-a, --all", "include stopped deployments")
  .option("--json", "print JSON")
  .action((opts: { all?: boolean; json?: boolean }) => {
    const records = listRecords().filter((r) => opts.all || r.status === "running");
    writeDashboard();
    if (opts.json) return console.log(JSON.stringify(records, null, 2));
    if (!records.length) return console.log(opts.all ? "no deployments" : "no running deployments (use --all to include stopped)");
    const rows = [["NAME", "STATUS", "BACKEND", "MODEL", "BASE URL", "REQS", "TOKENS IN/OUT", "PID"]];
    for (const r of records) {
      const approx = r.usage.estimated_requests ? "≈" : "";
      rows.push([
        r.name, r.status, r.transport, r.model_id, r.base_url,
        String(r.usage.requests), `${approx}${fmt(r.usage.prompt_tokens)}/${fmt(r.usage.completion_tokens)}`,
        r.status === "running" ? String(r.pid) : "-",
      ]);
    }
    console.log(pad(rows));
    console.log(`\ndashboard: ${dashboardPath()}`);
  });

program
  .command("stop")
  .description("stop a running deployment")
  .argument("<name>", "deployment name, or `all`")
  .action(async (name: string) => {
    const targets = name === "all" ? listRecords().filter((r) => r.status === "running") : [readRecord(name)];
    if (!targets.length) return console.log("nothing running");
    for (const record of targets) {
      if (!record) fail(`no deployment named "${name}" (see: cli2api ls --all)`);
      await stopRecord(record);
    }
    listRecords();
    writeDashboard();
  });

program
  .command("rm")
  .description("delete records (and logs) of stopped deployments")
  .argument("<names...>", "deployment names, or `stopped` for all stopped ones")
  .action((names: string[]) => {
    const records = listRecords();
    const targets = names.includes("stopped") ? records.filter((r) => r.status === "stopped") : names.map((n) => records.find((r) => r.name === n) ?? fail(`no deployment named "${n}"`));
    for (const record of targets) {
      if (record.status === "running") fail(`${record.name} is running; stop it first`);
      removeRecord(record.name);
      console.log(`${record.name}: removed`);
    }
    writeDashboard();
  });

program
  .command("dashboard")
  .alias("ui")
  .description("regenerate deployments/index.html and open it")
  .option("--no-open", "only print the path")
  .action((opts: { open: boolean }) => {
    listRecords();
    const path = writeDashboard();
    console.log(path);
    if (opts.open) spawn(process.platform === "darwin" ? "open" : "xdg-open", [path], { detached: true, stdio: "ignore" }).unref();
  });

function providerId(value: string): ProviderId {
  return PROVIDERS.find((p) => p === value || PROVIDER_INFO[p].aliases.includes(value)) ?? fail(`unknown provider: ${value}`);
}

function printAccounts(value?: string): void {
  const accounts = listAccounts(value ? providerId(value) : undefined);
  console.log(`accounts · ${ACCOUNTS_DIR}\n`);
  if (!accounts.length) return console.log("No accounts. Use cli2api accounts add <provider> <alias>");
  console.log(pad([["PROVIDER", "ALIAS", "STATUS", "LAST REPORTED USAGE"], ...accounts.map((a) => [a.provider, a.label, a.status, a.quota ?? "-"])]));
  console.log("\nCheck login with cli2api doctor <provider> --account all");
}

const accountCmd = program.command("accounts").description("manage project-local CLI logins")
  .action(() => printAccounts());
accountCmd.command("list [provider]").alias("ls").description("list local aliases")
  .action((provider?: string) => printAccounts(provider));
accountCmd.command("add <provider> <alias>").description("sign in with a new isolated profile")
  .option("--from <path>", "import a dedicated Codex auth.json file or directory")
  .option("--bin <path>", "CLI executable")
  .action((provider: string, alias: string, opts: { bin?: string; from?: string }) => {
    const account = addAccount(providerId(provider), alias, opts);
    console.log(`Added ${provider} account ${alias} at ${account.home}`);
  });

function idleAccount(provider: string, alias: string): ProviderId {
  const id = providerId(provider);
  const account = findAccount(id, alias);
  const active = listRecords().filter((d) => d.status === "running" && d.provider === id && d.accounts.includes(account.label));
  if (active.length) fail(`Stop the deployments using this account first: ${active.map(d => d.name).join(", ")}`);
  return id;
}

accountCmd.command("login <provider> <alias>").description("sign in again using an existing account directory")
  .option("--bin <path>", "CLI executable")
  .action((provider: string, alias: string, opts: { bin?: string }) => {
    loginAccount(idleAccount(provider, alias), alias, opts.bin);
    console.log(`Signed in: ${provider} / ${alias}`);
  });
accountCmd.command("rename <provider> <alias> <new-alias>").description("change an alias without moving credentials")
  .action((provider: string, alias: string, next: string) => {
    renameAccount(idleAccount(provider, alias), alias, next);
    console.log(`Renamed ${provider} account ${alias} to ${next}`);
  });
accountCmd.command("remove <provider> <alias>").alias("rm").description("delete a local account and its CLI data")
  .option("--yes", "confirm permanent deletion of this local profile")
  .action((provider: string, alias: string, opts: { yes?: boolean }) => {
    if (!opts.yes) fail("This deletes the local CLI profile, including its sessions. Pass --yes to confirm.");
    removeAccount(idleAccount(provider, alias), alias);
    console.log(`Removed ${provider} account ${alias}`);
  });

addRemoteOptions(
  program
    .command("doctor")
    .description("check CLI versions and account access (use --account for local AGY profiles)")
    .argument("[provider]", `${PROVIDERS.join(" | ")} (default: all)`)
    .option("-a, --account <aliases>", "check named local profiles for one provider")
).action((provider: string | undefined, opts: ServeOptions) => {
  const id = provider && providerId(provider);
  const remote = parseRemote(opts);
  if (opts.account !== undefined && (!id || remote)) fail("use doctor <provider> --account with a local CLI");
  const accounts = opts.account !== undefined && id ? resolveAccounts(id, opts.account, false) : [];
  process.exit(runDoctor(id ? [id] : [...PROVIDERS], remote, opts.bin, accounts));
});

program.parseAsync().catch((err) => fail(err instanceof Error ? err.message : String(err)));
