/**
 * elk.ts — ELK 分层布局封装（对齐 Understand-Anything dashboard 的布局方式）。
 *
 * 文件节点 + chunk→chunk 关系边作为 ELK 输入（chunk 边聚合到文件级，同
 * 文件对去重），产出文件节点坐标；布局随输入引用缓存，spec 未变不重算。
 * focus 模式下把输入收敛为「焦点 + 1-hop」子图后单独布局（UA GraphView
 * 的 focus 过滤语义）。
 */
import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkNode } from "elkjs/lib/elk.bundled.js";
import type { SpecEdge, SpecFile } from "../../types/spec";

const NODE_WIDTH = 208; // 与 global.css 的 .gnode 宽度一致
const LAYER_GAP = 90; // 层间距，决定 derives/details 边的纵向流向

const LAYOUT_OPTIONS: Record<string, string> = {
  algorithm: "layered",
  "elk.direction": "DOWN",
  "elk.layered.spacing.nodeNodeBetweenLayers": String(LAYER_GAP),
  "elk.spacing.nodeNode": "60",
  "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.padding": "[top=40,left=20,right=20,bottom=20]",
};

/** 节点高度估算：hd(24) + sub(20) + 行(20/个) + bar(11) + 内边距与余量(26)。 */
function estHeight(f: SpecFile): number {
  return 62 + f.chunks.length * 20 + (f.target ? 24 : 0) + 12;
}

/** focusCid 的 1-hop 邻域（chunk id 集合，含焦点自身）。 */
export function focusClosure(edges: SpecEdge[], focusCid: string): Set<string> {
  const keep = new Set<string>([focusCid]);
  for (const e of edges) {
    if (e.from === focusCid) keep.add(e.to);
    else if (e.to === focusCid) keep.add(e.from);
  }
  return keep;
}

/** chunk id → 所属文件 id 的映射。 */
export function ownerMap(files: SpecFile[]): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of files) for (const c of f.chunks) m.set(c.id, f.id);
  return m;
}

/** ELK 输入的文件级边：chunk 边按 (ownerFrom, ownerTo) 去重。 */
function fileLevelEdges(files: SpecFile[], edges: SpecEdge[]): { id: string; sources: string[]; targets: string[] }[] {
  const owner = ownerMap(files);
  const seen = new Set<string>();
  const out: { id: string; sources: string[]; targets: string[] }[] = [];
  for (const e of edges) {
    const src = owner.get(e.from);
    const tgt = owner.get(e.to);
    if (!src || !tgt || src === tgt) continue; // 同文件内部边不参与布局
    const key = `${src}|${tgt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: `le-${key}`, sources: [src], targets: [tgt] });
  }
  return out;
}

const cache: {
  files: SpecFile[] | null;
  edges: SpecEdge[] | null;
  focusCid: string | null;
  byId: Map<string, { x: number; y: number }> | null;
} = { files: null, edges: null, focusCid: null, byId: null };

const elk = new ELK();

/**
 * ELK 分层布局：files（可被 focus 子图预过滤）→ 文件节点坐标。
 * 调用方（GraphView useMemo）保证输入引用稳定，这里按引用做 memoization。
 */
export async function layoutFiles(
  files: SpecFile[],
  edges: SpecEdge[],
  focusCid: string | null,
): Promise<Map<string, { x: number; y: number }>> {
  if (
    cache.byId &&
    cache.files === files &&
    cache.edges === edges &&
    cache.focusCid === focusCid
  ) {
    return cache.byId;
  }

  const input: ElkNode = {
    id: "root",
    layoutOptions: LAYOUT_OPTIONS,
    children: files.map((f) => ({
      id: f.id,
      width: NODE_WIDTH,
      height: estHeight(f),
    })),
    edges: fileLevelEdges(files, edges),
  };

  const laid = await elk.layout(input);
  const byId = new Map<string, { x: number; y: number }>();
  for (const ch of laid.children ?? []) {
    if (typeof ch.x === "number" && typeof ch.y === "number") {
      byId.set(ch.id, { x: ch.x, y: ch.y });
    }
  }
  cache.files = files;
  cache.edges = edges;
  cache.focusCid = focusCid;
  cache.byId = byId;
  return byId;
}

/** 无关边淡化后的透明度（与 UA GraphView 的 selection edge styling 一致）。 */
export const FADED_EDGE_STROKE = "rgba(212,165,116,0.08)";
/** 选中关联边：加粗 + 高亮。 */
export const SELECTED_EDGE_STROKE = "rgba(212,165,116,0.8)";
export const SELECTED_EDGE_WIDTH = 2.5;
