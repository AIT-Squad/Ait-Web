import { useEffect, useState, type CSSProperties } from "react";
import ContextMenu from "./components/ContextMenu";
import ModalHost from "./components/ModalHost";
import SideTree from "./components/SideTree";
import Splitter from "./components/Splitter";
import StatusBar from "./components/StatusBar";
import TabBar from "./components/TabBar";
import TopBar from "./components/TopBar";
import WorkflowRail from "./components/WorkflowRail";
import VersionForm from "./components/VersionForm";
import ChatPanel from "./panels/ChatPanel/ChatPanel";
import ChunkDetailPane from "./panels/ChunkDetail/ChunkDetailPane";
import { hasToken } from "./api/token";
import { StoreProvider, codeHint, projectSlug, useStore } from "./state/store";
import GraphView from "./views/GraphView/GraphView";

/** Boot/specgraph failure: say why (reason code) instead of showing fake data. */
function BootError() {
  const store = useStore();
  const err = store.loadError!;
  const tokenIssue = !hasToken() || err.code.startsWith("FORBIDDEN");
  const hint = codeHint(err.code.split(" / ")[0]);
  return (
    <div className="boot-error" role="alert">
      <h1>ait-web 无法加载</h1>
      <p>
        原因码 <code>{err.code}</code>
        {hint ? ` · ${hint}` : ""}
      </p>
      <pre>{err.error}</pre>
      {tokenIssue && (
        <p className="boot-hint">
          缺少或失效的访问令牌：请使用服务端启动日志中打印的 <b>Console URL</b>（含 <code>?token=</code>）重新打开本页。
          令牌仅保存在当前标签页，新标签页需重新使用启动 URL。
        </p>
      )}
      <button className="btn pri" onClick={() => void store.retryBoot()}>
        重试
      </button>
    </div>
  );
}

interface RailProps {
  side: "left" | "right";
  label: string;
  badge?: string;
  onExpand: () => void;
}

/** 默认最小化后的 38px 竖排 rail；左右栏展开时中间列（含工作流）被压缩。 */
function Rail({ side, label, badge, onExpand }: RailProps) {
  const cls = side === "left" ? "side c-side" : "dock";
  return (
    <aside className={`${cls} mini c-rail`} aria-label={`展开${label}`}>
      <button type="button" className="c-rail-btn" onClick={onExpand} title={`展开${label}`}>
        <span className="c-rail-ic">{side === "left" ? "»" : "«"}</span>
        <span className="c-rail-txt">{label}</span>
        {badge ? <span className="c-rail-cnt">{badge}</span> : null}
      </button>
    </aside>
  );
}

function BlankInit({ onInit }: { onInit: () => void }) {
  return (
    <div className="c-blank">
      <div className="c-blank-ic">AIT</div>
      <div className="c-blank-big">当前是空白项目</div>
      <p className="c-blank-sm">
        没有任何版本、chunk 与关系数据，工作流也尚未显示。初始化对应 <code>ait init</code> 命令：
        创建 project-docs 规格仓、.meta 索引与本地 wrapper，之后才出现工作流。
      </p>
      <button className="btn pri" type="button" data-testid="init-btn" onClick={onInit}>
        Init 初始化项目（ait init）
      </button>
    </div>
  );
}

/** 下一个版本号：取最新已合入版本，末段 +1（v0.1 → v0.2）；没有 baseline 时从 v0.1 起 */
function nextVersionOf(merged: string[]): string {
  const last = merged.filter((v) => /^v\d+(\.\d+)*$/.test(v)).sort((a, b) => {
    const x = a.slice(1).split(".").map(Number);
    const y = b.slice(1).split(".").map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
    return 0;
  }).at(-1);
  if (!last) return "v0.1";
  const parts = last.slice(1).split(".");
  parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
  return `v${parts.join(".")}`;
}

function Shell() {
  const store = useStore();
  const [leftMini, setLeftMini] = useState(true);
  const [rightMini, setRightMini] = useState(true);
  const [initDone, setInitDone] = useState(false);
  const [versionForm, setVersionForm] = useState(false);
  // 合并后的「新建下一个版本」：默认版本号按 baseline 推导
  const [nextVersion, setNextVersion] = useState("v0.1");

  // 有新消息且用户没有手动最小化过右栏：store 递增 chatNonce，这里展开
  const chatNonce = store.chatNonce;
  useEffect(() => {
    if (chatNonce === 0) return;
    setRightMini(false);
    store.markChatExpanded();
  }, [chatNonce, store.markChatExpanded]);

  if (store.loadError) return <BootError />;

  const initialized = initDone || !!store.devVersion || (store.boot?.versions.versions.length ?? 0) > 0;
  const cssVars = {
    "--left-w": leftMini ? "38px" : `${store.layout.left}px`,
    "--right-w": rightMini ? "38px" : `${store.layout.right}px`,
    "--input-h": `${store.layout.input}px`,
  } as CSSProperties;

  // 项目名取服务端下发的目录名（`ait init --name` 只接受 [a-z0-9_-]{1,64}）：
  // 写死 ait_project 会让所有 chunk 前缀与项目脱钩，用户也无法在页面里改名。
  const projectName = projectSlug(store.boot?.project || store.boot?.projectRoot?.split("/").pop());

  const runInit = () => {
    setInitDone(true);
    void store.sendChat(`/ait init --name ${projectName}`);
  };

  const openRight = () => {
    setRightMini(false);
    store.markChatExpanded();
  };
  const closeRight = () => {
    setRightMini(true);
    store.markChatCollapsed();
  };

  const openVersionForm = () => {
    setNextVersion(nextVersionOf((store.boot?.versions.versions ?? []).filter((v) => v.status === "merged").map((v) => v.version)));
    setVersionForm(true);
  };

  const submitVersion = (version: string) => {
    setVersionForm(false);
    openRight(); // 创建命令的回执在对话里
    store.notify(`创建版本 ${version}…`);
    void store.createVersion(version).then((ok) => {
      store.notify(ok ? `已创建并切换到 ${version}` : `版本 ${version} 未创建：请看右侧对话回执`);
    });
  };

  return (
    <div className="app console" style={cssVars}>
      <TopBar
        initialized={initialized}
        rightOpen={!rightMini}
        onInit={runInit}
        onToggleLeft={() => setLeftMini((v) => !v)}
        onToggleRight={(open) => (open ? openRight() : closeRight())}
      />
      {initialized && <WorkflowRail onVersionForm={openVersionForm} onExpandChat={openRight} />}
      <div className="body">
        {leftMini ? (
          <Rail
            side="left"
            label="Chunk 树"
            badge={
              store.spec?.files.length
                ? `${store.spec.files.reduce((n, f) => n + f.chunks.length, 0)} chunks${store.workflow?.state?.pendingCount ? ` · ${store.workflow.state.pendingCount} 未处理` : ""}`
                : undefined
            }
            onExpand={() => setLeftMini(false)}
          />
        ) : (
          <SideTree onCollapse={() => setLeftMini(true)} />
        )}
        {!leftMini && <Splitter kind="left" />}

        <main className="stage">
          <TabBar />
          <div className="c-pane">
            {!initialized ? (
              <BlankInit onInit={runInit} />
            ) : store.activeTab === "overview" ? (
              <GraphView onCreateVersion={openVersionForm} onExpandChat={openRight} />
            ) : (
              <ChunkDetailPane cid={store.activeTab.slice(7)} />
            )}
          </div>
        </main>

        {!rightMini && <Splitter kind="right" />}
        {rightMini ? (
          <Rail side="right" label="对话" badge={store.unread ? `${store.unread} 条新消息` : undefined} onExpand={openRight} />
        ) : (
          <aside className="dock">
            <ChatPanel onCollapse={closeRight} />
          </aside>
        )}
      </div>
      <StatusBar />
      <ContextMenu />
      <ModalHost />
      {store.toast ? <div className="c-toast">{store.toast}</div> : null}
      {versionForm ? <VersionForm defaultVersion={nextVersion} onClose={() => setVersionForm(false)} onSubmit={submitVersion} /> : null}
    </div>
  );
}

export default function App() {
  return (
    <StoreProvider>
      <Shell />
    </StoreProvider>
  );
}
