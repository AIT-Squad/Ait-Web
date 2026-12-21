/** Step → store action mapping (v2.1): the single source shared by
 * PipelineBar (step cards / pipe-guide CTA) and ChatPanel quick buttons,
 * extracted from the former PipelineBar onStep switch so the two surfaces
 * never diverge. All actions go through the existing store actions —
 * no second write path. */
import type { StoreValue } from "../state/store";
import { STEPS } from "./templates";

export interface StepAction {
  label: string;
  enabled: boolean;
  why?: string;
  run: () => void;
}

const RO_WHY = "READ_ONLY_VIEW · 切换到当前开发版本后可操作";
const NO_VER = "NO_ACTIVE_VERSION · 先 version create";

/** Action for pipeline step `i` (0-based index into STEPS). */
export function stepAction(store: StoreValue, i: number): StepAction {
  const cmd = STEPS[i]?.cmd ?? "";
  const dev = store.devVersion ?? "";

  switch (cmd) {
    case "version create":
      return {
        label: STEPS[i].lbl,
        enabled: true,
        run: () => store.openModal({ type: "versionCreate" }),
      };
    case "prd create":
    case "tdd create":
    case "codegen":
      // create/codegen steps stay clickable in read-only views (old semantics)
      return {
        label: STEPS[i].lbl,
        enabled: true,
        run: () => store.openModal({ type: "chain", startCid: store.sel.cid }),
      };
    case "fsd create":
      // 方案设计：目标与提问由服务端编排器按图推导（designStage）
      return {
        label: STEPS[i].lbl,
        enabled: true,
        run: () => void store.workflowStep("gen-fsd"),
      };
    case "prd confirm":
    case "fsd confirm":
    case "tdd confirm": {
      const L = cmd.split(" ")[0] as "prd" | "fsd" | "tdd";
      const enabled = !store.readOnly && !!dev;
      return {
        label: STEPS[i].lbl,
        enabled,
        why: enabled ? undefined : store.readOnly ? RO_WHY : NO_VER,
        run: () =>
          store.execAction([L, "confirm", "--version", dev], {
            title: `确认 ${L.toUpperCase()} 层`,
            desc: `将执行层级命令 confirm —— 作用于整个 ${L.toUpperCase()} 层，不是单个 chunk。`,
            impact: [`冻结本层全部 working chunk`, `phase → ${L}-confirm`],
            warn: "层级 confirm 会冻结本层全部 working chunk；下游层的验证前提随之确定。",
          }),
      };
    }
    case "version confirm": {
      const enabled = !store.readOnly && !!dev;
      return {
        label: STEPS[i].lbl,
        enabled,
        why: enabled ? undefined : store.readOnly ? RO_WHY : NO_VER,
        run: () =>
          store.execAction(["version", "confirm", dev], {
            title: "Version confirm（门禁）",
            desc: "跑六不变式/acceptance 门禁并持久化 reconciliation plan。",
            impact: ["gate 通过后 freeze 确认计划", "失败则返回 violation 明细"],
          }),
      };
    }
    case "version merge": {
      const enabled = !store.readOnly && !!dev;
      return {
        label: STEPS[i].lbl,
        enabled,
        why: enabled ? undefined : store.readOnly ? RO_WHY : NO_VER,
        run: () =>
          store.execAction(["version", "merge", dev], {
            title: "Version merge（原子合入）",
            desc: "执行已确认计划，把 versions/<v>/ 合入 baseline（docs 仓产生锚点提交）。",
            impact: ["baseline 更新为本版本内容", "docs 仓产生 merge commit"],
            warn: "merge 后本版本转为 merged（只读历史视图）。",
          }),
      };
    }
    default:
      return { label: STEPS[i]?.lbl ?? "", enabled: false, why: NO_VER, run: () => {} };
  }
}
