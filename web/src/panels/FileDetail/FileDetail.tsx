import { useStore } from "../../state/store";
import { chunkOps, fileOps } from "../../logic/detailOps";
import type { SpecEdge, SpecFile } from "../../types/spec";

const KIND_LBL: Record<string, string> = {
  root: "root",
  req: "需求 chunk",
  feature: "功能 split",
  test: ":TEST",
  tdd: "tdd",
};

function fileState(f: SpecFile): string {
  if (f.chunks.every((c) => c.state === "confirmed")) return "confirmed";
  if (f.chunks.some((c) => c.state === "working")) return "working";
  return "pending";
}

function edgesOf(edges: SpecEdge[], scope: { fid: string; cid?: string | null }) {
  const out: { e: SpecEdge; dir: "in" | "out" }[] = [];
  for (const e of edges) {
    if (scope.cid) {
      if (e.from === scope.cid) out.push({ e, dir: "out" });
      else if (e.to === scope.cid) out.push({ e, dir: "in" });
    } else {
      // file scope: any endpoint owned by this file
      const f = scope;
      void f;
    }
  }
  return out;
}

function fileEdges(edges: SpecEdge[], file: SpecFile) {
  const ids = new Set(file.chunks.map((c) => c.id));
  const out: { e: SpecEdge; dir: "in" | "out" }[] = [];
  for (const e of edges) {
    if (ids.has(e.from)) out.push({ e, dir: "out" });
    else if (ids.has(e.to)) out.push({ e, dir: "in" });
  }
  return out;
}

export default function FileDetail() {
  const store = useStore();
  const files = store.spec?.files ?? [];
  const edges = store.spec?.edges ?? [];
  const f = store.sel.fid ? files.find((x) => x.id === store.sel.fid) : null;
  if (!f) {
    return (
      <div className="detail">
        <div className="sect">文件详情</div>
        <div style={{ fontSize: 12, color: "var(--color-muted)", lineHeight: 1.8 }}>
          在图或文件树中选择一个文件或 split 查看详情：root / 功能 split / :TEST 分节、
          specgraph 边、TDD 的 target_file 与 codegen 入口。
        </div>
      </div>
    );
  }

  const c = store.sel.cid ? f.chunks.find((x) => x.id === store.sel.cid) : null;
  const scopeEdges = c ? edgesOf(edges, { fid: f.id, cid: c.id }) : fileEdges(edges, f);
  const dev = store.devVersion;
  // focus target: the selected chunk, else the file's root chunk
  const focusTarget = c?.id ?? f.id;
  const focused = store.focusCid === focusTarget;

  return (
    <div className="detail">
      <div className="id">docs/{f.path}</div>
      <div className="detail-title">
        <h2>{f.chunks[0]?.title ?? f.id}</h2>
        <button
          className={"focus-btn" + (focused ? " on" : "")}
          onClick={() => store.setFocus(focused ? null : focusTarget)}
          title={focused ? "退出聚焦，恢复全图" : "聚焦：图上只保留该 chunk 的 1-hop 邻域"}
        >
          {focused ? "Unfocus" : "Focus"}
        </button>
      </div>
      <dl className="kv">
        <dt>根 chunk</dt>
        <dd>{f.id}</dd>
        <dt>层级</dt>
        <dd>{f.layer.toUpperCase()}</dd>
        <dt>文件状态</dt>
        <dd>
          {fileState(f)}（chunks:{" "}
          {f.chunks
            .map((x) => (x.state === "confirmed" ? "✓" : x.state === "working" ? "●" : "○"))
            .join(" ")}
          ）
        </dd>
        <dt>版本</dt>
        <dd>
          {store.viewVersion} · {store.phase}
        </dd>
        {f.target ? (
          <>
            <dt>target_file</dt>
            <dd style={{ color: "var(--color-node-code)" }}>{f.target}</dd>
          </>
        ) : null}
      </dl>

      {(() => {
        // v2.1 explicit operation cards — same gate semantics as the context menu
        const ops = [...fileOps(store, f), ...(c ? chunkOps(store, f, c) : [])];
        return ops.length ? (
          <>
            <div className="sect">
              可做的操作{c ? `（选中：${c.id.split("/").pop() ?? c.id}）` : "（右键菜单仍可用）"}
            </div>
            <div className="ops">
              {ops.map((op, idx) => (
                <button
                  key={idx}
                  className={"op" + (op.pri ? " pri" : "")}
                  disabled={!op.enabled}
                  title={op.enabled ? undefined : op.why}
                  onClick={() => op.run?.()}
                >
                  <span className="ol">
                    {op.label}
                    {op.enabled ? <span className="arrow"> →</span> : null}
                  </span>
                  <span className="ow">{op.why}</span>
                </button>
              ))}
            </div>
          </>
        ) : null;
      })()}

      <div className="sect">文件大纲（root / splits / :TEST）</div>
      {f.chunks.map((ch) => (
        <div key={ch.id}>
          <div
            className={"orow" + (store.sel.cid === ch.id ? " sel" : "")}
            onClick={() => store.select(f.id, ch.id)}
            onContextMenu={(e) => store.openMenu(e, f.id, ch.id)}
          >
            <span className={"kbadge " + ch.kind}>{KIND_LBL[ch.kind]}</span>
            <span className="oid">{ch.id}</span>
            <span style={{ fontSize: 11, color: "var(--color-muted)" }}>{ch.title}</span>
            <span className={"ost " + (ch.state === "confirmed" ? "ok" : ch.state === "working" ? "cur" : "")}>
              {ch.state}
            </span>
          </div>
          {store.sel.cid === ch.id ? (
            <div className="md" style={{ margin: "2px 0 10px 34px" }}>
              {ch.body}
            </div>
          ) : null}
        </div>
      ))}

      <div className="sect">specgraph 边{c ? `（${c.id}）` : ""}</div>
      <div className="deps">
        {scopeEdges.length === 0 ? (
          <span className="chip">无边</span>
        ) : (
          scopeEdges.map(({ e, dir }, i) => {
            const other = dir === "out" ? e.to : e.from;
            return (
              <span
                className={"chip" + (c ? " rel" : "")}
                key={i}
                onClick={() => {
                  for (const ff of files) {
                    const hit = ff.chunks.find((x) => x.id === other);
                    if (hit) {
                      store.select(ff.id, hit.id);
                      return;
                    }
                  }
                }}
              >
                <span className="et">
                  {e.type}
                  {dir === "in" ? " ←" : " →"}
                </span>
                {other}
              </span>
            );
          })
        )}
      </div>

      {store.impact && !store.impact.loading ? (
        <>
          <div className="sect">
            impact 影响链（{store.impact.target} · {store.impact.count} 个受影响 chunk）
            <button
              className="ib-close"
              style={{ marginLeft: 8 }}
              onClick={() => store.clearImpact()}
              aria-label="清除 impact"
            >
              ×
            </button>
          </div>
          <div className="deps">
            {store.impact.count === 0 ? (
              <span className="chip">{store.impact.found ? "无受影响下游" : "目标不存在"}</span>
            ) : (
              store.impact.impacted.map((cid) => {
                const owner = files.find((ff) => ff.chunks.some((x) => x.id === cid));
                return (
                  <span
                    className="chip imp"
                    key={cid}
                    title={owner ? `docs/${owner.path}` : ""}
                    onClick={() => owner && store.select(owner.id, cid)}
                  >
                    <span className="et"> impacted</span>
                    {cid}
                  </span>
                );
              })
            )}
          </div>
        </>
      ) : null}

      {f.layer === "tdd" ? (
        <>
          <div className="sect">codegen</div>
          <div className="deps">
            <span
              className="chip tgtf"
              onClick={() =>
                store.startCodegen({ tddRootChunkId: f.id, version: dev ?? "" })
              }
            >
              生成代码（bundle 注入对话 · 上溯 {f.target}）
            </span>
            <span
              className="chip"
              onClick={() =>
                store.execAction(["codegen", "prepare", f.id, ...(dev ? ["--version", dev] : [])], {
                  showResult: true,
                  resultTitle: "codegen bundle 指针",
                })
              }
            >
              仅 prepare（bundle 指针）
            </span>
          </div>
        </>
      ) : null}

      <div className="sect">验收落点</div>
      <div style={{ fontSize: 11.5, color: "var(--color-secondary)", lineHeight: 1.7 }}>
        {f.layer === "prd"
          ? "本文件需求 chunk：用户级验收（用户故事 + EARS）。"
          : f.layer === "fsd"
            ? "集成验收：本文件 :TEST chunk（文件级）。"
            : "单测要求：TDD 正文（与 target_file 一一映射）。"}
      </div>
    </div>
  );
}
