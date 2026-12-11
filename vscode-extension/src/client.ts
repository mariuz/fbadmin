/**
 * REST client for an fbadmin server (no VS Code dependency, so it is unit-tested with node --test).
 *
 * Desktop mode (fbadmin on this computer) needs no credentials: the API refuses only cross-site
 * browser requests. Server mode needs an API token (Settings → API tokens in fbadmin), sent as
 * `Authorization: Bearer`; with a token, fbadmin ignores cookies, so no CSRF token is involved.
 */

export interface DatabaseInfo { id: string; name: string; path: string; tag?: string | null; ddl_via_changes?: boolean }
export interface ServerInfo {
  id: string; name: string; host: string; port: number; user: string; group?: string | null;
  read_only?: boolean; databases: DatabaseInfo[];
}
export interface ColumnInfo { name: string; type: string }
export interface StatementResult {
  index: number; line: number; sql: string; kind: "select" | "command" | "ignored" | "error";
  columns?: ColumnInfo[]; rows?: unknown[][]; row_count?: number; truncated?: boolean; message?: string;
  elapsed_ms: number;
}
export interface ScriptResult {
  results: StatementResult[];
  error: { message: string; index: number; line: number; sql: string; position?: { line: number; column: number } | null } | null;
  elapsed_ms: number;
  transaction_open: boolean;
}
export interface ObjectDetail { type: string; name: string; ddl: string; properties?: Record<string, unknown> }

/** Object folders shown under a database, in the web UI's order (Firebird 6 folders appear only when used). */
export const OBJECT_TYPES: Array<{ type: string; label: string }> = [
  { type: "tables", label: "Tables" }, { type: "views", label: "Views" }, { type: "procedures", label: "Procedures" },
  { type: "functions", label: "Functions" }, { type: "packages", label: "Packages" }, { type: "triggers", label: "Triggers" },
  { type: "sequences", label: "Sequences" }, { type: "domains", label: "Domains" }, { type: "exceptions", label: "Exceptions" },
  { type: "indices", label: "Indices" }, { type: "roles", label: "Roles" },
  { type: "local_temporary_tables", label: "Local Temporary Tables" }, { type: "tablespaces", label: "Tablespaces" },
];

export class FbadminError extends Error {
  status: number;
  code?: string;
  /** the whole error body (e.g. the statements of a "production_confirm" refusal) */
  data?: Record<string, any>;
  constructor(message: string, status: number, code?: string, data?: Record<string, any>) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** A database tagged production refused a change until it is confirmed (fbadmin's production guard). */
export interface ProductionConfirm { database_id: string; database: string; ddl: number; dml: number; statements: string[] }

export function productionConfirm(e: unknown): ProductionConfirm | null {
  return e instanceof FbadminError && e.status === 409 && e.code === "production_confirm" && e.data?.database_id
    ? (e.data as ProductionConfirm) : null;
}

type Fetch = typeof fetch;

export class FbadminClient {
  readonly base: string;
  private token: string | undefined;
  private fetchImpl: Fetch;

  constructor(url: string, token?: string, fetchImpl?: Fetch) {
    const u = (url || "").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(u)) throw new FbadminError(`The fbadmin URL must start with http:// or https:// (got "${url}")`, 0);
    this.base = u;
    this.token = token || undefined;
    this.fetchImpl = fetchImpl ?? fetch;
  }

  async request<T>(method: string, path: string, body?: unknown, timeoutMs = 120_000, extra?: Record<string, string>): Promise<T> {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    let res: Response;
    try {
      res = await this.fetchImpl(this.base + path, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal,
      });
    } catch (e) {
      const why = (e as Error)?.name === "AbortError" ? "timed out" : String((e as Error)?.message ?? e);
      throw new FbadminError(`Cannot reach fbadmin at ${this.base}: ${why}`, 0);
    } finally {
      clearTimeout(timer);
    }
    if (res.status === 204) return undefined as T;
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    if (!res.ok) {
      let msg = typeof data?.detail === "string" ? data.detail
        : Array.isArray(data?.detail) ? data.detail.map((d: any) => d?.msg).filter(Boolean).join("; ")
        : text.slice(0, 200) || res.statusText;
      if (res.status === 401) msg += this.token ? " (check the API token)" : " (this fbadmin runs in server mode: set an API token with \"fbadmin: Set API token\")";
      throw new FbadminError(msg, res.status, data?.code, data && typeof data === "object" ? data : undefined);
    }
    if (data === null && text) throw new FbadminError(`Unexpected answer from ${this.base}${path}: is this an fbadmin server?`, res.status);
    return data as T;
  }

  version() { return this.request<{ version: string }>("GET", "/api/version"); }
  servers() { return this.request<ServerInfo[]>("GET", "/api/servers"); }

  private db(sid: string, dbid: string) {
    return `/api/servers/${encodeURIComponent(sid)}/databases/${encodeURIComponent(dbid)}`;
  }
  info(sid: string, dbid: string) {
    return this.request<{ info: Record<string, unknown>; counts: Record<string, number> }>("GET", this.db(sid, dbid) + "/info");
  }
  objects(sid: string, dbid: string, otype: string) {
    return this.request<Array<{ name: string; [k: string]: unknown }>>("GET", this.db(sid, dbid) + `/objects/${encodeURIComponent(otype)}`);
  }
  /** ``schema``: the Firebird 6 SQL schema of the object (sent as X-Fbadmin-Schema, as the web UI does). */
  object(sid: string, dbid: string, otype: string, name: string, schema?: string | null) {
    return this.request<ObjectDetail>("GET", this.db(sid, dbid) + `/objects/${encodeURIComponent(otype)}/${encodeURIComponent(name)}`,
      undefined, 120_000, schema ? { "X-Fbadmin-Schema": schema } : undefined);
  }

  async openSession(sid: string, dbid: string): Promise<string> {
    return (await this.request<{ session_id: string }>("POST", "/api/query/sessions", { server_id: sid, database_id: dbid })).session_id;
  }
  /** ``confirmProduction``: the database id, to run changes on a database tagged production (after asking). */
  execute(session: string, sql: string, opts: { autocommit: boolean; maxRows: number; confirmProduction?: string }) {
    return this.request<ScriptResult>("POST", `/api/query/sessions/${encodeURIComponent(session)}/execute`,
      { sql, autocommit: opts.autocommit, max_rows: opts.maxRows, keep_cursor: false }, 3_600_000,
      opts.confirmProduction ? { "X-Fbadmin-Confirm-Production": opts.confirmProduction } : undefined);
  }
  commit(session: string) { return this.request<unknown>("POST", `/api/query/sessions/${encodeURIComponent(session)}/commit`); }
  rollback(session: string) { return this.request<unknown>("POST", `/api/query/sessions/${encodeURIComponent(session)}/rollback`); }
  cancel(session: string) { return this.request<unknown>("POST", `/api/query/sessions/${encodeURIComponent(session)}/cancel`); }
  async closeSession(session: string): Promise<void> {
    try { await this.request<void>("DELETE", `/api/query/sessions/${encodeURIComponent(session)}`); } catch { /* already gone */ }
  }
}

/** Where an error reported for the submitted SQL is in the document: 0-based line and character. */
export function errorLocation(err: NonNullable<ScriptResult["error"]>, startLine: number, startChar: number): { line: number; character: number } {
  const pos = err.position;
  const rel = pos ?? { line: err.line || 1, column: 1 };
  const line = startLine + Math.max(1, rel.line) - 1;
  const character = (rel.line <= 1 ? startChar : 0) + Math.max(1, rel.column) - 1;
  return { line, character };
}
