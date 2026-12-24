"""Trace: one row per statement (roadmap 2.7). A statement's START and FINISH events become one row, "running" until
it finishes; procedures, functions and triggers likewise; other events stay rows of their own. The event texts are
the real formats of Firebird 5+ and of Firebird 3/4 (triggers without the "Trigger" prefix)."""

from __future__ import annotations

import time
import uuid

from fbadmin.maintenance import trace as T

from .conftest import requires_server
from .test_maintenance import execute

HEAD = "\t/data/x.fdb (ATT_{att}, SYSDBA:NONE, UTF8, TCPv4:127.0.0.1/5)\n\t/usr/bin/isql:1\n\t\t(TRA_9, READ_COMMITTED | WAIT | READ_WRITE)\n"
_seq = iter(range(1, 10**6))


def ev(type_: str, body: str, att: int = 4) -> dict:
    lines = [f"2026-12-24T15:02:30.4130 (21:0x7f) {type_} "] + (HEAD.format(att=att) + body).split("\n")
    return T.parse_event(next(_seq), T._HEADER_RE.match(lines[0]), lines[1:])


SQL = "Statement {n}:\n" + "-" * 79 + "\n{sql}\n" + "^" * 79 + "\nPLAN (RDB$DATABASE NATURAL)\n"


def stmt(phase: str, n: int, sql: str, att: int = 4, prefix: str = "", tail: str = "") -> dict:
    return ev(f"{prefix}EXECUTE_STATEMENT_{phase}", "\n" + SQL.format(n=n, sql=sql) + tail, att)


def test_start_and_finish_are_one_row():
    v = T.StatementRows()
    a = v.add(stmt("START", 331, "SELECT 42 FROM RDB$DATABASE"), now=100.0)
    b = v.add(stmt("START", 331, "SELECT 1 FROM RDB$DATABASE", att=7), now=100.5)  # same handle, other attachment
    assert a["status"] == b["status"] == "running" and a["duration_ms"] is None and a["object"] == "Statement 331"
    assert [r["row"] for r in v.changed_after(0)] == [a["row"], b["row"]]
    seen = b["row"]
    fin = v.add(stmt("FINISH", 331, "SELECT 42 FROM RDB$DATABASE", tail="1 records fetched\n      7 ms, 5 fetch(es)\n"),
                now=101.0)
    assert fin["row"] == a["row"]  # completes the first row, not a new one
    assert fin["status"] == "finished" and fin["duration_ms"] == 7 and fin["records"] == 1
    assert fin["plan"] == "PLAN (RDB$DATABASE NATURAL)" and "EXECUTE_STATEMENT_START" in fin["start_text"]
    assert fin["received_at"] == 100.0 and fin["finished_at"] == 101.0
    assert len(v.rows) == 2
    changed = v.changed_after(seen)
    assert [(r["row"], r["status"]) for r in changed] == [(a["row"], "finished")]  # only what changed since
    assert v.rows[b["row"]]["status"] == "running"


def test_failed_unmatched_and_lone_events():
    v = T.StatementRows()
    s = v.add(stmt("START", 5, "INSERT INTO T VALUES (1)"))
    f = v.add(stmt("FINISH", 5, "INSERT INTO T VALUES (1)", prefix="FAILED "))
    assert f["row"] == s["row"] and f["status"] == "failed"
    only = v.add(stmt("FINISH", 6, "SELECT 2 FROM RDB$DATABASE", tail="      2 ms\n"))  # slow_queries: no START
    assert only["status"] == "finished" and only["duration_ms"] == 2 and only["start_text"] is None
    err = v.add(ev("ERROR AT JStatement::prepare", "335544569 : Dynamic SQL Error\n"))
    att = v.add(ev("ATTACH_DATABASE", ""))
    assert err["kind"] == att["kind"] == "event" and err["status"] is None
    assert len(v.rows) == 4


def test_psql_routines_and_recursion():
    v = T.StatementRows()
    st = v.add(stmt("START", 343, "SELECT S FROM ZP(3)"))
    p1 = v.add(ev("EXECUTE_PROCEDURE_START", "\nProcedure ZP:\n\nparam0 = integer, \"3\"\n"))
    p2 = v.add(ev("EXECUTE_PROCEDURE_START", "\nProcedure ZP:\n\nparam0 = integer, \"2\"\n"))  # recursive call
    done2 = v.add(ev("EXECUTE_PROCEDURE_FINISH", "\nProcedure ZP:\n\n1 records fetched\n      1 ms\n"))
    assert done2["row"] == p2["row"] and v.rows[p1["row"]]["status"] == "running"  # the inner one finished first
    done1 = v.add(ev("EXECUTE_PROCEDURE_FINISH", "\nProcedure ZP:\n\n1 records fetched\n      3 ms\n"))
    assert done1["row"] == p1["row"] and done1["kind"] == "procedure" and done1["duration_ms"] == 3
    # Firebird 3/4 trigger lines have no "Trigger" prefix; Firebird 6 quotes and qualifies names
    t3 = v.add(ev("EXECUTE_TRIGGER_START", "\n\tZT_BI FOR ZT (BEFORE INSERT)\n"))
    v.add(ev("EXECUTE_TRIGGER_FINISH", "\n\tZT_BI FOR ZT (BEFORE INSERT)\n      0 ms\n"))
    t6 = v.add(ev("EXECUTE_TRIGGER_START", '\nTrigger "PUBLIC"."ZT_BI" FOR "PUBLIC"."ZT" (BEFORE INSERT):\n'))
    v.add(ev("EXECUTE_TRIGGER_FINISH", '\nTrigger "PUBLIC"."ZT_BI" FOR "PUBLIC"."ZT" (BEFORE INSERT):\n      0 ms\n'))
    assert v.rows[t3["row"]]["status"] == v.rows[t6["row"]]["status"] == "finished"
    assert v.rows[t3["row"]]["object"] == "ZT_BI FOR ZT (BEFORE INSERT)"
    v.add(stmt("FINISH", 343, "SELECT S FROM ZP(3)"))
    assert v.rows[st["row"]]["status"] == "finished"
    assert [r["kind"] for r in v.rows.values()] == ["statement", "procedure", "procedure", "trigger", "trigger"]


def test_rows_are_capped():
    v = T.StatementRows(cap=10)
    first = v.add(stmt("START", 1, "SELECT 1 FROM RDB$DATABASE"))
    for i in range(30):
        v.add(stmt("START", 100 + i, f"SELECT {i} FROM RDB$DATABASE"))
    assert len(v.rows) == 10 and first["row"] not in v.rows
    late = v.add(stmt("FINISH", 1, "SELECT 1 FROM RDB$DATABASE"))  # its row is gone: a row of its own
    assert late["row"] != first["row"] and late["status"] == "finished"
    assert len(v.open) <= 30


@requires_server
def test_open_cursor_runs_until_closed(client, database):
    """A SELECT whose cursor stays open (the Query Tool's first page) is one row, running, until the cursor is closed."""
    sid, dbid = database
    sess = client.post(f"/api/servers/{sid}/trace/sessions", json={"template": "all_statements", "database_id": dbid}).json()
    qs = client.post("/api/query/sessions", json={"server_id": sid, "database_id": dbid}).json()["session_id"]
    base = f"/api/servers/{sid}/trace/sessions/{sess['id']}/statements"
    try:
        marker = f"m{uuid.uuid4().hex[:6]}"
        r = client.post(f"/api/query/sessions/{qs}/execute",
                        json={"sql": f"SELECT a.RDB$RELATION_ID AS {marker} FROM RDB$RELATIONS a CROSS JOIN RDB$RELATIONS b",
                              "max_rows": 5}).json()
        assert r["error"] is None and r["cursor_open"]
        execute(client, sid, dbid, f"SELECT 1 AS {marker}_done FROM RDB$DATABASE")

        def mine(after: int = 0) -> tuple[list[dict], int]:
            body = client.get(base, params={"after": after}).json()
            assert body["server_now"] > 0
            return [x for x in body["rows"] if x["sql"] and marker in x["sql"]], body["last_seq"]

        rows: list[dict] = []
        for _ in range(50):
            rows, last = mine()
            if len(rows) == 2 and rows[1]["status"] == "finished":
                break
            time.sleep(0.2)
        open_row = next(x for x in rows if "CROSS JOIN" in x["sql"])
        assert open_row["status"] == "running" and open_row["kind"] == "statement" and open_row["duration_ms"] is None
        assert next(x for x in rows if "_done" in x["sql"])["status"] == "finished"
        assert mine(last)[0] == []  # nothing changed since
        client.delete(f"/api/query/sessions/{qs}")  # closes the cursor: Firebird logs its FINISH
        qs = None
        for _ in range(50):
            changed, _ = mine(last)
            if changed:
                break
            time.sleep(0.2)
        assert [x["row"] for x in changed] == [open_row["row"]]  # the same row, now finished
        assert changed[0]["status"] == "finished" and changed[0]["duration_ms"] is not None
        assert changed[0]["records"] is not None and changed[0]["plan"]
    finally:
        if qs:
            client.delete(f"/api/query/sessions/{qs}")
        client.post(f"/api/servers/{sid}/trace/sessions/{sess['id']}/stop")
