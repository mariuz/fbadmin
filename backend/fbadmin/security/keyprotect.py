"""Keep saved passwords encrypted when no master password is set: the vault's data key is protected by the system.

Without a master password, single-user mode (the desktop app, and the fbadmin Server service unless server mode is
on) used to keep saved Firebird and SSH passwords in plaintext in ``servers.json``. Now a random data key encrypts
them (AES-256-GCM, as with a master password), and the data key is stored in ``secret_key.json``, wrapped by one of
these *protectors*, the first that is available:

* ``keyfile``: a 256-bit key outside the data directory: ``FBADMIN_SECRET_KEY_FILE``, or the systemd credential
  ``fbadmin-secret-key`` (``LoadCredential=`` in the deb/rpm unit; the key lives in ``/etc/fbadmin/secret.key``,
  readable only by root). For Docker and Kubernetes, mount a secret and point ``FBADMIN_SECRET_KEY_FILE`` at it.
* ``dpapi`` (Windows): the Data Protection API, bound to the Windows account fbadmin runs as (the
  ``NT SERVICE\\fbadmin`` service account, or the desktop user). Another account, or a copy of the folder on
  another machine, cannot unwrap it.
* ``keyring`` (desktop app, when the ``keyring`` package is installed): the macOS Keychain, the Secret Service
  (GNOME Keyring, KWallet) on Linux, or the Windows Credential Manager - what FlameRobin calls its Secret Store.

When none is available the passwords stay in plaintext, as before, and the status says so. This protects against
copies of the data directory (backups, a stolen disk image, a support bundle) and other accounts on the machine. It
cannot protect against code running as fbadmin's own account, or an administrator who takes over that account: the
service must be able to read the passwords without a person present. A master password protects against those too,
at the cost of unlocking it after each start.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from .crypto import _b64d, _b64e, decrypt, encrypt

log = logging.getLogger("fbadmin.security")

CREDENTIAL_NAME = "fbadmin-secret-key"
_AAD = "fbadmin-machine-key"


class ProtectorUnavailable(RuntimeError):
    """The protector named in ``secret_key.json`` can't be used here (no key file, not Windows, no keyring)."""


class UnwrapFailed(RuntimeError):
    """The protector is there but can't unwrap the key: another account, machine or key file."""


def _truthy(name: str) -> bool:
    return os.environ.get(name, "").strip().lower() in ("1", "true", "yes", "on")


# ---------------------------------------------------------------- key file
def key_file_path() -> Path | None:
    p = os.environ.get("FBADMIN_SECRET_KEY_FILE", "").strip()
    if p:
        return Path(p)
    creds = os.environ.get("CREDENTIALS_DIRECTORY", "").strip()  # systemd LoadCredential=
    if creds and (Path(creds) / CREDENTIAL_NAME).is_file():
        return Path(creds) / CREDENTIAL_NAME
    return None


def _system_env() -> dict[str, str]:
    """The environment for a system program. A PyInstaller build points LD_LIBRARY_PATH at its bundled
    libraries (OpenSSL...), which a system program such as systemd-creds must not load: restore the
    original value that PyInstaller keeps in ``<name>_ORIG``, or drop the variable."""
    env = dict(os.environ)
    if getattr(sys, "frozen", False):
        for var in ("LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH"):
            orig = env.pop(f"{var}_ORIG", None)
            if orig is not None:
                env[var] = orig
            else:
                env.pop(var, None)
    return env


def _read_key_file(path: Path) -> bytes:
    """32 random bytes, stored raw, base64 or hex (``openssl rand -base64 32`` makes one). A ``.cred`` file is a
    key sealed by ``systemd-creds encrypt`` (the Linux packages): decrypted with ``systemd-creds``, as root."""
    if path.suffix == ".cred":
        try:
            out = subprocess.run(["systemd-creds", "decrypt", f"--name={CREDENTIAL_NAME}", str(path), "-"],
                                 capture_output=True, timeout=60, env=_system_env())
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise ProtectorUnavailable(f"Cannot run systemd-creds to decrypt {path}: {exc}") from None
        if out.returncode != 0:
            msg = out.stderr.decode(errors="replace").strip().splitlines()
            raise ProtectorUnavailable(f"systemd-creds could not decrypt {path} (run as root): "
                                       f"{msg[-1] if msg else out.returncode}")
        raw = out.stdout
    else:
        try:
            raw = path.read_bytes()
        except OSError as exc:
            raise ProtectorUnavailable(f"Cannot read the secret key file {path}: {exc.strerror or exc}") from None
    if len(raw) == 32:
        return raw
    text = raw.strip()
    for decode in (lambda t: bytes.fromhex(t.decode()), base64.b64decode, base64.urlsafe_b64decode):
        try:
            key = decode(text)
        except ValueError:
            continue
        if len(key) == 32:
            return key
    raise ProtectorUnavailable(f"The secret key file {path} must hold 32 random bytes (raw, base64 or hex); "
                               "create one with: openssl rand -base64 32")


def make_key_file(path: Path) -> None:
    """A new random key file, readable by its owner only (the Linux packages do the same at install)."""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(base64.b64encode(os.urandom(32)) + b"\n")


def _fingerprint(key: bytes) -> str:
    return hashlib.sha256(b"fbadmin key id\0" + key).hexdigest()[:16]


# ---------------------------------------------------------------- DPAPI (Windows)
def _dpapi(data: bytes, protect: bool, machine: bool = False) -> bytes:
    import ctypes
    from ctypes import wintypes

    class Blob(ctypes.Structure):
        _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

    def blob(b: bytes) -> tuple[Blob, Any]:
        buf = ctypes.create_string_buffer(b, len(b))
        return Blob(len(b), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char))), buf

    crypt32 = ctypes.WinDLL("crypt32", use_last_error=True)  # type: ignore[attr-defined]
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)  # type: ignore[attr-defined]
    data_in, _keep1 = blob(data)
    entropy, _keep2 = blob(_AAD.encode())
    out = Blob()
    flags = 0x1  # CRYPTPROTECT_UI_FORBIDDEN: a service has no desktop to show a prompt on
    if machine and protect:
        flags |= 0x4  # CRYPTPROTECT_LOCAL_MACHINE: any account on this machine, still not a copy elsewhere
    if protect:
        ok = crypt32.CryptProtectData(ctypes.byref(data_in), "fbadmin", ctypes.byref(entropy), None, None, flags,
                                      ctypes.byref(out))
    else:
        ok = crypt32.CryptUnprotectData(ctypes.byref(data_in), None, ctypes.byref(entropy), None, None, flags,
                                        ctypes.byref(out))
    if not ok:
        err = ctypes.get_last_error()
        raise (ctypes.WinError(err) if protect else UnwrapFailed(f"DPAPI could not unprotect the key ({err})"))
    try:
        return ctypes.string_at(out.pbData, out.cbData)
    finally:
        kernel32.LocalFree(out.pbData)


# ---------------------------------------------------------------- keyring (OS keychain)
def _keyring():
    """The ``keyring`` module when it has a real backend, else None. Only in the desktop app unless
    FBADMIN_KEYRING=1: a service has no login keychain, and the Secret Service can hang without a session bus."""
    if os.environ.get("FBADMIN_KEYRING", "").strip().lower() in ("0", "false", "no", "off"):
        return None
    if not (os.environ.get("FBADMIN_DESKTOP") == "1" or _truthy("FBADMIN_KEYRING")):
        return None
    try:
        import keyring  # type: ignore[import-not-found]
        from keyring.backends import fail  # type: ignore[import-not-found]
    except Exception:  # noqa: BLE001 - not installed, or a broken backend
        return None
    try:
        kr = keyring.get_keyring()
        if isinstance(kr, fail.Keyring) or getattr(kr, "priority", 0) <= 0:
            return None
    except Exception:  # noqa: BLE001
        return None
    return keyring


def _keyring_user(data_dir: Path) -> str:
    return "vault-" + hashlib.sha256(str(data_dir.resolve()).encode()).hexdigest()[:16]


# ---------------------------------------------------------------- choose, wrap, unwrap
def available(data_dir: Path) -> str | None:
    """The protector to use for a new key here, or None (passwords stay in plaintext)."""
    if os.environ.get("FBADMIN_SECRET_KEY_PROTECTION", "").strip().lower() in ("0", "off", "none", "no"):
        return None
    if key_file_path() is not None:
        return "keyfile"
    if sys.platform == "win32":
        return "dpapi"
    if _keyring() is not None:
        return "keyring"
    return None


def wrap(dek: bytes, kind: str, data_dir: Path) -> dict[str, Any]:
    """The ``secret_key.json`` record that keeps ``dek`` under protector ``kind``."""
    if kind == "keyfile":
        path = key_file_path()
        if path is None:
            raise ProtectorUnavailable("No secret key file")
        key = _read_key_file(path)
        return {"version": 1, "protector": "keyfile", "key_id": _fingerprint(key),
                "wrapped_key": encrypt(key, _b64e(dek), _AAD)}
    if kind == "dpapi":
        try:  # bound to the account fbadmin runs as
            return {"version": 1, "protector": "dpapi", "scope": "user", "blob": _b64e(_dpapi(dek, protect=True))}
        except OSError as exc:  # no user key (a profile that isn't loaded): bound to the machine instead
            log.warning("DPAPI user scope failed (%s): the key is bound to this machine instead", exc)
            return {"version": 1, "protector": "dpapi", "scope": "machine",
                    "blob": _b64e(_dpapi(dek, protect=True, machine=True))}
    if kind == "keyring":
        kr = _keyring()
        if kr is None:
            raise ProtectorUnavailable("No system keychain")
        user = _keyring_user(data_dir)
        kr.set_password("fbadmin", user, _b64e(dek))
        return {"version": 1, "protector": "keyring", "service": "fbadmin", "user": user}
    raise ValueError(f"Unknown key protector {kind!r}")


def unwrap(record: dict[str, Any]) -> bytes:
    kind = record.get("protector")
    if kind == "keyfile":
        path = key_file_path()
        if path is None:
            raise ProtectorUnavailable("Saved passwords are protected by a secret key file, but neither "
                                       "FBADMIN_SECRET_KEY_FILE nor the systemd credential "
                                       f"{CREDENTIAL_NAME} is set")
        key = _read_key_file(path)
        if _fingerprint(key) != record.get("key_id"):
            # a new key file: FBADMIN_SECRET_KEY_FILE_PREVIOUS names the old one until fbadmin has re-wrapped the key
            prev = os.environ.get("FBADMIN_SECRET_KEY_FILE_PREVIOUS", "").strip()
            old = _read_key_file(Path(prev)) if prev else None
            if old is None or _fingerprint(old) != record.get("key_id"):
                raise UnwrapFailed(f"The secret key file {path} is not the one the saved passwords were encrypted "
                                   "with (when you replace it, give the old one in FBADMIN_SECRET_KEY_FILE_PREVIOUS)")
            key = old
        try:
            return _b64d(decrypt(key, record["wrapped_key"], _AAD))
        except ValueError as exc:
            raise UnwrapFailed(str(exc)) from None
    if kind == "dpapi":
        if sys.platform != "win32":
            raise ProtectorUnavailable("Saved passwords are protected by Windows (DPAPI) and can't be read here")
        return _dpapi(_b64d(record["blob"]), protect=False)
    if kind == "keyring":
        kr = _keyring()
        if kr is None:
            raise ProtectorUnavailable("Saved passwords are protected by the system keychain, which is not available")
        try:
            value = kr.get_password(record.get("service", "fbadmin"), record["user"])
        except Exception as exc:  # noqa: BLE001 - locked keychain, denied access
            raise ProtectorUnavailable(f"The system keychain refused access: {exc}") from None
        if not value:
            raise UnwrapFailed("The key is missing from the system keychain")
        return _b64d(value)
    raise ProtectorUnavailable(f"Unknown key protector {kind!r}")


def should_rewrap(record: dict[str, Any], data_dir: Path) -> str | None:
    """The protector to re-wrap an unwrapped key with: a new key file (rotation), or a key file configured where
    another protector was used so far. None when the record is as it should be."""
    kind = available(data_dir)
    if kind is None:
        return None
    if kind != record.get("protector"):
        return kind
    if kind == "keyfile":
        path = key_file_path()
        try:
            if path is not None and _fingerprint(_read_key_file(path)) != record.get("key_id"):
                return kind
        except ProtectorUnavailable:
            return None
    return None


def describe(record: dict[str, Any] | None) -> str | None:
    """Where the key is, for people: the status and the saved passwords page."""
    if not record:
        return None
    kind = record.get("protector")
    if kind == "keyfile":
        path = key_file_path()
        creds = os.environ.get("CREDENTIALS_DIRECTORY", "").strip()
        if path is not None and creds and path.parent == Path(creds):
            sealed = Path("/etc/fbadmin/secret.cred").is_file()
            return ("systemd credential fbadmin-secret-key, sealed by systemd-creds (/etc/fbadmin/secret.cred)"
                    if sealed else "systemd credential fbadmin-secret-key (/etc/fbadmin/secret.key)")
        return f"key file {path}" if path is not None else "key file (not found)"
    if kind == "dpapi":
        return ("Windows DPAPI, this machine" if record.get("scope") == "machine"
                else "Windows DPAPI, this Windows account")
    if kind == "keyring":
        try:
            kr = _keyring()
            name = getattr(kr.get_keyring(), "name", "") if kr is not None else ""
        except Exception:  # noqa: BLE001
            name = ""
        return f"system keychain ({name})" if name else "system keychain"
    return str(kind)


def forget(record: dict[str, Any] | None) -> None:
    """Remove what the protector keeps outside ``secret_key.json`` (the keychain entry)."""
    if record and record.get("protector") == "keyring":
        kr = _keyring()
        if kr is not None:
            try:
                kr.delete_password(record.get("service", "fbadmin"), record["user"])
            except Exception:  # noqa: BLE001
                pass


def read_record(path: Path) -> dict[str, Any] | None:
    return json.loads(path.read_text("utf-8")) if path.is_file() else None


def write_record(path: Path, record: dict[str, Any] | None) -> None:
    if record is None:
        path.unlink(missing_ok=True)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(record, indent=2), "utf-8")
    os.chmod(tmp, 0o600)
    tmp.replace(path)
