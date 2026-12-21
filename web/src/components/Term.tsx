/** Term — dashed-underline term with a hover/focus explanation card
 * (v2.1 term layer). Content comes from the static terms.ts glossary;
 * unknown keys degrade to plain text (no interaction). */
import { useRef, useState, type ReactNode } from "react";
import { termOf } from "../logic/terms";

export default function Term({ k, children }: { k: string; children?: ReactNode }) {
  const [show, setShow] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const ref = useRef<HTMLSpanElement>(null);
  const entry = termOf(k);

  if (!entry) return <span>{children ?? k}</span>;

  const place = () => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let x = r.left;
    let y = r.bottom + 8;
    // viewport flip: below → above, right overflow → clamp left
    if (x + 310 > window.innerWidth) x = Math.max(8, window.innerWidth - 320);
    if (y + 180 > window.innerHeight) y = Math.max(8, r.top - 188);
    setPos({ left: x, top: y });
  };

  return (
    <span
      className={"term" + (show ? " on" : "")}
      tabIndex={0}
      ref={ref}
      onMouseEnter={() => {
        place();
        setShow(true);
      }}
      onMouseLeave={() => setShow(false)}
      onFocus={() => {
        place();
        setShow(true);
      }}
      onBlur={() => setShow(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") setShow(false);
      }}
    >
      {children ?? k}
      {show && pos ? (
        <span className="termcard" role="tooltip" style={{ left: pos.left, top: pos.top }}>
          <b>{entry.title}</b>
          {entry.desc}
        </span>
      ) : null}
    </span>
  );
}
