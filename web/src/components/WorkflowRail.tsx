import { useEffect, useState } from "react";
import { useStore } from "../state/store";
import { WORKFLOW_STATES, goLabel } from "../logic/workflow";
import type { WorkflowRun } from "../types/spec";
import Spinner from "./Spinner";

interface Props {
  onVersionForm: () => void;
  /** 展开右侧对话框（需求规划中在对话里输入需求） */
  onExpandChat: () => void;
}

const RUN_LABEL: Record<WorkflowRun["status"], string> = {
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  blocked: "受阻",
  stopped: "已停止",
};

/** plan1 v4：工作流常驻主列顶部。step / 行动标签 / 进度全部来自服务端 WorkflowState，
 *  这里只渲染与分发；门禁在服务端再判一次（前端的禁用只是展示）。 */
export default function WorkflowRail({ onVersionForm, onExpandChat }: Props) {
  const store = useStore();
  const wf = store.workflow;
  const state = wf?.state;
  const run = wf?.run ?? null;
  const running = run?.status === "running";
  const mode = wf?.mode ?? "manual";
  const files = store.devSpec?.files ?? store.spec?.files ?? [];
  const step = state?.step ?? 0;
  const merged = state?.merged ?? false;
  const [hint, setHint] = useState<string | null>(null);
  // 第八版 #2：开关 / 回退 / 当前节点的动作执行中 → 禁用并转圈
  const modeBusy = store.isBusy("mode");
  const revertBusy = store.isBusy("revert");
  const creating = store.isBusy("create-version");
  const nodeAct = state?.actions[0] ?? "";
  const nodeBusy = !!state && (creating ? !state.version : store.isBusy(nodeAct) || store.isBusy(`stage:${nodeAct}`));

  /** 自动执行开关：PRD 锁定后才可开启（merged / 无版本 / step < 3 置灰） */
  const autoDisabled = merged || !state?.version || step < 3;
  const autoWhy = merged
    ? "版本已合并：点击「新建下一个版本」开始新的迭代"
    : !state?.version
      ? "还没有开发版本：先创建版本"
      : step < 3
        ? "PRD 设计并锁定后才能开启自动执行"
        : mode === "auto"
          ? "关闭后：当前动作执行完即停在手动模式"
          : "开启后从当前阶段连续执行到版本合并，中间不询问";

  /** 浮层停留 12s 自动关闭 */
  useEffect(() => {
    if (!hint) return;
    const t = window.setTimeout(() => setHint(null), 12_000);
    return () => window.clearTimeout(t);
  }, [hint]);

  /** 第九版本：有命令表单的动作先弹框装配 /ait 命令（与手输同源），其余走服务端编排。 */
  const runStageAct = (act: string) => {
    const form = state?.forms?.[act] ?? (act === "design-fsd" ? state?.forms?.["gen-fsd"] : undefined);
    if (form) {
      store.openModal({ type: "command", form, key: `stage:${act}` });
      return;
    }
    void store.workflowStep(act);
  };

  /** 点击当前节点 = 原型 primary() 的分发；动作是否可用以服务端 actions 为准 */
  const primary = () => {
    if (running) return setHint(state?.merged ? "版本已合并" : "正在执行中，请稍候");
    if (mode === "auto") return setHint("自动执行中，由 AI 处理（关闭「自动执行」后可手动操作）");
    const has = (a: string) => !!state?.actions.includes(a);
    if (step === 0) return creating ? undefined : onVersionForm();
    if (step === 1) return has("create-prd") ? runStageAct("create-prd") : setHint("请先「确认锁定」或「丢弃」本次需求草稿");
    if (step === 3) {
      if (state?.sub === "idle") return runStageAct("gen-fsd");
      if (state?.sub === "draft") return setHint("请先「确认锁定」或「丢弃」本次 FSD 设计");
      return setHint(
        state?.pendingCount
          ? `还有 ${state.pendingCount} 个未处理 chunk：右击它们做 Decompose / 标记设计完成`
          : "所有 chunk 已处理，点击「继续往下走」",
      );
    }
    if (step === 5) {
      if (state?.sub === "idle") return runStageAct("design-tdd");
      return setHint("请「确认锁定」TDD 草稿，或「丢弃」回到实现规划中的初始状态");
    }
    const act = state?.actions[0];
    if (act && has(act) && act !== "next-version") return runStageAct(act);
    setHint("当前阶段没有可执行的动作");
  };

  const clickStep = (i: number) => {
    if (i < step) return setHint(`STEP ${i + 1}「${WORKFLOW_STATES[i].label}」已完成，可用「回退上一步」回到上一阶段`);
    if (i > step) return setHint(`请按顺序执行：当前是 STEP ${step + 1}「${WORKFLOW_STATES[Math.min(step, WORKFLOW_STATES.length - 1)].label}」`);
    if (!state?.version && i !== 0) return setHint("请先创建版本");
    if (running) return setHint(mode === "auto" ? "自动执行中，由 AI 处理" : "正在执行中，请稍候");
    primary();
  };

  /** 回退上一步（第六版：放在工作流条里）：目标阶段由服务端下发，没有对应命令时禁用 */
  const canRevert = !!state?.canRevertTo && !state.busy && !merged && !revertBusy;
  const revertTitle = !state?.canRevertTo
    ? merged
      ? "版本已合并，不可回退"
      : "当前阶段没有对应的回退命令：需求规划中请用「丢弃」"
    : `撤销最近一次阶段推进，回到「${state.canRevertTo}」`;

  const toggleAuto = () => {
    if (autoDisabled) return setHint(autoWhy);
    void store.setWorkflowMode(mode === "auto" ? "manual" : "auto");
  };

  const runBadge = () => {
    if (!run) return null;
    const label = `${RUN_LABEL[run.status] ?? run.status} · ${run.stage}`;
    const why = run.blocked?.message ?? run.error?.message ?? null;
    return (
      <span className={`c-wf-badge ${run.status}`} title={why ?? label} data-testid="wf-run-badge">
        {running ? <Spinner /> : null}
        {label}
      </span>
    );
  };

  return (
    <>
      <section className="c-wf" aria-label="研发工作流">
        <div className="c-wf-head">
          <span className="c-wf-title">
            工作流<span className="c-wf-sub"> · {WORKFLOW_STATES.length} 步 · 服务端状态驱动</span>
          </span>
          <span className="c-wf-now" data-testid="wf-now">
            {!state?.version
              ? ""
              : merged
                ? "全部完成 · 版本已合入 baseline"
                : `当前 STEP ${step + 1}「${WORKFLOW_STATES[step].label}」`}
          </span>
          <span className="spacer" />
          <span className="c-wf-progress" data-testid="wf-progress">
            {step} / {WORKFLOW_STATES.length} 已完成
          </span>
          <span className="c-wf-mode">
            模式 <b data-testid="wf-mode-name">{mode === "auto" ? "自动" : "手动"}</b>
            <button
              type="button"
              role="switch"
              aria-checked={mode === "auto"}
              aria-label="自动执行"
              className={"c-sw" + (mode === "auto" ? " on" : "")}
              data-testid="wf-auto-switch"
              disabled={autoDisabled || modeBusy}
              title={autoWhy}
              onClick={toggleAuto}
            />
            自动执行
            {modeBusy ? <Spinner /> : null}
          </span>
          <button
            type="button"
            className="btn sm c-wf-revert"
            data-testid="wf-revert"
            disabled={!canRevert}
            aria-busy={revertBusy || undefined}
            title={revertTitle}
            onClick={() => void store.revertWorkflow()}
          >
            {canRevert && state?.canRevertTo ? `回退到「${state.canRevertTo}」` : "回退上一步"}
            {revertBusy ? <Spinner /> : null}
          </button>
          {runBadge()}
        </div>
        <div className="c-wf-steps">
          {WORKFLOW_STATES.map((st, i) => {
            const done = i < step;
            // 状态尚未从服务端取回时没有「当前节点」（否则会对空状态取字段，整页白屏）
            const now = !!state && i === step && !merged;
            const cls = ["c-tnode", done ? "done" : "", now ? "now" : "", !state?.version || i > step ? "locked" : "", now && running ? "running" : ""].join(" ");
            return (
              <button
                key={st.phase}
                type="button"
                className={cls}
                data-testid={`wf-step-${i + 1}`}
                title={st.cmd}
                onClick={() => clickStep(i)}
              >
                <span className="c-tnode-n">{done ? `✓ STEP ${i + 1}` : `STEP ${i + 1}`}</span>
                <span className="c-tnode-l">{st.label}</span>
                <span className="c-tnode-p">phase: {st.phase}</span>
                {now && state ? <span className="c-tnode-go">{goLabel(state, files)}{nodeBusy ? <Spinner /> : null}</span> : null}
              </button>
            );
          })}
        </div>
      </section>

      {hint ? (
        <div className="c-wf-hint" role="status" data-testid="wf-step-hint">
          <div className="c-wh-body">
            <div className="c-wh-msg">{hint}</div>
          </div>
          <button type="button" className="btn sm c-wh-close" onClick={() => setHint(null)} aria-label="关闭提示">
            ×
          </button>
        </div>
      ) : null}
    </>
  );
}
