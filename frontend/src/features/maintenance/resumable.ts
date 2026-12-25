// Resumable uploads (roadmap 2.7): a multi-GB backup goes up in chunks. When the connection drops (a VPN that
// reconnects, a laptop that sleeps) the upload waits, asks the server how much arrived and continues from there;
// if the page was closed, choosing the same file again continues the unfinished upload.
import { ApiError, request } from "../../api";
import { t } from "../../i18n";

export interface UploadState {
  id: string; filename: string; size: number; offset: number; complete: boolean; chunk_size: number;
  created: number; updated: number; expires: number;
}

export type UploadStatus =
  | { phase: "uploading"; sent: number; total: number; resumedAt?: number }
  | { phase: "waiting"; sent: number; total: number; retryIn: number; reason: string };

/** The same file, chosen again (name, size and modification time). */
export const fingerprint = (f: File) => `${f.name}|${f.size}|${f.lastModified}`;

/** An unfinished upload of this file on the server, if any. */
export async function findUnfinished(file: File): Promise<UploadState | null> {
  const found = await request<UploadState[]>("GET", `/api/uploads?fingerprint=${encodeURIComponent(fingerprint(file))}`);
  return found.find((u) => u.size === file.size && !u.complete) ?? found.find((u) => u.size === file.size) ?? null;
}

export const discardUpload = (id: string) => request<void>("DELETE", `/api/uploads/${encodeURIComponent(id)}`);

class Transient extends Error {}

const STALL_MS = 60_000; // no progress for this long: the connection is gone even if the browser has not said so
const backoff = (n: number) => Math.min(30, 2 ** Math.min(n, 5)); // 1, 2, 4 ... 30 s

function sendChunk(id: string, offset: number, blob: Blob, onBytes: (n: number) => void, signal: AbortSignal): Promise<UploadState> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", `/api/uploads/${encodeURIComponent(id)}?offset=${offset}`);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    const csrf = document.cookie.match(/(?:^|; )fbadmin_csrf=([^;]+)/);
    if (csrf) xhr.setRequestHeader("X-CSRF-Token", decodeURIComponent(csrf[1]));
    let stall = window.setTimeout(() => xhr.abort(), STALL_MS);
    const done = () => { window.clearTimeout(stall); signal.removeEventListener("abort", onAbort); };
    const onAbort = () => xhr.abort();
    signal.addEventListener("abort", onAbort);
    xhr.upload.onprogress = (e) => {
      window.clearTimeout(stall);
      stall = window.setTimeout(() => xhr.abort(), STALL_MS);
      onBytes(e.loaded);
    };
    xhr.onload = () => {
      done();
      let data: any = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) return resolve(data as UploadState);
      if (xhr.status === 409 || xhr.status >= 500 || xhr.status === 0) return reject(new Transient(String(xhr.status)));
      const detail = typeof data.detail === "string" ? data.detail : data.detail?.message ?? xhr.statusText;
      reject(new ApiError(xhr.status, detail, data.code));
    };
    xhr.onerror = () => { done(); reject(new Transient("network")); };
    xhr.onabort = () => { done(); reject(signal.aborted ? new DOMException("Stopped", "AbortError") : new Transient("stalled")); };
    xhr.send(blob);
  });
}

function sleep(seconds: number, signal: AbortSignal, onTick: (left: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    let left = seconds;
    onTick(left);
    const timer = window.setInterval(() => {
      left -= 1;
      onTick(left);
      if (left <= 0) finish();
    }, 1000);
    const online = () => finish(); // the network is back: try at once
    const abort = () => { cleanup(); reject(new DOMException("Stopped", "AbortError")); };
    function cleanup() {
      window.clearInterval(timer);
      window.removeEventListener("online", online);
      signal.removeEventListener("abort", abort);
    }
    function finish() { cleanup(); resolve(); }
    window.addEventListener("online", online);
    signal.addEventListener("abort", abort);
  });
}

/** Upload ``file`` (continuing an unfinished upload of it) and return the complete upload's id. */
export async function resumableUpload(file: File, onStatus: (s: UploadStatus) => void, signal: AbortSignal): Promise<string> {
  let up = await findUnfinished(file).catch(() => null);
  const resumedAt = up && up.offset > 0 ? up.offset : undefined;
  if (!up) up = await request<UploadState>("POST", "/api/uploads", { filename: file.name, size: file.size, fingerprint: fingerprint(file) });
  let offset = up.offset;
  const chunk = up.chunk_size || 8 * 1024 * 1024;
  let failures = 0;
  while (offset < file.size) {
    if (signal.aborted) throw new DOMException("Stopped", "AbortError");
    const base = offset;
    onStatus({ phase: "uploading", sent: offset, total: file.size, resumedAt });
    try {
      const st = await sendChunk(up.id, offset, file.slice(offset, Math.min(file.size, offset + chunk)),
        (n) => onStatus({ phase: "uploading", sent: base + n, total: file.size, resumedAt }), signal);
      offset = st.offset;
      failures = 0;
    } catch (e) {
      if (!(e instanceof Transient)) throw e;
      // the connection dropped: wait, then ask the server how much arrived
      for (;;) {
        failures += 1;
        const reason = !navigator.onLine ? t("No network connection") : t("The connection to the server was lost");
        await sleep(backoff(failures), signal, (left) => onStatus({ phase: "waiting", sent: offset, total: file.size, retryIn: left, reason }));
        try {
          offset = (await request<UploadState>("GET", `/api/uploads/${encodeURIComponent(up.id)}`, undefined, false)).offset;
          break;
        } catch (err) {
          if (err instanceof ApiError && err.status === 404) {
            throw new Error(t("The unfinished upload is gone from the server (it expired or was discarded): start again"));
          }
          if (err instanceof ApiError && err.status > 0 && err.status < 500 && err.status !== 409) throw err;
        }
      }
    }
  }
  onStatus({ phase: "uploading", sent: file.size, total: file.size, resumedAt });
  return up.id;
}
