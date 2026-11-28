/**
 * Turns a CLI argv into a command that runs either locally or on a remote host over SSH.
 *
 * Remote mode keeps the gateway (HTTP, auth, SSE) on this machine; only the CLI process
 * runs remotely, with the prompt sent over the SSH session's stdin.
 */

import { mkdirSync } from "node:fs";
import type { GatewayConfig, RemoteSpec } from "../config.js";

export interface CommandSpec {
  argv: string[];
  cwd?: string;
}

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shellQuote(s: string): string {
  if (s !== "" && SHELL_SAFE.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function remotePath(path: string): string {
  if (path === "~") return '"$HOME"';
  if (path.startsWith("~/")) return `"$HOME"/${shellQuote(path.slice(2))}`;
  return shellQuote(path);
}

export function sshArgs(remote: RemoteSpec): string[] {
  return [
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=15",
    "-o", "ServerAliveInterval=30",
    // Reuse one SSH connection across requests.
    "-o", "ControlMaster=auto",
    "-o", "ControlPath=/tmp/cli2api-ssh-%C",
    "-o", "ControlPersist=600",
    ...(remote.port ? ["-p", String(remote.port)] : []),
  ];
}

export function remoteShellCommand(argv: string[], remote: RemoteSpec, workspace: string): string {
  const ws = remotePath(workspace);
  const env = Object.entries(remote.env).map(([k, v]) => shellQuote(`${k}=${v}`));
  const exec = env.length ? ["exec", "env", ...env] : ["exec"];
  return [
    // Non-interactive SSH shells usually skip the profile that puts user-installed CLIs on PATH.
    'export PATH="$HOME/.local/bin:$HOME/bin:/usr/local/bin:$PATH";',
    `mkdir -p ${ws} && cd ${ws} &&`,
    [...exec, ...argv.map(shellQuote)].join(" "),
  ].join(" ");
}

export function buildCommand(config: Pick<GatewayConfig, "remote" | "workspace">, argv: string[]): CommandSpec {
  if (!config.remote) {
    mkdirSync(config.workspace, { recursive: true });
    return { argv, cwd: config.workspace };
  }
  const remote = config.remote;
  return { argv: ["ssh", ...sshArgs(remote), remote.host, remoteShellCommand(argv, remote, config.workspace)] };
}
