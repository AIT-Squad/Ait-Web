import { useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  type Edge,
  type ReactFlowInstance,
} from "@xyflow/react";
import { useStore } from "../../state/store";
import StageOpbar from "../../components/StageOpbar";
import type { EdgeType, Layer, SpecEdge, SpecFile } from "../../types/spec";
import { trace } from "../../logic/trace";
import FileNode, { type FileNodeData, type FileNodeType } from "./FileNode";
import {
  FADED_EDGE_STROKE,
  SELECTED_EDGE_STROKE,
  SELECTED_EDGE_WIDTH,
  focusClosure,
  layoutFiles,
} from "./elk";

const NODE_TYPES = { file: FileNode as never };

const EDGE_STYLE: Record<EdgeType, { stroke: string; dash?: string }> = {
  derives: { stroke: "rgba(212,165,116,.45)" },
  decomposes: { stroke: "rgba(212,165,116,.85)", dash: "5 3" },
  details: { stroke: "rgba(111,176,122,.55)" },
  depends_on: { stroke: "rgba(163,151,135,.65)", dash: "2 3" },
};

const LAYERS: { k: Layer; name: string }[] = [
  { k: "prd", name: "需求目录" },
  { k: "fsd", name: "方案目录" },
  { k: "tdd", name: "实现目录" },
];

/** Build React Flow edges from chunk-level spec edges.
 * With a live selection, edges touching the selection come alive and the
 * rest fade — selection highlighting, not a guidance overlay.
 * `dim` = 该端所属文件不在本版本涉及范围内（「仅看本版本涉及」时近乎透明）。 */
function buildEdges(files: SpecFile[], edges: SpecEdge[], selCids: Set<string>, dim: (fid: string) => boolean): Edge[] {
  const owner = new Map<string, string>();
  for (const f of files) for (const c of f.chunks) owner.set(c.id, f.id);
  const hasSel = selCids.size > 0;
  const out: Edge[] = [];
  for (const e of edges) {
    const source = owner.get(e.from);
    const target = owner.get(e.to);
    if (!source || !target) continue;
    const st = EDGE_STYLE[e.type];
    const highlighted = hasSel && (selCids.has(e.from) || selCids.has(e.to));
    out.push({
      id: `${e.from}->${e.to}`,
      source,
      target,
      sourceHandle: `s-${e.from}`,
      targetHandle: `t-${e.to}`,
      animated: highlighted,
      className: dim(source) || dim(target) ? "c-edge-dim" : undefined,
      style: highlighted
        ? { stroke: SELECTED_EDGE_STROKE, strokeWidth: SELECTED_EDGE_WIDTH }
        : hasSel
          ? { stroke: FADED_EDGE_STROKE, strokeWidth: 1, strokeDasharray: st.dash }
          : { stroke: st.stroke, strokeWidth: 1.2, ...(st.dash ? { strokeDasharray: st.dash } : {}) },
      interactionWidth: 0,
    });
  }
  return out;
}

interface Props {
  onCreateVersion: () => void;
  onExpandChat: () => void;
}

/** plan1 v4：主图。卡片标识（新增 / 变更 / 基线、草稿 / 未处理 / 已完成 / 待设计 TDD）
 *  全部来自服务端 state.chunks；层筛选 chip 与「仅看本版本涉及」只影响显示。 */
export default function GraphView({ onCreateVersion, onExpandChat }: Props) {
  const store = useStore();
  const files = store.spec?.files ?? [];
  const rawEdges = store.spec?.edges ?? [];
  const state = store.workflow?.state;
  const chunkViews = useMemo(() => state?.chunks ?? {}, [state]);
  const anyInvolved = (state?.involvedCount ?? 0) > 0;
  const impactSet = useMemo(() => new Set(store.impact?.impacted ?? []), [store.impact]);
  const searchCids = useMemo(() => new Set(store.search.results), [store.search]);
  const tourSet = useMemo(() => new Set(store.tourCids), [store.tourCids]);

  // ── 层筛选（至少保留一层）+ 仅显示: the graph only renders what is kept ──
  const layerSet = useMemo(() => new Set(store.layerFilter), [store.layerFilter]);
  const visibleSet = useMemo(
    () => (store.visibleCids ? new Set(store.visibleCids) : null),
    [store.visibleCids],
  );
  const visAllFiles = useMemo(
    () =>
      files
        .filter((f) => layerSet.has(f.layer))
        .map((f) => (visibleSet ? { ...f, chunks: f.chunks.filter((c) => visibleSet.has(c.id)) } : f))
        .filter((f) => f.chunks.length > 0),
    [files, layerSet, visibleSet],
  );
  const visFileIds = useMemo(() => new Set(visAllFiles.map((f) => f.id)), [visAllFiles]);
  const chunkFile = useMemo(() => {
    const m = new Map<string, string>();
    for (const f of files) for (const c of f.chunks) m.set(c.id, f.id);
    return m;
  }, [files]);
  const visAllEdges = useMemo(
    () => rawEdges.filter((e) => visFileIds.has(chunkFile.get(e.from) ?? "") && visFileIds.has(chunkFile.get(e.to) ?? "")),
    [rawEdges, visFileIds, chunkFile],
  );
  const externalCount = rawEdges.length - visAllEdges.length;
  // 「仅看本版本涉及」：未涉及的 chunk 与边近乎透明（只是淡化，不隐藏）
  const focusOnly = store.involvedOnly && anyInvolved;
  const isBaseline = (fid: string) => focusOnly && chunkViews[fid]?.origin === "baseline";

  // ── selection closure: selected chunks + their 1-hop neighbors ────────
  const { selCids, neighborCids, hasSel } = useMemo(() => {
    const sel = new Set<string>();
    if (store.sel.cid) {
      sel.add(store.sel.cid);
    } else if (store.sel.fid) {
      const f = visAllFiles.find((x) => x.id === store.sel.fid);
      if (f) for (const c of f.chunks) sel.add(c.id);
    }
    const nbr = new Set<string>();
    for (const e of visAllEdges) {
      if (sel.has(e.from)) nbr.add(e.to);
      else if (sel.has(e.to)) nbr.add(e.from);
    }
    return { selCids: sel, neighborCids: nbr, hasSel: sel.size > 0 };
  }, [store.sel, visAllFiles, visAllEdges]);

  // ── focus mode: filter the graph to focus + 1-hop neighborhood ────────
  const focusCid =
    store.focusCid && visAllFiles.some((f) => f.chunks.some((c) => c.id === store.focusCid))
      ? store.focusCid
      : null;
  const { visFiles, visEdges } = useMemo(() => {
    if (!focusCid) return { visFiles: visAllFiles, visEdges: visAllEdges };
    const keep = focusClosure(visAllEdges, focusCid);
    return {
      visFiles: visAllFiles.filter((f) => f.chunks.some((c) => keep.has(c.id))),
      visEdges: visAllEdges.filter((e) => keep.has(e.from) && keep.has(e.to)),
    };
  }, [visAllFiles, visAllEdges, focusCid]);

  // ── ELK layout: async, keeps old positions until the new ones land ────
  const [positions, setPositions] = useState<Map<string, { x: number; y: number }> | null>(null);
  const [layoutTick, setLayoutTick] = useState(0);
  /** 上一次生效的布局（序列化后比较）：数据刷新会反复触发布局，只在节点位置真的变化时记一条跟踪 */
  const lastLayoutRef = useRef<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    const started = Date.now();
    void layoutFiles(visFiles, visEdges, focusCid).then((pos) => {
      if (cancelled) return;
      setPositions(pos);
      setLayoutTick((t) => t + 1);
      const sig = JSON.stringify([...pos.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
      if (sig !== lastLayoutRef.current) {
        lastLayoutRef.current = sig;
        trace("layout", { nodes: pos.size, layoutMs: Date.now() - started, positions: [...pos.entries()] });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [visFiles, visEdges, focusCid]);

  const rfRef = useRef<ReactFlowInstance<FileNodeType> | null>(null);
  useEffect(() => {
    if (!rfRef.current || layoutTick === 0) return;
    requestAnimationFrame(() => rfRef.current?.fitView({ duration: 400, padding: 0.2 }));
  }, [layoutTick]);

  const { nodes, edges } = useMemo(() => {
    const nodes: FileNodeType[] = visFiles.map((f) => {
      const pos = positions?.get(f.id) ?? { x: f.x ?? 0, y: f.y ?? 0 };
      return {
        id: f.id,
        type: "file" as const,
        position: pos,
        data: {
          file: f,
          devView: store.devView,
          mergedView: store.mergedView,
          selectedFile: store.sel.fid === f.id,
          selectedCid: store.sel.cid,
          impactCids: impactSet,
          selCids,
          neighborCids,
          searchCids,
          tourCids: tourSet,
          view: chunkViews[f.id],
          splitViews: state?.splitViews ?? {},
          edges: rawEdges,
          focusDim: isBaseline(f.id),
          hasSel,
          onSelectRow: (fid: string, cid: string) => store.select(fid, cid, true),
          onSelectFile: (fid: string) => store.select(fid, null, true),
          onOpenDetail: (cid: string) => store.openDetailTab(cid),
          onContextMenu: store.openMenu,
        } satisfies FileNodeData,
        draggable: false,
      };
    });
    return { nodes, edges: buildEdges(visFiles, visEdges, selCids, isBaseline) };
  }, [
    visFiles, visEdges, positions, chunkViews, state?.splitViews, rawEdges,
    store.devView, store.mergedView, store.sel, impactSet,
    selCids, neighborCids, searchCids, tourSet, hasSel, focusOnly,
    store.select, store.openDetailTab, store.openMenu,
  ]);

  const totalChunks = files.reduce((n, f) => n + f.chunks.length, 0);
  const filteredOut = visAllFiles.length === 0 && files.length > 0;

  return (
    <div className="c-graph">
      <div className="c-graph-h">
        <span className="c-graph-title">
          总览关系图 · {totalChunks} 个 chunk · {rawEdges.length} 条关系
          {anyInvolved ? ` · ${state?.involvedCount} 个涉及` : ""}
        </span>
        <span className="c-chips">
          {LAYERS.map((l) => (
            <button
              key={l.k}
              type="button"
              className={"c-chip" + (layerSet.has(l.k) ? " on" : "")}
              data-testid={`layer-chip-${l.k}`}
              title="点击隐藏 / 显示该层（至少保留一层）"
              onClick={() => store.toggleLayerFilter(l.k)}
            >
              {l.name}
            </button>
          ))}
          {anyInvolved ? (
            <button
              type="button"
              className={"c-chip" + (store.involvedOnly ? " on" : "")}
              data-testid="chip-involved"
              title="只高亮本次迭代涉及的 chunk，其余淡化"
              onClick={() => store.setInvolvedOnly(!store.involvedOnly)}
            >
              仅看本版本涉及
            </button>
          ) : null}
        </span>
        {store.filterMode ? <span className="c-graph-warn">· 筛选编辑中，勾选未生效，点确定后刷新</span> : null}
        {externalCount > 0 ? <span className="c-graph-count">{externalCount} 条边折叠</span> : null}
      </div>
      <StageOpbar onCreateVersion={onCreateVersion} onExpandChat={onExpandChat} />
      {totalChunks > 0 ? (
        <div className="c-legend">
          <span className="lg"><i className="ldot new" />新增（本版本）</span>
          <span className="lg"><i className="ldot changed" />变更（本版本涉及）</span>
          <span className="lg"><i className="ldot pending" />未处理</span>
          <span className="lg"><i className="ldot draft" />草稿待锁定</span>
          <span className="lg"><i className="ldot done" />已完成</span>
          <span className="lg"><i className="ldot base" />基线（未涉及）</span>
        </div>
      ) : null}
      <div className="c-graph-canvas">
        {visFiles.length === 0 ? (
          <div className="c-empty">
            {files.length === 0 ? (
              <>
                <div className="c-empty-big">
                  {state?.version ? `${state.version} 已创建，还没有 chunk` : "项目已初始化，还没有版本"}
                </div>
                <div className="c-empty-sm">
                  {state?.version ? "在右侧对话框输入需求，生成需求 chunk。" : "点击工作流 STEP 1「版本创建」，在弹表中指定版本号后创建版本，再一步步规划工作流。"}
                </div>
              </>
            ) : filteredOut ? (
              <>
                <div className="c-empty-big">当前筛选的层没有 chunk</div>
                <div className="c-empty-sm">用上方目录 chip 重新显示某一层。</div>
              </>
            ) : (
              <div className="c-empty-sm">没有可显示的 chunk —— 调整左侧「仅显示」</div>
            )}
          </div>
        ) : (
          <>
            <div style={{ position: "absolute", inset: 0 }}>
              <ReactFlow<FileNodeType>
                nodes={nodes}
                edges={edges}
                nodeTypes={NODE_TYPES}
                onInit={(inst) => {
                  rfRef.current = inst;
                }}
                fitView
                fitViewOptions={{ padding: 0.12, maxZoom: 1 }}
                minZoom={0.3}
                maxZoom={1.8}
                nodesDraggable={false}
                nodesConnectable={false}
                elementsSelectable={false}
                onPaneContextMenu={(e) => e.preventDefault()}
                onPaneClick={() => store.closeMenu()}
                proOptions={{ hideAttribution: false }}
              >
                <Background variant={BackgroundVariant.Dots} gap={26} size={1} color="rgba(212,165,116,.10)" />
                <Controls position="bottom-left" showInteractive={false} />
                <MiniMap
                  position="bottom-right"
                  style={{ width: 132, height: 84, background: "rgba(20,20,20,.82)", border: "1px solid rgba(212,165,116,.12)", borderRadius: 8 }}
                  maskColor="rgba(10,10,10,.7)"
                  nodeColor={() => "rgba(212,165,116,.35)"}
                />
              </ReactFlow>
            </div>
            {focusCid ? (
              <div className="focus-banner">
                <span className="fb-dot" />
                focus：{focusCid} · 视图已收敛为 1-hop 邻域
                <button className="ib-close" onClick={() => store.setFocus(null)} aria-label="退出聚焦">
                  ×
                </button>
              </div>
            ) : null}
            {store.impact && !store.impact.loading ? (
              <div className="impact-banner">
                <span className="ib-dot" />
                impact：{store.impact.target}
                {store.impact.found
                  ? ` · 受影响 ${store.impact.count} 个 chunk（黄色高亮）`
                  : " · 目标不存在于当前视图"}
                <button className="ib-close" onClick={() => store.clearImpact()} aria-label="清除 impact 高亮">
                  ×
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
