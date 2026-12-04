// Runs inside the VS Code extension host (see run.cjs): the tree, Open DDL, a new SQL editor bound to a
// database, Run with results and an error marked in the editor.
const assert = require("node:assert/strict");
const vscode = require("vscode");

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {
  await vscode.workspace.getConfiguration("fbadmin").update("url", process.env.FBADMIN_TEST_URL, vscode.ConfigurationTarget.Global);
  const ext = vscode.extensions.getExtension("mariuz.fbadmin");
  assert.ok(ext, "extension found");
  const api = await ext.activate();
  await api.ready;
  const cmds = await vscode.commands.getCommands(true);
  for (const c of ["fbadmin.runSelection", "fbadmin.openDdl", "fbadmin.newQuery", "fbadmin.commit", "fbadmin.setToken"]) {
    assert.ok(cmds.includes(c), c);
  }

  // tree: servers -> databases -> folders -> objects
  const servers = await api.explorer.getChildren();
  const server = servers.find((n) => n.kind === "server" && n.server.databases.length);
  assert.ok(server, "a server with a database: " + JSON.stringify(servers));
  const [db] = await api.explorer.getChildren(server);
  assert.equal(db.kind, "database");

  // a new SQL editor bound to the database; run it
  await vscode.commands.executeCommand("fbadmin.newQuery", db);
  let ed = vscode.window.activeTextEditor;
  assert.equal(ed.document.languageId, "sql");
  assert.equal(api.binding(ed.document.uri).dbid, db.dbid);
  await ed.edit((e) => e.insert(new vscode.Position(0, 0),
    "CREATE TABLE VSC_E2E (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(20));\nINSERT INTO VSC_E2E VALUES (1, 'one');\n"));
  await vscode.commands.executeCommand("fbadmin.runSelection");
  assert.equal(api.lastResult().error, null, JSON.stringify(api.lastResult().error));

  // run only the selection: a SELECT, then an error at line 2 of the selection
  const start = ed.document.lineCount - 1;
  await ed.edit((e) => e.insert(new vscode.Position(start, 0), "SELECT ID, NAME FROM VSC_E2E;\n  SELECT NOPE FROM VSC_E2E;\n"));
  ed.selection = new vscode.Selection(start, 0, start, 29);
  await vscode.commands.executeCommand("fbadmin.runSelection");
  assert.deepEqual(api.lastResult().results[0].rows, [[1, "one"]]);
  ed.selection = new vscode.Selection(start, 0, start + 2, 0);
  await vscode.commands.executeCommand("fbadmin.runSelection");
  assert.match(api.lastResult().error.message, /NOPE/);
  await wait(200);
  const diags = vscode.languages.getDiagnostics(ed.document.uri);
  assert.equal(diags.length, 1);
  assert.equal(diags[0].range.start.line, start + 1, "the error is on the second line of the selection");

  // Open DDL from the tree
  const folders = await api.explorer.getChildren(db);
  const tables = folders.find((n) => n.kind === "folder" && n.otype === "tables");
  const objs = await api.explorer.getChildren(tables);
  const t = objs.find((n) => n.kind === "object" && n.name === "VSC_E2E");
  assert.ok(t, JSON.stringify(objs.map((o) => o.name)));
  await vscode.commands.executeCommand("fbadmin.openDdl", t);
  ed = vscode.window.activeTextEditor;
  assert.match(ed.document.getText(), /CREATE TABLE ("?PUBLIC"?\.)?"?VSC_E2E/);
  assert.equal(api.binding(ed.document.uri).dbid, db.dbid);

  // clean up through a bound editor
  await ed.edit((e) => e.replace(new vscode.Range(0, 0, ed.document.lineCount, 0), "DROP TABLE VSC_E2E;\n"));
  ed.selection = new vscode.Selection(0, 0, 0, 0);
  await vscode.commands.executeCommand("fbadmin.runSelection");
  assert.equal(api.lastResult().error, null);
  console.log("fbadmin extension: all extension-host checks passed");
}

module.exports = { run };
