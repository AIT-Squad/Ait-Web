import { useEffect, useMemo, useRef } from "react";
import { useStore } from "../state/store";
import { chunkDot, chunkTags, chunkView } from "../logic/workflow";
import type { Layer, SpecChunk, SpecFile } from "../types/spec";

const LAYERS: Layer[] = ["prd", "fsd", "tdd"];
/** plan1 #6：PRD/FSD/TDD 目录改名为需求/方案/实现目录。 */
const LAYER_NAMES: Record<Layer, string> = { prd: "需求目录", fsd: "方案目录", tdd: "实现目录" };

type CheckState = "all" | "some" | "none";

/** plan.md / plan1.md: three directories, inline checkbox filtering (no second
 * chunk list), search, single-click focus, double-click detail, right-click ops. */
export default function SideTree({ onCollapse }: { onCollapse?: () => void }) {
  const store = useStore();
  const files = store.spec?.files ?? [];
  const allCids = files.flatMap((f) => f.chunks.map((c) => c.id));
  // plan1 v4：行尾标签与「未处理」计数来自服务端 state.chunks（按文件给出）
  const wfState = store.workflow?.state;
  const chunkViews = useMemo(() => wfState?.chunks ?? {}, [wfState]);
  const edges = store.spec?.edges ?? [];
  const pendingIn = (layer: Layer) => files.filter((f) => f.layer === layer && chunkViews[f.id]?.status === "pending").length;
  const visible = store.visibleCids ? new Set(store.visibleCids) : null;
  const draft = new Set(store.filterDraft);
  const checked = (id: string) => (store.filterMode ? draft.has(id) : !visible || visible.has(id));
  const visibleCount = visible ? visible.size : allCids.length;
  const kw = store.treeQuery.trim().toLowerCase();
  const hit = (c: SpecChunk, f: SpecFile) =>
    !kw || `${c.id} ${c.title} ${f.id}`.toLowerCase().includes(kw);
  const clickTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (clickTimer.current !== null) window.clearTimeout(clickTimer.current);
  }, []);

  const stOf = (ids: string[]): CheckState => {
    const n = ids.filter(checked).length;
    return n === ids.length ? "all" : n === 0 ? "none" : "some";
  };
  const box = (st: CheckState) =>
    store.filterMode ? (
      <input
        className="c-dcb"
        type="checkbox"
        checked={st === "all"}
        ref={(el) => {
          if (el) el.indeterminate = st === "some";
        }}
        readOnly
        tabIndex={-1}
        aria-label="选择要显示的 chunk"
      />
    ) : null;

  return (
    <aside className="side c-side" aria-label="chunk 列表">
      <div className="c-side-h">
        CHUNKS
        <span className="c-side-hint">
          {store.filterMode
            ? `草稿 ${store.filterDraft.length}/${allCids.length}`
            : `${visibleCount}/${allCids.length} 可见`}
        </span>
        {onCollapse ? (
          <button className="btn sm c-mini-btn" type="button" onClick={onCollapse} title="最小化 chunk 树">
            «
          </button>
        ) : null}
      </div>
      <div className="c-filter">
        <input
          className="c-search"
          type="search"
          value={store.treeQuery}
          onChange={(e) => store.setTreeQuery(e.target.value)}
          onKeyDown={(e) => {
            // 回车：定位第一个命中 chunk —— 主图收敛为它的 1-hop 邻域并自动对焦
            if (e.key !== "Enter") return;
            const kw = store.treeQuery.trim().toLowerCase();
            if (!kw) return;
            const hitFile = files.find((f) =>
              f.chunks.some((c) => `${c.id} ${c.title} ${f.id}`.toLowerCase().includes(kw)),
            );
            if (!hitFile) return;
            const c0 = hitFile.chunks.find((c) =>
              `${c.id} ${c.title} ${hitFile.id}`.toLowerCase().includes(kw),
            );
            if (c0) store.setFocus(c0.id);
          }}
          placeholder="搜索 chunk id / 标题 / 文件，回车定位到图"
          aria-label="搜索 chunk"
        />
        <div className="c-fbar">
          {store.filterMode ? (
            <>
              <button className="btn sm" onClick={() => store.setFilterDraftAll(true)}>
                全选
              </button>
              <button className="btn sm" onClick={() => store.setFilterDraftAll(false)}>
                清空
              </button>
              <div className="spacer" />
              <button className="btn sm" onClick={store.cancelFilter}>
                取消
              </button>
              <button className="btn sm pri" onClick={store.applyFilter}>
                确定
              </button>
              <div className="c-edit-tip">
                目录树已进入勾选模式。勾选「要显示的」chunk 或目录，点确定后关系图才刷新；目录勾选作用于该层全部 chunk，不受搜索影响。
              </div>
            </>
          ) : (
            <>
              <button className={"btn sm" + (visible ? " pri" : "")} onClick={store.beginFilter}>
                仅显示 · 筛选
              </button>
              <span className="c-sum">
                已显示 <b>{visibleCount}/{allCids.length}</b>
              </span>
              {visible ? (
                <button className="btn sm" onClick={store.resetFilter}>
                  重置
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div className={"c-tree" + (store.filterMode ? " editing" : "")} role="tree" aria-label="spec chunk 列表">
        {LAYERS.map((L) => {
          const layerFiles = files.filter((f) => f.layer === L);
          const layerIds = layerFiles.flatMap((f) => f.chunks.map((c) => c.id));
          const rows = layerFiles.map((f) => {
            const cs = f.chunks.filter((c) => hit(c, f));
            if (kw && cs.length === 0) return null;
            const fileIds = f.chunks.map((c) => c.id);
            return (
              <div key={f.id}>
                <div
                  className={"c-frow" + (store.filterMode ? " drow" : "")}
                  title={f.chunks[0]?.title ?? f.id}
                  onClick={() =>
                    store.filterMode
                      ? store.toggleFilterItem("file", f.id)
                      : store.select(f.id, null, true)
                  }
                  onContextMenu={(e) => !store.filterMode && store.openMenu(e, f.id)}
                >
                  {box(stOf(fileIds))}
                  <span className={`c-tag ${L}`}>{L}</span>
                  <span className="c-fid">{f.id}</span>
                </div>
                {cs.map((c) => {
                  const dim = !store.filterMode && visible && !visible.has(c.id);
                  const view = chunkView(wfState, f.id, c.id, edges);
                  const dot = chunkDot(view);
                  return (
                    <div
                      key={c.id}
                      className={
                        "c-crow" +
                        (dim ? " dim" : "") +
                        (store.sel.cid === c.id ? " sel" : "") +
                        (kw ? " search-hit" : "") +
                        (store.filterMode ? " drow" : "")
                      }
                      title={store.filterMode ? "点击切换勾选" : "单击聚焦 · 双击打开详情 · 右键操作"}
                      onClick={(e) => {
                        if (store.filterMode) return store.toggleFilterItem("chunk", c.id);
                        if (clickTimer.current !== null) window.clearTimeout(clickTimer.current);
                        if (e.detail === 2) {
                          clickTimer.current = null;
                          return store.openDetailTab(c.id);
                        }
                        clickTimer.current = window.setTimeout(() => {
                          clickTimer.current = null;
                          store.select(f.id, c.id, true);
                          store.activateTab("overview");
                        }, 200);
                      }}
                      onContextMenu={(e) => !store.filterMode && store.openMenu(e, f.id, c.id)}
                    >
                      {box(checked(c.id) ? "all" : "none")}
                      <span className={`c-st ${dot.cls}`} title={dot.title} />
                      <span className="c-cid">{c.id}</span>
                      <span className="c-ctitle">{c.title}</span>
                      {chunkTags(view).map((t) => (
                        <span key={t.label} className={"c-wtag " + t.cls}>
                          {t.label}
                        </span>
                      ))}
                    </div>
                  );
                })}
              </div>
            );
          });
          if (kw && rows.every((r) => r === null)) return null;
          return (
            <div className="c-grp" key={L}>
              <div
                className={"c-grp-h" + (store.filterMode ? " drow" : "") + (store.layerFilter.includes(L) ? "" : " off")}
                title={store.filterMode ? undefined : "点击隐藏 / 显示该层（主图与目录同步，至少保留一层）"}
                onClick={() => (store.filterMode ? store.toggleFilterItem("layer", L) : store.toggleLayerFilter(L))}
              >
                {box(stOf(layerIds))}
                <span className={`c-tag ${L}`}>{L}</span>
                {LAYER_NAMES[L]}
                <span className="c-cnt" data-testid={`tree-count-${L}`}>
                  {pendingIn(L) ? <em>{pendingIn(L)} 未处理 · </em> : null}
                  {layerIds.length}
                </span>
              </div>
              {rows}
            </div>
          );
        })}
        {kw && files.every((f) => f.chunks.every((c) => !hit(c, f))) ? (
          <div className="c-no-hit">没有匹配「{store.treeQuery}」的 chunk</div>
        ) : null}
      </div>
    </aside>
  );
}
