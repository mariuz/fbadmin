"""SSH tunnels to Firebird servers (milestone 2.8).

A server whose Firebird port is only reachable from its own host (or from a bastion) is
registered with an ``ssh`` block. fbadmin opens one SSH connection per server and
credentials, listens on a random port of ``127.0.0.1`` and forwards each connection made
to it to ``host:port`` of the server entry, as seen from the SSH host (like ``ssh -L``).
Both drivers, the services API and the command-line tools connect to that local port.

* Authentication: a password, a private key (pasted OpenSSH or PEM text, with an optional
  passphrase) or the SSH agent of the fbadmin process (desktop mode only: in server mode the
  agent would hand the service account's keys to every fbadmin user).
* Host key: the SHA256 fingerprint is pinned in the entry. The first connection pins it
  (trust on first use) unless one was entered; afterwards a different key is refused.
* Secrets (password, key, passphrase) are stored like the Firebird password: encrypted in the
  vault when there is one, and per fbadmin user for shared servers (see ``security/servers.py``).

The Firebird event monitor needs a second, server-initiated port and does not work through a
tunnel.
"""

from __future__ import annotations

import base64
import hashlib
import io
import json
import logging
import select
import socket
import threading
import time
from collections.abc import Callable
from typing import Literal

from pydantic import BaseModel, Field

log = logging.getLogger(__name__)

AUTH_METHODS = ("password", "key", "agent")


class SshConfig(BaseModel):
    """The non-secret part of a server's SSH tunnel."""

    enabled: bool = True
    host: str
    port: int = Field(default=22, ge=1, le=65535)
    user: str
    auth: Literal["password", "key", "agent"] = "password"
    # "SHA256:<base64>" as printed by ssh-keygen -l; empty: pinned at the first connection
    host_key: str = ""


class SshTunnelError(Exception):
    """The tunnel could not be opened (unreachable SSH host, refused credentials, changed host key...)."""


class HostKeyMismatch(SshTunnelError):
    pass


def parse_secret(value: str | None) -> dict:
    """The secret JSON of an entry (``{"password", "key", "passphrase"}``); {} when unset."""
    if not value:
        return {}
    try:
        data = json.loads(value)
    except ValueError:
        return {}
    return {k: v for k, v in data.items() if k in ("password", "key", "passphrase") and v} if isinstance(data, dict) else {}


def dump_secret(secret: dict) -> str | None:
    clean = {k: v for k, v in secret.items() if k in ("password", "key", "passphrase") and v}
    return json.dumps(clean, sort_keys=True) if clean else None


def fingerprint(key) -> str:
    """OpenSSH-style SHA256 fingerprint of a paramiko public key."""
    digest = hashlib.sha256(key.asbytes()).digest()
    return "SHA256:" + base64.b64encode(digest).decode().rstrip("=")


def load_private_key(text: str, passphrase: str | None = None):
    """A paramiko key from pasted OpenSSH or PEM text (Ed25519, ECDSA or RSA)."""
    import paramiko

    text = text.strip() + "\n"
    for cls in (paramiko.Ed25519Key, paramiko.ECDSAKey, paramiko.RSAKey):
        try:
            return cls.from_private_key(io.StringIO(text), password=passphrase or None)
        except paramiko.PasswordRequiredException:
            raise SshTunnelError("The private key is encrypted: enter its passphrase") from None
        except (paramiko.SSHException, ValueError, TypeError):
            continue
    raise SshTunnelError("Not a supported private key (Ed25519, ECDSA or RSA in OpenSSH or PEM format)")


def _app_state():
    """The web app's state if it exists (None in the command-line tools: never create it here)."""
    from .api import deps

    return deps._state


def _server_mode() -> bool:
    st = _app_state()
    return bool(st is not None and getattr(st, "security", None) is not None and st.security.server_mode)


class _PinPolicy:
    """paramiko host key policy: accept only the pinned fingerprint (or any, to pin it)."""

    def __init__(self, expected: str, host: str):
        self.expected = expected
        self.host = host
        self.seen: str | None = None

    def missing_host_key(self, client, hostname, key):  # noqa: ANN001 - paramiko interface
        fp = fingerprint(key)
        self.seen = fp
        if self.expected and fp != self.expected:
            raise HostKeyMismatch(
                f"The SSH host key of {self.host} changed: expected {self.expected}, got {fp}. "
                "If the server was reinstalled, clear the stored host key in the server's settings.")


def open_client(cfg: SshConfig, secret: dict, *, timeout: float = 15.0):
    """An authenticated paramiko SSHClient and the host key fingerprint it saw."""
    import paramiko

    client = paramiko.SSHClient()
    policy = _PinPolicy(cfg.host_key, cfg.host)
    client.set_missing_host_key_policy(policy)
    kw: dict = dict(hostname=cfg.host, port=cfg.port, username=cfg.user, timeout=timeout,
                    banner_timeout=timeout, auth_timeout=timeout, allow_agent=False, look_for_keys=False)
    if cfg.auth == "password":
        if not secret.get("password"):
            raise SshTunnelError("Enter the SSH password")
        kw["password"] = secret["password"]
    elif cfg.auth == "key":
        if not secret.get("key"):
            raise SshTunnelError("Paste the SSH private key")
        kw["pkey"] = load_private_key(secret["key"], secret.get("passphrase"))
    else:
        if _server_mode():
            raise SshTunnelError("SSH agent authentication is only available in desktop mode; use a key or a password")
        kw["allow_agent"] = True
    try:
        client.connect(**kw)
    except SshTunnelError:
        client.close()
        raise
    except paramiko.AuthenticationException:
        client.close()
        raise SshTunnelError(f"SSH authentication as {cfg.user} on {cfg.host} failed") from None
    except (OSError, paramiko.SSHException) as exc:
        client.close()
        raise SshTunnelError(f"Cannot reach the SSH server {cfg.host}:{cfg.port}: {exc}") from None
    return client, policy.seen or fingerprint(client.get_transport().get_remote_server_key())


class Tunnel:
    """A local port forwarded through one SSH connection to ``target_host:target_port``."""

    def __init__(self, cfg: SshConfig, secret: dict, target_host: str, target_port: int):
        self.cfg = cfg
        self.target = (target_host, target_port)
        self.client, self.host_key = open_client(cfg, secret)
        self.transport = self.client.get_transport()
        self.transport.set_keepalive(30)
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(32)
        self.port = self.sock.getsockname()[1]
        self.closed = False
        self.last_used = time.time()
        self.active = 0  # forwarded connections open now
        threading.Thread(target=self._accept, name=f"ssh-tunnel-{self.port}", daemon=True).start()

    @property
    def alive(self) -> bool:
        return not self.closed and self.transport is not None and self.transport.is_active()

    def _accept(self) -> None:
        while not self.closed:
            try:
                conn, peer = self.sock.accept()
            except OSError:
                break
            self.last_used = time.time()
            try:
                chan = self.transport.open_channel("direct-tcpip", self.target, peer, timeout=15)
            except Exception as exc:  # noqa: BLE001 - the Firebird client sees a closed socket
                log.warning("SSH tunnel to %s:%s: cannot open a channel: %s", *self.target, exc)
                conn.close()
                continue
            self.active += 1
            threading.Thread(target=self._pump, args=(conn, chan), daemon=True).start()

    def _pump(self, conn: socket.socket, chan) -> None:  # noqa: ANN001 - paramiko Channel
        try:
            while True:
                ready, _, _ = select.select([conn, chan], [], [], 60)
                if conn in ready:
                    data = conn.recv(65536)
                    if not data:
                        break
                    chan.sendall(data)
                if chan in ready:
                    data = chan.recv(65536)
                    if not data:
                        break
                    conn.sendall(data)
                self.last_used = time.time()
        except OSError:
            pass
        finally:
            self.active -= 1
            self.last_used = time.time()
            for c in (chan, conn):
                try:
                    c.close()
                except Exception:  # noqa: BLE001
                    pass

    def close(self) -> None:
        self.closed = True
        try:
            self.sock.close()
        except OSError:
            pass
        self.client.close()


class TunnelManager:
    """One tunnel per server and credentials, reopened when the SSH connection dropped."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._tunnels: dict[str, tuple[str, Tunnel]] = {}

    @staticmethod
    def _key(server_id: str, secret: dict) -> str:
        # shared servers: each fbadmin user has their own SSH credentials, hence their own tunnel
        return server_id + ":" + hashlib.sha256(json.dumps(secret, sort_keys=True).encode()).hexdigest()[:16]

    def endpoint(self, server_id: str, cfg: SshConfig, secret: dict, target_host: str, target_port: int,
                 on_host_key: Callable[[str], None] | None = None) -> tuple[str, int]:
        key = self._key(server_id, secret)
        sig = json.dumps([cfg.model_dump(), target_host, target_port], sort_keys=True)
        with self._lock:
            cur = self._tunnels.get(key)
            if cur and cur[0] == sig and cur[1].alive:
                return "127.0.0.1", cur[1].port
            if cur:
                cur[1].close()
                self._tunnels.pop(key, None)
            tunnel = Tunnel(cfg, secret, target_host, target_port)
            self._tunnels[key] = (sig, tunnel)
        if not cfg.host_key and on_host_key is not None:
            try:
                on_host_key(tunnel.host_key)
            except Exception as exc:  # noqa: BLE001 - pinning is best effort; the tunnel works
                log.warning("Could not store the SSH host key of %s: %s", cfg.host, exc)
        return "127.0.0.1", tunnel.port

    def close(self, server_id: str) -> None:
        with self._lock:
            for key in [k for k in self._tunnels if k.split(":", 1)[0] == server_id]:
                self._tunnels.pop(key)[1].close()

    def close_all(self) -> None:
        with self._lock:
            for _, t in self._tunnels.values():
                t.close()
            self._tunnels.clear()

    def reap_idle(self, max_idle: float) -> int:
        """Close dead tunnels and those without connections for ``max_idle`` seconds."""
        now = time.time()
        with self._lock:
            idle = [k for k, (_, t) in self._tunnels.items()
                    if not t.alive or (t.active <= 0 and now - t.last_used > max_idle)]
            for k in idle:
                self._tunnels.pop(k)[1].close()
        return len(idle)


tunnels = TunnelManager()


def _secret_for(srv) -> dict:  # noqa: ANN001 - ServerEntry
    """The SSH secret of ``srv`` from the app's store (vault, per-user secrets of shared servers)."""
    st = _app_state()
    store = st.store if st is not None else None
    if store is not None and hasattr(store, "ssh_secret_for"):
        try:
            return store.ssh_secret_for(srv.id)
        except KeyError:
            pass
    return parse_secret(srv.ssh_secret)


def _pin(srv) -> Callable[[str], None]:  # noqa: ANN001
    def pin(fp: str) -> None:
        st = _app_state()
        if st is not None:
            st.store.pin_ssh_host_key(srv.id, fp)
    return pin


def endpoint(srv) -> tuple[str, int]:  # noqa: ANN001 - ServerEntry
    """Host and port the Firebird clients connect to: the server itself, or the local end of its tunnel."""
    ssh = getattr(srv, "ssh", None)
    if ssh is None or not ssh.enabled:
        return srv.host, srv.port
    return tunnels.endpoint(srv.id, ssh, _secret_for(srv), srv.host, srv.port, on_host_key=_pin(srv))


def test(cfg: SshConfig, secret: dict, target_host: str, target_port: int) -> dict:
    """Connect to the SSH host and open a channel to the Firebird port; for the server dialog."""
    client, fp = open_client(cfg, secret)
    try:
        try:
            chan = client.get_transport().open_channel("direct-tcpip", (target_host, target_port),
                                                       ("127.0.0.1", 0), timeout=15)
            chan.close()
            reachable, error = True, None
        except Exception as exc:  # noqa: BLE001
            reachable, error = False, f"The SSH host cannot reach {target_host}:{target_port}: {exc}"
        return {"host_key": fp, "firebird_reachable": reachable, "error": error}
    finally:
        client.close()
