/** One canonical chunk-action list shared by the detail tab's op bar and the
 * right-click menu (plan.md: "操作按钮和 chunk 的详细信息的操作一致").
 * All write paths still go through the store's existing gate-checked actions —
 * this module only defines the presentation order and labels.
 *
 * v3 第 2 条：取消「新增/修改 chunk」入口（写入草稿/修改 split editor 弹窗），
 * 保留讨论（层规划）、decompose、details→TDD 与只读操作——增改走讨论直写，
 * 反悔走 discard（见 ChatPanel 草稿卡与 server workflow-orchestrator）。 */
import type { StoreValue } from "../state/store";
import type { SpecChunk, SpecFile } from "../types/spec";
import { layerGates } from "./templates";

export interface ChunkAction {
  id: string;
  label: string;
  icon: string;
  /** non-empty = disabled, shown as the reason in a tooltip */
  why?: string;
  /** needs a writable version (locked in 仅预览) */
  write?: boolean;
  run: () => void;
}

export function chunkActions(store: StoreValue, file: SpecFile, chunk: SpecChunk): ChunkAction[] {
  const ro = store.readOnly ? "READ_ONLY_VIEW · 仅预览版本" : undefined;
  const gate = layerGates(store.phase, !!store.devVersion)[file.layer].create;
  const dev = store.devVersion ?? "";
  const writeWhy = ro ?? gate ?? undefined;

  const ops: ChunkAction[] = [
    { id: "detail", icon: "▸", label: "打开详情", run: () => store.openDetailTab(chunk.id) },
    {
      id: "focus",
      icon: "◎",
      label: "聚焦 1-hop",
      run: () => {
        store.setFocus(chunk.id);
        store.activateTab("overview");
      },
    },
    { id: "impact", icon: "◈", label: "影响分析", run: () => store.runImpact(chunk.id) },
    {
      id: "deps",
      icon: "⌗",
      label: "查看依赖 deps",
      run: () => store.execAction(["deps", chunk.id, "--direction", "both"], { showResult: true }),
    },
    {
      id: "discuss",
      icon: "✎",
      label: "发起讨论",
      why: writeWhy,
      write: true,
      // 文件来自当前图 → 必然已存在：走 modify（add 会在落盘时撞 DUPLICATE_BASELINE_CHUNK）
      run: () =>
        store.startDiscussion({ layer: file.layer, rootChunkId: file.id, version: dev, action: "modify" }),
    },
  ];

  if (chunk.kind === "feature" && file.layer === "fsd") {
    ops.push({
      id: "decompose",
      icon: "⑃",
      label: "Decompose 子 FSD",
      why: ro,
      write: true,
      // plan1 v4：走服务端 chunk 动作（子根 id 由服务端按父 split 推导，矩阵门禁在服务端再判一次）
      run: () => void store.workflowChunk("decompose", file.id),
    });
  }
  if (chunk.kind === "test") {
    ops.push({
      id: "tdd",
      icon: "⌁",
      label: "details → 新建 TDD",
      why: ro ?? layerGates(store.phase, !!store.devVersion).tdd.create ?? undefined,
      write: true,
      // 为该 FSD 设计 TDD 草稿（实现规划中）
      run: () => void store.workflowStep("design-tdd", file.id),
    });
  }
  return ops;
}
