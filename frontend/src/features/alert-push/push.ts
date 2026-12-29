/** The browser's side of push notifications: permission, service worker, subscription. */
import { request, type Body } from "../../api";
import { N_ } from "../../i18n";

export interface PushDevice {
  id: string; channel_id: string; label: string; user: string | null; created_at: number; last_at: number | null;
  last_error: string | null; device: string; service: string | null;
}
export interface PushStatus { public_key: string; devices: PushDevice[] }

export const pushApi = {
  status: () => request<PushStatus>("GET", "/api/alerts/push"),
  add: (body: Body<"/api/alerts/push/devices", "post">) => request<PushDevice>("POST", "/api/alerts/push/devices", body),
  remove: (id: string) => request<void>("DELETE", `/api/alerts/push/devices/${id}`),
};

/** This browser's "device" name on the server (a hash of its push address), remembered to notice a new address. */
const DEVICE_KEY = "fbadmin.pushDevice";
const remember = (v: string | null) => {
  try { if (v) localStorage.setItem(DEVICE_KEY, v); else localStorage.removeItem(DEVICE_KEY); } catch { /* storage blocked */ }
};
const remembered = () => { try { return localStorage.getItem(DEVICE_KEY); } catch { return null; } };

/** Why this browser cannot get push notifications (an English message for t()), or null. */
export function unavailable(): string | null {
  if (!window.isSecureContext) return N_("Browsers allow push notifications only over HTTPS (or on localhost).");
  if ("PushManager" in window && "serviceWorker" in navigator && "Notification" in window)
    return Notification.permission === "denied" ? N_("Notifications are blocked for this site: allow them in the browser's site settings, then reload.") : null;
  const ios = /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  return ios ? N_("On iPhone and iPad, add fbadmin to the home screen first (Share, Add to Home Screen) and open it from there.")
    : N_("This browser does not support push notifications.");
}

function label(): string {
  const ua = navigator.userAgent;
  const browser = /Edg/.test(ua) ? "Edge" : /OPR/.test(ua) ? "Opera" : /Firefox|FxiOS/.test(ua) ? "Firefox" : /SamsungBrowser/.test(ua) ? "Samsung Internet"
    : /Chrome|CriOS/.test(ua) ? "Chrome" : /Safari/.test(ua) ? "Safari" : "Browser";
  const system = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? "iPad"
    : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : "Linux";
  return `${browser}, ${system}`;
}

const b64 = (b: ArrayBuffer | null) => btoa(String.fromCharCode(...new Uint8Array(b ?? new ArrayBuffer(0)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

async function hashOf(sub: PushSubscription): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub.endpoint));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

async function current(): Promise<PushSubscription | null> {
  const reg = await navigator.serviceWorker.getRegistration("/");
  return (await reg?.pushManager.getSubscription()) ?? null;
}

/** The "device" of this browser when it is subscribed, else null. */
export async function thisDevice(): Promise<string | null> {
  if (unavailable()) return null;
  const sub = await current();
  return sub ? hashOf(sub) : null;
}

async function subscribe(publicKey: string): Promise<PushSubscription> {
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const reg = await navigator.serviceWorker.ready;
  const old = await reg.pushManager.getSubscription();
  if (old) {
    if (b64(old.options.applicationServerKey) === publicKey) return old;
    await old.unsubscribe(); // made for another fbadmin data directory's key
  }
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb64(publicKey) });
}

async function register(channelId: string, sub: PushSubscription, replaces?: string) {
  await pushApi.add({ channel_id: channelId, endpoint: sub.endpoint, label: label(),
    keys: { p256dh: b64(sub.getKey("p256dh")), auth: b64(sub.getKey("auth")) }, replaces: replaces ?? null });
  remember(await hashOf(sub));
}

/** Ask for permission; call it first in a click handler (Safari wants the click itself). */
export async function askPermission(): Promise<boolean> {
  return (await Notification.requestPermission()) === "granted";
}

export async function turnOn(channelId: string, publicKey: string) {
  await register(channelId, await subscribe(publicKey));
}

export async function turnOff(d: PushDevice, all: PushDevice[]) {
  await pushApi.remove(d.id);
  if (d.device !== await thisDevice() || all.some((x) => x.id !== d.id && x.device === d.device)) return;
  await (await current())?.unsubscribe();
  remember(null);
}

/** Push services change a browser's address now and then: tell the server when that happened. */
export async function refreshAddress() {
  const before = remembered();
  if (!before || unavailable() || Notification.permission !== "granted" || await thisDevice() === before) return;
  const st = await pushApi.status();
  const mine = st.devices.filter((d) => d.device === before);
  if (!mine.length) { remember(null); return; } // removed on another device
  const sub = await subscribe(st.public_key);
  for (const d of mine) await register(d.channel_id, sub, before);
}
