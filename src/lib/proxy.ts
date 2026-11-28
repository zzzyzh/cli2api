/**
 * Outbound HTTP proxy for requests made by the gateway itself (the Codex API backend).
 * CLI subprocesses keep handling proxies on their own.
 */

import { spawnSync } from "node:child_process";
import { ProxyAgent, type Dispatcher } from "undici";
import { envStr } from "../config.js";
import { log } from "./log.js";

let dispatcher: Dispatcher | null | undefined;

/** CLI2API_PROXY (`off` disables), then HTTPS_PROXY / ALL_PROXY (http only), then the macOS system proxy. */
export function proxyUrl(): string | null {
  if (envStr("CLI2API_PROXY") === "off") return null;
  const fromEnv = [envStr("CLI2API_PROXY"), envStr("HTTPS_PROXY"), envStr("https_proxy"), envStr("ALL_PROXY"), envStr("all_proxy")]
    .find((url) => url && /^https?:\/\//i.test(url));
  if (fromEnv) return fromEnv;
  if (process.platform !== "darwin") return null;

  const out = spawnSync("scutil", ["--proxy"], { encoding: "utf-8", timeout: 3000 }).stdout ?? "";
  const get = (key: string) => new RegExp(`\\b${key}\\s*:\\s*(\\S+)`).exec(out)?.[1];
  for (const scheme of ["HTTPS", "HTTP"]) {
    const host = get(`${scheme}Proxy`);
    if (get(`${scheme}Enable`) === "1" && host) return `http://${host}:${get(`${scheme}Port`) ?? "80"}`;
  }
  return null;
}

export function httpDispatcher(): Dispatcher | undefined {
  if (dispatcher === undefined) {
    const url = proxyUrl();
    dispatcher = url ? new ProxyAgent(url) : null;
    if (url) log.info(`outbound HTTP via proxy ${url}`);
  }
  return dispatcher ?? undefined;
}
