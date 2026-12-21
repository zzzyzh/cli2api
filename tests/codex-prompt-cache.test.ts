import assert from "node:assert/strict";
import test from "node:test";
import { buildCodexPayload, deriveStableSessionId, stableAccountIndex } from "../src/providers/codex-responses.js";
import type { ChatMessage } from "../src/lib/openai-compat.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test("deriveStableSessionId stays identical across growing multi-turn messages", () => {
  const tools = [{ type: "function", function: { name: "write_file", parameters: { type: "object" } } }];
  const turn1: ChatMessage[] = [
    { role: "system", content: "You are a Blender 3D scene architect." },
    { role: "user", content: "Build Mont-Saint-Michel Abbey at low tide." },
  ];
  const turn2: ChatMessage[] = [
    ...turn1,
    { role: "assistant", content: "Creating scene plan." },
    { role: "tool", content: '{"ok":true}', tool_call_id: "call_1" } as ChatMessage,
  ];
  const turn3: ChatMessage[] = [
    ...turn2,
    { role: "assistant", content: "Rendering check." },
    { role: "user", content: [{ type: "text", text: "Looks great, refine spire." }] },
  ];

  const k1 = deriveStableSessionId({ model: "gpt-6.2-sol", effort: "high", instructions: "inst", messages: turn1, tools });
  const k2 = deriveStableSessionId({ model: "gpt-6.2-sol", effort: "high", instructions: "inst", messages: turn2, tools });
  const k3 = deriveStableSessionId({ model: "gpt-6.2-sol", effort: "high", instructions: "inst", messages: turn3, tools });

  assert.match(k1, UUID_RE);
  assert.equal(k1, k2);
  assert.equal(k2, k3);
});

test("deriveStableSessionId distinguishes different user prompts and models", () => {
  const baseSys: ChatMessage = { role: "system", content: "Shared system prompt" };
  const kA = deriveStableSessionId({
    model: "gpt-6.2-sol",
    effort: "high",
    messages: [baseSys, { role: "user", content: "Scene A: Kyoto Torii" }],
  });
  const kB = deriveStableSessionId({
    model: "gpt-6.2-sol",
    effort: "high",
    messages: [baseSys, { role: "user", content: "Scene B: Venice Rialto" }],
  });
  const kC = deriveStableSessionId({
    model: "gpt-6.1-terra",
    effort: "high",
    messages: [baseSys, { role: "user", content: "Scene A: Kyoto Torii" }],
  });

  assert.notEqual(kA, kB);
  assert.notEqual(kA, kC);
});

test("buildCodexPayload and stableAccountIndex preserve sticky prompt_cache_key", () => {
  const sessionId = deriveStableSessionId({
    model: "gpt-6.2-sol",
    effort: "high",
    messages: [
      { role: "system", content: "System" },
      { role: "user", content: "User prompt" },
    ],
  });
  const payload = buildCodexPayload({
    model: "gpt-6.2-sol",
    effort: "high",
    instructions: "You are a helpful assistant.",
    messages: [{ role: "user", content: "User prompt" }],
    tools: [],
    sessionId,
  });
  assert.equal(payload.prompt_cache_key, sessionId);
  const idx1 = stableAccountIndex(sessionId, 4);
  const idx2 = stableAccountIndex(sessionId, 4);
  assert.equal(idx1, idx2);
  assert.ok(idx1 >= 0 && idx1 < 4);
});
