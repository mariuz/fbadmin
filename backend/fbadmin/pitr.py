"""Point-in-time restore helper (milestone 2.8): the nbackup level chain behind each backup.

nbackup records every backup in the database's ``RDB$BACKUP_HISTORY``: its level, timestamp, GUID, SCN and
file. A level N backup holds the pages changed since the latest level N-1 backup made before it, so the
database as of any backup is restored from that backup and its ancestors down to level 0, in order
(``nbackup -R target L0 L1 ... LN``).

The history lives in the database it describes, so when that database is lost (the usual reason to
restore) it is gone too. fbadmin therefore keeps a copy of each database's history in its data directory
(``<data dir>/nbackup-history/``), refreshed whenever the history is read, and falls back on it.

The files themselves are on the Firebird server; the history only says where they were written.
Backups made with ``nbackup -B <guid>`` (based on a chosen earlier backup rather than the latest one of
the level below) are not told apart by the history; the chain assumes the latest one, as plain levels do.
"""

from __future__ import annotations

import json
import os
import re
import threading
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from .config import settings

_lock = threading.Lock()


def _dir() -> Path:
    return settings.data_dir / "nbackup-history"


def _file(server_id: str, db_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", f"{server_id}_{db_id}")
    return _dir() / f"{safe}.json"


def read_history(conn) -> list[dict[str, Any]]:
    """``RDB$BACKUP_HISTORY`` rows, oldest first, with ISO timestamps."""
    cur = conn.cursor()
    cur.execute("SELECT RDB$BACKUP_ID, RDB$TIMESTAMP, RDB$BACKUP_LEVEL, RDB$GUID, RDB$SCN, "
                "TRIM(RDB$FILE_NAME) FROM RDB$BACKUP_HISTORY ORDER BY RDB$BACKUP_ID")
    keys = ("id", "timestamp", "level", "guid", "scn", "file")
    out = []
    for r in cur.fetchall():
        d = dict(zip(keys, r, strict=True))
        ts = d["timestamp"]
        d["timestamp"] = ts.isoformat(sep=" ", timespec="seconds") if hasattr(ts, "isoformat") else ts
        d["guid"] = (d["guid"] or "").strip() or None
        out.append(d)
    return out


def save(server_id: str, db_id: str, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merge ``rows`` into the saved history (by GUID, else id) and return the merged history.
    Rows the database no longer has (a restore from an older copy rewinds its history) are kept."""
    with _lock:
        saved = load(server_id, db_id)["rows"]
        key = lambda r: r.get("guid") or f"id:{r.get('id')}:{r.get('timestamp')}"  # noqa: E731
        merged = {key(r): r for r in saved}
        for r in rows:
            merged[key(r)] = r
        out = sorted(merged.values(), key=lambda r: (str(r.get("timestamp") or ""), r.get("scn") or 0, r.get("id") or 0))
        path = _file(server_id, db_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"saved_at": time.time(), "rows": out}, indent=1, default=str))
        os.replace(tmp, path)
        return out


def load(server_id: str, db_id: str) -> dict[str, Any]:
    try:
        data = json.loads(_file(server_id, db_id).read_text())
        return {"saved_at": data.get("saved_at"), "rows": list(data.get("rows") or [])}
    except (OSError, ValueError):
        return {"saved_at": None, "rows": []}


def forget(server_id: str, db_id: str) -> None:
    _file(server_id, db_id).unlink(missing_ok=True)


def chains(rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """One restore point per backup: the backup, its time and level, and the chain of files to restore
    (level 0 first). ``complete`` is false when an ancestor level is missing from the history."""
    out = []
    for i, r in enumerate(rows):
        chain = [r]
        need = (r.get("level") or 0) - 1
        for p in reversed(rows[:i]):
            if need < 0:
                break
            lvl = p.get("level") or 0
            if lvl == need:
                chain.append(p)
                need -= 1
            elif lvl < need:
                break  # a lower level came after the parent we need: that parent does not exist
        chain.reverse()
        out.append({
            "id": r.get("id"), "guid": r.get("guid"), "timestamp": r.get("timestamp"), "level": r.get("level"),
            "scn": r.get("scn"), "file": r.get("file"),
            "chain": [{"level": c.get("level"), "timestamp": c.get("timestamp"), "file": c.get("file")} for c in chain],
            "complete": need < 0,
        })
    return out


def _ts(v: Any) -> datetime | None:
    if isinstance(v, datetime):
        return v
    try:
        return datetime.fromisoformat(str(v).replace("T", " ")[:19])
    except ValueError:
        return None


def pick(points: list[dict[str, Any]], *, guid: str | None = None, at: str | None = None,
         point_id: int | None = None) -> dict[str, Any]:
    """The restore point with this GUID (or id), or the latest complete one taken at or before ``at``."""
    if guid or point_id is not None:
        for p in points:
            if (guid and p["guid"] == guid) or (point_id is not None and p["id"] == point_id and not guid):
                return p
        raise ValueError("No such backup in the nbackup history")
    when = _ts(at) if at else None
    if at and when is None:
        raise ValueError("Give the time as YYYY-MM-DD HH:MM[:SS]")
    best = None
    for p in points:
        t = _ts(p["timestamp"])
        if p["complete"] and (when is None or (t is not None and t <= when)):
            best = p
    if best is None:
        raise ValueError("No complete backup chain was taken at or before that time")
    return best


def script(point: dict[str, Any], target: str) -> str:
    """The equivalent nbackup command line (to run on the Firebird server by hand)."""
    q = lambda s: f'"{s}"' if re.search(r"\s", s) else s  # noqa: E731
    return "nbackup -R " + " ".join(q(x) for x in [target] + [c["file"] for c in point["chain"]])
