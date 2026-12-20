/** Roadmap 2.6: explain a query regression - when it changed, what changed in its plan and its tables, the likely
 * causes with the SQL to fix them, and an optional AI suggestion. */
import { useEffect, useId, useState } from "react";
import { errMsg, useApp, type AppApi } from "../../context";
import { t } from "../../i18n";
import { registerTabKind } from "../../registry";
import { IconRefresh, IconTerminal } from "../../components/Icons";
import { PlanDiff } from "../../components/PlanGraph";
import { Markdown } from "../../components/Markdown";
import { useAiStatus } from "../../components/Assistant";
import { Section } from "../maintenance/common";
import { fmtTime, waitJob } from "../maintenance/api";
import { openIncident } from "../incident";
import "../maintenance/maintenance.css";
import "./explain.css";
import { explainApi, type Cause, type Explanation, type ExplainEvent } from "./api";

const sec = (v: number | null | undefined) => (v == null ? "—" : v < 1 ? `${Math.round(v * 1000)} ms` : `${v.toFixed(2)} s`);
const ago = (ts: number, at: number | null) => {
  if (at == null) return "";
  const m = Math.round(Math.abs(at - ts) / 60);
  const n = m >= 2880 ? t("{n} days", { n: Math.round(m / 1440) }) : m >= 120 ? t("{n} hours", { n: Math.round(m / 60) }) : t("{n} min", { n: m });
  return ts <= at ? t("{n} before", { n }) : t("{n} after", { n });
};

function causeText(c: Cause): string {
  const n = c.names.join(", ");
  switch (c.kind) {
    case "index_missing": return t("The baseline plan used index {name}; it no longer exists.", { name: n });
    case "index_inactive": return t("The baseline plan used index {name}; it is inactive now.", { name: n });
    case "index_unused": return c.selectivity != null
      ? t("The optimizer stopped using index {name} (selectivity {sel}). Its selectivity may be outdated after the data changed: recompute it.", { name: n, sel: String(c.selectivity) })
      : t("The optimizer stopped using index {name}. Its selectivity may be outdated after the data changed: recompute it.", { name: n });
    case "full_scan": return t("Table {name} is now read in full.", { name: n });
    case "plan_changed": return t("The plan changed without losing an index or adding a full scan: compare the plans below.");
    case "table_change": return t("A change to {name}:", { name: n });
    case "database_change": return t("A change to the whole database:");
    case "same_plan": return t("The plan is the same as before. Slower with the same plan usually means more data, waiting for locks, or a colder cache: look at the incident view around the time it changed. Recomputing the selectivity of the indices is cheap.");
  }
}

function EventLine(props: { e: ExplainEvent; at: number | null }) {
  const e = props.e;
  return <span className="rx-event">{e.title}{e.user ? ` · ${e.user}` : ""} · {fmtTime(e.ts)}{props.at != null ? ` (${ago(e.ts, props.at)})` : ""}</span>;
}

function AiSuggestion(props: { sid: string; dbid: string; h: string; items: Explanation["ai"]; onDone: () => Promise<unknown> }) {
  const app = useApp();
  const status = useAiStatus();
  const qid = useId();
  const [running, setRunning] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [question, setQuestion] = useState("");
  const [sent, setSent] = useState<{ system: string; prompt: string } | null>(null);
  const ask = async (q?: string) => {
    setError(null); setRunning(t("Starting…"));
    try {
      const job = await explainApi.ask(props.sid, props.dbid, props.h, q);
      const end = await waitJob(job.id, (j) => setRunning(j.log?.[j.log.length - 1] ?? t("Running…")));
      if (end.status === "failed") setError(end.error ?? t("The AI suggestion failed"));
      else setQuestion("");
      await props.onDone();
    } catch (e) { setError(errMsg(e)); }
    setRunning(null);
  };
  const using = status?.enabled ? `${status.provider ?? ""}${status.model ? ` · ${status.model}` : ""}` : "";
  return (
    <Section wide title={t("AI suggestion")}
      hint={t("The AI assistant reads the statement, both plans, the changes to its tables and their definitions, and suggests why it got slower and how to fix it. Check its advice before applying it.")}
      right={status?.enabled ? <>
        <button className="btn small" aria-expanded={!!sent} onClick={async () => {
          if (sent) { setSent(null); return; }
          try { setSent(await explainApi.preview(props.sid, props.dbid, props.h)); } catch (e) { app.toast(errMsg(e), "error"); }
        }}>{t("What is sent…")}</button>
        <button className="btn primary small" disabled={!!running} onClick={() => ask()}>{props.items.length ? t("Ask again") : t("Ask the AI assistant")}</button>
      </> : undefined}>
      {status && !status.enabled && <div className="muted">{t("The AI assistant is off.")} {status.reason ?? ""}</div>}
      {status?.enabled && <div className="muted">
        {t("Sends the statement, its plans, the changes fbadmin recorded and the table definitions to {provider} — never table data; IP addresses are masked.", { provider: using })}
      </div>}
      {sent && <pre className="code-block rx-sent" tabIndex={0} aria-label={t("What is sent")}>{sent.system + "\n\n―――\n\n" + sent.prompt}</pre>}
      {running && <div className="muted" role="status">{t("Thinking…")} {running}</div>}
      {error && <div className="err">{error}</div>}
      {props.items.map((it, i) => (
        <div key={i} className="rx-ai">
          {it.question && <div><strong>{t("Question")}:</strong> {it.question}</div>}
          <Markdown text={it.answer} onOpenSql={(sql) => app.openQueryTool(props.sid, props.dbid, sql)} />
          <div className="muted">{[it.provider, it.model, fmtTime(it.at)].filter(Boolean).join(" · ")}</div>
        </div>
      ))}
      {status?.enabled && props.items.length > 0 && (
        <form className="mt-row" onSubmit={(e) => { e.preventDefault(); if (question.trim()) ask(question); }}>
          <label className="sr-only" htmlFor={qid}>{t("Ask a follow-up question")}</label>
          <input id={qid} className="text rx-q" placeholder={t("Ask a follow-up question, e.g. can I force the old plan?")}
            value={question} onChange={(e) => setQuestion(e.target.value)} disabled={!!running} />
          <button className="btn small" type="submit" disabled={!!running || !question.trim()}>{t("Ask")}</button>
        </form>
      )}
    </Section>
  );
}

function ExplainTab(props: { serverId: string; dbId: string; h: string }) {
  const app = useApp();
  const { serverId: sid, dbId: dbid, h } = props;
  const [x, setX] = useState<Explanation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => explainApi.get(sid, dbid, h).then((v) => { setX(v); setError(null); }).catch((e) => setError(errMsg(e)));
  useEffect(() => { load(); }, [sid, dbid, h]);
  if (error) return <div className="mt-body"><div className="err">{error}</div></div>;
  if (!x) return <div className="mt-body muted" role="status">{t("Loading…")}</div>;
  const a = x.analysis, pc = x.plan_change;
  const planBits = pc ? [
    ...pc.indices_dropped.map((n) => t("no longer uses index {name}", { name: n })),
    ...pc.indices_added.map((n) => t("now uses index {name}", { name: n })),
    ...pc.full_scans_added.map((n) => t("now reads {name} in full", { name: n })),
    ...pc.full_scans_removed.map((n) => t("no longer reads {name} in full", { name: n })),
  ] : [];
  return (
    <div className="mt-body rx">
      <div className="mt-row rx-head">
        <h3>{t("Why did it get slower?")}</h3>
        <span style={{ flex: 1 }} />
        <button className="btn small" onClick={() => app.openQueryTool(sid, dbid, x.sql)}><IconTerminal size={12} /> {t("Open in Query Tool")}</button>
        {x.changed_at != null && <button className="btn small" onClick={() => openIncident(app, sid, dbid, x.changed_at!)}>{t("Incident view at that time…")}</button>}
        <button className="btn small" aria-label={t("Refresh")} title={t("Refresh")} onClick={load}><IconRefresh size={12} /></button>
      </div>
      <pre className="code-block" tabIndex={0} aria-label={t("Statement")}>{x.sql}</pre>
      <div className="rx-cards">
        <div className="rx-card"><div className="muted">{t("Baseline median")}</div><strong>{sec(a?.baseline_median)}</strong><div className="muted">{t("{n} runs", { n: a?.baseline_runs ?? 0 })}</div></div>
        <div className="rx-card"><div className="muted">{t("Recent median")}</div><strong>{sec(a?.recent_median)}</strong><div className="muted">{t("{n} runs", { n: a?.recent_runs ?? 0 })}</div></div>
        <div className="rx-card"><div className="muted">{t("Slower")}</div><strong>{a?.ratio != null ? `× ${a.ratio}` : "—"}</strong></div>
        <div className="rx-card"><div className="muted">{t("Changed")}</div><strong>{x.changed_at != null ? fmtTime(x.changed_at) : t("unknown")}</strong>
          <div className="muted">{pc ? t("with a new plan") : t("same plan")}</div></div>
      </div>

      <Section wide title={t("Likely causes")} hint={t("fbadmin's reading of its records, most likely first. The SQL fixes or checks each cause; nothing runs until you run it.")}>
        <ol className="rx-causes">{x.causes.map((c, i) => (
          <li key={i}>
            <div>{causeText(c)} {c.event && <EventLine e={c.event} at={x.changed_at} />}</div>
            {c.sql && <div className="rx-sql"><pre className="code-block" tabIndex={0} aria-label={t("SQL")}>{c.sql}</pre>
              <button className="btn small" onClick={() => app.openQueryTool(sid, dbid, c.sql!)}><IconTerminal size={12} /> {t("Open in Query Tool")}</button></div>}
          </li>
        ))}</ol>
      </Section>

      <Section wide title={t("What changed in the plan")}>
        {!pc ? <div className="muted">{x.baseline_plan ? t("The plan did not change.") : t("No plan was recorded for this statement.")}</div> : <>
          <ul className="rx-bits">{planBits.length ? planBits.map((b, i) => <li key={i}>{t("The recent plan {what}.", { what: b })}</li>)
            : <li>{t("Different steps, the same indices and full scans.")}</li>}</ul>
          <PlanDiff left={x.baseline_plan ?? ""} right={x.recent_plan ?? ""} leftTitle={t("Baseline plan")} rightTitle={t("Recent plan")} />
        </>}
      </Section>

      <Section wide title={t("Changes to its tables")}
        hint={t("Events of the database timeline that name {tables} or their indices, and the ones that change plans for the whole database (restores, upgrades, recomputed selectivity).", { tables: x.tables.join(", ") || "—" })}>
        {x.events.length === 0 ? <div className="muted">{t("fbadmin recorded no change to these tables.")}</div> :
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>{t("When")}</th><th>{t("Kind")}</th><th>{t("What")}</th><th>{t("By")}</th></tr></thead>
            <tbody>{x.events.map((e, i) => <tr key={i}>
              <td className="mono-cell">{fmtTime(e.ts)}<div className="muted">{ago(e.ts, x.changed_at)}</div></td>
              <td>{e.category}</td>
              <td>{e.title}{e.names.length > 0 && <div className="muted">{e.names.join(", ")}</div>}{e.database_wide && <div className="muted">{t("whole database")}</div>}</td>
              <td>{e.user ?? ""}</td></tr>)}</tbody>
          </table></div>}
      </Section>

      <Section wide title={t("Indices of its tables")}>
        {!x.connected ? <div className="muted">{t("Could not connect to the database, so the indices are not shown; the rest comes from fbadmin's records.")} {x.problems.find((p) => p.source === "database")?.error}</div> :
          x.indices.length === 0 ? <div className="muted">{t("No index on these tables.")}</div> :
          <div className="grid-wrap"><table className="grid">
            <thead><tr><th>{t("Index")}</th><th>{t("Table")}</th><th>{t("Columns")}</th><th>{t("Selectivity")}</th><th>{t("State")}</th></tr></thead>
            <tbody>{x.indices.map((i) => {
              const inBase = pc ? (pc.indices_dropped.includes(i.name)) : false;
              return <tr key={i.name}><td>{i.name}{inBase && <div className="muted">{t("used by the baseline plan")}</div>}</td><td>{i.table}</td>
                <td>{i.expr ? `COMPUTED BY ${i.expr}` : i.columns.join(", ")}</td><td className="num">{i.selectivity ?? "—"}</td>
                <td>{i.inactive ? <span className="pill failed">{t("inactive")}</span> : t("active")}</td></tr>;
            })}</tbody>
          </table></div>}
      </Section>

      <AiSuggestion sid={sid} dbid={dbid} h={h} items={x.ai} onDone={load} />
    </div>
  );
}

export function openRegressionExplain(app: AppApi, sid: string, dbid: string, h: string) {
  const db = app.servers.find((s) => s.id === sid)?.databases.find((d) => d.id === dbid)?.name ?? t("database");
  app.openTab({ kind: "regression-explain", title: t("{db} · why slower", { db }), serverId: sid, dbId: dbid, props: { h } });
}

registerTabKind("regression-explain", {
  icon: <span style={{ fontSize: 12 }} aria-hidden="true">?</span>,
  render: (tab) => <ExplainTab serverId={tab.serverId!} dbId={tab.dbId!} h={String(tab.props?.h ?? "")} />,
});
