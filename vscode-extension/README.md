# fbadmin for VS Code

A thin client to an [fbadmin](https://github.com/mariuz/fbadmin) server, the web admin for Firebird:

- **Servers view**: the servers, databases and objects registered in fbadmin
- **Run the selection** (`Ctrl+Enter` / `Cmd+Enter`) or the whole SQL editor; results beside the editor,
  errors underlined where Firebird reports them
- **Open DDL** of any object in the editor
- Autocommit, or keep a transaction open and **Commit** / **Rollback**

Set `fbadmin.url` (default `http://127.0.0.1:5050`). For an fbadmin in server mode, create an API token in
fbadmin and run **fbadmin: Set API token**.

Documentation: [docs/VSCODE.md](https://github.com/mariuz/fbadmin/blob/main/docs/VSCODE.md). License: see LICENSE.
