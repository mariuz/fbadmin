/** SSH tunnel settings of a server (milestone 2.8): the SSH section of the server dialog. */
import { useState } from "react";
import { request } from "../../api";
import { errMsg } from "../../context";
import { t } from "../../i18n";
import type { Server, SshConfig } from "../../types";
import { getAuth } from "../security/state";

export interface SshSecret {
  password?: string;
  key?: string;
  passphrase?: string;
}

export interface SshState {
  enabled: boolean;
  config: SshConfig;
  secret: SshSecret;
}

interface SshTestResult {
  host_key: string | null;
  firebird_reachable: boolean;
  error: string | null;
}

export const sshApi = {
  test: (body: { host: string; port: number; ssh: SshConfig; ssh_secret?: SshSecret; server_id?: string }) =>
    request<SshTestResult>("POST", "/api/servers/ssh-test", body),
};

export function initialSsh(s?: Server): SshState {
  return {
    enabled: !!s?.ssh,
    config: s?.ssh ?? { enabled: true, host: "", port: 22, user: "", auth: "key", host_key: "" },
    secret: {},
  };
}

/** The `ssh` and `ssh_secret` fields of a server create/update request. */
export function sshBody(state: SshState, existing?: Server): Record<string, unknown> {
  if (!state.enabled) return existing?.ssh ? { ssh: null } : {};
  const secret = Object.fromEntries(Object.entries(state.secret).filter(([, v]) => v));
  return { ssh: state.config, ...(Object.keys(secret).length ? { ssh_secret: secret } : {}) };
}

/** Rows for the `.form` grid of the server dialog. */
export function SshFields(props: {
  state: SshState;
  onChange: (s: SshState) => void;
  server?: Server;
  /** Firebird host and port as entered in the dialog (as seen from the SSH host). */
  target: { host: string; port: number };
}) {
  const { state, onChange, server } = props;
  const c = state.config;
  const setC = (patch: Partial<SshConfig>) => onChange({ ...state, config: { ...c, ...patch } });
  const setS = (patch: SshSecret) => onChange({ ...state, secret: { ...state.secret, ...patch } });
  const [test, setTest] = useState<{ busy?: boolean; text?: string; ok?: boolean; hostKey?: string | null }>({});
  const serverMode = !!getAuth()?.server_mode;
  const stored = !!server?.has_ssh_secret;
  const runTest = async () => {
    setTest({ busy: true });
    try {
      const secret = Object.fromEntries(Object.entries(state.secret).filter(([, v]) => v));
      const r = await sshApi.test({ host: props.target.host, port: props.target.port, ssh: c, ssh_secret: secret, server_id: server?.id });
      setTest({
        ok: r.firebird_reachable,
        hostKey: r.host_key,
        text: r.error ?? t("SSH works and the SSH host reaches {target}", { target: `${props.target.host}:${props.target.port}` }),
      });
    } catch (e) {
      setTest({ ok: false, text: errMsg(e) });
    }
  };
  return (
    <>
      <span />
      <label className="check" title={t("For a Firebird port that is only open on the server itself or behind a bastion host")}>
        <input type="checkbox" checked={state.enabled} onChange={(e) => onChange({ ...state, enabled: e.target.checked })} /> {t("Connect through an SSH tunnel")}
      </label>
      {state.enabled && <>
        <span />
        <span className="muted" style={{ fontSize: 12 }}>{t("Host and port above are then as seen from the SSH host, e.g. localhost and 3050.")}</span>
        <label className="l" htmlFor="ssh-host">{t("SSH host")}</label>
        <input id="ssh-host" className="text" value={c.host} placeholder="bastion.example.com" onChange={(e) => setC({ host: e.target.value })} />
        <label className="l" htmlFor="ssh-port">{t("SSH port")}</label>
        <input id="ssh-port" className="text" type="number" value={c.port} onChange={(e) => setC({ port: Number(e.target.value) })} />
        <label className="l" htmlFor="ssh-user">{t("SSH user")}</label>
        <input id="ssh-user" className="text" value={c.user} onChange={(e) => setC({ user: e.target.value })} />
        <label className="l" htmlFor="ssh-auth">{t("SSH authentication")}</label>
        <select id="ssh-auth" className="text" value={c.auth} onChange={(e) => setC({ auth: e.target.value as SshConfig["auth"] })}>
          <option value="key">{t("Private key")}</option>
          <option value="password">{t("Password")}</option>
          {(!serverMode || c.auth === "agent") && <option value="agent">{t("SSH agent")}</option>}
        </select>
        {c.auth === "password" && <>
          <label className="l" htmlFor="ssh-password">{t("SSH password")}</label>
          <input id="ssh-password" className="text" type="password" autoComplete="new-password" value={state.secret.password ?? ""}
            placeholder={stored ? t("(unchanged)") : ""} onChange={(e) => setS({ password: e.target.value })} />
        </>}
        {c.auth === "key" && <>
          <label className="l" htmlFor="ssh-key">{t("Private key")}</label>
          <textarea id="ssh-key" className="text mono" rows={4} spellCheck={false} value={state.secret.key ?? ""}
            placeholder={stored ? t("(unchanged)") : "-----BEGIN OPENSSH PRIVATE KEY-----"} onChange={(e) => setS({ key: e.target.value })} />
          <label className="l" htmlFor="ssh-passphrase">{t("Key passphrase")}</label>
          <input id="ssh-passphrase" className="text" type="password" autoComplete="new-password" value={state.secret.passphrase ?? ""}
            placeholder={stored ? t("(unchanged)") : t("if the key has one")} onChange={(e) => setS({ passphrase: e.target.value })} />
        </>}
        {c.auth === "agent" && <>
          <span />
          <span className="muted" style={{ fontSize: 12 }}>{t("Uses the keys loaded in the SSH agent of the user running fbadmin.")}</span>
        </>}
        <label className="l" htmlFor="ssh-hostkey">{t("SSH host key")}</label>
        <div style={{ display: "flex", gap: 6 }}>
          <input id="ssh-hostkey" className="text mono" value={c.host_key} placeholder={t("pinned at the first connection")}
            onChange={(e) => setC({ host_key: e.target.value.trim() })} />
          {c.host_key && <button type="button" className="btn" onClick={() => setC({ host_key: "" })}>{t("Clear")}</button>}
        </div>
        <span />
        <div>
          <button type="button" className="btn" disabled={test.busy || !c.host || !c.user} onClick={runTest}>{t("Test SSH")}</button>
          {test.text && <span className={test.ok ? "ok" : "err"} role="status" style={{ marginLeft: 8 }}>{test.text}</span>}
          {test.hostKey && !c.host_key && (
            <div style={{ marginTop: 4, fontSize: 12 }}>
              {t("Host key")}: <code>{test.hostKey}</code>{" "}
              <button type="button" className="btn small" onClick={() => setC({ host_key: test.hostKey! })}>{t("Pin")}</button>
            </div>
          )}
        </div>
      </>}
    </>
  );
}
