import AxeBuilder from "@axe-core/playwright";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { FB, clickTopbarButton } from "./fixtures";

/**
 * Push notifications for alerts. A test browser has no push service, so subscribing is replaced by a fixed
 * subscription at a local receiver. The rest is real: fbadmin encrypts and sends the message, it is decrypted
 * here as a browser does, and the real service worker shows the notification and opens the alert.
 */
test.describe.configure({ mode: "serial" });
// the full browser: Playwright's default headless shell always reports Notification.permission "denied"
test.use({ channel: "chromium" });

const SERVER = "E2E Push";
const keys = createECDH("prime256v1");
const p256dh = keys.generateKeys();
const auth = randomBytes(16);
let context: BrowserContext;
let page: Page;
let receiver: Server;
let endpoint = "";
let serverId = "";
let dbId = "";
const received: Array<{ body: Buffer; headers: Record<string, unknown> }> = [];

function decrypt(body: Buffer) {
  const salt = body.subarray(0, 16);
  const sender = body.subarray(21, 21 + body[20]);
  const data = body.subarray(21 + body[20]);
  const hkdf = (s: Buffer, ikm: Buffer, info: Buffer, n: number) => Buffer.from(hkdfSync("sha256", ikm, s, info, n));
  const ikm = hkdf(auth, keys.computeSecret(sender), Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, sender]), 32);
  const d = createDecipheriv("aes-128-gcm", hkdf(salt, ikm, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
    hkdf(salt, ikm, Buffer.from("Content-Encoding: nonce\0"), 12));
  d.setAuthTag(data.subarray(-16));
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()]);
  return plain.subarray(0, plain.lastIndexOf(2)).toString("utf8");
}

test.beforeAll(async ({ browser, request, baseURL }) => {
  receiver = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c) => parts.push(c));
    req.on("end", () => { received.push({ body: Buffer.concat(parts), headers: req.headers }); res.writeHead(201).end(); });
  });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  endpoint = `http://127.0.0.1:${(receiver.address() as { port: number }).port}/push/e2e`;
  serverId = (await (await request.post("/api/servers", {
    data: { name: SERVER, host: FB.host, port: FB.port, user: FB.user, password: FB.password },
  })).json()).id;
  dbId = (await (await request.post(`/api/servers/${serverId}/databases`, { data: { name: "push", path: "/nowhere/push.fdb" } })).json()).id;
  expect(dbId).toBeTruthy();
  context = await browser.newContext();
  await context.grantPermissions(["notifications"], { origin: baseURL });
  await context.addInitScript(({ endpoint, p256dh, auth }) => {
    if (!("PushManager" in self)) return;
    const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;
    const make = (key: ArrayBuffer) => ({
      endpoint: endpoint + (sessionStorage.getItem("e2e.moved") ?? ""), options: { applicationServerKey: key, userVisibleOnly: true },
      getKey: (n: string) => bytes(n === "auth" ? auth : p256dh),
      unsubscribe: async () => { sessionStorage.removeItem("e2e.push"); return true; },
    });
    PushManager.prototype.subscribe = async function (o?: PushSubscriptionOptionsInit) {
      const k = o!.applicationServerKey as Uint8Array;
      sessionStorage.setItem("e2e.push", btoa(String.fromCharCode(...k)));
      return make(k.slice().buffer as ArrayBuffer) as unknown as PushSubscription;
    };
    PushManager.prototype.getSubscription = async () => {
      const k = sessionStorage.getItem("e2e.push");
      return (k ? make(bytes(k)) : null) as unknown as PushSubscription | null;
    };
  }, { endpoint, p256dh: p256dh.toString("base64"), auth: auth.toString("base64") });
  page = await context.newPage();
  await page.goto("/");
});

test.afterAll(async ({ request }) => {
  await context?.close();
  receiver?.close();
  for (const c of await (await request.get("/api/alerts/channels")).json()) if (c.kind === "push") await request.delete(`/api/alerts/channels/${c.id}`);
  if (serverId) await request.delete(`/api/servers/${serverId}`);
});

const pane = () => page.locator(".tab-pane:not(.hidden)");

test("one click makes a channel and subscribes this browser", async () => {
  await clickTopbarButton(page, "Alerts");
  await expect(pane()).toContainText("No devices yet.");
  await pane().getByRole("button", { name: "Notify this device", exact: true }).click();
  const device = pane().locator("tr", { hasText: "this device" });
  await expect(device).toContainText(/Chrome, \w+/);
  await expect(device).toContainText("Push notifications");
  await expect(pane().getByRole("button", { name: "Stop notifying this device" })).toBeVisible();
  const r = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]).analyze();
  expect(r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`)).toEqual([]);
});

/** Hand a message to the service worker, as the browser does after decrypting it; returns what it shows. */
async function deliver(data: string) {
  const cdp = await context.newCDPSession(page);
  const id = new Promise<string>((ok) => cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => { if (e.registrations[0]) ok(e.registrations[0].registrationId); }));
  await cdp.send("ServiceWorker.enable");
  // Wait until the service worker has shown it and only then list the notifications, once: Chromium drops a
  // notification from the list for good when it is listed while being shown, so polling the list is flaky.
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    const sw = self as unknown as { registration: ServiceWorkerRegistration; e2eShown?: Promise<void> };
    sw.e2eShown = new Promise((done, failed) => {
      sw.registration.showNotification = function (...args) {
        delete (this as { showNotification?: unknown }).showNotification; // the browser's own again
        const shown = this.showNotification(...args);
        shown.then(done, failed);
        return shown;
      };
    });
  });
  await cdp.send("ServiceWorker.deliverPushMessage", { origin: new URL(page.url()).origin, registrationId: await id, data });
  await worker.evaluate(() => (self as unknown as { e2eShown: Promise<void> }).e2eShown);
  await cdp.detach();
  const list = await page.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ title: n.title, body: n.body })));
  expect(list).toHaveLength(1);
  return list[0];
}

/** Tap the notification. */
const tap = () => context.serviceWorkers()[0].evaluate(async () => {
  const sw = self as unknown as { registration: { getNotifications(): Promise<unknown[]> }; dispatchEvent(e: Event): void };
  const Ev = (self as unknown as { NotificationEvent: new (t: string, o: unknown) => Event }).NotificationEvent;
  for (const notification of await sw.registration.getNotifications()) sw.dispatchEvent(new Ev("notificationclick", { notification }));
});

test("a test alert arrives encrypted and is shown; a tap opens the alerts", async () => {
  await pane().locator("tr", { hasText: "Push notification" }).getByRole("button", { name: "Send test" }).click();
  await expect.poll(() => received.length).toBe(1);
  expect(received[0].headers["content-encoding"]).toBe("aes128gcm");
  const text = decrypt(received[0].body);
  expect(JSON.parse(text).title).toBe("Test alert from fbadmin");
  const n = await deliver(text);
  expect(n.title).toBe("🔵 Test alert from fbadmin");
  expect(n.body).toContain("If you can read it, delivery works.");
  await page.reload(); // the Alerts tab is closed now
  await expect(page.locator(".tab", { hasText: "Alerts" })).toHaveCount(0);
  await tap();
  await expect(pane()).toContainText("Alert channels");
});

test("a tap on a database's alert opens its incident view", async () => {
  await deliver(JSON.stringify({ id: "a1", level: "critical", title: "Backup failed", body: "disk full", where: `${SERVER} / push`,
    server_id: serverId, database_id: dbId, time: Date.now() / 1000 }));
  await tap();
  await expect(page.locator(".tab", { hasText: "push · incident" })).toBeVisible();
  expect(new URL(page.url()).hash).toBe("");
});

test("a new push address replaces the old one; turning off removes the device", async ({ request }) => {
  const devices = async () => (await (await request.get("/api/alerts/push")).json()).devices as Array<{ id: string; device: string }>;
  const before = await devices();
  expect(before).toHaveLength(1);
  await page.evaluate(() => sessionStorage.setItem("e2e.moved", "-moved"));
  await page.reload();
  await expect.poll(async () => (await devices())[0]?.device).not.toBe(before[0].device);
  expect(await devices()).toHaveLength(1);
  await clickTopbarButton(page, "Alerts");
  await pane().getByRole("button", { name: "Stop notifying this device" }).click();
  await expect(pane()).toContainText("No devices yet.");
  expect((await (await request.get("/api/alerts/push")).json()).devices).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem("e2e.push"))).toBeNull();
});
