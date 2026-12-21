import { useEffect, useMemo } from "react";
import { layerGates } from "../logic/templates";
import { deriveChain, filesOfChunk } from "../logic/chain";
import { useStore } from "../state/store";

/**
 * ChainWizard — M3 链式推进向导。
 *
 * 状态感知的引导器（不是第二条写路径）：从 specgraph 边推导起点 chunk 的
 * decompose→details→codegen 链路现状，把既有动作（editor modal / execAction /
 * guard 二次确认）串成一键流。每次落盘后 store.refresh() 刷新 spec，
 * 向导随数据自动步进。
 *
 * 向导打开期间，整条链（起点 + FSD split + 子 FSD + TDD）作为 tour 高亮
 * 集合写入 store.tourCids —— 图上以 accent pulse 动画标记（对齐 UA 的
 * isTourHighlighted 语义），关闭向导即清除。
 */
export default function ChainWizard() {
  const store = useStore();
  const m = store.modal;
  const active = m?.type === "chain";

  const files = store.spec?.files ?? [];
  const edges = store.spec?.edges ?? [];
  const dev = store.devVersion;
  const gates = layerGates(store.phase, !!dev);

  // start: explicit chunk > current selection > first working PRD chunk > null
  const startCid = useMemo(() => {
    if (m?.type !== "chain") return null;
    if (m.startCid) return m.startCid;
    if (store.sel.cid) return store.sel.cid;
    for (const f of files) {
      if (f.layer !== "prd") continue;
      const hit = f.chunks.find((c) => c.state === "working" && c.kind === "req");
      if (hit) return hit.id;
    }
    return null;
  }, [m, store.sel.cid, files]);

  const startFile = startCid ? filesOfChunk(files, startCid) : null;
  const chain = useMemo(() => (startCid ? deriveChain(edges, startCid) : null), [edges, startCid]);

  const setTour = store.setTour;
  useEffect(() => {
    if (!active) return;
    if (!startCid || !chain) {
      setTour([]);
      return;
    }
    setTour([startCid, ...chain.fsdSplits, ...chain.childFsds, ...chain.tdds].filter(Boolean));
    return () => setTour([]);
  }, [active, startCid, chain, setTour]);

  if (!active) return null;

  return (
    <>
      <div className="mh2">
        <h3>链式推进向导</h3>
        <p>
          版本 {dev ?? "（无活动版本）"} · phase {store.phase}
          {startCid ? ` · 起点 ${startCid}` : ""}
          {" ·每步落盘仍经 guard 二次确认，向导只做编排不重写数据。"}
        </p>
      </div>
      <div className="mb">
        <div className="chain-step">
          <div className="cs-h">
            <span className="cs-idx">1</span> 起点（PRD 需求 chunk）
          </div>
          {startCid ? (
            <div className="cs-body">
              <span className="chip" title={startFile ? `docs/${startFile.path}` : ""}>
                <span className="et">start</span> {startCid}
              </span>
            </div>
          ) : (
            <div className="cs-body">
              <span className="cs-hint">
                在图上右键一个 PRD 需求 chunk（req split）→「链式推进向导」，或先发起 PRD 讨论：
              </span>
              <button
                className="btn"
                disabled={!dev || !!gates.prd.create}
                title={gates.prd.create ?? ""}
                onClick={() => {
                  store.closeModal();
                  store.startDiscussion({ layer: "prd", rootChunkId: "[PRD]-app", version: dev ?? "", action: "add" });
                }}
              >
                发起 PRD 讨论
              </button>
              {gates.prd.create ? <span className="cs-why">{gates.prd.create}</span> : null}
            </div>
          )}
        </div>

        <div className="chain-step">
          <div className="cs-h">
            <span className="cs-idx">2</span> FSD 分解（derives / decomposes）
          </div>
          <div className="cs-body">
            {chain && chain.fsdSplits.length ? (
              <>
                {chain.fsdSplits.map((cid) => (
                  <span key={cid} className="chip" title="derives 下游">
                    <span className="et">derives</span> {cid}
                  </span>
                ))}
                {chain.childFsds.map((cid) => (
                  <span key={cid} className="chip" title="decomposes 子文件">
                    <span className="et">decomposes</span> {cid}
                  </span>
                ))}
              </>
            ) : (
              <span className="cs-hint">尚无 derives 下游 —— 右键起点 split 可拆出 FSD，或对既有 FSD 文件发起讨论。</span>
            )}
            <button
              className="btn"
              disabled={!startCid || !dev || !!gates.fsd.create}
              title={gates.fsd.create ?? (startCid ? "" : "先选择起点 chunk")}
              onClick={() => {
                store.closeModal();
                store.openModal({
                  type: "editor",
                  layer: "fsd",
                  rootChunkId: "",
                  version: dev ?? "",
                  action: "add",
                  // derives edge is born from `fsd create --parent <PRD root>`;
                  // decompose (split → child FSD) is a separate menu action
                  parent: startFile?.id ?? startCid ?? undefined,
                });
              }}
            >
              拆出子 FSD（decompose）
            </button>
            {gates.fsd.create ? <span className="cs-why">{gates.fsd.create}</span> : null}
          </div>
        </div>

        <div className="chain-step">
          <div className="cs-h">
            <span className="cs-idx">3</span> TDD 细化（details）
          </div>
          <div className="cs-body">
            {chain && chain.tdds.length ? (
              chain.tdds.map((cid) => {
                const tf = filesOfChunk(files, cid);
                return (
                  <span key={cid} className="chip" title={tf?.target ?? ""}>
                    <span className="et">details</span> {cid}
                    {tf?.target ? ` → ${tf.target}` : ""}
                  </span>
                );
              })
            ) : (
              <span className="cs-hint">尚无 details 下游 —— 从 FSD 叶 split / :TEST 新建 TDD。</span>
            )}
            <button
              className="btn"
              disabled={!dev || !!gates.tdd.create}
              title={gates.tdd.create ?? ""}
              onClick={() => {
                store.closeModal();
                store.openModal({
                  type: "editor",
                  layer: "tdd",
                  rootChunkId: "",
                  version: dev ?? "",
                  action: "add",
                  parent: (chain?.fsdSplits[0] ?? chain?.childFsds[0]) ?? undefined,
                });
              }}
            >
              新建 TDD
            </button>
            {gates.tdd.create ? <span className="cs-why">{gates.tdd.create}</span> : null}
          </div>
        </div>

        <div className="chain-step">
          <div className="cs-h">
            <span className="cs-idx">4</span> Codegen（bundle → 代码直接写入目标文件）
          </div>
          <div className="cs-body">
            {chain && chain.tdds.length ? (
              chain.tdds.map((cid) => (
                <button
                  key={cid}
                  className="btn pri"
                  disabled={store.phase !== "tdd-confirm" || store.readOnly}
                  title={store.phase !== "tdd-confirm" ? `需 tdd-confirm（当前 ${store.phase}）` : ""}
                  onClick={() => {
                    store.closeModal();
                    store.startCodegen({ tddRootChunkId: cid, version: dev ?? "" });
                  }}
                >
                  生成代码 · {cid}
                </button>
              ))
            ) : (
              <span className="cs-hint">链路出现 TDD 后，可在此一键 codegen（需 phase = tdd-confirm）。</span>
            )}
          </div>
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
