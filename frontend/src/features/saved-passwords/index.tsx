/**
 * Saved passwords: where each server's Firebird password and SSH secret are kept (encrypted, in plain text, only
 * for this session, from an environment variable), how the key is protected (master password, login, key file,
 * Windows DPAPI, system keychain), and key rotation. Nothing secret is shown. Opened from the user menu.
 * See docs/SECURITY.md.
 */
import { useEffect, useState } from "react";
import { registerTabKind } from "../../registry";
import { IconKey, IconRefresh } from "../../components/Icons";
import { N_, t } from "../../i18n";
import { useApp } from "../../context";
import { registerUserMenuItem } from "../security/state";
import { VaultDialog } from "../security/VaultDialog";
import { Section, useBusy } from "../maintenance/common";
import { savedPasswordsApi, type KeptAs, type SavedPasswords } from "./api";
import "../maintenance/maintenance.css";
import "./saved-passwords.css";

const KEPT: Record<KeptAs, { label: string; cls: string }> = {
  encrypted: { label: N_("encrypted"), cls: "finished" },
  plaintext: { label: N_("plain text"), cls: "failed" },
  session: { label: N_("this session only"), cls: "running" },
  env: { label: N_("environment variable"), cls: "running" },
  none: { label: N_("not saved"), cls: "cancelled" },
  not_needed: { label: N_("not needed"), cls: "cancelled" },
};

const PROTECTION: Record<string, string> = {
  master: N_("Saved passwords are encrypted (AES-256-GCM) with a key protected by your master password."),
  keyfile: N_("Saved passwords are encrypted (AES-256-GCM) with a key protected by a key file outside fbadmin's data folder."),
  dpapi: N_("Saved passwords are encrypted (AES-256-GCM) with a key Windows protects (DPAPI)."),
  keyring: N_("Saved passwords are encrypted (AES-256-GCM) with a key kept in the system keychain."),
};

function Kept(props: { v: KeptAs | null; detail?: string | null }) {
  if (props.v === null) return <span className="muted">—</span>;
  const k = KEPT[props.v];
  return <><span className={"pill " + k.cls}>{t(k.label)}</span>{props.detail && <> <code>{props.detail}</code></>}</>;
}

function SavedPasswordsPanel(props: { visible: boolean }) {
  const app = useApp();
  const { busy, error, run } = useBusy();
  const [st, setSt] = useState<SavedPasswords | null>(null);
  const [pw, setPw] = useState("");
  const [confirming, setConfirming] = useState(false);
  const load = async () => setSt(await savedPasswordsApi.get());
  useEffect(() => { if (props.visible) run(load); }, [props.visible]);

  if (!st) return <div className="mt-body">{error ? <div className="err" role="alert">{error}</div> : <span className="muted">{t("Loading…")}</span>}</div>;

  const master = st.protection === "master";
  const needsPassword = master && st.enabled;  // server mode with a login-bound key: the login password
  const rotate = () => run(async () => {
    const r = await savedPasswordsApi.rotate(needsPassword ? pw : undefined);
    setSt(r);
    setPw("");
    setConfirming(false);
    app.toast(t("New key: {n} saved password(s) encrypted again", { n: r.rotated }));
  });
  const openVault = () => app.showDialog(<VaultDialog manage onDone={(ok) => { app.showDialog(null); if (ok) run(load); }} />);

  return (
    <div className="mt-body saved-passwords">
      <Section wide title={t("How saved passwords are kept")}
        right={<button className="btn small" onClick={() => run(load)} aria-label={t("Refresh")} title={t("Refresh")}><IconRefresh size={12} /></button>}>
        {st.protection ? (
          <p>{t(PROTECTION[st.protection] ?? PROTECTION.keyfile)}{st.protection_detail && <> <span className="muted">({st.protection_detail})</span></>}</p>
        ) : (
          <p className="warn">{t("Saved passwords are stored in plain text: anyone who can read fbadmin's data folder, or a backup of it, can read them. Set a master password, or FBADMIN_SECRET_KEY_FILE.")}</p>
        )}
        {st.protection_error && <p className="warn" role="status">{st.protection_error}</p>}
        {st.protection && st.protection !== "master" && (
          <p className="muted">{t("This protects copies of the data folder and other accounts on this computer, not programs running as fbadmin's own account. A master password protects against those too, but has to be entered after each start.")}</p>
        )}
        {!st.server_mode && <button className="btn" onClick={openVault}>{st.enabled ? t("Master password…") : t("Set master password…")}</button>}
      </Section>

      <Section wide title={t("Servers")}
        hint={t("{encrypted} encrypted, {plaintext} in plain text, {session} for this session only, {env} from environment variables.",
          { encrypted: st.counts.encrypted, plaintext: st.counts.plaintext, session: st.counts.session, env: st.counts.env })}>
        {st.servers.length === 0 ? <p className="muted">{t("No servers registered.")}</p> : (
          <table className="grid sp-table">
            <thead><tr><th scope="col">{t("Server")}</th><th scope="col">{t("Host")}</th><th scope="col">{t("User")}</th>
              <th scope="col">{t("Firebird password")}</th><th scope="col">{t("SSH secret")}</th></tr></thead>
            <tbody>
              {st.servers.map((s) => (
                <tr key={s.server_id}>
                  <td>{s.name}{s.shared && <> <span className="pill">{t("shared")}</span></>}</td>
                  <td><code>{s.host}{s.port !== 3050 ? `/${s.port}` : ""}</code></td>
                  <td>{s.user}</td>
                  <td><Kept v={s.password} detail={s.password_detail} /></td>
                  <td><Kept v={s.ssh} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {st.protection && (!master || st.enabled) && (
        <Section wide title={t("Rotate the key")}
          hint={t("Encrypts every saved password again with a new random key and protects the new key the same way. Do it when someone who could read the old key file, backup or master password no longer should.")}>
          {!confirming ? (
            <button className="btn" disabled={busy || (master && !st.unlocked)} onClick={() => setConfirming(true)}>{t("Rotate the key…")}</button>
          ) : (
            <form className="sp-rotate" onSubmit={(e) => { e.preventDefault(); rotate(); }}>
              {needsPassword && (
                <label>{st.login_bound ? t("Your fbadmin password") : t("Master password")}
                  <input className="text" type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} /></label>
              )}
              <button className="btn primary" type="submit" disabled={busy || (needsPassword && !pw)}>{t("Rotate")}</button>
              <button className="btn" type="button" onClick={() => { setConfirming(false); setPw(""); }}>{t("Cancel")}</button>
            </form>
          )}
          {master && !st.unlocked && <p className="muted">{t("Unlock saved passwords first.")}</p>}
          <p className="muted">{t("Backups made before the rotation stay readable with the old key file or master password, so destroy those too if they may have leaked.")}</p>
        </Section>
      )}
      {error && <div className="err" role="alert">{error}</div>}
    </div>
  );
}

registerTabKind("saved-passwords", {
  icon: <IconKey size={13} />,
  render: (_tab, visible) => <SavedPasswordsPanel visible={visible} />,
  same: (a, b) => a.kind === b.kind,
});

registerUserMenuItem({
  id: "saved-passwords",
  label: () => t("Saved passwords…"),
  show: () => true,
  run: (app) => app.openTab({ kind: "saved-passwords", title: t("Saved passwords") }),
});
