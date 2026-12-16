"""Import connections from other Firebird tools (milestone 2.8): FlameRobin and DBeaver.

* **FlameRobin** ``fr_databases.conf`` (XML: ``root/server(name, host, port)/database(name, path, charset,
  username, password, role, authentication)``). The password is plain text in authentication mode ``pwd``
  (or with no mode in old files); ``encpwd`` (encrypted with FlameRobin's master password), ``askpwd``,
  ``trusted`` and ``vault`` (system secret store) give no password.
* **DBeaver** ``data-sources.json`` (Firebird connections: the Jaybird driver or a ``jdbc:firebirdsql:`` /
  ``jdbc:firebird:`` URL) and, for passwords, ``credentials-config.json``. DBeaver encrypts the latter with a
  fixed key built into DBeaver, so it is readable by anyone who has the file; fbadmin reads it only when
  the user asks for passwords.

Parsing never connects anywhere. Databases are grouped into one server per host, port and user.
"""

from __future__ import annotations

import base64
import json
import os
import re
import sys
import xml.etree.ElementTree as ET  # noqa: S405 - the user's own file; no entity expansion in ElementTree
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

FORMATS = ("flamerobin", "dbeaver")
MAX_FILE = 5 * 1024 * 1024
# DBeaver's built-in key for credentials-config.json (AES-128-CBC, the IV is the first 16 bytes)
_DBEAVER_KEY = bytes.fromhex("babb4a9f774ab853c96c2d653dfe544a")


class ImportFormatError(ValueError):
    pass


@dataclass
class Candidate:
    """One database connection found in another tool's settings."""

    name: str
    host: str
    port: int
    path: str
    user: str = "SYSDBA"
    password: str | None = None
    role: str | None = None
    charset: str = "UTF8"
    group: str = ""
    source: str = ""
    note: str = ""  # why there is no password, etc.
    secret_store: str | None = None  # FlameRobin "vault" mode: the service name of its system keychain entry


@dataclass
class ServerPlan:
    name: str
    host: str
    port: int
    user: str
    role: str | None
    charset: str
    group: str
    password: str | None
    databases: list[dict[str, str]] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)


# ---------------------------------------------------------------- FlameRobin
def parse_flamerobin(text: str) -> list[Candidate]:
    if "<!ENTITY" in text or "<!DOCTYPE" in text:
        raise ImportFormatError("The file has a DOCTYPE: not a FlameRobin fr_databases.conf")
    try:
        root = ET.fromstring(text)  # noqa: S314 - see the import
    except ET.ParseError as exc:
        raise ImportFormatError(f"Not a FlameRobin fr_databases.conf (XML): {exc}") from None
    if root.tag != "root":
        raise ImportFormatError("Not a FlameRobin fr_databases.conf: the root element is not <root>")
    out: list[Candidate] = []
    for srv in root.findall("server"):
        sname = (srv.findtext("name") or "").strip()
        raw_host = (srv.findtext("host") or "").strip()
        host = raw_host or "localhost"
        port_s = (srv.findtext("port") or "").strip()
        port = int(port_s) if port_s.isdigit() else 3050
        for db in srv.findall("database"):
            mode = (db.findtext("authentication") or "").strip()
            encrypted = (db.findtext("encrypted") or "").strip() == "1"
            raw_pw = db.findtext("password") or ""
            pw, note, secret = None, "", None
            if mode == "encpwd" or (not mode and encrypted):
                note = "password encrypted with FlameRobin's master password"
            elif mode == "askpwd":
                note = "FlameRobin asks for the password"
            elif mode == "trusted":
                note = "trusted (operating system) authentication"
            elif mode == "vault":
                note = "password in the system secret store"
                secret = _flamerobin_secret_name(raw_host, port_s, (db.findtext("path") or "").strip(),
                                                 (db.findtext("username") or "").strip())
            elif raw_pw:
                pw = raw_pw
            path = (db.findtext("path") or "").strip()
            if not path:
                continue
            out.append(Candidate(
                name=(db.findtext("name") or "").strip() or _stem(path), host=host, port=port, path=path,
                user=(db.findtext("username") or "").strip() or "SYSDBA", password=pw,
                role=(db.findtext("role") or "").strip() or None,
                charset=(db.findtext("charset") or "").strip() or "UTF8",
                group=sname, source="FlameRobin", note=note, secret_store=secret))
    return out


def _flamerobin_secret_name(host: str, port: str, path: str, user: str) -> str:
    """The name FlameRobin saves a password under in the system secret store (SecretStore.cpp):
    ``org.flamerobin.FlameRobin:<connection string>:<user>``, the connection string being
    ``host/port:path`` (``host:path`` without a port, the bare path without a host)."""
    server = f"{host}/{port}" if host and port else host
    conn = f"{server}:{path}" if server else path
    return f"org.flamerobin.FlameRobin:{conn}:{user}"


def fill_from_secret_store(cands: list[Candidate]) -> int:
    """Read the passwords FlameRobin keeps in the system keychain (Windows Credential Manager, macOS Keychain,
    Secret Service) for candidates in its "vault" mode. Desktop mode only, as this computer's user. Returns how
    many were found."""
    from .security.keyprotect import _keyring

    wanted = [c for c in cands if c.secret_store and not c.password]
    if not wanted:
        return 0
    kr = _keyring()
    found = 0
    for c in wanted:
        pw = None
        if kr is not None:
            try:
                pw = kr.get_password(c.secret_store, c.user)
            except Exception:  # noqa: BLE001 - a locked keychain, access denied
                pw = None
        if pw is None:
            pw = _secret_service_by_service(c.secret_store)
        if pw:
            c.password, c.note = pw, "password from the system secret store"
            found += 1
        else:
            c.note = ("password in the system secret store, which is not available here" if kr is None
                      else "password not found in the system secret store")
    return found


def _secret_service_by_service(service: str) -> str | None:
    """Linux: wxWidgets and keyring may name the user attribute differently; search by the service alone."""
    if sys.platform != "linux":
        return None
    try:
        import secretstorage  # type: ignore[import-not-found]

        conn = secretstorage.dbus_init()
        for item in secretstorage.search_items(conn, {"service": service}):
            if item.is_locked():
                item.unlock()
            return item.get_secret().decode("utf-8")
    except Exception:  # noqa: BLE001 - no session bus, locked, not installed
        return None
    return None


# ---------------------------------------------------------------- DBeaver
_JDBC = re.compile(r"^jdbc:(?:firebirdsql|firebird)(?::(?:java|native|local|embedded|oo|pure_java))?:(.*)$", re.I)


def parse_jdbc_url(url: str) -> tuple[str, int, str] | None:
    """Host, port and database path of a Jaybird URL; None for embedded/local ones."""
    m = _JDBC.match(url.strip())
    if not m or re.match(r"^jdbc:[^:]+:(?:embedded|local):", url, re.I):
        return None
    rest = m.group(1).split("?", 1)[0]
    if rest.startswith("//"):  # //host[:port]/path
        hostport, _, path = rest[2:].partition("/")
        if hostport.startswith("["):  # [ipv6]:port
            host, _, after = hostport[1:].partition("]")
            port = after[1:] if after.startswith(":") else ""
        else:
            host, _, port = hostport.partition(":")
        return host or "localhost", int(port) if port.isdigit() else 3050, path
    # host[/port]:path (the Firebird connection string)
    m2 = re.match(r"^([^:/]+)(?:/(\d+))?:(.+)$", rest)
    if m2 and not re.match(r"^[A-Za-z]$", m2.group(1)):  # not a Windows drive letter
        return m2.group(1), int(m2.group(2) or 3050), m2.group(3)
    return None


def decrypt_dbeaver_credentials(raw: bytes) -> dict[str, Any]:
    """The contents of DBeaver's ``credentials-config.json``."""
    from cryptography.hazmat.primitives import padding
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    if len(raw) < 32 or len(raw) % 16:
        raise ImportFormatError("Not a DBeaver credentials-config.json (unexpected size)")
    dec = Cipher(algorithms.AES(_DBEAVER_KEY), modes.CBC(raw[:16])).decryptor()
    data = dec.update(raw[16:]) + dec.finalize()
    try:
        unpad = padding.PKCS7(128).unpadder()
        data = unpad.update(data) + unpad.finalize()
        return json.loads(data.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        raise ImportFormatError("Cannot read DBeaver's credentials-config.json (another DBeaver version, or a "
                                "secure storage password is set)") from None


def _is_firebird(conn: dict) -> bool:
    cfg = conn.get("configuration") or {}
    ident = " ".join(str(conn.get(k) or "") for k in ("provider", "driver")).lower()
    return "jaybird" in ident or "firebird" in ident or bool(_JDBC.match(str(cfg.get("url") or "")))


def parse_dbeaver(text: str, credentials: dict[str, Any] | None = None) -> list[Candidate]:
    try:
        doc = json.loads(text)
    except ValueError as exc:
        raise ImportFormatError(f"Not a DBeaver data-sources.json: {exc}") from None
    if not isinstance(doc, dict) or not isinstance(doc.get("connections"), dict):
        raise ImportFormatError("Not a DBeaver data-sources.json: no \"connections\"")
    out: list[Candidate] = []
    for cid, conn in doc["connections"].items():
        if not isinstance(conn, dict) or not _is_firebird(conn):
            continue
        cfg = conn.get("configuration") or {}
        host, port, path = cfg.get("host"), cfg.get("port"), cfg.get("database")
        if not path and cfg.get("url"):
            parsed = parse_jdbc_url(str(cfg["url"]))
            if parsed is None:
                continue  # embedded / local file: not a server connection
            host, port, path = parsed
        if not path:
            continue
        port_s = str(port or "").strip()
        cred = ((credentials or {}).get(cid) or {}).get("#connection") or {}
        user = cred.get("user") or cfg.get("user") or "SYSDBA"
        pw = cred.get("password") or cfg.get("password") or None
        note = ""
        if not pw and conn.get("save-password"):
            note = "password in credentials-config.json (add that file to import it)" if credentials is None \
                else "no password stored for this connection"
        props = cfg.get("properties") or {}
        out.append(Candidate(
            name=str(conn.get("name") or _stem(str(path))), host=str(host or "localhost"),
            port=int(port_s) if port_s.isdigit() else 3050, path=str(path), user=str(user), password=pw,
            role=props.get("roleName") or props.get("role") or None,
            charset=props.get("encoding") or props.get("charSet") or "UTF8",
            group=str(conn.get("folder") or ""), source="DBeaver", note=note))
    return out


# ---------------------------------------------------------------- common
def _stem(path: str) -> str:
    p = path.replace("\\", "/").rstrip("/").split("/")[-1].split(":")[-1]
    return re.sub(r"\.(fdb|gdb|ib)$", "", p, flags=re.I) or path


def detect(text: str) -> str:
    s = text.lstrip()
    if s.startswith("<"):
        return "flamerobin"
    if s.startswith("{"):
        return "dbeaver"
    raise ImportFormatError("Unknown file: expected FlameRobin's fr_databases.conf or DBeaver's data-sources.json")


def parse(fmt: str, text: str, credentials: bytes | None = None) -> list[Candidate]:
    if len(text) > MAX_FILE:
        raise ImportFormatError("The file is too large")
    fmt = detect(text) if fmt in ("", "auto") else fmt
    if fmt == "flamerobin":
        return parse_flamerobin(text)
    if fmt == "dbeaver":
        return parse_dbeaver(text, decrypt_dbeaver_credentials(credentials) if credentials else None)
    raise ImportFormatError(f"Unknown format {fmt!r}")


def _canon(host: str) -> str:
    h = host.strip().lower()
    return "localhost" if h in ("127.0.0.1", "::1", "localhost") else h


def plan(cands: list[Candidate], *, include_passwords: bool) -> list[ServerPlan]:
    """One server per host, port and user; the databases under it, without duplicate paths."""
    servers: dict[tuple[str, int, str], ServerPlan] = {}
    for c in cands:
        key = (_canon(c.host), c.port, c.user.upper())
        sp = servers.get(key)
        if sp is None:
            name = c.group or (c.host if c.port == 3050 else f"{c.host}:{c.port}")
            sp = servers[key] = ServerPlan(name=name, host=c.host, port=c.port, user=c.user, role=c.role,
                                           charset=c.charset, group="Imported", password=None)
        if include_passwords and c.password and not sp.password:
            sp.password = c.password
        if any(d["path"] == c.path for d in sp.databases):
            continue
        sp.databases.append({"name": c.name, "path": c.path})
        if c.note:
            sp.notes.append(f"{c.name}: {c.note}")
    used: set[str] = set()
    for sp in servers.values():  # unique server names
        name, n = sp.name, 1
        if name in used:
            name = f"{sp.name} ({sp.user})"
        while name in used:
            n += 1
            name = f"{sp.name} ({sp.user}) {n}"
        used.add(name)
        sp.name = name
    return list(servers.values())


def plan_json(plans: list[ServerPlan]) -> list[dict[str, Any]]:
    out = []
    for p in plans:
        d = asdict(p)
        d["has_password"] = bool(d.pop("password"))
        out.append(d)
    return out


# ---------------------------------------------------------------- files on this computer (desktop mode)
def local_files(home: Path | None = None, env: dict[str, str] | None = None) -> list[dict[str, str]]:
    """The settings files of FlameRobin and DBeaver that exist for this user."""
    home = home or Path.home()
    env = os.environ if env is None else env
    appdata = Path(env["APPDATA"]) if env.get("APPDATA") else home / "AppData" / "Roaming"
    local = Path(env["LOCALAPPDATA"]) if env.get("LOCALAPPDATA") else home / "AppData" / "Local"
    xdg = Path(env["XDG_DATA_HOME"]) if env.get("XDG_DATA_HOME") else home / ".local" / "share"
    fr = [home / ".flamerobin" / "fr_databases.conf", xdg / "flamerobin" / "fr_databases.conf",
          home / "Library" / "Application Support" / "flamerobin" / "fr_databases.conf",
          appdata / "flamerobin" / "fr_databases.conf", local / "flamerobin" / "fr_databases.conf",
          appdata / "FlameRobin" / "fr_databases.conf", local / "FlameRobin" / "fr_databases.conf"]
    dbeaver_roots = [xdg / "DBeaverData", home / "Library" / "DBeaverData", appdata / "DBeaverData",
                     home / ".dbeaver4", home / ".dbeaver"]
    found: list[dict[str, str]] = []
    seen: set[str] = set()
    for p in fr:
        if p.is_file() and str(p.resolve()) not in seen:
            seen.add(str(p.resolve()))
            found.append({"format": "flamerobin", "path": str(p)})
    for root in dbeaver_roots:
        if not root.is_dir():
            continue
        for ds in sorted(root.glob("workspace*/*/.dbeaver/data-sources*.json")) + sorted(root.glob("*/.dbeaver/data-sources*.json")):
            if str(ds.resolve()) in seen:
                continue
            seen.add(str(ds.resolve()))
            item = {"format": "dbeaver", "path": str(ds)}
            cred = ds.parent / "credentials-config.json"
            if cred.is_file():
                item["credentials"] = str(cred)
            found.append(item)
    return found


def platform_hint() -> str:
    return {"win32": "windows", "darwin": "macos"}.get(sys.platform, "linux")


def b64decode(value: str | None) -> bytes | None:
    if not value:
        return None
    try:
        return base64.b64decode(value, validate=True)
    except ValueError:
        raise ImportFormatError("credentials: not base64") from None
