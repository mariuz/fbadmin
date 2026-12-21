/** Login / server-mode status shared by the auth gate, the user menu and dialogs. */
import { useEffect, useState } from "react";
import { request } from "../../api";
import type { AppApi } from "../../context";

export interface AuthUser {
  id: number;
  username: string;
  role: "admin" | "user";
  email: string | null;
  auth_source: string;
}

export interface VaultStatus {
  enabled: boolean;
  unlocked: boolean;
  login_bound: boolean;
  plaintext_passwords: number;
  /** "master", or the system protecting the key without one ("keyfile", "dpapi", "keyring"), or null (plaintext) */
  protection?: string | null;
  /** where the key is (a key file path, the systemd credential, DPAPI scope, the keychain) */
  protection_detail?: string | null;
  protection_error?: string | null;
}

export interface AuthStatus {
  server_mode: boolean;
  authenticated: boolean;
  needs_setup: boolean;
  auth_sources: Array<{ type: "password" | "oidc" | "proxy"; name: string; title?: string }>;
  user: AuthUser | null;
  vault?: VaultStatus | null;
  audit: boolean;
}

let current: AuthStatus | null = null;
const listeners = new Set<(s: AuthStatus | null) => void>();

export function getAuth(): AuthStatus | null {
  return current;
}

export function setAuth(s: AuthStatus | null) {
  current = s;
  listeners.forEach((l) => l(s));
}

export async function refreshAuth(): Promise<AuthStatus> {
  const s = await request<AuthStatus>("GET", "/api/auth/status", undefined, false);
  setAuth(s);
  return s;
}

export function useAuth(): AuthStatus | null {
  const [s, setS] = useState(current);
  useEffect(() => {
    listeners.add(setS);
    setS(current);
    return () => { listeners.delete(setS); };
  }, []);
  return s;
}

export const isAdmin = (s: AuthStatus | null = current) => !!s && (!s.server_mode || s.user?.role === "admin");
/** Shared servers exist only in server mode and are managed by admins. */
export const serverMode = (s: AuthStatus | null = current) => !!s?.server_mode;
export const canShareServers = (s: AuthStatus | null = current) => !!s?.server_mode && s.user?.role === "admin";

/** Extra entries of the user menu (two-factor sign-in, API tokens, permissions: features/access). */
export interface UserMenuItem {
  id: string;
  label: () => string;
  show: (s: AuthStatus) => boolean;
  run: (app: AppApi) => void;
  /** shown in the administrators' part of the menu */
  admin?: boolean;
}
export const userMenuItems: UserMenuItem[] = [];
export function registerUserMenuItem(item: UserMenuItem) {
  userMenuItems.push(item);
}
