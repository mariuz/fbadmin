import { useEffect, useState } from "react";
import { api } from "../../api";
import { errMsg, useApp } from "../../context";
import { Modal } from "../../components/Modal";
import { serverExport, type ServerExportFormat } from "../result-export/api";
import { t } from "../../i18n";

export function ExportDialog(props: { serverId: string; dbId: string; table?: string }) {
  const app = useApp();
  const [source, setSource] = useState<"table" | "query">("table");
  const [table, setTable] = useState(props.table ?? "");
  const [tables, setTables] = useState<string[]>(props.table ? [props.table] : []);
  const [sql, setSql] = useState("");
  const [format, setFormat] = useState("csv");
  const [delimiter, setDelimiter] = useState(",");
  const [header, setHeader] = useState(true);
  const [tableName, setTableName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => app.showDialog(null);

  useEffect(() => {
    Promise.all([api.objects(props.serverId, props.dbId, "tables"), api.objects(props.serverId, props.dbId, "views")])
      .then(([tb, v]) => setTables([...tb, ...v].map((x) => x.name).sort()))
      .catch(() => undefined);
  }, []);

  const run = async () => {
    setError(null);
    setBusy(true);
    try {
      if (source === "table" && !table) throw new Error(t("Choose a table"));
      // the server streams the rows to a browser download as it fetches them (read-only transaction)
      await serverExport(props.serverId, props.dbId, {
        ...(source === "table" ? { table } : { sql }), format: format as ServerExportFormat, delimiter, header,
        name: (format === "sql" && tableName) || (source === "table" ? table : "query"),
      });
      close();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={t("Export data")} onClose={close}
      footer={<>
        {error && <span className="err">{error}</span>}
        <button className="btn" onClick={close}>{t("Cancel")}</button>
        <button className="btn primary" disabled={busy} onClick={run}>{t("Export")}</button>
      </>}>
      <div className="form">
        <label className="l">{t("Source")}</label>
        <div className="seg">
          <button className={source === "table" ? "on" : ""} onClick={() => setSource("table")}>{t("Table or view")}</button>
          <button className={source === "query" ? "on" : ""} onClick={() => setSource("query")}>{t("Query")}</button>
        </div>
        {source === "table" ? (<>
          <label className="l">{t("Table")}</label>
          <select className="text" value={table} onChange={(e) => setTable(e.target.value)}>
            <option value="">{t("— choose —")}</option>
            {tables.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </>) : (<>
          <label className="l">SELECT</label>
          <textarea className="text" rows={5} style={{ fontFamily: "var(--mono)" }} value={sql} onChange={(e) => setSql(e.target.value)} placeholder="SELECT * FROM ..." />
        </>)}
        <label className="l">{t("Format")}</label>
        <select className="text" value={format} onChange={(e) => setFormat(e.target.value)}>
          <option value="csv">CSV</option><option value="json">JSON</option><option value="xlsx">{t("Excel (XLSX)")}</option><option value="sql">{t("SQL INSERT statements")}</option>
        </select>
        {format === "csv" && (<>
          <label className="l">{t("Delimiter")}</label>
          <select className="text" value={delimiter} onChange={(e) => setDelimiter(e.target.value)}>
            <option value=",">,</option><option value=";">;</option><option value={"\t"}>{t("tab")}</option><option value="|">|</option>
          </select>
          <span /><label className="check"><input type="checkbox" checked={header} onChange={(e) => setHeader(e.target.checked)} /> {t("Header row")}</label>
        </>)}
        {format === "sql" && (<>
          <label className="l">INSERT INTO</label>
          <input className="text" value={tableName} placeholder={source === "table" ? table || t("table name") : "QUERY_RESULT"} onChange={(e) => setTableName(e.target.value)} />
        </>)}
        <span /><span className="muted">{t("Rows are streamed from the server, so large tables export without loading them in the browser.")}</span>
      </div>
    </Modal>
  );
}
