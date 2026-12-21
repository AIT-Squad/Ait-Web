/**
 * ait-web as a pure forwarder: a fake AAP upstream records what it gets.
 * Route table mapping, unlisted paths, header hygiene, SSE pass-through,
 * subscription disconnect, AGENT_UNAVAILABLE.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { after, before, test } from "node:test";

import { createAgentClient, parseAgentUrl } from "../server/agent-client.mjs";
import { ROUTES, resolveRoute } from "../server/api-contract.mjs";
import { createRouter } from "../server/router.mjs";

const SECRET = "k".repeat(32);
const TOKEN = "t".repeat(32);
const seen = [];
let upstream;
let web;
let base;
let sseAborted = null;

function listen(server) {
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
}

before(async () => {
  upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, headers: req.headers, body });
      // v2.0 delivery: POST messages answers with a receipt only (JSON)
      if (req.method === "POST" && /\/aap\/v1\/sessions\/[^/]+\/messages$/.test(req.url)) {
        res.writeHead(202, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepted: true, seq: 7 }));
        return;
      }
      // v2.0 subscription: GET events is an SSE stream
      if (req.method === "GET" && /\/aap\/v1\/sessions\/[^/]+\/events$/.test(req.url)) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ type: "user_input", text: "a", seq: 1 })}\n\n`);
        if (body.includes("hang") || req.url.includes("hang")) {
          sseAborted = new Promise((r) => res.on("close", () => r(true)));
          return; // never ends — the browser will disconnect
        }
        res.end(`data: ${JSON.stringify({ type: "done", text: "a", seq: 2 })}\n\n`);
        return;
      }
      res.writeHead(req.url.includes("conflict") ? 409 : 200, { "content-type": "application/json", "set-cookie": "x=1" });
      res.end(JSON.stringify({ ok: true, echo: req.url }));
    });
  });
  const upPort = await listen(upstream);
  const agent = createAgentClient({ url: `http://127.0.0.1:${upPort}`, secret: SECRET });
  const router = createRouter({ token: TOKEN, distDir: null, agent });
  web = http.createServer((req, res) => void router.handle(req, res));
  base = `http://127.0.0.1:${await listen(web)}`;
});

after(() => {
  web?.close();
  upstream?.close();
});

const api = (p, { method = "GET", body, headers = {}, signal } = {}) =>
  fetch(`${base}/api${p}`, {
    method,
    signal,
    headers: { "x-ait-token": TOKEN, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

test("contract: ait-web and ait-agent agree on the protocol (test-only import)", async () => {
  const aap = await import("../../ait-agent/src/protocol/aap.mjs");
  const { AGENT_PROTOCOL, AGENT_PREFIX } = await import("../server/api-contract.mjs");
  assert.equal(AGENT_PROTOCOL, aap.PROTOCOL_VERSION);
  assert.equal(AGENT_PREFIX, aap.API_PREFIX);
});

test("agent URL must be loopback http", () => {
  assert.equal(parseAgentUrl("http://127.0.0.1:9").port, 9);
  for (const bad of ["http://10.0.0.1:80", "https://127.0.0.1:1", "http://127.0.0.1", "http://evil.com:80", "http://127.0.0.1:1/x", "http://u@127.0.0.1:1"]) {
    assert.throws(() => parseAgentUrl(bad), undefined, bad);
  }
});

test("route table resolves only declared shapes (v2.0)", () => {
  const q = new URLSearchParams("afterSeq=3&evil=1");
  assert.equal(resolveRoute("GET", "/api/info", q).error, "METHOD_NOT_ALLOWED"); // info is POST
  const r = resolveRoute("POST", "/api/info", q);
  assert.equal(r.upstreamPath, "/aap/v1/info");
  const ev = resolveRoute("GET", "/api/chat/sessions/abc-1/events", q);
  assert.equal(ev.route.stream, true, "events is the stream route");
  // v2.1: afterSeq is forwarded (reconnect replay); other params still dropped
  assert.equal(ev.upstreamPath, "/aap/v1/sessions/abc-1/events?afterSeq=3");
  const msg = resolveRoute("GET", "/api/chat/sessions/abc-1/messages", q);
  assert.equal(msg.upstreamPath, "/aap/v1/sessions/abc-1/messages?afterSeq=3", "afterSeq is forwarded");
  const post = resolveRoute("POST", "/api/chat/sessions/abc-1/messages", q);
  assert.equal(post.route.stream, undefined, "delivery is a plain JSON POST now");
  assert.equal(resolveRoute("GET", "/api/chat/sessions/a.b/messages", q).error, "NOT_FOUND");
  assert.equal(resolveRoute("DELETE", "/api/boot", q).error, "METHOD_NOT_ALLOWED");
  assert.equal(resolveRoute("GET", "/api/../aap/v1/health", q).error, "NOT_FOUND");
  // v2.0: the former bypass endpoints no longer exist
  for (const p of ["/api/exec", "/api/write/chunk", "/api/acceptance/run", "/api/specgraph", "/api/impact", "/api/chat/sessions/x/commit", "/api/chat/sessions/x/resume", "/api/chat/sessions/x/abort"]) {
    assert.equal(resolveRoute("POST", p, q).error, "NOT_FOUND", p);
    assert.equal(resolveRoute("GET", p, q).error, "NOT_FOUND", p);
  }
  for (const r of ROUTES) assert.ok(r.upstream.startsWith("/"), r.path);
});

test("forwarding injects the secret and never leaks browser headers", async () => {
  seen.length = 0;
  const res = await api("/info", { method: "POST", body: { type: "state" }, headers: { cookie: "sid=1" } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("set-cookie"), null, "upstream cookies dropped");
  assert.equal((await res.json()).echo, "/aap/v1/info");
  const h = seen[0].headers;
  assert.equal(h["x-aap-secret"], SECRET);
  assert.equal(h["x-ait-token"], undefined);
  assert.equal(h.cookie, undefined);
  assert.equal(h.origin, undefined);
});

test("POST bodies and upstream statuses pass through", async () => {
  seen.length = 0;
  const res = await api("/info", { method: "POST", body: { type: "state", params: {} } });
  assert.equal(res.status, 200);
  assert.equal(seen[0].url, "/aap/v1/info");
  assert.deepEqual(JSON.parse(seen[0].body), { type: "state", params: {} });
  assert.equal((await api("/nope")).status, 404);
  assert.equal((await fetch(`${base}/api/boot`)).status, 403, "gate before forwarding");
});

test("delivery is a plain JSON receipt; events stream and drop on disconnect", async () => {
  // POST messages → 202 receipt, no SSE on this request
  const receipt = await api("/chat/sessions/s1/messages", { method: "POST", body: { text: "hi" } });
  assert.equal(receipt.status, 202);
  assert.deepEqual(await receipt.json(), { ok: true, accepted: true, seq: 7 });
  assert.match(receipt.headers.get("content-type"), /json/);

  // GET events → SSE pass-through
  const ok = await api("/chat/sessions/s1/events");
  assert.match(ok.headers.get("content-type"), /event-stream/);
  assert.match(await ok.text(), /"done"/);

  // browser disconnect only drops that subscription end (upstream sees close)
  const ctrl = new AbortController();
  const res = await api("/chat/sessions/hang/events", { headers: {}, signal: ctrl.signal });
  const reader = res.body.getReader();
  await reader.read();
  ctrl.abort();
  await reader.read().catch(() => {});
  assert.equal(await Promise.race([sseAborted, new Promise((r) => setTimeout(() => r(false), 3000))]), true);
});

test("agent down → 502 AGENT_UNAVAILABLE", async () => {
  const dead = createAgentClient({ url: "http://127.0.0.1:1", secret: SECRET });
  const router = createRouter({ token: TOKEN, distDir: null, agent: dead });
  const server = http.createServer((req, res) => void router.handle(req, res));
  const port = await listen(server);
  const res = await fetch(`http://127.0.0.1:${port}/api/boot`, { headers: { "x-ait-token": TOKEN } });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).code, "AGENT_UNAVAILABLE");
  server.close();
});

// ── v3 第 4/8 条：messages POST 上的 confirmGate 硬门禁 ────────────────────

test("confirmGate：差集未清空的层 confirm 被拦截，不达 agent；其余消息照常转发", async () => {
  const gateCalls = [];
  const upstreamSeen = [];
  const up = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      upstreamSeen.push({ method: req.method, url: req.url, body });
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: true, seq: 9 }));
    });
  });
  const agent = createAgentClient({ url: `http://127.0.0.1:${await listen(up)}`, secret: SECRET });
  const workflow = {
    confirmGate: async ({ text } = {}) => {
      gateCalls.push(text);
      if (typeof text === "string" && text.startsWith("/ait fsd confirm")) {
        return { ok: false, code: "WORKFLOW_GATE_BLOCKED", layer: "fsd", error: "还有 1 个需求条目未拆分设计", pending: [{ id: "[PRD]-demo:login", title: "" }] };
      }
      return { ok: true, matched: true };
    },
  };
  const router = createRouter({ token: TOKEN, distDir: null, agent, workflow });
  const server = http.createServer((req, res) => void router.handle(req, res));
  const gateBase = `http://127.0.0.1:${await listen(server)}`;
  try {
    const post = (p, body) =>
      fetch(`${gateBase}/api${p}`, {
        method: "POST",
        headers: { "x-ait-token": TOKEN, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // 阻塞：200 + ok:false，agent 收不到该投递
    const blocked = await post("/chat/sessions/s1/messages", { text: "/ait fsd confirm --version v1.0" });
    assert.equal(blocked.status, 200);
    const bj = await blocked.json();
    assert.equal(bj.ok, false);
    assert.equal(bj.code, "WORKFLOW_GATE_BLOCKED");
    assert.equal(upstreamSeen.length, 0);

    // 放行：原样转发 agent，receipt 透传
    const pass = await post("/chat/sessions/s1/messages", { text: "正常聊天" });
    assert.equal(pass.status, 202);
    assert.deepEqual(await pass.json(), { ok: true, accepted: true, seq: 9 });
    assert.equal(upstreamSeen.length, 1);
    assert.equal(upstreamSeen[0].url, "/aap/v1/sessions/s1/messages");
    assert.deepEqual(JSON.parse(upstreamSeen[0].body), { text: "正常聊天" });
    assert.deepEqual(gateCalls, ["/ait fsd confirm --version v1.0", "正常聊天"]);
  } finally {
    server.close();
    up.close();
  }
});

test("本地编排路由：持锁期间（RUN_ACTIVE / AUTO_ACTIVE）的写请求回 409，其余业务拒绝仍回 200", async () => {
  const results = {
    status: async () => ({ ok: true, mode: "manual", run: null, log: [], state: { step: 1 } }),
    step: async ({ action }) => (action === "gen-fsd" ? { ok: true, state: { step: 3 } } : { ok: false, code: action === "continue" ? "RUN_ACTIVE" : "AUTO_ACTIVE", error: "busy", state: { step: 3, busy: true } }),
    chunk: async () => ({ ok: false, code: "WORKFLOW_GATE_BLOCKED", error: "gate", state: { step: 3 } }),
    setMode: async ({ mode }) => (mode === "auto" ? { ok: false, code: "PRD_NOT_READY", error: "prd", state: { step: 1 } } : { ok: true, mode: "manual", state: { step: 1 } }),
    session: async ({ sessionId }) => (sessionId === "s-vis" ? { ok: true, sessionId } : { ok: false, code: "BAD_SESSION", error: "sessionId 非法" }),
  };
  const up = http.createServer((req, res) => { req.on("data", () => {}); req.on("end", () => { res.writeHead(500); res.end(); }); });
  const agent = createAgentClient({ url: `http://127.0.0.1:${await listen(up)}`, secret: SECRET });
  const router = createRouter({ token: TOKEN, distDir: null, agent, workflow: results });
  const server = http.createServer((req, res) => void router.handle(req, res));
  const b = `http://127.0.0.1:${await listen(server)}`;
  const post = async (p, body) => {
    const res = await fetch(`${b}/api${p}`, { method: "POST", headers: { "x-ait-token": TOKEN, "content-type": "application/json" }, body: JSON.stringify(body) });
    return [res.status, await res.json()];
  };
  try {
    assert.equal((await fetch(`${b}/api/workflow/status`, { headers: { "x-ait-token": TOKEN } })).status, 200);
    let [status, body] = await post("/workflow/step", { action: "gen-fsd" });
    assert.deepEqual([status, body.ok], [200, true]);
    [status, body] = await post("/workflow/step", { action: "continue" });
    assert.deepEqual([status, body.code, body.state.step], [409, "RUN_ACTIVE", 3], "单工作流：执行中回 409");
    [status, body] = await post("/workflow/step", { action: "discard" });
    assert.deepEqual([status, body.code], [409, "AUTO_ACTIVE"], "自动优先：自动中回 409");
    [status, body] = await post("/workflow/chunk", { action: "decompose", chunkId: "[FSD]-demo" });
    assert.deepEqual([status, body.code], [200, "WORKFLOW_GATE_BLOCKED"], "门禁拒绝保持 200 + ok:false");
    [status, body] = await post("/workflow/mode", { mode: "auto" });
    assert.deepEqual([status, body.code], [200, "PRD_NOT_READY"]);
    [status, body] = await post("/workflow/mode", { mode: "manual" });
    assert.deepEqual([status, body.ok], [200, true]);
    assert.equal((await post("/workflow/mode", {}))[0], 200, "业务校验失败（BAD_MODE）不是互斥拒绝");
    // 第九版本：登记可见会话的本地路由（只登记 id，不转发 agent）
    [status, body] = await post("/workflow/session", { sessionId: "s-vis" });
    assert.deepEqual([status, body], [200, { ok: true, sessionId: "s-vis" }]);
    [status, body] = await post("/workflow/session", { sessionId: "bad id!" });
    assert.deepEqual([status, body.code], [200, "BAD_SESSION"]);
  } finally {
    server.close();
    up.close();
  }
});

test("confirmGate：未配置 workflow 时 messages POST 保持纯转发", async () => {
  const upstreamSeen = [];
  const up = http.createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      upstreamSeen.push(req.url);
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, accepted: true, seq: 10 }));
    });
  });
  const agent = createAgentClient({ url: `http://127.0.0.1:${await listen(up)}`, secret: SECRET });
  const router = createRouter({ token: TOKEN, distDir: null, agent });
  const server = http.createServer((req, res) => void router.handle(req, res));
  const b = `http://127.0.0.1:${await listen(server)}`;
  try {
    const res = await fetch(`${b}/api/chat/sessions/s1/messages`, {
      method: "POST",
      headers: { "x-ait-token": TOKEN, "content-type": "application/json" },
      body: JSON.stringify({ text: "/ait fsd confirm" }),
    });
    assert.equal(res.status, 202);
    assert.equal(upstreamSeen.length, 1);
  } finally {
    server.close();
    up.close();
  }
});
