"""Explain a query regression (roadmap 2.6; fbadmin/monitoring/regression_explain.py)."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from ..monitoring import regression_explain as X

DB = "/api/servers/{server_id}/databases/{db_id}/monitoring/regressions/{sql_hash}/explain"
router = APIRouter(tags=["monitoring"])


class AiIn(BaseModel):
    question: str | None = None


@router.get(DB)
def explain(server_id: str, db_id: str, sql_hash: str, connect: bool = True):
    """Why the statement got slower: when it changed, what changed in its plan, the changes to its tables
    from the timeline, their indices (missing, inactive, selectivity) and the likely causes with the SQL to
    fix or check each. ``connect=false``: fbadmin's records only."""
    return X.explain(server_id, db_id, sql_hash, connect=connect)


@router.post(DB + "/ai", status_code=202)
def ai(server_id: str, db_id: str, sql_hash: str, body: AiIn | None = None):
    """Ask the AI assistant why it got slower (a job; the answer comes with the explanation). 503 when the
    assistant is off."""
    from ..ai import AIUnavailable

    try:
        return X.start(server_id, db_id, sql_hash, (body or AiIn()).question)
    except AIUnavailable as exc:
        return JSONResponse(status_code=503, content={"detail": str(exc)})


@router.post(DB + "/ai/preview")
def ai_preview(server_id: str, db_id: str, sql_hash: str, body: AiIn | None = None):
    """Exactly what would be sent to the AI assistant (system prompt and prompt)."""
    return X.preview(server_id, db_id, sql_hash, (body or AiIn()).question)
