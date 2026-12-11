/**
 * Environment tags and the production guard (roadmap 2.6; backend: security/prodguard.py, api/db_tags.py).
 *
 * - "Environment tag…" on a database: production, staging, test or development, shown in the
 *   Object Explorer and the Query Tool. On production, DDL can be limited to change requests.
 * - On a production database the server refuses SQL, grid edits, drops and data syncs that change
 *   something with "production_confirm"; this asks the user (typing the database name for DDL)
 *   and sends the request again with the confirmation header, wherever the request came from.
 */
import { useState } from "react";
import { ApiError, request, setErrorHandler } from "../../api";
import { errMsg, keys, useApp, type AppApi } from "../../context";
import { Modal } from "../../components/Modal";
import type { MenuItem } from "../../components/ContextMenu";
import type { Selection } from "../../types";
import { t } from "../../i18n";
import { registerAppEffect, registerMenu, registerQueryToolAction } from "../../registry";
import { DB_TAGS, TAG_NAMES, tagBadge } from "../../dbtag";

interface Confirm {
  database_id: string;
  database: string;
  ddl: number;
  dml: number;
  statements: string[];
}

function ConfirmProduction(props: { data: Confirm; onDone: (ok: boolean) => void }) {
  const { data } = props;
  const [typed, setTyped] = useState("");
  const total = data.ddl + data.dml;
  const needsName = data.ddl > 0;
  const ok = !needsName || typed.trim() === data.database;
  const what = data.ddl && data.dml ? t("metadata and data") : data.ddl ? t("metadata") : t("data");
  return (
    <Modal title={t("Change the production database?")} onClose={() => props.onDone(false)}
      footer={<>
        <button className="btn" autoFocus onClick={() => props.onDone(false)}>{t("Cancel")}</button>
        <button className="btn danger solid" disabled={!ok} onClick={() => props.onDone(true)}>
          {t("Run on {db}", { db: data.database })}</button>
      </>}>
      <p><span className="dbtag production">{t("PROD")}</span>{" "}
        {t("{db} is tagged production. These statements change its {what}:", { db: data.database, what })}</p>
      <pre className="code-block" tabIndex={0} aria-label={t("Statements")}>{data.statements.join("\n")}</pre>
      {total > data.statements.length && <p className="muted">{t("…and {n} more", { n: total - data.statements.length })}</p>}
      {needsName && <div className="form">
        <label className="l" htmlFor="prod-confirm-name">{t("Type the database name to confirm")}</label>
        <input id="prod-confirm-name" className="text" value={typed} onChange={(e) => setTyped(e.target.value)}
          autoComplete="off" placeholder={data.database}
          onKeyDown={(e) => { if (e.key === "Enter" && ok) props.onDone(true); }} />
      </div>}
    </Modal>
  );
}

registerAppEffect((getApp) => {
  setErrorHandler("production_confirm", (data) => new Promise((resolve, reject) => {
    const app = getApp();
    const c = data as unknown as Confirm;
    app.showDialog(<ConfirmProduction data={c} onDone={(ok) => {
      app.showDialog(null);
      if (ok) resolve({ "X-Fbadmin-Confirm-Production": c.database_id });
      else reject(new ApiError(409, t("Not run: cancelled on the production database {db}", { db: c.database }), "production_cancelled"));
    }} />);
  }));
});

function TagDialog(props: { serverId: string; dbId: string }) {
  const app = useApp();
  const db = app.servers.find((s) => s.id === props.serverId)?.databases.find((d) => d.id === props.dbId);
  const [tag, setTag] = useState<string>(db?.tag ?? "");
  const [ddlViaChanges, setDdlViaChanges] = useState(!!db?.ddl_via_changes);
  const [error, setError] = useState<string | null>(null);
  const close = () => app.showDialog(null);
  const save = async () => {
    try {
      await request("PUT", `/api/servers/${encodeURIComponent(props.serverId)}/databases/${encodeURIComponent(props.dbId)}/tag`,
        { tag: tag || null, ddl_via_changes: tag === "production" && ddlViaChanges });
      await app.reloadServers();
      app.invalidate(keys.server(props.serverId));
      close();
    } catch (e) { setError(errMsg(e)); }
  };
  return (
    <Modal title={t("Environment tag of {db}", { db: db?.name ?? "" })} onClose={close}
      footer={<>
        {error && <span className="err">{error}</span>}
        <button className="btn" onClick={close}>{t("Cancel")}</button>
        <button className="btn primary" onClick={save}>{t("Save")}</button>
      </>}>
      <fieldset className="plain" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="muted">{t("Shown next to the database in the Object Explorer and the Query Tool.")}</legend>
        <label style={{ display: "block", margin: "6px 0" }}>
          <input type="radio" name="dbtag" checked={!tag} onChange={() => setTag("")} /> {t("No tag")}</label>
        {DB_TAGS.map((tg) => (
          <label key={tg} style={{ display: "block", margin: "6px 0" }}>
            <input type="radio" name="dbtag" checked={tag === tg} onChange={() => setTag(tg)} /> {t(TAG_NAMES[tg])}{" "}
            <span className={tagBadge(tg)!.cls}>{tagBadge(tg)!.text}</span>
          </label>
        ))}
      </fieldset>
      {tag === "production" && <>
        <p className="muted">{t("On production, statements and edits that change data or metadata ask for a confirmation first, in the web UI, the VS Code extension and the API.")}</p>
        <label style={{ display: "block" }}>
          <input type="checkbox" checked={ddlViaChanges} onChange={(e) => setDdlViaChanges(e.target.checked)} />{" "}
          {t("Metadata changes (DDL) only through approved change requests")}
        </label>
      </>}
    </Modal>
  );
}

export function openTagDialog(app: AppApi, sid: string, dbid: string) {
  app.showDialog(<TagDialog serverId={sid} dbId={dbid} />);
}

registerMenu((app: AppApi, sel: Selection): MenuItem[] => {
  if (sel.kind !== "database" || !sel.dbId) return [];
  const sid = sel.serverId, dbid = sel.dbId;
  return [{ label: t("Environment tag…"), onClick: () => openTagDialog(app, sid, dbid) }];
});

function QueryToolTag(props: { serverId: string; dbId: string }) {
  const app = useApp();
  const db = app.servers.find((s) => s.id === props.serverId)?.databases.find((d) => d.id === props.dbId);
  const b = tagBadge(db?.tag);
  if (!b) return null;
  const title = db?.tag === "production"
    ? t("Production: changes ask for a confirmation") + (db.ddl_via_changes ? " · " + t("DDL only through change requests") : "")
    : b.title;
  return <span className={b.cls} title={title} role="note" aria-label={title}>{b.text}</span>;
}

registerQueryToolAction({ id: "dbtag", render: (ctx) => <QueryToolTag serverId={ctx.serverId} dbId={ctx.dbId} /> });
