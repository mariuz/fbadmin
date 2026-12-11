/**
 * fbadmin for VS Code (milestone 2.8): a thin client to an fbadmin server.
 *
 * - the fbadmin view lists the servers, databases and objects registered in fbadmin;
 * - an object opens its DDL in an SQL editor; "New SQL editor" opens an empty one;
 * - an SQL editor is bound to a database (status bar); Ctrl+Enter runs the selection (or the whole
 *   editor) through an fbadmin query session and shows the results beside it; errors are marked in
 *   the editor; with auto-commit off, "Commit" and "Rollback" end the transaction.
 *
 * Everything goes through fbadmin's REST API, with fbadmin's permissions, read-only servers and audit.
 */
import * as vscode from "vscode";
import { FbadminClient, FbadminError, OBJECT_TYPES, errorLocation, productionConfirm, type ProductionConfirm, type ScriptResult,
  type ServerInfo } from "./client";
import { renderResults } from "./results";

const TOKEN_KEY = "fbadmin.apiToken";

interface Binding { sid: string; dbid: string; label: string }

type Node =
  | { kind: "message"; text: string; detail?: string; command?: vscode.Command }
  | { kind: "server"; server: ServerInfo }
  | { kind: "database"; server: ServerInfo; sid: string; dbid: string; name: string; path: string; tag?: string | null }
  | { kind: "folder"; sid: string; dbid: string; dbLabel: string; otype: string; label: string; count?: number }
  | { kind: "object"; sid: string; dbid: string; dbLabel: string; otype: string; name: string; schema?: string | null };

let client: FbadminClient | null = null;
let clientError: string | null = null;
const bindings = new Map<string, Binding>();
const sessions = new Map<string, { session: string; dbKey: string }>();
let lastResult: ScriptResult | null = null;

function cfg() {
  return vscode.workspace.getConfiguration("fbadmin");
}

async function makeClient(ctx: vscode.ExtensionContext): Promise<void> {
  try {
    const token = await ctx.secrets.get(TOKEN_KEY);
    client = new FbadminClient(cfg().get<string>("url") || "http://127.0.0.1:5050", token);
    clientError = null;
  } catch (e) {
    client = null;
    clientError = (e as Error).message;
  }
}

function needClient(): FbadminClient {
  if (!client) throw new FbadminError(clientError ?? "Set the fbadmin URL (setting fbadmin.url)", 0);
  return client;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// ------------------------------------------------------------------ tree
class Explorer implements vscode.TreeDataProvider<Node> {
  private changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  servers: ServerInfo[] = [];

  refresh() { this.changed.fire(undefined); }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case "message": {
        const it = new vscode.TreeItem(n.text, vscode.TreeItemCollapsibleState.None);
        it.tooltip = n.detail;
        it.iconPath = new vscode.ThemeIcon("info");
        it.command = n.command;
        return it;
      }
      case "server": {
        const s = n.server;
        const it = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.Collapsed);
        it.description = `${s.host}${s.port && s.port !== 3050 ? `:${s.port}` : ""}${s.read_only ? " · read-only" : ""}`;
        it.iconPath = new vscode.ThemeIcon("server");
        it.contextValue = "server";
        return it;
      }
      case "database": {
        const it = new vscode.TreeItem(n.name, vscode.TreeItemCollapsibleState.Collapsed);
        it.tooltip = n.tag ? `${n.path} (${n.tag})` : n.path;
        if (n.tag) it.description = n.tag === "production" ? "PROD" : n.tag;
        it.iconPath = n.tag === "production"
          ? new vscode.ThemeIcon("database", new vscode.ThemeColor("errorForeground")) : new vscode.ThemeIcon("database");
        it.contextValue = "database";
        return it;
      }
      case "folder": {
        const it = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed);
        if (n.count !== undefined) it.description = String(n.count);
        it.iconPath = new vscode.ThemeIcon("folder");
        it.contextValue = "folder";
        return it;
      }
      case "object": {
        const label = n.schema && n.schema !== "PUBLIC" ? `${n.schema}.${n.name}` : n.name;
        const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
        it.iconPath = new vscode.ThemeIcon(n.otype === "tables" ? "table" : n.otype === "views" ? "eye"
          : n.otype === "procedures" || n.otype === "functions" || n.otype === "packages" ? "symbol-method" : "symbol-field");
        it.contextValue = "object";
        it.command = { command: "fbadmin.openDdl", title: "Open DDL", arguments: [n] };
        return it;
      }
    }
  }

  async getChildren(n?: Node): Promise<Node[]> {
    try {
      if (!n) {
        const c = needClient();
        this.servers = await c.servers();
        if (!this.servers.length) {
          return [{ kind: "message", text: "No servers registered in fbadmin", detail: c.base,
            command: { command: "fbadmin.openWeb", title: "Open fbadmin" } }];
        }
        return this.servers.map((server) => ({ kind: "server", server }));
      }
      if (n.kind === "server") {
        return n.server.databases.map((d) => ({ kind: "database", server: n.server, sid: n.server.id, dbid: d.id, name: d.name, path: d.path, tag: d.tag }));
      }
      if (n.kind === "database") {
        const dbLabel = `${n.server.name} / ${n.name}`;
        let counts: Record<string, number> | null = null;
        try { counts = (await needClient().info(n.sid, n.dbid)).counts; } catch (e) {
          return [{ kind: "message", text: `Cannot open the database: ${errText(e)}`, detail: errText(e) }];
        }
        return OBJECT_TYPES.filter((t) => counts?.[t.type] === undefined ? !["local_temporary_tables", "tablespaces"].includes(t.type) : counts[t.type] > 0
          || ["tables", "views", "procedures", "functions", "triggers", "sequences"].includes(t.type))
          .map((t) => ({ kind: "folder", sid: n.sid, dbid: n.dbid, dbLabel, otype: t.type, label: t.label, count: counts?.[t.type] }));
      }
      if (n.kind === "folder") {
        const rows = await needClient().objects(n.sid, n.dbid, n.otype);
        return rows.map((r) => ({ kind: "object", sid: n.sid, dbid: n.dbid, dbLabel: n.dbLabel, otype: n.otype, name: String(r.name),
          schema: (r.schema as string | null | undefined) ?? null }));
      }
      return [];
    } catch (e) {
      return [{ kind: "message", text: errText(e), detail: client?.base,
        command: { command: "fbadmin.configure", title: "Configure" } }];
    }
  }
}

// ------------------------------------------------------------------ editors and databases
function dbLabel(explorer: Explorer, sid: string, dbid: string): string {
  const s = explorer.servers.find((x) => x.id === sid);
  const d = s?.databases.find((x) => x.id === dbid);
  return s && d ? `${s.name} / ${d.name}` : `${sid}/${dbid}`;
}

async function pickDatabase(explorer: Explorer): Promise<Binding | undefined> {
  const servers = await needClient().servers();
  explorer.servers = servers;
  const items = servers.flatMap((s) => s.databases.map((d) => ({
    label: d.name, description: s.name, detail: d.path, binding: { sid: s.id, dbid: d.id, label: `${s.name} / ${d.name}` },
  })));
  if (!items.length) throw new FbadminError("No databases are registered in fbadmin", 0);
  return (await vscode.window.showQuickPick(items, { placeHolder: "Database to run this editor's SQL on" }))?.binding;
}

async function openSqlEditor(content: string, b: Binding): Promise<vscode.TextEditor> {
  const doc = await vscode.workspace.openTextDocument({ language: "sql", content });
  bindings.set(doc.uri.toString(), b);
  return vscode.window.showTextDocument(doc, { preview: false });
}

async function closeSession(uri: string) {
  const s = sessions.get(uri);
  sessions.delete(uri);
  if (s && client) await client.closeSession(s.session);
}

// ------------------------------------------------------------------ activation
/** What activate() returns: used by the extension-host tests (tests/e2e). */
export interface FbadminApi {
  explorer: { getChildren(n?: Node): Promise<Node[]> };
  lastResult(): ScriptResult | null;
  binding(uri: vscode.Uri): Binding | undefined;
  ready: Promise<void>;
}

/** fbadmin's production guard: ask before running changes on a database tagged production (DDL: type its name). */
async function confirmOnProduction(pc: ProductionConfirm): Promise<boolean> {
  const what = pc.ddl && pc.dml ? "metadata and data" : pc.ddl ? "metadata" : "data";
  const more = pc.ddl + pc.dml - pc.statements.length;
  const run = `Run on ${pc.database}`;
  const choice = await vscode.window.showWarningMessage(`${pc.database} is tagged production. Change its ${what}?`,
    { modal: true, detail: pc.statements.join("\n") + (more > 0 ? `\n…and ${more} more` : "") }, run);
  if (choice !== run) return false;
  if (!pc.ddl) return true;
  const typed = await vscode.window.showInputBox({
    title: `Change the metadata of ${pc.database} (production)`, prompt: "Type the database name to confirm",
    placeHolder: pc.database, ignoreFocusOut: true,
    validateInput: (v) => (v.trim() === pc.database ? null : `Type ${pc.database}`),
  });
  return typed?.trim() === pc.database;
}

export function activate(ctx: vscode.ExtensionContext): FbadminApi {
  const explorer = new Explorer();
  const diagnostics = vscode.languages.createDiagnosticCollection("fbadmin");
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "fbadmin.chooseDatabase";
  let panel: vscode.WebviewPanel | null = null;

  const updateStatus = () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed || ed.document.languageId !== "sql") { status.hide(); return; }
    const b = bindings.get(ed.document.uri.toString());
    const tx = sessions.get(ed.document.uri.toString());
    status.text = `$(database) ${b ? b.label : "fbadmin: choose a database"}`;
    status.tooltip = b ? `SQL in this editor runs on ${b.label}${tx ? " (session open)" : ""}. Click to change.` : "Choose the fbadmin database this editor runs on";
    status.show();
  };

  const run = (name: string, fn: (...a: any[]) => Promise<unknown>) =>
    ctx.subscriptions.push(vscode.commands.registerCommand(name, async (...a: any[]) => {
      try { await fn(...a); } catch (e) { vscode.window.showErrorMessage(`fbadmin: ${errText(e)}`); }
    }));

  const sessionFor = async (uri: string, b: Binding, fresh = false): Promise<string> => {
    const key = `${b.sid}/${b.dbid}`;
    const cur = sessions.get(uri);
    if (cur && cur.dbKey === key && !fresh) return cur.session;
    if (cur) await closeSession(uri);
    const session = await needClient().openSession(b.sid, b.dbid);
    sessions.set(uri, { session, dbKey: key });
    return session;
  };

  run("fbadmin.refresh", async () => explorer.refresh());
  run("fbadmin.configure", async () => {
    const url = await vscode.window.showInputBox({ prompt: "URL of the fbadmin server", value: cfg().get<string>("url"),
      placeHolder: "http://127.0.0.1:5050" });
    if (url === undefined) return;
    await cfg().update("url", url.trim(), vscode.ConfigurationTarget.Global);
  });
  run("fbadmin.setToken", async () => {
    const token = await vscode.window.showInputBox({ prompt: "fbadmin API token (fbadmin → Settings → API tokens). Stored in VS Code's secret storage.",
      password: true, ignoreFocusOut: true });
    if (!token) return;
    await ctx.secrets.store(TOKEN_KEY, token.trim());
    await makeClient(ctx);
    explorer.refresh();
  });
  run("fbadmin.clearToken", async () => {
    await ctx.secrets.delete(TOKEN_KEY);
    await makeClient(ctx);
    explorer.refresh();
  });
  run("fbadmin.openWeb", async () => { await vscode.env.openExternal(vscode.Uri.parse(needClient().base)); });

  run("fbadmin.openDdl", async (n: Extract<Node, { kind: "object" }>) => {
    const o = await needClient().object(n.sid, n.dbid, n.otype, n.name, n.schema);
    await openSqlEditor(`-- ${n.dbLabel}: ${o.type ?? n.otype} ${o.name ?? n.name}\n${o.ddl || "-- no DDL"}\n`,
      { sid: n.sid, dbid: n.dbid, label: n.dbLabel });
    updateStatus();
  });
  run("fbadmin.newQuery", async (n?: Extract<Node, { kind: "database" }>) => {
    const b = n ? { sid: n.sid, dbid: n.dbid, label: `${n.server.name} / ${n.name}` } : await pickDatabase(explorer);
    if (!b) return;
    await openSqlEditor("", b);
    updateStatus();
  });
  run("fbadmin.chooseDatabase", async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    const b = await pickDatabase(explorer);
    if (!b) return;
    await closeSession(ed.document.uri.toString());
    bindings.set(ed.document.uri.toString(), b);
    updateStatus();
  });

  run("fbadmin.runSelection", async () => {
    const ed = vscode.window.activeTextEditor;
    if (!ed) return;
    const uri = ed.document.uri.toString();
    let b = bindings.get(uri);
    if (!b) {
      b = await pickDatabase(explorer);
      if (!b) return;
      bindings.set(uri, b);
      updateStatus();
    }
    const sel = ed.selection;
    const range = sel.isEmpty ? new vscode.Range(0, 0, ed.document.lineCount, 0) : new vscode.Range(sel.start, sel.end);
    const sql = ed.document.getText(range);
    if (!sql.trim()) return;
    const c = needClient();
    const opts = { autocommit: cfg().get<boolean>("autocommit", true), maxRows: cfg().get<number>("maxRows", 500) };
    diagnostics.delete(ed.document.uri);
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Running on ${b.label}…`, cancellable: true },
      async (_p, token) => {
        let session = await sessionFor(uri, b!);
        token.onCancellationRequested(() => { c.cancel(session).catch(() => undefined); });
        const exec = async (confirmProduction?: string) => {
          try {
            return await c.execute(session, sql, { ...opts, confirmProduction });
          } catch (e) {
            if (e instanceof FbadminError && e.status === 404) { // the session expired on the server: open a new one
              session = await sessionFor(uri, b!, true);
              return await c.execute(session, sql, { ...opts, confirmProduction });
            }
            throw e;
          }
        };
        try {
          return await exec();
        } catch (e) {
          const pc = productionConfirm(e);
          if (!pc || !(await confirmOnProduction(pc))) throw pc
            ? new FbadminError(`Not run: cancelled on the production database ${pc.database}`, 409, "production_cancelled") : e;
          return await exec(pc.database_id);
        }
      });
    if (res.error) {
      const at = errorLocation(res.error, range.start.line, range.start.character);
      const line = Math.min(at.line, ed.document.lineCount - 1);
      const end = ed.document.lineAt(line).range.end;
      diagnostics.set(ed.document.uri, [new vscode.Diagnostic(new vscode.Range(line, Math.min(at.character, end.character), line, end.character),
        res.error.message, vscode.DiagnosticSeverity.Error)]);
    }
    if (!panel) {
      panel = vscode.window.createWebviewPanel("fbadminResults", "fbadmin results", { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
        { enableScripts: false, retainContextWhenHidden: true });
      panel.onDidDispose(() => { panel = null; });
    } else {
      panel.reveal(vscode.ViewColumn.Beside, true);
    }
    lastResult = res;
    panel.webview.html = renderResults(res, b.label);
    updateStatus();
  });

  const endTx = (commit: boolean) => async () => {
    const ed = vscode.window.activeTextEditor;
    const s = ed && sessions.get(ed.document.uri.toString());
    if (!s) { vscode.window.showInformationMessage("fbadmin: no open session for this editor"); return; }
    await (commit ? needClient().commit(s.session) : needClient().rollback(s.session));
    vscode.window.setStatusBarMessage(commit ? "fbadmin: committed" : "fbadmin: rolled back", 3000);
  };
  run("fbadmin.commit", endTx(true));
  run("fbadmin.rollback", endTx(false));

  ctx.subscriptions.push(
    vscode.window.registerTreeDataProvider("fbadmin.explorer", explorer),
    diagnostics, status,
    vscode.window.onDidChangeActiveTextEditor(updateStatus),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      const uri = doc.uri.toString();
      bindings.delete(uri);
      diagnostics.delete(doc.uri);
      void closeSession(uri);
    }),
    vscode.workspace.onDidChangeConfiguration(async (e) => {
      if (e.affectsConfiguration("fbadmin.url")) {
        for (const uri of [...sessions.keys()]) await closeSession(uri);
        await makeClient(ctx);
        explorer.refresh();
      }
    }),
  );
  const ready = makeClient(ctx).then(() => { explorer.refresh(); updateStatus(); });
  return { explorer, lastResult: () => lastResult, binding: (uri) => bindings.get(uri.toString()), ready };
}

export async function deactivate() {
  for (const uri of [...sessions.keys()]) await closeSession(uri);
}
