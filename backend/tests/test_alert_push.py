"""Push notifications for alerts: the encryption against RFC 8291's example, the VAPID signature, the
devices of a channel, and deliveries to a local push service that are decrypted like a browser does."""

from __future__ import annotations

import json
import os

import pytest
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from fbadmin.alerts import webpush as wp

from .test_alerts import Receiver, flush
from .test_security import ADMIN_PW, login, srv_client  # noqa: F401  (fixture)


class Browser:
    """The receiving side: a key pair, an authentication secret and the decryption of RFC 8291."""

    def __init__(self, base: str, name: str = "dev1"):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)
        self.endpoint = f"{base}/push/{name}"

    def subscription(self) -> dict:
        return {"endpoint": self.endpoint, "keys": {"p256dh": wp.b64(wp._point(self.key.public_key())),
                                                    "auth": wp.b64(self.auth)}}

    def decrypt(self, body: bytes) -> dict:
        salt, size, n = body[:16], int.from_bytes(body[16:20], "big"), body[20]
        sender, data = body[21:21 + n], body[21 + n:]
        assert size == 4096 and len(body) <= 4096
        shared = self.key.exchange(ec.ECDH(), ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), sender))
        ikm = wp._hkdf(self.auth, shared, b"WebPush: info\0" + wp._point(self.key.public_key()) + sender, 32)
        plain = AESGCM(wp._hkdf(salt, ikm, b"Content-Encoding: aes128gcm\0", 16)).decrypt(
            wp._hkdf(salt, ikm, b"Content-Encoding: nonce\0", 12), data, None)
        assert plain[-1:] == b"\x02"
        return json.loads(plain[:-1])


@pytest.fixture
def service():
    r = Receiver(201)
    yield r
    r.close()


def push_channel(client, **settings) -> dict:
    r = client.post("/api/alerts/channels", json={"name": "phones", "kind": "push", "settings": settings})
    assert r.status_code == 201, r.text
    return r.json()


def add(client, channel: dict, browser: Browser, label: str = "Phone", **extra):
    return client.post("/api/alerts/push/devices",
                       json={"channel_id": channel["id"], "label": label, **browser.subscription(), **extra})


# ------------------------------------------------------------------ units
def test_encryption_matches_the_rfc_8291_example():
    private = ec.derive_private_key(int.from_bytes(wp.unb64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big"),
                                    ec.SECP256R1())
    body = wp.encrypt(
        b"When I grow up, I want to be a watermelon",
        "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        "BTBZMqHH6r4Tts7J_aSIgg", salt=wp.unb64("DGv6ra1nlYgDCS1FRnbzlw"), sender=private)
    assert wp.b64(body) == (
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml"
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT"
        "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")


def check_vapid(header: str, audience: str, public_key: str) -> dict:
    assert header.startswith("vapid t=")
    token, key = header[len("vapid t="):].split(", k=")
    assert key == public_key
    head, claims, sig = token.split(".")
    raw = wp.unb64(sig)
    assert len(raw) == 64
    ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), wp.unb64(key)).verify(
        encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")),
        f"{head}.{claims}".encode(), ec.ECDSA(hashes.SHA256()))
    assert json.loads(wp.unb64(head)) == {"typ": "JWT", "alg": "ES256"}
    out = json.loads(wp.unb64(claims))
    assert out["aud"] == audience
    return out


def test_payload_fits_a_push_message():
    alert = {"id": "x", "level": "critical", "title": "ț" * 5000, "message": "🔥" * 5000, "server": "s" * 900,
             "database": "d", "time": 1.0}
    data = wp.payload(alert)
    assert len(data) <= wp.MAX_PLAINTEXT and json.loads(data)["body"].endswith("…")
    short = json.loads(wp.payload({**alert, "title": "T", "message": "all of it", "server": "prod"}))
    assert short["body"] == "all of it" and short["where"] == "prod / d"


def test_contact():
    assert wp.contact_uri("") == wp.DEFAULT_CONTACT
    assert wp.contact_uri("dba@example.org") == "mailto:dba@example.org"
    assert wp.contact_uri("https://example.org/contact") == "https://example.org/contact"
    with pytest.raises(ValueError):
        wp.contact_uri("call me")


# ---------------------------------------------------------------- devices and delivery
def test_subscribe_send_and_remove(client, service):
    ch = push_channel(client, contact="dba@example.org")
    r = client.post(f"/api/alerts/channels/{ch['id']}/test").json()
    assert r["ok"] is False and "No device" in r["error"]
    phone, desk = Browser(service.url, "phone"), Browser(service.url, "desk")
    d = add(client, ch, phone).json()
    assert add(client, ch, desk, "Desk").status_code == 201
    assert add(client, ch, phone, "My phone").json()["id"] == d["id"]  # again: updated, not added twice
    st = client.get("/api/alerts/push").json()
    assert [x["label"] for x in st["devices"]] == ["My phone", "Desk"]
    assert phone.endpoint not in json.dumps(st) and phone.subscription()["keys"]["auth"] not in json.dumps(st)

    r = client.post(f"/api/alerts/channels/{ch['id']}/test").json()
    assert r == {"ok": True, "result": "sent to 2 device(s)"}
    req = next(q for q in service.requests if q["path"] == "/push/phone")
    msg = phone.decrypt(req["body"])
    assert msg["title"] == "Test alert from fbadmin" and "phones" in msg["body"]
    h = {k.lower(): v for k, v in req["headers"].items()}
    assert h["content-encoding"] == "aes128gcm" and h["ttl"] == "86400" and h["urgency"] == "normal"
    assert check_vapid(h["authorization"], service.url, st["public_key"])["sub"] == "mailto:dba@example.org"

    assert client.delete(f"/api/alerts/push/devices/{d['id']}").status_code == 204
    assert client.delete(f"/api/alerts/push/devices/{d['id']}").status_code == 404
    assert client.delete(f"/api/alerts/channels/{ch['id']}").status_code == 204
    assert client.get("/api/alerts/push").json()["devices"] == []  # the channel's devices went with it


def test_a_rule_delivers_to_the_phone(client, service):
    from fbadmin import alerts

    ch = push_channel(client)
    phone = Browser(service.url)
    add(client, ch, phone)
    client.post("/api/alerts/rules", json={"name": "jobs", "event": "schedule.failed", "channels": [ch["id"]]})
    alerts.emit("schedule.failed", "critical", "Backup of sales failed", "disk full", server_id="s1",
                database_id="d1")
    flush()
    msg = phone.decrypt(service.requests[-1]["body"])
    assert (msg["title"], msg["body"], msg["level"]) == ("Backup of sales failed", "disk full", "critical")
    assert msg["server_id"] == "s1" and msg["database_id"] == "d1"
    assert {k.lower(): v for k, v in service.requests[-1]["headers"].items()}["urgency"] == "high"
    item = client.get("/api/alerts/history").json()[0]
    assert item["deliveries"][0]["ok"] and item["deliveries"][0]["kind"] == "push"


def test_gone_and_failing_devices(client, service):
    ch = push_channel(client)
    gone = Receiver(410)
    broken = Receiver(500)
    try:
        add(client, ch, Browser(service.url), "ok")
        add(client, ch, Browser(gone.url), "old phone")
        add(client, ch, Browser(broken.url), "broken")
        r = client.post(f"/api/alerts/channels/{ch['id']}/test").json()
        assert r["ok"] and r["result"].startswith("sent to 1 device(s); failed: ") and "HTTP 500" in r["result"]
        left = {d["label"]: d for d in client.get("/api/alerts/push").json()["devices"]}
        assert set(left) == {"ok", "broken"}  # 410: the push service forgot it, and so does fbadmin
        assert "HTTP 500" in left["broken"]["last_error"] and left["ok"]["last_at"] and not left["ok"]["last_error"]
    finally:
        gone.close()
        broken.close()


def test_subscription_validation_and_replacement(client, service):
    ch = push_channel(client)
    b = Browser(service.url)
    ok = b.subscription()
    for bad in ({"endpoint": "http://push.example.org/x"}, {"endpoint": "file:///etc/passwd"},
                {"keys": {**ok["keys"], "auth": "AAAA"}}, {"keys": {**ok["keys"], "p256dh": "AAAA"}}):
        assert client.post("/api/alerts/push/devices",
                           json={"channel_id": ch["id"], **ok, **bad}).status_code == 400, bad
    hook = client.post("/api/alerts/channels", json={"name": "h", "kind": "webhook",
                                                     "settings": {"url": service.url}}).json()
    assert add(client, hook, b).status_code == 400
    assert add(client, {"id": "nope"}, b).status_code == 404
    assert client.post("/api/alerts/channels", json={"name": "p", "kind": "push",
                                                     "settings": {"contact": "call me"}}).status_code == 400
    # a browser whose push service gave it a new address replaces its old entry
    old = add(client, ch, b).json()
    add(client, ch, Browser(service.url, "new"), replaces=old["device"])
    assert len(client.get("/api/alerts/push").json()["devices"]) == 1


def test_key_survives_a_restart_and_file_is_private(client, service):
    ch = push_channel(client)
    key = client.get("/api/alerts/push").json()["public_key"]
    add(client, ch, Browser(service.url))
    st = wp.get_push_store()
    assert oct(os.stat(st.file).st_mode & 0o777) == "0o600"
    again = wp.PushStore(st.dir)
    assert again.public_key() == key and len(again.devices) == 1


def test_only_administrators_receive(srv_client, service):  # noqa: F811
    c = srv_client
    assert c.get("/api/alerts/push").status_code == 401
    login(c, "admin@example.org", ADMIN_PW)
    boss = c.post("/api/admin/users", json={"username": "second", "password": "a-long-password-1", "role": "admin"}).json()
    ch = push_channel(c)
    c.post("/api/auth/logout")
    login(c, "second", "a-long-password-1")
    assert add(c, ch, Browser(service.url)).json()["user"] == "second"
    c.post("/api/auth/logout")
    login(c, "admin@example.org", ADMIN_PW)
    test = f"/api/alerts/channels/{ch['id']}/test"
    assert c.post(test).json()["ok"]
    n = len(service.requests)
    for change in ({"role": "user"}, {"role": "admin", "active": False}):
        assert c.put(f"/api/admin/users/{boss['id']}", json=change).status_code == 200
        assert not c.post(test).json()["ok"]
    assert len(service.requests) == n
    c.put(f"/api/admin/users/{boss['id']}", json={"active": True})
    assert c.post(test).json()["ok"]
    assert c.delete(f"/api/admin/users/{boss['id']}").status_code in (200, 204)
    assert c.get("/api/alerts/push").json()["devices"] == []
