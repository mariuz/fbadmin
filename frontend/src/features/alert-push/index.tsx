/**
 * Push notifications for alerts (roadmap 2.3): the devices of "push" alert channels, turning them on for this
 * browser or phone, and opening the incident view of an alert when its notification is tapped.
 */
import { useEffect, useState } from "react";
import { errMsg, useApp } from "../../context";
import { t } from "../../i18n";
import { registerAppEffect } from "../../registry";
import { IconTrash } from "../../components/Icons";
import { Section, useBusy } from "../maintenance/common";
import { fmtTime } from "../maintenance/api";
import { aapi, type Channel } from "../alerts/api";
import { openIncident } from "../incident";
import { askPermission, pushApi, refreshAddress, thisDevice, turnOff, turnOn, unavailable, type PushStatus } from "./push";

export function PushSection(props: { channels: Channel[]; onChanged: () => Promise<void> }) {
  const app = useApp();
  const [st, setSt] = useState<PushStatus | null>(null);
  const [me, setMe] = useState<string | null>(null);
  const { busy, error, run } = useBusy();
  const mine = props.channels.filter((c) => c.kind === "push");
  const ids = mine.map((c) => c.id).join();

  const load = async () => {
    try { setSt(await pushApi.status()); setMe(await thisDevice()); } catch (e) { app.toast(errMsg(e), "error"); }
  };
  useEffect(() => { load(); }, [ids]);

  const why = unavailable();
  const on = (channelId?: string) => run(async () => {
    if (!await askPermission()) throw new Error(t("The browser did not allow notifications."));
    if (!st) return;
    // no channel yet: make one, so that turning notifications on is one click
    const id = channelId ?? (await aapi.createChannel({ name: t("Push notifications"), kind: "push", enabled: true, settings: {} })).id;
    try { await turnOn(id, st.public_key); } finally { await props.onChanged(); await load(); }
  }, t("Notifications are on for this device"));

  return (
    <Section wide title={t("Push notifications")}
      hint={t("Alerts as notifications on phones and in browsers, also while fbadmin is closed. They travel through the browser vendor's push service, encrypted so that only the device can read them.")}
      right={!why && !mine.length && <button className="btn small primary" disabled={busy || !st} onClick={() => on()}>{t("Notify this device")}</button>}>
      {why && <div className="hint">{t(why)}</div>}
      {!why && mine.map((c) => {
        const d = st?.devices.find((x) => x.channel_id === c.id && x.device === me);
        return (
          <div key={c.id} className="mt-row push-row">
            <b>{c.name}</b>
            {d ? <button className="btn small" disabled={busy} onClick={() => run(async () => { await turnOff(d, st!.devices); await load(); })}>{t("Stop notifying this device")}</button>
              : <button className="btn small primary" disabled={busy || !st} onClick={() => on(c.id)}>{t("Notify this device")}</button>}
          </div>
        );
      })}
      {error && <div className="err" style={{ marginTop: 8 }}>{error}</div>}
      {st && st.devices.length > 0 ? (
        <div className="grid-wrap" style={{ marginTop: 8 }}><table className="grid">
          <thead><tr><th>{t("Device")}</th><th>{t("Channel")}</th><th>{t("User")}</th><th>{t("Added")}</th><th>{t("Last notification")}</th><th /></tr></thead>
          <tbody>{st.devices.map((d) => (
            <tr key={d.id}>
              <td>{d.label}{d.device === me && <> <span className="pill">{t("this device")}</span></>}</td>
              <td>{mine.find((c) => c.id === d.channel_id)?.name ?? d.channel_id}</td>
              <td>{d.user ?? "—"}</td>
              <td>{fmtTime(d.created_at)}</td>
              <td style={{ whiteSpace: "normal" }}>{d.last_error ? <span className="err">{d.last_error}</span> : d.last_at ? fmtTime(d.last_at) : "—"}</td>
              <td><button className="btn small danger" disabled={busy} aria-label={t("Remove device {name}", { name: d.label })}
                onClick={() => run(async () => { await turnOff(d, st.devices); await load(); })}><IconTrash size={12} /></button></td>
            </tr>
          ))}</tbody>
        </table></div>
      ) : <div className="muted">{t("No devices yet.")}</div>}
    </Section>
  );
}

// ---- opening an alert from its notification: /#/alert/<server>/<database>/<time> or /#/alerts
const ALERT_RE = /^#\/(?:alerts|alert\/([^/]+)\/([^/]+)\/(\d+))$/;
const PENDING = "fbadmin.pendingAlert";
// remembered before signing in, like shared links: single sign-on redirects lose the address bar's #/... part
try { if (ALERT_RE.test(location.hash)) sessionStorage.setItem(PENDING, location.hash); } catch { /* storage blocked */ }
// the service worker asks an open window to show the alert
navigator.serviceWorker?.addEventListener("message", (e: MessageEvent) => {
  const m = e.data as { type?: string; hash?: string } | null;
  if (m?.type === "fbadmin-open" && m.hash && ALERT_RE.test(m.hash)) location.hash = m.hash;
});

registerAppEffect((getApp) => {
  let tm: number | undefined;
  const check = (tries = 0) => {
    let hash = ALERT_RE.test(location.hash) ? location.hash : null;
    if (!hash) try { hash = sessionStorage.getItem(PENDING); } catch { /* storage blocked */ }
    const m = hash ? ALERT_RE.exec(hash) : null;
    if (!m) return;
    const app = getApp();
    if (m[1] && !app.servers.length && tries < 20) { tm = window.setTimeout(() => check(tries + 1), 250); return; } // servers loading
    try { sessionStorage.removeItem(PENDING); } catch { /* storage blocked */ }
    if (location.hash) history.replaceState(null, "", location.pathname + location.search);
    const [sid, dbid] = [m[1], m[2]].map((x) => x && decodeURIComponent(x));
    if (sid && dbid && app.servers.some((s) => s.id === sid && s.databases.some((d) => d.id === dbid))) openIncident(app, sid, dbid, Number(m[3]) || undefined);
    else app.openTab({ kind: "alerts", title: t("Alerts") });
  };
  tm = window.setTimeout(() => { check(); refreshAddress().catch(() => undefined); }, 100);
  const onHash = () => check();
  window.addEventListener("hashchange", onHash);
  return () => { window.clearTimeout(tm); window.removeEventListener("hashchange", onHash); };
});
