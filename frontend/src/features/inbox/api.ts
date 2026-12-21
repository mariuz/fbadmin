/** Personal notifications (backend: fbadmin/inbox.py, api/inbox.py). */
import { request } from "../../api";

export interface InboxLink {
  type: "object" | "notebook" | "change" | "unused-indices"; server_id?: string; database_id?: string; database?: string;
  otype?: string; name?: string | null; schema?: string | null; comment_id?: string; notebook_id?: string;
  change_id?: string; number?: number;
}
export interface Notification {
  id: string; kind: "mention" | "change" | "reminder"; title: string; text: string; by: string | null; link: InboxLink;
  created_at: number; read: boolean;
}
export interface Inbox { enabled: boolean; items: Notification[]; unread: number }
export interface InboxPrefs { enabled: boolean; email: boolean; email_available: boolean; address: string | null }
export interface InboxSettings { email_channel: string | null; email_ready: boolean }

export const inboxApi = {
  list: (unread = false) => request<Inbox>("GET", `/api/inbox?limit=200${unread ? "&unread=true" : ""}`),
  read: (ids?: string[]) => request<{ marked: number; unread: number }>("POST", "/api/inbox/read", { ids: ids ?? null }),
  remove: (id: string) => request<void>("DELETE", `/api/inbox/${encodeURIComponent(id)}`),
  prefs: () => request<InboxPrefs>("GET", "/api/inbox/prefs"),
  setPrefs: (email: boolean) => request<InboxPrefs>("PUT", "/api/inbox/prefs", { email }),
  users: (q: string) => request<string[]>("GET", `/api/inbox/users?q=${encodeURIComponent(q)}`),
  settings: () => request<InboxSettings>("GET", "/api/inbox/settings"),
  setSettings: (email_channel: string | null) => request<InboxSettings>("PUT", "/api/inbox/settings", { email_channel }),
};

/** Unread count, shared by the bell and the inbox tab. */
type Listener = (n: number) => void;
const listeners = new Set<Listener>();
let unread = 0;
export function setUnread(n: number) { unread = n; listeners.forEach((l) => l(n)); }
export function onUnread(l: Listener): () => void { listeners.add(l); l(unread); return () => { listeners.delete(l); }; }
