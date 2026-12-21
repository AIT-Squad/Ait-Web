/** Domain model — the three-layer file/chunk/edge structure of the AIT
 * new-model specgraph (aligned with skill/ait/references/new-model-format.md):
 * file name = root chunk id; all four relation kinds land on splits. */

export type Layer = "prd" | "fsd" | "tdd";
export type ChunkKind = "root" | "req" | "feature" | "test" | "tdd";
export type ChunkState = "confirmed" | "working" | "pending";
export type EdgeType = "derives" | "decomposes" | "details" | "depends_on";

export interface SpecChunk {
  id: string;
  kind: ChunkKind;
  title: string;
  state: ChunkState;
  body: string;
  diff?: "changed";
  /** ait-specgraph/2：直接拥有制品的块（模块 / 单测 TEST）自己的目标文件 */
  target?: string;
  /** ait-specgraph/2：该制品属主已有写入回执（生成完成）；无制品绑定的块不带 */
  generated?: boolean;
}

export interface SpecFile {
  id: string;
  layer: Layer;
  path: string;
  x?: number;
  y?: number;
  target?: string;
  diff?: "changed" | "affected";
  chunks: SpecChunk[];
}

export interface SpecEdge {
  type: EdgeType;
  from: string;
  to: string;
}

export interface VersionInfo {
  version: string;
  status: string;
  created_at: string | null;
  merged_at: string | null;
  based_on: string | null;
}

export interface BootInfo {
  ok: boolean;
  project: string;
  projectRoot: string;
  aitBin: { bin: string; how: string };
  versions: { versions: VersionInfo[] };
  state: { ok: boolean; version?: string | null; phase?: string | null; code?: string | null; error?: string | null };
  phase: string | null;
  devVersion: string | null;
  /** audit log path (outside the host workspace) */
  auditFile?: string;
  agentProvider?: { id: string | null; ok: boolean };
  /** failure: CLI_UNAVAILABLE (cause = the CLI's own code), FORBIDDEN, HTTP_…, NETWORK_ERROR */
  code?: string;
  cause?: string | null;
  error?: string;
}

export interface CliResult {
  ok: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  cmd?: string;
  durationMs?: number;
  dangerous?: boolean;
  /** CONFIRM_REQUIRED: impact list from the agent's command registry */
  impact?: string[];
  stage?: string;
  /** write outlived its HTTP budget (CLI_STILL_RUNNING) — still executing */
  stillRunning?: boolean;
}

/** v3 workflow：server 编排器的 run 步骤审计行（不含 chunk 正文与 token）。 */
export interface WorkflowStep {
  ts: number;
  stage: string;
  action: string;
  ok: boolean;
  detail: string;
}

export interface WorkflowRun {
  id: string;
  version: string;
  status: "running" | "completed" | "failed" | "blocked" | "stopped";
  stage: string;
  startedAt: number;
  updatedAt: number;
  steps: WorkflowStep[];
  blocked: ({ code: string; message: string } & { order?: { id: string; title?: string; waiting: boolean }[]; next?: string | null; ahead?: { id: string; title?: string }[]; fid?: string; parent?: string | null }) | null;
  error: { code: string; message: string } | null;
  current: { sessionId: string; target: string } | null;
  /** 第九版本：本次执行投递的可见会话（未登记时为 null / 缺省） */
  sessionId?: string | null;
}

// ── plan1 v4：服务端给出的 WorkflowState（前端只渲染，不自行推导）──────────

/** chunk 在工作流中的状态（draft / pending / done / split 是 ait-web 的派生状态）。 */
export type WorkflowChunkStatus = "draft" | "committed" | "pending" | "done" | "split";
/** 本版本是否涉及该 chunk。 */
export type WorkflowOrigin = "baseline" | "changed" | "new";

export interface WorkflowChunkView {
  status: WorkflowChunkStatus;
  origin: WorkflowOrigin;
  /** 展示态：设计定稿且本版本涉及的 FSD 在实现规划中还没有 TDD 草稿 */
  needsTdd?: boolean;
  /** 展示态：受本版本改动波及、尚未重新设计（仅 FSD 功能块级视图） */
  stale?: boolean;
}

/** plan1 第五版：方案设计门禁的差集计数与原因（与服务端 layerGate 同源）。 */
export interface WorkflowGate {
  uncovered: number;
  stale: number;
  pending: number;
  error: string | null;
  /** 阻塞项明细（提示里点名） */
  items: { id: string; title: string; kind: "uncovered" | "stale" | "pending" }[];
  /** 已有 FSD 全文设计承接、但未申报到 split 级的 PRD 需求：只提示，不阻塞 */
  undeclared: { id: string; title: string }[];
}

/** 下一步方案设计：可见对话里 `/ait fsd create` 的命令材料（args + 第一轮提问）。 */
export interface WorkflowFsdPlan {
  target: string;
  reason: "uncovered" | "stale";
  args: string[];
  ask: string;
}

export interface WorkflowMenuRef {
  kind: "step" | "chunk";
  action: string;
  chunkId?: string;
}

/** plan1 第九版本：命令表单（服务端下发模板与字段，前端只做 {{key}} 替换与引号转义）。 */
export interface ActionFormField {
  key: string;
  label: string;
  kind: "text" | "textarea" | "readonly";
  placeholder?: string;
  required?: boolean;
  defaultValue?: string;
}

export interface ActionForm {
  title: string;
  description: string;
  /** 仅展示：触发的 agent skill（如 ait-fsd-decompose） */
  skill?: string;
  fields: ActionFormField[];
  /** 命令模板：`/ait … "{{intent}}"`（占位符 = 表单字段 key） */
  template: string;
  impact: string[];
  /** 仅展示：服务端按 depends_on 给出的建议设计顺序（有依赖时才下发） */
  order?: string[];
  /** Decompose 表单：可拆功能块 id → 默认子根 id（右击某个可拆功能块时优先拆它） */
  children?: Record<string, string>;
}

/** 右键菜单项：可执行项（dis = 禁用，why = 原因；form = 命令表单）或纯说明行。 */
export type WorkflowMenuItem =
  | { label: string; desc: string; act: WorkflowMenuRef; dis: boolean; why: string | null; form?: ActionForm }
  | { note: string };

export interface WorkflowState {
  ok: boolean;
  version: string | null;
  phase: string | null;
  /** 0..10；0 = 还没有开发版本 */
  step: number;
  sub: "idle" | "draft" | "locked";
  merged: boolean;
  /** 有动作正在执行（G4：写操作禁用） */
  busy: boolean;
  pendingCount: number;
  missingCount: number;
  involvedCount: number;
  /** 回退上一步的目标阶段；没有对应命令时为 null */
  canRevertTo: string | null;
  /** 当前阶段可用的动作名 */
  actions: string[];
  /** chunk 视图，键 = 文件（根 chunk）id */
  chunks: Record<string, WorkflowChunkView>;
  /** 右键菜单矩阵，键 = 文件 id */
  menu: Record<string, WorkflowMenuItem[]>;
  /** FSD 功能块级视图，键 = 功能块 id（右击 FSD 功能块时的标签） */
  splitViews?: Record<string, WorkflowChunkView>;
  /** 方案设计草稿态：FSD 文件 id → 设计顺序。chunks[cid] 非空 = 右击该功能块时须先设计这些提供方 */
  designOrder?: Record<string, { queue: { id: string; title: string; waiting: boolean }[]; chunks: Record<string, { id: string; title: string }[]> }>;
  /** Decompose 依赖提示：FSD 文件 id → 建议拆解顺序与前置阻塞项；功能块间无 depends_on 时缺省 */
  decomposeOrder?: Record<string, { queue: { id: string; title: string; waiting: boolean }[]; chunks: Record<string, { id: string; title: string }[]>; next: string | null }>;
  /** 第九版本：阶段级命令表单（键 = 阶段动作名，如 gen-fsd / design-tdd） */
  forms?: Record<string, ActionForm>;
  /** 方案设计（phase=fsd-creating）的层 confirm 差集门禁；其它阶段全 0 */
  gate: WorkflowGate;
  /** 首个待设计目标对应的 `/ait fsd create` 命令材料；差集清空后为 null */
  nextFsd: WorkflowFsdPlan | null;
  code?: string;
  error?: string;
}

export interface WorkflowLogRow {
  seq: number;
  ts: number;
  stage: string;
  action: string;
  ok: boolean;
  detail: string;
  /** 由自动执行器写入 */
  auto: boolean;
}

/** GET /api/workflow/status 与各写动作回执的响应体。 */
export interface WorkflowStatus {
  ok: boolean;
  mode: "manual" | "auto";
  run: WorkflowRun | null;
  log: WorkflowLogRow[];
  state: WorkflowState;
  code?: string;
  error?: string;
  /** DECOMPOSE_ORDER_REQUIRED：建议拆解顺序 / 当前该拆的功能块 / 尚未拆的提供方 */
  order?: { id: string; title?: string; waiting: boolean }[];
  next?: string | null;
  ahead?: { id: string; title?: string }[];
  fid?: string;
  parent?: string | null;
}

export interface SpecgraphResponse {
  ok: boolean;
  version: string;
  files: SpecFile[];
  edges: SpecEdge[];
  code?: string;
  error?: string;
}

/** /api/info type=state → ait-core StatePanel (three-state chunk lists). */
export interface StatePanel {
  version: string;
  title: string | null;
  phase: string;
  prd_locked: boolean;
  impl_locked: boolean;
  merged: boolean;
  working: string[];
  staged: string[];
  committed: string[];
  by_action: Record<string, number>;
  prd_chunks: string[];
  fsd_chunks: string[];
  tdd_chunks: string[];
  counts: { working: number; staged: number; committed: number; prd: number; fsd: number; tdd: number };
}

/** Session metadata kept by ait-agent (history list / resume). */
export interface SessionMeta {
  kind: "chat" | "discussion" | "codegen";
  layer?: string;
  target?: string;
  version?: string;
  action?: string;
  parent?: string | null;
  targetFile?: string | null;
  title?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  meta: SessionMeta;
  live: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  messageCount: number | null;
}

export interface SessionInfo {
  id: string;
  live: boolean;
  title: string;
  meta: SessionMeta;
  kind: "chat" | "discussion" | "codegen";
  layer: string | null;
  version: string | null;
  status: string;
  hasDraft: boolean;
  agentStarted: boolean;
  /** a turn is still running (e.g. right after a page reload mid-turn) */
  turnActive?: boolean;
}

export interface HistoryMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  ts: string | null;
  name?: string;
  /** header of an injected AIT context block (collapsed) */
  injected?: string;
}

export interface CommandInfo {
  name: string;
  kind: "read" | "write" | "dangerous" | "discussion" | "codegen";
  usage: string;
  description: string;
  needsConfirm: boolean;
}

export interface ImpactResult {
  ok: boolean;
  target?: string;
  impacted?: string[];
  count?: number;
  found?: boolean;
  error?: string;
  code?: string;
  cmd?: string;
  durationMs?: number;
}
