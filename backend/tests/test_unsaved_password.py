"""Issue #21: unchecking "Save password" must not keep the old password usable after Disconnect.

The password stays for the current session (like one typed at connect time) and Disconnect forgets it, in every
store: plain, encrypted (master password or OS key) and server mode, own and shared servers.
"""

from __future__ import annotations

import json

from fbadmin.security.crypto import encrypt, is_token
from fbadmin.security.servers import EncryptedServerStore
from fbadmin.store import ServerEntry, ServerStore

from .test_security import ADMIN_PW, desktop, login, srv_client  # noqa: F401  (fixtures)


def test_store_unchecking_save_keeps_it_for_the_session_only(tmp_path):
    st = ServerStore(tmp_path / "servers.json")
    srv = st.add(ServerEntry(name="t", password="secret", save_password=True))
    new = st.update(srv.id, {"save_password": False})
    assert new.password is None and not new.public()["has_password"]
    assert st.password_for(srv.id) == "secret"  # the current session goes on working
    st.forget_password(srv.id)  # what Disconnect does
    assert st.password_for(srv.id) is None
    assert json.loads((tmp_path / "servers.json").read_text())["servers"][0]["password"] is None


def test_store_unsaved_password_given_at_add_or_update(tmp_path):
    st = ServerStore(tmp_path / "servers.json")
    srv = st.add(ServerEntry(name="t", password="typed", save_password=False))
    assert srv.password is None and st.password_for(srv.id) == "typed"
    st.update(srv.id, {"password": "other", "save_password": False})
    assert st.get(srv.id).password is None and st.password_for(srv.id) == "other"
    st.forget_password(srv.id)
    assert st.password_for(srv.id) is None
    # saving it again works as before
    st.update(srv.id, {"password": "kept", "save_password": True})
    st.forget_password(srv.id)
    assert st.password_for(srv.id) == "kept"


def test_encrypted_store_reveals_before_keeping_it(tmp_path):
    key = b"k" * 32
    st = EncryptedServerStore(tmp_path / "servers.json", encrypted=True)
    st.key = key
    srv = st.add(ServerEntry(name="t", password="secret", save_password=True))
    assert is_token(st.get(srv.id).password)
    st.update(srv.id, {"save_password": False})
    assert st.get(srv.id).password is None
    assert st.password_for(srv.id) == "secret"  # the plain password, not the fbenc: token
    st.forget_password(srv.id)
    assert st.password_for(srv.id) is None


def test_encrypted_store_locked_keeps_nothing(tmp_path):
    st = EncryptedServerStore(tmp_path / "servers.json", encrypted=True)
    srv = st.add(ServerEntry(name="t", save_password=True))
    st.get(srv.id).password = encrypt(b"k" * 32, "secret", srv.id)
    st.update(srv.id, {"save_password": False})  # locked: the token cannot be used, so it is dropped
    assert st.get(srv.id).password is None and st.password_for(srv.id) is None


def test_desktop_api_asks_again_after_disconnect(desktop):  # noqa: F811
    c = desktop
    sid = c.post("/api/servers", json={"name": "a", "host": "127.0.0.1", "password": "secret"}).json()["id"]
    r = c.put(f"/api/servers/{sid}", json={"save_password": False})
    assert r.status_code == 200, r.text
    view = c.get(f"/api/servers/{sid}").json()
    assert view["password_known"] and not view["has_password"]  # until Disconnect, this session only
    pw = {s["server_id"]: s for s in c.get("/api/saved-passwords").json()["servers"]}[sid]
    assert pw["password"] == "session", pw
    assert c.post(f"/api/servers/{sid}/disconnect").status_code == 200
    view = c.get(f"/api/servers/{sid}").json()
    assert not view["password_known"] and not view["has_password"]


def test_server_mode_disconnect_forgets_own_and_shared(srv_client):  # noqa: F811
    c = srv_client
    login(c, "admin@example.org", ADMIN_PW)
    own = c.post("/api/servers", json={"name": "own", "host": "127.0.0.1", "password": "p1"}).json()["id"]
    shared = c.post("/api/servers", json={"name": "sh", "host": "127.0.0.1", "password": "p2",
                                          "shared": True}).json()["id"]
    for sid in (own, shared):
        assert c.put(f"/api/servers/{sid}", json={"save_password": False}).status_code == 200
        assert c.get(f"/api/servers/{sid}").json()["password_known"]
        r = c.post(f"/api/servers/{sid}/disconnect")  # failed with a 500 in server mode before
        assert r.status_code == 200, r.text
        assert not c.get(f"/api/servers/{sid}").json()["password_known"], sid
