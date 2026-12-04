/**
 * Pivot (cross-tab) of a Query Tool result, computed in the browser from the fetched rows:
 * row fields × an optional column field, one value column aggregated per cell, with totals.
 * Pure functions, tested by tests/pivot.test.ts.
 */
import { toNumber, type AggFn, type ColumnLike } from "../charts/shape.ts";

export const PIVOT_AGGS: AggFn[] = ["count", "sum", "avg", "min", "max"];
/** Distinct values of the column field shown at most; the rest are folded into "Other". */
export const MAX_PIVOT_COLUMNS = 60;
/** Row groups shown at most (the rest are reported, not drawn). */
export const MAX_PIVOT_ROWS = 2000;

export interface PivotConfig {
  /** column indices grouped down the left (one or more) */
  rows: number[];
  /** column index spread across the top, or null for a single value column */
  col: number | null;
  /** column index aggregated in each cell; null with "count" */
  value: number | null;
  agg: AggFn;
}

export interface PivotLabels { nullLabel: string; otherLabel: string }

interface Acc { n: number; sum: number; min: number; max: number; count: number }
const newAcc = (): Acc => ({ n: 0, sum: 0, min: Infinity, max: -Infinity, count: 0 });

function add(a: Acc, v: number | null, counting: boolean) {
  a.count++;
  if (counting || v === null) return;
  a.n++;
  a.sum += v;
  if (v < a.min) a.min = v;
  if (v > a.max) a.max = v;
}

function result(a: Acc | undefined, agg: AggFn): number | null {
  if (!a) return null;
  switch (agg) {
    case "count": return a.count;
    case "sum": return a.n ? a.sum : null;
    case "avg": return a.n ? a.sum / a.n : null;
    case "min": return a.n ? a.min : null;
    case "max": return a.n ? a.max : null;
    default: return null;
  }
}

export interface PivotTable {
  /** labels of each row group, one per row field */
  rowKeys: string[][];
  colKeys: string[];
  /** cells[r][c]; null = no rows or no numeric value */
  cells: (number | null)[][];
  rowTotals: (number | null)[];
  colTotals: (number | null)[];
  grand: number | null;
  /** rows whose value column was not a number (left out of sums), groups not drawn, columns folded */
  skipped: number;
  hiddenRows: number;
  folded: number;
}

/** Label of a cell value as a grouping key. */
export function keyOf(v: unknown, nullLabel: string): string {
  if (v === null || v === undefined) return nullLabel;
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Order keys: numbers numerically, then the rest alphabetically; the null label last. */
export function sortKeys(keys: string[], nullLabel: string, otherLabel?: string): string[] {
  const num = (s: string) => (/^-?\d+(\.\d+)?$/.test(s.trim()) ? Number(s) : null);
  return [...keys].sort((a, b) => {
    const rank = (s: string) => (s === otherLabel ? 2 : s === nullLabel ? 1 : 0);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    const na = num(a), nb = num(b);
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return a.localeCompare(b);
  });
}

export function pivot(cols: ColumnLike[], rows: unknown[][], cfg: PivotConfig, labels: PivotLabels): PivotTable {
  const counting = cfg.agg === "count" || cfg.value === null;
  const agg: AggFn = counting ? "count" : cfg.agg;
  const valid = cfg.rows.filter((i) => i >= 0 && i < cols.length);

  // the column field: the most frequent values, the rest folded into "Other"
  let colKeys: string[] = [""];
  let fold = new Set<string>();
  if (cfg.col !== null) {
    const freq = new Map<string, number>();
    for (const r of rows) {
      const k = keyOf(r[cfg.col], labels.nullLabel);
      freq.set(k, (freq.get(k) ?? 0) + 1);
    }
    let keys = [...freq.keys()];
    if (keys.length > MAX_PIVOT_COLUMNS) {
      const keep = new Set([...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_PIVOT_COLUMNS - 1).map((e) => e[0]));
      fold = new Set(keys.filter((k) => !keep.has(k)));
      keys = [...keep, labels.otherLabel];
    }
    colKeys = sortKeys(keys, labels.nullLabel, fold.size ? labels.otherLabel : undefined);
  }
  const colIndex = new Map(colKeys.map((k, i) => [k, i]));

  const groups = new Map<string, { labels: string[]; cells: Map<number, Acc>; total: Acc }>();
  const colAcc = colKeys.map(newAcc);
  const grand = newAcc();
  let skipped = 0;
  for (const r of rows) {
    const rl = valid.map((i) => keyOf(r[i], labels.nullLabel));
    const rk = JSON.stringify(rl);
    let g = groups.get(rk);
    if (!g) {
      g = { labels: rl, cells: new Map(), total: newAcc() };
      groups.set(rk, g);
    }
    let ck = cfg.col === null ? "" : keyOf(r[cfg.col], labels.nullLabel);
    if (fold.has(ck)) ck = labels.otherLabel;
    const ci = colIndex.get(ck)!;
    let v: number | null = null;
    if (!counting) {
      v = toNumber(r[cfg.value!]);
      if (v === null && r[cfg.value!] !== null && r[cfg.value!] !== undefined) skipped++;
    }
    let cell = g.cells.get(ci);
    if (!cell) g.cells.set(ci, (cell = newAcc()));
    add(cell, v, counting);
    add(g.total, v, counting);
    add(colAcc[ci], v, counting);
    add(grand, v, counting);
  }

  // order row groups field by field
  const sorted = [...groups.values()];
  const orders = valid.map((_, f) => {
    const order = sortKeys([...new Set(sorted.map((g) => g.labels[f]))], labels.nullLabel);
    return new Map(order.map((k, i) => [k, i]));
  });
  sorted.sort((a, b) => {
    for (let f = 0; f < valid.length; f++) {
      const d = orders[f].get(a.labels[f])! - orders[f].get(b.labels[f])!;
      if (d) return d;
    }
    return 0;
  });
  const shown = sorted.slice(0, MAX_PIVOT_ROWS);
  return {
    rowKeys: shown.map((g) => g.labels),
    colKeys,
    cells: shown.map((g) => colKeys.map((_, ci) => result(g.cells.get(ci), agg))),
    rowTotals: shown.map((g) => result(g.total, agg)),
    colTotals: colAcc.map((a) => result(a, agg)),
    grand: result(grand, agg),
    skipped,
    hiddenRows: sorted.length - shown.length,
    folded: fold.size,
  };
}

/** The pivot as tab-separated text (header row, groups, totals). */
export function pivotTsv(pt: PivotTable, cols: ColumnLike[], cfg: PivotConfig, totalLabel: string): string {
  const esc = (s: string) => s.replace(/[\t\r\n]+/g, " ");
  const num = (v: number | null) => (v === null ? "" : String(v));
  const head = [...cfg.rows.map((i) => cols[i]?.name ?? ""), ...(cfg.col === null ? [totalLabel] : [...pt.colKeys, totalLabel])];
  const lines = [head.map(esc).join("\t")];
  pt.rowKeys.forEach((rk, r) => {
    const vals = cfg.col === null ? [pt.rowTotals[r]] : [...pt.cells[r], pt.rowTotals[r]];
    lines.push([...rk.map(esc), ...vals.map(num)].join("\t"));
  });
  const pad = Array(Math.max(0, cfg.rows.length - 1)).fill("");
  const totals = cfg.col === null ? [pt.grand] : [...pt.colTotals, pt.grand];
  lines.push([totalLabel, ...pad, ...totals.map(num)].join("\t"));
  return lines.join("\n");
}

/** A first configuration: group by the first text-like column, spread the second, sum the first number. */
export function defaultPivot(cols: ColumnLike[], numeric: number[]): PivotConfig {
  const cats = cols.map((_, i) => i).filter((i) => !numeric.includes(i) && !/BLOB/i.test(cols[i].type));
  const rows = cats.length ? [cats[0]] : cols.length ? [0] : [];
  const value = numeric.find((i) => !rows.includes(i)) ?? null;
  return { rows, col: cats.length > 1 ? cats[1] : null, value, agg: value === null ? "count" : "sum" };
}
