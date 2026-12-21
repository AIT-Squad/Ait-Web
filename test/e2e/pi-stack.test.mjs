/**
 * L3 — real pi LlmAdapter in the full stack, driven by a local mock SDK.
 * Exercises the read-only tool guard, event mapping and JSONL session store
 * without loading the pi host package or issuing any network request.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { runCommand } from "./harness/api.mjs";
import { MOCK_PI_SDK } from "./harness/paths.mjs";
import { startStack } from "./harness/stack.mjs";

let stack;

before(async () => {
  stack = await startStack({ adapter: "pi", core: "fake", fakeDelayMs: 0 });
});

after(async () => {
  if (stack) await stack.stop();
});

test("pi adapter + mock SDK: tool events, draft, done, history and no network", async () => {
  const c = stack.client;
  assert.equal(stack.ready.adapter.id, "pi");
  assert.equal(stack.ready.adapter.ok, true, JSON.stringify(stack.ready.adapter));
  assert.equal(stack.env.AIT_PI_SDK, MOCK_PI_SDK);

  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  assert.match(sid, /^pi-e2e-/);
  const sub = await c.openEvents(sid);

  // A discussion task is required for the agent to extract a chunk draft.
  const receipt = await c.deliver(sid, '/ait prd create "TOOLS DRAFT please"');
  assert.equal(receipt.accepted, true);
  await sub.waitUntil((e) => e.type === "done" && e.seq > receipt.seq);
  assert.equal(sub.events.find((e) => e.type === "background").task.target, "[PRD]-demo");

  const use = sub.events.find((e) => e.type === "tool_use");
  assert.equal(use?.name, "read", "read-only tool_use is mapped");
  const denied = sub.events.find((e) => e.type === "tool_denied");
  assert.equal(denied?.name, "bash", "write/exec tool is denied by the guard");
  assert.match(denied.reason, /read-only|denied/i);
  assert.ok(sub.events.some((e) => e.type === "text_delta"));
  const draft = sub.events.find((e) => e.type === "draft");
  assert.ok(draft && draft.markdown.includes("target_file: src/demo.ts"), "fence extracted into a draft");

  // the pi adapter's own session store is on disk inside our temp workspace
  const sessionFiles = fs.readdirSync(stack.sessionsDir).filter((f) => f.endsWith(".jsonl"));
  assert.ok(sessionFiles.length > 0, "pi JSONL session file created");
  const transcript = fs.readFileSync(path.join(stack.sessionsDir, sessionFiles[0]), "utf8");
  assert.ok(transcript.includes("ait-meta"), "session meta entry persisted");

  const history = (await c.json("/chat/sessions")).body;
  assert.ok(history.sessions.some((s) => s.id === sid), "pi listSessions reaches /api");
  const messages = (await c.json(`/chat/sessions/${sid}/messages`)).body;
  assert.equal(messages.messages[0].role, "user");
  assert.ok(messages.messages.some((m) => m.role === "assistant"));

  // commands still work with a real adapter and a fake core gateway
  const state = await runCommand(c, sub, sid, "/ait state", "state");
  assert.equal(state.result.ok, true);

  stack.assertNoLlmTraffic({ minPrompts: 1 });
});

test("graceful shutdown with the pi adapter", async () => {
  await stack.stop();
  stack = null;
});
