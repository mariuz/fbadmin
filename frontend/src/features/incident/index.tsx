/**
 * Roadmap 2.6: incident view - pick a time and see what happened to a database around it, on one time axis:
 * lock waits and activity from the history sampler, statement durations and errors from the continuous trace,
 * alerts, and the changes and jobs of the timeline. Read from fbadmin's records (backend: fbadmin/incident.py),
 * so it works while the database is down.
 */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { request } from "../../api";
import { errMsg, type AppApi } from "../../context";
import type { MenuItem } from "../../components/ContextMenu";
import type { Selection } from "../../types";
import { t } from "../../i18n";
import { registerMenu, registerTabKind } from "../../registry";
import { IconRefresh } from "../../components/Icons";
import { fmtNum } from "../monitoring/api";
import "./incident.css";

interface Point {
  ts: number; record_waits: number | null; record_conflicts: number | null; page_reads: number | null;
  page_writes: number | null; changes: number | null; attachments: number | null; active_statements: number | null;
  stalled_statements: number | null; transactions: number | null; oat_gap: number | null;
}
interface Ev { ts: number; category: string; action: string; title: string; detail: string | null; status: string; user: string | null; error: string | null }
interface Err { ts: number; code: number | null; message: string; category: string; sql: string | null; user: string | null }
interface Run { ts: number; seconds: number; source: string; sql: string }
interface Group { code: number | null; message: string; category: string; count: number; first: number; last: number }
export interface Incident {
  database: string; at: number; since: number; until: number;
  sources: { history: boolean; samples: number; trace: boolean };
  series: Point[]; events: Ev[]; errors: Err[]; statements: Run[];
  summary: { lock_wait_peak: { ts: number; per_second: number } | null; errors: number; lock_errors: number;
    error_groups: Group[]; slowest: Run[]; changes_before: Ev[]; alerts: number };
  problems: { source: string; error: string }[];
}

const api = (sid: string, dbid: string, at: number, span: number) => request<Incident>("GET",
  `/api/servers/${encodeURIComponent(sid)}/databases/${encodeURIComponent(dbid)}/incident?at=${at}&before=${span}&after=${span}`);

const SPANS = [10, 30, 60, 180, 720];
const hm = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const hms = (ts: number) => new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const local = (ts: number) => { const d = new Date(ts * 1000); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 16); };
const rel = (ts: number, at: number) => {
  const m = Math.round((ts - at) / 60);
  return m === 0 ? t("at the time") : m < 0 ? t("{n} min before", { n: -m }) : t("{n} min after", { n: m });
};
const secs = (s: number) => (s >= 1 ? `${fmtNum(s, s < 10 ? 1 : 0)} s` : `${Math.round(s * 1000)} ms`);
const oneLine = (s: string | null | undefined, n = 160) => { const x = (s ?? "").split(/\s+/).join(" "); return x.length > n ? x.slice(0, n) + "…" : x; };

type Tip = { x: number; y: number; lines: string[] } | null;
const LABEL_W = 132;
const LANE_H = 44;
const MARK_H = 22;

/** Small multiples on one time axis: each lane has its own scale and one color. */
function Chart(props: { d: Incident; onPick: (ts: number) => void }) {
  const { d } = props;
  const wrap = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(900);
  const [tip, setTip] = useState<Tip>(null);
  const [hover, setHover] = useState<number | null>(null);
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(420, el.clientWidth)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const plotW = w - LABEL_W - 12;
  const x = (ts: number) => LABEL_W + ((ts - d.since) / Math.max(1, d.until - d.since)) * plotW;
  const tsAt = (px: number) => d.since + ((px - LABEL_W) / plotW) * (d.until - d.since);
  const alerts = d.events.filter((e) => e.category === "alert");
  const others = d.events.filter((e) => e.category !== "alert");
  type Lane = { key: string; label: string; h: number; kind: "line" | "marks" | "dots"; field?: keyof Point; unit?: string };
  const lanes: Lane[] = [
    { key: "waits", label: t("Lock waits /s"), h: LANE_H, kind: "line", field: "record_waits" },
    { key: "reads", label: t("Page reads /s"), h: LANE_H, kind: "line", field: "page_reads" },
    { key: "active", label: t("Active statements"), h: LANE_H, kind: "line", field: "active_statements" },
    { key: "stmts", label: t("Statement time"), h: LANE_H, kind: "dots" },
    { key: "errors", label: t("Errors"), h: MARK_H, kind: "marks" },
    { key: "alerts", label: t("Alerts"), h: MARK_H, kind: "marks" },
    { key: "events", label: t("Changes and jobs"), h: MARK_H, kind: "marks" },
  ];
  const gap = 10;
  let y0 = 8;
  const tops = lanes.map((l) => { const top = y0; y0 += l.h + gap; return top; });
  const axisY = y0;
  const height = axisY + 22;
  const ticks = useMemo(() => {
    const span = d.until - d.since;
    const step = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].find((s) => span / s <= 8) ?? 21600;
    const out: number[] = [];
    for (let s = Math.ceil(d.since / step) * step; s <= d.until; s += step) out.push(s);
    return out;
  }, [d.since, d.until]);
  const maxRun = Math.max(1, ...d.statements.map((r) => r.seconds));
  const nearest = (ts: number) => d.series.reduce<Point | null>((b, p) => (!b || Math.abs(p.ts - ts) < Math.abs(b.ts - ts) ? p : b), null);
  const show = (e: React.MouseEvent, lines: string[]) => {
    const r = wrap.current!.getBoundingClientRect();
    setTip({ x: e.clientX - r.left, y: e.clientY - r.top, lines });
  };
  const hp = hover != null ? nearest(hover) : null;
  return (
    <div className="inc-chart" ref={wrap}>
      <svg width={w} height={height} role="img" aria-label={t("What was recorded around the incident time, on one time axis")}
        onMouseMove={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = e.clientX - r.left;
          setHover(px >= LABEL_W ? tsAt(px) : null);
        }}
        onMouseLeave={() => { setHover(null); setTip(null); }}
        onClick={(e) => {
          const r = (e.currentTarget as SVGSVGElement).getBoundingClientRect();
          const px = e.clientX - r.left;
          if (px >= LABEL_W && !(e.target as Element).closest(".inc-mark")) props.onPick(Math.round(tsAt(px)));
        }}>
        {ticks.map((s) => <g key={s}>
          <line x1={x(s)} x2={x(s)} y1={4} y2={axisY} className="inc-grid" />
          <text x={x(s)} y={axisY + 15} className="inc-tick" textAnchor="middle">{hm(s)}</text>
        </g>)}
        {lanes.map((l, i) => {
          const top = tops[i];
          const label = <text x={0} y={top + l.h / 2 + 4} className="inc-label">{l.label}</text>;
          if (l.kind === "line") {
            const pts = d.series.filter((p) => p[l.field!] != null);
            const max = Math.max(1e-9, ...pts.map((p) => Number(p[l.field!])));
            const yv = (v: number) => top + l.h - (v / max) * (l.h - 4);
            const path = pts.map((p, j) => `${j ? "L" : "M"}${x(p.ts).toFixed(1)},${yv(Number(p[l.field!])).toFixed(1)}`).join("");
            const area = pts.length ? `${path}L${x(pts[pts.length - 1].ts).toFixed(1)},${top + l.h}L${x(pts[0].ts).toFixed(1)},${top + l.h}Z` : "";
            return <g key={l.key}>{label}
              <line x1={LABEL_W} x2={LABEL_W + plotW} y1={top + l.h} y2={top + l.h} className="inc-base" />
              {pts.length > 0 ? <><path d={area} className={`inc-area ${l.key}`} /><path d={path} className={`inc-line ${l.key}`} />
                <text x={LABEL_W + plotW} y={top + 9} className="inc-max" textAnchor="end">{t("max {v}", { v: fmtNum(max, max < 10 ? 1 : 0) })}</text></>
                : <text x={LABEL_W + 6} y={top + l.h / 2 + 4} className="inc-empty">{t("not recorded")}</text>}
            </g>;
          }
          if (l.kind === "dots") {
            const yv = (s: number) => top + l.h - 4 - (Math.log10(1 + s) / Math.log10(1 + maxRun)) * (l.h - 10);
            return <g key={l.key}>{label}
              <line x1={LABEL_W} x2={LABEL_W + plotW} y1={top + l.h} y2={top + l.h} className="inc-base" />
              {d.statements.length === 0 && <text x={LABEL_W + 6} y={top + l.h / 2 + 4} className="inc-empty">{t("not recorded")}</text>}
              {d.statements.length > 0 && <text x={LABEL_W + plotW} y={top + 9} className="inc-max" textAnchor="end">{t("max {v}", { v: secs(maxRun) })}</text>}
              {d.statements.map((r, j) => <circle key={j} className="inc-mark inc-dot" cx={x(r.ts)} cy={yv(r.seconds)} r={4}
                onMouseEnter={(e) => show(e, [`${hms(r.ts)} · ${secs(r.seconds)}`, oneLine(r.sql, 120)])} onMouseLeave={() => setTip(null)} />)}
            </g>;
          }
          const marks = l.key === "errors" ? d.errors.map((e) => ({ ts: e.ts, cls: e.category === "lock" ? "lock" : "error", lines: [`${hms(e.ts)} · ${e.category}`, oneLine(e.message, 120)] }))
            : (l.key === "alerts" ? alerts : others).map((e) => ({ ts: e.ts, cls: l.key === "alerts" ? (e.status === "failed" ? "critical" : e.status === "warning" ? "warning" : "info") : "event",
              lines: [`${hms(e.ts)} · ${e.category}${e.user ? " · " + e.user : ""}`, oneLine(e.title, 120)] }));
          return <g key={l.key}>{label}
            <line x1={LABEL_W} x2={LABEL_W + plotW} y1={top + l.h / 2} y2={top + l.h / 2} className="inc-base" />
            {marks.length === 0 && <text x={LABEL_W + 6} y={top + l.h / 2 - 4} className="inc-empty">{t("none")}</text>}
            {marks.map((m, j) => <rect key={j} className={`inc-mark inc-tickmark ${m.cls}`} x={x(m.ts) - 2} y={top + 2} width={4} height={l.h - 4} rx={2}
              onMouseEnter={(e) => show(e, m.lines)} onMouseLeave={() => setTip(null)} />)}
          </g>;
        })}
        <line x1={x(d.at)} x2={x(d.at)} y1={2} y2={axisY} className="inc-at" />
        <text x={Math.min(x(d.at) + 4, LABEL_W + plotW - 70)} y={axisY - 2} className="inc-at-label">{t("incident time")}</text>
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={2} y2={axisY} className="inc-cross" />}
      </svg>
      {tip ? <div className="inc-tip" style={{ left: Math.min(tip.x + 12, w - 280), top: tip.y + 12 }}>{tip.lines.map((s, i) => <div key={i} className={i ? "" : "inc-tip-head"}>{s}</div>)}</div>
        : hp && hover != null ? <div className="inc-tip" style={{ left: Math.min(x(hover) + 12, w - 280), top: 4 }}>
          <div className="inc-tip-head">{hms(hp.ts)}</div>
          <div>{t("Lock waits /s")}: {fmtNum(hp.record_waits, 1)}</div>
          <div>{t("Page reads /s")}: {fmtNum(hp.page_reads, 0)}</div>
          <div>{t("Active statements")}: {fmtNum(hp.active_statements)} ({t("{n} stalled", { n: hp.stalled_statements ?? 0 })})</div>
          <div>{t("Attachments")}: {fmtNum(hp.attachments)}</div>
        </div> : null}
    </div>
  );
}

function IncidentTab(props: { serverId: string; dbId: string; at?: number; visible: boolean }) {
  const { serverId: sid, dbId: dbid } = props;
  const uid = useId();
  const [at, setAt] = useState<number>(props.at ?? Math.round(Date.now() / 1000));
  const [span, setSpan] = useState(30);
  const [d, setD] = useState<Incident | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => { setBusy(true); api(sid, dbid, at, span).then((x) => { setD(x); setError(null); }).catch((e) => setError(errMsg(e))).finally(() => setBusy(false)); };
  useEffect(() => { if (props.visible) load(); }, [props.visible, at, span]);
  const s = d?.summary;
  return (
    <div className="inc">
      <div className="toolbar inc-bar">
        <strong>{t("Incident view")}</strong>{d && <span className="muted">{d.database}</span>}
        <span className="sep" />
        <label htmlFor={uid + "-at"}>{t("Around")}</label>
        <input id={uid + "-at"} className="text" type="datetime-local" value={local(at)}
          onChange={(e) => { const v = new Date(e.target.value).getTime() / 1000; if (!Number.isNaN(v)) setAt(Math.round(v)); }} />
        <label htmlFor={uid + "-span"}>{t("Window")}</label>
        <select id={uid + "-span"} className="text" value={span} onChange={(e) => setSpan(Number(e.target.value))}>
          {SPANS.map((m) => <option key={m} value={m}>{m < 60 ? t("± {n} min", { n: m }) : t("± {n} h", { n: m / 60 })}</option>)}
        </select>
        <button className="btn small" onClick={() => setAt(Math.round(Date.now() / 1000))}>{t("Now")}</button>
        <button className="btn small" onClick={load} aria-label={t("Refresh")} disabled={busy}><IconRefresh size={12} /></button>
      </div>
      {error && <div className="err">{error}</div>}
      {d && <>
        <p className="muted inc-hint">{t("From what fbadmin records: no connection to the database is needed. Click the chart to look around another time.")}
          {!d.sources.history && d.series.length === 0 && <> {t("History is not recorded for this database: turn it on under Performance › History to see lock waits and activity.")}</>}
          {!d.sources.trace && d.errors.length + d.statements.length === 0 && <> {t("The continuous trace is off: turn it on to see every slow statement and error.")}</>}
        </p>
        {d.problems.map((p, i) => <div key={i} className="err">{p.source}: {p.error}</div>)}
        <Chart d={d} onPick={setAt} />
        <div className="inc-cards">
          <div className="inc-card"><div className="muted">{t("Lock waits")}</div>
            <strong>{s!.lock_wait_peak ? t("{v}/s at {time}", { v: fmtNum(s!.lock_wait_peak.per_second, 1), time: hm(s!.lock_wait_peak.ts) }) : "–"}</strong>
            <div className="muted">{t("{n} lock error(s)", { n: s!.lock_errors })}</div></div>
          <div className="inc-card"><div className="muted">{t("Errors")}</div><strong>{s!.errors}</strong>
            <div className="muted">{s!.error_groups[0] ? oneLine(`${s!.error_groups[0].count} × ${s!.error_groups[0].message}`, 60) : "–"}</div></div>
          <div className="inc-card"><div className="muted">{t("Slowest statement")}</div>
            <strong>{s!.slowest[0] ? secs(s!.slowest[0].seconds) : "–"}</strong>
            <div className="muted">{s!.slowest[0] ? oneLine(s!.slowest[0].sql, 60) : ""}</div></div>
          <div className="inc-card"><div className="muted">{t("Last change before")}</div>
            <strong>{s!.changes_before[0] ? rel(s!.changes_before[0].ts, d.at) : "–"}</strong>
            <div className="muted">{s!.changes_before[0] ? oneLine(s!.changes_before[0].title, 60) : t("none in the window")}</div></div>
          <div className="inc-card"><div className="muted">{t("Alerts")}</div><strong>{s!.alerts}</strong></div>
        </div>
        <div className="inc-lists">
          <section aria-labelledby={uid + "-ev-h"}><h3 id={uid + "-ev-h"}>{t("Changes, jobs and alerts")}</h3>
            {d.events.length === 0 ? <div className="muted">{t("Nothing recorded in the window.")}</div> :
              <table className="grid"><thead><tr><th>{t("When")}</th><th>{t("Kind")}</th><th>{t("What")}</th><th>{t("By")}</th></tr></thead>
                <tbody>{d.events.map((e, i) => <tr key={i} className={e.ts <= d.at ? "" : "inc-after"}>
                  <td className="mono-cell">{hms(e.ts)}<div className="muted">{rel(e.ts, d.at)}</div></td>
                  <td>{e.category}</td><td>{oneLine(e.title, 200)}{e.error && <div className="err">{oneLine(e.error, 200)}</div>}</td><td>{e.user ?? ""}</td>
                </tr>)}</tbody></table>}
          </section>
          <section aria-labelledby={uid + "-err-h"}><h3 id={uid + "-err-h"}>{t("Errors seen by the trace")}</h3>
            {s!.error_groups.length === 0 ? <div className="muted">{d.sources.trace ? t("No errors in the window.") : t("The continuous trace is off.")}</div> :
              <table className="grid"><thead><tr><th>{t("Count")}</th><th>{t("Error")}</th><th>{t("Kind")}</th><th>{t("First")}</th><th>{t("Last")}</th></tr></thead>
                <tbody>{s!.error_groups.map((g, i) => <tr key={i}><td className="num">{g.count}</td><td>{oneLine(g.message, 200)}</td><td>{g.category}</td>
                  <td className="mono-cell">{hms(g.first)}</td><td className="mono-cell">{hms(g.last)}</td></tr>)}</tbody></table>}
          </section>
          <section aria-labelledby={uid + "-st-h"}><h3 id={uid + "-st-h"}>{t("Slowest statements")}</h3>
            {d.statements.length === 0 ? <div className="muted">{t("No statement recorded in the window.")}</div> :
              <table className="grid"><thead><tr><th>{t("When")}</th><th>{t("Took")}</th><th>{t("Statement")}</th></tr></thead>
                <tbody>{[...d.statements].sort((a, b) => b.seconds - a.seconds).slice(0, 20).map((r, i) => <tr key={i}>
                  <td className="mono-cell">{hms(r.ts)}<div className="muted">{rel(r.ts, d.at)}</div></td><td className="num">{secs(r.seconds)}</td>
                  <td className="mono-cell inc-sql">{oneLine(r.sql, 300)}</td></tr>)}</tbody></table>}
          </section>
        </div>
      </>}
    </div>
  );
}

export function openIncident(app: AppApi, sid: string, dbid: string, at?: number) {
  const db = app.servers.find((s) => s.id === sid)?.databases.find((x) => x.id === dbid)?.name ?? t("database");
  app.openTab({ kind: "incident", title: t("{db} · incident", { db }), serverId: sid, dbId: dbid, props: { at: at ? Math.round(at) : undefined } });
}

registerTabKind("incident", {
  icon: <span aria-hidden="true" style={{ fontSize: 12 }}>⌖</span>,
  render: (tab, visible) => <IncidentTab serverId={tab.serverId!} dbId={tab.dbId!} at={(tab.props as { at?: number } | undefined)?.at} visible={visible} />,
});

registerMenu((app: AppApi, sel: Selection): MenuItem[] => {
  if (sel.kind !== "database" || !sel.dbId) return [];
  const sid = sel.serverId, dbid = sel.dbId;
  return [{ label: t("Incident view…"), onClick: () => openIncident(app, sid, dbid) }];
});
