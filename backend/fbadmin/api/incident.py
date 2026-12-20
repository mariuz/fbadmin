"""Incident view (roadmap 2.6; fbadmin/incident.py): what happened to a database around a time."""

from __future__ import annotations

from fastapi import APIRouter, Query

from .. import incident as I

router = APIRouter(prefix="/api/servers/{server_id}/databases/{db_id}", tags=["monitoring"])


@router.get("/incident")
def incident(server_id: str, db_id: str, at: float | None = None,
             before: float = Query(30, ge=1, le=I.MAX_SPAN / 60), after: float = Query(30, ge=0, le=I.MAX_SPAN / 60)):
    """Samples, timeline events, trace errors and statement runs from ``at - before`` to ``at + after``
    (minutes; ``at`` defaults to now). Read from fbadmin's records only: the database is not connected to."""
    return I.collect(server_id, db_id, at, before, after)
