import { useEffect, useMemo, useRef, useState } from "react";
import { errMsg, useApp } from "../../context";
import { t } from "../../i18n";
import { IconDownload, IconPlay, IconRefresh, IconTrash, IconX } from "../../components/Icons";
import { browserDownload, fmtTime, mapi, type TraceEvent, type TraceRow, type TraceSummary, type TraceTemplate } from "./api";
import { useBusy } from "./common";

const MAX_CLIENT_EVENTS = 5000;
const ROWS_KEY = "fbadmin.trace.perStatement";

function loadPerStatement(): boolean {
  try { return localStorage.getItem(ROWS_KEY) !== "0"; } catch { return true; }
}

/** Merge the rows changed since the last poll into the list (a finished statement replaces its running row). */
export function mergeRows(cur: TraceRow[], changed: TraceRow[], max = MAX_CLIENT_EVENTS): TraceRow[] {
  if (!changed.length) return cur;
  const byId = new Map(cur.map((r) => [r.row, r]));
  for (const r of changed) byId.set(r.row, r);
  return [...byId.values()].sort((a, b) => a.row - b.row).slice(-max);
}

function kindLabel(k: TraceRow["kind"]): string {
  return k === "statement" ? t("Statement") : k === "procedure" ? t("Procedure") : k === "function" ? t("Function")
    : k === "trigger" ? t("Trigger") : t("Event");
}

/** running, finished, failed - or "not finished" for a row still open when the trace stopped */
function statusLabel(st: string): string {
  return st === "running" ? t("running") : st === "finished" ? t("finished") : st === "failed" ? t("failed") : t("not finished");
}

export function TracePanel(props: { serverId: string; dbId?: string; visible: boolean }) {
  const app = useApp();
  const srv = app.servers.find((s) => s.id === props.serverId);
  const [templates, setTemplates] = useState<TraceTemplate[]>([]);
  const [form, setForm] = useState({ template: "slow_queries", database_id: props.dbId ?? "", time_threshold: "1000", include_filter: "", exclude_filter: "", config: "" });
  const [preview, setPreview] = useState("");
  const [sessions, setSessions] = useState<{ local: TraceSummary[]; server: Array<{ id: number; name: string | null; user: string | null; date: string | null; flags: string[] }> }>({ local: [], server: [] });
  const [current, setCurrent] = useState<TraceSummary | null>(null);
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [search, setSearch] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [minMs, setMinMs] = useState("");
  const [follow, setFollow] = useState(true);
  const [sel, setSel] = useState<TraceEvent | null>(null);
  // one row per statement (default) or every trace event as it comes
  const [perStatement, setPerStatementState] = useState(loadPerStatement);
  const [rows, setRows] = useState<TraceRow[]>([]);
  const [selRow, setSelRow] = useState<TraceRow | null>(null);
  const [serverNow, setServerNow] = useState(0); // the fbadmin server's clock at the last poll (running times)
  const lastSeq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const { busy, error, run } = useBusy();

  const loadSessions = () => mapi.traceSessions(props.serverId).then(setSessions).catch((e) => app.toast(errMsg(e), "error"));
  useEffect(() => {
    mapi.traceTemplates(props.serverId).then(setTemplates).catch(() => undefined);
    loadSessions();
  }, [props.serverId]);
  const tpl = templates.find((x) => x.id === form.template);
  const body = () => ({
    template: form.template, database_id: form.database_id || null,
    time_threshold: tpl && "time_threshold" in tpl.params && form.time_threshold !== "" ? Number(form.time_threshold) : null,
    include_filter: form.include_filter || null, exclude_filter: form.exclude_filter || null,
    config: form.template === "custom" ? form.config : null,
  });
  useEffect(() => {
    if (form.template === "custom") return;
    const timer = setTimeout(() => mapi.tracePreview(props.serverId, body()).then((r) => setPreview(r.config)).catch(() => undefined), 200);
    return () => clearTimeout(timer);
  }, [form, templates]);
  useEffect(() => {
    if (tpl && "time_threshold" in tpl.params) setForm((f) => ({ ...f, time_threshold: String(tpl.params.time_threshold) }));
  }, [form.template, templates.length]);

  // live polling of the selected session
  useEffect(() => {
    if (!current || !props.visible) return;
    let live = true;
    const tick = async () => {
      try {
        if (perStatement) {
          const r = await mapi.traceStatements(props.serverId, current.id, lastSeq.current);
          if (!live) return;
          lastSeq.current = r.last_seq;
          setRows((cur) => mergeRows(cur, r.rows));
          setSelRow((cur) => (cur ? r.rows.find((x) => x.row === cur.row) ?? cur : cur));
          setServerNow(r.server_now);
          setCurrent(r.session);
          return;
        }
        const r = await mapi.traceEvents(props.serverId, current.id, lastSeq.current);
        if (!live) return;
        if (r.events.length) {
          lastSeq.current = r.events[r.events.length - 1].seq;
          setEvents((ev) => [...ev, ...r.events].slice(-MAX_CLIENT_EVENTS));
        }
        setCurrent(r.session);
      } catch { /* ignore */ }
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => { live = false; clearInterval(timer); };
  }, [current?.id, current?.status === "running", props.visible, perStatement]);
  useEffect(() => {
    if (follow && listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [events.length, rows.length, follow]);

  const reset = () => {
    lastSeq.current = 0;
    setEvents([]);
    setRows([]);
    setSel(null);
    setSelRow(null);
    setTypeFilter("");
  };
  const open = (s: TraceSummary) => {
    reset();
    setCurrent(s);
  };
  const setPerStatement = (v: boolean) => {
    try { localStorage.setItem(ROWS_KEY, v ? "1" : "0"); } catch { /* private window */ }
    reset();
    setPerStatementState(v);
  };
  const types = useMemo(() => [...new Set(events.map((e) => e.type.split(" ")[0]))].sort(), [events]);
  const kinds = useMemo(() => [...new Set(rows.map((r) => r.kind))].sort(), [rows]);
  const shown = useMemo(() => {
    const q = search.toLowerCase();
    const ms = Number(minMs) || 0;
    return events.filter((e) => (!typeFilter || e.type.startsWith(typeFilter)) && (!ms || (e.duration_ms ?? 0) >= ms)
      && (!q || e.text.toLowerCase().includes(q)));
  }, [events, search, typeFilter, minMs]);
  const live = current?.status === "running";
  const elapsedMs = (r: TraceRow) => Math.max(0, Math.round(((serverNow || r.received_at) - r.received_at) * 1000));
  const shownRows = useMemo(() => {
    const q = search.toLowerCase();
    const ms = Number(minMs) || 0;
    return rows.filter((r) => (!typeFilter || (typeFilter === "running" ? r.status === "running" : r.kind === typeFilter))
      && (!ms || (r.status === "running" ? elapsedMs(r) : r.duration_ms ?? 0) >= ms)
      && (!q || r.text.toLowerCase().includes(q) || (r.start_text ?? "").toLowerCase().includes(q)));
  }, [rows, search, typeFilter, minMs, serverNow]);
  const rowStatus = (r: TraceRow) => (r.status === "running" && !live ? "unfinished" : r.status);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  return (
    <div className="mt">
      <div className="mt-nav" style={{ width: 330, padding: 12 }}>
        <b>{t("New trace session")}</b>
        <div className="form" style={{ gridTemplateColumns: "90px 1fr", marginTop: 8 }}>
          <label className="l">{t("Template")}</label>
          <select className="text" value={form.template} onChange={set("template")}>
            {templates.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
          </select>
          <span />
          <span className="muted" style={{ fontSize: 12 }}>{tpl?.description}</span>
          <label className="l">{t("Database")}</label>
          <select className="text" value={form.database_id} onChange={set("database_id")}>
            <option value="">{t("(all databases)")}</option>
            {srv?.databases.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
          {tpl && "time_threshold" in tpl.params && <>
            <label className="l">{t("Threshold ms")}</label>
            <input className="text" type="number" min={0} value={form.time_threshold} onChange={set("time_threshold")} />
          </>}
          {form.template !== "custom" && <>
            <label className="l">{t("Include SQL")}</label>
            <input className="text" placeholder={t("SIMILAR TO, e.g. %ORDERS%")} value={form.include_filter} onChange={set("include_filter")} />
            <label className="l">{t("Exclude SQL")}</label>
            <input className="text" placeholder="SIMILAR TO" value={form.exclude_filter} onChange={set("exclude_filter")} />
          </>}
        </div>
        <textarea className="text mono" rows={9} style={{ width: "100%", marginTop: 8 }} readOnly={form.template !== "custom"}
          value={form.template === "custom" ? form.config : preview}
          placeholder={"database = %[\\\\/]my.fdb\n{\n  enabled = true\n  log_statement_finish = true\n}"}
          onChange={set("config")} onFocus={() => form.template !== "custom" && !form.config && setForm({ ...form, config: preview })} />
        <div className="mt-row" style={{ marginTop: 6 }}>
          <button className="btn primary" disabled={busy} onClick={() => run(async () => {
            const s = await mapi.traceStart(props.serverId, body());
            open(s);
            loadSessions();
          }, t("Trace session started"))}><IconPlay size={13} /> {t("Start trace")}</button>
          {form.template !== "custom" && <button className="btn small" onClick={() => setForm({ ...form, template: "custom", config: preview })}>{t("Edit as custom")}</button>}
        </div>
        {error && <div className="err" style={{ marginTop: 6, whiteSpace: "pre-wrap" }}>{error}</div>}
        <div className="mt-row" style={{ marginTop: 16 }}><b>{t("Sessions")}</b><span style={{ flex: 1 }} /><button className="btn icon small" aria-label={t("Refresh")} title={t("Refresh")} onClick={loadSessions}><IconRefresh size={12} /></button></div>
        {sessions.local.length === 0 && <div className="muted" style={{ fontSize: 12 }}>{t("None started from fbadmin.")}</div>}
        {sessions.local.map((s) => (
          <div key={s.id} className={"history-item trace-session" + (current?.id === s.id ? " current" : "")} style={{ padding: "6px 4px" }} onClick={() => open(s)}>
            <span className={"pill " + (s.status === "running" ? "running" : s.status === "failed" ? "failed" : "finished")}>{s.status}</span>{" "}
            <b>{s.name}</b> <span className="muted">#{s.session_id ?? "?"}</span>
            <div className="muted" style={{ fontSize: 11 }}>{s.database ?? t("all databases")} · {fmtTime(s.started_at)} · {t("{count} events", { count: s.event_count })}</div>
          </div>
        ))}
        <div className="muted" style={{ fontSize: 12, marginTop: 10 }}>{t("On the server")}</div>
        {sessions.server.map((s) => (
          <div key={s.id} className="mt-row" style={{ fontSize: 12, padding: "3px 0" }}>
            <span>#{s.id} {s.name ?? t("(unnamed)")} <span className="muted">{s.user} · {s.flags.join(", ")}</span></span>
            <span style={{ flex: 1 }} />
            <button className="btn small" title={t("Stop this server trace session")} onClick={() => run(async () => { await mapi.traceStopServer(props.serverId, s.id); loadSessions(); })}><IconX size={11} /></button>
          </div>
        ))}
      </div>
      <div className="trace" style={{ flex: 1, minWidth: 0 }}>
        {!current ? <div className="empty-state"><div className="big">{t("Trace API")}</div><div>{t("Start a session from a template, or pick one on the left to watch its events live.")}</div></div> : <>
          <div className="toolbar">
            <span className={"pill " + (current.status === "running" ? "running" : current.status === "failed" ? "failed" : "finished")}>{current.status}</span>
            <b>{current.name}</b><span className="muted">{t("session #{id} · {count} events", { id: String(current.session_id), count: current.event_count })}</span>
            {current.error && <span className="err" title={current.error}>{current.error}</span>}
            <span className="sep" />
            <input className="text" placeholder={t("Search events")} value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: 180 }} />
            <select className="text" aria-label={t("Show")} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
              <option value="">{perStatement ? t("everything") : t("all event types")}</option>
              {perStatement
                ? <>{<option value="running">{t("running now")}</option>}{kinds.map((k) => <option key={k} value={k}>{kindLabel(k)}</option>)}</>
                : types.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            <input className="text" type="number" placeholder="≥ ms" style={{ width: 70 }} value={minMs} onChange={(e) => setMinMs(e.target.value)} />
            <label title={t("Pair each statement's start and finish events: a statement shows as running until it finishes")}>
              <input type="checkbox" checked={perStatement} onChange={(e) => setPerStatement(e.target.checked)} /> {t("One row per statement")}
            </label>
            <label><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> {t("follow")}</label>
            <span className="grow" />
            {current.status === "running" && <button className="btn stop" disabled={busy} onClick={() => run(async () => { setCurrent(await mapi.traceStop(props.serverId, current.id)); loadSessions(); }, t("Trace stopped"))}>{t("Stop")}</button>}
            <button className="btn" onClick={() => browserDownload(mapi.traceDownloadUrl(props.serverId, current.id), `trace-${current.id}.log`)}><IconDownload size={13} /> {t("Save log")}</button>
            <button className="btn" onClick={() => { setEvents([]); setRows([]); setSel(null); setSelRow(null); }}>{t("Clear view")}</button>
            {current.status !== "running" && <button className="btn danger" onClick={() => run(async () => { await mapi.traceDelete(props.serverId, current.id); setCurrent(null); loadSessions(); })}><IconTrash size={13} /></button>}
          </div>
          <div className="trace-body">
            <div className="trace-list" ref={listRef} tabIndex={0} role="region" aria-label={perStatement ? t("Statements") : t("Events")} onScroll={(e) => {
              const el = e.currentTarget;
              const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30;
              if (atBottom !== follow) setFollow(atBottom);
            }}>
              {perStatement ? <>
              <table className="grid" style={{ width: "100%" }} aria-label={t("Statements")}>
                <thead><tr><th>#</th><th>{t("Time")}</th><th>{t("What")}</th><th>{t("Status")}</th><th>ms</th><th>{t("Rows")}</th><th>{t("Att.")}</th><th>{t("User")}</th><th>{t("SQL / details")}</th></tr></thead>
                <tbody>
                  {shownRows.map((r) => {
                    const st = rowStatus(r);
                    return (
                      <tr key={r.row} className={selRow?.row === r.row ? "sel" : ""} onClick={() => setSelRow(r)} style={{ cursor: "pointer" }} data-status={st ?? undefined}>
                        <td className="num">{r.row}</td><td>{r.time.slice(11, 23)}</td>
                        <td className={r.type.includes("ERROR") ? "err" : ""}>{r.kind === "event" ? r.type : kindLabel(r.kind)}</td>
                        <td>{st && <span className={"pill " + (st === "running" ? "running" : st === "finished" ? "finished" : "failed")}>{statusLabel(st)}</span>}</td>
                        <td className="num">{st === "running" ? <span title={t("running for")}>{elapsedMs(r)}…</span> : r.duration_ms ?? ""}</td>
                        <td className="num">{r.records ?? ""}</td>
                        <td className="num">{r.attachment ?? ""}</td><td>{r.user ?? ""}</td>
                        <td className="mono" style={{ maxWidth: 520 }}>{(r.sql ?? r.object ?? r.text.split("\n").slice(1).join(" ")).replace(/\s+/g, " ").slice(0, 200)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {shownRows.length === 0 && <div className="pad muted">{rows.length ? t("No events match the filter.") : live ? t("Waiting for events…") : t("No events.")}</div>}
              </> : <>
              <table className="grid" style={{ width: "100%" }}>
                <thead><tr><th>#</th><th>{t("Time")}</th><th>{t("Event")}</th><th>ms</th><th>{t("Att.")}</th><th>{t("User")}</th><th>{t("SQL / details")}</th></tr></thead>
                <tbody>
                  {shown.map((e) => (
                    <tr key={e.seq} className={sel?.seq === e.seq ? "sel" : ""} onClick={() => setSel(e)} style={{ cursor: "pointer" }}>
                      <td className="num">{e.seq}</td><td>{e.time.slice(11, 23)}</td>
                      <td className={e.type.includes("ERROR") ? "err" : ""}>{e.type}</td>
                      <td className="num">{e.duration_ms ?? ""}</td><td className="num">{e.attachment ?? ""}</td><td>{e.user ?? ""}</td>
                      <td className="mono" style={{ maxWidth: 520 }}>{(e.sql ?? e.text.split("\n").slice(1).join(" ")).replace(/\s+/g, " ").slice(0, 200)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {shown.length === 0 && <div className="pad muted">{events.length ? t("No events match the filter.") : current.status === "running" ? t("Waiting for events…") : t("No events.")}</div>}
              </>}
            </div>
            {perStatement && selRow && (
              <div className="trace-detail">
                <div className="mt-row"><b>{selRow.kind === "event" ? selRow.type : kindLabel(selRow.kind)}</b>
                  {rowStatus(selRow) && <span className="pill">{statusLabel(rowStatus(selRow)!)}</span>}
                  <span className="muted">{selRow.time}{selRow.finish_time && selRow.finish_time !== selRow.time ? ` → ${selRow.finish_time}` : ""}</span>
                  <span style={{ flex: 1 }} /><button className="btn icon small" aria-label={t("Close")} onClick={() => setSelRow(null)}><IconX size={12} /></button></div>
                {selRow.object && !selRow.sql && <div className="mono">{selRow.object}</div>}
                {selRow.sql && <><h3>SQL</h3><pre className="log">{selRow.sql}</pre></>}
                {selRow.plan && <><h3>{t("Plan")}</h3><pre className="log">{selRow.plan}</pre></>}
                {selRow.start_text && <><h3>{t("Start event")}</h3><pre className="log">{selRow.start_text}</pre></>}
                <h3>{selRow.start_text ? t("Finish event") : t("Event")}</h3><pre className="log">{selRow.text}</pre>
              </div>
            )}
            {!perStatement && sel && (
              <div className="trace-detail">
                <div className="mt-row"><b>{sel.type}</b><span className="muted">{sel.time}</span><span style={{ flex: 1 }} /><button className="btn icon small" aria-label={t("Close")} onClick={() => setSel(null)}><IconX size={12} /></button></div>
                {sel.sql && <><h3>SQL</h3><pre className="log">{sel.sql}</pre></>}
                {sel.plan && <><h3>{t("Plan")}</h3><pre className="log">{sel.plan}</pre></>}
                <h3>{t("Event")}</h3><pre className="log">{sel.text}</pre>
              </div>
            )}
          </div>
        </>}
      </div>
    </div>
  );
}
