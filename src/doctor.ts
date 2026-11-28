/**
 * `cli2api doctor`: checks that each CLI is installed and logged in, locally or over SSH.
 */

import { spawnSync } from "node:child_process";
import { codexHome, defaultBin, defaultWorkspace, type ProviderId, type RemoteSpec } from "./config.js";
import { deploymentsDir } from "./deployments.js";
import { listCtcAccounts } from "./lib/accounts.js";
import { buildCommand } from "./lib/command.js";
import { loadCodexAuth, readCodexConfigDefaults, readCodexModels } from "./providers/codex-responses.js";

interface Check {
  provider: string;
  name: string;
  ok: boolean;
  detail: string;
}

function run(remote: RemoteSpec | null, argv: string[]): { ok: boolean; out: string } {
  const spec = buildCommand({ remote, workspace: defaultWorkspace(Boolean(remote)) }, argv);
  const r = spawnSync(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, encoding: "utf-8", timeout: 60_000 });
  if (r.error) return { ok: false, out: r.error.message };
  return { ok: r.status === 0, out: `${r.stdout ?? ""}\n${r.stderr ?? ""}`.trim() };
}

const firstLine = (s: string) => s.split("\n").find((l) => l.trim())?.trim() ?? "";

function checkProvider(provider: ProviderId, remote: RemoteSpec | null, binOverride?: string): Check[] {
  const bin = binOverride ?? defaultBin(provider);
  const where = remote ? `@ ${remote.host}` : "local";
  const checks: Check[] = [];
  const version = run(remote, [bin, "--version"]);
  checks.push({ provider, name: `${bin} (${where})`, ok: version.ok, detail: firstLine(version.out) || "not found" });
  if (!version.ok) return checks;

  if (provider === "codex" && !remote) {
    const home = codexHome();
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
    const ctc = listCtcAccounts();
    if (ctc.length) {
      const ready = ctc.filter((a) => a.login === "live" || a.login === "ok").map((a) => a.label);
      const expired = ctc.filter((a) => a.login === "expired").map((a) => a.label);
      checks.push({
        provider,
        name: "ctc accounts",
        ok: ready.length > 0,
        detail: `usable: ${ready.join(", ") || "none"}` + (expired.length ? `; expired (re-login in ctc): ${expired.join(", ")}` : ""),
      });
    }
  } else if (provider === "codex") {
    const status = run(remote, [bin, "login", "status"]);
    checks.push({ provider, name: "login", ok: status.ok, detail: firstLine(status.out) });
  } else if (provider === "cursor") {
    const status = run(remote, [bin, "status"]);
    const ok = status.ok && /logged in/i.test(status.out) && !/not logged in/i.test(status.out);
    checks.push({ provider, name: "login", ok, detail: ok ? "logged in" : firstLine(status.out) || "run `cursor-agent login`" });
  } else {
    const status = run(remote, [bin, "auth", "status"]);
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

export function runDoctor(providers: ProviderId[], remote: RemoteSpec | null, bin?: string): number {
  const checks = providers.flatMap((p) => checkProvider(p, remote, bin));
  const width = Math.max(...checks.map((c) => `${c.provider} ${c.name}`.length));
  console.log(`cli2api doctor · node ${process.version} · records in ${deploymentsDir()}\n`);
  for (const c of checks) {
    console.log(`${(c.ok ? "OK  " : "FAIL")}  ${`${c.provider} ${c.name}`.padEnd(width)}  ${c.detail}`);
  }
  return checks.every((c) => c.ok) ? 0 : 1;
}
