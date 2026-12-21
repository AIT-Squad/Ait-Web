import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { getBoot, getImpact, getSpecgraph, info, getWorkflowStatus, registerWorkflowSession, setWorkflowMode as apiSetMode, workflowChunk as apiChunk, workflowStep as apiStep } from "../api/client";
import {
  closeSession,
  commandText,
  getSessionInfo,
  getSessionMessages,
  listCommands,
  listSessions,
  openSession,
  sendMessage,
  sessionCommand,
  subscribeSession,
  type AgentStreamEvent,
  type BackgroundEvent,
  type CodegenPayload,
  type DiscussionPayload,
  type OpenSessionResult,
  type SessionTask,
  type Subscription,
} from "../api/chat";
import type { ActionForm, BootInfo, CliResult, CommandInfo, HistoryMessage, Layer, SessionSummary, SpecgraphResponse, StatePanel, WorkflowLogRow, WorkflowState, WorkflowStatus } from "../types/spec";
import { decomposeNotice } from "../logic/workflow";
import { trace } from "../logic/trace";

// ── modal / menu shapes ────────────────────────────────────────────────────

export interface ConfirmModalSpec {
  type: "confirm";
  title: string;
  desc: string;
  cmd: string;
  impact: string[];
  warn?: string;
  danger?: boolean;
  run: () => Promise<void>;
}

export interface EditorModalSpec {
  type: "editor";
  layer: Layer;
  rootChunkId: string;
  version: string;
  action: "add" | "modify";
  parent?: string;
}

export interface ResultModalSpec {
  type: "result";
  title: string;
  cmd: string;
  result: CliResult;
}

export interface VersionCreateModalSpec {
  type: "versionCreate";
}

/** 顶栏「说明」：两个场景与两种模式的用法。 */
export interface HelpModalSpec {
  type: "help";
}

/** M3 链式推进向导：以一个 chunk 为起点，串 FSD decompose → TDD details → codegen */
export interface ChainModalSpec {
  type: "chain";
  /** starting chunk id (usually a PRD requirement split); null = phase-guided */
  startCid: string | null;
}

/** 右键 FSD split「Decompose 子 FSD」：收集子根 id 与意图后走讨论直写（不再手填 editor） */
export interface ChildDesignModalSpec {
  type: "childDesign";
  parent: string;
  parentTitle: string;
}

/** 第九版本：主图命令表单弹层（服务端下发的 ActionForm；填表 → 装配 /ait 命令 → 交给对话执行） */
export interface CommandModalSpec {
  type: "command";
  form: ActionForm;
  /** 幂等 key（默认按表单标题） */
  key?: string;
}

/** 右击 FSD 功能块「继续设计 / 重新设计」时，它依赖的功能块（depends_on 提供方）还没设计完：
 *  不打开表单，提示先设计谁、按什么顺序。 */
export interface NoticeModalSpec {
  type: "notice";
  title: string;
  lines: string[];
  /** 建议设计顺序 [{id, waiting}]，waiting = 受波及待重新设计 / 尚未拆出子 FSD */
  order?: { id: string; waiting: boolean }[];
  /** 顺序里 waiting 项的文案（默认「（待重新设计）」/「（已设计）」） */
  orderLabels?: { waiting: string; done: string };
}

export type ModalState =
  | ConfirmModalSpec
  | EditorModalSpec
  | ResultModalSpec
  | VersionCreateModalSpec
  | HelpModalSpec
  | ChainModalSpec
  | ChildDesignModalSpec
  | CommandModalSpec
  | NoticeModalSpec;

export interface MenuEvent {
  clientX: number;
  clientY: number;
  preventDefault?: () => void;
}

/** 右键菜单：统一落到所属文件 id（服务端菜单矩阵按文件给出）；
 *  cid = 右击的是哪个功能块（文件级右键为空；服务端 designOrder.chunks 据此给出先后顺序）。 */
export interface MenuState {
  x: number;
  y: number;
  fid: string;
  cid?: string;
  /** 打开时刻：打开后 250ms 内的画布滚动不关闭（避免惯性滚动导致闪退） */
  at: number;
}

export interface ChatMsg {
  /** "cmd" = an /ait command card (or a tool call in history) */
  role: "me" | "ai" | "cmd";
  text: string;
  /** which input turn produced it (streaming updates replace the turn's messages) */
  turn?: number;
  cmd?: { display: string; state: "running" | "ok" | "err" | "confirm"; code?: string };
  /** needs_input: candidate values to fill into `usage` */
  options?: { usage: string | null; values: string[] };
  /** header of an injected AIT context block (history view) */
  injected?: string;
  /** 工作流执行记录：auto = 自动模式日志（[AUTO] 前缀，蓝色），result = 手动动作回执（绿色） */
  wf?: "auto" | "result";
}

export interface ChatState {
  sessionId: string | null;
  providerId: string | null;
  /** live = an open agent session; history = read-only transcript */
  mode: "live" | "history";
  title: string | null;
  layer: Layer | "codegen" | null;
  version: string | null;
  /** idle | opening | open-failed | degraded | discussing | drafting | committed | history */
  status: string;
  messages: ChatMsg[];
  draft: { markdown: string } | null;
  /** v3：draft 已直写版本工作区（draft_written 事件）——「确认」＝层 confirm 锁定，「不确认」＝discard */
  draftLanded: { layer: Layer; version: string; target: string; file: string | null } | null;
  /** 本轮结束但没有可写入的草稿（围栏缺失/未闭合/只是提问）→ 显示重出按钮 */
  draftMissing?: boolean;
  streaming: boolean;
  /** a turn was delivered but has produced nothing visible yet (占位气泡) */
  awaiting: boolean;
  /** latest server `progress` text (model thinking / core write), null = none */
  progress: string | null;
  /** "spec" (chunk 落盘闭环) | "codegen" (bundle → 代码直接写入 target_file) */
  kind: "spec" | "codegen";
  /** the session has an active discussion/codegen task */
  hasTask: boolean;
  codegen?: { targetFile: string | null; sha256: string | null };
  /** codegen 代码已落盘（项目根下 target_file） */
  codeWritten?: {
    targetFile: string;
    file: string;
    sha256: string;
    bytes: number;
    receiptOk: boolean;
  } | null;
}

export interface HistoryState {
  loading: boolean;
  items: SessionSummary[];
  error?: string;
}

export interface LastCmd {
  cmd: string;
  result: string;
  ok: boolean;
}

export interface ImpactState {
  target: string;
  impacted: string[];
  count: number;
  found: boolean;
  /** true while the closure query is in flight */
  loading: boolean;
}

/** 视觉对齐 UA：focus 子图 / 搜索命中 / 链式向导 tour 高亮（均为 chunk id 集合） */
export interface SearchState {
  query: string;
  results: string[];
}

/** boot/specgraph failure shown as the full-page error with a retry button */
export interface LoadError {
  code: string;
  error: string;
}

/** Center-stage tabs: 总览 is fixed, 工作流 / chunk 详情 are closable. */
export interface ConsoleTab {
  id: string;
  label: string;
  kind: "overview" | "workflow" | "detail";
  closable: boolean;
  cid?: string;
}

/** Draggable three-pane layout, persisted in localStorage. */
export interface ConsoleLayout {
  left: number;
  right: number;
  input: number;
}

export const DEFAULT_LAYOUT: ConsoleLayout = { left: 280, right: 380, input: 132 };
const LAYOUT_KEY = "ait-web.console-layout";
/** the live chat session survives a page reload (an in-flight turn keeps going
 *  on the agent side — without this the answer lands in an abandoned session) */
const CHAT_SESSION_KEY = "ait-web.chat-session";

export interface StoreValue {
  boot: BootInfo | null;
  spec: SpecgraphResponse | null;
  /** 开发版本的图（工作流差集/门禁的唯一数据源；不随预览视图切换而变）。
   * 没有开发版本时等于 spec（baseline）。 */
  devSpec: SpecgraphResponse | null;
  loadError: LoadError | null;
  retryBoot: () => Promise<void>;
  viewVersion: string;
  sel: { fid: string | null; cid: string | null };
  lastCmd: LastCmd | null;
  cmdCount: number;
  writeCount: number;
  menu: MenuState | null;
  modal: ModalState | null;
  chat: ChatState;
  sideTab: "tree" | "detail";
  impact: ImpactState | null;
  // focus / search / tour visual states (chunk ids)
  focusCid: string | null;
  search: SearchState;
  tourCids: string[];
  // console (plan.md): state panel / tabs / 仅显示 / tree search / layout
  statePanel: StatePanel | null;
  tabs: ConsoleTab[];
  activeTab: string;
  openWorkflow: () => void;
  openDetailTab: (cid: string) => void;
  closeTab: (id: string) => void;
  activateTab: (id: string) => void;
  /** null = all chunks visible; otherwise the applied 仅显示 chunk ids */
  visibleCids: string[] | null;
  filterMode: boolean;
  filterDraft: string[];
  treeQuery: string;
  setTreeQuery: (q: string) => void;
  beginFilter: () => void;
  toggleFilterItem: (kind: "layer" | "file" | "chunk", id: string) => void;
  setFilterDraftAll: (all: boolean) => void;
  applyFilter: () => void;
  cancelFilter: () => void;
  resetFilter: () => void;
  composerDraft: { text: string; nonce: number };
  fillComposer: (text: string) => void;
  layout: ConsoleLayout;
  setLayout: (patch: Partial<ConsoleLayout>) => void;
  resetLayout: () => void;
  toast: string | null;
  notify: (msg: string) => void;
  // derived
  devVersion: string | null;
  phase: string;
  devView: boolean;
  mergedView: boolean;
  readOnly: boolean;
  // actions
  select: (fid: string, cid: string | null, keepTab?: boolean) => void;
  setFocus: (cid: string | null) => void;
  setSearch: (query: string, results: string[]) => void;
  setTour: (cids: string[]) => void;
  setViewVersion: (v: string) => void;
  /** 可带显式版本（刚建成、视图正在切过去的新版本）；默认取当前 viewVersion */
  refresh: (version?: string) => Promise<void>;
  execAction: (args: string[], opts?: ExecActionOpts) => Promise<void>;
  /** 手填 chunk 落盘（仅 ChainWizard 的手填分支使用；右键菜单已不再提供该入口） */
  writeAction: (payload: WriteChunkPayload, impact: string[]) => Promise<void>;
  runImpact: (cid: string) => Promise<void>;
  clearImpact: () => void;
  /** 右键菜单统一入口：文件级与 split 行都落到所属文件 id */
  openMenu: (e: MenuEvent, fid: string, cid?: string) => void;
  closeMenu: () => void;
  openModal: (m: ModalState) => void;
  closeModal: () => void;
  // chat actions
  setSideTab: (t: "tree" | "detail") => void;
  newChat: () => Promise<string | null>;
  startDiscussion: (payload: DiscussionPayload) => Promise<string | null>;
  /** 发起讨论并自动发出第一轮提问（会话刚开、状态未渲染完也能投递） */
  startDiscussionAndAsk: (payload: DiscussionPayload, ask: string) => Promise<string | null>;
  startCodegen: (payload: CodegenPayload) => Promise<string | null>;
  runAcceptance: () => Promise<void>;
  acceptanceRunning: boolean;
  /** `sid` 用于会话刚创建、chatRef 尚未同步时显式指定目标会话 */
  sendChat: (text: string, sid?: string) => Promise<void>;
  /** 第九版本：主图装配的命令统一从这里投递到当前可见会话（唯一投递口 sendMessage）。
   *  `key` 用于幂等（执行中重复触发直接忽略并转圈）。 */
  submitCommand: (text: string, key?: string) => Promise<boolean>;
  /** STEP 1：建版本成功（boot 里出现 devVersion）后自动把视图切到新版本 */
  createVersion: (version: string) => Promise<boolean>;
  stopChat: () => void;
  commands: CommandInfo[];
  history: HistoryState | null;
  loadHistory: () => Promise<void>;
  viewHistory: (s: SessionSummary) => Promise<void>;
  resumeChat: () => Promise<void>;
  // 主图筛选（层 chip / 仅看本版本涉及）
  /** 当前显示的层；至少保留一层 */
  layerFilter: Layer[];
  toggleLayerFilter: (layer: Layer) => void;
  involvedOnly: boolean;
  setInvolvedOnly: (on: boolean) => void;
  // 右栏展开态与未读：有新消息时自动展开；用户手动最小化后只计数
  chatOpen: boolean;
  unread: number;
  /** 变化即请求展开右栏（Shell 监听） */
  chatNonce: number;
  markChatExpanded: () => void;
  markChatCollapsed: () => void;
  // plan1 v4 workflow：服务端是唯一真相，前端只渲染 state
  workflow: WorkflowStatus | null;
  refreshWorkflow: () => Promise<void>;
  workflowStep: (action: string, chunkId?: string) => Promise<boolean>;
  workflowChunk: (action: string, chunkId: string) => Promise<boolean>;
  setWorkflowMode: (mode: "manual" | "auto") => Promise<boolean>;
  /** 回退上一步：撤销最近一次阶段推进 */
  revertWorkflow: () => Promise<boolean>;
  /** 执行中的动作 key（第八版 #2：按钮幂等 + 等待旋转） */
  pending: string[];
  /** 该动作是否执行中（按钮幂等 + 等待旋转） */
  isBusy: (key: string) => boolean;
}

export interface ExecActionOpts {
  title?: string;
  desc?: string;
  impact?: string[];
  warn?: string;
  showResult?: boolean;
  resultTitle?: string;
}

/** Manual chunk content written through the editor modal.
 * v2.0: carried as the `/ait write` session command (was POST /api/write/chunk). */
export interface WriteChunkPayload {
  layer: "prd" | "fsd" | "tdd";
  rootChunkId: string;
  version: string;
  action: "add" | "modify";
  content: string;
  parent?: string;
}

const StoreContext = createContext<StoreValue | null>(null);

const WRITE_RE = /create|confirm|revert|merge|commit|decompose/;

/** 服务端状态不可用时的占位 WorkflowState（渲染层不必判空）。 */
const EMPTY_WORKFLOW_STATE: WorkflowState = {
  ok: false, version: null, phase: null, step: 0, sub: "idle", merged: false, busy: false,
  pendingCount: 0, missingCount: 0, involvedCount: 0, canRevertTo: null, actions: [], chunks: {}, menu: {},
  gate: { uncovered: 0, stale: 0, pending: 0, error: null, items: [], undeclared: [] }, nextFsd: null,
};
/** 刷新页面后回放到对话区的最近日志行数 */
const LOG_REPLAY = 20;
/** 日志去重集合的上限（服务端日志本身有界，这里只是防长期运行累积） */
const LOG_DEDUP_LIMIT = 4000;

/** Chinese hints for the server-side guard / bridge error codes. */
const CODE_HINTS: Record<string, string> = {
  WRITE_BUSY: "有写操作进行中，请等待其完成后重试",
  CLI_STILL_RUNNING: "写命令超时仍在后台执行（不会被强杀），完成前其它写操作会被拒绝",
  VERSION_NOT_WRITABLE: "该版本不是当前开发版本，只读",
  CLI_OUTPUT_TOO_LARGE: "CLI 输出超过上限（AIT_WEB_MAX_STDOUT_MB 可调）",
  CLI_UNAVAILABLE: "ait CLI 不可用",
  CLI_TIMEOUT: "CLI 执行超时，已终止",
  BUNDLE_CHECKSUM_MISMATCH: "codegen bundle 校验失败，请重新 prepare",
  TOOL_CALL_LIMIT: "只读工具调用次数超限，本轮已中止",
  TURN_IDLE_TIMEOUT: "模型长时间无输出，本轮已中止",
  TURN_TIMEOUT: "本轮超时，已中止",
  TURN_IN_PROGRESS: "上一轮对话仍在进行，请稍后再发",
  FORBIDDEN: "访问令牌缺失或失效",
  FORBIDDEN_ORIGIN: "跨源请求被拒绝",
  FORBIDDEN_HOST: "Host 不被信任",
  NETWORK_ERROR: "无法连接 ait-web 服务端",
  AGENT_UNAVAILABLE: "ait-agent 不可用（ait-web 无法连接 agent 服务）",
  AGENT_TIMEOUT: "ait-agent 响应超时",
  ADAPTER_UNAVAILABLE: "LLM adapter 不可用，对话降级（/ait 命令仍可执行）",
  SESSION_NOT_FOUND: "会话不存在或已释放",
  UNKNOWN_COMMAND: "命令不在白名单内（/ait help 查看）",
  CONTEXT_TOKEN_STALE: "讨论背景已漂移，草稿已作废",
  WORKFLOW_GATE_BLOCKED: "工作流门禁：右击 chunk 可查看当前不能执行的原因",
  RUN_ACTIVE: "正在执行中，请稍候",
  AUTO_ACTIVE: "自动执行中，由 AI 处理（关闭「自动执行」后可手动操作）",
  ALREADY_MERGED: "版本已合并（仅预览），写操作已禁用",
  NO_VERSION: "还没有开发版本：先创建版本",
  PRD_NOT_READY: "PRD 设计并锁定后才能开启自动执行",
  DISCARD_UNSUPPORTED: "版本工作区含命令行直建的 split 文件，无法自动丢弃：请手动删除未确认内容，或用 /ait version revert 后重建版本",
  CODEGEN_SKIPPED: "没有本版本改动涉及的 TDD，代码生成被跳过",
  PROJECT_INSIDE_FOREIGN_REPO: "项目根在另一个 git 仓内：confirm/merge 会提交外层仓，请先在项目根 git init",
};

export function codeHint(code?: string): string {
  return (code && CODE_HINTS[code]) || "";
}

/** 项目名 → `ait init --name` / chunk 根 id 可接受的形式（`[a-z0-9_-]{1,64}`）。 */
export function projectSlug(raw: string | null | undefined): string {
  const clean = (raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 64);
  return clean || "ait_project";
}

function resultText(res: CliResult): string {
  if (res.ok) return "ok · " + JSON.stringify(res.data).slice(0, 120);
  const hint = codeHint(res.code);
  return `${res.code ?? "ERROR"} · ${hint ? `${hint} · ` : ""}${res.error ?? ""}`.slice(0, 160);
}

/** commit failures that say nothing about the draft — never fed back to the agent */
const NOT_A_DRAFT_ERROR = new Set([
  "WRITE_BUSY",
  "CLI_STILL_RUNNING",
  "VERSION_NOT_WRITABLE",
  "CLI_UNAVAILABLE",
  "NETWORK_ERROR",
  "FORBIDDEN",
  "FORBIDDEN_ORIGIN",
  "FORBIDDEN_HOST",
  "AGENT_UNAVAILABLE",
  "AGENT_TIMEOUT",
  "SESSION_NOT_FOUND",
  "CONFIRM_REQUIRED",
]);

const EMPTY_CHAT: ChatState = {
  sessionId: null,
  providerId: null,
  mode: "live",
  title: null,
  layer: null,
  version: null,
  status: "idle",
  messages: [],
  draft: null,
  draftLanded: null,
  streaming: false,
  awaiting: false,
  progress: null,
  kind: "spec",
  hasTask: false,
  codeWritten: null,
};

function backgroundPatch(ev: BackgroundEvent): Partial<ChatState> {
  const t = ev.task;
  if (t.type === "codegen") {
    return {
      kind: "codegen",
      layer: "codegen",
      version: t.version,
      hasTask: true,
      codegen: { targetFile: t.targetFile ?? null, sha256: t.sha256 ?? null },
      codeWritten: null,
      draft: null,
      status: "discussing",
    };
  }
  return { kind: "spec", layer: t.layer as Layer, version: t.version, hasTask: true, codegen: undefined, codeWritten: null, draft: null, status: "discussing" };
}

function backgroundText(ev: BackgroundEvent): string {
  const t = ev.task;
  if (t.type === "codegen") {
    return (
      `codegen bundle 已注入（prepare → 服务端 sha256 已校验）：\n` +
      `TDD ${t.target} → target_file ${t.targetFile ?? "?"}（bundle ${t.bytes ?? "?"} bytes` +
      (t.truncatedAt ? `，注入时截断至 ${t.truncatedAt} 字符` : "，完整注入") +
      `）\n让 AI 依据 bundle 产出完整代码（code 围栏）；围栏内容会由服务端直接写入 target_file（项目根，project-docs 同级），AI 本身只读。`
    );
  }
  // spec-evolution/1 的 PRD：原始诉求尚未记录，服务端等用户的第一条消息再 analyze
  if (ev.awaitingRequest) {
    return (
      `PRD 讨论已开启，本版本还没有记录原始诉求：\n` +
      `目标 ${t.target}（${t.action ?? "?"}${t.parent ? ` · parent ${t.parent}` : ""}）\n` +
      `请直接说明这一版要做什么——你的第一条消息会作为原始诉求交给 ait-core 分析，讨论背景随后注入。`
    );
  }
  // 只有服务端真的回了 summary 才能声称「背景已注入」（不伪造本地状态）
  if (!ev.summary) {
    return (
      `⚠ 本轮没有拿到讨论背景（服务端未返回 prepare_discussion 摘要）：\n` +
      `目标 ${t.target}（${t.action ?? "?"}${t.parent ? ` · parent ${t.parent}` : ""}）\n` +
      `模型会在没有背景的情况下作答，草稿可能不合契约。`
    );
  }
  const anchors = ev.summary.anchors ?? [];
  return (
    `已拉取讨论背景（prepare_discussion → context_token 已绑定）：\n` +
    `目标 ${t.target}（${t.action ?? "?"}${t.parent ? ` · parent ${t.parent}` : ""}）· 锚点 ${anchors.length} 个` +
    (anchors.length ? `：${anchors.map((a) => a.id).join("、")}` : "") +
    (ev.summary.related?.length ? `\n关联 ${ev.summary.related.length} 个 chunk` : "")
  );
}

/** openSession({task}) result → the equivalent background event */
function backgroundOf(task: SessionTask, d: OpenSessionResult): BackgroundEvent {
  if (task.type === "codegen") {
    return {
      type: "background",
      task: { type: "codegen", layer: "codegen", version: task.version, target: task.tddRootChunkId, targetFile: d.targetFile, sha256: d.sha256, bytes: d.bytes, truncatedAt: d.truncatedAt },
      summary: null,
      cmd: d.cmd,
    };
  }
  return {
    type: "background",
    task: { type: "discussion", layer: task.layer, version: task.version, target: task.rootChunkId, action: task.action, parent: task.parent ?? null },
    summary: d.summary ?? null,
    ...(d.awaitingRequest ? { awaitingRequest: true } : {}),
    cmd: d.cmd,
  };
}

function historyMsg(h: HistoryMessage): ChatMsg {
  if (h.role === "user") return { role: "me", text: h.text, ...(h.injected ? { injected: h.injected } : {}) };
  if (h.role === "tool") return { role: "cmd", text: "", cmd: { display: h.text, state: "ok" } };
  return { role: "ai", text: h.text };
}

function resultSummary(command: string, data: unknown): string {
  if (command === "help" && data && typeof data === "object" && Array.isArray((data as { commands?: unknown }).commands)) {
    return (data as { commands: CommandInfo[] }).commands.map((c) => `${c.usage}\n    ${c.description}`).join("\n");
  }
  if (data === undefined || data === null) return "";
  const s = JSON.stringify(data, null, 2);
  return s.length > 1500 ? s.slice(0, 1500) + "\n…" : s;
}

function failTitle(prefix: string, res: CliResult): string {
  const hint = codeHint(res.code);
  return `${prefix} · ${res.code ?? ""}${hint ? `（${hint}）` : ""}`;
}

function loadErrorOf(res: { ok: boolean; code?: string; cause?: string | null; error?: string }): LoadError {
  const code = res.cause ? `${res.code ?? "ERROR"} / ${res.cause}` : (res.code ?? "ERROR");
  return { code, error: res.error || codeHint(res.code) || "未知错误" };
}

/** 空白项目（project-docs/ 尚未创建）不是故障，而是 init 的起点。 */
function isBlankRoot(r: { ok: boolean; cause?: string | null; error?: string }) {
  return !r.ok && (r.cause === "NOT_AT_PROJECT_ROOT" || /NOT_AT_PROJECT_ROOT/.test(r.error ?? ""));
}
function emptyBoot(b: { project?: string; projectRoot?: string }) {
  return {
    ok: true, project: b.project ?? "", projectRoot: b.projectRoot ?? "",
    aitBin: { bin: "ait-core", how: "node" },
    versions: { versions: [] }, state: { ok: false }, phase: null, devVersion: null,
  };
}
const emptySpec = (version: string) => ({ ok: true, version, files: [], edges: [] });

export function StoreProvider({ children }: { children: ReactNode }) {
  const [boot, setBoot] = useState<BootInfo | null>(null);
  const [spec, setSpec] = useState<SpecgraphResponse | null>(null);
  const [devSpec, setDevSpec] = useState<SpecgraphResponse | null>(null);
  const [viewVersion, setViewVersionState] = useState<string>("baseline");
  const [sel, setSel] = useState<{ fid: string | null; cid: string | null }>({ fid: null, cid: null });
  const [lastCmd, setLastCmd] = useState<LastCmd | null>(null);
  const [counts, setCounts] = useState({ cmd: 0, write: 0 });
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [modal, setModal] = useState<ModalState | null>(null);
  const [sideTab, setSideTab] = useState<"tree" | "detail">("tree");
  const [impact, setImpact] = useState<ImpactState | null>(null);
  const [focusCid, setFocusCid] = useState<string | null>(null);
  const [search, setSearchState] = useState<SearchState>({ query: "", results: [] });
  const [tourCids, setTourCids] = useState<string[]>([]);
  const [statePanel, setStatePanel] = useState<StatePanel | null>(null);
  const [tabs, setTabs] = useState<ConsoleTab[]>([
    { id: "overview", label: "总览", kind: "overview", closable: false },
  ]);
  const [activeTab, setActiveTab] = useState("overview");
  const [visibleCids, setVisibleCids] = useState<string[] | null>(null);
  const [filterMode, setFilterMode] = useState(false);
  const [filterDraft, setFilterDraft] = useState<string[]>([]);
  const [treeQuery, setTreeQueryState] = useState("");
  const [composerDraft, setComposerDraft] = useState({ text: "", nonce: 0 });
  const [toast, setToast] = useState<string | null>(null);
  /** plan1 v4 workflow：server 编排器状态（mode / run / 执行日志 / WorkflowState） */
  const [workflow, setWorkflow] = useState<WorkflowStatus | null>(null);
  const [layerFilter, setLayerFilter] = useState<Layer[]>(["prd", "fsd", "tdd"]);
  const [involvedOnly, setInvolvedOnlyState] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [unread, setUnread] = useState(0);
  const [chatNonce, setChatNonce] = useState(0);
  /** autoOpenChat：有新消息时自动展开对话框；用户点「最小化 »」后置 false（只计数） */
  const autoOpenChat = useRef(true);
  const chatOpenRef = useRef(false);
  /** 已镜像到对话区的执行日志 seq（服务端日志有界，按 seq 去重后只追加新行） */
  const logSeqs = useRef<Set<number>>(new Set());
  const logSynced = useRef(false);
  /** openMenu 置 1：随后的那次状态变化是「打开菜单」本身，不触发自动关闭 */
  const menuCause = useRef(0);
  const toastTimer = useRef<number | null>(null);
  const [layout, setLayoutState] = useState<ConsoleLayout>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "null");
      if (saved && typeof saved.left === "number" && typeof saved.right === "number" && typeof saved.input === "number") {
        return { ...DEFAULT_LAYOUT, ...saved };
      }
    } catch {
      // malformed preference → defaults
    }
    return DEFAULT_LAYOUT;
  });
  const [acceptanceRunning, setAcceptanceRunning] = useState(false);
  const [chat, setChat] = useState<ChatState>(EMPTY_CHAT);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [history, setHistory] = useState<HistoryState | null>(null);
  /** latest chat state for async handlers (avoids stale closures mid-stream) */
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const turnSeq = useRef(0);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const refreshTick = useRef(0);
  const impactCache = useRef<Map<string, ImpactState>>(new Map());
  const refreshWorkflowRef = useRef<() => Promise<void>>(() => Promise.resolve());
  /** 会话 SSE 监听器订阅后一直复用，闭包里的 refresh 停在订阅那一刻的 viewVersion
   *  （建版本前是 baseline）——事件驱动的刷新经 ref 取最新的 refresh。 */
  const refreshRef = useRef<(version?: string) => Promise<void>>(() => Promise.resolve());
  /** v2.1: the live session's event subscription (delivery + subscription model) */
  const subRef = useRef<{ sid: string; sub: Subscription; ready: Promise<unknown>; closed: boolean } | null>(null);
  /** v2.1: last seq seen for the current session — the afterSeq reconnect cursor */
  const lastSeqRef = useRef(0);
  /** 已应用到 UI 的最大 seq：同一条事件从多条 SSE / 重放重叠里再来一次时只渲染一次 */
  const seenSeqRef = useRef<{ sid: string; max: number }>({ sid: "", max: 0 });
  /** 最近一次 user_input（同文本短时间重复 = 重复投递，只保留一条气泡） */
  const lastInputRef = useRef<{ sid: string; text: string; at: number } | null>(null);
  /** v2.1: in-flight subscription creation per sid (Promise guard so a burst
   * of sends can never open two streams for one session) */
  const pendingSubRef = useRef<Map<string, Promise<Subscription>>>(new Map());
  /** per-turn render context — events drive the transcript */
  const turnCtx = useRef<{
    sid: string;
    turn: number;
    msgs: ChatMsg[];
    ai: ChatMsg | null;
    cards: Map<string, ChatMsg>;
    gotDraft: boolean;
    wrote: boolean;
    pendingConfirm: Extract<AgentStreamEvent, { type: "confirm_required" }> | null;
  } | null>(null);
  /** our own optimistic send (to skip the mirrored user_input event) */
  const lastSent = useRef<{ text: string } | null>(null);
  /** true while the backlog of a restored session is being replayed */
  const replayRef = useRef(false);
  /** per-turn inflight commit feedback guard */
  const commitFeedback = useRef(0);

  const devVersion = boot?.devVersion ?? null;
  const devView = viewVersion !== "baseline" && viewVersion === devVersion;
  const viewStatus = boot?.versions.versions.find((v) => v.version === viewVersion)?.status;
  const mergedView = viewVersion !== "baseline" && viewStatus === "merged";
  // 看的是已合入版本时，进度按该版本的终态显示：boot.phase 只描述当前开发版本，
  // 直接用它会让 merged 视图的 10 步进度归零。
  const phase = mergedView ? "merged" : (boot?.phase ?? "—");
  const readOnly = viewVersion !== devVersion;

  const noteCmd = useCallback((cmd: string, res: CliResult, write: boolean) => {
    setLastCmd({ cmd, result: resultText(res), ok: res.ok });
    setCounts((c) => ({ cmd: c.cmd + 1, write: c.write + (write ? 1 : 0) }));
  }, []);

  /** StatePanel (three-state chunk lists) drives the workflow tab. */
  const loadStatePanel = useCallback(async (v: string) => {
    const r = await info<{ ok: boolean; data?: StatePanel }>("state", { version: v });
    setStatePanel(r.ok && r.data ? r.data : null);
  }, []);

  const refresh = useCallback(async (version?: string) => {
    const tick = ++refreshTick.current;
    const v = version ?? viewVersion;
    const [b, s] = await Promise.all([getBoot(), getSpecgraph(v)]);
    if (tick !== refreshTick.current) return; // stale response
    // 空白项目：boot/graph 都因 NOT_AT_PROJECT_ROOT 失败，按空数据渲染 init 起点
    const blank = isBlankRoot(b);
    if (!b.ok && !blank) return setLoadError(loadErrorOf(b));
    if (!s.ok && !blank) return setLoadError(loadErrorOf(s));
    const nextBoot = b.ok ? b : emptyBoot(b);
    const nextSpec = s.ok ? s : emptySpec(v);
    setLoadError(null);
    setBoot(nextBoot);
    setSpec(nextSpec);
    // 工作流差集/门禁只看开发版本的图：视图切到别的版本时单独取一份
    const dev = nextBoot.devVersion;
    if (dev && dev !== v) {
      getSpecgraph(dev).then((d) => {
        if (tick === refreshTick.current) setDevSpec(d.ok ? d : emptySpec(dev));
      });
    } else {
      setDevSpec(dev ? nextSpec : null);
    }
    // a write may have removed/renamed chunks: drop stale 仅显示 ids
    setVisibleCids((cur) => {
      if (!cur) return cur;
      const alive = new Set(nextSpec.files.flatMap((f) => f.chunks.map((c) => c.id)));
      const next = cur.filter((id) => alive.has(id));
      return next.length ? next : null;
    });
    impactCache.current.clear(); // graph changed — impact closures are stale
    void loadStatePanel(v);
    // 图 / phase 刷新后联动重取工作流状态（晚绑定：refreshWorkflow 定义在下方，且它自身不再回调 refresh）
    void refreshWorkflowRef.current();
  }, [viewVersion, loadStatePanel]);
  // 渲染期赋值（与 refreshWorkflowRef 同做法）：viewVersion 一变，事件处理器就应拿到新的 refresh
  refreshRef.current = refresh;

  // initial boot (and retry); pick the developing version as default view
  const retryBoot = useCallback(async () => {
    setLoadError(null);
    const b = await getBoot();
    if (!b.ok && !isBlankRoot(b)) return setLoadError(loadErrorOf(b));
    const blank = isBlankRoot(b);
    const boot = b.ok ? b : emptyBoot(b);
    setBoot(boot);
    const initial = boot.devVersion ?? "baseline";
    setViewVersionState(initial);
    const s = await getSpecgraph(initial);
    if (!s.ok && !blank) return setLoadError(loadErrorOf(s));
    setSpec(s.ok ? s : emptySpec(initial));
    setDevSpec(boot.devVersion ? (s.ok ? s : emptySpec(initial)) : null);
    void loadStatePanel(initial);
  }, [loadStatePanel]);

  useEffect(() => {
    void retryBoot();
  }, [retryBoot]);

  // re-fetch the specgraph whenever the viewed version changes; cross-version
  // chunk ids differ, so drop detail tabs and reset 仅显示 / tree search.
  const setViewVersion = useCallback((v: string) => {
    setViewVersionState(v);
    setFocusCid(null);
    setSearchState({ query: "", results: [] });
    setVisibleCids(null);
    setFilterMode(false);
    setTreeQueryState("");
    setTabs((ts) => ts.filter((t) => t.kind !== "detail"));
    setActiveTab((cur) => (cur.startsWith("detail:") ? "overview" : cur));
    void getSpecgraph(v).then((s) => (s.ok ? setSpec(s) : setLoadError(loadErrorOf(s))));
    void loadStatePanel(v);
  }, [loadStatePanel]);

  // ── console state（docs/plan.md）：tabs / 仅显示 / tree search / layout ──

  const allCids = useCallback(
    () => (spec?.files ?? []).flatMap((f) => f.chunks.map((c) => c.id)),
    [spec],
  );

  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 4200);
  }, []);

  const openWorkflow = useCallback(() => {
    setTabs((ts) =>
      ts.some((t) => t.id === "workflow")
        ? ts
        : [...ts, { id: "workflow", label: "工作流", kind: "workflow" as const, closable: true }],
    );
    setActiveTab("workflow");
  }, []);

  const openDetailTab = useCallback((cid: string) => {
    const id = `detail:${cid}`;
    setTabs((ts) => {
      if (ts.some((t) => t.id === id)) return ts;
      const details = ts.filter((t) => t.kind === "detail");
      const base = details.length >= 6 ? ts.filter((t) => t.id !== details[0].id) : ts;
      return [...base, { id, label: `${cid.split(":").pop() ?? cid} · 详情`, kind: "detail" as const, closable: true, cid }];
    });
    setActiveTab(id);
  }, []);

  const closeTab = useCallback((id: string) => {
    setTabs((ts) => ts.filter((t) => t.id !== id));
    setActiveTab((cur) => (cur === id ? "overview" : cur));
  }, []);

  const activateTab = useCallback((id: string) => setActiveTab(id), []);

  const beginFilter = useCallback(() => {
    setFilterDraft(visibleCids ?? allCids());
    setFilterMode(true);
  }, [visibleCids, allCids]);

  const toggleFilterItem = useCallback(
    (kind: "layer" | "file" | "chunk", id: string) => {
      const fs = spec?.files ?? [];
      const ids =
        kind === "layer"
          ? fs.filter((f) => f.layer === id).flatMap((f) => f.chunks.map((c) => c.id))
          : kind === "file"
            ? (fs.find((f) => f.id === id)?.chunks ?? []).map((c) => c.id)
            : [id];
      setFilterDraft((cur) => {
        const next = new Set(cur);
        const allOn = ids.length > 0 && ids.every((x) => next.has(x));
        for (const x of ids) allOn ? next.delete(x) : next.add(x);
        return [...next];
      });
    },
    [spec],
  );

  const setFilterDraftAll = useCallback((all: boolean) => setFilterDraft(all ? allCids() : []), [allCids]);

  const applyFilter = useCallback(() => {
    if (filterDraft.length === 0) return notify("至少保留一个 chunk");
    setVisibleCids([...filterDraft]);
    setFilterMode(false);
    if (sel.cid && !filterDraft.includes(sel.cid)) {
      setSel({ fid: null, cid: null });
      setFocusCid(null);
    }
    notify(`已应用筛选：${filterDraft.length}/${allCids().length} 个 chunk`);
  }, [filterDraft, sel.cid, allCids, notify]);

  const cancelFilter = useCallback(() => {
    setFilterMode(false);
    setFilterDraft(visibleCids ?? allCids());
    notify("已取消，筛选保持不变");
  }, [visibleCids, allCids, notify]);

  const resetFilter = useCallback(() => {
    setVisibleCids(null);
    setFilterMode(false);
    setFilterDraft(allCids());
    notify("已重置「仅显示」");
  }, [allCids, notify]);

  const fillComposer = useCallback((text: string) => {
    setComposerDraft((d) => ({ text, nonce: d.nonce + 1 }));
  }, []);

  const setLayout = useCallback((patch: Partial<ConsoleLayout>) => {
    setLayoutState((cur) => {
      const next = { ...cur, ...patch };
      try {
        localStorage.setItem(LAYOUT_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable → layout still applies for this session
      }
      return next;
    });
  }, []);

  const resetLayout = useCallback(() => {
    setLayoutState(DEFAULT_LAYOUT);
    try {
      localStorage.removeItem(LAYOUT_KEY);
    } catch {
      // ignore
    }
    notify("布局已重置");
  }, [notify]);

  // v2.0: execAction / runAcceptance are session commands now —
  // defined with the chat section below (they need a live session to deliver to).

  // ── selection / focus / search / tour（视觉对齐 UA GraphView + NodeInfo）──
  //
  // 语义与 UA store 一致：普通选中即退出聚焦（selectNode → focusNodeId=null）；
  // 聚焦一个 chunk 同时选中它（setFocusNode → focus + selected）。

  const select = useCallback((fid: string, cid: string | null, keepTab = false) => {
    setSel({ fid, cid });
    // 选中自动切换到左侧详情 tab（NodeInfo 行为）；文件树内部点击 keepTab 停留在树
    if (!keepTab) setSideTab("detail");
    setFocusCid(null);
  }, []);

  const setFocus = useCallback(
    (cid: string | null) => {
      setFocusCid(cid);
      if (!cid) return;
      const owner = (spec?.files ?? []).find((f) => f.chunks.some((c) => c.id === cid));
      if (owner) {
        setSel({ fid: owner.id, cid });
        setSideTab("detail");
      }
    },
    [spec],
  );

  const setSearch = useCallback((query: string, results: string[]) => {
    setSearchState({ query, results });
  }, []);

  /** 树搜索：输入即更新全局 search 状态（主图 FileNode 的 hit 高亮依赖 search.results）。
   * 匹配口径与 SideTree.hit 一致：chunk id / 标题 / 所属文件 id。 */
  const setTreeQuery = useCallback(
    (q: string) => {
      setTreeQueryState(q);
      const kw = q.trim().toLowerCase();
      if (!kw) {
        setSearchState({ query: "", results: [] });
        return;
      }
      const results: string[] = [];
      for (const f of spec?.files ?? []) {
        const fid = f.id.toLowerCase();
        for (const c of f.chunks) {
          if (`${c.id} ${c.title} ${fid}`.toLowerCase().includes(kw)) results.push(c.id);
        }
      }
      setSearchState({ query: q, results });
    },
    [spec],
  );

  const setTour = useCallback((cids: string[]) => {
    setTourCids(cids);
  }, []);

  // ── impact 高亮（M3）：右键任意 split/文件 → CLI impact 闭包 → 图上黄色高亮 ──

  const runImpact = useCallback(
    async (cid: string) => {
      const cacheKey = `${devVersion ?? "baseline"}:${cid}`;
      const cached = impactCache.current.get(cacheKey);
      if (cached) {
        setImpact(cached);
        setLastCmd({ cmd: `ait impact ${cid}`, result: `缓存命中 · 受影响 ${cached.count} 个 chunk`, ok: true });
        return;
      }
      setImpact({ target: cid, impacted: [], count: 0, found: true, loading: true });
      const res = await getImpact(cid);
      if (!res.ok) {
        setImpact(null);
        setLastCmd({ cmd: res.cmd ?? `ait impact ${cid}`, result: `${res.code ?? "ERROR"} · ${res.error ?? ""}`.slice(0, 160), ok: false });
        return;
      }
      const state: ImpactState = {
        target: res.target ?? cid,
        impacted: res.impacted ?? [],
        count: res.count ?? 0,
        found: res.found ?? true,
        loading: false,
      };
      impactCache.current.set(cacheKey, state);
      setImpact(state);
      setLastCmd({
        cmd: res.cmd ?? `ait impact ${cid}`,
        result: state.found ? `受影响 ${state.count} 个 chunk` : "目标不存在于当前视图",
        ok: true,
      });
    },
    [devVersion],
  );

  const clearImpact = useCallback(() => setImpact(null), []);

  // ── chat：每个对话框 = ait-agent 的一个新会话（openSession）──────────────
  //
  // v2.0 交互模型：发送 = 投递（POST messages 只拿回执），执行产出由订阅流
  // （GET events SSE）驱动 UI——GUI 按钮与对话输入共用同一命令面。

  const setChatMsgs = useCallback((fn: (m: ChatMsg[]) => ChatMsg[]) => {
    setChat((c) => ({ ...c, messages: fn(c.messages) }));
  }, []);

  /** late-binding for sendChat (commit feedback loop) */
  const sendChatRef = useRef<((text: string) => Promise<void>) | null>(null);

  /** 自己发出的每条文本都先记进 lastSent —— 否则 agent 回显的 user_input 会被当成
   * “另一端输入”再渲染一条气泡（菜单/流水线命令以前没记，于是每执行一条命令多一条记录）。 */
  const sendCommand = useCallback(
    (sid: string, args: string[], opts: { confirmToken?: string } = {}) => {
      const full = opts.confirmToken ? [...args, "--confirm-token", opts.confirmToken] : args;
      lastSent.current = { text: commandText(full) };
      return sessionCommand(sid, args, opts);
    },
    [],
  );

  /** confirm_required from any end → the shared danger gateway (token replay) */
  const confirmModalFor = useCallback(
    (sid: string, ev: Extract<AgentStreamEvent, { type: "confirm_required" }>) => {
      setModal({
        type: "confirm",
        title: "危险操作确认",
        desc: ev.reason || "该命令为层级/版本级操作，影响面大于单个 chunk。",
        cmd: ev.display,
        impact: ev.impact.length ? ev.impact : ["影响范围见命令输出"],
        warn: "确认令牌一次性、先到先得；其他端先确认后本卡失效。",
        danger: true,
        run: async () => {
          if (!ev.confirmToken) return;
          await sendCommand(sid, ev.args, { confirmToken: ev.confirmToken });
        },
      });
    },
    [sendCommand],
  );

  /** v2.0: one session event → chat state. Works for every end of the session. */
  const handleChatEvent = useCallback(
    (sid: string, ev: AgentStreamEvent) => {
      const seq = (ev as { seq?: number }).seq;
      if (typeof seq === "number") {
        const seen = seenSeqRef.current;
        if (seen.sid !== sid) {
          seen.sid = sid;
          seen.max = 0;
        }
        // 幂等：同一条事件（同 seq）只应用一次——多条 SSE 端 / 重放与实时重叠时
        // 否则每个事件会被渲染 N 遍（“执行一次命令出现三条记录”）
        if (seq <= seen.max) return;
        seen.max = seq;
        lastSeqRef.current = seq; // reconnect cursor
      }
      if (chatRef.current.sessionId !== sid) return; // dialog replaced meanwhile
      if (ev.type === "progress") {
        // model reasoning / core write progress — only the placeholder text
        setChat((c) => (c.sessionId !== sid ? c : { ...c, progress: ev.message ?? null }));
        return;
      }
      // any other event means the turn produced something: drop the placeholder
      if (ev.type !== "user_input") {
        setChat((c) => (c.sessionId !== sid || (!c.awaiting && !c.progress) ? c : { ...c, awaiting: false, progress: null }));
      }
      const ctxOf = () => {
        if (turnCtx.current && turnCtx.current.sid === sid) return turnCtx.current;
        const turn = ++turnSeq.current;
        turnCtx.current = { sid, turn, msgs: [], ai: null, cards: new Map(), gotDraft: false, wrote: false, pendingConfirm: null };
        return turnCtx.current;
      };
      const flush = () => {
        const ctx = turnCtx.current;
        if (!ctx) return;
        const snapshot = ctx.msgs.map((m) => ({ ...m, cmd: m.cmd ? { ...m.cmd } : undefined }));
        setChat((c) => (c.sessionId !== ctx.sid ? c : { ...c, messages: [...c.messages.filter((m) => m.turn !== ctx.turn), ...snapshot] }));
      };
      const aiAppend = (s: string) => {
        const ctx = ctxOf();
        if (!ctx.ai) {
          ctx.ai = { role: "ai", text: "", turn: ctx.turn };
          ctx.msgs.push(ctx.ai);
        }
        ctx.ai.text += s;
        flush();
      };
      switch (ev.type) {
        case "user_input": {
          // 同一文本 2s 内再次到达 = 重复投递（多条 SSE / 重试），只保留第一条
          const now = Date.now();
          const prev = lastInputRef.current;
          const dup = !!prev && prev.sid === sid && prev.text === ev.text && now - prev.at < 2000;
          lastInputRef.current = { sid, text: ev.text, at: now };
          if (dup) return;
          // our own input is rendered optimistically in sendChat
          if (lastSent.current?.text === ev.text) {
            lastSent.current = null;
            return;
          }
          const turn = ++turnSeq.current;
          // a replay after reload re-renders our own past input, not another end
          const foreign = /^\/ait(\s|$)/.test(ev.text) ? `⌘（主图 / 自动执行）${ev.text}` : `↪（另一端输入）${ev.text}`;
          const text = replayRef.current ? ev.text : foreign;
          turnCtx.current = { sid, turn, msgs: [{ role: "me", text }], ai: null, cards: new Map(), gotDraft: false, wrote: false, pendingConfirm: null };
          setChat((c) => (c.sessionId !== sid ? c : { ...c, streaming: true }));
          flush();
          return;
        }
        case "busy": {
          const ctx = turnCtx.current;
          if (ctx && ctx.sid === sid) {
            const dead = ctx.turn;
            turnCtx.current = null;
            setChatMsgs((m) => m.filter((x) => x.turn !== dead)); // the rejected message never entered history
          }
          setChatMsgs((m) => [...m, { role: "ai", text: `⚠ ${ev.code ?? "TURN_IN_PROGRESS"} · ${ev.message ?? codeHint("TURN_IN_PROGRESS")}` }]);
          setChat((c) => (c.sessionId !== sid ? c : { ...c, streaming: false }));
          return;
        }
        case "confirm_resolved":
          // 已在任一端消费（例如编排器用一次性 token 重发同一命令）：清掉待确认态，
          // 避免 turn 结束时再弹出一张 token 已作废的确认卡
          if (turnCtx.current && turnCtx.current.sid === sid) turnCtx.current.pendingConfirm = null;
          setModal((mo) => (mo && mo.type === "confirm" ? null : mo));
          setChatMsgs((m) => [...m, { role: "ai", text: "✓ 该确认已被消费（先到先得），确认卡失效。" }]);
          return;
        case "text_delta":
          if (ev.text) aiAppend(ev.text);
          return;
        case "tool_use":
          aiAppend(`\n⚙ 调用工具 ${ev.name}…\n`);
          return;
        case "tool_denied":
          aiAppend(`\n⛔ 工具 ${ev.name} 已被只读白名单拒绝\n`);
          return;
        case "draft": {
          ctxOf().gotDraft = true;
          setChat((c) => (c.sessionId !== sid ? c : { ...c, draft: { markdown: ev.markdown }, codeWritten: null, draftMissing: false, draftLanded: null, status: "drafting" }));
          return;
        }
        case "draft_written": {
          // v3 第 5 条：草稿已直写版本工作区——「确认」＝工作流条点锁定（层 confirm），
          // 「不采纳」＝丢弃未确认内容（discard 重放原语，server 编排）
          aiAppend(`\n✓ 草稿已直写 ${ev.data?.file ?? "版本工作区"}\n`);
          setChat((c) =>
            c.sessionId !== sid
              ? c
              : {
                  ...c,
                  draftLanded: {
                    layer: (ev.layer as Layer | undefined) ?? "prd",
                    version: ev.version ?? c.version ?? "",
                    target: ev.target ?? "",
                    file: ev.data?.file ?? null,
                  },
                  status: "committed",
                },
          );
          void refreshRef.current();
          return;
        }
        case "code_written": {
          // 代码已由服务端写入 target_file（项目根）：不需要用户复制/采纳
          aiAppend(`\n✓ 代码已写入 ${ev.targetFile}（${ev.bytes} 字节 · sha256 ${ev.sha256.slice(0, 12)}…）${ev.receipt && ev.receipt.ok === false ? `\n⚠ 生成回执未登记：${ev.receipt.code ?? ""} ${ev.receipt.error ?? ""}` : ""}\n`);
          setChat((c) =>
            c.sessionId !== sid
              ? c
              : {
                  ...c,
                  draft: null,
                  draftMissing: false,
                  status: "committed",
                  codeWritten: {
                    targetFile: ev.targetFile,
                    file: ev.file,
                    sha256: ev.sha256,
                    bytes: ev.bytes,
                    receiptOk: !(ev.receipt && ev.receipt.ok === false),
                  },
                },
          );
          return;
        }
        case "draft_missing": {
          // 静默失败会让人以为"草稿丢了"：说清原因并给出重出入口
          aiAppend(`\n⚠ 本轮没有可写入的草稿${ev.text ? `：${ev.text}` : ""}。\n点下方「重新生成草稿」让 AI 按 4 反引号围栏重出一版；如果它是在等你澄清，直接在输入框回答即可。`);
          setChat((c) => (c.sessionId !== sid ? c : { ...c, draftMissing: true }));
          return;
        }
        case "done": {
          const ctx = turnCtx.current;
          const shown = ctx?.ai?.text ?? "";
          // pi sends the full final assistant message in done.text; text_delta
          // already streamed it, unless the turn died before answering.
          const finalText = (ev.text ?? "").trim();
          if (finalText && !shown.includes(finalText)) aiAppend(`\n${finalText}\n`);
          if (ev.aborted) aiAppend("\n⚠ 本轮已中止（/ait abort 或轮次保护），未产出完整讨论。\n");
          else if (ev.isError && !shown.includes("⚠")) aiAppend("\n⚠ 模型调用失败，本轮未产出完整讨论。\n");
          if (ctx?.ai && !ctx.ai.text.trim()) {
            ctx.ai.text = "（无回复）";
            flush();
          }
          setChat((c) => (c.sessionId !== sid ? c : { ...c, streaming: false, status: c.status === "drafting" ? "drafting" : c.hasTask ? "discussing" : c.status }));
          const wrote = !!ctx?.wrote;
          const confirmEv = ctx?.pendingConfirm ?? null;
          turnCtx.current = null;
          if (wrote) void refreshRef.current();
          if (confirmEv) confirmModalFor(sid, confirmEv);
          return;
        }
        case "error":
          aiAppend(`\n⚠ ${ev.code ? `${ev.code} · ` : ""}${ev.message}`);
          return;
        case "command_started": {
          const ctx = ctxOf();
          const card: ChatMsg = { role: "cmd", text: "", turn: ctx.turn, cmd: { display: ev.display, state: "running" } };
          ctx.msgs.push(card);
          ctx.cards.set(ev.command, card);
          ctx.ai = null;
          flush();
          return;
        }
        case "command_result": {
          const ctx = ctxOf();
          let card = ctx.cards.get(ev.command);
          if (!card) {
            card = { role: "cmd", text: "", turn: ctx.turn, cmd: { display: ev.cmd ?? `ait ${ev.command}`, state: "running" } };
            ctx.msgs.push(card);
          }
          card.cmd = { display: ev.cmd ?? card.cmd!.display, state: ev.ok ? "ok" : "err", code: ev.code };
          card.text = ev.ok
            ? resultSummary(ev.command, ev.data)
            : `${ev.code ?? "ERROR"}${codeHint(ev.code) ? ` · ${codeHint(ev.code)}` : ""}${ev.error ? ` · ${ev.error}` : ""}`;
          // a prepare-only create persists no chunk: do not count it as a write
          const prepareOnly = typeof ev.data === "object" && ev.data !== null && "prepare" in ev.data;
          const write = WRITE_RE.test(ev.command) && !prepareOnly;
          if (ev.command !== "help") noteCmd(card.cmd.display, { ok: ev.ok, data: ev.data, code: ev.code, error: ev.error }, write);
          if (ev.ok && write) ctx.wrote = true;
          // 手输 /ait version create 建版本：视图跟着切到新版本，并按新版本重取图
          // （否则主图一直停在 baseline 的图上，直到用户刷新页面）
          const createdData =
            ev.ok && ev.command === "version create" && typeof ev.data === "object" && ev.data !== null && "version" in ev.data ? ev.data : null;
          const created = typeof createdData?.version === "string" ? createdData.version : null;
          if (created) setViewVersion(created);
          // v2.1：command_result.phase 是工作流进度的唯一驱动，重取 state/graph。
          if (ev.ok && (ev.phase || created)) void refreshRef.current(created ?? undefined);
          ctx.ai = null;
          flush();
          if (ev.command === "acceptance run") {
            setAcceptanceRunning(false);
            setModal({
              type: "result",
              title: ev.ok ? "验收通过（acceptance run）" : failTitle("验收失败", { ok: false, code: ev.code, error: ev.error, data: ev.data }),
              cmd: ev.cmd ?? "ait acceptance run",
              result: { ok: ev.ok, code: ev.code, error: ev.error, data: ev.data, durationMs: ev.durationMs },
            });
          }
          if (ev.command === "commit" && chatRef.current.sessionId === sid) {
            if (ev.ok) {
              setChat((c) => (c.sessionId !== sid ? c : { ...c, draft: null, status: "committed", messages: [...c.messages, { role: "ai", text: `✅ 已写入版本工作区。\n下一步：继续讨论修改，或输入 /ait ${c.layer ?? "fsd"} confirm 冻结本层（需二次确认）。` }] }));
            } else if (ev.code && !NOT_A_DRAFT_ERROR.has(ev.code) && commitFeedback.current < 3) {
              // 校验失败 → 纠错消息注入对话（agent 修正草稿）
              commitFeedback.current++;
              setChat((c) => (c.sessionId !== sid ? c : { ...c, draft: null, status: "discussing" }));
              void sendChatRef.current?.(
                `[AIT 校验失败 · ${ev.code}] ${ev.error ?? ""}\n请根据上述错误修正草稿，并重新输出完整的 \`\`\`\`ait-chunk 围栏草稿（外层 4 反引号）。`,
              );
            } else if (ev.code && NOT_A_DRAFT_ERROR.has(ev.code)) {
              setModal({ type: "result", title: failTitle("落盘未执行", { ok: false, code: ev.code, error: ev.error }), cmd: "ait commit", result: { ok: false, code: ev.code, error: ev.error } });
            }
          }
          return;
        }
        case "background": {
          const ctx = ctxOf();
          setChat((c) => (c.sessionId !== sid ? c : { ...c, ...backgroundPatch(ev) }));
          const text = backgroundText(ev);
          // turn is required: flush() only replaces messages carrying this
          // turn id, so an untagged message would be re-appended on every
          // subsequent event (the duplicated "已拉取讨论背景" bubbles).
          if (chatRef.current.messages.at(-1)?.text !== text) ctx.msgs.push({ role: "ai", text, turn: ctx.turn });
          ctx.ai = null;
          flush();
          setLastCmd({ cmd: ev.cmd ?? "", result: ev.task.type === "codegen" ? "bundle 注入成功" : "讨论背景已注入", ok: true });
          return;
        }
        case "confirm_required": {
          const ctx = ctxOf();
          const card = ctx.cards.get(ev.command);
          if (card) {
            card.cmd = { ...card.cmd!, display: ev.display, state: "confirm" };
            card.text = `需二次确认${ev.reason ? ` · ${ev.reason}` : ""}（token 一次性）`;
          }
          ctx.pendingConfirm = ev;
          flush();
          return;
        }
        case "needs_input": {
          const ctx = ctxOf();
          ctx.msgs.push({ role: "ai", text: ev.message, turn: ctx.turn, options: { usage: ev.usage ?? null, values: ev.options } });
          ctx.ai = null;
          flush();
          return;
        }
      }
    },
    [noteCmd, refresh, setChatMsgs, confirmModalFor],
  );

  /** v2.1: keep exactly one event subscription for the live chat session.
   * Returns a promise that resolves once the agent's `ready` event arrived —
   * senders await it so a message can never race the subscription. A dropped
   * stream reconnects with afterSeq = the last seen seq (the agent replays
   * atomically, duplicates are collapsed by turnId/offset in chat.ts). */
  const ensureSubscription = useCallback(
    (sid: string, opts: { afterSeq?: number } = {}): Promise<unknown> => {
      const cur = subRef.current;
      if (cur?.sid === sid && !cur.closed) return cur.ready;
      const pending = pendingSubRef.current.get(sid);
      if (pending) return pending.then((sub) => sub.ready);
      // first connect / restore (opts.afterSeq) vs reconnect (last seen seq)
      const afterSeq = opts.afterSeq ?? (cur?.sid === sid ? lastSeqRef.current : undefined);
      // 同一会话最多一条 SSE：旧端（含已标记 closed 的）先关掉再连，
      // 否则两条流并存会让每个事件渲染两遍
      if (cur) {
        cur.sub.close();
        subRef.current = null;
      }
      const attempt = subscribeSession(sid, (ev) => handleChatEvent(sid, ev), { afterSeq }).then((sub) => {
        pendingSubRef.current.delete(sid);
        void sub.done.then(() => {
          if (subRef.current?.sub === sub) subRef.current.closed = true;
          // network drop while this dialog is still open → reconnect (with the cursor)
          if (chatRef.current.sessionId === sid) {
            setTimeout(() => {
              const me = subRef.current;
              if (chatRef.current.sessionId === sid && (!me || me.sub === sub || me.closed)) {
                void ensureSubscription(sid);
              }
            }, 1000);
          }
        });
        if (chatRef.current.sessionId === sid) {
          const prev = subRef.current;
          if (prev && prev.sub !== sub) prev.sub.close();
          subRef.current = { sid, sub, ready: sub.ready, closed: false };
          return sub;
        }
        sub.close();
        return sub;
      });
      pendingSubRef.current.set(sid, attempt);
      return attempt.then((sub) => sub.ready);
    },
    [handleChatEvent],
  );

  /** Leaving the current dialog: drop its subscription, release its live
   * session (ait-agent keeps the history). */
  const retireChat = useCallback(() => {
    subRef.current?.sub.close();
    subRef.current = null;
    lastSeqRef.current = 0;
    seenSeqRef.current = { sid: "", max: 0 };
    lastInputRef.current = null;
    turnCtx.current = null;
    replayRef.current = false;
    try {
      localStorage.removeItem(CHAT_SESSION_KEY);
    } catch {
      // storage unavailable → restore simply won't happen
    }
    const cur = chatRef.current;
    if (cur.sessionId && cur.mode === "live") void closeSession(cur.sessionId);
  }, []);

  const openChat = useCallback(async (payload?: SessionTask | { resumeOf: string }): Promise<string | null> => {
    retireChat();
    setChat({ ...EMPTY_CHAT, status: "opening" });
    const task = payload && "type" in payload ? payload : undefined;
    const d = await openSession(payload);
    if (!d.ok || !d.sessionId) {
      setChat({ ...EMPTY_CHAT, status: "open-failed" });
      setModal({
        type: "result",
        title: failTitle(task ? (task.type === "codegen" ? "codegen 会话创建失败" : "发起讨论失败") : "打开会话失败", d),
        cmd: d.cmd ?? "POST /api/chat/sessions",
        result: { ok: false, error: d.error, code: d.code, stage: d.stage },
      });
      return null;
    }
    const degraded = !d.agentStarted;
    const base: ChatState = {
      ...EMPTY_CHAT,
      sessionId: d.sessionId,
      providerId: d.provider ?? null,
      title: d.session?.title ?? null,
      status: degraded ? "degraded" : "idle",
    };
    const msgs: ChatMsg[] = [];
    if (task) {
      const ev = backgroundOf(task, d);
      Object.assign(base, backgroundPatch(ev));
      if (degraded) base.status = "degraded";
      msgs.push({ role: "ai", text: backgroundText(ev) });
      setLastCmd({
        cmd: d.cmd ?? "",
        result:
          task.type === "codegen"
            ? `bundle 注入成功 · target ${d.targetFile ?? "?"}`
            : d.summary
              ? `讨论背景已注入 · ${d.summary.anchors?.length ?? 0} anchors`
              : "未拿到讨论背景（服务端未返回 summary）",
        ok: task.type === "codegen" || !!d.summary,
      });
    }
    if (degraded) msgs.push({ role: "ai", text: `⚠ ${codeHint("ADAPTER_UNAVAILABLE")}` });
    const next = { ...base, messages: msgs };
    setChat(next);
    // 同步 ref：紧接着调用 sendChat 时 setChat 还没重渲染，事件也按 sessionId 过滤
    chatRef.current = next;
    ensureSubscription(d.sessionId);
    return d.sessionId;
  }, [retireChat, ensureSubscription]);

  /** 刷新/重开控制台：回到刷新前的 live 会话，而不是新开一个。
   * 断线期间产生的事件仍在 agent 的 eventLog 里 → afterSeq=0 全量回放重建
   * 整段对话（含草稿）；已释放/已关闭的会话则回退到新会话。 */
  const restoreChat = useCallback(async (): Promise<boolean> => {
    let sid: string | null = null;
    try {
      const saved = JSON.parse(localStorage.getItem(CHAT_SESSION_KEY) ?? "null") as { sessionId?: string } | null;
      if (typeof saved?.sessionId === "string" && saved.sessionId) sid = saved.sessionId;
    } catch {
      // malformed value → fall through to a fresh chat
    }
    if (!sid) return false;
    const r = await getSessionInfo(sid);
    const s = r.ok ? r.session : undefined;
    if (!s || !s.live || s.agentStarted === false) {
      try {
        localStorage.removeItem(CHAT_SESSION_KEY);
      } catch {
        // storage unavailable
      }
      return false;
    }
    subRef.current?.sub.close();
    subRef.current = null;
    lastSeqRef.current = 0;
    seenSeqRef.current = { sid: "", max: 0 };
    lastInputRef.current = null;
    turnCtx.current = null;
    replayRef.current = true; // replayed user_input is our own past input
    const running = !!s.turnActive;
    setChat({
      ...EMPTY_CHAT,
      sessionId: sid,
      providerId: boot?.agentProvider?.id ?? null,
      title: s.title ?? null,
      status: running ? "discussing" : (s.status ?? "idle"),
      hasTask: s.kind !== "chat",
      kind: s.kind === "codegen" ? "codegen" : "spec",
      layer: s.kind === "codegen" ? "codegen" : ((s.layer as Layer | null) ?? null),
      version: s.version ?? null,
      streaming: running,
      awaiting: running,
    });
    ensureSubscription(sid, { afterSeq: 0 });
    notify(running ? "已恢复上一次对话（上一轮仍在执行，结果会继续输出）" : "已恢复上一次对话");
    return true;
  }, [boot, ensureSubscription, notify]);

  const newChat = useCallback(() => openChat(), [openChat]);

  const startDiscussion = useCallback(
    (payload: DiscussionPayload) => openChat({ type: "discussion", ...payload }),
    [openChat],
  );

  const startCodegen = useCallback(
    (payload: CodegenPayload) => openChat({ type: "codegen", ...payload }),
    [openChat],
  );

  /** the live session survives reloads (restoreChat reads it back) */
  useEffect(() => {
    if (!boot || chat.mode !== "live" || !chat.sessionId) return;
    try {
      localStorage.setItem(CHAT_SESSION_KEY, JSON.stringify({ sessionId: chat.sessionId }));
    } catch {
      // storage unavailable → restore simply won't happen
    }
  }, [boot, chat.mode, chat.sessionId]);

  // the chat panel is always visible on the right: on boot, reattach to the
  // session a reload interrupted, otherwise open the first one
  /** 第九版本：把当前可见会话登记给工作流编排器（只登记 id；会话失效时服务端自动回退隐藏会话）。 */
  useEffect(() => {
    if (chat.mode !== "live" || !chat.sessionId) return;
    void registerWorkflowSession(chat.sessionId).catch(() => {});
  }, [chat.mode, chat.sessionId]);

  const bootedRef = useRef(false);
  useEffect(() => {
    if (!boot || bootedRef.current) return;
    bootedRef.current = true;
    void (async () => {
      const restored = await restoreChat();
      if (!restored && !chatRef.current.sessionId) await openChat();
    })();
  }, [boot, restoreChat, openChat]);

  // command catalogue for slash completion (once the agent is reachable)
  useEffect(() => {
    if (!boot) return;
    void listCommands().then((r) => r.ok && r.commands && setCommands(r.commands));
  }, [boot]);

  // ── GUI actions as session commands (v2.0: the former /api/exec,
  //    /api/write/chunk and /api/acceptance/run bypasses) ────────────────────

  /** a command needs a live session: reuse the current one or open a fresh one */
  const ensureCommandSession = useCallback(async (): Promise<string | null> => {
    const cur = chatRef.current;
    if (cur.sessionId && cur.mode === "live") return cur.sessionId;
    return openChat();
  }, [openChat]);

  /** menu / pipeline / wizard actions → `/ait <args>` in the current session */
  const execAction = useCallback(
    async (args: string[], _opts: ExecActionOpts = {}) => {
      const sid = await ensureCommandSession();
      if (!sid) return;
      const res = await sendCommand(sid, args);
      if (!res.ok && res.code !== "TURN_IN_PROGRESS") {
        setModal({ type: "result", title: failTitle("执行失败", { ok: false, code: res.code, error: res.error }), cmd: commandText(args), result: { ok: false, code: res.code, error: res.error } });
      }
    },
    [ensureCommandSession],
  );

  /** editor modal → `/ait write …` (was POST /api/write/chunk) */
  const writeAction = useCallback(
    async (payload: WriteChunkPayload, _impact: string[]) => {
      const sid = await ensureCommandSession();
      if (!sid) return;
      const args = [
        "write",
        payload.layer,
        payload.rootChunkId,
        "--version",
        payload.version,
        "--action",
        payload.action,
        ...(payload.parent ? ["--parent", payload.parent] : []),
        "--content",
        payload.content,
      ];
      const res = await sendCommand(sid, args);
      if (!res.ok && res.code !== "TURN_IN_PROGRESS") {
        setModal({ type: "result", title: failTitle("落盘未执行", { ok: false, code: res.code, error: res.error }), cmd: commandText(args), result: { ok: false, code: res.code, error: res.error } });
      }
    },
    [ensureCommandSession, sendCommand],
  );

  /** acceptance run → `/ait acceptance run`（结果由 command_result 事件呈现） */
  const runAcceptance = useCallback(async () => {
    if (acceptanceRunning) return;
    const sid = await ensureCommandSession();
    if (!sid) return;
    setAcceptanceRunning(true);
    const res = await sendCommand(sid, ["acceptance", "run"]);
    if (!res.ok && res.code !== "TURN_IN_PROGRESS") {
      setAcceptanceRunning(false);
      setModal({ type: "result", title: failTitle("验收失败", { ok: false, code: res.code, error: res.error }), cmd: "ait acceptance run", result: { ok: false, code: res.code, error: res.error } });
    }
  }, [acceptanceRunning, ensureCommandSession, sendCommand]);

  /** v2.0 send = deliver for a receipt; the events stream drives the UI.
   * `sidArg` = 刚 openChat 出来的新会话（此时 chatRef 刚同步，事件路由已就绪）。 */
  const sendChat = useCallback(
    async (text: string, sidArg?: string) => {
      const cur = chatRef.current;
      const sid = sidArg ?? cur.sessionId;
      if (!sid || (!sidArg && cur.mode !== "live")) {
        setChatMsgs((m) => [
          ...m,
          { role: "ai", text: cur.mode === "history" ? "这是历史会话（只读），点击「继续对话」后再发送。" : "会话尚未打开，请点击「新对话」。" },
        ]);
        return;
      }
      if (!sidArg && cur.streaming) return;
      const turn = ++turnSeq.current;
      const me: ChatMsg = { role: "me", text, turn };
      turnCtx.current = { sid, turn, msgs: [me], ai: null, cards: new Map(), gotDraft: false, wrote: false, pendingConfirm: null };
      lastSent.current = { text };
      replayRef.current = false;
      // awaiting=true renders the "思考中" placeholder immediately — a long
      // reasoning phase otherwise looks like a frozen dialog
      setChat((c) => (c.sessionId !== sid ? c : { ...c, streaming: true, awaiting: true, progress: null, draftMissing: false }));
      setChatMsgs((m) => [...m, me]);
      // wait for the subscription's ready event so the delivery cannot race it
      await ensureSubscription(sid);
      const res = await sendMessage(sid, { text });
      if (!res.ok) {
        // busy / rejected — the busy event also arrives via the subscription
        setChat((c) => (c.sessionId !== sid ? c : { ...c, streaming: false, awaiting: false, progress: null }));
        if (res.code !== "TURN_IN_PROGRESS") {
          setChatMsgs((m) => [
            ...m.filter((x) => x.turn !== turn),
            { role: "ai", text: `⚠ ${res.code ?? "ERROR"} · ${res.error ?? codeHint(res.code)}`, turn },
          ]);
        }
        return;
      }
    },
    [ensureSubscription, setChatMsgs, setViewVersion],
  );
  sendChatRef.current = sendChat;

  // ── 第八版 #2：动作幂等——同一 key 执行中再次触发直接忽略（不重复发请求）；
  //    执行期间 pending 含该 key，按钮据此禁用并显示等待旋转 ──
  const pendingRef = useRef(new Set<string>());
  const [pending, setPending] = useState<string[]>([]);
  const runOnce = useCallback(async <T,>(key: string, fn: () => Promise<T>): Promise<T | undefined> => {
    if (pendingRef.current.has(key)) return undefined;
    pendingRef.current.add(key);
    setPending([...pendingRef.current]);
    try {
      return await fn();
    } finally {
      pendingRef.current.delete(key);
      setPending([...pendingRef.current]);
    }
  }, []);

  /** STEP 1：建版本，并在 boot 里真的出现该开发版本后把视图切过去
   * （server phase / devVersion 是唯一真源；切早了会拿不存在的版本去查图）。 */
  const createVersion = useCallback(
    (version: string): Promise<boolean> =>
      runOnce(
        "create-version",
        async () => {
          await sendChat(`/ait version create ${version}`);
          for (let i = 0; i < 12; i++) {
            await new Promise((r) => window.setTimeout(r, 500));
            const b = await getBoot();
            if (b.ok && b.devVersion === version) {
              await refresh();
              setViewVersion(version);
              return true;
            }
          }
          await refresh();
          return false;
        },
      ).then((ok) => ok ?? false),
    [sendChat, refresh, setViewVersion, runOnce],
  );

  /** 发起讨论 + 立刻投递第一轮提问（方案设计启动器的「开始设计」）。
   * 两步都在 store 内完成，避免 UI 层拿到 sid 后要自己等跳转/去重。 */
  const startDiscussionAndAsk = useCallback(
    async (payload: DiscussionPayload, ask: string) => {
      const sid = await openChat({ type: "discussion", ...payload });
      if (!sid) return null;
      await sendChat(ask, sid);
      return sid;
    },
    [openChat, sendChat],
  );

  /** v2.0 stop = deliver the `/ait abort` control command (jumps the queue,
   * never enters history). Dropping the subscription would NOT stop the turn. */
  const stopChat = useCallback(() => {
    const cur = chatRef.current;
    if (!cur.sessionId || cur.mode !== "live") return;
    void sendCommand(cur.sessionId, ["abort"]);
  }, [sendCommand]);

  // ── history：列表与记录均来自 ait-agent（LLM session 存储），web 不记录 ──

  const loadHistory = useCallback(async () => {
    setHistory((h) => ({ loading: true, items: h?.items ?? [] }));
    const r = await listSessions();
    setHistory({
      loading: false,
      items: r.sessions ?? [],
      ...(r.ok ? {} : { error: `${r.code ?? "ERROR"} · ${r.error ?? ""}` }),
    });
  }, []);

  const viewHistory = useCallback(
    async (s: SessionSummary) => {
      const cur = chatRef.current;
      if (cur.sessionId === s.id) return;
      const r = await getSessionMessages(s.id);
      if (!r.ok) {
        setModal({ type: "result", title: failTitle("读取历史会话失败", r), cmd: `GET /api/chat/sessions/${s.id}/messages`, result: r });
        return;
      }
      retireChat();
      setChat({
        ...EMPTY_CHAT,
        sessionId: s.id,
        mode: "history",
        status: "history",
        title: s.title,
        version: s.meta.version ?? null,
        layer: s.meta.kind === "codegen" ? "codegen" : ((s.meta.layer as Layer | undefined) ?? null),
        kind: s.meta.kind === "codegen" ? "codegen" : "spec",
        messages: (r.messages ?? []).map(historyMsg),
      });
    },
    [retireChat],
  );

  /** v2.0 继续对话：openSession({resumeOf})（原 POST /:id/resume）+ 订阅事件流 */
  const resumeChat = useCallback(async () => {
    const cur = chatRef.current;
    if (cur.mode !== "history" || !cur.sessionId) return;
    const r = await openSession({ resumeOf: cur.sessionId });
    if (!r.ok) {
      setModal({ type: "result", title: failTitle("继续会话失败", r), cmd: `POST /api/chat/sessions/${cur.sessionId} (resumeOf)`, result: r });
      return;
    }
    const degraded = r.session?.agentStarted === false;
    let patch: Partial<ChatState> = { mode: "live", status: degraded ? "degraded" : "idle", hasTask: false, kind: "spec", layer: null };
    const extra: ChatMsg[] = [];
    if (r.background) {
      patch = { ...patch, ...backgroundPatch(r.background) };
      extra.push({ role: "ai", text: `已继续历史会话（旧 context_token 作废，已重新获取）。\n${backgroundText(r.background)}` });
    } else {
      extra.push({ role: "ai", text: `已继续历史会话。${r.warning ? `\n⚠ ${r.warning}` : ""}` });
    }
    setChat((c) => (c.sessionId !== cur.sessionId ? c : { ...c, ...patch, messages: [...c.messages, ...extra] }));
    ensureSubscription(cur.sessionId);
  }, [ensureSubscription]);

  // ── plan1 v4 workflow：服务端是唯一真相，前端只渲染 state ─────────────────

  /** 执行日志行 → 对话区消息（自动模式的行带 [AUTO] 前缀） */
  const logLine = (r: WorkflowLogRow) => `${r.auto ? "[AUTO] " : ""}${r.ok ? "✓" : "✗"} ${r.stage} · ${r.action}${r.detail ? ` · ${r.detail}` : ""}`;

  /** 把服务端日志按 seq 增量镜像到对话区；右栏最小化时计未读，未手动最小化过则自动展开 */
  const mirrorLog = useCallback((rows: WorkflowLogRow[]) => {
    const fresh = rows.filter((r) => !logSeqs.current.has(r.seq));
    if (!fresh.length) return;
    for (const r of fresh) logSeqs.current.add(r.seq);
    if (logSeqs.current.size > LOG_DEDUP_LIMIT) logSeqs.current = new Set([...logSeqs.current].slice(-LOG_DEDUP_LIMIT / 2));
    // 刷新页面后只回放最近一批（不计未读、不触发自动展开）
    const replay = !logSynced.current;
    logSynced.current = true;
    const batch = replay ? fresh.slice(-LOG_REPLAY) : fresh;
    setChat((c) => ({ ...c, messages: [...c.messages, ...batch.map((r) => ({ role: "ai" as const, text: logLine(r), wf: r.auto ? ("auto" as const) : ("result" as const) }))] }));
    if (!replay && !chatOpenRef.current && batch.length) {
      setUnread((n) => n + batch.length);
      if (autoOpenChat.current) setChatNonce((n) => n + 1);
    }
  }, []);

  /** 同一轮 run 的 DECOMPOSE_ORDER_REQUIRED 只弹一次：动作回执与状态轮询都可能带来它。 */
  const decomposeHintRef = useRef<string | null>(null);
  const showDecomposeHint = useCallback((r: WorkflowStatus) => {
    type Hint = { order?: { id: string; title?: string; waiting: boolean }[]; fid?: string; parent?: string | null; ahead?: { id: string; title?: string }[] };
    const hint: Hint | null = r.code === "DECOMPOSE_ORDER_REQUIRED" ? r
      : r.run?.blocked?.code === "DECOMPOSE_ORDER_REQUIRED" ? r.run.blocked : null;
    if (!hint?.order?.length) return;
    const sig = `${r.run?.id ?? ""}:${hint.fid ?? ""}:${hint.parent ?? ""}`;
    if (decomposeHintRef.current === sig) return;
    decomposeHintRef.current = sig;
    setModal({ type: "notice", ...decomposeNotice(hint.order, { fid: hint.fid, cid: hint.parent ?? undefined, ahead: hint.ahead }) });
  }, []);

  const refreshWorkflow = useCallback(async () => {
    const r = await getWorkflowStatus();
    // 读不到时保留上一次的状态（瞬时故障不让界面退回「无版本」）
    setWorkflow((prev) => (r.state ? r : { ok: false, mode: prev?.mode ?? "manual", run: prev?.run ?? null, log: prev?.log ?? [], state: prev?.state ?? EMPTY_WORKFLOW_STATE, code: r.code, error: r.error }));
    showDecomposeHint(r);
    if (r.ok) mirrorLog(r.log ?? []);
  }, [mirrorLog, showDecomposeHint]);
  refreshWorkflowRef.current = refreshWorkflow;

  /** 工作流写动作的公共回执处理：用回执 state 覆盖 → 成功刷新主图；失败写入对话区并 toast */
  const applyWorkflow = useCallback(
    async (p: Promise<WorkflowStatus>) => {
      const r = await p;
      if (r.state) {
        setWorkflow(r);
        mirrorLog(r.log ?? []);
      }
      if (!r.ok) {
        // 服务端拒绝自动按队列拆分：弹窗给出「应该先设计谁、按什么顺序」，由用户逐个做
        showDecomposeHint(r);
        const hint = r.code === "DISCARD_UNSUPPORTED" ? "" : codeHint(r.code);
        const text = `⚠ ${r.code ?? "ERROR"}${hint ? ` · ${hint}` : ""}${r.error ? ` · ${r.error}` : ""}`;
        setChatMsgs((m) => [...m, { role: "ai", text }]);
        notify(text);
        return false;
      }
      void refresh();
      return true;
    },
    [mirrorLog, notify, refresh, setChatMsgs, showDecomposeHint],
  );

  // ── 第八版 #2：动作幂等的 isBusy 查询 ──
  const isBusy = useCallback((key: string) => pending.includes(key), [pending]);

  const workflowStep = useCallback(
    (action: string, chunkId?: string): Promise<boolean> =>
      runOnce(action, () => applyWorkflow(apiStep(action, chunkId))).then((ok) => ok ?? false),
    [applyWorkflow, runOnce],
  );
  const workflowChunk = useCallback(
    (action: string, chunkId: string) => runOnce(`chunk:${action}:${chunkId}`, () => applyWorkflow(apiChunk(action, chunkId))).then((ok) => ok ?? false),
    [applyWorkflow, runOnce],
  );
  const revertWorkflow = useCallback(() => workflowStep("revert"), [workflowStep]);
  const setWorkflowMode = useCallback((mode: "manual" | "auto") => runOnce("mode", () => applyWorkflow(apiSetMode(mode))).then((ok) => ok ?? false), [applyWorkflow, runOnce]);

  const markChatExpanded = useCallback(() => {
    chatOpenRef.current = true;
    setChatOpen(true);
    setUnread(0);
  }, []);
  const markChatCollapsed = useCallback(() => {
    chatOpenRef.current = false;
    setChatOpen(false);
    autoOpenChat.current = false;
  }, []);

  /** 第九版本：主图装配的命令统一投递到当前可见会话（与手输 `/ait …` 同源、同会话、
   *  同门禁）。执行中拒绝第二条；投递前确保有 live 会话并展开右栏显示过程与结果。 */
  const submitCommand = useCallback(
    async (text: string, key = "command"): Promise<boolean> => {
      const cmd = String(text ?? "").trim();
      if (!cmd) return false;
      if (chatRef.current.streaming) {
        notify("上一轮仍在执行中，请稍候");
        return false;
      }
      setChatNonce((n) => n + 1);
      const ok = await runOnce(key, async () => {
        const cur = chatRef.current;
        if (!cur.sessionId || cur.mode !== "live") {
          const sid = await openChat();
          if (!sid) return false;
        }
        await sendChat(cmd);
        return true;
      });
      return ok ?? false;
    },
    [notify, openChat, runOnce, sendChat],
  );

  // 挂载即取一次；自动链执行期间轮询（1.5s），run 到终态自然停止
  useEffect(() => {
    void refreshWorkflow();
  }, [refreshWorkflow]);
  useEffect(() => {
    if (workflow?.run?.status !== "running") return;
    const t = window.setInterval(() => void refreshWorkflow(), 1500);
    return () => window.clearInterval(t);
  }, [workflow?.run?.status, workflow?.run?.id, refreshWorkflow]);
  // 链在跑：步骤数变化即刷新主图/phase（自动链命令在编排器会话里，不经可见 chat SSE）
  const runStepCount = workflow?.run?.status === "running" ? workflow.run.steps.length : -1;
  useEffect(() => {
    if (runStepCount < 0) return;
    void refresh();
  }, [runStepCount, refresh]);

  const toggleLayerFilter = useCallback(
    (layer: Layer) => setLayerFilter((cur) => (cur.includes(layer) ? (cur.length > 1 ? cur.filter((l) => l !== layer) : cur) : [...cur, layer])),
    [],
  );
  const setInvolvedOnly = useCallback((on: boolean) => setInvolvedOnlyState(on), []);

  const openMenu = useCallback(
    (e: MenuEvent, fid: string, cid?: string) => {
      e.preventDefault?.();
      if (workflow?.mode === "auto") {
        notify("自动执行中：关闭「自动执行」开关后可手动操作");
        return;
      }
      menuCause.current = 1;
      setSel({ fid, cid: null });
      const nodeUnderPointer = document.elementFromPoint(e.clientX, e.clientY)?.closest(".react-flow__node")?.getAttribute("data-id") ?? null;
      trace("openMenu", { fid, cid: cid ?? null, nodeUnderPointer, x: e.clientX, y: e.clientY });
      setMenu({ x: e.clientX, y: e.clientY, fid, ...(cid ? { cid } : {}), at: Date.now() });
    },
    [workflow?.mode, notify],
  );

  const value = useMemo<StoreValue>(
    () => ({
      boot,
      spec,
      devSpec,
      loadError,
      retryBoot,
      viewVersion,
      sel,
      lastCmd,
      cmdCount: counts.cmd,
      writeCount: counts.write,
      menu,
      modal,
      chat,
      sideTab,
      impact,
      focusCid,
      search,
      tourCids,
      statePanel,
      tabs,
      activeTab,
      openWorkflow,
      openDetailTab,
      closeTab,
      activateTab,
      visibleCids,
      filterMode,
      filterDraft,
      treeQuery,
      setTreeQuery,
      beginFilter,
      toggleFilterItem,
      setFilterDraftAll,
      applyFilter,
      cancelFilter,
      resetFilter,
      composerDraft,
      fillComposer,
      layout,
      setLayout,
      resetLayout,
      toast,
      notify,
      acceptanceRunning,
      devVersion,
      phase,
      devView,
      mergedView,
      readOnly,
      select,
      setFocus,
      setSearch,
      setTour,
      setViewVersion,
      refresh,
      execAction,
      writeAction,
      runImpact,
      clearImpact,
      openMenu,
      closeMenu: () => setMenu(null),
      openModal: (m: ModalState) => setModal(m),
      closeModal: () => setModal(null),
      setSideTab,
      newChat,
      startDiscussion,
      startDiscussionAndAsk,
      startCodegen,
      runAcceptance,
      sendChat,
      submitCommand,
      createVersion,
      stopChat,
      layerFilter,
      toggleLayerFilter,
      involvedOnly,
      setInvolvedOnly,
      chatOpen,
      unread,
      chatNonce,
      markChatExpanded,
      markChatCollapsed,
      workflow,
      refreshWorkflow,
      workflowStep,
      workflowChunk,
      setWorkflowMode,
      revertWorkflow,
      pending,
      isBusy,
      commands,
      history,
      loadHistory,
      viewHistory,
      resumeChat,
    }),
    [
      boot, spec, devSpec, loadError, retryBoot, viewVersion, sel, lastCmd, counts, menu, modal, chat, sideTab, impact, acceptanceRunning,
      focusCid, search, tourCids, commands, history,
      statePanel, tabs, activeTab, openWorkflow, openDetailTab, closeTab, activateTab,
      visibleCids, filterMode, filterDraft, treeQuery, beginFilter, toggleFilterItem,
      setFilterDraftAll, applyFilter, cancelFilter, resetFilter, composerDraft, fillComposer,
      layout, setLayout, resetLayout, toast, notify,
      devVersion, phase, devView, mergedView, readOnly,
      select, setFocus, setSearch, setTour, setViewVersion, refresh, execAction, writeAction, runImpact, clearImpact, openMenu,
      newChat, startDiscussion, startDiscussionAndAsk, startCodegen, runAcceptance, sendChat, submitCommand, createVersion, stopChat,
      layerFilter, toggleLayerFilter, involvedOnly, setInvolvedOnly, chatOpen, unread, chatNonce, markChatExpanded, markChatCollapsed,
      workflow, refreshWorkflow, workflowStep, workflowChunk, setWorkflowMode, revertWorkflow, pending, isBusy,
      loadHistory, viewHistory, resumeChat,
    ],
  );

  // 任何其它状态变化先关闭右键菜单（打开菜单的那一次变化不算）
  useEffect(() => {
    if (menu && menuCause.current === 0) {
      trace("menuClose", { reason: "state-change", fid: menu.fid, cid: menu.cid ?? null, openMs: Date.now() - menu.at });
      setMenu(null);
    } else menuCause.current = 0;
  }, [value]);

  return <StoreContext.Provider value={value}>{children}</StoreContext.Provider>;
}

export function useStore(): StoreValue {
  const v = useContext(StoreContext);
  if (!v) throw new Error("useStore must be used inside <StoreProvider>");
  return v;
}
