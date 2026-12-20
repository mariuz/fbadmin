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


def test_rotate_data_key(keyfile_client):
    c, ddir, key = keyfile_client
    from fbadmin.api import deps

    sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
    before = json.loads((ddir / "servers.json").read_text())["servers"][0]["password"]
    rec_before = (ddir / "secret_key.json").read_text()
    r = c.post("/api/saved-passwords/rotate", json={})
    assert r.status_code == 200 and r.json()["rotated"] == 1
    after = json.loads((ddir / "servers.json").read_text())["servers"][0]["password"]
    assert after != before and after.startswith("fbenc:v1:")
    assert (ddir / "secret_key.json").read_text() != rec_before
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) == "plain-secret"
    # with a master password, it has to be given
    c.post("/api/auth/vault/setup", json={"password": "my-master-pw"})
    assert c.post("/api/saved-passwords/rotate", json={}).json()["code"] == "password_required"
    assert c.post("/api/saved-passwords/rotate", json={"password": "nope-nope"}).json()["code"] == \
        "wrong_master_password"
    assert c.post("/api/saved-passwords/rotate", json={"password": "my-master-pw"}).json()["rotated"] == 1
    deps.reset_state()
    c.post("/api/auth/vault/unlock", json={"password": "my-master-pw"})
    assert deps.get_state().store.password_for(sid) == "plain-secret"


def test_rotate_without_encryption(tmp_path, monkeypatch):
    from fbadmin.api import deps

    with _client(tmp_path, monkeypatch) as c:
        r = c.post("/api/saved-passwords/rotate", json={})
        assert r.status_code == 400 and r.json()["code"] == "no_vault"
    deps.reset_state()


def test_replace_key_file(keyfile_client, monkeypatch):
    """A new key file, with the old one in FBADMIN_SECRET_KEY_FILE_PREVIOUS until the next start."""
    c, ddir, key = keyfile_client
    from fbadmin.api import deps

    sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
    new = _key_file(ddir, "new.key")
    monkeypatch.setenv("FBADMIN_SECRET_KEY_FILE", str(new))
    monkeypatch.setenv("FBADMIN_SECRET_KEY_FILE_PREVIOUS", str(key))
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) == "plain-secret"
    assert c.get("/api/auth/vault").json()["protection_error"] is None
    # re-wrapped: the old key file is no longer needed
    monkeypatch.delenv("FBADMIN_SECRET_KEY_FILE_PREVIOUS")
    deps.reset_state()
    assert deps.get_state().store.password_for(sid) == "plain-secret"
    assert not list(ddir.glob("*.unreadable-*"))


def test_keyring_to_key_file(tmp_path, monkeypatch):
    """A key file configured where the keychain (or DPAPI) protected the key so far: re-wrapped with it."""
    from fbadmin.api import deps

    store: dict = {}

    class Fake:
        priority = 1

        def set_password(self, s, u, p):
            store[(s, u)] = p

        def get_password(self, s, u):
            return store.get((s, u))

        def delete_password(self, s, u):
            store.pop((s, u), None)

    if sys.platform == "win32":
        pytest.skip("DPAPI comes first on Windows")
    monkeypatch.setattr(keyprotect, "_keyring", lambda: Fake())
    with _client(tmp_path, monkeypatch) as c:
        sid = c.post("/api/servers", json={"name": "a", "host": "h", "password": "plain-secret"}).json()["id"]
        assert c.get("/api/auth/vault").json()["protection"] == "keyring" and store
        monkeypatch.setenv("FBADMIN_SECRET_KEY_FILE", str(_key_file(tmp_path)))
        deps.reset_state()
        st = c.get("/api/auth/vault").json()
        assert st["protection"] == "keyfile" and st["protection_detail"].startswith("key file ")
        assert deps.get_state().store.password_for(sid) == "plain-secret"
        assert not store  # the keychain entry is gone
    deps.reset_state()


@pytest.mark.skipif(sys.platform != "linux" or os.geteuid() != 0 or not __import__("shutil").which("systemd-creds"),
                    reason="systemd-creds as root")
def test_sealed_credential_file(tmp_path, monkeypatch):
    """The Linux packages seal the key with systemd-creds; run as root, the command-line tools read it."""
    import subprocess

    raw = base64.b64encode(os.urandom(32)) + b"\n"
    cred = tmp_path / "secret.cred"
    r = subprocess.run(["systemd-creds", "encrypt", f"--name={keyprotect.CREDENTIAL_NAME}", "-", str(cred)],
                       input=raw, capture_output=True)
    if r.returncode != 0:
        pytest.skip(f"systemd-creds encrypt: {r.stderr.decode()}")
    assert keyprotect._read_key_file(cred) == base64.b64decode(raw)
    (tmp_path / "bad.cred").write_text("not a credential")
    with pytest.raises(keyprotect.ProtectorUnavailable, match="systemd-creds could not decrypt"):
        keyprotect._read_key_file(tmp_path / "bad.cred")


def test_saved_passwords_page(keyfile_client, monkeypatch):
    c, ddir, key = keyfile_client
    c.post("/api/servers", json={"name": "B saved", "host": "h", "password": "pw"})
    c.post("/api/servers", json={"name": "A session", "host": "h2", "password": "pw", "save_password": False})
    c.post("/api/servers", json={"name": "C none", "host": "h3"})
    r = c.get("/api/saved-passwords").json()
    assert r["protection"] == "keyfile" and r["protection_detail"] == f"key file {key}"
    assert [(s["name"], s["password"], s["ssh"]) for s in r["servers"]] == [
        ("A session", "session", None), ("B saved", "encrypted", None), ("C none", "none", None)]
    assert r["counts"] == {"encrypted": 1, "plaintext": 0, "session": 1, "env": 0}
    assert "pw" not in json.dumps(r["servers"])


def test_saved_passwords_page_server_mode(tmp_path, monkeypatch):
    """Server mode: each user's own servers and their passwords for shared servers, under their login."""
    from fbadmin.api import deps

    from .test_security import ADMIN_PW, login

    with _client(tmp_path, monkeypatch, SERVER_MODE="1", ADMIN_EMAIL="admin@example.org",
                 ADMIN_PASSWORD=ADMIN_PW) as c:
        login(c, "admin@example.org", ADMIN_PW)
        c.post("/api/servers", json={"name": "own", "host": "h1", "password": "pw-a"})
        c.post("/api/servers", json={"name": "shared", "host": "h2", "shared": True, "password": "pw-b"})
        r = c.get("/api/saved-passwords").json()
        assert r["protection"] == "master" and r["server_mode"] is True
        assert [(s["name"], s["shared"], s["password"]) for s in r["servers"]] == [
            ("own", False, "encrypted"), ("shared", True, "encrypted")]
        before = (tmp_path / "users" / "1" / "servers.json").read_text()
        assert c.post("/api/saved-passwords/rotate", json={"password": ADMIN_PW}).json()["rotated"] == 2
        after = (tmp_path / "users" / "1" / "servers.json").read_text()
        assert after != before and "pw-a" not in after and "pw-b" not in after
        # next login unlocks with the re-wrapped key, and the passwords are still there
        c.post("/api/auth/logout")
        login(c, "admin@example.org", ADMIN_PW)
        assert [s["password"] for s in c.get("/api/saved-passwords").json()["servers"]] == ["encrypted"] * 2
        assert c.get("/api/auth/vault").json()["unlocked"] is True
    deps.reset_state()


def test_system_env_in_a_frozen_build(monkeypatch):
    """systemd-creds must not load the frozen app's bundled libraries (the OPENSSL_3.4.0 error)."""
    monkeypatch.setattr(keyprotect.sys, "frozen", True, raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", "/opt/fbadmin-server/_internal")
    monkeypatch.setenv("LD_LIBRARY_PATH_ORIG", "/usr/local/lib")
    assert keyprotect._system_env()["LD_LIBRARY_PATH"] == "/usr/local/lib"
    monkeypatch.delenv("LD_LIBRARY_PATH_ORIG")
    assert "LD_LIBRARY_PATH" not in keyprotect._system_env()
    monkeypatch.setattr(keyprotect.sys, "frozen", False)
    assert keyprotect._system_env()["LD_LIBRARY_PATH"] == "/opt/fbadmin-server/_internal"


def test_git_runs_without_the_frozen_libraries(monkeypatch, tmp_path):
    """git, like systemd-creds, must not inherit a frozen build's bundled libraries."""
    from fbadmin import sysenv
    from fbadmin.schemahistory import gitrepo
    monkeypatch.setattr(sysenv.sys, "frozen", True, raising=False)
    monkeypatch.setenv("LD_LIBRARY_PATH", "/opt/fbadmin/_internal")
    monkeypatch.delenv("LD_LIBRARY_PATH_ORIG", raising=False)
    seen = {}

    def fake_run(cmd, **kw):
        seen.update(kw["env"])
        return __import__("subprocess").CompletedProcess(cmd, 0, "git version 2.50.0\n", "")
    monkeypatch.setattr(gitrepo.subprocess, "run", fake_run)
    monkeypatch.setattr(gitrepo, "git_binary", lambda: "git")
    assert gitrepo.git_version() == "2.50.0"
    assert "LD_LIBRARY_PATH" not in seen
