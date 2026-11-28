/**
 * Text formats of result rows, for the grid's Copy menu, its context menu and its exports (issues #15, #16).
 * Pure functions (no DOM): the tests call them directly.
 */
import type { ColumnInfo } from "../types";

export const NUMERIC = /INT|NUMERIC|DOUBLE|FLOAT|DECFLOAT|SMALLINT|BIGINT/;

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "true" : "false";
  return String(v);
}

/** "2024-07-01T10:11:12" -> "2024-07-01 10:11:12": only the date/time separator (zone names contain "T"). */
export const isoSpace = (s: string) => s.replace(/^(\d{4}-\d{2}-\d{2})T/, "$1 ");

function csvEscape(v: unknown, sep: string): string {
  if (v === null || v === undefined) return "";
  const s = cellText(v);
  return s.includes(sep) || s.includes('"') || s.includes("\n") ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toDelimited(cols: ColumnInfo[], rows: unknown[][], sep = ",", header = true): string {
  const body = rows.map((r) => r.map((v) => csvEscape(v, sep)).join(sep));
  return (header ? [cols.map((c) => csvEscape(c.name, sep)).join(sep), ...body] : body).join("\n");
}

export const quoteIdent = (n: string) => (/^[A-Z][A-Z0-9_$]*$/.test(n) ? n : `"${n.replace(/"/g, '""')}"`);

export function sqlLiteral(v: unknown, type: string): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  const s = String(v);
  if (NUMERIC.test(type) && /^-?\d+(\.\d+)?(e[-+]?\d+)?$/i.test(s)) return s;
  if (/^0x[0-9A-F]+$/.test(s) && /BLOB|CHAR/.test(type)) return `x'${s.slice(2)}'`;
  // Firebird parses "YYYY-MM-DD HH:MM:SS.ffff [zone]": no "T", at most 4 fraction digits
  if (/TIMESTAMP|DATE|TIME/.test(type)) return `'${isoSpace(s).replace(/(:\d{2}\.\d{4})\d+/, "$1")}'`;
  return `'${s.replace(/'/g, "''")}'`;
}

export function toInserts(table: string, cols: ColumnInfo[], rows: unknown[][]): string {
  const names = cols.map((c) => quoteIdent(c.name)).join(", ");
  return rows
    .map((r) => `INSERT INTO ${quoteIdent(table)} (${names}) VALUES (${r.map((v, i) => sqlLiteral(v, cols[i].type)).join(", ")});`)
    .join("\n") + "\n";
}

/** ``UPDATE T SET B = .., C = .. WHERE A = ..;``: the first column is the key (choose the columns accordingly). */
export function toUpdates(table: string, cols: ColumnInfo[], rows: unknown[][]): string {
  if (cols.length < 2) return "";
  const key = quoteIdent(cols[0].name);
  return rows.map((r) => {
    const set = cols.slice(1).map((c, i) => `${quoteIdent(c.name)} = ${sqlLiteral(r[i + 1], c.type)}`).join(", ");
    const where = r[0] === null || r[0] === undefined ? `${key} IS NULL` : `${key} = ${sqlLiteral(r[0], cols[0].type)}`;
    return `UPDATE ${quoteIdent(table)} SET ${set} WHERE ${where};`;
  }).join("\n") + "\n";
}

/** ``UPDATE OR INSERT INTO T (A, B) VALUES (..) MATCHING (A);``: the first column is the key. */
export function toUpsert(table: string, cols: ColumnInfo[], rows: unknown[][]): string {
  const names = cols.map((c) => quoteIdent(c.name)).join(", ");
  return rows
    .map((r) => `UPDATE OR INSERT INTO ${quoteIdent(table)} (${names}) VALUES (${r.map((v, i) => sqlLiteral(v, cols[i].type)).join(", ")}) MATCHING (${quoteIdent(cols[0].name)});`)
    .join("\n") + "\n";
}

/** ``(3, 4, 6, 9)`` / ``('A', 'O''Brien')``: the values in order, each once, without NULLs. */
export function toInList(values: Array<{ v: unknown; type: string }>): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const { v, type } of values) {
    if (v === null || v === undefined) continue;
    const lit = sqlLiteral(v, type);
    if (!seen.has(lit)) { seen.add(lit); out.push(lit); }
  }
  return `(${out.join(", ")})`;
}

export function toMarkdown(cols: ColumnInfo[], rows: unknown[][]): string {
  const esc = (v: unknown) => (v === null || v === undefined ? "NULL" : cellText(v).replace(/\|/g, "\\|").replace(/\n/g, " "));
  return [
    `| ${cols.map((c) => esc(c.name)).join(" | ")} |`,
    `| ${cols.map((c) => (NUMERIC.test(c.type) ? "---:" : "---")).join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`),
  ].join("\n") + "\n";
}

export const toJson = (cols: ColumnInfo[], rows: unknown[][]) =>
  JSON.stringify(rows.map((r) => Object.fromEntries(cols.map((c, i) => [c.name, r[i]]))), null, 2);

/** A name usable in generated SQL: the grid's name when it is an identifier, else TABLE_NAME. */
export const tableName = (name?: string) => (name && /^[A-Z_][A-Z0-9_$]*$/i.test(name) ? name : "TABLE_NAME");

export type CopyFormat = "tsv" | "tsv-headers" | "in" | "insert" | "update" | "upsert" | "csv" | "json" | "markdown";

/** The copy menu, in order (null: a separator). */
export const COPY_FORMATS: Array<{ id: CopyFormat; label: string } | null> = [
  { id: "tsv", label: "Copy" },
  { id: "tsv-headers", label: "Copy with headers" },
  null,
  { id: "in", label: "Copy as IN list" },
  { id: "insert", label: "Copy as INSERT statements" },
  { id: "update", label: "Copy as UPDATE statements" },
  { id: "upsert", label: "Copy as UPDATE OR INSERT statements" },
  null,
  { id: "csv", label: "Copy as CSV" },
  { id: "json", label: "Copy as JSON" },
  { id: "markdown", label: "Copy as Markdown table" },
];

/**
 * The text of ``format`` for a block of rows and columns (indexes into ``rows`` and ``cols``); ``values`` are the
 * selected cells for the IN list (the block's cells when not given).
 */
export function formatBlock(format: CopyFormat, cols: ColumnInfo[], rows: unknown[][], block: { rows: number[]; cols: number[] },
  name?: string, values?: Array<{ v: unknown; type: string }>): string {
  const bc = block.cols.map((c) => cols[c]);
  const br = block.rows.map((r) => block.cols.map((c) => rows[r][c]));
  switch (format) {
    case "tsv": return toDelimited(bc, br, "\t", false);
    case "tsv-headers": return toDelimited(bc, br, "\t", true);
    case "csv": return toDelimited(bc, br, ",", true);
    case "json": return toJson(bc, br);
    case "markdown": return toMarkdown(bc, br);
    case "insert": return toInserts(tableName(name), bc, br);
    case "update": return toUpdates(tableName(name), bc, br);
    case "upsert": return toUpsert(tableName(name), bc, br);
    case "in": return toInList(values ?? br.flatMap((r) => r.map((v, i) => ({ v, type: bc[i].type }))));
  }
}
