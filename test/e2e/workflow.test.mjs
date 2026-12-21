/**
 * L2 — 工作流 E2E（服务端是唯一真相：status / mode / step / chunk）。
 *
 * 链路全部经真实 viewer → agent → 真实 ait-core，LLM 为 mock（fake adapter 按
 * spec-evolution/1 的形状出草稿）。新建项目即 ait-specgraph/2，所以前置步骤都是
 * 新协议的：版本名 vMAJOR.MINOR、PRD 的原始诉求是讨论的首条消息、FSD 锁定时
 * agent 附接口评审、TDD / 制品 / 验收按 required_runs 走。
 *
 * 用例按顺序共享同一个栈：
 *   1. 手动全流程（v1.0）：version create → PRD → lock-prd → 回退 → 再锁定 →
 *      gen-fsd → 门禁 → lock-fsd（接受）→ 右键矩阵 → continue（fsd confirm）→
 *      design-tdd → lock-tdd → codegen → version-confirm → merge
 *   2. 自动链（v2.0，已有 baseline 的新版本）：PRD 锁定后开 auto → 跑到合并
 *   3. 新图项目：丢弃停用（零副作用）；Decompose 一次拆完模块的全部功能块
 *   4. 入口门禁：PRD 未锁定不能开自动、未知动作、矩阵未放行的 chunk 动作
 *   5. 门禁差集透明化：可见对话里的 ait fsd create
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

before(async () => {
  stack = await startStack({ adapter: "fake", core: "node", initCore: true, fakeDelayMs: 5, requireWebDist: false });
  project = stack.project;
  docs = project.docs;
  assert.equal(stack.ready.core.ok, true, JSON.stringify(stack.ready.core));
});

after(async () => {
  if (stack) await stack.stop();
});

const exists = (p) => fs.existsSync(p);
const PRD = "[PRD]-library";
const FSD = "[FSD]-library";

/** 工作流本地路由：GET /workflow/status，其余 POST。返回 {status, body}。 */
async function wf(p, body) {
  return stack.client.json(`/workflow/${p}`, body === undefined ? { forceJson: true } : { method: "POST", body });
}
const stepAction = (action, chunkId) => wf("step", chunkId ? { action, chunkId } : { action });
const chunkAction = (action, chunkId) => wf("chunk", { action, chunkId });
const state = async () => (await wf("status")).body.state;

/** 经 HTTP 开一个讨论会话并投递首轮 ask，等 draft_written（mock 草稿直写）。 */
async function discuss(task, ask) {
  const c = stack.client;
  const open = (await c.json("/chat/sessions", { method: "POST", body: { task } })).body;
  assert.equal(open.ok, true, open.error);
  const sub = await c.openEvents(open.sessionId);
  try {
    assert.equal((await c.deliver(open.sessionId, ask)).accepted, true);
    const landed = await sub.waitUntil((e) => e.type === "draft_written", { timeoutMs: 60_000 });
    return landed.data;
  } finally {
    sub.close();
    await c.json(`/chat/sessions/${open.sessionId}/close`, { method: "POST", body: {} });
  }
}

/** 命令会话：开一个无任务的会话给 runCommand 用（dangerous 命令自动完成 token 往返）。 */
async function commandSession() {
  const c = stack.client;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  return { sid, sub: await c.openEvents(sid) };
}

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

/** agent 的 boot 缓存（2s TTL）过期后编排器才能看到外部 CLI 做的版本变更。 */
const bootSettle = () => new Promise((r) => setTimeout(r, 2300));

test("手动全流程：lock-prd → 回退 → gen-fsd → 门禁 → 右键矩阵 → … → merge（磁盘与接口双证据）", { timeout: 240_000 }, async () => {
  const c = stack.client;
  const cmd = await commandSession();
  const sid = cmd.sid;
  const sub = cmd.sub;

  // ── 起点：没有开发版本 ────────────────────────────────────────────────
  let s = await state();
  assert.deepEqual([s.step, s.version, s.actions], [0, null, []]);

  // ── 版本 + PRD（原始诉求 = 讨论的首条消息；草稿直写 draft_written）──────────
  const created = await runCommand(c, sub, sid, "/ait version create v1.0", "version create");
  assert.equal(created.result.ok, true, JSON.stringify(created.result));
  s = await state();
  assert.deepEqual([s.step, s.sub, s.actions], [1, "idle", ["create-prd", "open-chat"]], "版本创建后进入需求规划中");

  const prd = await discuss({ type: "discussion", layer: "prd", rootChunkId: PRD, version: "v1.0", action: "add" }, "图书馆管理系统：图书管理、借阅管理、读者管理");
  assert.equal(prd.file, `prd/${PRD}.md`, JSON.stringify(prd));
  s = await state();
  assert.deepEqual([s.step, s.sub, s.actions], [1, "draft", ["lock-prd", "discard"]], "PRD 草稿已写入工作区，未锁定");
  assert.deepEqual([s.chunks[PRD].status, s.chunks[PRD].origin], ["draft", "new"]);
  // 第九版本：需求规划中右击 PRD 给出「设计 PRD」命令表单（服务端下发模板）
  assert.equal(s.menu[PRD][0].act.action, "design-prd");
  assert.match(s.menu[PRD][0].form.template, /^\/ait prd create \[PRD\]-.* --action modify "\{\{intent\}\}"$/);

  // ── 确认锁定（ait prd confirm，一次跨过两个节点）──────────────────────
  let r = await stepAction("lock-prd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.sub, s.actions, s.canRevertTo], [3, "idle", ["gen-fsd"], "需求规划中"]);
  assert.equal(s.menu[PRD][0].act.action, "gen-fsd", "方案设计 idle：右击 PRD 可设计 FSD");
  assert.deepEqual([s.gate.uncovered, s.nextFsd.target], [1, FSD], "ait-specgraph/2：一个 PRD 根对应一个顶层 FSD");

  // ── 回退上一步：prd revert 重开需求层（正文保留）─────────────────────
  r = await stepAction("revert");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([r.body.to, r.body.state.step, r.body.state.sub], ["需求规划中", 1, "draft"]);
  r = await stepAction("lock-prd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));

  // ── 设计 FSD → 草稿态：继续往下走被拒（G3），Decompose 被矩阵拒绝 ──────
  r = await stepAction("gen-fsd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.sub, s.actions], [3, "draft", ["lock-fsd", "discard"]]);
  r = await stepAction("continue");
  assert.deepEqual([r.body.ok, r.body.code], [false, "WORKFLOW_GATE_BLOCKED"]);
  r = await chunkAction("decompose", FSD);
  assert.deepEqual([r.status, r.body.ok, r.body.code], [200, false, "WORKFLOW_GATE_BLOCKED"], "矩阵未放行的 chunk 动作");
  assert.ok(r.body.state, "拒绝分支带当前 state");

  // ── 确认锁定 = 接受本次设计（不是 ait fsd confirm），仍停留在方案设计中 ──
  r = await stepAction("lock-fsd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.phase, s.sub, s.actions], [3, "fsd-creating", "locked", ["redesign-fsd", "continue"]]);
  assert.ok(s.pendingCount >= 1, "接受后 FSD 进入「未处理」");

  // ── G2：仍有未处理 FSD 时不能继续往下走 ───────────────────────────────
  r = await stepAction("continue");
  assert.deepEqual([r.body.ok, r.body.code], [false, "WORKFLOW_GATE_BLOCKED"]);
  assert.ok(r.body.error.includes("未处理"), r.body.error);

  // ── 右键矩阵：还没有 TDD 设计时 Decompose 可用；标记设计完成 ──────────────
  const items = s.menu[FSD];
  assert.equal(items.find((it) => it.act?.action === "decompose")?.dis, false, "未设计 TDD 的 FSD 可以 Decompose");
  assert.equal(items.find((it) => it.act?.action === "mark-done")?.dis, false, "未处理 FSD 的菜单给出「标记设计完成」");
  for (let i = 0; i < 20 && (await state()).pendingCount > 0; i++) {
    const id = Object.entries((await state()).chunks).find(([, v]) => v.status === "pending")?.[0];
    r = await chunkAction("mark-done", id);
    assert.equal(r.body.ok, true, JSON.stringify(r.body));
  }
  s = await state();
  assert.equal(s.pendingCount, 0, "全部 FSD 已定稿");

  // ── 继续往下走 = ait fsd confirm（agent 附接口评审）→ 实现规划中 ──────────
  r = await stepAction("continue");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  s = r.body.state;
  assert.deepEqual([s.step, s.phase, s.sub, s.actions, s.canRevertTo], [5, "fsd-confirm", "idle", ["design-tdd"], "方案设计中"]);
  assert.ok(s.missingCount >= 1, "定稿的 FSD 在实现规划中标「待设计 TDD」");
  r = await stepAction("lock-tdd");
  assert.equal(r.body.ok, false, "未设计 TDD 时不能锁定");
  assert.equal(r.body.state.step, 5, "拒绝回执带当前 state，阶段不变");

  // ── 设计 TDD → 草稿 → 实现锁定 → 代码生成 → 版本锁定 → 版本合并 ────────
  r = await stepAction("design-tdd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body, null, 0).slice(0, 300));
  assert.deepEqual([r.body.state.sub, r.body.state.missingCount, r.body.state.actions.slice(-2)], ["draft", 0, ["lock-tdd", "discard"]]);
  r = await stepAction("lock-tdd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([r.body.state.step, r.body.state.actions], [7, ["codegen"]]);
  r = await stepAction("codegen");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([r.body.state.step, r.body.state.actions], [8, ["version-confirm"]]);
  r = await stepAction("version-confirm");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.deepEqual([r.body.state.step, r.body.state.actions], [9, ["merge"]]);
  r = await stepAction("merge");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  assert.equal(r.body.state.merged, true, "合并后 WorkflowState 进入终态");
  assert.deepEqual([r.body.state.actions, r.body.state.involvedCount], [["next-version"], 0]);

  // ── 磁盘证据：三层版本工作区 + 三类 codegen 制品 ────────────────────────
  assert.ok(exists(path.join(docs, "versions", "v1.0", "fsd", `${FSD}.md`)), "FSD 直写落盘");
  assert.ok(fs.readdirSync(path.join(docs, "versions", "v1.0", "tdd")).length >= 2, "TDD 直写落盘");
  const generated = fs.readdirSync(path.join(project.root, "src", "generated"));
  assert.ok(generated.length >= 4, `TDD 根制品：${generated.join(", ")}`);
  const tests = fs.readdirSync(path.join(project.root, "tests"));
  assert.ok(tests.filter((f) => f.endsWith("_unit.py")).length >= 4 && tests.some((f) => !f.endsWith("_unit.py")), `单测 + 模块验收制品：${tests.join(", ")}`);

  // ── 接口证据：merged 基线与 git 提交 ───────────────────────────────────
  const baseline = (await c.json("/info", { method: "POST", body: { type: "graph", params: { version: "baseline" } } })).body;
  assert.ok(JSON.stringify(baseline).includes(FSD), "merge 后 FSD 进入基线");
  const commits = Number(execFileSync("git", ["-C", docs, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());
  assert.ok(commits >= 1, `docs 仓随 merge 前进（commits=${commits}）`);

  // ── 合并后只读（G5）───────────────────────────────────────────────────
  r = await stepAction("merge");
  assert.deepEqual([r.body.ok, r.body.code], [false, "ALREADY_MERGED"]);
  r = await chunkAction("mark-done", FSD);
  assert.deepEqual([r.body.ok, r.body.code], [false, "ALREADY_MERGED"], "合并后 chunk 动作同样禁用");
  sub.close();

  stack.assertNoLlmTraffic();
});

test("自动链：PRD 锁定后开启自动执行 → 跑到合并 → 回到手动（日志带 auto 标记）", { timeout: 240_000 }, async () => {
  const c = stack.client;
  const cli = project.cli;
  assert.equal(cli(["version", "create", "v2.0"]).ok, true);
  await bootSettle(); // v 经外部 CLI 创建：等 agent 的 boot 缓存过期
  // 已有 baseline 的新版本：PRD 迭代（新增 1 条、修改 1 条需求）
  await discuss({ type: "discussion", layer: "prd", rootChunkId: PRD, version: "v2.0", action: "modify" }, "本次迭代：预约借书，并给借阅加上可借上限");
  const cmd = await commandSession();
  try {
    const locked = await runCommand(c, cmd.sub, cmd.sid, "/ait prd confirm --version v2.0", "prd confirm");
    assert.equal(locked.result.ok, true, JSON.stringify(locked.result));
  } finally {
    cmd.sub.close();
  }
  await bootSettle();

  let s = await state();
  assert.deepEqual([s.version, s.step, s.involvedCount > 0], ["v2.0", 3, true], "已有 baseline 的新版本：主图显示全部 chunk，本次涉及的单独标识");

  // PRD 已锁定：开关可用；开启后从当前阶段连续执行到合并
  const on = await wf("mode", { mode: "auto" });
  assert.equal(on.body.ok, true, JSON.stringify(on.body));
  assert.deepEqual([on.body.mode, on.body.run.status], ["auto", "running"]);
  const busy = (await wf("status")).body;
  assert.equal(busy.state.busy, true, "执行中：写操作禁用");
  const conflict = await stepAction("continue");
  assert.equal(conflict.status, 409, "自动执行中手动动作回 409");
  assert.equal(conflict.body.code, "AUTO_ACTIVE");

  const fin = await waitRunEnd();
  assert.equal(fin.run.status, "completed",
    JSON.stringify({ error: fin.run.error, blocked: fin.run.blocked, steps: fin.run.steps?.slice(-10) }, null, 2));
  assert.equal(fin.mode, "manual", "合并完成后开关自动回到手动");
  assert.equal(fin.state.merged, true);
  // 本次 run 的执行记录（log 是全局日志，含上一用例的手动执行行）
  const rows = fin.run.steps;
  const actions = rows.map((l) => `${l.stage}:${l.action}`).join("\n");
  for (const re of [
    /fsd-design:discuss /, /fsd-design:accept fsd design/, /fsd-confirm:fsd confirm/,
    /tdd-design:discuss /, /tdd-confirm:tdd confirm/,
    /codegen:codegen /, /version-confirm:acceptance set/, /version-confirm:version confirm/, /merge:version merge/,
  ]) {
    assert.match(actions, re, `执行记录缺少 ${re}：\n${actions}`);
  }
  assert.ok(rows.length > 5 && rows.every((l) => l.auto === true), "自动链的执行记录带 auto 标记（对话区显示 [AUTO] 前缀）");
  const seqs = fin.log.map((l) => l.seq);
  assert.ok(seqs.every((s, i) => i === 0 || s > seqs[i - 1]), "全局日志 seq 单调递增（前端按 seq 增量镜像）");
  const again = await wf("mode", { mode: "auto" });
  assert.deepEqual([again.body.ok, again.body.code], [false, "ALREADY_MERGED"], "已合并后不能再次开启");

  stack.assertNoLlmTraffic();
});

test("新图项目：丢弃停用（零副作用）；已有 TDD 设计的模块不能再拆分", { timeout: 240_000 }, async () => {
  const c = stack.client;
  const cli = project.cli;
  assert.equal(cli(["version", "create", "v3.0"]).ok, true);
  await bootSettle(); // v 经外部 CLI 创建：等 agent 的 boot 缓存过期
  await discuss({ type: "discussion", layer: "prd", rootChunkId: PRD, version: "v3.0", action: "modify" }, "本次迭代：逾期罚款");
  const cmd = await commandSession();
  try {
    const locked = await runCommand(c, cmd.sub, cmd.sid, "/ait prd confirm --version v3.0", "prd confirm");
    assert.equal(locked.result.ok, true, JSON.stringify(locked.result));
  } finally {
    cmd.sub.close();
  }
  await bootSettle();
  let r = await stepAction("gen-fsd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  let s = await state();
  assert.deepEqual([s.version, s.step, s.sub, s.actions], ["v3.0", 3, "draft", ["lock-fsd", "discard"]]);

  // ── 右键矩阵：草稿态只给提示（G3）──────────────────────────────────────
  assert.ok(s.menu[FSD][0].note, "G3：草稿态的 FSD 右键只给提示");
  const early = await chunkAction("decompose", FSD);
  assert.deepEqual([early.body.ok, early.body.code], [false, "WORKFLOW_GATE_BLOCKED"], "草稿未接受时不能拆分");

  // ── 丢弃：新图项目的版本工作区带图绑定，无法用 /ait write 重放 → 明确拒绝、零副作用 ──
  const fsdDir = path.join(docs, "versions", "v3.0", "fsd");
  const before = fs.readdirSync(fsdDir);
  r = await stepAction("discard");
  assert.deepEqual([r.body.ok, r.body.code], [false, "DISCARD_UNSUPPORTED"], JSON.stringify(r.body).slice(0, 300));
  assert.match(r.body.error, /version revert|回退/);
  assert.deepEqual(fs.readdirSync(fsdDir), before, "被拒的丢弃零副作用");
  assert.deepEqual([r.body.state.step, r.body.state.sub], [3, "draft"], "拒绝回执带当前 state");

  // ── 接受设计后：该模块在上个版本里已有 TDD 设计。ait-specgraph/2 要求模块内的功能块
  //    统一分解或统一细化，不能再拆出子 FSD——菜单置灰并说明原因，直接调用也被拒绝且零副作用 ──
  r = await stepAction("lock-fsd");
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  const menu = r.body.state.menu[FSD];
  const decompose = menu.find((it) => it.act?.action === "decompose");
  assert.equal(decompose.dis, true, "已有 TDD 设计的模块：Decompose 置灰");
  assert.match(decompose.why, /TDD/);
  assert.equal(menu.find((it) => it.act?.action === "mark-done")?.dis, false, "标记设计完成仍可用");
  const before2 = fs.readdirSync(path.join(docs, "versions", "v3.0", "fsd"));
  const refused2 = await chunkAction("decompose", FSD);
  assert.deepEqual([refused2.body.ok, refused2.body.code], [false, "WORKFLOW_GATE_BLOCKED"]);
  assert.deepEqual(fs.readdirSync(path.join(docs, "versions", "v3.0", "fsd")), before2, "被拒的 Decompose 零副作用");

  // 收尾：整版退出，不干扰后续用例
  const quit = await commandSession();
  try {
    const gone = await runCommand(c, quit.sub, quit.sid, "/ait version revert v3.0", "version revert");
    assert.equal(gone.result.ok, true, JSON.stringify(gone.result));
  } finally {
    quit.sub.close();
  }
});

test("入口门禁：PRD 未锁定不能开自动、未知动作、矩阵未放行的 chunk 动作", async () => {
  const cli = project.cli;
  assert.equal(cli(["version", "create", "v4.0"]).ok, true);
  await bootSettle(); // v 经外部 CLI 创建：等 agent 的 boot 缓存过期
  // PRD 草稿未锁定
  await discuss({ type: "discussion", layer: "prd", rootChunkId: PRD, version: "v4.0", action: "modify" }, "本次迭代：图书推荐");
  const s = await state();
  assert.deepEqual([s.step, s.sub], [1, "draft"]);

  // PRD 未锁定：自动执行开关不可开启
  const early = await wf("mode", { mode: "auto" });
  assert.deepEqual([early.status, early.body.ok, early.body.code], [200, false, "PRD_NOT_READY"], "PRD 未锁定时拒绝开启自动执行");
  assert.equal(early.body.state.step, 1, "拒绝回执带当前 state");
  const bad = await stepAction("nope");
  assert.deepEqual([bad.body.ok, bad.body.code], [false, "BAD_ACTION"]);
  const badChunk = await chunkAction("mark-done", "bogus");
  assert.deepEqual([badChunk.body.ok, badChunk.body.code], [false, "BAD_ACTION"]);
  const prdTarget = await chunkAction("decompose", PRD);
  assert.deepEqual([prdTarget.body.ok, prdTarget.body.code], [false, "WORKFLOW_GATE_BLOCKED"], "PRD 不是 chunk 动作的目标");
  const st = (await wf("status")).body;
  assert.equal(st.mode, "manual");
  assert.ok(!st.run || st.run.status !== "running", "拒绝后没有执行中的 run");
});

test("第五版：可见对话的 ait fsd create 与门禁差集透明化（FSD 设计完毕不再被门禁突然拦住）", { timeout: 240_000 }, async () => {
  const c = stack.client;
  const cmd = await commandSession();
  const sid = cmd.sid;
  const sub = cmd.sub;
  // 上一个用例停在 PRD 未锁定：先锁定
  assert.equal((await stepAction("lock-prd")).body.ok, true);

  let s = await state();
  assert.deepEqual([s.step, s.sub], [3, "idle"]);
  assert.equal(s.gate.uncovered, 1, "PRD 迭代后，顶层 FSD 还没有重新设计");
  assert.equal(s.nextFsd.target, FSD);
  assert.deepEqual(s.nextFsd.args.slice(0, 2), ["fsd", "create"]);
  assert.equal(s.nextFsd.args.includes("--version"), true);
  assert.match(s.nextFsd.ask, /ait-decisions/, "新协议的提问指向图差异，而不是正文里的 yaml");
  assert.doesNotMatch(s.nextFsd.ask, /derives:/);

  // 第五版 #2：「设计 FSD」在可见对话里执行这条 ait fsd create，草稿直写 FSD 文件
  const command = `/ait ${s.nextFsd.args.join(" ")} "${s.nextFsd.ask.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  assert.equal((await c.deliver(sid, command)).accepted, true);
  const landed = await sub.waitUntil((e) => e.type === "draft_written", { timeoutMs: 60_000 });
  assert.match(String(landed.data?.file ?? ""), /^fsd\//);
  await new Promise((r) => setTimeout(r, 800));
  s = await state();
  assert.deepEqual([s.step, s.sub], [3, "draft"], "草稿直写后停在方案设计中，可在对话里继续讨论");

  assert.equal((await stepAction("lock-fsd")).body.ok, true);
  s = await state();
  for (const [id, v] of Object.entries(s.chunks)) if (v.status === "pending") assert.equal((await chunkAction("mark-done", id)).body.ok, true, id);
  s = await state();
  assert.equal(s.pendingCount, 0, "所有 FSD 已标记设计完成（用户视角：FSD 设计完毕）");
  // 差集清空 → gate 归零、无下一步设计目标，「继续往下走」不再被门禁拦住
  assert.deepEqual(s.gate, { uncovered: 0, stale: 0, pending: 0, error: null, items: [], undeclared: [] });
  assert.equal(s.nextFsd, null);
  const cont = await stepAction("continue");
  assert.equal(cont.body.ok, true, JSON.stringify(cont.body).slice(0, 400));
  assert.deepEqual([cont.body.state.step, cont.body.state.actions], [5, ["design-tdd"]]);

  // 收尾：整版退出，不干扰后续用例
  assert.equal((await runCommand(c, sub, sid, "/ait version revert v4.0", "version revert")).result.ok, true);
  sub.close();

  stack.assertNoLlmTraffic();
});
