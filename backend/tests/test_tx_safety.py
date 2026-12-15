"""Transaction safety in the Query Tool (issue #20): administrator default, idle transactions rolled back
(and a later Commit refused), and UPDATE / DELETE without WHERE found and counted before they run."""

from __future__ import annotations

import time

from fbadmin.api.tx_safety import unfiltered_statements

from .conftest import requires_server


def test_unfiltered_statements():
    found = unfiltered_statements(
        "update t set a = 1;\n"
        "UPDATE T SET A = (SELECT MAX(X) FROM U WHERE U.ID = 1);\n"   # WHERE only in a subquery
        "delete from \"Mixed\" ;\n"
        "delete from app.t2 -- where in a comment\n;\n"
        "update t set a = 1 where id = 2;\n"
        "delete from t where current of c;\n"
        "delete from t rows 10;\n"
        "update or insert into t (a) values (1) matching (a);\n"
        "update t set s = 'where';\n"
        "select * from t;\n"
    )
    assert [(f["kind"], f["table"], f["line"]) for f in found] == [
        ("UPDATE", "t", 1), ("UPDATE", "T", 2), ("DELETE", '"Mixed"', 3), ("DELETE", "app.t2", 4),
        ("UPDATE", "t", 10),
    ]


def _session(client, server, database):
    r = client.post("/api/query/sessions", json={"server_id": server["id"], "database_id": database[1]})
    assert r.status_code == 201, r.text
    return r.json()


def _exec(client, sid, sql, autocommit=False):
    r = client.post(f"/api/query/sessions/{sid}/execute", json={"sql": sql, "autocommit": autocommit})
    assert r.status_code == 200, r.text
    assert r.json()["error"] is None, r.json()["error"]
    return r.json()


@requires_server
def test_defaults_and_unfiltered_counts(client, server, database, monkeypatch):
    from fbadmin.config import settings

    s = _session(client, server, database)
    assert s["defaults"] == {"autocommit": False, "transaction_idle_timeout": 900}
    monkeypatch.setattr(settings, "default_autocommit", True)
    assert _session(client, server, database)["defaults"]["autocommit"] is True

    sid = s["session_id"]
    _exec(client, sid, "CREATE TABLE T (ID INTEGER)", autocommit=True)
    _exec(client, sid, "INSERT INTO T SELECT 1 FROM RDB$DATABASE UNION ALL SELECT 2 FROM RDB$DATABASE", autocommit=True)
    _exec(client, sid, "INSERT INTO T VALUES (3)")  # uncommitted: counted too
    r = client.post(f"/api/query/sessions/{sid}/unfiltered",
                    json={"sql": "update t set id = id + 1;\ndelete from t where id = 1;\ndelete from nope"}).json()
    assert [(f["kind"], f["table"], f["rows"], f["more"]) for f in r["statements"]] == [
        ("UPDATE", "t", 3, False), ("DELETE", "nope", None, False)]
    assert client.get(f"/api/query/sessions/{sid}/state").json() == {"transaction_open": True, "idle_rollback": None}
    # nothing found: no count, no transaction started
    assert client.post(f"/api/query/sessions/{sid}/unfiltered", json={"sql": "select 1 from rdb$database"}).json() == {
        "statements": []}


@requires_server
def test_idle_transaction_is_rolled_back(client, server, database):
    from fbadmin.api.deps import get_state

    sid = _session(client, server, database)["session_id"]
    _exec(client, sid, "CREATE TABLE T (ID INTEGER)", autocommit=True)
    assert _exec(client, sid, "INSERT INTO T VALUES (1)")["transaction_open"]
    manager = get_state().manager
    assert manager.rollback_idle_transactions(3600) == 0  # not idle long enough
    sess = manager.session(sid)
    sess.last_used = time.time() - 1000
    # a status poll is not activity
    assert client.get(f"/api/query/sessions/{sid}/state").json()["transaction_open"] is True
    assert manager.rollback_idle_transactions(900) == 1
    state = client.get(f"/api/query/sessions/{sid}/state").json()
    assert state["transaction_open"] is False
    assert "rolled back after 17 minute(s) without activity" in state["idle_rollback"]
    # Commit does not pretend: nothing was committed
    r = client.post(f"/api/query/sessions/{sid}/commit")
    assert r.status_code == 409
    assert "rolled back" in r.text
    assert client.post(f"/api/query/sessions/{sid}/commit").status_code == 200  # said once
    rows = _exec(client, sid, "SELECT COUNT(*) FROM T", autocommit=True)["results"][0]["rows"]
    assert rows == [[0]]
    # the next run reports it when no one asked before
    _exec(client, sid, "INSERT INTO T VALUES (2)")
    manager.session(sid).last_used = time.time() - 1000
    manager.rollback_idle_transactions(900)
    res = _exec(client, sid, "SELECT COUNT(*) FROM T", autocommit=True)
    assert "rolled back" in res["idle_rollback"]
    assert "idle_rollback" not in _exec(client, sid, "SELECT 1 FROM RDB$DATABASE", autocommit=True)
    assert manager.rollback_idle_transactions(0) == 0  # 0: off


@requires_server
def test_auto_ddl(client, server, database):
    """Auto-commit off: DDL is committed at once (isql AUTODDL) so a script can create a table and use it, but
    never while the transaction holds data changes, and not at all with auto_ddl false."""
    sid = _session(client, server, database)["session_id"]
    r = _exec(client, sid, "CREATE TABLE AD1 (ID INTEGER);\nINSERT INTO AD1 VALUES (1);\nSELECT ID FROM AD1")
    assert r["ddl_committed"] is True
    assert r["results"][0]["message"] == "OK, committed (auto-DDL)"
    assert r["results"][2]["rows"] == [[1]]
    assert r["transaction_open"] is True  # the INSERT waits for Commit
    # pending data change: the next DDL joins the transaction instead of committing it
    r = _exec(client, sid, "CREATE TABLE AD2 (ID INTEGER)")
    assert r["ddl_committed"] is False and r["transaction_open"] is True
    assert client.post(f"/api/query/sessions/{sid}/rollback").status_code == 200
    r = _exec(client, sid, "SELECT COUNT(*) FROM AD1;\nSELECT COUNT(*) FROM RDB$RELATIONS WHERE RDB$RELATION_NAME IN ('AD1', 'AD2')")
    assert r["results"][0]["rows"] == [[0]] and r["results"][1]["rows"] == [[1]]  # AD1 kept, its row and AD2 not
    # a transaction that only read data is not a reason to wait
    _exec(client, sid, "SELECT 1 FROM RDB$DATABASE")
    assert _exec(client, sid, "CREATE TABLE AD3 (ID INTEGER)")["ddl_committed"] is True
    # turned off: DDL stays in the transaction like everything else
    r = client.post(f"/api/query/sessions/{sid}/execute",
                    json={"sql": "CREATE TABLE AD4 (ID INTEGER)", "autocommit": False, "auto_ddl": False}).json()
    assert r["error"] is None and r["ddl_committed"] is False and r["transaction_open"] is True
    client.post(f"/api/query/sessions/{sid}/rollback")
