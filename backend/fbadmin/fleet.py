"""Fleet health (roadmap 2.5): one row per database the user may see, from what fbadmin already keeps.

Opening the page connects to no database: every value comes from fbadmin's own stores (the history sampler,
the last check-up, the forecast, the scheduler's run history, change requests, the alert history, the
continuous trace). A value that was never recorded is ``None`` and shown as such.

Each row gets a ``status`` (``critical`` > ``warning`` > ``ok`` > ``unknown``) from its worst signal, and the
``problems`` that set it, so the table can be sorted and filtered by what needs attention.
"""

from __future__ import annotations

import json
import threading
import time
from typing import Any

BACKUP_WARN_HOURS = 36    # newest backup older than this: warning
BACKUP_CRIT_HOURS = 24 * 7
SAMPLE_STALE = 3600       # tracked, but no sample for an hour: warning
RANK = {"critical": 3, "warning": 2, "ok": 1, "unknown": 0}
UNTAGGED = "untagged"     # the tag filter value for databases without an environment tag


def check_tag(tag: str | None) -> str | None:
    """A tag filter: one of the environment tags (security/prodguard.py), ``untagged``, or None for all."""
    from .security.prodguard import TAGS

    tag = (tag or "").strip().lower() or None
    if tag is not None and tag not in (*TAGS, UNTAGGED):
        raise ValueError(f"Unknown tag {tag!r}: use one of {', '.join((*TAGS, UNTAGGED))}")
    return tag


def tag_matches(db, tag: str | None) -> bool:
    if tag is None:
        return True
    return (getattr(db, "tag", None) or UNTAGGED) == tag


def _checkup(sid: str, dbid: str, hist: list[dict]) -> dict[str, Any] | None:
    from .monitoring import checkup

    rep = (checkup.last(sid, dbid) or {}).get("report")
    best = None
    if rep:
        best = {"at": rep["generated_at"], **rep["summary"], "source": "scheduled" if rep.get("schedule") else "manual"}
    run = next((h for h in hist if h["kind"] == "checkup" and h["status"] in ("findings", "finished")), None)
    if run and run.get("summary") and (best is None or (run.get("finished_at") or 0) > best["at"]):
        best = {"at": run.get("finished_at"), **run["summary"], "source": "scheduled"}
    return best


def _backup(hist: list[dict], now: float) -> dict[str, Any] | None:
    ok = next((h for h in hist if h["kind"] == "backup" and h["status"] == "finished"), None)
    failed = next((h for h in hist if h["kind"] == "backup" and h["status"] == "failed"), None)
    if not ok and not failed:
        return None
    at = ok.get("finished_at") if ok else None
    return {"at": at, "age_hours": round((now - at) / 3600, 1) if at else None, "file": (ok or {}).get("file"),
            "last_failed_at": failed.get("finished_at") if failed and (not ok or failed["finished_at"] > ok["finished_at"])
            else None, "error": failed.get("error") if failed and (not ok or failed["finished_at"] > ok["finished_at"])
            else None}


def _drift(hist: list[dict]) -> dict[str, Any] | None:
    run = next((h for h in hist if h["kind"] == "schema_drift" and h["status"] in ("drift", "finished", "failed")), None)
    if not run:
        return None
    return {"at": run.get("finished_at"), "drift": run["status"] == "drift", "failed": run["status"] == "failed",
            "summary": run.get("summary")}


def _errors(sid: str, dbid: str, tracing: bool, now: float) -> dict[str, Any] | None:
    """Errors the continuous trace saw in 24 h; None when it is off and saw none (nothing to count)."""
    from .monitoring import trace_errors

    try:
        c = trace_errors.counts(sid, dbid, now - 86400)
    except Exception:  # noqa: BLE001
        return None
    return c if tracing or c["total"] else None


def row(sid: str, srv, db, *, hist: list[dict], changes: list, alerts: list[dict], now: float) -> dict[str, Any]:
    from .monitoring import forecast, history, trace_capture

    tracked = history.get_store().is_tracked(sid, db.id)
    cfg = trace_capture.config(sid, db.id)
    r: dict[str, Any] = {
        "server_id": sid, "server": srv.name, "database_id": db.id, "database": db.name,
        "tag": getattr(db, "tag", None),
        "history": {"tracked": bool(tracked), "last_sample": (tracked or {}).get("last_sample"),
                    "error": (tracked or {}).get("last_error")},
        "checkup": _checkup(sid, db.id, hist),
        "forecast": forecast.summary(sid, db.id),
        "backup": _backup(hist, now),
        "drift": _drift(hist),
        "changes": {"open": sum(1 for c in changes if c.status == "open"),
                    "approved": sum(1 for c in changes if c.status == "approved"),
                    "failed": sum(1 for c in changes if c.status == "failed")},
        "trace": {"enabled": cfg["enabled"], **{k: v for k, v in trace_capture.status(sid, db.id).items()
                                                if k in ("state", "error", "captured")}},
        "errors_24h": _errors(sid, db.id, cfg["enabled"], now),
        "alerts_24h": {"total": len(alerts), "critical": sum(1 for a in alerts if a["level"] == "critical"),
                       "last": alerts[0]["title"] if alerts else None},
        "schedules": sorted({h["kind"] for h in hist}),
    }
    problems: list[tuple[str, str, str]] = []  # (key, severity, text): the key is stable, the text has numbers
    c = r["checkup"]
    if c and c.get("critical"):
        problems.append(("checkup", "critical", f"check-up: {c['critical']} critical finding(s)"))
    elif c and c.get("warning"):
        problems.append(("checkup", "warning", f"check-up: {c['warning']} warning(s)"))
    f = r["forecast"]
    if f and f["severity"] in ("critical", "warning"):
        problems.append(("forecast", f["severity"], f"forecast: {f['title']}"))
    b = r["backup"]
    if b and b.get("error"):
        problems.append(("backup_failed", "critical", "the last backup failed"))
    elif b and b.get("age_hours") is not None and b["age_hours"] > BACKUP_CRIT_HOURS:
        problems.append(("backup_old", "critical", f"newest backup {round(b['age_hours'] / 24)} days old"))
    elif b and b.get("age_hours") is not None and b["age_hours"] > BACKUP_WARN_HOURS:
        problems.append(("backup_old", "warning", f"newest backup {round(b['age_hours'])} h old"))
    d = r["drift"]
    if d and d["drift"]:
        problems.append(("drift", "warning", "schema drift"))
    if r["changes"]["failed"]:
        problems.append(("changes_failed", "warning", f"{r['changes']['failed']} change request(s) failed"))
    h = r["history"]
    if h["tracked"] and h["error"]:
        problems.append(("sampling", "warning", f"sampling fails: {h['error']}"))
    elif h["tracked"] and h["last_sample"] and now - h["last_sample"] > SAMPLE_STALE:
        problems.append(("sampling", "warning", "no recent history sample"))
    if r["trace"]["enabled"] and r["trace"]["state"] != "running":
        problems.append(("trace", "warning", "the continuous trace is not running"))
    e = r["errors_24h"]
    if e and e["new_kinds"]:
        problems.append(("errors_new", "warning", f"{e['new_kinds']} new kind(s) of error in 24 h"))
    if r["alerts_24h"]["critical"]:
        problems.append(("alerts", "critical", f"{r['alerts_24h']['critical']} critical alert(s) in 24 h"))
    known = any(r[k] for k in ("checkup", "forecast", "backup", "drift")) or h["tracked"]
    status = max((p[1] for p in problems), key=RANK.get, default="ok" if known else "unknown")
    r["status"] = status
    ranked = sorted(problems, key=lambda p: -RANK[p[1]])
    r["problems"] = [p[2] for p in ranked]
    r["problem_keys"] = [p[0] for p in ranked]
    return r


def _context(now: float) -> dict[str, Any]:
    """What every row needs, read once: the scheduler's run history by database, change requests, alerts."""
    from . import changes as CR
    from .alerts.engine import get_engine
    from .maintenance.scheduler import get_scheduler

    sch = get_scheduler()
    with sch._lock:
        by_db: dict[tuple[str, str], set[str]] = {}
        for s in sch.schedules.values():
            by_db.setdefault((s.server_id, s.database_id), set()).add(s.id)
        history = list(reversed(sch.history))  # newest first
    try:
        recent = [a for a in get_engine().recent(2000) if a.get("time", 0) >= now - 86400]
    except Exception:  # noqa: BLE001
        recent = []
    return {"by_db": by_db, "history": history, "changes": CR.get_store().all(), "alerts": recent}


def _row(ctx: dict[str, Any], srv, db, now: float) -> dict[str, Any]:
    ids = ctx["by_db"].get((srv.id, db.id), set())
    return row(srv.id, srv, db, hist=[h for h in ctx["history"] if h.get("schedule_id") in ids], now=now,
               changes=[c for c in ctx["changes"] if (c.server_id, c.database_id) == (srv.id, db.id)],
               alerts=[a for a in ctx["alerts"] if (a.get("server_id"), a.get("database_id")) == (srv.id, db.id)])


def fleet(now: float | None = None, tag: str | None = None) -> dict[str, Any]:
    """Every database the user may see; with ``tag``, only those with that environment tag (or ``untagged``).
    ``tags`` counts the visible databases per tag, whatever the filter, for the filter's choices. Each row has
    ``since``: how it changed since the snapshot of about a day ago (see :func:`since`)."""
    from .api.deps import get_state
    from .links import may_read

    now = now or time.time()
    st = get_state()
    ctx = _context(now)
    tag = check_tag(tag)
    rows = []
    tags: dict[str, int] = {}
    for srv in st.store.list():
        for db in srv.databases:
            if not may_read(srv.id, db.id):
                continue
            key = getattr(db, "tag", None) or UNTAGGED
            tags[key] = tags.get(key, 0) + 1
            if not tag_matches(db, tag):
                continue
            rows.append(_row(ctx, srv, db, now))
    then = snapshots_before(now - DAY, [(r["server_id"], r["database_id"]) for r in rows], oldest=now - SINCE_MIN_AGE)
    for r in rows:
        r["since"] = since(r, then.get((r["server_id"], r["database_id"])))
    rows.sort(key=lambda r: (-RANK[r["status"]], r["server"].lower(), r["database"].lower()))
    counts = {k: sum(1 for r in rows if r["status"] == k) for k in RANK}
    return {"generated_at": now, "databases": rows, "counts": counts, "tag": tag, "tags": tags,
            "thresholds": {"backup_warn_hours": BACKUP_WARN_HOURS, "backup_crit_hours": BACKUP_CRIT_HOURS}}


# ===================================================================== since yesterday
# Every hour the scheduler's tick records each database's status and problems (whoever looks at the page), so a
# row can say what changed since about a day ago: worse, better, the problems that are new and those resolved.
DAY = 86400
SNAPSHOT_EVERY = 3600
SNAPSHOT_KEEP = 8 * DAY
SINCE_MIN_AGE = 6 * 3600  # with less than a day of snapshots, compare with the oldest if it is this old
_snap_lock = threading.Lock()
_last_snapshot = 0.0


def _db():
    from .monitoring import history

    store = history.get_store()
    if not getattr(store, "_fleet_ready", False):
        with store._lock:
            store._db.executescript(
                "CREATE TABLE IF NOT EXISTS fleet_status (server_id TEXT NOT NULL, db_id TEXT NOT NULL, ts REAL NOT NULL, "
                "status TEXT NOT NULL, problems TEXT NOT NULL, PRIMARY KEY (server_id, db_id, ts));")
            store._fleet_ready = True
    return store


def _every_server(st) -> list:
    """Every registered server, whoever registered it: in server mode the shared ones and each user's own (the
    scheduler thread has no signed-in user to scope the store to)."""
    from .security.servers import UserScopedStore

    store = st.store
    if not isinstance(store, UserScopedStore):
        return store.list()
    out = list(store.shared.list())
    seen = {s.id for s in out}
    for u in st.security.db.list_users():
        for s in store.user_store(int(u["id"])).list():
            if s.id not in seen:
                seen.add(s.id)
                out.append(s)
    return out


def snapshot(now: float | None = None) -> int:
    """Record the status and problems of every registered database (no access filter: a background job)."""
    from .api.deps import get_state

    now = now or time.time()
    ctx = _context(now)
    out = []
    for srv in _every_server(get_state()):
        for db in srv.databases:
            try:
                r = _row(ctx, srv, db, now)
            except Exception:  # noqa: BLE001 - one database must not stop the others
                continue
            out.append((srv.id, db.id, now, r["status"],
                        json.dumps([{"key": k, "text": t} for k, t in zip(r["problem_keys"], r["problems"], strict=True)])))
    store = _db()
    with store._lock:
        store._db.executemany("INSERT OR REPLACE INTO fleet_status VALUES (?, ?, ?, ?, ?)", out)
        store._db.execute("DELETE FROM fleet_status WHERE ts < ?", (now - SNAPSHOT_KEEP,))
    return len(out)


def snapshot_due(now: float | None = None) -> bool:
    """Called by the scheduler's tick: a snapshot when the last one is an hour old."""
    global _last_snapshot
    now = now or time.time()
    with _snap_lock:
        if now - _last_snapshot < SNAPSHOT_EVERY:
            return False
        if not _last_snapshot:  # after a restart: the newest snapshot recorded
            store = _db()
            with store._lock:
                _last_snapshot = store._db.execute("SELECT COALESCE(MAX(ts), 0) FROM fleet_status").fetchone()[0]
            if now - _last_snapshot < SNAPSHOT_EVERY:
                return False
        _last_snapshot = now
    snapshot(now)
    return True


def snapshots_before(at: float, keys: list[tuple[str, str]], oldest: float | None = None) -> dict[tuple[str, str], dict]:
    """For each database, the newest snapshot at or before ``at``; without one, the oldest snapshot if it is
    older than ``oldest``."""
    if not keys:
        return {}
    store = _db()
    out: dict[tuple[str, str], dict] = {}
    with store._lock:
        rows = store._db.execute(
            "SELECT server_id, db_id, ts, status, problems FROM fleet_status f WHERE ts = (SELECT MAX(ts) FROM fleet_status "
            "g WHERE g.server_id = f.server_id AND g.db_id = f.db_id AND g.ts <= ?)", (at,)).fetchall()
        if oldest is not None:
            rows += store._db.execute(
                "SELECT server_id, db_id, ts, status, problems FROM fleet_status f WHERE ts = (SELECT MIN(ts) FROM "
                "fleet_status g WHERE g.server_id = f.server_id AND g.db_id = f.db_id) AND ts <= ?", (oldest,)).fetchall()
    want = set(keys)
    for sid, dbid, ts, status, problems in rows:
        if (sid, dbid) in want and (sid, dbid) not in out:
            out[(sid, dbid)] = {"ts": ts, "status": status, "problems": json.loads(problems)}
    return out


def since(r: dict[str, Any], then: dict | None) -> dict[str, Any] | None:
    """How a row changed since a snapshot: ``change`` (worse, better, same), the problems that are ``new`` and
    those ``resolved`` (by their keys, so "backup 40 h old" and "backup 41 h old" are the same problem)."""
    if then is None:
        return None
    old = {p["key"]: p["text"] for p in then["problems"]}
    cur = dict(zip(r["problem_keys"], r["problems"], strict=True))
    bad = ("critical", "warning")
    a, b = RANK.get(then["status"], 0), RANK[r["status"]]
    if a == b:
        change = "same"
    elif 0 in (a, b):  # unknown before or now: worse only when it is a problem now, better when it was one
        change = "worse" if r["status"] in bad else "better" if then["status"] in bad else "same"
    else:
        change = "worse" if b > a else "better"
    return {"at": then["ts"], "status": then["status"], "change": change,
            "new": [t for k, t in cur.items() if k not in old], "resolved": [t for k, t in old.items() if k not in cur]}
