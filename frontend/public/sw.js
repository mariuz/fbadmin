/*
 * Shows fbadmin's alerts as notifications (Web Push) and opens fbadmin when one is tapped. It is registered
 * when someone turns push notifications on, and it does nothing else: there is no fetch handler and no cache,
 * so pages and data always come from the fbadmin server.
 */
const ICON = { critical: "🔴", warning: "🟠", info: "🔵", resolved: "🟢" };

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (e) => {
  let a = {};
  try { a = e.data ? e.data.json() : {}; } catch { /* not ours: still show something, browsers insist on it */ }
  const title = `${ICON[a.level] ? ICON[a.level] + " " : ""}${a.title || "fbadmin"}`;
  e.waitUntil(self.registration.showNotification(title, {
    body: [a.where, a.body].filter(Boolean).join("\n"),
    icon: "/icons/icon-192.png",
    tag: a.id ? `fbadmin-${a.id}` : undefined,
    timestamp: a.time ? Math.round(a.time * 1000) : Date.now(),
    data: { server_id: a.server_id, database_id: a.database_id, time: a.time },
  }));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const d = e.notification.data || {};
  const hash = d.server_id && d.database_id
    ? `#/alert/${encodeURIComponent(d.server_id)}/${encodeURIComponent(d.database_id)}/${Math.round(d.time || 0)}` : "#/alerts";
  e.waitUntil((async () => {
    const open = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    if (open.length) {
      open[0].postMessage({ type: "fbadmin-open", hash });
      try { await open[0].focus(); return; } catch { return; /* not allowed: the page has the message */ }
    }
    await self.clients.openWindow("/" + hash);
  })());
});
