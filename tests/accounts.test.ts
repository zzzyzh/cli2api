import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from "undici";
import { REPO_ROOT, type GatewayConfig, type ProviderId } from "../src/config.js";
import { accountEnv } from "../src/lib/accounts.js";
import { createProvider } from "../src/providers/index.js";
import { getCodexCredentials, readCodexQuota, stableAccountIndex } from "../src/providers/codex-responses.js";
import { killAllChildren } from "../src/providers/stream-json-cli.js";
import { createApp, type RequestRecord } from "../src/server.js";

function temp(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "cli2api-users-"));
  t.after(() => {
    killAllChildren();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

test("account commands use a private project store and never follow external profiles", { timeout: 30000 }, t => {
  const root = temp(t);
  for (const path of ["src", "package.json"]) cpSync(join(REPO_ROOT, path), join(root, path), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  const secret = "test-secret-not-for-output";
  const auth = join(root, "auth.json");
  writeFileSync(auth, JSON.stringify({ OPENAI_API_KEY: secret }));
  const run = (args: string[], ok = true) => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli.ts", ...args], {
      cwd: root, env: { ...process.env, CLI2API_HOME: join(root, "state"), CODEX_HOME: root },
      encoding: "utf8", timeout: 10000,
    });
    const out = result.stdout + result.stderr;
    assert.equal(result.status === 0, ok, out);
    assert.ok(!out.includes(secret));
    return out;
  };
  assert.match(run(["accounts"]), /No accounts/);
  run(["accounts", "add", "codex", "work", "--from", auth]);
  const dir = join(root, "accounts", "codex");
  const id = readFileSync(join(dir, "work.profile"), "utf8").trim();
  const home = join(dir, id);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(statSync(join(home, "auth.json")).mode & 0o777, 0o600);
  assert.notEqual(statSync(join(home, "auth.json")).ino, statSync(auth).ino);
  run(["accounts", "add", "codex", "WORK", "--from", auth], false);
  run(["accounts", "add", "codex", "../escape", "--from", auth], false);
  run(["accounts", "add", "codex", "all", "--from", auth], false);
  run(["codex", "--account", root], false);
  run(["codex", "--account", "default,work"], false);
  run(["accounts", "rename", "codex", "work", "办公"]);
  assert.equal(readFileSync(join(dir, "办公.profile"), "utf8").trim(), id);
  assert.match(run(["accounts", "ls", "codex"]), /办公/);
  const bin = join(root, "fake.cjs");
  writeFileSync(bin, `#!/usr/bin/env node
const fs = require("node:fs");
const dir = process.env.HOME + "/.gemini/antigravity-cli";
const file = dir + "/antigravity-oauth-token";
if (process.argv.includes("--status")) {
  fs.writeFileSync(__dirname + "/unsafe-check", "yes");
  process.exit(1);
}
if (process.argv[2] === "--version") console.log("fake version");
else if (process.argv[2] === "login" && process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1") {
  fs.mkdirSync(dir, {recursive:true});
  fs.writeFileSync(file, JSON.stringify({
    unified:true, private_data:"do-not-copy", token:{
      access_token:"access", expiry:new Date(Date.now()+3600000).toISOString(), refresh_token:"refresh"
    }
  }));
} else if (process.argv[2] === "models") {
  const data = JSON.parse(fs.readFileSync(file));
  fs.appendFileSync(__dirname+"/probes", process.env.HOME+"\\n");
  if (data.private_data || data.token.refresh_token || !data.unified ||
      (fs.statSync(file).mode & 0o777) !== 0o600 || process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1") process.exit(3);
  if (data.token.access_token !== "access") {
    console.error(data.token.access_token + " test-secret-not-for-output");
    process.exit(1);
  }
  console.log("example-low\\tExample (Low)");
} else process.exit(1);
`, { mode: 0o700 });
  run(["accounts", "add", "agy", "work", "--bin", bin]);
  run(["accounts", "add", "agy", "other", "--bin", bin]);
  const check = run(["doctor", "agy", "--account", "all", "--bin", bin]);
  assert.match(check, /agy\/work/);
  assert.match(check, /agy\/other/);
  assert.match(check, /1 models? available/);
  assert.match(run(["doctor", "agy", "--bin", bin]), /SKIP.*access/);
  const agy = join(root, "accounts", "agy");
  const saved = join(agy, readFileSync(join(agy, "work.profile"), "utf8").trim(), ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const original = JSON.parse(readFileSync(saved, "utf8"));
  assert.equal(original.token.refresh_token, "refresh");
  const doctor = ["doctor", "agy", "-a", "work", "--bin", bin];
  for (const [reason, detail] of [["401", "rejected"], ["network", "Network error"], ["403", "denied"], ["429", "rate limit"]]) {
    const input = JSON.stringify({ ...original, token: { ...original.token, access_token: reason } });
    writeFileSync(saved, input);
    assert.ok(run(doctor, false).includes(detail));
    assert.equal(readFileSync(saved, "utf8"), input);
  }
  original.token.expiry = new Date(0).toISOString();
  writeFileSync(saved, JSON.stringify(original));
  assert.match(run(doctor, false), /expired.*renewal not attempted/);
  writeFileSync(saved, "{invalid");
  assert.match(run(doctor, false), /unreadable/);
  const probes = readFileSync(join(root, "probes"), "utf8").trim().split("\n");
  assert.equal(probes.length, 6, "expired and malformed credentials must fail locally");
  assert.ok(probes.every(dir => !existsSync(dir)), "temporary profiles are removed on success and failure");
  assert.ok(!existsSync(join(root, "unsafe-check")));
  assert.equal(readdirSync(join(root, "accounts", "agy")).filter(x => !x.endsWith(".profile")).length, 2);
  run(["accounts", "rm", "codex", "办公"], false);
  assert.ok(existsSync(home));
  run(["accounts", "rm", "codex", "办公", "--yes"]);
  assert.ok(!existsSync(home));
  assert.ok(existsSync(auth));
});

function configFor(t: TestContext, provider: ProviderId): GatewayConfig {
  const root = temp(t);
  const accounts = ["a", "b"].map(label => {
    const home = join(root, label);
    mkdirSync(home);
    return { home, label };
  });
  return {
    provider, accounts, bin: join(root, "fake"), workspace: root, name: "test", host: "127.0.0.1",
    port: 0, token: null, model: "test", effort: null, remote: null, allowModelOverride: false,
    codexTransport: "exec", maxConcurrency: 2, extraArgs: [], timeoutSeconds: 10,
    maxPromptChars: 1024, keepaliveSeconds: 0, corsOrigins: [],
  };
}

// Neither subprocess may complete until its peer has started in the other profile.
for (const provider of ["agy", "codex", "claude", "cursor"] as const) {
  test(`${provider}: two profiles run concurrently with isolated credentials`, { timeout: 15000 }, async t => {
    const config = configFor(t, provider);
    const before = process.env.HOME;
    const env = accountEnv(provider, config.accounts[0])!;
    assert.equal(env.HOME, config.accounts[0].home);
    assert.ok("CLI2API_TOKEN" in env && env.CLI2API_TOKEN === undefined);
    writeFileSync(config.bin, `#!/usr/bin/env node
const fs = require('node:fs'), path = require("node:path"), e = process.env;
const provider = "${provider}", label = path.basename(e.HOME);
const send = o => console.log(JSON.stringify(o));
if(provider === "agy" && (e.AGY_CLI_FORCE_FILE_TOKEN_STORAGE !== "1" || !process.argv.includes("--no-server"))) process.exit(1);
if(provider === "codex" && e.CODEX_HOME !== e.HOME) process.exit(1);
if(provider === "claude" && e.CLAUDE_CONFIG_DIR !== path.join(e.HOME,".claude")) process.exit(1);
if(provider === "cursor" && e.GROK_HOME !== path.join(e.HOME,".grok")) process.exit(1);
function task() {
  fs.writeFileSync("started-" + label, "yes");
  const timer = setInterval(() => {
    if (!fs.existsSync("started-a") || !fs.existsSync("started-b")) return;
    clearInterval(timer);
    if(provider === "agy") send({event:"result",result:{status:"SUCCESS",response:label,conversation_id:"conversation-" + label}});
    else if(provider === "codex") send({type:"item.completed",item:{type:"agent_message",id:"1",text:label}});
    else send({type:"result",subtype:"success",result:label});
  }, 10);
}
if(provider === "agy") require("node:readline").createInterface({input:process.stdin}).on("line",task);
else task();
`, { mode: 0o700 });
    const records: RequestRecord[] = [];
    const app = createApp(config, createProvider(config), { onRequest: r => records.push(r) });
    const request = async (task: string) => {
      const isAgy = provider === "agy";
      const res = await app.request(isAgy ? "/v1/tasks" : "/v1/chat/completions", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(isAgy ? { task, session_id: task } : { messages: [{ role: "user", content: task }] }),
      });
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      return isAgy ? body.response : body.choices[0].message.content;
    };
    const pair = await Promise.all([request("left"), request("right")]);
    assert.deepEqual([...pair].sort(), ["a", "b"]);
    assert.deepEqual(records.map(r => r.account).sort(), ["a", "b"]);
    if (provider === "agy") {
      assert.equal(await request("right"), pair[1]);
      assert.equal(await request("left"), pair[0]);
    }
    assert.equal(process.env.HOME, before);
  });
}

test("Codex API binds sessions to accounts, refreshes once, and saves only local quota counters", async t => {
  const config = configFor(t, "codex");
  config.codexTransport = "api";
  const original = getGlobalDispatcher();
  const proxy = process.env.CLI2API_PROXY;
  process.env.CLI2API_PROXY = "off";
  const mock = new MockAgent();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.after(async () => {
    setGlobalDispatcher(original);
    if (proxy === undefined) delete process.env.CLI2API_PROXY;
    else process.env.CLI2API_PROXY = proxy;
    await mock.close();
  });
  const expired = "a." + Buffer.from('{"exp":1}').toString("base64url") + ".c";
  for (const { home, label } of config.accounts) {
    writeFileSync(join(home, "auth.json"), JSON.stringify({ tokens: { access_token: expired, refresh_token: "old-" + label } }));
    mock.get("https://auth.openai.com").intercept({ path: "/oauth/token", method: "POST", body: new RegExp("old-" + label) })
      .reply(200, { access_token: "fresh-" + label, refresh_token: "new-" + label }).delay(20);
  }
  const [a, b] = config.accounts;
  const refreshed = await Promise.all([a, b, a].map(x => getCodexCredentials(x.home)));
  assert.deepEqual(refreshed.map(x => x.token), ["fresh-a", "fresh-b", "fresh-a"]);
  const key = "cache";
  const index = stableAccountIndex(key, 2);
  const preferred = config.accounts[index];
  const endpoint = mock.get("https://chatgpt.com");
  const expected = (label: string) => ({
    path: "/backend-api/codex/responses", method: "POST",
    headers: { authorization: "Bearer fresh-" + label, session_id: key },
  });
  endpoint.intercept(expected(preferred.label)).reply(429, "limit");
  endpoint.intercept(expected(config.accounts[1-index].label)).reply(200,
    'data: {"type":"response.output_text.delta","delta":"ok"}\n\n',
    { headers: { "x-codex-primary-used-percent": "30", "x-codex-primary-window-minutes": "300" } });
  const records: RequestRecord[] = [];
  const app = createApp(config, createProvider(config), { onRequest: r => records.push(r) });
  const res = await app.request("/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json", "x-session-id": key },
    body: JSON.stringify({ messages: [{ role: "user", content: "hello" }] }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).choices[0].message.content, "ok");
  assert.equal(records[0].account, config.accounts[1-index].label);
  assert.match(readCodexQuota(config.accounts[1-index].home)!, /5h 30%/);
  mock.assertNoPendingInterceptors();
});
