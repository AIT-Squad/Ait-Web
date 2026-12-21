import type { Layer } from "../types/spec";

/** Hand-write templates aligned with new-model-format.md §5b/§6/§7:
 * PRD requirement chunks MUST carry 用户故事 + EARS 验收标准; FSD files are
 * root + feature splits + exactly one :TEST; TDD roots carry a target_file
 * yaml block. */

export function chunkTemplate(layer: Layer, rootId: string): string {
  if (layer === "prd") {
    return `<!-- @id:${rootId} -->
## 概述

范围：…（本域覆盖什么）。
不含：…（反向要求，归属哪个域）。
目标与度量：…。

<!-- @id:${rootId}:requirement_one -->
## 需求一

**用户故事:** 作为…，我希望…，以便…。

#### 验收标准
1. WHEN … THEN 系统 SHALL …
2. IF … THEN 系统 SHALL …
`;
  }
  if (layer === "fsd") {
    return `<!-- @id:${rootId} -->
## 功能域

职责边界：承接…；不负责…（反向要求）。

分解视图：
- :feature_one …
- :TEST 集成验收

<!-- @id:${rootId}:feature_one -->
## 功能一

功能描述：…

能力契约（provide-only）：
提供方式：…
接口：…

反向要求：不负责…（归属 …）。

<!-- @id:${rootId}:TEST -->
## 集成验收

WHEN … THEN …
`;
  }
  return `<!-- @id:${rootId} -->
## ${rootId}

\`\`\`yaml
target_file: src/…
\`\`\`

技术栈：…

文件职责：负责…；不负责…（反向要求）。

核心实现逻辑：…

单元测试要求：…
`;
}

/** Phase gate table — mirrors new_model_manager.py `_require_phase`:
 * prd ∈ {empty, prd-creating}; fsd ∈ {prd-confirm, fsd-creating};
 * tdd ∈ {fsd-confirm, tdd-creating}; layer confirm needs <layer>-creating. */
export interface LayerGate {
  create: string | null;
  confirm: string | null;
}

export function layerGates(phase: string, hasActiveVersion: boolean): Record<Layer, LayerGate> {
  const p = phase;
  const closed = (reason: string) => (hasActiveVersion ? reason : "NO_ACTIVE_VERSION · 先 version create");
  return {
    prd: {
      create: p === "empty" || p === "prd-creating" ? null : closed(`PRD_LAYER_CLOSED · 当前 ${p}`),
      confirm: p === "prd-creating" ? null : `需 prd-creating（当前 ${p}）`,
    },
    fsd: {
      create: p === "prd-confirm" || p === "fsd-creating" ? null : closed(`PRD_NOT_CONFIRMED · 当前 ${p}`),
      confirm: p === "fsd-creating" ? null : `需 fsd-creating（当前 ${p}）`,
    },
    tdd: {
      create: p === "fsd-confirm" || p === "tdd-creating" ? null : closed(`FSD_NOT_CONFIRMED · 当前 ${p}`),
      confirm: p === "tdd-creating" ? null : `需 tdd-creating（当前 ${p}）`,
    },
  };
}

/** v2.1 single-mainline pipeline step metadata (wording from the retired
 * ui-redesign-demo.html prototype). `cmd` mirrors the real ait commands;
 * indices are stable: 0 开版本 … 8 合入基线. */
export interface StepMeta {
  /** command hint shown in the pipe-guide (without the `ait ` prefix) */
  cmd: string;
  /** step name */
  lbl: string;
  /** short subtitle */
  sub: string;
  /** plain-language guidance for the pipe-guide */
  human: string;
}

export const STEPS: StepMeta[] = [
  { cmd: "version create <v>", lbl: "开版本", sub: "给这次改动开一个工作区", human: "先开一个版本（一次改动的工作区），后面所有产出都写在这里。" },
  { cmd: 'prd create "我要…"', lbl: "写需求", sub: "和 AI 把要做什么聊清楚（PRD）", human: "在右侧对话里描述需求，AI 会产出需求文档草稿。" },
  { cmd: "prd confirm", lbl: "冻结需求", sub: "需求定了就锁住（prd confirm）", human: "把需求文档锁定。之后想改，需要走新版本。" },
  { cmd: "fsd create", lbl: "写设计", sub: "拆成一个个功能模块（FSD）", human: "每个需求条目拆出一份设计文档，指明要改哪些模块。" },
  { cmd: "fsd confirm", lbl: "冻结设计", sub: "设计定了就锁住（fsd confirm）", human: "锁定全部设计文档。" },
  { cmd: "tdd create", lbl: "写实现蓝图", sub: "每个目标代码文件一份 TDD", human: "为每个目标代码文件写一份实现蓝图：职责与反向要求、函数签名、实现逻辑、单测要求。" },
  { cmd: "codegen", lbl: "生成代码", sub: "AI 依 TDD 出代码，直接写入目标文件", human: "把实现蓝图和现状代码打包给 AI，它给出的完整代码会直接落到目标文件里。" },
  { cmd: "version confirm", lbl: "过门禁", sub: "跑不变式与验收（version confirm）", human: "自动检查这次改动是否自洽、验收是否通过。" },
  { cmd: "version merge", lbl: "合入基线", sub: "原子合入，成为新 baseline", human: "把整个版本一次性合入主干。合入后本版本转为只读历史。" },
];

/** phase code → plain language (fallback: the raw phase code). */
export const PHASE_TXT: Record<string, string> = {
  empty: "还没开始：先开版本",
  "prd-creating": "写需求中：把要做什么聊清楚",
  "prd-confirm": "需求待冻结：检查 PRD 后锁定",
  "fsd-creating": "写设计中：把需求拆成模块",
  "fsd-confirm": "设计待冻结：检查 FSD 后锁定",
  "tdd-creating": "写实现蓝图：每个目标代码文件一份 TDD",
  "tdd-confirm": "生成代码：AI 出草稿，你采用",
  merged: "已合入（只读）",
};

/** Map a version phase onto the pipeline step that is currently active. */
export function pipelineIndex(phase: string): number {
  switch (phase) {
    case "empty":
    case "prd-creating":
      return 1; // prd create
    case "prd-confirm":
    case "fsd-creating":
      return 3; // fsd create (after prd confirm)
    case "fsd-confirm":
    case "tdd-creating":
      return 5; // tdd create
    case "tdd-confirm":
      return 6; // codegen
    case "merged":
      return 9; // all done
    default:
      return 0; // version create
  }
}
