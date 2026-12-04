"""MCP server (Model Context Protocol, milestone 2.8): fbadmin's tools for AI assistants.

Every tool is a thin layer over fbadmin's own REST API: a tool call becomes one or more
``/api/...`` requests made in-process with the caller's credentials. Permissions, API token
scopes, read-only servers, the audit log and hidden objects therefore apply to an assistant
exactly as they do to the user in the browser.

Transports:

* **Streamable HTTP**: ``POST /api/mcp`` (``api/mcp.py``); in server mode with an API token
  (``Authorization: Bearer ...``).
* **stdio**: ``fbadmin mcp`` (``cli/mcp.py``) for assistants that start a local process; it
  runs against the local registry, or forwards to a remote fbadmin with ``--url`` and a token.

SQL runs read-only by default: in a read-only transaction, so the engine itself refuses
changes. ``run_sql`` with ``read_only: false`` additionally needs ``FBADMIN_MCP_WRITES=1``.
"""

from __future__ import annotations

import json
import os
from collections.abc import Awaitable, Callable
from typing import Any

from . import __version__
from .metadata.catalog import OBJECT_TYPES

# newest first; a client asking for an older one we support gets it back
PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")

# (method, path, JSON body) -> (HTTP status, decoded JSON or None)
Caller = Callable[[str, str, Any], Awaitable[tuple[int, Any]]]

MAX_ROWS = 500  # cap of run_sql's max_rows
MAX_TEXT = 200_000  # characters of one tool result


def writes_allowed() -> bool:
    return os.environ.get("FBADMIN_MCP_WRITES", "").strip().lower() in ("1", "true", "yes", "on")


class ToolError(Exception):
    """A tool failed in a way the assistant should see (isError result, not a protocol error)."""


# ---------------------------------------------------------------- tool definitions
_SERVER = {"type": "string", "description": "Server id or name (from list_servers)"}
_DATABASE = {"type": "string", "description": "Database id or name on that server (from list_servers)"}

TOOLS: list[dict[str, Any]] = [
    {
        "name": "list_servers",
        "title": "List servers and databases",
        "description": "The Firebird servers registered in fbadmin and their databases, with ids and names. "
                       "Call this first: the other tools take a server and a database.",
        "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "database_info",
        "title": "Database information",
        "description": "Engine version, ODS, page size, charset, dialect, size and object counts of a database.",
        "inputSchema": {"type": "object", "properties": {"server": _SERVER, "database": _DATABASE},
                        "required": ["server", "database"], "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "list_objects",
        "title": "List database objects",
        "description": "Names of the objects of one type in a database (tables, views, procedures, ...).",
        "inputSchema": {"type": "object", "properties": {
            "server": _SERVER, "database": _DATABASE,
            "type": {"type": "string", "enum": list(OBJECT_TYPES), "default": "tables"},
        }, "required": ["server", "database"], "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "describe_object",
        "title": "Describe an object",
        "description": "The CREATE DDL of an object and its details (columns, keys, indices, parameters, "
                       "dependencies, comments). Names are as Firebird stores them (usually upper case).",
        "inputSchema": {"type": "object", "properties": {
            "server": _SERVER, "database": _DATABASE,
            "type": {"type": "string", "enum": list(OBJECT_TYPES)},
            "name": {"type": "string"},
        }, "required": ["server", "database", "type", "name"], "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
    {
        "name": "run_sql",
        "title": "Run SQL",
        "description": "Run one or more SQL statements (Firebird dialect; separate with ';', SET TERM for PSQL) and "
                       "return the rows of each SELECT. Runs in a read-only transaction: changes are refused by "
                       "the server. read_only=false is only possible when fbadmin allows it (FBADMIN_MCP_WRITES) "
                       "and the user may write; the transaction is then committed.",
        "inputSchema": {"type": "object", "properties": {
            "server": _SERVER, "database": _DATABASE,
            "sql": {"type": "string"},
            "max_rows": {"type": "integer", "minimum": 1, "maximum": MAX_ROWS, "default": 100},
            "read_only": {"type": "boolean", "default": True},
        }, "required": ["server", "database", "sql"], "additionalProperties": False},
        "annotations": {"readOnlyHint": False, "destructiveHint": True, "idempotentHint": False,
                        "openWorldHint": False},
    },
    {
        "name": "explain_plan",
        "title": "Explain a query plan",
        "description": "The execution plan of a statement without running it: the legacy PLAN and, on Firebird 3+, "
                       "the detailed (explained) plan.",
        "inputSchema": {"type": "object", "properties": {"server": _SERVER, "database": _DATABASE,
                                                         "sql": {"type": "string"}},
                        "required": ["server", "database", "sql"], "additionalProperties": False},
        "annotations": {"readOnlyHint": True, "openWorldHint": False},
    },
]
_TOOLS_BY_NAME = {t["name"]: t for t in TOOLS}


# ---------------------------------------------------------------- tools
def _detail(data: Any, status: int) -> str:
    if isinstance(data, dict) and data.get("detail"):
        d = data["detail"]
        return d if isinstance(d, str) else json.dumps(d)
    return f"HTTP {status}"


async def _get(call: Caller, path: str) -> Any:
    status, data = await call("GET", path, None)
    if status >= 400:
        raise ToolError(_detail(data, status))
    return data


async def _post(call: Caller, path: str, body: Any) -> Any:
    status, data = await call("POST", path, body)
    if status >= 400:
        raise ToolError(_detail(data, status))
    return data


async def _resolve(call: Caller, server: str, database: str | None = None) -> tuple[str, str | None]:
    """Server and database ids from ids or (case-insensitive) names."""
    servers = await _get(call, "/api/servers")

    def pick(items: list[dict], key: str, what: str) -> dict:
        for it in items:
            if it["id"] == key:
                return it
        hits = [it for it in items if it["name"].lower() == key.strip().lower()]
        if len(hits) == 1:
            return hits[0]
        names = ", ".join(f"{it['name']} ({it['id']})" for it in items) or "none"
        raise ToolError(f"{'Ambiguous' if hits else 'Unknown'} {what} {key!r}; known: {names}")

    srv = pick(servers, str(server), "server")
    if database is None:
        return srv["id"], None
    db = pick(srv.get("databases") or [], str(database), "database")
    return srv["id"], db["id"]


def _db_path(sid: str, dbid: str) -> str:
    return f"/api/servers/{sid}/databases/{dbid}"


async def _list_servers(call: Caller, args: dict) -> Any:
    out = []
    for s in await _get(call, "/api/servers"):
        out.append({
            "id": s["id"], "name": s["name"], "host": s.get("host"), "port": s.get("port"),
            "group": s.get("group"), "read_only": bool(s.get("read_only")),
            "embedded": bool(s.get("embedded")), "ssh_tunnel": bool(s.get("ssh")),
            "databases": [{"id": d["id"], "name": d["name"], "path": d["path"]} for d in s.get("databases") or []],
        })
    return out


async def _database_info(call: Caller, args: dict) -> Any:
    sid, dbid = await _resolve(call, args["server"], args["database"])
    return await _get(call, _db_path(sid, dbid) + "/info")


async def _list_objects(call: Caller, args: dict) -> Any:
    otype = args.get("type") or "tables"
    if otype not in OBJECT_TYPES:
        raise ToolError(f"Unknown object type {otype!r}")
    sid, dbid = await _resolve(call, args["server"], args["database"])
    items = await _get(call, f"{_db_path(sid, dbid)}/objects/{otype}")
    keep = ("name", "schema", "description", "relation", "inactive", "system", "aggregate")
    return [{k: v for k, v in it.items() if k in keep and v not in (None, "", False)} if isinstance(it, dict) else it
            for it in items]


async def _describe_object(call: Caller, args: dict) -> Any:
    from urllib.parse import quote

    otype = args["type"]
    if otype not in OBJECT_TYPES:
        raise ToolError(f"Unknown object type {otype!r}")
    sid, dbid = await _resolve(call, args["server"], args["database"])
    base = f"{_db_path(sid, dbid)}/objects/{otype}/{quote(args['name'], safe='')}"
    detail = await _get(call, base)
    try:
        ddl = (await _get(call, base + "/script"))["sql"]
    except ToolError:
        ddl = None
    return {"type": otype, "name": args["name"], "ddl": ddl, "details": detail}


def _compact_result(r: dict, max_rows: int) -> dict:
    sql = (r.get("sql") or "").strip()
    out: dict[str, Any] = {"sql": sql if len(sql) <= 300 else sql[:300] + " ..."}
    if r.get("columns"):
        out["columns"] = [c.get("name") for c in r["columns"]]
        rows = r.get("rows") or []
        out["rows"] = rows[:max_rows]
        out["row_count"] = len(rows)
        if len(rows) > max_rows or r.get("truncated") or r.get("has_more"):
            out["truncated"] = True
    elif r.get("row_count") is not None:
        out["rows_affected"] = r["row_count"]
    for k in ("plan",):
        if r.get(k):
            out[k] = r[k]
    return out


async def _session(call: Caller, sid: str, dbid: str) -> str:
    return (await _post(call, "/api/query/sessions", {"server_id": sid, "database_id": dbid}))["session_id"]


async def _run_sql(call: Caller, args: dict) -> Any:
    read_only = args.get("read_only", True) is not False
    if not read_only and not writes_allowed():
        raise ToolError("Changes through MCP are turned off: fbadmin runs MCP SQL read-only unless "
                        "FBADMIN_MCP_WRITES=1 is set. Ask the user to run the statement in fbadmin.")
    max_rows = max(1, min(int(args.get("max_rows") or 100), MAX_ROWS))
    sid, dbid = await _resolve(call, args["server"], args["database"])
    sess = await _session(call, sid, dbid)
    q = f"/api/query/sessions/{sess}"
    try:
        status, _ = await call("PUT", q + "/options", {"read_only": read_only, "statement_timeout": 60_000})
        if status >= 400:  # Firebird 3 has no statement timeout
            status, _ = await call("PUT", q + "/options", {"read_only": read_only})
        if status >= 400 and read_only:
            raise ToolError("Cannot start a read-only transaction")
        res = await _post(call, q + "/execute", {"sql": args["sql"], "autocommit": not read_only,
                                                 "max_rows": max_rows, "keep_cursor": False})
        if read_only:
            await call("POST", q + "/rollback", None)
    finally:
        await call("DELETE", q, None)
    out: dict[str, Any] = {"read_only": read_only,
                           "results": [_compact_result(r, max_rows) for r in res.get("results") or []]}
    if res.get("error"):
        out["error"] = res["error"]
    return out


async def _explain_plan(call: Caller, args: dict) -> Any:
    sid, dbid = await _resolve(call, args["server"], args["database"])
    sess = await _session(call, sid, dbid)
    try:
        return await _post(call, f"/api/query/sessions/{sess}/explain", {"sql": args["sql"]})
    finally:
        await call("DELETE", f"/api/query/sessions/{sess}", None)


_HANDLERS: dict[str, Callable[[Caller, dict], Awaitable[Any]]] = {
    "list_servers": _list_servers, "database_info": _database_info, "list_objects": _list_objects,
    "describe_object": _describe_object, "run_sql": _run_sql, "explain_plan": _explain_plan,
}


# ---------------------------------------------------------------- JSON-RPC
def _error(mid: Any, code: int, message: str) -> dict:
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": code, "message": message}}


def _text_result(value: Any, is_error: bool = False) -> dict:
    text = value if isinstance(value, str) else json.dumps(value, default=str, ensure_ascii=False, indent=1)
    if len(text) > MAX_TEXT:
        text = text[:MAX_TEXT] + "\n... (truncated)"
    return {"content": [{"type": "text", "text": text}], "isError": is_error}


INSTRUCTIONS = (
    "fbadmin administers Firebird SQL databases. Start with list_servers; the other tools take a server and a "
    "database (id or name). SQL is Firebird's dialect: FIRST/SKIP or ROWS/FETCH FIRST instead of LIMIT, "
    "RDB$ system tables for metadata. run_sql is read-only unless the user's fbadmin allows changes."
)


async def handle(message: Any, call: Caller) -> dict | None:
    """Answer one JSON-RPC message; None for notifications and responses."""
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        return _error(None, -32600, "Invalid Request")
    method = message.get("method")
    mid = message.get("id")
    if method is None:  # a response to a request we never send
        return None
    if "id" not in message:  # notification (initialized, cancelled, ...)
        return None
    params = message.get("params") or {}
    if method == "initialize":
        asked = params.get("protocolVersion")
        version = asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
        return {"jsonrpc": "2.0", "id": mid, "result": {
            "protocolVersion": version,
            "capabilities": {"tools": {"listChanged": False}},
            "serverInfo": {"name": "fbadmin", "title": "fbadmin (Firebird)", "version": __version__},
            "instructions": INSTRUCTIONS,
        }}
    if method == "ping":
        return {"jsonrpc": "2.0", "id": mid, "result": {}}
    if method == "tools/list":
        return {"jsonrpc": "2.0", "id": mid, "result": {"tools": TOOLS}}
    if method == "tools/call":
        name = params.get("name")
        args = params.get("arguments") or {}
        handler = _HANDLERS.get(name)
        if handler is None:
            return _error(mid, -32602, f"Unknown tool {name!r}")
        if not isinstance(args, dict):
            return _error(mid, -32602, "arguments must be an object")
        missing = [k for k in _TOOLS_BY_NAME[name]["inputSchema"].get("required", []) if not args.get(k)]
        if missing:
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result(f"Missing argument(s): {', '.join(missing)}",
                                                                         True)}
        try:
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result(await handler(call, args))}
        except ToolError as exc:
            return {"jsonrpc": "2.0", "id": mid, "result": _text_result(str(exc), True)}
    if method in ("resources/list", "prompts/list"):
        key = "resources" if method.startswith("resources") else "prompts"
        return {"jsonrpc": "2.0", "id": mid, "result": {key: []}}
    return _error(mid, -32601, f"Method not found: {method}")


# ---------------------------------------------------------------- in-process calls
def asgi_caller(app: Any, headers: list[tuple[bytes, bytes]]) -> Caller:
    """A Caller that runs requests through ``app`` (the whole fbadmin app, middleware included)."""

    async def call(method: str, path: str, body: Any) -> tuple[int, Any]:
        from urllib.parse import urlsplit

        u = urlsplit(path)
        raw = b"" if body is None else json.dumps(body).encode()
        hdrs = [h for h in headers if h[0] not in (b"content-type", b"content-length")]
        hdrs += [(b"content-type", b"application/json"), (b"content-length", str(len(raw)).encode())]
        scope = {
            "type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": method,
            "scheme": "http", "path": u.path, "raw_path": u.path.encode(), "query_string": u.query.encode(),
            "root_path": "", "headers": hdrs, "client": ("127.0.0.1", 0), "server": ("127.0.0.1", 0),
        }
        sent = False

        async def receive():
            nonlocal sent
            if not sent:
                sent = True
                return {"type": "http.request", "body": raw, "more_body": False}
            return {"type": "http.disconnect"}

        status = 500
        chunks: list[bytes] = []

        async def send(msg):
            nonlocal status
            if msg["type"] == "http.response.start":
                status = msg["status"]
            elif msg["type"] == "http.response.body":
                chunks.append(msg.get("body", b""))

        await app(scope, receive, send)
        data = b"".join(chunks)
        try:
            return status, json.loads(data) if data else None
        except ValueError:
            return status, {"detail": data.decode("utf-8", "replace")[:500]}

    return call
