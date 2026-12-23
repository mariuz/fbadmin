"""Readiness: is this fbadmin able to do its work, not only answering HTTP?

``GET /api/health`` says the process is up (liveness). ``GET /api/health/ready`` also checks

* **storage** - the data directory takes a write (a small file written, flushed, read back and removed), and in
  server mode the security database answers;
* **scheduler** - the thread that runs schedules, alerts and follow-ups is alive and has shown a sign of life
  recently (``FBADMIN_READY_SCHEDULER_STALE`` seconds, default 600: a tick can take a while when it waits for
  slow servers).

Each check runs in its own thread with a time limit (``FBADMIN_READY_TIMEOUT``, default 3 s), so a hung disk
(a dead network share) makes the answer "not ready" instead of hanging the probe; while such a check is still
stuck, later probes report it at once instead of starting another one. The answer is public (no login), so
it carries no paths or error details: those go to the log.
"""

from __future__ import annotations

import logging
import os
import shutil
import threading
import time
import uuid
from collections.abc import Callable
from typing import Any

from .config import settings

log = logging.getLogger("fbadmin.readiness")

_running: dict[str, float] = {}  # check name -> start time of a check that has not returned yet
_lock = threading.Lock()


def _timeout() -> float:
    try:
        return max(0.1, float(os.environ.get("FBADMIN_READY_TIMEOUT", "3")))
    except ValueError:
        return 3.0


def _stale_after() -> float:
    try:
        return max(1.0, float(os.environ.get("FBADMIN_READY_SCHEDULER_STALE", "600")))
    except ValueError:
        return 600.0


def _storage() -> dict[str, Any]:
    d = settings.data_dir
    d.mkdir(parents=True, exist_ok=True)
    probe = d / f".ready-{uuid.uuid4().hex}"
    data = os.urandom(16)
    try:
        with open(probe, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        if probe.read_bytes() != data:
            raise OSError("read back other bytes than written")
    finally:
        try:
            probe.unlink()
        except OSError:
            pass
    out: dict[str, Any] = {"ok": True, "free_mb": shutil.disk_usage(d).free // (1024 * 1024)}
    from .api.deps import get_state

    sec = getattr(get_state(), "security", None)
    if sec is not None and sec.server_mode:
        sec.db.execute("SELECT 1").fetchone()
        out["security_db"] = True
    return out


def _scheduler() -> dict[str, Any]:
    from .maintenance import scheduler

    s = scheduler.current()
    if s is None or not s.alive():
        return {"ok": False, "reason": "not running"}
    age = time.time() - s.beat
    limit = max(_stale_after(), 3 * s.interval)
    if age > limit:
        return {"ok": False, "reason": "no sign of life", "last_beat_s": round(age)}
    return {"ok": True, "last_beat_s": round(age)}


CHECKS: dict[str, Callable[[], dict[str, Any]]] = {"storage": _storage, "scheduler": _scheduler}


def _run(name: str, fn: Callable[[], dict[str, Any]], timeout: float) -> dict[str, Any]:
    with _lock:
        since = _running.get(name)
        if since is not None:
            return {"ok": False, "reason": "check hangs", "hanging_s": round(time.time() - since)}
        _running[name] = time.time()
    box: dict[str, Any] = {}

    def work() -> None:
        try:
            box["r"] = fn()
        except Exception as e:  # noqa: BLE001
            log.warning("readiness check %s failed: %s", name, e)
            box["r"] = {"ok": False, "reason": "failed"}
        finally:
            with _lock:
                _running.pop(name, None)

    t = threading.Thread(target=work, name=f"fbadmin-ready-{name}", daemon=True)
    t.start()
    t.join(timeout)
    if t.is_alive():
        log.warning("readiness check %s did not answer within %.1f s", name, timeout)
        return {"ok": False, "reason": "timeout"}
    return box["r"]


def check() -> dict[str, Any]:
    timeout = _timeout()
    checks = {name: _run(name, fn, timeout) for name, fn in CHECKS.items()}
    return {"status": "ready" if all(c["ok"] for c in checks.values()) else "not_ready", "checks": checks}
