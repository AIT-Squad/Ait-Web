/** Static glossary for the term layer (v2.1 UI onboarding).
 * Module-level constant — built once at import, never rebuilt per render.
 * Wording mirrors the retired ui-redesign-demo.html prototype. */

export interface TermEntry {
  title: string;
  desc: string;
}

export const TERMS: Record<string, TermEntry> = {
  PRD: {
    title: "PRD · 需求文档",
    desc: "Product Requirement Doc：用用户语言写清楚“要做什么、验收标准是什么”。对应 docs/prd/ 目录。",
  },
  FSD: {
    title: "FSD · 设计文档",
    desc: "Feature Spec Doc：把一条需求拆成具体功能模块，指明改哪些模块、怎么拆。对应 docs/fsd/。",
  },
  TDD: {
    title: "TDD · 实现蓝图",
    desc: "文件级实现蓝图（白盒）：一份 TDD 唯一映射一个目标代码文件（target_file）。写清职责与反向要求、函数签名、实现逻辑、单测要求，代码按它生成。",
  },
  split: {
    title: "split · 拆分条目",
    desc: "文档里的一级小节，流水线的最小工作单元。状态：✓ 已冻结 / ● 进行中 / ○ 待处理。",
  },
  chunk: {
    title: "chunk · 条目",
    desc: "同 split：文档中可以被单独确认、单独追踪的最小单元。",
  },
  baseline: {
    title: "baseline · 基线",
    desc: "当前合入主干的内容快照。所有版本都从基线开出，验收后合回基线。",
  },
  "版本": {
    title: "版本（version）",
    desc: "一次改动的工作区：从 baseline 开出，改动全部暂存在这里，合入前不影响基线。",
  },
  phase: {
    title: "phase · 阶段",
    desc: "流水线当前推进到哪一步的内部代号（如 prd-confirm）。页面顶部的人话版本由它翻译而来。",
  },
  codegen: {
    title: "codegen · 代码生成",
    desc: "把实现蓝图（TDD）和现状代码打包（bundle）交给 AI；它给出的完整代码由 agent 直接写入交付的 target_file（项目根，project-docs 同级），AI 本身仍只读。",
  },
  acceptance: {
    title: "acceptance · 验收",
    desc: "你在 CLI 侧自配的验收命令，合入门禁会自动跑它并给出违规明细。",
  },
  confirm: {
    title: "confirm · 冻结",
    desc: "层级冻结命令：把该层全部 working chunk 锁定为 committed。冻结后想改，需要 revert 解锁或走新版本。",
  },
  merge: {
    title: "merge · 合入",
    desc: "把整个版本一次性原子合入 baseline（docs 仓产生锚点提交）。合入后本版本转为只读历史。",
  },
  derives: {
    title: "derives · 派生",
    desc: "PRD 根 → FSD 根的边：这份设计从这条需求派生而来。",
  },
  decomposes: {
    title: "decomposes · 拆分",
    desc: "FSD split → 子 FSD 的边：模块内再拆出独立子文档。",
  },
  details: {
    title: "details · 细化",
    desc: "叶 FSD split → TDD 的边：这个模块细化成该文件的实现蓝图。",
  },
  "depends_on": {
    title: "depends_on · 依赖",
    desc: "同父兄弟 split 之间的边：这个功能依赖那个兄弟功能先就位。",
  },
};

export function termOf(key: string): TermEntry | undefined {
  return TERMS[key];
}
