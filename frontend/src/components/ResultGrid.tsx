import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ColumnInfo } from "../types";
import { buildXlsx } from "../lib/xlsx";
import { getPrefs } from "../prefs";
import { N_, t } from "../i18n";
import { IconCopy, IconDownload, IconFilter, IconSpinner, IconX } from "./Icons";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import {
  COPY_FORMATS, NUMERIC, cellText, formatBlock, isoSpace, tableName, toDelimited, toInserts, toJson, toMarkdown,
  type CopyFormat,
} from "./gridCopy";
import * as G from "./gridSelection";

const ROW_H = 25;

export { cellText, toDelimited, toInserts, toMarkdown } from "./gridCopy";

/** Text shown in grid cells: honours the date format preference. */
export function displayValue(v: unknown, type: string): string {
  const s = cellText(v);
  // WITH TIME ZONE values keep Firebird's text (zone name or offset), not the browser's zone.
  if (getPrefs().dateFormat === "locale" && typeof v === "string" && /TIMESTAMP|DATE|TIME/.test(type) && !/TIME ZONE/.test(type)) {
    const d = /^\d{4}-\d{2}-\d{2}/.test(s) ? new Date(s.length === 10 ? s + "T00:00:00" : s) : null;
    if (d && !isNaN(d.getTime())) return type.startsWith("DATE") ? d.toLocaleDateString() : d.toLocaleString();
  }
  return /TIMESTAMP/.test(type) ? isoSpace(s) : s;
}

export function download(name: string, text: string | Uint8Array<ArrayBuffer>, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------ cell viewer
const MAGIC: Array<[string, string]> = [
  ["89504E47", "image/png"], ["FFD8FF", "image/jpeg"], ["47494638", "image/gif"], ["52494646", "image/webp"],
  ["25504446", "application/pdf"],
];

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function hexDump(bytes: Uint8Array, max = 4096): string {
  const lines: string[] = [];
  for (let off = 0; off < Math.min(bytes.length, max); off += 16) {
    const chunk = Array.from(bytes.slice(off, off + 16));
    const hex = chunk.map((b) => b.toString(16).padStart(2, "0")).join(" ").padEnd(48);
    const asc = chunk.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    lines.push(`${off.toString(16).padStart(8, "0")}  ${hex} ${asc}`);
  }
  if (bytes.length > max) lines.push(t("… {count} more bytes", { count: bytes.length - max }));
  return lines.join("\n");
}

export function CellViewer(props: { column: ColumnInfo; value: unknown; onClose: () => void }) {
  const { value, column } = props;
  const text = cellText(value);
  const isHex = typeof value === "string" && /^0x[0-9A-F]*$/.test(value) && value.length % 2 === 0;
  const truncated = typeof value === "string" && value.startsWith("<BINARY");
  const bytes = useMemo(() => (isHex ? hexToBytes((value as string).slice(2)) : null), [value]);
  const mime = isHex ? MAGIC.find(([m]) => (value as string).slice(2).startsWith(m))?.[1] : undefined;
  const json = useMemo(() => {
    if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return null;
    try { return JSON.stringify(JSON.parse(value), null, 2); } catch { return null; }
  }, [value]);
  const [mode, setMode] = useState<"text" | "json" | "hex" | "image">(mime?.startsWith("image/") ? "image" : json ? "json" : isHex ? "hex" : "text");
  const imgUrl = useMemo(() => (bytes && mime ? URL.createObjectURL(new Blob([bytes], { type: mime })) : null), [bytes, mime]);

  return (
    <div className="cell-viewer">
      <div className="toolbar">
        <b>{column.name}</b> <span className="muted">{column.type.toLowerCase()}</span>
        {value === null || value === undefined ? <span className="muted">NULL</span> : (
          <span className="muted">{bytes ? t("{count} bytes", { count: bytes.length.toLocaleString() }) : t("{count} chars", { count: text.length.toLocaleString() })}</span>
        )}
        <span className="grow" />
        <div className="seg">
          <button className={mode === "text" ? "on" : ""} onClick={() => setMode("text")}>{t("Text")}</button>
          {json && <button className={mode === "json" ? "on" : ""} onClick={() => setMode("json")}>JSON</button>}
          {bytes && <button className={mode === "hex" ? "on" : ""} onClick={() => setMode("hex")}>{t("Hex")}</button>}
          {imgUrl && <button className={mode === "image" ? "on" : ""} onClick={() => setMode("image")}>{t("Image")}</button>}
        </div>
        <button className="btn icon small" title={t("Copy value")} onClick={() => navigator.clipboard?.writeText(text)}><IconCopy size={13} /></button>
        {bytes && <button className="btn icon small" title={t("Download")} onClick={() => {
          const url = URL.createObjectURL(new Blob([bytes], { type: mime ?? "application/octet-stream" }));
          const a = document.createElement("a"); a.href = url; a.download = `${column.name}.bin`; a.click();
        }}><IconDownload size={13} /></button>}
        <button className="btn icon small" title={t("Close")} onClick={props.onClose}><IconX size={13} /></button>
      </div>
      <div className="cell-body">
        {truncated && <div className="warn" style={{ padding: "6px 10px" }}>{t("Value is larger than the preview limit; only the start is shown.")}</div>}
        {mode === "image" && imgUrl ? <img src={imgUrl} alt={column.name} style={{ maxWidth: "100%", padding: 10 }} /> :
          <pre className="mono">{mode === "json" ? json : mode === "hex" && bytes ? hexDump(bytes) : value === null || value === undefined ? "NULL" : text}</pre>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------- grid
// the Copy menu's labels (gridCopy.ts stays free of the i18n module), for the translation extractor
void [N_("Copy"), N_("Copy with headers"), N_("Copy as IN list"), N_("Copy as INSERT statements"),
  N_("Copy as UPDATE statements"), N_("Copy as UPDATE OR INSERT statements"), N_("Copy as CSV"), N_("Copy as JSON"),
  N_("Copy as Markdown table")];

/** Width that fits a column's header and values (best fit), measured with the grid's font. */
function fitWidth(el: HTMLElement | null, header: string, values: string[]): number {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return 120;
  const cs = el ? getComputedStyle(el) : null;
  ctx.font = cs ? `${cs.fontSize} ${cs.fontFamily}` : "13px sans-serif";
  let w = ctx.measureText(header).width;
  for (const v of values) w = Math.max(w, ctx.measureText(v.slice(0, 200)).width);
  return Math.min(600, Math.max(40, Math.ceil(w) + 22));
}

/** Read-only, virtualized result grid: spreadsheet-style selection, copy formats and a context menu (issues #14-#16). */
export function ResultGrid(props: {
  columns: ColumnInfo[];
  rows: unknown[][];
  name?: string;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /** Fetch the rest of the result set; resolves to every row, or null when stopped (issues #5, #6). */
  onFetchAll?: () => Promise<unknown[][] | null>;
  fetchingAll?: boolean;
  onStopFetchAll?: () => void;
  /** Export every row from the server, straight to a download (very large results). */
  onServerExport?: (format: "csv" | "tsv" | "json" | "sql" | "xlsx") => void;
}) {
  const { columns, rows } = props;
  const scroller = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(600);
  const [selection, setSelection] = useState<G.Selection | null>(null);
  const sel = selection?.active ?? null;
  const [sort, setSort] = useState<{ col: number; desc: boolean } | null>(null);
  const [filter, setFilter] = useState("");
  const [showFilter, setShowFilter] = useState(false);
  const [viewer, setViewer] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [menu, setMenu] = useState<{ x: number; y: number; cell: G.Cell | null } | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [widths, setWidths] = useState<Record<number, number>>({});
  // number of leading columns kept visible while scrolling sideways
  const [frozen, setFrozen] = useState(0);
  const headRow = useRef<HTMLTableRowElement>(null);
  const dragging = useRef(false);
  const [offsets, setOffsets] = useState<number[]>([]);
  useLayoutEffect(() => {
    if (!frozen || !headRow.current) { setOffsets([]); return; }
    const cells = Array.from(headRow.current.children) as HTMLElement[]; // [row number, col 0, col 1, …]
    const out: number[] = [];
    let left = cells[0]?.offsetWidth ?? 0;
    for (let i = 0; i < frozen && i + 1 < cells.length; i++) { out.push(left); left += cells[i + 1].offsetWidth; }
    setOffsets(out);
  }, [frozen, widths, columns]);
  // positions follow the shown order: another order or filter starts a new selection
  useEffect(() => { setSelection(null); }, [sort, filter, columns]);
  useEffect(() => {
    const up = () => { dragging.current = false; };
    window.addEventListener("mouseup", up);
    return () => window.removeEventListener("mouseup", up);
  }, []);

  const startResize = (e: React.MouseEvent, ci: number) => {
    e.preventDefault();
    e.stopPropagation();
    const th = (e.target as HTMLElement).parentElement as HTMLElement;
    const x0 = e.clientX, w0 = th.getBoundingClientRect().width;
    const move = (ev: MouseEvent) => setWidths((w) => ({ ...w, [ci]: Math.max(40, w0 + ev.clientX - x0) }));
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const colStyle = (ci: number, head = false): React.CSSProperties | undefined => {
    const w: React.CSSProperties = widths[ci] ? { width: widths[ci], minWidth: widths[ci], maxWidth: widths[ci] } : {};
    if (ci < frozen && offsets[ci] !== undefined) {
      Object.assign(w, {
        position: "sticky", left: offsets[ci], zIndex: head ? 3 : 1, background: head ? "var(--panel-2)" : "var(--panel)",
        boxShadow: ci === frozen - 1 ? "2px 0 0 var(--border)" : undefined,
      });
    }
    return Object.keys(w).length ? w : undefined;
  };

  const arrange = (rows: unknown[][]) => {
    let out = rows.map((r, i) => ({ r, i }));
    const f = filter.trim().toLowerCase();
    if (f) out = out.filter(({ r }) => r.some((v) => v !== null && v !== undefined && cellText(v).toLowerCase().includes(f)));
    if (!sort) return out;
    const numeric = NUMERIC.test(columns[sort.col]?.type ?? "");
    out.sort((a, b) => {
      const x = a.r[sort.col], y = b.r[sort.col];
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      const c = numeric ? Number(x) - Number(y) : String(x).localeCompare(String(y));
      return sort.desc ? -c : c;
    });
    return out;
  };
  const sorted = useMemo(() => arrange(rows), [rows, sort, columns, filter]);
  const shown = useMemo(() => sorted.map((x) => x.r), [sorted]);

  const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 10);
  const count = Math.ceil(height / ROW_H) + 20;
  const visible = sorted.slice(first, first + count);
  const base = props.name ?? "result";
  const exports: Array<[string, (rows: unknown[][]) => void]> = [
    ["CSV", (rs) => download(`${base}.csv`, toDelimited(columns, rs))],
    ["TSV", (rs) => download(`${base}.tsv`, toDelimited(columns, rs, "\t"), "text/tab-separated-values")],
    ["JSON", (rs) => download(`${base}.json`, toJson(columns, rs), "application/json")],
    ["SQL INSERT", (rs) => download(`${base}.sql`, toInserts(tableName(props.name), columns, rs), "text/sql")],
    ["Markdown", (rs) => download(`${base}.md`, toMarkdown(columns, rs), "text/markdown")],
    ["Excel (XLSX)", (rs) => download(`${base}.xlsx`, buildXlsx(columns, rs, base) as Uint8Array<ArrayBuffer>, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")],
  ];
  // while the cursor is open, an export of "all rows" fetches the rest first (issue #6): never silently partial
  const canFetchAll = !!(props.hasMore && props.onFetchAll);
  const exportAll = async (fn: (rows: unknown[][]) => void) => {
    const all = await props.onFetchAll!();
    if (all) fn(arrange(all).map((x) => x.r));
  };
  const serverExports: Array<["csv" | "tsv" | "json" | "sql" | "xlsx", string]> = props.onServerExport
    ? [["csv", "CSV"], ["tsv", "TSV"], ["json", "JSON"], ["sql", "SQL INSERT"], ["xlsx", "Excel (XLSX)"]] : [];
  const serverHint = t("Runs the statement again on the server, in its own read-only transaction, and streams every row to a download: for results too large for the browser");
  const runExport = (fn: (rows: unknown[][]) => void, loadedOnly = false) => {
    if (canFetchAll && !loadedOnly) void exportAll(fn);
    else fn(shown);
  };

  // --- copy: the selection when it has more than one cell, else the whole (loaded) result
  const selected = G.cellCount(selection, shown.length);
  const scope = () => (selected > 1
    ? G.block(selection, shown.length)
    : { rows: shown.map((_, i) => i), cols: columns.map((_, i) => i) });
  const copy = (format: CopyFormat) => {
    const values = selected > 1
      ? G.cells(selection, shown.length).map(([r, c]) => ({ v: shown[r][c], type: columns[c]?.type ?? "" }))
      : undefined;
    const text = formatBlock(format, columns, shown, scope(), props.name, values);
    void navigator.clipboard?.writeText(text);
    const n = selected > 1 ? selected : shown.length;
    setCopied(selected > 1 ? t("Copied {n} cells", { n: n.toLocaleString() }) : t("Copied {n} rows", { n: n.toLocaleString() }));
    window.setTimeout(() => setCopied(null), 2500);
  };
  const copyItems = (): MenuItem[] => COPY_FORMATS.map((f) => (f === null ? { separator: true as const }
    : { label: t(f.label), onClick: () => copy(f.id) }));

  const bestFit = (ci: number) => {
    const values = shown.slice(0, 2000).map((r) => {
      const v = r[ci];
      return v === null || v === undefined ? getPrefs().nullDisplay : displayValue(v, columns[ci]?.type ?? "");
    });
    const w = fitWidth(scroller.current, `${columns[ci]?.name ?? ""} ${columns[ci]?.type ?? ""}`, values);
    setWidths((old) => ({ ...old, [ci]: w }));
  };

  const menuItems = (cell: G.Cell | null): MenuItem[] => {
    const items: MenuItem[] = [];
    if (canFetchAll && !props.fetchingAll) items.push({ label: t("Fetch all"), onClick: () => void props.onFetchAll!() });
    if (props.fetchingAll && props.onStopFetchAll) items.push({ label: t("Stop fetching"), onClick: props.onStopFetchAll });
    if (items.length) items.push({ separator: true });
    items.push({ header: selected > 1 ? t("{n} selected cells", { n: selected.toLocaleString() }) : t("All {n} rows", { n: shown.length.toLocaleString() }) });
    items.push(...copyItems(), { separator: true });
    items.push({
      label: t("Export"), children: [
        ...(canFetchAll ? [{ header: t("All rows (fetches the rest first)") } as MenuItem] : []),
        ...exports.map(([label, fn]) => ({ label, onClick: () => runExport(fn) })),
        ...(canFetchAll ? [{ header: t("Only the {n} loaded rows", { n: rows.length.toLocaleString() }) } as MenuItem,
          ...exports.map(([label, fn]) => ({ label, onClick: () => runExport(fn, true) }))] : []),
        ...(serverExports.length ? [{ header: t("All rows, written by the server") } as MenuItem,
          ...serverExports.map(([f, label]) => ({ label, onClick: () => props.onServerExport!(f) }))] : []),
      ],
    });
    if (cell) {
      const [r, c] = cell;
      items.push({ separator: true }, { label: t("Cell viewer"), onClick: () => setViewer(true) }, { separator: true },
        { label: t("Select row"), onClick: () => setSelection(G.clickRow(null, r, columns.length, {})) },
        { label: t("Select column"), onClick: () => setSelection(G.clickColumn(null, c, shown.length, {})) });
    } else items.push({ separator: true });
    items.push({ label: t("Select all"), onClick: () => setSelection(G.selectAll(shown.length, columns.length)) }, { separator: true });
    if (cell) items.push({ label: t("Best fit column"), onClick: () => bestFit(cell[1]) });
    items.push({ label: t("Best fit all columns"), onClick: () => columns.forEach((_, i) => bestFit(i)) });
    if (cell) items.push({ label: t("Freeze up to this column"), onClick: () => setFrozen(cell[1] + 1) });
    if (frozen) items.push({ label: t("Unfreeze columns"), onClick: () => setFrozen(0) });
    return items;
  };

  const onKey = (e: React.KeyboardEvent) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelection(G.selectAll(shown.length, columns.length));
      return;
    }
    if (mod && e.key.toLowerCase() === "c") {
      e.preventDefault();
      if (e.shiftKey) copy("tsv-headers");
      else if (selected > 1 || !sel) copy("tsv");
      else void navigator.clipboard?.writeText(cellText(shown[sel[0]]?.[sel[1]]));
      return;
    }
    if (!selection) return;
    const mv: Record<string, [number, number]> = { ArrowDown: [1, 0], ArrowUp: [-1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (mv[e.key]) {
      e.preventDefault();
      setSelection(G.move(selection, mv[e.key][0], mv[e.key][1], shown.length, columns.length, e.shiftKey));
    }
  };

  const frozenOptions = [...new Set([1, 2, 3].filter((n) => n <= columns.length).concat(frozen > 3 ? [frozen] : []))];
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="toolbar">
        <span className="muted">
          {filter
            ? t("{shown} of {count} rows", { shown: sorted.length.toLocaleString(), count: rows.length.toLocaleString() + (props.hasMore ? "+" : "") })
            : t("{count} rows", { count: rows.length.toLocaleString() + (props.hasMore ? "+" : "") })}
          {selected > 1 && <> · {t("{n} selected cells", { n: selected.toLocaleString() })}</>}
        </span>
        {props.hasMore && !props.fetchingAll && (
          <button className="btn small" disabled={props.loadingMore} onClick={props.onLoadMore} title={t("Fetch the next rows from the open cursor")}>
            {props.loadingMore ? <IconSpinner size={13} className="spin" /> : null} {t("Load more")}
          </button>
        )}
        {canFetchAll && !props.fetchingAll && (
          <button className="btn small" disabled={props.loadingMore} onClick={() => void props.onFetchAll!()} title={t("Fetch every remaining row from the open cursor")}>{t("Fetch all")}</button>
        )}
        {props.fetchingAll && <>
          <span className="muted" role="status"><IconSpinner size={13} className="spin" /> {t("Fetching all rows…")}</span>
          <button className="btn small" onClick={props.onStopFetchAll} title={t("Stop, keeping the rows fetched so far")}>{t("Stop")}</button>
        </>}
        {copied && <span className="muted" role="status">{copied}</span>}
        <span className="grow" />
        <button className={"btn small" + (showFilter ? " on" : "")} onClick={() => setShowFilter(!showFilter)} title={t("Filter rows")}><IconFilter size={13} /></button>
        {showFilter && <input className="text" autoFocus placeholder={t("filter rows…")} value={filter} onChange={(e) => setFilter(e.target.value)} style={{ width: 180, padding: "2px 6px" }} />}
        <label title={t("Keep the first columns visible while scrolling sideways")}>{t("Freeze")}{" "}
          <select className="text" value={frozen} onChange={(e) => setFrozen(Number(e.target.value))}>
            <option value={0}>{t("none")}</option>
            {frozenOptions.map((n) => <option key={n} value={n}>{n <= 3 ? t("{n} columns", { n }) : t("up to {column}", { column: columns[n - 1]?.name ?? "" })}</option>)}
            {sel && sel[1] + 1 > 3 && sel[1] + 1 !== frozen && <option value={sel[1] + 1}>{t("up to {column}", { column: columns[sel[1]]?.name ?? "" })}</option>}
          </select>
        </label>
        <button className={"btn small" + (viewer ? " on" : "")} onClick={() => setViewer(!viewer)} title={t("Show the selected cell in full (text, JSON, hex, image)")}>{t("Cell viewer")}</button>
        <div className="split" style={{ position: "relative" }}>
          <button className="btn small" title={selected > 1 ? t("Copy the selected cells (paste into a spreadsheet)") : t("Copy rows as TSV (paste into a spreadsheet)")}
            onClick={() => copy(selected > 1 ? "tsv" : "tsv-headers")}><IconCopy size={13} /> {t("Copy")}</button>
          <button className="btn small" aria-label={t("Copy as…")} aria-haspopup="menu" aria-expanded={copyOpen} onClick={() => setCopyOpen(!copyOpen)}>▾</button>
          {copyOpen && (
            <div className="ctx" role="menu" style={{ position: "absolute", right: 0, top: "100%", minWidth: 230 }} onMouseLeave={() => setCopyOpen(false)}>
              <div className="ctx-head">{selected > 1 ? t("{n} selected cells", { n: selected.toLocaleString() }) : t("All {n} rows", { n: shown.length.toLocaleString() })}</div>
              {COPY_FORMATS.map((f, i) => (f === null ? <hr key={i} role="separator" />
                : <button key={f.id} role="menuitem" onClick={() => { setCopyOpen(false); copy(f.id); }}>{t(f.label)}</button>))}
            </div>
          )}
        </div>
        <div style={{ position: "relative" }}>
          <button className="btn small" onClick={() => setExportOpen(!exportOpen)}><IconDownload size={13} /> {t("Export")} ▾</button>
          {exportOpen && (
            <div className="ctx" style={{ position: "absolute", right: 0, top: "100%", minWidth: 150 }} onMouseLeave={() => setExportOpen(false)}>
              {canFetchAll && <div className="ctx-head">{t("All rows (fetches the rest first)")}</div>}
              {exports.map(([label, fn]) => <button key={label} disabled={props.fetchingAll} onClick={() => { setExportOpen(false); runExport(fn); }}>{label}</button>)}
              {canFetchAll && <>
                <div className="ctx-head">{t("Only the {n} loaded rows", { n: rows.length.toLocaleString() })}</div>
                {exports.map(([label, fn]) => <button key={`loaded-${label}`} onClick={() => { setExportOpen(false); runExport(fn, true); }}>{label}</button>)}
              </>}
              {serverExports.length > 0 && <>
                <div className="ctx-head" title={serverHint}>{t("All rows, written by the server")}</div>
                {serverExports.map(([f, label]) => <button key={`server-${f}`} title={serverHint} onClick={() => { setExportOpen(false); props.onServerExport!(f); }}>{label}</button>)}
              </>}
            </div>
          )}
        </div>
      </div>
      <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
        <div
          ref={(el) => {
            scroller.current = el;
            if (el && el.clientHeight && el.clientHeight !== height) setHeight(el.clientHeight);
          }}
          style={{ flex: 1, overflow: "auto", outline: "none", minWidth: 0 }}
          tabIndex={0}
          onScroll={(e) => setScrollTop((e.target as HTMLDivElement).scrollTop)}
          onKeyDown={onKey}
          onContextMenu={(e) => {
            e.preventDefault();
            const td = (e.target as HTMLElement).closest("td[data-c]") as HTMLElement | null;
            const cell: G.Cell | null = td ? [Number(td.dataset.r), Number(td.dataset.c)] : null;
            if (cell && !G.isSelected(selection, cell)) setSelection(G.single(cell));
            setMenu({ x: e.clientX, y: e.clientY, cell: cell ?? sel });
          }}
        >
          <table className="grid grid-select" role="grid" aria-multiselectable="true" aria-label={t("Result")}>
            <thead>
              <tr ref={headRow}>
                <th className="rn corner" title={t("Select all")} onClick={() => setSelection(G.selectAll(shown.length, columns.length))}>#</th>
                {columns.map((c, i) => (
                  <th key={i} style={{ cursor: "pointer", position: "sticky", ...colStyle(i, true) }} title={t("Click to sort, Alt+click to select the column, drag the right edge to resize")}
                    onClick={(e) => {
                      if (e.altKey) { setSelection((s) => G.clickColumn(s, i, shown.length, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })); return; }
                      setSort(sort?.col === i ? (sort.desc ? null : { col: i, desc: true }) : { col: i, desc: false });
                    }}>
                    {c.name} {sort?.col === i ? (sort.desc ? "▼" : "▲") : ""}
                    <span className="ty">{c.type.toLowerCase()}</span>
                    <span className="col-resizer" onMouseDown={(e) => startResize(e, i)} onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => { e.stopPropagation(); bestFit(i); }} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {first > 0 && <tr style={{ height: first * ROW_H }} />}
              {visible.map(({ r, i: orig }, k) => {
                const ri = first + k;
                return (
                  <tr key={orig} style={{ height: ROW_H }}>
                    <td className={"rn" + (G.isRowSelected(selection, ri, columns.length) ? " rsel" : "")}
                      onMouseDown={(e) => { if (e.button !== 0) return; e.preventDefault(); setSelection((s) => G.clickRow(s, ri, columns.length, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey })); }}>
                      {ri + 1}
                    </td>
                    {r.map((v, ci) => {
                      const isNull = v === null || v === undefined;
                      const on = G.isSelected(selection, [ri, ci]);
                      const act = sel && sel[0] === ri && sel[1] === ci;
                      const cls = [isNull ? "null" : "", NUMERIC.test(columns[ci]?.type ?? "") ? "num" : "", on ? "insel" : "", act ? "sel" : ""].join(" ");
                      return (
                        <td key={ci} className={cls} style={colStyle(ci)} title={isNull ? "NULL" : cellText(v).slice(0, 500)} data-r={ri} data-c={ci}
                          aria-selected={on}
                          onMouseDown={(e) => {
                            if (e.button !== 0) return;
                            if (e.shiftKey) e.preventDefault(); // no text selection while extending
                            dragging.current = true;
                            setSelection((s) => G.clickCell(s, [ri, ci], { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey }));
                          }}
                          onMouseEnter={(e) => { if (dragging.current && e.buttons === 1) setSelection((s) => (s ? G.dragTo(s, [ri, ci]) : s)); }}
                          onDoubleClick={() => { setSelection(G.single([ri, ci])); setViewer(true); }}>
                          {isNull ? getPrefs().nullDisplay : displayValue(v, columns[ci]?.type ?? "").slice(0, 1000)}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {first + count < sorted.length && <tr style={{ height: (sorted.length - first - count) * ROW_H }} />}
            </tbody>
          </table>
        </div>
        {viewer && (
          <div style={{ width: "38%", minWidth: 260, borderLeft: "1px solid var(--border)", display: "flex" }}>
            {sel && sorted[sel[0]] ? (
              <CellViewer key={`${sel[0]}:${sel[1]}`} column={columns[sel[1]]} value={sorted[sel[0]].r[sel[1]]} onClose={() => setViewer(false)} />
            ) : <div className="empty-state">{t("Select a cell (double-click opens this panel).")}</div>}
          </div>
        )}
      </div>
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.cell)} onClose={() => setMenu(null)} />}
    </div>
  );
}
