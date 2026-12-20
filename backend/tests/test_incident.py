"""Incident view (roadmap 2.6): samples, timeline events, trace errors and statement runs around a time, from
fbadmin's records only. No Firebird server needed: the registered database does not exist."""

from __future__ import annotations

import time

from fbadmin import timeline
from fbadmin.alerts.engine import get_engine
from fbadmin.monitoring import history, probes, regressions, trace_errors

from .test_library import desktop  # noqa: F401 - fixture


def _sample(ts: float, waits: int, reads: int) -> dict:
    snap = {k: 0 for k in probes.COUNTERS + probes.GAUGES}
    snap.update(ts=ts, record_waits=waits, page_reads=reads, next_transaction=1000 + int(ts) % 1000, oat=900,
                attachments=12, active_statements=3, stalled_statements=1 if waits > 100 else 0)
    return snap


def test_incident_view(desktop):  # noqa: F811
    c = desktop
    s = c.post("/api/servers", json={"name": "erp", "host": "127.0.0.1", "port": 1}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "shop", "path": "/nowhere/shop.fdb"}).json()
    sid, dbid = s["id"], db["id"]
    at = time.time() - 3600
    hs = history.get_store()
    # one sample a minute from at-40 min to at+40 min; lock waits jump at at-2 min
    waits = 0
    for m in range(-40, 41):
        waits += 600 if -2 <= m <= 3 else 1
        hs.add_sample(sid, dbid, _sample(at + m * 60, waits, 1000 * (m + 41)))
    # an index dropped 10 minutes before (fbadmin's own record), an alert at at+1
    timeline.get_store().add(sid, dbid, "schema", "ddl", "DROP INDEX IX_ORDERS_DATE", detail="DROP INDEX IX_ORDERS_DATE",
                             username="dev", ts=at - 600)
    get_engine().history.append({"id": "a1", "event": "lock_waits", "level": "critical", "title": "Lock waits on shop",
                                 "message": "x", "server_id": sid, "database_id": dbid, "time": at + 60})
    err = trace_errors.parse({"type": "ERROR AT JStatement::execute", "text": "h\n335544336 : deadlock"})
    for i in range(5):
        trace_errors.record(sid, dbid, err, sql="UPDATE ORDERS SET STATE = 2 WHERE ID = ?", user="APP",
                            attachment=7, ts=at + i * 30)
    trace_errors.record(sid, dbid, err, sql="x", user="APP", attachment=7, ts=at - 7200)  # outside the window
    regressions.record(hs, sid, dbid, "SELECT * FROM ORDERS WHERE ORDER_DATE > ?", 42.5, source="trace", ts=at + 30)
    regressions.record(hs, sid, dbid, "SELECT 1 FROM RDB$DATABASE", 0.2, source="trace", ts=at - 300)

    r = c.get(f"/api/servers/{sid}/databases/{dbid}/incident", params={"at": at, "before": 30, "after": 30})
    assert r.status_code == 200, r.text
    d = r.json()
    assert d["database"] == "shop" and d["since"] == at - 1800 and d["until"] == at + 1800
    assert len(d["series"]) == 61 and d["sources"]["samples"] == 61
    assert d["series"][0]["record_waits"] is not None  # the sample before the window gives the first rate
    peak = d["summary"]["lock_wait_peak"]
    assert peak and at - 120 <= peak["ts"] <= at + 180 and peak["per_second"] == 10
    assert [e["ts"] for e in d["errors"]] == [at + i * 30 for i in range(5)]
    assert d["summary"]["lock_errors"] == 5 and d["summary"]["error_groups"][0]["count"] == 5
    assert d["summary"]["slowest"][0]["seconds"] == 42.5 and "ORDER_DATE" in d["summary"]["slowest"][0]["sql"]
    assert [x["seconds"] for x in d["statements"]] == [0.2, 42.5]  # by time
    alerts = [e for e in d["events"] if e["category"] == "alert"]
    assert alerts and alerts[0]["title"] == "Lock waits on shop" and d["summary"]["alerts"] == 1
    assert d["problems"] == []
    before = d["summary"]["changes_before"]
    assert before[0]["title"] == "DROP INDEX IX_ORDERS_DATE" and before[0]["user"] == "dev"

    # a narrower window leaves the change and most errors out
    d = c.get(f"/api/servers/{sid}/databases/{dbid}/incident", params={"at": at, "before": 1, "after": 1}).json()
    assert len(d["errors"]) == 3 and len(d["series"]) == 3
    # the future, and unknown databases
    assert c.get(f"/api/servers/{sid}/databases/{dbid}/incident", params={"at": time.time() + 3600}).status_code == 400
    assert c.get(f"/api/servers/{sid}/databases/nope/incident").status_code == 404
    # now, on a database with nothing recorded: empty but fine
    other = c.post(f"/api/servers/{sid}/databases", json={"name": "new", "path": "/nowhere/new.fdb"}).json()
    d = c.get(f"/api/servers/{sid}/databases/{other['id']}/incident").json()
    assert d["until"] <= time.time() and d["errors"] == [] and d["summary"]["lock_wait_peak"] is None
