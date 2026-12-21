/**
 * workflow-guard.mjs — 发令安检（fail-late 防御，plan1 v3）。
 *
 * 背景（2026-11 实测复现）：AIT CLI 的写时门禁不拦"结构上放错位置的目标"——
 * 例如 `fsd create '<带冒号的 split id>'` 会被接受并创建一个独立文件，该 chunk
 * 既非根（文件 stem ≠ id）也非内部 split（父段 ≠ 文件 stem），错误要等到
 * `version confirm` 的六不变式校验才暴露（INVALID_FSD_DECOMPOSES /
 * INVALID_DETAILS）。手动模式用户自己承担；自动链会把错误推迟到流程末尾，
 * 前面工作全部作废。
 *
 * 本模块在 server 发令**之前**镜像 core validator（new_model_validator.py
 * `_is_root_chunk` / `_is_internal_split`）的判定规则做拦截：
 *   - lintCreateTask  —— POST /sessions 讨论任务 / 编排器组装的 create 目标
 *   - lintDecompose   —— fsd decompose 的 parent/child 结构
 *   - scanDraftContent —— 草稿正文里 `<!-- @id:… -->` 与目标文件归属
 *
 * 纯函数、零 IO、零依赖：graph 入参即 /api/info type=graph 的 DTO 形状
 * （{files:[{id,layer}], edges:[{type,from,to}]}），便于单测与编排器复用。
 * 本模块只做"命令结构"预检；语义门禁（PRD 契约、基线重复、token）仍由
 * core 写时门禁收口，阶段末 checkpoint（version confirm）兜底。
 */

/** 与 ait-agent guard.mjs ROOT_ID_RE 同口径（前端/agent/core 三处一致）。 */
const ROOT_ID_RE = /^\[(PRD|FSD|TDD)\]-[\w.-]{1,200}$/;
const LAYER_PREFIX = { prd: "[PRD]-", fsd: "[FSD]-", tdd: "[TDD]-" };

const OK = Object.freeze({ ok: true });

/** @returns {{ok: false, code: string, error: string, hint?: string}} */
function reject(code, error, hint) {
  return { ok: false, code, error, ...(hint ? { hint } : {}) };
}

function parentOf(chunkId) {
  return chunkId.split(":", 1)[0];
}

function fileStem(file) {
  return typeof file === "string" ? file.split("/").pop() : "";
}

/** graph（DTO 形状）→ chunk id → 所属 file 的索引；未知 id 返回 null。 */
function buildFileIndex(graph) {
  const idx = new Map();
  if (!graph || !Array.isArray(graph.files)) return idx;
  for (const f of graph.files) {
    if (f && typeof f.id === "string") {
      for (const c of f.chunks ?? []) {
        if (c && typeof c.id === "string") idx.set(c.id, f);
      }
    }
  }
  return idx;
}

/** 该 chunk 是否为某 FSD 文件的"文件内内部 split"（validator `_is_internal_split` 语义）。 */
function isInternalSplit(fileIndex, chunkId) {
  if (typeof chunkId !== "string" || !chunkId.includes(":")) return false;
  const f = fileIndex.get(chunkId);
  return !!f && f.layer === "fsd" && parentOf(chunkId) === f.id;
}

/**
 * 讨论任务 / create 目标的结构预检。
 * @param {{layer: "prd"|"fsd"|"tdd", rootChunkId: string, action: "add"|"modify", parent?: string|null}} task
 * @param {{files?: Array<{id: string, layer: string, chunks?: Array<{id: string}>}>, edges?: Array<{type: string, from: string, to: string}>}} graph
 */
export function lintCreateTask(task, graph) {
  const layer = task?.layer;
  const target = task?.rootChunkId;
  if (!LAYER_PREFIX[layer]) return reject("BAD_LAYER", `layer 必须是 prd|fsd|tdd，得到 ${layer}`);
  if (typeof target !== "string" || !target) return reject("BAD_TARGET", "rootChunkId 不能为空");
  if (!target.startsWith(LAYER_PREFIX[layer])) {
    return reject("ID_LAYER_MISMATCH", `目标 ${target} 前缀应为 ${LAYER_PREFIX[layer]}`);
  }
  if (!ROOT_ID_RE.test(parentOf(target)) && !/^\[(PRD|FSD|TDD)\]-[\w.:-]{1,200}$/.test(target)) {
    return reject("ID_FORMAT", `目标 ${target} 不是合法 chunk id（前缀/字符集）`);
  }
  const action = task.action ?? "add";
  if (action !== "add" && action !== "modify") return reject("BAD_ACTION", `action 只接受 add|modify，得到 ${action}`);

  const fileIndex = buildFileIndex(graph);

  // ── FSD：create 目标只能是"文件根 id"；带冒号的 split id 会落成独立文件，
  //    写时门禁放行、version confirm 才报（实测复现的 fail-late 陷阱）。
  if (layer === "fsd") {
    if (target.includes(":")) {
      return reject(
        "SPLIT_FILE_MISMATCH",
        `FSD split ${target} 不能作为 create 目标（会创建非法的独立文件）`,
        `split 须写入父文件：fsd create '${parentOf(target)}' --action modify；或用 fsd decompose '${target}' '<子根id>' 建子文件`,
      );
    }
    if (action === "add") {
      const parent = task.parent ?? null;
      if (typeof parent !== "string" || !parent.startsWith("[PRD]-") || parent.includes(":")) {
        return reject("BAD_PARENT", `FSD 新建根需要 --parent <PRD 根 id>，得到 ${parent}`);
      }
      // PRD 根 → FSD 根 derives 恰 1:1：父已有派生 FSD 时 add 必撞
      // PRD_FSD_LINK_NOT_UNIQUE（写时拦截，但提前提示能省一轮讨论）。
      const derived = (graph?.edges ?? []).find(
        (e) => e.type === "derives" && e.from === parent && !String(e.to).includes(":"),
      );
      if (derived) {
        return reject(
          "PRD_LINK_PREVIEW",
          `PRD 根 ${parent} 已派生 FSD ${derived.to}（1:1）`,
          `并入既有文件：fsd create '${derived.to}' --action modify`,
        );
      }
    } else {
      const f = (graph?.files ?? []).find((x) => x.layer === "fsd" && x.id === target);
      if (!f) {
        return reject(
          "TARGET_FILE_MISSING",
          `FSD 文件 ${target} 不存在，modify 无从落盘`,
          `新 FSD 文件应由 fsd decompose 产生；先核对 graph DTO`,
        );
      }
    }
  }

  // ── TDD：details 边的 dst 必须是根 chunk（无冒号）；parent 必须是 FSD 文件内 split。
  if (layer === "tdd") {
    if (target.includes(":")) {
      return reject(
        "TDD_SPLIT_INVALID",
        `TDD 目标 ${target} 含 split 段（details 只能连到 TDD 根 chunk）`,
        `改用根 id，如 [TDD]-<name>`,
      );
    }
    const parent = task.parent ?? null;
    if (typeof parent !== "string" || !parent.startsWith("[FSD]-") || !parent.includes(":")) {
      return reject("BAD_PARENT", `TDD create 需要 --parent <FSD 内部 split id>，得到 ${parent}`);
    }
    if (!isInternalSplit(fileIndex, parent)) {
      return reject(
        "PARENT_NOT_INTERNAL_SPLIT",
        `--parent ${parent} 不是 FSD 文件内的内部 split`,
        `parent 应形如 <FSD文件根id>:<split名> 且位于该文件内（graph: ${fileIndex.has(parent) ? "见 specgraph" : "当前图未收录"}）`,
      );
    }
  }

  // PRD：split 作为独立文件是合法形态（实测 version confirm 通过），
  // add/modify 的基线重复与 PRD 契约由 core 写时门禁收口（fail-fast）。
  return OK;
}

/**
 * fsd decompose <parent> <child> 的结构预检。
 * @param {string} parent 父（必须是某 FSD 文件内的内部 split）
 * @param {string} child 子（必须是新建 FSD 根 id，无冒号）
 * @param {object} graph 同 lintCreateTask
 */
export function lintDecompose(parent, child, graph) {
  if (typeof parent !== "string" || !parent.startsWith("[FSD]-") || !parent.includes(":")) {
    return reject("BAD_PARENT", `decompose parent 必须是 FSD 内部 split id（<根>:<split>），得到 ${parent}`);
  }
  if (typeof child !== "string" || !child.startsWith("[FSD]-") || child.includes(":") || !ROOT_ID_RE.test(child)) {
    return reject("BAD_CHILD", `decompose child 必须是无 split 段的 FSD 根 id，得到 ${child}`);
  }
  const fileIndex = buildFileIndex(graph);
  if (!isInternalSplit(fileIndex, parent)) {
    const f = fileIndex.get(parent);
    return reject(
      "PARENT_NOT_INTERNAL_SPLIT",
      f
        ? `parent ${parent} 位于文件 ${f.id}，但不是该文件的内部 split（父段 ${parentOf(parent)} ≠ 文件根）`
        : `parent ${parent} 不在当前图中（先写入其所在文件再拆分）`,
      `split 应先通过 fsd create '${parentOf(parent)}' --action modify 落入父文件`,
    );
  }
  if ((graph?.files ?? []).some((x) => x.layer === "fsd" && x.id === child)) {
    return reject("CHILD_EXISTS", `FSD 根 ${child} 已存在，decompose 的 child 必须新建`);
  }
  return OK;
}

/** 围栏感知的 `<!-- @id:xxx -->` 提取（代码围栏内的标记不算文档结构）。 */
export function extractChunkIds(markdown) {
  const ids = [];
  if (typeof markdown !== "string" || !markdown) return ids;
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/<!--\s*@id:\s*([^\s>]+?)\s*-->/);
    if (m) ids.push(m[1]);
  }
  return ids;
}

/**
 * 草稿正文预扫描：写入文件 <rootChunkId> 的内容里，每个 @id 都必须是
 * 根 chunk 或 <根>:<split> 内部块（文件是 chunk 归属的所有权边界）。
 * 防止 LLM 草稿夹带其它文件的 chunk id（同样写时放行、confirm 才炸）。
 * @param {string} rootChunkId 目标文件的根 chunk id（= 文件 stem）
 * @param {string} markdown 草稿正文
 */
export function scanDraftContent(rootChunkId, markdown) {
  const ids = extractChunkIds(markdown);
  if (!ids.length) {
    return reject(
      "ROOT_MISSING",
      `草稿里没有任何 @id 标记（ROOT_CHUNK_REQUIRED：必须逐字包含根 chunk ${rootChunkId}）`,
    );
  }
  if (!ids.includes(rootChunkId)) {
    return reject(
      "ROOT_MISSING",
      `草稿缺少目标根 chunk ${rootChunkId}（首个标记是 ${ids[0]}）`,
      `ROOT_CHUNK_REQUIRED：根 chunk 必须带自身正文出现在 --content 里`,
    );
  }
  const foreign = ids.filter((id) => id !== rootChunkId && parentOf(id) !== rootChunkId);
  if (foreign.length) {
    return reject(
      "FOREIGN_CHUNK_ID",
      `草稿包含不属于本文件的 chunk：${foreign.join(", ")}`,
      `文件 ${rootChunkId} 只能包含根 chunk 与 ${rootChunkId}:<split> 内部块；跨文件关系请走 specgraph 边（derives/depends_on 申报）`,
    );
  }
  return OK;
}

/** 便捷封装：同一份草稿的「任务 + 内容」联合预检。 */
export function lintDraft(task, graph, markdown) {
  const t = lintCreateTask(task, graph);
  if (!t.ok) return t;
  return scanDraftContent(task.rootChunkId, markdown);
}
