import { useState } from "react";

interface Props {
  /** 默认版本号（合并后「新建下一个版本」按 baseline 推导；首次创建为 v0.1） */
  defaultVersion?: string;
  onClose: () => void;
  onSubmit: (version: string) => void;
}

const VERSION_RE = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/; // 与 ait-core 同规则：vMAJOR.MINOR

/** plan1 第二版：STEP 1 由用户指定版本号后才创建版本。
 * 只收集版本号：`ait version create` 不接受 title（版本名称目前没有落库路径，
 * 与其收一个只出现在 toast 里的字段，不如不收）。 */
export default function VersionForm({ defaultVersion = "v0.1", onClose, onSubmit }: Props) {
  const [version, setVersion] = useState(defaultVersion);
  const [error, setError] = useState("");

  const submit = () => {
    const v = version.trim();
    if (!VERSION_RE.test(v)) {
      setError("版本号格式不正确：须为 v主版本号.次版本号（如 v1.0、v2.96）");
      return;
    }
    onSubmit(v);
  };

  return (
    <div className="c-mask" role="presentation" onClick={onClose}>
      <div className="c-modal" role="dialog" aria-label="创建版本" onClick={(e) => e.stopPropagation()}>
        <h2>创建版本</h2>
        <p className="c-modal-sub">
          STEP 1「版本创建」由你指定版本号；提交后执行 ait version create &lt;v&gt;，phase 从「—」流转到 empty。
        </p>
        <table className="c-form-tb">
          <tbody>
            <tr>
              <th>版本号 <em>*</em></th>
              <td>
                <input
                  data-testid="version-id"
                  value={version}
                  onChange={(e) => { setVersion(e.target.value); setError(""); }}
                  onKeyDown={(e) => { if (e.key === "Enter") submit(); }}
                  autoFocus
                  aria-label="版本号"
                />
              </td>
            </tr>
            <tr><th>基线</th><td className="ro">baseline（只读）</td></tr>
            <tr><th>将执行命令</th><td className="ro">ait version create {version.trim() || "<v>"}</td></tr>
          </tbody>
        </table>
        <div className="c-form-err" role="alert">{error}</div>
        <div className="c-modal-foot">
          <span className="c-modal-note">格式：v + 数字，如 v1 / v0.1 / v0.1.0</span>
          <span className="spacer" />
          <button type="button" className="btn sm" onClick={onClose}>取消</button>
          <button type="button" className="btn sm pri" data-testid="version-submit" onClick={submit}>
            创建版本并执行
          </button>
        </div>
      </div>
    </div>
  );
}
