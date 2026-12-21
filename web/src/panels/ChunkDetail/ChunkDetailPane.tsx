import { useStore } from "../../state/store";
import { chunkActions } from "../../logic/chunkActions";

const KIND_LBL: Record<string, string> = {
  root: "root",
  req: "需求 chunk",
  feature: "功能 split",
  test: ":TEST",
  tdd: "tdd",
};

/** plan.md: ops at the top, meta below, read-only chunk body at the bottom.
 * Decompose / 设计 TDD 走服务端工作流动作，其余为只读分析与讨论入口。 */
export default function ChunkDetailPane({ cid }: { cid: string }) {
  const store = useStore();
  const files = store.spec?.files ?? [];
  const file = files.find((f) => f.chunks.some((c) => c.id === cid));
  const chunk = file?.chunks.find((c) => c.id === cid);
  if (!file || !chunk) return <div className="c-empty">chunk 不存在（可能已被版本切换或筛选移除）</div>;

  const panel = store.statePanel;
  const threeState = panel?.working.includes(cid)
    ? "working"
    : panel?.staged.includes(cid)
      ? "staged"
      : panel?.committed.includes(cid)
        ? "committed"
        : "—";
  const visible = !store.visibleCids || store.visibleCids.includes(cid);
  const actions = chunkActions(store, file, chunk);

  return (
    <div className="c-detail">
      <div className="c-ops">
        <div className="c-ops-ttl">操作</div>
        {actions.map((a) => (
          <button
            key={a.id}
            className={"btn sm" + (a.id === "detail" ? " pri" : "")}
            disabled={!!a.why}
            title={a.why ?? a.label}
            onClick={a.run}
          >
            <span className="c-op-ic">{a.icon}</span>
            {a.label}
            {a.write && a.why ? " 🔒" : ""}
          </button>
        ))}
      </div>

      <table className="c-meta">
        <tbody>
          <tr>
            <td>chunk id</td>
            <td>{chunk.id}</td>
          </tr>
          <tr>
            <td>layer / kind</td>
            <td>
              {file.layer} / {KIND_LBL[chunk.kind] ?? chunk.kind}
            </td>
          </tr>
          <tr>
            <td>state</td>
            <td>
              <span className={`c-st ${chunk.state}`} /> {chunk.state} · StatePanel: {threeState}
            </td>
          </tr>
          <tr>
            <td>所属文件</td>
            <td>docs/{file.path}</td>
          </tr>
          <tr>
            <td>target_file</td>
            <td>{file.target ?? "—"}</td>
          </tr>
          <tr>
            <td>diff</td>
            <td>{chunk.diff ?? "—"}</td>
          </tr>
          <tr>
            <td>可见性</td>
            <td>{visible ? "在「仅显示」内" : "已被「仅显示」过滤"}</td>
          </tr>
        </tbody>
      </table>

      <div className="c-bodytext">{chunk.body || "（该 chunk 暂无正文）"}</div>
      <div className="c-ro-hint">正文只读（不提供在线编辑）；元信息全部来自现有接口字段。</div>
    </div>
  );
}
