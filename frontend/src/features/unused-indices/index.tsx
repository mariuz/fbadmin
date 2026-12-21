/** Roadmap 2.5: unused index finder - indices that appear in no recorded plan for N days, as candidates to drop.
 * Roadmap 2.6: with partial evidence, collect a week of continuous trace with a low threshold, reminded at the end. */
import { useEffect, useState } from "react";
import { request } from "../../api";
import { errMsg, useApp, type AppApi } from "../../context";
import type { MenuItem } from "../../components/ContextMenu";
import type { Selection } from "../../types";
import { N_, t } from "../../i18n";
import { registerMenu, registerTabKind } from "../../registry";
import { IconRefresh } from "../../components/Icons";
import { Section } from "../maintenance/common";
import { openPerformance } from "../monitoring";
import { openChanges } from "../changes";
import { fmtAge } from "../monitoring/api";
import "../maintenance/maintenance.css";
import "./unused-indices.css";

type Status = "unused" | "used" | "inactive" | "constraint";
interface Row {
  schema: string | null; name: string; table: string; columns: string[]; unique: boolean; expression: boolean;
  status: Status; constraint: string | null; last_used: number | null; table_writes: number | null;
  nodes: number | null; depth: number | null; drop_sql: string | null;
}
export interface Collection {
  started_at: number; until: number; threshold_ms: number; restore: boolean; username: string | null;
  state: "collecting" | "done" | "cancelled"; ended_at: number | null; remaining_seconds: number;
  previous: { enabled: boolean; threshold_ms: number; psql: boolean };
}
interface Report {
  days: number; quality: "none" | "little" | "partial" | "good"; writes_known: boolean; gstat_at: number | null;
  collection: Collection | null;
  evidence: { plans: number; runs: number; sources: Record<string, number>; evidence_days: number; trace: boolean; tracked: boolean };
  counts: Record<Status, number>; indices: Row[]; script: string;
}
const base = (sid: string, dbid: string) => `/api/servers/${encodeURIComponent(sid)}/databases/${encodeURIComponent(dbid)}/monitoring/unused-indices`;
const get = (sid: string, dbid: string, days: number) => request<Report>("GET", `${base(sid, dbid)}?days=${days}`);
export const collectApi = {
  start: (sid: string, dbid: string, b: { days: number; threshold_ms: number; restore: boolean }) =>
    request<{ collection: Collection }>("POST", `${base(sid, dbid)}/collect`, b),
  stop: (sid: string, dbid: string) => request<{ collection: Collection | null }>("DELETE", `${base(sid, dbid)}/collect`),
};
const THRESHOLDS = [0, 5, 20, 50];
const DAYS = [3, 7, 14];

/** The follow-up of partial evidence: a week (or so) of continuous trace with a low threshold, or its state. */
function Collect(props: { sid: string; dbid: string; r: Report; reload: () => void }) {
  const { sid, dbid, r } = props;
  const [days, setDays] = useState(7);
  const [ms, setMs] = useState(0);
  const [restore, setRestore] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (p: Promise<unknown>) => { setBusy(true); p.then(() => { setError(null); props.reload(); }).catch((e) => setError(errMsg(e))).finally(() => setBusy(false)); };
  const c = r.collection;
  if (c?.state === "collecting") {
    return <div className="ui-collect" role="status">
      <strong>{t("Collecting evidence")}</strong>{" "}
      {t("The continuous trace records every statement above {ms} ms until {date} ({left} left); then you are reminded.", {
        ms: c.threshold_ms, date: new Date(c.until * 1000).toLocaleString(), left: fmtAge(c.remaining_seconds) })}{" "}
      {c.restore ? (c.previous.enabled ? t("Afterwards the threshold goes back to {ms} ms.", { ms: c.previous.threshold_ms }) : t("Afterwards the trace is turned off again."))
        : t("Afterwards the trace keeps this threshold.")}{" "}
      <button className="btn small" disabled={busy} onClick={() => run(collectApi.stop(sid, dbid))}>{t("Stop collecting")}</button>
      {error && <div className="err">{error}</div>}
    </div>;
  }
  if (r.quality === "good" || r.quality === "none") return null;
  return <div className="ui-collect">
    <strong>{t("Collect better evidence")}</strong>{" "}
    <span>{t("Turn the continuous trace on with a low threshold, so fast statements are seen too, and get a reminder when the period is over (the unused.evidence alert event and, in server mode, your notifications).")}</span>
    <div className="mt-row ui-bar">
      <label>{t("Threshold")} <select className="text" aria-label={t("Threshold")} value={ms} onChange={(e) => setMs(Number(e.target.value))}>
        {THRESHOLDS.map((x) => <option key={x} value={x}>{x === 0 ? t("every statement") : t("{n} ms", { n: x })}</option>)}
      </select></label>
      <label>{t("For")} <select className="text" aria-label={t("Collect for")} value={days} onChange={(e) => setDays(Number(e.target.value))}>
        {DAYS.map((x) => <option key={x} value={x}>{t("{n} days", { n: x })}</option>)}
      </select></label>
      <label className="check"><input type="checkbox" checked={restore} onChange={(e) => setRestore(e.target.checked)} /> {t("then restore the current trace settings")}</label>
      <button className="btn small primary" disabled={busy} onClick={() => run(collectApi.start(sid, dbid, { days, threshold_ms: ms, restore }))}>{t("Start collecting")}</button>
    </div>
    <p className="muted ui-note">{t("At most {n} statements a minute are recorded; a low threshold adds some work to a busy server.", { n: 6000 })}</p>
    {c?.ended_at && <p className="muted ui-note">{c.state === "done"
      ? t("The last collection ended {age} ago.", { age: fmtAge(Date.now() / 1000 - c.ended_at) })
      : t("The last collection was stopped {age} ago.", { age: fmtAge(Date.now() / 1000 - c.ended_at) })}</p>}
    {error && <div className="err" role="alert">{error}</div>}
  </div>;
}

const STATUS: Record<Status, [string, string]> = {
  unused: [N_("unused"), "failed"], used: [N_("used"), "finished"], inactive: [N_("inactive"), "cancelled"],
  constraint: [N_("enforces a constraint"), "cancelled"],
};
const QUALITY: Record<Report["quality"], string> = {
  none: N_("History isn't recorded for this database, so no plan was seen: record it, and turn on the continuous trace."),
  little: N_("Little evidence: few plans or a short period. Fast statements are seen only by the continuous trace; turn it on with a low threshold and come back after a typical week."),
  partial: N_("Partial evidence: without the continuous trace, only statements slow enough to be sampled were seen. An index used only by fast statements shows as unused."),
  good: N_("Good evidence: the continuous trace saw the statements of the whole period. Still check reports and jobs that run rarely (month end) before dropping."),
};
const fmt = (n: number | null) => (n == null ? "–" : n.toLocaleString());

function UnusedTab(props: { serverId: string; dbId: string; visible: boolean }) {
  const app = useApp();
  const { serverId: sid, dbId: dbid } = props;
  const [days, setDays] = useState(30);
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const load = () => get(sid, dbid, days).then((x) => { setR(x); setError(null); }).catch((e) => setError(errMsg(e)));
  useEffect(() => { if (props.visible) load(); }, [props.visible, days]);
  const rows = (r?.indices ?? []).filter((x) => all || x.status === "unused");
  return (
    <div className="mt-body ui">
      <Section wide title={t("Unused indices")}
        hint={t("Indices that appear in no plan fbadmin recorded (continuous trace, history sampler, slow Query Tool statements) in the period. Every insert, update and delete of their table still maintains them.")}
        right={<>
          <select className="text" aria-label={t("Period")} value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[7, 30, 90, 180].map((d) => <option key={d} value={d}>{t("last {n} days", { n: d })}</option>)}
          </select>
          <button className="btn small" onClick={load} aria-label={t("Refresh")}><IconRefresh size={12} /></button>
        </>}>
        {error && <div className="err">{error}</div>}
        {r && <>
          <div className={"alerts"}><div className={"alert " + (r.quality === "good" ? "good" : "warning")}>
            <span className="lvl">{t("evidence")}</span>
            <span>{t(QUALITY[r.quality])} {t("{plans} plan(s) from {runs} run(s) over {days} day(s).", { plans: r.evidence.plans, runs: r.evidence.runs, days: r.evidence.evidence_days })}{" "}
              {!r.evidence.trace && <button className="btn small" onClick={() => openPerformance(app, sid, dbid, "history")}>{t("Open the History tab")}</button>}</span>
          </div></div>
          <Collect sid={sid} dbid={dbid} r={r} reload={load} />
          <div className="mt-row ui-bar">
            <span>{t("{n} unused, {u} used, {c} enforcing a constraint, {i} inactive", { n: r.counts.unused, u: r.counts.used, c: r.counts.constraint, i: r.counts.inactive })}</span>
            <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> {t("Show every index")}</label>
            {r.script && <>
              <button className="btn small" onClick={() => app.openQueryTool(sid, dbid, r.script)}>{t("Open the DROP statements in the Query Tool")}</button>
              <button className="btn small" onClick={() => openChanges(app, sid, dbid, undefined, r.script)}>{t("Propose as a change request…")}</button>
            </>}
          </div>
          {rows.length === 0 ? <div className="muted">{all ? t("No user indices.") : t("No unused index in this period.")}</div> : (
            <div className="grid-wrap" tabIndex={0} role="region" aria-label={t("Indices")}><table className="grid">
              <thead><tr><th>{t("Index")}</th><th>{t("Table")}</th><th>{t("Columns")}</th><th>{t("Status")}</th><th>{t("Last used")}</th>
                <th className="num">{t("Table writes")}</th><th className="num">{t("Entries")}</th></tr></thead>
              <tbody>{rows.map((x) => (
                <tr key={`${x.schema ?? ""}.${x.name}`}>
                  <td className="mono-cell">{x.schema ? `${x.schema}.` : ""}{x.name}{x.unique && <span className="muted"> · {t("unique")}</span>}</td>
                  <td>{x.table}</td>
                  <td className="mono-cell">{x.expression ? t("(expression)") : x.columns.join(", ")}</td>
                  <td><span className={"pill " + STATUS[x.status][1]}>{t(STATUS[x.status][0])}</span>{x.constraint && <span className="muted"> {x.constraint}</span>}</td>
                  <td>{x.last_used ? new Date(x.last_used * 1000).toLocaleString() : "–"}</td>
                  <td className="num">{fmt(x.table_writes)}</td><td className="num">{fmt(x.nodes)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )}
          <p className="muted ui-note">{r.writes_known ? t("Table writes: inserts, updates and deletes since the database was opened.") : t("Table writes are not available on this server.")}{" "}
            {r.gstat_at ? t("Entries: from the gstat of the last check-up.") : t("Entries: run a check-up with gstat to see them.")}</p>
        </>}
      </Section>
    </div>
  );
}

export function openUnusedIndices(app: AppApi, sid: string, dbid: string) {
  const db = app.servers.find((s) => s.id === sid)?.databases.find((d) => d.id === dbid)?.name ?? t("database");
  app.openTab({ kind: "unused-indices", title: t("{db} · unused indices", { db }), serverId: sid, dbId: dbid });
}

registerTabKind("unused-indices", {
  icon: <span aria-hidden="true" style={{ fontSize: 12 }}>⌧</span>,
  render: (tab, visible) => <UnusedTab serverId={tab.serverId!} dbId={tab.dbId!} visible={visible} />,
});

registerMenu((app: AppApi, sel: Selection): MenuItem[] => {
  if (sel.kind !== "database" || !sel.dbId) return [];
  const sid = sel.serverId, dbid = sel.dbId;
  return [{ label: t("Unused indices…"), onClick: () => openUnusedIndices(app, sid, dbid) }];
});
