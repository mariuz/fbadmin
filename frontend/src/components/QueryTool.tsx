import { useCallback, useEffect, useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { setOpenTransaction } from "../connstate";
import { api, ApiError, request, setActiveSchema } from "../api";
import { errMsg, keys, useApp } from "../context";
import type { ScriptResult, SessionOptions, StatementResult } from "../types";
import { Modal } from "./Modal";
import { PlanDiff, PlanGraph } from "./PlanGraph";
import { getPrefs, setPrefs } from "../prefs";
import { getBeforeExecute } from "../registry";
import { N_, t } from "../i18n";
import { AI_TASKS, AssistantPane, askAi, useAiStatus } from "./Assistant";
import { ResultGrid, download } from "./ResultGrid";
import { exportName, firstSchema, serverExport, type ServerExportFormat } from "../features/result-export/api";
import { useLazyColumns } from "./lazyColumns";
import { getResultViews } from "../registry";
import {
  SqlEditor, clearErrors, formatEditor, lineColToOffset, selectionOrAll, showError, type ExtraCompletions,
} from "./SqlEditor";
import { IconDownload, IconPlan, IconPlay, IconPlus, IconSpinner, IconTrash, IconUpload, IconX } from "./Icons";
import { getQueryToolActions, type QueryToolContext } from "../registry";

// ----------------------------------------------------------- persistence
interface HistoryEntry { sql: string; at: number; ok: boolean; ms: number }
interface Snippet { name: string; sql: string }
/** Rows per page while fetching a whole result set (Fetch all, Rows = all). */
const FETCH_ALL_PAGE = 10000;

const HISTORY_KEY = "fbadmin.history";
const SNIPPETS_KEY = "fbadmin.snippets";
const PARAMS_KEY = "fbadmin.params";

function load<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function save(key: string, v: unknown) {
  try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* storage unavailable */ }
}
function pushHistory(e: HistoryEntry) {
  save(HISTORY_KEY, [e, ...load<HistoryEntry[]>(HISTORY_KEY, []).filter((x) => x.sql !== e.sql)].slice(0, 200));
}

const DEFAULT_SNIPPETS: Snippet[] = [
  { name: "Top statements by run time (MON$)", sql: "SELECT s.MON$ATTACHMENT_ID, s.MON$TIMESTAMP, s.MON$SQL_TEXT\nFROM MON$STATEMENTS s\nWHERE s.MON$STATE = 1\nORDER BY s.MON$TIMESTAMP;\n" },
  { name: "Table sizes (record count estimate)", sql: "SELECT TRIM(r.RDB$RELATION_NAME) AS TABLE_NAME,\n  (SELECT COUNT(*) FROM RDB$RELATION_FIELDS f WHERE f.RDB$RELATION_NAME = r.RDB$RELATION_NAME) AS COLUMNS\nFROM RDB$RELATIONS r\nWHERE COALESCE(r.RDB$SYSTEM_FLAG, 0) = 0 AND r.RDB$VIEW_BLR IS NULL\nORDER BY 1;\n" },
  { name: "Execute block", sql: "EXECUTE BLOCK RETURNS (N INTEGER)\nAS\nBEGIN\n  N = 1;\n  SUSPEND;\nEND;\n" },
  { name: "Context variables", sql: "SELECT\n  RDB$GET_CONTEXT('SYSTEM', 'ENGINE_VERSION') AS ENGINE,\n  RDB$GET_CONTEXT('SYSTEM', 'CLIENT_ADDRESS') AS CLIENT,\n  CURRENT_USER, CURRENT_ROLE, CURRENT_CONNECTION, CURRENT_TRANSACTION\nFROM RDB$DATABASE;\n" },
];

const DDL_RE = /^\s*(create|alter|drop|recreate|declare|comment|grant|revoke)\b/im;
// [key, label, minimum engine major, short label for the toolbar button]
const ISOLATIONS: Array<[string, string, number, string]> = [
  ["read_committed", N_("Read committed"), 3, N_("Read committed")],
  ["read_consistency", N_("Read committed – read consistency"), 4, N_("Read committed")],
  ["read_committed_no_rec_version", N_("Read committed – no record version"), 3, N_("Read committed")],
  ["snapshot", N_("Snapshot (concurrency)"), 3, N_("Snapshot")],
  ["snapshot_table_stability", N_("Snapshot table stability (consistency)"), 3, N_("Snapshot table stability (consistency)")],
];
const STAT_LABELS: Array<[string, string]> = [
  ["fetches", N_("Page fetches")], ["reads", N_("Page reads")], ["writes", N_("Page writes")], ["marks", N_("Page marks")],
  ["seq_reads", N_("Seq. reads")], ["idx_reads", N_("Index reads")], ["inserts", N_("Inserts")], ["updates", N_("Updates")],
  ["deletes", N_("Deletes")], ["backouts", N_("Backouts")], ["purges", N_("Purges")], ["expunges", N_("Expunges")],
];

// ------------------------------------------------------------- dialogs
function ParamsDialog(props: { names: string[]; onDone: (v: Record<string, unknown> | null) => void }) {
  const remembered = load<Record<string, string | null>>(PARAMS_KEY, {});
  const [vals, setVals] = useState<Record<string, string | null>>(
    Object.fromEntries(props.names.map((n) => [n, n in remembered ? remembered[n] : ""])),
  );
  const submit = () => {
    save(PARAMS_KEY, { ...load(PARAMS_KEY, {}), ...vals });
    props.onDone(vals);
  };
  return (
    <Modal
      title={t("Query parameters")}
      onClose={() => props.onDone(null)}
      footer={<>
        <button className="btn" onClick={() => props.onDone(null)}>{t("Cancel")}</button>
        <button className="btn primary" onClick={submit}>{t("Execute")}</button>
      </>}
    >
      <div className="form" onKeyDown={(e) => e.key === "Enter" && submit()}>
        {props.names.map((n, i) => (
          <div key={n} style={{ display: "contents" }}>
            <label className="l mono">{n.startsWith("$") ? `? #${n.slice(1)}` : `:${n}`}</label>
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <input className="text mono" style={{ flex: 1 }} autoFocus={i === 0} disabled={vals[n] === null}
                value={vals[n] ?? ""} placeholder={vals[n] === null ? "NULL" : ""}
                onChange={(e) => setVals({ ...vals, [n]: e.target.value })} />
              <label className="check"><input type="checkbox" checked={vals[n] === null}
                onChange={(e) => setVals({ ...vals, [n]: e.target.checked ? null : "" })} /> NULL</label>
            </div>
          </div>
        ))}
        <span />
        <span className="muted">{t("Values are sent as text; Firebird converts them to the column type.")}</span>
      </div>
    </Modal>
  );
}

function TxSettings(props: { options: SessionOptions; onApply: (o: Partial<SessionOptions>) => Promise<void>; onClose: () => void }) {
  const [o, setO] = useState(props.options);
  const [err, setErr] = useState<string | null>(null);
  const v4 = o.engine_major >= 4;
  return (
    <div className="popover" onMouseDown={(e) => e.stopPropagation()}>
      <div className="form">
        <label className="l">{t("Isolation")}</label>
        <select className="text" value={o.isolation} onChange={(e) => setO({ ...o, isolation: e.target.value })}>
          {ISOLATIONS.map(([k, label, min]) => <option key={k} value={k} disabled={o.engine_major < min}>{t(label)}</option>)}
        </select>
        <span />
        <label className="check"><input type="checkbox" checked={o.read_only} onChange={(e) => setO({ ...o, read_only: e.target.checked })} /> {t("Read only")}</label>
        <label className="l">{t("Lock resolution")}</label>
        <select className="text" value={o.wait ? "wait" : "nowait"} onChange={(e) => setO({ ...o, wait: e.target.value === "wait" })}>
          <option value="wait">{t("Wait")}</option>
          <option value="nowait">{t("No wait")}</option>
        </select>
        <label className="l">{t("Lock timeout (s)")}</label>
        <input className="text" type="number" min={0} disabled={!o.wait} value={o.lock_timeout ?? ""} placeholder={t("infinite")}
          onChange={(e) => setO({ ...o, lock_timeout: e.target.value ? Number(e.target.value) : null })} />
        <label className="l">{t("Statement timeout")}</label>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <input className="text" type="number" min={0} disabled={!v4} value={o.statement_timeout || ""} placeholder={v4 ? t("none") : "Firebird 4+"}
            onChange={(e) => setO({ ...o, statement_timeout: Number(e.target.value || 0) })} style={{ flex: 1 }} />
          <span className="muted">ms</span>
        </div>
      </div>
      {err && <div className="err" style={{ marginTop: 8, whiteSpace: "pre-wrap" }}>{err}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 }}>
        <button className="btn" onClick={props.onClose}>{t("Close")}</button>
        <button className="btn primary" onClick={async () => {
          try {
            await props.onApply({ isolation: o.isolation, read_only: o.read_only, wait: o.wait, lock_timeout: o.wait ? o.lock_timeout : null, statement_timeout: v4 ? o.statement_timeout : undefined });
            props.onClose();
          } catch (e) { setErr(errMsg(e)); }
        }}>{t("Apply")}</button>
      </div>
    </div>
  );
}

/** Detailed plan with highlighted operators, tables and indices. */
function PlanTree(props: { text: string }) {
  return (
    <pre className="plan-tree">
      {props.text.split("\n").map((line, i) => {
        const parts = line.split(/(->\s*[A-Za-z][A-Za-z ]*?(?=\s"|$|\s\(|,)|Table (?:"[^"]+"\.)?"[^"]+"(?: as "[^"]+")?|Index (?:"[^"]+"\.)?"[^"]+")/g);
        return (
          <div key={i}>
            {parts.map((p, j) =>
              p.startsWith("->") ? <span key={j} className="op">{p}</span>
                : p.startsWith("Table ") ? <span key={j} className="tbl">{p}</span>
                : p.startsWith("Index ") ? <span key={j} className="idx">{p}</span>
                : <span key={j}>{p}</span>,
            )}
          </div>
        );
      })}
    </pre>
  );
}

function StatsTable(props: { stats: Record<string, number> }) {
  const items = STAT_LABELS.filter(([k]) => props.stats[k]);
  if (!items.length) return <span className="muted">{t("no I/O")}</span>;
  return (
    <table className="stats-table"><tbody><tr>
      {items.map(([k, label]) => <td key={k}><span className="muted">{t(label)}</span> {props.stats[k].toLocaleString()}</td>)}
    </tr></tbody></table>
  );
}

// ------------------------------------------------------------ query tool
/** Firebird 6: first schema of the session search path, selectable. */
function SchemaPicker(props: { serverId: string; dbId: string; searchPath?: string | null; disabled?: boolean; onChange: (schema: string) => void }) {
  const [schemas, setSchemas] = useState<string[]>([]);
  useEffect(() => {
    api.schemas(props.serverId, props.dbId).then((r) => setSchemas(r.schemas.map((s) => s.name))).catch(() => setSchemas([]));
  }, [props.serverId, props.dbId]);
  const m = /^\s*(?:"((?:[^"]|"")+)"|([^,\s]+))/.exec(props.searchPath ?? "");
  const current = m ? (m[1]?.replace(/""/g, '"') ?? m[2]) : "";
  return (
    <label title={props.disabled ? t("Commit or roll back the open transaction before changing the schema")
      : t("Search path: {path}", { path: props.searchPath ?? "" })}>{t("Schema")}
      <select className="text" value={current} disabled={props.disabled} onChange={(e) => props.onChange(e.target.value)}>
        {!schemas.includes(current) && <option value={current}>{current}</option>}
        {schemas.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
    </label>
  );
}

export function QueryTool(props: { serverId: string; dbId: string; schema?: string; initialSql?: string; autorun?: boolean; visible: boolean; tabId?: string }) {
  const app = useApp();
  // issue #20: a production database always starts with auto-commit off, and switching it there is not remembered
  const production = app.servers.find((s) => s.id === props.serverId)?.databases.find((d) => d.id === props.dbId)?.tag === "production";
  const [sql, setSql] = useState(props.initialSql ?? "");
  const [session, setSession] = useState<string | null>(null);
  const [options, setOptions] = useState<SessionOptions | null>(null);
  const [result, setResult] = useState<ScriptResult | null>(null);
  const [running, setRunning] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  // off unless the user chose otherwise: an UPDATE waits for Commit, as in isql and FlameRobin (issue #20)
  const [autocommit, setAutocommit] = useState(() => !production && getPrefs().autocommit === true);
  const idleTimeout = useRef(0);
  const idleNotified = useRef(false);
  const [txOpen, setTxOpen] = useState(false);
  // leaving the page with an open transaction asks first (connstate, issue #9)
  const txKey = useRef(props.tabId ?? `qt-${Math.random().toString(36).slice(2)}`).current;
  useEffect(() => { setOpenTransaction(txKey, txOpen); }, [txOpen]);
  useEffect(() => () => setOpenTransaction(txKey, false), []);
  // an open transaction idle longer than FBADMIN_TRANSACTION_IDLE_TIMEOUT is rolled back by the server: say so
  useEffect(() => {
    if (!txOpen || !session || !idleTimeout.current) return;
    const timer = setInterval(() => {
      request<{ transaction_open: boolean; idle_rollback: string | null }>("GET", `/api/query/sessions/${session}/state`)
        .then((st) => {
          if (st.transaction_open || !st.idle_rollback) return;
          setTxOpen(false);
          idleNotified.current = true;
          app.toast(t("The open transaction was rolled back after {n} minutes without activity: nothing was committed",
            { n: Math.max(1, Math.round(idleTimeout.current / 60)) }), "error");
        })
        .catch(() => {});
    }, 30_000);
    return () => clearInterval(timer);
  }, [txOpen, session]);
  const [maxRows, setMaxRows] = useState(1000); // 0: execute and fetch all (issue #5)
  const [execMenu, setExecMenu] = useState(false);
  const [fetchingAll, setFetchingAll] = useState(false);
  const [withPlan, setWithPlan] = useState(false);
  const [withStats, setWithStats] = useState(false);
  const [pane, setPane] = useState<string>("data");
  const [activeResult, setActiveResult] = useState(0);
  const [plan, setPlan] = useState<{ plan: string | null; detailed: string | null; sql?: string } | null>(null);
  const [pinned, setPinned] = useState<{ plan: string | null; detailed: string | null; sql?: string } | null>(null);
  const [planView, setPlanView] = useState<"graph" | "text" | "diff">("graph");
  const [history, setHistory] = useState<HistoryEntry[]>(() => load(HISTORY_KEY, []));
  const [snippets, setSnippets] = useState<Snippet[]>(() => load(SNIPPETS_KEY, DEFAULT_SNIPPETS));
  const [schema, setSchema] = useState<Record<string, string[]>>({});
  const [lazyColumns, setLazyColumns] = useState(false); // very large schema: columns fetched on demand
  useLazyColumns(props.serverId, props.dbId, sql, lazyColumns, schema, setSchema);
  const [extra, setExtra] = useState<ExtraCompletions>({});
  const [editorH, setEditorH] = useState(260);
  const [showTx, setShowTx] = useState(false);
  const [paramReq, setParamReq] = useState<{ names: string[]; resolve: (v: Record<string, unknown> | null) => void } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const resultViews = getResultViews();
  const [resultView, setResultView] = useState("grid");
  const [openedViews, setOpenedViews] = useState<string[]>([]);
  const [elapsed, setElapsed] = useState(0);
  const aiStatus = useAiStatus();
  const [ai, setAi] = useState<{ loading: boolean; task?: string; answer?: string; error?: string } | null>(null);
  const [aiMenu, setAiMenu] = useState(false);
  const view = useRef<EditorView | null>(null);
  const sessionRef = useRef<string | null>(null);

  // one session at a time: a query started while the first session is still opening waits for it
  // (otherwise two sessions open and "load more" can ask the one without the result set)
  const opening = useRef<Promise<string> | null>(null);
  const ensureSession = useCallback(async () => {
    if (sessionRef.current) return sessionRef.current;
    opening.current ??= api.openSession(props.serverId, props.dbId, props.schema).then((r) => {
      sessionRef.current = r.session_id;
      setSession(r.session_id);
      setOptions(r.options);
      idleTimeout.current = r.defaults?.transaction_idle_timeout ?? 0;
      // no choice of the user's yet: the administrator's default (FBADMIN_DEFAULT_AUTOCOMMIT)
      if (!production && getPrefs().autocommit === null && r.defaults) setAutocommit(r.defaults.autocommit);
      return r.session_id;
    }).finally(() => { opening.current = null; });
    return opening.current;
  }, [props.serverId, props.dbId]);

  useEffect(() => {
    api.completion(props.serverId, props.dbId)
      .then((c) => {
        setSchema(c.relations);
        setLazyColumns(!!c.lazy_columns);
        setExtra({ procedures: c.procedures, functions: c.functions, packages: c.packages, params: c.params });
      })
      .catch(() => {});
    ensureSession().catch(() => {});
    if (props.autorun && props.initialSql) run(props.initialSql);
    return () => {
      if (sessionRef.current) api.closeSession(sessionRef.current).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (!running) return;
    const t0 = performance.now();
    const timer = setInterval(() => setElapsed(Math.round((performance.now() - t0) / 100) / 10), 100);
    return () => clearInterval(timer);
  }, [running]);

  const askParams = (names: string[]) =>
    new Promise<Record<string, unknown> | null>((resolve) => setParamReq({ names, resolve }));

  const run = async (text?: string, opts: { fetchAll?: boolean } = {}) => {
    const everything = maxRows === 0 || !!opts.fetchAll; // Rows = all, or Execute + Fetch all (issue #13)
    const v = view.current;
    let q = text ?? (v ? selectionOrAll(v) : sql);
    let base = 0;
    if (v && text === undefined) {
      const sel = v.state.selection.main;
      base = sel.empty ? 0 : sel.from;
    } else if (v && text !== undefined) {
      const sel = v.state.selection.main;
      base = !sel.empty && v.state.sliceDoc(sel.from, sel.to) === text ? sel.from : 0;
    }
    if (!q.trim() || running) return;
    if (v) clearErrors(v);
    let params: Record<string, unknown> | undefined;
    lastParams.current = undefined;
    try {
      const names = (await api.queryParams(q)).params;
      if (names.length) {
        const vals = await askParams(names);
        setParamReq(null);
        if (!vals) return;
        params = vals;
        lastParams.current = vals;
      }
    } catch { /* analysis is best-effort */ }
    // checks before running (e.g. UPDATE / DELETE without WHERE, features/tx-safety)
    for (const check of getBeforeExecute()) {
      let refusal: string | null = null;
      try {
        refusal = await check({ app, serverId: props.serverId, dbId: props.dbId, sessionId: await ensureSession(), sql: q });
      } catch { /* a failed check does not block */ }
      if (refusal) {
        setResult({ results: [], error: { message: refusal, index: 0, line: 0, sql: q }, elapsed_ms: 0, transaction_open: txOpen });
        setPane("messages");
        return;
      }
    }
    setRunning(true);
    setPlan(null);
    setRefused(null);
    const started = performance.now();
    try {
      let sid = await ensureSession();
      const body = { sql: q, autocommit, with_plan: withPlan, with_stats: withStats, max_rows: everything ? FETCH_ALL_PAGE : maxRows, params, auto_ddl: getPrefs().autoDdl };
      let r: ScriptResult;
      try {
        r = await api.runQuery(sid, body);
      } catch (e: any) {
        if (e?.status === 404) {
          sessionRef.current = null; // session expired: reopen once
          sid = await ensureSession();
          r = await api.runQuery(sid, body);
        } else throw e;
      }
      setResult(r);
      setTxOpen(r.transaction_open);
      if (r.idle_rollback && !idleNotified.current) app.toast(t("The previous transaction was rolled back: it was idle too long"), "error");
      idleNotified.current = false;
      if (everything && r.cursor_open && !r.error) {
        const last = r.results.filter((x) => x.kind === "select").slice(-1)[0];
        void fetchAll(last?.rows ?? [], sid);
      }
      const selects = r.results.filter((x) => x.kind === "select");
      setActiveResult(Math.max(0, selects.length - 1));
      setPane(r.error ? "messages" : selects.length ? "data" : "messages");
      if (withPlan) {
        const p = r.results.map((x) => x.plan).filter(Boolean).join("\n\n");
        setPlan({ plan: p || null, detailed: null });
      }
      if (r.error && v) {
        const err = r.error;
        const failed = r.results[err.index];
        const pos = err.position ?? (failed ? { line: failed.line, column: (failed as any).col ?? 1 } : null);
        if (pos) {
          const off = base + lineColToOffset(q, pos.line, pos.column);
          if (off <= v.state.doc.length) showError(v, off, err.message);
        }
      }
      pushHistory({ sql: q, at: Date.now(), ok: !r.error, ms: Math.round(performance.now() - started) });
      setHistory(load(HISTORY_KEY, []));
      if ((!r.error && DDL_RE.test(q) && autocommit) || r.ddl_committed) app.invalidate(keys.db(props.serverId, props.dbId));
    } catch (e) {
      // refused by fbadmin's permissions: the change can still be proposed (change requests)
      // (also DDL on a production database that takes changes only through change requests)
      const code = (e as { code?: string })?.code;
      if ((e as { status?: number })?.status === 403 && (code === "permission_denied" || code === "production_ddl_change_request")) setRefused(q);
      setResult({ results: [], error: { message: errMsg(e), index: 0, line: 0, sql: q }, elapsed_ms: 0, transaction_open: txOpen });
      setPane("messages");
    } finally {
      setRunning(false);
      setCancelling(false);
    }
  };

  const cancel = async () => {
    if (!sessionRef.current) return;
    setCancelling(true);
    try {
      const r = await api.cancel(sessionRef.current);
      if (!r.cancelled) app.toast(t("Nothing to cancel (the statement may be finishing)"), "info");
    } catch (e) {
      app.toast(errMsg(e), "error");
      setCancelling(false);
    }
  };

  /** One page of the open cursor, appended to the last result set. */
  const fetchPage = async (sid: string, rows: number) => {
    const t0 = performance.now();
    const f = await api.fetchMore(sid, rows);
    const ms = performance.now() - t0;
    setResult((r) => {
      if (!r) return r;
      const results = r.results.map((x) => (x.kind === "select" && x === r.results.filter((y) => y.kind === "select").slice(-1)[0]
        ? { ...x, rows: [...(x.rows ?? []), ...f.rows], row_count: (x.row_count ?? 0) + f.rows.length, truncated: f.has_more,
            fetch_ms: (x.fetch_ms ?? 0) + ms } // the Messages tab shows the real count and the fetch time (issue #12)
        : x));
      return { ...r, results, cursor_open: f.has_more, transaction_open: f.transaction_open };
    });
    setTxOpen(f.transaction_open);
    return f;
  };

  /** All rows of a statement, written by the server straight to a download (roadmap 2.7). It runs again in its own
   *  read-only transaction: uncommitted changes of this tab's transaction are not in the file. */
  const lastParams = useRef<Record<string, unknown> | undefined>(undefined);
  const exportOnServer = async (sql: string, format: ServerExportFormat) => {
    try {
      const link = await serverExport(props.serverId, props.dbId, {
        sql, format, name: exportName(sql), params: lastParams.current,
        search_schema: options && options.engine_major >= 6 ? firstSchema(options.search_path) : null,
      });
      app.toast(txOpen
        ? t("Downloading {name}: rows are exported in a separate transaction, without this tab's uncommitted changes", { name: link.file_name })
        : t("Downloading {name}: the rows go straight from the server to the file", { name: link.file_name }), "info");
    } catch (e) {
      app.toast(errMsg(e), "error");
    }
  };

  /** Fetch all: page by page (``FETCH_ALL_PAGE`` rows) until the cursor is exhausted or Stop (issue #5). Returns
   *  every row of the result set, or null when stopped or failed (the rows fetched so far stay). */
  const fetchAllStop = useRef(false);
  const fetchAll = async (have: unknown[][], sid = session): Promise<unknown[][] | null> => {
    if (!sid) return null;
    fetchAllStop.current = false;
    setFetchingAll(true);
    const all = [...have];
    try {
      for (;;) {
        if (fetchAllStop.current) return null;
        const f = await fetchPage(sid, FETCH_ALL_PAGE);
        all.push(...f.rows);
        if (!f.has_more) return all;
      }
    } catch (e) {
      app.toast(errMsg(e), "error");
      setResult((r) => (r ? { ...r, cursor_open: false } : r));
      return null;
    } finally {
      setFetchingAll(false);
    }
  };

  /** Fetch more rows of the open cursor (``rows`` defaults to the Rows setting). Used by the grid and result views. */
  const loadMore = async (rows?: number): Promise<{ fetched: number; hasMore: boolean }> => {
    if (!session || !result) return { fetched: 0, hasMore: false };
    setLoadingMore(true);
    try {
      const f = await fetchPage(session, rows ?? (maxRows || FETCH_ALL_PAGE));
      return { fetched: f.rows.length, hasMore: f.has_more };
    } catch (e) {
      app.toast(errMsg(e), "error");
      setResult((r) => (r ? { ...r, cursor_open: false } : r));
      return { fetched: 0, hasMore: false };
    } finally {
      setLoadingMore(false);
    }
  };

  const explain = async () => {
    const q = view.current ? selectionOrAll(view.current) : sql;
    try {
      const sid = await ensureSession();
      const r = await api.explain(sid, q);
      setResult((x) => (x ? { ...x, cursor_open: false } : x)); // explain closes the open cursor
      setPlan(r.plan || r.detailed ? { ...r, sql: q } : { plan: t("(no plan — the statement does not read tables)"), detailed: null });
      setPane("plan");
    } catch (e) {
      setPlan({ plan: t("Error: {message}", { message: errMsg(e) }), detailed: null });
      setPane("plan");
    }
  };

  const txAction = async (what: "commit" | "rollback") => {
    if (!session) return;
    try {
      await (what === "commit" ? api.commit(session) : api.rollback(session));
      setTxOpen(false);
      setResult((r) => (r ? { ...r, cursor_open: false } : r));
      app.toast(what === "commit" ? t("Transaction committed") : t("Transaction rolled back"));
      if (what === "commit") app.invalidate(keys.db(props.serverId, props.dbId));
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setTxOpen(false); // rolled back while idle: nothing to commit
      app.toast(errMsg(e), "error");
    }
  };

  const runAi = async (task: string) => {
    setAiMenu(false);
    const q = view.current ? selectionOrAll(view.current) : sql;
    const body: Record<string, unknown> = { task, sql: q, server_id: props.serverId, database_id: props.dbId };
    if (task === "convert_sql") {
      const d = window.prompt(t("Convert from which SQL dialect?"), "MySQL");
      if (!d) return;
      body.dialect = d;
    }
    if (task === "ask") {
      const qn = window.prompt(t("Your question about this SQL / database:"));
      if (!qn) return;
      body.question = qn;
    }
    if (task === "explain_error") {
      if (!result?.error) { app.toast(t("No error to explain — run a query first"), "info"); return; }
      body.error = result.error.message;
      body.sql = result.error.sql;
    }
    setPane("assistant");
    setAi({ loading: true, task });
    try {
      setAi({ loading: false, task, answer: await askAi(body) });
    } catch (e) {
      setAi({ loading: false, task, error: errMsg(e) });
    }
  };

  const format = () => {
    if (!view.current) return;
    try {
      formatEditor(view.current);
    } catch (e) {
      app.toast(t("Cannot format: {message}", { message: errMsg(e) }), "error");
    }
  };

  const insertText = (text: string) => {
    const v = view.current;
    if (!v) return setSql(sql + text);
    const sel = v.state.selection.main;
    const line = v.state.doc.lineAt(sel.from);
    const prefix = sel.from > line.from && line.text.trim() ? "\n" : "";
    v.dispatch({ changes: { from: sel.from, to: sel.to, insert: prefix + text }, selection: { anchor: sel.from + prefix.length + text.length } });
    v.focus();
  };

  const saveSnippet = () => {
    const text = view.current ? selectionOrAll(view.current) : sql;
    if (!text.trim()) return;
    const name = window.prompt(t("Snippet name"), text.trim().split("\n")[0].slice(0, 60));
    if (!name) return;
    const next = [{ name, sql: text }, ...snippets.filter((s) => s.name !== name)];
    setSnippets(next);
    save(SNIPPETS_KEY, next);
    setPane("snippets");
  };

  const openFile = () => {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".sql,.txt";
    inp.onchange = async () => {
      const f = inp.files?.[0];
      if (f) setSql(await f.text());
    };
    inp.click();
  };

  const startDrag = (e: React.MouseEvent) => {
    const y0 = e.clientY, h0 = editorH;
    const move = (ev: MouseEvent) => setEditorH(Math.max(80, h0 + ev.clientY - y0));
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const selects = result?.results.filter((r) => r.kind === "select") ?? [];
  const current: StatementResult | undefined = selects[activeResult];
  const isLastSelect = current && current === selects[selects.length - 1];
  const txShort = options ? ISOLATIONS.find(([k]) => k === options.isolation)?.[3] : undefined;
  const txLabel = txShort ? t(txShort) : "";
  // for toolbar buttons contributed by features (registerQueryToolAction)
  const toolCtx: QueryToolContext = {
    serverId: props.serverId, dbId: props.dbId, setSql,
    selectionOrAll: () => (view.current ? selectionOrAll(view.current) : sql),
    getSql: () => view.current?.state.doc.toString() ?? sql,
    refused,
  };

  return (
    <div className="qt" style={{ display: props.visible ? "flex" : "none" }}>
      <div className="toolbar">
        {running ? (
          <button className="btn stop" disabled={cancelling} onClick={cancel} title={t("Cancel the running statement")}>
            <IconSpinner className="spin" /> {cancelling ? t("Cancelling…") : t("Cancel ({seconds} s)", { seconds: elapsed.toFixed(1) })}
          </button>
        ) : (
          <div className="split" style={{ position: "relative" }}>
            <button className="btn primary" onClick={() => run()} title={t("Execute (F5 / Ctrl+Enter). Runs the selection if any.")}>
              <IconPlay /> {t("Execute")}
            </button>
            <button className="btn primary" aria-label={t("More ways to execute")} aria-haspopup="menu" aria-expanded={execMenu}
              onClick={() => setExecMenu(!execMenu)}>▾</button>
            {execMenu && (
              <div className="ctx" role="menu" style={{ position: "absolute", left: 0, top: "100%", minWidth: 260, zIndex: 20 }}
                onMouseLeave={() => setExecMenu(false)}>
                <button role="menuitem" onClick={() => { setExecMenu(false); void run(undefined, { fetchAll: true }); }}
                  title={t("Execute, then fetch every row of the result (whatever the Rows setting)")}>
                  {t("Execute + Fetch all")} <span className="muted">Shift+F5 / Shift+Ctrl+Enter</span>
                </button>
              </div>
            )}
          </div>
        )}
        <button className="btn" onClick={explain} title={t("Show the execution plan without running")}><IconPlan /> {t("Explain")}</button>
        {options && options.engine_major >= 5 && (
          <button className="btn" title={t("Run the statement under the Firebird 5 PSQL profiler (in a separate attachment) and show the report")}
            onClick={() => {
              const q = view.current ? selectionOrAll(view.current) : sql;
              if (!q.trim()) return;
              const db = app.servers.find((s) => s.id === props.serverId)?.databases.find((d) => d.id === props.dbId);
              app.openTab({ kind: "profiler", title: `${db?.name ?? "db"} · profile`, serverId: props.serverId, dbId: props.dbId, props: { sql: q, autorun: true } });
            }}>{t("Profile")}</button>
        )}
        <span className="sep" />
        <button className={"btn" + (autocommit ? " on" : "")} onClick={() => { setAutocommit(!autocommit); if (!production) setPrefs({ autocommit: !autocommit }); }} title={production ? t("Production database: Query Tool tabs start with auto-commit off") : t("Commit after every statement")}>
          {autocommit ? t("Auto-commit on") : t("Auto-commit off")}
        </button>
        <button className="btn" disabled={!txOpen} onClick={() => txAction("commit")}>{t("Commit")}</button>
        <button className="btn" disabled={!txOpen} onClick={() => txAction("rollback")}>{t("Rollback")}</button>
        <div style={{ position: "relative" }}>
          <button className={"btn" + (showTx ? " on" : "")} disabled={!options} onClick={() => setShowTx(!showTx)} title={t("Transaction isolation, read-only, lock and statement timeouts")}>
            {txLabel}{options?.read_only ? " · RO" : ""}{options?.statement_timeout ? ` · ${options.statement_timeout} ms` : ""} ▾
          </button>
          {showTx && options && session && (
            <TxSettings options={options} onClose={() => setShowTx(false)} onApply={async (o) => setOptions(await api.setOptions(session, o))} />
          )}
        </div>
        {options && options.engine_major >= 6 && session && (
          <SchemaPicker serverId={props.serverId} dbId={props.dbId} searchPath={options.search_path} disabled={txOpen}
            onChange={async (schema) => {
              try {
                setOptions(await api.setOptions(session, { search_schema: schema }));
                setActiveSchema(props.serverId, props.dbId, schema); // completions follow the session
              } catch (e) { app.toast(errMsg(e), "error"); }
            }} />
        )}
        <span className="sep" />
        <label>{t("Rows")}
          <select className="text" value={maxRows} onChange={(e) => setMaxRows(Number(e.target.value))}>
            {[100, 1000, 10000, 100000].map((n) => <option key={n} value={n}>{n.toLocaleString()}</option>)}
            <option value={0}>{t("all")}</option>
          </select>
        </label>
        <label className="check" title={t("Fetch the PLAN of every executed statement")}><input type="checkbox" checked={withPlan} onChange={(e) => setWithPlan(e.target.checked)} /> {t("Plans")}</label>
        <label className="check" title={t("Measure page and record I/O of every statement (from MON$ tables)")}><input type="checkbox" checked={withStats} onChange={(e) => setWithStats(e.target.checked)} /> {t("Stats")}</label>
        <span className="grow" />
        {aiStatus?.enabled && (
          <div style={{ position: "relative" }}>
            <button className={"btn small" + (aiMenu ? " on" : "")} onClick={() => setAiMenu(!aiMenu)} title={t("AI assistant ({provider})", { provider: aiStatus.provider ?? "" })}>✦ {t("Assistant")} ▾</button>
            {aiMenu && (
              <div className="ctx" style={{ position: "absolute", right: 0, top: "100%" }} onMouseLeave={() => setAiMenu(false)}>
                {AI_TASKS.map(([k, label]) => <button key={k} onClick={() => runAi(k)}>{t(label)}</button>)}
              </div>
            )}
          </div>
        )}
        <button className="btn small" title={t("Format SQL (Shift+Alt+F)")} onClick={format}>{t("Format")}</button>
        <button className="btn icon" title={t("Save selection as snippet")} onClick={saveSnippet}><IconPlus /></button>
        {getQueryToolActions().map((a) => <span key={a.id}>{a.render(toolCtx)}</span>)}
        <button className="btn icon" title={t("Open .sql file")} onClick={openFile}><IconUpload /></button>
        <button className="btn icon" title={t("Save as .sql file")} onClick={() => download("query.sql", sql, "text/sql")}><IconDownload /></button>
      </div>
      <div className="qt-editor" style={{ height: editorH }}>
        <SqlEditor
          value={sql}
          onChange={setSql}
          onExecute={(text) => run(text)}
          onExecuteFetchAll={(text) => run(text, { fetchAll: true })}
          onExplain={() => explain()}
          onMacro={(key) => {
            const m = getPrefs().macros.find((x) => x.key === key);
            const v = view.current;
            if (!m || !v) return;
            const sel = v.state.selection.main;
            const selected = sel.empty ? "" : v.state.sliceDoc(sel.from, sel.to);
            run(m.sql.split("$SELECTION$").join(selected));
          }}
          schema={schema}
          extra={extra}
          onFormatError={(m) => app.toast(t("Cannot format: {message}", { message: m }), "error")}
          placeholder={t("-- Write SQL here. F5 / Ctrl+Enter runs the selection or the script. :name and ? prompt for values. Ctrl+/ comments, Shift+Alt+F formats.")}
          editorRef={(v) => (view.current = v)}
        />
      </div>
      <div className="splitter-h" onMouseDown={startDrag} />
      <div className="qt-results">
        <div className="subtabs">
          <button className={pane === "data" ? "active" : ""} onClick={() => setPane("data")}>{t("Data output")}{selects.length > 1 ? ` (${selects.length})` : ""}</button>
          <button className={pane === "messages" ? "active" : ""} onClick={() => setPane("messages")}>
            {t("Messages")} {result?.error && <span className="err">●</span>}
          </button>
          <button className={pane === "plan" ? "active" : ""} onClick={() => setPane("plan")}>{t("Plan")}</button>
          <button className={pane === "history" ? "active" : ""} onClick={() => setPane("history")}>{t("History")}</button>
          <button className={pane === "snippets" ? "active" : ""} onClick={() => setPane("snippets")}>{t("Snippets")}</button>
          {aiStatus?.enabled && <button className={pane === "assistant" ? "active" : ""} onClick={() => setPane("assistant")}>{t("Assistant")}</button>}
        </div>
        <div className="qt-out">
          {pane === "data" && (
            current ? (
              <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
                {(selects.length > 1 || resultViews.length > 0) && (
                  <div className="toolbar">
                    {resultViews.length > 0 && (
                      <div className="seg" role="group" aria-label={t("Result view")}>
                        <button className={resultView === "grid" ? "on" : ""} aria-pressed={resultView === "grid"} onClick={() => setResultView("grid")}>{t("Grid")}</button>
                        {resultViews.map((rv) => (
                          <button key={rv.id} className={resultView === rv.id ? "on" : ""} aria-pressed={resultView === rv.id}
                            onClick={() => { setResultView(rv.id); setOpenedViews((o) => (o.includes(rv.id) ? o : [...o, rv.id])); }}>
                            {rv.icon} {t(rv.title)}
                          </button>
                        ))}
                      </div>
                    )}
                    {selects.length > 1 && selects.map((s, i) => (
                      <button key={i} className={"btn small" + (i === activeResult ? " on" : "")} onClick={() => setActiveResult(i)}>
                        {t("Result {n}", { n: i + 1 })} <span className="muted">{t("(line {line})", { line: s.line })}</span>
                      </button>
                    ))}
                  </div>
                )}
                <div style={{ flex: 1, minHeight: 0, display: resultView === "grid" ? undefined : "none" }}>
                  <ResultGrid key={`${result?.elapsed_ms}-${activeResult}`} columns={current.columns!} rows={current.rows!}
                    hasMore={!!(isLastSelect && result?.cursor_open)} loadingMore={loadingMore} onLoadMore={() => loadMore()}
                    onFetchAll={isLastSelect ? () => fetchAll(current.rows ?? []) : undefined} fetchingAll={fetchingAll}
                    onStopFetchAll={() => { fetchAllStop.current = true; }}
                    onServerExport={current.sql ? (f) => void exportOnServer(current.sql!, f) : undefined} />
                </div>
                {resultViews.filter((rv) => openedViews.includes(rv.id)).map((rv) => (
                  <div key={`${rv.id}-${result?.elapsed_ms}-${activeResult}`} style={{ flex: 1, minHeight: 0, display: resultView === rv.id ? undefined : "none" }}>
                    {rv.render({
                      columns: current.columns!, rows: current.rows!, hasMore: !!(isLastSelect && result?.cursor_open), loadingMore,
                      loadMore: (n) => (isLastSelect ? loadMore(n) : Promise.resolve({ fetched: 0, hasMore: false })),
                      serverId: props.serverId, dbId: props.dbId, sql: current.sql,
                    })}
                  </div>
                ))}
              </div>
            ) : (
              <div className="empty-state">{result ? t("The script returned no result set.") : t("Run a query to see results.")}</div>
            )
          )}
          {pane === "messages" && (
            <div className="messages">
              {!result && <span className="muted">{t("No messages.")}</span>}
              {result?.results.map((r) => (
                <div key={r.index} className="stmt">
                  <div className="muted">{t("-- line {line} · {ms} ms", { line: r.line, ms: r.elapsed_ms })}</div>
                  <div>{r.sql.length > 300 ? r.sql.slice(0, 300) + "…" : r.sql}</div>
                  <div className={r.kind === "error" ? "err" : "ok"}>
                    {r.kind === "error" ? t("ERROR:") + " " : ""}
                    {r.kind === "select"
                      ? t("{count} row(s) fetched", { count: (r.row_count ?? r.rows?.length ?? 0).toLocaleString() })
                        + (r.truncated ? " — " + t("more available") : "")
                      : r.message}
                  </div>
                  {!!r.fetch_ms && <div className="muted">{t("Fetched later: {ms} ms", { ms: r.fetch_ms.toFixed(2) })}</div>}
                  {r.stats && <StatsTable stats={r.stats} />}
                </div>
              ))}
              {result?.error && result.results.length === 0 && <div className="err">{result.error.message}</div>}
              {result && <div className="muted" style={{ paddingTop: 8 }}>{t("Total: {ms} ms", {
                ms: (result.elapsed_ms + result.results.reduce((n, x) => n + (x.fetch_ms ?? 0), 0)).toFixed(2),
              })}</div>}
            </div>
          )}
          {pane === "plan" && (
            plan ? (
              <div>
                <div className="toolbar">
                  <div className="seg">
                    <button className={planView === "graph" ? "on" : ""} onClick={() => setPlanView("graph")} disabled={!plan.detailed}>{t("Diagram")}</button>
                    <button className={planView === "text" ? "on" : ""} onClick={() => setPlanView("text")}>{t("Text")}</button>
                    <button className={planView === "diff" ? "on" : ""} onClick={() => setPlanView("diff")} disabled={!pinned}>{t("Compare with pinned")}</button>
                  </div>
                  <span className="grow" />
                  <button className="btn small" onClick={() => { setPinned(plan); app.toast(t("Plan pinned — change the query, Explain again and compare"), "info"); }}>{t("Pin plan")}</button>
                  {pinned && <button className="btn small" onClick={() => { setPinned(null); setPlanView("graph"); }}>{t("Unpin")}</button>}
                </div>
                {planView === "diff" && pinned ? (
                  <PlanDiff left={pinned.detailed ?? pinned.plan ?? ""} right={plan.detailed ?? plan.plan ?? ""}
                    leftTitle={t("Pinned: {sql}", { sql: (pinned.sql ?? "").slice(0, 80) })} rightTitle={t("Current: {sql}", { sql: (plan.sql ?? "").slice(0, 80) })} />
                ) : planView === "graph" && plan.detailed ? (
                  <>{plan.plan && <pre className="plan mono">{plan.plan}</pre>}<PlanGraph text={plan.detailed} /></>
                ) : (
                  <>
                    {plan.plan && <><h3 style={{ margin: "12px 12px 0" }}>{t("Plan")}</h3><pre className="plan mono">{plan.plan}</pre></>}
                    {plan.detailed && <><h3 style={{ margin: "12px 12px 0" }}>{t("Detailed plan")}</h3><PlanTree text={plan.detailed} /></>}
                  </>
                )}
              </div>
            ) : <div className="empty-state">{t("Click Explain, or enable Plans and execute.")}</div>
          )}
          {pane === "history" && (
            <div>
              {history.length === 0 && <div className="pad muted">{t("No history yet.")}</div>}
              {history.length > 0 && (
                <div className="toolbar"><span className="grow" /><button className="btn small" onClick={() => { save(HISTORY_KEY, []); setHistory([]); }}>{t("Clear history")}</button></div>
              )}
              {history.map((h, i) => (
                <div key={i} className="history-item" title={t("Click to load into the editor")} onClick={() => setSql(h.sql)}>
                  <span className={h.ok ? "ok" : "err"}>{h.ok ? "✓" : "✗"}</span>{" "}
                  <span className="muted">{new Date(h.at).toLocaleString()} · {h.ms} ms</span>
                  <pre className="mono">{h.sql}</pre>
                </div>
              ))}
            </div>
          )}
          {pane === "assistant" && <AssistantPane state={ai} status={aiStatus} onInsert={insertText} />}
          {pane === "snippets" && (
            <div>
              <div className="toolbar">
                <span className="muted">{t("Click to insert at the cursor. Use + in the toolbar to save the selection.")}</span>
                <span className="grow" />
                <button className="btn small" onClick={() => download("fbadmin-snippets.json", JSON.stringify(snippets, null, 2), "application/json")}>{t("Export")}</button>
              </div>
              {snippets.map((s, i) => (
                <div key={i} className="snippet">
                  <div style={{ flex: 1, cursor: "pointer", minWidth: 0 }} onClick={() => insertText(s.sql)}>
                    <b>{s.name}</b>
                    <pre className="mono">{s.sql}</pre>
                  </div>
                  <button className="btn icon small" title={t("Delete snippet")} onClick={() => {
                    const next = snippets.filter((_, j) => j !== i);
                    setSnippets(next);
                    save(SNIPPETS_KEY, next);
                  }}><IconTrash size={13} /></button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
      <div className="status">
        <span>{session ? t("Connected · attachment {id}", { id: options?.attachment_id ?? "?" }) : t("Not connected")}</span>
        {txOpen && <span className="tx">{t("Transaction open — commit or rollback")}</span>}
        {result?.cursor_open && <span>{t("Result set open")}</span>}
        {result && <span>{t("{count} statement(s) · {ms} ms", { count: result.results.length, ms: result.elapsed_ms })}</span>}
        {current && <span>{t("{count} rows", { count: `${current.row_count?.toLocaleString() ?? ""}${current.truncated ? "+" : ""}` })}</span>}
        {result?.error && <span className="err" style={{ cursor: "pointer" }} onClick={() => setPane("messages")}><IconX size={11} /> {t("error at line {line}", { line: result.error.position?.line ?? result.error.line })}</span>}
      </div>
      {paramReq && <ParamsDialog names={paramReq.names} onDone={(v) => { setParamReq(null); paramReq.resolve(v); }} />}
    </div>
  );
}
