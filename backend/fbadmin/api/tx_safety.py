"""Transaction safety in the Query Tool (issue #20).

- ``GET /api/query/sessions/{sid}/state``: whether the session's transaction is open, and whether fbadmin rolled
  it back because it was idle (``FBADMIN_TRANSACTION_IDLE_TIMEOUT``). The Query Tool asks while a transaction is
  open, so its status bar does not claim a transaction that is gone.
- ``POST /api/query/sessions/{sid}/unfiltered``: the ``UPDATE`` and ``DELETE`` statements of a script that have no
  ``WHERE`` (nor ``ROWS``), with how many rows they would change, so the Query Tool can ask first.
"""

from __future__ import annotations

import re
from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel, Field

from ..query import end_transaction
from ..sqlsplit import split_sql, strip_comments
from .deps import get_state
from .query import idle_rollback_message

router = APIRouter(prefix="/api/query", tags=["query"])

COUNT_LIMIT = 100_000  # counting stops here: "more than 100,000 rows"

_IDENT = r'(?:"(?:[^"]|"")+"|[A-Za-z][A-Za-z0-9_$]*)'
_NAME = rf"{_IDENT}(?:\s*\.\s*{_IDENT})?"
_UPDATE = re.compile(rf"^\s*UPDATE\s+(?!OR\b)({_NAME})", re.IGNORECASE)
_DELETE = re.compile(rf"^\s*DELETE\s+FROM\s+({_NAME})", re.IGNORECASE)
_FILTER = re.compile(r"\b(WHERE|ROWS)\b", re.IGNORECASE)


class ScriptIn(BaseModel):
    sql: str = Field(..., max_length=5_000_000)


_LITERAL = re.compile(r'"(?:[^"]|"")*"|--[^\n]*|/\*.*?\*/|\'(?:[^\']|\'\')*\'', re.DOTALL)


def _blank(sql: str) -> str:
    """Comments and string literals blanked (quoted names kept)."""
    return _LITERAL.sub(lambda m: m.group(0) if m.group(0)[0] == '"' else " ", sql)


def _top_level(sql: str) -> str:
    """The statement without anything inside parentheses."""
    out, depth = [], 0
    for ch in sql:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(depth - 1, 0)
        elif depth == 0:
            out.append(ch)
    return "".join(out)


def unfiltered_statements(script: str) -> list[dict[str, Any]]:
    """``UPDATE`` / ``DELETE`` statements that change every row of their table: no top-level WHERE or ROWS."""
    out = []
    for st in split_sql(script):
        shown = strip_comments(st.sql).strip()
        text = _blank(shown)
        for kind, rx in (("UPDATE", _UPDATE), ("DELETE", _DELETE)):
            m = rx.match(text)
            if m and not _FILTER.search(_top_level(text[m.end():])):
                out.append({"kind": kind, "table": re.sub(r"\s+", "", m.group(1)), "line": st.line,
                            "sql": shown if len(shown) <= 300 else shown[:300] + "…"})
    return out


@router.get("/sessions/{sid}/state")
def session_state(sid: str):
    sess = get_state().manager.session(sid, touch=False)
    idle = sess.idle_rollback
    return {
        "transaction_open": sess.dirty and not (sess.cursor is not None and sess.cursor_commit),
        "idle_rollback": idle_rollback_message(idle) if idle is not None else None,
    }


@router.post("/sessions/{sid}/unfiltered")
def unfiltered(sid: str, body: ScriptIn):
    found = unfiltered_statements(body.sql)
    if not found:
        return {"statements": []}
    sess = get_state().manager.session(sid)
    with sess.lock:
        cur = sess.conn.cursor()
        for f in found:
            # counted in the session's own transaction: its uncommitted changes count too
            try:
                cur.execute(f"SELECT COUNT(*) FROM (SELECT FIRST {COUNT_LIMIT + 1} 1 AS X FROM {f['table']})")
                n = int(cur.fetchone()[0])
                f["rows"], f["more"] = min(n, COUNT_LIMIT), n > COUNT_LIMIT
            except Exception:  # noqa: BLE001 - the statement itself will report the error
                f["rows"], f["more"] = None, False
        try:
            cur.close()
        except Exception:  # noqa: BLE001
            pass
        if not sess.dirty and sess.cursor is None:
            end_transaction(sess.conn, commit=False)  # don't keep a snapshot open just for a count
    return {"statements": found, "limit": COUNT_LIMIT}
