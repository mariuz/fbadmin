"""Fleet follow-ups (roadmap 2.6): "since yesterday" from hourly snapshots (worse / better, new and resolved
problems by key), and each user's saved filters. No Firebird server needed."""

from __future__ import annotations

import time

from fbadmin import fleet as F
from fbadmin.maintenance.scheduler import Schedule, get_scheduler

from .test_library import _switch, desktop, srv  # noqa: F401 - fixtures
from .test_security import ADMIN_PW, login


def _rec(s, at, status, error=None, **extra):
    sch = get_scheduler()
    sch._record(s, None, at, status, error, **extra)
    sch.history[-1]["finished_at"] = at


def test_since_yesterday(desktop):  # noqa: F811
    c = desktop
    s = c.post("/api/servers", json={"name": "prod", "host": "h"}).json()
    a = c.post(f"/api/servers/{s['id']}/databases", json={"name": "a", "path": "/db/a.fdb"}).json()
    b = c.post(f"/api/servers/{s['id']}/databases", json={"name": "b", "path": "/db/b.fdb"}).json()
    sch = get_scheduler()
    drift = sch.add(Schedule(name="drift", kind="schema_drift", server_id=s["id"], database_id=a["id"], cron="0 3 * * *"))
    backup = sch.add(Schedule(name="backup", kind="backup", server_id=s["id"], database_id=b["id"], cron="0 2 * * *"))
    now = time.time()
    # yesterday: a had drift, b a fresh backup
    _rec(drift, now - 26 * 3600, "drift", summary={"missing": 1, "extra": 0, "changed": 0})
    _rec(backup, now - 26 * 3600, "finished", file="b.fbk")
    assert F.snapshot(now - 25 * 3600) >= 2
    # now: the drift is gone, b's backup failed
    _rec(drift, now - 3600, "finished", summary={"missing": 0, "extra": 0, "changed": 0})
    _rec(backup, now - 2 * 3600, "failed", "disk full")
    rows = {r["database"]: r for r in c.get("/api/fleet").json()["databases"]}
    sa, sb = rows["a"]["since"], rows["b"]["since"]
    assert sa["status"] == "warning" and sa["change"] == "better" and sa["resolved"] == ["schema drift"] and sa["new"] == []
    assert sb["status"] == "ok" and sb["change"] == "worse" and sb["new"] == ["the last backup failed"]
    assert abs(sa["at"] - (now - 25 * 3600)) < 1

    # a database added since: no snapshot, nothing to compare
    c.post(f"/api/servers/{s['id']}/databases", json={"name": "c", "path": "/db/c.fdb"})
    assert next(r for r in c.get("/api/fleet").json()["databases"] if r["database"] == "c")["since"] is None


def test_snapshots_hourly_and_the_fallback(desktop):  # noqa: F811
    c = desktop
    s = c.post("/api/servers", json={"name": "prod", "host": "h"}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "a", "path": "/db/a.fdb"}).json()
    key = (s["id"], db["id"])
    now = time.time()
    F._last_snapshot = 0.0
    assert F.snapshot_due(now - 2 * 3600)           # the first one
    assert not F.snapshot_due(now - 2 * 3600 + 600)  # within the hour
    F._last_snapshot = 0.0                           # a restart: the newest recorded one counts
    assert not F.snapshot_due(now - 2 * 3600 + 1200)
    assert F.snapshot_due(now - 3600 + 1)
    # less than a day of snapshots: compared only with one at least six hours old
    assert F.snapshots_before(now - F.DAY, [key], oldest=now - F.SINCE_MIN_AGE) == {}
    F.snapshot(now - 7 * 3600)
    got = F.snapshots_before(now - F.DAY, [key], oldest=now - F.SINCE_MIN_AGE)
    assert got[key]["ts"] == now - 7 * 3600 and got[key]["status"] == "unknown"
    # the scheduler's tick records them
    F._last_snapshot = 0.0
    get_scheduler().tick(now + 7200)
    assert F._last_snapshot == now + 7200


def test_saved_filters(srv):  # noqa: F811
    c = srv
    login(c, "admin@example.org", ADMIN_PW)
    assert c.post("/api/admin/users", json={"username": "dave", "password": "dave-password", "role": "user"}).status_code == 201
    r = c.post("/api/fleet/filters", json={"name": "Production problems", "status": "attention", "tag": "production",
                                           "default": True})
    assert r.status_code == 201, r.text
    prod = r.json()
    assert prod["sort"] == "status" and prod["default"] and prod["q"] == ""
    assert c.post("/api/fleet/filters", json={"name": "production PROBLEMS"}).status_code == 400  # same name
    assert c.post("/api/fleet/filters", json={"name": "x", "status": "bogus"}).status_code == 400
    assert c.post("/api/fleet/filters", json={"name": "x", "tag": "bogus"}).status_code == 400
    assert c.post("/api/fleet/filters", json={"name": "x", "sort": "bogus"}).status_code == 400
    assert c.post("/api/fleet/filters", json={"name": "  "}).status_code == 400
    sales = c.post("/api/fleet/filters", json={"name": "Sales", "q": "sales", "sort": "errors", "default": True}).json()
    got = {f["name"]: f for f in c.get("/api/fleet/filters").json()["filters"]}
    assert not got["Production problems"]["default"] and got["Sales"]["default"]  # one default
    r = c.put(f"/api/fleet/filters/{prod['id']}", json={"name": "Prod", "status": "critical", "tag": "production", "default": True})
    assert r.status_code == 200 and r.json()["status"] == "critical"
    got = {f["name"]: f for f in c.get("/api/fleet/filters").json()["filters"]}
    assert got["Prod"]["default"] and not got["Sales"]["default"]
    assert c.put("/api/fleet/filters/nope", json={"name": "x"}).status_code == 404

    # every user has their own
    _switch(c, "dave", "dave-password")
    assert c.get("/api/fleet/filters").json()["filters"] == []
    assert c.delete(f"/api/fleet/filters/{sales['id']}").status_code == 404
    assert c.post("/api/fleet/filters", json={"name": "Sales"}).status_code == 201
    _switch(c, "admin@example.org", ADMIN_PW)
    assert c.delete(f"/api/fleet/filters/{sales['id']}").status_code == 200
    assert [f["name"] for f in c.get("/api/fleet/filters").json()["filters"]] == ["Prod"]
    # deleting a user deletes their filters
    from fbadmin import fleet_filters

    uid = next(u["id"] for u in c.get("/api/admin/users").json() if u["username"] == "dave")
    assert fleet_filters.get_store().list(f"user:{uid}")
    assert c.delete(f"/api/admin/users/{uid}").status_code in (200, 204)
    assert fleet_filters.get_store().list(f"user:{uid}") == []


def test_snapshot_in_server_mode(srv):  # noqa: F811
    """The scheduler thread has no signed-in user: the snapshot covers every user's servers and the shared ones."""
    from fbadmin.security.sessions import current_principal

    c = srv
    login(c, "admin@example.org", ADMIN_PW)
    assert c.post("/api/admin/users", json={"username": "dave", "password": "dave-password", "role": "user"}).status_code == 201
    a = c.post("/api/servers", json={"name": "mine", "host": "h"}).json()
    c.post(f"/api/servers/{a['id']}/databases", json={"name": "a", "path": "/db/a.fdb"})
    _switch(c, "dave", "dave-password")
    d = c.post("/api/servers", json={"name": "daves", "host": "h"}).json()
    c.post(f"/api/servers/{d['id']}/databases", json={"name": "d", "path": "/db/d.fdb"})
    assert current_principal.get() is None
    assert F.snapshot(time.time() - 25 * 3600) == 2
