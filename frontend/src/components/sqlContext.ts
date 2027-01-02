/**
 * Context-aware completion for the SQL editor (milestone 2.7, "smarter autocompletion").
 *
 * - Columns of CTEs (`WITH x AS (SELECT ...)`) and derived tables (`FROM (SELECT ...) d`) are read from their
 *   select lists, so `x.` and `d.` complete like tables. Selectable procedures in FROM (`FROM p(1) r`) offer
 *   their output parameters as columns.
 * - Procedure and function parameters: completing a routine inserts its argument list with placeholders,
 *   and inside the argument list a signature shows the current parameter.
 * - Keywords that fit the clause: after `FROM t` come WHERE, JOIN, ORDER BY...; after `WHERE a` come AND,
 *   OR, IS NULL, LIKE...; in an expression come the columns of the tables in scope. Where the statement is not
 *   understood (DDL, most PSQL), everything is offered as before.
 *
 * Pure functions on text: frontend/tests/sqlcontext.test.ts covers them.
 */
import { RESERVED, aliases, catalogName, sqlName, wordAt, type NameOption } from "./sqlComplete.ts";

export interface Param { name: string; type: string }
export interface Routines {
  procedures?: Record<string, { inputs: Param[]; outputs: Param[] }>;
  functions?: Record<string, { inputs: Param[]; returns?: string | null }>;
}
export interface CompletionData {
  schema: Record<string, string[]>;
  procedures?: string[];
  functions?: string[];
  packages?: Record<string, string[]>;
  params?: Routines;
}
export interface SmartOption extends NameOption {
  boost?: number;
  /** a CodeMirror snippet template: `F(${A}, ${B})` */
  snippet?: string;
}
export interface CompletionPlan {
  from: number;
  quoted: boolean;
  options: SmartOption[];
  /** what the cursor is on: relation, expression, keyword, start, fallback... */
  context: string;
  /** the statement is not understood: offer every keyword too */
  keywordsFallback: boolean;
  /** a comma separated list of columns fits here (issue #33): what the 2nd and later ones start with (`a.` or "") */
  multi?: string;
}

/** Several columns as one list; the alias typed before the first one is repeated: `ID, a.NAME`. */
export const joinColumns = (names: string[], prefix: string) => names.join(`, ${prefix}`);

// ------------------------------------------------------------------ text and tokens

const LITERAL = /"(?:[^"]|"")*"?|--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:[^']|'')*(?:'|$)/g;

/** Comments become spaces and string literals zeros (a value), with every offset kept. */
export function blank(text: string): string {
  return text.replace(LITERAL, (m) => m[0] === '"' ? m : m[0] === "'" ? "0".repeat(m.length) : m.replace(/[^\n]/g, " "));
}

/** Whether ``pos`` is inside a string literal or a comment (no completion there). */
export function inLiteral(text: string, pos: number): boolean {
  for (const m of text.matchAll(LITERAL)) {
    const s = m.index ?? 0;
    const e = s + m[0].length;
    if (s >= pos) break;
    if (m[0][0] === '"') continue;
    const closed = m[0][0] === "'" ? m[0].length > 1 && m[0].endsWith("'") : m[0].startsWith("/*") ? m[0].endsWith("*/") && m[0].length > 3 : false;
    if (pos < e || (pos === e && !closed)) return true;
  }
  return false;
}

interface Tok { s: string; up: string; kind: "id" | "qid" | "num" | "var" | "op" | "(" | ")" | "," | "." | ";"; from: number; to: number }

const TOKEN = /"(?:[^"]|"")*"?|[A-Za-z_][A-Za-z0-9_$]*|\d+(?:\.\d*)?|:[A-Za-z_][A-Za-z0-9_$]*|[(),.;]|[^\sA-Za-z0-9_"(),.;:]+|:/g;

function tokens(b: string): Tok[] {
  const out: Tok[] = [];
  for (const m of b.matchAll(TOKEN)) {
    const s = m[0];
    const from = m.index ?? 0;
    const c = s[0];
    const kind: Tok["kind"] = c === '"' ? "qid" : /[A-Za-z_]/.test(c) ? "id" : /\d/.test(c) ? "num"
      : c === ":" && s.length > 1 ? "var" : "(),.;".includes(s) ? (s as Tok["kind"]) : "op";
    out.push({ s, up: kind === "id" ? s.toUpperCase() : kind === "qid" ? catalogName(s) : s, kind, from, to: from + s.length });
  }
  return out;
}

const isTerminator = (t: Tok) => t.kind === ";" || (t.kind === "op" && t.s === "^") || (t.kind === "id" && t.up === "BEGIN");

/** Token range [start, end) of the statement around ``pos``: between `;` (or `^`, or a PSQL BEGIN). */
function statementRange(toks: Tok[], pos: number): [number, number] {
  let start = 0;
  let end = toks.length;
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].to <= pos && isTerminator(toks[i])) start = i + 1;
    else if (toks[i].from >= pos && (toks[i].kind === ";" || (toks[i].kind === "op" && toks[i].s === "^"))) { end = i; break; }
  }
  return [start, end];
}

function matchParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

/** The text with everything inside nested parentheses blanked (the parentheses stay). */
export function topLevel(b: string): string {
  let depth = 0;
  let out = "";
  for (const ch of b) {
    if (ch === "(") { out += depth === 0 ? "(" : " "; depth++; continue; }
    if (ch === ")") { depth = Math.max(depth - 1, 0); out += depth === 0 ? ")" : " "; continue; }
    out += depth > 0 && ch !== "\n" ? " " : ch;
  }
  return out;
}

// ------------------------------------------------------------------ select lists, CTEs, derived tables

const IDENT = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const NAME_END = new Set(["END", "NULL", "TRUE", "FALSE", "UNKNOWN"]);

function splitTop(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The output column names of a query body (blanked text): its first select list; `*` and `x.*` expand. */
export function selectColumns(body: string, lookup: (table: string) => string[] | undefined): string[] {
  const top = topLevel(body);
  const sel = /\bSELECT\b/i.exec(top);
  if (!sel) return [];
  const rest = top.slice(sel.index + sel[0].length);
  const fromM = /\bFROM\b/i.exec(rest);
  let list = body.slice(sel.index + sel[0].length, sel.index + sel[0].length + (fromM ? fromM.index : rest.length));
  list = list.replace(/^\s*(?:(?:FIRST|SKIP)\s+(?:\d+|\([^)]*\)|:\w+)\s*|DISTINCT\s+|ALL\s+)*/i, "");
  const scope = aliases(top);
  const out: string[] = [];
  for (const item of splitTop(list)) {
    if (item === "*") {
      for (const t of new Set(Object.values(scope))) out.push(...(lookup(t) ?? []));
      continue;
    }
    const star = new RegExp(`^(${IDENT})\\s*\\.\\s*\\*$`).exec(item);
    if (star) {
      const q = catalogName(star[1]);
      out.push(...(lookup(scope[q] ?? q) ?? []));
      continue;
    }
    const plain = new RegExp(`^(?:${IDENT}\\s*\\.\\s*)?(${IDENT})$`).exec(item);
    if (plain) { out.push(catalogName(plain[1])); continue; }
    const named = new RegExp(`^([\\s\\S]*?\\S)\\s+(?:AS\\s+)?(${IDENT})$`, "i").exec(item);
    if (named) {
      const before = named[1];
      const last = /([A-Za-z_][A-Za-z0-9_$]*)$/.exec(before)?.[1]?.toUpperCase();
      const alias = named[2];
      const keywordAlias = !alias.startsWith('"') && RESERVED.has(alias.toUpperCase());
      const operatorBefore = /[-+*/|=<>,.(]$/.test(before) || (last !== undefined && RESERVED.has(last) && !NAME_END.has(last) && !/\)$/.test(before));
      if (!keywordAlias && !operatorBefore) out.push(catalogName(alias));
    }
  }
  return out;
}

/**
 * Columns of the CTEs and derived tables in a statement (blanked text): name (catalog form) -> columns.
 * ``base`` resolves tables, views and selectable procedures.
 */
export function derivedTables(b: string, base: (t: string) => string[] | undefined, ctes?: Set<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const lookup = (t: string) => out[t] ?? base(t);
  const colList = (s: string | undefined) => s ? splitTop(s).map(catalogName) : null;
  // WITH [RECURSIVE] a [(cols)] AS (...), b AS (...)
  const withRe = /\bWITH\s+(?:RECURSIVE\s+)?/gi;
  for (const m of b.matchAll(withRe)) {
    let pos = (m.index ?? 0) + m[0].length;
    for (;;) {
      const head = new RegExp(`(${IDENT})\\s*(?:\\(([^()]*)\\)\\s*)?AS\\s*\\(`, "iy");
      head.lastIndex = pos;
      const h = head.exec(b);
      if (!h) break;
      const open = head.lastIndex - 1;
      const close = matchParen(b, open);
      const name = catalogName(h[1]);
      ctes?.add(name);
      out[name] = colList(h[2]) ?? []; // a recursive CTE refers to itself: the anchor select names the columns
      out[name] = colList(h[2]) ?? selectColumns(b.slice(open + 1, close < 0 ? b.length : close), lookup);
      if (close < 0) break;
      const comma = /\s*,\s*/y;
      comma.lastIndex = close + 1;
      if (!comma.exec(b)) break;
      pos = comma.lastIndex;
    }
  }
  // (SELECT ...) [AS] d [(cols)] after FROM, JOIN, LATERAL or a comma
  for (let i = b.indexOf("("); i >= 0; i = b.indexOf("(", i + 1)) {
    if (!/^\(\s*(?:SELECT|WITH)\b/i.test(b.slice(i, i + 20))) continue;
    if (!/(?:\bFROM|\bJOIN|\bLATERAL|,)\s*$/i.test(b.slice(Math.max(0, i - 20), i))) continue;
    const close = matchParen(b, i);
    if (close < 0) continue;
    const al = new RegExp(`\\s*(?:AS\\s+)?(${IDENT})(?:\\s*\\(([^()]*)\\))?`, "iy");
    al.lastIndex = close + 1;
    const a = al.exec(b);
    if (!a || (!a[1].startsWith('"') && RESERVED.has(a[1].toUpperCase()))) continue;
    out[catalogName(a[1])] = colList(a[2]) ?? selectColumns(b.slice(i + 1, close), lookup);
  }
  return out;
}

// ------------------------------------------------------------------ clauses

interface Level {
  /** the routine (or table, for `INSERT INTO t (`) whose argument list this is */
  call: string | null;
  colList: boolean;
  arg: number;
  clause: string | null;
  prev: Tok | null;
  prev2: Tok | null;
  prev3: Tok | null;
  /** the FROM item was introduced by JOIN: ON may follow */
  join: boolean;
}

/** Reserved words that are also functions: `COUNT(` is a call, `IN (` is not. */
const FUNC_RESERVED = new Set(("AVG BIT_LENGTH CAST CHAR_LENGTH CHARACTER_LENGTH CORR COUNT COVAR_POP COVAR_SAMP " +
  "EXTRACT LEFT LOWER MAX MIN OCTET_LENGTH POSITION RIGHT STDDEV_POP STDDEV_SAMP SUM TRIM UPPER VAR_POP VAR_SAMP " +
  "REGR_AVGX REGR_AVGY REGR_COUNT REGR_INTERCEPT REGR_R2 REGR_SLOPE REGR_SXX REGR_SXY REGR_SYY ROW_COUNT " +
  "RDB$GET_CONTEXT RDB$SET_CONTEXT RDB$ROLE_IN_USE RDB$SYSTEM_PRIVILEGE RDB$GET_TRANSACTION_CN DATE TIME TIMESTAMP")
  .split(" "));
/** Words that never end a value: after them an expression is expected. */
const OPERATOR_WORDS = new Set(("AND OR NOT IS IN LIKE CONTAINING STARTING SIMILAR BETWEEN ESCAPE CASE WHEN THEN ELSE " +
  "SELECT DISTINCT FIRST SKIP ALL ANY SOME EXISTS SINGULAR WHERE HAVING ON BY SET VALUES RETURNING AS FROM INTO " +
  "WITH TO COLLATE ORDER GROUP PARTITION").split(" "));

function walk(toks: Tok[], start: number, end: number, stmtFirst: string): Level[] {
  const stack: Level[] = [{ call: null, colList: false, arg: 0, clause: null, prev: null, prev2: null, prev3: null, join: false }];
  const tableInto = ["INSERT", "UPDATE", "MERGE"].includes(stmtFirst);
  for (let i = start; i < end; i++) {
    const t = toks[i];
    const L = stack[stack.length - 1];
    if (t.kind === "(") {
      const p = L.prev;
      let call: string | null = null;
      if (p && (p.kind === "qid" || (p.kind === "id" && (!RESERVED.has(p.up) || FUNC_RESERVED.has(p.up))))) {
        call = L.prev2?.kind === "." && L.prev3 && (L.prev3.kind === "id" || L.prev3.kind === "qid") ? `${L.prev3.up}.${p.up}` : p.up;
      }
      const colList = !!call && L.clause === "into" && tableInto;
      stack.push({ call, colList, arg: 0, clause: L.clause, prev: null, prev2: null, prev3: null, join: false });
      continue;
    }
    if (t.kind === ")") {
      if (stack.length > 1) stack.pop();
      const P = stack[stack.length - 1];
      P.prev3 = P.prev2; P.prev2 = P.prev; P.prev = t;
      continue;
    }
    if (t.kind === "," && L.call) L.arg++;
    if (t.kind === "id" && !L.call) {
      const first = stack.length === 1 && i === start;
      const p = L.prev?.up;
      switch (t.up) {
        case "SELECT": L.clause = "select"; break;
        case "FROM": if (p !== "DISTINCT" && L.clause !== "other") { L.clause = "from"; L.join = false; } break;
        case "JOIN": L.clause = "from"; L.join = true; break;
        case "ON": if (L.clause === "from") L.clause = "on"; break;
        case "WHERE": if (L.clause !== "other" || stmtFirst !== "CREATE") L.clause = "where"; break;
        case "BY": if (p === "GROUP") L.clause = "group"; else if (p === "ORDER" || p === "PARTITION") L.clause = "order"; break;
        case "HAVING": L.clause = "having"; break;
        case "SET": L.clause = first ? "other" : stmtFirst === "UPDATE" || stmtFirst === "MERGE" ? "set" : L.clause; break;
        case "VALUES": L.clause = "values"; break;
        case "INTO": L.clause = tableInto ? "into" : "other"; break;
        case "USING": if (stmtFirst === "MERGE") L.clause = "from"; break;
        case "UPDATE": if (first) L.clause = "update"; break;
        case "INSERT": if (first) L.clause = "insert"; break;
        case "DELETE": if (first) L.clause = "delete"; break;
        case "RETURNING": L.clause = "returning"; break;
        case "PROCEDURE": if (p === "EXECUTE") L.clause = "exec"; break;
        case "UNION": case "EXCEPT": case "INTERSECT": L.clause = "union"; break;
        case "ROWS": case "FETCH": case "OFFSET": L.clause = "limit"; break;
        case "WITH": if (first) L.clause = "with"; else if (L.clause !== "where") L.clause = "limit"; break;
        case "PLAN": case "WINDOW": L.clause = "other"; break;
        default: if (first && t.up !== "EXECUTE") L.clause = "other";
      }
    }
    L.prev3 = L.prev2; L.prev2 = L.prev; L.prev = t;
  }
  return stack;
}

// ------------------------------------------------------------------ keywords

const KW = (s: string) => s.split(",").map((k) => k.trim()).filter(Boolean);
const STATEMENT_KW = KW("SELECT, WITH, INSERT INTO, UPDATE, DELETE FROM, MERGE INTO, UPDATE OR INSERT INTO, " +
  "EXECUTE PROCEDURE, EXECUTE BLOCK, CREATE, CREATE OR ALTER, ALTER, RECREATE, DROP, COMMENT ON, GRANT, REVOKE, " +
  "COMMIT, ROLLBACK, SET TERM, SET TRANSACTION, SET STATISTICS");
const PSQL_KW = KW("IF, FOR SELECT, FOR EXECUTE STATEMENT, WHILE, SUSPEND, EXIT, LEAVE, CONTINUE, EXCEPTION, " +
  "BEGIN, END, DECLARE VARIABLE, EXECUTE STATEMENT, POST_EVENT, IN AUTONOMOUS TRANSACTION");
const AFTER_FROM_ITEM = KW("WHERE, JOIN, INNER JOIN, LEFT JOIN, RIGHT JOIN, FULL JOIN, CROSS JOIN, NATURAL JOIN, " +
  "GROUP BY, ORDER BY, UNION, UNION ALL, ROWS, FETCH FIRST, OFFSET, PLAN, FOR UPDATE, WITH LOCK, AS");
const CONDITION = KW("AND, OR, IS NULL, IS NOT NULL, LIKE, NOT LIKE, CONTAINING, STARTING WITH, BETWEEN, IN, NOT IN, " +
  "SIMILAR TO, IS DISTINCT FROM, IS NOT DISTINCT FROM");
const AFTER_KW: Record<string, string[]> = {
  select: KW("AS, FROM"),
  where: [...CONDITION, ...KW("GROUP BY, ORDER BY, UNION, ROWS, FETCH FIRST, OFFSET, PLAN, FOR UPDATE, WITH LOCK, RETURNING")],
  on: [...CONDITION, ...KW("WHERE, JOIN, INNER JOIN, LEFT JOIN, RIGHT JOIN, FULL JOIN, GROUP BY, ORDER BY")],
  having: [...CONDITION, ...KW("ORDER BY, UNION, ROWS, FETCH FIRST")],
  group: KW("HAVING, ORDER BY, UNION, ROWS, FETCH FIRST"),
  order: KW("ASC, DESC, NULLS FIRST, NULLS LAST, COLLATE, ROWS, FETCH FIRST, OFFSET, FOR UPDATE, WITH LOCK"),
  set: KW("WHERE, RETURNING"),
  values: KW("RETURNING"),
  returning: KW("INTO"),
  limit: KW("TO, ROWS, ROW, ONLY, FIRST, NEXT, OFFSET, FETCH"),
};
const EXPR_KW = KW("CASE, CAST, COALESCE, IIF, NULLIF, NOT, EXISTS, NULL, TRUE, FALSE, CURRENT_DATE, CURRENT_TIMESTAMP, " +
  "CURRENT_TIME, CURRENT_USER, CURRENT_ROLE, LOCALTIMESTAMP, SELECT");
const BUILTIN_FUNCS = KW("ABS, ACOS, ASCII_CHAR, ASCII_VAL, ASIN, ATAN, ATAN2, AVG, BIN_AND, BIN_NOT, BIN_OR, BIN_SHL, " +
  "BIN_SHR, BIN_XOR, BIT_LENGTH, CEILING, CHAR_LENGTH, CHAR_TO_UUID, COS, COT, COUNT, DATEADD, DATEDIFF, DECODE, " +
  "DENSE_RANK, EXP, EXTRACT, FIRST_VALUE, FLOOR, GEN_ID, GEN_UUID, HASH, LAG, LAST_VALUE, LEAD, LEFT, LIST, LN, LOG, " +
  "LOG10, LOWER, LPAD, MAX, MAXVALUE, MIN, MINVALUE, MOD, NTH_VALUE, OCTET_LENGTH, OVERLAY, PI, POSITION, POWER, " +
  "RAND, RANK, RDB$GET_CONTEXT, RDB$SET_CONTEXT, REPLACE, REVERSE, RIGHT, ROUND, ROW_NUMBER, RPAD, SIGN, SIN, SQRT, " +
  "SUBSTRING, SUM, TAN, TRIM, TRUNC, UPPER, UUID_TO_CHAR");
const TYPES = KW("BIGINT, BLOB, BLOB SUB_TYPE TEXT, BOOLEAN, CHAR, DATE, DECFLOAT, DECIMAL, DOUBLE PRECISION, FLOAT, " +
  "INT128, INTEGER, NUMERIC, SMALLINT, TIME, TIME WITH TIME ZONE, TIMESTAMP, TIMESTAMP WITH TIME ZONE, VARCHAR, " +
  "VARBINARY, BINARY");
const IS_KW = KW("NULL, NOT NULL, DISTINCT FROM, NOT DISTINCT FROM, TRUE, FALSE, UNKNOWN");

const kw = (labels: string[], boost = -1): SmartOption[] =>
  labels.map((k) => ({ label: k, apply: k, type: "keyword", boost }));

/** Very large documents: only the text around the cursor is analysed (from a line start), [slice, offset]. */
const WINDOW = 50_000;
function windowed(text: string, pos: number): [string, number] {
  if (text.length <= 2 * WINDOW) return [text, 0];
  let s = Math.max(0, pos - WINDOW);
  const nl = text.indexOf("\n", s);
  if (s > 0 && nl >= 0 && nl < pos) s = nl + 1;
  return [text.slice(s, Math.min(text.length, pos + WINDOW)), s];
}

// ------------------------------------------------------------------ routines

function snippetArgs(inputs: Param[]): string {
  return inputs.map((p) => "${" + p.name.replace(/[{}\\]/g, "") + "}").join(", ");
}

function routineOption(name: string, kind: "procedure" | "function", data: CompletionData, label = name): SmartOption {
  const quoted = name.split(".").map(sqlName).join(".");
  const sig = kind === "procedure" ? data.params?.procedures?.[name] : data.params?.functions?.[name];
  const inputs = sig?.inputs ?? [];
  const detail = sig ? `(${inputs.map((p) => `${p.name} ${p.type}`).join(", ")})` : kind;
  return {
    label, apply: quoted, type: "function", detail, boost: 1,
    snippet: inputs.length ? `${quoted}(${snippetArgs(inputs)})` : undefined,
  };
}

export interface Signature { name: string; kind: "procedure" | "function"; params: Param[]; active: number; returns?: string | null }

/** The routine whose argument list the cursor is in, with the parameter at the cursor. */
export function signatureAt(full: string, at: number, params?: Routines): Signature | null {
  if (!params) return null;
  const [text, off] = windowed(full, at);
  const pos = at - off;
  if (inLiteral(text, pos)) return null;
  const toks = tokens(blank(text));
  const [start] = statementRange(toks, pos);
  let end = start;
  while (end < toks.length && toks[end].from < pos) end++;
  const stack = walk(toks, start, end, toks[start]?.up ?? "");
  for (let i = stack.length - 1; i > 0; i--) {
    const L = stack[i];
    if (!L.call || L.colList) continue;
    const inFrom = stack[i - 1].clause === "from" || stack[i - 1].clause === "exec";
    const proc = params.procedures?.[L.call];
    const fn = params.functions?.[L.call];
    if (proc && (inFrom || !fn)) return { name: L.call, kind: "procedure", params: proc.inputs, active: L.arg };
    if (fn) return { name: L.call, kind: "function", params: fn.inputs, active: L.arg, returns: fn.returns };
  }
  return null;
}

// ------------------------------------------------------------------ the plan

/** Tables in scope at ``pos``: the FROM items of the enclosing queries, innermost first (alias -> table). */
function scopeAt(b: string, stmtFrom: number, stmtTo: number, pos: number): Record<string, string> {
  const ranges: Array<[number, number]> = [];
  // enclosing parentheses that hold a query
  const opens: number[] = [];
  for (let i = stmtFrom; i < pos; i++) {
    if (b[i] === "(") opens.push(i);
    else if (b[i] === ")") opens.pop();
  }
  for (const o of opens.reverse()) {
    if (!/^\(\s*(?:SELECT|WITH)\b/i.test(b.slice(o, o + 20))) continue;
    const c = matchParen(b, o);
    ranges.push([o + 1, c < 0 ? stmtTo : c]);
  }
  ranges.push([stmtFrom, stmtTo]);
  const out: Record<string, string> = {};
  for (const [f, t] of ranges) {
    for (const [a, tbl] of Object.entries(aliases(topLevel(b.slice(f, t))))) if (!(a in out)) out[a] = tbl;
  }
  return out;
}

/** Everything to offer at ``pos``: see the module comment. Null when nothing fits (in a string, say). */
export function completeSql(full: string, at: number, data: CompletionData): CompletionPlan | null {
  const [text, off] = windowed(full, at);
  const pos = at - off;
  if (inLiteral(text, pos)) return null;
  const w = wordAt(text, pos);
  const quote = (n: string) => (w.quoted ? `"${n.replace(/"/g, '""')}"` : sqlName(n));
  const b = blank(text);
  const toks = tokens(b);
  const [start, end] = statementRange(toks, pos);
  const stmtFrom = toks[start]?.from ?? 0;
  const stmtTo = end < toks.length ? toks[end].from : b.length;
  const stmt = b.slice(stmtFrom, stmtTo);
  const procOut = (t: string) => data.params?.procedures?.[t]?.outputs.map((p) => p.name);
  const base = (t: string) => data.schema[t] ?? procOut(t);
  const ctes = new Set<string>();
  const derived = derivedTables(stmt, base, ctes);
  const lookup = (t: string) => derived[t] ?? base(t);
  const scope = scopeAt(b, stmtFrom, stmtTo, pos);
  // tokens before the word being typed
  let wi = start;
  while (wi < end && toks[wi].from < w.from) wi++;
  const stack = walk(toks, start, wi, toks[start]?.up ?? "");
  const L = stack[stack.length - 1];
  const list = L.colList || (L.call ? !FUNC_RESERVED.has(L.call) : ["select", "group", "order", "returning"].includes(L.clause ?? ""));
  const typedPrefix = w.qualifier ? new RegExp(`(?:${IDENT}\\s*\\.\\s*)+$`).exec(b.slice(stmtFrom, w.from))?.[0] ?? "" : "";
  const plan = (context: string, options: SmartOption[], keywordsFallback = false): CompletionPlan => ({
    from: w.from + off, quoted: w.quoted, options, context, keywordsFallback,
    multi: list && options.some((o) => o.type === "property") ? typedPrefix : undefined,
  });

  // a.| : columns of a table, alias, CTE or derived table; PKG.| : the package's routines
  if (w.qualifier) {
    const table = scope[w.qualifier] ?? aliases(stmt)[w.qualifier] ?? aliases(b)[w.qualifier] ?? w.qualifier;
    const cols = lookup(table);
    if (cols) return plan("columns", cols.map((c) => ({ label: c, apply: quote(c), type: "property", detail: table, boost: 2 })));
    const members = data.packages?.[w.qualifier];
    if (members) {
      return plan("package", members.map((m) => {
        const key = `${w.qualifier}.${m}`;
        const kind = data.params?.functions?.[key] ? "function" : "procedure";
        const o = routineOption(key, kind, data, m);
        return { ...o, apply: sqlName(m), snippet: o.snippet?.slice(sqlName(w.qualifier!).length + 1) };
      }));
    }
    return null;
  }

  const relations = (procedures: boolean, tables = true): SmartOption[] => {
    const out: SmartOption[] = [];
    if (tables) {
      for (const t of Object.keys(data.schema)) out.push({ label: t, apply: quote(t), type: "type", boost: 1 });
      for (const d of ctes) out.push({ label: d, apply: quote(d), type: "type", detail: "CTE", boost: 2 });
    }
    if (procedures && !w.quoted) {
      for (const p of data.procedures ?? []) out.push(routineOption(p, "procedure", data));
      for (const pkg of Object.keys(data.packages ?? {})) out.push({ label: pkg, apply: sqlName(pkg), type: "namespace", detail: "package" });
    }
    return out;
  };

  const expression = (extra: string[] = []): SmartOption[] => {
    const out: SmartOption[] = [];
    const seen = new Set<string>();
    for (const [alias, table] of Object.entries(scope)) {
      for (const c of lookup(table) ?? []) {
        const key = `${c}\u0000${table}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ label: c, apply: quote(c), type: "property", detail: alias === table ? table : `${alias} (${table})`, boost: 3 });
      }
      out.push({ label: alias, apply: quote(alias), type: alias === table ? "type" : "constant", detail: alias === table ? undefined : table, boost: 2 });
    }
    if (w.quoted) return out;
    for (const f of data.functions ?? []) out.push(routineOption(f, "function", data));
    for (const pkg of Object.keys(data.packages ?? {})) out.push({ label: pkg, apply: sqlName(pkg), type: "namespace", detail: "package" });
    for (const f of BUILTIN_FUNCS) out.push({ label: f, apply: f, type: "function", detail: "built-in", boost: -2 });
    return [...out, ...kw([...EXPR_KW, ...extra])];
  };

  const fallback = (): CompletionPlan => {
    const out: SmartOption[] = Object.keys(data.schema).map((t) => ({ label: t, apply: quote(t), type: "type" }));
    for (const [alias, table] of Object.entries(aliases(b))) {
      if (alias !== table) out.push({ label: alias, apply: quote(alias), type: "constant", detail: table });
    }
    if (!w.quoted) {
      for (const p of data.procedures ?? []) out.push(routineOption(p, "procedure", data));
      for (const f of data.functions ?? []) out.push(routineOption(f, "function", data));
      for (const [pkg, members] of Object.entries(data.packages ?? {})) {
        out.push({ label: pkg, apply: sqlName(pkg), type: "namespace", detail: "package" });
        for (const m of members) {
          const key = `${pkg}.${m}`;
          out.push(routineOption(key, data.params?.functions?.[key] ? "function" : "procedure", data));
        }
      }
    }
    return plan("fallback", out, true);
  };

  const psql = toks.slice(0, start).some((t) => t.kind === "id" && t.up === "BEGIN");
  if (wi === start) return plan("start", w.quoted ? [] : kw([...STATEMENT_KW, ...(psql ? PSQL_KW : [])], 0));
  const prev = L.prev;
  const p = prev?.up ?? "";

  if (L.colList && L.call) {
    return plan("columns", (lookup(L.call) ?? []).map((c) => ({ label: c, apply: quote(c), type: "property", detail: L.call!, boost: 2 })));
  }
  if (L.call === "CAST" && p === "AS") return plan("type", kw(TYPES, 0));
  if (p === "GROUP" || p === "ORDER" || p === "PARTITION") return plan("keyword", kw(["BY"], 0));
  if (p === "IS") return plan("keyword", kw(IS_KW, 0));
  if (p === "LEFT" || p === "RIGHT" || p === "FULL") return plan("keyword", kw(["JOIN", "OUTER JOIN"], 0));
  if (p === "INNER" || p === "OUTER" || p === "CROSS" || p === "NATURAL") return plan("keyword", kw(["JOIN"], 0));

  const afterValue = !!prev && (
    prev.kind === "num" && !["FIRST", "SKIP"].includes(L.prev2?.up ?? "") ||
    prev.kind === "var" || prev.kind === "qid" || prev.kind === ")" ||
    (prev.kind === "id" && (!(RESERVED.has(p) || OPERATOR_WORDS.has(p)) || NAME_END.has(p))) ||
    (prev.kind === "op" && prev.s === "*" && L.clause === "select" && (!L.prev2 || L.prev2.up === "SELECT" || L.prev2.kind === "," || L.prev2.kind === "." || L.prev2.kind === "num")));

  switch (L.clause) {
    case "from":
      if (!prev || ["FROM", "JOIN", "LATERAL", "USING"].includes(p) || prev.kind === ",") {
        return plan("relation", [...relations(true), ...(prev ? [] : kw(["SELECT"]))]);
      }
      return plan("keyword", kw(L.join ? ["ON", ...AFTER_FROM_ITEM] : AFTER_FROM_ITEM, 0));
    case "update":
      return p === "UPDATE" ? plan("relation", relations(false)) : plan("keyword", kw(["SET", "OR INSERT INTO"], 0));
    case "into":
      return p === "INTO" ? plan("relation", relations(false)) : plan("keyword", kw(["VALUES", "SELECT", "DEFAULT VALUES", "MATCHING", "USING"], 0));
    case "insert": return plan("keyword", kw(["INTO"], 0));
    case "delete": return plan("keyword", kw(["FROM"], 0));
    case "exec":
      if (p === "PROCEDURE") return plan("relation", relations(true, false));
      return plan("expression", expression());
    case "union": return plan("keyword", kw(["SELECT", "ALL", "DISTINCT"], 0));
    case "with":
      return plan("keyword", kw(p === "WITH" ? ["RECURSIVE"] : prev?.kind === ")" ? ["SELECT"] : ["AS"], 0));
    case "select": case "where": case "on": case "having": case "group": case "order": case "set": case "values":
    case "returning": case "limit": {
      if (afterValue) {
        if (L.call) return plan("expression", expression());
        return plan("keyword", kw(AFTER_KW[L.clause], 0));
      }
      const extra = L.clause === "select" && p === "SELECT" ? ["DISTINCT", "FIRST", "SKIP", "*"]
        : L.clause === "where" || L.clause === "on" || L.clause === "having" ? ["EXISTS"] : [];
      return plan("expression", expression(extra));
    }
    default:
      return fallback();
  }
}
