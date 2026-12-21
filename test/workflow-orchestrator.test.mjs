import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createWorkflowOrchestrator, defaultStateFile, deriveWorkflowState } from "../server/workflow-orchestrator.mjs";

/**
 * mock transport：把编排器 → agent 的调用记录下来并按剧本回放。
 * 危险命令走 confirm_required → --confirm-token 往返（token 分支须先于
 * 前缀分支判断，否则续投命令会被再次当成首过）。
 */
function mockTransport(initial = {}) {
  const calls = { open: [], deliver: [], info: [] };
  let phase = initial.phase ?? "prd-confirm";
  let graph = initial.graph ?? baseGraph();
  let baseline = initial.baseline ?? { files: [], edges: [] };
  const sessions = new Map();
  let sessionSeq = 0;

  const transport = {
    calls,
    phase: () => phase,
    setPhase(p) { phase = p; },
    setGraph(g) { graph = g; },
    setBaseline(b) { baseline = b; },

    async info(type, params = {}) {
      calls.info.push({ type, params });
      if (type === "state") {
        if (initial.noState) throw new Error("NO_VERSION");
        return { version: initial.version ?? "v1.0", phase };
      }
      if (type === "versions") return { versions: initial.versions ?? [] };
      if (type === "graph") return params.version === "baseline" ? baseline : graph;
      throw new Error(`unexpected info ${type}`);
    },

    async openSession(body) {
      calls.open.push(body);
      const id = `s${++sessionSeq}`;
      const s = { id, kind: body?.task?.type ?? "chat", events: [], log: [] };
      sessions.set(id, s);
      return { ok: true, sessionId: id, cmd: "mock" };
    },

    async deliver(sid, text) {
      const s = sessions.get(sid);
      calls.deliver.push({ sid, text, kind: s?.kind ?? "chat" });
      if (!s) return { ok: false, code: "SESSION_NOT_FOUND", error: "no session" };
      s.log.push(text);
      const script = transport.script?.({ sid, s, text });
      return script?.receipt ?? { ok: true, accepted: true, seq: 1 };
    },

    subscribe(sid) {
      const s = sessions.get(sid);
      const state = {
        events: s ? s.events : [],
        ready: Promise.resolve(),
        waitFor(pred, timeoutMs = 5000) {
          return new Promise((resolve, reject) => {
            const t0 = Date.now();
            const timer = setInterval(() => {
              const hit = state.events.find(pred);
              if (hit) { clearInterval(timer); resolve(hit); }
              else if (Date.now() - t0 > Math.min(timeoutMs, 2000)) {
                clearInterval(timer);
                reject(new Error(`timeout waiting events: ${state.events.map((e) => e.type).join(",")}`));
              }
            }, 5);
          });
        },
        close() {},
      };
      return state;
    },

    async closeSession(sid) { sessions.delete(sid); },

    /** 测试侧推事件（模拟 agent 的 SSE 广播）。 */
    emit(sid, ev) {
      const s = sessions.get(sid);
      if (s) s.events.push({ seq: s.events.length + 1, ...ev });
    },
    /** deliver 的剧本钩子：fn({sid, s, text}) → {receipt}（副作用直接用 emit/setPhase/setGraph） */
    onDeliver(fn) { transport.script = fn; },
  };
  return transport;
}

// ── 图夹具（graph DTO 口径：版本侧 chunk 带 diff=changed；split 带 kind）──────

const PRD = () => ({ id: "[PRD]-demo", layer: "prd", chunks: [
  { id: "[PRD]-demo", kind: "root", title: "演示" },
  { id: "[PRD]-demo:login", kind: "req", title: "登录", diff: "changed" },
] });
const changed = (chunks) => chunks.map((c) => ({ ...c, diff: "changed" }));
/** 单功能 split 的 FSD（版本侧） */
const FSD1 = () => ({ id: "[FSD]-demo", layer: "fsd", chunks: changed([
  { id: "[FSD]-demo", kind: "root", title: "认证域" }, { id: "[FSD]-demo:auth", kind: "feature", title: "认证" },
]) });
const TDD = () => ({ id: "[TDD]-demo-auth", layer: "tdd", chunks: [{ id: "[TDD]-demo-auth", kind: "tdd", diff: "changed" }] });

/** 空白项目：只有 PRD（版本侧） */
function baseGraph() {
  return { files: [PRD()], edges: [] };
}
/** FSD 设计完成 */
function afterFsdGraph() {
  return { files: [...baseGraph().files, FSD1()], edges: [
    { type: "derives", from: "[PRD]-demo", to: "[FSD]-demo" }, { type: "derives", from: "[PRD]-demo:login", to: "[FSD]-demo:auth" },
  ] };
}
function afterTddGraph() {
  return { files: [...afterFsdGraph().files, TDD()], edges: [...afterFsdGraph().edges, { type: "details", from: "[FSD]-demo:auth", to: "[TDD]-demo-auth" }] };
}
/** 迭代场景：baseline 已全覆盖，本版本改了需求 :login，旧 FSD/TDD 仍是旧稿 */
function iterationStart() {
  const g = afterTddGraph();
  g.files[1].chunks = g.files[1].chunks.map((c) => ({ ...c, diff: undefined })); // FSD 整份旧稿（未在本版本重写）
  g.files[2].chunks[0].diff = undefined; // TDD 旧稿
  return g;
}
const ITER_BASE = new Set(["[PRD]-demo", "[FSD]-demo", "[TDD]-demo-auth"]);

const discTasks = (t) => t.calls.open.filter((o) => o && o.task).map((o) => o.task);
const discAsks = (t) => t.calls.deliver.filter((d) => d.kind === "discussion").map((d) => d.text);
const texts = (t, prefix) => t.calls.deliver.filter((d) => d.text.startsWith(prefix)).map((d) => d.text);

async function waitEnd(orch, pred = runEnded, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    const st = await orch.status();
    if (pred(st)) return st;
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`timeout: ${JSON.stringify({ mode: st.mode, run: st.run && { status: st.run.status, error: st.run.error, blocked: st.run.blocked } }, null, 2)}`);
    }
    await new Promise((res) => setTimeout(res, 10));
  }
}
const runEnded = (st) => !st.run || ["completed", "failed", "blocked", "stopped"].includes(st.run.status);

// ── 剧本 ────────────────────────────────────────────────────────────────────

const firstCmdOf = (text) => {
  const t = text.replace(/^\/ait\s+/, "").split(/\s+--confirm-token/)[0].trim();
  const words = t.split(/\s+/);
  if (["write", "init", "commit", "abort"].includes(words[0])) return words[0];
  if (["version", "prd", "fsd", "tdd"].includes(words[0]) && ["revert", "create", "confirm", "merge"].includes(words[1])) return `${words[0]} ${words[1]}`;
  return null;
};
/** 危险命令首过回 confirm_required；token 续投推进 phase。 */
const commandScript = (t) => ({ s, text }) => {
    const cmd = firstCmdOf(text);
    if (text.includes("--confirm-token")) {
      if (cmd === "version confirm") {
        // checkpoint 不改 phase；只有真正处于 codegen / tdd-confirm 的版本锁定才推进
        if (t.phase() === "codegen") t.setPhase("version-confirm");
      } else if (cmd === "version revert" || cmd === "version create") t.setPhase("empty");
      else if (cmd === "version merge") t.setPhase("merged"); // 合并后相位进入终态（ait-core merge-engine）
      else if (cmd && cmd.endsWith(" confirm")) t.setPhase(cmd.replace(" confirm", "-confirm"));
      else if (cmd && cmd.endsWith(" revert")) t.setPhase(cmd.replace(" revert", "-creating"));
      t.emit(s.id, { type: "command_result", command: cmd, ok: true, phase: t.phase() });
      return {};
    }
    if (cmd) t.emit(s.id, { type: "confirm_required", command: cmd, args: [cmd], confirmToken: `tok-${cmd.replace(/\s+/g, "-")}` });
    return {};
};
/** codegen：prepare → code_written → done，phase 推进到 codegen。 */
const codegenScript = (t) => ({ s, text }) => {
    if (!text.startsWith("/ait codegen prepare")) return null;
    t.setPhase("codegen");
    t.emit(s.id, { type: "command_result", command: "codegen prepare", ok: true, phase: "codegen" });
    t.emit(s.id, { type: "code_written", kind: "code", targetFile: "src/auth.ts", file: "src/auth.ts" });
    t.emit(s.id, { type: "done" });
    return {};
};
/** 讨论轮剧本：第 1 轮 fsd 收敛到 fsdGraph 并进入 fsd-creating；其后 tdd 收敛到 tddGraph。 */
function discussionScript(t, { fsdGraph = afterFsdGraph, tddGraph = afterTddGraph, onDiscuss } = {}) {
  let stage = "fsd";
  return ({ s }) => {
    if (s.kind !== "discussion") return null;
    const g = (stage === "fsd" ? fsdGraph : tddGraph)();
    const layer = stage === "fsd" ? "fsd" : "tdd";
    const target = g.files.find((f) => f.layer === layer)?.id ?? "";
    t.setGraph(g);
    t.setPhase(stage === "fsd" ? "fsd-creating" : "tdd-creating");
    stage = stage === "fsd" ? "tdd" : "tdd";
    onDiscuss?.(g);
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer, target, data: { file: `${layer}/${target}` } });
    return {};
  };
}
/** 组合剧本：按顺序问每个子剧本，第一个返回非 null 的生效。 */
function combine(t, ...scripts) {
  t.onDeliver((ctx) => {
    for (const sc of scripts) {
      const r = sc(ctx);
      if (r !== null && r !== undefined) return r;
    }
    return {};
  });
}
const PASS = () => ({});

// ── WorkflowState 派生（纯函数）─────────────────────────────────────────────

const marks = (extra = {}) => ({ accepted: false, done: [], ...extra });
const derive = (phase, graph, extra = {}) =>
  deriveWorkflowState({ version: "v1.0", phase, graph, baseIds: new Set(), marks: marks(), busy: false, ...extra });

test("derive：无版本 → step 0、无动作；empty/prd-creating → 需求规划中", () => {
  let s = deriveWorkflowState({ version: null, phase: null, graph: { files: [], edges: [] }, baseIds: null, marks: marks(), busy: false });
  assert.deepEqual([s.step, s.sub, s.actions, s.canRevertTo], [0, "idle", [], null]);
  assert.deepEqual(s.chunks, {});
  s = derive("empty", { files: [], edges: [] });
  assert.deepEqual([s.step, s.sub, s.actions], [1, "idle", ["create-prd", "open-chat"]]);
  assert.deepEqual(Object.keys(s.forms), ["create-prd"]);
  s = derive("prd-creating", baseGraph());
  assert.deepEqual([s.step, s.sub, s.actions], [1, "draft", ["lock-prd", "discard"]]);
  assert.deepEqual(s.chunks["[PRD]-demo"], { status: "draft", origin: "new" });
  // 第九版本：需求规划中右击 PRD → 设计 PRD（服务端下发命令表单，前端弹框收集内容）
  const prdDesign = s.menu["[PRD]-demo"][0];
  assert.equal(prdDesign.label, "设计 PRD");
  assert.deepEqual(prdDesign.act, { kind: "chunk", action: "design-prd", chunkId: "[PRD]-demo" });
  assert.equal(prdDesign.form.template, '/ait prd create [PRD]-demo --action modify "{{intent}}"');
  assert.deepEqual(prdDesign.form.fields.map((f) => [f.key, f.required]), [["intent", true]]);
});

test("derive：需求规划中 idle 的「创建需求」阶段表单", () => {
  let s = derive("empty", { files: [], edges: [] });
  let form = s.forms["create-prd"];
  assert.equal(form.title, "创建需求");
  assert.equal(form.template, '/ait prd create {{root}} --action add "{{intent}}"');
  assert.deepEqual(form.fields.map((f) => [f.key, f.kind, f.required, f.defaultValue]), [
    ["root", "text", true, "[PRD]-main"],
    ["intent", "textarea", true, undefined],
  ]);
  // 与 ait-core chunk-parser.ts 的 ID_PATTERN 同口径（允许 "." 的 agent ROOT_ID_RE 挡不住 core 的 USAGE_ERROR）
  const CORE_ID_PATTERN = /^\[(PRD|FSD|TDD)\]-[a-z0-9_]+(-[a-z0-9_]+)*(:[A-Za-z0-9_]+)?$/;
  assert.match(form.fields[0].defaultValue, CORE_ID_PATTERN);

  // 已有唯一 PRD 根（基线文件，本版本未改写 → 仍是 idle）：目标只读，命令等同右键「设计 PRD」
  s = derive("prd-creating", { files: [{ id: "[PRD]-demo", layer: "prd", chunks: [{ id: "[PRD]-demo", kind: "root", title: "演示" }] }], edges: [] });
  form = s.forms["create-prd"];
  assert.deepEqual([s.sub, s.actions], ["idle", ["create-prd", "open-chat"]]);
  assert.equal(form.template, '/ait prd create {{root}} --action modify "{{intent}}"');
  assert.deepEqual(form.fields.map((f) => [f.key, f.kind, f.defaultValue]), [["root", "readonly", "[PRD]-demo"], ["intent", "textarea", undefined]]);
});

test("derive：空白项目各阶段的动作表、子状态与菜单矩阵", () => {
  let s = derive("prd-confirm", baseGraph());
  assert.deepEqual([s.step, s.sub, s.actions, s.canRevertTo, s.involvedCount], [3, "idle", ["gen-fsd"], "需求规划中", 1]);
  // 第九版本：设计 FSD 带命令表单（模板 = 与服务端 nextFsd.args 同源的 /ait fsd create）
  const fsdDesign = s.menu["[PRD]-demo"][0];
  assert.deepEqual([fsdDesign.label, fsdDesign.act], ["设计 FSD", { kind: "step", action: "gen-fsd" }]);
  assert.equal(fsdDesign.form.template, '/ait fsd create [FSD]-demo-login --version v1.0 --action add --parent [PRD]-demo "{{intent}}"');
  assert.equal(s.forms["gen-fsd"].template, fsdDesign.form.template, "阶段表单与右键表单同源");

  s = derive("fsd-creating", afterFsdGraph());
  assert.deepEqual([s.step, s.sub, s.actions], [3, "draft", ["lock-fsd", "discard"]]);
  assert.deepEqual(s.chunks["[FSD]-demo"], { status: "draft", origin: "new" });
  // 方案设计的草稿：右击可基于草稿继续设计（文件内没有 depends_on，不下发顺序）
  assert.equal(s.menu["[FSD]-demo"][0].label, "继续设计 FSD");
  assert.deepEqual(Object.keys(s.designOrder), [], "文件内没有 depends_on，不下发顺序");
  assert.equal(s.menu["[PRD]-demo"][0].note, "FSD 草稿待确认：请使用操作栏的「确认锁定」或「丢弃」");

  s = derive("fsd-creating", afterFsdGraph(), { marks: marks({ accepted: true }) });
  assert.deepEqual([s.sub, s.actions, s.pendingCount, s.involvedCount], ["locked", ["redesign-fsd", "continue"], 1, 2]);
  assert.deepEqual(s.chunks["[FSD]-demo"], { status: "pending", origin: "new" });
  assert.deepEqual(s.menu["[FSD]-demo"].map((i) => i.label), ["Decompose（按组织架构拆分）", "标记设计完成"]);
  // Decompose 表单：带 skill、父功能块与默认子根 id，模板是 /ait fsd decompose
  const decForm = s.menu["[FSD]-demo"][0].form;
  assert.equal(decForm.skill, "ait-fsd-decompose");
  assert.deepEqual(decForm.fields.map((f) => [f.key, f.required]), [["parent", true], ["child", true], ["intent", false]]);
  assert.deepEqual(decForm.fields.map((f) => f.defaultValue), ["[FSD]-demo:auth", "[FSD]-demo-auth", undefined]);
  assert.equal(decForm.template, '/ait fsd decompose {{parent}} {{child}} --version v1.0 "{{intent}}"');
  assert.match(decForm.description, /团队/);
  assert.equal(s.menu["[PRD]-demo"][0].note, "该需求暂无待设计的 FSD（差集已清空）");

  const done = marks({ accepted: true, done: ["[FSD]-demo"] });
  s = derive("fsd-creating", afterFsdGraph(), { marks: done });
  assert.equal(s.chunks["[FSD]-demo"].status, "done");
  assert.equal(s.pendingCount, 0);
  assert.equal(s.menu["[FSD]-demo"][0].note, "设计已完成；TDD 在「实现规划中」（方案锁定之后）设计");

  s = derive("fsd-confirm", afterFsdGraph(), { marks: done });
  assert.deepEqual([s.step, s.sub, s.actions, s.missingCount, s.canRevertTo], [5, "idle", ["design-tdd"], 1, "方案设计中"]);
  assert.deepEqual(s.chunks["[FSD]-demo"], { status: "done", origin: "new", needsTdd: true });
  const tddItem = s.menu["[FSD]-demo"][0];
  assert.deepEqual([tddItem.label, tddItem.act.action], ["设计 TDD", "design-tdd"]);
  assert.equal(tddItem.form.template, '/ait tdd create [TDD]-demo-auth --parent [FSD]-demo:auth --version v1.0 "{{intent}}"');
  assert.equal(s.forms["design-tdd"].template, tddItem.form.template);

  s = derive("tdd-creating", afterTddGraph(), { marks: done });
  assert.deepEqual([s.step, s.sub, s.actions, s.missingCount], [5, "draft", ["lock-tdd", "discard"], 0]);
  assert.deepEqual(s.chunks["[TDD]-demo-auth"], { status: "draft", origin: "new" });
  assert.equal(s.chunks["[FSD]-demo"].needsTdd, undefined);
  assert.deepEqual(s.menu["[TDD]-demo-auth"].map((i) => [i.label, i.act.action, i.act.chunkId]), [["重新设计 TDD", "redesign-tdd", "[FSD]-demo"]]);
  assert.equal(s.menu["[FSD]-demo"][0].act.action, "redesign-tdd", "已有 TDD 草稿的 FSD → 重新设计 TDD");

  // tdd-creating 且仍有未设计的 FSD：设计 TDD 按钮保留，确认锁定受 G7 约束
  const partial = afterTddGraph();
  partial.files[1].chunks.push({ id: "[FSD]-demo:session", kind: "feature", title: "会话", diff: "changed" });
  s = derive("tdd-creating", partial, { marks: done });
  assert.deepEqual([s.sub, s.actions, s.missingCount], ["draft", ["design-tdd", "lock-tdd", "discard"], 1]);

  for (const [phase, step, actions, canRevertTo] of [
    ["tdd-confirm", 7, ["codegen"], "实现规划中"],
    ["codegen", 8, ["version-confirm"], null], // 相位只能前进：没有回退命令
    ["version-confirm", 9, ["merge"], null],
  ]) {
    s = derive(phase, afterTddGraph(), { marks: done });
    assert.deepEqual([s.step, s.sub, s.actions, s.canRevertTo], [step, "idle", actions, canRevertTo], phase);
    assert.equal(s.chunks["[TDD]-demo-auth"].status, "committed");
  }

  s = derive("merged", afterTddGraph(), { marks: done });
  assert.deepEqual([s.step, s.actions, s.merged, s.involvedCount], [10, ["next-version"], true, 0]);
  assert.equal(s.chunks["[FSD]-demo"].status, "committed", "合并后标识清除");
  assert.equal(s.menu["[FSD]-demo"][0].note, "基线 chunk（本次迭代未涉及），只读");
  assert.ok(Object.values(s.menu).every((items) => items.every((it) => !it.act)), "G5：合并后菜单只剩说明行，没有任何可执行的 chunk 操作");
});

test("designQueue：草稿态 FSD 按 depends_on 给出建议顺序；提供方待重设计时使用方被前置阻塞", () => {
  const chunksOf = (changed) => [
    { id: "[FSD]-m", kind: "root", title: "模块", diff: "changed" },
    ...[["a", "A"], ["b", "B"], ["c", "C"]].map(([k, t]) => ({ id: `[FSD]-m:${k}`, kind: "feature", title: t, ...(changed.includes(k) ? { diff: "changed" } : {}) })),
  ];
  const graph = (changed) => ({
    files: [
      { id: "[PRD]-demo", layer: "prd", chunks: [{ id: "[PRD]-demo", kind: "root", title: "演示" }] },
      { id: "[FSD]-m", layer: "fsd", chunks: chunksOf(changed) },
    ],
    edges: [
      { type: "derives", from: "[PRD]-demo", to: "[FSD]-m" },
      // 使用方 → 提供方：b 依赖 a；c 依赖 a、b
      { type: "depends_on", from: "[FSD]-m:b", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:b" },
    ],
  });

  // 迭代：a 已重新设计，b / c 受波及待重设计 → 右击 c 必须先设计 b（a 已就位，不再阻塞）
  let s = derive("fsd-creating", graph(["a"]));
  assert.deepEqual([s.step, s.sub], [3, "draft"]);
  const item = s.menu["[FSD]-m"][0];
  assert.deepEqual([item.label, item.act.action], ["继续设计 FSD", "design-fsd"]);
  assert.equal(item.form.template, '/ait fsd create [FSD]-m --version v1.0 --action modify "{{chunk}} {{intent}}"');
  assert.deepEqual(item.form.order, ["[FSD]-m:a", "[FSD]-m:b（受波及，待重新设计）", "[FSD]-m:c（受波及，待重新设计）"], "提供方排在使用方前面");
  assert.deepEqual(s.designOrder["[FSD]-m"].chunks, { "[FSD]-m:c": [{ id: "[FSD]-m:b", title: "B" }] }, "只有 c 被前置阻塞；b 的提供方 a 已就位");

  // 首次设计：全部是本次新增，没有待重设计项 → 只给建议顺序，不阻塞任何功能块
  s = derive("fsd-creating", graph(["a", "b", "c"]));
  assert.deepEqual(s.menu["[FSD]-m"][0].form.order, ["[FSD]-m:a", "[FSD]-m:b", "[FSD]-m:c"]);
  assert.deepEqual(s.designOrder["[FSD]-m"].chunks, {});
});

test("FSD 的操作是功能块级的：右击功能块得到它自己的 Decompose，已拆的功能块置灰并指向子 FSD", () => {
  const g = afterFsdGraph();
  g.files[1].chunks.push({ id: "[FSD]-demo:session", kind: "feature", title: "会话", diff: "changed" });
  const accepted = { marks: marks({ accepted: true }) };
  let s = derive("fsd-creating", g, accepted);
  assert.deepEqual([s.menu["[FSD]-demo:auth"][0].dis, s.menu["[FSD]-demo:auth"][0].act.action, s.menu["[FSD]-demo:auth"][0].form.children["[FSD]-demo:auth"]], [false, "decompose", "[FSD]-demo-auth"]);
  assert.deepEqual(s.menu["[FSD]-demo:auth"].map((it) => it.label), ["Decompose（按组织架构拆分）"], "不受波及的功能块没有重新设计");
  assert.deepEqual(s.splitViews["[FSD]-demo:auth"], { status: "pending", origin: "new" });
  assert.equal(s.menu["[FSD]-demo"].length, 2, "右击文件本身仍是文件级菜单（Decompose / 标记设计完成）");
  // :auth 已拆出子 FSD
  g.files.push({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:token", kind: "feature", title: "令牌" }]) });
  g.edges.push({ type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" });
  s = derive("fsd-creating", g, accepted);
  assert.deepEqual([s.menu["[FSD]-demo:auth"][0].dis, s.menu["[FSD]-demo:auth"][0].why], [true, "已拆出子 FSD [FSD]-demo-auth：请在该子 FSD 上继续设计"]);
  assert.deepEqual(s.splitViews["[FSD]-demo:auth"], { status: "split", origin: "new" });
  assert.equal(s.menu["[FSD]-demo:session"][0].dis, false, "还没拆的功能块仍可拆");
  assert.deepEqual(s.menu["[FSD]-demo"], [{ note: "已拆分：请在子 FSD 上继续 Decompose / 标记设计完成" }], "右击文件本身仍是文件级菜单");
});

test("设计已接受后：受波及的功能块按功能块「重新设计」，依赖未设计完时给出先后顺序", () => {
  const chunksOf = () => [
    { id: "[FSD]-m", kind: "root", title: "模块", diff: "changed" },
    { id: "[FSD]-m:a", kind: "feature", title: "A", diff: "changed" },
    { id: "[FSD]-m:b", kind: "feature", title: "B" },
    { id: "[FSD]-m:c", kind: "feature", title: "C" },
  ];
  const g = {
    files: [{ id: "[PRD]-demo", layer: "prd", chunks: [{ id: "[PRD]-demo", kind: "root", title: "演示" }] }, { id: "[FSD]-m", layer: "fsd", chunks: chunksOf() }],
    edges: [
      { type: "derives", from: "[PRD]-demo", to: "[FSD]-m" },
      { type: "depends_on", from: "[FSD]-m:b", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:b" },
    ],
  };
  const s = derive("fsd-creating", g, { marks: marks({ accepted: true }) });
  assert.deepEqual([s.sub, s.chunks["[FSD]-m"].status], ["locked", "pending"]);
  const label = (cid) => s.menu[cid].map((it) => it.label);
  assert.deepEqual(label("[FSD]-m:a"), ["Decompose（按组织架构拆分）"], "已设计过的 a 不需要重新设计");
  assert.deepEqual(label("[FSD]-m:b"), ["Decompose（按组织架构拆分）", "重新设计 FSD"]);
  assert.deepEqual(label("[FSD]-m:c"), ["Decompose（按组织架构拆分）", "重新设计 FSD"]);
  assert.match(s.menu["[FSD]-m:c"][1].desc, /依赖的功能块还没设计完/);
  assert.doesNotMatch(s.menu["[FSD]-m:b"][1].desc, /依赖的功能块还没设计完/, "b 的依赖 a 已设计，不再提示");
  const form = s.menu["[FSD]-m:b"][1].form;
  assert.deepEqual([form.fields[0].key, form.template], ["chunk", '/ait fsd create [FSD]-m --version v1.0 --action modify "{{chunk}} {{intent}}"']);
  assert.deepEqual(form.order, ["[FSD]-m:a", "[FSD]-m:b（受波及，待重新设计）", "[FSD]-m:c（受波及，待重新设计）"], "表单里带建议设计顺序");
  assert.deepEqual(s.designOrder["[FSD]-m"].chunks, { "[FSD]-m:c": [{ id: "[FSD]-m:b", title: "B" }] }, "c 要先设计 b");
  assert.deepEqual(s.splitViews["[FSD]-m:c"], { status: "pending", origin: "new", stale: true });
  // 子模块的重新设计只能经 fsd decompose
  g.edges.push({ type: "decomposes", from: "[FSD]-m:b", to: "[FSD]-m-b" });
  g.files.push({ id: "[FSD]-m-b", layer: "fsd", chunks: [{ id: "[FSD]-m-b", kind: "root", title: "B" }, { id: "[FSD]-m-b:x", kind: "feature", title: "X" }] });
  g.files[1].chunks.push({ id: "[FSD]-m:c", kind: "feature", title: "C", diff: "changed" }, { id: "[FSD]-m:TEST", kind: "test", title: "TEST", diff: "changed" });
  const child = derive("fsd-creating", g, { marks: marks({ accepted: true }) });
  assert.match(child.menu["[FSD]-m-b:x"][1].form.template, /^\/ait fsd decompose \[FSD\]-m:b \[FSD\]-m-b --version v1.0 --action modify/);
});

/** FSD 内 a → b → c 的 depends_on 链（b 依赖 a，c 依赖 a、b） */
function dependencyGraph() {
  return {
    files: [
      { id: "[PRD]-demo", layer: "prd", chunks: [{ id: "[PRD]-demo", kind: "root", title: "演示" }] },
      { id: "[FSD]-m", layer: "fsd", chunks: changed([
        { id: "[FSD]-m", kind: "root", title: "模块" },
        { id: "[FSD]-m:a", kind: "feature", title: "A" },
        { id: "[FSD]-m:b", kind: "feature", title: "B" },
        { id: "[FSD]-m:c", kind: "feature", title: "C" },
      ]) },
    ],
    edges: [
      { type: "derives", from: "[PRD]-demo", to: "[FSD]-m" },
      { type: "depends_on", from: "[FSD]-m:b", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:a" },
      { type: "depends_on", from: "[FSD]-m:c", to: "[FSD]-m:b" },
    ],
  };
}

test("Decompose 有依赖时不按队列自动拆：下发顺序材料、门禁拒绝，由用户逐个执行", async () => {
  const g = dependencyGraph();
  const s = derive("fsd-creating", g, { marks: marks({ accepted: true }) });
  assert.deepEqual(s.decomposeOrder["[FSD]-m"].queue.map((m) => [m.id, m.waiting]), [
    ["[FSD]-m:a", true], ["[FSD]-m:b", true], ["[FSD]-m:c", true],
  ], "提供方排在使用方前面，且都待拆解");
  assert.equal(s.decomposeOrder["[FSD]-m"].next, "[FSD]-m:a", "提示当前应先设计的目标");
  assert.deepEqual(s.decomposeOrder["[FSD]-m"].chunks, {
    "[FSD]-m:b": [{ id: "[FSD]-m:a", title: "A" }],
    "[FSD]-m:c": [{ id: "[FSD]-m:a", title: "A" }, { id: "[FSD]-m:b", title: "B" }],
  });
  assert.equal(s.decomposeOrder["[PRD]-demo"], undefined, "只有 FSD 文件才下发");

  const t = mockTransport({ phase: "fsd-creating", graph: g });
  combine(t, discussionScript(t, { fsdGraph: () => g }), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.step({ action: "lock-fsd" });
  const opens = t.calls.open.length;

  let r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-m" });
  assert.deepEqual([r.ok, r.code], [false, "DECOMPOSE_ORDER_REQUIRED"], "无 parent 的全量队列拆分被拒");
  assert.deepEqual(r.order.map((m) => m.id), ["[FSD]-m:a", "[FSD]-m:b", "[FSD]-m:c"]);
  assert.equal(r.next, "[FSD]-m:a");
  assert.equal(r.fid, "[FSD]-m");
  assert.equal(t.calls.open.length, opens, "没有开启任何讨论，零落盘");
  const blocked = (await orch.status()).run.blocked;
  assert.equal(blocked.code, "DECOMPOSE_ORDER_REQUIRED");
  assert.equal(blocked.order.length, 3, "自动执行停下后，状态轮询也能拿到弹窗所需的顺序材料");
  assert.equal(blocked.fid, "[FSD]-m");

  r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-m", parent: "[FSD]-m:c" });
  assert.equal(r.code, "DECOMPOSE_ORDER_REQUIRED", "跳过未拆的提供方同样被拒");
  assert.deepEqual(r.ahead.map((a) => a.id), ["[FSD]-m:a", "[FSD]-m:b"]);
  assert.equal(t.calls.open.length, opens);

  // 用户按提示从 a 开始：上游无待拆项 → 只讨论这一个 parent
  r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-m", parent: "[FSD]-m:a" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(discTasks(t).at(-1).parent, "[FSD]-m:a");
  assert.equal(discTasks(t).length, 1, "没有按队列连拆 b、c");
});

test("derive：迭代场景——受波及未重设计的 FSD 属于本版本涉及范围（变更 · 未处理）", () => {
  let s = deriveWorkflowState({ version: "v2.0", phase: "prd-confirm", graph: iterationStart(), baseIds: ITER_BASE, marks: marks(), busy: false });
  assert.deepEqual([s.step, s.sub, s.actions], [3, "idle", ["gen-fsd"]]);
  assert.deepEqual(s.chunks["[PRD]-demo"], { status: "committed", origin: "changed" });
  assert.equal(s.chunks["[FSD]-demo"].origin, "changed", "受上游改动波及");
  assert.equal(s.involvedCount, 3, "PRD + 受波及的 FSD / TDD");
  s = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: iterationStart(), baseIds: ITER_BASE, marks: marks({ accepted: true }), busy: false });
  assert.deepEqual(s.chunks["[FSD]-demo"], { status: "pending", origin: "changed" });
  assert.equal(s.pendingCount, 1);
  assert.equal(s.menu["[FSD]-demo"][0].note, "FSD 设计尚未接受：请先「确认锁定」或「丢弃」", "受波及但未重设计的存量 FSD：未处理，且尚未接受");
  // 未受波及的存量文件保持 baseline
  const g = afterFsdGraph();
  g.files.push({ id: "[FSD]-untouched", layer: "fsd", chunks: [{ id: "[FSD]-untouched", kind: "root" }] });
  s = derive("fsd-creating", g, { baseIds: new Set(["[FSD]-untouched"]), marks: marks({ accepted: true }) });
  assert.deepEqual(s.chunks["[FSD]-untouched"], { status: "committed", origin: "baseline" });
  assert.equal(s.menu["[FSD]-untouched"][0].note, "基线 chunk（本次迭代未涉及），只读");
  // G4：执行中菜单项禁用并给出原因
  s = derive("fsd-creating", g, { baseIds: new Set(["[FSD]-untouched"]), marks: marks({ accepted: true }), busy: true });
  assert.deepEqual([s.busy, s.menu["[FSD]-demo"][0].dis, s.menu["[FSD]-demo"][0].why], [true, true, "正在执行中，请稍候"]);
  // 没有功能 split 的 FSD：Decompose 置灰并给原因，标记设计完成仍可用
  s = derive("fsd-creating", { files: [{ id: "[FSD]-bare", layer: "fsd", chunks: changed([{ id: "[FSD]-bare", kind: "root" }]) }], edges: [] }, { marks: marks({ accepted: true }) });
  assert.equal(s.menu["[FSD]-bare"][0].why, "该 FSD 没有可拆分的功能 split");
  assert.equal(s.menu["[FSD]-bare"][1].dis, false);
});

test("derive：文档内已有 split 细化 TDD 的 FSD 不能再 Decompose（文档级规则，菜单置灰并给出原因）", () => {
  // afterTddGraph：[FSD]-demo:auth 已有 details → [TDD]-demo-auth。ait-core 的限制是文档级的：
  // 「FSD 文档的 split 不得同时分解子 FSD 与细化 TDD（含 :TEST）」——同文档的其它功能 split 也不能再拆
  const g = afterTddGraph();
  g.files[1].chunks.push({ id: "[FSD]-demo:session", kind: "feature", title: "会话", diff: "changed" });
  const s = derive("fsd-creating", g, { marks: marks({ accepted: true }) });
  assert.equal(s.chunks["[FSD]-demo"].status, "pending");
  assert.equal(s.menu["[FSD]-demo"][0].act.action, "decompose");
  assert.equal(s.menu["[FSD]-demo"][0].dis, true, ":session 自身没有 TDD，但同文档已有 TDD");
  assert.match(s.menu["[FSD]-demo"][0].why, /TDD/);
  assert.equal(s.menu["[FSD]-demo"][1].dis, false, "标记设计完成仍可用");
});

test("没有活动版本时用版本列表判定「已合并」：合并后 state 报 NO_VERSION，工作流仍是终态", async () => {
  // 真实 ait-core：合并后没有活动版本，state 查询报 NO_VERSION
  const t = mockTransport({ phase: "merged", noState: true, versions: [{ version: "v1.0", status: "merged" }] });
  const orch = createWorkflowOrchestrator(t);
  const st = await orch.status();
  assert.deepEqual([st.state.step, st.state.merged, st.state.actions, st.state.version, st.state.phase], [10, true, ["next-version"], "v1.0", "merged"]);
  assert.equal((await orch.step({ action: "merge" })).code, "ALREADY_MERGED", "G5：合并后写操作禁用");
  assert.equal((await orch.setMode({ mode: "auto" })).code, "ALREADY_MERGED");
  // 空白项目（没有任何版本）：仍是「无版本」起点
  const blank = mockTransport({ phase: null, noState: true, versions: [] });
  const o2 = createWorkflowOrchestrator(blank);
  assert.deepEqual([(await o2.status()).state.step, (await o2.setMode({ mode: "auto" })).code], [0, "NO_VERSION"]);
});

test("自动链：合并后没有活动版本（state 不可读）也算完成，不误报 BAD_PHASE", async () => {
  const t = mockTransport({ phase: "version-confirm", noState: true, versions: [] });
  // 首过 state 仍可读（version-confirm），merge 成功后变为「无活动版本 + 已合入版本列表」
  let merged = false;
  t.info = async (type) => {
    if (type === "state") {
      if (merged) throw new Error("NO_VERSION");
      return { version: "v1.0", phase: "version-confirm" };
    }
    if (type === "versions") return { versions: merged ? [{ version: "v1.0", status: "merged" }] : [] };
    if (type === "graph") return afterTddGraph();
    throw new Error(`unexpected info ${type}`);
  };
  combine(t, ({ s, text }) => {
    if (text.includes("--confirm-token") && text.startsWith("/ait version merge")) merged = true;
    return commandScript(t)({ s, text });
  });
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.setMode({ mode: "auto" })).ok, true);
  const fin = await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st), 3000);
  assert.deepEqual([fin.run.status, fin.state.merged, fin.mode], ["completed", true, "manual"], JSON.stringify(fin.run.error));
});

// ── plan1 第五版：方案设计门禁差集与「下一步设计目标」同源下发 ──────────────

test("derive：方案设计中下发 fsd 差集门禁与下一步 ait fsd create 目标", () => {
  const g = baseGraph(); // [PRD]-demo:login 没有 derives 边，尚无任何 FSD
  const s = derive("fsd-creating", g);
  assert.deepEqual([s.gate.uncovered, s.gate.stale, s.gate.pending], [1, 0, 0]);
  assert.match(s.gate.error, /1 个需求条目未拆分设计/);
  assert.equal(s.nextFsd.reason, "uncovered");
  assert.equal(s.nextFsd.target, "[FSD]-demo-login");
  assert.deepEqual(s.nextFsd.args, ["fsd", "create", "[FSD]-demo-login", "--version", "v1.0", "--action", "add", "--parent", "[PRD]-demo"]);
  assert.match(s.nextFsd.ask, /derives: \["\[PRD\]-demo:login"\]/);
  // 与 layerGate（手输 /ait fsd confirm 的硬门禁）用同一个差集：文案必须一致
  const orch = createWorkflowOrchestrator(mockTransport({ phase: "fsd-creating", graph: g }));
  return orch.confirmGate({ text: "/ait fsd confirm" }).then((r) => {
    assert.equal(r.error, s.gate.error);
  });
});

test("derive：刚进方案设计中（phase=prd-confirm）就给出可执行的 ait fsd create", () => {
  const s = derive("prd-confirm", baseGraph());
  assert.deepEqual([s.step, s.sub, s.actions], [3, "idle", ["gen-fsd"]]);
  assert.equal(s.gate.uncovered, 1);
  assert.equal(s.nextFsd.target, "[FSD]-demo-login");
});

test("derive：差集清空后 gate 归零、nextFsd 为空，继续往下走不会被拦", () => {
  const done = marks({ accepted: true, done: ["[FSD]-demo"] });
  const s = derive("fsd-creating", afterFsdGraph(), { marks: done });
  assert.deepEqual(s.gate, { uncovered: 0, stale: 0, pending: 0, error: null, items: [], undeclared: [] });
  assert.equal(s.nextFsd, null);
  assert.equal(s.pendingCount, 0);
  assert.ok(s.actions.includes("continue"));
});

test("derive：FSD 已基于全量 PRD 设计过时，缺 split 级 derives 申报的需求只提示、不阻塞", () => {
  const done = marks({ accepted: true, done: ["[FSD]-demo"] });
  // 首次全量设计：FSD 本版本改写，但功能 split 没写 derives 申报
  const g = afterFsdGraph();
  g.edges = g.edges.filter((e) => e.from !== "[PRD]-demo:login");
  let s = derive("fsd-creating", g, { marks: done });
  assert.deepEqual([s.gate.uncovered, s.gate.stale, s.gate.pending, s.gate.error], [0, 0, 0, null]);
  assert.deepEqual(s.gate.items, [], "layerGate 用同一份差集：硬门禁同样放行");
  assert.deepEqual(s.gate.undeclared, [{ id: "[PRD]-demo:login", title: "登录" }]);
  assert.equal(s.nextFsd, null, "没有待设计目标，不再给「继续设计 FSD」");
  // 设计之后 PRD 又多一条没申报的需求：同样视为已被全文设计承接
  g.files[0].chunks.push({ id: "[PRD]-demo:audit", kind: "req", title: "审计" });
  s = derive("fsd-creating", g, { marks: done });
  assert.deepEqual([s.gate.uncovered, s.nextFsd], [0, null]);
  assert.deepEqual(s.gate.undeclared, [
    { id: "[PRD]-demo:login", title: "登录" },
    { id: "[PRD]-demo:audit", title: "审计" },
  ]);
});

test("derive：FSD 是基线旧稿时，没有 derives 边的需求仍是阻塞项并点名（第五版 #4）", () => {
  const g = afterFsdGraph();
  g.files[0].chunks[1].diff = undefined; // 需求是存量（未改动），排除 stale 的干扰
  g.files[1].chunks = g.files[1].chunks.map((c) => ({ ...c, diff: undefined })); // FSD 未在本版本改写
  g.files[0].chunks.push({ id: "[PRD]-demo:audit", kind: "req", title: "审计" }); // 本版本新增、未覆盖
  const s = derive("fsd-creating", g, { marks: marks({ accepted: true, done: ["[FSD]-demo"] }) });
  assert.equal(s.pendingCount, 0, "前端原本只看 pendingCount，会以为可以继续");
  assert.deepEqual([s.gate.uncovered, s.gate.pending], [1, 0]);
  assert.deepEqual(s.gate.items, [{ id: "[PRD]-demo:audit", title: "审计", kind: "uncovered" }]);
  assert.deepEqual(s.gate.undeclared, []);
  assert.match(s.gate.error, /\[PRD\]-demo:audit/);
  assert.equal(s.nextFsd.target, "[FSD]-demo", "已有 FSD 根 → 继续设计为 modify");
  assert.deepEqual(s.nextFsd.args, ["fsd", "create", "[FSD]-demo", "--version", "v1.0", "--action", "modify"]);
});

test("derive：迭代场景 stale 目标给出重设计提问；非方案设计阶段不下发", () => {
  const s = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: iterationStart(), baseIds: ITER_BASE, marks: marks({ accepted: true }), busy: false });
  assert.deepEqual([s.gate.stale, s.gate.pending, s.nextFsd.reason], [1, 1, "stale"]);
  assert.equal(s.nextFsd.target, "[FSD]-demo");
  assert.match(s.nextFsd.ask, /受本版本上游改动/);
  assert.match(s.nextFsd.ask, /FSD split \[FSD\]-demo:auth/, "只有一个 stale 目标时取它本身");
  const idle = derive("fsd-confirm", afterFsdGraph());
  assert.deepEqual(idle.gate, { uncovered: 0, stale: 0, pending: 0, error: null, items: [], undeclared: [] });
  assert.equal(idle.nextFsd, null);
});

/** 第六版 #1 夹具：同一 FSD 文件内 :auth 依赖 :token，上游需求改动同时波及两者。
 *  按 id 排序 :auth（consumer）在前，但 ait-core 写时门禁 IMPACT_UNRESOLVED 会拒掉它
 *  （"Target :auth is waiting for provider :token"）——必须先设计被依赖的 :token。 */
function dependentStaleGraph() {
  const g = iterationStart();
  g.files[1].chunks.push({ id: "[FSD]-demo:token", kind: "feature", title: "令牌" });
  g.edges.push(
    { type: "derives", from: "[PRD]-demo:login", to: "[FSD]-demo:token" },
    { type: "depends_on", from: "[FSD]-demo:auth", to: "[FSD]-demo:token" },
  );
  return g;
}

test("第六版 #1：FSD 重设计先设计被依赖的 chunk——nextFsd 取 depends_on 的 provider", () => {
  const s = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: dependentStaleGraph(), baseIds: ITER_BASE, marks: marks({ accepted: true }), busy: false });
  assert.deepEqual(s.gate.items.filter((p) => p.kind === "stale").map((p) => p.id), ["[FSD]-demo:auth", "[FSD]-demo:token"], "门禁清单照常点名，不受排序影响");
  assert.match(s.nextFsd.ask, /FSD split \[FSD\]-demo:token（令牌）/, "首个设计目标是 provider :token，而不是 id 更靠前的 consumer :auth");
});

test("第六版 #1：designStage 按 provider → consumer 的顺序逐个开讨论", async () => {
  let cur = dependentStaleGraph();
  const t = mockTransport({ phase: "fsd-creating", graph: cur, baseline: { files: [...ITER_BASE].map((id) => ({ id })), edges: [] } });
  const asked = [];
  t.onDeliver(({ s, text }) => {
    if (s.kind !== "discussion") return null;
    const id = /FSD split (\[FSD\]-demo:\w+)/.exec(text)?.[1];
    asked.push(id);
    // 草稿写入后该 split 成为本版本改写（diff=changed），不再是待重设计目标
    cur = { ...cur, files: cur.files.map((f) => (f.id === "[FSD]-demo" ? { ...f, chunks: f.chunks.map((c) => (c.id === id ? { ...c, diff: "changed" } : c)) } : f)) };
    t.setGraph(cur);
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo", data: { file: "fsd/[FSD]-demo" } });
    return {};
  });
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.step({ action: "gen-fsd" })).ok, true);
  assert.deepEqual(asked, ["[FSD]-demo:token", "[FSD]-demo:auth"]);
});

/** ait-specgraph/2 的迭代场景：顶层模块 [FSD]-demo 已拆出子模块 [FSD]-demo-auth，本版本 PRD 有改动。
 *  topChanged = 顶层模块是否已在本版本重新设计（未重新设计时子模块还不会被波及）。 */
function decomposedIterationGraph(topChanged) {
  const TOP = "[FSD]-demo";
  const CHILD = "[FSD]-demo-auth";
  const chunks = (list) => list.map(([id, kind, title]) => ({ id, kind, title }));
  return {
    graph_schema: "ait-specgraph/2",
    files: [
      { id: "[PRD]-demo", layer: "prd", chunks: chunks([["[PRD]-demo", "root", "演示"], ["[PRD]-demo:login", "req", "登录"]])
        .map((c) => (c.id === "[PRD]-demo:login" ? { ...c, diff: "changed" } : c)) },
      { id: TOP, layer: "fsd", chunks: (topChanged ? changed : (x) => x)(chunks([[TOP, "root", "认证域"], [`${TOP}:auth`, "feature", "认证"]])) },
      { id: CHILD, layer: "fsd", chunks: chunks([[CHILD, "root", "认证"], [`${CHILD}:feature_one`, "feature", "功能一"]]) },
    ],
    edges: [
      { type: "derives", from: "[PRD]-demo", to: TOP },
      { type: "decomposes", from: `${TOP}:auth`, to: CHILD },
    ],
  };
}

test("ait-specgraph/2 迭代：已拆分的顶层模块重新设计时，提问要求新需求并入既有功能块", () => {
  const s = deriveWorkflowState({ version: "v2.0", phase: "prd-confirm", graph: decomposedIterationGraph(false), baseIds: new Set(["[PRD]-demo", "[FSD]-demo", "[FSD]-demo-auth"]), marks: marks(), busy: false });
  assert.deepEqual([s.nextFsd.target, s.nextFsd.reason], ["[FSD]-demo", "uncovered"]);
  // 顶层模块仍走 fsd create；只有子模块的重新确认才走 decompose
  assert.deepEqual(s.nextFsd.args, ["fsd", "create", "[FSD]-demo", "--version", "v2.0", "--action", "modify"]);
  assert.match(s.nextFsd.ask, /不要新增功能块/);
  // 没拆分过的模块不给这条约束
  const leaf = derive("prd-confirm", { graph_schema: "ait-specgraph/2", ...baseGraph() });
  assert.doesNotMatch(leaf.nextFsd.ask, /不要新增功能块/);
});

test("ait-specgraph/2 迭代：顶层模块改完后，受波及的子模块经 fsd decompose 重新确认", async () => {
  let cur = decomposedIterationGraph(true);
  // core 的版本待办（scope.file 带层目录与 .md 后缀）点名了受波及的子模块
  cur.pending = [{ root_id: "[FSD]-demo-auth", file: "fsd/[FSD]-demo-auth.md", layer: "fsd", causes: [], reason: "Affected specification requires analysis of its confirmed upstream source." }];
  const t = mockTransport({ phase: "fsd-creating", graph: cur, baseline: { files: [], edges: [] } });
  const s = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: cur, baseIds: new Set(), marks: marks({ accepted: true }), busy: false });
  assert.equal(s.nextFsd.target, "[FSD]-demo-auth");
  assert.deepEqual(s.nextFsd.args, ["fsd", "decompose", "[FSD]-demo:auth", "[FSD]-demo-auth", "--version", "v2.0", "--action", "modify"]);
  assert.match(s.nextFsd.ask, /受本版本上游改动/);
  // 自动链同样带着父功能块开会话：agent 据此发 fsd decompose，而不是会被 core 拒绝的 fsd create
  t.onDeliver(({ s: session }) => {
    if (session.kind !== "discussion") return null;
    cur = { ...cur, files: cur.files.map((f) => (f.id === "[FSD]-demo-auth" ? { ...f, chunks: changed(f.chunks) } : f)) };
    t.setGraph(cur);
    t.emit(session.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo-auth", data: { file: "fsd/[FSD]-demo-auth.md" } });
    return {};
  });
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.step({ action: "gen-fsd" })).ok, true);
  assert.deepEqual(discTasks(t).map(({ parent, action, rootChunkId }) => [rootChunkId, action, parent]), [["[FSD]-demo-auth", "modify", "[FSD]-demo:auth"]]);
  // 子模块经「完整空差异」重新确认后正文未变（diff 不是 changed）：core 的待办里它已消失，不再算受波及
  const settled = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: { ...decomposedIterationGraph(true), pending: [] }, baseIds: new Set(), marks: marks({ accepted: true }), busy: false });
  assert.deepEqual([settled.gate.stale, settled.nextFsd], [0, null]);
});

test("ait-specgraph/2 迭代：受波及的 TDD 按 core 待办判定——重新确认后即使正文未变也不再算待设计", () => {
  const g = decomposedIterationGraph(true);
  const TDD = "[TDD]-demo-auth";
  g.files.push({ id: TDD, layer: "tdd", chunks: [{ id: TDD, kind: "tdd", title: "认证实现" }, { id: `${TDD}:TEST`, kind: "test", title: "单测" }] });
  g.edges.push({ type: "details", from: "[FSD]-demo-auth:feature_one", to: TDD });
  const deriveTdd = (graph) => deriveWorkflowState({ version: "v2.0", phase: "fsd-confirm", graph, baseIds: new Set(), marks: marks({ accepted: true }), busy: false });
  // 旧图口径（没有 pending）：按改动闭包，TDD 文件仍受波及
  assert.equal(deriveTdd(g).missingCount, 2);
  // core 待办点名了这份 TDD：照常重新设计
  const owedGraph = { ...g, pending: [{ root_id: TDD, file: `tdd/${TDD}.md`, layer: "tdd", causes: [], reason: "Affected specification requires analysis of its confirmed upstream source." }] };
  assert.equal(deriveTdd(owedGraph).missingCount, 2);
  // 重新确认后正文未变，但 core 的待办里它已消失：不再待设计，实现层可以锁定
  const settled = deriveTdd({ ...g, pending: [] });
  assert.deepEqual([settled.missingCount, settled.gate.stale], [0, 0]);
});

test("derive：已拆分的 FSD 标「已拆分」，子 FSD 进入「未处理」", () => {
  const g = afterFsdGraph();
  g.files.push({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:login", kind: "feature", title: "登录" }]) });
  g.edges.push({ type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" });
  const s = derive("fsd-creating", g, { marks: marks({ accepted: true }) });
  assert.equal(s.chunks["[FSD]-demo"].status, "split");
  assert.deepEqual(s.menu["[FSD]-demo"], [{ note: "已拆分：请在子 FSD 上继续 Decompose / 标记设计完成" }]);
  assert.equal(s.chunks["[FSD]-demo-auth"].status, "pending");
  assert.equal(s.pendingCount, 1);
});

test("ait-specgraph/2：模块只拆了一部分功能块——父 FSD 仍是「未处理」，可继续 Decompose 且不能标记完成", () => {
  const g = { ...afterFsdGraph(), graph_schema: "ait-specgraph/2" };
  g.files[1].chunks.push({ id: "[FSD]-demo:session", kind: "feature", title: "会话", diff: "changed" });
  g.files.push({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:token", kind: "feature", title: "令牌" }]) });
  g.edges.push({ type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" });
  const accepted = { marks: marks({ accepted: true }) };
  const s = derive("fsd-creating", g, accepted);
  assert.deepEqual([s.chunks["[FSD]-demo"].status, s.pendingCount, s.gate.pending], ["pending", 2, 2], "父 FSD 与子 FSD 都计入未处理");
  assert.deepEqual(s.menu["[FSD]-demo"].map((it) => it.act?.action ?? it.note), ["decompose"], "只给 Decompose，不给标记设计完成");
  const form = s.menu["[FSD]-demo"][0].form;
  assert.equal(form.template, '/ait fsd decompose {{parent}} {{child}} --version v1.0 "{{intent}}"');
  assert.deepEqual([form.fields.find((f) => f.key === "parent").defaultValue, form.children], ["[FSD]-demo:session", { "[FSD]-demo:session": "[FSD]-demo-session" }], "默认拆剩下的功能块");
  // 全部拆完：父 FSD 回到「已拆分」
  g.files.push({ id: "[FSD]-demo-session", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-session", kind: "root", title: "会话" }, { id: "[FSD]-demo-session:token", kind: "feature", title: "令牌" }]) });
  g.edges.push({ type: "decomposes", from: "[FSD]-demo:session", to: "[FSD]-demo-session" });
  assert.deepEqual([derive("fsd-creating", g, accepted).chunks["[FSD]-demo"].status, derive("fsd-creating", g, accepted).pendingCount], ["split", 2]);
});

// ── 模式切换与自动链 ───────────────────────────────────────────────────────

test("setMode：auto 拒绝未就绪 phase（PRD 未锁定），状态不变；mode 非法值拒绝", async () => {
  const t = mockTransport({ phase: "prd-creating", graph: baseGraph() });
  const orch = createWorkflowOrchestrator(t);
  let r = await orch.setMode({ mode: "auto" });
  assert.deepEqual([r.ok, r.code], [false, "PRD_NOT_READY"]);
  const st = await orch.status();
  assert.deepEqual([st.ok, st.mode, st.run], [true, "manual", null]);
  assert.equal((await orch.setMode({ mode: "autox" })).code, "BAD_MODE");
  t.setPhase("empty");
  assert.equal((await orch.setMode({ mode: "auto" })).code, "PRD_NOT_READY", "empty 同样未就绪");
});

test("自动链全程：FSD 设计 → 接受 → chunk 处理 → 方案锁定 → TDD → codegen → 锁定 → 合并", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  combine(t, discussionScript(t), codegenScript(t), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  const r = await orch.setMode({ mode: "auto" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, "auto");
  const fin = await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st));
  assert.equal(fin.run.status, "completed", JSON.stringify({ error: fin.run.error, blocked: fin.run.blocked, steps: fin.run.steps.slice(-8) }, null, 2));
  assert.deepEqual([fin.state.merged, fin.state.actions, fin.state.step], [true, ["next-version"], 10]);
  const actions = fin.log.map((s) => `${s.stage}:${s.action}`).join("\n");
  for (const re of [
    /fsd-design:start/, /fsd-design:discuss \[FSD\]-demo/, /fsd-design:draft_written \[FSD\]-demo/, /fsd-design:accept fsd design/,
    /fsd-design:mark-done \[FSD\]-demo/, /fsd-confirm:fsd confirm/, /fsd-confirm:checkpoint\(version confirm\)/,
    /tdd-design:discuss \[TDD\]-demo-auth/, /tdd-confirm:tdd confirm/, /tdd-confirm:checkpoint\(version confirm\)/,
    /codegen:codegen \[TDD\]-demo-auth/, /version-confirm:version confirm/, /merge:version merge/, /done:completed/,
  ]) {
    assert.match(actions, re);
  }
  assert.ok(fin.log.every((s, i) => i === 0 || s.seq > fin.log[i - 1].seq), "日志 seq 单调递增（前端按 seq 增量镜像）");
  assert.ok(fin.log.every((s) => s.auto === true), "自动链的日志行带 auto 标记");
  // 危险命令的 confirm-token 续投：首过 + 续投各一条
  const fsdConfirm = texts(t, "/ait fsd confirm");
  assert.equal(fsdConfirm.length, 2);
  assert.match(fsdConfirm[1], /^\/ait fsd confirm --version v1.0 --confirm-token tok-fsd-confirm$/);
  // 讨论任务结构对齐 AAP 契约
  const disc = discTasks(t);
  assert.ok(disc.every((d) => d.type === "discussion"));
  assert.deepEqual([disc[0].layer, disc[0].rootChunkId, disc[0].action, disc[0].parent], ["fsd", "[FSD]-demo-login", "add", "[PRD]-demo"], "未覆盖的需求 :login 派生出新的 FSD 文件");
  assert.deepEqual([disc[1].layer, disc[1].rootChunkId, disc[1].action, disc[1].parent], ["tdd", "[TDD]-demo-auth", "add", "[FSD]-demo:auth"]);
  // 从中间阶段接着跑：已合并后拒绝再次开启
  assert.equal((await orch.setMode({ mode: "auto" })).code, "ALREADY_MERGED");
});

test("自动链：含多个功能 split 的 FSD 先 Decompose 出子 FSD，子 FSD 直接定稿", async () => {
  const two = () => ({ id: "[FSD]-demo", layer: "fsd", chunks: changed([
    { id: "[FSD]-demo", kind: "root", title: "认证域" },
    { id: "[FSD]-demo:auth", kind: "feature", title: "认证" },
    { id: "[FSD]-demo:session", kind: "feature", title: "会话" },
  ]) });
  const fsdGraph = () => ({ files: [...baseGraph().files, two()], edges: afterFsdGraph().edges });
  const childGraph = () => {
    const g = fsdGraph();
    g.files.push({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:token", kind: "feature", title: "令牌" }]) });
    g.edges.push({ type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" });
    return g;
  };
  const tddGraph = () => {
    const g = childGraph();
    g.files.push({ id: "[TDD]-demo-session", layer: "tdd", chunks: [{ id: "[TDD]-demo-session", kind: "tdd", diff: "changed" }] },
      { id: "[TDD]-demo-auth-token", layer: "tdd", chunks: [{ id: "[TDD]-demo-auth-token", kind: "tdd", diff: "changed" }] });
    g.edges.push({ type: "details", from: "[FSD]-demo:session", to: "[TDD]-demo-session" }, { type: "details", from: "[FSD]-demo-auth:token", to: "[TDD]-demo-auth-token" });
    return g;
  };
  // 讨论 1 = FSD 设计；讨论 2 = decompose（子 FSD）；讨论 3 / 4 = TDD（:session、:token，一轮只写一份）
  const sessionGraph = () => {
    const g = childGraph();
    g.files.push({ id: "[TDD]-demo-session", layer: "tdd", chunks: [{ id: "[TDD]-demo-session", kind: "tdd", diff: "changed" }] });
    g.edges.push({ type: "details", from: "[FSD]-demo:session", to: "[TDD]-demo-session" });
    return g;
  };
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  let n = 0;
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    n += 1;
    const g = n === 1 ? fsdGraph() : n === 2 ? childGraph() : n === 3 ? sessionGraph() : tddGraph();
    t.setGraph(g);
    t.setPhase(n === 1 ? "fsd-creating" : n === 2 ? "fsd-creating" : "tdd-creating");
    const layer = n <= 2 ? "fsd" : "tdd";
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer, target: g.files.filter((f) => f.layer === layer).at(-1).id, data: { file: "x" } });
    return {};
  }, codegenScript(t), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.setMode({ mode: "auto" })).ok, true);
  const fin = await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st), 8000);
  assert.equal(fin.run.status, "completed", JSON.stringify({ error: fin.run.error, blocked: fin.run.blocked, steps: fin.run.steps.slice(-8) }, null, 2));
  const disc = discTasks(t);
  assert.deepEqual([disc[1].layer, disc[1].rootChunkId, disc[1].action, disc[1].parent], ["fsd", "[FSD]-demo-auth", "add", "[FSD]-demo:auth"], "第二个功能 split 触发 Decompose");
  assert.match(discAsks(t)[1], /向下拆分出子 FSD，新建文件 \[FSD\]-demo-auth/, "decompose 意图进入提问");
  const marks = fin.log.filter((s) => s.action.startsWith("mark-done")).map((s) => s.action);
  assert.deepEqual(marks, ["mark-done [FSD]-demo-auth"], "子 FSD（单功能 split）直接定稿；父 FSD 已拆分不再处理");
  const tddParents = disc.slice(2).map((d) => d.parent).sort();
  assert.deepEqual(tddParents, ["[FSD]-demo-auth:token", "[FSD]-demo:session"], "父 FSD 剩余叶子与子 FSD 的叶子都设计了 TDD");
  const generated = t.calls.deliver.filter((d) => d.text.startsWith("/ait codegen prepare")).map((d) => d.text.split(" ")[3]).sort();
  assert.deepEqual(generated, ["[TDD]-demo-auth-token", "[TDD]-demo-session"], "codegen 跑全部本版本 TDD");
});

test("迭代场景自动链：PRD 改动波及的存量 FSD/TDD 被逐个重设计，codegen 只跑本版本 TDD", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: iterationStart(), baseline: { files: [...ITER_BASE].map((id) => ({ id })), edges: [] } });
  combine(t, discussionScript(t, { fsdGraph: afterFsdGraph }), codegenScript(t), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.setMode({ mode: "auto" })).ok, true);
  const fin = await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st));
  assert.equal(fin.run.status, "completed", JSON.stringify({ error: fin.run.error, blocked: fin.run.blocked, steps: fin.run.steps?.slice(-6) }, null, 2));
  const disc = discTasks(t);
  assert.deepEqual([disc[0].layer, disc[0].rootChunkId, disc[0].action], ["fsd", "[FSD]-demo", "modify"], "stale FSD 走 modify 写回所属文件");
  const fsdAsk = discAsks(t)[0];
  assert.match(fsdAsk, /波及/, "stale 提问点明上游改动来源");
  assert.match(fsdAsk, /derives: \["\[PRD\]-demo:login"\]/, "沿用既有覆盖申报");
  assert.ok(fin.log.some((s) => s.action.includes("uncovered+stale(fsd)") && s.ok), "fsd 差集（stale）清空");
  assert.deepEqual(t.calls.deliver.filter((d) => d.text.startsWith("/ait codegen prepare")).map((d) => d.text.split(" ")[3]), ["[TDD]-demo-auth"], "存量未变的 TDD 不重新生成");
});

test("自动链：没有本版本改动涉及的 TDD 时 codegen 被跳过，相位无法进入版本锁定 → blocked 回手动（不无限重发 confirm）", async () => {
  const t = mockTransport({ phase: "tdd-confirm", graph: afterTddGraph() });
  const g = afterTddGraph();
  g.files[2].chunks[0].diff = undefined;
  t.setGraph(g);
  combine(t, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.setMode({ mode: "auto" })).ok, true);
  const fin = await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st), 3000);
  assert.deepEqual([fin.run.status, fin.run.blocked?.code, fin.mode], ["blocked", "CODEGEN_SKIPPED", "manual"], JSON.stringify(fin.run));
  assert.equal(t.calls.deliver.some((d) => d.text.startsWith("/ait codegen prepare")), false);
  assert.equal(texts(t, "/ait version confirm").length, 0, "不在 tdd-confirm 相位反复投递 version confirm");
  assert.ok(fin.log.some((s) => s.action === "codegen skipped"));
  // 手动入口同样给出明确原因，而不是「成功但阶段不动」
  t.setPhase("tdd-confirm");
  const r = await orch.step({ action: "codegen" });
  assert.deepEqual([r.ok, r.code], [false, "CODEGEN_SKIPPED"]);
  assert.equal(r.state.step, 7, "仍停留在代码生成中");
});

test("发令安检：guard 拦截幽灵根（TARGET_FILE_MISSING）时链 blocked 并回到手动", async () => {
  const t = mockTransport({ phase: "prd-confirm" });
  t.setGraph({ files: [PRD()], edges: [{ type: "derives", from: "[PRD]-demo", to: "[FSD]-ghost" }] }); // 幽灵根：不在 files 里
  t.onDeliver(PASS);
  const orch = createWorkflowOrchestrator(t);
  await orch.setMode({ mode: "auto" });
  const fin = await waitEnd(orch, (st) => st.run && ["blocked", "failed"].includes(st.run.status), 3000);
  assert.equal(fin.run.status, "blocked", JSON.stringify(fin.run.error ?? null));
  assert.equal(fin.run.blocked.code, "TARGET_FILE_MISSING");
  assert.equal(fin.mode, "manual");
});

test("讨论失败（ADAPTER_UNAVAILABLE）→ 优雅降级 blocked 为手动", async () => {
  const t = mockTransport({ phase: "prd-confirm" });
  t.onDeliver(({ s }) => {
    t.emit(s.id, { type: "error", code: "ADAPTER_UNAVAILABLE", message: "adapter down" });
    return {};
  });
  const orch = createWorkflowOrchestrator(t);
  await orch.setMode({ mode: "auto" });
  const fin = await waitEnd(orch, runEnded, 3000);
  assert.equal(fin.run.blocked.code, "ADAPTER_UNAVAILABLE");
  assert.equal(fin.mode, "manual");
});

test("关闭自动开关：不打断正在执行的动作，当前动作执行完停在手动", async () => {
  const t = mockTransport({ phase: "prd-confirm" });
  let started;
  const discussing = new Promise((r) => { started = r; });
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    started();
    setTimeout(() => {
      t.setGraph(afterFsdGraph());
      t.setPhase("fsd-creating");
      t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo", data: { file: "x" } });
    }, 40);
    return {};
  }, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.setMode({ mode: "auto" });
  await discussing;
  const r = await orch.setMode({ mode: "manual" });
  assert.deepEqual([r.ok, r.mode], [true, "manual"]);
  assert.equal(t.calls.deliver.some((d) => d.text === "/ait abort"), false, "不强杀正在执行的命令");
  const fin = await waitEnd(orch, runEnded);
  assert.equal(fin.run.status, "stopped");
  assert.equal(t.calls.deliver.some((d) => d.text.startsWith("/ait fsd confirm")), false, "讨论轮完成后不再进入下一步");
  assert.deepEqual([fin.state.sub, fin.state.chunks["[FSD]-demo"].status], ["draft", "draft"], "已完成的 chunk 保留");
});

test("单飞与自动优先：执行中拒绝第二链与手动动作", async () => {
  const t = mockTransport({ phase: "prd-confirm" });
  let release;
  let gate;
  const arm = () => (gate = new Promise((r) => { release = r; }));
  arm();
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    void gate.then(() => {
      t.setGraph(afterFsdGraph());
      t.setPhase("fsd-creating");
      t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo", data: { file: "x" } });
    });
    return {};
  }, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.setMode({ mode: "auto" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await orch.setMode({ mode: "auto" })).code, "RUN_ACTIVE", "自动链执行中不能开第二条");
  assert.equal((await orch.step({ action: "continue" })).code, "AUTO_ACTIVE", "G6：自动执行中手动动作被拒");
  assert.equal((await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" })).code, "AUTO_ACTIVE");
  const busy = await orch.status();
  assert.deepEqual([busy.state.busy, busy.state.menu["[PRD]-demo"][0].dis], [true, true]);
  release();
  await waitEnd(orch, (st) => st.mode === "manual" && runEnded(st));
  // 手动动作执行期间同样单飞
  t.setPhase("prd-confirm");
  t.setGraph(baseGraph());
  arm(); // 重新架起闸门：上一段已放行，否则手动动作会瞬间完成
  const long = orch.step({ action: "gen-fsd" });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await orch.step({ action: "gen-fsd" })).code, "RUN_ACTIVE");
  release();
  assert.equal((await long).ok, true);
});

// ── 阶段动作（手动）─────────────────────────────────────────────────────────

const PRD_MD = "<!-- @id:[PRD]-demo -->\n## demo\n\n范围：演示。";
const FSD_MD = "<!-- @id:[FSD]-demo -->\n## fsd\n\n<!-- @id:[FSD]-demo:auth -->\n### auth\n";
const TDD_MD = "<!-- @id:[TDD]-demo-auth -->\n## tdd";

test("lock-prd：差集门禁 → prd confirm（token 续投）→ checkpoint，回执带新状态", async () => {
  const t = mockTransport({ phase: "prd-creating", graph: baseGraph() });
  combine(t, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  const r = await orch.step({ action: "lock-prd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.phase, r.state.actions, r.state.canRevertTo], [3, "prd-confirm", ["gen-fsd"], "需求规划中"]);
  assert.deepEqual(texts(t, "/ait prd confirm"), [
    "/ait prd confirm --version v1.0",
    "/ait prd confirm --version v1.0 --confirm-token tok-prd-confirm",
  ]);
  assert.equal(texts(t, "/ait version confirm").length, 2, "checkpoint 首过 + 续投");
  const st = await orch.status();
  assert.equal(st.run.status, "completed");
});

test("lock-prd：门禁阻塞时不发任何命令，run 置 blocked", async () => {
  const g = baseGraph();
  g.files[0].chunks.push({ id: "[PRD]-demo:login:oauth", kind: "req", title: "OAuth" });
  const t = mockTransport({ phase: "prd-creating", graph: g });
  const orch = createWorkflowOrchestrator(t);
  const r = await orch.step({ action: "lock-prd" });
  assert.deepEqual([r.ok, r.code], [false, "WORKFLOW_GATE_BLOCKED"]);
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[PRD]-demo:login:oauth", "stale"]]);
  assert.equal(t.calls.deliver.length, 0);
  assert.equal((await orch.status()).run.status, "blocked");
});

test("ait-specgraph/2：需求层零变更不能锁定（阶段动作与对话手输的 prd confirm 同一门禁）", async () => {
  // PRD 整份是基线旧稿：本版本没有写入任何需求 chunk
  const g = { ...baseGraph(), graph_schema: "ait-specgraph/2" };
  g.files[0].chunks = g.files[0].chunks.map((c) => ({ ...c, diff: undefined }));
  const t = mockTransport({ phase: "prd-creating", graph: g });
  const orch = createWorkflowOrchestrator(t);

  const r = await orch.step({ action: "lock-prd" });
  assert.deepEqual([r.ok, r.code, r.layer], [false, "WORKFLOW_GATE_BLOCKED", "prd"]);
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["prd", "pending"]]);
  assert.match(r.error, /需求层没有任何变更/);
  assert.equal(t.calls.deliver.length, 0, "门禁未过不投递 prd confirm");
  const gate = await orch.confirmGate({ text: "/ait prd confirm" });
  assert.deepEqual([gate.ok, gate.code, gate.layer], [false, "WORKFLOW_GATE_BLOCKED", "prd"]);

  // 写入需求 chunk 草稿后放行（交给 agent 相位机）
  const withDraft = { ...baseGraph(), graph_schema: "ait-specgraph/2" };
  t.setGraph(withDraft);
  assert.deepEqual(await orch.confirmGate({ text: "/ait prd confirm" }), { ok: true, matched: true, layer: "prd", phase: "prd-creating" });

  // 旧图项目不设这道门禁
  t.setGraph({ ...g, graph_schema: undefined });
  assert.equal((await orch.confirmGate({ text: "/ait prd confirm" })).ok, true);
});

test("方案设计（手动）：gen-fsd → lock-fsd（接受，仍停留在本阶段）→ G2 门禁 → mark-done → continue", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  combine(t, discussionScript(t), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  let r = await orch.step({ action: "gen-fsd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.sub, r.state.actions, r.made], [3, "draft", ["lock-fsd", "discard"], 1]);

  r = await orch.step({ action: "continue" });
  assert.equal(r.ok, false, "草稿态不能继续往下走：fsd confirm 之前没有可执行的阶段推进");
  assert.equal(r.code ?? "ok", "ok" === r.ok ? "" : r.code ?? "FAILED");

  r = await orch.step({ action: "lock-fsd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.state.phase, "fsd-creating", "接受设计不是 ait 命令，phase 不变");
  assert.deepEqual([r.state.sub, r.state.pendingCount, r.state.actions], ["locked", 1, ["redesign-fsd", "continue"]]);

  // G2：仍有未处理 FSD 时不能继续往下走
  r = await orch.step({ action: "continue" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "WORKFLOW_GATE_BLOCKED");
  assert.ok(r.pending.some((p) => p.kind === "pending" && p.id === "[FSD]-demo"), JSON.stringify(r));
  assert.ok(r.error.includes("未处理"), r.error);
  assert.equal(t.calls.deliver.some((d) => d.text.startsWith("/ait fsd confirm")), false, "门禁未过不投递");

  r = await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.chunks["[FSD]-demo"].status, r.state.pendingCount], ["done", 0]);

  r = await orch.step({ action: "continue" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.phase, r.state.canRevertTo], [5, "fsd-confirm", "方案设计中"]);
  assert.equal(t.calls.deliver.filter((d) => d.text.startsWith("/ait fsd confirm")).length, 2);
});

test("decompose：从功能 split 拆出子 FSD（讨论直写，decomposes 边随写入出生）", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  const childGraph = () => {
    const g = afterFsdGraph();
    g.files.push({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([{ id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:token", kind: "feature", title: "令牌" }]) });
    g.edges.push({ type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" });
    return g;
  };
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    t.setGraph(childGraph());
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo-auth", data: { file: "fsd/[FSD]-demo-auth" } });
    return {};
  }, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  let r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-demo" });
  assert.deepEqual([r.ok, r.code], [false, "WORKFLOW_GATE_BLOCKED"], "G3：FSD 仍是草稿时不能拆分");
  await orch.step({ action: "lock-fsd" });
  r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-demo", intent: "把会话单独拆出去" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.child, "[FSD]-demo-auth", "子根 id 由父 split 推导");
  const task = discTasks(t).at(-1);
  assert.deepEqual([task.layer, task.rootChunkId, task.action, task.parent], ["fsd", "[FSD]-demo-auth", "add", "[FSD]-demo:auth"]);
  assert.match(discAsks(t).at(-1), /为 FSD split \[FSD\]-demo:auth（认证）向下拆分出子 FSD/);
  assert.match(discAsks(t).at(-1), /拆分意图：把会话单独拆出去/);
  assert.deepEqual([r.state.chunks["[FSD]-demo"].status, r.state.chunks["[FSD]-demo-auth"].status, r.state.pendingCount], ["split", "pending", 1]);
  // 入参校验：目标须是当前版本里的 FSD 文件；chunkId 形状；冲突的子根 id 被拦
  assert.equal((await orch.chunk({ action: "decompose", chunkId: "[PRD]-demo" })).code, "WORKFLOW_GATE_BLOCKED", "非 FSD 文件：菜单矩阵不放行（spec 4.2）");
  assert.equal((await orch.chunk({ action: "decompose", chunkId: "bogus" })).code, "BAD_ACTION");
  assert.equal((await orch.chunk({ action: "nope", chunkId: "[FSD]-demo" })).code, "BAD_ACTION");
  r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-demo:auth", childId: "[FSD]-demo" });
  assert.equal(r.code, "BAD_ACTION", "chunk 动作的目标是文件（chunkId 不含 split 段）");
});

test("ait-specgraph/2：锁定方案层前，已拆分的父模块自顶向下重新确认；子模块经 fsd decompose 重新进入", async () => {
  const parent = () => ({ id: "[FSD]-demo", layer: "fsd", chunks: changed([
    { id: "[FSD]-demo", kind: "root", title: "认证域" }, { id: "[FSD]-demo:auth", kind: "feature", title: "认证" },
  ]) });
  const child = () => ({ id: "[FSD]-demo-auth", layer: "fsd", chunks: changed([
    { id: "[FSD]-demo-auth", kind: "root", title: "认证" }, { id: "[FSD]-demo-auth:token", kind: "feature", title: "令牌" },
  ]) });
  const grandchild = () => ({ id: "[FSD]-demo-auth-token", layer: "fsd", chunks: changed([
    { id: "[FSD]-demo-auth-token", kind: "root", title: "令牌" }, { id: "[FSD]-demo-auth-token:sign", kind: "feature", title: "签发" },
  ]) });
  const splitGraph = () => ({ graph_schema: "ait-specgraph/2", files: [PRD(), parent(), child(), grandchild()], edges: [
    ...afterFsdGraph().edges,
    { type: "decomposes", from: "[FSD]-demo:auth", to: "[FSD]-demo-auth" },
    { type: "decomposes", from: "[FSD]-demo-auth:token", to: "[FSD]-demo-auth-token" },
  ] });
  // 对话里执行过 fsd decompose（不经编排器）：父模块与子模块都已拆分，但都没有重新确认
  const t = mockTransport({ phase: "fsd-creating", graph: splitGraph() });
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "fsd", target: "", data: { file: "x" } });
    return {};
  }, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo-auth-token" });
  const r = await orch.step({ action: "continue" });
  assert.equal(r.ok, true, JSON.stringify({ code: r.code, error: r.error }));
  const reaccepted = discTasks(t).map(({ layer, rootChunkId, action, parent: p }) => [layer, rootChunkId, action, p ?? null]);
  assert.deepEqual(reaccepted, [
    ["fsd", "[FSD]-demo", "modify", null],
    ["fsd", "[FSD]-demo-auth", "modify", "[FSD]-demo:auth"],
  ], "祖先先于后代；子模块带着把它拆出来的功能 split 开会话");
  const texts = t.calls.deliver.map((d) => d.text);
  const parentAskAt = texts.findIndex((text) => text.startsWith("1 个子 FSD 已从 [FSD]-demo 拆出"));
  const childAskAt = texts.findIndex((text) => text.startsWith("1 个子 FSD 已从 [FSD]-demo-auth 拆出"));
  const confirmAt = texts.findIndex((text) => text.startsWith("/ait fsd confirm"));
  assert.ok(parentAskAt >= 0 && parentAskAt < childAskAt && childAskAt < confirmAt, `祖先先于后代，且都先于 fsd confirm：\n${texts.join("\n")}`);
  assert.match(texts[parentAskAt], /提交「完整空差异」/);
  // 没有已拆分的父模块时不发多余的讨论
  const plain = mockTransport({ phase: "fsd-creating", graph: { graph_schema: "ait-specgraph/2", ...afterFsdGraph() } });
  combine(plain, commandScript(plain));
  const plainOrch = createWorkflowOrchestrator(plain);
  await plainOrch.step({ action: "lock-fsd" });
  await plainOrch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  assert.equal((await plainOrch.step({ action: "continue" })).ok, true);
  assert.equal(discTasks(plain).length, 0);
});

// ── 第九版本：命令表单 / 可见会话 ──────────────────────────────────────────

test("第九版本：菜单表单与阶段表单同源；受波及子模块走 fsd decompose 表单", () => {
  // 迭代场景：PRD 改动 → 受波及的存量 FSD 重设计
  const s = deriveWorkflowState({ version: "v2.0", phase: "fsd-creating", graph: iterationStart(), baseIds: ITER_BASE, marks: marks({ accepted: true }), busy: false });
  assert.equal(s.chunks["[FSD]-demo"].status, "pending");
  assert.equal(s.menu["[FSD]-demo"][0].note, "FSD 设计尚未接受：请先「确认锁定」或「丢弃」", "未接受时不给 Decompose 表单");
  // 刚进方案设计中（prd-confirm）：阶段表单给出 fsd create 模板；受波及的存量 FSD 目标在 FSD 文件上
  const t = deriveWorkflowState({ version: "v2.0", phase: "prd-confirm", graph: iterationStart(), baseIds: ITER_BASE, marks: marks(), busy: false });
  assert.equal(t.forms["gen-fsd"].template, '/ait fsd create [FSD]-demo --version v2.0 --action modify "{{intent}}"');
  assert.equal(t.menu["[PRD]-demo"][0].note, "该需求暂无待设计的 FSD（差集已清空）");
  // 没有待设计目标时右键只给说明，不下发表单
  const settled = derive("prd-confirm", afterFsdGraph(), { marks: marks({ accepted: true }) });
  assert.equal(settled.forms["gen-fsd"], undefined);
});

test("第九版本：编排器优先投递已登记的可见会话，危险命令的 token 续投也走同一会话", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  combine(t, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  const vsid = (await t.openSession({ kind: "chat" })).sessionId;
  assert.deepEqual(await orch.session({ sessionId: vsid }), { ok: true, sessionId: vsid });
  assert.equal((await orch.session({ sessionId: "bad id!" })).code, "BAD_SESSION");

  const opensBefore = t.calls.open.length;
  const r = await orch.step({ action: "lock-prd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const vis = t.calls.deliver.filter((d) => d.sid === vsid).map((d) => d.text);
  assert.ok(vis.includes("/ait prd confirm --version v1.0"), "confirm 命令投递到可见会话");
  assert.ok(vis.some((x) => /^\/ait prd confirm --version v1\.0 --confirm-token /.test(x)), "confirm-token 续投也走可见会话");
  assert.ok(vis.some((x) => x.startsWith("/ait version confirm")), "checkpoint 走可见会话");
  assert.equal(t.calls.open.length, opensBefore, "没有为手动动作另开隐藏命令会话");
  const st = await orch.status();
  assert.equal(st.run.sessionId, vsid, "run.sessionId 带出可见会话");
});

test("第九版本：可见会话失效（SESSION_NOT_FOUND）时自动遗忘并回退隐藏命令会话", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  combine(t, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.session({ sessionId: "s-gone" }); // mock 未创建该会话 → deliver 返回 SESSION_NOT_FOUND
  const opensBefore = t.calls.open.length;
  const r = await orch.step({ action: "lock-prd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(t.calls.open.length - opensBefore, 1, "回退到隐藏命令会话");
  assert.equal((await orch.status()).run.sessionId, null, "失效的可见会话被忘掉");
});

test("第九版本：可见会话里执行 decompose 讨论——投递与手输一致的 /ait fsd decompose 命令", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  const orch = createWorkflowOrchestrator(t);
  const vsid = (await t.openSession({ kind: "chat" })).sessionId;
  await orch.session({ sessionId: vsid });
  t.onDeliver(({ sid, text }) => {
    if (sid !== vsid) return null;
    assert.match(text, /^\/ait fsd decompose \[FSD\]-demo:auth \[FSD\]-demo-auth --version v1\.0 --action add "为 FSD split/);
    t.emit(vsid, { type: "command_started", command: "fsd create", display: "ait fsd decompose" });
    t.emit(vsid, { type: "draft_written", kind: "chunk", layer: "fsd", target: "[FSD]-demo-auth", data: { file: "fsd/[FSD]-demo-auth.md" } });
    return {};
  });
  await orch.step({ action: "lock-fsd" });
  const opensBefore = t.calls.open.length;
  const r = await orch.chunk({ action: "decompose", chunkId: "[FSD]-demo", intent: "按组织架构拆分" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const vis = t.calls.deliver.filter((d) => d.sid === vsid);
  assert.equal(vis.length, 1);
  assert.equal(t.calls.open.length, opensBefore, "没有新开隐藏会话（可见会话直接复用）");
});

test("第九版本：可见会话不可用时的讨论回退隐藏任务会话（命令行 / 页面未打开）", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  combine(t, discussionScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.session({ sessionId: "s-missing" });
  const r = await orch.step({ action: "gen-fsd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(t.calls.open.filter((o) => o && o.task).length, 1, "回退隐藏讨论会话");
  assert.equal((await orch.status()).run.sessionId, null);
});

test("实现规划（手动）：design-tdd → 重新设计 TDD → G7 门禁 → lock-tdd → codegen → 版本锁定 → 合并", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    t.setGraph(afterTddGraph());
    t.setPhase("tdd-creating");
    t.emit(s.id, { type: "draft_written", kind: "chunk", layer: "tdd", target: "[TDD]-demo-auth", data: { file: "tdd/[TDD]-demo-auth" } });
    return {};
  }, codegenScript(t), commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  // 方案锁定前 FSD 须已接受并定稿（G2）；定稿的 FSD 在实现规划中才提供「设计 / 重新设计 TDD」
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  t.setPhase("fsd-confirm");
  let st = (await orch.status()).state;
  assert.deepEqual([st.step, st.sub, st.actions, st.missingCount, st.canRevertTo], [5, "idle", ["design-tdd"], 1, "方案设计中"]);
  let r = await orch.step({ action: "design-tdd", chunkId: "[FSD]-demo" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.sub, r.state.actions, r.state.missingCount], ["draft", ["lock-tdd", "discard"], 0]);
  assert.deepEqual(r.state.chunks["[TDD]-demo-auth"], { status: "draft", origin: "new" });

  // 重新设计 TDD：对 details 边连到的 TDD 开 modify 讨论
  r = await orch.chunk({ action: "redesign-tdd", chunkId: "[FSD]-demo" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const last = discTasks(t).at(-1);
  assert.deepEqual([last.layer, last.rootChunkId, last.action, last.parent], ["tdd", "[TDD]-demo-auth", "modify", "[FSD]-demo:auth"]);
  assert.match(discAsks(t).at(-1), /重新设计 TDD \[TDD\]-demo-auth/);

  // lock-tdd：TDD 草稿就绪才能锁定
  r = await orch.step({ action: "lock-tdd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.phase, r.state.actions, r.state.canRevertTo], [7, "tdd-confirm", ["codegen"], "实现规划中"]);

  r = await orch.step({ action: "codegen" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.phase, r.state.actions], [8, "codegen", ["version-confirm"]]);
  assert.deepEqual(texts(t, "/ait codegen prepare"), ["/ait codegen prepare [TDD]-demo-auth --version v1.0"]);
  r = await orch.step({ action: "version-confirm" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.phase], [9, "version-confirm"]);
  r = await orch.step({ action: "merge" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.step, r.state.merged, r.state.actions, r.state.involvedCount], [10, true, ["next-version"], 0], "合并后标识清除");
});

test("实现规划：G7——还有 FSD 未设计 TDD 时不能锁定", async () => {
  const g = afterFsdGraph();
  g.files.push({ id: "[TDD]-other", layer: "tdd", chunks: [{ id: "[TDD]-demo-other", kind: "tdd", diff: "changed" }] });
  const t = mockTransport({ phase: "tdd-creating", graph: g });
  const orch = createWorkflowOrchestrator(t);
  const r = await orch.step({ action: "lock-tdd" });
  assert.deepEqual([r.ok, r.code], [false, "WORKFLOW_GATE_BLOCKED"]);
  assert.ok(r.pending.some((p) => p.id === "[FSD]-demo:auth"));
  assert.equal(t.calls.deliver.length, 0, "门禁未过不投递");
});

test("discard：fsd-creating 丢弃未确认 FSD，恢复 PRD 至 prd-confirm；接受/定稿标记一并作废", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  combine(t, discardScript(t));
  const snapshot = { prd: [{ stem: "[PRD]-demo", content: PRD_MD }], fsd: [{ stem: "[FSD]-demo", content: FSD_MD }], tdd: [] };
  const orch = createWorkflowOrchestrator(t, { readVersionFiles: async () => structuredClone(snapshot) });
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  const r = await orch.step({ action: "discard" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.phase, r.state.step, r.state.sub], ["prd-confirm", 3, "idle"]);
  // 只重放 PRD 层（write 一条命令 = 首过 + token 续投两次投递）；FSD 工作区内容被丢弃
  const writes = texts(t, "/ait write ").filter((x) => !x.includes("--confirm-token"));
  assert.equal(writes.length, 1);
  assert.match(writes[0], /^\/ait write prd \[PRD\]-demo --version v1.0 --action add --content "/);
  assert.ok(writes[0].includes("范围：演示"), "content 原文进入命令（引号包裹）");
  assert.ok(texts(t, "/ait prd confirm").length === 2, "恢复 PRD 层锁定");
  assert.equal(texts(t, "/ait version confirm").length, 2, "checkpoint 一次");
  const after = await orch.status();
  assert.deepEqual([after.run.status, after.mode], ["completed", "manual"]);
  // 之后重新设计出的 FSD 回到草稿态（已接受 / 已定稿标记随丢弃作废）
  t.setGraph(afterFsdGraph());
  t.setPhase("fsd-creating");
  assert.equal((await orch.status()).state.sub, "draft");
});

test("discard：prd-creating（无已确认层）= 清空重建至 empty", async () => {
  const t = mockTransport({ phase: "prd-creating", graph: baseGraph() });
  combine(t, discardScript(t));
  const orch = createWorkflowOrchestrator(t, { readVersionFiles: async () => ({ prd: [{ stem: "[PRD]-demo", content: PRD_MD }], fsd: [], tdd: [] }) });
  const r = await orch.step({ action: "discard" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.phase, "empty");
  assert.equal(texts(t, "/ait write").length, 0, "无已确认层可重放");
});

test("discard：split 命名文件不可重放 → 前置拒绝（零副作用）；未配置快照读取时不可用", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  combine(t, discardScript(t));
  const orch = createWorkflowOrchestrator(t, {
    readVersionFiles: async () => ({ prd: [{ stem: "[PRD]-demo:login", content: PRD_MD }], fsd: [], tdd: [] }),
  });
  let r = await orch.step({ action: "discard" });
  assert.deepEqual([r.ok, r.code], [false, "DISCARD_UNSUPPORTED"]);
  assert.equal(t.calls.deliver.filter((d) => d.text.includes("revert")).length, 0, "未执行任何破坏性命令");
  r = await createWorkflowOrchestrator(t).step({ action: "discard" });
  assert.equal(r.code, "NO_SNAPSHOT");
});

test("discard：重放已确认层时 parent 恢复 decomposes/details 边", async () => {
  // phase=codegen：三层均已确认，全部重放
  const t = mockTransport({ phase: "codegen", graph: afterTddGraph() });
  combine(t, discardScript(t));
  const snapshot = {
    prd: [{ stem: "[PRD]-demo", content: PRD_MD }],
    fsd: [{ stem: "[FSD]-demo", content: FSD_MD }],
    tdd: [{ stem: "[TDD]-demo-auth", content: TDD_MD }],
  };
  const orch = createWorkflowOrchestrator(t, { readVersionFiles: async () => structuredClone(snapshot) });
  const r = await orch.step({ action: "discard" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.phase, "tdd-confirm");
  const tddWrite = texts(t, "/ait write tdd [TDD]-demo-auth").find((x) => !x.includes("--confirm-token"));
  assert.match(tddWrite, /--parent \[FSD\]-demo:auth /, "details 边的 parent 随写恢复");
});

/** discard 剧本：危险命令 token 续投；write 按层推进 phase。 */
const discardScript = (t) => ({ s, text }) => {
    const cmd = firstCmdOf(text);
    if (text.includes("--confirm-token")) {
      if (cmd === "version create") {
        t.setPhase("empty");
        t.setGraph(baseGraph()); // 整版清空：未确认层的内容已不在图里
      } else if (cmd === "version revert") t.setPhase("empty");
      else if (cmd === "write") {
        if (text.includes(" fsd ")) t.setPhase("fsd-creating");
        if (text.includes(" tdd ")) t.setPhase("tdd-creating");
      } else if (cmd === "prd confirm") t.setPhase("prd-confirm");
      else if (cmd === "fsd confirm") t.setPhase("fsd-confirm");
      else if (cmd === "tdd confirm") t.setPhase("tdd-confirm");
      t.emit(s.id, { type: "command_result", command: cmd, ok: true, phase: t.phase() });
      return {};
    }
    if (cmd) t.emit(s.id, { type: "confirm_required", command: cmd, args: [cmd], confirmToken: `tok-${cmd.replace(/\s+/g, "-")}` });
    return {};
};

test("redesign-fsd：丢弃本次 FSD 设计后重新设计（回到草稿态）", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  combine(t, discussionScript(t), discardScript(t));
  const orch = createWorkflowOrchestrator(t, { readVersionFiles: async () => ({ prd: [{ stem: "[PRD]-demo", content: PRD_MD }], fsd: [{ stem: "[FSD]-demo", content: FSD_MD }], tdd: [] }) });
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  const r = await orch.step({ action: "redesign-fsd" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.phase, r.state.sub, r.state.pendingCount], ["fsd-creating", "draft", 0]);
  assert.equal(r.state.chunks["[FSD]-demo"].status, "draft");
});

test("回退上一步：prd / fsd / tdd revert 的可用相位与命令；version-confirm 无回退命令", async () => {
  for (const [phase, to, layer] of [["prd-confirm", "需求规划中", "prd"], ["fsd-confirm", "方案设计中", "fsd"], ["tdd-confirm", "实现规划中", "tdd"]]) {
    const t = mockTransport({ phase, graph: afterTddGraph() });
    combine(t, commandScript(t));
    const orch = createWorkflowOrchestrator(t);
    const r = await orch.step({ action: "revert" });
    assert.equal(r.ok, true, `${phase}: ${JSON.stringify(r)}`);
    assert.equal(r.to, to);
    assert.deepEqual(texts(t, `/ait ${layer} revert`), [`/ait ${layer} revert --version v1.0`, `/ait ${layer} revert --version v1.0 --confirm-token tok-${layer}-revert`]);
    assert.equal(r.state.step, { "prd-confirm": 1, "fsd-confirm": 3, "tdd-confirm": 5 }[phase]);
  }
  const t = mockTransport({ phase: "version-confirm", graph: afterTddGraph() });
  const orch = createWorkflowOrchestrator(t);
  const r = await orch.step({ action: "revert" });
  assert.deepEqual([r.ok, r.code], [false, "NO_REVERT"]);
  assert.equal(r.state.canRevertTo, null);
  assert.equal(t.calls.deliver.length, 0);
});

test("回退上一步：fsd revert 成功后清理「已接受 / 已定稿」标记，方案设计回到 draft 子状态", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  combine(t, commandScript(t));
  const orch = createWorkflowOrchestrator(t);
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  assert.equal((await orch.status()).state.chunks["[FSD]-demo"].status, "done");
  t.setPhase("fsd-confirm");
  const r = await orch.step({ action: "revert" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.state.phase, r.state.step, r.state.sub, r.state.actions, r.state.pendingCount], ["fsd-creating", 3, "draft", ["lock-fsd", "discard"], 0]);
  assert.equal(r.state.chunks["[FSD]-demo"].status, "draft", "回退到阶段推进前的状态：设计需重新接受");
  // tdd revert 只撤销实现锁定，方案设计的「已接受 / 已定稿」保留
  await orch.step({ action: "lock-fsd" });
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  t.setPhase("tdd-confirm");
  const r2 = await orch.step({ action: "revert" });
  assert.deepEqual([r2.ok, r2.state.step, r2.state.sub, r2.state.chunks["[FSD]-demo"].status], [true, 5, "idle", "done"]);
});

test("chunk 动作：菜单矩阵未放行的动作被拒且零副作用；参数非法分支带当前 state", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  t.onDeliver(PASS);
  const orch = createWorkflowOrchestrator(t);
  // G3：FSD 仍是草稿 → Decompose / mark-done / design-tdd 均未放行；PRD 不是 chunk 动作的目标
  for (const [action, chunkId] of [["decompose", "[FSD]-demo"], ["mark-done", "[FSD]-demo"], ["design-tdd", "[FSD]-demo"], ["mark-done", "[PRD]-demo"]]) {
    const r = await orch.chunk({ action, chunkId });
    assert.deepEqual([r.ok, r.code, r.state?.sub], [false, "WORKFLOW_GATE_BLOCKED", "draft"], `${action} ${chunkId}`);
  }
  // 参数非法：动作不在白名单 / chunkId 形状不符
  for (const body of [{ action: "nope", chunkId: "[FSD]-demo" }, { action: "mark-done", chunkId: "bogus" }]) {
    const r = await orch.chunk(body);
    assert.deepEqual([r.ok, r.code, r.state?.step], [false, "BAD_ACTION", 3], JSON.stringify(body));
  }
  assert.deepEqual([t.calls.open.length, t.calls.deliver.length], [0, 0], "零副作用：不开会话、不投递");
  assert.deepEqual([(await orch.status()).run, (await orch.status()).state.chunks["[FSD]-demo"].status], [null, "draft"], "没有建立 run，标记未被改动");
});

test("前置拒绝分支统一带当前 state：无版本 / state 不可读 / 执行中", async () => {
  let t = mockTransport({ phase: "prd-confirm", graph: baseGraph(), version: "" });
  let r = await createWorkflowOrchestrator(t).step({ action: "gen-fsd" });
  assert.deepEqual([r.ok, r.code, r.state.step, r.state.version], [false, "NO_VERSION", 0, null]);
  // state 读不到：readState 按空版本处理（derive 用空图兜底），回执同样带 state
  t = mockTransport({ phase: "prd-confirm" });
  t.info = async () => { throw new Error("agent down"); };
  r = await createWorkflowOrchestrator(t).step({ action: "gen-fsd" });
  assert.deepEqual([r.ok, r.code, r.state.ok, r.state.step, r.state.version], [false, "NO_VERSION", true, 0, null]);
  t = mockTransport({ phase: "prd-confirm" });
  let release;
  const gate = new Promise((res) => { release = res; });
  combine(t, ({ s }) => {
    if (s.kind !== "discussion") return null;
    void gate.then(() => t.emit(s.id, { type: "done", aborted: true }));
    return {};
  });
  const orch = createWorkflowOrchestrator(t);
  const long = orch.step({ action: "gen-fsd" });
  await new Promise((res) => setTimeout(res, 30));
  const busy = await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  assert.deepEqual([busy.ok, busy.code, busy.state.busy], [false, "RUN_ACTIVE", true], "chunk 的执行中拒绝带 state");
  release();
  await long;
});

test("手动动作的前置校验：未知动作 / 已合并只读", async () => {
  const t = mockTransport({ phase: "prd-confirm", graph: baseGraph() });
  const orch = createWorkflowOrchestrator(t);
  assert.equal((await orch.step({ action: "nope" })).code, "BAD_ACTION");
  assert.equal((await orch.step()).code, "BAD_ACTION");
  t.setPhase("merged");
  for (const p of [orch.step({ action: "merge" }), orch.step({ action: "discard" }), orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" }), orch.setMode({ mode: "auto" })]) {
    assert.equal((await p).code, "ALREADY_MERGED", "G5：合并后所有写操作禁用");
  }
  assert.equal(t.calls.deliver.length, 0);
});

test("标记设计完成跨进程保留（状态文件），合并后清除", async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-web-wf-"));
  const file = path.join(dir, "nested", "workflow.json");
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  await createWorkflowOrchestrator(t, { stateFile: file }).step({ action: "lock-fsd" });
  const r = await createWorkflowOrchestrator(t, { stateFile: file }).chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  assert.equal(r.ok, true, JSON.stringify(r));
  const fresh = await createWorkflowOrchestrator(t, { stateFile: file }).status();
  assert.deepEqual([fresh.state.sub, fresh.state.chunks["[FSD]-demo"].status, fresh.state.pendingCount], ["locked", "done", 0], "重启后仍是已定稿");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8"))["v1.0"], { accepted: true, done: ["[FSD]-demo"] });
  combine(t, commandScript(t));
  t.setPhase("version-confirm");
  await createWorkflowOrchestrator(t, { stateFile: file }).step({ action: "merge" });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8"))["v1.0"], undefined, "合并后清除");
  // 状态文件损坏时从空开始，不抛错
  fs.writeFileSync(file, "{not json");
  assert.equal((await createWorkflowOrchestrator(t, { stateFile: file }).status()).ok, true);
});

test("同号版本被 CLI 重建 / 项目重新 init 后，状态文件里残留的「已接受 / 已定稿」标记作废", async () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ait-web-wf-"));
  const file = path.join(dir, "workflow.json");
  const read = () => JSON.parse(fs.readFileSync(file, "utf8"))["v1.0"];
  // ① 版本图里只有 PRD（新一轮 init + version create 后还没写 FSD）：上一轮同名版本的标记直接作废
  fs.writeFileSync(file, JSON.stringify({ "v1.0": { accepted: true, done: ["[FSD]-old"] } }));
  const s = await createWorkflowOrchestrator(mockTransport({ phase: "fsd-creating", graph: baseGraph() }), { stateFile: file }).status();
  assert.equal(s.ok, true, JSON.stringify(s));
  assert.deepEqual(read(), { accepted: false, done: [] }, "残留标记被作废");
  // ② FSD 草稿已写入（图里有 FSD），但版本的 created_at 已变 = 同号版本被重建：同样作废
  const v2 = [{ version: "v1.0", created_at: "2026-12-18T08:00:00.000Z" }];
  fs.writeFileSync(file, JSON.stringify({ "v1.0": { createdAt: "2026-12-17T08:00:00.000Z", accepted: true, done: ["[FSD]-demo"] } }));
  const rebuilt = await createWorkflowOrchestrator(mockTransport({ phase: "fsd-creating", graph: afterFsdGraph(), versions: v2 }), { stateFile: file }).status();
  assert.deepEqual([rebuilt.state.sub, read()], ["draft", { accepted: false, done: [] }], "新草稿不应被判成已锁定");
  // ③ 同一个版本实例：标记保留；旧格式（没有 createdAt）绑定到当前实例
  fs.writeFileSync(file, JSON.stringify({ "v1.0": { createdAt: v2[0].created_at, accepted: true, done: ["[FSD]-demo"] } }));
  const keep = await createWorkflowOrchestrator(mockTransport({ phase: "fsd-creating", graph: afterFsdGraph(), versions: v2 }), { stateFile: file }).status();
  assert.deepEqual([keep.state.sub, read().accepted], ["locked", true]);
  fs.writeFileSync(file, JSON.stringify({ "v1.0": { accepted: true, done: ["[FSD]-demo"] } }));
  const legacy = await createWorkflowOrchestrator(mockTransport({ phase: "fsd-creating", graph: afterFsdGraph(), versions: v2 }), { stateFile: file }).status();
  assert.deepEqual([legacy.state.sub, read()], ["locked", { createdAt: v2[0].created_at, accepted: true, done: ["[FSD]-demo"] }]);
});

test("defaultStateFile：$AIT_WEB_STATE_DIR 优先，其次 ~/.ait-web/workflow/<项目>-<hash8>.json", () => {
  assert.equal(defaultStateFile("/tmp/proj", { AIT_WEB_STATE_DIR: "/tmp/state" }), path.join("/tmp/state", "workflow.json"));
  assert.match(defaultStateFile("/tmp/proj", { HOME: "/home/u" }), /^\/home\/u\/\.ait-web\/workflow\/proj-[0-9a-f]{8}\.json$/);
  assert.equal(defaultStateFile(null, {}), null);
  assert.equal(defaultStateFile("/tmp/proj", {}), null);
});

// ── confirmGate（messages POST 路径上的硬门禁）──────────────────────────────

const orchWith = (initial) => createWorkflowOrchestrator(mockTransport(initial));

test("confirmGate：非层 confirm 命令直接放行（matched=false）", async () => {
  const orch = orchWith({ phase: "fsd-creating" });
  for (const text of ["/ait version confirm v1.0", '/ait prd create "x"', "/ait fsd decompose a b", "随便聊天"]) {
    const r = await orch.confirmGate({ text });
    assert.deepEqual([r.ok, r.matched], [true, false], text);
  }
});

test("confirmGate：fsd confirm 在需求条目未拆分设计时阻塞", async () => {
  const r = await orchWith({ phase: "fsd-creating", graph: baseGraph() }).confirmGate({ text: "/ait fsd confirm --version v1.0" }); // :login 无 derives 边
  assert.deepEqual([r.ok, r.code, r.layer], [false, "WORKFLOW_GATE_BLOCKED", "fsd"]);
  assert.ok(r.pending.some((p) => p.id === "[PRD]-demo:login" && p.kind === "uncovered"));
  assert.ok(r.error.includes("未拆分设计"));
});

test("confirmGate：方案设计已接受后，版本侧 FSD 仍未处理时阻塞；标记完成后放行", async () => {
  const t = mockTransport({ phase: "fsd-creating", graph: afterFsdGraph() });
  const orch = createWorkflowOrchestrator(t);
  let r = await orch.confirmGate({ text: "/ait fsd confirm" });
  assert.equal(r.ok, false, "G3：草稿态的 FSD 尚未接受设计，手输 fsd confirm 同样被拦");
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[FSD]-demo", "pending"]]);
  assert.ok(r.error.includes("方案设计尚未接受"), r.error);
  await orch.step({ action: "lock-fsd" });
  r = await orch.confirmGate({ text: "/ait fsd confirm" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[FSD]-demo", "pending"]]);
  await orch.chunk({ action: "mark-done", chunkId: "[FSD]-demo" });
  r = await orch.confirmGate({ text: "/ait fsd confirm" });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("confirmGate：tdd confirm 在 details 差集未清空时阻塞", async () => {
  const r = await orchWith({ phase: "tdd-creating", graph: afterFsdGraph() }).confirmGate({ text: "/ait tdd confirm" }); // :auth 叶 split 无 details 边
  assert.deepEqual([r.ok, r.layer], [false, "tdd"]);
  assert.ok(r.pending.some((p) => p.id === "[FSD]-demo:auth" && p.kind === "uncovered"));
});

test("confirmGate：prd confirm——文件根恒 changed 不构成阻塞（迭代回归守卫）", async () => {
  const g = baseGraph();
  g.files[0].chunks[0].diff = "changed";
  const r = await orchWith({ phase: "prd-creating", graph: g }).confirmGate({ text: "/ait prd confirm" });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("confirmGate：prd confirm——changed 需求的深层 split 未重设计时阻塞", async () => {
  const g = baseGraph();
  g.files[0].chunks.push({ id: "[PRD]-demo:login:oauth", kind: "req", title: "OAuth 登录" });
  const r = await orchWith({ phase: "prd-creating", graph: g }).confirmGate({ text: "/ait prd confirm" });
  assert.deepEqual([r.ok, r.layer], [false, "prd"]);
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[PRD]-demo:login:oauth", "stale"]]);
});

test("confirmGate：fsd confirm——PRD 改动波及的存量 FSD 未重设计时阻塞", async () => {
  const orch = orchWith({ phase: "fsd-creating", graph: iterationStart(), baseline: { files: [...ITER_BASE].map((id) => ({ id })), edges: [] } });
  const r = await orch.confirmGate({ text: "/ait fsd confirm" });
  assert.equal(r.ok, false);
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[FSD]-demo:auth", "stale"], ["[FSD]-demo", "pending"]]);
  assert.ok(r.error.includes("尚未重新设计"));
});

test("confirmGate：tdd confirm——FSD 改动波及的存量 TDD 未重设计时阻塞", async () => {
  const g = afterTddGraph();
  g.files[2].chunks[0].diff = undefined; // TDD 仍是旧稿
  const r = await orchWith({ phase: "tdd-creating", graph: g }).confirmGate({ text: "/ait tdd confirm" });
  assert.deepEqual(r.pending.map((p) => [p.id, p.kind]), [["[TDD]-demo-auth", "stale"]]);
});

test("confirmGate：无改动的 PRD（纯新增需求层）不构成 prd 阻塞", async () => {
  const r = await orchWith({ phase: "prd-creating", graph: baseGraph() }).confirmGate({ text: "/ait prd confirm" });
  assert.equal(r.ok, true, JSON.stringify(r));
});

test("confirmGate：phase 不在本层可 confirm 位置时放行（agent 相位机是权威）", async () => {
  let r = await orchWith({ phase: "prd-confirm", graph: baseGraph() }).confirmGate({ text: "/ait fsd confirm" }); // fsd confirm 于 prd-confirm 属跳步
  assert.deepEqual([r.ok, r.passthrough], [true, "phase-prd-confirm"]);
  r = await orchWith({ phase: "fsd-confirm", graph: baseGraph() }).confirmGate({ text: "/ait fsd confirm" }); // 已锁定的层重发 confirm
  assert.equal(r.passthrough, "phase-fsd-confirm");
});

test("confirmGate：命令版本与活动版本不一致时放行；state 不可读时 fail-open", async () => {
  const r = await orchWith({ phase: "fsd-creating", graph: baseGraph(), version: "v1.0" }).confirmGate({ text: "/ait fsd confirm --version v2.0" });
  assert.deepEqual([r.ok, r.passthrough], [true, "other-version"]);
  const t = mockTransport({ phase: "fsd-creating" });
  t.info = async () => { throw new Error("agent down"); };
  const r2 = await createWorkflowOrchestrator(t).confirmGate({ text: "/ait fsd confirm" });
  assert.deepEqual([r2.ok, r2.passthrough], [true, "state-unavailable"]);
});
