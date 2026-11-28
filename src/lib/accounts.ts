/**
 * Codex accounts. An account is a credential directory holding an `auth.json`
 * (the same layout as CODEX_HOME). Accounts are discovered from the codex-tools
 * (`ctc`) account store or given directly as directory paths.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { codexHome, expandHome, type CodexAccount } from "../config.js";
import { codexIdentity, codexTokenState } from "../providers/codex-responses.js";
import { log } from "./log.js";

export interface CtcAccount {
  id: string;
  label: string;
  kind: string | null;
  plan: string | null;
  home: string;
  ready: boolean;
  current: boolean;
  /** `live` = same login as CODEX_HOME; otherwise the state of the ctc snapshot. */
  login: "live" | "ok" | "expired" | "missing";
  usage: {
    fiveHourPercent: number | null;
    fiveHourResetAt: number | null;
    weekPercent: number | null;
    weekResetAt: number | null;
    fetchedAt: number | null;
  } | null;
}

export function ctcDataDir(): string | null {
  const candidates = [
    process.env.CLI2API_CTC_DIR,
    join(homedir(), "Library", "Application Support", "com.carry.codex-tools"),
    join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "com.carry.codex-tools"),
  ].filter((d): d is string => Boolean(d));
  return candidates.map(expandHome).find((dir) => existsSync(join(dir, "accounts.json"))) ?? null;
}

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function listCtcAccounts(): CtcAccount[] {
  const dir = ctcDataDir();
  if (!dir) return [];
  let store: Record<string, unknown>;
  try {
    store = JSON.parse(readFileSync(join(dir, "accounts.json"), "utf-8")) as Record<string, unknown>;
  } catch {
    return [];
  }
  const accounts = Array.isArray(store.accounts) ? (store.accounts as Record<string, unknown>[]) : [];
  const activeId = (store.settings as Record<string, unknown> | undefined)?.activeAccountId;
  const live = codexIdentity(codexHome());
  return accounts
    .filter((a) => typeof a.id === "string")
    .map((a) => {
      const id = a.id as string;
      const home = typeof a.profileAuthPath === "string" && a.profileAuthPath
        ? dirname(a.profileAuthPath)
        : join(dir, "profiles", id);
      const usage = a.usage as Record<string, Record<string, unknown> | undefined> | undefined;
      return {
        id,
        label: typeof a.label === "string" && a.label ? a.label : id.slice(0, 8),
        kind: typeof a.sourceKind === "string" ? a.sourceKind : null,
        plan: typeof a.planType === "string" ? a.planType : null,
        home,
        ready: existsSync(join(home, "auth.json")),
        current: id === activeId,
        login: live && codexIdentity(home) === live ? "live" : codexTokenState(home),
        usage: usage
          ? {
              fiveHourPercent: num(usage.fiveHour?.usedPercent),
              fiveHourResetAt: num(usage.fiveHour?.resetAt),
              weekPercent: num(usage.oneWeek?.usedPercent),
              weekResetAt: num(usage.oneWeek?.resetAt),
              fetchedAt: num((usage as Record<string, unknown>).fetchedAt),
            }
          : null,
      };
    });
}

/**
 * A ctc account as a credential directory. When it is the login currently in CODEX_HOME,
 * use CODEX_HOME: the Codex CLI keeps that copy fresh, while the ctc snapshot may be stale.
 */
function ctcCredential(account: CtcAccount): CodexAccount {
  if (account.login === "live") return { label: account.label, home: codexHome(), refreshable: true };
  return { label: account.label, home: account.home, refreshable: false };
}

const usable = (a: CodexAccount) => (a.refreshable ? codexTokenState(a.home) !== "missing" : codexTokenState(a.home) === "ok");

/**
 * Resolve `--account` values: comma-separated ctc labels / ids, `all` (every usable
 * ChatGPT account in the ctc store), `default` (CODEX_HOME), or credential directories.
 */
export function resolveAccounts(spec: string): CodexAccount[] {
  const ctc = listCtcAccounts();
  const known = () => ctc.map((a) => a.label).join(", ") || "(no ctc account store found)";
  const out: CodexAccount[] = [];
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (part === "all") {
      const candidates = ctc.filter((a) => a.ready && a.kind !== "api").map(ctcCredential);
      const skipped = candidates.filter((a) => !usable(a)).map((a) => a.label);
      if (skipped.length) log.warn(`skipping ctc accounts with expired logins: ${skipped.join(", ")} (log them in again with ctc)`);
      const ready = candidates.filter(usable);
      if (!ready.length) throw new Error(`No ctc account has a valid login. Known: ${known()}`);
      out.push(...ready);
      continue;
    }
    if (part === "default") {
      out.push({ label: "default", home: codexHome(), refreshable: true });
      continue;
    }
    const match = ctc.find((a) => a.label.toLowerCase() === part.toLowerCase() || a.id === part);
    if (match) {
      if (!match.ready) throw new Error(`Codex account "${part}" has no auth.json in ${match.home}`);
      const account = ctcCredential(match);
      if (!usable(account)) throw new Error(`Codex account "${part}" has an expired login; log it in again with ctc (e.g. \`ctc login\`)`);
      out.push(account);
      continue;
    }
    const dir = resolve(expandHome(part));
    if (existsSync(join(dir, "auth.json"))) {
      out.push({ label: basename(dir), home: dir, refreshable: true });
      continue;
    }
    throw new Error(`Unknown codex account "${part}". Known: ${known()}; or pass a directory containing auth.json`);
  }
  const seen = new Set<string>();
  return out.filter((a) => !seen.has(a.home) && (seen.add(a.home), true));
}
