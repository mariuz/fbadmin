"""Server-side export of very large results (roadmap 2.7): a query's rows go from Firebird straight to a file
download, as they are fetched, without passing through the browser's memory.

Two steps, so the browser can save the file with its own download manager (progress, pause, a file of any
size): ``POST .../result-export`` runs the statement and answers its errors as usual, then returns a one-time
link; ``GET .../result-export/{token}`` streams the rows as CSV, TSV, JSON, SQL INSERT statements or XLSX.

The statement runs on its own attachment, in a read-only snapshot transaction: an export never changes data,
whatever the statement, and sees one consistent state of the database. An unclaimed link expires after
``LINK_TTL`` seconds; a download that is aborted closes the attachment. At most ``FBADMIN_EXPORT_CONCURRENCY``
(default 4) exports run at once.
"""

from __future__ import annotations

import os
import re
import secrets
import threading
import time
from collections.abc import AsyncIterator, Iterator
from typing import Any

import anyio
from fastapi import APIRouter, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..query import TxOptions, apply_tpb
from ..schema import dataio
from ..schema.xlsx_stream import stream_xlsx
from ..security.sessions import current_principal
from ..sqlsplit import bind_params, split_sql
from .schema import open_db

router = APIRouter(tags=["schema"])
DB = "/api/servers/{server_id}/databases/{db_id}/result-export"

LINK_TTL = 120.0
BATCH = 2000
FORMATS = {
    "csv": ("text/csv; charset=utf-8", "csv"),
    "tsv": ("text/tab-separated-values; charset=utf-8", "tsv"),
    "json": ("application/json", "json"),
    "sql": ("application/sql; charset=utf-8", "sql"),
    "xlsx": ("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"),
}


def max_running() -> int:
    try:
        return max(1, int(os.environ.get("FBADMIN_EXPORT_CONCURRENCY", "4")))
    except ValueError:
        return 4


class ResultExportIn(BaseModel):
    sql: str | None = None
    table: str | None = None  # instead of sql: every row of a table or view
    format: str = "csv"
    name: str | None = None  # file name (and sheet / INSERT table name)
    delimiter: str = ","  # csv only
    header: bool = True  # csv / tsv
    params: dict[str, Any] | None = None  # values for :name and ? markers, as in the Query Tool
    search_schema: str | None = None  # Firebird 6: the Query Tool's schema


class _Prefetched:
    """A cursor whose first batch was already fetched."""

    def __init__(self, cur, first: list):
        self._cur, self._first = cur, first
        self.description = cur.description

    def fetchmany(self, size: int | None = None):
        if self._first is not None:
            rows, self._first = self._first, None
            return rows
        return self._cur.fetchmany(size) if size else self._cur.fetchmany()


class _Export:
    def __init__(self, conn, cur, body: ResultExportIn, owner: Any, server_id: str, db_id: str):
        self.conn, self.cur, self.body, self.owner = conn, cur, body, owner
        self.server_id, self.db_id = server_id, db_id
        self.created = time.monotonic()
        self.claimed = False  # the link was used: counted in _running until released
        self.started = False  # the response began streaming
        self.released = False
        self.rows = 0
        self.lock = threading.Lock()  # one fetch at a time; closing waits for a fetch in progress

    def close(self) -> None:
        try:
            self.conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        try:
            self.conn.close()
        except Exception:  # noqa: BLE001
            pass


_lock = threading.Lock()
_pending: dict[str, _Export] = {}
_running = 0


def _owner() -> Any:
    p = current_principal.get()
    return None if p is None else (p.user_id, p.token_id)


def _release(exp: _Export) -> None:
    """Close the export's attachment and free its slot (once)."""
    global _running
    with _lock:
        if exp.released:
            return
        exp.released = True
        if exp.claimed:
            _running -= 1
    with exp.lock:
        exp.close()


def _expire() -> None:
    """Close the attachments of links nobody claimed in time."""
    now = time.monotonic()
    with _lock:
        stale = [k for k, e in _pending.items() if now - e.created > LINK_TTL]
        gone = [_pending.pop(k) for k in stale]
    for e in gone:
        _release(e)


def _later(seconds: float, fn, *args) -> None:
    t = threading.Timer(seconds, fn, args)
    t.daemon = True
    t.start()


def _release_if_not_started(exp: _Export) -> None:
    if not exp.started:  # the client went away before the response began
        _release(exp)


def running() -> dict[str, int]:
    with _lock:
        return {"running": _running, "pending": len(_pending), "max": max_running()}


def _file_name(body: ResultExportIn) -> str:
    base = re.sub(r"[^A-Za-z0-9_.-]", "_", (body.name or "result").strip())[:80].strip("._") or "result"
    return f"{base}.{FORMATS[body.format][1]}"


@router.post(DB)
def start_export(server_id: str, db_id: str, body: ResultExportIn):
    """Run the statement (read-only) and return a one-time link that streams all its rows."""
    if body.format not in FORMATS:
        raise ValueError(f"Unknown export format {body.format!r}")
    if body.format == "csv" and (len(body.delimiter) != 1 or body.delimiter in "\r\n\""):
        raise ValueError("The CSV delimiter must be one character")
    if body.table and body.sql and body.sql.strip():
        raise ValueError("Export a table or a query, not both")
    if body.table:
        from ..metadata.types import quote_ident

        body.sql = f"SELECT * FROM {quote_ident(body.table)}"
        body.name = body.name or body.table
    stmts = [s for s in split_sql(body.sql or "") if s.sql.strip()]
    if len(stmts) != 1:
        raise ValueError("Export one statement at a time" if stmts else "Enter a query")
    _expire()
    with _lock:
        if _running + len(_pending) >= max_running():
            raise HTTPException(429, f"{max_running()} exports are running already: try again when one finishes")
    sql = stmts[0].sql.strip().rstrip(";")
    bound, names = bind_params(sql, [0])
    params = body.params or {}
    missing = [n for n in names if n not in params]
    if missing:
        raise ValueError("No value for parameter(s): " + ", ".join(":" + m for m in dict.fromkeys(missing)))
    conn = open_db(server_id, db_id)
    try:
        # an export only reads: whatever the statement, nothing it does can be committed
        apply_tpb(conn, TxOptions(isolation="snapshot", read_only=True).tpb())
        cur = conn.cursor()
        if body.search_schema:
            from ..metadata.types import quote_ident

            cur.execute(f"SET SEARCH_PATH TO {quote_ident(body.search_schema)}, SYSTEM")
        cur.execute(bound, [params[n] for n in names])
        if not cur.description:
            raise ValueError("The statement returns no rows")
        # the first rows now: with the native driver a statement's errors (a write refused by the read-only
        # transaction) come with its first fetch, and must be answered here, not halfway into a download
        cur = _Prefetched(cur, cur.fetchmany(BATCH))
    except Exception:
        try:
            conn.close()
        except Exception:  # noqa: BLE001
            pass
        raise
    token = secrets.token_urlsafe(24)
    exp = _Export(conn, cur, body, _owner(), server_id, db_id)
    with _lock:
        _pending[token] = exp
    _later(LINK_TTL + 1, _expire)
    return {"token": token, "url": f"/api/servers/{server_id}/databases/{db_id}/result-export/{token}",
            "file_name": _file_name(body), "columns": [d[0] for d in cur.description], "expires_in": LINK_TTL}


def _chunks(exp: _Export) -> Iterator[bytes]:
    body, cur = exp.body, exp.cur
    names = [d[0] for d in cur.description]

    def batches():
        while True:
            rows = cur.fetchmany(BATCH)
            if not rows:
                return
            exp.rows += len(rows)
            yield rows

    if body.format == "xlsx":
        yield from stream_xlsx(names, batches(), sheet=body.name or "Export")
        return
    fmt = "csv" if body.format == "tsv" else body.format
    delim = "\t" if body.format == "tsv" else body.delimiter
    yield from dataio.export_rows(cur, fmt, table_name=body.name or "EXPORT", delimiter=delim, header=body.header,
                                  batch=BATCH)


async def _stream(exp: _Export) -> AsyncIterator[bytes]:
    """Fetch in a worker thread; when the download ends - finished, failed or aborted by the client - the
    attachment is closed and the slot freed."""
    exp.started = True
    it = _chunks(exp)
    done = object()

    def step():
        with exp.lock:
            if exp.released:
                return done
            return next(it, done)

    def finish():
        with exp.lock:
            try:
                it.close()
            except Exception:  # noqa: BLE001
                pass
        _release(exp)

    try:
        while True:
            chunk = await anyio.to_thread.run_sync(step)
            if chunk is done:
                break
            yield chunk
    finally:
        with anyio.CancelScope(shield=True):
            await anyio.to_thread.run_sync(finish)


@router.get(DB + "/{token}")
def download(server_id: str, db_id: str, token: str):
    global _running
    with _lock:
        exp = _pending.get(token)
        if exp is None or exp.server_id != server_id or exp.db_id != db_id or exp.owner != _owner():
            raise HTTPException(404, "This export link has expired or was used already: export again")
        del _pending[token]
        _running += 1
        exp.claimed = True
    _later(30, _release_if_not_started, exp)
    media, _ = FORMATS[exp.body.format]
    name = _file_name(exp.body)
    return StreamingResponse(_stream(exp), media_type=media, headers={
        "Content-Disposition": f'attachment; filename="{name}"',
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
    })
