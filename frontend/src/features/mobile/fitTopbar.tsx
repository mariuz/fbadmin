/**
 * The desktop topbar on narrower windows (roadmap 2.7): the buttons that do not fit move into the "⋯" menu, the
 * least used first (About, Library, Schedules, ..., Add server), while the Query Tool, View data, the user menu,
 * Processes and the inbox stay in the bar longest. Widths are measured, so it works for every language and for
 * buttons that appear later (a login, a plugin); a hidden button keeps its last measured width to decide when it
 * fits again.
 */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { TopbarOverflow } from "./Shell";

export type FitItem = {
  id: string;
  bar: ReactNode;
  /** how it looks in the menu (a labelled button) when not the same as in the bar */
  menu?: ReactNode;
  /** higher stays in the bar longer */
  priority: number;
  /** after the spacer, on the right */
  end?: boolean;
  /** shown on the "⋯" button while this item is in the menu (e.g. running processes) */
  badge?: ReactNode;
};

/** Priorities of the registered topbar items (registry.tsx); others get TopbarItem.priority or 30. */
export const TOPBAR_PRIORITY: Record<string, number> = {
  "security-user": 95, inbox: 85, overview: 80, alerts: 75, "update-check": 45, "schema-search": 65,
  kubernetes: 35, "local-database": 35, schedules: 25, library: 20,
};

const MORE_W = 44; // the "⋯" button before it was ever measured

export function FitTopbar({ items }: { items: FitItem[] }) {
  const box = useRef<HTMLDivElement>(null);
  const widths = useRef(new Map<string, number>());
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;

  const fit = useCallback(() => {
    const el = box.current;
    if (!el) return;
    for (const c of el.querySelectorAll<HTMLElement>(":scope > [data-fit]")) widths.current.set(c.dataset.fit!, c.getBoundingClientRect().width);
    const more = el.querySelector<HTMLElement>(":scope > .tb-more")?.getBoundingClientRect().width || MORE_W;
    const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
    const avail = el.clientWidth;
    const list = itemsRef.current;
    const w = (id: string) => widths.current.get(id) ?? 0;
    let used = list.reduce((s, it) => s + w(it.id) + gap, 0);
    const next = new Set<string>();
    if (used > avail + 0.5) {
      used += more + gap;
      for (const it of [...list].sort((a, b) => a.priority - b.priority)) {
        if (used <= avail + 0.5) break;
        if (!w(it.id)) continue; // renders nothing (a feature that is off): moving it gains nothing
        next.add(it.id);
        used -= w(it.id) + gap;
      }
    }
    const cur = hiddenRef.current;
    if (next.size !== cur.size || [...next].some((id) => !cur.has(id))) setHidden(next);
  }, []);

  // measure after every render (a badge, a login, the language) and whenever the window or a button changes size
  useLayoutEffect(fit);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => fit());
    ro.observe(el);
    for (const c of el.querySelectorAll(":scope > [data-fit]")) ro.observe(c);
    return () => ro.disconnect();
  });

  const shown = (end: boolean) => items.filter((it) => !!it.end === end && !hidden.has(it.id))
    .map((it) => <span key={it.id} data-fit={it.id} className="fit-item">{it.bar}</span>);
  const inMenu = items.filter((it) => hidden.has(it.id));
  return (
    <div ref={box} className="topbar-fit">
      {shown(false)}
      <span className="spacer" />
      {shown(true)}
      {inMenu.length > 0 && (
        <TopbarOverflow badge={inMenu.find((it) => it.badge)?.badge ?? null}>
          {inMenu.map((it) => <span key={it.id}>{it.menu ?? it.bar}</span>)}
        </TopbarOverflow>
      )}
    </div>
  );
}
