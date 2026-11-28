/**
 * Gateway configuration types, env helpers and .env loading.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type ProviderId = "codex" | "cursor" | "claude";
export type CodexTransport = "api" | "exec";

export const PROVIDERS: readonly ProviderId[] = ["codex", "cursor", "claude"];
export const EFFORTS: readonly string[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

/** Repository root (works for both `src/` via tsx and `dist/` after build). */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export interface RemoteSpec {
  /** ssh destination: `user@host` or an alias from ~/.ssh/config. */
  host: string;
  port: number | null;
  /** Environment variables set for the CLI process on the remote host. */
  env: Record<string, string>;
}

/** A Codex credential directory (same layout as CODEX_HOME, holds auth.json). */
export interface CodexAccount {
  label: string;
  home: string;
  /** False when another tool (ctc) owns the tokens, so cli2api must not refresh them. */
  refreshable: boolean;
}

export interface GatewayConfig {
  name: string;
  provider: ProviderId;
  /** Model passed to the CLI; null lets the CLI use its own default. */
  model: string | null;
  effort: string | null;
  host: string;
  port: number;
  token: string | null;
  /** Let clients pick the model / reasoning effort per request instead of the pinned one. */
  allowModelOverride: boolean;
  bin: string;
  extraArgs: string[];
  /** Working directory for the CLI (a remote path when `remote` is set). */
  workspace: string;
  remote: RemoteSpec | null;
  codexTransport: CodexTransport;
  /** Codex accounts to serve from (rotated per request); empty = CODEX_HOME. */
  accounts: CodexAccount[];
  timeoutSeconds: number;
  maxConcurrency: number;
  keepaliveSeconds: number;
  maxPromptChars: number;
  corsOrigins: string[];
}

export function defaultBin(provider: ProviderId): string {
  return provider === "cursor" ? "cursor-agent" : provider;
}

export function defaultWorkspace(remote: boolean): string {
  return remote ? "/tmp/cli2api-workspace" : join(tmpdir(), "cli2api-workspace");
}

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

export function codexHome(): string {
  const raw = process.env.CODEX_HOME?.trim();
  return raw ? resolve(expandHome(raw)) : join(homedir(), ".codex");
}

export function envStr(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

export function envInt(name: string, defaultValue: number): number {
  const n = parseInt(process.env[name] ?? "", 10);
  return Number.isNaN(n) ? defaultValue : n;
}

export function envBool(name: string, defaultValue: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return defaultValue;
  return ["1", "true", "yes", "y", "on"].includes(raw);
}

export function envCsv(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/** Load KEY=VALUE lines into process.env without overriding variables that are already set. */
export function loadDotenv(path: string): boolean {
  try {
    if (!existsSync(path) || !statSync(path).isFile()) return false;
  } catch {
    return false;
  }
  for (const rawLine of readFileSync(path, "utf-8").split("\n")) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trim();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === "'" || value[0] === '"') && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
  return true;
}

/** Minimal shlex.split for `--extra-args`. */
export function parseShellArgs(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /\s/.test(s[i])) i++;
    if (i >= s.length) break;
    const quote = s[i];
    if (quote === '"' || quote === "'") {
      const start = ++i;
      while (i < s.length && s[i] !== quote) i++;
      out.push(s.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < s.length && !/\s/.test(s[i])) i++;
      out.push(s.slice(start, i));
    }
  }
  return out;
}
