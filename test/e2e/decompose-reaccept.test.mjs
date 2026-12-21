/**
 * L2 — 经对话拆分模块后锁定方案层：父模块必须在本层还开着时重新确认，tdd confirm 才能通过。
 *
 * 右击 Decompose 表单装配的 `/ait fsd decompose …` 在对话里执行，不经过编排器的 decompose 动作。
 * ait-core 的要求：拆分改变了父模块的测试覆盖记录，父模块要在方案层重新确认一次（完整空差异），
 * 否则之后 tdd confirm 报 IMPACT_UNRESOLVED / GENERATION_INVALID「lacks accepted analysis」，
 * 而那时方案层已关闭，只能整层回退。
 *
 * 真实 viewer → agent → 真实 ait-core，LLM 为 mock。
 */
import assert from "node:assert/strict";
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
/** 在对话会话里投递一条 /ait 命令（confirm_required 则续投 token），等到本轮 done 后返回 command_result。 */
async function chatCommand(c, sub, sid, text, command) {
  const from = sub.events.length;
  await c.deliver(sid, text);
  let ev = await sub.waitUntil((e) => (e.type === "confirm_required" || e.type === "command_result") && e.command === command, { from, timeoutMs: 60_000 });
  if (ev.type === "confirm_required") {
    await c.deliver(sid, `${text} --confirm-token ${ev.confirmToken}`);
    ev = await sub.waitUntil((e) => e.type === "command_result" && e.command === command, { from: sub.events.length, timeoutMs: 60_000 });
  }
  await sub.waitUntil((e) => e.type === "done", { from, timeoutMs: 60_000 });
  return ev;
}

test("经对话拆分模块后锁定方案层：父模块自动重新确认，tdd confirm 通过", { timeout: 300_000 }, async () => {
  const c = stack.client;
  const sid = (await c.json("/chat/sessions", { method: "POST", body: {} })).body.sessionId;
  const sub = await c.openEvents(sid);

  // ── 版本 → PRD → 锁定 ──────────────────────────────────────────────────────
  assert.equal((await runCommand(c, sub, sid, "/ait version create v1.1", "version create")).result.ok, true);
  const open = (await c.json("/chat/sessions", {
    method: "POST",
    body: { task: { type: "discussion", layer: "prd", rootChunkId: "[PRD]-library", version: "v1.1", action: "add" } },
  })).body;
  assert.equal(open.ok, true, open.error);
  const dsub = await c.openEvents(open.sessionId);
  assert.equal((await c.deliver(open.sessionId, "图书馆管理系统：图书管理、借阅管理、读者管理")).accepted, true);
  await dsub.waitUntil((e) => e.type === "draft_written", { timeoutMs: 60_000 });
  await c.json(`/chat/sessions/${open.sessionId}/close`, { method: "POST", body: {} });
  let r = await wf("step", { action: "lock-prd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));

  // ── 方案层：设计 → 接受 ────────────────────────────────────────────────────
  r = await wf("step", { action: "gen-fsd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));
  r = await wf("step", { action: "lock-fsd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body));

  // ── 右击 Decompose 表单装配的命令：在对话里逐个执行，不经过编排器 ───────────────
  // ait-specgraph/2 要求模块的功能块统一分解，所以把 [FSD]-library 的功能块全部拆出
  const parent = "[FSD]-library";
  for (;;) {
    const item = (await state()).menu?.[parent]?.find((it) => it.act?.action === "decompose" && !it.dis);
    if (!item?.form?.children) break;
    const [split, child] = Object.entries(item.form.children)[0];
    const decomposed = await chatCommand(c, sub, sid, `/ait fsd decompose ${split} ${child} --version v1.1 "按组织架构拆分"`, "fsd create");
    assert.equal(decomposed.ok, true, `${split} → ${child}：${JSON.stringify(decomposed).slice(0, 800)}`);
  }

  // ── 全部定稿 → fsd confirm（方案层锁定，相位 fsd-confirm）──────────────────────
  for (let i = 0; i < 20 && (await state()).pendingCount > 0; i++) {
    const id = Object.entries((await state()).chunks).find(([, v]) => v.status === "pending")?.[0];
    assert.equal((await wf("chunk", { action: "mark-done", chunkId: id })).body.ok, true, `mark-done ${id}`);
  }
  r = await wf("step", { action: "continue" });
  const confirmSteps = (await wf("status")).body.run.steps.map((x) => `${x.action}${x.ok ? "" : "✘"} ${x.detail ?? ""}`).join("\n");
  assert.equal(r.body.ok, true, `${JSON.stringify(r.body).slice(0, 1500)}\n${confirmSteps}`);
  assert.equal((await state()).phase, "fsd-confirm", "方案层已锁定");
  assert.match(confirmSteps, /re-accept \[FSD\]-library/, `锁定方案层前父模块重新确认：\n${confirmSteps}`);

  // ── 实现规划：设计 TDD → 锁定 ──────────────────────────────────────────────
  r = await wf("step", { action: "design-tdd" });
  assert.equal(r.body.ok, true, JSON.stringify(r.body).slice(0, 1500));
  r = await wf("step", { action: "lock-tdd" });
  const steps = (await wf("status")).body.run.steps.map((x) => `${x.action}${x.ok ? "" : "✘"} ${x.detail ?? ""}`).join("\n");
  assert.equal(r.body.ok, true, `tdd confirm 未通过：${JSON.stringify(r.body).slice(0, 1500)}\n${steps}`);
  sub.close();
});
