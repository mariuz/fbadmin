"""Saved filters of the fleet page (roadmap 2.6): each user names the views they come back to (status, tag,
search, sort) and may mark one to open the page with.

Kept in ``<data dir>/fleet_filters.json`` (mode 0600), per fbadmin user in server mode (``local`` on the
desktop), at most ``MAX_PER_USER`` each.
"""

from __future__ import annotations

import json
import os
import secrets
import threading
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .config import settings

MAX_PER_USER = 30
STATUSES = ("", "attention", "critical", "warning", "ok", "unknown")
SORTS = ("status", "database", "checkup", "backup", "errors", "alerts", "since")


@dataclass
class SavedFilter:
    id: str
    name: str
    status: str = ""
    tag: str | None = None
    q: str = ""
    sort: str = "status"
    default: bool = False


def check(data: dict[str, Any]) -> dict[str, Any]:
    from .fleet import check_tag

    name = " ".join(str(data.get("name") or "").split())
    if not name or len(name) > 60:
        raise ValueError("A saved filter needs a name of at most 60 characters")
    status = data.get("status") or ""
    if status not in STATUSES:
        raise ValueError(f"Unknown status filter {status!r}")
    sort = data.get("sort") or "status"
    if sort not in SORTS:
        raise ValueError(f"Unknown sort {sort!r}")
    q = str(data.get("q") or "").strip()
    if len(q) > 200:
        raise ValueError("The search is too long")
    return {"name": name, "status": status, "tag": check_tag(data.get("tag")), "q": q, "sort": sort,
            "default": bool(data.get("default"))}


class FilterStore:
    def __init__(self, path: Path) -> None:
        self.path = path
        self._lock = threading.Lock()
        self.by_user: dict[str, list[SavedFilter]] = {}
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            self.by_user = {u: [SavedFilter(**f) for f in fs] for u, fs in raw.get("users", {}).items()}
        except FileNotFoundError:
            pass
        except Exception:  # noqa: BLE001 - a damaged file starts empty rather than breaking the page
            self.by_user = {}

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"users": {u: [asdict(f) for f in fs] for u, fs in self.by_user.items()}}, indent=1),
                       encoding="utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def list(self, user: str) -> list[SavedFilter]:
        with self._lock:
            return list(self.by_user.get(user, []))

    def add(self, user: str, data: dict[str, Any]) -> SavedFilter:
        v = check(data)
        with self._lock:
            mine = self.by_user.setdefault(user, [])
            if any(f.name.lower() == v["name"].lower() for f in mine):
                raise ValueError(f"You already have a saved filter named {v['name']!r}")
            if len(mine) >= MAX_PER_USER:
                raise ValueError(f"At most {MAX_PER_USER} saved filters")
            f = SavedFilter(id=secrets.token_hex(6), **v)
            if f.default:
                for o in mine:
                    o.default = False
            mine.append(f)
            self._save()
            return f

    def update(self, user: str, fid: str, data: dict[str, Any]) -> SavedFilter:
        v = check(data)
        with self._lock:
            mine = self.by_user.get(user, [])
            f = next((x for x in mine if x.id == fid), None)
            if f is None:
                raise KeyError(f"No saved filter {fid}")
            if any(o is not f and o.name.lower() == v["name"].lower() for o in mine):
                raise ValueError(f"You already have a saved filter named {v['name']!r}")
            for k, val in v.items():
                setattr(f, k, val)
            if f.default:
                for o in mine:
                    o.default = o is f
            self._save()
            return f

    def delete(self, user: str, fid: str) -> None:
        with self._lock:
            mine = self.by_user.get(user, [])
            if not any(x.id == fid for x in mine):
                raise KeyError(f"No saved filter {fid}")
            self.by_user[user] = [x for x in mine if x.id != fid]
            self._save()

    def forget_user(self, user: str) -> None:
        with self._lock:
            if self.by_user.pop(user, None) is not None:
                self._save()


_store: FilterStore | None = None
_store_lock = threading.Lock()


def get_store() -> FilterStore:
    global _store
    path = Path(settings.data_dir) / "fleet_filters.json"
    with _store_lock:
        if _store is None or _store.path != path:
            _store = FilterStore(path)
        return _store


def user_key() -> str:
    """The signed-in fbadmin user (server mode), else ``local``."""
    from .security.sessions import current_principal

    p = current_principal.get()
    uid = getattr(p, "user_id", None) if p is not None else None
    return f"user:{uid}" if uid is not None else "local"
