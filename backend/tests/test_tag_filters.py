"""Environment tags as filters (roadmap 2.6): the fleet page, maintenance windows and digests by tag.
No Firebird server needed."""

from __future__ import annotations

import time

import pytest

from fbadmin import digest as D
from fbadmin import windows as W
from fbadmin.maintenance.scheduler import Schedule, get_scheduler

from .test_library import desktop  # noqa: F401 - fixture


def _setup(c):
    s = c.post("/api/servers", json={"name": "erp", "host": "h"}).json()
    ids = {}
    for name, tag in (("live", "production"), ("live2", "production"), ("qa", "test"), ("scratch", None)):
        db = c.post(f"/api/servers/{s['id']}/databases", json={"name": name, "path": f"/db/{name}.fdb"}).json()
        if tag:
            assert c.put(f"/api/servers/{s['id']}/databases/{db['id']}/tag", json={"tag": tag}).status_code == 200
        ids[name] = db["id"]
    return s["id"], ids


def test_fleet_filtered_by_tag(desktop):  # noqa: F811
    c = desktop
    _setup(c)
    full = c.get("/api/fleet").json()
    assert len(full["databases"]) == 4 and full["tag"] is None
    assert full["tags"] == {"production": 2, "test": 1, "untagged": 1}
    assert {r["database"]: r["tag"] for r in full["databases"]}["live"] == "production"

    prod = c.get("/api/fleet", params={"tag": "Production"}).json()
    assert sorted(r["database"] for r in prod["databases"]) == ["live", "live2"]
    assert prod["tag"] == "production" and sum(prod["counts"].values()) == 2
    assert prod["tags"] == full["tags"]  # the choices do not shrink with the filter
    assert [r["database"] for r in c.get("/api/fleet?tag=untagged").json()["databases"]] == ["scratch"]
    assert c.get("/api/fleet?tag=staging").json()["databases"] == []
    assert c.get("/api/fleet?tag=prod").status_code == 400


def test_window_for_a_tag(desktop):  # noqa: F811
    c = desktop
    sid, ids = _setup(c)
    now = time.time()
    body = {"name": "Production night", "tag": "production", "kind": "once", "start": now - 60, "end": now + 3600}
    w = c.post("/api/maintenance-windows", json=body)
    assert w.status_code == 201, w.text
    assert w.json()["tag"] == "production"
    assert W.open_window(sid, ids["live"], now) is not None
    assert W.open_window(sid, ids["live2"], now) is not None
    assert W.open_window(sid, ids["qa"], now) is None
    assert W.open_window(sid, ids["scratch"], now) is None
    assert W.open_window(sid, None, now) is None  # never a whole server
    # the tag is read when it is needed: retagging moves the database in or out of the window
    c.put(f"/api/servers/{sid}/databases/{ids['qa']}/tag", json={"tag": "production"})
    assert W.open_window(sid, ids["qa"], now) is not None

    listed = c.get("/api/maintenance-windows", params={"tag": "production"}).json()
    assert [x["name"] for x in listed] == ["Production night"]
    assert c.get("/api/maintenance-windows", params={"tag": "test"}).json() == []
    assert [x["name"] for x in c.get("/api/maintenance-windows",
                                     params={"server_id": sid, "database_id": ids["live"]}).json()] == ["Production night"]
    assert c.get("/api/maintenance-windows", params={"server_id": sid, "database_id": ids["scratch"]}).json() == []

    bad = c.post("/api/maintenance-windows", json={**body, "tag": "prod"})
    assert bad.status_code in (400, 422)
    both = c.post("/api/maintenance-windows", json={**body, "server_id": sid, "database_id": ids["live"]})
    assert both.status_code in (400, 422)


def test_digest_for_a_tag(desktop):  # noqa: F811
    c = desktop
    sid, ids = _setup(c)
    sch = get_scheduler()
    s = sch.add(Schedule(name="weekly prod", kind="digest", server_id=sid, database_id=ids["live"], cron="0 7 * * 1",
                         digest=D.DigestOptions(tag="production", days=7)))
    lines: list[str] = []
    out = D.send(s, lines.append)
    text = out["digest"]
    assert text.startswith("# 2 databases tagged production: the last 7 day(s)")
    assert "## live (erp)" in text and "## live2 (erp)" in text and "qa" not in text and "scratch" not in text
    assert any("2 database(s) tagged production" in x for x in lines)

    d = D.collect_tagged("untagged", 7)
    assert [x["database"] for x in d["databases"]] == ["scratch"]
    assert D.render_tagged(D.collect_tagged("staging", 7)).startswith("# 0 databases tagged staging")
    with pytest.raises(ValueError):
        D.DigestOptions(tag="prod")

    # through the API, as the schedule dialog saves it
    r = c.post("/api/schedules", json={"name": "test digest", "kind": "digest", "server_id": sid,
                                       "database_id": ids["qa"], "cron": "0 7 * * 1", "digest": {"tag": "test"}})
    assert r.status_code == 201, r.text
    assert r.json()["digest"]["tag"] == "test"
