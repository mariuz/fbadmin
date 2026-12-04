"""``fbadmin mcp``: the MCP server over stdio, for AI assistants that start a local process.

Local (desktop) mode runs fbadmin's REST API in this process against the data directory's registry,
with its saved passwords::

    {"mcpServers": {"fbadmin": {"command": "fbadmin", "args": ["mcp"]}}}

With ``--url`` (or ``$FBADMIN_URL``) and an API token it forwards every message to a running fbadmin
server's ``/api/mcp``, so the server's permissions and audit log apply; required for a data directory in
server mode. stdout carries only JSON-RPC messages; problems go to stderr. See docs/MCP.md.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from typing import Any

from .common import USAGE, CliError, Out


def add_parsers(sub, common) -> None:
    p = sub.add_parser("mcp", help="MCP server over stdio for AI assistants (Claude Desktop, IDEs)",
                       description="Serve fbadmin's MCP tools (list servers and objects, describe objects, run "
                                   "read-only SQL, explain plans) over stdin/stdout. Without --url it uses the "
                                   "servers registered in the data directory; with --url and an API token it "
                                   "forwards to that fbadmin server.")
    p.add_argument("--data-dir", help="fbadmin data directory (default $FBADMIN_DATA_DIR or ~/.fbadmin)")
    p.add_argument("--allow-writes", action="store_true",
                   help="let run_sql commit changes when asked to (local mode; FBADMIN_MCP_WRITES=1)")
    p.add_argument("--master-password-env", metavar="NAME",
                   help="environment variable with the master password, if saved passwords are encrypted "
                        "(default FBADMIN_MASTER_PASSWORD)")
    p.add_argument("--debug", action="store_true", help=argparse.SUPPRESS)
    from .remote import add_remote_options

    add_remote_options(p, top=False)
    p.set_defaults(func=cmd_mcp)


def _write(msg: Any) -> None:
    sys.stdout.write(json.dumps(msg, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _parse(line: str) -> Any:
    try:
        return json.loads(line)
    except ValueError:
        _write({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})
        return None


async def _serve(handle_one) -> None:
    loop = asyncio.get_running_loop()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            return
        if not line.strip():
            continue
        msg = _parse(line)
        if msg is None:
            continue
        answers = await handle_one(msg)
        for a in answers:
            _write(a)


def _local(args: argparse.Namespace) -> int:
    if args.data_dir:
        os.environ["FBADMIN_DATA_DIR"] = str(os.path.expanduser(args.data_dir))
    if args.allow_writes:
        os.environ["FBADMIN_MCP_WRITES"] = "1"
    from .. import configfile
    from ..config import reload_settings

    path = configfile.default_path()
    if path is not None:
        configfile.apply(path)
    reload_settings()
    from ..api.deps import get_state
    from ..app import create_app
    from ..mcp import asgi_caller, handle

    st = get_state()
    if getattr(st, "security", None) is not None and st.security.server_mode:
        raise CliError("This data directory is in server mode: run `fbadmin mcp --url URL` with an API token "
                       "($FBADMIN_TOKEN) so that the server's permissions apply", USAGE)
    master = os.environ.get(args.master_password_env or "FBADMIN_MASTER_PASSWORD")
    if master and getattr(st, "security", None) is not None and st.security.vault_status()["enabled"]:
        try:  # saved passwords encrypted with a master password
            st.security.vault_unlock(master)
        except Exception as exc:  # noqa: BLE001
            raise CliError(f"Cannot unlock the saved passwords: {exc}", USAGE) from exc
    call = asgi_caller(create_app(), [])

    async def one(msg: Any) -> list[dict]:
        if isinstance(msg, list):
            return [a for a in [await handle(m, call) for m in msg] if a is not None]
        a = await handle(msg, call)
        return [] if a is None else [a]

    asyncio.run(_serve(one))
    return 0


def _remote(args: argparse.Namespace) -> int:
    from .remote import client

    c = client(args)
    if not c.token:
        raise CliError("An API token is needed with --url: --token-env NAME or $FBADMIN_TOKEN", USAGE)

    async def one(msg: Any) -> list[dict]:
        def post() -> Any:
            with c._req("POST", "/api/mcp", body=msg) as r:
                raw = r.read()
            return json.loads(raw) if raw else None

        try:
            ans = await asyncio.get_running_loop().run_in_executor(None, post)
        except CliError as exc:
            mid = msg.get("id") if isinstance(msg, dict) else None
            if mid is None:
                print(f"fbadmin mcp: {exc}", file=sys.stderr)
                return []
            return [{"jsonrpc": "2.0", "id": mid, "error": {"code": -32603, "message": str(exc)}}]
        if ans is None:
            return []
        return ans if isinstance(ans, list) else [ans]

    asyncio.run(_serve(one))
    return 0


def cmd_mcp(args: argparse.Namespace, out: Out) -> int:
    from .remote import url_from

    try:
        return _remote(args) if url_from(args) else _local(args)
    except KeyboardInterrupt:
        return 0
