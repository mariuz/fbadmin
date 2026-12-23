"""``GET /api/health/ready``: readiness for Kubernetes probes, load balancers and service monitors (no login)."""

from __future__ import annotations

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from .. import __version__, readiness

router = APIRouter(tags=["health"])


@router.get("/api/health/ready")
def ready():
    """200 when fbadmin can do its work, 503 (with the failing checks) when it cannot."""
    r = readiness.check()
    return JSONResponse(status_code=200 if r["status"] == "ready" else 503, content={**r, "version": __version__})
