"""Where each saved password is kept, and key rotation (docs/SECURITY.md, "Saved passwords").

``GET /api/saved-passwords`` lists, for the servers the caller sees, how the Firebird password and the SSH secret
are kept: encrypted, in plain text, only for this session, from an environment variable (preconfigured servers),
or not at all; with how the key is protected. Nothing secret is returned. ``POST /api/saved-passwords/rotate``
encrypts every saved password again with a new data key.
"""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter
from pydantic import BaseModel

from .deps import get_state

router = APIRouter(prefix="/api/saved-passwords", tags=["security"])


def _state_of(value: str | None, session: bool) -> str:
    from ..security.crypto import is_token

    if is_token(value):
        return "encrypted"
    if value:
        return "plaintext"
    return "session" if session else "none"


def _stores(state: Any, server_id: str):
    """(store holding this server's own entry, or None; the caller's store for shared servers, or None)."""
    from ..security.servers import EncryptedServerStore

    store = state.store
    if isinstance(store, EncryptedServerStore):
        return (store if server_id in store._servers else None), None
    user_store = store.user_store()
    own = user_store if server_id in user_store._servers else None
    return own, (None if own else user_store)


def _entry(state: Any, srv: Any) -> dict[str, Any]:
    from .. import preconfig

    own, mine = _stores(state, srv.id)
    pw_state: str
    detail: str | None = None
    if srv.embedded:
        pw_state = "not_needed"
    elif srv.id in getattr(preconfig, "_password_env", {}):
        pw_state, detail = "env", preconfig._password_env[srv.id]
    elif own is not None:
        e = own._servers[srv.id]
        pw_state = _state_of(e.password if e.save_password else None, srv.id in own._session_passwords)
    elif mine is not None:
        pw_state = _state_of(mine.shared_passwords.get(srv.id), srv.id in mine._shared_session)
    else:
        pw_state = "none"
    ssh_state = None
    if srv.ssh:
        if own is not None:
            ssh_state = _state_of(own._servers[srv.id].ssh_secret, False)
        elif mine is not None:
            ssh_state = _state_of(mine.shared_passwords.get("ssh:" + srv.id), False)
        else:
            ssh_state = "none"
    return {"server_id": srv.id, "name": srv.name, "host": srv.host, "port": srv.port, "user": srv.user,
            "shared": bool(getattr(srv, "shared", False)), "password": pw_state, "password_detail": detail,
            "ssh": ssh_state}


@router.get("")
def saved_passwords():
    state = get_state()
    servers = sorted(state.store.list(), key=lambda s: (s.name or "").lower())
    status = state.security.vault_status()
    items = [_entry(state, s) for s in servers]
    return {**status, "server_mode": state.security.server_mode,
            "servers": items,
            "counts": {k: sum(1 for i in items for v in (i["password"], i["ssh"]) if v == k)
                       for k in ("encrypted", "plaintext", "session", "env")}}


class RotateIn(BaseModel):
    password: str | None = None


@router.post("/rotate")
def rotate(body: RotateIn):
    state = get_state()
    out = state.security.vault_rotate(body.password)
    try:
        state.security.audit.record(server_id=None, db_id=None, success=True, error=None, cat="ACTION",
                                    statement=f"-- saved passwords: key rotated ({out.get('rotated', 0)})")
    except Exception:  # noqa: BLE001 - the audit log is optional (off in desktop mode)
        pass
    return {**saved_passwords(), "rotated": out.get("rotated", 0)}
