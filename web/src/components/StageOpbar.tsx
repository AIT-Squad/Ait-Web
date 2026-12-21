import { useStore } from "../state/store";
import { stageModel } from "../logic/workflow";
import Spinner from "./Spinner";

interface Props {
  /** create-version：工作流条 STEP 1 的同一个版本表单 */
  onCreateVersion: () => void;
  onExpandChat: () => void;
}

/** plan1 v4：主图上方的阶段提示与操作栏。提示、按钮、禁用条件全部由
 *  stageModel(store.workflow.state) 给出；执行中除「打开对话」外一律禁用（G4）。 */
export default function StageOpbar({ onCreateVersion, onExpandChat }: Props) {
  const store = useStore();
  const state = store.workflow?.state;
  if (!state?.ok) return null;
  const files = store.devSpec?.files ?? store.spec?.files ?? [];
  const model = stageModel(state, files);
  const cut = model.hint.indexOf(" · ");
  // 第八版 #2：创建版本在 boot 出现新版本之前一直在执行，两个入口的按钮同时转圈
  const creating = store.isBusy("create-version");
  // 表单型阶段动作的幂等键是 `stage:<act>`（CommandFormModal 的 submitCommand key）
  const busy = (act: string) => (act === "create-version" || act === "next-version" ? creating : store.isBusy(act) || store.isBusy(`stage:${act}`));

  /** 第九版本：有服务端命令表单的动作先弹框（填内容 → 装配 /ait 命令 → 投递可见会话）；
   *  其余仍是服务端编排动作（门禁 + 多条命令的组合），由编排器逐条投递并回显对话。 */
  const formFor = (act: string) => state.forms?.[act] ?? (act === "design-fsd" ? state.forms?.["gen-fsd"] : undefined);
  const run = (act: string) => {
    if (act === "create-version" || act === "next-version") return creating ? undefined : onCreateVersion();
    if (act === "open-chat") return onExpandChat();
    const form = formFor(act);
    if (form) {
      store.openModal({ type: "command", form, key: `stage:${act}` });
      return;
    }
    void store.workflowStep(act);
  };

  return (
    <div className="c-stage" data-testid="stage-opbar">
      <span className="c-stage-hint">
        <b>{cut < 0 ? model.hint : model.hint.slice(0, cut)}</b>
        {cut >= 0 ? model.hint.slice(cut) : ""}
        {model.em ? <em> · {model.em}</em> : null}
      </span>
      <span className="c-stage-acts">
        {model.actions.map((a) => (
          <button
            key={a.act}
            type="button"
            className={"btn sm " + (a.cls ?? "")}
            data-testid={`stage-act-${a.act}`}
            disabled={a.dis || state.busy || busy(a.act)}
            aria-busy={busy(a.act) || undefined}
            title={a.dis && a.title ? a.title : undefined}
            onClick={() => run(a.act)}
          >
            {a.label}
            {busy(a.act) ? <Spinner /> : null}
          </button>
        ))}
      </span>
    </div>
  );
}
