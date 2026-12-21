"""Personal notifications (roadmap 2.6): ``@user`` mentions and change request updates, per fbadmin user.

Server mode only (in desktop mode there is one user and nobody to tell):

* **Mentions.** ``@username`` in a comment on an object or a notebook, in a change request's description or in
  its discussion (comments, approval and rejection notes) notifies that user, once per text (editing a comment
  notifies only the users it newly mentions).
* **Change request updates.** The author hears when their request is approved, rejected, applied or fails,
  and when someone comments on it.

A user is told only about what they may see: a mention of someone who cannot read the object, notebook or
database is dropped (the author is not told who could not see it, so mentions reveal nothing). Nobody is told
about their own actions.

Every notification lands in the user's **inbox** (the bell in the top bar). A user can also have them sent by
e-mail when an fbadmin administrator picked the e-mail alert channel whose SMTP server sends them
(``settings.email_channel``); the message goes to the address of the user's fbadmin account.

Kept in ``<data dir>/inbox.json`` (mode 0600): up to ``MAX_PER_USER`` notifications per user, the oldest read
ones go first.
"""

from __future__ import annotations

import json
import logging
import os
import re
import secrets
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, Field

from .config import settings
from .library import Actor

log = logging.getLogger("fbadmin.inbox")

MAX_PER_USER = 200
MAX_MENTIONS = 20  # users notified by one text
# @name, not inside a word or an e-mail address ("x@y", "a@b.c"); a name may itself be an address
# (@ann@example.org); a trailing dot or dash ends the sentence
MENTION = re.compile(r"(?<![\w.@/+-])@([A-Za-z0-9_](?:[A-Za-z0-9._@+-]{0,62}[A-Za-z0-9_])?)")


class Notification(BaseModel):
    id: str = Field(default_factory=lambda: secrets.token_hex(6))
    user_id: int
    kind: Literal["mention", "change", "reminder"] = "mention"
    title: str = Field(max_length=300)
    text: str = Field(default="", max_length=1000)
    by: str | None = None
    # where it points: {"type": "object", server_id, database_id, otype, name, schema} | {"type": "notebook",
    # notebook_id} | {"type": "change", change_id, server_id, database_id}
    link: dict[str, Any] = Field(default_factory=dict)
    created_at: float = Field(default_factory=time.time)
    read: bool = False


class Prefs(BaseModel):
    email: bool = False


class Settings(BaseModel):
    email_channel: str | None = None  # an e-mail alert channel (alerts/store.py)


class InboxStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.RLock()
        self.items: list[Notification] = []
        self.prefs: dict[int, Prefs] = {}
        self.settings = Settings()
        if path.exists():
            raw = json.loads(path.read_text("utf-8") or "{}")
            for d in raw.get("notifications", []):
                try:
                    self.items.append(Notification(**d))
                except Exception:  # noqa: BLE001 - a damaged entry must not hide the others
                    continue
            for k, v in (raw.get("prefs") or {}).items():
                try:
                    self.prefs[int(k)] = Prefs(**v)
                except Exception:  # noqa: BLE001
                    continue
            try:
                self.settings = Settings(**(raw.get("settings") or {}))
            except Exception:  # noqa: BLE001
                pass

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"notifications": [n.model_dump() for n in self.items],
                                   "prefs": {str(k): v.model_dump() for k, v in self.prefs.items()},
                                   "settings": self.settings.model_dump()}), "utf-8")
        os.chmod(tmp, 0o600)
        os.replace(tmp, self.path)

    def add(self, n: Notification) -> Notification:
        with self._lock:
            self.items.append(n)
            mine = [x for x in self.items if x.user_id == n.user_id]
            if len(mine) > MAX_PER_USER:  # drop the oldest, read ones first
                drop = sorted(mine, key=lambda x: (not x.read, x.created_at))[:len(mine) - MAX_PER_USER]
                ids = {x.id for x in drop}
                self.items = [x for x in self.items if x.id not in ids]
            self._save()
        return n

    def for_user(self, user_id: int, unread_only: bool = False, limit: int = MAX_PER_USER) -> list[Notification]:
        with self._lock:
            out = [x for x in self.items if x.user_id == user_id and (not unread_only or not x.read)]
        return sorted(out, key=lambda x: -x.created_at)[:limit]

    def unread(self, user_id: int) -> int:
        with self._lock:
            return sum(1 for x in self.items if x.user_id == user_id and not x.read)

    def mark_read(self, user_id: int, ids: list[str] | None) -> int:
        """Mark some (or, with ``ids`` None, all) of the user's notifications read."""
        with self._lock:
            n = 0
            for x in self.items:
                if x.user_id == user_id and not x.read and (ids is None or x.id in ids):
                    x.read = True
                    n += 1
            if n:
                self._save()
            return n

    def delete(self, user_id: int, nid: str) -> None:
        with self._lock:
            before = len(self.items)
            self.items = [x for x in self.items if not (x.user_id == user_id and x.id == nid)]
            if len(self.items) == before:
                raise KeyError("Unknown notification")
            self._save()

    def forget_user(self, user_id: int) -> None:
        with self._lock:
            self.items = [x for x in self.items if x.user_id != user_id]
            self.prefs.pop(user_id, None)
            self._save()

    def get_prefs(self, user_id: int) -> Prefs:
        with self._lock:
            return self.prefs.get(user_id, Prefs())

    def set_prefs(self, user_id: int, p: Prefs) -> Prefs:
        with self._lock:
            self.prefs[user_id] = p
            self._save()
            return p

    def set_settings(self, s: Settings) -> Settings:
        with self._lock:
            self.settings = s
            self._save()
            return s


_store: InboxStore | None = None
_store_lock = threading.Lock()


def get_store() -> InboxStore:
    global _store
    path = Path(settings.data_dir) / "inbox.json"
    with _store_lock:
        if _store is None or _store.path != path:
            _store = InboxStore(path)
        return _store


# ===================================================================== users
def _security():
    try:
        from .api.deps import get_state

        sec = getattr(get_state(), "security", None)
        return sec if sec is not None and sec.server_mode else None
    except Exception:  # noqa: BLE001
        return None


def mentions(text: str | None) -> list[str]:
    """The user names ``@mentioned`` in a text, in order, without repeats (case-insensitive)."""
    out: list[str] = []
    seen: set[str] = set()
    for m in MENTION.finditer(text or ""):
        name = m.group(1)
        if name.lower() not in seen:
            seen.add(name.lower())
            out.append(name)
    return out


def _users(names: list[str]) -> list[dict[str, Any]]:
    sec = _security()
    if sec is None:
        return []
    out = []
    for name in names[:MAX_MENTIONS]:
        u = sec.db.find_user(name)
        if u and u.get("active", 1):
            out.append(u)
    return out


@contextmanager
def as_user(u: dict[str, Any]) -> Iterator[Actor]:
    """Run permission checks as another fbadmin user (what may they see?)."""
    from .security.sessions import Principal, current_principal

    p = Principal(user_id=int(u["id"]), username=u["username"], role=u.get("role") or "user")
    tok = current_principal.set(p)
    try:
        yield Actor(user_id=p.user_id, username=p.username, is_admin=p.is_admin)
    finally:
        current_principal.reset(tok)


def _may_see(u: dict[str, Any], check: Callable[[Actor], Any]) -> bool:
    try:
        with as_user(u) as who:
            return check(who) is not False
    except Exception:  # noqa: BLE001 - KeyError (hidden), AccessDenied...: not for this user
        return False


# ===================================================================== delivery
_threads: list[threading.Thread] = []


def flush(timeout: float = 30) -> None:
    """Wait for the e-mails being sent (tests)."""
    while _threads:
        _threads.pop().join(timeout)


def _email(u: dict[str, Any], n: Notification) -> None:
    store = get_store()
    cid = store.settings.email_channel
    to = (u.get("email") or "").strip()
    if not cid or not to or not store.get_prefs(int(u["id"])).email:
        return
    from .alerts import channels as ch
    from .alerts.store import get_store as alert_store

    c = alert_store().channels.get(cid)
    if c is None or not c.enabled or c.kind != "email":
        return
    personal = c.model_copy(update={"settings": {**c.settings, "to": to}})
    now = time.time()
    alert = {"id": n.id, "event": f"inbox.{n.kind}", "level": "info", "title": n.title,
             "message": (n.text + "\n\n" if n.text else "") + "Open fbadmin to see it (the bell in the top bar).",
             "time": now, "time_text": time.strftime("%Y-%m-%d %H:%M:%S %Z", time.localtime(now)),
             "server": n.link.get("server"), "database": n.link.get("database")}

    def send() -> None:
        try:
            ch.send_email(personal, alert)
        except Exception as exc:  # noqa: BLE001 - the inbox has it anyway
            log.warning("Could not e-mail a notification to user %s: %s", u.get("username"), exc)

    t = threading.Thread(target=send, name="fbadmin-inbox-mail", daemon=True)
    _threads[:] = [x for x in _threads if x.is_alive()]
    _threads.append(t)
    t.start()


def deliver(users: list[dict[str, Any]], *, kind: str, title: str, text: str, by: Actor | None,
            link: dict[str, Any], check: Callable[[Actor], Any]) -> list[str]:
    """Notify each user who may see the target (``check`` raises or returns False when not), except the one
    acting. Returns the user names notified; never raises."""
    done: list[str] = []
    try:
        seen: set[int] = set()
        for u in users:
            uid = int(u["id"])
            if uid in seen or (by is not None and by.user_id == uid):
                continue
            seen.add(uid)
            if not _may_see(u, check):
                continue
            n = get_store().add(Notification(user_id=uid, kind=kind, title=title[:300],  # type: ignore[arg-type]
                                             text=" ".join(text.split())[:1000], by=by.username if by else None,
                                             link=link))
            _email(u, n)
            done.append(u["username"])
    except Exception:  # noqa: BLE001 - notifications must never break what triggered them
        log.exception("Could not deliver notifications")
    return done


def _names(old: str | None, new: str) -> list[str]:
    """The users ``new`` mentions that ``old`` did not."""
    before = {n.lower() for n in mentions(old)}
    return [n for n in mentions(new) if n.lower() not in before]


# ===================================================================== comments
def _where(t) -> tuple[str, dict[str, Any]]:
    from .api.deps import get_state

    if t.kind == "notebook":
        from . import notebooks

        nb = notebooks.get_store().items.get(t.notebook_id)
        return f'notebook "{nb.name if nb else t.notebook_id}"', {"type": "notebook", "notebook_id": t.notebook_id,
                                                                  "name": nb.name if nb else None}
    name = f"{t.schema_name}.{t.name}" if t.schema_name else t.name
    kind = t.otype[:-1] if t.otype.endswith("s") else t.otype
    link = {"type": "object", "server_id": t.server_id, "database_id": t.database_id, "otype": t.otype,
            "name": t.name, "schema": t.schema_name}
    try:
        db = get_state().store.get_database(t.server_id, t.database_id)
        link["database"] = db.name
    except Exception:  # noqa: BLE001
        pass
    return f"{kind} {name}", link


def on_comment(c, who: Actor, old_text: str | None = None) -> list[str]:
    """A comment was written (or edited from ``old_text``): notify the users it (newly) mentions."""
    if _security() is None:
        return []
    names = _names(old_text, c.text)
    if not names:
        return []
    from . import comments as CM

    where, link = _where(c.target)
    return deliver(_users(names), kind="mention", title=f"{who.username} mentioned you on {where}", text=c.text,
                   by=who, link={**link, "comment_id": c.id}, check=lambda a: CM.check(c.target, a))


# ===================================================================== change requests
def _change_link(cr) -> dict[str, Any]:
    from .changes import _db_name

    return {"type": "change", "change_id": cr.id, "number": cr.number, "server_id": cr.server_id,
            "database_id": cr.database_id, "database": _db_name(cr)}


def _cr_check(cr) -> Callable[[Actor], Any]:
    from . import changes as C

    return lambda _who: C.can_see(cr)


AUTHOR_ACTIONS = {"approved": "approved", "rejected": "rejected", "applied": "applied", "failed": "failed to apply",
                  "comment": "commented on"}


def on_change(cr, action: str, who: Actor, text: str = "", old_text: str | None = None) -> list[str]:
    """A change request event: tell its author (approved, rejected, applied, failed, a comment), and the users
    the text newly mentions (the description, a comment, an approval or rejection note)."""
    if _security() is None:
        return []
    out: list[str] = []
    link = _change_link(cr)
    label = f"change request #{cr.number} ({cr.title})"
    names = _names(old_text, text) if text else []
    mentioned = _users(names)
    if action in AUTHOR_ACTIONS and cr.author_id is not None:
        # the author hears it once, as the author ("rejected your change request"), even when mentioned
        mentioned = [u for u in mentioned if int(u["id"]) != cr.author_id]
        sec = _security()
        author = sec.db.get_user(cr.author_id) if sec else None
        if author and author.get("active", 1):
            if action == "failed":
                title = f"Your {label} failed to apply"
            elif action == "comment":
                title = f"{who.username} commented on your {label}"
            else:
                title = f"{who.username} {AUTHOR_ACTIONS[action]} your {label}"
            out += deliver([author], kind="change", title=title, text=text, by=who, link=link, check=_cr_check(cr))
    if mentioned:
        out += deliver(mentioned, kind="mention", title=f"{who.username} mentioned you on {label}", text=text,
                       by=who, link=link, check=_cr_check(cr))
    return out
