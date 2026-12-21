import { useEffect, useMemo, useState } from "react";
import { useStore } from "../../state/store";
import type { Layer } from "../../types/spec";
import { WORKFLOW_STATES, nextStep, phaseLabel, stateIndexOf, uncoveredRequirements } from "../../logic/workflow";

const COLS: { key: "committed" | "staged" | "working"; label: string }[] = [
  { key: "committed", label: "committed" },
  { key: "staged", label: "staged" },
  { key: "working", label: "working" },
];

/** plan.md: a closable tab that shows state.md-equivalent workflow information —
 * 8 phases, the current one, next step, and per-stage chunk three-state detail.
 * Data comes only from /api/info type=state (StatePanel) + type=graph. */
export default function WorkflowPane() {
  const store = useStore();
  const [openState, setOpenState] = useState(() => store.phase || "empty");
  const [hintOpen, setHintOpen] = useState(false);
  useEffect(() => {
    setOpenState(store.phase || "empty");
    setHintOpen(false);
  }, [store.phase, store.viewVersion]);

  const files = store.spec?.files ?? [];
  const edges = store.spec?.edges ?? [];
  const panel = store.statePanel;
  const cur = stateIndexOf(store.phase);
  const uncovered = useMemo(() => uncoveredRequirements(files, edges), [files, edges]);
  const step = nextStep(store.phase, uncovered);
  /** 下一步是写设计时，入口统一到 FsdLauncher（与顶部工作流栏、流水线卡片同一条路）；
   * 全部需求已覆盖时 nextStep 给的是 fsd confirm，仍保持「填入输入框」。 */
  const fsdNext = step.cmd.startsWith("/ait fsd create");

  if (store.readOnly) {
    return (
      <div className="c-wf">
        <h2>工作流</h2>
        <div className="c-sub">
          {store.viewVersion} · {store.mergedView ? "历史版本" : "基线"} · 仅预览
        </div>
        <div className="c-archived">
          <div className="big">该版本已归档，仅可预览 chunk</div>
          没有阶段级快照，不显示阶段进度；切回「进行中」版本查看工作流。
        </div>
      </div>
    );
  }

  const st = WORKFLOW_STATES.find((s) => s.phase === openState) ?? WORKFLOW_STATES[0];
  const idx = WORKFLOW_STATES.indexOf(st);
  const titles = new Map(files.flatMap((f) => f.chunks.map((c) => [c.id, c.title] as const)));
  const idsOfLayer = (l: Layer) => {
    const declared = (panel?.[`${l}_chunks`] ?? []) as string[];
    return new Set([
      ...declared,
      ...files.filter((f) => f.layer === l).flatMap((f) => f.chunks.map((c) => c.id)),
    ]);
  };

  let stageBody;
  if (idx > cur) {
    stageBody = <div className="c-hintline">尚未开始。AIT 没有阶段级快照，这里不显示虚构的历史/未来进度。</div>;
  } else if (!st.layer) {
    stageBody = (
      <div className="c-hintline">
        {st.phase === "empty"
          ? "版本已创建，还没有 PRD chunk。下一步：在对话框输入 /ait prd create \"我要做一个新的需求\"。"
          : "版本已合入基线，三层 chunk 全部归档。"}
        {st.phase === "empty" && !store.devVersion ? (
          <button className="btn sm pri" onClick={() => store.openModal({ type: "versionCreate" })}>
            创建版本
          </button>
        ) : null}
      </div>
    );
  } else {
    const layerIds = idsOfLayer(st.layer);
    stageBody = (
      <>
        <div className="c-tri">
          {COLS.map(({ key, label }) => {
            const list = (panel?.[key] ?? []).filter((id) => layerIds.has(id));
            return (
              <div className={`c-col ${key}`} key={key}>
                <div className="c-col-h">
                  {label} · {list.length}
                </div>
                {list.length ? (
                  list.map((id) => (
                    <div
                      className="c-it"
                      key={id}
                      title={titles.get(id) ?? id}
                      onClick={() => store.openDetailTab(id)}
                    >
                      {id}
                    </div>
                  ))
                ) : (
                  <div className="c-none">—</div>
                )}
              </div>
            );
          })}
        </div>
        <div className="c-ro-hint">
          {panel
            ? "状态取自 /api/info type=state 的 StatePanel 三态；标题由 type=graph 的 chunk 补齐。"
            : "StatePanel 不可用：不展示虚构的阶段状态。"}
        </div>
      </>
    );
  }

  return (
    <div className="c-wf">
      <h2>工作流</h2>
      <div className="c-sub">
        {store.viewVersion} · 当前 <b>{phaseLabel(store.phase)}</b> · 时间线与后端 phase 严格同构（8 态）；点击任一状态查看该层 chunk 三态
      </div>

      <div className="c-timeline">
        {WORKFLOW_STATES.map((s, i) => (
          <button
            key={s.phase}
            className={"c-tnode" + (i < cur ? " done" : "") + (i === cur ? " now" : "") + (openState === s.phase ? " open" : "")}
            onClick={() => setOpenState(s.phase)}
          >
            <div className="c-tnode-n">
              {String(i + 1).padStart(2, "0")}
              {i < cur ? " ✓" : ""}
            </div>
            <div className="c-tnode-l">{s.label}</div>
            <div className="c-tnode-ph">{s.phase}</div>
          </button>
        ))}
      </div>

      <div className="c-panel-box">
        <h3>
          {st.label} <span className="c-note">{st.phase}</span>
        </h3>
        {stageBody}
      </div>

      <div className="c-panel-box">
        <h3>
          下一步 <span className="c-note">只陈述事实，不编造「应该规划几个」</span>
        </h3>
        <div className="c-hintline">
          当前 <code>{store.phase}</code> ·{" "}
          <button className="btn sm pri" onClick={() => setHintOpen((o) => !o)}>
            {hintOpen ? "收起提示" : "提示下一步"}
          </button>
        </div>
        {hintOpen ? (
          <>
            <div className="c-hintline">{step.hint}</div>
            {uncovered.length ? (
              <div className="c-unco">
                {uncovered.map((u) => (
                  <span className="c-u" key={u.id}>
                    {u.id} · {u.title}
                  </span>
                ))}
              </div>
            ) : null}
            <div className="c-hintline">
              {fsdNext ? (
                <>当前该写设计：<span className="c-cmd">{step.cmd}</span>。点「开始设计」由启动器把目标、FSD 根 id、parent 与首轮提问预填好，草稿回来再「写入工作区」。</>
              ) : (
                <>建议在对话框输入 <span className="c-cmd">{step.cmd}</span>。该命令发起讨论（草稿 + commit），不是直接创建。</>
              )}
            </div>
            <div className="c-wf-row">
              {fsdNext ? (
                <button className="btn sm pri" data-testid="wf-start-design" onClick={() => void store.workflowStep("gen-fsd")}>
                  开始设计 →
                </button>
              ) : (
                <button
                  className="btn sm pri"
                  onClick={() => {
                    store.fillComposer(step.cmd);
                    store.notify("已填入输入框（不自动发送）");
                  }}
                >
                  填入输入框
                </button>
              )}
              <button className="btn sm" onClick={() => setOpenState(WORKFLOW_STATES[Math.max(0, cur - 1)].phase)}>
                查看上一阶段的 chunk
              </button>
            </div>
          </>
        ) : null}
      </div>

      <div className="c-design-note">
        <b>本页的数据约定：</b>① 数据源是 <code>type=state</code> 的 StatePanel + <code>type=graph</code>，不读 state.md（它只写不读、只含 phase 与三态表）。<br />
        ② 8 态与 phase 一一对应，<code>tdd-confirm</code> 节点内用子状态标签承载「可开始生成代码 / 代码生成中」。<br />
        ③ 「下一步」只做 derives 边差集、不断言总数；写设计走启动器（目标/根 id/首轮提问预填，仍由用户点「开始设计」），其余步骤只把命令填入输入框、不自动发送。<br />
        ④ 历史 / baseline 版本不显示阶段进度（无阶段快照）；所有引导已收敛到本页签。
      </div>
    </div>
  );
}
