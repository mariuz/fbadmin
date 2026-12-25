# Security and server mode

fbadmin has two modes:

| | Desktop mode (default) | Server mode (`--server-mode`) |
|---|---|---|
| Users | one local user, no login | fbadmin accounts (admin / user) |
| Server list | `~/.fbadmin/servers.json` | per user `users/<id>/servers.json` + admin-managed `shared_servers.json` |
| Saved Firebird passwords | plain text, or encrypted after you set a master password | always encrypted, per-user key |
| Audit log | off (`FBADMIN_AUDIT=1` turns it on) | on |
| CSRF | cross-site requests refused (`Sec-Fetch-Site` / `Origin`) | plus a per-session token (`X-CSRF-Token`) |

Desktop mode works as before. It binds to `127.0.0.1` and has no login. Do not expose it on a
network. Use server mode for that.

![Login](screenshots/security-login.png)

## Running in server mode

```bash
pip install 'firebird-admin[ldap]'            # the [ldap] extra is only needed for LDAP logins
export FBADMIN_SERVER_MODE=1           # or: fbadmin --server-mode
export FBADMIN_DATA_DIR=/var/lib/fbadmin
fbadmin --host 0.0.0.0 --port 5050 --no-browser
```

On the first visit, fbadmin asks you to create the initial administrator. To create it without
the web form (for containers, for example), set `FBADMIN_ADMIN_EMAIL` (or `FBADMIN_ADMIN_USERNAME`)
and `FBADMIN_ADMIN_PASSWORD`. The account is created at startup if no user exists yet. Or point
`FBADMIN_ADMIN_FILE` at a file with `username=`, `email=` and `password=` lines (values in double quotes are taken
literally): fbadmin creates the account from it and **deletes the file** once an account exists. The
[Windows server MSI](admin/service.md) writes such a file from its `ADMIN_USER` / `ADMIN_PASSWORD` properties.

If the data directory already contains a desktop `servers.json`, the first administrator
inherits it. The file is moved to `users/1/servers.json`, and the saved passwords are encrypted
the first time that administrator logs in.

### Users and roles

* **admin**: manages fbadmin users (top bar → user menu → *Manage users*), shared servers and the
  *Audit log*.
* **user**: has their own server list and sees the shared servers.

Each user has their own connections, Query Tool sessions and background jobs. One user cannot
reach another user's session IDs.

Two-factor sign-in, API tokens for scripts, and per-database and per-object permissions are
described in [Two-factor sign-in, API tokens and permissions](PERMISSIONS.md).

**Shared servers.** When an admin ticks *Shared with all fbadmin users* in the server dialog, every
user sees that registration. Only admins can change it. Passwords are never shared: each user
enters their own Firebird password, which stays in memory or is saved encrypted in that user's own
file.

### Sessions, cookies and CSRF

* The session cookie `fbadmin_session` is `HttpOnly`, `SameSite=Lax` and `Secure` over HTTPS
  (`FBADMIN_COOKIE_SECURE=auto|true|false`).
* Sessions live in memory. Restarting fbadmin logs everybody out and locks every vault. Defaults:
  8 h lifetime (`FBADMIN_SESSION_LIFETIME`) and 1 h idle timeout (`FBADMIN_SESSION_IDLE`), in
  seconds.
* CSRF uses a double-submit token. The `fbadmin_csrf` cookie, which is readable by the page and
  `SameSite=Strict`, must be echoed in the `X-CSRF-Token` header of every POST/PUT/DELETE, and it
  must match the session. Requests a browser marks as cross-site are refused in both modes.
* Every response carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and
  `Referrer-Policy: same-origin`.

### Rate and size limits (server mode)

| Variable | Default | Meaning |
|---|---|---|
| `FBADMIN_LOGIN_RATE` | `5/300` | failed logins per client IP and per user name in 300 s; then HTTP 429 with `Retry-After` |
| `FBADMIN_RATE_LIMIT` | `1200/60` | API requests per user per minute (`0` disables) |
| `FBADMIN_MAX_REQUEST_SIZE` | `16777216` | maximum request body in bytes (HTTP 413); restore uploads and data import files are streamed to disk and exempt (they are bounded by `FBADMIN_MAX_UPLOAD_BYTES` and the free space, see [Configuration](admin/configuration.md)) |

Password verification takes the same time whether or not the user name exists.

## Authentication backends

Choose the backends with `FBADMIN_AUTH_SOURCES`, a comma-separated list (default `internal`):
`internal`, `ldap`, `oidc`, `proxy`. Accounts for external backends are created on first login
with the role `user` (set `FBADMIN_AUTO_CREATE_USERS=0` to require an admin to create them first).
A user name belongs to a single backend.

You can also put the settings in a JSON file: `FBADMIN_AUTH_CONFIG`, by default
`<data_dir>/auth.json`. It uses the variable names in lower case, without the `FBADMIN_` prefix,
plus the sections shown below. Environment variables override the file.

### Internal

Passwords are hashed with Argon2id (m=19 MiB, t=2, p=1). If `argon2-cffi` is missing, scrypt is
used instead. Passwords need at least 8 characters.

### LDAP (`pip install 'firebird-admin[ldap]'`)

```bash
FBADMIN_AUTH_SOURCES=internal,ldap
FBADMIN_LDAP_URL=ldaps://ldap.example.org
# a) simple bind with a DN template
FBADMIN_LDAP_USER_DN_TEMPLATE="uid={username},ou=people,dc=example,dc=org"
# b) or search + bind
FBADMIN_LDAP_BASE_DN="dc=example,dc=org"
FBADMIN_LDAP_SEARCH_FILTER="(uid={username})"        # or (sAMAccountName={username}) for AD
FBADMIN_LDAP_BIND_DN="cn=fbadmin,ou=services,dc=example,dc=org"
FBADMIN_LDAP_BIND_PASSWORD=...
# optional
FBADMIN_LDAP_START_TLS=1
FBADMIN_LDAP_EMAIL_ATTRIBUTE=mail
FBADMIN_LDAP_ADMIN_GROUP="cn=dba,ou=groups,dc=example,dc=org"   # members become fbadmin admins
```

User names are escaped for DNs and filters. An empty password is always rejected, because it
would otherwise be an anonymous bind.

### OAuth2 / OpenID Connect

fbadmin uses the authorization code flow with PKCE. For OIDC it reads the endpoints from the
issuer's discovery document. The identity comes from the provider's *userinfo* endpoint, called
over TLS with the access token. Register this redirect URI with the provider:

```
https://fbadmin.example.org/api/auth/oidc/<name>/callback
```

Set `FBADMIN_PUBLIC_URL=https://fbadmin.example.org` when fbadmin cannot work out its own public
URL, for example behind a proxy.

```json
{
  "server_mode": true,
  "auth_sources": "internal,oidc",
  "oidc": [
    {"name": "google", "client_id": "...", "client_secret": "...", "allowed_domains": ["example.org"]},
    {"name": "github", "client_id": "...", "client_secret": "...", "admin_users": ["octocat"]},
    {"name": "keycloak", "issuer": "https://sso.example.org/realms/main", "client_id": "fbadmin",
     "client_secret": "...", "admin_groups": ["fbadmin-admins"]},
    {"name": "entra", "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
     "client_id": "...", "client_secret": "..."}
  ]
}
```

The presets `google`, `github`, `keycloak` and `entra` fill in endpoints, scopes and the claim used
as the user name:

* GitHub is plain OAuth2. Its user name is the `login` claim.
* Entra ID uses `preferred_username`.
* Every other provider uses `email`.

Override these with `username_claim`, `email_claim`, `groups_claim`, `scope`, or the three
`*_endpoint` keys. `admin_groups` and `admin_users` decide who becomes an admin.
`allowed_domains` limits sign-in to verified e-mail addresses in those domains. The same list can
be passed as JSON in `FBADMIN_OIDC_PROVIDERS`.

### Reverse-proxy header

Use this when an authenticating proxy (oauth2-proxy, Authelia, mod_auth_openidc, ...) sits in
front of fbadmin:

```bash
FBADMIN_AUTH_SOURCES=proxy
FBADMIN_TRUSTED_PROXIES=10.0.0.5/32          # only these peers may set the header
FBADMIN_PROXY_HEADER=X-Forwarded-User        # default
FBADMIN_PROXY_ADMIN_GROUPS=dba               # optional, matched against X-Forwarded-Groups
```

fbadmin trusts the header only when the TCP peer is in `FBADMIN_TRUSTED_PROXIES`, which defaults
to localhost. Make sure clients cannot reach fbadmin directly.

## Disconnect

**Disconnect** on a server or database ends access to it from the browser until you choose **Connect**:

* its connections and Query Tool sessions are closed, its tabs are closed and its tree node is collapsed;
* requests from the UI that need it are refused (HTTP 409, `disconnected`) instead of reconnecting silently,
  and the UI shows a Connect dialog: it asks for the password unless the password is saved;
* disconnecting a server forgets a password typed for this session (a saved password stays saved).
  Unchecking **Save password** removes the saved password at once; it stays usable for the current
  session only, so the next **Connect** after **Disconnect** asks for it ([#21](https://github.com/mariuz/fbadmin/issues/21)).

fbadmin starts with every server disconnected (except the embedded engine's *Local databases*, which has no
credentials). When the last fbadmin browser tab is closed, everything is
disconnected after `FBADMIN_DISCONNECT_ON_CLOSE` seconds (default 15; a reload of the page comes back in
time). Closing the page while a Query Tool has an open transaction asks first. In server mode the state is
kept per fbadmin user.

**A browser that never said goodbye.** A crashed browser, a killed process or a laptop put to sleep cannot
tell fbadmin that its tab closed. Every open tab says it is alive once a minute; a tab not heard from for
`FBADMIN_TAB_TIMEOUT` seconds (default 600; `0` turns it off) is forgotten, and when it was the last one,
everything is disconnected as if it had been closed. The heartbeat does not count as activity: it does not
keep a server-mode login alive past its idle timeout.

**Connect when fbadmin starts** (desktop mode, in the server's dialog) connects the server when the UI starts:
when fbadmin starts, and when a tab opens after everything was disconnected because the last tab closed. It
needs the password to be saved; without one, the server asks for it as usual. A reload or a second tab
doesn't connect it again after you disconnected it. Server mode ignores the setting.

This protects the next person at the same browser. It is not an access control against someone who can
send requests to fbadmin themselves: background work (schedules, alerts, monitoring history) and the command
line / API tokens are not affected. In desktop mode, anyone who can reach the page is the local user; use a
master password with locking (below) or server mode to protect saved passwords.

## Master password: encrypted saved passwords

Saved Firebird passwords are encrypted with **AES-256-GCM** using a random 256-bit data key, and
each value is bound to its server ID. The data key is stored wrapped (AES-GCM) under a key derived
from the master password with **Argon2id**. Changing the master password only re-wraps the data
key. In `servers.json`, an encrypted value looks like `"password": "fbenc:v1:..."`.

* **Desktop mode and the fbadmin Server service** (single-user: `SERVER_MODE` off). Without a master
  password, the data key is protected by the system instead (see the next section), so saved passwords
  are encrypted and still usable without anybody present. A master password is optional on top: open the
  user menu and choose *Set master password*. It takes over the same data key, wrapped in
  `master_key.json`. After a restart, saved passwords are locked: the first connection that needs one
  asks for the master password, and the API answers `401 master_password_required`. You can lock again,
  change the master password, or remove it; removing it hands the key back to the system's protection
  (plain text only where there is none).
* **Server mode.** Encryption is always on. For internal and LDAP users, the key is derived from
  the login password and unlocked at login, so there is no extra prompt. Changing your fbadmin
  password re-wraps it. Users who sign in with OIDC or the proxy set a separate master password
  the first time they save a password. Keys stay in memory only while the user has a session.
* **Forgotten password.** *Reset* forgets every encrypted saved password, which then has to be
  typed again. When an admin sets a new password for a user, that user's saved passwords are
  forgotten too, because the old key cannot be recovered without the old password.

## Saved passwords without a master password

A service can't ask anybody for a master password, and earlier versions kept saved passwords in plain text
in `servers.json` when none was set (`C:\ProgramData\fbadmin\servers.json` for the Windows service).
Anyone who could read that file - administrators, backups of the folder, a support bundle - could read the
Firebird credentials, often `SYSDBA`. Now the data key is wrapped by the first of these that is available,
in `secret_key.json`, and plain-text passwords from older files are encrypted at the first start:

| Protector | Where | Who can unwrap the key |
|---|---|---|
| **Key file** | `FBADMIN_SECRET_KEY_FILE`, or the systemd credential `fbadmin-secret-key`. The deb and rpm packages seal a random key with `systemd-creds encrypt` into `/etc/fbadmin/secret.cred` at install (with the TPM2 chip when there is one, else the host key in `/var/lib/systemd/credential.secret`) and pass it to the service with `LoadCredentialEncrypted=`. Where `systemd-creds` is missing (systemd older than 250) they write a plain `/etc/fbadmin/secret.key` (root only) and use `LoadCredential=`; the next upgrade on a newer systemd seals it. | Whoever can read the key file, which lives outside the data directory: a backup of `/var/lib/fbadmin` alone is useless. A sealed credential can only be opened on that machine (and with its TPM), so even a copy of `/etc/fbadmin` is useless elsewhere. |
| **Windows DPAPI** | Windows: the desktop app and the `NT SERVICE\fbadmin` service. | That Windows account on that machine only (if the account has no user key, any account on the machine). A copy of the folder on another machine can't be read. |
| **System keychain** | The desktop app on macOS and Linux (the builds include `keyring`; `pip install 'firebird-admin[desktop]'` too): macOS Keychain, Secret Service (GNOME Keyring, KWallet). The Flatpak asks for access to `org.freedesktop.secrets`. | The logged-in user, as the keychain decides. |

Without any of them (for example Docker without a key file), passwords stay in plain text as before, the
log says so at start, and *Set master password* says so too. For Docker and Kubernetes, mount a secret
holding 32 random bytes (`openssl rand -base64 32`) and set `FBADMIN_SECRET_KEY_FILE` to its path.
`FBADMIN_SECRET_KEY_PROTECTION=off` turns this off.

What it protects against, and what it doesn't:

* It protects against copies of the data directory (backups, disk images, support bundles) and against
  other accounts on the machine.
* It can't protect against code running as fbadmin's own account, or an administrator who takes over that
  account: the service has to read the passwords on its own. A master password protects against that too,
  at the cost of unlocking after every start (scheduled jobs wait until then). Server mode keeps each user's
  passwords under their own login.
* Back up the key file together with the data directory, but not in the same place. Without the key file,
  or on another Windows machine or account, the saved passwords can't be read. fbadmin then keeps
  the old files as `servers.json.unreadable-<time>` and `secret_key.json.unreadable-<time>`, and asks for
  the passwords again.
* The command-line tools (`fbadmin check`, `backup`...) read the same key: run them as the same account, with
  the same `FBADMIN_SECRET_KEY_FILE`, or give `--password-env`. A sealed `.cred` file can only be opened by root:
  `sudo FBADMIN_DATA_DIR=/var/lib/fbadmin FBADMIN_SECRET_KEY_FILE=/etc/fbadmin/secret.cred fbadmin-server check`.

### The Saved passwords page

*Saved passwords…* in the user menu lists every server with where its Firebird password and SSH secret are
kept: encrypted, in plain text, for this session only, from an environment variable (`password_env` in
`FBADMIN_SERVERS_FILE`), or not saved. It says which protector holds the key (the key file path, the Windows
account, the keychain) and never shows a password. In server mode each user sees their own servers and the
shared ones.

![Saved passwords page](screenshots/saved-passwords.png)

### Rotating the key

*Rotate the key…* on that page (or `POST /api/saved-passwords/rotate`, with `{"password": ...}` when a master
password or a server-mode login protects the key) makes a new random data key, encrypts every saved
password again with it, and protects the new key the same way; the audit log records it. Do it when someone
who could read the old key file, backup or master password no longer should. Backups made before the
rotation stay readable with the old key, so destroy them too if they may have leaked.

To replace the key *file* itself (for example after it was copied), put the new file in place, point
`FBADMIN_SECRET_KEY_FILE` at it and `FBADMIN_SECRET_KEY_FILE_PREVIOUS` at the old one for one start: fbadmin
unwraps the data key with the old file and wraps it with the new one. Moving between protectors (from the
keychain to a key file, say) works the same way: the key is wrapped again with the first available
protector at start.

### Importing FlameRobin's Secret Store

*Import connections* reads FlameRobin connections that keep their password in the Secret Store (the macOS
Keychain, the Windows Credential Manager, libsecret, under `org.flamerobin.FlameRobin:<connection>:<user>`)
when *Include passwords* is on and fbadmin runs as the same user, in desktop mode. Passwords
FlameRobin encrypted with its own master password are not imported.

FlameRobin, for comparison, offers plain-text saved passwords (its default), passwords encrypted with a master
password, and a *Secret Store* mode that keeps the password in the Windows Credential Manager, the macOS
Keychain or libsecret, outside `fr_databases.conf`.

## Read-only servers

Tick *Read-only* in the server dialog to stop accidental changes in production:

1. Every connection fbadmin opens to that server (object explorer, dialogs and Query Tool) uses
   **read-only transactions**. Firebird itself then rejects DML, DDL, GRANTs, and writes hidden in
   procedures or `EXECUTE BLOCK`. Query Tool sessions cannot switch to read-write.
2. Requests are checked before they reach Firebird. Scripts may contain only queries
   (`SELECT`/`WITH`/`EXECUTE PROCEDURE`/`EXECUTE BLOCK` plus session commands). Grid edits, drops,
   create, drop and restore of databases, sweeps, user, role and mapping changes, and other
   state-changing endpoints are refused with `403 {"code": "read_only"}`.

Sequences (`NEXT VALUE FOR`) are non-transactional in Firebird, so a read-only server can still
increment them.

## Audit log

When auditing is on (server mode, or `FBADMIN_AUDIT=1`), fbadmin records every executed non-query
statement in `<data_dir>/fbadmin.db` (SQLite), whether it succeeded or failed. This covers the
Query Tool, the create/alter dialogs, grid edits, drops, COMMIT/ROLLBACK of manual transactions,
maintenance actions, and Firebird user, role and mapping changes. Each entry stores who, when, the
client IP, the server and database, the statement, the result or error, the affected rows and the
duration. `SELECT`s are not logged. Passwords in `CREATE/ALTER USER ... PASSWORD '...'` are
replaced by `***`. Admins can browse and filter the log under user menu → *Audit log*. The API is
`GET /api/admin/audit?q=&username=&success=&category=`.

![Audit log](screenshots/security-audit.png)

### Forwarding to syslog or a webhook

**Forwarding…** on the audit log sends every entry to a central log as well: a syslog server or a
webhook (a SIEM, a log collector, a chat bot). The audit log stays the source. Each destination
remembers the last entry it accepted, and a background thread sends what comes after, in order and
within seconds. A destination that is down gets the entries later, with a growing pause between
attempts (up to 5 minutes). Nothing is lost while it is down or while fbadmin is stopped. The table
shows per destination how many entries were sent, how many are waiting, and the last result or error.
**Test** sends one test entry, **Resend…** sends again from any entry number, and **Pause** stops a
destination without losing its place.

![Audit log forwarding to a webhook](screenshots/audit-forwarding.png)

* **syslog**: RFC 5424 messages over UDP (default port 514), TCP or TLS (6514). TCP and TLS use
  octet-counting framing (RFC 6587), and TLS verifies the server's certificate (with the system's CAs or
  a CA file). The facility is configurable (`local0` by default), the severity is *notice* for
  successful statements and *warning* for failed ones. The structured data `[fbadmin@32473 id= user=
  category= success= server= database= client_ip= token=]` carries who, what and where; the message is
  the whole entry as JSON. Over UDP a very long statement is shortened so the entry fits one datagram
  (`"truncated": true`).
* **webhook**: `POST` of `{"source": "fbadmin", "host": ..., "entries": [...]}`, up to 200 entries per
  request. With a signing secret, `X-Fbadmin-Signature: sha256=<HMAC-SHA256 of the body>` (as for alert
  webhooks). A bearer token is sent as `Authorization: Bearer ...`. Secrets can be `env:NAME`, and the
  API never returns them.

A destination can take only some kinds of entries (DDL, DML, TX, ACTION, SECURITY, OTHER), or only failed
statements, and starts with new entries or with the whole log.

For deployments, destinations can come from the environment (shown as *from the environment*, read-only):

| Variable | |
|---|---|
| `FBADMIN_AUDIT_SYSLOG` | `udp://host:514`, `tcp://host:514` or `tls://host:6514`, optional `?facility=auth&verify=0` |
| `FBADMIN_AUDIT_WEBHOOK` | the webhook URL; `FBADMIN_AUDIT_WEBHOOK_SECRET` and `FBADMIN_AUDIT_WEBHOOK_TOKEN` for the signature and the token |
| `FBADMIN_AUDIT_FORWARD_INTERVAL` | seconds between checks when idle (default 5; new entries are sent at once) |

Several fbadmin processes on one data directory forward once: a file lock picks one of them. The state
of each destination is kept in `<data dir>/audit_forwarding.json`. Adding, changing and removing
destinations is audited (kind SECURITY). The API is `/api/admin/audit/forwarding` (`GET`, `POST`,
`PUT/DELETE /{id}`, `POST /{id}/test`, `POST /{id}/resend {"after_id": n}`), for administrators.

## Firebird connection options

The server dialog has these per-server options:

* **Wire encryption.** This was already available.
* **Wire compression.** zlib, Firebird 3+. It needs firebirdsql 1.5.1 or later with the
  pure-Python driver (earlier versions failed on compressed connections; fbadmin required it).
* **Authentication plugin.** `Srp256` (the default), `Srp` or `Legacy_Auth`. `Legacy_Auth` needs
  `pip install 'firebird-admin[legacy-auth]'`.

![Server options](screenshots/security-server-dialog.png)

## Firebird security management

* **Users, roles & mappings** (right-click a database). This works through SQL in that database's
  security database (`MON$SEC_DATABASE` shows *Default*, *Self* or *Other*), so databases with
  their own security database are managed separately:
  * Users: `CREATE/ALTER/DROP USER`, `USING PLUGIN`, `TAGS (...)`, `GRANT/REVOKE ADMIN ROLE`, and
    `RDB$ADMIN` in this database. The list shows the plugin and tags (`SEC$USER_ATTRIBUTES`).
  * Roles: `CREATE ROLE … SET SYSTEM PRIVILEGES TO …`, `ALTER ROLE … SET/DROP SYSTEM PRIVILEGES`
    (Firebird 4+), and grants with `DEFAULT` and `WITH ADMIN OPTION`. The
    `RDB$ROLES.RDB$SYSTEM_PRIVILEGES` bitmask is decoded per server version.
  * Mappings: local (`RDB$AUTH_MAPPING`) and global (`SEC$GLOBAL_AUTH_MAPPING`) mappings using
    `PLUGIN` (for example `Win_Sspi` trusted authentication), `ANY PLUGIN`, `SERVERWIDE`, `MAPPING`
    or `*`, from users, groups or predefined groups, to a user or a role. Comments on mappings need
    Firebird 5.
  * *Preview SQL* shows the statements before they run.
* **Firebird users (Services API)** (right-click a server). This is gsec-style user management.
  It needs no database connection, and it can target the security database used by a given
  database.

![Firebird users](screenshots/security-fb-users.png)

## Running behind HTTPS

You can terminate TLS in fbadmin itself:

```bash
fbadmin --server-mode --host 0.0.0.0 --port 8443 --ssl-certfile cert.pem --ssl-keyfile key.pem
```

The more common setup is a reverse proxy (nginx, Caddy, Traefik) in front of fbadmin, which
listens on localhost only:

```nginx
server {
    listen 443 ssl http2;
    server_name fbadmin.example.org;
    ssl_certificate     /etc/letsencrypt/live/fbadmin.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/fbadmin.example.org/privkey.pem;
    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 16m;
    location / {
        proxy_pass http://127.0.0.1:5050;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;   # long queries, backups
    }
}
```

```bash
fbadmin --server-mode --host 127.0.0.1 --port 5050 --proxy-headers --forwarded-allow-ips 127.0.0.1
```

`--proxy-headers` makes fbadmin trust `X-Forwarded-Proto` and `X-Forwarded-For` from the proxy.
fbadmin then knows the request came in over HTTPS (so cookies get `Secure`) and logs the real
client IP. Behind a proxy that terminates TLS, you can also set `FBADMIN_COOKIE_SECURE=true`.

## Checklist for a shared deployment

* Run in server mode with HTTPS, on a dedicated data directory owned by the service user. fbadmin
  writes its files with mode 0600.
* Prefer LDAP or OIDC. Keep at least one internal admin for emergencies.
* Mark production servers as read-only, and share them so users enter their own Firebird
  credentials.
* Back up `<data_dir>`. Without the users' passwords, the saved passwords cannot be decrypted.
