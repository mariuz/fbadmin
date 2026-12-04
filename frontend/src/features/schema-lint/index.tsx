/**
 * Schema lint (milestone 2.8; backend: schemalint.py, api/schema_lint.py): design rules checked against the
 * metadata - per database (a tab, from the database menu and the check-up) and per table (an object tab).
 */
import { useEffect, useState } from "react";
import { request } from "../../api";
import { errMsg, useApp, type AppApi } from "../../context";
import type { MenuItem } from "../../components/ContextMenu";
import type { Selection } from "../../types";
import { N_, t } from "../../i18n";
import { registerMenu, registerObjectTab, registerTabKind } from "../../registry";
import { IconRefresh } from "../../components/Icons";
import { Section } from "../maintenance/common";
import { openChanges } from "../changes";
import "../maintenance/maintenance.css";

type Rule = "no_primary_key" | "redundant_index" | "fk_type_mismatch" | "char_column" | "reserved_word" | "quoted_name";
interface Finding {
  rule: Rule; severity: "warning" | "info"; kind: string; name: string; parent: string | null;
  link: { otype: string; name: string } | null; params: Record<string, string | number | boolean>; fix: string | null;
}
interface Report {
  version: string; findings: Finding[]; counts: Record<string, number>; by_rule: Record<Rule, number>;
  errors: { rules: string[]; error: string }[]; script: string;
}

const lintApi = (sid: string, dbid: string, table?: string) =>
  request<Report>("GET", `/api/servers/${encodeURIComponent(sid)}/databases/${encodeURIComponent(dbid)}/lint`
    + (table ? `?table=${encodeURIComponent(table)}` : ""));

export const RULES: Record<Rule, { title: string; why: string }> = {
  no_primary_key: {
    title: N_("Table without a primary key"),
    why: N_("Without a primary key rows cannot be told apart reliably: replication, the data editor, data compare and most tools need one."),
  },
  redundant_index: {
    title: N_("Redundant index"),
    why: N_("Its columns are the leading part of another index on the same table, which serves the same lookups. Every insert, update and delete still maintains both. Firebird indexes foreign keys itself, so an extra index on a foreign key's columns is the usual case."),
  },
  fk_type_mismatch: {
    title: N_("Foreign key type differs from the referenced column"),
    why: N_("A shorter or different column cannot hold every value of the key it references, and joins compare values of different types."),
  },
  char_column: {
    title: N_("CHAR column where VARCHAR fits"),
    why: N_("CHAR values are padded with spaces to the full length, in comparisons, indices and on the wire; VARCHAR keeps text of varying length as it is."),
  },
  reserved_word: {
    title: N_("Name that is a reserved word"),
    why: N_("A name that is a reserved word must be written in double quotes in every statement; a word that becomes reserved in a newer Firebird breaks unquoted SQL after an upgrade."),
  },
  quoted_name: {
    title: N_("Name that needs double quotes"),
    why: N_("Names in lower or mixed case, or with spaces or other characters, must be written in double quotes and in exactly that case everywhere."),
  },
};
const RULE_IDS = Object.keys(RULES) as Rule[];

function detail(f: Finding): string {
  const p = f.params;
  switch (f.rule) {
    case "no_primary_key":
      return p.unique ? t("A unique constraint on {columns} could become the primary key.", { columns: String(p.unique) }) : "";
    case "redundant_index":
      return p.same
        ? t("Same columns ({columns}) as {other}.", { columns: String(p.columns), other: String(p.other) })
        : t("{columns} is the start of {other} ({other_columns}).", { columns: String(p.columns), other: String(p.other), other_columns: String(p.other_columns) });
    case "fk_type_mismatch":
      return t("{type}, references {ref} of type {ref_type} (constraint {constraint}).", { type: String(p.type), ref: String(p.ref), ref_type: String(p.ref_type), constraint: String(p.constraint) });
    case "char_column":
      return p.domain ? t("{type}, from domain {domain}.", { type: String(p.type), domain: String(p.domain) }) : String(p.type);
    case "reserved_word":
      return p.now ? t("Reserved since Firebird {version}: it is already quoted.", { version: String(p.since) })
        : t("Becomes reserved in Firebird {version}.", { version: String(p.since) });
    case "quoted_name":
      return "";
  }
}

const KIND_OTYPE: Record<string, string> = { table: "tables", view: "views", index: "indices" };

function Findings(props: { sid: string; dbid: string; findings: Finding[]; showObject: boolean }) {
  const app = useApp();
  const { sid, dbid } = props;
  const open = (f: Finding) => {
    const l = f.link ?? (KIND_OTYPE[f.kind] ? { otype: KIND_OTYPE[f.kind], name: f.name } : null);
    if (l) app.select({ kind: "object", serverId: sid, dbId: dbid, otype: l.otype, name: l.name });
  };
  if (!props.findings.length) return <div className="muted">{t("No findings.")}</div>;
  return (
    <div className="grid-wrap" tabIndex={0} role="region" aria-label={t("Findings")}><table className="grid">
      <thead><tr><th>{t("Severity")}</th><th>{t("Rule")}</th>{props.showObject && <th>{t("Object")}</th>}<th>{t("Details")}</th></tr></thead>
      <tbody>{props.findings.map((f, i) => (
        <tr key={i}>
          <td><span className={"pill " + (f.severity === "warning" ? "failed" : "cancelled")}>{t(f.severity)}</span></td>
          <td title={t(RULES[f.rule].why)}>{t(RULES[f.rule].title)}</td>
          {props.showObject && <td className="mono-cell">
            <span className="muted">{t(f.kind)} </span>
            {f.link || KIND_OTYPE[f.kind]
              ? <a href="#" onClick={(e) => { e.preventDefault(); open(f); }}>{f.parent ? `${f.parent}.` : ""}{f.name}</a>
              : <>{f.parent ? `${f.parent}.` : ""}{f.name}</>}
          </td>}
          <td style={{ whiteSpace: "normal" }}>
            {!props.showObject && <span className="mono-cell">{f.name}: </span>}{detail(f)}
            {f.fix && <div style={{ display: "flex", gap: 6, alignItems: "flex-start", marginTop: detail(f) ? 4 : 0 }}>
              <code className="mono" style={{ fontSize: 11, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{f.fix}</code>
              <button className="btn small" onClick={() => app.openQueryTool(sid, dbid, f.fix!)}>{t("Query Tool")}</button>
            </div>}
          </td>
        </tr>
      ))}</tbody>
    </table></div>
  );
}

function LintTab(props: { serverId: string; dbId: string; visible: boolean }) {
  const app = useApp();
  const { serverId: sid, dbId: dbid } = props;
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rules, setRules] = useState<Set<Rule>>(new Set(RULE_IDS));
  const load = () => {
    setBusy(true);
    lintApi(sid, dbid).then((x) => { setR(x); setError(null); }).catch((e) => setError(errMsg(e))).finally(() => setBusy(false));
  };
  useEffect(() => { if (props.visible && !r) load(); }, [props.visible]);
  const shown = (r?.findings ?? []).filter((f) => rules.has(f.rule));
  const script = shown.filter((f) => f.fix && f.rule !== "no_primary_key").map((f) => f.fix).join("\n");
  const toggle = (id: Rule) => setRules((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  return (
    <div className="mt-body ui">
      <Section wide title={t("Schema lint")}
        hint={t("Design rules checked against the metadata of this database. Hover a rule for why it matters; each fix opens in the Query Tool for you to review first.")}
        right={<button className="btn small" onClick={load} disabled={busy} aria-label={t("Refresh")}><IconRefresh size={12} /></button>}>
        {error && <div className="err">{error}</div>}
        {r && <>
          <div className="mt-row ui-bar" style={{ flexWrap: "wrap" }}>
            {RULE_IDS.map((id) => (
              <label key={id} className="check" title={t(RULES[id].why)}>
                <input type="checkbox" checked={rules.has(id)} onChange={() => toggle(id)} /> {t(RULES[id].title)} ({r.by_rule[id] ?? 0})
              </label>
            ))}
          </div>
          <div className="mt-row ui-bar">
            <span>{t("{w} warning(s), {i} note(s)", { w: r.counts.warning ?? 0, i: r.counts.info ?? 0 })}</span>
            {script && <>
              <button className="btn small" onClick={() => app.openQueryTool(sid, dbid, script)}>{t("Open the fixes in the Query Tool")}</button>
              <button className="btn small" onClick={() => openChanges(app, sid, dbid, undefined, script)}>{t("Propose as a change request…")}</button>
            </>}
          </div>
          {r.errors.map((e, i) => <div key={i} className="err">{t("Rules {rules} could not run: {error}", { rules: e.rules.join(", "), error: e.error })}</div>)}
          <Findings sid={sid} dbid={dbid} findings={shown} showObject />
        </>}
      </Section>
    </div>
  );
}

function TableLint({ sel }: { sel: Selection }) {
  const [r, setR] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setR(null);
    lintApi(sel.serverId, sel.dbId!, sel.name).then(setR).catch((e) => setError(errMsg(e)));
  }, [sel.serverId, sel.dbId, sel.name]);
  return (
    <div className="pad">
      {error && <div className="err">{error}</div>}
      {!r && !error && <div className="muted">{t("Checking…")}</div>}
      {r && <Findings sid={sel.serverId} dbid={sel.dbId!} findings={r.findings} showObject={false} />}
    </div>
  );
}

export function openSchemaLint(app: AppApi, sid: string, dbid: string) {
  const db = app.servers.find((s) => s.id === sid)?.databases.find((d) => d.id === dbid)?.name ?? t("database");
  app.openTab({ kind: "schema-lint", title: t("{db} · schema lint", { db }), serverId: sid, dbId: dbid });
}

registerTabKind("schema-lint", {
  icon: <span aria-hidden="true" style={{ fontSize: 12 }}>✓</span>,
  render: (tab, visible) => <LintTab serverId={tab.serverId!} dbId={tab.dbId!} visible={visible} />,
});

registerObjectTab({
  id: "lint",
  title: N_("Lint"),
  applies: (sel) => !!sel && sel.kind === "object" && sel.otype === "tables" && !!sel.dbId && !!sel.name,
  render: (sel) => <TableLint sel={sel} />,
});

registerMenu((app: AppApi, sel: Selection): MenuItem[] => {
  if (sel.kind !== "database" || !sel.dbId) return [];
  const sid = sel.serverId, dbid = sel.dbId;
  return [{ label: t("Schema lint…"), onClick: () => openSchemaLint(app, sid, dbid) }];
});
