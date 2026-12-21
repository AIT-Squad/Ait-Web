import { useStore } from "../state/store";

/** 工作流已常驻页面顶部通栏，不再是独立页签；总览固定，chunk 详情可关闭。 */
export default function TabBar() {
  const store = useStore();
  return (
    <div className="c-tabbar" role="tablist" aria-label="中间页签">
      {store.tabs.filter((t) => t.kind !== "workflow").map((t) => (
        <div
          key={t.id}
          role="tab"
          aria-selected={store.activeTab === t.id}
          className={"c-tab" + (store.activeTab === t.id ? " act" : "")}
          title={t.id.startsWith("detail:") ? t.id.slice(7) : t.label}
          onClick={() => store.activateTab(t.id)}
        >
          <span>{t.label}</span>
          {t.closable ? (
            <button
              className="c-tab-x"
              aria-label={`关闭 ${t.label}`}
              onClick={(e) => {
                e.stopPropagation();
                store.closeTab(t.id);
              }}
            >
              ×
            </button>
          ) : (
            <span className="c-tab-lk">固定</span>
          )}
        </div>
      ))}
    </div>
  );
}
