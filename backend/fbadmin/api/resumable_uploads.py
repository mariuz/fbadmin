"""Resumable uploads (roadmap 2.7): a multi-GB backup sent in chunks, so an upload that loses its connection (a VPN
that drops, a laptop that sleeps) continues where it stopped instead of starting again.

``POST /api/uploads`` {filename, size, fingerprint} starts an upload (the size is checked against the limit and
the free space before a byte is written) and returns its id; ``PUT /api/uploads/{id}?offset=N`` appends the
request body at byte N, which must be what the server has (else 409 with the right offset); ``GET`` tells the
offset reached; ``DELETE`` gives up. Bytes that arrived before a connection dropped are kept, so the client asks
for the offset and sends from there. ``GET /api/uploads?fingerprint=`` finds an unfinished upload of the same file
(name, size and modification time) after the page was reloaded. A complete upload is used once, by a restore
(``source: "upload"`` in ``POST .../maintenance/restore``).

Uploads belong to the user who started them. Unfinished ones are deleted after ``FBADMIN_UPLOAD_RESUME_HOURS``
(default 24) without a new chunk.
"""

from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

from .. import uploads
from ..config import settings
from ..security.sessions import current_principal

router = APIRouter(prefix="/api/uploads", tags=["uploads"])

CHUNK = 8 * 1024 * 1024  # what the browser sends per request: small enough to lose little on a dropped link


def chunk_size() -> int:
    """FBADMIN_UPLOAD_CHUNK_BYTES: below a proxy's request body limit (nginx: 1 MB by default)."""
    try:
        return max(64 * 1024, int(os.environ.get("FBADMIN_UPLOAD_CHUNK_BYTES", CHUNK)))
    except ValueError:
        return CHUNK
MAX_OPEN = 10  # unfinished uploads per user
_ID = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def resume_hours() -> float:
    try:
        return max(0.01, float(os.environ.get("FBADMIN_UPLOAD_RESUME_HOURS", "24")))
    except ValueError:
        return 24.0


def folder() -> Path:
    d = settings.data_dir / "uploads" / "resumable"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _owner() -> list[Any] | None:
    p = current_principal.get()
    return None if p is None else [p.user_id, p.token_id]


def _paths(upload_id: str) -> tuple[Path, Path]:
    if not _ID.match(upload_id):
        raise HTTPException(404, "Unknown upload")
    d = folder()
    return d / f"{upload_id}.part", d / f"{upload_id}.json"


def _lock(upload_id: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(upload_id, threading.Lock())


def _read_meta(meta: Path) -> dict | None:
    try:
        return json.loads(meta.read_text())
    except (OSError, ValueError):
        return None


def _write_meta(meta: Path, data: dict) -> None:
    tmp = meta.with_suffix(".tmp")
    tmp.write_text(json.dumps(data))
    os.replace(tmp, meta)


def _remove(upload_id: str) -> None:
    part, meta = _paths(upload_id)
    part.unlink(missing_ok=True)
    meta.unlink(missing_ok=True)
    with _locks_guard:
        _locks.pop(upload_id, None)


def _state(upload_id: str, m: dict, part: Path) -> dict:
    offset = part.stat().st_size if part.exists() else 0
    return {"id": upload_id, "filename": m["filename"], "size": m["size"], "offset": offset,
            "complete": offset == m["size"], "chunk_size": chunk_size(), "created": m["created"], "updated": m["updated"],
            "expires": m["updated"] + resume_hours() * 3600}


def expire() -> int:
    """Delete unfinished uploads idle for longer than FBADMIN_UPLOAD_RESUME_HOURS (and stray parts)."""
    cutoff = time.time() - resume_hours() * 3600
    n = 0
    for meta in folder().glob("*.json"):
        m = _read_meta(meta)
        if m is None or m.get("updated", 0) < cutoff:
            lock = _lock(meta.stem)
            if lock.acquire(blocking=False):  # never under a chunk being written
                try:
                    _remove(meta.stem)
                    n += 1
                finally:
                    lock.release()
    for part in folder().glob("*.part"):
        if not part.with_suffix(".json").exists() and part.stat().st_mtime < cutoff:
            part.unlink(missing_ok=True)
    return n


def _mine(upload_id: str) -> tuple[dict, Path, Path]:
    part, meta = _paths(upload_id)
    m = _read_meta(meta)
    if m is None or m.get("owner") != _owner():
        raise HTTPException(404, "Unknown upload: it may have expired, start again")
    return m, part, meta


class UploadIn(BaseModel):
    filename: str
    size: int
    fingerprint: str | None = None  # the client's name/size/mtime key, to find the upload again after a reload


@router.post("", status_code=201)
def start(body: UploadIn):
    if body.size <= 0:
        raise ValueError("The file is empty")
    expire()
    owner = _owner()
    mine = [m for m in (_read_meta(p) for p in folder().glob("*.json")) if m and m.get("owner") == owner]
    if len(mine) >= MAX_OPEN:
        raise HTTPException(429, f"{MAX_OPEN} uploads are unfinished: finish or discard one first")
    # the space still needed by the other unfinished uploads counts too
    pending = sum(max(0, m["size"] - m.get("received", 0)) for m in
                  (_read_meta(p) for p in folder().glob("*.json")) if m)
    uploads.check(folder(), body.size)  # the size limit and the free space, for this file
    if pending and body.size + pending + uploads.margin() > uploads.free_bytes(folder()):
        raise uploads.NoSpace("fbadmin's data directory has no room for this file next to the unfinished uploads "
                              "(discard one, or free some space)")
    upload_id = secrets.token_urlsafe(18)
    part, meta = _paths(upload_id)
    now = time.time()
    part.touch()
    name = Path(body.filename.replace("\\", "/")).name[:200] or "upload.fbk"
    _write_meta(meta, {"owner": owner, "filename": name, "size": body.size, "fingerprint": body.fingerprint,
                       "created": now, "updated": now, "received": 0})
    return _state(upload_id, _read_meta(meta) or {}, part)


@router.get("")
def find(fingerprint: str | None = None):
    """The current user's unfinished uploads (of one file, with ``fingerprint``)."""
    expire()
    owner = _owner()
    out = []
    for meta in folder().glob("*.json"):
        m = _read_meta(meta)
        if m and m.get("owner") == owner and (fingerprint is None or m.get("fingerprint") == fingerprint):
            out.append(_state(meta.stem, m, meta.with_suffix(".part")))
    return sorted(out, key=lambda s: -s["updated"])


@router.get("/{upload_id}")
def status(upload_id: str):
    m, part, _ = _mine(upload_id)
    return _state(upload_id, m, part)


@router.put("/{upload_id}")
async def append(upload_id: str, offset: int, request: Request):
    """Append the request body at ``offset``. What arrives is kept even if the connection drops halfway."""
    m, part, meta = _mine(upload_id)
    lock = _lock(upload_id)
    if not lock.acquire(blocking=False):
        have = part.stat().st_size if part.exists() else 0
        raise HTTPException(409, {"message": "A chunk of this upload is being written", "offset": have})
    try:
        have = part.stat().st_size
        if offset != have:
            raise HTTPException(409, {"message": f"The server has {have} bytes of this upload", "offset": have})
        declared = uploads.declared_size(request.headers)
        if declared is not None and have + declared > m["size"]:
            raise ValueError("The chunk goes past the end of the file")
        written = 0
        with open(part, "ab") as f:
            try:
                async for chunk in request.stream():
                    if not chunk:
                        continue
                    if have + written + len(chunk) > m["size"]:
                        raise ValueError("The chunk goes past the end of the file")
                    await run_in_threadpool(f.write, chunk)
                    written += len(chunk)
            finally:
                await run_in_threadpool(f.flush)
                await run_in_threadpool(os.fsync, f.fileno())
                m["updated"] = time.time()
                m["received"] = have + written
                _write_meta(meta, m)
        uploads.check_running(folder(), 0)
    finally:
        lock.release()
    return _state(upload_id, m, part)


@router.delete("/{upload_id}", status_code=204)
def discard(upload_id: str):
    _mine(upload_id)
    lock = _lock(upload_id)
    with lock:
        _remove(upload_id)


def take(upload_id: str, dest: Path) -> str:
    """Move a complete upload to ``dest`` (for a restore) and return its file name; it can be used only once."""
    m, part, _ = _mine(upload_id)
    lock = _lock(upload_id)
    if not lock.acquire(blocking=False):
        raise HTTPException(409, "The upload is still receiving data")
    try:
        have = part.stat().st_size if part.exists() else 0
        if have != m["size"]:
            raise ValueError(f"The upload is not complete: {have} of {m['size']} bytes arrived")
        dest.parent.mkdir(parents=True, exist_ok=True)
        os.replace(part, dest)
        _remove(upload_id)
    finally:
        lock.release()
    return m["filename"]
