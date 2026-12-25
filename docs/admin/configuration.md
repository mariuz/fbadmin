# Configuration

fbadmin is configured with command-line options, environment variables and, optionally, a configuration file
(`fbadmin.toml`, see [Running as a service](service.md#the-configuration-file)): command-line options win over
environment variables, which win over the file.

## Command line

```text
fbadmin [serve] [--config PATH] [--host HOST] [--port PORT] [--no-browser] [--reload]
        [--log-level {critical,error,warning,info,debug}] [--log-format {text,json}] [--log-file PATH]
        [--server-mode] [--ssl-certfile PEM --ssl-keyfile PEM] [--proxy-headers] [--forwarded-allow-ips IPS]
fbadmin-desktop [--port PORT] [--browser] [--log-level LEVEL]
```

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `FBADMIN_DATA_DIR` | `~/.fbadmin` | Data directory (`servers.json`, mode 0600) |
| `FBADMIN_HOST` / `FBADMIN_PORT` | `127.0.0.1` / `5050` | Bind address |
| `FBADMIN_CONFIG` | `<data dir>/fbadmin.toml` when it exists | Configuration file ([format](service.md#the-configuration-file)) |
| `FBADMIN_OPEN_BROWSER` | `1` | `0`: do not open a browser window at start (`--no-browser`) |
| `FBADMIN_SSL_CERTFILE` / `FBADMIN_SSL_KEYFILE` | | Serve HTTPS with these PEM files (`--ssl-certfile`, `--ssl-keyfile`) |
| `FBADMIN_PROXY_HEADERS` / `FBADMIN_FORWARDED_ALLOW_IPS` | `0` / `127.0.0.1` | Trust `X-Forwarded-*` from these proxies (`--proxy-headers`) |
| `FBADMIN_ADMIN_FILE` | | Server mode: a one-time file with the first administrator (`username=`, `password=` lines), deleted once an account exists ([Security](../SECURITY.md)) |
| `FBADMIN_SHUTDOWN_TIMEOUT` | `10` | Seconds a stop (SIGTERM, Ctrl+C, service stop) waits for running requests |
| `FBADMIN_MAX_ROWS` | `1000` | Default row limit per query result |
| `FBADMIN_MCP_WRITES` | `0` | `1`: the MCP tool `run_sql` may commit changes when the assistant asks for `read_only: false` (otherwise MCP SQL is always read-only; [MCP](../MCP.md)) |
| `FBADMIN_SESSION_IDLE_TIMEOUT` | `3600` | Seconds before an idle Query Tool connection is closed |
| `FBADMIN_TRANSACTION_IDLE_TIMEOUT` | `900` | Seconds before an open Query Tool transaction without activity is rolled back; the tab stays connected and is told. `0`: never ([Transactions](../QUERY_TOOL.md#safety-nets)) |
| `FBADMIN_SECRET_KEY_FILE` | — | A file with 32 random bytes (raw, base64 or hex) that encrypts saved passwords when no master password is set; keep it outside the data directory. A `.cred` file is opened with `systemd-creds decrypt` (as root). The deb/rpm packages seal `/etc/fbadmin/secret.cred` with `systemd-creds` and pass it through `LoadCredentialEncrypted=` ([Security](../SECURITY.md#saved-passwords-without-a-master-password)) |
| `FBADMIN_SECRET_KEY_FILE_PREVIOUS` | — | The old key file when replacing it: read once at start to unwrap the key, which is then wrapped with `FBADMIN_SECRET_KEY_FILE` ([Rotating the key](../SECURITY.md#rotating-the-key)) |
| `FBADMIN_SECRET_KEY_PROTECTION` | on | `off`: don't encrypt saved passwords without a master password (Windows DPAPI, key file, system keychain) |
| `FBADMIN_KEYRING` | desktop app | `1`: use the system keychain (`keyring` package) outside the desktop app too; `0`: never |
| `FBADMIN_DEFAULT_AUTOCOMMIT` | `0` | `1`: new Query Tool tabs start with auto-commit on for users who have not chosen in Preferences. Databases tagged production always start off ([Transactions](../QUERY_TOOL.md#transactions)) |
| `FBADMIN_LOG_LEVEL` | `info` | Same as `--log-level` |
| `FBADMIN_LOG_FORMAT` | `text` | `json` for structured logs (same as `--log-format`) |
| `FBADMIN_ACCESS_LOG` | `1` | `0` turns off the per-request log |
| `FBADMIN_RATE_LIMIT` | `0` (off) | API requests per minute per client IP (token bucket, same burst) |
| `FBADMIN_RATE_LIMIT_TRUST_PROXY` | `0` | `1`: identify clients by `X-Forwarded-For` (only behind a trusted proxy) |
| `FBADMIN_MAX_REQUEST_BYTES` | `33554432` (32 MiB) | Maximum request body; larger requests get HTTP 413. `0` = unlimited. Uploads streamed to disk (restore from an upload, data import files) are exempt |
| `FBADMIN_MAX_REQUEST_SIZE` | `16777216` (16 MiB) | Server mode only: maximum body of API requests, checked by the security layer (see [Security](../SECURITY.md)). Uploads streamed to disk are exempt |
| `FBADMIN_MAX_UPLOAD_BYTES` | `0` (no limit) | Maximum size of a restore upload or a data import file. Without a limit, the free space in the data directory bounds them |
| `FBADMIN_UPLOAD_CHUNK_BYTES` | `8388608` (8 MiB) | Size of the chunks a restore upload is sent in (at least 64 KiB): keep it below the request body limit of a proxy in front of fbadmin |
| `FBADMIN_UPLOAD_RESUME_HOURS` | `24` | An unfinished restore upload is deleted after this many hours without a new chunk |
| `FBADMIN_UPLOAD_FREE_MARGIN` | `268435456` (256 MiB) | Free space to keep in the data directory: an upload that would leave less is refused before it starts (HTTP 507), and stopped if the disk fills while it runs |
| `FBADMIN_DISCONNECT_ON_CLOSE` | `15` | Seconds after the last fbadmin browser tab closed before everything is disconnected (a reload comes back in time); `0` turns it off |
| `FBADMIN_TAB_TIMEOUT` | `600` | Seconds without a heartbeat (sent every minute) after which a browser tab counts as gone (a crashed browser); when it was the last tab, everything is disconnected. `0` turns it off |
| `FBADMIN_EXPORT_CONCURRENCY` | `4` | Exports written by the server (very large results) that may run at the same time; each holds an attachment while it streams |
| `FBADMIN_READY_TIMEOUT` | `3` | Seconds each check of `/api/health/ready` may take before it counts as failed (a hung disk) |
| `FBADMIN_READY_SCHEDULER_STALE` | `600` | Seconds without a sign of life from the scheduler after which `/api/health/ready` answers 503 |
| `FBADMIN_META_POOL_SIZE` | `3` | Metadata connections per database (see below) |
| `FBADMIN_DRIVER` | `auto` | Database driver for server connections: `auto` (native `firebird-driver` when a Firebird 4+ client library is available, else pure-Python `firebirdsql`), `native` or `firebirdsql`. Overrides the setting in the UI (see [Drivers](../DRIVERS.md)) |
| `FBADMIN_FBCLIENT` | | Path of `libfbclient` for the native driver (default: the embedded engine's, else the system library path). Overrides the setting in the UI |
| `FBADMIN_UPDATE_CHECK` | `ask` | `off` forbids the opt-in update check (see [Privacy](../PRIVACY.md)) |
| `FBADMIN_SERVERS_FILE` | unset | YAML/JSON file of Firebird servers to register at startup; see [Deployment](deployment.md#preconfigured-servers) |
| `FBADMIN_KUBERNETES` | auto | `off` turns off the [Kubernetes page](../KUBERNETES.md); `on` also uses `$KUBECONFIG` / `~/.kube/config`. Auto: the pod's service account |
| `FBADMIN_KUBECONFIG` / `FBADMIN_KUBE_CONTEXT` | unset | Kubeconfig file (and context) for the Kubernetes page |
| `FBADMIN_K8S_NAMESPACES` | own namespace | Namespaces with Firebird clusters, comma-separated; `*` for all |
| `FBADMIN_AUDIT_SYSLOG` / `FBADMIN_AUDIT_WEBHOOK` | unset | Forward the [audit log](../SECURITY.md#forwarding-to-syslog-or-a-webhook) to syslog (`udp://`, `tcp://`, `tls://host:port`) or a webhook |
| `FBADMIN_BACKUP_KEY` | unset | Backup encryption keys (`fbk1:…`, comma-separated; the first encrypts), see [Backup encryption](../BACKUP_ENCRYPTION_DRILLS.md#keys) |
| `FBADMIN_REPLICATION_CONF` | unset | Server mode: the `replication.conf` files the [replica setup](../REPLICATION.md#writing-replicationconf) may write |
| `FBADMIN_MIGRATIONS_ROOT` | unset | Server mode: [migration](../MIGRATIONS.md#sources) directories on the fbadmin host must be inside it |
| `FBADMIN_PLUGINS` | on | `off` loads no plugins: a safe mode for troubleshooting, also used when generating the API types |

## Logging

Text logs look like `2026-10-18 20:01:02,345 INFO    fbadmin.access: GET /api/servers 200 3.1ms`.
With `--log-format json` every line is one JSON object:

```json
{"ts": "2026-10-18T20:01:02.345+00:00", "level": "info", "logger": "fbadmin.access",
 "msg": "GET /api/servers 200 3.1ms", "method": "GET", "path": "/api/servers",
 "status": 200, "duration_ms": 3.1, "client": "10.0.0.7"}
```

Requests for static assets are logged at `debug` level, server errors (5xx) at `error`.
Query text and parameters are never logged.

The log goes to standard error. `--log-file PATH` (`FBADMIN_LOG_FILE`) also writes it to a file, in the same
format; a relative path is in the data directory. The file is rotated when it reaches `FBADMIN_LOG_MAX_BYTES`
(default 10 MiB), keeping `FBADMIN_LOG_BACKUPS` old files (default 5: `fbadmin.log.1` … `fbadmin.log.5`).

## Request limits

The rate limiter and the body size limit are generic and apply to every API request
(login throttling in server mode is separate). A rejected request gets HTTP 429 with a
`Retry-After` header (`/api/health` and `/api/health/ready` are never throttled, so probes keep working), or HTTP 413, and a JSON body with `code` `rate_limited` or
`request_too_large`. The UI polls a few endpoints every few seconds per open tab, so keep
the rate limit well above 60 requests per minute per user.

## Metadata connections

The object explorer, dashboards, DDL and the data grid share a small pool of
connections per database (`FBADMIN_META_POOL_SIZE`). The first connection is used
whenever it is free; extra ones open only while it is busy (a slow DDL extraction, a big
`MON$` query) and close again after two idle minutes. Every Query Tool tab has its own
connection, separate from the pool.

## Database driver

The **Database driver** setting (user menu → *Database driver…*, administrators only in
server mode) chooses the driver for every server connection (object explorer, Query Tool,
create/drop database and the Services API):

- **Automatic** (default): [`firebird-driver`](https://pypi.org/project/firebird-driver/) on
  top of the Firebird client library when a **Firebird 4 or newer** client is available,
  otherwise the pure-Python `firebirdsql`. The panel and the startup log say which one is in
  use and why;
- **Native**: always `firebird-driver` (refused when it cannot be used);
- **Pure Python**: always `firebirdsql`, no native library.

`firebird-driver` is installed with fbadmin (Python 3.11+); the client library comes with the
desktop app and the Docker image, or from a Firebird installation or your distribution's
`libfbclient2` (Firebird 4 from Debian 13 and Ubuntu 25.04 on). The setting is stored in
`driver.json` in the data directory. `FBADMIN_DRIVER` and `FBADMIN_FBCLIENT` override it:

```bash
FBADMIN_FBCLIENT=/opt/firebird/lib/libfbclient.so fbadmin   # Automatic with this client library
FBADMIN_DRIVER=firebirdsql fbadmin                          # always the pure-Python driver
```

The event monitor stays on `firebirdsql`. See [Drivers](../DRIVERS.md) for the selection
rules, the fallback, the per-feature table and the benchmarks.
