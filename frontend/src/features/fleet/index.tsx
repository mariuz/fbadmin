/** Roadmap 2.5: fleet health - every database with its newest check-up, forecast, backup, change requests, drift
 * and trace state, from what fbadmin already keeps (no database is connected to). Roadmap 2.6: how each changed
 * since yesterday (hourly snapshots) and each user's saved filters. */
import { useEffect, useMemo, useRef, useState } from "react";
import { request } from "../../api";
import { errMsg, useApp, type AppApi } from "../../context";
import { N_, t } from "../../i18n";
import { registerTabKind } from "../../registry";
import { IconRefresh } from "../../components/Icons";
import { fmtAge } from "../monitoring/api";
import { openPerformance } from "../monitoring";
import { openCheckup } from "../checkup";
import { openForecast } from "../forecast";
import { openChanges } from "../changes";
import { tagBadge } from "../../dbtag";
import { TagSelect } from "../../dbtag-select";
import "./fleet.css";

type Status = "critical" | "warning" | "ok" | "unknown";
export interface FleetRow {
  server_id: string; server: string; database_id: string; database: string; tag: string | null; status: Status; problems: string[];
  history: { tracked: boolean; last_sample: number | null; error: string | null };
  checkup: { at: number; critical: number; warning: number; info: number; source: string } | null;
  forecast: { at: number; severity: "ok" | "warning" | "critical"; title: string | null; findings: number; enough: boolean } | null;
  backup: { at: number | null; age_hours: number | null; file: string | null; last_failed_at: number | null; error: string | null } | null;
  drift: { at: number; drift: boolean; failed: boolean } | null;
  changes: { open: number; approved: number; failed: number };
  trace: { enabled: boolean; state: string; error: string | null; captured: number };
  alerts_24h: { total: number; critical: number; last: string | null };
  errors_24h: { total: number; lock: number; new_kinds: number } | null;
  schedules: string[];
  problem_keys: string[];
  since: { at: number; status: Status; change: "worse" | "better" | "same"; new: string[]; resolved: string[] } | null;
}
export interface Fleet { generated_at: number; databases: FleetRow[]; counts: Record<Status, number>; tag: string | null; tags: Record<string, number> }
type Show = "" | "attention" | Status;
export interface SavedFilter { id: string; name: string; status: Show; tag: string | null; q: string; sort: SortKey; default: boolean }
type FilterIn = Omit<SavedFilter, "id">;
export const fleetApi = {
  get: (tag?: string) => request<Fleet>("GET", "/api/fleet" + (tag ? `?tag=${encodeURIComponent(tag)}` : "")),
  filters: () => request<{ filters: SavedFilter[] }>("GET", "/api/fleet/filters").then((r) => r.filters),
  addFilter: (f: FilterIn) => request<SavedFilter>("POST", "/api/fleet/filters", f),
  updateFilter: (id: string, f: FilterIn) => request<SavedFilter>("PUT", `/api/fleet/filters/${encodeURIComponent(id)}`, f),
  deleteFilter: (id: string) => request<{ ok: boolean }>("DELETE", `/api/fleet/filters/${encodeURIComponent(id)}`),
};

const TAG_KEY = "fbadmin.fleet.tag";
function savedTag(): string {
  try { return localStorage.getItem(TAG_KEY) ?? ""; } catch { return ""; }
}

// continuous trace states, shown through t(state)
N_("waiting"); N_("stopped");
const RANK: Record<Status, number> = { critical: 3, warning: 2, ok: 1, unknown: 0 };
const STATUS_LABEL: Record<Status, string> = { critical: N_("Critical"), warning: N_("Warning"), ok: N_("OK"), unknown: N_("Unknown") };
const ago = (ts: number | null | undefined, now: number) => (ts ? t("{age} ago", { age: fmtAge(now - ts) }) : "–");
type SortKey = "status" | "database" | "checkup" | "backup" | "alerts" | "errors" | "since";
const CHANGE_RANK = { worse: 2, better: 1, same: 0 } as const;

function Pill(props: { s: Status | "ok" }) {
  const cls = { critical: "failed", warning: "running", ok: "finished", unknown: "cancelled" }[props.s];
  return <span className={"pill " + cls}>{t(STATUS_LABEL[props.s])}</span>;
}

/** How a database changed since about a day ago, from the hourly snapshots. */
function Since(props: { s: FleetRow["since"]; now: number }) {
  const s = props.s;
  if (!s) return <span className="muted" title={t("No snapshot from a day ago yet")}>–</span>;
  const when = t("since {age} ago", { age: fmtAge(props.now - s.at) });
  return <div className="fl-since">
    {s.change === "worse" ? <span className="pill failed">{t("worse")}</span>
      : s.change === "better" ? <span className="pill finished">{t("better")}</span>
      : <span className="muted">{s.new.length || s.resolved.length ? t("changed") : t("no change")}</span>}
    <div className="muted" title={t("Status then: {status}", { status: t(STATUS_LABEL[s.status]) })}>{when}</div>
    {(s.new.length > 0 || s.resolved.length > 0) && <ul className="fl-problems">
      {s.new.map((p, i) => <li key={"n" + i} className="fl-new"><span className="sr-only">{t("New:")} </span>{p}</li>)}
      {s.resolved.map((p, i) => <li key={"r" + i} className="fl-resolved"><span className="sr-only">{t("Resolved:")} </span>{p}</li>)}
    </ul>}
  </div>;
}

/** The saved filters: pick one to apply it, save the current one under a name, delete or make one the default. */
function SavedFilters(props: { current: FilterIn; apply: (f: SavedFilter) => void; onDefault: (f: SavedFilter) => void }) {
  const [list, setList] = useState<SavedFilter[]>([]);
  const [sel, setSel] = useState("");
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState("");
  const [asDefault, setAsDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reload = () => fleetApi.filters().then((l) => { setList(l); return l; });
  useEffect(() => {
    reload().then((l) => { const d = l.find((f) => f.default); if (d) { setSel(d.id); props.onDefault(d); } }).catch(() => {});
  }, []);
  const chosen = list.find((f) => f.id === sel);
  const fail = (e: unknown) => setError(errMsg(e));
  const save = () => {
    const f = { ...props.current, name: name.trim(), default: asDefault };
    const same = list.find((x) => x.name.toLowerCase() === f.name.toLowerCase());
    (same ? fleetApi.updateFilter(same.id, f) : fleetApi.addFilter(f))
      .then((r) => reload().then(() => { setSel(r.id); setSaving(false); setName(""); setAsDefault(false); setError(null); })).catch(fail);
  };
  return <span className="fl-saved">
    <select className="text" aria-label={t("Saved filters")} value={sel} onChange={(e) => {
      setSel(e.target.value); const f = list.find((x) => x.id === e.target.value); if (f) props.apply(f);
    }}>
      <option value="">{list.length ? t("Saved filters…") : t("no saved filters")}</option>
      {list.map((f) => <option key={f.id} value={f.id}>{f.default ? t("{name} (default)", { name: f.name }) : f.name}</option>)}
    </select>
    {chosen && <>
      {!chosen.default && <button className="btn small" onClick={() => fleetApi.updateFilter(chosen.id, { ...chosen, default: true }).then(reload).catch(fail)}>{t("Make default")}</button>}
      {chosen.default && <button className="btn small" onClick={() => fleetApi.updateFilter(chosen.id, { ...chosen, default: false }).then(reload).catch(fail)}>{t("Not default")}</button>}
      <button className="btn small" onClick={() => fleetApi.deleteFilter(chosen.id).then(() => { setSel(""); return reload(); }).catch(fail)}>{t("Delete filter")}</button>
    </>}
    {!saving && <button className="btn small" onClick={() => { setSaving(true); setName(chosen?.name ?? ""); }}>{t("Save filter…")}</button>}
    {saving && <form className="fl-saveform" onSubmit={(e) => { e.preventDefault(); if (name.trim()) save(); }}>
      <input className="text" aria-label={t("Filter name")} placeholder={t("Filter name")} value={name} autoFocus onChange={(e) => setName(e.target.value)} />
      <label><input type="checkbox" checked={asDefault} onChange={(e) => setAsDefault(e.target.checked)} /> {t("open with it")}</label>
      <button className="btn small primary" type="submit" disabled={!name.trim()}>{t("Save")}</button>
      <button className="btn small" type="button" onClick={() => { setSaving(false); setError(null); }}>{t("Cancel")}</button>
    </form>}
    {error && <span className="err" role="alert">{error}</span>}
  </span>;
}

function FleetTab(props: { visible: boolean }) {
  const app = useApp();
  const [data, setData] = useState<Fleet | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Show>("");
  const [q, setQ] = useState("");
  const [tag, setTagState] = useState(savedTag);
  const setTag = (v: string) => {
    setTagState(v);
    try { localStorage.setItem(TAG_KEY, v); } catch { /* private window */ }
  };
  const [sort, setSort] = useState<SortKey>("status");
  const apply = (f: SavedFilter) => { setFilter(f.status); setTag(f.tag ?? ""); setQ(f.q); setSort(f.sort); };
  // the answer for an earlier tag can arrive after the one for the current tag (a saved default filter applied
  // while the first load runs): only the current tag's answer counts
  const tagNow = useRef(tag);
  tagNow.current = tag;
  const load = () => {
    const asked = tag;
    fleetApi.get(asked)
      .then((d) => { if (tagNow.current === asked) { setData(d); setError(null); } })
      .catch((e) => { if (tagNow.current === asked) setError(errMsg(e)); });
  };
  useEffect(() => {
    if (!props.visible) return;
    load();
    const h = setInterval(load, 60000);
    return () => clearInterval(h);
  }, [props.visible, tag]);
  const now = Date.now() / 1000;
  const rows = useMemo(() => {
    let r = data?.databases ?? [];
    if (filter === "attention") r = r.filter((x) => x.status === "critical" || x.status === "warning");
    else if (filter) r = r.filter((x) => x.status === filter);
    const ql = q.trim().toLowerCase();
    if (ql) r = r.filter((x) => `${x.server} ${x.database} ${x.problems.join(" ")}`.toLowerCase().includes(ql));
    const key: Record<SortKey, (x: FleetRow) => number | string> = {
      status: (x) => -RANK[x.status], database: (x) => `${x.server}/${x.database}`.toLowerCase(),
      checkup: (x) => -((x.checkup?.critical ?? 0) * 1000 + (x.checkup?.warning ?? 0)),
      backup: (x) => -(x.backup?.age_hours ?? (x.backup ? 0 : 1e9)), alerts: (x) => -x.alerts_24h.total,
      errors: (x) => -((x.errors_24h?.new_kinds ?? 0) * 1e6 + (x.errors_24h?.total ?? -1)),
      since: (x) => (x.since ? -(CHANGE_RANK[x.since.change] * 1000 + x.since.new.length * 10 + x.since.resolved.length) : 1),
    };
    return [...r].sort((a, b) => { const ka = key[sort](a), kb = key[sort](b); return ka < kb ? -1 : ka > kb ? 1 : a.database.localeCompare(b.database); });
  }, [data, filter, q, sort]);
  const th = (k: SortKey, label: string) => (
    <th aria-sort={sort === k ? "descending" : "none"}><button className="fl-sort" onClick={() => setSort(k)}>{label}{sort === k ? " ▾" : ""}</button></th>
  );
  return (
    <div className="fl">
      <div className="toolbar fl-bar">
        <strong>{t("Fleet health")}</strong>
        {data && (["critical", "warning", "ok", "unknown"] as Status[]).map((s) => data.counts[s] ? <span key={s}><Pill s={s} /> {data.counts[s]}</span> : null)}
        <span className="sep" />
        <select className="text" aria-label={t("Show")} value={filter} onChange={(e) => setFilter(e.target.value as Show)}>
          <option value="">{t("all databases")}</option>
          <option value="attention">{t("needing attention")}</option>
          <option value="critical">{t("critical")}</option><option value="warning">{t("warning")}</option>
          <option value="ok">{t("ok")}</option><option value="unknown">{t("nothing recorded")}</option>
        </select>
        <TagSelect value={tag} onChange={setTag} empty={t("every environment")} untagged counts={data?.tags} />
        <input className="text" type="search" aria-label={t("Search")} placeholder={t("Search…")} value={q} onChange={(e) => setQ(e.target.value)} />
        <SavedFilters current={{ name: "", status: filter, tag: tag || null, q, sort, default: false }} apply={apply} onDefault={apply} />
        <button className="btn small" onClick={load} aria-label={t("Refresh")}><IconRefresh size={12} /></button>
        <button className="btn small" onClick={() => app.openTab({ kind: "overview", title: t("Overview") })}>{t("Live overview")}</button>
      </div>
      <p className="muted fl-hint">{t("From what fbadmin records: the history sampler, check-ups, the capacity forecast, scheduled backups and drift checks, change requests, the continuous trace and alerts. No database is connected to; the live overview checks reachability and sizes.")}</p>
      {error && <div className="err">{error}</div>}
      {data && rows.length === 0 && <div className="muted">{data.databases.length || tag ? t("No database matches.") : t("No databases registered.")}</div>}
      {rows.length > 0 && <div className="grid-wrap" tabIndex={0} role="region" aria-label={t("Fleet health")}><table className="grid fl-grid">
        <thead><tr>{th("status", t("Status"))}{th("database", t("Database"))}{th("checkup", t("Check-up"))}<th>{t("Forecast")}</th>{th("backup", t("Backup"))}<th>{t("Drift")}</th><th>{t("Change requests")}</th><th>{t("History / trace")}</th>{th("errors", t("Errors (24 h)"))}{th("alerts", t("Alerts (24 h)"))}{th("since", t("Since yesterday"))}</tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={`${r.server_id}/${r.database_id}`} className={"fl-" + r.status}>
            <td><Pill s={r.status} />{r.problems.length > 0 && <ul className="fl-problems">{r.problems.map((p, i) => <li key={i}>{p}</li>)}</ul>}</td>
            <td><strong>{r.database}</strong>{(() => { const b = tagBadge(r.tag); return b ? <span className={b.cls} title={b.title}>{b.text}</span> : null; })()}<div className="muted">{r.server}</div></td>
            <td>{r.checkup ? <button className="linkish" onClick={() => openCheckup(app, r.server_id, r.database_id)}>
              {r.checkup.critical ? t("{n} critical", { n: r.checkup.critical }) : r.checkup.warning ? t("{n} warning(s)", { n: r.checkup.warning }) : t("no problems")}
              <div className="muted">{ago(r.checkup.at, now)}</div></button> : <button className="linkish muted" onClick={() => openCheckup(app, r.server_id, r.database_id)}>{t("never run")}</button>}</td>
            <td>{r.forecast ? <button className="linkish" onClick={() => openForecast(app, r.server_id, r.database_id)} title={r.forecast.title ?? undefined}>
              {r.forecast.severity === "ok" ? (r.forecast.enough ? t("no limit near") : t("collecting")) : <Pill s={r.forecast.severity} />}
              <div className="muted fl-clip">{r.forecast.title ?? ago(r.forecast.at, now)}</div></button>
              : <button className="linkish muted" onClick={() => openForecast(app, r.server_id, r.database_id)}>–</button>}</td>
            <td>{r.backup ? <>{r.backup.error ? <span className="err">{t("failed")}</span> : null}
              <div>{r.backup.at ? ago(r.backup.at, now) : t("none succeeded")}</div>{r.backup.error && <div className="muted fl-clip" title={r.backup.error}>{r.backup.error}</div>}</>
              : <span className="muted">{t("not scheduled")}</span>}</td>
            <td>{r.drift ? (r.drift.drift ? <span className="pill drift">{t("drift")}</span> : r.drift.failed ? <span className="err">{t("failed")}</span> : t("no drift")) : <span className="muted">–</span>}</td>
            <td>{r.changes.open + r.changes.approved + r.changes.failed > 0
              ? <button className="linkish" onClick={() => openChanges(app, r.server_id, r.database_id)}>{t("{open} open, {approved} approved", { open: r.changes.open, approved: r.changes.approved })}{r.changes.failed ? <div className="err">{t("{n} failed", { n: r.changes.failed })}</div> : null}</button>
              : <span className="muted">–</span>}</td>
            <td><button className="linkish" onClick={() => openPerformance(app, r.server_id, r.database_id, "history")}>
              {r.history.tracked ? t("sampled {age}", { age: ago(r.history.last_sample, now) }) : <span className="muted">{t("not recorded")}</span>}
              {r.trace.enabled && <div className={r.trace.state === "running" ? "muted" : "err"}>{t("trace: {state}", { state: t(r.trace.state) })}</div>}</button></td>
            <td className="num">{r.errors_24h ? <button className="linkish" onClick={() => openPerformance(app, r.server_id, r.database_id, "history")}>
              {r.errors_24h.total}{r.errors_24h.lock ? <div className="muted">{t("{n} lock conflict(s)", { n: r.errors_24h.lock })}</div> : null}
              {r.errors_24h.new_kinds ? <div className="err">{t("{n} new kind(s)", { n: r.errors_24h.new_kinds })}</div> : null}</button>
              : <span className="muted" title={t("The continuous trace is off")}>–</span>}</td>
            <td className="num">{r.alerts_24h.total ? <span title={r.alerts_24h.last ?? undefined}>{r.alerts_24h.total}{r.alerts_24h.critical ? ` (${t("{n} critical", { n: r.alerts_24h.critical })})` : ""}</span> : "0"}</td>
            <td><Since s={r.since} now={now} /></td>
          </tr>
        ))}</tbody>
      </table></div>}
    </div>
  );
}

export function openFleet(app: AppApi) {
  app.openTab({ kind: "fleet", title: t("Fleet health") });
}

registerTabKind("fleet", {
  icon: <span aria-hidden="true" style={{ fontSize: 12 }}>▤</span>,
  render: (_tab, visible) => <FleetTab visible={visible} />,
  same: () => true,
});
