/**
 * "Pivot" view of a Query Tool result (milestone 2.8): group the fetched rows by one or two columns,
 * spread an optional column across the top and aggregate a value per cell, with totals.
 * Computed in the browser (pivot.ts); "Load all rows" fetches the rest of the open cursor first.
 */
import "../charts/charts.css";
import "./pivot.css";
import { useMemo, useState } from "react";
import { registerResultView, type ResultViewContext } from "../../registry";
import { N_, t } from "../../i18n";
import { useApp } from "../../context";
import { IconCopy, IconSpinner } from "../../components/Icons";
import { formatFull, numericColumns, type AggFn } from "../charts/shape";
import { LOAD_ALL_CAP } from "../charts/ChartView";
import { PIVOT_AGGS, defaultPivot, pivot, pivotTsv, type PivotConfig } from "./pivot";

const AGG_LABELS: Record<string, string> = {
  sum: N_("Sum"), avg: N_("Average"), count: N_("Count rows"), min: N_("Minimum"), max: N_("Maximum"),
};

/** Remembered configuration per result shape, so re-running the query keeps the pivot. */
const remembered = new Map<string, PivotConfig>();

const IconPivot = () => (
  <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" aria-hidden="true">
    <rect x="3" y="3" width="18" height="18" rx="2" /><path d="M3 9h18M9 3v18" />
  </svg>
);

function PivotView({ ctx }: { ctx: ResultViewContext }) {
  const app = useApp();
  const { columns, rows } = ctx;
  const shapeKey = columns.map((c) => `${c.name}:${c.type}`).join("|");
  const numeric = useMemo(() => numericColumns(columns, rows), [shapeKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [cfg, setCfgState] = useState<PivotConfig>(() => remembered.get(shapeKey) ?? defaultPivot(columns, numeric));
  const setCfg = (c: PivotConfig) => { remembered.set(shapeKey, c); setCfgState(c); };
  const [heat, setHeat] = useState(true);
  const [loadingAll, setLoadingAll] = useState(false);
  const labels = { nullLabel: t("(null)"), otherLabel: t("Other") };
  const pt = useMemo(() => pivot(columns, rows, cfg, labels), [columns, rows, cfg, labels.nullLabel]); // eslint-disable-line react-hooks/exhaustive-deps
  const total = t("Total");

  const counting = cfg.agg === "count" || cfg.value === null;
  const values = (pt.cells.flat().filter((v) => v !== null) as number[]);
  const [lo, hi] = values.length ? [Math.min(...values), Math.max(...values)] : [0, 0];
  const shade = (v: number | null) => {
    if (!heat || v === null || hi === lo) return undefined;
    const f = (v - lo) / (hi - lo);
    return { background: `color-mix(in srgb, var(--qc-1) ${Math.round(8 + f * 40)}%, transparent)` };
  };

  const fieldSelect = (value: number | null, onChange: (v: number | null) => void, none: string | null, label: string, only?: number[]) => (
    <select className="text" aria-label={label} value={value ?? ""} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}>
      {none !== null && <option value="">{none}</option>}
      {columns.map((c, i) => (only && !only.includes(i) ? null : <option key={i} value={i}>{c.name}</option>))}
    </select>
  );

  const loadAll = async () => {
    setLoadingAll(true);
    try {
      let n = rows.length, more = ctx.hasMore;
      while (more && n < LOAD_ALL_CAP) {
        const r = await ctx.loadMore(Math.min(10000, LOAD_ALL_CAP - n));
        if (!r.fetched) break;
        n += r.fetched;
        more = r.hasMore;
      }
    } finally {
      setLoadingAll(false);
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(pivotTsv(pt, columns, cfg, total));
      app.toast(t("Pivot copied as TSV"));
    } catch {
      app.toast(t("The browser did not allow copying to the clipboard"), "error");
    }
  };

  const showCols = cfg.col !== null;
  return (
    <div className="qchart qpivot">
      <div className="qchart-controls">
        <label>{t("Rows")} {fieldSelect(cfg.rows[0] ?? null, (v) => setCfg({ ...cfg, rows: v === null ? cfg.rows.slice(1) : [v, ...cfg.rows.slice(1)] }), null, t("Rows"))}</label>
        <label>{t("then by")} {fieldSelect(cfg.rows[1] ?? null, (v) => setCfg({ ...cfg, rows: v === null ? cfg.rows.slice(0, 1) : [cfg.rows[0], v] }), t("(none)"), t("then by"))}</label>
        <label>{t("Columns")} {fieldSelect(cfg.col, (v) => setCfg({ ...cfg, col: v }), t("(none)"), t("Columns"))}</label>
        <label>{t("Value")}
          <select className="text" aria-label={t("Aggregate")} value={counting ? "count" : cfg.agg}
            onChange={(e) => {
              const agg = e.target.value as AggFn;
              setCfg({ ...cfg, agg, value: agg === "count" ? cfg.value : cfg.value ?? numeric[0] ?? null });
            }}>
            {PIVOT_AGGS.map((a) => <option key={a} value={a} disabled={a !== "count" && !numeric.length}>{t(AGG_LABELS[a])}</option>)}
          </select>
          {!counting && fieldSelect(cfg.value, (v) => setCfg({ ...cfg, value: v }), null, t("Value"), numeric)}
        </label>
        <label className="check"><input type="checkbox" checked={heat} onChange={(e) => setHeat(e.target.checked)} /> {t("Shade cells")}</label>
        <span style={{ flex: 1 }} />
        <button className="btn sm" onClick={copy} title={t("Copy the pivot as tab-separated text")}><IconCopy /> {t("Copy")}</button>
      </div>
      <div className="qchart-info">
        <span>{t("{n} rows", { n: rows.length })}{ctx.hasMore && ` · ${t("more rows not fetched yet")}`}</span>
        {ctx.hasMore && (
          <button className="btn sm" disabled={loadingAll || ctx.loadingMore} onClick={loadAll}>
            {loadingAll && <IconSpinner />} {t("Load all rows")}
          </button>
        )}
        {pt.skipped > 0 && <span>{t("{n} values that are not numbers were left out", { n: pt.skipped })}</span>}
        {pt.folded > 0 && <span>{t("{n} column values folded into Other", { n: pt.folded })}</span>}
        {pt.hiddenRows > 0 && <span>{t("{n} more row groups not shown", { n: pt.hiddenRows })}</span>}
      </div>
      <div className="qpivot-body">
        {!cfg.rows.length ? <div className="muted" style={{ padding: 10 }}>{t("Choose a column to group the rows by")}</div> : (
          <table className="grid qpivot-table">
            <thead>
              <tr>
                {cfg.rows.map((i) => <th key={i} className="qpivot-rh">{columns[i]?.name}</th>)}
                {showCols && pt.colKeys.map((k) => <th key={k} className="num" title={`${columns[cfg.col!]?.name} = ${k}`}>{k}</th>)}
                <th className="num qpivot-total">{showCols ? total : `${t(AGG_LABELS[counting ? "count" : cfg.agg])}${counting ? "" : ` (${columns[cfg.value!]?.name})`}`}</th>
              </tr>
            </thead>
            <tbody>
              {pt.rowKeys.map((rk, r) => (
                <tr key={r}>
                  {rk.map((k, f) => <th key={f} scope="row" className="qpivot-rh">{f < rk.length - 1 && r > 0 && pt.rowKeys[r - 1][f] === k && pt.rowKeys[r - 1].slice(0, f).every((x, j) => x === rk[j]) ? "" : k}</th>)}
                  {showCols && pt.cells[r].map((v, c) => <td key={c} className="num" style={shade(v)}>{v === null ? "" : formatFull(v)}</td>)}
                  <td className="num qpivot-total">{formatFull(pt.rowTotals[r])}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <th scope="row" className="qpivot-rh" colSpan={cfg.rows.length}>{total}</th>
                {showCols && pt.colTotals.map((v, c) => <td key={c} className="num qpivot-total">{v === null ? "" : formatFull(v)}</td>)}
                <td className="num qpivot-total">{formatFull(pt.grand)}</td>
              </tr>
            </tfoot>
          </table>
        )}
      </div>
    </div>
  );
}

registerResultView({ id: "pivot", title: N_("Pivot"), icon: <IconPivot />, render: (ctx) => <PivotView ctx={ctx} /> });
