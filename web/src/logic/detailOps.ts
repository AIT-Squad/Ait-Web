/** Explicit operation cards for FileDetail (v2.1): derive from menu.ts's
 * gate semantics so the op cards and the right-click menu can never
 * disagree on availability. All `run` callbacks are the very same store
 * actions the menu uses — no second write path. */
import type { StoreValue } from "../state/store";
import type { SpecChunk, SpecFile } from "../types/spec";
import { buildFileMenu, buildSplitMenu } from "./menu";

export interface DetailOp {
  label: string;
  /** unlock condition when disabled, availability note when enabled */
  why: string;
  enabled: boolean;
  /** primary op for the current phase (gold frame) */
  pri?: boolean;
  run?: () => void;
}

function markPri(ops: DetailOp[]): DetailOp[] {
  const first = ops.findIndex((o) => o.enabled && o.run);
  if (first >= 0) ops[first] = { ...ops[first], pri: true };
  return ops;
}

function toOps(items: { ic?: string; label: string; why?: string; run?: () => void }[]): DetailOp[] {
  return items.map((it) => ({
    label: (it.ic ? it.ic + " " : "") + it.label,
    why: it.why ?? "当前可做",
    enabled: !it.why && !!it.run,
    run: it.run,
  }));
}

/** File-level ops — mirrors buildFileMenu gate semantics. */
export function fileOps(store: StoreValue, file: SpecFile): DetailOp[] {
  return markPri(buildFileMenu(store, file).flatMap((g) => toOps(g.items)));
}

/** Selected-chunk ops — mirrors buildSplitMenu gate semantics. */
export function chunkOps(store: StoreValue, file: SpecFile, chunk: SpecChunk): DetailOp[] {
  return markPri(buildSplitMenu(store, file, chunk).flatMap((g) => toOps(g.items)));
}
