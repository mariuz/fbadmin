"""Environment tags of databases and the production guard (security/prodguard.py)."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from ..security.prodguard import TAGS
from .deps import get_state

router = APIRouter(prefix="/api/servers/{server_id}/databases/{db_id}", tags=["databases"])


class TagIn(BaseModel):
    # production | staging | test | development; None removes the tag
    tag: str | None = None
    # production only: DDL only through approved change requests
    ddl_via_changes: bool = False


@router.put("/tag")
def set_tag(server_id: str, db_id: str, body: TagIn):
    """Tag a database. Needs the 'admin' level on it (server mode)."""
    tag = (body.tag or "").strip().lower() or None
    if tag is not None and tag not in TAGS:
        raise ValueError(f"Unknown tag {body.tag!r}: use one of {', '.join(TAGS)}")
    st = get_state()
    db = st.store.set_database_tag(server_id, db_id, tag, body.ddl_via_changes)
    sec = getattr(st, "security", None)
    if sec is not None and sec.audit.enabled:
        sec.audit.record(server_id=server_id, db_id=db_id, success=True, cat="OTHER",
                         statement=f"-- environment tag set to {tag or 'none'}"
                                   + (" (DDL only through change requests)" if db.ddl_via_changes else ""))
    return {"tag": db.tag, "ddl_via_changes": db.ddl_via_changes}
