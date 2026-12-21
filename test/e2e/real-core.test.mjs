/**
 * L2 — 真实 ait-core E2E（LLM 为 mock）：命令面 + 只读面。
 *
 * 与 workflow.test.mjs 的分工：那里验证工作流控制面（阶段动作 / 门禁 / 自动链），
 * 这里验证**对话里手输的 /ait 命令**能否独立走完整流程——新建项目即
 * ait-specgraph/2，所以每一步都是新协议的前置步骤：
 *   version create → `/ait prd create`（命令里的意图 = 原始诉求）→ prd confirm
 *   → `/ait fsd create` → 手输的 fsd confirm 被工作流门禁拦下 → 接受设计 + 定稿 → fsd confirm
 *   （agent 附接口评审）→ `/ait tdd create` → 其余 TDD → tdd confirm
 *   → `/ait codegen prepare` → 其余制品 → `/ait acceptance set`（自动计划）→ acceptance run
 *   → version confirm → version merge
 * 每个状态变化断言两次：SSE 事件 + core 的只读面（/ait state、/info graph、CLI）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { runCommand } from "./harness/api.mjs";
import { startStack } from "./harness/stack.mjs";

let stack;
let project;
let docs;
let initialCommits;

before(async () => {
  stack = await startStack({ adapter: "fake", core: "node", initCore: true, fakeDelayMs: 5, requireWebDist: false });
  project = stack.project;
  docs = project.docs;
  initialCommits = Number(execFileSync("git", ["-C", docs, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
  assert.equal(stack.ready.core.ok, true, JSON.stringify(stack.ready.core));
});

after(async () => {
  if (stack) await stack.stop();
});

const exists = (p) => fs.existsSync(p);
const PRD = "[PRD]-library";
const FSD = "[FSD]-library";
const V = "v1.0";

test("real core: version → PRD/FSD/TDD 讨论 → confirm → codegen → acceptance → merge", { timeout: 240_000 }, async () => {
  const c = stack.client;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);
  const wf = (p, body) => c.json(`/workflow/${p}`, { method: "POST", body });
  /** 在这个会话里投递一条消息，等 draft_written（mock LLM 的草稿直写）。 */
  const drafted = async (text) => {
    const from = sub.events.length;
    const receipt = await c.deliver(sid, text);
    assert.ok(receipt.accepted, JSON.stringify(receipt));
    return sub.waitUntil((e) => e.type === "draft_written", { from, timeoutMs: 60_000 });
  };

  // 1. version create (core write)
  const created = await runCommand(c, sub, sid, `/ait version create ${V}`, "version create");
  assert.equal(created.result.ok, true, JSON.stringify(created.result));
  assert.equal(created.result.data.version, V);

  // 2. PRD：命令里的「意图」就是本版本的原始诉求
  const prd = await drafted(`/ait prd create ${PRD} --version ${V} "图书馆管理系统：图书管理、借阅管理、读者管理"`);
  assert.equal(prd.data?.file, `prd/${PRD}.md`, JSON.stringify(prd));
  const prdFile = path.join(docs, "versions", V, "prd", `${PRD}.md`);
  assert.ok(exists(prdFile) && fs.readFileSync(prdFile, "utf8").includes("mock 示例"), "PRD 直写版本工作区");
  const prdConfirm = await runCommand(c, sub, sid, `/ait prd confirm --version ${V}`, "prd confirm");
  assert.ok(prdConfirm.confirm, "prd confirm needs the one-shot confirm token");
  assert.equal(prdConfirm.result.ok, true, JSON.stringify(prdConfirm.result));

  // 3. FSD：一个 PRD 根对应一个顶层 FSD；锁 FSD 必须带接口评审（agent 在命令里附 mock 评审）
  const fsd = await drafted(`/ait fsd create ${FSD} --parent ${PRD} --version ${V} "为 ${PRD}:book_management ${PRD}:borrow_management ${PRD}:reader_management 设计模块"`);
  assert.equal(fsd.data?.file, `fsd/${FSD}.md`, JSON.stringify(fsd));
  const fsdFile = path.join(docs, "versions", V, "fsd", `${FSD}.md`);
  assert.ok(exists(fsdFile) && fs.readFileSync(fsdFile, "utf8").includes("对外接口"), "FSD 直写版本工作区");

  // 对话里手输的层 confirm 也要过工作流门禁：方案层锁定前须先接受本次设计并把未处理的 FSD 定稿
  const early = await c.deliver(sid, `/ait fsd confirm --version ${V}`);
  assert.deepEqual([early.ok, early.code], [false, "WORKFLOW_GATE_BLOCKED"], JSON.stringify(early));
  const accepted = (await wf("step", { action: "lock-fsd" })).body;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  for (const [id, v] of Object.entries(accepted.state.chunks)) {
    if (v.status === "pending") assert.equal((await wf("chunk", { action: "mark-done", chunkId: id })).body.ok, true, id);
  }
  const fsdConfirm = await runCommand(c, sub, sid, `/ait fsd confirm --version ${V}`, "fsd confirm");
  assert.ok(fsdConfirm.confirm, "fsd confirm needs the one-shot confirm token");
  assert.equal(fsdConfirm.result.ok, true, JSON.stringify(fsdConfirm.result));
  assert.equal(fsdConfirm.result.data.interface_review?.state, "valid", "FSD 锁定带有效的接口评审");

  // 4. TDD：一份经对话命令，其余交给工作流的「设计 TDD」
  const tdd = await drafted(`/ait tdd create [TDD]-book_management --parent ${FSD}:book_management --version ${V} "为 ${FSD}:book_management 设计实现蓝图"`);
  assert.equal(tdd.data?.file, "tdd/[TDD]-book_management.md", JSON.stringify(tdd));
  assert.equal((await wf("step", { action: "design-tdd" })).body.ok, true, "其余功能块的 TDD");
  assert.ok(fs.readdirSync(path.join(docs, "versions", V, "tdd")).length >= 4, "每个功能块一份 TDD（各带单测块）");
  const tddConfirm = await runCommand(c, sub, sid, `/ait tdd confirm --version ${V}`, "tdd confirm");
  assert.ok(tddConfirm.confirm, "tdd confirm needs the one-shot confirm token");
  assert.equal(tddConfirm.result.ok, true, JSON.stringify(tddConfirm.result));

  // 5. read surface comes from the real core, not the fake gateway
  const state = await runCommand(c, sub, sid, "/ait state", "state");
  assert.equal(state.result.ok, true);
  assert.ok(JSON.stringify(state.result.data).includes(V));
  const graph = (await c.json("/info", { method: "POST", body: { type: "graph", params: { version: V } } })).body;
  assert.equal(graph.ok, true, JSON.stringify(graph));
  assert.equal(graph.graph_schema, "ait-specgraph/2");
  assert.ok(JSON.stringify(graph).includes(PRD), "real core graph contains the written PRD");
  const owners = graph.files.flatMap((f) => f.chunks.filter((ch) => typeof ch.generated === "boolean").map((ch) => ch.id));
  assert.equal(owners.length, 9, "4 个 TDD 根 + 4 个单测 TEST + 1 个模块 TEST 都是需要回执的制品属主");
  assert.ok(graph.files.flatMap((f) => f.chunks).every((ch) => ch.generated !== true), "此时还没有任何制品回执");
  const versionsBefore = (await c.json("/info", { method: "POST", body: { type: "versions", params: {} } })).body;
  assert.ok(JSON.stringify(versionsBefore).includes(V));

  // 6. codegen 经浏览器面：普通 TDD 根；其余属主交给工作流的「代码生成」
  const from = sub.events.length;
  const prep = await c.deliver(sid, `/ait codegen prepare [TDD]-book_management --version ${V}`);
  assert.equal(prep.accepted, true);
  const background = await sub.waitUntil((e) => e.type === "background", { from });
  assert.equal(background.task.type, "codegen");
  assert.match(background.task.sha256, /^[0-9a-f]{64}$/);
  assert.ok(background.task.bytes > 0);
  assert.equal(background.task.targetFile, "src/generated/book-management.py");
  const written = await sub.waitUntil((e) => e.type === "code_written", { from, timeoutMs: 60_000 });
  assert.equal(written.receipt?.ok, true, "写入回执被 core 接受");
  assert.equal((await wf("step", { action: "codegen" })).body.ok, true, "其余 8 个制品");
  const after = (await c.json("/info", { method: "POST", body: { type: "graph", params: { version: V } } })).body;
  assert.ok(after.files.flatMap((f) => f.chunks).filter((ch) => typeof ch.generated === "boolean").every((ch) => ch.generated), "全部制品属主都有回执");
  const verified = project.cli(["codegen", "verify", "--version", V]);
  assert.equal(verified.ok, true, JSON.stringify(verified));
  assert.equal(verified.data.passed, true, JSON.stringify(verified.data));

  // 7. 验收：agent 按 required_runs 登记计划，命令被真实执行
  const set = await runCommand(c, sub, sid, "/ait acceptance set", "acceptance set");
  assert.equal(set.result.ok, true, JSON.stringify(set.result));
  assert.ok(set.result.data.layered.plan.runs.length >= 5, "计划覆盖全部必需 run");
  const shown = project.cli(["acceptance", "show"]);
  assert.equal(shown.ok, true);
  assert.ok(shown.data.command && shown.data.layered.plan, "acceptance command + plan are registered");
  const acceptance = await runCommand(c, sub, sid, "/ait acceptance run", "acceptance run");
  assert.equal(acceptance.result.ok, true, JSON.stringify(acceptance.result));
  assert.equal(acceptance.result.data.ran, true);
  assert.equal(acceptance.result.data.passed, true);

  // 8. version confirm + merge (both need the one-shot confirm token)
  const confirmed = await runCommand(c, sub, sid, `/ait version confirm ${V}`, "version confirm");
  assert.ok(confirmed.confirm);
  assert.equal(confirmed.result.ok, true, JSON.stringify(confirmed.result));
  assert.equal(confirmed.result.data.passed, true);
  const merged = await runCommand(c, sub, sid, `/ait version merge ${V}`, "version merge");
  assert.ok(merged.confirm);
  assert.equal(merged.result.ok, true, JSON.stringify(merged.result));

  // 9. after merge: baseline promoted, version marked merged, git advanced
  const versionsAfter = (await c.json("/info", { method: "POST", body: { type: "versions", params: {} } })).body;
  assert.ok(JSON.stringify(versionsAfter).includes('"merged":true'), JSON.stringify(versionsAfter));
  const baseline = (await c.json("/info", { method: "POST", body: { type: "graph", params: { version: "baseline" } } })).body;
  assert.equal(baseline.ok, true, JSON.stringify(baseline));
  assert.ok(JSON.stringify(baseline).includes(PRD), "merge promoted the PRD into the baseline graph");
  const commits = Number(execFileSync("git", ["-C", docs, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
  assert.ok(commits > initialCommits, `docs repo gained commits (${initialCommits} → ${commits})`);
  sub.close();

  stack.assertNoLlmTraffic();
});

test("audit records real core writes but never bodies, secrets or tokens", async () => {
  const text = stack.auditText();
  const lines = text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.kind === "core-write"), "core writes audited");
  assert.ok(!text.includes(stack.secret) && !text.includes(stack.token));
  assert.ok(!text.includes("mock 示例"), "chunk bodies never reach the audit log");
});
