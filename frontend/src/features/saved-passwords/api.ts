/** API client: where saved passwords are kept, and key rotation (GET /api/saved-passwords, POST .../rotate). */
import { request } from "../../api";
import type { VaultStatus } from "../security/state";

/** encrypted, plaintext, session (this session only), env (preconfigured: an environment variable),
 *  none (not saved), not_needed (local databases) */
export type KeptAs = "encrypted" | "plaintext" | "session" | "env" | "none" | "not_needed";

export interface SavedPasswordServer {
  server_id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  shared: boolean;
  password: KeptAs;
  /** env: the variable's name */
  password_detail: string | null;
  /** null: the server has no SSH tunnel */
  ssh: KeptAs | null;
}

export interface SavedPasswords extends VaultStatus {
  server_mode: boolean;
  servers: SavedPasswordServer[];
  counts: Record<"encrypted" | "plaintext" | "session" | "env", number>;
}

export const savedPasswordsApi = {
  get: () => request<SavedPasswords>("GET", "/api/saved-passwords"),
  rotate: (password?: string) => request<SavedPasswords & { rotated: number }>("POST", "/api/saved-passwords/rotate",
    { password: password || null }),
};
