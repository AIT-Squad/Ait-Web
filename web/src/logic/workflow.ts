import type { Layer, SpecEdge, SpecFile, WorkflowChunkStatus, WorkflowChunkView, WorkflowState as ServerWorkflowState } from "../types/spec";

/** 10 步 ↔ 10 phase 的展示元数据。顺序的单一真源在 ait-core
 * (doc-model/phase.ts 的 PHASE_ORDER)；这里只提供中文名与命令提示，
 * 进度由 SSE command_result.phase 驱动，不在此复刻门禁。 */
export interface WorkflowState {
  phase: string;
  label: string;
  layer: Layer | null;
  cmd: string;
}

export const WORKFLOW_STATES: WorkflowState[] = [
  { phase: "empty", label: "版本创建", layer: null, cmd: "/ait version create <v>" },
  { phase: "prd-creating", label: "需求规划中", layer: "prd", cmd: '/ait prd create "我要做…"' },
  { phase: "prd-confirm", label: "需求锁定", layer: "prd", cmd: "/ait prd confirm" },
  { phase: "fsd-creating", label: "方案设计中", layer: "fsd", cmd: '/ait fsd create "…"' },
  { phase: "fsd-confirm", label: "方案锁定", layer: "fsd", cmd: "/ait fsd confirm" },
  { phase: "tdd-creating", label: "实现规划中", layer: "tdd", cmd: '/ait tdd create "…"' },
  { phase: "tdd-confirm", label: "实现锁定", layer: "tdd", cmd: "/ait tdd confirm" },
  { phase: "codegen", label: "代码生成中", layer: "tdd", cmd: "/ait codegen prepare <[TDD]-id>" },
  { phase: "version-confirm", label: "版本锁定", layer: null, cmd: "/ait version confirm <v>" },
  { phase: "merged", label: "版本合并", layer: null, cmd: "/ait version merge <v>" },
];

export function stateIndexOf(phase: string | null | undefined): number {
  const i = WORKFLOW_STATES.findIndex((s) => s.phase === phase);
  return i < 0 ? 0 : i;
}

export function phaseLabel(phase: string | null | undefined): string {
  if (!phase || phase === "—") return "未初始化";
  return WORKFLOW_STATES.find((s) => s.phase === phase)?.label ?? phase;
}

export interface Uncovered {
  id: string;
  title: string;
}

/** PRD requirement splits with no outgoing derives edge — the only fact-based
 * "next step" signal available (the retired next_action is not re-invented). */
export function uncoveredRequirements(files: SpecFile[], edges: SpecEdge[]): Uncovered[] {
  const derived = new Set(edges.filter((e) => e.type === "derives").map((e) => e.from));
  return files
    .filter((f) => f.layer === "prd")
    .flatMap((f) =>
      f.chunks.filter((c) => c.id.includes(":")).map((c) => ({ id: c.id, title: c.title })),
    )
    .filter((c) => !derived.has(c.id));
}

/** Suggested next command; never asserts a total number of chunks to plan. */
export function nextStep(
  phase: string,
  uncovered: Uncovered[],
  uncoveredFsd: Uncovered[] = [],
): { hint: string; cmd: string; chip: string | null } {
  switch (phase) {
    case "empty":
      return { hint: "版本已创建，还没有 PRD chunk。", cmd: '/ait prd create "我要做一个新的需求"', chip: null };
    case "prd-creating":
      return { hint: "需求正在规划中：继续补充需求条目，或锁定本层。", cmd: "/ait prd confirm", chip: null };
    case "prd-confirm":
    case "fsd-creating":
      if (uncovered.length) {
        const u = uncovered[0];
        return {
          hint: `按 PRD→FSD 的 derives 边做差集，还有 ${uncovered.length} 个需求条目未拆解设计。`,
          cmd: `/ait fsd create "为 ${u.id}（${u.title}）规划设计"`,
          chip: u.id,
        };
      }
      return { hint: "全部需求条目已有 derives 边，可以锁定设计了。", cmd: "/ait fsd confirm", chip: null };
    case "fsd-confirm":
    case "tdd-creating":
      if (uncoveredFsd.length) {
        const u = uncoveredFsd[0];
        return {
          hint: `按 FSD→TDD 的 details 边做差集，还有 ${uncoveredFsd.length} 个方案 split 未细化。`,
          cmd: `/ait tdd create "为 ${u.id}（${u.title}）设计实现蓝图"`,
          chip: u.id,
        };
      }
      return { hint: "方案已锁定：按 details 边补齐实现蓝图。", cmd: '/ait tdd create "…"', chip: null };
    case "tdd-confirm":
      return { hint: "实现已锁定：下一步进入 codegen phase 生成代码。", cmd: "/ait codegen prepare <[TDD]-id>", chip: null };
    case "codegen":
      return { hint: "代码生成中：完成后执行版本锁定。", cmd: "/ait version confirm <v>", chip: null };
    case "version-confirm":
      return { hint: "版本已锁定：可以合入基线。", cmd: "/ait version merge <v>", chip: null };
    case "merged":
      return { hint: "版本已合入基线，三层 chunk 全部归档。", cmd: "/ait version create <v>", chip: null };
    default:
      return { hint: "当前阶段信息不可用，先查看状态。", cmd: "/ait state", chip: null };
  }
}

// ── plan1 v4：纯展示映射——step / sub / 计数全部来自服务端 WorkflowState ──

const CHUNK_STATUS_LABEL: Record<WorkflowChunkStatus, string> = {
  draft: "草稿",
  committed: "已锁定",
  pending: "未处理",
  done: "已完成",
  split: "已拆分",
};

/** chunk 卡片 / 目录行的标签：变更 → 新增 → 状态（或「待设计 TDD」）。 */
export function chunkTags(view: WorkflowChunkView | undefined): { cls: string; label: string }[] {
  const out: { cls: string; label: string }[] = [];
  if (view?.origin === "changed") out.push({ cls: "changed", label: "变更" });
  else if (view?.origin === "new") out.push({ cls: "new", label: "新增" });
  if (view && view.status !== "committed") {
    const special = view.needsTdd ? "待设计 TDD" : view.stale ? "待重新设计" : null;
    out.push(special ? { cls: "pending", label: special } : { cls: view.status, label: CHUNK_STATUS_LABEL[view.status] });
  }
  return out;
}

/** 目录行 / 卡片行的状态视图：FSD 功能块优先用它自己的 splitViews（与右键菜单同源），
 *  其次才是所在文件的 chunks[fid]；有 decomposes 出边的功能块按服务端同一口径视为「已拆分」。 */
export function chunkView(
  state: Pick<ServerWorkflowState, "chunks" | "splitViews"> | undefined,
  fid: string,
  cid: string,
  edges: SpecEdge[],
): WorkflowChunkView | undefined {
  const v = state?.splitViews?.[cid] ?? state?.chunks?.[fid];
  if (v && v.status !== "split" && edges.some((e) => e.type === "decomposes" && e.from === cid)) return { ...v, status: "split" };
  return v;
}

const viewOf = (state: ServerWorkflowState, files: SpecFile[], layer: Layer, pred: (v: WorkflowChunkView) => boolean) =>
  files.filter((f) => f.layer === layer && pred(state.chunks?.[f.id] ?? { status: "committed", origin: "baseline" })).length;

/** 三层统一的 chunk 小圆点：含义与卡片/目录的标签同源（服务端 WorkflowChunkView），
 *  不再用 ait-core 的 working/confirmed 三态——后者表示「本版本工作区有改写」，
 *  层锁定后依然是 working，红点会被误读成「需求未锁定」。 */
export function chunkDot(view: WorkflowChunkView | undefined): { cls: string; title: string; mark: string } {
  const tags = chunkTags(view);
  const cls = tags.length ? tags[tags.length - 1].cls : "base";
  return {
    cls: `wf-${cls}`,
    title: tags.length ? tags.map((t) => t.label).join(" · ") : "基线 chunk（本版本未涉及）",
    mark: cls === "base" || cls === "done" || cls === "split" ? "✓" : "●",
  };
}

/** 工作流条当前节点右下角的行动小标签（原型 goLabel）。 */
export function goLabel(state: ServerWorkflowState, files: SpecFile[]): string {
  const step = state.step;
  const sub = state.sub;
  if (step === 0) return "▶ 点击创建";
  if (step === 1) return sub === "draft" ? "待锁定" : "▶ 手输 /ait";
  if (step === 3) {
    if (sub === "idle") return "▶ 设计 FSD";
    if (sub === "draft") return "待锁定";
    const total = viewOf(state, files, "fsd", (v) => v.origin !== "baseline");
    return `chunk ${total - state.pendingCount}/${total}`;
  }
  if (step === 5) return sub === "idle" ? "▶ 设计 TDD" : "待锁定";
  return "▶ 点击执行";
}

export interface StageAction {
  label: string;
  /** create-version / next-version / open-chat 回调到外层；其余是服务端阶段动作名 */
  act: string;
  cls?: "pri" | "danger";
  /** 阶段门禁导致的禁用（执行中的禁用由组件按 state.busy 统一处理） */
  dis?: boolean;
  title?: string;
}

export interface StageModel {
  /** 阶段名与说明 */
  hint: string;
  /** 追加在说明后的强调（未处理 / 未设计计数，紫色） */
  em?: string;
  actions: StageAction[];
}

/** 主图上方的阶段提示与操作按钮（原型 model()）；只读服务端 state，不复刻门禁。 */
export function stageModel(state: ServerWorkflowState, files: SpecFile[]): StageModel {
  if (state.merged) {
    return { hint: `版本已合并 · baseline 已更新为 ${state.version ?? ""}`, actions: [{ label: "新建下一个版本", act: "next-version", cls: "pri" }] };
  }
  const drop = (title: string): StageAction => ({ label: "丢弃", act: "discard", cls: "danger", title });
  const step = state.step;
  if (step === 0) return { hint: "版本创建 · 由你指定版本号后创建", actions: [{ label: "创建版本", act: "create-version", cls: "pri" }] };
  if (step === 1) {
    if (state.sub === "draft") {
      return {
        hint: `需求规划中 · ${viewOf(state, files, "prd", (v) => v.status === "draft")} 个需求 chunk 草稿已写入工作区，未锁定`,
        actions: [{ label: "确认锁定", act: "lock-prd", cls: "pri", title: "ait prd confirm → 直接完成需求锁定" }, drop("回退本阶段写入，回到阶段初始状态")],
      };
    }
    return {
      hint: "需求规划中 · 点「创建需求」输入需求，或右击 PRD chunk「设计 PRD」/ 手输 /ait prd create …",
      actions: [
        { label: "创建需求", act: "create-prd", cls: "pri", title: "弹框输入需求 → 装配 /ait prd create → 在可见对话里执行" },
        { label: "打开对话", act: "open-chat" },
      ],
    };
  }
  if (step === 3) {
    if (state.sub === "idle") {
      return {
        hint: "方案设计中 · 右击 PRD chunk「设计 FSD」装配命令，或手输 /ait fsd create …",
        actions: [{ label: "设计 FSD", act: "gen-fsd", cls: "pri", title: "弹框输入设计内容 → 装配 ait fsd create → 在可见对话里执行" }],
      };
    }
    if (state.sub === "draft") {
      return {
        hint: `方案设计中 · ${viewOf(state, files, "fsd", (v) => v.status === "draft")} 个 FSD chunk 草稿已写入工作区，未锁定`,
        actions: [{ label: "确认锁定", act: "lock-fsd", cls: "pri", title: "接受本次 FSD 设计，仍停留在方案设计中" }, drop("放弃本阶段写入的全部 FSD 内容，回到阶段初始状态（新图项目不支持丢弃回放，改用回退）")],
      };
    }
    const total = viewOf(state, files, "fsd", (v) => v.origin !== "baseline");
    const pend = state.pendingCount;
    // 第五版 #4：门禁差集由服务端下发（与 layerGate 同源），三类都清完才能继续，
    // 否则「继续往下走」看着可用、点了才被服务端拦住。
    const gate = state.gate;
    const left = gate.uncovered + gate.stale + gate.pending;
    const named = (list: { id: string; title: string }[]) => list.map((u) => `${u.id} ${u.title}`.trim()).join("、");
    const uncoveredIds = named(gate.items.filter((p) => p.kind === "uncovered"));
    const em = [
      pend ? `${pend} 个未处理` : "",
      gate.uncovered ? `${gate.uncovered} 个需求未拆分设计（${uncoveredIds}）` : "",
      gate.stale ? `${gate.stale} 个受波及未重设计` : "",
    ].filter(Boolean).join(" · ");
    // 缺 split 级 derives 申报不算未设计：点名是哪几条，但不计入「待处理」
    const undeclared = gate.undeclared.length ? ` · 以下需求未声明由哪个 FSD split 承接（不影响继续）：${named(gate.undeclared)}` : "";
    return {
      hint: `方案设计中 · FSD 已锁定，仍停留在本阶段 · chunk 处理 ${total - pend}/${total}（右击 chunk：Decompose / 标记设计完成）${undeclared}`,
      ...(em ? { em } : {}),
      actions: [
        ...(state.nextFsd ? ([{ label: "继续设计 FSD", act: "design-fsd", title: `ait fsd create ${state.nextFsd.target}：补完剩余差集` }] as StageAction[]) : []),
        { label: "重新设计", act: "redesign-fsd", title: "丢弃本次 FSD 设计并重新生成" },
        { label: left ? `继续往下走（还有 ${left} 项待处理）` : "继续往下走", act: "continue", cls: "pri", dis: left > 0, title: left ? gate.error ?? "存在未清空的差集，不能进入下一阶段" : "ait fsd confirm → 方案锁定 → 实现规划中设计 TDD" },
      ],
    };
  }
  if (step === 5) {
    const miss = state.missingCount;
    if (state.sub === "idle") {
      return { hint: `实现规划中 · ${miss} 个 FSD 待设计 TDD（右击单个 FSD「设计 TDD」装配命令，或手输 /ait tdd create …）`, actions: [{ label: "设计 TDD", act: "design-tdd", cls: "pri" }] };
    }
    return {
      hint: `实现规划中 · ${viewOf(state, files, "tdd", (v) => v.status === "draft")} 个 TDD 草稿已写入工作区，未锁定`,
      ...(miss ? { em: `${miss} 个 FSD 未设计 TDD` } : {}),
      actions: [
        ...(miss ? ([{ label: `设计 TDD（剩余 ${miss} 个）`, act: "design-tdd" }] as StageAction[]) : []),
        { label: "确认锁定", act: "lock-tdd", cls: "pri", dis: miss > 0, title: miss ? "存在未设计 TDD 的 FSD，不能锁定" : "ait tdd confirm → 实现锁定" },
        drop("删除 TDD 草稿，回到实现规划中的初始状态"),
      ],
    };
  }
  if (step === 7) return { hint: "代码生成中 · 按 TDD 蓝图生成代码", actions: [{ label: "执行代码生成", act: "codegen", cls: "pri" }] };
  if (step === 8) return { hint: "版本锁定 · 登记验收计划并真实执行全部必需 run，通过后冻结带指纹的合并计划", actions: [{ label: "执行版本锁定", act: "version-confirm", cls: "pri" }] };
  return { hint: "版本合并 · 合入 baseline，本版本转为历史", actions: [{ label: "执行版本合并", act: "merge", cls: "pri" }] };
}

/** FSD 功能块间存在 depends_on 时，Decompose 不按队列自动拆完，弹窗提示应该先设计什么、
 *  按什么顺序，由用户逐个右击功能块执行。右键菜单与被服务端门禁拒绝的动作共用这份文案。 */
export function decomposeNotice(
  queue: { id: string; title?: string; waiting: boolean }[],
  opts: { fid?: string; cid?: string; ahead?: { id: string; title?: string }[] } = {},
) {
  const { fid, cid, ahead } = opts;
  const label = (m: { id: string; title?: string }) => `${m.id}${m.title ? `（${m.title}）` : ""}`;
  const next = queue.find((m) => m.waiting);
  return {
    title: "该功能块之间存在依赖：请按设计顺序逐个 Decompose",
    lines: [
      `${fid ?? "该 FSD"} 的功能块之间存在 depends_on 依赖（提供方先于使用方）：不会自动按队列拆分，请由你按下面的顺序逐个右击功能块选择 Decompose。`,
      next ? `当前应该先设计：${label(next)}。` : "全部功能块已拆出子 FSD。",
      ...(ahead?.length ? [`${cid ?? "该功能块"} 还依赖 ${ahead.map(label).join("、")}，这些提供方尚未拆出子 FSD。`] : []),
    ],
    order: queue.map(({ id, waiting }) => ({ id, waiting })),
    orderLabels: { waiting: "（待拆解）", done: "（已拆解）" },
  };
}
