/**
 * One directory per login under <repo>/accounts/<provider>. An alias points
 * to a stable directory so renaming never moves live credentials or sessions.
 * Only the provider CLI sees its own profile environment.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { PROVIDERS, REPO_ROOT, defaultBin, expandHome, type Account, type ProviderId } from "../config.js";
import { codexTokenState, loadCodexAuth, readCodexQuota, stableAccountIndex } from "../providers/codex-responses.js";

export const ACCOUNTS_DIR = join(REPO_ROOT, "accounts");
export const AGY_LOGIN_FILE = join(".gemini", "antigravity-cli", "antigravity-oauth-token");

// Zod strips unknown fields at both levels, including the refresh token.
const agyAccess = z.object({
  token: z.object({
    access_token: z.string().min(1),
    token_type: z.string().optional(),
    expiry: z.string().refine(value => Number.isFinite(Date.parse(value))),
  }),
  auth_method: z.string().optional(),
  id_token_email: z.string().optional(),
  unified: z.boolean().optional(),
});

export function readAgyAccess(home: string) {
  const path = join(home, AGY_LOGIN_FILE);
  let parsed;
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error();
    parsed = agyAccess.safeParse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    throw new Error("Missing or unreadable AGY profile credentials");
  }
  if (!parsed.success) throw new Error("Invalid AGY access token or expiration");
  if (Date.parse(parsed.data.token.expiry) <= Date.now()) {
    throw new Error("AGY access token expired (renewal not attempted)");
  }
  return parsed.data;
}

export interface AccountInfo extends Account {
  provider: ProviderId;
  quota?: string;
  status: "registered" | "ok" | "renewable" | "expired" | "missing";
}

function checkAlias(label: string): void {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}._-]{0,63}$/u.test(label) || /^(all|default)$/i.test(label)) {
    throw new Error("Use a 1–64 character account alias starting with a letter or number (all and default are reserved)");
  }
}

function providerDir(provider: ProviderId, create = false): string {
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown provider: ${provider}`);
  const dir = join(ACCOUNTS_DIR, provider);
  for (const path of [ACCOUNTS_DIR, dir]) {
    if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Account directory must be local: ${path}`);
  }
  return dir;
}

function profileStatus(provider: ProviderId, home: string): AccountInfo["status"] {
  if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) return "missing";
  if (provider !== "codex") return "registered"; // use doctor for a live CLI check
  if (!lstatSync(join(home, "auth.json"), { throwIfNoEntry: false })?.isFile()) return "missing";
  const state = codexTokenState(home);
  return state === "expired" && loadCodexAuth(home).refreshToken ? "renewable" : state;
}

export function listAccounts(provider?: ProviderId): AccountInfo[] {
  if (!provider) return PROVIDERS.flatMap((p) => listAccounts(p));
  const dir = providerDir(provider);
  if (!existsSync(dir)) return [];
  const accounts: AccountInfo[] = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".profile")) continue;
    const label = file.name.slice(0, -8);
    checkAlias(label);
    const id = readFileSync(join(dir, file.name), "utf8").trim();
    if (!/^[0-9a-f]{16}$/.test(id)) throw new Error(`Invalid profile for ${label}`);
    const home = join(dir, id);
    const status = profileStatus(provider, home);
    const quota = provider === "codex" && status !== "missing" ? readCodexQuota(home) : undefined;
    accounts.push({ provider, label, home, status, quota });
  }
  // Keep "all" in the same order across alias changes for Codex prompt caching.
  return accounts.sort((a, b) => a.home.localeCompare(b.home));
}

export function findAccount(provider: ProviderId, label: string): AccountInfo {
  checkAlias(label);
  const account = listAccounts(provider).find((a) => a.label.toLowerCase() === label.toLowerCase());
  if (!account) throw new Error(`Unknown ${provider} account "${label}". Run cli2api accounts add ${provider} ${label}`);
  return account;
}

export function resolveAccounts(provider: ProviderId, spec: string, check = true): AccountInfo[] {
  if (spec === "default") return [];
  const usable = (a: AccountInfo) => a.status !== "missing" && a.status !== "expired";
  const accounts = spec === "all"
    ? listAccounts(provider).filter((a) => !check || usable(a))
    : spec.split(",").map((s) => findAccount(provider, s.trim()));
  if (!accounts.length) throw new Error(`No usable ${provider} accounts. Run cli2api accounts add ${provider} <alias>`);
  const invalid = accounts.find((a) => !usable(a));
  if (check && invalid) throw new Error(`Account ${invalid.label} is ${invalid.status}. Run cli2api accounts login ${provider} ${invalid.label}`);
  return [...new Map(accounts.map(a => [a.home, a])).values()];
}

/** Values of undefined remove inherited overrides from the child, without changing process.env. */
export function accountEnv(provider: ProviderId, account?: Account): NodeJS.ProcessEnv | undefined {
  if (!account) return undefined;
  const { home } = account;
  if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Missing profile for ${account.label}`);
  const env: NodeJS.ProcessEnv = {
    HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local", "state"),
    CODEX_HOME: undefined, OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined, CODEX_ACCESS_TOKEN: undefined,
    ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: undefined, CLAUDE_CONFIG_DIR: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined, CLAUDE_CODE_OAUTH_REFRESH_TOKEN: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined, CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined,
    CURSOR_API_KEY: undefined, CURSOR_AUTH_TOKEN: undefined, XAI_API_KEY: undefined, GROK_HOME: undefined,
    GEMINI_API_KEY: undefined, GOOGLE_API_KEY: undefined, GOOGLE_APPLICATION_CREDENTIALS: undefined,
    GEMINI_HOME: undefined, ANTIGRAVITY_APP_DATA_DIR: undefined, AGY_ADC_AUTH: undefined, CLI2API_TOKEN: undefined,
  };
  switch (provider) {
    case "codex": return { ...env, CODEX_HOME: home };
    case "agy": return { ...env, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", AGY_UNIFIED_LOGIN: "false" };
    case "claude": return { ...env, CLAUDE_CONFIG_DIR: join(home, ".claude") };
    case "cursor": return { ...env, GROK_HOME: join(home, ".grok"), CURSOR_CONFIG_DIR: join(home, ".cursor") };
  }
}

function authenticate(provider: ProviderId, account: Account, bin: string, from?: string): void {
  const env = { ...process.env, ...accountEnv(provider, account) };
  if (from) {
    if (provider !== "codex") throw new Error("--from accepts only a Codex auth.json or its parent directory");
    const src = resolve(expandHome(from));
    const path = statSync(src).isDirectory() ? join(src, "auth.json") : src;
    writeFileSync(join(account.home, "auth.json"), readFileSync(path), { flag: "wx", mode: 0o600 });
  } else {
    const args = provider === "codex" ? ["login", "-c", 'cli_auth_credentials_store="file"']
      : provider === "claude" ? ["auth", "login"] : ["login"];
    const result = spawnSync(bin, args, { env, cwd: account.home, stdio: "inherit" });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`${provider} login did not complete`);
    // Only accept credentials saved to this particular profile.
    if (provider === "agy") readAgyAccess(account.home);
  }
  if (provider === "codex" && ["missing", "expired"].includes(profileStatus(provider, account.home))) {
    throw new Error("No usable Codex login found in the project profile");
  }
}

export function addAccount(provider: ProviderId, label: string, opts: { bin?: string; from?: string } = {}): Account {
  checkAlias(label);
  const dir = providerDir(provider, true);
  if (listAccounts(provider).some((a) => a.label.toLowerCase() === label.toLowerCase())) {
    throw new Error(`Account "${label}" already exists. Use accounts login to re-authenticate it`);
  }
  // Keep the path short enough for CLI Unix sockets on macOS.
  const id = randomBytes(8).toString("hex");
  const account = { label, home: join(dir, id) };
  mkdirSync(account.home, { mode: 0o700 });
  try {
    authenticate(provider, account, opts.bin ?? defaultBin(provider), opts.from);
    writeFileSync(join(dir, label + ".profile"), id + "\n", { flag: "wx", mode: 0o600 });
    return account;
  } catch (err) {
    rmSync(account.home, { recursive: true, force: true });
    throw err;
  }
}

export function loginAccount(provider: ProviderId, label: string, bin = defaultBin(provider)): void {
  authenticate(provider, findAccount(provider, label), bin);
}

export function renameAccount(provider: ProviderId, label: string, next: string): void {
  checkAlias(next);
  const account = findAccount(provider, label);
  const dir = providerDir(provider);
  if (listAccounts(provider).some((a) => a.label.toLowerCase() === next.toLowerCase())) {
    throw new Error(`Account "${next}" already exists`);
  }
  renameSync(join(dir, account.label + ".profile"), join(dir, next + ".profile"));
}

export function removeAccount(provider: ProviderId, label: string): void {
  const account = findAccount(provider, label);
  unlinkSync(join(providerDir(provider), account.label + ".profile"));
  rmSync(account.home, { recursive: true, force: true });
}

/** Stateless CLI calls with no session rotate. With a session, keep the account stable. */
export class AccountPool {
  private next = 0;
  constructor(private readonly accounts: Account[]) {}
  pick(sessionId?: string | null): Account | undefined {
    if (!this.accounts.length) return undefined;
    const index = sessionId ? stableAccountIndex(sessionId, this.accounts.length) : this.next++ % this.accounts.length;
    return this.accounts[index];
  }
}
