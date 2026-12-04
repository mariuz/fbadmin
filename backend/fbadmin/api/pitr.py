"""Point-in-time restore helper (milestone 2.8; chains in ``fbadmin/pitr.py``): the nbackup restore points of a
database and a restore of the chain behind one of them into a new database file on the server."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel, Field

from .. import pitr
from ..maintenance import ops
from ..query import end_transaction
from .deps import get_state
from .maintenance import _register

DB = "/api/servers/{server_id}/databases/{db_id}/maintenance/pitr"
router = APIRouter(tags=["maintenance"])


@router.get(DB)
def restore_points(server_id: str, db_id: str):
    """Every nbackup restore point (newest first) with its chain; read from the database and saved by fbadmin,
    or from the saved copy when the database cannot be opened."""
    st = get_state()
    st.store.get_database(server_id, db_id)
    error = None
    try:
        with st.manager.meta(server_id, db_id) as conn:
            try:
                rows = pitr.read_history(conn)
            finally:
                end_transaction(conn, commit=False)
        merged = pitr.save(server_id, db_id, rows)
        source = "database"
        saved = pitr.load(server_id, db_id)["saved_at"]
    except Exception as exc:  # noqa: BLE001 - a lost or damaged database is the reason to come here
        error = " ".join(str(exc).split()) or exc.__class__.__name__
        data = pitr.load(server_id, db_id)
        merged, saved, source = data["rows"], data["saved_at"], "saved"
    points = pitr.chains(merged)
    points.reverse()
    return {"source": source, "saved_at": saved, "error": error, "points": points}


class PitrIn(BaseModel):
    guid: str | None = Field(default=None, max_length=64)
    id: int | None = None  # backup id, when the backup has no GUID
    at: str | None = Field(default=None, max_length=40)  # the latest complete point at or before this time
    database_path: str | None = Field(default=None, max_length=1024)
    register_as: str | None = Field(default=None, max_length=252)


def _point(server_id: str, db_id: str, body: PitrIn) -> dict:
    restore_points(server_id, db_id)  # refreshes the saved history from the database when it opens
    p = pitr.pick(pitr.chains(pitr.load(server_id, db_id)["rows"]), guid=body.guid, at=body.at, point_id=body.id)
    if not p["complete"]:
        raise ValueError("The backup chain of this point is incomplete: a lower level is missing from the history")
    return p


@router.post(DB + "/plan")
def plan(server_id: str, db_id: str, body: PitrIn):
    """The restore point chosen by ``guid``/``id``/``at`` and the nbackup command that restores it."""
    p = _point(server_id, db_id, body)
    return {"point": p, "command": pitr.script(p, body.database_path or "<new database file>")}


@router.post(DB + "/restore", status_code=202)
def restore(server_id: str, db_id: str, body: PitrIn):
    """Restore the chain of the chosen point into ``database_path`` (a new file; never the database itself)."""
    st = get_state()
    db = st.store.get_database(server_id, db_id)
    target = (body.database_path or "").strip()
    if not target:
        raise ValueError("Give the path of the new database file on the server")
    if target.replace("\\", "/").lower() == (db.path or "").replace("\\", "/").lower():
        raise ValueError("Restore into a new file, not over the database itself: check the copy first, then swap")
    p = _point(server_id, db_id, body)
    files = [c["file"] for c in p["chain"]]

    def run(log):
        log(f"Restore point: level {p['level']} backup of {p['timestamp']}")
        log(pitr.script(p, target))
        with st.manager.service(server_id) as svc:
            ops.nrestore(svc, files, target, log=log)
        log("nbackup restore completed")
        _register(server_id, body.register_as, target, log)

    return st.jobs.start("nrestore", f"Point-in-time restore {db.name} as of {p['timestamp']}", server_id, run).summary()
