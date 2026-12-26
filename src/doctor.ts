/**
 * `cli2api doctor`: checks that each CLI is installed and logged in, locally or over SSH.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codexHome, defaultBin, defaultWorkspace, type ProviderId, type RemoteSpec } from "./config.js";
import { deploymentsDir } from "./deployments.js";
import { accountEnv, AGY_LOGIN_FILE, readAgyAccess, type AccountInfo } from "./lib/accounts.js";
import { buildCommand } from "./lib/command.js";
import { loadCodexAuth, readCodexConfigDefaults, readCodexModels } from "./providers/codex-responses.js";

interface Check {
  provider: string;
  name: string;
  ok: boolean | null;
  detail: string;
}

function runCommand(remote: RemoteSpec | null, argv: string[], env: NodeJS.ProcessEnv): { ok: boolean; out: string } {
  const spec = buildCommand({ remote, workspace: defaultWorkspace(Boolean(remote)) }, argv);
  const r = spawnSync(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, env, encoding: "utf-8", timeout: 60_000 });
  if (r.error) return { ok: false, out: r.error.message };
  return { ok: r.status === 0, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim() };
}

const firstLine = (s: string) => s.split("\n").find((l) => l.trim())?.trim() ?? "";

// agy 1.6.4's login status command contacts the token endpoint even with a
// current access token. Use a fresh HOME so models cannot renew the grant
// or answer from the account's existing model cache.
function checkAgyAccess(bin: string, account: AccountInfo): Check {
  const result = (ok: boolean, detail: string): Check => ({ provider: "agy", name: "access", ok, detail });
  let access;
  try {
    access = readAgyAccess(account.home);
  } catch (err) {
    return result(false, err instanceof Error ? err.message : "Could not read AGY credentials");
  }

  const home = mkdtempSync(join(tmpdir(), "cli2api-agy-check-"));
  try {
    const file = join(home, AGY_LOGIN_FILE);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(access), { flag: "wx", mode: 0o600 });
    const env = { ...process.env, ...accountEnv("agy", { home, label: account.label }) };
    const probe = spawnSync(bin, ["models"], {
      cwd: home, env, encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"],
    });
    if (probe.error) {
      const code = (probe.error as NodeJS.ErrnoException).code;
      return result(false, code === "ETIMEDOUT" ? "AGY model check timed out" : "Failed to run agy models");
    }
    if (probe.status !== 0) {
      // Raw CLI diagnostics can contain credentials or identity information.
      const message = probe.stderr + "\n" + probe.stdout;
      if (/\b401\b|unauthenticated|not signed in|authentication required|invalid_token/i.test(message)) {
        return result(false, "AGY rejected the current access token");
      }
      if (/\b403\b|permission.denied/i.test(message)) return result(false, "AGY denied model access");
      if (/\b429\b|resource.exhausted/i.test(message)) return result(false, "AGY rate limit reached");
      if (/timeout|timed out|network|dial tcp|connection|proxy|no such host/i.test(message)) {
        return result(false, "Network error checking AGY models");
      }
      return result(false, `Could not check model access (agy models exited ${probe.status})`);
    }
    const models = probe.stdout.split("\n").filter(line => /^[\w.-]+(?:\t+| {2,})\S/.test(line.trim()));
    if (!models.length) return result(false, "AGY returned no models");
    return result(true, `${models.length} model${models.length === 1 ? "" : "s"} available (access only, renewal not tested)`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function checkProvider(provider: ProviderId, remote: RemoteSpec | null, binOverride?: string, account?: AccountInfo): Check[] {
  if (account?.status === "missing" || account?.status === "expired") {
    return [{ provider, name: "login", ok: false, detail: account.status }];
  }
  const env = { ...process.env, ...accountEnv(provider, account) };
  const run = (argv: string[]) => runCommand(remote, argv, env);
  const bin = binOverride ?? defaultBin(provider);
  const where = remote ? `@ ${remote.host}` : "local";
  const checks: Check[] = [];
  const version = run([bin, "--version"]);
  checks.push({ provider, name: `${bin} (${where})`, ok: version.ok, detail: firstLine(version.out) || "not found" });
  if (!version.ok) return checks;

  if (provider === "codex" && !remote) {
    const home = account?.home ?? codexHome();
    const auth = loadCodexAuth(home);
    checks.push({
      provider,
      name: "login",
      ok: Boolean(auth.accessToken || auth.apiKey),
      detail: auth.accessToken ? "ChatGPT login" : auth.apiKey ? "API key" : "missing tokens; run `codex login`",
    });
    const defaults = readCodexConfigDefaults(home);
    const models = readCodexModels(home).models.map((m) => m.slug);
    checks.push({
      provider,
      name: "models",
      ok: true,
      detail: `default ${defaults.model ?? "(none)"} ${defaults.effort ?? ""}`.trim() + (models.length ? `; available: ${models.join(", ")}` : ""),
    });
  } else if (provider === "codex") {
    const status = run([bin, "login", "status"]);
    checks.push({ provider, name: "login", ok: status.ok, detail: firstLine(status.out) });
  } else if (provider === "cursor") {
    const status = run([bin, /^grok /i.test(version.out) ? "whoami" : "status"]);
    const ok = status.ok && /logged in/i.test(status.out) && !/not logged in/i.test(status.out);
    checks.push({ provider, name: "login", ok, detail: ok ? "logged in" : firstLine(status.out) || "run `cursor-agent login`" });
  } else if (provider === "agy") {
    checks.push(account ? checkAgyAccess(bin, account) : {
      provider, name: "access", ok: null,
      detail: "No isolated local profile. Use doctor agy --account <alias> for an access-only check",
    });
  } else {
    const status = run([bin, "auth", "status"]);
    let ok = false;
    let detail = firstLine(status.out);
    try {
      const data = JSON.parse(status.out.slice(status.out.indexOf("{"))) as Record<string, unknown>;
      ok = data.loggedIn === true;
      detail = ok ? `logged in (${String(data.authMethod ?? "")})` : "not logged in; run `claude auth login`";
    } catch {
      /* non-JSON output */
    }
    checks.push({ provider, name: "login", ok, detail });
  }
  return checks;
}

export function runDoctor(providers: ProviderId[], remote: RemoteSpec | null, bin?: string, accounts: AccountInfo[] = []): number {
  const checks = accounts.length
    ? accounts.flatMap(a => checkProvider(a.provider, null, bin, a).map(c => ({
        ...c, provider: `${a.provider}/${a.label}`,
        detail: c.ok === false && c.name === "login"
          ? `run cli2api accounts login ${a.provider} ${a.label}` : c.detail,
      })))
    : providers.flatMap((p) => checkProvider(p, remote, bin));
  const width = Math.max(...checks.map((c) => `${c.provider} ${c.name}`.length));
  console.log(`cli2api doctor · node ${process.version} · records in ${deploymentsDir()}\n`);
  for (const c of checks) {
    console.log(`${c.ok === null ? "SKIP" : c.ok ? "OK  " : "FAIL"}  ${`${c.provider} ${c.name}`.padEnd(width)}  ${c.detail}`);
  }
  return checks.every((c) => c.ok !== false) ? 0 : 1;
}
