"""Disconnect follow-ups (roadmap 2.7): a tab that never said goodbye is forgotten after FBADMIN_TAB_TIMEOUT and,
when it was the last one, everything is disconnected; servers marked "connect on start" are connected when the
desktop UI starts afresh; the tabs' heartbeat does not keep a login session alive. No Firebird server needed."""

from __future__ import annotations

import time

from fbadmin import connstate

from .test_library import desktop, srv  # noqa: F401 - fixtures
from .test_security import ADMIN_PW, login

UI = {"X-Fbadmin-Client": "ui"}


def test_tabs_that_never_said_goodbye(monkeypatch):
    connstate.reset()
    closed: list[str] = []
    monkeypatch.setattr(connstate, "_on_all_closed", closed.append)
    try:
        now = time.time()
        connstate.hello("tab-aaaaaaaa")
        connstate.hello("tab-bbbbbbbb")
        assert connstate.reap_tabs(now + 300) == [] and closed == []  # within the 10 minutes
        connstate._tabs[""]["tab-aaaaaaaa"] = now - 700           # a crashed browser
        assert connstate.reap_tabs(now) == [] and closed == []     # another tab is open
        assert list(connstate._tabs[""]) == ["tab-bbbbbbbb"]
        connstate.hello("tab-bbbbbbbb", start=False)               # alive
        assert connstate.reap_tabs(now + 500) == []
        assert connstate.reap_tabs(time.time() + 601) == [""] and closed == [""]
        assert connstate.reap_tabs(time.time() + 1200) == [] and closed == [""]  # once
        monkeypatch.setenv("FBADMIN_TAB_TIMEOUT", "0")              # turned off
        connstate.hello("tab-cccccccc")
        assert connstate.reap_tabs(time.time() + 10**6) == []
        monkeypatch.setenv("FBADMIN_TAB_TIMEOUT", "60")
        assert connstate.reap_tabs(time.time() + 61) == [""] and closed == ["", ""]
    finally:
        connstate.reset()


def test_connect_on_start(desktop, monkeypatch):  # noqa: F811
    c = desktop
    connstate.reset()
    monkeypatch.setenv("FBADMIN_DISCONNECT_ON_CLOSE", "0.1")
    try:
        auto = c.post("/api/servers", json={"name": "auto", "host": "h", "password": "pw", "connect_on_start": True}).json()
        c.post("/api/servers", json={"name": "nopw", "host": "h", "connect_on_start": True}).json()
        plain = c.post("/api/servers", json={"name": "plain", "host": "h", "password": "pw"}).json()
        assert auto["connect_on_start"] and not plain["connect_on_start"]
        connstate.reset()  # fbadmin (re)started: everything disconnected

        def off() -> set[str]:
            return {s["name"] for s in c.get("/api/servers", headers=UI).json() if s["disconnected"]}

        assert {"auto", "nopw", "plain"} <= off()
        r = c.post("/api/client/alive", json={"tab": "tab-aaaaaaaa"}, headers=UI)
        assert r.status_code == 200 and {"auto", "plain"} <= off()  # a heartbeat does not start the UI
        r = c.post("/api/client/hello", json={"tab": "tab-aaaaaaaa"}, headers=UI).json()
        assert r["connected"] == [auto["id"]] and r["tab_timeout"] == 600
        assert "auto" not in off() and {"nopw", "plain"} <= off()  # no saved password: asks as before
        # the user disconnects it; a reload or another tab does not connect it again
        c.post(f"/api/servers/{auto['id']}/disconnect", headers=UI)
        assert c.post("/api/client/hello", json={"tab": "tab-bbbbbbbb"}, headers=UI).json()["connected"] == []
        assert "auto" in off()
        # every tab closed: the next UI starts afresh
        c.post("/api/client/bye", json={"tab": "tab-aaaaaaaa"}, headers=UI)
        c.post("/api/client/bye", json={"tab": "tab-bbbbbbbb"}, headers=UI)
        time.sleep(0.4)
        assert c.post("/api/client/hello", json={"tab": "tab-cccccccc"}, headers=UI).json()["connected"] == [auto["id"]]
        # unmarked: no longer connected on start
        c.put(f"/api/servers/{auto['id']}", json={"connect_on_start": False})
        connstate.reset()
        assert c.post("/api/client/hello", json={"tab": "tab-dddddddd"}, headers=UI).json()["connected"] == []
    finally:
        connstate.reset()


def test_server_mode_heartbeat_and_no_connect_on_start(srv):  # noqa: F811
    from fbadmin.api.deps import get_state

    c = srv
    connstate.reset()
    try:
        login(c, "admin@example.org", ADMIN_PW)
        c.post("/api/servers", json={"name": "auto", "host": "h", "password": "pw", "connect_on_start": True})
        connstate.reset()
        assert c.post("/api/client/hello", json={"tab": "tab-aaaaaaaa"}, headers=UI).json()["connected"] == []
        sessions = get_state().security.sessions
        (s,) = sessions._sessions.values()
        s.last_seen -= 100
        seen = s.last_seen
        assert c.post("/api/client/alive", json={"tab": "tab-aaaaaaaa"}, headers=UI).status_code == 200
        assert s.last_seen == seen  # the heartbeat is not activity
        assert connstate._tabs["admin@example.org"]["tab-aaaaaaaa"] > seen + 99
        c.get("/api/servers")
        assert s.last_seen > seen + 99
    finally:
        connstate.reset()
