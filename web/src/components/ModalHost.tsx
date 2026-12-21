import { useEffect, useMemo, useState } from "react";
import ChainWizard from "./ChainWizard";
import CommandFormModal from "./CommandFormModal";
import { deriveFsdRootId, isFsdRootId } from "../logic/fsdPlan";
import { writeImpact } from "../logic/menu";
import { chunkTemplate } from "../logic/templates";
import { useStore } from "../state/store";

export default function ModalHost() {
  const store = useStore();
  const modal = store.modal;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") store.closeModal();
    };
    if (modal) document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [modal, store]);

  if (!modal) return null;

  return (
    <div className="ovl" role="dialog" aria-modal="true" data-testid="modal" data-modal-type={modal.type} onMouseDown={(e) => e.target === e.currentTarget && store.closeModal()}>
      <div className="modal">
        {modal.type === "confirm" && <ConfirmView />}
        {modal.type === "editor" && <EditorView />}
        {modal.type === "versionCreate" && <VersionCreateView />}
        {modal.type === "result" && <ResultView />}
        {modal.type === "help" && <HelpView />}
        {modal.type === "chain" && <ChainWizard />}
        {modal.type === "childDesign" && <ChildDesignView />}
        {modal.type === "command" && <CommandFormModal />}
        {modal.type === "notice" && <NoticeView />}
      </div>
    </div>
  );
}

function ConfirmView() {
  const store = useStore();
  const m = store.modal;
  if (m?.type !== "confirm") return null;
  const [busy, setBusy] = useState(false);
  return (
    <>
      <div className="mh2">
        <h3>{m.title}</h3>
        <p>{m.desc}</p>
      </div>
      <div className="mb">
        <div className="cmd">{m.cmd}</div>
        <ul className="impact">
          {m.impact.map((i, n) => (
            <li key={n}>{i}</li>
          ))}
        </ul>
        {m.warn ? <div className="warnbox">{m.warn}</div> : null}
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal} disabled={busy}>
          取消
        </button>
        <button
          className={"btn " + (m.danger ? "danger" : "pri")}
          data-testid="modal-confirm"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await m.run();
            } finally {
              setBusy(false);
            }
          }}
        >
          {busy ? "执行中…" : m.warn ? "我已知悉，执行" : "确认执行"}
        </button>
      </div>
    </>
  );
}

/** 设计顺序提示：功能块的依赖（depends_on 提供方）还没设计完时，右击「继续设计 / 重新设计 FSD」不打开表单。 */
function NoticeView() {
  const store = useStore();
  const m = store.modal;
  if (m?.type !== "notice") return null;
  return (
    <>
      <div className="mh2">
        <h3>{m.title}</h3>
      </div>
      <div className="mb">
        {m.lines.map((t, n) => (
          <p key={n}>{t}</p>
        ))}
        {m.order?.length ? (
          <div className="c-skillbox" data-testid="notice-order">
            <b>建议设计顺序 · depends_on（提供方先于使用方）</b>
            <span>{m.order.map((x) => `${x.id}${x.waiting ? (m.orderLabels?.waiting ?? "（待重新设计）") : (m.orderLabels?.done ?? "（已设计）")}`).join(" → ")}</span>
          </div>
        ) : null}
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal}>
          知道了
        </button>
      </div>
    </>
  );
}

/** 手填 chunk 落盘（editor 弹层）。plan1 v4 起右键菜单不再提供该入口，
 *  目前只有未挂载的 ChainWizard 手填分支会打开它。 */
function EditorView() {
  const store = useStore();
  const m = store.modal;
  const [rootId, setRootId] = useState("");
  const [action, setAction] = useState<"add" | "modify">("add");
  const [content, setContent] = useState("");

  useEffect(() => {
    if (m?.type !== "editor") return;
    const defaultId = m.rootChunkId || (m.parent ? (m.layer === "fsd" ? "[FSD]-child" : "[TDD]-demo") : `[${m.layer.toUpperCase()}]-demo`);
    setRootId(defaultId);
    setAction(m.action);
    // add：无论是否预填了 id 都给一份可编辑的骨架（空内容等于让用户从零手写）
    setContent(m.action === "add" ? chunkTemplate(m.layer, defaultId) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [m]);

  if (m?.type !== "editor") return null;
  const valid = /^\[(PRD|FSD|TDD)\]-[a-z0-9_-]+$/.test(rootId) && content.trim().length > 0;

  return (
    <>
      <div className="mh2">
        <h3>手填 chunk 落盘</h3>
        <p>
          一条 <code>/ait write</code> 完成两阶段写入：prepare_discussion 取 context_token → <code>--content</code>
          全文落盘（版本工作副本，经确认卡）。格式须符合 new-model-format.md。
        </p>
      </div>
      <div className="mb">
        <label className="fl">层级 / 版本</label>
        <div style={{ fontSize: 12, color: "var(--color-secondary)", fontFamily: "var(--font-mono)" }}>
          {m.layer.toUpperCase()} · {m.version} · phase {store.phase}
          {m.parent ? ` · parent ${m.parent}` : ""}
        </div>
        <label className="fl">根 chunk id</label>
        <input type="text" value={rootId} onChange={(e) => setRootId(e.target.value)} spellCheck={false} />
        <label className="fl">action</label>
        <select value={action} onChange={(e) => setAction(e.target.value as "add" | "modify")}>
          <option value="add">add（新增）</option>
          <option value="modify">modify（整文件最终内容）</option>
        </select>
        <label className="fl">chunk markdown（--content）</label>
        <textarea value={content} onChange={(e) => setContent(e.target.value)} spellCheck={false} />
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal}>
          取消
        </button>
        <button
          className="btn pri"
          disabled={!valid}
          onClick={() => {
            const payload = {
              layer: m.layer,
              rootChunkId: rootId,
              version: m.version,
              action,
              content,
              parent: m.parent,
            };
            store.closeModal();
            store.writeAction(payload, writeImpact(m.layer, m.version, rootId, m.parent));
          }}
        >
          落盘（经确认弹窗）
        </button>
      </div>
    </>
  );
}

/** plan1 v4「说明」：两个场景与两种模式的用法（文案取自原型 openHelp）。 */
function HelpView() {
  const store = useStore();
  const rows: [string, string, string][] = [
    ["场景 1", "空白项目：Init → 版本创建 → 走完一个迭代 → 合并 baseline", "点 Init，再点 STEP 1 创建版本"],
    ["场景 2", "已有 baseline：创建新版本，主图显示全部 chunk，本次涉及的用颜色标识", "合并后点「新建下一个版本」，或 STEP 1"],
    ["手动模式", "右侧对话只负责会话与执行回执（不封装业务动作）；主图右键 / 操作栏装配 `/ait` 命令并显示过程与结果", "默认模式"],
    ["自动模式", "PRD 锁定后打开「自动执行」开关，AI 连续走到版本合并，命令与结果同样回显在对话", "工作流条右侧开关"],
  ];
  return (
    <>
      <div className="mh2">
        <h3>工作流说明</h3>
        <p>页面只渲染服务端给出的工作流状态；每个动作与在命令行逐个执行完全相同。</p>
      </div>
      <div className="mb">
        <table className="c-help-tb">
          <thead>
            <tr>
              <th>维度</th>
              <th>内容</th>
              <th>怎么试</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r[0]}>
                <td>
                  <b>{r[0]}</b>
                </td>
                <td>{r[1]}</td>
                <td>{r[2]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="c-help-p">
          <b>第九版本 · 产品操作一致性</b>：右边就是对话——不封装任何 <code>/ait</code> 业务动作；想通过对话执行，请自己输入
          <code>/ait prd create …</code> 等命令（斜杠补全只填文本）。主图负责封装命令：右击 chunk（如「设计 PRD」「设计 FSD」「Decompose」）
          弹框输入内容，实时预览 <code>/ait …</code>，提交后投递到当前可见会话，执行过程与结果显示在右侧对话；
          与手输同会话、同白名单、同门禁（<code>confirmGate</code>）。
          <br />
          <b>Decompose skill</b>：执行 <code>/ait fsd decompose</code> 时 agent 注入 <code>ait-fsd-decompose</code>：先确认团队 / 小组 / 职责边界，
          再给出「组织结构 → FSD tree」对照表，收敛后产出子 FSD 草稿。
          <br />
          编排型动作（丢弃、标记设计完成、自动执行）没有单条命令，由服务端编排并逐条把底层命令投递到对话；
          危险命令的二次确认仍走同一条命令 + 一次性 token 的往返。
          <br />
          标识：卡片 / 目录的小圆点与标签同源，表示「本版本涉及（新增 / 变更）」和「草稿 / 未处理 / 已完成」等工作流状态；层锁定后圆点不会消失，直到版本合入基线才清为本版本未涉及。
          <br />
          门禁：方案设计中还有「未处理」的 FSD、未拆分设计的需求条目或受波及未重设计的 chunk 时不能继续往下走；实现规划中还有 FSD 未设计 TDD 时不能锁定。
          <br />
          右键菜单：右击 chunk 打开，左击空白处关闭；chunk 靠近底部时菜单自动向上弹出。
        </p>
      </div>
      <div className="mf">
        <button className="btn sm pri" data-testid="help-close" onClick={store.closeModal}>
          关闭
        </button>
      </div>
    </>
  );
}

/** v3：右键 FSD split「Decompose 子 FSD」——收集子根 id 与意图后走讨论直写
 * （fsd + parent 的锚定式讨论，decomposes 边随写入原子出生），不再手填 editor。 */
function ChildDesignView() {
  const store = useStore();
  const m = store.modal;
  const dev = store.devVersion ?? "";
  const taken = useMemo(() => new Set((store.devSpec?.files ?? []).filter((f) => f.layer === "fsd").map((f) => f.id)), [store.devSpec]);
  const [childId, setChildId] = useState("");
  const [intent, setIntent] = useState("");

  useEffect(() => {
    if (m?.type !== "childDesign") return;
    setChildId(deriveFsdRootId(m.parent, taken));
    setIntent("");
  }, [m, taken]);

  if (m?.type !== "childDesign") return null;
  const valid = isFsdRootId(childId) && !taken.has(childId) && !!dev && !store.readOnly;
  const ask = [
    `为 FSD split ${m.parent}（${m.parentTitle}）向下拆分出子 FSD，新建文件 ${childId}：`,
    "- 结构：root（功能域职责边界 + 分解视图）+ N 个功能 split（功能描述 + 能力契约 provide-only）+ 恰 1 个 :TEST（文件级集成验收）；",
    "- 依赖申报：只有确实依赖同文件其它 split 时才写 depends_on: [...]，否则不写；",
    "- 根 chunk 带自身正文，其余只放本次新增的 split。",
    intent.trim() ? `- 拆分意图：${intent.trim()}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <>
      <div className="mh2">
        <h3>Decompose 子 FSD</h3>
        <p>
          父 split <code>{m.parent}</code> · 版本 {dev || "—"}：开一个讨论会话并自动发出第一轮提问，草稿直写版本工作区。
        </p>
      </div>
      <div className="mb">
        <label className="fl">子 FSD 根 chunk id</label>
        <input type="text" value={childId} spellCheck={false} data-testid="child-root-id" onChange={(e) => setChildId(e.target.value)} />
        <label className="fl">拆分意图（可选，留空用内置模板）</label>
        <textarea className="fsd-ask" value={intent} data-testid="child-intent" onChange={(e) => setIntent(e.target.value)} />
        {!dev || store.readOnly ? <div className="cs-why">READ_ONLY_VIEW · 切到当前开发版本后可操作</div> : null}
        {taken.has(childId) ? <div className="cs-why">该根 id 已存在，decompose 的子根必须新建</div> : null}
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal}>
          取消
        </button>
        <button
          className="btn pri"
          data-testid="child-start"
          disabled={!valid}
          onClick={() => {
            store.closeModal();
            void store.startDiscussionAndAsk({ layer: "fsd", rootChunkId: childId, version: dev, action: "add", parent: m.parent }, ask);
            store.notify("已发起子 FSD 设计讨论：草稿回来后点「写入工作区」");
          }}
        >
          开始设计 →
        </button>
      </div>
    </>
  );
}

function VersionCreateView() {
  const store = useStore();
  const [name, setName] = useState("");
  const valid = /^[a-z0-9][\w.-]*$/i.test(name);
  return (
    <>
      <div className="mh2">
        <h3>创建新版本</h3>
        <p>显式开启版本工作区（version create）；已存在同名将报错，活动版本未 merge 前不能开新版本。</p>
      </div>
      <div className="mb">
        <label className="fl">版本名</label>
        <input
          type="text"
          value={name}
          placeholder="如 v1.0"
          onChange={(e) => setName(e.target.value)}
          spellCheck={false}
        />
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal}>
          取消
        </button>
        <button
          className="btn pri"
          disabled={!valid}
          onClick={() => {
            // based_on 由 core 按数值序自动取最后一个已合入版本；
            // --based-on 不在命令白名单里，带上必失败
            const args = ["version", "create", name];
            store.closeModal();
            store.execAction(args, {
              title: "创建版本",
              desc: "将执行 version create —— 开启版本工作区（meta + 空 index）。",
              impact: [`新建 versions/${name}/ 工作区`, "phase → empty（等待 prd create 推进）"],
            });
          }}
        >
          创建
        </button>
      </div>
    </>
  );
}

function ResultView() {
  const store = useStore();
  const m = store.modal;
  if (m?.type !== "result") return null;
  return (
    <>
      <div className="mh2">
        <h3>{m.title}</h3>
        <p>命令与结果（单 JSON 契约）：</p>
      </div>
      <div className="mb">
        <div className="cmd">{m.cmd}</div>
        <div className="md" style={{ marginTop: 12, maxHeight: 320 }}>
          {JSON.stringify(m.result.data ?? { ok: m.result.ok, error: m.result.error, code: m.result.code }, null, 2)}
        </div>
      </div>
      <div className="mf">
        <button className="btn" onClick={store.closeModal}>
          关闭
        </button>
      </div>
    </>
  );
}
