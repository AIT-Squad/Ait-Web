import { useRef } from "react";
import { useStore, type ConsoleLayout } from "../state/store";

/** Draggable splitters: left/right columns and the chat input height.
 * Values are clamped exactly like the workflow demo and persisted by the store. */
export default function Splitter({ kind }: { kind: "left" | "right" | "input" }) {
  const store = useStore();
  const base = useRef<ConsoleLayout>(store.layout);
  const start = useRef(0);

  const captured = (e: React.PointerEvent<HTMLDivElement>) =>
    e.currentTarget.hasPointerCapture(e.pointerId);

  return (
    <div
      className={"c-sp " + (kind === "input" ? "c-sp-row" : "c-sp-col")}
      role="separator"
      aria-orientation={kind === "input" ? "horizontal" : "vertical"}
      aria-label={kind === "input" ? "调整输入框高度" : "调整面板宽度"}
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        base.current = { ...store.layout };
        start.current = kind === "input" ? e.clientY : e.clientX;
      }}
      onPointerMove={(e) => {
        if (!captured(e)) return;
        const delta = (kind === "input" ? e.clientY : e.clientX) - start.current;
        if (kind === "left") {
          store.setLayout({ left: Math.max(200, Math.min(460, base.current.left + delta)) });
        } else if (kind === "right") {
          store.setLayout({ right: Math.max(280, Math.min(620, base.current.right - delta)) });
        } else {
          store.setLayout({
            input: Math.max(80, Math.min(window.innerHeight * 0.5, base.current.input - delta)),
          });
        }
      }}
      onPointerUp={(e) => {
        if (captured(e)) e.currentTarget.releasePointerCapture(e.pointerId);
      }}
    />
  );
}
