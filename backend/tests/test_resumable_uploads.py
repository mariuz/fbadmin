"""Resumable uploads (roadmap 2.7): a backup sent in chunks continues after a dropped connection, then restores."""

from __future__ import annotations

import os
import socket
import threading
import time

import pytest

from fbadmin.api import resumable_uploads as RU

from .conftest import requires_server
from .test_maintenance import count, drop_path, fill, mbase, new_path, ok_job
from .test_security import ADMIN_PW, _client, login

B = "/api/uploads"


def start(client, size=100, name="big.fbk", fp="big.fbk|100|1"):
    r = client.post(B, json={"filename": name, "size": size, "fingerprint": fp})
    assert r.status_code == 201, r.text
    return r.json()


def put(client, uid, offset, data):
    return client.put(f"{B}/{uid}", params={"offset": offset}, content=data,
                      headers={"Content-Type": "application/octet-stream"})


def test_chunks_offsets_and_resume(client):
    data = os.urandom(100)
    up = start(client)
    assert up["offset"] == 0 and not up["complete"] and up["chunk_size"] == RU.CHUNK == RU.chunk_size()
    assert put(client, up["id"], 0, data[:40]).json()["offset"] == 40
    r = put(client, up["id"], 0, data[:40])  # a chunk sent again (its answer was lost): refused, offset told
    assert r.status_code == 409 and r.json()["detail"]["offset"] == 40
    r = put(client, up["id"], 50, data[50:])  # a gap
    assert r.status_code == 409 and r.json()["detail"]["offset"] == 40
    r = put(client, up["id"], 40, data[40:] + b"x")  # past the end of the file
    assert r.status_code == 400
    assert client.get(f"{B}/{up['id']}").json()["offset"] == 40  # nothing of it was kept
    # after a reload, the same file (fingerprint) finds its unfinished upload
    found = client.get(B, params={"fingerprint": "big.fbk|100|1"}).json()
    assert [(f["id"], f["offset"], f["filename"]) for f in found] == [(up["id"], 40, "big.fbk")]
    assert client.get(B, params={"fingerprint": "other"}).json() == []
    done = put(client, up["id"], 40, data[40:]).json()
    assert done["offset"] == 100 and done["complete"]
    assert (RU.folder() / f"{up['id']}.part").read_bytes() == data
    assert client.delete(f"{B}/{up['id']}").status_code == 204
    assert client.get(f"{B}/{up['id']}").status_code == 404
    assert client.get(f"{B}/not!an-id").status_code == 404


def test_limits_expiry_and_names(client, monkeypatch):
    assert client.post(B, json={"filename": "x.fbk", "size": 0}).status_code == 400
    monkeypatch.setenv("FBADMIN_MAX_UPLOAD_BYTES", "1000")
    r = client.post(B, json={"filename": "x.fbk", "size": 2000})
    assert r.status_code == 400 and "FBADMIN_MAX_UPLOAD_BYTES" in r.json()["detail"]
    monkeypatch.delenv("FBADMIN_MAX_UPLOAD_BYTES")
    r = client.post(B, json={"filename": "x.fbk", "size": 1 << 60})  # bigger than any disk
    assert r.status_code == 507
    up = start(client, name="C:\\backups\\..\\night.fbk")
    assert up["filename"] == "night.fbk"
    ids = [start(client, fp=str(i))["id"] for i in range(RU.MAX_OPEN - 1)]
    r = client.post(B, json={"filename": "x.fbk", "size": 10})
    assert r.status_code == 429
    for i in ids:
        client.delete(f"{B}/{i}")
    # idle uploads are deleted after FBADMIN_UPLOAD_RESUME_HOURS
    monkeypatch.setattr(RU, "resume_hours", lambda: 0.0001)
    time.sleep(0.5)
    assert RU.expire() >= 1
    assert client.get(f"{B}/{up['id']}").status_code == 404
    assert list(RU.folder().iterdir()) == []


def test_a_dropped_connection_keeps_what_arrived(client):
    """Through a real HTTP server: the client sends part of a chunk and the connection breaks."""
    import uvicorn

    up = start(client, size=1000)
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(client.app, host="127.0.0.1", port=port, lifespan="off", log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        sock = socket.create_connection(("127.0.0.1", port))
        sock.sendall((f"PUT {B}/{up['id']}?offset=0 HTTP/1.1\r\nHost: x\r\nContent-Type: application/octet-stream\r\n"
                      "Content-Length: 1000\r\n\r\n").encode() + b"a" * 400)
        time.sleep(0.3)
        sock.close()  # the VPN dropped
        for _ in range(50):
            st = client.get(f"{B}/{up['id']}").json()
            if st["offset"] == 400:
                break
            time.sleep(0.1)
        assert st["offset"] == 400 and not st["complete"]
        for _ in range(50):
            r = put(client, up["id"], 400, b"b" * 600)  # resumed from there
            if r.status_code != 409:  # the dropped request may still be syncing its bytes: retry, as the client does
                break
            time.sleep(0.1)
        assert r.json()["complete"]
        assert (RU.folder() / f"{up['id']}.part").read_bytes() == b"a" * 400 + b"b" * 600
    finally:
        server.should_exit = True
        thread.join(10)


def test_uploads_belong_to_their_user(tmp_path, monkeypatch):
    with _client(tmp_path, monkeypatch, SERVER_MODE="1", ADMIN_USERNAME="root", ADMIN_PASSWORD=ADMIN_PW) as c:
        login(c, "root", ADMIN_PW)
        c.post("/api/admin/users", json={"username": "ann", "password": "ann-password-1"})
        up = start(c, size=10)
        assert put(c, up["id"], 0, b"0123456789").json()["complete"]  # a chunk passes the security layer
        c.post("/api/auth/logout")
        c.headers.pop("X-CSRF-Token", None)
        c.cookies.clear()
        login(c, "ann", "ann-password-1")
        assert c.get(f"{B}/{up['id']}").status_code == 404
        assert put(c, up["id"], 10, b"x").status_code == 404
        assert c.delete(f"{B}/{up['id']}").status_code == 404
        assert c.get(B).json() == []
        r = c.post("/api/servers/nope/maintenance/restore", json={
            "source": "upload", "backup_file": up["id"], "database_path": "/tmp/x.fdb"})
        assert r.status_code in (403, 404)
    from fbadmin.api import deps

    deps.reset_state()


@requires_server
def test_restore_from_a_resumed_upload(client, database):
    sid, dbid = database
    fill(client, sid, dbid, 500)
    expected = count(client, sid, dbid)
    info = client.post(mbase(sid, dbid) + "/backup/stream", json={}).json()
    with client.stream("GET", info["url"]) as resp:
        data = b"".join(resp.iter_bytes())
    up = start(client, size=len(data), name="night.fbk", fp="n")
    step = 9000
    for off in range(0, len(data), step):
        if off == step * 2:  # a chunk that only half arrived, then the client asks where to go on
            half = data[off:off + step // 2]
            put(client, up["id"], off, half)
            assert client.get(f"{B}/{up['id']}").json()["offset"] == off + len(half)
            off += len(half)
            assert put(client, up["id"], off, data[off:off + step - len(half)]).status_code == 200
            continue
        if off < step * 2 or off >= step * 3:
            assert put(client, up["id"], off, data[off:off + step]).status_code == 200, off
    assert client.get(f"{B}/{up['id']}").json()["complete"]

    target = new_path("resumed")
    base = f"/api/servers/{sid}/maintenance/restore"
    r = client.post(base, json={"source": "upload", "backup_file": "unknown-upload-id-xx", "database_path": target})
    assert r.status_code == 404
    r = client.post(base, json={"source": "upload", "backup_file": up["id"], "database_path": target,
                                "register_as": "resumed", "keep": True})
    try:
        job = ok_job(client, r)
        assert job["description"] == "Restore upload night.fbk"
        srv = client.get(f"/api/servers/{sid}").json()
        new_id = next(d["id"] for d in srv["databases"] if d["name"] == "resumed")
        assert count(client, sid, new_id) == expected
        kept = client.get(f"/api/servers/{sid}/maintenance/archive").json()
        assert [k["path"].split("/")[0] for k in kept] == ["uploads"] and "night" in kept[0]["path"]
        # an upload is used once
        r = client.post(base, json={"source": "upload", "backup_file": up["id"], "database_path": target + "2"})
        assert r.status_code == 404
    finally:
        client.post(f"/api/servers/{sid}/databases/{new_id}/disconnect")
        drop_path(target)


@pytest.mark.parametrize("path", ["/api/uploads/abcdefghijklmnopqrst", "/api/uploads"])
def test_chunk_route_is_streamed(path):
    from fbadmin import uploads

    assert uploads.is_streamed(path) == (path != "/api/uploads")
