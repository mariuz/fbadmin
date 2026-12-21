"""Unused index follow-up (roadmap 2.6): collect better evidence for the unused index finder.

Without the continuous trace, the finder sees only statements slow enough to be sampled, so an index used only by
fast statements shows as unused (``unused_indices.py`` calls that *partial* evidence). A **collection** turns the
continuous trace on with a low threshold for a week (``days``), remembers the trace settings it replaced, and when
the week is over:

* puts the previous trace settings back (``restore``; off, or the old threshold), or keeps the low threshold;
* raises the ``unused.evidence`` alert event (e-mail, Slack, webhook rules), and in server mode notifies the user
  who started it in their inbox;
* the unused indices page then says the evidence covers the collection.

One collection per database, kept in the history store (``unused_collect``). The scheduler's tick calls
``check_due``.
"""

from __future__ import annotations

import json
import logging
import threading
import time
from typing import Any

log = logging.getLogger("fbadmin.unused_followup")

DEFAULT_DAYS = 7
DEFAULT_THRESHOLD_MS = 0  # every statement (the trace still records at most PER_MINUTE a minute)
_lock = threading.Lock()


def _db():
    from . import history

    store = history.get_store()
    if not getattr(store, "_unused_collect_ready", False):
        with store._lock:
            store._db.executescript(
                "CREATE TABLE IF NOT EXISTS unused_collect (server_id TEXT NOT NULL, db_id TEXT NOT NULL, "
                "started_at REAL NOT NULL, until REAL NOT NULL, threshold_ms INTEGER NOT NULL, prev TEXT NOT NULL, "
                "restore INTEGER NOT NULL, user_id INTEGER, username TEXT, state TEXT NOT NULL, ended_at REAL, db_name TEXT, "
                "PRIMARY KEY (server_id, db_id));")
            store._unused_collect_ready = True
    return store


_COLS = ("server_id", "db_id", "started_at", "until", "threshold_ms", "prev", "restore", "user_id", "username",
         "state", "ended_at", "db_name")


def _row(r) -> dict[str, Any]:
    d = dict(zip(_COLS, r, strict=True))
    d["prev"] = json.loads(d["prev"])
    d["restore"] = bool(d["restore"])
    return d


def get(server_id: str, db_id: str) -> dict[str, Any] | None:
    """The database's collection: ``state`` collecting, done or cancelled."""
    store = _db()
    with store._lock:
        r = store._db.execute(f"SELECT {', '.join(_COLS)} FROM unused_collect WHERE server_id = ? AND db_id = ?",
                              (server_id, db_id)).fetchone()
    return _row(r) if r else None


def view(server_id: str, db_id: str, now: float | None = None) -> dict[str, Any] | None:
    c = get(server_id, db_id)
    if c is None:
        return None
    now = now or time.time()
    out = {k: c[k] for k in ("started_at", "until", "threshold_ms", "restore", "username", "state", "ended_at")}
    out["previous"] = c["prev"]
    out["remaining_seconds"] = max(0.0, c["until"] - now) if c["state"] == "collecting" else 0.0
    return out


def start(server_id: str, db_id: str, *, days: float, threshold_ms: int, restore: bool, user_id: int | None,
          username: str | None, db_name: str, now: float | None = None) -> dict[str, Any]:
    """Record a collection; the caller has turned the trace on (it needs the user's credential). The settings
    replaced are those of an earlier collection still running, if any (so restoring goes back to the original)."""
    from . import trace_capture as TC

    now = now or time.time()
    cur = get(server_id, db_id)
    if cur and cur["state"] == "collecting":
        prev = cur["prev"]
    else:
        cfg = TC.config(server_id, db_id)
        prev = {"enabled": cfg["enabled"], "threshold_ms": cfg["threshold_ms"], "psql": cfg["psql"]}
    store = _db()
    with store._lock:
        store._db.execute(f"INSERT OR REPLACE INTO unused_collect ({', '.join(_COLS)}) VALUES "
                          f"({', '.join('?' * len(_COLS))})",
                          (server_id, db_id, now, now + days * 86400, int(threshold_ms), json.dumps(prev),
                           int(restore), user_id, username, "collecting", None, db_name))
    return view(server_id, db_id, now)  # type: ignore[return-value]


def _restore(c: dict[str, Any]) -> None:
    """Put back the trace settings the collection replaced, unless someone changed them since."""
    from ..security import runas
    from . import trace_capture as TC

    cfg = TC.config(c["server_id"], c["db_id"])
    if not cfg["enabled"] or cfg["threshold_ms"] != c["threshold_ms"]:
        return  # turned off or changed by hand meanwhile: leave it
    p = c["prev"]
    old = TC.save(c["server_id"], c["db_id"], bool(p["enabled"]), int(p["threshold_ms"]), None, bool(p.get("psql")))
    try:  # server mode: as the user the trace runs as (the scheduler has no signed-in user)
        with runas.acting_as(cfg["run_as"], "continuous trace capture for this database"):
            TC.sync(c["server_id"], c["db_id"])
    finally:
        runas.revoke(old)


def _end(server_id: str, db_id: str, state: str, now: float) -> None:
    store = _db()
    with store._lock:
        store._db.execute("UPDATE unused_collect SET state = ?, ended_at = ? WHERE server_id = ? AND db_id = ?",
                          (state, now, server_id, db_id))


def cancel(server_id: str, db_id: str, now: float | None = None) -> dict[str, Any] | None:
    """Stop a collection early; restores the previous trace settings when it was asked to."""
    now = now or time.time()
    with _lock:
        c = get(server_id, db_id)
        if c is None or c["state"] != "collecting":
            return view(server_id, db_id, now)
        if c["restore"]:
            _restore(c)
        _end(server_id, db_id, "cancelled", now)
    return view(server_id, db_id, now)


def _notify(c: dict[str, Any]) -> None:
    from .. import inbox
    from ..alerts.engine import emit
    name = c["db_name"] or "the database"
    days = round((c["until"] - c["started_at"]) / 86400, 1)
    days_s = f"{days:g}"
    restored = " The previous trace settings are back." if c["restore"] else \
        f" The continuous trace keeps its {c['threshold_ms']} ms threshold."
    title = f"Unused indices of {name}: {days_s} day(s) of evidence collected"
    text = (f"The continuous trace recorded the statements of {name} above {c['threshold_ms']} ms for {days_s} day(s): "
            f"open Unused indices to see which indices no plan used.{restored}")
    emit("unused.evidence", "info", title, text, server_id=c["server_id"], database_id=c["db_id"])
    sec = inbox._security()
    if sec is None or c["user_id"] is None:
        return
    u = sec.db.get_user(int(c["user_id"]))
    if not u or not u.get("active", 1):
        return

    def check(_who):
        from ..security.access import READ, require_level

        require_level(c["server_id"], c["db_id"], READ, "unused indices")

    inbox.deliver([u], kind="reminder", title=title, text=text, by=None,
                  link={"type": "unused-indices", "server_id": c["server_id"], "database_id": c["db_id"],
                        "database": name}, check=check)


def check_due(now: float | None = None) -> int:
    """End the collections whose period is over: restore, alert, notify. Returns how many ended."""
    now = now or time.time()
    store = _db()
    with store._lock:
        due = [_row(r) for r in store._db.execute(
            f"SELECT {', '.join(_COLS)} FROM unused_collect WHERE state = 'collecting' AND until <= ?",
            (now,)).fetchall()]
    for c in due:
        with _lock:
            cur = get(c["server_id"], c["db_id"])
            if cur is None or cur["state"] != "collecting" or cur["until"] > now:
                continue
            try:
                if c["restore"]:
                    _restore(c)
            except Exception:  # noqa: BLE001 - still end it and tell
                log.exception("could not restore the trace settings of %s/%s", c["server_id"], c["db_id"])
            _end(c["server_id"], c["db_id"], "done", now)
        _notify(c)
    return len(due)


def forget(server_id: str, db_id: str) -> None:
    store = _db()
    with store._lock:
        store._db.execute("DELETE FROM unused_collect WHERE server_id = ? AND db_id = ?", (server_id, db_id))
