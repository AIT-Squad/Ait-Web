/** IntroOverlay — first-run 3-step onboarding modal (v2.1).
 * Controlled by App: `{open, onClose}`. "不再显示" persists a UI preference
 * in localStorage (`ait-web.intro-seen`) the moment it is toggled; the
 * top-bar "？ 新手引导" button can always reopen it. */
import { useEffect, useState } from "react";
import Term from "./Term";

export const INTRO_SEEN_KEY = "ait-web.intro-seen";

export default function IntroOverlay({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [never, setNever] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div className="intro-ovl" role="presentation" onClick={onClose}>
      <div className="intro-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
        <h3>欢迎使用 ait-web</h3>
        <p className="mh-sub">在开始前，记住三件事就够了 —— 剩下的词，鼠标放上去就有解释。</p>
        <div className="msteps">
          <div className="mstep">
            <div className="mi">1</div>
            <div>
              <b>这页是做什么的</b>
              <span>
                把一次代码改动变成一条流水线：<Term k="PRD">说清需求</Term> → 定设计 → 写
                <Term k="TDD">实现蓝图</Term> → AI 生成代码 → 验收后合入。全程可回溯、可审计。
              </span>
            </div>
          </div>
          <div className="mstep">
            <div className="mi">2</div>
            <div>
              <b>你只需要跟一条线走</b>
              <span>
                上方亮着的那一步，就是你现在该做的事。没亮起的步骤会告诉你“为什么还不能点”。其他区域（图、树、对话）都是这条线的辅助视图。
              </span>
            </div>
          </div>
          <div className="mstep">
            <div className="mi">3</div>
            <div>
              <b>看不懂的词，悬停即可</b>
              <span>
                凡是带<Term k="split">虚线下划线</Term>的词（<Term k="PRD">PRD</Term>、<Term k="split">split</Term>、
                <Term k="baseline">baseline</Term>…），把鼠标放上去就会出现一句话解释。不需要先读文档。
              </span>
            </div>
          </div>
        </div>
        <div className="mf">
          <label className="never">
            <input
              type="checkbox"
              checked={never}
              onChange={(e) => {
                setNever(e.target.checked);
                try {
                  if (e.target.checked) localStorage.setItem(INTRO_SEEN_KEY, "1");
                  else localStorage.removeItem(INTRO_SEEN_KEY);
                } catch {
                  /* storage unavailable — preference simply not persisted */
                }
              }}
            />{" "}
            不再显示
          </label>
          <button className="btn pri" onClick={onClose}>
            开始使用
          </button>
        </div>
      </div>
    </div>
  );
}
