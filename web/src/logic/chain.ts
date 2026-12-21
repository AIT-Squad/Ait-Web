import type { SpecEdge, SpecFile } from "../types/spec";

/** Derive the decompose→details chain from a starting chunk id using the
 * specgraph edges — the wizard is a state-aware guide over existing data,
 * never a second write path (all writes still go through editor modal +
 * guard confirm). */
export interface ChainState {
  /** FSD splits derived from the start chunk (derives edges) */
  fsdSplits: string[];
  /** child FSD files decomposed from those splits (decomposes edges) */
  childFsds: string[];
  /** TDD roots detailing from any FSD split / :TEST (details edges) */
  tdds: string[];
}

export function deriveChain(edges: SpecEdge[], startCid: string): ChainState {
  const fsdSplits = edges
    .filter((e) => e.type === "derives" && e.from === startCid)
    .map((e) => e.to);
  const splitSet = new Set(fsdSplits);
  const childFsds = edges
    .filter((e) => e.type === "decomposes" && splitSet.has(e.from))
    .map((e) => e.to);
  // details edges may originate from the child FSD files' own splits — match
  // by root prefix as well
  const isOwned = (cid: string) =>
    splitSet.has(cid) || childFsds.some((root) => cid === root || cid.startsWith(`${root}:`));
  const tdds = edges
    .filter((e) => e.type === "details" && isOwned(e.from))
    .map((e) => e.to);
  return { fsdSplits, childFsds, tdds };
}

export function filesOfChunk(files: SpecFile[], cid: string): SpecFile | null {
  return files.find((f) => f.chunks.some((c) => c.id === cid)) ?? null;
}
