"""Unused index follow-up (roadmap 2.6): with partial evidence, a week of continuous trace with a low threshold;
when it is over the previous trace settings come back, the unused.evidence alert is raised, the user who started
it is notified, and the finder calls the evidence good."""

from __future__ import annotations

import time

from fbadmin.monitoring import trace_capture as TC
from fbadmin.monitoring import unused_followup as UF

from .conftest import requires_server
from .test_library import srv  # noqa: F401 - fixture
from .test_security import ADMIN_PW, login


def _alerts(monkeypatch) -> list[tuple]:
    sent: list[tuple] = []
    import fbadmin.alerts.engine as E

    monkeypatch.setattr(E, "emit", lambda *a, **kw: sent.append((a, kw)) or [])
    return sent


@requires_server
def test_collect_a_week_of_evidence(client, database, monkeypatch):
    sid, dbid = database
    base = f"/api/servers/{sid}/databases/{dbid}/monitoring"
    sent = _alerts(monkeypatch)
    assert client.get(base + "/unused-indices/collect").json() == {"collection": None}
    r = client.post(base + "/unused-indices/collect", json={})
    assert r.status_code == 400 and "Record the history" in r.text  # the trace feeds the history
    client.put(base + "/history/tracking", json={"enabled": True})
    try:
        assert client.put(base + "/trace-capture", json={"enabled": True, "threshold_ms": 500}).status_code == 200
        r = client.post(base + "/unused-indices/collect", json={"days": 7, "threshold_ms": 0})
        assert r.status_code == 200, r.text
        c = r.json()["collection"]
        assert c["state"] == "collecting" and c["threshold_ms"] == 0 and c["restore"]
        assert c["previous"] == {"enabled": True, "threshold_ms": 500, "psql": False}
        assert 6.9 * 86400 < c["remaining_seconds"] <= 7 * 86400
        assert TC.config(sid, dbid)["threshold_ms"] == 0 and TC.config(sid, dbid)["enabled"]
        rep = client.get(base + "/unused-indices").json()
        assert rep["collection"]["state"] == "collecting" and rep["quality"] != "good"

        # not yet over; then the week is over: restored, alerted
        assert UF.check_due(time.time() + 86400) == 0
        later = time.time() + 7 * 86400 + 60
        assert UF.check_due(later) == 1 and UF.check_due(later) == 0
        assert TC.config(sid, dbid)["threshold_ms"] == 500 and TC.config(sid, dbid)["enabled"]
        assert [a[0] for a, _ in sent] == ["unused.evidence"]
        assert "7 day(s) of evidence" in sent[0][0][2] and sent[0][1]["database_id"] == dbid
        c = client.get(base + "/unused-indices/collect").json()["collection"]
        assert c["state"] == "done" and c["ended_at"] == later
        rep = client.get(base + "/unused-indices", params={"days": 30}).json()
        assert rep["quality"] == "good"
        assert client.get(base + "/unused-indices", params={"days": 90}).json()["quality"] == "good"

        # cancelled early: back to the previous settings at once (here: the trace was off)
        client.put(base + "/trace-capture", json={"enabled": False, "threshold_ms": 200})
        client.post(base + "/unused-indices/collect", json={"days": 3, "threshold_ms": 5})
        assert TC.config(sid, dbid)["enabled"] and TC.config(sid, dbid)["threshold_ms"] == 5
        c = client.delete(base + "/unused-indices/collect").json()["collection"]
        assert c["state"] == "cancelled" and not TC.config(sid, dbid)["enabled"]
        assert TC.config(sid, dbid)["threshold_ms"] == 200
        assert client.get(base + "/unused-indices").json()["quality"] != "good"

        # changed by hand meanwhile: left as it is; restore=False keeps the low threshold
        client.post(base + "/unused-indices/collect", json={"days": 1, "threshold_ms": 5})
        client.put(base + "/trace-capture", json={"enabled": True, "threshold_ms": 50})
        UF.check_due(time.time() + 86400 + 60)
        assert TC.config(sid, dbid)["threshold_ms"] == 50
        client.post(base + "/unused-indices/collect", json={"days": 1, "threshold_ms": 5, "restore": False})
        UF.check_due(time.time() + 86400 + 60)
        assert TC.config(sid, dbid)["threshold_ms"] == 5 and TC.config(sid, dbid)["enabled"]
        assert "keeps its 5 ms threshold" in sent[-1][0][3]
    finally:
        client.put(base + "/trace-capture", json={"enabled": False, "threshold_ms": 200})
        client.delete(base + "/history")
        client.put(base + "/history/tracking", json={"enabled": False})
    assert client.get(base + "/unused-indices/collect").json() == {"collection": None}  # forgotten with the history


def test_reminder_in_the_inbox(srv, monkeypatch):  # noqa: F811
    c = srv
    login(c, "admin@example.org", ADMIN_PW)
    _alerts(monkeypatch)
    s = c.post("/api/servers", json={"name": "prod", "host": "h"}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "sales", "path": "/db/sales.fdb"}).json()
    me = c.get("/api/auth/status").json()["user"]
    UF.start(s["id"], db["id"], days=7, threshold_ms=0, restore=False, user_id=me["id"], username=me["username"], db_name="sales",
             now=time.time() - 7 * 86400 - 10)
    assert UF.check_due() == 1
    items = c.get("/api/inbox").json()["items"]
    assert len(items) == 1 and items[0]["kind"] == "reminder"
    assert items[0]["title"] == "Unused indices of sales: 7 day(s) of evidence collected"
    assert items[0]["link"] == {"type": "unused-indices", "server_id": s["id"], "database_id": db["id"], "database": "sales"}
