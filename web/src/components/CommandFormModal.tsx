import { useEffect, useState } from "react";
import { buildCommand, initialFormValues, missingRequired } from "../logic/commandForm";
import { trace } from "../logic/trace";
import { useStore } from "../state/store";
import Spinner from "./Spinner";

/** plan1 第九版本：主图命令表单弹层。
 *  字段、模板、skill 提示与影响清单全部来自服务端 ActionForm；提交 = 投递到当前可见会话，
 *  执行过程与结果由 SSE 显示在右侧对话（与手输 `/ait …` 同源、同会话、同门禁）。 */
export default function CommandFormModal() {
  const store = useStore();
  const m = store.modal;
  const form = m?.type === "command" ? m.form : null;
  const key = m?.type === "command" ? m.key ?? `command:${m.form.title}` : "command";
  const [values, setValues] = useState<Record<string, string>>(() => (form ? initialFormValues(form) : {}));
  const [err, setErr] = useState<string | null>(null);
  // 表单打开时记下初始值：与随后的 form-submit 对照，可确认提交的就是表单里显示的内容
  useEffect(() => {
    if (form) trace("form-open", { key, values });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  if (!form || m?.type !== "command") return null;

  const busy = store.chat.streaming || store.isBusy(key);
  const preview = buildCommand(form, values);
  const setField = (k: string, v: string) => {
    setValues((prev) => ({ ...prev, [k]: v }));
    setErr(null);
  };
  const submit = () => {
    if (busy) return;
    const miss = missingRequired(form, values);
    if (miss) {
      setErr(`请填写「${miss}」`);
      return;
    }
    store.closeModal();
    trace("form-submit", { key, text: preview });
    void store.submitCommand(preview, key);
  };

  return (
    <>
      <div className="mh2">
        <h3>{form.title}</h3>
        <p>{form.description}</p>
      </div>
      <div className="mb" data-testid="command-form">
        {form.skill ? (
          <div className="c-skillbox" data-testid="command-skill">
            <b>skill: {form.skill}（ait-agent）</b>
            <span>
              提示用户按组织架构拆分：先确认团队 / 小组 / 职责边界，再给出「组织结构 → FSD tree」对照表；一次 decompose = 一个父 split → 一个子 FSD 根。
            </span>
          </div>
        ) : null}
        {form.order?.length ? (
          <div className="c-skillbox" data-testid="command-order">
            <b>建议设计顺序 · depends_on（提供方先于使用方）</b>
            <span>{form.order.join(" → ")}</span>
          </div>
        ) : null}
        {form.fields.map((f) => (
          <div key={f.key}>
            <label className="fl" htmlFor={`cf-${f.key}`}>
              {f.label}
              {f.required ? " *" : ""}
            </label>
            {f.kind === "textarea" ? (
              <textarea
                id={`cf-${f.key}`}
                className="c-cmd-input c-cmd-textarea"
                data-testid={`command-field-${f.key}`}
                value={values[f.key] ?? ""}
                placeholder={f.placeholder ?? ""}
                spellCheck={false}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            ) : (
              <input
                id={`cf-${f.key}`}
                className="c-cmd-input"
                data-testid={`command-field-${f.key}`}
                value={values[f.key] ?? ""}
                placeholder={f.placeholder ?? ""}
                readOnly={f.kind === "readonly"}
                spellCheck={false}
                onChange={(e) => setField(f.key, e.target.value)}
              />
            )}
          </div>
        ))}
        <label className="fl">命令预览（提交后投递到当前可见会话）</label>
        <div className="c-cmd-preview" data-testid="command-form-preview">
          {preview}
        </div>
        {form.impact.length ? (
          <ul className="impact">
            {form.impact.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ul>
        ) : null}
        {err ? <div className="cs-why">{err}</div> : null}
      </div>
      <div className="mf">
        <span className="c-cmd-note">结果回到右侧对话；主图由回执刷新</span>
        <button className="btn" onClick={store.closeModal} disabled={busy}>
          取消
        </button>
        <button
          className="btn pri"
          data-testid="command-form-submit"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={submit}
        >
          发给对话执行
          {busy ? <Spinner /> : null}
        </button>
      </div>
    </>
  );
}
