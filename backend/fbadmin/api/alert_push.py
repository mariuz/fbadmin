"""Push notifications for alerts: the browsers and phones that receive a "push" channel. Administrators
only in server mode, like the rest of the alerts API."""

from __future__ import annotations

from fastapi import APIRouter
from pydantic import BaseModel

from ..alerts.store import get_store
from ..alerts.webpush import get_push_store
from ..security.core import require_admin

router = APIRouter(prefix="/api/alerts/push", tags=["alerts"])


class SubscriptionKeys(BaseModel):
    p256dh: str
    auth: str


class SubscriptionIn(BaseModel):
    channel_id: str
    endpoint: str
    keys: SubscriptionKeys
    label: str = ""
    #: the "device" this browser had before (its push service gave it a new address)
    replaces: str | None = None


@router.get("")
def push_status():
    """The server's public key (for the browser's ``pushManager.subscribe``) and the subscribed devices."""
    require_admin()
    st = get_push_store()
    return {"public_key": st.public_key(), "devices": st.list_devices()}


@router.post("/devices", status_code=201)
def add_device(body: SubscriptionIn):
    who = require_admin()
    if get_store().get_channel(body.channel_id).kind != "push":
        raise ValueError("This is not a push notification channel")
    return get_push_store().subscribe(
        body.channel_id, body.endpoint, body.keys.p256dh, body.keys.auth, body.label,
        user_id=who.user_id if who else None, user=who.username if who else None, replaces=body.replaces)


@router.delete("/devices/{device_id}", status_code=204)
def remove_device(device_id: str):
    require_admin()
    get_push_store().remove(device_id)
