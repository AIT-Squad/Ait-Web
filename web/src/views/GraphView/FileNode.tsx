import { Handle, Position, type NodeProps, type Node } from "@xyflow/react";
import { chunkDot, chunkTags, chunkView } from "../../logic/workflow";
import type { SpecEdge, SpecFile, WorkflowChunkView } from "../../types/spec";

export interface FileNodeData extends Record<string, unknown> {
  file: SpecFile;
  devView: boolean;
  mergedView: boolean;
  selectedFile: boolean;
  selectedCid: string | null;
  /** chunk ids in the current impact closure (empty = none) */
  impactCids: Set<string>;
  /** selected chunk ids (the selected chunk, or all chunks of the selected file) */
  selCids: Set<string>;
  /** 1-hop chunk ids of the current selection (UA isNeighbor) */
  neighborCids: Set<string>;
  /** search hit chunk ids (UA isHighlighted) */
  searchCids: Set<string>;
  /** ChainWizard chain chunk ids (UA isTourHighlighted) */
  tourCids: Set<string>;
  /** plan1 v4：服务端给出的该文件状态（origin 新增/变更/基线、status 草稿/未处理/已完成…） */
  view?: WorkflowChunkView;
  /** FSD 功能块级视图（服务端 state.splitViews，键 = 功能块 id）：功能块行的状态与右键菜单同源 */
  splitViews: Record<string, WorkflowChunkView>;
  /** 全量 spec 边：有 decomposes 出边的功能块标「已拆分」 */
  edges: SpecEdge[];
  /** 「仅看本版本涉及」开启且该文件不在涉及范围内：近乎透明 */
  focusDim: boolean;
  /** true when something is selected — unrelated files fade to opacity .2 */
  hasSel: boolean;
  onSelectRow: (fid: string, cid: string) => void;
  onSelectFile: (fid: string) => void;
  onOpenDetail: (cid: string) => void;
  /** 右键：菜单按文件给出（服务端矩阵），split 行额外带功能块 id（服务端 designOrder 据此判定先后顺序） */
  onContextMenu: (e: React.MouseEvent, fid: string, cid?: string) => void;
}

export type FileNodeType = Node<FileNodeData, "file">;

const LAYER_COLOR: Record<string, string> = {
  prd: "var(--color-node-prd)",
  fsd: "var(--color-node-fsd)",
  tdd: "var(--color-node-tdd)",
};

export default function FileNode({ data }: NodeProps<FileNodeType>) {
  const f = data.file;
  const impacted = f.chunks.some((c) => data.impactCids.has(c.id));
  const hasSelChunk = f.chunks.some((c) => data.selCids.has(c.id));
  const hasNeighborChunk = f.chunks.some((c) => data.neighborCids.has(c.id));
  const hasTourChunk = f.chunks.some((c) => data.tourCids.has(c.id));
  // with a live selection, files holding neither the selection nor a
  // neighbor chunk fade to opacity .2 (UA isSelectionFaded)
  const faded = data.hasSel && !hasSelChunk && !hasNeighborChunk;

  const view = data.view;
  const tags = chunkTags(view);
  const dot = chunkDot(view);
  // plan1 v4：来源（新增金色 / 变更橙色 / 基线淡化）与状态（草稿 / 未处理紫色虚线）由服务端 view 给出
  const cls = [
    "gnode",
    data.selectedFile ? "sel" : "",
    hasNeighborChunk && !data.selectedFile ? "neighbor" : "",
    faded ? "faded" : "",
    hasTourChunk ? "tour" : "",
    impacted ? "impact-affected" : "",
    `origin-${view?.origin ?? "baseline"}`,
    view?.status === "pending" ? "status-pending" : "",
    view?.status === "draft" ? "status-draft" : "",
    data.focusDim ? "focus-dim" : "",
    data.mergedView ? "dim" : "",
  ]
    .filter(Boolean)
    .join(" ");

  // 进度条也改用同一套状态：基线 / 已锁定 / 已完成为满，草稿 / 未处理 / 已拆分为进行中
  const progress = dot.cls === "wf-base" || dot.cls === "wf-done" || dot.cls === "wf-split" || view?.status === "committed" ? 100 : 46;

  return (
    <div
      className={cls}
      style={{ borderLeft: `2px solid ${LAYER_COLOR[f.layer]}` }}
      onClick={() => data.onSelectFile(f.id)}
      onContextMenu={(e) => data.onContextMenu(e, f.id)}
    >
      <div className="hd">
        <span className={"tag " + f.layer}>{f.layer.toUpperCase()}</span>
        <span className="nm" title={f.id}>
          {f.id}
        </span>
        <span className="ntags">
          {tags.map((t) => (
            <span key={t.label} className={"c-wtag " + t.cls}>
              {t.label}
            </span>
          ))}
        </span>
      </div>
      <div className="sub">
        {f.path}
        {data.devView && f.diff ? ` · ${f.diff}` : ""}
      </div>
      {f.chunks.map((c) => {
        const rowView = chunkView({ chunks: view ? { [f.id]: view } : {}, splitViews: data.splitViews }, f.id, c.id, data.edges);
        const rowDot = chunkDot(rowView);
        const rowCls = [
          "splitrow",
          c.kind,
          data.selectedCid === c.id ? "sel" : "",
          data.neighborCids.has(c.id) ? "neighbor" : "",
          data.searchCids.has(c.id) ? "hit" : "",
          data.tourCids.has(c.id) ? "tour" : "",
          data.impactCids.has(c.id) ? "impacted" : "",
          data.devView && c.diff === "changed" ? "changed" : "",
        ]
          .filter(Boolean)
          .join(" ");
        return (
          <div
            key={c.id}
            className={rowCls}
            title={c.title}
            onClick={(e) => {
              e.stopPropagation();
              data.onSelectRow(f.id, c.id);
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              data.onOpenDetail(c.id);
            }}
            onContextMenu={(e) => {
              e.stopPropagation();
              data.onContextMenu(e, f.id, c.id);
            }}
          >
            <Handle
              type="target"
              position={Position.Left}
              id={`t-${c.id}`}
              className="row-handle"
              isConnectable={false}
            />
            <Handle
              type="source"
              position={Position.Right}
              id={`s-${c.id}`}
              className="row-handle"
              isConnectable={false}
            />
            <span className={`sd ${rowDot.cls}`} title={rowDot.title} />
            <span className="sid">{c.id}</span>
            {rowDot.cls === "wf-split" ? <span className="sst split">已拆分</span> : null}
            <span className={`sst ${rowDot.mark === "✓" ? "ok" : ""}`}>{rowDot.mark}</span>
          </div>
        );
      })}
      {f.target ? <div className="tgt">→ {f.target}</div> : null}
      <div className="bar">
        <i style={{ width: `${progress}%` }} />
      </div>
    </div>
  );
}
