/** HTML of the results panel (pure, unit-tested). Every value is escaped; the page runs no script. */
import type { ScriptResult, StatementResult } from "./client";

export function esc(v: unknown): string {
  return String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** A cell as text: NULL, binary and long values made readable. */
export function cell(v: unknown, maxLen = 500): { text: string; cls: string } {
  if (v === null || v === undefined) return { text: "NULL", cls: "null" };
  if (typeof v === "number" || typeof v === "bigint") return { text: String(v), cls: "num" };
  if (typeof v === "boolean") return { text: v ? "TRUE" : "FALSE", cls: "num" };
  let s = typeof v === "object" ? JSON.stringify(v) : String(v);
  if (s.length > maxLen) s = s.slice(0, maxLen) + "…";
  return { text: s, cls: "" };
}

function table(r: StatementResult): string {
  const cols = r.columns ?? [];
  const head = cols.map((c) => `<th title="${esc(c.type)}">${esc(c.name)}</th>`).join("");
  const body = (r.rows ?? []).map((row) =>
    `<tr>${row.map((v) => { const c = cell(v); return `<td class="${c.cls}">${esc(c.text)}</td>`; }).join("")}</tr>`).join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

function summary(r: StatementResult): string {
  const n = r.rows?.length ?? 0;
  if (r.kind === "select") return `${n} row(s)${r.truncated ? ` (the first ${n}; more not fetched)` : ""}`;
  if (r.message) return r.message;
  return r.row_count !== undefined && r.row_count !== null && r.row_count >= 0 ? `${r.row_count} row(s) affected` : "Done";
}

const CSS = `
body{font-family:var(--vscode-font-family);font-size:var(--vscode-font-size);color:var(--vscode-foreground);padding:0 12px 12px}
h3{font-size:1em;margin:14px 0 4px;display:flex;gap:10px;align-items:baseline}
h3 .meta{font-weight:normal;color:var(--vscode-descriptionForeground)}
pre.sql{margin:0 0 6px;color:var(--vscode-descriptionForeground);white-space:pre-wrap;max-height:4.5em;overflow:hidden}
.wrap{overflow:auto;max-height:60vh;border:1px solid var(--vscode-panel-border)}
table{border-collapse:collapse;font-family:var(--vscode-editor-font-family);font-size:var(--vscode-editor-font-size)}
th,td{border:1px solid var(--vscode-panel-border);padding:2px 6px;text-align:left;white-space:pre;vertical-align:top}
th{position:sticky;top:0;background:var(--vscode-editorWidget-background)}
td.num{text-align:right}td.null{color:var(--vscode-disabledForeground);font-style:italic}
.error{color:var(--vscode-errorForeground);border-left:3px solid var(--vscode-errorForeground);padding:4px 8px;white-space:pre-wrap}
.tx{margin-top:10px;color:var(--vscode-editorWarning-foreground)}
`;

export function renderResults(res: ScriptResult, where: string): string {
  const parts = res.results.filter((r) => r.kind !== "ignored").map((r, i) => `
<section>
  <h3>${r.kind === "select" ? "Result" : "Statement"} ${i + 1}<span class="meta">${esc(summary(r))} · ${r.elapsed_ms.toFixed(1)} ms</span></h3>
  <pre class="sql">${esc(r.sql)}</pre>
  ${r.kind === "select" ? `<div class="wrap">${table(r)}</div>` : ""}
</section>`);
  if (res.error) {
    parts.push(`<section><h3>Error<span class="meta">statement ${res.error.index + 1}, line ${res.error.line}</span></h3>
  <pre class="sql">${esc(res.error.sql)}</pre><div class="error">${esc(res.error.message)}</div></section>`);
  }
  if (res.transaction_open) parts.push(`<div class="tx">The transaction is open: run "fbadmin: Commit" or "fbadmin: Rollback".</div>`);
  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>${CSS}</style></head><body>
<p class="meta">${esc(where)} · ${res.elapsed_ms.toFixed(1)} ms</p>
${parts.join("\n") || "<p>No statements.</p>"}
</body></html>`;
}
