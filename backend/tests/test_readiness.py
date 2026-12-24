"""Readiness endpoint (roadmap 2.7): GET /api/health/ready checks fbadmin's own storage and the scheduler, without a
login, and answers 503 with the failing checks (no paths or error texts) when fbadmin cannot do its work. No
Firebird server needed."""

from __future__ import annotations

import threading
import time

from fbadmin import readiness
from fbadmin.maintenance import scheduler

from .test_library import desktop, srv  # noqa: F401 - fixtures


def test_ready(desktop):  # noqa: F811
    r = desktop.get("/api/health/ready")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["status"] == "ready" and body["version"]
    assert body["checks"]["storage"]["ok"] and body["checks"]["storage"]["free_mb"] >= 0
    assert "security_db" not in body["checks"]["storage"]  # desktop mode has none
    sched = body["checks"]["scheduler"]
    assert sched["ok"] is True and 0 <= sched["last_beat_s"] < 60  # just started (a busy machine: a second or two)
    assert desktop.get("/api/health").json()["status"] == "ok"  # liveness unchanged


def test_ready_in_server_mode_without_login(srv):  # noqa: F811
    srv.post("/api/auth/logout")
    srv.cookies.clear()
    r = srv.get("/api/health/ready")
    assert r.status_code == 200, r.text
    assert r.json()["checks"]["storage"]["security_db"] is True
    assert srv.get("/api/servers").status_code == 401  # only the probe is public
    for _ in range(40):  # probes are never rate limited
        assert srv.get("/api/health/ready").status_code == 200


def test_storage_not_writable(desktop, monkeypatch, tmp_path):  # noqa: F811
    blocker = tmp_path / "not-a-dir"
    blocker.write_text("x")
    monkeypatch.setattr(readiness.settings, "data_dir", blocker / "data")  # cannot be created
    r = desktop.get("/api/health/ready")
    assert r.status_code == 503
    body = r.json()
    assert body["status"] == "not_ready"
    assert body["checks"]["storage"] == {"ok": False, "reason": "failed"}  # nothing about the path
    assert str(blocker) not in r.text


def test_scheduler_stopped_or_stuck(desktop, monkeypatch):  # noqa: F811
    s = scheduler.current()
    assert s is not None and s.alive()
    s.beat = time.time() - 700  # a tick that has hung for more than 10 minutes
    r = desktop.get("/api/health/ready")
    assert r.status_code == 503
    stuck = r.json()["checks"]["scheduler"]
    assert stuck["ok"] is False and stuck["reason"] == "no sign of life" and 700 <= stuck["last_beat_s"] < 760
    monkeypatch.setenv("FBADMIN_READY_SCHEDULER_STALE", "3600")
    assert desktop.get("/api/health/ready").status_code == 200
    s.stop()
    r = desktop.get("/api/health/ready")
    assert r.status_code == 503 and r.json()["checks"]["scheduler"] == {"ok": False, "reason": "not running"}


def test_a_hanging_check_does_not_hang_the_probe(desktop, monkeypatch):  # noqa: F811
    release = threading.Event()

    def stuck() -> dict:
        release.wait(10)
        return {"ok": True}

    monkeypatch.setitem(readiness.CHECKS, "storage", stuck)
    monkeypatch.setenv("FBADMIN_READY_TIMEOUT", "0.2")
    try:
        t0 = time.time()
        r = desktop.get("/api/health/ready")
        assert time.time() - t0 < 2
        assert r.status_code == 503 and r.json()["checks"]["storage"] == {"ok": False, "reason": "timeout"}
        # while it is still stuck, the next probe says so at once instead of starting another check
        r = desktop.get("/api/health/ready")
        assert r.json()["checks"]["storage"]["reason"] == "check hangs"
    finally:
        release.set()
    for _ in range(50):
        if not readiness._running:
            break
        time.sleep(0.05)
    assert desktop.get("/api/health/ready").status_code == 200
