/**
 * Transaction safety in the Query Tool (issue #20): before a script runs, an UPDATE or DELETE without WHERE
 * (or ROWS) is shown with the number of rows it would change, and runs only when confirmed. Preferences →
 * "Ask before an UPDATE or DELETE without WHERE" turns it off. The other parts live in the Query Tool (auto-commit
 * default, idle rollback notice) and the app (closing a tab with an open transaction, CloseWithTransaction).
 */
import { Modal } from "../../components/Modal";
import { request } from "../../api";
import { t } from "../../i18n";
import { getPrefs } from "../../prefs";
import { registerBeforeExecute } from "../../registry";

interface Unfiltered { kind: "UPDATE" | "DELETE"; table: string; line: number; sql: string; rows: number | null; more: boolean }

function rowsText(u: Unfiltered): string {
  if (u.rows === null) return t("rows unknown");
  if (u.more) return t("more than {n} rows", { n: u.rows.toLocaleString() });
  return u.rows === 1 ? t("1 row") : t("{n} rows", { n: u.rows.toLocaleString() });
}

function ConfirmUnfiltered(props: { items: Unfiltered[]; onDone: (ok: boolean) => void }) {
  return (
    <Modal title={t("Change every row?")} onClose={() => props.onDone(false)}
      footer={<>
        <button className="btn" autoFocus onClick={() => props.onDone(false)}>{t("Cancel")}</button>
        <button className="btn danger solid" onClick={() => props.onDone(true)}>{t("Run anyway")}</button>
      </>}>
      <p>{t("These statements have no WHERE clause and change every row of their table:")}</p>
      <ul className="unfiltered">
        {props.items.map((u, i) => (
          <li key={i}>
            <b>{u.kind === "UPDATE" ? t("UPDATE {table}", { table: u.table }) : t("DELETE FROM {table}", { table: u.table })}</b>
            {" — "}{rowsText(u)}{" · "}{t("line {n}", { n: u.line })}
            <pre className="code-block" tabIndex={0}>{u.sql}</pre>
          </li>
        ))}
      </ul>
    </Modal>
  );
}

registerBeforeExecute(async ({ app, sessionId, sql }) => {
  if (!getPrefs().confirmUnfiltered || !/\b(update|delete)\b/i.test(sql)) return null;
  const r = await request<{ statements: Unfiltered[] }>("POST", `/api/query/sessions/${sessionId}/unfiltered`, { sql });
  if (!r.statements.length) return null;
  const ok = await new Promise<boolean>((resolve) => {
    app.showDialog(<ConfirmUnfiltered items={r.statements} onDone={(v) => { app.showDialog(null); resolve(v); }} />);
  });
  return ok ? null : t("Not run: cancelled (UPDATE or DELETE without WHERE)");
});
