import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { chunkTags, decomposeNotice } from "../logic/workflow";
import { trace } from "../logic/trace";
import { useStore } from "../state/store";
import type { WorkflowMenuItem } from "../types/spec";

/** 右键菜单打开后 250ms 内的画布滚动不关闭（惯性滚动 / 自动滚入视野） */
const SCROLL_GRACE_MS = 250;
/** 状态栏高度：菜单下沿不能压住它 */
const STATUSBAR_H = 26;
const VIEWPORT_PAD = 8;

type MenuItem = Extract<WorkflowMenuItem, { act: unknown }>;
const isItem = (it: WorkflowMenuItem): it is MenuItem => "act" in it;

/** plan1 v4：右键 chunk 的菜单。菜单项只来自服务端矩阵 state.menu[fid]（按 chunk 类型与
 *  子状态给出），前端不写死；说明行渲染为 minfo，禁用项的副标题显示原因。
 *  关闭：mousedown 菜单外、Esc、滚动画布（宽限期外）、窗口缩放、任何其它状态变化（store 负责）。 */
export default function ContextMenu() {
  const store = useStore();
  const menu = store.menu;
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // 渲染后实测尺寸：下沿超出可视区（留出状态栏）时改为在光标上方，左右收进视口
  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const { width, height } = ref.current.getBoundingClientRect();
    const limit = window.innerHeight - STATUSBAR_H;
    const left = Math.max(VIEWPORT_PAD, Math.min(menu.x, window.innerWidth - width - VIEWPORT_PAD));
    const top = menu.y + height > limit ? Math.max(VIEWPORT_PAD, Math.min(menu.y, limit) - height) : menu.y;
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const onDoc = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) store.closeMenu();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") store.closeMenu();
    };
    const onScroll = () => {
      if (Date.now() - menu.at > SCROLL_GRACE_MS) store.closeMenu();
    };
    const onResize = () => store.closeMenu();
    // React Flow 的 zoom pane 在 mousedown 上 stopImmediatePropagation（d3-zoom），
    // 冒泡阶段到不了 document：用捕获阶段，画布任意空白处的左击都能关掉菜单。
    document.addEventListener("mousedown", onDoc, true);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    // React Flow 在内部容器上滚动：用捕获阶段监听画布内的所有滚动
    const canvas = document.querySelector(".c-graph-canvas");
    canvas?.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDoc, true);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      canvas?.removeEventListener("scroll", onScroll, true);
    };
  }, [menu, store.closeMenu]);

  if (!menu) return null;
  const file = store.spec?.files.find((f) => f.id === menu.fid);
  if (!file) return null;
  // FSD 的操作是功能块级的（PRD 是文件级）：右击功能块时用它自己的菜单与标签（menu / splitViews
  // 按功能块 id 给出）；没有功能块级菜单（右击文件本身、根 chunk、:TEST 或 PRD）时回到文件级菜单
  const state = store.workflow?.state;
  const cid = menu.cid ?? "";
  const chunkLevel = !!cid && !!state?.menu?.[cid];
  const key = chunkLevel ? cid : menu.fid;
  const items: WorkflowMenuItem[] = state?.menu?.[key] ?? [{ note: "工作流状态不可用：稍后右键重试" }];
  const tags = chunkTags((chunkLevel ? state?.splitViews : state?.chunks)?.[key]);
  // 服务端 designOrder：右击的功能块若还有「受波及待重设计」的依赖（depends_on 提供方），此刻不能继续
  // 设计（ait-core 会拒绝写入）——点击时弹窗提示先设计谁、按什么顺序
  const order = state?.designOrder?.[menu.fid];
  const ahead = chunkLevel ? order?.chunks?.[cid] : undefined;
  // 功能块之间有 depends_on：Decompose 不自动按队列拆完，弹窗提示应该先设计什么，由用户逐个做
  const dep = state?.decomposeOrder?.[menu.fid];
  const depAhead = chunkLevel ? dep?.chunks?.[cid] : undefined;

  return (
    <div className="menu c-menu" ref={ref} role="menu" style={pos ?? { left: -9999, top: -9999 }} aria-label={`${file.id} 操作菜单`} data-testid="chunk-menu">
      <div className="mh">
        <div className="t">{chunkLevel ? cid : file.id}</div>
        {tags.length > 0 && (
          <div className="c-menu-tags">
            {tags.map((t) => (
              <span key={t.label} className={`c-wtag ${t.cls}`}>
                {t.label}
              </span>
            ))}
          </div>
        )}
      </div>
      {items.map((it, i) =>
        isItem(it) ? (
          <button
            key={i}
            className="mi"
            role="menuitem"
            data-testid={`chunk-menu-${it.act.action}`}
            disabled={it.dis}
            onClick={() => {
              store.closeMenu();
              if (it.dis) return;
              // 依赖还没设计完：不打开表单，弹窗给出设计顺序
              if (it.act.action === "design-fsd" && ahead?.length && order) {
                store.openModal({
                  type: "notice",
                  title: "请先设计它依赖的功能块",
                  lines: [
                    `${cid} 依赖 ${ahead.map((a) => `${a.id}${a.title ? `（${a.title}）` : ""}`).join("、")}，这些功能块受本版本改动波及、还没有重新设计。`,
                    "依赖没有设计完时，这个功能块的设计无法写入。请按下面的顺序，逐个右击功能块选择「重新设计 FSD」。",
                  ],
                  order: order.queue,
                });
                return;
              }
              // 文件级 Decompose（会按队列拆完）或依赖还没拆完的功能块：只弹窗提示顺序，
              // 不执行命令；用户看清「应该先设计谁」后自行右击对应功能块逐个 Decompose
              if (it.act.action === "decompose" && dep && (!chunkLevel || depAhead?.length)) {
                store.openModal({ type: "notice", ...decomposeNotice(dep.queue, { fid: menu.fid, cid, ahead: depAhead }) });
                return;
              }
              // 第九版本：带 form 的项弹框收集内容 → 装配 /ait 命令 → 投递可见会话；
              // 无 form 的编排型动作（mark-done / redesign-tdd）仍走服务端编排。
              if (it.form) {
                // 右击的是功能块：把 id 预填进表单的 chunk 字段（留空 = 整个文件）；
                // Decompose 表单：右击的是可拆功能块时以它为父功能块，子根默认值随之切换
                const defaults: Record<string, string> = {};
                if (menu.cid) {
                  if (it.form.fields.some((f) => f.key === "chunk")) defaults.chunk = menu.cid;
                  const child = it.form.children?.[menu.cid];
                  if (child) Object.assign(defaults, { parent: menu.cid, child });
                }
                const form = Object.keys(defaults).length
                  ? { ...it.form, fields: it.form.fields.map((f) => (defaults[f.key] !== undefined ? { ...f, defaultValue: defaults[f.key] } : f)) }
                  : it.form;
                trace("menu-click", { action: it.act.action, fid: menu.fid, cid: menu.cid ?? null, defaults });
                store.openModal({ type: "command", form, key: `${it.act.kind}:${it.act.action}:${menu.fid}${menu.cid ? `:${menu.cid}` : ""}` });
                return;
              }
              if (it.act.kind === "chunk") void store.workflowChunk(it.act.action, it.act.chunkId ?? menu.fid);
              else void store.workflowStep(it.act.action);
            }}
          >
            {it.label}
            <span className="why">{it.dis ? it.why : it.desc}</span>
          </button>
        ) : (
          <div key={i} className="minfo" role="note">
            {it.note}
          </div>
        ),
      )}
      <div className="mf">左击空白处关闭 · Esc</div>
    </div>
  );
}
