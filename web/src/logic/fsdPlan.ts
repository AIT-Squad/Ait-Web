import { commandText } from "../api/chat";
import type { SpecEdge, SpecFile } from "../types/spec";

/** FSD 设计启动器的纯计算层：把「哪些 PRD 需求还没被设计覆盖」算成一组
 * 可直接执行的目标（FSD 根 id / action / parent），并给出默认意图文案。
 *
 * 事实依据全部来自 specgraph，不做猜测：
 * - `derives` 的 PRD 需求 split → FSD split（M:N）是「已覆盖」的唯一凭据
 *   （it 由 FSD 内容里的临时 yaml 块申报，落盘时被剥离成边）；
 * - `derives` 的 PRD 根 → FSD 根是 1:1（第二根会被 PRD_FSD_LINK_NOT_UNIQUE 拒绝），
 *   所以同一 PRD 根下继续设计必须走既有 FSD 文件的 `--action modify`。 */

export interface FsdTarget {
  /** 本目标覆盖的 PRD 需求 split；null = 完善已有 FSD（无需求归属） */
  reqId: string | null;
  reqTitle: string;
  /** PRD 文件根 id —— 新建 FSD 根时的 derives 父锚点（1:1） */
  prdRootId: string;
  /** 本次写入的 FSD 文件根 id（既有文件或新推导出的 id） */
  fsdRootId: string;
  action: "add" | "modify";
}

export interface FsdPlan {
  /** 未覆盖的 PRD 需求，按文件内顺序 */
  targets: FsdTarget[];
  /** 图里已有的全部 FSD 根（无未覆盖需求时的「继续完善」候选） */
  fsdRoots: string[];
}

/** 与 agent 侧 ROOT_ID_RE 同口径（允许大小写/点/下划线），前端只做提前校验。 */
const FSD_ROOT_RE = /^\[FSD\]-[\w.-]{1,200}$/;

/** 与 CLI 的 ROOT_ID_RE 同口径（前端只做提前校验，最终仍由 core 收口）。 */
export function isFsdRootId(id: string): boolean {
  return FSD_ROOT_RE.test(id);
}

const isRootId = (id: string): boolean => !id.includes(":");

/** `[PRD]-loan:quota-check` → `[FSD]-loan-quota-check`（撞名自动加 -2/-3…）。 */
export function deriveFsdRootId(reqId: string, taken: Set<string>): string {
  const base =
    "[FSD]-" +
    reqId
      .replace(/^\[PRD\]-/, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase();
  const head = base === "[FSD]-" ? "[FSD]-feature" : base;
  let id = head;
  for (let n = 2; taken.has(id); n++) id = `${head}-${n}`;
  return id;
}

export function planFsdTargets(files: SpecFile[], edges: SpecEdge[]): FsdPlan {
  const derives = edges.filter((e) => e.type === "derives");
  const covered = new Set(derives.map((e) => e.from));
  const fsdRoots = files.filter((f) => f.layer === "fsd").map((f) => f.id);
  const taken = new Set(fsdRoots);
  const targets: FsdTarget[] = [];
  for (const f of files) {
    if (f.layer !== "prd") continue;
    // 一个 PRD 根只能派生一个 FSD 根：已有则后续设计都并入该文件
    const existingRoot = derives.find((e) => e.from === f.id && isRootId(e.to))?.to ?? null;
    for (const c of f.chunks) {
      if (!c.id.includes(":") || c.kind === "test" || covered.has(c.id)) continue;
      const fsdRootId = existingRoot ?? deriveFsdRootId(c.id, taken);
      taken.add(fsdRootId);
      targets.push({
        reqId: c.id,
        reqTitle: c.title,
        prdRootId: f.id,
        fsdRootId,
        action: existingRoot ? "modify" : "add",
      });
    }
  }
  return { targets, fsdRoots };
}

/** 默认第一轮提问：把 AIT 的硬约束说清，避免草稿因格式/申报缺失被打回。 */
export function buildFsdAsk(t: FsdTarget): string {
  const out: string[] = [];
  if (t.reqId) {
    out.push(
      t.action === "add"
        ? `为 PRD 需求 ${t.reqId}（${t.reqTitle}）设计 FSD，新建文件 ${t.fsdRootId}：`
        : `为 PRD 需求 ${t.reqId}（${t.reqTitle}）设计，写入既有 FSD 文件 ${t.fsdRootId}：`,
    );
  } else {
    out.push(`完善既有 FSD 文件 ${t.fsdRootId}：`);
  }
  out.push(
    "- 结构：root（功能域职责边界 + 分解视图）+ N 个功能 split（功能描述 + 能力契约 provide-only）+ 恰 1 个 :TEST（文件级集成验收）；",
  );
  if (t.reqId) {
    // id 含 `[`/`:`，YAML 流序列里必须加引号，否则 core 报 FSD_DECLARATION_INVALID
    out.push(
      `- 覆盖申报：在承接该需求的功能 split 正文里放一个 yaml 代码块 derives: [${JSON.stringify(t.reqId)}]（落盘时自动剥离成 derives 边）；`,
    );
  }
  out.push(
    "- 依赖申报：只有确实依赖同文件其它 split 时才写 depends_on: [...]，否则不写；",
    t.action === "modify"
      ? "- 只输出根 chunk（逐字带现有正文）+ 本次新增或变化的 split，不要整份复制既有内容。"
      : "- 根 chunk 带自身正文，其余只放本次新增的 split。",
  );
  return out.join("\n");
}

/** 同样的目标拼成一条可填进输入框的 `/ait` 命令（不自动发送）。 */
export function buildFsdCommand(t: FsdTarget, version: string, ask: string): string {
  const args = ["fsd", "create", t.fsdRootId, "--version", version, "--action", t.action];
  if (t.action === "add" && t.prdRootId) args.push("--parent", t.prdRootId);
  return commandText([...args, ask]);
}
