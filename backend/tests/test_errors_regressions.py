"""Errors next to regressions (roadmap 2.6): an error group lists its statements with their query-regression
fingerprint (tracked, regressed), a tracked statement shows its errors, and the fleet page counts errors.
No Firebird server needed: the registered database does not exist."""

from __future__ import annotations

import time

from fbadmin.monitoring import history, regressions, trace_errors

from .test_library import desktop  # noqa: F401 - fixture

DEAD = {"type": "ERROR AT JStatement::execute", "text": "h\n335544336 : deadlock\n335544878 : concurrent transaction number is 4"}
UNIQUE = {"type": "ERROR AT JStatement::execute",
          "text": "h\n335544665 : violation of PRIMARY or UNIQUE KEY constraint \"PK_X\" on table \"X\""}


def test_errors_next_to_regressions(desktop):  # noqa: F811
    c = desktop
    s = c.post("/api/servers", json={"name": "erp", "host": "127.0.0.1", "port": 1}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "shop", "path": "/nowhere/shop.fdb"}).json()
    sid, dbid = s["id"], db["id"]
    now = time.time()
    hs = history.get_store()
    # a tracked statement that regressed: fast for days, slow in the last hours
    for i in range(4):
        regressions.record(hs, sid, dbid, f"UPDATE ORDERS SET STATE = {i} WHERE ID = {i}", 0.1, ts=now - 3 * 86400 + i * 60)
        regressions.record(hs, sid, dbid, f"update orders set state={i}  where id={i + 9}", 3.0, ts=now - 3600 + i * 60)
    h = regressions.sql_hash("UPDATE ORDERS SET STATE = ? WHERE ID = ?")
    # deadlocks on it (other literals and spacing: the same fingerprint), on an untracked statement, and without SQL
    dead = trace_errors.parse(DEAD)
    for i in range(6):
        trace_errors.record(sid, dbid, dead, sql=f"UPDATE ORDERS  SET STATE = {i} WHERE ID = {100 + i}", user="APP",
                            attachment=1, ts=now - 1800 + i)
    trace_errors.record(sid, dbid, dead, sql="DELETE FROM ORDER_LINES WHERE ORDER_ID = 5", user="APP", attachment=2,
                        ts=now - 1700)
    trace_errors.record(sid, dbid, trace_errors.parse(UNIQUE), sql=None, user="APP", attachment=3, ts=now - 1600)
    trace_errors.record(sid, dbid, trace_errors.parse(UNIQUE), sql=None, user="APP", attachment=3, ts=now - 3 * 86400)

    base = f"/api/servers/{sid}/databases/{dbid}/monitoring"
    log = c.get(base + "/errors", params={"hours": 24}).json()
    g = next(x for x in log["groups"] if x["code"] == 335544336)
    assert [(st["count"], st["tracked"], st["regression"]) for st in g["by_statement"]] == [(6, True, True), (1, False, False)]
    assert g["by_statement"][0]["sql_hash"] == h and "slower" in g["by_statement"][0]["flags"]
    assert next(x for x in log["groups"] if x["code"] == 335544665)["by_statement"] == []

    items = {i["sql_hash"]: i for i in c.get(base + "/regressions").json()["statements"]}
    assert items[h]["errors"] == {"count": 6, "lock": 6}
    d = c.get(f"{base}/regressions/{h}").json()
    assert d["errors"]["count"] == 6 and d["errors"]["codes"][0]["code"] == 335544336
    assert d["errors"]["codes"][0]["category"] == "lock"

    # the fleet page: errors in 24 h, lock conflicts, kinds new this week
    row = next(r for r in c.get("/api/fleet").json()["databases"] if r["database_id"] == dbid)
    assert row["errors_24h"] == {"total": 8, "lock": 7, "new_kinds": 1}
    assert "1 new kind(s) of error in 24 h" in row["problems"] and row["status"] == "warning"
    assert trace_errors.counts(sid, dbid, now - 60) == {"total": 0, "lock": 0, "new_kinds": 0}
