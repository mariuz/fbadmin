"""MCP over Streamable HTTP: ``POST /api/mcp`` (see ``fbadmin/mcp.py``).

The endpoint is under ``/api/``, so the security middleware has already authenticated the request
(API token or browser session in server mode) and refused cross-site calls. Tool calls forward the
caller's credentials to the in-process REST API, where permissions and the audit log apply.
Stateless: no session id and no server-to-client stream (GET answers 405, as the spec allows).
"""

from __future__ import annotations

import json

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from ..mcp import asgi_caller, handle

router = APIRouter(tags=["mcp"])

_FORWARD = (b"authorization", b"cookie", b"user-agent", b"x-forwarded-for", b"host")


def _forward_headers(request: Request) -> list[tuple[bytes, bytes]]:
    hdrs = [(k, v) for k, v in request.scope.get("headers") or [] if k in _FORWARD]
    # a browser session passed the CSRF check for this request: repeat its token for the inner calls
    csrf = request.cookies.get("fbadmin_csrf")
    if csrf and not request.headers.get("authorization"):
        hdrs.append((b"x-csrf-token", csrf.encode()))
    return hdrs


@router.post("/api/mcp")
async def mcp_post(request: Request):
    try:
        payload = json.loads(await request.body() or b"null")
    except ValueError:
        return JSONResponse({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}},
                            status_code=400)
    call = asgi_caller(request.app, _forward_headers(request))
    if isinstance(payload, list):  # JSON-RPC batch (protocol 2025-03-26)
        answers = [a for a in [await handle(m, call) for m in payload] if a is not None]
        return JSONResponse(answers) if answers else Response(status_code=202)
    answer = await handle(payload, call)
    if answer is None:
        return Response(status_code=202)
    return JSONResponse(answer)


@router.get("/api/mcp")
def mcp_get():
    return Response(status_code=405, headers={"Allow": "POST"})


@router.delete("/api/mcp")
def mcp_delete():
    return Response(status_code=405, headers={"Allow": "POST"})
