"""Saved passwords encrypted without a master password: the data key is protected by the system (keyprotect)."""

from __future__ import annotations

import base64
import json
import os
import sys

import pytest

from fbadmin.security import keyprotect

from .test_security import _client


def _key_file(tmp_path, name="secret.key"):
    p = tmp_path.parent / f"{tmp_path.name}-{name}"  # outside the data directory, as in production
    p.unlink(missing_ok=True)
    keyprotect.make_key_file(p)
    return p


@pytest.fixture
def keyfile_client(tmp_path, monkeypatch):
    from fbadmin.api import deps

    key = _key_file(tmp_path)
    with _client(tmp_path, monkeypatch, SECRET_KEY_FILE=key) as c:
        yield c, tmp_path, key
    deps.reset_state()


def test_key_file_formats(tmp_path):
    raw = os.urandom(32)
    for content in (raw, base64.b64encode(raw) + b"\n", raw.hex().encode()):
        (tmp_path / "k").write_bytes(content)
        assert keyprotect._read_key_file(tmp_path / "k") == raw
    (tmp_path / "k").write_text("too short")
    with pytest.raises(keyprotect.ProtectorUnavailable, match="openssl rand"):
        keyprotect._read_key_file(tmp_path / "k")
    p = tmp_path / "new.key"
    keyprotect.make_key_file(p)
    assert len(keyprotect._read_key_file(p)) == 32
    if sys.platform != "win32":
        assert p.stat().st_mode & 0o777 == 0o600


def test_no_protector_keeps_plaintext(tmp_path, monkeypatch):
    """Linux without a key file or a keychain: as before, and the status says so."""
    from fbadmin.api import deps

    with _client(tmp_path, monkeypatch) as c:
        c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"})
        assert "plain-secret" in (tmp_path / "servers.json").read_text()
        st = c.get("/api/auth/vault").json()
        assert st["protection"] is None and st["plaintext_passwords"] == 1
    deps.reset_state()


def test_key_file_protects_saved_passwords(keyfile_client, monkeypatch):
    c, ddir, key = keyfile_client
    from fbadmin.api import deps

    sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
    text = (ddir / "servers.json").read_text()
    assert "plain-secret" not in text and "fbenc:v1:" in text
    assert json.loads((ddir / "secret_key.json").read_text())["protector"] == "keyfile"
    st = c.get("/api/auth/vault").json()
    assert st["protection"] == "keyfile" and st["plaintext_passwords"] == 0 and st["enabled"] is False
    # restart: unlocked without anybody present (a service, scheduled backups)
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) == "plain-secret"

    # a master password takes over the same key; removing it goes back to the key file, not to plaintext
    assert c.post("/api/auth/vault/setup", json={"password": "my-master-pw"}).status_code == 200
    assert not (ddir / "secret_key.json").exists()
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) is None  # locked until the master password
    c.post("/api/auth/vault/unlock", json={"password": "my-master-pw"})
    assert deps.get_state().store.password_for(sid) == "plain-secret"
    r = c.post("/api/auth/vault/disable", json={"password": "my-master-pw"}).json()
    assert r["protection"] == "keyfile" and r["enabled"] is False
    assert "plain-secret" not in (ddir / "servers.json").read_text()
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) == "plain-secret"


def test_plaintext_of_older_files_encrypted_at_start(tmp_path, monkeypatch):
    from fbadmin.api import deps

    with _client(tmp_path, monkeypatch) as c:
        sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
    assert "plain-secret" in (tmp_path / "servers.json").read_text()
    key = _key_file(tmp_path)
    with _client(tmp_path, monkeypatch, SECRET_KEY_FILE=key) as c:
        assert "plain-secret" not in (tmp_path / "servers.json").read_text()
        assert deps.get_state().store.password_for(sid) == "plain-secret"
    deps.reset_state()


def test_wrong_or_missing_key_file(keyfile_client, monkeypatch):
    c, ddir, key = keyfile_client
    from fbadmin.api import deps

    sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
    # the key file is not there in this run: nothing is touched, the password is asked for
    monkeypatch.setenv("FBADMIN_SECRET_KEY_FILE", str(ddir / "missing.key"))
    deps.reset_state()
    st = c.get("/api/auth/vault").json()
    assert st["protection"] is None and "Cannot read the secret key file" in st["protection_error"]
    assert deps.get_state().store.password_for(sid) is None
    r = c.get(f"/api/servers/{sid}/info")
    assert r.status_code == 401 and r.json()["code"] == "password_required"
    assert "fbenc:v1:" in (ddir / "servers.json").read_text()
    # another key: the files are kept as *.unreadable-*, the passwords are forgotten, a new key is made
    other = _key_file(ddir, "other.key")
    monkeypatch.setenv("FBADMIN_SECRET_KEY_FILE", str(other))
    deps.reset_state()
    st = c.get("/api/auth/vault").json()
    assert st["protection"] == "keyfile" and "enter them again" in st["protection_error"]
    assert deps.get_state().store.password_for(sid) is None
    assert list(ddir.glob("servers.json.unreadable-*")) and list(ddir.glob("secret_key.json.unreadable-*"))
    # the right key again: the copy still opens with it
    backup = next(ddir.glob("servers.json.unreadable-*"))
    assert "fbenc:v1:" in backup.read_text()


def test_systemd_credential(tmp_path, monkeypatch):
    creds = tmp_path / "creds"
    creds.mkdir()
    keyprotect.make_key_file(creds / keyprotect.CREDENTIAL_NAME)
    monkeypatch.delenv("FBADMIN_SECRET_KEY_FILE", raising=False)
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(creds))
    assert keyprotect.key_file_path() == creds / keyprotect.CREDENTIAL_NAME
    dek = os.urandom(32)
    record = keyprotect.wrap(dek, "keyfile", tmp_path)
    assert keyprotect.unwrap(record) == dek
    monkeypatch.setenv("FBADMIN_SECRET_KEY_PROTECTION", "off")
    assert keyprotect.available(tmp_path) is None


def test_keyring_protector(tmp_path, monkeypatch):
    """The OS keychain through ``keyring``, only in the desktop app (a fake backend here)."""
    store: dict = {}

    class Fake:
        priority = 1

        def set_password(self, s, u, p):
            store[(s, u)] = p

        def get_password(self, s, u):
            return store.get((s, u))

        def delete_password(self, s, u):
            store.pop((s, u), None)

    monkeypatch.delenv("FBADMIN_SECRET_KEY_FILE", raising=False)
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    monkeypatch.setattr(keyprotect, "_keyring", lambda: Fake())
    if sys.platform == "win32":
        pytest.skip("DPAPI comes first on Windows")
    assert keyprotect.available(tmp_path) == "keyring"
    dek = os.urandom(32)
    record = keyprotect.wrap(dek, "keyring", tmp_path)
    assert "wrapped_key" not in record and keyprotect.unwrap(record) == dek
    keyprotect.forget(record)
    with pytest.raises(keyprotect.UnwrapFailed):
        keyprotect.unwrap(record)
    # without the desktop app it is not used at all
    monkeypatch.undo()
    monkeypatch.delenv("FBADMIN_DESKTOP", raising=False)
    monkeypatch.delenv("FBADMIN_KEYRING", raising=False)
    assert keyprotect._keyring() is None


@pytest.mark.skipif(sys.platform != "win32", reason="Windows DPAPI")
def test_dpapi_round_trip(tmp_path):
    dek = os.urandom(32)
    record = keyprotect.wrap(dek, "dpapi", tmp_path)
    assert keyprotect.unwrap(record) == dek
