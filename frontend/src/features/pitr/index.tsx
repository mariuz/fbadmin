/**
 * Point-in-time restore wizard (milestone 2.8; backend: pitr.py, api/pitr.py): choose an nbackup restore point
 * (or the latest one before a time), check the level chain behind it, restore the chain into a new database file
 * on the server and register it, to check the copy before swapping it in.
 */
import { useEffect, useState } from "react";
import { request } from "../../api";
import { errMsg, useApp, type AppApi } from "../../context";
import type { MenuItem } from "../../components/ContextMenu";
import type { Job, Selection } from "../../types";
import { t } from "../../i18n";
import { registerMenu, registerTabKind } from "../../registry";
import { IconRefresh } from "../../components/Icons";
import { Section } from "../maintenance/common";
import { fmtTime, waitJob } from "../maintenance/api";
import "../maintenance/maintenance.css";

interface ChainItem { level: number; timestamp: string; file: string }
interface Point {
  id: number; guid: string | null; timestamp: string; level: number; scn: number; file: string;
  chain: ChainItem[]; complete: boolean;
}
interface Points { source: "database" | "saved"; saved_at: number | null; error: string | null; points: Point[] }
interface PitrBody { guid?: string | null; id?: number; at?: string; database_path?: string; register_as?: string }

const base = (sid: string, dbid: string) =>
  `/api/servers/${encodeURIComponent(sid)}/databases/${encodeURIComponent(dbid)}/maintenance/pitr`;
const pitrApi = {
  points: (sid: string, dbid: string) => request<Points>("GET", base(sid, dbid)),
  plan: (sid: string, dbid: string, b: PitrBody) => request<{ point: Point; command: string }>("POST", base(sid, dbid) + "/plan", b),
  restore: (sid: string, dbid: string, b: PitrBody) => request<Job>("POST", base(sid, dbid) + "/restore", b),
};

/** "/data/sales.fdb" -> "/data/sales_pitr_20260105_1200.fdb" */
export function defaultTarget(dbPath: string, ts: string): string {
  const stamp = ts.replace(/[-:]/g, "").replace(/[ T]/, "_").slice(0, 13);
  const m = dbPath.match(/^(.*?)(\.[A-Za-z0-9]+)?$/)!;
  return `${m[1]}_pitr_${stamp}${m[2] ?? ".fdb"}`;
}

function PitrWizard(props: { serverId: string; dbId: string; visible: boolean }) {
  const app = useApp();
  const { serverId: sid, dbId: dbid } = props;
  const db = app.servers.find((s) => s.id === sid)?.databases.find((d) => d.id === dbid);
  const [data, setData] = useState<Points | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [step, setStep] = useState(1);
  const [chosen, setChosen] = useState<Point | null>(null);
  const [at, setAt] = useState("");
  const [target, setTarget] = useState("");
  const [register, setRegister] = useState("");
  const [command, setCommand] = useState("");
  const [job, setJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => pitrApi.points(sid, dbid).then((d) => { setData(d); setError(null); }).catch((e) => setError(errMsg(e)));
  useEffect(() => { if (props.visible && !data) load(); }, [props.visible]);

  const choose = (p: Point) => {
    setChosen(p);
    setTarget(defaultTarget(db?.path ?? "restored.fdb", p.timestamp));
    setRegister(t("{db} as of {time}", { db: db?.name ?? "db", time: p.timestamp }));
  };
  const pickAt = async () => {
    try {
      const r = await pitrApi.plan(sid, dbid, { at: at.replace("T", " ") });
      choose(data?.points.find((p) => p.id === r.point.id && p.guid === r.point.guid) ?? r.point);
      setError(null);
    } catch (e) { setError(errMsg(e)); }
  };
  const toStep2 = async () => {
    if (!chosen) return;
    setStep(2);
    refreshCommand(target);
  };
  const refreshCommand = (path: string) => {
    if (!chosen) return;
    pitrApi.plan(sid, dbid, { guid: chosen.guid, id: chosen.id, database_path: path }).then((r) => setCommand(r.command)).catch((e) => setError(errMsg(e)));
  };
  const run = async () => {
    if (!chosen) return;
    setBusy(true);
    setError(null);
    try {
      const j = await pitrApi.restore(sid, dbid, { guid: chosen.guid, id: chosen.id, database_path: target.trim(), register_as: register.trim() || undefined });
      setJob(j);
      setStep(3);
      const end = await waitJob(j.id, setJob);
      setJob(end);
      if (end.status === "finished") { await app.reloadServers(); app.toast(t("Restored as of {time}", { time: chosen.timestamp }), "ok"); }
    } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };

  const steps = [t("Restore point"), t("New database"), t("Restore")];
  return (
    <div className="mt-body">
      <Section wide title={t("Point-in-time restore")}
        hint={t("Restores the nbackup chain behind a backup (level 0, then each level up to it) into a new database file on the server. The database itself is not touched: check the copy, then swap the files or point the application at it.")}
        right={<button className="btn small" onClick={load} aria-label={t("Refresh")}><IconRefresh size={12} /></button>}>
        <ol className="mt-row" aria-label={t("Steps")} style={{ listStyle: "none", gap: 16, padding: 0 }}>
          {steps.map((s, i) => <li key={s} aria-current={step === i + 1 ? "step" : undefined} style={{ fontWeight: step === i + 1 ? 600 : 400, opacity: step >= i + 1 ? 1 : 0.6 }}>{i + 1}. {s}</li>)}
        </ol>
        {error && <div className="err">{error}</div>}
        {data?.source === "saved" && (
          <div className="alerts"><div className="alert warning"><span className="lvl">{t("saved copy")}</span>
            <span>{t("The database could not be opened ({error}), so this is the copy of its nbackup history fbadmin saved on {time}.", { error: data.error ?? "", time: fmtTime(data.saved_at) })}</span></div></div>
        )}

        {step === 1 && data && (data.points.length === 0 ? (
          <div className="muted">{t("This database has no nbackup history: make a level 0 backup first (Maintenance → Incremental backup), then higher levels on a schedule.")}</div>
        ) : <>
          <div className="mt-row">
            <label htmlFor="pitr-at">{t("Latest backup at or before")}</label>
            <input id="pitr-at" className="text" type="datetime-local" step={1} value={at} onChange={(e) => setAt(e.target.value)} />
            <button className="btn small" disabled={!at} onClick={pickAt}>{t("Choose")}</button>
          </div>
          <div className="grid-wrap" tabIndex={0} role="region" aria-label={t("Restore points")}><table className="grid">
            <thead><tr><th /><th>{t("Backup time")}</th><th>{t("Level")}</th><th>{t("Chain")}</th><th>{t("File")}</th></tr></thead>
            <tbody>{data.points.map((p) => (
              <tr key={`${p.guid ?? ""}-${p.id}`} className={chosen === p || (chosen && chosen.guid === p.guid && chosen.id === p.id) ? "sel" : undefined}>
                <td><input type="radio" name="pitr-point" aria-label={p.timestamp} disabled={!p.complete}
                  checked={!!chosen && chosen.guid === p.guid && chosen.id === p.id} onChange={() => choose(p)} /></td>
                <td>{p.timestamp}</td>
                <td>{p.level}</td>
                <td>{p.complete ? t("{n} file(s)", { n: p.chain.length }) : <span className="err">{t("incomplete: a lower level is missing")}</span>}</td>
                <td className="mono-cell" title={p.chain.map((c) => `L${c.level} ${c.timestamp}  ${c.file}`).join("\n")}>{p.file}</td>
              </tr>
            ))}</tbody>
          </table></div>
          <div className="mt-row"><span style={{ flex: 1 }} /><button className="btn primary" disabled={!chosen} onClick={toStep2}>{t("Next")}</button></div>
        </>)}

        {step === 2 && chosen && <>
          <p>{t("Restore the database as of {time} from {n} file(s):", { time: chosen.timestamp, n: chosen.chain.length })}</p>
          <ol className="mono-cell">{chosen.chain.map((c) => <li key={c.file}>L{c.level} · {c.timestamp} · {c.file}</li>)}</ol>
          <p className="muted">{t("The files must still be where nbackup wrote them, on the Firebird server.")}</p>
          <div className="form">
            <label className="l" htmlFor="pitr-target">{t("New database file on the server")}</label>
            <input id="pitr-target" className="text mono" value={target} onChange={(e) => setTarget(e.target.value)} onBlur={() => refreshCommand(target)} />
            <label className="l" htmlFor="pitr-reg">{t("Register as")}</label>
            <input id="pitr-reg" className="text" value={register} onChange={(e) => setRegister(e.target.value)} placeholder={t("leave empty to not register it")} />
            <span className="l">{t("Command")}</span>
            <code className="mono" style={{ fontSize: 12, whiteSpace: "pre-wrap" }}>{command}</code>
          </div>
          <div className="mt-row"><button className="btn" onClick={() => setStep(1)}>{t("Back")}</button><span style={{ flex: 1 }} />
            <button className="btn primary" disabled={busy || !target.trim()} onClick={run}>{t("Restore")}</button></div>
        </>}

        {step === 3 && job && <>
          <p><span className={"pill " + job.status}>{t(job.status)}</span> {job.description}</p>
          {job.error && <div className="err">{job.error}</div>}
          {job.log && <pre className="code-block" tabIndex={0} aria-label={t("Log")}>{job.log.join("\n")}</pre>}
          <div className="mt-row"><button className="btn" disabled={busy} onClick={() => { setStep(1); setJob(null); }}>{t("Restore another point")}</button></div>
        </>}
      </Section>
    </div>
  );
}

export function openPitr(app: AppApi, sid: string, dbid: string) {
  const db = app.servers.find((s) => s.id === sid)?.databases.find((d) => d.id === dbid)?.name ?? t("database");
  app.openTab({ kind: "pitr", title: t("{db} · point-in-time restore", { db }), serverId: sid, dbId: dbid });
}

registerTabKind("pitr", {
  icon: <span aria-hidden="true" style={{ fontSize: 12 }}>⏮</span>,
  render: (tab, visible) => <PitrWizard serverId={tab.serverId!} dbId={tab.dbId!} visible={visible} />,
});

registerMenu((app: AppApi, sel: Selection): MenuItem[] => {
  if (sel.kind !== "database" || !sel.dbId) return [];
  const sid = sel.serverId, dbid = sel.dbId;
  return [{ label: t("Point-in-time restore…"), onClick: () => openPitr(app, sid, dbid) }];
});
