import assert from "node:assert/strict";
import { test } from "node:test";

import {
  extractChunkIds,
  lintCreateTask,
  lintDecompose,
  lintDraft,
  scanDraftContent,
} from "../server/workflow-guard.mjs";

/**
 * 夹具：v0.2 正确形态（实测通过 version confirm 六不变式的结构）。
 *
 *   prd/[PRD]-v3test（根 + login split 在同文件）
 *   prd/[PRD]-v3test:session（PRD split 独立文件 —— 合法形态）
 *   fsd/[FSD]-v3test（根 + auth 内部 split + :TEST）
 *   tdd/[TDD]-password（TDD 根，details ← [FSD]-v3test:auth）
 *   derives: [PRD]-v3test → [FSD]-v3test（根 1:1）
 *   derives: [PRD]-v3test:login → [FSD]-v3test:auth（需求↔功能 M:N）
 *   details: [FSD]-v3test:auth → [TDD]-password
 */
const GRAPH = {
  files: [
    {
      id: "[PRD]-v3test",
      layer: "prd",
      chunks: [{ id: "[PRD]-v3test" }, { id: "[PRD]-v3test:login" }],
    },
    { id: "[PRD]-v3test:session", layer: "prd", chunks: [{ id: "[PRD]-v3test:session" }] },
    {
      id: "[FSD]-v3test",
      layer: "fsd",
      chunks: [{ id: "[FSD]-v3test" }, { id: "[FSD]-v3test:auth" }, { id: "[FSD]-v3test:TEST" }],
    },
    { id: "[TDD]-password", layer: "tdd", chunks: [{ id: "[TDD]-password" }] },
  ],
  edges: [
    { type: "derives", from: "[PRD]-v3test", to: "[FSD]-v3test" },
    { type: "derives", from: "[PRD]-v3test:login", to: "[FSD]-v3test:auth" },
    { type: "details", from: "[FSD]-v3test:auth", to: "[TDD]-password" },
  ],
};

/** v0.1 错误形态（实测写时放行、version confirm 才报 INVARIANT_VIOLATION）。 */
const BAD_GRAPH = {
  files: [
    {
      id: "[PRD]-v3test",
      layer: "prd",
      chunks: [{ id: "[PRD]-v3test" }, { id: "[PRD]-v3test:login" }],
    },
    { id: "[FSD]-v3test:auth", layer: "fsd", chunks: [{ id: "[FSD]-v3test:auth" }] },
    { id: "[FSD]-v3test:password", layer: "fsd", chunks: [{ id: "[FSD]-v3test:password" }] },
    { id: "[TDD]-v3test:password", layer: "tdd", chunks: [{ id: "[TDD]-v3test:password" }] },
  ],
  edges: [
    { type: "decomposes", from: "[FSD]-v3test:auth", to: "[FSD]-v3test:password" },
    { type: "details", from: "[FSD]-v3test:password", to: "[TDD]-v3test:password" },
  ],
};

const FSD_ROOT_MD = [
  "<!-- @id:[FSD]-v3test -->",
  "## v3test FSD",
  "",
  "<!-- @id:[FSD]-v3test:session -->",
  "### 会话续期",
  "",
  "```yaml",
  "derives: [\"[PRD]-v3test:session\"]",
  "```",
].join("\n");

// ── lintCreateTask ──────────────────────────────────────────────────────────

test("fail-late 复现：fsd create 带冒号 split id 被拦截（v0.1 实测陷阱）", () => {
  const r = lintCreateTask({ layer: "fsd", rootChunkId: "[FSD]-v3test:auth", action: "add" }, GRAPH);
  assert.equal(r.ok, false);
  assert.equal(r.code, "SPLIT_FILE_MISMATCH");
  assert.match(r.hint, /fsd create '\[FSD\]-v3test' --action modify/);
});

test("fail-late 复现：TDD 目标含冒号被拦截（details 只连 TDD 根）", () => {
  const r = lintCreateTask(
    { layer: "tdd", rootChunkId: "[TDD]-v3test:password", action: "add", parent: "[FSD]-v3test:password" },
    BAD_GRAPH,
  );
  assert.equal(r.code, "TDD_SPLIT_INVALID");
});

test("fsd modify 既有文件根通过（v0.2 正确形态）", () => {
  const r = lintCreateTask({ layer: "fsd", rootChunkId: "[FSD]-v3test", action: "modify" }, GRAPH);
  assert.deepEqual(r, { ok: true });
});

test("fsd modify 不存在的文件被拦截", () => {
  const r = lintCreateTask({ layer: "fsd", rootChunkId: "[FSD]-ghost", action: "modify" }, GRAPH);
  assert.equal(r.code, "TARGET_FILE_MISSING");
});

test("fsd add 需 --parent PRD 根；父已有派生 FSD 时提前预警 1:1 冲突", () => {
  const noParent = lintCreateTask({ layer: "fsd", rootChunkId: "[FSD]-fresh", action: "add" }, GRAPH);
  assert.equal(noParent.code, "BAD_PARENT");

  const clash = lintCreateTask(
    { layer: "fsd", rootChunkId: "[FSD]-fresh", action: "add", parent: "[PRD]-v3test" },
    GRAPH,
  );
  assert.equal(clash.code, "PRD_LINK_PREVIEW");
  assert.match(clash.hint, /fsd create '\[FSD\]-v3test' --action modify/);

  const fresh = lintCreateTask(
    { layer: "fsd", rootChunkId: "[FSD]-fresh", action: "add", parent: "[PRD]-other" },
    GRAPH,
  );
  assert.equal(fresh.ok, true);
});

test("tdd create：parent 必须是 FSD 文件内内部 split", () => {
  const ok = lintCreateTask(
    { layer: "tdd", rootChunkId: "[TDD]-session", action: "add", parent: "[FSD]-v3test:auth" },
    GRAPH,
  );
  assert.equal(ok.ok, true);

  const badParent = lintCreateTask(
    { layer: "tdd", rootChunkId: "[TDD]-session", action: "add", parent: "[FSD]-v3test:password" },
    BAD_GRAPH,
  );
  assert.equal(badParent.code, "PARENT_NOT_INTERNAL_SPLIT");

  const noSplit = lintCreateTask(
    { layer: "tdd", rootChunkId: "[TDD]-session", action: "add", parent: "[FSD]-v3test" },
    GRAPH,
  );
  assert.equal(noSplit.code, "BAD_PARENT");
});

test("prd：split 独立文件与根文件都是合法目标（实测 v0.2）", () => {
  assert.equal(lintCreateTask({ layer: "prd", rootChunkId: "[PRD]-v3test:session", action: "add" }, GRAPH).ok, true);
  assert.equal(lintCreateTask({ layer: "prd", rootChunkId: "[PRD]-v3test", action: "modify" }, GRAPH).ok, true);
});

test("基础校验：layer/前缀/空目标", () => {
  assert.equal(lintCreateTask({ layer: "xx", rootChunkId: "a", action: "add" }, GRAPH).code, "BAD_LAYER");
  assert.equal(lintCreateTask({ layer: "fsd", rootChunkId: "", action: "add" }, GRAPH).code, "BAD_TARGET");
  assert.equal(
    lintCreateTask({ layer: "fsd", rootChunkId: "[PRD]-hijack", action: "add" }, GRAPH).code,
    "ID_LAYER_MISMATCH",
  );
  assert.equal(
    lintCreateTask({ layer: "fsd", rootChunkId: "[FSD]-ok", action: "replace" }, GRAPH).code,
    "BAD_ACTION",
  );
});

// ── lintDecompose ───────────────────────────────────────────────────────────

test("decompose 正确形态通过（文件内 split → 新子根）", () => {
  const r = lintDecompose("[FSD]-v3test:auth", "[FSD]-auth-login", GRAPH);
  assert.deepEqual(r, { ok: true });
});

test("fail-late 复现：对独立文件 split 做 decompose parent 被拦截（v0.1 实测陷阱）", () => {
  const r = lintDecompose("[FSD]-v3test:auth", "[FSD]-password", BAD_GRAPH);
  // BAD_GRAPH 里 [FSD]-v3test:auth 是独立文件的根，不是 [FSD]-v3test 文件内的 split
  assert.equal(r.ok, false);
  assert.equal(r.code, "PARENT_NOT_INTERNAL_SPLIT");
});

test("decompose child 必须无冒号且新建", () => {
  assert.equal(lintDecompose("[FSD]-v3test:auth", "[FSD]-x:y", GRAPH).code, "BAD_CHILD");
  assert.equal(lintDecompose("[FSD]-v3test:auth", "[TDD]-wrong", GRAPH).code, "BAD_CHILD");
  assert.equal(lintDecompose("[FSD]-v3test:auth", "[TDD]-password", GRAPH).code, "BAD_CHILD");
  assert.equal(lintDecompose("[FSD]-v3test:auth", "[FSD]-v3test", GRAPH).code, "CHILD_EXISTS");
  assert.equal(lintDecompose("[FSD]-v3test", "[FSD]-child", GRAPH).code, "BAD_PARENT");
});

// ── scanDraftContent ────────────────────────────────────────────────────────

test("草稿包含根与内部 split 通过（v0.2 正确内容）", () => {
  const r = scanDraftContent("[FSD]-v3test", FSD_ROOT_MD);
  assert.deepEqual(r, { ok: true });
});

test("草稿夹带其它文件的 chunk id 被拦截", () => {
  const md = FSD_ROOT_MD + "\n<!-- @id:[FSD]-other:thing -->\nstray\n";
  const r = scanDraftContent("[FSD]-v3test", md);
  assert.equal(r.code, "FOREIGN_CHUNK_ID");
  assert.match(r.error, /\[FSD\]-other:thing/);
});

test("草稿缺根 chunk 被拦截（ROOT_CHUNK_REQUIRED 预检）", () => {
  const md = "<!-- @id:[FSD]-v3test:only -->\nsplit only\n";
  assert.equal(scanDraftContent("[FSD]-v3test", md).code, "ROOT_MISSING");
  assert.equal(scanDraftContent("[FSD]-v3test", "no ids at all").code, "ROOT_MISSING");
});

test("代码围栏内的 @id 标记不参与扫描", () => {
  const md = [
    "<!-- @id:[FSD]-v3test -->",
    "```",
    "<!-- @id:[FSD]-fenced:fake -->",
    "```",
  ].join("\n");
  assert.deepEqual(scanDraftContent("[FSD]-v3test", md), { ok: true });
});

test("extractChunkIds：围栏开关逐行翻转，~~~ 同样生效", () => {
  const md = "<!-- @id:a -->\n~~~\n<!-- @id:b -->\n~~~\n<!-- @id:c -->";
  assert.deepEqual(extractChunkIds(md), ["a", "c"]);
});

// ── lintDraft 联合预检 ──────────────────────────────────────────────────────

test("lintDraft：任务结构与内容归属联合校验", () => {
  const ok = lintDraft({ layer: "fsd", rootChunkId: "[FSD]-v3test", action: "modify" }, GRAPH, FSD_ROOT_MD);
  assert.equal(ok.ok, true);

  const badTask = lintDraft({ layer: "fsd", rootChunkId: "[FSD]-v3test:auth", action: "add" }, GRAPH, FSD_ROOT_MD);
  assert.equal(badTask.code, "SPLIT_FILE_MISMATCH");

  const badContent = lintDraft({ layer: "fsd", rootChunkId: "[FSD]-v3test", action: "modify" }, GRAPH, "junk");
  assert.equal(badContent.code, "ROOT_MISSING");
});
