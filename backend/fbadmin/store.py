"""Persistent registry of servers and databases (pgAdmin's "Servers" tree).

Stored as JSON in ``<data_dir>/servers.json`` with 0600 permissions.
Passwords are only written when the user ticks "save password".
"""

from __future__ import annotations

import json
import os
import threading
import uuid
from pathlib import Path

from pydantic import BaseModel, Field

from .sshtunnel import SshConfig, parse_secret


def _configured_password(server_id: str) -> str | None:
    """Password of a server from FBADMIN_SERVERS_FILE (read from its environment variable)."""
    from .preconfig import password_for

    return password_for(server_id)


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


class DatabaseEntry(BaseModel):
    id: str = Field(default_factory=_new_id)
    name: str
    path: str  # file path on the server or alias from databases.conf
    # environment tag (production guard, security/prodguard.py): production | staging | test | development
    tag: str | None = None
    # production only: DDL is refused outside approved change requests
    ddl_via_changes: bool = False


class ServerEntry(BaseModel):
    id: str = Field(default_factory=_new_id)
    name: str
    host: str = "localhost"
    port: int = 3050
    user: str = "SYSDBA"
    password: str | None = None
    save_password: bool = True
    role: str | None = None
    charset: str = "UTF8"
    wire_crypt: bool = True
    # --- security options (milestone 0.4)
    wire_compress: bool = False
    auth_plugin: str | None = None  # Srp256 | Srp | Legacy_Auth (None = driver default)
    read_only: bool = False  # block everything but SELECT on this server
    connect_on_start: bool = False  # desktop mode: connected when the UI starts (needs a saved password)
    shared: bool = False  # server mode: visible to every fbadmin user, managed by admins
    group: str = "Servers"
    # local database files opened by the embedded engine in this process (see embedded.py)
    embedded: bool = False
    # SSH tunnel to the Firebird port (sshtunnel.py); host/port above are as seen from the SSH host
    ssh: SshConfig | None = None
    # its password / private key / passphrase as JSON (an encrypted token in a vault)
    ssh_secret: str | None = None
    databases: list[DatabaseEntry] = Field(default_factory=list)

    def public(self) -> dict:
        data = self.model_dump(exclude={"password", "ssh_secret"})
        data["has_password"] = bool(self.password)
        data["has_ssh_secret"] = bool(self.ssh_secret)
        return data


class ServerStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.RLock()
        self._servers: dict[str, ServerEntry] = {}
        # Passwords typed at connect time but not saved to disk.
        self._session_passwords: dict[str, str] = {}
        self._load()

    def _load(self) -> None:
        if self.path.exists():
            raw = json.loads(self.path.read_text("utf-8") or "{}")
            for item in raw.get("servers", []):
                srv = ServerEntry(**item)
                self._servers[srv.id] = srv

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        out = []
        for srv in self._servers.values():
            data = srv.model_dump()
            if not srv.save_password:
                data["password"] = None
            out.append(data)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps({"servers": out}, indent=2), "utf-8")
        os.chmod(tmp, 0o600)
        tmp.replace(self.path)

    # --- servers -------------------------------------------------------
    def list(self) -> list[ServerEntry]:
        with self._lock:
            return list(self._servers.values())

    def get(self, server_id: str) -> ServerEntry:
        with self._lock:
            try:
                return self._servers[server_id]
            except KeyError:
                raise KeyError(f"Unknown server {server_id!r}") from None

    def _plain_password(self, srv: ServerEntry) -> str | None:
        """The entry's password as typed (EncryptedServerStore decrypts an ``fbenc:`` token)."""
        return srv.password

    def _unsaved_to_session(self, srv: ServerEntry, password: str | None) -> None:
        """A password that is not to be saved lives only for this session, never in the entry (issue #21): the entry
        would keep it usable after Disconnect, and report it as saved, until fbadmin restarts."""
        if not srv.save_password:
            if password:
                self._session_passwords[srv.id] = password
            srv.password = None

    def add(self, srv: ServerEntry) -> ServerEntry:
        with self._lock:
            self._unsaved_to_session(srv, srv.password)
            self._servers[srv.id] = srv
            self._save()
            return srv

    def update(self, server_id: str, changes: dict) -> ServerEntry:
        with self._lock:
            srv = self.get(server_id)
            data = srv.model_dump()
            old_ssh = srv.ssh
            for k, v in changes.items():
                if k == "password" and v in (None, ""):
                    continue  # keep existing password unless a new one is given
                if k in data and k not in ("id", "databases"):
                    data[k] = v
            new = ServerEntry(**data)
            # unchecking "Save password" keeps the password for this session only, until Disconnect
            self._unsaved_to_session(new, changes.get("password") or self._plain_password(srv))
            if new.ssh is None:
                new.ssh_secret = None
            elif old_ssh is not None and (new.ssh.host, new.ssh.port) != (old_ssh.host, old_ssh.port) \
                    and not (isinstance(changes.get("ssh"), dict) and changes["ssh"].get("host_key")):
                new.ssh.host_key = ""  # another SSH host: pin its key again
            self._servers[server_id] = new
            self._save()
            return new

    def remove(self, server_id: str) -> None:
        with self._lock:
            self._servers.pop(server_id, None)
            self._session_passwords.pop(server_id, None)
            self._save()

    def password_for(self, server_id: str) -> str | None:
        with self._lock:
            srv = self.get(server_id)
            if srv.embedded:  # the embedded engine does not authenticate
                from .embedded import EMBEDDED_PASSWORD

                return EMBEDDED_PASSWORD
            return srv.password or self._session_passwords.get(server_id) or _configured_password(server_id)

    def ssh_secret_for(self, server_id: str) -> dict:
        with self._lock:
            return parse_secret(self.get(server_id).ssh_secret)

    def pin_ssh_host_key(self, server_id: str, host_key: str) -> None:
        """Store the SSH host key seen at the first connection (trust on first use)."""
        with self._lock:
            srv = self._servers.get(server_id)
            if srv is not None and srv.ssh is not None and not srv.ssh.host_key:
                srv.ssh.host_key = host_key
                self._save()

    def remember_password(self, server_id: str, password: str) -> None:
        with self._lock:
            self._session_passwords[server_id] = password

    def forget_password(self, server_id: str) -> None:
        """Forget the password typed for this session (Disconnect); a saved password stays."""
        with self._lock:
            self._session_passwords.pop(server_id, None)

    # --- databases -----------------------------------------------------
    def add_database(self, server_id: str, db: DatabaseEntry) -> DatabaseEntry:
        with self._lock:
            srv = self.get(server_id)
            srv.databases.append(db)
            self._save()
            return db

    def get_database(self, server_id: str, db_id: str) -> DatabaseEntry:
        srv = self.get(server_id)
        for db in srv.databases:
            if db.id == db_id:
                return db
        raise KeyError(f"Unknown database {db_id!r}")

    def update_database(self, server_id: str, db_id: str, changes: dict) -> DatabaseEntry:
        with self._lock:
            db = self.get_database(server_id, db_id)
            for k in ("name", "path"):
                if changes.get(k):
                    setattr(db, k, changes[k])
            self._save()
            return db

    def set_database_tag(self, server_id: str, db_id: str, tag: str | None, ddl_via_changes: bool) -> DatabaseEntry:
        with self._lock:
            db = self.get_database(server_id, db_id)
            db.tag = tag
            db.ddl_via_changes = bool(ddl_via_changes and tag == "production")
            self._save()
            return db

    def remove_database(self, server_id: str, db_id: str) -> None:
        with self._lock:
            srv = self.get(server_id)
            srv.databases = [d for d in srv.databases if d.id != db_id]
            self._save()
