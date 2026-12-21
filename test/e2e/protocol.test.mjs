/**
 * L1 — protocol / events E2E (no real core, no LLM).
 * Real viewer + real agent, fake core gateway, scripted local adapter.
 * Drives only the browser-facing /api/* surface.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

import { runCommand, waitTurnEnd } from "./harness/api.mjs";
import { startStack } from "./harness/stack.mjs";

let stack;
let stopped = false;

before(async () => {
  stack = await startStack({ adapter: "scripted", core: "fake", fakeDelayMs: 220 });
});

after(async () => {
  if (!stopped && stack) await stack.stop();
});

test("handshake: AAP v1, boot, static build, no LLM traffic", async () => {
  assert.equal(stack.ready.protocol, "aap/1");
  assert.equal(stack.ready.adapter.ok, true);
  assert.equal(stack.ready.core.id, "fake");

  const boot = (await stack.client.json("/boot")).body;
  assert.equal(boot.ok, true);
  assert.equal(boot.devVersion, "v1.0");
  assert.equal(boot.agentProvider.id, "scripted");
  assert.ok(boot.auditFile.startsWith(stack.auditDir));

  const page = await fetch(stack.base);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('id="root"'), "real built UI, not the placeholder page");
  assert.ok(page.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
  assert.equal((await fetch(`${stack.base}/assets/index.js.map`)).status, 404);

  stack.assertNoLlmTraffic();
});

test("route table + gate: 10 v2.0 routes, retired endpoints 404, security headers", async () => {
  const c = stack.client;

  assert.equal((await fetch(`${stack.base}/api/boot`)).status, 403, "missing token");
  assert.equal((await fetch(`${stack.base}/api/boot?token=${stack.token}`)).status, 403, "query token rejected");
  const cross = await c.request("/boot", { headers: { origin: "http://evil.example" } });
  assert.equal((await cross.json()).code, "FORBIDDEN_ORIGIN");
  const crossSite = await c.request("/boot", { headers: { "sec-fetch-site": "cross-site" } });
  assert.equal((await crossSite.json()).code, "FORBIDDEN_ORIGIN");
  const plain = await fetch(`${stack.base}/api/info`, {
    method: "POST",
    headers: { "x-ait-token": stack.token, "content-type": "text/plain" },
    body: JSON.stringify({ type: "state" }),
  });
  assert.equal(plain.status, 415, "mutations must be JSON");

  // The forwarder destroys the socket as soon as the cap is exceeded; a
  // 413 response or a closed connection are both valid refusals.
  let bigStatus = null;
  try {
    bigStatus = (await c.request("/info", {
      method: "POST",
      body: { type: "state", pad: "x".repeat(2 * 1024 * 1024) },
    })).status;
  } catch {
    // socket closed by design
  }
  assert.ok(bigStatus === 413 || bigStatus === null, `unexpected oversized-body response: ${bigStatus}`);
  assert.equal((await c.json("/commands")).body.ok, true, "viewer still healthy after the body cap");

  for (const p of ["/health", "/exec", "/write/chunk", "/acceptance/run", "/specgraph?v=v1", "/impact", "/chat/sessions/x/commit", "/chat/sessions/x/resume", "/chat/sessions/x/abort"]) {
    assert.equal((await c.request(p)).status, 404, `retired endpoint ${p}`);
  }
  assert.equal((await c.request("/boot", { method: "DELETE", forceJson: true })).status, 405);

  const commands = (await c.json("/commands")).body;
  assert.ok(commands.ok && commands.commands.length > 10);

  const infoTypes = ["state", "versions", "graph", "relations", "deps", "impact", "search", "summary", "validate"];
  for (const type of infoTypes) {
    const r = await c.json("/info", { method: "POST", body: { type, params: { version: "v1.0", chunk: "[PRD]-demo", query: "demo", scope: "all" } } });
    assert.equal(r.body.ok, true, `/info ${type}: ${JSON.stringify(r.body)}`);
  }
  const bad = await c.json("/info", { method: "POST", body: { type: "not-a-type", params: {} } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "BAD_ARGS");
});

test("sessions + SSE: multi-end broadcast, tools, seq, busy, abort, afterSeq replay, resume", async () => {
  const c = stack.client;
  const open = (await c.json("/chat/sessions", { method: "POST", body: {} })).body;
  assert.equal(open.ok, true);
  const sid = open.sessionId;
  const a = await c.openEvents(sid);
  const b = await c.openEvents(sid);

  // scripted adapter emits tool_use / tool_denied for the TOOLS keyword
  const r1 = await c.deliver(sid, "TOOLS please");
  assert.equal(r1.accepted, true);
  const input = await a.waitUntil((e) => e.type === "user_input");
  assert.equal(input.seq, r1.seq);
  await a.waitUntil((e) => e.type === "done");
  await b.waitUntil((e) => e.type === "done");
  assert.equal(a.events[0].type, "ready");
  assert.equal(b.events[0].type, "ready");
  assert.ok(a.events.some((e) => e.type === "tool_use" && e.name === "read"));
  assert.ok(a.events.some((e) => e.type === "tool_denied" && e.name === "bash"));
  assert.ok(a.events.some((e) => e.type === "text_delta" && typeof e.turnId === "number"));
  const seqs = a.events.filter((e) => typeof e.seq === "number").map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), "seq is monotonic");
  const delta = a.events.find((e) => e.type === "text_delta");
  assert.equal(delta.offset, 0);

  // busy: one turn still running, second delivery is rejected and broadcast
  const first = await c.deliver(sid, "one");
  assert.equal(first.ok, true);
  const conflict = await c.deliver(sid, "too soon");
  assert.equal(conflict.code, "TURN_IN_PROGRESS");
  const busy = await b.waitUntil((e) => e.type === "busy" && e.seq > first.seq);
  assert.equal(busy.code, "TURN_IN_PROGRESS");
  await a.waitUntil((e) => e.type === "done" && e.seq > busy.seq);

  // abort is a control command: it jumps the queue and ends the turn aborted
  const slow = await c.deliver(sid, "slow turn");
  assert.equal(slow.ok, true);
  const abortReceipt = await c.deliver(sid, "/ait abort");
  assert.equal(abortReceipt.control, "abort");
  const aborted = await a.waitUntil((e) => e.type === "done" && e.aborted === true);
  assert.ok(aborted, "abort produces an aborted done");

  // afterSeq: HTTP catch-up and an atomic SSE replay reconstruct the same text
  const cursor = a.events.find((e) => e.type === "user_input" && e.text === "one").seq;
  const missed = (await c.json(`/chat/sessions/${sid}/messages?afterSeq=${cursor}`)).body;
  assert.ok(missed.events.every((e) => e.seq > cursor));
  assert.ok(missed.events.some((e) => e.type === "done"));

  a.close();
  const recon = await c.openEvents(`${sid}/events?afterSeq=${cursor}`);
  await recon.waitUntil((e) => e.type === "done");
  assert.equal(recon.events[0].type, "ready");
  assert.ok(recon.events.slice(1).filter((e) => typeof e.seq === "number").every((e) => e.seq > cursor));
  const replay = recon.events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
  const live = b.events.filter((e) => e.type === "text_delta" && e.seq > cursor).map((e) => e.text).join("");
  assert.ok(replay.length > 0);
  assert.equal(replay, live, "replay matches the live turn text exactly");

  const history = (await c.json("/chat/sessions")).body;
  assert.ok(history.sessions.some((s) => s.id === sid));
  const transcript = (await c.json(`/chat/sessions/${sid}/messages`)).body;
  assert.equal(transcript.messages[0].role, "user");

  const closed = (await c.json(`/chat/sessions/${sid}/close`, { method: "POST", body: {} })).body;
  assert.equal(closed.closed, true);
  await b.waitUntil((e) => e.type === "closed");
  await recon.waitUntil((e) => e.type === "closed");
  assert.equal((await c.request(`/chat/sessions/${sid}`)).status, 404);
  const resumed = (await c.json("/chat/sessions", { method: "POST", body: { resumeOf: sid } })).body;
  assert.equal(resumed.ok, true, "history session can be resumed");
});

test("commands: confirmToken is one-shot and bound to exact args", async () => {
  const c = stack.client;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);

  const first = await c.deliver(sid, "/ait prd confirm --version v1.0");
  assert.equal(first.ok, true);
  const cr = await sub.waitUntil((e) => e.type === "confirm_required" && e.command === "prd confirm");
  assert.match(cr.confirmToken, /^[0-9a-f]{32}$/);
  await waitTurnEnd(sub, first, 0);

  // replay the token on a different command → rejected, token burned
  const wrong = await c.deliver(sid, `/ait prd revert --version v1.0 --confirm-token ${cr.confirmToken}`);
  assert.equal(wrong.ok, true, "delivery receipt still succeeds");
  const err = await sub.waitUntil((e) => e.type === "error" && e.code === "BAD_ARGS");
  assert.ok(err, "cross-command replay is refused");
  await waitTurnEnd(sub, wrong, 0);

  // a fresh token resolves and executes
  const again = await runCommand(c, sub, sid, "/ait prd confirm --version v1.0", "prd confirm");
  assert.ok(again.confirm, "needsConfirm emits a card");
  await sub.waitUntil((e) => e.type === "confirm_resolved");
  assert.equal(again.result.ok, true);

  // /ait write (manual two-stage chunk write) + read-only commands
  const written = await runCommand(
    c, sub, sid,
    '/ait write prd [PRD]-demo --version v1.0 --action add --content "手填内容"',
    "write",
  );
  assert.ok(written.confirm);
  assert.equal(written.result.ok, true, JSON.stringify(written.result));

  const state = await runCommand(c, sub, sid, "/ait state", "state");
  assert.equal(state.result.ok, true);
  const search = await runCommand(c, sub, sid, "/ait search demo", "search");
  assert.equal(search.result.ok, true);
});

test("discussion two-phase: background → direct-land; token drift voids the draft", async () => {
  const c = stack.client;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);

  const r = await c.deliver(sid, '/ait prd create "请生成草稿 DRAFT TOOLS"');
  assert.equal(r.accepted, true);
  await sub.waitUntil((e) => e.type === "done");
  const types = sub.events.filter((e) => e.seq >= r.seq).map((e) => e.type);
  assert.deepEqual(types.slice(0, 3), ["user_input", "command_started", "background"]);
  const background = sub.events.find((e) => e.type === "background");
  assert.equal(background.task.target, "[PRD]-demo");
  assert.ok(sub.events.some((e) => e.type === "draft" && e.markdown.includes("target_file: src/demo.py")));
  // v3：草稿直写版本工作区（draft_written 回执含 core 落盘结果与 phase）
  const landed = sub.events.find((e) => e.type === "draft_written");
  assert.ok(landed, `expected draft_written in ${types.join(",")}`);
  assert.equal(landed.kind, "chunk");
  assert.equal(landed.data?.file, "prd/[PRD]-demo");

  // 草稿已直写：/ait commit 无草稿可采纳（保留为显式重试路径）
  const committed = await runCommand(c, sub, sid, "/ait commit", "commit");
  assert.ok(committed.confirm, "commit needs a second confirmation");
  assert.equal(committed.result.code, "NO_DRAFT", JSON.stringify(committed.result));

  // DRIFT flips the fake gateway token from inside the scripted adapter;
  // the same turn's direct-land re-prepare is now stale → draft voided
  const drift = await c.deliver(sid, "DRAFT DRIFT");
  await sub.waitUntil((e) => e.type === "done" && e.seq > drift.seq);
  const staleErr = sub.events.filter((e) => e.seq > drift.seq && e.type === "error").at(-1);
  assert.equal(staleErr?.code, "CONTEXT_TOKEN_STALE", JSON.stringify(sub.events.filter((e) => e.seq > drift.seq).map((e) => e.type)));
  assert.ok(!sub.events.some((e) => e.seq > drift.seq && e.type === "draft"), "voided draft is not re-shown");

  stack.assertNoLlmTraffic({ minPrompts: 1 });
});

test("audit + graceful shutdown: JSONL, no secrets, both processes exit 0", async () => {
  const text = stack.auditText();
  const lines = text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.cmd === "GET /aap/v1/boot" && l.kind === "read"));
  assert.ok(lines.some((l) => l.kind === "write"), "POST writes are audited");
  assert.ok(!text.includes(stack.secret) && !text.includes(stack.token));

  stack.assertNoLlmTraffic({ minPrompts: 1 });
  await stack.stop();
  stopped = true;
  assert.equal(stack.web.exitCode, 0);
  assert.equal(stack.agent.exitCode, 0);
});
