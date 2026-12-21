/**
 * workflow-orchestrator.mjs — plan1 第四版本：ait-web 的工作流控制面。
 *
 * 定位（plan1 第三版第 9 条）：auto/manual 的控制只存在于 ait-web/server；
 * agent 命令面零改动——每个动作复用与手动逐个点击完全相同的命令序列
 * （讨论任务 / `/ait …` 命令 / confirm-token 往返），保证「命令行可独立走完
 * 完整流程」的契约不破坏。规格：docs/plan1-v4-spec.md。
 *
 * 职责：
 *   - WorkflowState 派生：前端不持有真相。step / sub / 门禁计数 / chunk 视图
 *     （status、origin）全部由 ait-core 的 state + graph（经 agent）推导；
 *   - 阶段动作（POST /workflow/step）：lock-prd / discard / gen-fsd / lock-fsd /
 *     redesign-fsd / continue / design-tdd / lock-tdd / codegen / version-confirm /
 *     merge / revert；chunk 动作（POST /workflow/chunk）：decompose / mark-done /
 *     design-tdd / redesign-tdd；
 *   - 门禁 G1–G7 在服务端再判一次（前端的禁用只是展示）；
 *   - 自动执行器：PRD 锁定后可开启，单个循环「取下一个动作 → 执行 → 刷新
 *     状态 → 仍是 auto 且未合并则继续」；关闭开关不打断正在执行的动作；
 *   - 本版本派生标记的持久化：方案设计的「已接受」与 FSD 的「标记设计完成」
 *     —— ait-core 没有对应字段，落在 ait-web 自己的状态文件（不写 project-docs）。
 *
 * ait-specgraph/2（spec-evolution/1 项目，图 DTO 的 graph_schema 标识）与旧图的差异：
 *   - 一个 PRD 根只对应一个顶层 FSD（derives：PRD 根 → FSD 根），需求条目不再逐条
 *     拆分设计；FSD 锁定由 agent 附接口评审；
 *   - `version confirm` 不再是「纯校验」的 checkpoint，而是真实终检（跑验收）——
 *     层锁定后不再调用它；代码生成覆盖 TDD 根、单测 TEST、模块 TEST 三类属主，
 *     版本锁定前先登记覆盖全部 required_runs 的验收计划；
 *   - 版本工作区带图绑定，无法用 `/ait write` 重放恢复，「丢弃」在该类项目上停用
 *     （改用层 revert 重开对应层）。
 *
 * 新旧协议在流程与门禁上的完整差异见仓库根 docs/spec-evolution-vs-legacy.md。
 *
 * 本模块除状态文件外不落任何盘、不打印 chunk 正文与 token。日志（log）为有界
 * 审计行；进程重启后 run 消失但版本工作区状态无损——所有状态都能从真实
 * phase / graph 重新推导，手动模式随时可用。
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { lintCreateTask, lintDecompose } from "./workflow-guard.mjs";

/** ait-specgraph/2：存量 TDD 重新确认的轮次上限（每轮 = 试锁定 + 对被点名文件各一轮讨论）。 */
const MAX_REACCEPT_ROUNDS = 4;
/** 防空转：自动链里「动作成功但工作流状态不变」的连续轮次上限。 */
const MAX_STALLED_ROUNDS = 5;
/** 防不收敛：同一层设计轮次上限（每轮 = 一个目标的一轮讨论）。 */
const MAX_DESIGN_ROUNDS = 30;
/** 单步等待上限（对齐 api-contract 的 read/write 预算）。 */
const STEP_TIMEOUT_MS = 900_000;
/** 执行日志上限（前端按 seq 增量拉取，旧的被裁掉）。 */
const LOG_LIMIT = 300;

/** 10 步阶段链（与 ait-core phase 一一对应）；下标 = 演示原型的 step 语义。 */
export const WORKFLOW_STEPS = [
  { t: "版本创建", phase: "empty" },
  { t: "需求规划中", phase: "prd-creating" },
  { t: "需求锁定", phase: "prd-confirm" },
  { t: "方案设计中", phase: "fsd-creating" },
  { t: "方案锁定", phase: "fsd-confirm" },
  { t: "实现规划中", phase: "tdd-creating" },
  { t: "实现锁定", phase: "tdd-confirm" },
  { t: "代码生成中", phase: "codegen" },
  { t: "版本锁定", phase: "version-confirm" },
  { t: "版本合并", phase: "merged" },
];
/** phase → 当前所在阶段下标（「确认锁定」类动作一次跨过两个节点）。 */
const STEP_OF_PHASE = {
  empty: 1,
  "prd-creating": 1,
  "prd-confirm": 3,
  "fsd-creating": 3,
  "fsd-confirm": 5,
  "tdd-creating": 5,
  "tdd-confirm": 7,
  codegen: 8,
  "version-confirm": 9,
  merged: 10,
};
/** 自动链的 run.stage（阶段名口径沿用 v3 的审计行）。 */
const STAGE_OF_PHASE = {
  "prd-confirm": "fsd-design",
  "fsd-creating": "fsd-design",
  "fsd-confirm": "tdd-design",
  "tdd-creating": "tdd-design",
  "tdd-confirm": "codegen",
  codegen: "version-confirm",
  "version-confirm": "merge",
  merged: "done",
};
/** 阶段动作 → run.stage（手动动作的审计行归属）。 */
const STAGE_OF_ACTION = {
  "lock-prd": "prd-confirm",
  discard: "discard",
  "gen-fsd": "fsd-design",
  "lock-fsd": "fsd-design",
  "redesign-fsd": "fsd-design",
  continue: "fsd-confirm",
  "design-tdd": "tdd-design",
  "lock-tdd": "tdd-confirm",
  codegen: "codegen",
  "version-confirm": "version-confirm",
  merge: "merge",
  revert: "revert",
  decompose: "fsd-design",
  "mark-done": "fsd-design",
  "redesign-tdd": "tdd-design",
};
/** `ait <layer> revert` 只接受该层恰好处于锁定态（ait-core revertLayer 门禁）。 */
const REVERT_LAYER = { "prd-confirm": "prd", "fsd-confirm": "fsd", "tdd-confirm": "tdd" };
const REVERT_TARGET = { "prd-confirm": "需求规划中", "fsd-confirm": "方案设计中", "tdd-confirm": "实现规划中" };
/** phase → 已确认层序（discard 保留并恢复的部分）。 */
const CONFIRMED_LAYERS = {
  "prd-creating": [],
  "prd-confirm": ["prd"],
  "fsd-creating": ["prd"],
  "fsd-confirm": ["prd", "fsd"],
  "tdd-creating": ["prd", "fsd"],
  "tdd-confirm": ["prd", "fsd", "tdd"],
  codegen: ["prd", "fsd", "tdd"],
  "version-confirm": ["prd", "fsd", "tdd"],
};
const TERMINAL = new Set(["completed", "failed", "blocked", "stopped"]);
/** 可见会话已不可投递（已关闭 / 页面断开）的错误码：忘掉登记的会话并回退隐藏会话。 */
const SESSION_GONE_CODES = new Set(["SESSION_NOT_FOUND", "DELIVER_FAILED", "NOT_FOUND"]);

// ── 图分析（纯函数；graph 入参即 /api/info type=graph 的 DTO 形状）───────────

const chunkId = (c) => (typeof c?.id === "string" ? c.id : null);

/** 无出边 derives 的 PRD 需求 split 的归属（一次遍历，阻塞与提示共用）：
 *  - targets：没有 FSD 全文设计承接过 → FSD 设计目标，阻塞；
 *  - undeclared：PRD 根下已有本版本改写过的 FSD，视为已基于全量 PRD 全文设计过一轮，
 *    缺 derives 只说明没申报到 split 级，不是「没设计」→ 只提示 [{id, title}]。
 *  FSD 是基线旧稿时仍算未覆盖——本版本新增的需求没有经过任何 FSD 设计。 */
function fsdCoverage(graph) {
  const sg2 = graph.graph_schema === "ait-specgraph/2";
  const derives = (graph.edges ?? []).filter((e) => e.type === "derives");
  const covered = new Set(derives.map((e) => e.from));
  const files = graph.files ?? [];
  const fsdRoots = new Set(files.filter((f) => f.layer === "fsd").map((f) => f.id));
  const rewritten = new Set(files.filter((f) => f.layer === "fsd" && (f.chunks ?? []).some((c) => c.diff === "changed")).map((f) => f.id));
  const targets = [];
  const undeclared = [];
  for (const f of files) {
    if (f.layer !== "prd") continue;
    const rootDerive = derives.find((e) => e.from === f.id && !String(e.to).includes(":"));
    const designed = !!rootDerive && rewritten.has(rootDerive.to);
    if (sg2) {
      // ait-specgraph/2：一个 PRD 根对应一个顶层 FSD；根已被本版本设计过的 FSD 承接即算覆盖
      if (designed) continue;
      const fsdRootId = rootDerive?.to ?? deriveChildId(f.id, "[FSD]-", fsdRoots);
      fsdRoots.add(fsdRootId);
      targets.push({ layer: "fsd", rootChunkId: fsdRootId, action: rootDerive ? "modify" : "add", parent: rootDerive ? null : f.id, reqId: f.id, reqTitle: f.chunks?.[0]?.title ?? "" });
      continue;
    }
    for (const c of f.chunks ?? []) {
      const id = chunkId(c);
      if (!id || !id.includes(":") || c.kind === "test" || covered.has(id)) continue;
      if (designed) {
        undeclared.push({ id, title: c.title ?? "" });
        continue;
      }
      const fsdRootId = rootDerive?.to ?? deriveChildId(id, "[FSD]-", fsdRoots);
      fsdRoots.add(fsdRootId);
      targets.push({ layer: "fsd", rootChunkId: fsdRootId, action: rootDerive ? "modify" : "add", parent: rootDerive ? null : f.id, reqId: id, reqTitle: c.title ?? "" });
    }
  }
  return { targets, undeclared };
}

const uncoveredFsdTargets = (graph) => fsdCoverage(graph).targets;

/** FSD 叶子 split（无 decomposes 出边）无 details 出边 → TDD 设计目标。 */
function uncoveredTddTargets(graph) {
  const edges = graph.edges ?? [];
  const decomposesFrom = new Set(edges.filter((e) => e.type === "decomposes").map((e) => e.from));
  const detailsFrom = new Set(edges.filter((e) => e.type === "details").map((e) => e.from));
  const tddRoots = new Set((graph.files ?? []).filter((f) => f.layer === "tdd").map((f) => f.id));
  const targets = [];
  for (const f of graph.files ?? []) {
    if (f.layer !== "fsd") continue;
    for (const c of f.chunks ?? []) {
      const id = chunkId(c);
      // 文件内内部 split（父段 == 文件根）才是可 details 的叶子；根 chunk 与 TEST 块不可
      // （ait-specgraph/2 的 TEST 直接拥有测试文件，不经 TDD）
      if (!id || !id.includes(":") || c.kind === "test" || id.split(":", 1)[0] !== f.id) continue;
      if (decomposesFrom.has(id) || detailsFrom.has(id)) continue;
      const tddRoot = deriveChildId(id, "[TDD]-", tddRoots);
      tddRoots.add(tddRoot);
      targets.push({ layer: "tdd", rootChunkId: tddRoot, action: "add", parent: id, reqId: id, reqTitle: c.title ?? "" });
    }
  }
  return targets;
}

/** 受本版本改动波及、但尚未重新设计的 chunk（「标黄的都处理」差集）。
 *  传播口径镜像 ait-core analyzeImpact——树关系正向（derives/decomposes/details）
 *  + id 结构子节点 + 反向 depends_on；差集 = 闭包 − changed。
 *  种子 = 版本侧 changed 的**非根** chunk：文件根在每次写入时都被要求「逐字带
 *  自身正文」而恒为 changed，它不是语义改动信号。
 *  返回 [{id, title, file, layer, sources}]，sources = 直接波及它的 changed chunk。 */
function affectedStale(graph) {
  const changed = new Set();
  const seeds = new Set();
  const meta = new Map();
  for (const f of graph.files ?? []) {
    for (const c of f.chunks ?? []) {
      const id = chunkId(c);
      if (!id) continue;
      meta.set(id, { title: c.title ?? "", file: f.id, layer: f.layer });
      if (c.diff === "changed") {
        changed.add(id);
        if (id.includes(":")) seeds.add(id);
      }
    }
  }
  if (!seeds.size) return [];
  const treeNext = new Map();
  const dependsOnMe = new Map();
  const push = (m, k, v) => (m.get(k) ?? m.set(k, []).get(k)).push(v);
  for (const e of graph.edges ?? []) {
    if (typeof e?.from !== "string" || typeof e?.to !== "string") continue;
    if (e.type === "depends_on") push(dependsOnMe, e.to, e.from);
    else push(treeNext, e.from, e.to);
  }
  const nextOf = (cur) => {
    const out = new Set(treeNext.get(cur) ?? []);
    const prefix = `${cur}:`;
    for (const id of meta.keys()) if (id.startsWith(prefix) && !id.slice(prefix.length).includes(":")) out.add(id);
    for (const src of dependsOnMe.get(cur) ?? []) out.add(src);
    return out;
  };
  const visited = new Set(seeds);
  const sources = new Map();
  const queue = [...seeds];
  while (queue.length) {
    const cur = queue.pop();
    const src = seeds.has(cur) ? [cur] : sources.get(cur) ?? [];
    for (const n of nextOf(cur)) {
      if (visited.has(n)) continue;
      visited.add(n);
      sources.set(n, src);
      queue.push(n);
    }
  }
  const out = [];
  // ait-specgraph/2：以 ait-core 的版本待办为准（graph.pending）。受波及的文件经重新确认后正文可能
  // 没有变化（TDD 实现无需调整、FSD 子模块按「完整空差异」提交，diff 都不是 changed），只按改动闭包
  // 算它仍是受波及，设计阶段会无限重试、锁层门禁也永远不清空；core 的待办里它已经消失。
  // 旧图没有 pending，仍按改动闭包判定。
  const owed = Array.isArray(graph.pending)
    ? new Set(graph.pending.map((scope) => String(scope.file ?? "").replace(/^[a-z]+\//, "").replace(/\.md$/, "")))
    : null;
  for (const id of visited) {
    const m = meta.get(id);
    if (changed.has(id) || !m) continue;
    if (owed !== null && !owed.has(m.file)) continue;
    out.push({ id, title: m.title, file: m.file, layer: m.layer, sources: sources.get(id) ?? [] });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** `[PRD]-loan:quota-check` → `[FSD]-loan-quota-check`（撞名 -2/-3…）。 */
function deriveChildId(splitId, prefix, taken) {
  const base = prefix + splitId.replace(/^\[(PRD|FSD|TDD)\]-/, "").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const head = base === prefix ? `${prefix}feature` : base;
  let id = head;
  for (let n = 2; taken.has(id); n++) id = `${head}-${n}`;
  return id;
}

/** 被依赖的 chunk 先设计。ait-core 写时门禁 IMPACT_UNRESOLVED：consumer 的 provider
 *  仍在待重设计队列时，consumer 的草稿会被拒（"Target X is waiting for provider Y"），
 *  而 depends_on 只连接同一 FSD 文件内的 sibling split——stale 目标恰好是逐 split 的。
 *  按图上已申报的 depends_on 边（from = consumer，to = provider）对 stale 目标做拓扑
 *  排序；成环时退回原顺序，不阻塞。 */
function providersFirst(targets, graph) {
  const pending = new Set(targets.map((t) => t.reqId));
  const providersOf = new Map();
  for (const e of graph.edges ?? []) {
    if (e.type !== "depends_on" || !pending.has(e.from) || !pending.has(e.to)) continue;
    if (!providersOf.has(e.from)) providersOf.set(e.from, new Set());
    providersOf.get(e.from).add(e.to);
  }
  const rest = [...targets];
  const settled = new Set();
  const out = [];
  while (rest.length) {
    let i = rest.findIndex((t) => [...(providersOf.get(t.reqId) ?? [])].every((p) => settled.has(p)));
    if (i < 0) i = 0; // 成环：按原顺序取第一个
    const [t] = rest.splice(i, 1);
    settled.add(t.reqId);
    out.push(t);
  }
  return out;
}

/** 按「提供方先于使用方」给出线性顺序（providersOf: 使用方 → 提供方集合）；成环时按原顺序取第一个。 */
function topoByIds(ids, providersOf) {
  const rest = [...ids];
  const settled = new Set();
  const out = [];
  while (rest.length) {
    let i = rest.findIndex((id) => [...(providersOf.get(id) ?? [])].every((p) => settled.has(p)));
    if (i < 0) i = 0;
    const [id] = rest.splice(i, 1);
    settled.add(id);
    out.push(id);
  }
  return out;
}

/** 右击 FSD 功能块「继续设计 FSD」的设计顺序（depends_on 只连接同文件的兄弟 split）：
 *  - queue：本文件涉及的功能 split 按依赖排出的建议顺序；
 *  - chunks[x]：x 的提供方里仍「受波及待重设计」的那些——ait-core 会以 IMPACT_UNRESOLVED
 *    拒绝写入 x（"Target x is waiting for provider y"），前端据此置灰并提示先设计谁。
 *  文件内没有 depends_on 边时返回 null（没有顺序可提示）。 */
function designQueue(graph, f) {
  const stale = new Set(affectedStale(graph).filter((s) => s.layer === "fsd" && s.file === f.id).map((s) => s.id));
  const title = new Map();
  for (const c of f.chunks ?? []) {
    const id = chunkId(c);
    if (id?.includes(":") && c.kind !== "test" && (stale.has(id) || c.diff === "changed")) title.set(id, c.title ?? "");
  }
  const direct = new Map();
  for (const e of graph.edges ?? []) {
    if (e.type !== "depends_on" || !title.has(e.from) || !title.has(e.to)) continue;
    if (!direct.has(e.from)) direct.set(e.from, new Set());
    direct.get(e.from).add(e.to);
  }
  if (!direct.size) return null;
  const queue = topoByIds([...title.keys()], direct).map((id) => ({ id, title: title.get(id), waiting: stale.has(id) }));
  const chunks = {};
  for (const id of title.keys()) {
    // x 的全部上游提供方（传递闭包）
    const seen = new Set();
    const stack = [...(direct.get(id) ?? [])];
    while (stack.length) {
      const p = stack.pop();
      if (seen.has(p)) continue;
      seen.add(p);
      stack.push(...(direct.get(p) ?? []));
    }
    const ahead = queue.filter((m) => seen.has(m.id) && m.waiting).map(({ id: i, title: t }) => ({ id: i, title: t }));
    if (ahead.length) chunks[id] = ahead;
  }
  return { queue, chunks };
}

/** Decompose 的依赖提示材料：文件内功能 split 之间存在 depends_on 时，「应该先设计/拆解谁」
 *  - queue：按提供方优先排出的顺序，waiting = 该 split 还没拆出子 FSD；
 *  - chunks[x]：x 的上游提供方里仍待拆的那些（非空 = 此刻不能拆 x）；
 *  - next：队列里第一个待拆的功能块。
 *  有依赖时不自动按队列拆完，交给用户按顺序逐个执行；无 depends_on 边返回 null。 */
function decomposeQueue(graph, f) {
  const title = new Map();
  for (const c of f.chunks ?? []) {
    const id = chunkId(c);
    if (c.kind === "feature" && id?.includes(":") && id.split(":", 1)[0] === f.id) title.set(id, c.title ?? "");
  }
  const direct = new Map();
  for (const e of graph.edges ?? []) {
    if (e.type !== "depends_on" || !title.has(e.from) || !title.has(e.to)) continue;
    if (!direct.has(e.from)) direct.set(e.from, new Set());
    direct.get(e.from).add(e.to);
  }
  if (!direct.size) return null;
  const decomposed = new Set((graph.edges ?? []).filter((e) => e.type === "decomposes" && title.has(e.from)).map((e) => e.from));
  const queue = topoByIds([...title.keys()], direct)
    .map((id) => ({ id, title: title.get(id), waiting: !decomposed.has(id) }));
  const chunks = {};
  for (const id of title.keys()) {
    const seen = new Set();
    const stack = [...(direct.get(id) ?? [])];
    while (stack.length) {
      const p = stack.pop();
      if (seen.has(p)) continue;
      seen.add(p);
      stack.push(...(direct.get(p) ?? []));
    }
    const ahead = queue.filter((m) => seen.has(m.id) && m.waiting).map(({ id: i, title: t }) => ({ id: i, title: t }));
    if (ahead.length) chunks[id] = ahead;
  }
  return { queue, chunks, next: queue.find((m) => m.waiting)?.id ?? null };
}

/** 拆出该 FSD 文件的父功能块；顶层模块（PRD 直接派生）没有，返回 null。 */
const parentSplitOf = (graph, file) => (graph.edges ?? []).find((e) => e.type === "decomposes" && e.to === file)?.from ?? null;

/** 该 FSD 文件是否已拆出子模块（文件内的功能块有 decomposes 出边）。 */
const isDecomposed = (graph, fsdId) => (graph.edges ?? []).some((e) => e.type === "decomposes" && String(e.from).split(":", 1)[0] === fsdId);

/** 本层「待设计目标」= uncovered（新需求未覆盖）∪ stale（存量受波及未重设计）。
 *  stale 目标写入其所属文件（action modify）；TDD 的 parent 取 details 边的 from
 *  （TDD 目标须带 FSD 内部 split 作 parent）。FSD 的 stale 目标被依赖者优先。 */
function designTargets(graph, layer) {
  const uncovered = layer === "fsd" ? uncoveredFsdTargets(graph) : uncoveredTddTargets(graph);
  const stale = affectedStale(graph)
    .filter((s) => s.layer === layer)
    .map((s) => ({
      layer,
      rootChunkId: s.file,
      action: "modify",
      // 子模块文件只能经 fsd decompose 重新进入：对它发 fsd create 会被 ait-core 拒绝
      // （讨论没有选中 PRD 根对应的顶层 FSD）。parent 即拆出它的父功能块
      parent: layer === "tdd"
        ? (graph.edges ?? []).find((e) => e.type === "details" && e.to === (s.id.includes(":") ? s.file : s.id))?.from ?? null
        : parentSplitOf(graph, s.file),
      reqId: s.id,
      reqTitle: s.title,
      stale: true,
      sources: s.sources,
    }));
  return [...uncovered, ...(layer === "fsd" ? providersFirst(stale, graph) : stale)];
}

/** ait-specgraph/2：版本里的每个制品属主（TDD 根 / 单测 TEST / 模块 TEST，图 DTO 带
 *  generated）都有写入回执 = 代码生成完成。旧图没有该信号 → false。 */
function codegenComplete(graph) {
  if (graph?.graph_schema !== "ait-specgraph/2") return false;
  const owners = (graph.files ?? []).flatMap((f) => (f.chunks ?? []).filter((c) => typeof c.generated === "boolean"));
  return owners.length > 0 && owners.every((c) => c.generated);
}

/** 图的一次性索引：chunk id → 所属文件，以及版本涉及范围的判定。 */
function analyze(graph) {
  const files = graph?.files ?? [];
  const edges = graph?.edges ?? [];
  const owner = new Map();
  for (const f of files) for (const c of f.chunks ?? []) if (chunkId(c)) owner.set(c.id, f);
  const vSide = (f) => (f.chunks ?? []).some((c) => c.diff === "changed");
  const staleFiles = new Set(affectedStale(graph).map((s) => owner.get(s.id)?.id).filter(Boolean));
  const decomposesFrom = new Set(edges.filter((e) => e.type === "decomposes").map((e) => e.from));
  const decomposesTo = new Set(edges.filter((e) => e.type === "decomposes").map((e) => e.to));
  const detailsFrom = new Set(edges.filter((e) => e.type === "details").map((e) => e.from));
  const tddTargets = designTargets(graph, "tdd");
  const isSplit = (f) => (f.chunks ?? []).some((c) => decomposesFrom.has(chunkId(c)));
  /** 还能向下拆分的功能 split。ait-core 的限制是文档级的——一份 FSD 文档只要有 split 细化了
   *  TDD（含 :TEST），整份文档都不能再分解子 FSD（FSD_MIXED_CHILDREN）。 */
  const decomposable = (f) =>
    (f.chunks ?? []).some((c) => detailsFrom.has(chunkId(c)))
      ? []
      : (f.chunks ?? []).filter((c) => c.kind === "feature" && chunkId(c)?.split(":", 1)[0] === f.id && !decomposesFrom.has(c.id));
  return {
    files,
    edges,
    owner,
    vSide,
    /** 本版本涉及：版本侧有改写，或含受波及未重设计的 chunk */
    involved: (f) => vSide(f) || staleFiles.has(f.id),
    isSplit,
    isChild: (f) => decomposesTo.has(f.id),
    tddTargets,
    /** 该 FSD 的叶子 split 还没有（或需要重做）TDD */
    needsTdd: (f) => tddTargets.some((t) => owner.get(t.parent)?.id === f.id),
    decomposable,
    /** ait-specgraph/2 的模块只拆了一部分功能块：其余功能块成了待分解的非叶子，core 锁不住。
     *  这份文档还不能按「已拆分」收尾，要继续 Decompose 到全部拆完。 */
    partialSplit: (f) => graph?.graph_schema === "ait-specgraph/2" && isSplit(f) && decomposable(f).length > 0,
  };
}

/** 本版本涉及、且已拆出子 FSD 的父模块，自顶向下排列（祖先在前）。
 *  拆分会把新子模块的 TEST 追加进父模块 TEST 的覆盖记录：ait-core 要求父模块在方案层
 *  重新确认一次（完整空差异），否则之后 tdd confirm 报 GENERATION_INVALID「lacks accepted analysis」。
 *  parent = 把该模块拆出来的功能 split（子模块只能经 fsd decompose 重新进入；顶层模块为 null）。 */
function decomposedParents(graph) {
  const a = analyze(graph);
  const decomposes = (graph?.edges ?? []).filter((e) => e.type === "decomposes");
  const splitOf = new Map(decomposes.map((e) => [e.to, e.from]));
  const depth = (f, seen = new Set()) => {
    const owner = splitOf.has(f.id) ? a.owner.get(splitOf.get(f.id)) : undefined;
    return owner && owner !== f && !seen.has(owner.id) ? 1 + depth(owner, new Set([...seen, f.id])) : 0;
  };
  return a.files
    .filter((f) => f.layer === "fsd" && a.isSplit(f) && a.involved(f))
    .map((f) => ({
      id: f.id,
      parent: splitOf.get(f.id) ?? null,
      children: decomposes.filter((e) => e.from.split(":", 1)[0] === f.id).length,
      depth: depth(f),
    }))
    .sort((x, y) => x.depth - y.depth);
}

const LAYER_LABEL = { prd: "需求", fsd: "方案", tdd: "实现" };

/** 某层 confirm 前的差集清单 [{id, title, kind: uncovered|stale|pending}]。
 *  layerGate（服务端硬门禁）与 WorkflowState.gate（前端展示/禁用）共用同一份。 */
function gateDiff(layer, graph, marks) {
  const uncovered = layer === "fsd" ? uncoveredFsdTargets(graph) : layer === "tdd" ? uncoveredTddTargets(graph) : [];
  const stale = affectedStale(graph).filter((s) => s.layer === layer);
  const out = [
    ...uncovered.map((t) => ({ id: t.reqId, title: t.reqTitle ?? "", kind: "uncovered" })),
    ...stale.map((t) => ({ id: t.id, title: t.title, kind: "stale" })),
  ];
  // ait-specgraph/2：FSD 的设计范围由 PRD 的增量分析圈定——需求层零变更就锁定，之后任何 FSD
  // 写入都会被 ait-core 拒绝（"Target … was not selected for this discussion"），方案设计走不下去
  if (layer === "prd" && graph.graph_schema === "ait-specgraph/2" && !(graph.files ?? []).some((f) => f.layer === "prd" && (f.chunks ?? []).some((c) => c.diff === "changed"))) {
    out.push({ id: "prd", title: "", kind: "pending" });
  }
  if (layer === "fsd") {
    const a = analyze(graph);
    for (const f of a.files) {
      if (f.layer !== "fsd" || !a.involved(f) || (a.isSplit(f) && !a.partialSplit(f)) || marks.done.includes(f.id)) continue;
      out.push({ id: f.id, title: f.chunks?.[0]?.title ?? "", kind: "pending" });
    }
  }
  return out;
}

/** 差集未清空时的可读门禁原因（G3 附带给出路）。 */
function gateError(layer, pending, accepted) {
  if (layer === "prd" && pending.some((p) => p.kind === "pending")) {
    return "本版本的需求层没有任何变更：先在对话中输入需求、写入需求 chunk 草稿，再「确认锁定」（空需求锁定后方案设计没有可设计的目标）";
  }
  const uncoveredN = pending.filter((p) => p.kind === "uncovered").length;
  const staleN = pending.filter((p) => p.kind === "stale").length;
  const todoN = pending.length - uncoveredN - staleN;
  const parts = [];
  if (todoN) parts.push(`${todoN} 个${LAYER_LABEL[layer]} chunk 未处理（Decompose 或标记设计完成）`);
  if (uncoveredN) parts.push(`${uncoveredN} 个${layer === "fsd" ? "需求条目未拆分设计" : "方案 split 未细化 TDD"}`);
  if (staleN) parts.push(`${staleN} 个${LAYER_LABEL[layer]} chunk 受本版本改动波及、尚未重新设计`);
  if (layer === "fsd" && todoN && !accepted) parts.push("方案设计尚未接受");
  const ids = pending.map((t) => t.id);
  return `还有 ${parts.join("；")}（${ids.slice(0, 3).join("、")}${ids.length > 3 ? " 等" : ""}），补完才能锁定${LAYER_LABEL[layer]}（主图高亮）`;
}

/** 首个待设计目标 → 一条可见对话里可执行的 `/ait fsd create` 命令（args + 第一轮提问）。
 *  与 designStage 的 designTargets 同源；前端只管投递，不再自行推导差集。 */
function nextFsdPlan(graph, version) {
  const t = designTargets(graph, "fsd")[0];
  if (!t || !version) return null;
  return {
    target: t.rootChunkId,
    reason: t.stale ? "stale" : "uncovered",
    // 子模块的重新确认走 fsd decompose（child 已存在）；其余目标走 fsd create
    args: t.stale && t.parent
      ? ["fsd", "decompose", t.parent, t.rootChunkId, "--version", version, "--action", t.action]
      : ["fsd", "create", t.rootChunkId, "--version", version, "--action", t.action,
        ...(t.action === "add" && t.parent ? ["--parent", t.parent] : [])],
    ask: t.stale ? buildStaleAsk(t, graph) : buildFsdAsk(t, graph.graph_schema === "ait-specgraph/2", changedRequirements(graph, t.reqId), isDecomposed(graph, t.rootChunkId)),
  };
}

const SG2_ASK = "关系（derives / details）与制品绑定由 ait-decisions 的 graph 提交，正文里不写 derives / target_file；只输出本次新增或修改的 chunk。";

/** ait-specgraph/2 的 FSD 重设计提问要点名的需求条目：PRD 文件里本版本改写的 req 块（没有则全部）。 */
function changedRequirements(graph, prdRootId) {
  const f = (graph.files ?? []).find((x) => x.id === prdRootId && x.layer === "prd");
  const reqs = (f?.chunks ?? []).filter((c) => c.kind === "req");
  const changed = reqs.filter((c) => c.diff === "changed");
  return (changed.length ? changed : reqs).map((c) => `${c.id}（${c.title ?? ""}）`);
}

function buildFsdAsk(t, sg2 = false, changedReqs = [], decomposed = false) {
  const out = sg2
    ? [
        t.action === "add"
          ? `为 PRD ${t.parent ?? t.reqId}（${t.reqTitle}）设计顶层 FSD 模块，新建文件 ${t.rootChunkId}：`
          : `在本版本的顶层 FSD 模块 ${t.rootChunkId} 中重新设计受波及的功能块：`,
        ...(t.action === "add" || !changedReqs.length ? [] : [`- 本版本变化的需求条目：${changedReqs.join("、")}；为承接它们的功能块补全设计，并同步模块 TEST 的覆盖记录。`]),
        // 已拆分的模块：ait-core 拒绝没有子模块的新功能块（一次提交又只能写一个文件，无法边加边拆）
        ...(decomposed
          ? ["- 该模块已拆出子模块：不要新增功能块，新需求并入最相关的既有功能块，模块 TEST 覆盖记录的 subjects 不新增；受波及的子模块随后用 fsd decompose 逐个重新确认。"]
          : []),
        "- 一个 PRD 根对应一个顶层 FSD：把需求划分成模块内的功能块（功能描述、能力契约 provide-only、反向要求，以及唯一的 `### 对外接口` 契约）；",
        "- 文件带恰 1 个 :TEST（模块验收：WHEN/THEN 验收条目 + 空的 `### 对外接口`）；",
        `- ${SG2_ASK}`,
      ]
    : [
    t.reqId
      ? t.action === "add"
        ? `为 PRD 需求 ${t.reqId}（${t.reqTitle}）设计 FSD，新建文件 ${t.rootChunkId}：`
        : `为 PRD 需求 ${t.reqId}（${t.reqTitle}）设计，写入既有 FSD 文件 ${t.rootChunkId}：`
      : `完善既有 FSD 文件 ${t.rootChunkId}：`,
    "- 结构：root（功能域职责边界 + 分解视图）+ N 个功能 split（功能描述 + 能力契约 provide-only）+ 恰 1 个 :TEST（文件级集成验收）；",
  ];
  if (sg2) return out.join("\n"); // 下面的 yaml derives / depends_on 申报只属于旧图
  if (t.reqId) {
    out.push(`- 覆盖申报：在承接该需求的功能 split 正文里放一个 yaml 代码块 derives: [${JSON.stringify(t.reqId)}]（落盘时自动剥离成 derives 边）；`);
  }
  out.push(
    "- 依赖申报：只有确实依赖同文件其它 split 时才写 depends_on: [...]，否则不写；",
    t.action === "modify"
      ? "- 只输出根 chunk（逐字带现有正文）+ 本次新增或变化的 split，不要整份复制既有内容。"
      : "- 根 chunk 带自身正文，其余只放本次新增的 split。",
  );
  return out.join("\n");
}

/** stale 目标（存量 chunk 受本版本上游改动波及）的重设计提问：点明波及来源，
 *  要求沿用既有关系申报（FSD 的 derives / TDD 的 target_file），只输出根 + 变化 split。 */
function buildStaleAsk(t, graph) {
  const src = (t.sources ?? []).join("、") || "本版本上游改动";
  const out = [
    t.layer === "fsd"
      ? `FSD split ${t.reqId}（${t.reqTitle}）受本版本上游改动（${src}）波及，请在既有 FSD 文件 ${t.rootChunkId} 中重新设计它：`
      : `TDD ${t.reqId}（${t.reqTitle}）受本版本上游改动（${src}）波及，请在既有 TDD 文件 ${t.rootChunkId} 中重新设计实现蓝图：`,
  ];
  const sg2 = graph.graph_schema === "ait-specgraph/2";
  if (sg2) {
    // ait-specgraph/2：关系与目标文件都在图里，正文只写设计
    out.push(`- ${SG2_ASK}`);
    return out.join("\n");
  }
  if (t.layer === "fsd") {
    const covers = (graph.edges ?? []).filter((e) => e.type === "derives" && e.to === t.reqId).map((e) => e.from);
    if (covers.length) out.push(`- 保持覆盖申报：在正文中放 yaml 代码块 derives: [${covers.map((d) => JSON.stringify(d)).join(", ")}]（落盘时自动剥离成 derives 边）；`);
    out.push("- 依赖申报：只有确实依赖同文件其它 split 时才写 depends_on: [...]，否则不写；", "- 恰 1 个 :TEST（文件级集成验收）随本次变化同步更新；");
  } else {
    const target = (graph.files ?? []).find((f) => f.id === t.rootChunkId)?.target;
    out.push(`- 根 chunk 正文里放 yaml 代码块 target_file: ${target ?? "<沿用既有目标文件>"}；`);
  }
  out.push("- 只输出根 chunk（逐字带现有正文）+ 本次变化的 split，不要整份复制既有内容。");
  return out.join("\n");
}

// ── 第九版本：命令表单（服务端下发模板，前端只做 {{key}} 替换与引号转义）─────
//
// 产品操作一致性（docs/plan1-v9-spec.md）：右侧对话不封装任何 /ait 业务动作，
// 主图/操作栏负责把操作封装成命令。模板由服务端按当前 phase / graph 生成，前端
// 只填字段并替换 {{key}}（引号转义规则对齐 command-parser.mjs 的分词）。

const intentField = (label, placeholder) => ({ key: "intent", label, kind: "textarea", required: true, placeholder });

/** 阶段级「创建需求」：`/ait prd create <root> --action add|modify "<需求>"`。
 *  agent 只会在「恰好一个 PRD 根」时推断省略的 id；空白版本因此由表单给出新根 id，
 *  已有 PRD 根时把新需求并入既有文件（同右键「设计 PRD」的命令形状）。 */
function createPrdForm(graph, version) {
  const roots = (graph.files ?? []).filter((f) => f.layer === "prd").map((f) => f.id);
  const single = roots.length === 1 ? roots[0] : null;
  const action = roots.length ? "modify" : "add";
  return {
    title: "创建需求",
    description: `弹框输入需求内容 → 装配 /ait prd create <PRD 根> --action ${action} → 在当前可见对话里执行；草稿直写 versions/${version}/prd/，未锁定前状态为「草稿」。`,
    fields: [
      {
        key: "root",
        label: "PRD 根 chunk id",
        kind: single ? "readonly" : "text",
        required: true,
        // ait-core 的 ID_PATTERN 只允许小写字母 / 数字 / 下划线（按 - 分段），不能用版本号里的 "."
        defaultValue: single ?? "[PRD]-main",
        placeholder: "例如 [PRD]-library（小写字母、数字、下划线）",
      },
      intentField("需求内容", "例如：做一个图书馆管理系统，支持图书管理、借阅管理、读者管理…"),
    ],
    template: `/ait prd create {{root}} --action ${action} "{{intent}}"`,
    impact: ["写入版本工作副本，merge 前不触碰基线", "由 AIT 校验 PRD 契约（用户故事 + EARS 验收标准）"],
  };
}

/** PRD 右键「设计 PRD」：`/ait prd create <root> --action modify "<内容>"`。 */
function designPrdForm(f, version) {
  return {
    title: "设计 PRD",
    description: `弹框输入要设计的 PRD 内容 → 装配 /ait prd create ${f.id} → 在当前可见对话里执行；草稿直写 versions/${version}/prd/，未锁定前状态为「草稿」。`,
    fields: [intentField("要设计的 PRD 内容", "例如：借阅逾期自动计算罚金，并支持读者自助查询逾期记录…")],
    template: `/ait prd create ${f.id} --action modify "{{intent}}"`,
    impact: ["写入版本工作副本，merge 前不触碰基线", "由 AIT 校验 PRD 契约（用户故事 + EARS 验收标准）"],
  };
}

/** FSD 设计目标（uncovered / stale）→ 表单；受波及子模块走 fsd decompose。 */
function designFsdForm(t, version) {
  const staleChild = !!t.stale && !!t.parent;
  const args = staleChild
    ? `/ait fsd decompose ${t.parent} ${t.rootChunkId} --version ${version} --action modify`
    : `/ait fsd create ${t.rootChunkId} --version ${version} --action ${t.action}${t.action === "add" && t.parent ? ` --parent ${t.parent}` : ""}`;
  return {
    title: staleChild ? "设计 FSD（decompose）" : "设计 FSD",
    description: staleChild
      ? `该子模块受本版本改动波及：弹框输入内容 → 装配 /ait fsd decompose → 在可见对话里重新设计并写入 ${t.rootChunkId}。`
      : "弹框输入要设计的 FSD 内容 → 装配 /ait fsd create → 在可见对话里执行；产出后该 FSD 处于「未处理」。",
    fields: [intentField("要设计的 FSD 内容", "例如：划分借阅受理、归还处理、逾期计算三个功能块，给出能力契约与模块验收条目…")],
    template: `${args} "{{intent}}"`,
    impact: staleChild
      ? ["重新设计既有 FSD 文件并同步受波及的 chunk", "保留既有 decomposes 关系"]
      : [`新建/更新 FSD 文件 ${t.rootChunkId}（root + N 功能 split + 恰 1 个 :TEST）`, ...(t.parent ? [`建 derives 边到 ${t.parent}`] : [])],
  };
}

/** FSD 草稿态右键「继续设计 FSD」：基于工作区里的当前草稿做 modify。
 *  命令目标是文件根（没有只针对 split 的参数）；`chunk` 由前端按右击的功能块预填，
 *  留空 = 整个文件。order = designQueue 给出的建议设计顺序（文件内有 depends_on 时才有）。 */
function designFsdDraftForm(f, version, queue) {
  return {
    title: "继续设计 FSD",
    description: `基于 versions/${version}/fsd/ 里的当前草稿继续设计：弹框输入要调整的功能块与内容 → 装配 /ait fsd create ${f.id} --action modify → 在当前可见对话里执行；未提及的功能块保持不变。`,
    fields: [
      { key: "chunk", label: "目标功能块（留空 = 整个文件）", kind: "text", required: false, placeholder: `例如 ${f.id}:book_management` },
      intentField("要调整的设计内容", "例如：补充借阅受理的逾期判断，明确与逾期计算的交接…"),
    ],
    template: `/ait fsd create ${f.id} --version ${version} --action modify "{{chunk}} {{intent}}"`,
    ...(queue ? { order: queue.map((m) => `${m.id}${m.waiting ? "（受波及，待重新设计）" : ""}`) } : {}),
    impact: ["只改写本次提及的功能块，其余草稿不变", "仍在草稿态：需「确认锁定」后才进入 Decompose / 标记设计完成"],
  };
}

/** 右击 FSD 功能块「继续设计 / 重新设计 FSD」：只改写这个功能块（`chunk` 由前端按右击的功能块预填）。
 *  顶层模块走 fsd create --action modify；子模块只能经 fsd decompose 重新进入（对它发 fsd create
 *  会被 ait-core 拒绝）。order = designQueue 给出的建议设计顺序（文件内有 depends_on 时才有）。 */
function fsdModifyForm(f, graph, version, draft, queue) {
  const parent = parentSplitOf(graph, f.id);
  const cmd = parent
    ? `/ait fsd decompose ${parent} ${f.id} --version ${version} --action modify`
    : `/ait fsd create ${f.id} --version ${version} --action modify`;
  return {
    title: draft ? "继续设计 FSD" : "重新设计 FSD",
    description: `${draft ? "基于当前草稿继续设计这个功能块" : "这个功能块受本版本改动波及、尚未重新设计"}：弹框输入要调整的内容 → 装配 ${cmd} → 在当前可见会话里执行；未提及的功能块保持不变。`,
    fields: [
      { key: "chunk", label: "目标功能块", kind: "text", required: true },
      intentField("要调整的设计内容", "例如：补充借阅受理的逾期判断，明确与逾期计算的交接…"),
    ],
    template: `${cmd} "{{chunk}} {{intent}}"`,
    ...(queue ? { order: queue.map((m) => `${m.id}${m.waiting ? "（受波及，待重新设计）" : ""}`) } : {}),
    impact: ["只改写这个功能块，其余内容不变", draft ? "仍在草稿态：需「确认锁定」后才进入 Decompose / 标记设计完成" : "写入后该功能块不再计入「受波及未重设计」"],
  };
}

/** FSD 右键 Decompose：组织架构信息由表单收集，规则在 agent 的 ait-fsd-decompose skill。 */
function decomposeForm(f, graph, version) {
  const splits = analyze(graph).decomposable(f);
  if (!splits.length) return null;
  const taken = new Set((graph.files ?? []).filter((x) => x.layer === "fsd").map((x) => x.id));
  /** 可拆功能块 → 默认子根 id（前端右击某个可拆功能块时优先拆它，子根默认值随之切换） */
  const children = Object.fromEntries(splits.map((s) => [s.id, deriveChildId(s.id, "[FSD]-", taken)]));
  return {
    title: "Decompose（按组织架构拆分）",
    skill: "ait-fsd-decompose",
    description: "拆出子 FSD 前，agent 的 skill 会提示先确认团队 / 小组 / 职责边界，再给出「组织结构 → FSD tree」对照表。",
    fields: [
      { key: "parent", label: "父功能块（本次拆出的功能 split）", kind: "readonly", required: true, defaultValue: splits[0].id },
      { key: "child", label: "子 FSD 根 chunk id", kind: "text", required: true, defaultValue: children[splits[0].id] },
      { key: "intent", label: "组织与拆分意图", kind: "textarea", required: false, placeholder: "例如：由借阅组负责借阅受理与归还核验；逾期计费暂不拆，树深度不超过 2 层…" },
    ],
    children,
    template: `/ait fsd decompose {{parent}} {{child}} --version ${version} "{{intent}}"`,
    impact: ["新建子 FSD 文件并建 decomposes 边", "父模块 TEST 覆盖记录追加 child_tests"],
  };
}

/** TDD 设计目标 → 表单。 */
function designTddForm(t, version) {
  return {
    title: "设计 TDD",
    description: `弹框输入实现设计要点 → 装配 /ait tdd create ${t.rootChunkId} → 在可见对话里执行。`,
    fields: [intentField("实现设计要点", "例如：按功能块拆分单测场景，给出 target_file 与依赖…")],
    template: `/ait tdd create ${t.rootChunkId} --parent ${t.parent} --version ${version} "{{intent}}"`,
    impact: ["新建 TDD 文件并建 details 边"],
  };
}

/** 某个 PRD 文件当前可设计的首个 FSD 目标（与 nextFsd 的差集同源）。 */
function fsdTargetForPrd(graph, f) {
  const a = analyze(graph);
  return designTargets(graph, "fsd").find((t) => t.parent === f.id || a.owner.get(t.reqId)?.id === f.id) ?? null;
}

/**
 * 由真实数据派生 WorkflowState（纯函数，前端只渲染不推进）。
 * @param {{version: string|null, phase: string|null, graph: object, baseIds: Set<string>|null,
 *          marks: {accepted: boolean, done: string[]}, busy: boolean}} input
 *   baseIds = baseline 的文件 id 集合（读不到时为 null：版本侧文件一律视为「新增」）
 */
export function deriveWorkflowState({ version, phase, graph, baseIds, marks, busy }) {
  const a = analyze(graph);
  const merged = phase === "merged";
  // 合并是终态：即使版本已不是活动版本（state 查询不到）也停在 STEP 10
  // ait-specgraph/2：codegen 与版本锁定期间相位都停在 tdd-confirm（core 没有 advancePhase，
  // version confirm 也不改相位）——全部制品有写入回执（chunk.generated）才到「版本锁定」，
  // 终检确认有效（version_confirmed）才到「版本合并」
  const step = merged
    ? 10
    : version
      ? phase === "tdd-confirm"
        ? graph.version_confirmed === true ? 9 : codegenComplete(graph) ? 8 : 7
        : (STEP_OF_PHASE[phase] ?? 0)
      : 0;
  const locked = busy || merged; // G4 单工作流 / G5 已合并只读：写操作禁用
  const done = merged ? [] : marks.done;
  const accepted = merged ? false : marks.accepted;
  const vSideLayer = (layer) => a.files.some((f) => f.layer === layer && a.vSide(f));

  // 阶段内子状态
  let sub = "idle";
  if (step === 1) sub = vSideLayer("prd") ? "draft" : "idle";
  else if (step === 3 && phase === "fsd-creating") sub = vSideLayer("fsd") ? (accepted ? "locked" : "draft") : "idle";
  else if (step === 5) sub = vSideLayer("tdd") ? "draft" : "idle";

  // 合并后所有 chunk 的 origin 归零为 baseline、状态回到 committed（spec 2.3：标识清除）
  const involved = (f) => !merged && a.involved(f);
  const fsdStatus = (f) => {
    if (!involved(f)) return "committed";
    if (a.isSplit(f) && !a.partialSplit(f)) return "split";
    if (accepted && done.includes(f.id)) return "done";
    return !accepted && a.vSide(f) ? "draft" : "pending";
  };
  const origin = (f) => (!involved(f) ? "baseline" : baseIds?.has(f.id) ? "changed" : "new");

  const chunks = {};
  let pending = 0;
  let involvedCount = 0;
  for (const f of a.files) {
    let status;
    if (f.layer === "fsd") {
      status = fsdStatus(f);
      if (status === "pending") pending++;
    } else if (f.layer === "tdd") {
      status = a.vSide(f) && (phase === "fsd-confirm" || phase === "tdd-creating") ? "draft" : "committed";
    } else {
      status = a.vSide(f) && (phase === "empty" || phase === "prd-creating") ? "draft" : "committed";
    }
    const org = origin(f);
    if (org !== "baseline") involvedCount++;
    // 「待设计 TDD」不是独立状态：设计定稿且本版本涉及的 FSD 在实现规划中还没有 TDD
    chunks[f.id] = {
      status,
      origin: org,
      ...(f.layer === "fsd" && step === 5 && a.needsTdd(f) && status !== "draft" ? { needsTdd: true } : {}),
    };
  }

  let actions = [];
  if (merged) actions = ["next-version"];
  else if (step === 1) actions = sub === "draft" ? ["lock-prd", "discard"] : ["create-prd", "open-chat"];
  else if (step === 3) actions = sub === "idle" ? ["gen-fsd"] : sub === "draft" ? ["lock-fsd", "discard"] : ["redesign-fsd", "continue"];
  else if (step === 5) actions = sub === "idle" ? ["design-tdd"] : a.tddTargets.length ? ["design-tdd", "lock-tdd", "discard"] : ["lock-tdd", "discard"];
  else if (step === 7) actions = ["codegen"];
  else if (step === 8) actions = ["version-confirm"];
  else if (step === 9) actions = ["merge"];

  // 右键菜单矩阵（按 chunk 类型与子状态给出；可用性随 G4/G5 一并带出）
  // 第九版本：可执行项带 form（服务端下发的命令表单，前端弹框收集内容后装配 /ait 命令）；
  // 编排型动作（mark-done / redesign-tdd）无 form，仍走 /api/workflow/chunk。
  const why = busy ? "正在执行中，请稍候" : merged ? "版本已合并（仅预览），不可操作" : null;
  const item = (label, desc, act, extra) => ({
    label,
    desc,
    act,
    dis: !!why || !!extra?.dis,
    why: why ?? extra?.why ?? null,
    ...(extra?.form ? { form: extra.form } : {}),
  });
  const note = (text) => ({ note: text });
  const draftNote = "草稿待锁定：请使用阶段的「确认锁定」或「丢弃」";
  const fsdDraftNote = "FSD 草稿待确认：请使用操作栏的「确认锁定」或「丢弃」";
  const menu = {};
  /** FSD 功能块级视图（键 = 功能块 id）：右击功能块时菜单标题上的标签 */
  const splitViews = {};
  /** FSD 文件 → designQueue（右击功能块「继续设计 / 重新设计 FSD」的顺序与阻塞项） */
  const designOrder = {};
  /** FSD 文件 → decomposeQueue（功能块间有 depends_on 时，Decompose 要提示的设计顺序） */
  const decomposeOrder = {};
  for (const f of a.files) {
    const v = chunks[f.id];
    let items;
    if (f.layer === "prd") {
      if (step === 1) {
        items = version
          ? [item("设计 PRD", "弹框输入内容 → 装配 /ait prd create → 在对话里执行", { kind: "chunk", action: "design-prd", chunkId: f.id }, { form: designPrdForm(f, version) })]
          : [note("还没有开发版本：先创建版本")];
      } else if (step === 3) {
        if (sub === "draft") items = [note(fsdDraftNote)];
        else {
          const t = fsdTargetForPrd(graph, f);
          items =
            t && version
              ? [item("设计 FSD", "弹框输入内容 → 装配 /ait fsd create → 在对话里执行", { kind: "step", action: "gen-fsd" }, { form: designFsdForm(t, version) })]
              : [note(involved(f) ? "该需求暂无待设计的 FSD（差集已清空）" : "基线 chunk（本次迭代未涉及），只读")];
        }
      } else if (v.status === "draft") {
        items = [note(draftNote)];
      } else {
        items = [note("需求 chunk：本阶段没有 chunk 级操作")];
      }
    } else if (f.layer === "fsd") {
      if (step === 3 && version) {
        const dq = decomposeQueue(graph, f);
        if (dq) decomposeOrder[f.id] = dq;
      }
      if (v.status === "pending") {
        const features = (f.chunks ?? []).filter((c) => c.kind === "feature" && chunkId(c)?.split(":", 1)[0] === f.id);
        const noSplit = features.length ? "该 FSD 已有 TDD 设计，不能再拆分子 FSD（可标记设计完成）" : "该 FSD 没有可拆分的功能 split";
        const form = sub === "locked" && version ? decomposeForm(f, graph, version) : null;
        items =
          sub === "locked"
            ? [
                item(
                  "Decompose（按组织架构拆分）",
                  "弹框输入组织 / 职责 → 装配 /ait fsd decompose（注入 ait-fsd-decompose skill）",
                  { kind: "chunk", action: "decompose", chunkId: f.id },
                  form ? { form } : { dis: true, why: noSplit },
                ),
                // 只拆了一部分的 /2 模块：其余功能块必须继续拆完，不能定稿
                ...(a.partialSplit(f)
                  ? []
                  : [item("标记设计完成", "该 FSD 设计定稿、不再拆分；TDD 在「实现规划中」设计", { kind: "chunk", action: "mark-done", chunkId: f.id })]),
              ]
            : [note("FSD 设计尚未接受：请先「确认锁定」或「丢弃」")];
      } else if (v.status === "done") {
        if (step === 5) {
          const t = a.tddTargets.find((x) => a.owner.get(x.parent)?.id === f.id) ?? null;
          items =
            v.needsTdd && t && version
              ? [item("设计 TDD", "弹框输入设计要点 → 装配 /ait tdd create → 在对话里执行", { kind: "chunk", action: "design-tdd", chunkId: f.id }, { form: designTddForm(t, version) })]
              : [
                  item(
                    v.needsTdd ? "设计 TDD" : "重新设计 TDD",
                    v.needsTdd ? "为该 FSD 生成实现蓝图（TDD 草稿）" : "重新生成该 FSD 的 TDD 草稿（编排型动作）",
                    { kind: "chunk", action: v.needsTdd ? "design-tdd" : "redesign-tdd", chunkId: f.id },
                  ),
                ];
        } else {
          items = [note(step < 5 ? "设计已完成；TDD 在「实现规划中」（方案锁定之后）设计" : "已完成")];
        }
      } else if (v.status === "split") items = [note(step === 5 ? "已拆分：请在子 FSD 上设计 TDD" : "已拆分：请在子 FSD 上继续 Decompose / 标记设计完成")];
      else if (v.status === "draft") {
        // 方案设计的草稿：允许基于草稿继续设计（G3 原为只给提示）；Decompose / 标记设计完成仍要接受后才有
        const q = step === 3 && version ? designQueue(graph, f) : null;
        if (q) designOrder[f.id] = q;
        items = step === 3 && version
          ? [item("继续设计 FSD", "基于当前草稿，弹框输入要调整的功能块与内容 → 装配 /ait fsd create → 在对话里执行", { kind: "step", action: "design-fsd" }, { form: designFsdDraftForm(f, version, q?.queue) })]
          : [note(draftNote)];
      }
      else items = [note("基线 chunk（本次迭代未涉及），只读")];

      // FSD 的操作是功能块级的（PRD 是文件级）：右击功能块 → menu[功能块 id] 给出它自己的
      // Decompose / 继续设计 / 重新设计；文件级菜单留给右击文件本身（根 chunk、:TEST）
      if (step === 3 && version && involved(f) && ["pending", "draft", "split"].includes(v.status)) {
        const q = designQueue(graph, f);
        if (q) designOrder[f.id] = q;
        const stale = new Set(affectedStale(graph).filter((s) => s.layer === "fsd" && s.file === f.id).map((s) => s.id));
        const form = sub === "locked" ? decomposeForm(f, graph, version) : null;
        const childOf = new Map((graph.edges ?? []).filter((e) => e.type === "decomposes").map((e) => [e.from, e.to]));
        for (const c of f.chunks ?? []) {
          const cid = chunkId(c);
          if (c.kind !== "feature" || cid?.split(":", 1)[0] !== f.id) continue;
          const child = childOf.get(cid);
          const ops = [];
          if (sub === "locked") {
            ops.push(
              item(
                "Decompose（按组织架构拆分）",
                "把这个功能块拆成子 FSD：弹框输入组织 / 职责 → 装配 /ait fsd decompose（注入 ait-fsd-decompose skill）",
                { kind: "chunk", action: "decompose", chunkId: f.id },
                form?.children?.[cid]
                  ? { form }
                  : { dis: true, why: child ? `已拆出子 FSD ${child}：请在该子 FSD 上继续设计` : "这个功能块不能再拆分（所在 FSD 已有 TDD 设计，或没有可拆的功能 split）" },
              ),
            );
          }
          // 草稿态的每个功能块都能继续设计；接受之后只有受波及的功能块需要重新设计
          if (sub === "draft" || stale.has(cid)) {
            ops.push(
              item(
                sub === "draft" ? "继续设计 FSD" : "重新设计 FSD",
                q?.chunks?.[cid]?.length ? "它依赖的功能块还没设计完：点击查看应该先设计谁、按什么顺序" : "只改写这个功能块：弹框输入要调整的内容 → 在可见会话里执行",
                { kind: "step", action: "design-fsd" },
                { form: fsdModifyForm(f, graph, version, sub === "draft", q?.queue) },
              ),
            );
          }
          if (!ops.length) continue;
          menu[cid] = ops;
          splitViews[cid] = { status: v.status, origin: origin(f), ...(child ? { status: "split" } : {}), ...(stale.has(cid) ? { stale: true } : {}) };
        }
      }
    } else {
      const parentSplit = (a.edges ?? []).find((e) => e.type === "details" && e.to === f.id)?.from;
      const parentFsd = a.owner.get(parentSplit);
      items =
        v.status === "draft" && parentFsd
          ? [item("重新设计 TDD", "重新生成该 TDD 草稿", { kind: "chunk", action: "redesign-tdd", chunkId: parentFsd.id })]
          : [note(v.origin === "baseline" ? "基线 chunk（本次迭代未涉及），只读" : "TDD 已锁定")];
    }
    menu[f.id] = items;
  }

  // 第九版本：阶段级表单（操作栏 / 工作流条「创建需求」「设计 FSD」「设计 TDD」的弹框材料）
  const forms = {};
  if (!merged && version) {
    if (step === 1 && sub === "idle") forms["create-prd"] = createPrdForm(graph, version);
    if (step === 3 && sub !== "draft") {
      const t = designTargets(graph, "fsd")[0];
      if (t) forms["gen-fsd"] = designFsdForm(t, version);
    }
    if (step === 5 && a.tddTargets.length) forms["design-tdd"] = designTddForm(a.tddTargets[0], version);
  }

  // plan1 第五版：方案设计的差集门禁与「下一步设计目标」与 layerGate / designStage
  // 同源下发，前端据此禁用「继续往下走」并给出可清差集的 `/ait fsd create`。
  // step 3「方案设计中」跨 prd-confirm 与 fsd-creating 两个相位：进入阶段时
  // （prd-confirm）就要给出可点执行的 ait fsd create，否则「设计 FSD」无目标。
  const fsdStage = !merged && (phase === "prd-confirm" || phase === "fsd-creating");
  const diff = fsdStage ? gateDiff("fsd", graph, marks) : [];
  const gate = {
    uncovered: diff.filter((p) => p.kind === "uncovered").length,
    stale: diff.filter((p) => p.kind === "stale").length,
    pending: diff.filter((p) => p.kind === "pending").length,
    error: diff.length ? gateError("fsd", diff, accepted) : null,
    /** 阻塞项明细 [{id, title, kind}]（提示里点名是哪几条） */
    items: diff.map((p) => ({ id: p.id, title: p.title, kind: p.kind })),
    /** 未申报到 split 级的需求 [{id, title}]：不阻塞，只提示 */
    undeclared: fsdCoverage(graph).undeclared,
  };

  return {
    ok: true,
    version,
    phase,
    step,
    sub,
    merged,
    busy,
    pendingCount: pending,
    missingCount: a.tddTargets.length,
    involvedCount,
    /** 回退上一步的目标阶段（`ait <layer> revert` 只在该层锁定态可用；没有对应命令时为 null） */
    canRevertTo: REVERT_TARGET[phase] ?? null,
    actions,
    chunks,
    menu,
    /** FSD 功能块级视图（键 = 功能块 id），与 menu[功能块 id] 配套 */
    splitViews,
    /** 方案设计阶段：FSD 文件 id → { queue: 建议设计顺序 [{id,title,waiting}], chunks: 功能块 id → 排在它前面
     *  的待重设计提供方 [{id,title}]（非空 = 该功能块此刻不能继续设计，先设计这些） */
    designOrder,
    /** Decompose 依赖提示：FSD 文件 id → { queue: 建议拆解顺序（waiting = 待拆）, chunks: 功能块 id →
     *  尚未拆解的上游提供方, next: 当前应先拆的功能块 }；功能块间没有 depends_on 时不下发 */
    decomposeOrder,
    /** 阶段级命令表单（键 = 阶段动作名，如 gen-fsd / design-tdd）；无对应表单时缺省 */
    forms,
    gate,
    /** 首个待设计目标对应的 `/ait fsd create` 命令材料；差集清空后为 null */
    nextFsd: fsdStage ? nextFsdPlan(graph, version) : null,
  };
}

/** 本版本派生标记的状态文件（`$AIT_WEB_STATE_DIR` 或 ~/.ait-web 下，按版本一条）。 */
function openMarks(file) {
  let all = {};
  if (file) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) all = parsed;
    } catch {
      // 不存在或不可读：从空开始
    }
  }
  const save = () => {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(all));
      fs.renameSync(`${file}.tmp`, file);
    } catch {
      // 状态目录不可写：标记退化为本次进程内有效
    }
  };
  return {
    get(version) {
      const m = all[version];
      return {
        accepted: !!(m && m.accepted),
        done: Array.isArray(m?.done) ? m.done : [],
        ...(typeof m?.createdAt === "string" ? { createdAt: m.createdAt } : {}),
      };
    },
    set(version, marks) {
      all[version] = marks;
      save();
    },
    clear(version) {
      delete all[version];
      save();
    },
  };
}

export function defaultStateFile(projectRoot, env = process.env) {
  if (!projectRoot) return null;
  if (env.AIT_WEB_STATE_DIR) return path.join(env.AIT_WEB_STATE_DIR, "workflow.json");
  const home = env.HOME || env.USERPROFILE;
  if (!home) return null;
  const slug = `${path.basename(projectRoot)}-${crypto.createHash("sha256").update(projectRoot).digest("hex").slice(0, 8)}`;
  return path.join(home, ".ait-web", "workflow", `${slug}.json`);
}

/**
 * @param {{info: (type: string, params?: object) => Promise<object>,
 *           openSession: (task: object|null) => Promise<object>,
 *           deliver: (sid: string, text: string) => Promise<object>,
 *           subscribe: (sid: string) => {events: object[], waitFor: (pred: (e:object)=>boolean, timeoutMs?: number) => Promise<object>, close: () => void},
 *           closeSession: (sid: string) => Promise<void>}} transport
 *        —— 真实实现见 bin/viewer.mjs 的 wiring（包 agent-client 的 call/subscribeEvents）；单测传 mock。
 * @param {{readVersionFiles?: (version: string) => Promise<object|null>, stateFile?: string|null, debug?: {log(kind: string, data?: object): void}}} opts
 *        readVersionFiles：discard 的只读快照；stateFile：派生标记的持久化位置（null = 仅内存）；
 *        debug：调试日志出口（ait-web 不落盘，条目经 agent 写入 debug log）。
 */
export function createWorkflowOrchestrator(transport, { readVersionFiles, stateFile, debug } = {}) {
  const marksStore = openMarks(stateFile ?? null);
  let mode = "manual";
  /** @type {null|{id: string, version: string, status: string, stage: string, startedAt: number, updatedAt: number,
   *                steps: object[], blocked: null|object, error: null|object, stopRequested: boolean,
   *                cmdSession: string|null, current: null|{sessionId: string, target: string}}} */
  let run = null;
  let runSeq = 0;
  let logSeq = 0;
  const log = [];
  let baselineCache = { version: null, ids: null };
  /** 第九版本：前端登记的当前可见会话 id（只存内存、不落盘）；编排器优先向它投递命令。 */
  let visibleSessionId = null;

  const touch = () => {
    if (run) run.updatedAt = Date.now();
  };
  /** 审计行：同时进当前 run 与全局日志（前端按 seq 增量镜像到对话区）。 */
  const step = (stage, action, ok, detail) => {
    const row = { seq: ++logSeq, ts: Date.now(), stage, action, ok, detail: String(detail ?? "").slice(0, 300), auto: mode === "auto" };
    debug?.log("workflow.step", { run: run?.id ?? null, ...row });
    log.push(row);
    if (log.length > LOG_LIMIT) log.splice(0, log.length - LOG_LIMIT);
    if (!run) return;
    run.steps.push(row);
    if (run.steps.length > 200) run.steps.splice(0, run.steps.length - 200);
    touch();
  };
  const newRun = (stage, version) => ({
    id: `run-${Date.now().toString(36)}-${++runSeq}`,
    version,
    status: "running",
    stage,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    steps: [],
    blocked: null,
    error: null,
    stopRequested: false,
    cmdSession: null,
    current: null,
  });
  const fail = (code, message) => {
    if (!run) return;
    run.status = "failed";
    run.error = { code, message };
    step(run.stage, "fail", false, `${code}: ${message}`);
    mode = "manual";
    cleanup();
  };
  const blocked = (code, message, extra = {}) => {
    if (!run) return;
    run.status = "blocked";
    run.blocked = { code, message, ...extra };
    step(run.stage, "blocked", false, `${code}: ${message}`);
    mode = "manual";
    cleanup();
  };
  function cleanup() {
    if (run?.cmdSession) {
      const sid = run.cmdSession;
      run.cmdSession = null;
      transport.closeSession(sid).catch(() => {});
    }
    if (run) run.current = null;
  }

  // ── read helpers ─────────────────────────────────────────────────────────

  /** {version, phase}；读不到时两者为 null（未建版本等场景按空处理）。
   *  合并后 ait-core 没有活动版本，state 查询会报 NO_VERSION——此时用版本列表判定
   *  「已合并」（version = 最新合入版本，phase = merged），否则界面会把合并误读成空白起点。 */
  async function readState() {
    const st = await transport.info("state").catch(() => null);
    const version = typeof st?.version === "string" && st.version && st.version !== "baseline" ? st.version : null;
    const phase = typeof st?.phase === "string" && st.phase ? st.phase : null;
    if (version || phase) return { version, phase };
    const vs = await transport.info("versions").catch(() => null);
    const merged = (Array.isArray(vs?.versions) ? vs.versions : [])
      .filter((v) => v?.status === "merged" || v?.merged === true || !!v?.merged_at)
      .map((v) => v.version)
      .filter((v) => typeof v === "string" && v)
      .sort()
      .at(-1);
    return merged ? { version: merged, phase: "merged" } : { version: null, phase: null };
  }
  async function getPhase() {
    const { phase } = await readState();
    if (!phase) throw new Error("state 无 phase");
    return phase;
  }
  async function getGraph(version) {
    const g = await transport.info("graph", { version });
    if (!g || !Array.isArray(g.files) || !Array.isArray(g.edges)) {
      throw new Error(`graph DTO 形状异常（${JSON.stringify(g).slice(0, 120)}）`);
    }
    return g;
  }
  /** baseline 的文件 id（origin=变更/新增的判定依据）；按开发版本缓存，merge 后失效。 */
  async function baselineIds(version) {
    if (!version) return null;
    if (baselineCache.version === version && baselineCache.ids) return baselineCache.ids;
    const g = await transport.info("graph", { version: "baseline" }).catch(() => null);
    const ids = Array.isArray(g?.files) ? new Set(g.files.map((f) => f.id)) : null;
    if (ids) baselineCache = { version, ids };
    return ids;
  }

  /** 派生标记只对「当前这份版本工作区」有意义：同号版本经 CLI 重建 / 项目重新 init 后，上一轮的
   *  「已接受 / 已定稿」必须作废，否则新草稿一落盘就被判成已锁定、门禁却又报未处理。
   *  判据两条：① 版本的 created_at 与记录时不同（版本实例换了）；② 版本图里已没有任何 FSD。 */
  async function liveMarks(version, graph, graphOk = true) {
    const marks = marksStore.get(version);
    if (!marks.accepted && !marks.done.length) return marks;
    const fresh = { accepted: false, done: [] };
    const reset = () => {
      marksStore.set(version, fresh);
      return fresh;
    };
    // 图没读出来时不能把「空图」当成「没有 FSD」，只靠 created_at 判断
    const noFsd = graphOk && !(graph?.files ?? []).some((f) => f.layer === "fsd");
    if (noFsd) return reset();
    const vs = await transport.info("versions").catch(() => null);
    const createdAt = (Array.isArray(vs?.versions) ? vs.versions : []).find((v) => v?.version === version)?.created_at ?? null;
    // 读不到 created_at 就无法判定；旧格式（没有 createdAt）的记录绑定到当前版本实例
    if (!createdAt) return marks;
    if (marks.createdAt && marks.createdAt !== createdAt) return reset();
    if (!marks.createdAt) marksStore.set(version, { ...marks, createdAt });
    return marks;
  }

  /** 当前 WorkflowState（每次都从真实 state / graph 重新推导；图不可读时给空图而不是假数据）。 */
  async function derive() {
    let st;
    try {
      st = await readState();
    } catch (err) {
      return { ok: false, code: "STATE_UNAVAILABLE", error: err.message, version: null, phase: null, step: 0, sub: "idle", merged: false, busy: false,
        pendingCount: 0, missingCount: 0, involvedCount: 0, canRevertTo: null, actions: [], chunks: {}, menu: {}, forms: {},
        gate: { uncovered: 0, stale: 0, pending: 0, error: null, items: [], undeclared: [] }, nextFsd: null };
    }
    let graphOk = true;
    const graph = await getGraph(st.version).catch(() => {
      graphOk = false;
      return { files: [], edges: [] };
    });
    const baseIds = await baselineIds(st.version);
    const marks = st.version ? await liveMarks(st.version, graph, graphOk) : { accepted: false, done: [] };
    return deriveWorkflowState({ ...st, graph, baseIds, marks, busy: run?.status === "running" });
  }
  const withState = async (r) => ({ ...r, state: await derive() });

  // ── ask 模板 ──────────────────────────────────────────────────────────────

  function buildTddAsk(t, sg2 = false) {
    return [
      `为 FSD 叶子功能块 ${t.reqId}（${t.reqTitle}）设计实现蓝图，新建 TDD ${t.rootChunkId}：`,
      ...(sg2
        ? [
            "- 根 chunk 写技术栈、文件职责（反向要求必填）、核心实现逻辑与单元测试要求；",
            "- 文件带恰 1 个 :TEST（单测块）；",
            "- 目标文件不写进正文：在 ait-decisions 的 graph.artifacts.set 为根 chunk 与 :TEST 各绑定一个不同的 target_file，并提交 :TEST 的 unit 覆盖记录；",
            "- 新增 TDD 会改变所属模块的覆盖：按「本次必须更新的上层 TEST」把该模块 TEST 现行的覆盖记录重提交到 graph.tests.set（unit_targets 加上本次的单测块）。",
          ]
        : [
            "- 根 chunk 正文里放一个 yaml 代码块 target_file: <项目内相对路径>（每份 TDD 唯一映射一个生成目标文件）；",
          ]),
      "- 技术栈/内部函数/算法/单测要求写清楚；反向要求（本文件不负责什么）必填。",
    ].join("\n");
  }

  /** 用户主动「重新设计 TDD」：没有上游波及来源，要求沿用既有 target_file。 */
  function buildRedesignTddAsk(t, graph) {
    const sg2 = graph.graph_schema === "ait-specgraph/2";
    const target = (graph.files ?? []).find((f) => f.id === t.rootChunkId)?.target;
    return [
      `重新设计 TDD ${t.rootChunkId}（对应 FSD 叶子 split ${t.reqId}）的实现蓝图：`,
      sg2 ? `- ${SG2_ASK}` : `- 根 chunk 正文里放 yaml 代码块 target_file: ${target ?? "<项目内相对路径>"}；`,
      "- 只输出根 chunk（逐字带现有正文）+ 本次变化的 split，不要整份复制既有内容。",
    ].join("\n");
  }

  function buildDecomposeAsk(parent, parentTitle, childId, intent, graph2 = false) {
    return [
      `为 FSD split ${parent}（${parentTitle}）向下拆分出子 FSD，新建文件 ${childId}：`,
      "- 结构：root（功能域职责边界 + 分解视图）+ N 个功能 split（功能描述 + 能力契约 provide-only）+ 恰 1 个 :TEST（文件级集成验收）；",
      graph2 ? `- ${SG2_ASK}` : "- 依赖申报：只有确实依赖同文件其它 split 时才写 depends_on: [...]，否则不写；",
      graph2 ? undefined : "- 根 chunk 带自身正文，其余只放本次新增的 split。",
      intent?.trim() ? `- 拆分意图：${intent.trim()}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  // ── 命令执行（含 confirm-token 续投）─────────────────────────────────────

  async function ensureCmdSession() {
    if (run.cmdSession) return run.cmdSession;
    const body = await transport.openSession(null);
    if (!body?.ok || !body.sessionId) throw new Error(`openSession 失败：${body?.error ?? "无 sessionId"}`);
    run.cmdSession = body.sessionId;
    return body.sessionId;
  }

  /**
   * 在命令会话里执行一条 /ait 命令；dangerous 命令自动完成
   * confirm_required → --confirm-token 原样重发的往返。
   * 第九版本：优先投递当前可见会话（前端登记的 sessionId），让过程与结果经 SSE
   * 显示在右侧对话；可见会话不可投递时回退隐藏命令会话（命令行 / 页面未打开）。
   * @returns {Promise<{ok: boolean, code?: string, error?: string, data?: object, phase?: string}>}
   */
  async function runCommand(text, { timeoutMs = STEP_TIMEOUT_MS } = {}) {
    /** 在单个会话里跑一条命令；返回 {gone:true} 表示该会话已不可投递。 */
    const attempt = async (sid) => {
      const sub = transport.subscribe(sid);
      try {
        try {
          await sub.ready; // 订阅就绪后再投递，避免事件早于订阅丢失
        } catch (err) {
          return { gone: true, error: String(err?.message ?? err) };
        }
        const cmd = firstWords(text);
        const r1 = await transport.deliver(sid, text);
        if (r1?.ok === false) {
          if (SESSION_GONE_CODES.has(r1.code)) return { gone: true, code: r1.code, error: r1.error };
          return { ok: false, code: r1.code, error: r1.error };
        }
        const first = await sub.waitFor(
          (e) => (e.type === "confirm_required" && e.command === cmd) || (e.type === "command_result" && e.command === cmd),
          timeoutMs,
        );
        if (first.type === "command_result") {
          return { ok: !!first.ok, code: first.code, error: first.error, data: first.data, phase: first.phase, issues: first.issues };
        }
        // confirm_required → 续投：同一命令原文 + 一次性 token（token 只在本函数内存存活）
        const r2 = await transport.deliver(sid, `${text} --confirm-token ${first.confirmToken}`);
        if (r2?.ok === false) {
          if (SESSION_GONE_CODES.has(r2.code)) return { gone: true, code: r2.code, error: r2.error };
          return { ok: false, code: r2.code, error: r2.error };
        }
        const res = await sub.waitFor((e) => e.type === "command_result" && e.command === cmd, timeoutMs);
        return { ok: !!res.ok, code: res.code, error: res.error, data: res.data, phase: res.phase, issues: res.issues };
      } finally {
        sub.close();
      }
    };
    if (visibleSessionId) {
      const r = await attempt(visibleSessionId);
      if (!r.gone) return r;
      visibleSessionId = null; // 可见会话已失效：忘掉它并回退隐藏命令会话
    }
    const sid = await ensureCmdSession();
    const r = await attempt(sid);
    return r.gone ? { ok: false, code: r.code ?? "SESSION_GONE", error: r.error ?? "命令会话不可用" } : r;
  }

  /** 命令名口径与 agent 的 confirm_required.command 一致：单字命令（write/commit…）
   *  取首词，其余（version confirm / fsd confirm / codegen prepare…）取前两词。 */
  const ONE_WORD_COMMANDS = new Set(["init", "commit", "write", "resume", "abort", "state", "search", "deps"]);
  const firstWords = (text) => {
    const t = text.replace(/^\/ait\s+/, "").split(/\s+--confirm-token/)[0].trim();
    const words = t.split(/\s+/);
    return ONE_WORD_COMMANDS.has(words[0]) ? words[0] : words.slice(0, 2).join(" ");
  };

  // ── 讨论执行（draft 直写 → draft_written）───────────────────────────────

  /** 讨论任务 → 在可见会话里等价的 `/ait <layer> create|decompose …` 命令（与手输同源）。 */
  function discussionCommand(task, ask) {
    const decompose = task.layer === "fsd" && !!task.parent;
    const parts = decompose
      ? ["/ait", "fsd", "decompose", task.parent, task.rootChunkId]
      : ["/ait", task.layer, "create", task.rootChunkId, ...(task.parent ? ["--parent", task.parent] : [])];
    if (task.version) parts.push("--version", task.version);
    if (task.action) parts.push("--action", task.action);
    parts.push(`"${String(ask).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`);
    return parts.join(" ");
  }

  /** 在可见会话里跑一轮讨论：投递等价 /ait 命令，等 draft_written；失败不回退（避免重复讨论）。 */
  async function discussInVisible(task, ask) {
    const sid = visibleSessionId;
    const text = discussionCommand(task, ask);
    const sub = transport.subscribe(sid);
    try {
      try {
        await sub.ready;
      } catch (err) {
        return { unavailable: true, error: String(err?.message ?? err) };
      }
      run.current = { sessionId: sid, target: task.rootChunkId };
      const deliver = await transport.deliver(sid, text);
      if (deliver?.ok === false) {
        if (SESSION_GONE_CODES.has(deliver.code)) return { unavailable: true, code: deliver.code, error: deliver.error };
        return { ok: false, code: deliver.code, error: deliver.error };
      }
      const ev = await sub.waitFor(
        (e) => e.type === "draft_written" || e.type === "error" || (e.type === "command_result" && e.ok === false) || (e.type === "done" && e.aborted),
        STEP_TIMEOUT_MS,
      );
      if (ev.type === "draft_written") return { ok: true, data: ev.data, target: ev.target };
      if (ev.type === "done") return { ok: false, code: "ABORTED", error: "讨论轮已中止", stopped: true };
      if (ev.type === "command_result") return { ok: false, code: ev.code, error: ev.error };
      return { ok: false, code: ev.code ?? "DRAFT_FAILED", error: ev.message ?? "讨论轮错误" };
    } catch (err) {
      // waitFor 超时等：不回落隐藏会话（避免同一次讨论在另一端重跑）
      return { ok: false, code: err?.code ?? "DISCUSS_WAIT_FAILED", error: String(err?.message ?? err) };
    } finally {
      run.current = null;
      sub.close();
    }
  }

  /** 打开一个讨论会话并投递第一轮 ask，等 draft_written（或错误/中止）。
   *  第九版本：优先在可见会话里投递等价 /ait 命令（过程与结果显示在右侧对话），
   *  可见会话不可用时回退隐藏任务会话（命令行 / 页面未打开）。
   *  失败由调用方计数重试（背景漂移等下一轮自然重取）。 */
  async function discussOnce(task, ask) {
    if (visibleSessionId) {
      const r = await discussInVisible(task, ask);
      if (!r.unavailable) return r;
      visibleSessionId = null;
    }
    return discussHidden(task, ask);
  }

  async function discussHidden(task, ask) {
    // AAP 契约：POST /sessions body = {task: {type: "discussion", layer, rootChunkId, …}}
    const open = await transport.openSession({
      task: { type: "discussion", layer: task.layer, rootChunkId: task.rootChunkId, version: task.version, action: task.action, ...(task.parent ? { parent: task.parent } : {}) },
    });
    if (!open?.ok || !open.sessionId) return { ok: false, code: open?.code ?? "OPEN_FAILED", error: open?.error ?? "无 sessionId" };
    const sid = open.sessionId;
    run.current = { sessionId: sid, target: task.rootChunkId };
    const sub = transport.subscribe(sid);
    try {
      await sub.ready;
      const deliver = await transport.deliver(sid, ask);
      if (deliver?.ok === false) return { ok: false, code: deliver.code, error: deliver.error };
      const ev = await sub.waitFor(
        (e) => e.type === "draft_written" || e.type === "error" || (e.type === "command_result" && e.ok === false) || (e.type === "done" && e.aborted),
        STEP_TIMEOUT_MS,
      );
      if (ev.type === "draft_written") return { ok: true, data: ev.data, target: ev.target };
      if (ev.type === "done") return { ok: false, code: "ABORTED", error: "讨论轮已中止", stopped: true };
      if (ev.type === "command_result") return { ok: false, code: ev.code, error: ev.error };
      return { ok: false, code: ev.code ?? "DRAFT_FAILED", error: ev.message ?? "讨论轮错误" };
    } finally {
      run.current = null;
      sub.close();
      transport.closeSession(sid).catch(() => {});
    }
  }

  /** ait-specgraph/2（spec-evolution/1 项目）：图 DTO 由 agent 带 graph_schema。 */
  async function isSpecgraph2() {
    const g = await getGraph(run?.version).catch(() => null);
    return g?.graph_schema === "ait-specgraph/2";
  }

  /** 阶段末门禁：`ait version confirm`（纯校验、可重复、零落盘）。
   *  仅旧图项目：ait-specgraph/2 的 version confirm 是真实终检（会跑验收、冻结确认计划），
   *  只在版本锁定一步调用。 */
  async function checkpoint() {
    const res = await runCommand(`/ait version confirm ${run.version}`);
    step(run.stage, "checkpoint(version confirm)", !!res.ok, res.ok ? "门禁通过" : `${res.code}: ${res.error}`);
    return res;
  }

  // ── 差集门禁（路由层 confirmGate 与阶段动作共用）─────────────────────────

  /** `/ait <layer> confirm` 命令形状（允许尾随 --version / --confirm-token 等）。 */
  const CONFIRM_CMD_RE = /^\s*\/ait\s+(prd|fsd|tdd)\s+confirm(?=[\s"']|$)/;
  const VERSION_ARG_RE = /(?:^|\s)--version\s+(\S+)/;

  /** 层 confirm 的差集硬门禁：
   *   - prd：changed 需求的深层 split 未重设计（stale）；
   *   - fsd（G2）：方案设计已接受后仍有「未处理」的 FSD，或 PRD 需求条目没有 FSD；
   *   - tdd（G7）：FSD 叶 split 没有 TDD，或存量 TDD 受波及未重设计。
   *  只拦「差集未清空就锁层」，其余交 agent 相位机给出权威错误。 */
  async function layerGate(layer) {
    const st = await readState();
    if (!st.version) return { ok: true, matched: true, passthrough: "state-unavailable" }; // fail-open：agent 相位机兜底
    if (st.phase !== `${layer}-creating`) return { ok: true, matched: true, passthrough: `phase-${st.phase ?? "unknown"}` };
    let graph;
    try {
      graph = await getGraph(st.version);
    } catch {
      return { ok: true, matched: true, passthrough: "graph-unavailable" };
    }
    const marks = await liveMarks(st.version, graph);
    const pending = gateDiff(layer, graph, marks);
    if (!pending.length) return { ok: true, matched: true, layer, phase: st.phase };
    return {
      ok: false,
      matched: true,
      code: "WORKFLOW_GATE_BLOCKED",
      layer,
      error: gateError(layer, pending, marks.accepted),
      pending,
    };
  }

  /** messages POST 路径上的硬门禁（router 调用）：只拦「差集未清空就锁层」，
   *  其余一律放行交 agent 相位机给出权威错误（非本层命令 / 命令版本≠活动版本 /
   *  phase 不在本层 `<layer>-creating`）。门禁异常时放行（fail-open）。 */
  async function confirmGateImpl({ text } = {}) {
    const m = CONFIRM_CMD_RE.exec(String(text ?? ""));
    if (!m) return { ok: true, matched: false };
    const st = await readState();
    if (!st.version) return { ok: true, matched: true, passthrough: "state-unavailable" }; // fail-open：agent 相位机兜底
    const cmdVersion = VERSION_ARG_RE.exec(String(text ?? ""))?.[1] ?? st.version;
    if (!cmdVersion || cmdVersion !== st.version) return { ok: true, matched: true, passthrough: "other-version" };
    return layerGate(m[1]);
  }

  // ── 阶段动作 ─────────────────────────────────────────────────────────────

  /**
   * ait-specgraph/2 的迭代版本：存量 TDD 文件要在本版本重新确认（一次 analyze/apply，空差异
   * 即可），`tdd confirm` 才放行。空差异提交不改变版本状态、pending 也不列它——core 只在
   * tdd confirm 的拒绝原因（GENERATION_INVALID）里点名是哪些文件，所以这里闭环处理：
   * 试锁定 → 对被点名的 TDD 文件各做一轮重新确认讨论 → 再试，有轮次上限。
   */
  async function lockTddLayer() {
    const gate = await layerGate("tdd");
    if (!gate.ok) return { ...gate, code: gate.code ?? "WORKFLOW_GATE_BLOCKED", error: gate.error ?? "差集未清空" };
    for (let round = 0; round < MAX_REACCEPT_ROUNDS; round++) {
      const res = await runCommand(`/ait tdd confirm --version ${run.version}`);
      if (res.ok) {
        step("tdd-confirm", "tdd confirm", true, "实现层锁定");
        return { ok: true };
      }
      const named = (res.issues ?? []).filter((i) => i?.code === "GENERATION_INVALID" && typeof i.chunk_id === "string").map((i) => i.chunk_id.split(":", 1)[0]);
      const graph = await getGraph(run.version);
      const files = [...new Set(named)].filter((id) => graph.files.some((f) => f.id === id && f.layer === "tdd"));
      if (!files.length) {
        // core 的逐条原因写进执行记录，用户能直接看到卡在哪
        step("tdd-confirm", "tdd confirm", false, `${res.code}: ${res.error}${(res.issues ?? []).slice(0, 8).map((i) => `\n- ${i.code}: ${i.message}${i.chunk_id ? ` [${i.chunk_id}]` : ""}`).join("")}`);
        return { ok: false, code: res.code ?? "TDD_CONFIRM_FAILED", error: res.error ?? "tdd confirm 失败" };
      }
      for (const file of files) {
        if (run.stopRequested) return { ok: false, stopped: true };
        const parent = graph.edges.find((e) => e.type === "details" && e.to === file)?.from ?? null;
        step(run.stage, `re-accept ${file}`, true, "存量 TDD 在本版本重新确认");
        const r = await discussOnce({ layer: "tdd", rootChunkId: file, action: "modify", parent, version: run.version }, buildReacceptTddAsk(file, parent));
        if (!r.ok) {
          if (r.stopped) return { ok: false, stopped: true };
          if (r.code === "ADAPTER_UNAVAILABLE") blocked(r.code, "LLM 适配器不可用，命令仍可执行");
          step(run.stage, `re-accept ${file}`, false, `${r.code}: ${r.error}`);
          return { ok: false, code: r.code ?? "DRAFT_FAILED", error: r.error };
        }
      }
    }
    return { ok: false, code: "TDD_CONFIRM_FAILED", error: `存量 TDD 重新确认 ${MAX_REACCEPT_ROUNDS} 轮后 tdd confirm 仍未通过` };
  }

  /** 层锁定：差集门禁 → `<layer> confirm`（token 续投）→ checkpoint。 */
  async function lockLayer(layer) {
    if (layer === "tdd" && await isSpecgraph2()) return lockTddLayer();
    const gate = await layerGate(layer);
    if (!gate.ok) return { ...gate, code: gate.code ?? "WORKFLOW_GATE_BLOCKED", error: gate.error ?? "差集未清空" };
    // 右键 Decompose 表单（及手输）的 fsd decompose 在对话里执行，不经过编排器的 decompose 动作：
    // 锁定方案层前统一补做父模块的重新确认——方案层一关就只能整层回退了
    if (layer === "fsd" && await isSpecgraph2()) {
      const owed = decomposedParents(await getGraph(run.version));
      if (owed.length) {
        const r = await reacceptParents(owed);
        if (!r.ok) return r;
      }
    }
    const res = await runCommand(`/ait ${layer} confirm --version ${run.version}`);
    step(`${layer}-confirm`, `${layer} confirm`, !!res.ok, res.ok ? `${LAYER_LABEL[layer]}层锁定` : `${res.code}: ${res.error}`);
    if (!res.ok) return { ok: false, code: res.code ?? `${layer.toUpperCase()}_CONFIRM_FAILED`, error: res.error ?? `${layer} confirm 失败` };
    if (await isSpecgraph2()) return { ok: true };
    const cp = await checkpoint();
    return cp.ok ? { ok: true } : { ok: false, code: cp.code ?? "CHECKPOINT_FAILED", error: `阶段后门禁未通过：${cp.error ?? ""}` };
  }

  /** 一层设计：逐个 uncovered / stale 目标开讨论会话，直到差集清空。
   *  only = 只设计该 FSD 文件的 TDD 目标（右击单个 FSD）。 */
  async function designStage(layer, only = null) {
    let made = 0;
    for (let round = 0; round < MAX_DESIGN_ROUNDS; round++) {
      if (run.stopRequested) return { ok: false, stopped: true };
      const graph = await getGraph(run.version);
      let targets = designTargets(graph, layer);
      if (only) {
        const a = analyze(graph);
        targets = targets.filter((t) => a.owner.get(t.parent)?.id === only);
      }
      if (!targets.length) {
        if (!only) step(run.stage, `uncovered+stale(${layer})`, true, "差集已清空");
        return { ok: true, made };
      }
      const t = targets[0];
      // 发令安检（fail-late 防御）：非法结构立即停并给修复提示
      const verdict = lintCreateTask(t, graph);
      if (!verdict.ok) {
        blocked(verdict.code, `${verdict.error}${verdict.hint ? `；${verdict.hint}` : ""}`);
        return { ok: false, code: verdict.code, error: verdict.error };
      }
      const ask = t.stale
        ? buildStaleAsk(t, graph)
        : layer === "fsd"
          ? buildFsdAsk(t, graph.graph_schema === "ait-specgraph/2", changedRequirements(graph, t.reqId), isDecomposed(graph, t.rootChunkId))
          : buildTddAsk(t, graph.graph_schema === "ait-specgraph/2");
      step(run.stage, `discuss ${t.rootChunkId}`, true, `${t.stale ? "重设计" : "设计"} ${t.reqId}（剩余 ${targets.length}）`);
      const r = await discussOnce({ ...t, version: run.version }, ask);
      if (!r.ok) {
        if (r.stopped) return { ok: false, stopped: true };
        if (r.code === "ADAPTER_UNAVAILABLE") {
          blocked(r.code, "LLM 适配器不可用：自动链降级为手动，命令仍可执行");
          return { ok: false, code: r.code, error: r.error };
        }
        // 校验失败/背景漂移：agent 侧已有回灌重试；此处计入轮次上限后重试
        step(run.stage, `draft ${t.rootChunkId}`, false, `${r.code}: ${r.error}`);
        continue;
      }
      made++;
      step(run.stage, `draft_written ${t.rootChunkId}`, true, `写入 ${r.data?.file ?? r.target}`);
    }
    blocked("MAX_DESIGN_ROUNDS", `${layer} 设计超过 ${MAX_DESIGN_ROUNDS} 轮未收敛（差集未清空），转手动`);
    return { ok: false, code: "MAX_DESIGN_ROUNDS", error: "设计未收敛" };
  }

  /** 父模块在方案层重新确认（完整空差异）：设计无需再改，只刷新已接受的分析。
   *  modules = decomposedParents() 的条目，须自顶向下传入。 */
  async function reacceptParents(modules) {
    for (const m of modules) {
      if (run.stopRequested) return { ok: false, stopped: true };
      step(run.stage, `re-accept ${m.id}`, true, "父模块在方案层重新确认（完整空差异）");
      const r = await discussOnce({ layer: "fsd", rootChunkId: m.id, action: "modify", version: run.version, ...(m.parent ? { parent: m.parent } : {}) }, buildReacceptFsdAsk(m.id, m.children));
      if (!r.ok) {
        if (r.stopped) return { ok: false, stopped: true };
        if (r.code === "ADAPTER_UNAVAILABLE") blocked(r.code, "LLM 适配器不可用，命令仍可执行");
        return { ok: false, code: r.code ?? "REACCEPT_FAILED", error: r.error };
      }
    }
    return { ok: true };
  }

  /** 子 FSD 拆出后对父模块的重新确认提问：设计无需再改时提交完整空差异。 */
  function buildReacceptFsdAsk(module, count) {
    return [
      `${count} 个子 FSD 已从 ${module} 拆出，本模块的设计随之更新。重新确认它：`,
      "- 逐条核对分解视图与各子模块的承接；模块本身的设计无需再改；",
      "- 提交「完整空差异」：不输出 ait-chunk 围栏，只给 ait-decisions，其中 decisions 为空数组、graph 各数组均为空。",
    ].join("\n");
  }

  /** 存量 TDD 在新版本里的重新确认提问：逐条核对上游变化，无需调整就原样带回（空差异提交）。 */
  function buildReacceptTddAsk(file, parent) {
    return [
      `在新版本里重新确认 TDD ${file}（对应 FSD 功能块 ${parent ?? "-"}）的实现蓝图：`,
      "- 逐条核对本版本上游（PRD 增量、所属模块的接口与测试覆盖）的变化；",
      `- 实现无需调整时原样带回现有 chunk（系统按空差异提交）；需要调整时只输出变化的 chunk。${SG2_ASK}`,
    ].join("\n");
  }

  /** 用户主动重做某 FSD 的 TDD：对 details 边连到的每份 TDD 开一轮 modify 讨论。 */
  async function redesignTdd(fsdId) {
    const graph = await getGraph(run.version);
    const f = (graph.files ?? []).find((x) => x.id === fsdId && x.layer === "fsd");
    if (!f) return { ok: false, code: "TARGET_NOT_FOUND", error: `FSD ${fsdId} 不在当前图中` };
    const splits = new Set((f.chunks ?? []).map(chunkId));
    const seen = new Set();
    const targets = [];
    for (const e of graph.edges ?? []) {
      if (e.type !== "details" || !splits.has(e.from) || seen.has(e.to)) continue;
      seen.add(e.to);
      targets.push({ layer: "tdd", rootChunkId: e.to, action: "modify", parent: e.from, reqId: e.from, reqTitle: "" });
    }
    if (!targets.length) return { ok: false, code: "NO_TDD", error: "该 FSD 还没有 TDD：请先「设计 TDD」" };
    for (const t of targets) {
      if (run.stopRequested) return { ok: false, stopped: true };
      const verdict = lintCreateTask(t, graph);
      if (!verdict.ok) {
        blocked(verdict.code, `${verdict.error}${verdict.hint ? `；${verdict.hint}` : ""}`);
        return { ok: false, code: verdict.code, error: verdict.error };
      }
      step(run.stage, `redesign ${t.rootChunkId}`, true, `重做 ${t.reqId} 的实现蓝图`);
      const r = await discussOnce({ ...t, version: run.version }, buildRedesignTddAsk(t, graph));
      if (!r.ok) {
        if (r.stopped) return { ok: false, stopped: true };
        if (r.code === "ADAPTER_UNAVAILABLE") {
          blocked(r.code, "LLM 适配器不可用：自动链降级为手动，命令仍可执行");
          return { ok: false, code: r.code, error: r.error };
        }
        return { ok: false, code: r.code ?? "DRAFT_FAILED", error: r.error };
      }
      step(run.stage, `draft_written ${t.rootChunkId}`, true, `写入 ${r.data?.file ?? r.target}`);
    }
    return { ok: true, made: targets.length };
  }

  /** Decompose：从 FSD 的功能 split 拆出子 FSD（decomposes 边随写入原子出生）。
   *  ait-specgraph/2 要求模块内的功能块「统一分解为子 FSD 或统一细化为 TDD」——只拆
   *  一部分会让其余功能块变成待分解的非叶子，FSD 锁不住。所以 /2 上一次拆完该模块的
   *  全部可拆功能块；`parent`（只拆一个）仅旧图支持。
   *  每次拆分里，模型都要把新子模块的 :TEST 追加进父模块 TEST 覆盖记录的 child_tests
   *  （不追加会被 TEST_COVERAGE_INVALID 拒绝；拆完之后父记录已经是完整的，不需要再回填）。 */
  async function decompose({ chunkId, parent, childId, intent } = {}) {
    const graph = await getGraph(run.version);
    const f = (graph.files ?? []).find((x) => x.id === chunkId && x.layer === "fsd");
    if (!f) return { ok: false, code: "TARGET_NOT_FOUND", error: `FSD ${chunkId} 不在当前图中` };
    // 功能块之间有依赖：不自动按队列拆完全部可拆 split，也不允许跳过未拆的提供方；
    // 提示「应该先设计什么」，由用户按顺序逐个右击功能块执行 Decompose。
    const order = decomposeQueue(graph, f);
    if (order) {
      const ahead = parent ? order.chunks[parent] ?? [] : [];
      if (!parent || ahead.length) {
        const error = !parent
          ? `${f.id} 的功能块之间存在 depends_on 依赖：不自动按队列拆分，请按提示顺序逐个右击功能块执行 Decompose${order.next ? `（当前应先设计 ${order.next}）` : ""}`
          : `${parent} 依赖尚未拆解的 ${ahead.map((a) => a.id).join("、")}，请先按顺序拆解这些提供方`;
        const hint = { order: order.queue, next: order.next, ahead, fid: f.id, parent: parent ?? null };
        blocked("DECOMPOSE_ORDER_REQUIRED", error, hint);
        return { ok: false, code: "DECOMPOSE_ORDER_REQUIRED", error, ...hint };
      }
    }
    const features = analyze(graph).decomposable(f);
    const sg2 = graph.graph_schema === "ait-specgraph/2";
    const splits = sg2 ? (parent ? features.filter((x) => x.id === parent) : features) : [features.find((x) => x.id === parent) ?? features[0]];
    if (!splits.length || !splits[0]) return { ok: false, code: "NO_SPLIT", error: "该 FSD 没有可拆分的功能 split（已有 TDD 设计的 FSD 文档不能再分解）" };
    const fsdRoots = new Set((graph.files ?? []).filter((x) => x.layer === "fsd").map((x) => x.id));
    let child = null;
    for (const split of splits) {
      if (run.stopRequested) return { ok: false, stopped: true };
      child = sg2 ? deriveChildId(split.id, "[FSD]-", fsdRoots) : childId || deriveChildId(split.id, "[FSD]-", fsdRoots);
      const verdict = lintDecompose(split.id, child, graph);
      if (!verdict.ok) {
        blocked(verdict.code, `${verdict.error}${verdict.hint ? `；${verdict.hint}` : ""}`);
        return { ok: false, code: verdict.code, error: verdict.error };
      }
      fsdRoots.add(child);
      const title = (f.chunks ?? []).find((c) => c.id === split.id)?.title ?? "";
      step(run.stage, `decompose ${split.id} → ${child}`, true, "拆出子 FSD");
      const r = await discussOnce({ layer: "fsd", rootChunkId: child, action: "add", parent: split.id, version: run.version }, buildDecomposeAsk(split.id, title, child, intent, sg2));
      if (!r.ok) {
        if (r.stopped) return { ok: false, stopped: true };
        if (r.code === "ADAPTER_UNAVAILABLE") blocked(r.code, "LLM 适配器不可用，命令仍可执行");
        return { ok: false, code: r.code ?? "DECOMPOSE_FAILED", error: r.error };
      }
    }
    if (sg2) {
      // 拆分改变了父模块的设计（覆盖记录随之变化）：父模块要在方案层还开着时重新确认一次
      // （完整空差异提交），否则之后 tdd confirm 会报它「lacks accepted analysis」
      const parent = (graph.edges ?? []).find((e) => e.type === "decomposes" && e.to === chunkId)?.from ?? null;
      const r = await reacceptParents([{ id: chunkId, parent, children: splits.length }]);
      if (!r.ok) return r;
    }
    return { ok: true, child };
  }

  // ── discard 重放原语（第三版第 5 条「不确认 → revert 删除」）────────────
  //
  // ① 备份 versions/<v>/ 全部文件（只读快照）② /ait version revert <v>（整版物理删除）
  // ③ /ait version create <v>（同号重建）④ 按层序重放已确认层（/ait write … --parent 恢复边）
  // ⑤ 恢复层锁定 ⑥ checkpoint。版本工作区含 split 命名文件（CLI 直建）时 /ait write 无法重放 → 前置拒绝。

  /** 命令文本里的 content 引号转义（agent 分词器：\" 与 \\）。 */
  const quoteContent = (md) => `"${String(md).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

  function parentMapFromGraph(graph, versionFiles) {
    const map = new Map();
    const fileIds = new Set(versionFiles.map((f) => f.stem));
    for (const e of graph.edges ?? []) {
      if ((e.type === "decomposes" || e.type === "details") && fileIds.has(e.to)) map.set(e.to, e.from);
    }
    return map;
  }

  async function discard(version, confirmedLayers, expectedPhase) {
    if (await isSpecgraph2()) {
      return { ok: false, code: "DISCARD_UNSUPPORTED", error: "ait-specgraph/2 项目的版本工作区带图绑定（制品 / 测试覆盖 / 接口评审），无法用 /ait write 重放恢复：请用「回退」重开对应层后修改，或 `/ait version revert` 整版退出" };
    }
    if (!readVersionFiles) return { ok: false, code: "NO_SNAPSHOT", error: "本部署未配置版本工作区读取（丢弃不可用）" };
    // ① 备份版本工作区（只读快照；split 命名文件不可重放 → 前置拒绝）
    const snapshot = await readVersionFiles(version);
    if (!snapshot) return { ok: false, code: "NO_SNAPSHOT", error: "无法读取版本工作区文件" };
    const layers = ["prd", "fsd", "tdd"];
    for (const layer of layers) {
      for (const f of snapshot[layer] ?? []) {
        if (f.stem.includes(":")) {
          return { ok: false, code: "DISCARD_UNSUPPORTED", error: `版本工作区含 split 命名文件 ${layer}/${f.stem}.md（CLI 直建），/ait write 无法重放` };
        }
      }
    }
    const graph = await getGraph(version).catch(() => null);
    const parentMap = graph ? parentMapFromGraph(graph, layers.flatMap((l) => snapshot[l] ?? [])) : new Map();
    baselineCache = { version: null, ids: null };
    const baselineIdsNow = await baselineIds(version);

    // ② 整版物理删除（危险命令：confirm-token 往返）
    const rv = await runCommand(`/ait version revert ${version}`);
    step("discard", "version revert", !!rv.ok, rv.ok ? "整版清空" : `${rv.code}: ${rv.error}`);
    if (!rv.ok) return { ok: false, code: rv.code ?? "REVERT_FAILED", error: rv.error ?? "version revert 失败" };
    // 方案层的「已接受 / 已定稿」标记随 FSD 一起作废
    if (!confirmedLayers.includes("fsd")) marksStore.set(version, { accepted: false, done: [] });
    // ③ 同号重建
    const rc = await runCommand(`/ait version create ${version}`);
    step("discard", "version create", !!rc.ok, rc.ok ? `重建 ${version}` : `${rc.code}: ${rc.error}`);
    if (!rc.ok) return { ok: false, code: rc.code ?? "RECREATE_FAILED", error: rc.error ?? "version create 失败" };

    // ④ 按层序重放已确认层（/ait write：根文件 + parent 恢复边）
    for (const layer of confirmedLayers) {
      for (const f of snapshot[layer] ?? []) {
        const action = baselineIdsNow?.has(f.stem) ? "modify" : "add";
        const parent = parentMap.get(f.stem);
        const parts = ["/ait", "write", layer, f.stem, "--version", version, "--action", action];
        if (parent) parts.push("--parent", parent);
        parts.push("--content", quoteContent(f.content));
        const w = await runCommand(parts.join(" "));
        step("discard", `write ${layer}/${f.stem}`, !!w.ok, w.ok ? `恢复（${action}${parent ? `，parent ${parent}` : ""}）` : `${w.code}: ${w.error}`);
        if (!w.ok) return { ok: false, code: w.code ?? "REPLAY_FAILED", error: `重放 ${layer}/${f.stem} 失败：${w.error ?? ""}（版本已重建，可重试丢弃或手动补齐）` };
      }
      // ⑤ 层锁定恢复 phase
      const conf = await runCommand(`/ait ${layer} confirm --version ${version}`);
      step("discard", `${layer} confirm`, !!conf.ok, conf.ok ? `${layer} 层恢复锁定` : `${conf.code}: ${conf.error}`);
      if (!conf.ok) return { ok: false, code: conf.code ?? "RECONFIRM_FAILED", error: `恢复 ${layer} 层锁定失败：${conf.error ?? ""}` };
    }

    // ⑥ checkpoint：纯门禁校验恢复无损
    if (confirmedLayers.length) {
      const cp = await runCommand(`/ait version confirm ${version}`);
      step("discard", "checkpoint(version confirm)", !!cp.ok, cp.ok ? "恢复无损" : `${cp.code}: ${cp.error}`);
      if (!cp.ok) return { ok: false, code: cp.code ?? "CHECKPOINT_FAILED", error: `恢复后门禁未通过：${cp.error ?? ""}` };
    }

    const finalPhase = await getPhase().catch(() => null);
    if (finalPhase !== expectedPhase) return { ok: false, code: "PHASE_MISMATCH", error: `丢弃后 phase=${finalPhase}，预期 ${expectedPhase}` };
    step("discard", "completed", true, `未确认内容已删除，已确认层恢复至 ${expectedPhase}`);
    return { ok: true, phase: finalPhase };
  }

  async function discardAction() {
    const { version, phase } = await readState();
    if (phase === "empty") return { ok: false, code: "NOTHING_TO_DISCARD", error: "版本工作区为空，无可删除内容" };
    const confirmedLayers = CONFIRMED_LAYERS[phase];
    if (!confirmedLayers) return { ok: false, code: "BAD_PHASE", error: `phase ${phase} 不可丢弃` };
    const expectedPhase = confirmedLayers.length ? `${confirmedLayers[confirmedLayers.length - 1]}-confirm` : "empty";
    return discard(version, confirmedLayers, expectedPhase);
  }

  /** 接受本次 FSD 设计：只是阶段内的草稿确认（不是 `ait fsd confirm`），chunk 仍可继续拆分。 */
  async function acceptFsd() {
    const graph = await getGraph(run.version);
    const marks = marksStore.get(run.version);
    const a = analyze(graph);
    if (!a.files.some((f) => f.layer === "fsd" && a.vSide(f))) return { ok: false, code: "BAD_SUB", error: "当前没有待接受的 FSD 设计" };
    const next = { ...marks, accepted: true };
    marksStore.set(run.version, next);
    const pending = a.files.filter((f) => f.layer === "fsd" && deriveFsdStatus(f, a, next) === "pending").length;
    step(run.stage, "accept fsd design", true, `${pending} 个 FSD chunk 进入「未处理」`);
    return { ok: true, pending };
  }

  function deriveFsdStatus(f, a, marks) {
    if (!a.involved(f)) return "committed";
    if (a.isSplit(f) && !a.partialSplit(f)) return "split";
    if (marks.accepted && marks.done.includes(f.id)) return "done";
    return !marks.accepted && a.vSide(f) ? "draft" : "pending";
  }

  /** codegen：只对本版本有改动（changed）的制品生成；存量未变的不重新生成。
   *  旧图：TDD 根。ait-specgraph/2：每个制品都要一次写入回执——TDD 根、单测 TEST、
   *  所属模块的 TEST（模块验收文件）三类属主都生成。 */
  async function codegenStage() {
    const graph = await getGraph(run.version);
    const changed = (layer) => graph.files.filter((f) => f.layer === layer && f.chunks?.some((c) => c.diff === "changed"));
    const withoutReceipt = (layer, kind) =>
      graph.files.filter((f) => f.layer === layer).flatMap((f) => f.chunks.filter((c) => c.kind === kind && c.generated === false).map((c) => c.id));
    const tdds = graph.graph_schema === "ait-specgraph/2"
      // 回执按版本算：迭代版本里存量制品也要重新生成登记，所以看「有没有回执」而不是「内容改没改」
      ? [...withoutReceipt("tdd", "tdd"), ...withoutReceipt("tdd", "test"), ...withoutReceipt("fsd", "test")]
      : changed("tdd").map((f) => f.id);
    if (!tdds.length) {
      step("codegen", "codegen skipped", true, "没有本版本改动涉及的 TDD，跳过代码生成");
      return { ok: true, skipped: true };
    }
    for (const id of tdds) {
      if (run.stopRequested) return { ok: false, stopped: true };
      const text = `/ait codegen prepare ${id} --version ${run.version}`;
      /** 在单个会话执行 codegen prepare 并等 code_written（gone = 会话不可投递）。 */
      const runOn = async (sid) => {
        const sub = transport.subscribe(sid);
        try {
          try {
            await sub.ready;
          } catch (err) {
            return { gone: true, error: String(err?.message ?? err) };
          }
          const r1 = await transport.deliver(sid, text);
          if (r1?.ok === false) {
            if (SESSION_GONE_CODES.has(r1.code)) return { gone: true, code: r1.code, error: r1.error };
            return { done: true, result: { ok: false, code: r1.code, error: r1.error } };
          }
          const ev = await sub.waitFor(
            (e) => (e.type === "code_written" && e.targetFile) || e.type === "error" || (e.type === "command_result" && e.command === "codegen prepare" && e.ok === false),
            STEP_TIMEOUT_MS,
          );
          if (ev.type === "code_written") {
            step("codegen", `codegen ${id}`, true, `写入 ${ev.targetFile}`);
            await sub.waitFor((e) => e.type === "done", 120_000).catch(() => {});
            return { done: true, result: { ok: true } };
          }
          if (ev.type === "command_result") return { done: true, result: { ok: false, code: ev.code, error: ev.error } };
          if (ev.code === "ADAPTER_UNAVAILABLE") {
            blocked(ev.code, "LLM 适配器不可用：自动链降级为手动");
            return { done: true, result: { ok: false, code: ev.code, error: ev.error } };
          }
          return { done: true, result: { ok: false, code: ev.code ?? "CODEGEN_FAILED", error: ev.message ?? `${id} 生成失败` } };
        } finally {
          sub.close();
        }
      };
      let outcome = null;
      if (visibleSessionId) {
        const r = await runOn(visibleSessionId);
        if (r.gone) visibleSessionId = null;
        else outcome = r.result;
      }
      if (!outcome) {
        const sid = await ensureCmdSession();
        const r = await runOn(sid);
        if (r.gone) return { ok: false, code: r.code ?? "SESSION_GONE", error: r.error ?? "命令会话不可用" };
        outcome = r.result;
      }
      if (!outcome.ok) return outcome;
    }
    step("codegen", "codegen done", true, `${tdds.length} 个制品已生成`);
    return { ok: true };
  }

  /** agent 只在相位为 codegen 时才因 `version confirm` 推进到 version-confirm：
   *  没有可生成的 TDD 时相位停在 tdd-confirm，版本锁定无法达成（不能再自动重发）。 */
  const CODEGEN_SKIPPED_ERROR = "没有本版本改动涉及的 TDD，代码生成被跳过：相位停留在「实现锁定」，无法进入版本锁定。请先为 FSD 设计 TDD（或确认本版本无需生成后再手动推进相位）";

  /** 单条 `/ait` 命令的阶段动作（危险命令由 runCommand 完成 token 续投）。 */
  async function commandStep(text, label, failCode) {
    const res = await runCommand(text);
    step(run.stage, label, !!res.ok, res.ok ? "完成" : `${res.code}: ${res.error}`);
    return res.ok ? { ok: true } : { ok: false, code: res.code ?? failCode, error: res.error ?? `${label}失败` };
  }

  /** 回退上一步：撤销最近一次阶段推进（`ait <layer> revert`，整层解锁、不动文件）。 */
  async function revertAction() {
    const { phase } = await readState();
    const layer = REVERT_LAYER[phase];
    if (!layer) {
      return { ok: false, code: "NO_REVERT", error: `phase ${phase} 没有对应的回退命令（ait-core 的相位只能前进；未确认内容请用「丢弃」）` };
    }
    const res = await runCommand(`/ait ${layer} revert --version ${run.version}`);
    step("revert", `${layer} revert`, !!res.ok, res.ok ? `回到「${REVERT_TARGET[phase]}」` : `${res.code}: ${res.error}`);
    if (!res.ok) return { ok: false, code: res.code ?? "REVERT_FAILED", error: res.error ?? `${layer} revert 失败` };
    // 阶段级回退（spec 4.4）：回到阶段推进前的状态——方案层的「已接受 / 已定稿」标记
    // 是派生状态，不随 `ait revert` 撤销，须显式清掉，否则方案设计会直接回到 locked 子状态
    if (layer === "prd" || layer === "fsd") marksStore.set(run.version, { accepted: false, done: [] });
    return { ok: true, to: REVERT_TARGET[phase] };
  }

  /** 手动入口的阶段动作表（action → 执行函数；run 已由 step() 建好）。 */
  const ACTIONS = {
    "lock-prd": () => lockLayer("prd"),
    discard: discardAction,
    "gen-fsd": () => designStage("fsd"),
    "lock-fsd": acceptFsd,
    "redesign-fsd": async () => {
      const d = await discardAction();
      if (!d.ok) return d;
      run.stage = "fsd-design";
      return designStage("fsd");
    },
    continue: () => lockLayer("fsd"),
    "design-tdd": ({ chunkId }) => designStage("tdd", chunkId ?? null),
    "lock-tdd": () => lockLayer("tdd"),
    codegen: async () => {
      const r = await codegenStage();
      return r.skipped ? { ok: false, code: "CODEGEN_SKIPPED", error: CODEGEN_SKIPPED_ERROR } : r;
    },
    "version-confirm": async () => {
      // ait-specgraph/2：验收是一份覆盖全部 required_runs 的计划，先登记再终检
      if (await isSpecgraph2()) {
        const set = await commandStep("/ait acceptance set", "acceptance set", "ACCEPTANCE_SET_FAILED");
        if (!set.ok) return set;
      }
      return commandStep(`/ait version confirm ${run.version}`, "version confirm", "VERSION_CONFIRM_FAILED");
    },
    merge: async () => {
      const r = await commandStep(`/ait version merge ${run.version}`, "version merge", "MERGE_FAILED");
      if (r.ok) {
        marksStore.clear(run.version);
        baselineCache = { version: null, ids: null };
        step("done", "completed", true, `版本 ${run.version} 已合入基线`);
      }
      return r;
    },
    revert: revertAction,
  };
  const CHUNK_ACTIONS = {
    decompose,
    "mark-done": async ({ chunkId }) => {
      const graph = await getGraph(run.version);
      const f = (graph.files ?? []).find((x) => x.id === chunkId && x.layer === "fsd");
      if (!f) return { ok: false, code: "TARGET_NOT_FOUND", error: `FSD ${chunkId} 不在当前图中` };
      const marks = marksStore.get(run.version);
      if (!marks.done.includes(chunkId)) marksStore.set(run.version, { ...marks, done: [...marks.done, chunkId] });
      step(run.stage, `mark-done ${chunkId}`, true, "设计定稿，不再拆分");
      return { ok: true };
    },
    "design-tdd": ({ chunkId }) => designStage("tdd", chunkId ?? null),
    "redesign-tdd": ({ chunkId }) => redesignTdd(chunkId),
  };

  /** 手动动作的公共外壳：前置校验（单飞 / 自动优先 / 已合并只读）→ 在独立 run 里执行 → 回执带新状态。 */
  async function perform(stage, fn) {
    if (run?.status === "running") return withState({ ok: false, code: "RUN_ACTIVE", error: "正在执行中，请稍候" });
    if (mode === "auto") return withState({ ok: false, code: "AUTO_ACTIVE", error: "自动执行中，由 AI 处理（关闭「自动执行」后可手动操作）" });
    let st;
    try {
      st = await readState();
    } catch (err) {
      return withState({ ok: false, code: "STATE_UNAVAILABLE", error: err.message });
    }
    if (!st.version) return withState({ ok: false, code: "NO_VERSION", error: "还没有开发版本：先创建版本" });
    if (st.phase === "merged") return withState({ ok: false, code: "ALREADY_MERGED", error: "版本已合并（仅预览），写操作已禁用" });
    run = newRun(stage, st.version);
    try {
      const r = (await fn()) ?? { ok: true };
      if (r.stopped) run.status = "stopped";
      else if (r.ok) run.status = "completed";
      // 门禁拒绝（差集未清空）= blocked，与命令执行失败（failed）区分开
      else if (run.status === "running") {
        if (r.code === "WORKFLOW_GATE_BLOCKED") blocked(r.code, r.error ?? "差集未清空");
        else fail(r.code ?? "ACTION_FAILED", r.error ?? "动作失败");
      }
      return withState(r);
    } catch (err) {
      fail(err.code ?? "ORCHESTRATOR_ERROR", err.message ?? String(err));
      return withState({ ok: false, code: err.code ?? "ORCHESTRATOR_ERROR", error: err.message ?? String(err) });
    } finally {
      cleanup();
    }
  }

  // ── 自动模式 ─────────────────────────────────────────────────────────────

  /** 从当前阶段接着跑的下一个动作；已是 merged 时返回 null。 */
  async function nextAutoAction(phase) {
    const version = run.version;
    switch (phase) {
      case "prd-confirm":
        return () => designStage("fsd");
      case "fsd-creating": {
        const st = await derive();
        if (st.sub === "draft") return acceptFsd;
        if (st.sub === "idle") return () => designStage("fsd");
        const a = analyze(await getGraph(version));
        const pending = a.files.filter((f) => st.chunks[f.id]?.status === "pending");
        // 含多个功能 split 的 FSD 向下拆出一个子 FSD；其余（含拆出的子 FSD）直接定稿。
        // ait-specgraph/2 的模块必须统一分解或统一细化：自动链整体走 TDD，不拆分
        const sg2 = (await getGraph(version).catch(() => null))?.graph_schema === "ait-specgraph/2";
        // 只拆了一部分的 /2 模块必须继续拆完，不能定稿
        const compound = sg2 ? pending.find((f) => a.partialSplit(f)) : pending.find((f) => !a.isChild(f) && (f.chunks ?? []).filter((c) => c.kind === "feature").length >= 2);
        if (compound) return () => decompose({ chunkId: compound.id });
        const p = pending[0];
        if (p) {
          step(run.stage, `mark-done ${p.id}`, true, "设计定稿，不再拆分");
          marksStore.set(version, { ...marksStore.get(version), done: [...marksStore.get(version).done, p.id] });
          return async () => ({ ok: true });
        }
        run.stage = "fsd-confirm";
        return () => lockLayer("fsd");
      }
      case "fsd-confirm":
      case "tdd-creating": {
        const st = await derive();
        if (st.missingCount > 0) return () => designStage("tdd");
        run.stage = "tdd-confirm";
        return () => lockLayer("tdd");
      }
      case "tdd-confirm": {
        // ait-specgraph/2：相位不随 codegen / version confirm 前进，按回执与确认记录推进
        const g = await getGraph(version).catch(() => null);
        // 审计行归属实际阶段（相位此时仍是 tdd-confirm）
        if (g?.version_confirmed === true) {
          run.stage = "merge";
          return ACTIONS.merge;
        }
        if (codegenComplete(g)) {
          run.stage = "version-confirm";
          return ACTIONS["version-confirm"];
        }
        return async () => {
          const r = await codegenStage();
          if (!r.ok) return r;
          if (r.skipped) {
            blocked("CODEGEN_SKIPPED", CODEGEN_SKIPPED_ERROR);
            return { ok: false, code: "CODEGEN_SKIPPED", error: CODEGEN_SKIPPED_ERROR };
          }
          return r;
        };
      }
      case "codegen":
        return ACTIONS["version-confirm"];
      case "version-confirm":
        return ACTIONS.merge;
      default:
        return null;
    }
  }

  /** 自动链：取下一个动作 → 执行 → 刷新状态 → 仍是 auto 且未合并则继续（以回执为准，无固定间隔）。 */
  async function runAuto() {
    const version = run.version;
    let stalled = 0;
    let lastFingerprint = "";
    try {
      for (;;) {
        if (mode !== "auto" || run.stopRequested) {
          run.status = "stopped";
          step(run.stage, "stop", false, "用户关闭自动执行：当前动作完成后停在手动");
          cleanup();
          return;
        }
        const { phase } = await readState();
        if (!phase) return fail("BAD_PHASE", "state 无 phase（需先完成需求规划）");
        if (phase === "merged") {
          run.status = "completed";
          // merge 动作已记录「已合入基线」时不重复写同一行
          if (run.steps.at(-1)?.action !== "completed") step("done", "completed", true, `版本 ${version} 已合入基线`);
          mode = "manual";
          cleanup();
          return;
        }
        run.stage = STAGE_OF_PHASE[phase] ?? phase;
        const act = await nextAutoAction(phase);
        if (!act) return fail("BAD_PHASE", `phase ${phase} 不可自动推进（empty/prd-creating 需先完成需求规划）`);
        const r = await act();
        if (r?.stopped) {
          run.status = "stopped";
          cleanup();
          return;
        }
        if (!r?.ok) {
          // 动作内部已 blocked() 的不再重复记录；其余失败停在该阶段并切回手动
          if (run.status === "running") {
            if (r?.code === "WORKFLOW_GATE_BLOCKED") blocked(r.code, r.error ?? "差集未清空");
            else fail(r?.code ?? "AUTO_FAILED", r?.error ?? "自动执行失败");
          } else {
            mode = "manual";
            cleanup();
          }
          return;
        }
        // 防空转：动作成功但工作流状态指纹连续多轮不变 → 判为无进展并停下
        const after = await derive().catch(() => null);
        const fp = after?.ok
          ? `${after.phase}|${after.step}|${after.sub}|${after.pendingCount}|${after.missingCount}|${after.gate.uncovered}|${after.gate.stale}|${after.gate.pending}`
          : "";
        stalled = fp && fp === lastFingerprint ? stalled + 1 : 0;
        lastFingerprint = fp;
        if (stalled >= MAX_STALLED_ROUNDS) {
          return fail("NO_PROGRESS", `自动执行连续 ${stalled} 轮没有进展（phase=${phase}），已停下并转回手动`);
        }
      }
    } catch (err) {
      fail(err.code ?? "ORCHESTRATOR_ERROR", err.message ?? String(err));
    }
  }

  // ── 公共 API（LOCAL_ROUTES 消费）─────────────────────────────────────────

  const publicView = () => {
    if (!run) return null;
    const { id, version, status, stage, startedAt, updatedAt, steps, blocked: b, error: e, current } = run;
    return { id, version, status, stage, startedAt, updatedAt, steps, blocked: b, error: e, current, sessionId: visibleSessionId };
  };

  return {
    /** 当前模式 + run + 执行日志 + 由真实 state/graph 派生的 WorkflowState。 */
    async status() {
      const state = await derive();
      return { ok: state.ok, mode, run: publicView(), log: log.slice(-LOG_LIMIT), state, ...(state.ok ? {} : { code: state.code, error: state.error }) };
    },

    /** 第九版本：登记当前可见会话（POST /api/workflow/session）。只登记 id，不落盘；
     *  编排器在 runCommand / discussOnce 里优先复用该会话，事件回显到右侧对话。 */
    async session(body = {}) {
      const sid = typeof body?.sessionId === "string" ? body.sessionId.trim() : "";
      if (!/^[\w-]{1,128}$/.test(sid)) return { ok: false, code: "BAD_SESSION", error: "sessionId 非法" };
      visibleSessionId = sid;
      return { ok: true, sessionId: sid };
    },

    /** 层 confirm 命令差集门禁（router 在 messages POST 路径上消费，堵对话框手输绕过）。 */
    async confirmGate(body = {}) {
      return confirmGateImpl(body);
    },

    /** 阶段动作：action ∈ lock-prd / discard / gen-fsd / lock-fsd / redesign-fsd / continue /
     *  design-tdd / lock-tdd / codegen / version-confirm / merge / revert；可选 chunkId 限定单个 FSD。 */
    async step(body = {}) {
      const fn = ACTIONS[body?.action];
      if (typeof fn !== "function") return withState({ ok: false, code: "BAD_ACTION", error: `未知阶段动作 ${body?.action ?? ""}` });
      if (mode === "auto") return withState({ ok: false, code: "AUTO_ACTIVE", error: "自动执行中，由 AI 处理（关闭「自动执行」后可手动操作）" });
      return perform(STAGE_OF_ACTION[body.action] ?? body.action, () => fn(body));
    },

    /** chunk 动作：action ∈ decompose / mark-done / design-tdd / redesign-tdd；chunkId 须属于当前版本的对应层。 */
    async chunk(body = {}) {
      const fn = CHUNK_ACTIONS[body?.action];
      const chunkId = typeof body?.chunkId === "string" ? body.chunkId : "";
      if (typeof fn !== "function" || !/^\[(PRD|FSD|TDD)\]-[\w.-]{1,200}$/.test(chunkId)) {
        return withState({ ok: false, code: "BAD_ACTION", error: `非法的 chunk 动作 ${body?.action ?? ""} / 目标 ${chunkId}` });
      }
      if (mode === "auto") return withState({ ok: false, code: "AUTO_ACTIVE", error: "自动执行中，由 AI 处理（关闭「自动执行」后可手动操作）" });
      if (run?.status === "running") return withState({ ok: false, code: "RUN_ACTIVE", error: "正在执行中，请稍候" });
      // 门禁在建立 run 之前判（建立后自己的 run 会把菜单判成「执行中」）：
      // 目标必须是当前版本里的 FSD 文件，且菜单矩阵在当前状态下放行该动作
      const st = await derive();
      if (st.ok && st.merged) return { ok: false, code: "ALREADY_MERGED", error: "版本已合并（仅预览），写操作已禁用", state: st };
      if (st.ok && !st.menu?.[chunkId]?.some((it) => it.act?.kind === "chunk" && it.act.action === body.action && !it.dis)) {
        return { ok: false, code: "WORKFLOW_GATE_BLOCKED", error: `${chunkId} 当前不能执行「${body.action}」（右击 chunk 可查看原因）`, state: st };
      }
      return perform(STAGE_OF_ACTION[body.action] ?? body.action, () => fn(body));
    },

    /** 模式切换。auto：PRD 已锁定后从当前阶段连续执行到版本合并，中间不询问；
     *  manual：只置标志，不打断正在执行的动作（当前动作执行完即停）。 */
    async setMode(body = {}) {
      const to = body?.mode;
      if (to !== "auto" && to !== "manual") return { ok: false, code: "BAD_MODE", error: "mode 须为 auto 或 manual" };
      if (to === "manual" && mode === "manual") return withState({ ok: true, mode });
      if (to === "manual") {
        mode = "manual";
        if (run?.status === "running") {
          run.stopRequested = true;
          step(run.stage, "mode", true, "用户关闭自动执行：当前动作执行完后停在手动");
        }
        return withState({ ok: true, mode });
      }
      if (run?.status === "running") return withState({ ok: false, code: "RUN_ACTIVE", error: "正在执行中，请稍候" });
      let st;
      try {
        st = await readState();
      } catch (err) {
        return { ok: false, code: "STATE_UNAVAILABLE", error: err.message };
      }
      if (!st.version) return { ok: false, code: "NO_VERSION", error: "还没有开发版本：先创建版本" };
      if (st.phase === "empty" || st.phase === "prd-creating") {
        return withState({ ok: false, code: "PRD_NOT_READY", error: "PRD 设计并锁定后才能开启自动执行" });
      }
      if (st.phase === "merged") return withState({ ok: false, code: "ALREADY_MERGED", error: "版本已合并（仅预览）：点击「新建下一个版本」开始新的迭代" });
      run = newRun(STAGE_OF_PHASE[st.phase] ?? st.phase, st.version);
      mode = "auto";
      step(run.stage, "start", true, `自 ${st.phase} 起自动执行（版本 ${st.version}）`);
      runAuto(); // fire-and-forget：状态经 GET /api/workflow/status 轮询
      return { ok: true, mode, run: publicView(), state: await derive() };
    },
  };
}
