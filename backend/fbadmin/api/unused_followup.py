"""Unused index follow-up (roadmap 2.6): a week of continuous trace with a low threshold for better evidence
(monitoring/unused_followup.py)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from ..monitoring import history
from ..monitoring import trace_capture as TC
from ..monitoring import unused_followup as UF
from ..security import runas
from ..security.access import ADMIN, require_level
from .deps import get_state
from .library import actor

DB = "/api/servers/{server_id}/databases/{db_id}/monitoring/unused-indices/collect"
router = APIRouter(tags=["monitoring"])


class CollectIn(BaseModel):
    days: float = Field(default=UF.DEFAULT_DAYS, ge=1, le=31)
    threshold_ms: int = Field(default=UF.DEFAULT_THRESHOLD_MS, ge=0, le=1000)
    restore: bool = True  # put the previous trace settings back when the period is over


@router.get(DB)
def get_collection(server_id: str, db_id: str):
    """The evidence collection of the database, or ``null``."""
    get_state().store.get_database(server_id, db_id)
    return {"collection": UF.view(server_id, db_id)}


@router.post(DB)
def start_collection(server_id: str, db_id: str, body: CollectIn):
    """Turn the continuous trace on with a low threshold for ``days`` days; when they are over, raise the
    ``unused.evidence`` alert, notify you, and (``restore``) put the previous trace settings back."""
    db = get_state().store.get_database(server_id, db_id)
    require_level(server_id, db_id, ADMIN, "a continuous trace session")
    if not history.get_store().is_tracked(server_id, db_id):
        raise ValueError("Record the history of this database first: the trace feeds it")
    get_state().manager._password(server_id)  # fail early (401) when no password is known
    who = actor()
    out = UF.start(server_id, db_id, days=body.days, threshold_ms=body.threshold_ms, restore=body.restore,
                   user_id=who.user_id, username=who.username, db_name=db.name)
    psql = TC.config(server_id, db_id)["psql"]
    cred = runas.issue(server_id, f"continuous trace: {db.name}")
    runas.revoke(TC.save(server_id, db_id, True, body.threshold_ms, cred, psql))
    TC.sync(server_id, db_id)
    return {"collection": out}


@router.delete(DB)
def cancel_collection(server_id: str, db_id: str):
    """Stop the collection now (the previous trace settings come back when it was to restore them)."""
    get_state().store.get_database(server_id, db_id)
    require_level(server_id, db_id, ADMIN, "a continuous trace session")
    return {"collection": UF.cancel(server_id, db_id)}
