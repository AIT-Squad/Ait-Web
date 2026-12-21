/**
 * L2 — spec-evolution/1 工作流 E2E：真实 viewer → agent → 真实 ait-core，LLM 为 mock。
 *
 * 新门禁项目（ait-specgraph/2）从开版一路跑到合并，全部经工作流控制面：
 *   version create → PRD 讨论（首条消息 = 原始诉求）→ lock-prd
 *   → 手动：gen-fsd → 接受设计 → Decompose（/2 一次拆完模块的全部功能块）→ 定稿
 *   → 自动链：fsd confirm（agent 附接口评审）→ 每个子模块的功能块一份 TDD → tdd confirm
 *   → codegen（TDD 根 + 单测 TEST + 模块 TEST）→ acceptance set（按 required_runs 自动登记计划）
 *   → version confirm → merge
 *
 * 第二个用例在合并后的基线上开迭代版本（v1.2）：已拆分过的模块承接新需求时并入既有功能块，
 * 受波及的子模块经 fsd decompose 重新确认、受波及的 TDD 重新确认一次，自动链跑到合并。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";

import { runCommand } from "./harness/api.mjs";
import { startStack } from "./harness/stack.mjs";

let stack;

before(async () => {
  stack = await startStack({ adapter: "fake", core: "node", initCore: true, fakeDelayMs: 5, requireWebDist: false });
  assert.equal(stack.ready.core.ok, true, JSON.stringify(stack.ready.core));
});

after(async () => {
  if (stack) await stack.stop();
});

/** 工作流本地路由：GET /workflow/status，其余 POST。返回 {status, body}。 */
async function wf(p, body) {
  return stack.client.json(`/workflow/${p}`, body === undefined ? { forceJson: true } : { method: "POST", body });
}
const state = async () => (await wf("status")).body.state;

/** 轮询 status 直到 run 到达终态。 */
async function waitRunEnd({ timeoutMs = 240_000 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const st = (await wf("status")).body;
    if (st.run && ["completed", "failed", "blocked", "stopped"].includes(st.run.status)) return st;
    if (Date.now() - t0 > timeoutMs) throw new Error(`auto chain timeout; last status: ${JSON.stringify(st, null, 2).slice(0, 4000)}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

test("spec-evolution/1: 开版 → PRD → 手动设计并拆分模块 → 自动链跑到合并（接口评审 / 三类制品 / 验收计划）", { timeout: 300_000 }, async () => {
  const c = stack.client;
  const projectRoot = stack.project.root;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);

  // ── 版本 ────────────────────────────────────────────────────────────────
  let s = await state();
  assert.deepEqual([s.step, s.version], [0, null]);
  const created = await runCommand(c, sub, sid, "/ait version create v1.1", "version create");
  assert.equal(created.result.ok, true, JSON.stringify(created.result));
  assert.deepEqual(await state().then((x) => [x.step, x.sub, x.actions]), [1, "idle", ["create-prd", "open-chat"]]);

  // ── PRD：原始诉求尚未记录，会话打开时不取背景；首条消息即原始诉求 ───────────
  const open = (await c.json("/chat/sessions", {
    method: "POST",
    body: { task: { type: "discussion", layer: "prd", rootChunkId: "[PRD]-library", version: "v1.1", action: "add" } },
  })).body;
  assert.equal(open.ok, true, open.error);
  assert.equal(open.awaitingRequest, true, "PRD 原始诉求尚未记录");
  const dsub = await c.openEvents(open.sessionId);
  assert.equal((await c.deliver(open.sessionId, "图书馆管理系统：图书管理、借阅管理、读者管理")).accepted, true);
  const landed = await dsub.waitUntil((e) => e.type === "draft_written", { timeoutMs: 60_000 });
  assert.equal(landed.data?.file, "prd/[PRD]-library.md", JSON.stringify(landed));
  await c.json(`/chat/sessions/${open.sessionId}/close`, { method: "POST", body: {} });
  s = await state();
  assert.deepEqual([s.step, s.sub, s.actions], [1, "draft", ["lock-prd", "discard"]], "PRD 草稿已写入工作区，未锁定");

  // ── 锁定 PRD：新协议下 version confirm 是真实终检，锁层后不再拿它当 checkpoint ──
  let r = await wf("step", { action: "lock-prd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.sub, s.actions, s.phase], [3, "idle", ["gen-fsd"], "prd-confirm"], "进入方案设计，FSD 目标由服务端推导");

  // ── 手动：设计模块 → 接受 → Decompose → 定稿 ───────────────────────────────
  r = await wf("step", { action: "gen-fsd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.sub, s.actions], [3, "draft", ["lock-fsd", "discard"]], "FSD 草稿直写，停在方案设计中");
  r = await wf("step", { action: "lock-fsd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const early = await wf("chunk", { action: "decompose", chunkId: "[FSD]-library-bogus" });
  assert.equal(early.body.ok, false, "不在图里的 FSD 不能拆分");
  // ait-specgraph/2 要求模块内的功能块统一分解或统一细化：Decompose 一次拆完全部功能块
  r = await wf("chunk", { action: "decompose", chunkId: "[FSD]-library" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body, null, 0).slice(0, 400));
  s = (await wf("status")).body.state;
  const children = Object.keys(s.chunks).filter((id) => id.startsWith("[FSD]-") && id !== "[FSD]-library");
  assert.ok(children.length >= 3, `子 FSD：${children.join(", ")}`);
  for (let i = 0; i < 20 && (await state()).pendingCount > 0; i++) {
    const id = Object.entries((await state()).chunks).find(([, v]) => v.status === "pending")?.[0];
    assert.equal((await wf("chunk", { action: "mark-done", chunkId: id })).body.ok, true, `mark-done ${id}`);
  }
  assert.equal((await state()).pendingCount, 0, "父模块与全部子模块已定稿");

  // ── 自动链：从当前阶段连续执行到合并 ─────────────────────────────────────
  r = await wf("mode", { mode: "auto" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const final = await waitRunEnd();
  const steps = final.run.steps.map((x) => `${x.action}${x.ok ? "" : "✘"} ${x.detail ?? ""}`);
  assert.equal(final.run.status, "completed", `run=${final.run.status} error=${JSON.stringify(final.run.error)}\nsteps:\n${steps.join("\n")}`);
  assert.equal(final.run.error, null);
  assert.equal(final.state.merged, true, "版本已合并");

  const log = final.run.steps.map((x) => `${x.action} ${x.detail ?? ""}`).join("\n");
  for (const needle of ["fsd confirm", "tdd confirm", "codegen done", "acceptance set", "version confirm", "version merge", "已合入基线"]) {
    assert.ok(log.includes(needle), `执行日志缺少「${needle}」：\n${log}`);
  }
  assert.equal(final.mode, "manual", "自动链结束后回到手动");

  // ── 磁盘证据：TDD 根 / 单测 / 模块验收三类制品都真实落盘 ───────────────────
  const files = (dir) => (fs.existsSync(path.join(projectRoot, dir)) ? fs.readdirSync(path.join(projectRoot, dir)) : []);
  const generated = [...files("src/generated"), ...files("tests")];
  assert.ok(files("src/generated").length >= 4, `TDD 根制品：${generated.join(", ")}`);
  assert.ok(files("tests").filter((f) => f.endsWith("_unit.py")).length >= 4, `单测制品：${generated.join(", ")}`);
  assert.ok(files("tests").some((f) => !f.endsWith("_unit.py")), `模块验收制品：${generated.join(", ")}`);
});

test("spec-evolution/1 迭代: 已拆分模块上开新版本 → 新需求并入既有功能块 → 子模块经 decompose 重新确认 → 自动链跑到合并", { timeout: 300_000 }, async () => {
  const c = stack.client;
  const V = "v1.2";
  const versionFile = (p) => fs.readFileSync(path.join(stack.project.root, "project-docs/versions", V, p), "utf8");

  // ── 在已合并的基线上开新版本 ────────────────────────────────────────────
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);
  const created = await runCommand(c, sub, sid, `/ait version create ${V}`, "version create");
  assert.equal(created.result.ok, true, JSON.stringify(created.result));

  // ── PRD：新增「预约借阅」、修改「借阅管理」 ──────────────────────────────
  const open = (await c.json("/chat/sessions", {
    method: "POST",
    body: { task: { type: "discussion", layer: "prd", rootChunkId: "[PRD]-library", version: V, action: "modify" } },
  })).body;
  assert.equal(open.ok, true, open.error);
  const dsub = await c.openEvents(open.sessionId);
  assert.equal((await c.deliver(open.sessionId, "本次迭代新增预约借阅，并给借阅管理加上可借数量上限")).accepted, true);
  const landed = await dsub.waitUntil((e) => e.type === "draft_written", { timeoutMs: 60_000 });
  assert.equal(landed.data?.file, "prd/[PRD]-library.md", JSON.stringify(landed));
  await c.json(`/chat/sessions/${open.sessionId}/close`, { method: "POST", body: {} });
  let r = await wf("step", { action: "lock-prd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));

  // ── 设计顶层模块：模块已拆出子模块，新需求并入既有功能块，不新增功能块 ──────
  // （ait-core 拒绝没有子模块的新功能块；修复前这一步落盘失败）
  r = await wf("step", { action: "gen-fsd" });
  const designSteps = (await wf("status")).body.run?.steps.map((x) => `${x.action}${x.ok ? "" : "✘"} ${x.detail ?? ""}`) ?? [];
  assert.equal(r.body.ok, true, `${JSON.stringify(r.body).slice(0, 600)}\nsteps:\n${designSteps.join("\n")}`);
  const top = versionFile("fsd/[FSD]-library.md");
  assert.ok(!top.includes("@id:[FSD]-library:reserve_borrowing"), `已拆分的模块不能新增功能块：\n${top}`);
  assert.match(top, /@id:\[FSD\]-library:borrow_management -->[\s\S]*?功能描述：[^\n]*本次迭代并入/, "新需求并入既有功能块「借阅管理」");

  // ── 受波及的子模块经 fsd decompose 重新确认（正文未变按完整空差异提交），差集随之清空 ──
  assert.ok(designSteps.some((line) => /^discuss \[FSD\]-library-borrow_management/.test(line)), `子模块经 decompose 重新确认：\n${designSteps.join("\n")}`);
  assert.ok(designSteps.some((line) => /^draft_written \[FSD\]-library-borrow_management/.test(line)), `子模块重新确认已落盘：\n${designSteps.join("\n")}`);
  // ── 接受设计 → 本版本涉及的 FSD 定稿 → 自动链：重新确认受波及的 TDD，一路到合并 ──
  r = await wf("step", { action: "lock-fsd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 600));
  for (let i = 0; i < 20 && (await state()).pendingCount > 0; i++) {
    const id = Object.entries((await state()).chunks).find(([, v]) => v.status === "pending")?.[0];
    assert.equal((await wf("chunk", { action: "mark-done", chunkId: id })).body.ok, true, `mark-done ${id}`);
  }
  r = await wf("mode", { mode: "auto" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const final = await waitRunEnd();
  const steps = final.run.steps.map((x) => `${x.action}${x.ok ? "" : "✘"} ${x.detail ?? ""}`);
  assert.equal(final.run.status, "completed", `run=${final.run.status} error=${JSON.stringify(final.run.error)}\nsteps:\n${steps.join("\n")}`);
  assert.equal(final.state.merged, true, "迭代版本已合并");
  // 实现无需调整的 TDD 重新确认一次后不再算「受波及」，自动链不会在实现规划阶段反复重试
  const redesigned = steps.filter((line) => /^discuss \[TDD\]-library-borrow_management-feature_one/.test(line));
  assert.equal(redesigned.length, 1, `受波及的 TDD 只重新设计一次：\n${steps.join("\n")}`);
});
