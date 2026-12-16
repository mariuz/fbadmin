"""Import connections from FlameRobin and DBeaver (``fbadmin/importconn.py``).

The browser sends the file's text (or, in desktop mode, picks one of the files found on this computer);
passwords never travel back to the browser: the preview only says whether one was found, and *apply*
parses the file again on the server.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter
from pydantic import BaseModel

from .. import connstate
from ..importconn import (
    ImportFormatError,
    _canon,
    b64decode,
    fill_from_secret_store,
    local_files,
    parse,
    plan,
    plan_json,
)
from ..store import DatabaseEntry, ServerEntry
from .deps import get_state

router = APIRouter(prefix="/api/import-connections", tags=["import"])


class ImportIn(BaseModel):
    format: str = "auto"
    content: str | None = None  # the file's text
    credentials: str | None = None  # DBeaver credentials-config.json, base64
    path: str | None = None  # desktop mode: one of GET /local's files
    include_passwords: bool = False


class ApplyIn(ImportIn):
    servers: list[int] | None = None  # indices into the preview's servers; None = all


def _server_mode() -> bool:
    return bool(get_state().security.server_mode)


def _source(body: ImportIn) -> tuple[str, str, bytes | None]:
    if body.path:
        if _server_mode():
            raise ValueError("Files on the fbadmin host cannot be imported in server mode: upload the file")
        files = {f["path"]: f for f in local_files()}
        f = files.get(body.path)
        if f is None:
            raise ValueError("Not a settings file of FlameRobin or DBeaver found on this computer")
        cred = None
        if body.include_passwords and f.get("credentials"):
            cred = Path(f["credentials"]).read_bytes()
        return f["format"], Path(f["path"]).read_text("utf-8", errors="replace"), cred
    if not body.content:
        raise ValueError("No file given")
    return body.format, body.content, b64decode(body.credentials) if body.include_passwords else None


def _plans(body: ImportIn):
    fmt, text, cred = _source(body)
    try:
        cands = parse(fmt, text, cred)
        if body.include_passwords and not _server_mode():  # FlameRobin's "Secret Store" mode: this user's keychain
            fill_from_secret_store(cands)
        return plan(cands, include_passwords=body.include_passwords)
    except ImportFormatError as exc:
        raise ValueError(str(exc)) from None


@router.get("/local")
def local():
    """FlameRobin and DBeaver settings files of this computer's user (desktop mode)."""
    if _server_mode():
        return {"available": False, "files": []}
    return {"available": True, "files": local_files()}


@router.post("/preview")
def preview(body: ImportIn):
    plans = _plans(body)
    existing = _existing()
    out = plan_json(plans)
    for p, item in zip(plans, out, strict=True):
        match = existing.get((_canon(p.host), p.port, p.user.upper()))
        item["existing_server"] = match.name if match else None
        if match:
            known = {d.path for d in match.databases}
            item["new_databases"] = sum(1 for d in p.databases if d["path"] not in known)
        else:
            item["new_databases"] = len(p.databases)
    return {"servers": out}


def _existing() -> dict[tuple[str, int, str], ServerEntry]:
    out: dict[tuple[str, int, str], ServerEntry] = {}
    for s in get_state().store.list():
        if not s.embedded and s.ssh is None:
            out.setdefault((_canon(s.host), s.port, s.user.upper()), s)
    return out


@router.post("/apply")
def apply(body: ApplyIn):
    st = get_state()
    plans = _plans(body)
    chosen = range(len(plans)) if body.servers is None else [i for i in body.servers if 0 <= i < len(plans)]
    existing = _existing()
    created = updated = databases = 0
    for i in chosen:
        p = plans[i]
        srv = existing.get((_canon(p.host), p.port, p.user.upper()))
        if srv is None:
            srv = st.store.add(ServerEntry(name=p.name, host=p.host, port=p.port, user=p.user, role=p.role,
                                           charset=p.charset, group=p.group, password=p.password,
                                           save_password=bool(p.password)))
            connstate.connect(srv.id)
            created += 1
        else:
            if p.password and not st.store.password_for(srv.id):
                st.store.update(srv.id, {"password": p.password, "save_password": True})
            updated += 1
        known = {d.path for d in st.store.get(srv.id).databases}
        for d in p.databases:
            if d["path"] not in known:
                st.store.add_database(srv.id, DatabaseEntry(name=d["name"], path=d["path"]))
                known.add(d["path"])
                databases += 1
    return {"servers_created": created, "servers_updated": updated, "databases_added": databases}
