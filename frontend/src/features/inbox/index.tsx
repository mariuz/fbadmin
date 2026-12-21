/**
 * Roadmap 2.6: personal notifications - @mentions in comments and change requests, and updates on the change
 * requests a user proposed. Server mode only: a bell in the top bar with the unread count opens the inbox.
 */
import { useEffect, useState } from "react";
import { errMsg, useApp, type AppApi } from "../../context";
import { t } from "../../i18n";
import { registerTabKind, registerTopbar } from "../../registry";
import { fmtAge } from "../monitoring/api";
import { openChanges } from "../changes";
import { openNotebook } from "../notebooks/Notebook";
import { openUnusedIndices } from "../unused-indices";
import { useAuth, isAdmin } from "../security/state";
import { request } from "../../api";
import { inboxApi, onUnread, setUnread, type Notification, type InboxPrefs, type InboxSettings } from "./api";
import "./inbox.css";

const POLL_MS = 60_000;

function Bell() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M4 11V7a4 4 0 0 1 8 0v4l1.5 1.5h-11z" strokeLinejoin="round" /><path d="M6.5 14a1.6 1.6 0 0 0 3 0" />
    </svg>
  );
}

export function openInbox(app: AppApi) {
  app.openTab({ kind: "inbox", title: t("Notifications") });
}

function TopbarBell(props: { app: AppApi }) {
  const auth = useAuth();
  const [n, setN] = useState(0);
  const on = !!auth?.server_mode && !!auth.user;
  useEffect(() => onUnread(setN), []);
  useEffect(() => {
    if (!on) return;
    const load = () => { if (!document.hidden) inboxApi.list(true).then((b) => setUnread(b.unread)).catch(() => undefined); };
    load();
    const h = setInterval(load, POLL_MS);
    window.addEventListener("focus", load);
    return () => { clearInterval(h); window.removeEventListener("focus", load); };
  }, [on]);
  if (!on) return null;
  const label = n ? t("Notifications: {n} unread", { n }) : t("Notifications");
  return (
    <button className="tb inbox-bell" aria-label={label} title={label} onClick={() => openInbox(props.app)}>
      <Bell />{n > 0 && <span className="inbox-count" aria-hidden="true">{n > 99 ? "99+" : n}</span>}
    </button>
  );
}

/** Go to what a notification points at. */
function go(app: AppApi, n: Notification) {
  const l = n.link;
  if (l.type === "change" && l.server_id && l.database_id) openChanges(app, l.server_id, l.database_id, l.change_id);
  else if (l.type === "unused-indices" && l.server_id && l.database_id) openUnusedIndices(app, l.server_id, l.database_id);
  else if (l.type === "notebook" && l.notebook_id) openNotebook(app, l.notebook_id, l.name ?? t("Notebook"));
  else if (l.type === "object" && l.server_id && l.database_id && l.otype && l.name)
    app.select({ kind: "object", serverId: l.server_id, dbId: l.database_id, otype: l.otype, name: l.name, schema: l.schema ?? undefined });
}

function EmailPrefs() {
  const app = useApp();
  const [p, setP] = useState<InboxPrefs | null>(null);
  useEffect(() => { inboxApi.prefs().then(setP).catch(() => undefined); }, []);
  if (!p?.enabled) return null;
  const why = !p.email_available ? t("An fbadmin administrator has not chosen how to send e-mail yet.")
    : !p.address ? t("Your account has no e-mail address.") : null;
  return (
    <label className="check inbox-pref">
      <input type="checkbox" checked={p.email} disabled={!!why && !p.email}
        onChange={async (e) => { try { setP(await inboxApi.setPrefs(e.target.checked)); } catch (err) { app.toast(errMsg(err), "error"); } }} />
      {p.address ? t("Also e-mail them to {address}", { address: p.address }) : t("Also e-mail them to me")}
      {why && <span className="muted"> · {why}</span>}
    </label>
  );
}

function AdminSettings() {
  const app = useApp();
  const [s, setS] = useState<InboxSettings | null>(null);
  const [channels, setChannels] = useState<{ id: string; name: string; kind: string }[]>([]);
  useEffect(() => {
    inboxApi.settings().then(setS).catch(() => undefined);
    request<{ channels: { id: string; name: string; kind: string }[] }>("GET", "/api/notebooks/channels")
      .then((r) => setChannels(r.channels.filter((c) => c.kind === "email"))).catch(() => undefined);
  }, []);
  if (!s) return null;
  return (
    <div className="inbox-admin">
      <label htmlFor="inbox-channel">{t("E-mail notifications through")}</label>{" "}
      <select id="inbox-channel" className="text" value={s.email_channel ?? ""}
        onChange={async (e) => { try { setS(await inboxApi.setSettings(e.target.value || null)); app.toast(t("Saved"), "ok"); } catch (err) { app.toast(errMsg(err), "error"); } }}>
        <option value="">{t("no e-mail (inbox only)")}</option>
        {channels.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </select>
      <span className="muted"> {t("The SMTP server of this e-mail alert channel sends each user's notifications to the address of their account.")}</span>
    </div>
  );
}

function InboxTab(props: { visible: boolean }) {
  const app = useApp();
  const auth = useAuth();
  const [items, setItems] = useState<Notification[] | null>(null);
  const [onlyUnread, setOnlyUnread] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () => inboxApi.list().then((b) => { setItems(b.items); setUnread(b.unread); setError(null); }).catch((e) => setError(errMsg(e)));
  useEffect(() => {
    if (!props.visible) return;
    load();
    const h = setInterval(load, POLL_MS);
    return () => clearInterval(h);
  }, [props.visible]);
  const now = Date.now() / 1000;
  const act = async (fn: () => Promise<unknown>) => { try { await fn(); await load(); } catch (e) { app.toast(errMsg(e), "error"); } };
  if (!auth?.server_mode) return <div className="inbox"><p className="muted">{t("Notifications are for server mode, where several people use fbadmin.")}</p></div>;
  const shown = (items ?? []).filter((n) => !onlyUnread || !n.read);
  const unread = (items ?? []).filter((n) => !n.read).length;
  return (
    <div className="inbox">
      <div className="toolbar">
        <strong>{t("Notifications")}</strong>
        <span className="muted">{t("{n} unread", { n: unread })}</span>
        <span className="sep" />
        <label className="check"><input type="checkbox" checked={onlyUnread} onChange={(e) => setOnlyUnread(e.target.checked)} /> {t("Unread only")}</label>
        <button className="btn small" disabled={!unread} onClick={() => act(() => inboxApi.read())}>{t("Mark all read")}</button>
      </div>
      <p className="muted inbox-hint">{t("Write @name in a comment or a change request to tell that user; they are told only about what they may see. You also hear when your change requests are approved, rejected, applied or commented on.")}</p>
      <EmailPrefs />
      {isAdmin(auth) && <AdminSettings />}
      {error && <div className="err">{error}</div>}
      {items && shown.length === 0 && <div className="muted">{onlyUnread ? t("Nothing unread.") : t("No notifications yet.")}</div>}
      {shown.length > 0 && <ul className="inbox-list" aria-label={t("Notifications")}>
        {shown.map((n) => (
          <li key={n.id} className={n.read ? "read" : "unread"}>
            <div className="inbox-main">
              <button className="linkish inbox-title" onClick={() => act(async () => { go(app, n); if (!n.read) await inboxApi.read([n.id]); })}>
                {!n.read && <span className="inbox-dot" aria-hidden="true" />}{n.title}
              </button>
              {n.text && <div className="inbox-text">{n.text}</div>}
              <div className="muted inbox-meta">
                {t("{age} ago", { age: fmtAge(now - n.created_at) })}{n.link.database ? ` · ${n.link.database}` : ""}{!n.read && <span className="sr-only"> · {t("unread")}</span>}
              </div>
            </div>
            <div className="inbox-actions">
              {!n.read && <button className="btn small" onClick={() => act(() => inboxApi.read([n.id]))}>{t("Mark read")}</button>}
              <button className="btn small" aria-label={t("Delete the notification")} onClick={() => act(() => inboxApi.remove(n.id))}>{t("Delete")}</button>
            </div>
          </li>
        ))}
      </ul>}
    </div>
  );
}

registerTabKind("inbox", {
  icon: <Bell />,
  render: (_tab, visible) => <InboxTab visible={visible} />,
  same: () => true,
});

registerTopbar({ id: "inbox", render: (app) => <TopbarBell app={app} /> });
