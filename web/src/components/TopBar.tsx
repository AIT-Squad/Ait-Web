import { useStore } from "../state/store";
import { WORKFLOW_STATES } from "../logic/workflow";
import VersionSelect from "./VersionSelect";

interface Props {
  initialized: boolean;
  /** 右栏当前是否展开（决定「对话」按钮是展开还是最小化） */
  rightOpen: boolean;
  onInit: () => void;
  onToggleLeft: () => void;
  onToggleRight: (open: boolean) => void;
}

/** plan1 v4：版本 / phase 徽章、说明。徽章来自服务端 WorkflowState；
 *  「回退上一步」在第六版移到了工作流条（WorkflowRail）。 */
export default function TopBar({ initialized, rightOpen, onInit, onToggleLeft, onToggleRight }: Props) {
  const store = useStore();
  const state = store.workflow?.state;
  const version = state?.version ?? null;
  const merged = !!state?.merged;
  const step = state?.step ?? 0;
  const versions = store.boot?.versions.versions ?? [];
  const baseline = versions.filter((v) => v.status === "merged").at(-1)?.version ?? null;

  const versionText = version
    ? `${version} · ${merged ? "已合并" : "进行中"}`
    : baseline
      ? `baseline ${baseline}`
      : store.boot && versions.length === 0 && initialized
        ? "（未创建版本）"
        : "（空白项目）";
  const phaseText = !version ? "—" : merged ? "merged" : (WORKFLOW_STATES[step]?.phase ?? state?.phase ?? "—");
  const currentLabel = version && !merged ? WORKFLOW_STATES[step]?.label : null;

  return (
    <header className="topbar c-top">
      <div className="brand">
        ait-web <small>spec → code console</small>
      </div>
      <div className="sep" />
      <VersionSelect />
      <div className={"c-badge" + (version && !merged ? "" : " ro")} data-testid="version-badge">
        {versionText}
      </div>
      <div className="c-badge ro" title={`phase ${phaseText}`}>
        phase <span className="c-badge-v">{phaseText}</span>
        {currentLabel ? ` · 当前：${currentLabel}` : ""}
      </div>
      <div className="spacer" />
      <button className="btn sm" data-testid="top-help" onClick={() => store.openModal({ type: "help" })}>
        说明
      </button>
      <button className="btn sm" data-testid="top-toggle-tree" onClick={onToggleLeft} title="展开/最小化 chunk 树">Chunk 树</button>
      <button className="btn sm" data-testid="top-toggle-chat" onClick={() => onToggleRight(!rightOpen)} title="展开/最小化对话框">对话</button>
      <button className="btn sm" onClick={store.resetLayout} title="恢复默认三栏宽度">
        重置布局
      </button>
      <button className="btn pri" data-testid="top-init" onClick={onInit} disabled={initialized}>
        {initialized ? "已初始化" : "Init 初始化"}
      </button>
    </header>
  );
}
