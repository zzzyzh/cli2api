import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { GatewayConfig } from "../src/config.js";
import { ClaudeProvider } from "../src/providers/claude.js";
import { createApp } from "../src/server.js";

test("Claude stream keeps sending SSE heartbeats while internal events arrive", { timeout: 10000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-heartbeat-"));
  const fakeClaude = join(dir, "claude");
  writeFileSync(fakeClaude, `#!/bin/sh
cat >/dev/null
i=0
while [ "$i" -lt 15 ]; do
  printf '%s\\n' '{"type":"system","subtype":"progress"}'
  sleep 0.2
  i=$((i + 1))
done
printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"MOCK_DONE"}]}}'
printf '%s\\n' '{"type":"result","subtype":"success","result":"MOCK_DONE"}'
`);
  chmodSync(fakeClaude, 0o700);

  const config: GatewayConfig = {
    name: "test",
    provider: "claude",
    model: "mock",
    effort: null,
    host: "127.0.0.1",
    port: 0,
    token: null,
    allowModelOverride: false,
    bin: fakeClaude,
    extraArgs: [],
    workspace: dir,
    remote: null,
    codexTransport: "api",
    accounts: [],
    timeoutSeconds: 10,
    maxConcurrency: 1,
    keepaliveSeconds: 1,
    maxPromptChars: 100_000,
    corsOrigins: [],
  };

  try {
    const app = createApp(config, new ClaudeProvider(config));
    const response = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: "mock", messages: [{ role: "user", content: "mock" }], stream: true }),
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    const firstPing = body.indexOf(": ping\n\n");
    const result = body.indexOf("MOCK_DONE");
    assert.ok(firstPing > 0, "expected an SSE heartbeat before the result");
    assert.ok(result > firstPing, "heartbeat should arrive while Claude is emitting internal events");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
