"""Personal notifications (roadmap 2.6): @mentions in comments and change requests, and change request updates
for their author, only to users who may see the target. No Firebird server needed."""

from __future__ import annotations

from fbadmin import changes as CR
from fbadmin import inbox as I
from fbadmin.alerts import channels as ch
from fbadmin.alerts.store import Channel
from fbadmin.alerts.store import get_store as alert_store

from .test_library import _switch, desktop, srv  # noqa: F401 - fixtures
from .test_security import ADMIN_PW, login


def test_mentions_are_parsed():
    assert I.mentions("@dave please look, @Erin. cc @dave and @ann@example.org") == ["dave", "Erin", "ann@example.org"]
    assert I.mentions("mail bob@example.org or see a@b") == []
    assert I.mentions("(@x_1) @-nope @.nope") == ["x_1"]
    assert I.mentions(None) == []


def _setup(c):
    login(c, "admin@example.org", ADMIN_PW)
    for name in ("dave", "erin"):
        r = c.post("/api/admin/users", json={"username": name, "password": f"{name}-password", "role": "user",
                                             "email": f"{name}@example.org"})
        assert r.status_code == 201, r.text
    s = c.post("/api/servers", json={"name": "prod", "host": "h1", "shared": True}).json()
    sales = c.post(f"/api/servers/{s['id']}/databases", json={"name": "sales", "path": "/db/sales.fdb"}).json()
    hr = c.post(f"/api/servers/{s['id']}/databases", json={"name": "hr", "path": "/db/hr.fdb"}).json()
    for user, db in (("dave", sales), ("erin", hr)):
        assert c.post("/api/admin/access/grants", json={"subject_type": "user", "subject": user, "server_id": s["id"],
                                                        "db_id": db["id"], "level": "read"}).status_code == 201
    return s["id"], sales["id"], hr["id"]


def test_mentions_in_comments(srv):  # noqa: F811
    c = srv
    sid, sales, _hr = _setup(c)
    target = {"kind": "object", "server_id": sid, "database_id": sales, "otype": "tables", "name": "ORDERS"}
    r = c.post("/api/comments", json={**target, "text": "@dave @erin @nobody is ORDERS_IDX still needed?"})
    assert r.status_code == 201, r.text
    cid = r.json()["id"]
    assert c.get("/api/inbox").json()["items"] == []  # nobody notifies themselves

    _switch(c, "dave", "dave-password")
    box = c.get("/api/inbox").json()
    assert box["enabled"] and box["unread"] == 1
    n = box["items"][0]
    assert n["kind"] == "mention" and n["title"] == "admin@example.org mentioned you on table ORDERS"
    assert n["link"]["type"] == "object" and n["link"]["name"] == "ORDERS" and n["link"]["database"] == "sales"
    assert n["link"]["comment_id"] == cid and "still needed" in n["text"] and not n["read"]
    assert c.post("/api/inbox/read", json={"ids": [n["id"]]}).json() == {"marked": 1, "unread": 0}
    # dave answers, mentioning the admin (whose name is an e-mail address)
    c.post("/api/comments", json={**target, "text": "@admin@example.org yes, the nightly report uses it"})

    _switch(c, "erin", "erin-password")
    assert c.get("/api/inbox").json()["items"] == []  # erin may not read sales: not told

    _switch(c, "admin@example.org", ADMIN_PW)
    box = c.get("/api/inbox").json()
    assert [x["title"] for x in box["items"]] == ["dave mentioned you on table ORDERS"]
    # an edit notifies only the users it newly mentions
    assert c.put(f"/api/comments/{cid}", json={"text": "@dave is ORDERS_IDX still needed? (edited)"}).status_code == 200
    _switch(c, "dave", "dave-password")
    assert c.get("/api/inbox").json()["unread"] == 0
    nid = c.get("/api/inbox").json()["items"][0]["id"]
    assert c.delete(f"/api/inbox/{nid}").status_code == 204
    assert c.get("/api/inbox").json()["items"] == []
    assert c.delete(f"/api/inbox/{nid}").status_code == 404
    assert c.get("/api/inbox/users", params={"q": "da"}).json() == ["dave"]


def test_change_request_updates_for_the_author(srv):  # noqa: F811
    c = srv
    sid, sales, _hr = _setup(c)
    _switch(c, "dave", "dave-password")
    r = c.post("/api/changes", json={"server_id": sid, "database_id": sales, "title": "Add index",
                                     "sql": "CREATE INDEX X ON T (A)", "description": "for the report, @erin"})
    assert r.status_code == 201, r.text
    cr = r.json()
    _switch(c, "admin@example.org", ADMIN_PW)
    assert c.post(f"/api/changes/{cr['id']}/comments", json={"text": "Which report?"}).status_code == 200
    assert c.post(f"/api/changes/{cr['id']}/reject", json={"text": "@dave use the existing index"}).status_code == 200

    _switch(c, "dave", "dave-password")
    titles = [x["title"] for x in c.get("/api/inbox").json()["items"]]
    # newest first; the rejection both mentions and concerns dave: one notification
    assert titles == [f"admin@example.org rejected your change request #{cr['number']} (Add index)",
                      f"admin@example.org commented on your change request #{cr['number']} (Add index)"]
    link = c.get("/api/inbox").json()["items"][0]["link"]
    assert link["type"] == "change" and link["change_id"] == cr["id"] and link["database"] == "sales"
    # dave comments on his own request: he is not told about it
    c.post(f"/api/changes/{cr['id']}/comments", json={"text": "ok"})
    assert len(c.get("/api/inbox").json()["items"]) == 2
    _switch(c, "erin", "erin-password")
    assert c.get("/api/inbox").json()["items"] == []  # erin cannot see sales


def test_mention_by_email(srv, monkeypatch):  # noqa: F811
    c = srv
    sid, sales, _hr = _setup(c)
    sent: list[tuple[dict, dict]] = []
    monkeypatch.setattr(ch, "send_email", lambda chan, alert: sent.append((chan.settings, alert)) or "ok")
    chan = alert_store().add_channel(Channel(name="SMTP", kind="email", settings={"host": "smtp.example.org",
                                                                                 "from_addr": "fbadmin@example.org",
                                                                                 "to": "ops@example.org"}))
    assert c.put("/api/inbox/settings", json={"email_channel": chan.id}).json()["email_ready"] is True
    assert c.put("/api/inbox/settings", json={"email_channel": "nope"}).status_code == 400
    _switch(c, "dave", "dave-password")
    assert c.get("/api/inbox/settings").status_code == 403
    p = c.get("/api/inbox/prefs").json()
    assert p == {"enabled": True, "email": False, "email_available": True, "address": "dave@example.org"}
    assert c.put("/api/inbox/prefs", json={"email": True}).json()["email"] is True
    _switch(c, "admin@example.org", ADMIN_PW)
    c.post("/api/comments", json={"kind": "object", "server_id": sid, "database_id": sales, "otype": "tables",
                                  "name": "T", "text": "@dave @erin have a look"})
    I.flush()
    assert len(sent) == 1  # dave (erin may not see it, and has not asked for e-mail)
    settings, alert = sent[0]
    assert settings["to"] == "dave@example.org" and settings["host"] == "smtp.example.org"
    assert alert["title"] == "admin@example.org mentioned you on table T"


def test_desktop_mode_has_no_inbox(desktop):  # noqa: F811
    c = desktop
    assert c.get("/api/inbox").json() == {"enabled": False, "items": [], "unread": 0}
    assert c.get("/api/inbox/users").json() == []
    s = c.post("/api/servers", json={"name": "p", "host": "h"}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "d", "path": "/db/d.fdb"}).json()
    assert c.post("/api/comments", json={"kind": "object", "server_id": s["id"], "database_id": db["id"],
                                         "otype": "tables", "name": "T", "text": "@someone hi"}).status_code == 201
    assert I.get_store().items == []
    assert CR.get_store() is not None
