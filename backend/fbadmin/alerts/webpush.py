"""Web Push: alerts as notifications on phones and in browsers.

A "push" channel has no address of its own: browsers subscribe to it (``api/alert_push.py``) and every
subscribed device gets the channel's alerts. A subscription is an address at the browser vendor's push
service (Google, Mozilla, Apple, Microsoft) plus the browser's public key, so the message is encrypted
for that browser (RFC 8291, ``aes128gcm`` of RFC 8188) and the push service only sees its size and time.
fbadmin identifies itself with its own key pair (VAPID, RFC 8292), made on first use.

Keys and subscriptions are in ``<data dir>/webpush.json`` (mode 0600). In server mode a device belongs
to the administrator who subscribed it and gets nothing once that account is disabled, deleted or no
longer an administrator.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from ..config import settings

TIMEOUT = 15
#: how long the push service keeps a message for a device that is switched off
TTL = 24 * 3600
RECORD_SIZE = 4096
#: push services accept 4096 bytes: header (86), padding delimiter (1) and tag (16) leave 3993 for the text
MAX_PLAINTEXT = 3993
MAX_BODY_CHARS = 600
#: who runs this server, for the push service's operators; a channel's "contact" setting overrides it
DEFAULT_CONTACT = "https://github.com/mariuz/fbadmin"


def b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _hkdf(salt: bytes, ikm: bytes, info: bytes, length: int) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=length, salt=salt, info=info).derive(ikm)


def _point(key: ec.EllipticCurvePublicKey) -> bytes:
    return key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def encrypt(plaintext: bytes, p256dh: str, auth: str, *, salt: bytes | None = None,
            sender: ec.EllipticCurvePrivateKey | None = None) -> bytes:
    """The ``aes128gcm`` body for a browser's keys. ``salt`` and ``sender`` are fixed by tests only."""
    if len(plaintext) > MAX_PLAINTEXT:
        raise ValueError("The message is too long for a push notification")
    ua_public = unb64(p256dh)
    salt = salt or os.urandom(16)
    sender = sender or ec.generate_private_key(ec.SECP256R1())
    as_public = _point(sender.public_key())
    shared = sender.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), ua_public))
    ikm = _hkdf(unb64(auth), shared, b"WebPush: info\0" + ua_public + as_public, 32)
    key = _hkdf(salt, ikm, b"Content-Encoding: aes128gcm\0", 16)
    nonce = _hkdf(salt, ikm, b"Content-Encoding: nonce\0", 12)
    header = salt + RECORD_SIZE.to_bytes(4, "big") + bytes([len(as_public)]) + as_public
    return header + AESGCM(key).encrypt(nonce, plaintext + b"\x02", None)


def vapid_header(key: ec.EllipticCurvePrivateKey, endpoint: str, contact: str, now: float | None = None) -> str:
    """``Authorization`` for one push service: a JWT signed with ES256, valid for 12 hours."""
    u = urlsplit(endpoint)
    claims = {"aud": f"{u.scheme}://{u.netloc}", "exp": int(now or time.time()) + 12 * 3600, "sub": contact}
    signed = ".".join(b64(json.dumps(x, separators=(",", ":")).encode())
                      for x in ({"typ": "JWT", "alg": "ES256"}, claims))
    r, s = decode_dss_signature(key.sign(signed.encode(), ec.ECDSA(hashes.SHA256())))
    token = signed + "." + b64(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return f"vapid t={token}, k={b64(_point(key.public_key()))}"


def device_hash(endpoint: str) -> str:
    """Names a browser without showing its address (whoever has the address can send to it)."""
    return hashlib.sha256(endpoint.encode()).hexdigest()[:32]


def contact_uri(value: Any) -> str:
    """The channel's contact setting as VAPID wants it: a mailto: or https: address."""
    v = str(value or "").strip()
    if not v:
        return DEFAULT_CONTACT
    if v.startswith(("mailto:", "https://")):
        return v
    if "@" in v and "/" not in v and " " not in v:
        return "mailto:" + v
    raise ValueError("push channel: contact must be an e-mail address or an https:// URL")


def check_subscription(endpoint: str, p256dh: str, auth: str) -> None:
    u = urlsplit(endpoint)
    local = u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1")  # a test receiver
    if not u.hostname or not (u.scheme == "https" or local) or len(endpoint) > 2048:
        raise ValueError("The push address must be an https URL")
    try:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), unb64(p256dh))
        ok = len(unb64(auth)) == 16
    except ValueError:
        ok = False
    if not ok:
        raise ValueError("The browser's push keys are not valid")


class PushStore:
    def __init__(self, data_dir: Path | None = None):
        self.dir = Path(data_dir or settings.data_dir)
        self.file = self.dir / "webpush.json"
        self._lock = threading.RLock()
        self.devices: dict[str, dict[str, Any]] = {}
        self._pem: str | None = None
        self._key: ec.EllipticCurvePrivateKey | None = None
        if self.file.exists():
            data = json.loads(self.file.read_text())
            self._pem = data.get("private_key")
            self.devices = {d["id"]: d for d in data.get("devices", [])}

    def _save(self) -> None:
        self.dir.mkdir(parents=True, exist_ok=True)
        tmp = self.file.with_suffix(".tmp")
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump({"private_key": self._pem, "devices": list(self.devices.values())}, f, indent=1)
        os.replace(tmp, self.file)

    def key(self) -> ec.EllipticCurvePrivateKey:
        """The server's key pair. Browsers are bound to it: with another key they have to subscribe again."""
        with self._lock:
            if self._key is None:
                if self._pem is None:
                    new = ec.generate_private_key(ec.SECP256R1())
                    self._pem = new.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                                  serialization.NoEncryption()).decode()
                    self._save()
                loaded = serialization.load_pem_private_key(self._pem.encode(), None)
                assert isinstance(loaded, ec.EllipticCurvePrivateKey)
                self._key = loaded
            return self._key

    def public_key(self) -> str:
        return b64(_point(self.key().public_key()))

    @staticmethod
    def view(d: dict[str, Any]) -> dict[str, Any]:
        out = {k: d.get(k) for k in ("id", "channel_id", "label", "user", "created_at", "last_at", "last_error")}
        return {**out, "device": device_hash(d["endpoint"]), "service": urlsplit(d["endpoint"]).hostname}

    def list_devices(self) -> list[dict[str, Any]]:
        with self._lock:
            return [self.view(d) for d in sorted(self.devices.values(), key=lambda d: d["created_at"])]

    def subscribe(self, channel_id: str, endpoint: str, p256dh: str, auth: str, label: str,
                  user_id: int | None = None, user: str | None = None, replaces: str | None = None) -> dict[str, Any]:
        """Add a browser to a channel (again: its keys, name and owner are updated). ``replaces``: the
        ``device`` the same browser had before its push service gave it a new address."""
        check_subscription(endpoint, p256dh, auth)
        with self._lock:
            me = device_hash(endpoint)
            did = hashlib.sha256(f"{channel_id}\n{endpoint}".encode()).hexdigest()[:16]
            if replaces and replaces != me:
                self.devices = {k: d for k, d in self.devices.items() if not (
                    d["channel_id"] == channel_id and d.get("user_id") == user_id
                    and device_hash(d["endpoint"]) == replaces)}
            old = self.devices.get(did) or {}
            d = {"id": did, "channel_id": channel_id, "endpoint": endpoint, "p256dh": p256dh, "auth": auth,
                 "label": label.strip()[:80] or "browser", "user_id": user_id, "user": user,
                 "created_at": old.get("created_at") or time.time(), "last_at": old.get("last_at"), "last_error": None}
            self.devices[did] = d
            self._save()
            return self.view(d)

    def remove(self, did: str) -> None:
        with self._lock:
            if did not in self.devices:
                raise KeyError(f"Unknown device {did!r}")
            del self.devices[did]
            self._save()

    def forget_channel(self, channel_id: str) -> None:
        with self._lock:
            keep = {k: d for k, d in self.devices.items() if d["channel_id"] != channel_id}
            if len(keep) != len(self.devices):
                self.devices = keep
                self._save()

    def forget_user(self, user_id: int) -> None:
        with self._lock:
            keep = {k: d for k, d in self.devices.items() if d.get("user_id") != user_id}
            if len(keep) != len(self.devices):
                self.devices = keep
                self._save()

    def _record(self, did: str, error: str | None, gone: bool) -> None:
        with self._lock:
            d = self.devices.get(did)
            if d is None:
                return
            if gone:
                del self.devices[did]
            else:
                d["last_error"] = error
                if error is None:
                    d["last_at"] = time.time()
            self._save()

    # ------------------------------------------------------------- delivery
    def send(self, channel_id: str, message: bytes, urgency: str, contact: str) -> str:
        with self._lock:
            targets = [dict(d) for d in self.devices.values() if d["channel_id"] == channel_id]
        targets = [d for d in targets if _may_receive(d)]
        if not targets:
            raise RuntimeError("No device receives this channel yet: turn on notifications on a phone or in a browser")
        key = self.key()

        def one(d: dict[str, Any]) -> tuple[str | None, bool]:
            try:
                _push(d, message, urgency, vapid_header(key, d["endpoint"], contact))
                return None, False
            except Gone:
                return "the browser turned notifications off", True
            except Exception as exc:  # noqa: BLE001 - one device must not stop the others
                return str(exc) or exc.__class__.__name__, False

        with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
            results = list(pool.map(one, targets))
        for d, (error, gone) in zip(targets, results, strict=True):
            self._record(d["id"], error, gone)
        failed = [f"{d['label']}: {error}" for d, (error, _g) in zip(targets, results, strict=True) if error]
        sent = len(targets) - len(failed)
        if not sent:
            raise RuntimeError("; ".join(failed))
        return f"sent to {sent} device(s)" + (f"; failed: {'; '.join(failed)}" if failed else "")


class Gone(RuntimeError):
    """The push service does not know this subscription any more (404 or 410)."""


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def _push(d: dict[str, Any], message: bytes, urgency: str, authorization: str) -> None:
    req = urllib.request.Request(d["endpoint"], data=encrypt(message, d["p256dh"], d["auth"]), method="POST", headers={
        "Content-Type": "application/octet-stream", "Content-Encoding": "aes128gcm", "TTL": str(TTL),
        "Urgency": urgency, "Authorization": authorization, "User-Agent": "fbadmin-alerts"})
    try:
        with _opener.open(req, timeout=TIMEOUT):
            return
    except urllib.error.HTTPError as e:
        if e.code in (404, 410):
            raise Gone() from None
        detail = e.read(300).decode("utf-8", "replace").strip()
        raise RuntimeError(f"HTTP {e.code}{': ' + detail if detail else ''}") from None


def _may_receive(d: dict[str, Any]) -> bool:
    """Server mode: only while the device's owner is an enabled administrator."""
    from ..api.deps import get_state

    sec = get_state().security
    if not sec.server_mode:
        return True
    u = sec.db.get_user(d["user_id"]) if d.get("user_id") is not None else None
    return bool(u and u["role"] == "admin" and u["active"])


def payload(alert: dict[str, Any]) -> bytes:
    """What the service worker (``frontend/public/sw.js``) shows, cut to what push services accept."""
    where = " / ".join(x for x in (alert.get("server"), alert.get("database")) if x)
    text = str(alert.get("message") or "")
    title = str(alert.get("title") or "")[:200]
    for limit in (MAX_BODY_CHARS, 300, 100, 0):
        body = text if len(text) <= limit else text[:limit].rstrip() + "…"
        data = json.dumps({"id": alert.get("id"), "level": alert.get("level"), "title": title, "body": body,
                           "where": where[:200], "server_id": alert.get("server_id"),
                           "database_id": alert.get("database_id"), "time": alert.get("time")},
                          ensure_ascii=False, default=str).encode()
        if len(data) <= MAX_PLAINTEXT:
            return data
    raise ValueError("The alert is too long for a push notification")


_store: PushStore | None = None
_store_lock = threading.Lock()


def get_push_store() -> PushStore:
    global _store
    with _store_lock:
        if _store is None or _store.dir != Path(settings.data_dir):
            _store = PushStore()
        return _store


def send_push(channel_id: str, contact: str, alert: dict[str, Any]) -> str:
    urgency = "high" if alert.get("level") in ("critical", "warning") else "normal"
    return get_push_store().send(channel_id, payload(alert), urgency, contact_uri(contact))
