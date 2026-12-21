import { useStore } from "../state/store";

const RUN_LABEL: Record<string, string> = {
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  blocked: "受阻",
  stopped: "已停止",
};

export default function StatusBar() {
  const store = useStore();
  const all = (store.spec?.files ?? []).reduce((n, f) => n + f.chunks.length, 0);
  const visible = store.visibleCids ? store.visibleCids.length : all;
  const wf = store.workflow;
  const state = wf?.state;
  const run = wf?.run;
  const last = wf?.log?.at(-1);

  return (
    <footer className="status c-status">
      <span className={store.readOnly ? "warn" : "ok"}>● {store.readOnly ? "只读（仅预览）" : "可写"}</span>
      <span>版本 {store.viewVersion}</span>
      <span>phase {state?.phase ?? "—"}</span>
      <span>
        可见 chunk {visible}/{all}
      </span>
      {store.filterMode ? (
        <span className="warn">● 筛选编辑中（草稿 {store.filterDraft.length}/{all}，尚未应用）</span>
      ) : null}
      <span className="spacer" />
      <span className={wf?.mode === "auto" ? "ok" : ""} data-testid="status-mode">
        模式: {wf?.mode === "auto" ? "自动执行中" : "手动"}
      </span>
      {run ? (
        <span className={run.status === "failed" ? "warn" : ""} title={run.blocked?.message ?? run.error?.message ?? undefined}>
          run: {RUN_LABEL[run.status] ?? run.status}
          {run.stage ? ` · ${run.stage}` : ""}
        </span>
      ) : null}
      <span>chunks: {all}</span>
      <span className="cmd" title={last?.detail}>
        {last
          ? `last: ${last.auto ? "[AUTO] " : ""}${last.action}${last.detail ? ` · ${last.detail}` : ""}`
          : store.lastCmd
            ? `$ ${store.lastCmd.cmd} → ${store.lastCmd.result}`
            : store.boot
              ? "就绪 · state = /api/info type=state · graph = /api/info type=graph"
              : "连接服务端…"}
      </span>
    </footer>
  );
}
