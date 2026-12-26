import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { GatewayConfig } from "../src/config.js";
import { createProvider } from "../src/providers/index.js";
import { killAllChildren } from "../src/providers/stream-json-cli.js";
import { createApp, type RequestRecord } from "../src/server.js";

// A real child process: keep stdin open, log just the test inputs, and mimic
// cumulative usage across both live turns and a cold --conversation resume.
const fake = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2);
const resume = args.includes("--conversation") ? args[args.indexOf("--conversation") + 1] : null;
const id = resume || "native-" + process.pid;
const send = obj => console.log(JSON.stringify(obj));
send({event:"init",conversation_id:id});
let turns = resume ? 1 : 0;
createInterface({input:process.stdin}).on("line", line => {
  const msg = JSON.parse(line);
  const task = msg.message.content;
  appendFileSync("log", JSON.stringify({pid:process.pid, args, msg, id, resume}) + "\\n");
  if (task === "hang") return;
  if (task === "truncated") process.exit(0);
  if (task === "fail") return send({event:"result",result:{status:"ERROR",error:"task failed"}});
  if (task !== "fallback") {
    send({event:"step_update",step_update:{step_type:"tool",tool_name:"read_file",state:"DONE",text_delta:"private",tool_info:{output:"secret"}}});
    for (const text of ["ok", "ok"]) send({event:"step_update",step_update:{step_type:"agent_response",text_delta:text}});
  }
  turns++;
  send({event:"result",result:{status:"SUCCESS",conversation_id:id,response:"okok",num_turns:turns,
    usage:{input_tokens:100 + (turns-1)*10,output_tokens:turns*7,cache_read_tokens:(turns-1)*90,thinking_tokens:turns*3}}});
});
`;

function setup(t: TestContext, options: Partial<GatewayConfig> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cli2api-agy-"));
  const bin = join(dir, "agy");
  writeFileSync(bin, fake, { mode: 0o700 });
  t.after(() => {
    killAllChildren();
    rmSync(dir, { recursive: true, force: true });
  });
  const config: GatewayConfig = {
    name: "test", provider: "agy", model: "neon", effort: "low", host: "127.0.0.1", port: 0,
    token: null, allowModelOverride: false, bin, extraArgs: [], workspace: dir, remote: null,
    codexTransport: "api", accounts: [], timeoutSeconds: 4, maxConcurrency: 2, keepaliveSeconds: 0,
    maxPromptChars: 4096, corsOrigins: [], ...options,
  };
  const records: RequestRecord[] = [];
  const app = createApp(config, createProvider(config), { onRequest: (r) => records.push(r) });
  const post = (body: object, headers: Record<string, string> = {}, signal?: AbortSignal) =>
    app.request("/v1/tasks", { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body), signal });
  const calls = () => readFileSync(join(dir, "log"), "utf8").trim().split("\n").map(s => JSON.parse(s));
  return { app, post, calls, records, dir };
}

test("agy reuses the same process, sends only the follow-up, and counts the current turn", async (t) => {
  const { post, calls, records } = setup(t);
  const first = await (await post({ task: "one\nline", model: "ignored" })).json();
  assert.equal(first.response, "okok");
  assert.ok(first.session_id);
  assert.equal(first.usage.total_tokens, 107);
  const second = await post({ task: "two", stream: true }, { "x-session-id": first.session_id });
  const sse = await second.text();
  assert.match(sse, /event: progress/);
  assert.match(sse, /read_file/);
  assert.doesNotMatch(sse, /private|secret/);
  assert.equal(sse.match(/event: delta/g)?.length, 2);
  assert.match(sse, /event: result/);
  const [a, b] = calls();
  assert.ok(a.args.includes("--disable-slash-commands"));
  assert.deepEqual(a.args.slice(0, 4), ["--input-format", "stream-json", "--output-format", "stream-json"]);
  assert.deepEqual(a.args.slice(-4), ["--model", "neon", "--effort", "low"]);
  assert.equal(a.msg.message.content, "one\nline");
  assert.equal(a.pid, b.pid);
  assert.deepEqual(b.msg, { event: "user", message: { content: "two" } });
  assert.deepEqual(records[1].usage, {
    prompt_tokens: 100, completion_tokens: 7, total_tokens: 107,
    prompt_tokens_details: { cached_tokens: 90 }, completion_tokens_details: { reasoning_tokens: 3 },
  });
});

test("agy evicts idle processes and resumes only its own native IDs, scoped by model", async (t) => {
  const { post, calls } = setup(t, { maxConcurrency: 1, allowModelOverride: true });
  const task = { task: "fallback", prompt_cache_key: "external-id" };
  const first = await (await post(task)).json();
  assert.equal(first.response, "okok");
  await post({ ...task, model: "another", reasoning_effort: "high" });
  const again = await (await post({ task: "next", session_id: "external-id" })).json();
  const [a, b, c] = calls();
  assert.equal(a.resume, null);
  assert.equal(b.resume, null);
  assert.deepEqual(b.args.slice(-4), ["--model", "another", "--effort", "high"]);
  assert.notEqual(c.pid, a.pid);
  assert.equal(c.resume, a.id);
  assert.equal(again.usage.prompt_tokens, 100);
  assert.equal(again.usage.completion_tokens, 7);
  const x = await (await post({ task: "same" })).json();
  const y = await (await post({ task: "same" })).json();
  assert.notEqual(x.session_id, y.session_id);
  assert.notEqual(calls()[3].id, calls()[4].id);
});

test("agy accepts authenticated tasks only, without raw model or external tool routes", async (t) => {
  const { app, post } = setup(t, { token: "key", maxPromptChars: 12 });
  const h = { "x-api-key": "key" };
  assert.equal((await post({ task: "ok" })).status, 401);
  for (const body of [{ task: " " }, { task: "x", tools: [] }, { task: "x", session_id: "a", prompt_cache_key: "b" }]) {
    assert.equal((await post(body, h)).status, 422);
  }
  assert.equal((await post({ task: "x" }, { ...h, session_id: "a".repeat(129) })).status, 422);
  assert.equal((await post({ task: "x".repeat(13) }, h)).status, 413);
  assert.equal((await post({ task: "ok" }, h)).status, 200);
  for (const route of ["/v1/chat/completions", "/v1/messages", "/v1/responses"]) {
    assert.equal((await app.request(route, { method: "POST", headers: h })).status, 404);
  }
  assert.equal((await app.request("/v1/models", { headers: h })).status, 200);
});

test("agy reports failed and truncated results without replaying a task", async (t) => {
  const { post, calls } = setup(t);
  const failed = await post({ task: "fail" });
  assert.equal(failed.status, 502);
  assert.match(await failed.text(), /task failed/);
  const truncated = await post({ task: "truncated", stream: true });
  assert.match(await truncated.text(), /event: error\ndata: .*terminal result/);
  assert.equal(calls().length, 2);
});

test("agy prevents simultaneous turns from sharing a pipe and releases it on abort", async (t) => {
  const { app, post, calls } = setup(t);
  const abort = new AbortController();
  const pending = post({ task: "hang", session_id: "s" }, {}, abort.signal);
  const health = async () => (await app.request("/healthz")).json();
  for (let i = 0; i < 50 && !(await health()).active_requests; ++i) await delay(10);
  assert.equal((await health()).active_requests, 1);
  assert.equal((await post({ task: "second", session_id: "s" })).status, 409);
  abort.abort();
  assert.equal((await pending).status, 502);
  assert.equal((await health()).active_requests, 0);
  assert.equal((await post({ task: "retry", session_id: "s" })).status, 200);
  assert.ok(!calls().some(c => c.msg.message.content === "second"));
});

test("agy enforces per-turn timeouts", async (t) => {
  const { post } = setup(t, { timeoutSeconds: 0.25 });
  const response = await post({ task: "hang" });
  assert.equal(response.status, 502);
  assert.match(await response.text(), /timed out|timeout/);
});

test("agy uses the existing SSH wrapper and keeps task content off the command line", async (t) => {
  const { dir, post, calls } = setup(t, { remote: { host: "test-host", port: 2222, env: { FAKE_REMOTE: "yes" } } });
  // Run only the locally generated remote shell command, without a network connection.
  writeFileSync(join(dir, "ssh"), `#!/bin/sh
for arg do cmd="$arg"; done
printf "%s\\n" "$@" > '${dir}/ssh-args'
exec /bin/sh -c "$cmd"
`, { mode: 0o700 });
  const old = process.env.PATH;
  process.env.PATH = dir + ":" + old;
  try {
    const first = await (await post({ task: "secret task" })).json();
    assert.equal(first.response, "okok");
    await post({ task: "new task", session_id: first.session_id });
    const args = readFileSync(join(dir, "ssh-args"), "utf8");
    assert.match(args, /2222\ntest-host\n/);
    assert.match(args, /FAKE_REMOTE=yes/);
    assert.doesNotMatch(args, /secret task|new task/);
    const [a, b] = calls();
    assert.equal(a.pid, b.pid);
    assert.equal(a.msg.message.content, "secret task");
  } finally {
    process.env.PATH = old;
  }
});
