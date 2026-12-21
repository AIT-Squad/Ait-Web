/**
 * e2e smoke: real ait-agent (fake adapter + fake core gateway) + real ait-web
 * viewer, driven only through the browser-facing /api/* surface.
 *
 * v2.0 model: boot + getInfo → gate → delivery receipts + events
 * subscriptions → session commands (confirmToken round-trip, /ait write,
 * /ait commit, busy conflicts, afterSeq catch-up) → history + resumeOf →
 * graceful SIGTERM (web stores nothing).
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..", "..");
const VIEWER = path.join(HERE, "..", "bin", "viewer.mjs");
const AGENT = path.join(ROOT, "ait-agent", "bin", "ait-agent.mjs");
const SECRET = "e".repeat(32);

let agent;
let web;
let base;
let token;
let auditDir;
const subs = [];

function readLine(proc, pick, label) {
  return new Promise((resolve, reject) => {
    let out = "";
    const timer = setTimeout(() => reject(new Error(`${label} did not start: ${out}`)), 15000);
    proc.stdout.on("data", (b) => {
      out += b;
      for (const line of out.split("\n")) {
        const v = pick(line);
        if (v) {
          clearTimeout(timer);
          resolve(v);
          return;
        }
      }
    });
  });
}

before(async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "ait-e2e-proj-"));
  fs.mkdirSync(path.join(project, "project-docs"));
  auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-e2e-audit-"));
  const env = { ...process.env, AIT_AGENT_SECRET: SECRET, AIT_AGENT_AUDIT_DIR: auditDir, AIT_WEB_TOKEN: "", AIT_WEB_DEV_ORIGIN: "", FAKE_ADAPTER_DELAY_MS: "150" };
  agent = spawn(process.execPath, [AGENT, project, "--adapter", "fake", "--core", "fake"], { env, stdio: ["ignore", "pipe", "pipe"] });
  agent.stderr.on("data", () => {});
  const ready = await readLine(agent, (l) => (l.startsWith("{") ? JSON.parse(l) : null), "agent");
  web = spawn(process.execPath, [VIEWER, "--agent-url", `http://127.0.0.1:${ready.port}`, "--port", "0", "--no-open"], { env, stdio: ["ignore", "pipe", "pipe"] });
  web.stderr.on("data", () => {});
  const m = await readLine(web, (l) => l.match(/Console URL: (http:\/\/127\.0\.0\.1:\d+)\/\?token=([0-9a-f]+)/), "web");
  base = m[1];
  token = m[2];
});

after(() => {
  for (const s of subs) s.close();
  for (const p of [web, agent]) if (p && p.exitCode === null) p.kill("SIGKILL");
});

const api = (p, { method = "GET", body, headers = {} } = {}) =>
  fetch(`${base}/api${p}`, {
    method,
    headers: { "x-ait-token": token, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

/** open one events subscription on the browser surface (path may carry ?afterSeq) */
function openEvents(sidOrPath) {
  const ctrl = new AbortController();
  const target = sidOrPath.includes("/events") ? sidOrPath : `${sidOrPath}/events`;
  return fetch(`${base}/api/chat/sessions/${target}`, { headers: { "x-ait-token": token }, signal: ctrl.signal }).then((res) => {
    if (!res.ok) throw new Error(`events: HTTP ${res.status}`);
    const out = { events: [], close: () => ctrl.abort() };
    out.waitUntil = (pred, ms = 8000) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        const t = setInterval(() => {
          const hit = out.events.find(pred);
          if (hit) {
            clearInterval(t);
            resolve(hit);
          } else if (Date.now() - t0 > ms) {
            clearInterval(t);
            reject(new Error(`timeout waiting events: ${out.events.map((e) => e.type).join(",")}`));
          }
        }, 10);
      });
    subs.push(out);
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (line) out.events.push(JSON.parse(line.slice(6)));
          }
        }
      } catch {
        // aborted
      }
    })();
    return out;
  });
}

/** deliver one message, return the receipt JSON */
const deliver = async (sid, text, refs = []) => (await api(`/chat/sessions/${sid}/messages`, { method: "POST", body: { text, refs } })).json();

test("boot + getInfo come from the agent (no mock)", async () => {
  const boot = await (await api("/boot")).json();
  assert.equal(boot.ok, true);
  assert.equal(boot.devVersion, "v1.0");
  assert.equal(boot.agentProvider.id, "fake");
  assert.ok(boot.auditFile.startsWith(auditDir), "audit lives with the agent");
  // v2.0: the graph/impact forwards are gone — getInfo is the read surface
  const g = await (await api("/info", { method: "POST", body: { type: "graph", params: { version: "v1.0" } } })).json();
  assert.equal(g.files[0].id, "[PRD]-demo");
  const impact = await (await api("/info", { method: "POST", body: { type: "impact", params: { chunk: "[PRD]-demo" } } })).json();
  assert.equal(impact.ok, true);
  assert.equal((await (await api("/specgraph?v=v1"))).status, 404, "the old forward is gone");
  assert.ok((await (await api("/commands")).json()).commands.length > 5);
});

test("request gate: token, origin, content-type, unlisted endpoint", async () => {
  assert.equal((await fetch(`${base}/api/boot`)).status, 403);
  assert.equal((await fetch(`${base}/api/boot?token=${token}`)).status, 403, "query token not accepted");
  const cross = await api("/boot", { headers: { origin: "http://evil.example" } });
  assert.equal((await cross.json()).code, "FORBIDDEN_ORIGIN");
  const plain = await fetch(`${base}/api/info`, {
    method: "POST",
    headers: { "x-ait-token": token, "content-type": "text/plain" },
    body: JSON.stringify({ type: "state" }),
  });
  assert.equal(plain.status, 415);
  assert.equal((await api("/health")).status, 404, "agent endpoints are not exposed verbatim");
});

test("session commands: confirmToken round-trip, /ait write, dev version only", async () => {
  const open = await (await api("/chat/sessions", { method: "POST", body: {} })).json();
  const sid = open.sessionId;
  const sub = await openEvents(sid);

  // dev version precheck: a non-writable target is rejected before the card
  const v0 = await deliver(sid, "/ait prd confirm --version v0.0");
  assert.equal(v0.ok, true);
  const v0res = await sub.waitUntil((e) => e.type === "command_result" && e.command === "prd confirm");
  assert.equal(v0res.code, "VERSION_NOT_WRITABLE");

  // first pass without a token → confirm_required carrying a one-shot token
  const r1 = await deliver(sid, "/ait prd confirm --version v1.0");
  assert.equal(r1.ok, true);
  const cr = await sub.waitUntil((e) => e.type === "confirm_required");
  assert.equal(cr.command, "prd confirm");
  assert.ok(cr.confirmToken, "one-shot token attached");
  // replay it from the same end — resolves and executes
  const r2 = await deliver(sid, `/ait prd confirm --version v1.0 --confirm-token ${cr.confirmToken}`);
  assert.equal(r2.ok, true);
  await sub.waitUntil((e) => e.type === "confirm_resolved");
  const done1 = await sub.waitUntil((e) => e.type === "command_result" && e.command === "prd confirm" && e.ok === true);
  assert.ok(done1, "executed after the token");
  // the same token cannot be consumed twice
  const dup = await deliver(sid, `/ait prd confirm --version v1.0 --confirm-token ${cr.confirmToken}`);
  assert.equal(dup.ok, true);
  await sub.waitUntil((e) => e.type === "error" && e.code === "BAD_ARGS");

  // /ait write replaces POST /chunks/write (manual chunk content)
  const w1 = await deliver(sid, '/ait write prd [PRD]-demo --version v1.0 --action add --content "手填内容"');
  assert.equal(w1.ok, true);
  const wcr = await sub.waitUntil((e) => e.type === "confirm_required" && e.command === "write");
  const w2 = await deliver(sid, `/ait write prd [PRD]-demo --version v1.0 --action add --content "手填内容" --confirm-token ${wcr.confirmToken}`);
  assert.equal(w2.ok, true);
  const wdone = await sub.waitUntil((e) => e.type === "command_result" && e.command === "write" && e.ok === true);
  assert.ok(wdone, wdone?.error);
});

test("chat: delivery receipts + subscription stream + busy + afterSeq + resumeOf", async () => {
  const open = await (await api("/chat/sessions", { method: "POST", body: {} })).json();
  assert.equal(open.ok, true);
  assert.equal(open.agentStarted, true);
  const sid = open.sessionId;
  const a = await openEvents(sid);
  const b = await openEvents(sid);

  // 1. delivery → receipt 202 (accepted + seq of the user_input event)
  const r1 = await deliver(sid, '/ait prd create "我要做一个新的需求 DRAFT"');
  assert.equal(r1.ok, true);
  assert.equal(r1.accepted, true);
  const input = await a.waitUntil((e) => e.type === "user_input");
  assert.equal(input.seq, r1.seq, "the receipt carries the user_input seq");
  // both ends see the same stream
  await a.waitUntil((e) => e.type === "done");
  await b.waitUntil((e) => e.type === "done");
  const aTypes = a.events.filter((e) => e.seq > r1.seq - 1).map((e) => e.type);
  assert.deepEqual(aTypes.slice(0, 3), ["user_input", "command_started", "background"]);
  assert.equal(a.events.find((e) => e.type === "background").task.target, "[PRD]-demo");
  assert.ok(aTypes.includes("text_delta"));
  const draft = a.events.find((e) => e.type === "draft");
  assert.ok(draft.markdown.includes("target_file: src/demo.py"), "nested yaml kept");
  // v3：草稿直写版本工作区，draft_written 携带 core 落盘回执
  const landed = a.events.find((e) => e.type === "draft_written");
  assert.ok(landed, "draft direct-landed");
  assert.equal(landed.kind, "chunk");
  assert.equal(landed.data?.file, "prd/[PRD]-demo");
  assert.equal(a.events.at(-1).type, "done");
  // v2.1: the stream opens with ready{lastSeq}; numbered events stay monotonic
  assert.equal(a.events[0].type, "ready");
  const numbered = a.events.filter((e) => typeof e.seq === "number").map((e) => e.seq);
  assert.deepEqual(numbered, [...numbered].sort((x, y) => x - y), "seq monotonic");

  // 2. busy conflict while the turn runs → 409 receipt + busy broadcast
  const busyFirst = await deliver(sid, "one");
  assert.equal(busyFirst.ok, true);
  const conflict = await deliver(sid, "too soon");
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "TURN_IN_PROGRESS");
  const busy = await b.waitUntil((e) => e.type === "busy");
  assert.equal(busy.code, "TURN_IN_PROGRESS");
  await a.waitUntil((e) => e.type === "done" && e.seq > busy.seq);

  // 3. v3：草稿已直写，/ait commit 保留为显式重试路径（此处无草稿可采纳）
  const c1 = await deliver(sid, "/ait commit");
  assert.equal(c1.ok, true);
  const ccr = await a.waitUntil((e) => e.type === "confirm_required" && e.command === "commit");
  const c2 = await deliver(sid, `/ait commit --confirm-token ${ccr.confirmToken}`);
  assert.equal(c2.ok, true);
  const cdone = await a.waitUntil((e) => e.type === "command_result" && e.command === "commit");
  assert.equal(cdone.code, "NO_DRAFT", "the direct-landed draft left nothing to adopt");
  await b.waitUntil((e) => e.type === "confirm_resolved" && e.command === "commit");

  // 4. /ait prd confirm → confirm card (args defaulted to the dev version)
  const r3 = await deliver(sid, "/ait prd confirm");
  assert.equal(r3.ok, true);
  const confirm = await a.waitUntil((e) => e.type === "confirm_required" && e.command === "prd confirm");
  assert.deepEqual(confirm.args, ["prd", "confirm", "--version", "v1.0"]);

  // 5. afterSeq catch-up returns only newer events
  const cursor = a.events.find((e) => e.type === "user_input" && e.text === "one").seq;
  const missed = await (await api(`/chat/sessions/${sid}/messages?afterSeq=${cursor}`)).json();
  assert.ok(missed.events.every((e) => e.seq > cursor));
  assert.ok(missed.events.some((e) => e.type === "done"));

  // 5b. v2.1: drop one end mid-session, reconnect with events?afterSeq — the
  // agent answers ready{lastSeq} then replays atomically; merged per-turn
  // text_delta (turnId/offset) reconstructs the turn without loss or duplication
  a.close();
  const recon = await openEvents(`${sid}/events?afterSeq=${cursor}`);
  await recon.waitUntil((e) => e.type === "done");
  assert.equal(recon.events[0].type, "ready");
  const replaySeqs = recon.events.slice(1).filter((e) => typeof e.seq === "number").map((e) => e.seq);
  assert.ok(replaySeqs.every((s) => s > cursor), "replay only carries events after the cursor");
  const replayText = recon.events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
  const liveText = b.events.filter((e) => e.type === "text_delta" && e.seq > cursor).map((e) => e.text).join("");
  assert.ok(replayText.length > 0);
  assert.equal(replayText, liveText, "replay reconstructs the live turn text exactly");
  const rd = recon.events.find((e) => e.type === "text_delta");
  assert.ok(typeof rd.turnId === "number" && typeof rd.offset === "number", "deltas carry turnId + offset");

  // 6. history list + transcript, close, then continue via openSession({resumeOf})
  const list = await (await api("/chat/sessions")).json();
  assert.ok(list.sessions.some((s) => s.id === sid && s.meta.kind === "discussion"));
  const msgs = await (await api(`/chat/sessions/${sid}/messages`)).json();
  assert.equal(msgs.messages[0].role, "user");
  assert.match(msgs.messages[0].injected, /PRD 讨论/);
  assert.equal((await (await api(`/chat/sessions/${sid}/close`, { method: "POST", body: {} })).json()).closed, true);
  assert.equal((await api(`/chat/sessions/${sid}`)).status, 404);
  const resumed = await (await api("/chat/sessions", { method: "POST", body: { resumeOf: sid } })).json();
  assert.equal(resumed.reactivated, true, "history continues with a fresh background");
});

test("static: no sourcemaps, security headers", async () => {
  assert.equal((await fetch(`${base}/assets/index.js.map`)).status, 404);
  const page = await fetch(`${base}/`);
  assert.equal(page.headers.get("x-content-type-options"), "nosniff");
  assert.ok(page.headers.get("content-security-policy")?.includes("frame-ancestors 'none'"));
});

test("SIGTERM: both exit cleanly; the agent audit never contains token or secret", async () => {
  web.kill("SIGTERM");
  assert.equal(await new Promise((r) => web.once("exit", r)), 0);
  agent.kill("SIGTERM");
  assert.equal(await new Promise((r) => agent.once("exit", r)), 0);
  const files = fs.readdirSync(auditDir);
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(auditDir, files[0]), "utf-8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.cmd === "GET /aap/v1/boot" && l.kind === "read"));
  assert.ok(lines.some((l) => l.cmd === "POST /aap/v1/info" && l.ok === true));
  assert.ok(!text.includes(token) && !text.includes(SECRET));
});
