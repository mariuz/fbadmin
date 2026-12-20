"""Incident view (roadmap 2.6): pick a time and see what happened to a database around it, on one time axis.

Everything comes from what fbadmin already records, so the view works while the database is down or slow and
never connects to it:

* **activity and lock waits**: the history sampler's samples (per-second rates of page reads, writes,
  record changes, record waits and conflicts; attachments, active and stalled statements, transactions);
* **events**: the database timeline without the database itself (changes, DDL and data changes run from
  fbadmin, backups and other jobs, schema history commits, upgrades, alerts);
* **errors**: what the continuous trace saw failing (lock conflicts, deadlocks, constraint violations...);
* **statements**: each statement execution the sampler or the continuous trace recorded, with its duration.

``summary`` points at what stands out: the busiest minute of lock waits, error bursts, the slowest statements,
and the changes made shortly before ``at``.
"""

from __future__ import annotations

import time
from typing import Any

MAX_SPAN = 24 * 3600          # each side of ``at``
MAX_ERRORS = 1000
MAX_RUNS = 500
MAX_EVENTS = 500
BEFORE_KINDS = ("schema", "data", "maintenance", "upgrade")  # changes that can cause an incident


def _series(server_id: str, db_id: str, since: float, until: float) -> tuple[list[dict[str, Any]], bool]:
    from .monitoring import history

    store = history.get_store()
    tracked = bool(store.is_tracked(server_id, db_id))
    # one sample before the window, so the first point in it has rates
    rows = store.samples(server_id, db_id, since - 3 * 3600, until, max_points=0)
    out = []
    for r in rows:
        if r["ts"] < since:
            continue
        rt = r.get("rates") or {}
        out.append({
            "ts": r["ts"],
            "record_waits": rt.get("record_waits"), "record_conflicts": rt.get("record_conflicts"),
            "page_reads": rt.get("page_reads"), "page_writes": rt.get("page_writes"),
            "page_fetches": rt.get("page_fetches"),
            "changes": None if rt.get("inserts") is None else
            (rt.get("inserts") or 0) + (rt.get("updates") or 0) + (rt.get("deletes") or 0),
            "attachments": r.get("attachments"), "transactions": r.get("transactions"),
            "active_statements": r.get("active_statements"), "stalled_statements": r.get("stalled_statements"),
            "oat_gap": None if r.get("next_transaction") is None or r.get("oat") is None
            else r["next_transaction"] - r["oat"],
        })
    return out, tracked


def _errors(server_id: str, db_id: str, since: float, until: float) -> list[dict[str, Any]]:
    from .monitoring import trace_errors

    s = trace_errors._store()
    with s._lock:
        rows = s._db.execute(
            "SELECT ts, code, message, category, sql_text, username, attachment FROM trace_errors "
            "WHERE server_id = ? AND db_id = ? AND ts >= ? AND ts <= ? ORDER BY ts LIMIT ?",
            (server_id, db_id, since, until, MAX_ERRORS)).fetchall()
    return [{"ts": ts, "code": code, "message": msg, "category": cat, "sql": sql, "user": user, "attachment": att}
            for ts, code, msg, cat, sql, user, att in rows]


def _runs(server_id: str, db_id: str, since: float, until: float) -> list[dict[str, Any]]:
    from .monitoring import history, regressions

    store = history.get_store()
    regressions._ensure(store)
    with store._lock:
        rows = store._db.execute(
            "SELECT r.ts, r.seconds, r.source, r.sql_hash, t.normalized, t.example FROM stmt_runs r "
            "LEFT JOIN stmt_texts t ON t.server_id = r.server_id AND t.db_id = r.db_id AND t.sql_hash = r.sql_hash "
            "WHERE r.server_id = ? AND r.db_id = ? AND r.ts >= ? AND r.ts <= ? ORDER BY r.seconds DESC LIMIT ?",
            (server_id, db_id, since, until, MAX_RUNS)).fetchall()
    out = [{"ts": ts, "seconds": sec, "source": src, "sql_hash": h, "sql": (ex or norm or "")[:4000]}
           for ts, sec, src, h, norm, ex in rows]
    out.sort(key=lambda r: r["ts"])
    return out


def _events(server_id: str, db_id: str, since: float, until: float) -> tuple[list[dict[str, Any]], list[dict]]:
    from . import timeline

    t = timeline.collect(server_id, db_id, since=since, until=until, limit=MAX_EVENTS, with_database=False)
    evs = [{k: e.get(k) for k in ("ts", "category", "action", "title", "detail", "status", "user", "error", "ref",
                                  "source")} for e in t["events"]]
    for e in evs:
        if e.get("detail") and len(e["detail"]) > 2000:
            e["detail"] = e["detail"][:2000] + "…"
    evs.sort(key=lambda e: e["ts"])
    return evs, t.get("problems", [])


def _summary(at: float, series: list[dict], errors: list[dict], runs: list[dict], events: list[dict]) -> dict:
    waits = [p for p in series if p.get("record_waits")]
    peak = max(waits, key=lambda p: p["record_waits"], default=None)
    groups: dict[int | None, dict[str, Any]] = {}
    for e in errors:
        g = groups.setdefault(e["code"], {"code": e["code"], "message": e["message"], "category": e["category"],
                                          "count": 0, "first": e["ts"], "last": e["ts"]})
        g["count"] += 1
        g["last"] = e["ts"]
    before = [e for e in events if e["ts"] <= at and e["category"] in BEFORE_KINDS]
    return {
        "lock_wait_peak": {"ts": peak["ts"], "per_second": peak["record_waits"]} if peak else None,
        "errors": len(errors), "lock_errors": sum(1 for e in errors if e["category"] == "lock"),
        "error_groups": sorted(groups.values(), key=lambda g: -g["count"])[:10],
        "slowest": sorted(runs, key=lambda r: -r["seconds"])[:5],
        "changes_before": list(reversed(before))[:5],  # the nearest first
        "alerts": sum(1 for e in events if e["category"] == "alert"),
    }


def collect(server_id: str, db_id: str, at: float | None = None, before_minutes: float = 30,
            after_minutes: float = 30) -> dict[str, Any]:
    """Everything recorded for the database from ``at - before`` to ``at + after`` (minutes)."""
    from .api.deps import get_state

    db = get_state().store.get_database(server_id, db_id)  # KeyError when hidden or unknown
    now = time.time()
    at = float(at or now)
    if at > now + 60:
        raise ValueError("The incident time is in the future")
    before = min(max(before_minutes, 1) * 60, MAX_SPAN)
    after = min(max(after_minutes, 0) * 60, MAX_SPAN)
    since, until = at - before, min(at + after, now)
    problems: list[dict[str, str]] = []

    def safe(name: str, fn, default):
        try:
            return fn()
        except Exception as exc:  # noqa: BLE001 - one source failing must not hide the others
            problems.append({"source": name, "error": " ".join(str(exc).split()) or exc.__class__.__name__})
            return default

    series, tracked = safe("history", lambda: _series(server_id, db_id, since, until), ([], False))
    errors = safe("trace errors", lambda: _errors(server_id, db_id, since, until), [])
    runs = safe("statements", lambda: _runs(server_id, db_id, since, until), [])
    events, ev_problems = safe("timeline", lambda: _events(server_id, db_id, since, until), ([], []))
    problems += ev_problems
    from .monitoring import trace_capture

    trace = safe("trace", lambda: trace_capture.config(server_id, db_id), {"enabled": False})
    return {
        "database": db.name, "at": at, "since": since, "until": until,
        "sources": {"history": tracked, "samples": len(series), "trace": bool(trace.get("enabled"))},
        "series": series, "events": events, "errors": errors, "statements": runs,
        "summary": _summary(at, series, errors, runs, events), "problems": problems,
    }
