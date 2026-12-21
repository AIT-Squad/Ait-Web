import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../state/store";

interface Item {
  value: string;
  tag: string;
  live: boolean;
}

/** 进行中版本（开发版本）置顶标「进行中」，历史版本 / baseline 标「仅预览」。
 * v2.x 后版本数量很大（60+），原生 select 无法搜索：改为带过滤框的下拉，
 * 支持输入过滤、↑↓ 移动、Enter 选择、Esc / 点击外部关闭。 */
export default function VersionSelect() {
  const store = useStore();
  const versions = store.boot?.versions.versions ?? [];
  const dev = store.devVersion;
  const view = store.viewVersion;

  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [cursor, setCursor] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const items = useMemo(() => {
    const kw = q.trim().toLowerCase();
    const match = (v: string) => !kw || v.toLowerCase().includes(kw);
    const list: Item[] = [];
    if (dev && dev !== "baseline" && match(dev)) {
      list.push({ value: dev, tag: "进行中", live: true });
    }
    if (match("baseline")) list.push({ value: "baseline", tag: "仅预览", live: false });
    for (const v of versions) {
      if (v.version === dev || v.version === "baseline") continue;
      if (!match(v.version)) continue;
      list.push({ value: v.version, tag: "仅预览", live: false });
    }
    // viewVersion 不在版本列表（如已被清理的旧视图）时保留入口
    if (
      view !== "baseline" &&
      view !== dev &&
      !versions.some((v) => v.version === view) &&
      match(view)
    ) {
      list.push({ value: view, tag: "仅预览", live: false });
    }
    return list;
  }, [versions, dev, view, q]);

  useEffect(() => {
    if (!open) {
      setQ("");
      setCursor(0);
    }
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [open]);
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);
  useEffect(() => {
    setCursor((c) => Math.min(c, Math.max(items.length - 1, 0)));
  }, [items.length]);

  const currentTag = view === "baseline" ? "仅预览" : view === dev ? "进行中" : "仅预览";
  const pick = (v: string) => {
    setOpen(false);
    if (v !== view) store.setViewVersion(v);
  };

  return (
    <div className="c-vsel" ref={rootRef}>
      <button
        type="button"
        className="c-vsel-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label="版本选择"
        data-testid="version-select"
        title={`当前视图 ${view}（${currentTag}）· 点击切换`}
        onClick={() => setOpen((o) => !o)}
      >
        <span className={"c-vsel-dot" + (view === dev ? " live" : "")} />
        {view}
        <span className="c-vsel-tag">{currentTag}</span>
        <span className="c-vsel-caret">▾</span>
      </button>
      {open ? (
        <div className="c-vsel-pop" role="listbox" aria-label="版本列表">
          <input
            ref={inputRef}
            className="c-vsel-q"
            type="search"
            value={q}
            placeholder={`搜索 ${versions.length + 1} 个版本…`}
            aria-label="搜索版本"
            data-testid="version-search"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setOpen(false);
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setCursor((c) => Math.min(c + 1, items.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setCursor((c) => Math.max(c - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (items.length > 0) pick(items[Math.min(cursor, items.length - 1)].value);
              }
            }}
          />
          {items.length === 0 ? (
            <div className="c-vsel-empty">没有匹配「{q.trim()}」的版本</div>
          ) : (
            <div className="c-vsel-list">
              {items.map((it, idx) => (
                <button
                  key={it.value}
                  type="button"
                  role="option"
                  aria-selected={it.value === view}
                  data-testid={`version-item-${it.value}`}
                  className={
                    "c-vsel-item" +
                    (idx === cursor ? " cur" : "") +
                    (it.live ? " live" : "") +
                    (it.value === view ? " curview" : "")
                  }
                  onMouseEnter={() => setCursor(idx)}
                  onClick={() => pick(it.value)}
                >
                  <span className={"c-vsel-dot" + (it.live ? " live" : "")} />
                  {it.value}
                  <span className="c-vsel-tag">{it.tag}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
