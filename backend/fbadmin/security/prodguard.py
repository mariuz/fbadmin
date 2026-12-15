"""Production guard: databases tagged ``production`` ask before changing anything.

A database registration carries an environment tag (``store.DatabaseEntry.tag``): production,
staging, test or development. The tag is shown in the UI; on ``production`` the security
middleware checks requests that change data or metadata before they reach Firebird:

* SQL scripts (Query Tool sessions and ``/execute``, used by the object dialogs and designers),
  grid edits, object drops and data-compare syncs that change data or metadata are refused with
  HTTP 409 ``{"code": "production_confirm"}`` unless the request carries the header
  ``X-Fbadmin-Confirm-Production: <database id>``. The web UI asks the user and sends it again;
  scripts and API clients have to send it on purpose. Queries never need it.
* With ``ddl_via_changes``, DDL is refused (HTTP 403 ``production_ddl_change_request``), with or
  without the header: metadata changes then go through approved change requests, which run
  their SQL in fbadmin itself and do not pass through these endpoints.

This is a guard against mistakes, not a permission: who may change what is decided by the
permissions (security/access.py) and read-only servers (security/readonly.py).
"""

from __future__ import annotations

import json
import re
from typing import Any

from ..sqlsplit import split_sql
from .readonly import category

TAGS = ("production", "staging", "test", "development")
HEADER = "x-fbadmin-confirm-production"

_SESS = re.compile(r"^/api/query/sessions/([^/]+)/execute$")
_DB = re.compile(r"^/api/servers/([^/]+)/databases/([^/]+)(/.*)$")
_GRID = re.compile(r"^/tables/([^/]+)/data$")
_DROP = re.compile(r"^/objects/([^/]+)/([^/]+)$")
_SYNC = re.compile(r"^/datacompare/[^/]+/apply$")


def _one_line(sql: str, n: int = 160) -> str:
    s = " ".join(sql.split())
    return s if len(s) <= n else s[: n - 1] + "…"


def changes_in(sql: str) -> tuple[list[str], list[str]]:
    """(DDL statements, DML statements) of a script; queries and transaction control are not listed.
    ``EXECUTE PROCEDURE`` / ``EXECUTE BLOCK`` count as DML: they may write."""
    ddl: list[str] = []
    dml: list[str] = []
    for st in split_sql(sql or ""):
        cat = category(st.sql)
        if cat == "DDL":
            ddl.append(st.sql)
        elif cat == "DML":
            dml.append(st.sql)
    return ddl, dml


def _target(st, path: str) -> tuple[str, str, str] | None:
    """(server id, database id, rest of the path) of a guarded request, else None."""
    m = _SESS.match(path)
    if m:
        try:
            sess = st.manager.session(m.group(1), touch=False)
        except Exception:  # noqa: BLE001 - unknown session: the endpoint answers
            return None
        return sess.server_id, sess.db_id, "/execute"
    m = _DB.match(path)
    if m:
        return m.group(1), m.group(2), m.group(3)
    return None


def check(st, method: str, path: str, headers: dict[str, str], body: bytes) -> tuple[int, dict[str, Any]] | None:
    """(HTTP status, JSON body) when the request must be refused, else None."""
    if method in ("GET", "HEAD", "OPTIONS"):
        return None
    tgt = _target(st, path)
    if tgt is None:
        return None
    sid, dbid, rest = tgt
    try:
        db = st.store.get_database(sid, dbid)
    except KeyError:
        return None
    if getattr(db, "tag", None) != "production":
        return None

    ddl: list[str] = []
    dml: list[str] = []
    if rest == "/execute" and method == "POST":
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            return None
        ddl, dml = changes_in(data.get("sql") if isinstance(data, dict) else "")
    elif (m := _GRID.match(rest)) and method == "POST":
        dml = [f"-- edit rows of {m.group(1)}"]
    elif (m := _DROP.match(rest)) and method == "DELETE":
        kind = {"indices": "INDEX", "local_temporary_tables": "TABLE"}.get(m.group(1), m.group(1).rstrip("s").upper())
        ddl = [f"DROP {kind} {m.group(2)}"]
    elif _SYNC.match(rest) and method == "POST":
        dml = ["-- apply the data compare differences"]
    if not ddl and not dml:
        return None

    if ddl and db.ddl_via_changes:
        return 403, {
            "code": "production_ddl_change_request",
            "detail": f"{db.name} is tagged production: metadata changes (DDL) go through a change request "
                      f"(refused: {_one_line(ddl[0], 120)})",
            "server_id": sid, "database_id": dbid,
        }
    if headers.get(HEADER, "") == dbid:
        return None
    stmts = ddl + dml
    return 409, {
        "code": "production_confirm",
        "detail": f"{db.name} is tagged production: confirm {len(stmts)} statement(s) that change "
                  f"{'metadata and data' if ddl and dml else 'metadata' if ddl else 'data'} "
                  f"(send X-Fbadmin-Confirm-Production: {dbid})",
        "server_id": sid, "database_id": dbid, "database": db.name,
        "ddl": len(ddl), "dml": len(dml), "statements": [_one_line(s) for s in stmts[:5]],
    }
