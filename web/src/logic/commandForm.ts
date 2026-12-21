/** plan1 第九版本：主图命令表单的纯函数装配。
 *
 * 模板由服务端下发（WorkflowState.menu[*].form / forms），前端只做 `{{key}}` 替换与
 * 引号转义——转义规则对齐 ait-agent/src/orchestrator/command-parser.mjs 的分词：
 * 引号内 `\\` 与 `\"` 转义，外层用双引号包裹。这里不拼 argv、不复刻白名单。 */
import type { ActionForm } from "../types/spec";

export function escapeCommandArg(value: string): string {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

/** 把表单字段值替换进服务端模板，得到与手输一致的 `/ait …` 命令文本。
 *  可选字段留空时，模板里独占一层双引号的占位符连同引号一起省略（不发空实参 `""`）。 */
export function buildCommand(form: Pick<ActionForm, "template" | "fields">, values: Record<string, string>): string {
  const optional = new Set(form.fields.filter((f) => !f.required).map((f) => f.key));
  const template = form.template.replace(/ ?"\{\{(\w+)\}\}"/g, (m, key: string) =>
    optional.has(key) && !String(values[key] ?? "").trim() ? "" : m,
  );
  return template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => escapeCommandArg(values[key] ?? ""));
}

/** 表单打开时的初始值（defaultValue 优先）。 */
export function initialFormValues(form: ActionForm): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of form.fields) out[f.key] = f.defaultValue ?? "";
  return out;
}

/** 第一个未填的必填字段（返回 label；全部满足返回 null）。 */
export function missingRequired(form: ActionForm, values: Record<string, string>): string | null {
  const miss = form.fields.find((f) => f.required && !String(values[f.key] ?? "").trim());
  return miss ? miss.label : null;
}
