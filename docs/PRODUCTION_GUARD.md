# Database tags and the production guard

Tag each registered database with its environment — **production**, **staging**, **test** or
**development** — so it is obvious where a statement is about to run. On databases tagged
production, fbadmin asks before anything that changes data or metadata.

![Confirmation before an INSERT on a database tagged production](screenshots/production-guard.png)

## Tag a database

Right-click a database in the Object Explorer and choose **Environment tag…**. The tag is shown
next to the database in the Object Explorer and in the Query Tool's toolbar (`PROD`, `STAGING`,
`TEST`, `DEV`), and in the Servers view of the [VS Code extension](VSCODE.md).

In server mode, tagging a database needs the *admin* level on it
([permissions](PERMISSIONS.md)); fbadmin administrators are not needed for databases of shared
servers. Every change of a tag is written to the audit log. Through the API:

```http
PUT /api/servers/{server_id}/databases/{database_id}/tag
{"tag": "production", "ddl_via_changes": false}
```

`{"tag": null}` removes the tag.

## What the guard checks

On a database tagged production, these requests are stopped until they are confirmed:

| Request | Counts as |
|---|---|
| SQL from the Query Tool, notebooks, the object dialogs and designers (`execute`): `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `EXECUTE PROCEDURE`, `EXECUTE BLOCK` | data change (DML) |
| SQL: `CREATE`, `ALTER`, `DROP`, `RECREATE`, `COMMENT`, `GRANT`, `REVOKE`, `SET GENERATOR`, ... | metadata change (DDL) |
| Saving edits in the data grid | DML |
| Dropping an object from the Object Explorer | DDL |
| Applying the differences of a data compare | DML |

Queries (`SELECT`, `WITH`) and `COMMIT` / `ROLLBACK` never ask.

**In the web UI** a dialog lists the statements. For DML one click on **Run on ⟨database⟩**
confirms; for DDL you also type the database's name. **Cancel** runs nothing.

**In the VS Code extension** a modal dialog asks the same (DDL: type the name).

**In the Query Tool** a production database also always opens with auto-commit off, so a confirmed change
still waits for **Commit** ([Transactions](QUERY_TOOL.md#transactions)).

**API clients and scripts** get HTTP 409 with `"code": "production_confirm"`, the statements and
counts, and repeat the request with the header `X-Fbadmin-Confirm-Production: <database id>`
to confirm. The header names one database, so a client cannot confirm everything blindly.
The [MCP server](MCP.md) does not confirm: an AI assistant cannot change a production database.

The guard is a seat belt against mistakes, not a permission. Who may change what is decided by
[permissions](PERMISSIONS.md) and [read-only servers](SECURITY.md).

## DDL only through change requests

Tick **Metadata changes (DDL) only through approved change requests** in the tag dialog to refuse
DDL on the production database outright (HTTP 403, `production_ddl_change_request`), confirmed or
not. Data changes still ask for a confirmation. In the Query Tool, the refused script can be sent
straight to **Propose as a change request…**; approved [change requests](CHANGE_REQUESTS.md) are
applied by fbadmin and are not affected by the guard.

## Not covered

Maintenance tasks (sweep, backup and restore, shutdown, ...), schema imports and copies,
migrations, scheduled notebook runs and replication setup have their own dialogs and confirmations and are not checked by
the guard.
