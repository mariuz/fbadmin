/**
 * Import connections from FlameRobin and DBeaver (milestone 2.8; backend: api/import_connections.py).
 * The file is read in the browser and parsed on the server; passwords never come back to the browser.
 */
import { useEffect, useState } from "react";
import { request } from "../../api";
import { errMsg, useApp, type AppApi } from "../../context";
import { Modal } from "../../components/Modal";
import { IconUpload } from "../../components/Icons";
import { t } from "../../i18n";

interface LocalFile { format: "flamerobin" | "dbeaver"; path: string; credentials?: string }
interface PlannedServer {
  name: string; host: string; port: number; user: string; group: string;
  databases: { name: string; path: string }[];
  notes: string[]; has_password: boolean; existing_server: string | null; new_databases: number;
}
interface Source { format?: string; content?: string; credentials?: string; path?: string; include_passwords: boolean }

const iapi = {
  local: () => request<{ available: boolean; files: LocalFile[] }>("GET", "/api/import-connections/local"),
  preview: (s: Source) => request<{ servers: PlannedServer[] }>("POST", "/api/import-connections/preview", s),
  apply: (s: Source & { servers: number[] }) =>
    request<{ servers_created: number; servers_updated: number; databases_added: number }>("POST", "/api/import-connections/apply", s),
};

const TOOL = { flamerobin: "FlameRobin", dbeaver: "DBeaver" } as const;

function readText(f: File): Promise<string> {
  return f.text();
}
async function readBase64(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function ImportDialog() {
  const app = useApp();
  const [local, setLocal] = useState<LocalFile[]>([]);
  const [choice, setChoice] = useState<string>("upload"); // a local path, or "upload"
  const [file, setFile] = useState<File | null>(null);
  const [cred, setCred] = useState<File | null>(null);
  const [passwords, setPasswords] = useState(false);
  const [plan, setPlan] = useState<PlannedServer[] | null>(null);
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => app.showDialog(null);

  useEffect(() => {
    iapi.local().then((r) => {
      setLocal(r.files);
      if (r.files.length) setChoice(r.files[0].path);
    }).catch(() => { /* server mode or older backend: upload only */ });
  }, []);

  const source = async (): Promise<Source> => {
    if (choice !== "upload") return { path: choice, include_passwords: passwords };
    if (!file) throw new Error(t("Choose a file"));
    return {
      format: "auto", content: await readText(file), include_passwords: passwords,
      credentials: passwords && cred ? await readBase64(cred) : undefined,
    };
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try { await fn(); } catch (e) { setError(errMsg(e)); } finally { setBusy(false); }
  };
  const preview = () => run(async () => {
    const r = await iapi.preview(await source());
    setPlan(r.servers);
    setPicked(new Set(r.servers.map((s, i) => (s.new_databases > 0 ? i : -1)).filter((i) => i >= 0)));
  });
  const apply = () => run(async () => {
    const r = await iapi.apply({ ...(await source()), servers: [...picked] });
    await app.reloadServers();
    app.toast(t("Imported: {servers} new server(s), {databases} database(s)", { servers: r.servers_created, databases: r.databases_added }));
    close();
  });
  const isDbeaver = choice === "upload" ? !!file && file.name.toLowerCase().endsWith(".json")
    : local.find((f) => f.path === choice)?.format === "dbeaver";
  const toggle = (i: number) => setPicked((p) => { const n = new Set(p); if (n.has(i)) n.delete(i); else n.add(i); return n; });

  return (
    <Modal wide title={t("Import connections")} onClose={close}
      footer={<>
        {error && <span className="err">{error}</span>}
        <button className="btn" onClick={close}>{t("Cancel")}</button>
        {!plan
          ? <button className="btn primary" disabled={busy || (choice === "upload" && !file)} onClick={preview}>{t("Preview")}</button>
          : <>
            <button className="btn" onClick={() => setPlan(null)}>{t("Back")}</button>
            <button className="btn primary" disabled={busy || !picked.size} onClick={apply}>{t("Import {n} server(s)", { n: picked.size })}</button>
          </>}
      </>}>
      {!plan ? (
        <div className="form">
          <span />
          <span className="muted">{t("Servers and databases registered in FlameRobin (fr_databases.conf) or DBeaver (data-sources.json). Databases are grouped into one server per host, port and user.")}</span>
          <label className="l">{t("Source")}</label>
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {local.map((f) => (
              <label key={f.path} className="check" title={f.path}>
                <input type="radio" name="imp-src" checked={choice === f.path} onChange={() => setChoice(f.path)} />{" "}
                {TOOL[f.format]} <span className="muted mono" style={{ fontSize: 11 }}>{f.path}</span>
              </label>
            ))}
            <label className="check">
              <input type="radio" name="imp-src" checked={choice === "upload"} onChange={() => setChoice("upload")} /> {t("A file…")}
            </label>
          </div>
          {choice === "upload" && <>
            <label className="l" htmlFor="imp-file">{t("Settings file")}</label>
            <input id="imp-file" type="file" accept=".conf,.xml,.json" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </>}
          <span />
          <label className="check"><input type="checkbox" checked={passwords} onChange={(e) => setPasswords(e.target.checked)} /> {t("Import saved passwords")}</label>
          {passwords && <>
            <span />
            <span className="muted" style={{ fontSize: 12 }}>{t("Only passwords the tool stores readably: FlameRobin's unencrypted ones, DBeaver's credentials-config.json. They are saved like any other server password.")}</span>
            {choice === "upload" && isDbeaver && <>
              <label className="l" htmlFor="imp-cred">{t("DBeaver credentials")}</label>
              <input id="imp-cred" type="file" accept=".json" onChange={(e) => setCred(e.target.files?.[0] ?? null)} />
            </>}
          </>}
        </div>
      ) : (
        <div className="grid-wrap" style={{ maxHeight: 420 }}>
          <table className="grid">
            <thead><tr>
              <th /><th>{t("Server")}</th><th>{t("Host")}</th><th>{t("User")}</th><th>{t("Databases")}</th><th>{t("Password")}</th><th>{t("Notes")}</th>
            </tr></thead>
            <tbody>
              {plan.map((s, i) => (
                <tr key={i}>
                  <td><input type="checkbox" aria-label={s.name} checked={picked.has(i)} onChange={() => toggle(i)} /></td>
                  <td>{s.existing_server ? t("add to {name}", { name: s.existing_server }) : s.name}</td>
                  <td>{s.port === 3050 ? s.host : `${s.host}:${s.port}`}</td>
                  <td>{s.user}</td>
                  <td title={s.databases.map((d) => `${d.name}: ${d.path}`).join("\n")}>
                    {s.databases.map((d) => d.name).join(", ")}{s.existing_server && ` (${t("{n} new", { n: s.new_databases })})`}
                  </td>
                  <td>{s.has_password ? "✓" : "–"}</td>
                  <td className="muted" title={s.notes.join("\n")}>{s.notes.join("; ")}</td>
                </tr>
              ))}
              {!plan.length && <tr><td colSpan={7} className="muted">{t("No Firebird connections in this file")}</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}

/** The import button at the top of the Object Explorer (next to Register server; also in the phone drawer).
 * Not in the topbar: the desktop topbar is full at 1280 px. */
export function ImportButton({ app }: { app: AppApi }) {
  return (
    <button className="btn icon small" title={t("Import connections from FlameRobin or DBeaver")}
      aria-label={t("Import connections from FlameRobin or DBeaver")} onClick={() => openImportDialog(app)}><IconUpload size={13} /></button>
  );
}

export function openImportDialog(app: AppApi) {
  app.showDialog(<ImportDialog />);
}
