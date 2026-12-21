"""Fleet health (roadmap 2.5): every database the user may see, with its newest signals (fbadmin/fleet.py), and
each user's saved filters of the page (fbadmin/fleet_filters.py)."""

from __future__ import annotations

from dataclasses import asdict

from fastapi import APIRouter
from pydantic import BaseModel, Field

from .. import fleet as F
from .. import fleet_filters as FF

router = APIRouter(prefix="/api/fleet", tags=["monitoring"])


@router.get("")
def fleet_health(tag: str | None = None):
    """One row per database: history, check-up, forecast, backup, drift, change requests, trace, errors, alerts,
    and ``since``: how it changed since about a day ago (worse, better, new and resolved problems).
    ``tag`` keeps the databases with that environment tag (production, staging, test, development or untagged)."""
    return F.fleet(tag=tag)


class FilterIn(BaseModel):
    name: str = Field(max_length=200)
    status: str = ""
    tag: str | None = None
    q: str = Field(default="", max_length=500)
    sort: str = "status"
    default: bool = False


@router.get("/filters")
def filters():
    """Your saved filters of the fleet page."""
    return {"filters": [asdict(f) for f in FF.get_store().list(FF.user_key())]}


@router.post("/filters", status_code=201)
def add_filter(body: FilterIn):
    """Save a filter (status, tag, search, sort); ``default`` opens the page with it."""
    return asdict(FF.get_store().add(FF.user_key(), body.model_dump()))


@router.put("/filters/{fid}")
def update_filter(fid: str, body: FilterIn):
    return asdict(FF.get_store().update(FF.user_key(), fid, body.model_dump()))


@router.delete("/filters/{fid}")
def delete_filter(fid: str):
    FF.get_store().delete(FF.user_key(), fid)
    return {"ok": True}
