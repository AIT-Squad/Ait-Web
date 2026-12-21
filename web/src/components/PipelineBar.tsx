import { useStore } from "../state/store";
import { STEPS, layerGates, pipelineIndex } from "../logic/templates";
import { stepAction } from "../logic/stepActions";

/** v2.1 single-mainline pipeline: 9 step cards (done / now / locked) with
 * inline unlock reasons translated from the real phase + layer gates, plus
 * a pipe-guide row (N/9 progress, plain-language guidance, main CTA and
 * the matching ait command hint). Step actions come from stepActions.ts —
 * the same module ChatPanel quick buttons use. */

/** layer owning steps 1..5 (prd/fsd create + confirm) — for gate reasons */
const LAYER_OF: Record<number, "prd" | "fsd" | "tdd"> = { 1: "prd", 2: "prd", 3: "fsd", 4: "fsd", 5: "tdd" };

function lockWhy(phase: string, hasVersion: boolean, i: number, active: number): string {
  if (!hasVersion) return "NO_ACTIVE_VERSION · 先 version create";
  if (i === 6 && phase !== "tdd-confirm") {
    return `TDD_NOT_CONFIRMED · codegen 需 tdd-confirm（当前 ${phase}）`;
  }
  const layer = LAYER_OF[i];
  if (layer) {
    const g = layerGates(phase, true)[layer];
    const need = STEPS[i].cmd.startsWith(layer + " confirm") ? g.confirm : g.create;
    if (need) return need;
  }
  if (active >= 1) return `完成第 ${active} 步（${STEPS[active - 1].lbl}）后解锁`;
  return "跟着当前步骤走，随后解锁";
}

export default function PipelineBar() {
  const store = useStore();
  const merged = store.phase === "merged";
  const active = store.devVersion ? (merged ? STEPS.length : pipelineIndex(store.phase)) : 0;
  // steps 7/8 (version confirm / merge) become available once TDD is confirmed
  const gateReady = !merged && store.phase === "tdd-confirm";
  const act = stepAction(store, active);

  return (
    <nav className="pipeline-cards" aria-label="主流程">
      {STEPS.map((s, i) => {
        const done = merged || i < active;
        const now = !merged && i === active;
        const locked = !done && !now && !(gateReady && i >= 7);
        const step = stepAction(store, i);
        const clickable = (now || done || (gateReady && i >= 7)) && step.enabled;
        const why = locked ? lockWhy(store.phase, !!store.devVersion, i, active) : step.enabled ? undefined : step.why;
        const cls = done ? " done" : now ? " now" : locked ? " locked" : "";
        return (
          <button
            key={s.cmd}
            className={"pcard" + cls + (clickable ? " clickable" : "")}
            disabled={!clickable}
            aria-label={`第 ${i + 1} 步：${s.lbl}`}
            title={why ?? (clickable ? `下一步动作：${s.cmd}` : undefined)}
            onClick={() => clickable && step.run()}
          >
            <span className="num">{done ? "✓" : i + 1}</span>
            <span className="pl">{s.lbl}</span>
            <span className="ps">{s.sub}</span>
            {locked && why ? <span className="unlock">🔒 {why}</span> : null}
          </button>
        );
      })}
      <div className="pguide">
        {merged ? (
          <>
            <span className="gi">✓</span> 本版本已完成并合入 baseline。想继续迭代：
            <button className="btn" onClick={() => store.openModal({ type: "versionCreate" })}>
              开一个新版本
            </button>
            <span className="go">$ ait version list</span>
          </>
        ) : (
          <>
            <span className="gi">
              {active + 1}/{STEPS.length}
            </span>{" "}
            现在：<b>{STEPS[active].human}</b>
            <button className="btn pri" disabled={!act.enabled} title={act.why} onClick={() => act.run()}>
              去做这一步 →
            </button>
            <span className="go">$ ait {STEPS[active].cmd}</span>
          </>
        )}
      </div>
    </nav>
  );
}
