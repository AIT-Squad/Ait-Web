import { useEffect } from "react";
import { useStore } from "../../state/store";
import type { SessionSummary } from "../../types/spec";

const KIND_LBL: Record<string, string> = { chat: "对话", discussion: "讨论", codegen: "codegen" };

function when(ts: string | null): string {
  if (!ts) return "进行中";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString();
}

/** History drawer: the list comes from ait-agent (LLM session store) — ait-web keeps nothing. */
export default function SessionHistory({ onClose }: { onClose: () => void }) {
  const store = useStore();
  const h = store.history;

  useEffect(() => {
    void store.loadHistory();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const open = (s: SessionSummary) => {
    onClose();
    void store.viewHistory(s);
  };

  return (
    <div className="hist">
      <div className="hist-h">
        <b>历史会话</b>
        <span className="note">来自 ait-agent 的 LLM 会话存储</span>
        <button className="btn" onClick={() => void store.loadHistory()} disabled={h?.loading}>
          {h?.loading ? "加载中…" : "刷新"}
        </button>
        <button className="btn" onClick={onClose}>
          返回
        </button>
      </div>
      {h?.error && <div className="warnbox">{h.error}</div>}
      <div className="hist-list" role="list">
        {h && !h.loading && h.items.length === 0 && <div className="note">暂无历史会话</div>}
        {(h?.items ?? []).map((s) => (
          <button
            key={s.id}
            role="listitem"
            className={"hist-item" + (s.id === store.chat.sessionId ? " cur" : "")}
            onClick={() => open(s)}
          >
            <span className={"kbadge " + (s.meta.kind === "codegen" ? "tdd" : s.meta.kind === "discussion" ? "feat" : "root")}>
              {KIND_LBL[s.meta.kind] ?? s.meta.kind}
            </span>
            <span className="t">{s.title}</span>
            <span className="m">
              {s.live ? "● 活动 · " : ""}
              {when(s.updatedAt)}
              {s.messageCount !== null ? ` · ${s.messageCount} 条` : ""}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
