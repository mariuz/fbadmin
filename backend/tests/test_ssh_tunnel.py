"""SSH tunnels (sshtunnel.py) against an in-process SSH server.

The SSH server below (paramiko) accepts a password or one public key and forwards
``direct-tcpip`` channels for the made-up host ``firebird.internal`` to the test Firebird
server. A registration with that host only works through the tunnel.
"""

from __future__ import annotations

import json
import select
import socket
import threading
import uuid

import pytest

paramiko = pytest.importorskip("paramiko")

from cryptography.hazmat.primitives import serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ed25519  # noqa: E402

from fbadmin import sshtunnel  # noqa: E402

from .conftest import DB_DIR, HOST, PASSWORD, PORT, USER, requires_server  # noqa: E402

INTERNAL = "firebird.internal"  # resolvable only by the SSH server


def _ed25519_pair(passphrase: bytes | None = None) -> tuple[str, str]:
    key = ed25519.Ed25519PrivateKey.generate()
    enc = serialization.BestAvailableEncryption(passphrase) if passphrase else serialization.NoEncryption()
    private = key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.OpenSSH, enc).decode()
    public = key.public_key().public_bytes(serialization.Encoding.OpenSSH, serialization.PublicFormat.OpenSSH).decode()
    return private, public


class _Server(paramiko.ServerInterface):
    def __init__(self, owner: SshServer):
        self.owner = owner

    def get_allowed_auths(self, username):
        return "password,publickey"

    def check_auth_password(self, username, password):
        ok = username == self.owner.user and password == self.owner.password
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def check_auth_publickey(self, username, key):
        ok = username == self.owner.user and self.owner.public_key is not None \
            and key.get_base64() == self.owner.public_key.split()[1]
        return paramiko.AUTH_SUCCESSFUL if ok else paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_direct_tcpip_request(self, chanid, origin, destination):
        self.owner.destinations.append(destination)
        if destination[0] != INTERNAL:
            return paramiko.OPEN_FAILED_CONNECT_FAILED
        self.owner.pending[chanid] = (HOST, PORT if destination[1] == 3050 else destination[1])
        return paramiko.OPEN_SUCCEEDED


class SshServer:
    """A minimal SSH server that only forwards ports (``ssh -L`` targets)."""

    def __init__(self, user: str = "tunnel", password: str = "s3cret", public_key: str | None = None):
        self.user, self.password, self.public_key = user, password, public_key
        self.host_key = paramiko.Ed25519Key.from_private_key(
            __import__("io").StringIO(_ed25519_pair()[0]))
        self.destinations: list = []
        self.pending: dict = {}
        self.transports: list = []
        self.sock = socket.socket()
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(16)
        self.port = self.sock.getsockname()[1]
        self.closed = False
        threading.Thread(target=self._serve, daemon=True).start()

    @property
    def fingerprint(self) -> str:
        return sshtunnel.fingerprint(self.host_key)

    def _serve(self) -> None:
        while not self.closed:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            t = paramiko.Transport(conn)
            t.add_server_key(self.host_key)
            self.transports.append(t)
            try:
                t.start_server(server=_Server(self))
            except Exception:  # noqa: BLE001 - a client that gave up
                continue
            threading.Thread(target=self._channels, args=(t,), daemon=True).start()

    def _channels(self, t) -> None:
        while t.is_active():
            chan = t.accept(1)
            if chan is None:
                continue
            target = self.pending.pop(chan.get_id(), None)
            if target is None:
                chan.close()
                continue
            threading.Thread(target=self._pump, args=(chan, target), daemon=True).start()

    @staticmethod
    def _pump(chan, target) -> None:
        try:
            sock = socket.create_connection(target, timeout=10)
        except OSError:
            chan.close()
            return
        try:
            while True:
                r, _, _ = select.select([sock, chan], [], [], 30)
                if sock in r:
                    data = sock.recv(65536)
                    if not data:
                        break
                    chan.sendall(data)
                if chan in r:
                    data = chan.recv(65536)
                    if not data:
                        break
                    sock.sendall(data)
        except OSError:
            pass
        finally:
            sock.close()
            chan.close()

    def close(self) -> None:
        self.closed = True
        self.sock.close()
        for t in self.transports:
            t.close()


@pytest.fixture
def ssh_server():
    srv = SshServer()
    yield srv
    srv.close()
    sshtunnel.tunnels.close_all()


# ---------------------------------------------------------------- units (no Firebird)
def test_secret_round_trip():
    assert sshtunnel.parse_secret(None) == {}
    assert sshtunnel.parse_secret("not json") == {}
    raw = sshtunnel.dump_secret({"password": "x", "key": "", "other": "y"})
    assert json.loads(raw) == {"password": "x"}
    assert sshtunnel.dump_secret({}) is None


def test_private_keys():
    private, _ = _ed25519_pair()
    assert sshtunnel.load_private_key(private).get_name() == "ssh-ed25519"
    locked, _ = _ed25519_pair(b"pass phrase")
    with pytest.raises(sshtunnel.SshTunnelError, match="passphrase"):
        sshtunnel.load_private_key(locked)
    assert sshtunnel.load_private_key(locked, "pass phrase").get_name() == "ssh-ed25519"
    with pytest.raises(sshtunnel.SshTunnelError, match="Not a supported private key"):
        sshtunnel.load_private_key("-----BEGIN NONSENSE-----\nabc\n-----END NONSENSE-----")


def test_open_client_checks(ssh_server):
    cfg = sshtunnel.SshConfig(host="127.0.0.1", port=ssh_server.port, user="tunnel")
    with pytest.raises(sshtunnel.SshTunnelError, match="Enter the SSH password"):
        sshtunnel.open_client(cfg, {})
    with pytest.raises(sshtunnel.SshTunnelError, match="authentication as tunnel"):
        sshtunnel.open_client(cfg, {"password": "wrong"})
    client, fp = sshtunnel.open_client(cfg, {"password": "s3cret"})
    client.close()
    assert fp == ssh_server.fingerprint
    pinned = cfg.model_copy(update={"host_key": "SHA256:somethingelse"})
    with pytest.raises(sshtunnel.HostKeyMismatch, match="host key of 127.0.0.1 changed"):
        sshtunnel.open_client(pinned, {"password": "s3cret"})
    gone = sshtunnel.SshConfig(host="127.0.0.1", port=1, user="tunnel")
    with pytest.raises(sshtunnel.SshTunnelError, match="Cannot reach the SSH server"):
        sshtunnel.open_client(gone, {"password": "x"})


def test_encrypted_store_protects_the_ssh_secret(tmp_path):
    import os

    from fbadmin.security.crypto import is_token
    from fbadmin.security.servers import EncryptedServerStore
    from fbadmin.store import ServerEntry

    st = EncryptedServerStore(tmp_path / "servers.json")
    srv = st.add(ServerEntry(name="s", ssh=sshtunnel.SshConfig(host="h", user="u"),
                             ssh_secret=sshtunnel.dump_secret({"password": "ssh-pw-secret"})))
    key = os.urandom(32)
    assert st.enable_encryption(key) == 1
    raw = json.loads((tmp_path / "servers.json").read_text())["servers"][0]
    assert is_token(raw["ssh_secret"]) and "ssh-pw-secret" not in raw["ssh_secret"]
    assert st.ssh_secret_for(srv.id) == {"password": "ssh-pw-secret"}
    st.lock()
    from fbadmin.security.errors import MasterPasswordRequired

    with pytest.raises(MasterPasswordRequired):
        st.ssh_secret_for(srv.id)
    st.unlock(key)
    st.disable_encryption()
    assert json.loads((tmp_path / "servers.json").read_text())["servers"][0]["ssh_secret"] == '{"password": "ssh-pw-secret"}'


def test_shared_server_ssh_secret_is_per_user(tmp_path):
    from fbadmin.security.servers import UserScopedStore
    from fbadmin.security.sessions import Principal, current_principal
    from fbadmin.store import ServerEntry

    st = UserScopedStore(tmp_path)
    for uid in (1, 2):  # unlocked vaults
        st.user_store(uid).key = bytes([uid]) * 32
    tok = current_principal.set(Principal(user_id=1, username="admin", role="admin"))
    try:
        srv = st.add(ServerEntry(name="shared", shared=True, ssh=sshtunnel.SshConfig(host="h", user="u"),
                                 ssh_secret=sshtunnel.dump_secret({"password": "admin-pw"})))
        assert st.ssh_secret_for(srv.id) == {"password": "admin-pw"}
        assert "admin-pw" not in (tmp_path / "shared_servers.json").read_text()
        st.pin_ssh_host_key(srv.id, "SHA256:abc")
    finally:
        current_principal.reset(tok)
    tok = current_principal.set(Principal(user_id=2, username="bob", role="user"))
    try:
        assert st.ssh_secret_for(srv.id) == {}  # bob has his own SSH account
        assert st.get(srv.id).ssh.host_key == "SHA256:abc"  # the pinned host key is shared
        st.update(srv.id, {"ssh_secret": sshtunnel.dump_secret({"password": "bob-pw"})})  # no admin needed
        assert st.ssh_secret_for(srv.id) == {"password": "bob-pw"}
    finally:
        current_principal.reset(tok)


# ---------------------------------------------------------------- through Firebird
def _register(client, ssh_server, **ssh):
    body = {"name": "via ssh", "host": INTERNAL, "port": 3050, "user": USER, "password": PASSWORD,
            "ssh": {"host": "127.0.0.1", "port": ssh_server.port, "user": "tunnel", "auth": "password", **ssh},
            "ssh_secret": {"password": "s3cret"}}
    r = client.post("/api/servers", json=body)
    assert r.status_code == 201, r.text
    return r.json()


@requires_server
def test_query_through_the_tunnel(client, ssh_server):
    srv = _register(client, ssh_server)
    assert srv["has_ssh_secret"] and "ssh_secret" not in srv and srv["ssh"]["host_key"] == ""

    # the dialog's test: host key and whether the SSH host reaches Firebird
    r = client.post("/api/servers/ssh-test", json={"host": INTERNAL, "port": 3050, "ssh": srv["ssh"],
                                                   "server_id": srv["id"]}).json()
    assert r == {"host_key": ssh_server.fingerprint, "firebird_reachable": True, "error": None}
    r = client.post("/api/servers/ssh-test", json={"host": "elsewhere", "port": 3050, "ssh": srv["ssh"],
                                                   "server_id": srv["id"]}).json()
    assert not r["firebird_reachable"] and "cannot reach elsewhere:3050" in r["error"]

    info = client.get(f"/api/servers/{srv['id']}/info")
    assert info.status_code == 200, info.text
    assert info.json()["server_version"]
    # first connection pins the host key
    srv = client.get(f"/api/servers/{srv['id']}").json()
    assert srv["ssh"]["host_key"] == ssh_server.fingerprint

    path = f"{DB_DIR}/fbadmin_ssh_{uuid.uuid4().hex[:8]}.fdb"
    r = client.post(f"/api/servers/{srv['id']}/databases/create", json={"name": "t", "path": path})
    assert r.status_code == 201, r.text
    dbid = r.json()["id"]
    try:
        r = client.post(f"/api/servers/{srv['id']}/databases/{dbid}/execute",
                        json={"sql": "select rdb$get_context('SYSTEM', 'CLIENT_ADDRESS') from rdb$database"})
        assert r.status_code == 200 and r.json()["error"] is None, r.text
        assert {d[0] for d in ssh_server.destinations} == {INTERNAL, "elsewhere"}
    finally:
        client.post(f"/api/servers/{srv['id']}/databases/{dbid}/drop")


@requires_server
def test_wrong_credentials_and_changed_host_key(client, ssh_server):
    srv = _register(client, ssh_server, host_key="SHA256:notthisone")
    r = client.get(f"/api/servers/{srv['id']}/info")
    assert r.status_code == 502 and r.json()["code"] == "ssh_error"
    assert "host key of 127.0.0.1 changed" in r.json()["detail"]

    # clearing the stored host key pins the new one
    r = client.put(f"/api/servers/{srv['id']}", json={"ssh": {**srv["ssh"], "host_key": ""}})
    assert r.status_code == 200, r.text
    r = client.put(f"/api/servers/{srv['id']}", json={"ssh_secret": {"password": "wrong"}})
    r = client.get(f"/api/servers/{srv['id']}/info")
    assert r.status_code == 502 and "authentication as tunnel" in r.json()["detail"]

    r = client.put(f"/api/servers/{srv['id']}", json={"ssh_secret": {"password": "s3cret"}})
    assert client.get(f"/api/servers/{srv['id']}/info").status_code == 200
    assert client.get(f"/api/servers/{srv['id']}").json()["ssh"]["host_key"] == ssh_server.fingerprint


@requires_server
def test_private_key_authentication(client, ssh_server):
    private, public = _ed25519_pair(b"pp")
    ssh_server.public_key = public
    r = client.post("/api/servers", json={
        "name": "key", "host": INTERNAL, "port": 3050, "user": USER, "password": PASSWORD,
        "ssh": {"host": "127.0.0.1", "port": ssh_server.port, "user": "tunnel", "auth": "key"},
        "ssh_secret": {"key": private, "passphrase": "pp"}})
    assert r.status_code == 201, r.text
    sid = r.json()["id"]
    assert client.get(f"/api/servers/{sid}/info").status_code == 200
    # the stored file keeps the key (desktop mode, no vault); the API never returns it
    assert "BEGIN OPENSSH PRIVATE KEY" not in json.dumps(client.get(f"/api/servers/{sid}").json())
    # removing the tunnel drops the secret
    r = client.put(f"/api/servers/{sid}", json={"ssh": None, "host": HOST, "port": PORT})
    assert r.status_code == 200 and r.json()["ssh"] is None and not r.json()["has_ssh_secret"]
    assert client.get(f"/api/servers/{sid}/info").status_code == 200
