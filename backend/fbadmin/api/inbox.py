"""Personal notifications: @mentions and change request updates (roadmap 2.6; fbadmin/inbox.py)."""

from __future__ import annotations

from fastapi import APIRouter, Query
from pydantic import BaseModel, Field

from .. import inbox as I
from ..security.core import require_admin
from ..security.sessions import current_principal

router = APIRouter(prefix="/api/inbox", tags=["inbox"])


class ReadIn(BaseModel):
    ids: list[str] | None = Field(default=None, max_length=500)  # None: all


def _uid() -> int | None:
    p = current_principal.get()
    return None if p is None or I._security() is None else p.user_id


def _email_ready() -> bool:
    from ..alerts.store import get_store as alert_store

    cid = I.get_store().settings.email_channel
    c = alert_store().channels.get(cid) if cid else None
    return bool(c and c.enabled and c.kind == "email")


@router.get("")
def list_notifications(unread: bool = False, limit: int = Query(50, ge=1, le=I.MAX_PER_USER)):
    """The current user's notifications, newest first (empty in desktop mode)."""
    uid = _uid()
    if uid is None:
        return {"enabled": False, "items": [], "unread": 0}
    st = I.get_store()
    return {"enabled": True, "items": [n.model_dump() for n in st.for_user(uid, unread, limit)],
            "unread": st.unread(uid)}


@router.post("/read")
def mark_read(body: ReadIn):
    uid = _uid()
    if uid is None:
        return {"marked": 0, "unread": 0}
    n = I.get_store().mark_read(uid, body.ids)
    return {"marked": n, "unread": I.get_store().unread(uid)}


@router.delete("/{nid}", status_code=204)
def delete(nid: str):
    uid = _uid()
    if uid is None:
        raise KeyError("Unknown notification")
    I.get_store().delete(uid, nid)


@router.get("/prefs")
def get_prefs():
    """Whether the current user also gets notifications by e-mail, and whether that can work."""
    uid = _uid()
    if uid is None:
        return {"enabled": False, "email": False, "email_available": False, "address": None}
    sec = I._security()
    u = sec.db.get_user(uid) if sec else None
    return {"enabled": True, **I.get_store().get_prefs(uid).model_dump(), "email_available": _email_ready(),
            "address": (u or {}).get("email") or None}


@router.put("/prefs")
def put_prefs(body: I.Prefs):
    uid = _uid()
    if uid is None:
        raise ValueError("Personal notifications need server mode")
    I.get_store().set_prefs(uid, body)
    return get_prefs()


@router.get("/users")
def users(q: str = "", limit: int = Query(10, ge=1, le=50)):
    """User names for @mention completion: active users whose name starts with (or contains) ``q``."""
    sec = I._security()
    if sec is None or _uid() is None:
        return []
    ql = q.strip().lower().lstrip("@")
    names = [u["username"] for u in sec.db.list_users() if u.get("active", 1)]
    hits = sorted((n for n in names if ql in n.lower()), key=lambda n: (not n.lower().startswith(ql), n.lower()))
    return hits[:limit]


@router.get("/settings")
def get_settings():
    require_admin()
    return {**I.get_store().settings.model_dump(), "email_ready": _email_ready()}


@router.put("/settings")
def put_settings(body: I.Settings):
    """The e-mail alert channel whose SMTP server sends personal notifications (None: inbox only)."""
    require_admin()
    if body.email_channel:
        from ..alerts.store import get_store as alert_store

        c = alert_store().channels.get(body.email_channel)
        if c is None or c.kind != "email":
            raise ValueError("Choose an e-mail alert channel")
    I.get_store().set_settings(body)
    return get_settings()
