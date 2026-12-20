/** A textarea that completes @user names (server mode: the fbadmin users; elsewhere a plain textarea). */
import { useEffect, useId, useLayoutEffect, useRef, useState, type TextareaHTMLAttributes } from "react";
import { t } from "../../i18n";
import { getAuth } from "../security/state";
import { inboxApi } from "./api";

type Props = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "value" | "onChange"> & {
  value: string; onValueChange: (v: string) => void;
};
const TOKEN = /(^|[\s(,;])@([\w.@+-]{0,63})$/;

export function MentionTextarea(props: Props) {
  const { value, onValueChange, onKeyDown, style, ...rest } = props;
  const ref = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [hits, setHits] = useState<string[]>([]);
  const [active, setActive] = useState(0);
  const [token, setToken] = useState<{ start: number; q: string } | null>(null);
  const enabled = !!getAuth()?.server_mode;
  // where the caret goes after a completion: set as soon as React commits the new value, before the next
  // keystroke is handled (a later animation frame let fast typing land before the caret moved)
  const caretAfter = useRef<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current, c = caretAfter.current;
    if (el && c !== null && el.value === value) { caretAfter.current = null; el.focus(); el.setSelectionRange(c, c); }
  }, [value]);

  useEffect(() => {
    if (!enabled || !token) { setHits([]); return; }
    let live = true;
    const h = setTimeout(() => inboxApi.users(token.q).then((u) => { if (live) { setHits(u); setActive(0); } }).catch(() => setHits([])), 150);
    return () => { live = false; clearTimeout(h); };
  }, [enabled, token?.q, token?.start]);

  const look = (text: string, caret: number) => {
    const m = TOKEN.exec(text.slice(0, caret));
    setToken(m ? { start: caret - m[2].length - 1, q: m[2] } : null);
  };
  const pick = (name: string) => {
    const el = ref.current;
    if (!el || !token) return;
    const end = token.start + 1 + token.q.length;
    const next = value.slice(0, token.start) + "@" + name + " " + value.slice(end);
    onValueChange(next);
    setToken(null);
    setHits([]);
    caretAfter.current = token.start + name.length + 2;
  };
  const open = hits.length > 0 && !!token;
  return (
    <div className="mention-wrap" style={style}>
      <textarea {...rest} ref={ref} value={value}
        aria-autocomplete={enabled ? "list" : undefined} aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? `${listId}-${active}` : undefined}
        onChange={(e) => { onValueChange(e.target.value); look(e.target.value, e.target.selectionStart); }}
        onBlur={() => setTimeout(() => setToken(null), 150)}
        onKeyDown={(e) => {
          if (open) {
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((active + 1) % hits.length); return; }
            if (e.key === "ArrowUp") { e.preventDefault(); setActive((active - 1 + hits.length) % hits.length); return; }
            if ((e.key === "Enter" && !e.ctrlKey && !e.metaKey) || e.key === "Tab") { e.preventDefault(); pick(hits[active]); return; }
            if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setToken(null); return; }
          }
          onKeyDown?.(e);
        }} />
      {open && <ul className="mention-list" id={listId} role="listbox" aria-label={t("Mention a user")}>
        {hits.map((h, i) => (
          <li key={h} id={`${listId}-${i}`} role="option" aria-selected={i === active}
            onMouseDown={(e) => { e.preventDefault(); pick(h); }}>@{h}</li>
        ))}
      </ul>}
    </div>
  );
}
