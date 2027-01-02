# fbadmin roadmap

The goal is **feature parity with pgAdmin 4 for the things Firebird has**, plus
first-class support for Firebird-specific tooling: the Services API, MON$ tables, the
Trace API, nbackup, gstat, replication and the Firebird 5 profiler.

Legend: ✅ done · 🚧 in progress · ⬜ planned · 💡 idea / needs research

Supported Firebird versions: **3.0, 4.0, 5.0** and the **6.0 snapshots**
(SQL schemas, tablespaces and the other new objects), all tested in required CI jobs. Firebird 2.5 is end-of-life and out of
scope.

**Status:** milestones 0.1 to 2.0, the engineering backlog and the phone and tablet layout are
implemented and verified in CI against real services, Firebird 6 against its newest 6.0 build (the
switch to the 6.0 final image is the last item, under Ongoing). Milestones 2.2, 2.3, 2.4, 2.5, 2.7 and 2.8 are done; milestones 2.1, 2.6 and 3.0 below are planned. The current release is **2.9.0** ([release notes](docs/release-notes/v2.9.0.md)): on
[PyPI](https://pypi.org/project/firebird-admin/) (`pip install firebird-admin`), on
[GitHub Releases](https://github.com/mariuz/fbadmin/releases) with desktop installers for Windows,
macOS and Linux, as a Docker image, and documented at https://mariuz.github.io/fbadmin/.
Code signing is deferred by decision of the project owner, so the desktop builds ship unsigned. The
signing steps (macOS Developer ID with notarization, Windows Authenticode) are already in the
desktop workflow and turn on as soon as the certificates are added as repository secrets; see
[docs/PACKAGING.md](docs/PACKAGING.md#desktop-app).

---

## Milestone 0.1 — Foundation ✅

**Backend (Python, FastAPI, pure-Python `firebirdsql` driver)**
- ✅ Server registry (`servers.json`, mode 0600), optional saved passwords, password prompt on demand
- ✅ Connection manager: a shared metadata connection per database, plus one connection and transaction per Query Tool tab
- ✅ Idle session reaper
- ✅ Catalog introspection for tables, views, procedures, functions (PSQL, UDR and legacy UDF), packages, triggers (DML, DB and DDL), sequences, domains, exceptions, indices (expression and partial), roles, users and system tables
- ✅ DDL extraction for every object type, including identity, computed, collation, FK rules, descending, expression and partial indices, `TYPE OF` parameters and comments
- ✅ DDL round-trip test (extract, recreate, compare)
- ✅ Dependencies (`RDB$DEPENDENCIES`)
- ✅ Script runner that understands `SET TERM`, PSQL blocks without `SET TERM`, `q'{}'` strings and isql-only commands
- ✅ Query execution: multiple result sets, plans, auto-commit or manual transactions, row limits
- ✅ Paged table data with filter and sort; grid edits applied in one transaction (keyed by PK or `RDB$DB_KEY`)
- ✅ MON$ monitoring: attachments, statements, transactions and I/O; kill attachment, cancel statement
- ✅ Services API: server info, `firebird.log`, backup, restore, sweep, gstat
- ✅ Background jobs ("Processes") with live logs
- ✅ Create, register, unregister and drop databases
- ✅ Test suite (unit plus integration against a live server), CI matrix for Firebird 3, 4 and 5

**Frontend (React, TypeScript, Vite, CodeMirror 6)**
- ✅ pgAdmin layout: Object Explorer with lazy tree and context menus; Dashboard, Properties, SQL and Dependencies tabs
- ✅ Query Tool: Firebird SQL dialect, F5 and Ctrl+Enter, execute selection, explain, history, file open and save, CSV/JSON export, virtualized result grid
- ✅ Data view with inline editing, NULL handling, pagination, sorting and WHERE filter
- ✅ Monitor dashboard with auto-refresh
- ✅ Dialogs: register server, register or create database, password, backup, restore, create table (with SQL preview), user, confirm-drop (type the name to confirm)
- ✅ Light, dark and auto themes

---

## Milestone 0.2 — Query Tool, professional grade ✅

- ✅ **Cancel a running query:** a second attachment deletes the session's row in `MON$STATEMENTS`. The Execute button turns into Cancel with a live timer.
- ✅ Statement timeout (`SET STATEMENT TIMEOUT`, Firebird 4+) and lock timeout, set from the toolbar
- ✅ Transaction options: isolation (read committed, read consistency on Firebird 4+, no record version, snapshot, snapshot table stability), read-only, wait or no wait
- ✅ **Parameter prompt** for `:name` and `?` placeholders. Values are remembered and NULL is supported. Placeholders inside PSQL modules are left alone.
- ✅ **Detailed (explained) plan** (`isc_info_sql_explain_plan`), shown with tables, indices and operators highlighted
- ✅ Graphical (box-and-arrow) plan diagram (nested operator boxes from the detailed plan, plus a plan diff)
- ✅ Per-statement performance stats: page reads, fetches, writes and marks, plus sequential/index reads, inserts, updates, deletes, backouts, purges and expunges (from `MON$IO_STATS` / `MON$RECORD_STATS`)
- ✅ Server-side cursors: the last result set stays open and "Load more" fetches the next rows
- ✅ Export results as CSV, TSV, JSON, SQL `INSERT` statements or Markdown
- ✅ Export to XLSX
- ✅ Cell viewer for long text and BLOBs: text, JSON pretty-print, hex dump, image preview, download
- ✅ BLOB editing and upload in the data grid
- ✅ SQL formatter (Shift+Alt+F, keywords upper-cased, parameters kept) and comment toggle (Ctrl+/)
- ✅ Column-aware autocompletion: table and alias columns, `RDB$`/`MON$`/`SEC$` tables, procedures, functions and package members
- ✅ Snippets library with built-in examples, save the selection as a snippet, export
- ✅ Find and replace (Ctrl+F) and multiple cursors / rectangular selection (CodeMirror)
- ✅ Minimap
- ✅ Error position underlined in the editor and marked in the gutter (from Firebird's "line X, column Y"), including when only a selection was run
- ✅ Results: client-side row filter, sort, copy as TSV
- ✅ Results: column resize and freeze (any number of leading columns)
- ✅ Macros and keyboard shortcut customisation
- ✅ "Query plan diff" between two statements
- ✅ AI assistant: explain a plan, suggest indices, convert SQL from other dialects (opt-in; pluggable providers, Anthropic built in; real API calls unverified in CI)

## Milestone 0.3 — Object management dialogs (pgAdmin-style create/alter) ✅

Each dialog has a form with **General / Definition / … / SQL** tabs. The SQL tab shows the
exact DDL before it runs, like pgAdmin.

- ✅ **Table designer:** columns (add, alter, rename, reorder via `ALTER COLUMN … POSITION`), constraints, indices, triggers and comments; generates `ALTER` scripts for existing tables
- ✅ Column dialog: type, domain, default, NOT NULL, collation, identity options, computed
- ✅ Constraint dialogs: PK, UK, FK (with rule options and referenced-column picker) and CHECK
- ✅ Index dialog: unique, descending, expression, partial (`WHERE`, Firebird 5), activate/deactivate, recompute selectivity
- ✅ View editor with a column list and "check option"
- ✅ **PSQL editor** for procedures, functions, triggers and packages, with compile errors mapped to lines, "compile and test", and dependency warnings before `ALTER`
- ✅ Sequence, domain, exception and role dialogs
- ✅ **Grants / privileges editor** (`RDB$USER_PRIVILEGES`) per object and per user or role, including column-level privileges and `WITH GRANT OPTION`
- ✅ Rename support: `ALTER TABLE … ALTER COLUMN … TO`, sequence, domain and index renames
- ✅ Drop with dependency preview ("these 3 views and 1 procedure depend on it")
- ✅ Comments editor (`COMMENT ON`) for every object
- ✅ `SQL SECURITY DEFINER/INVOKER` (Firebird 4) on tables, triggers and routines
- ✅ External tables, GTT options and UDR modules (`EXTERNAL NAME … ENGINE`)
- ✅ Collations and character sets browser; `CREATE COLLATION`
- ✅ Shadows, BLOB filters and generators with system flags (read-only views)

## Milestone 0.4 — Security and multi-user server mode ✅

- ✅ **Server mode:** fbadmin user accounts with a login page, sessions, CSRF protection and secure cookies
- ✅ **Master password:** encrypt saved Firebird passwords (Argon2id key derivation plus AES-GCM), like pgAdmin's master password
- ✅ Authentication backends: internal, LDAP, OAuth2/OIDC (Google, GitHub, Keycloak, Entra ID), reverse-proxy header (verified against real services in CI: OpenLDAP `slapd` for search+bind, simple bind and the admin group; Dex for the OIDC authorization-code flow with PKCE, admin mapping, domain restriction and forged state)
- ✅ Per-fbadmin-user server lists; shared server groups
- ✅ Audit log of executed DDL and DML (who, when, what, on which database)
- ✅ Read-only mode per server registration ("production safety")
- ✅ TLS and wire-compression options; per-server auth plugin selection (Srp256, Srp, Legacy_Auth)
- ✅ Firebird user management via the Services API and via SQL across multiple security databases
- ✅ `CREATE/ALTER/DROP MAPPING` UI (global and local mappings, Win_Sspi, trusted auth)
- ✅ System privileges and `CREATE ROLE … SET SYSTEM PRIVILEGES` (Firebird 4)
- ✅ User tags (`TAGS (...)`), `USING PLUGIN` selection, `RDB$ADMIN` handling

## Milestone 0.5 — Maintenance and server tools ✅

- ✅ Backup and restore with **upload and download** of `.fbk` files through the browser, streaming via the Services API (`stdout` backup)
- ✅ Backup options: parallel workers (`-par`, Firebird 5), include/skip tables (Firebird 4+), zip, crypt plugin and key name
- ✅ **nbackup:** incremental backups by level, lock/unlock, fixup, restore chain
- ✅ gfix operations: validate (online and full), mend, `-sweep`, set sweep interval, forced writes, page buffers, read-only/read-write, SQL dialect, `-icu`, limbo transactions (list, commit, rollback)
- ✅ **Shutdown and online:** full, single and multi modes, with force/attach/transaction timeouts
- ✅ Database properties editor: set linger, set default charset, set replication, page buffers
- ✅ **gstat parsed into charts:** table and index fill distribution, record versions, fragments, index depth, "tables needing attention"
- ✅ **Trace API UI:** create a trace from a template (slow queries, errors, connections, PSQL), live streaming view, filter and search, save to file
- ✅ Encryption: `ALTER DATABASE ENCRYPT/DECRYPT` with progress (`MON$CRYPT_STATE`) (verified with Firebird's sample crypt plugin, `fbSampleDbCrypt`, in CI: encrypt, progress, header and MON$ state, data still readable, decrypt)
- ✅ Scheduled jobs: backups and sweeps on a cron schedule, with retention (pgAgent-like)
- ✅ `firebird.conf` and `databases.conf` viewer (read-only, via `RDB$CONFIG` in Firebird 4+) (effective values from `RDB$CONFIG`)

## Milestone 0.6 — Schema tools ✅

- ✅ **Full database DDL extract** (like `isql -x`): ordered by dependencies, with `SET TERM` output, grants and comments, downloadable
- ✅ **Schema diff:** compare two databases (or a database and a DDL file) and produce a migration script
- ✅ **ERD tool:** generate a diagram from existing tables and FKs; design new tables visually and produce DDL (pgAdmin 6+ ERD parity)
- ✅ **Import/export wizard:** CSV, JSON or XLSX into a table, with column mapping and type conversion; tables out to CSV, JSON or SQL inserts
- ✅ Copy data between databases or servers
- ✅ Search objects by name, comment or PSQL source (pgAdmin "Search Objects")
- ✅ Test data generator per column type and domain
- ✅ Unused or invalid objects report: `RDB$VALID_BLR = 0`, inactive indices and triggers, unused domains

## Milestone 0.7 — Monitoring and performance ✅

- ✅ **Real-time dashboard charts:** attachments, transactions per second, I/O and record stats (`MON$RECORD_STATS`), memory (`MON$MEMORY_USAGE`)
- ✅ Table statistics (`MON$TABLE_STATS`, Firebird 4+): top tables by reads, inserts, updates and backouts
- ✅ Compiled statement cache browser (`MON$COMPILED_STATEMENTS`, Firebird 5)
- ✅ Long-running transaction and OIT/OAT gap alerts, with "who is holding the OAT"
- ✅ Lock and deadlock view (lock print, where available) (from MON$ record-wait counters; `fb_lock_print` needs local access to the server)
- ✅ History: store periodic snapshots in a local SQLite database to show trends
- ✅ **Profiler UI** (Firebird 5 `RDB$PROFILER` / `PLG$PROF_*`): start a session, run a statement, show the PSQL hot-spot tree and per-line timings
- ✅ Index advisor: suggest indices from slow-query traces and natural plans
- ✅ Prometheus `/metrics` exporter for registered databases (optional)

## Milestone 0.8 — Replication and high availability (Firebird 4+) ✅

- ✅ Publications: `ALTER DATABASE ENABLE/DISABLE PUBLICATION`, include/exclude tables
- ✅ Replica mode switching (read-only / read-write), replication status and lag (lag from the replication sequence of both sides, plus a catch-up estimate from the sampled apply rate)
- ✅ `replication.conf` helper and journal/archive monitoring (journal tracking from the replication sequence and the segment events in firebird.log; segment files can't be listed remotely)

## Milestone 0.9 — Firebird 6 support ✅

- ✅ **SQL schemas:** a new tree level (Database → schemas → objects), an active schema per database (the `X-Fbadmin-Schema` header), schema-scoped catalog, `SET SEARCH_PATH` in extracted DDL, whole-database extract with one block per schema, and a Query Tool schema picker ([docs](docs/FIREBIRD6.md))
- ✅ Firebird 6 snapshot quirks handled: schema-qualified plans, the profiler's `PLG$PROFILER` schema, the gstat header in full shutdown, `T` build versions, and binary and charset parameter encoding (driver patches)
- ✅ New Firebird 6 data types and DDL as they ship: none in the snapshots so far (`RDB$TYPES` matches Firebird 5); the full test suite passes against `6-snapshot`
- ✅ CI matrix with Firebird 6 snapshots (`continue-on-error`), plus an e2e spec for schemas

## Milestone 1.0 — Packaging and polish ✅

- ✅ `pip install firebird-admin` on [PyPI](https://pypi.org/project/firebird-admin/) (1.0.1 published by the release workflow through trusted publishing), with the prebuilt UI bundled in the wheel. The name `fbadmin` on PyPI belongs to an unrelated project; the commands are still `fbadmin` and `fbadmin-desktop`. CI builds the sdist and wheel on every push, runs `twine check --strict`, and installs the wheel into a fresh venv where it serves the UI
- ✅ Official multi-arch Docker image (amd64 and arm64), Helm chart, Kubernetes example with the Firebird operator (`deploy/k8s`: StatefulSet. `deploy/k8s-operator`: a `FirebirdCluster` from the [cloudnative-firebird](https://github.com/mariuz/cloudnative-firebird) operator, with fbadmin registered from a ConfigMap; a kind workflow runs it end to end. Helm `firebirdServers` for preconfigured servers)
- ✅ **Desktop app:** pywebview or Tauri shell with auto-update, for Windows (MSI), macOS (dmg) and Linux (AppImage, deb, rpm, Flatpak). Verified in CI on every packaging change: the MSI installs, runs and uninstalls on Windows; the dmg mounts and the app runs on macOS arm64 and Intel; the deb installs and the AppImage runs on Linux; the rpm and Flatpak bundle are built. Self-update downloads the package, verifies it against `SHA256SUMS`, then runs the MSI, replaces the AppImage or opens the dmg; this was exercised on a real AppImage, which replaced itself and restarted. Builds ship unsigned by the owner's decision (signing is deferred); the signing steps (macOS codesign + notarization, Windows signtool for the exe and MSI) are ready and run once the signing secrets are configured, and packages are attached to GitHub Releases only for version tags
- ✅ Preferences dialog: editor font, keymap, grid NULL display, date formats, confirmations
- ✅ Internationalisation (i18n): English, Romanian, Portuguese (Brazil), Spanish, Russian, German, French and Czech (2589 strings in each language; CI checks that every catalog is complete)
- ✅ Accessibility: keyboard tree navigation, ARIA roles, high-contrast theme (landmarks, ARIA tabs, menus and dialogs, labelled fields, axe-core audit in e2e in three themes)
- ✅ Documentation site (MkDocs), a user guide with screenshots, and an admin guide for server mode (built with `mkdocs build --strict` in CI; it deploys to GitHub Pages as soon as Pages is enabled in the repository settings, Source: GitHub Actions)
- ✅ Plugin API for extra tree nodes, dashboard panels and tools
- ✅ Telemetry: none by default, ever

---

## Engineering backlog ✅

- ✅ Frontend end-to-end tests with Playwright, run in CI against a Firebird container (83 specs: core flows, every feature module, Firebird 6 schemas, accessibility, languages, alerts, backup storage, data compare, local databases, events, upgrade checks, PSQL debugging, 2FA/tokens/permissions, query library, overview, query builder, charts, schema history, phones and tablets)
- ✅ Generate a typed API client from FastAPI's OpenAPI schema (request bodies typed through `Body<path, method>`; most responses are still hand-typed)
- ✅ Code-split the frontend bundle (CodeMirror and grid chunks)
- ✅ Async driver (`firebirdsql.aio`) or a worker pool for long-running statements, so one slow query never blocks the metadata connection
- ✅ Optional native driver (`firebird-driver` / libfbclient) for features the wire protocol driver lacks *(CI only: no libfbclient in the dev container)*
- ✅ Structured logging and a `--log-level` option
- ✅ Rate limiting and request-size limits for server mode
- ✅ Fuzz tests for the SQL splitter; property tests for DDL round-trips with generated schemas
- ✅ Compatibility tests against the [firebird-qa](https://github.com/FirebirdSQL/firebird-qa) corpus of DDL *(weekly `compat.yml`; needs `FBADMIN_QA_DIR` locally)*

## Milestone 1.1 — Firebird 6, alerts and backups ✅

- ✅ **Firebird 6 required in CI:** the Firebird 6 jobs fail the build like those for Firebird 3, 4 and 5 (no `continue-on-error`): the backend tests with both drivers and the browser tests for schemas, against the newest 6.0 build (6.0.0.2524; only the `6-snapshot` image exists so far). The engine workarounds were checked again and all still apply (see [docs/FIREBIRD6.md](docs/FIREBIRD6.md))
- ✅ **New Firebird 6 objects:** tablespaces (tree folder, dialog, tablespace lists in the table, constraint and index dialogs, move instead of recreate), constants in packages (properties, comments), user-defined aggregate functions (dialog, `CREATE AGGREGATE FUNCTION` DDL) and local temporary tables (tree folder read from the monitoring tables); all four in the DDL extract and the schema diff, detected at runtime so Firebird 3, 4 and 5 are unchanged ([docs/FIREBIRD6.md](docs/FIREBIRD6.md#new-objects-in-firebird-6))
- ✅ **Alerts:** email (SMTP), Slack-compatible and signed JSON webhook channels; event rules (failed scheduled job, failed test restore, validation errors, failed upload) and condition rules checked every minute (OAT gap with the holder named, long-running transactions, replication lag, unreachable database), with cool-downs, "resolved" messages and a delivery history ([docs/ALERTS.md](docs/ALERTS.md)). Verified against a real SMTP server (Mailpit), a local webhook receiver and Firebird 3, 4, 5 and 6
- ✅ **Backup verification:** scheduled backups can be test-restored into a scratch database (opened, then dropped); old backups are only pruned and a backup only uploaded after it passed. Also on demand per archived backup. Scheduled validations count Firebird's reported errors (checked with a deliberately damaged data page)
- ✅ **Cloud backup targets:** S3 and S3-compatible services, Azure Blob Storage and Google Cloud Storage, with per-schedule folder and retention; no cloud SDKs (requests signed by fbadmin), `env:` references for secrets. Verified against SeaweedFS (S3 API), Azurite and fake-gcs-server, including multipart uploads and a full backup → test restore → upload → retention run; real AWS, Azure and Google accounts are not part of CI

## Milestone 1.2 — Desktop and data tools ✅

- ✅ **Embedded engine in the desktop app:** "Local database" registrations open a `.fdb` file with the bundled Firebird 5 embedded engine (no server): tree, DDL, data grid, the full Query Tool, monitoring, backup/restore, nbackup, validation and gstat; trace, user management and encryption are hidden for local files. Never available in multi-user server mode. Verified on Linux (tests, the full e2e suite and a PyInstaller build) and by a required smoke test of the packaged app on Windows, macOS arm64/Intel and Linux in CI (create, query, backup and restore a local database) ([docs/EMBEDDED.md](docs/EMBEDDED.md))
- ✅ **Data compare:** compare the rows of tables in two databases by primary or unique key (streamed merge-join, with a fallback sort when collations order keys differently), see inserts/updates/deletes with sample rows, download a sync script (FK-ordered, every Firebird type) or apply it to the target in one transaction ([docs/DATA_COMPARE.md](docs/DATA_COMPARE.md))
- ✅ **Event monitor:** register `POST_EVENT` names and watch them arrive live with counts and a log, pick names found in PSQL sources, post a test event; clear errors when the server's `RemoteAuxPort` is not reachable ([docs/EVENTS.md](docs/EVENTS.md))
- ✅ **Upgrade assistant:** checks before moving to Firebird 4, 5 or 6 (newly reserved words from each version's keyword list, legacy UDFs with built-in replacements, dialect 1, authentication, time zones, external tables, schemas and more), a tailored backup/restore plan, and an optional trial restore on the newer server that recompiles every view, procedure and trigger there ([docs/UPGRADE.md](docs/UPGRADE.md))
- ✅ **PSQL debugging help:** trace runs of procedures, functions and EXECUTE BLOCKs (an instrumented copy records the line and variables after each statement, then everything is rolled back; step back and forth), per-line profiler timings on Firebird 5, and saved test cases per routine ([docs/PSQL_DEBUGGING.md](docs/PSQL_DEBUGGING.md))

## Milestone 2.0 — Teams and productivity ✅

- ✅ **Two-factor login (TOTP)** for server mode: authenticator apps with a QR code, single-use recovery codes, replay protection and rate limiting, per-user or global enforcement by admins ([docs/PERMISSIONS.md](docs/PERMISSIONS.md))
- ✅ **API tokens** for scripts and automation: personal `Bearer` tokens, read-only or read-write, optionally limited to some servers, stored hashed, revocable, with last use and audit entries
- ✅ **Finer permissions:** grants per user or group × server × database × object pattern × level (none / read / write / ddl / admin), enforced centrally for every endpoint and SQL statement; no grants keep the previous behaviour
- ✅ **Shared query library:** saved queries with folders, tags, search and revision history, private or shared with all users in server mode; "Save to library" in the Query Tool ([docs/QUERY_LIBRARY.md](docs/QUERY_LIBRARY.md))
- ✅ **Multi-server overview:** one page with the health of every server and database (reachability, versions, attachments, transaction gaps, size, last backup, replication, firing alerts, failed jobs), checked concurrently with timeouts and without password prompts ([docs/OVERVIEW.md](docs/OVERVIEW.md))
- ✅ **Visual query builder:** tables and views on a canvas (or from the tree), joins suggested from foreign keys, columns, aggregates with automatic GROUP BY, criteria, ordering and row limits per server version, live SQL preview; fully usable from the keyboard ([docs/QUERY_BUILDER.md](docs/QUERY_BUILDER.md))
- ✅ **Charts from query results:** bar, stacked, line, area, pie/donut and scatter charts next to the result grid, with aggregation, top-N, time axes, accessible colours and markers, SVG/PNG export ([docs/CHARTS.md](docs/CHARTS.md))
- ✅ **ERD export** to standalone SVG and PNG (1×/2×), whole diagram or visible area, with an optional title block
- ✅ **Schema history in git:** deterministic one-file-per-object DDL snapshots committed on demand, after DDL or on a schedule, with diffs, objects at any commit, push to a remote and migration scripts between commits ([docs/SCHEMA_HISTORY.md](docs/SCHEMA_HISTORY.md))
- ✅ **Command-line tool:** `fbadmin backup`, `restore`, `extract`, `diff`, `sql` and `check` for CI and cron jobs, with exit codes and JSON output ([docs/CLI.md](docs/CLI.md))

Also fixed in this milestone:
- The `firebirdsql` driver decoded INT128, NUMERIC(>18), DECFLOAT and time zone values wrongly and truncated large parameters; fbadmin now patches these (see [docs/upstream-firebirdsql-fb4-types.md](docs/upstream-firebirdsql-fb4-types.md)).
- In server mode, scheduled jobs, history sampling and alert condition checks run as the user who set them up (they previously failed for lack of a signed-in user), and server-wide monitoring and update settings are admin-only.

## Milestone 2.1 — Polish and hardening ⬜

- ⬜ **Upstream the driver fixes:** report the `firebirdsql` INT128 / DECFLOAT / time zone bugs with the minimal reproduction in [docs/upstream-firebirdsql-fb4-types.md](docs/upstream-firebirdsql-fb4-types.md), contribute the fix, and drop fbadmin's local patches once a fixed driver is released
- ✅ **Cancel long-running jobs:** a Cancel button for backups (archive and server file), restores streamed from fbadmin, sweeps, validations, test restores, scheduled runs, upgrade trial restores, data compare and applying its script, and debugger runs. The server work stops too: the job's gbak/gfix attachment (found by a per-job process name) is detached, or its running statement is cancelled; partial backups and half-restored databases are removed. A restore from a file on the server cannot be stopped from outside and has no Cancel ([docs/MAINTENANCE.md](docs/MAINTENANCE.md#cancelling-a-job))
- ✅ **Data compare:** results, sample rows, logs and sync scripts are kept in the data directory across restarts (the last 20 per user, reopened from *Recent comparisons*); keys are matched like the target's collation (case, accents and trailing spaces, probed on the target server), so keys that differ only by case become one UPDATE; rows of self-referencing tables are inserted parents first and deleted children first ([docs/DATA_COMPARE.md](docs/DATA_COMPARE.md))
- ✅ **Command-line remote mode:** `fbadmin --url … --token-env …` runs `servers`, `check`, `sql`, `extract`, `diff` (also `--data`), `backup` (streamed to the client, to a server file or into the server's archive) and `restore` (upload or server file) through a running fbadmin server with an API token, using its registered servers, saved passwords and permissions; job logs are followed live and Ctrl+C cancels the job on the server ([docs/CLI.md](docs/CLI.md#remote-mode))
- ✅ **Firebird 6: temporary BLOBs with firebirdsql:** snapshots from 6.0.0.2561 answered "invalid BLOB ID" when firebirdsql read a computed BLOB (a cast, a procedure or `EXECUTE BLOCK` output); the engine fixed it by snapshot 6.0.0.2610 (the same firebirdsql 1.5.1 reads them again), so there was nothing to report to the driver. The expected failure in `test_query_tool.py` is gone, and `test_temporary_blobs.py` checks these reads with both drivers on every version ([docs/FIREBIRD6.md](docs/FIREBIRD6.md#known-differences-in-the-firebird-6-snapshots))
- ⬜ **Real cloud tests:** run the storage tests against real AWS S3, Azure Blob Storage and Google Cloud Storage accounts in CI (short-lived credentials via OIDC), not only emulators
- ✅ **Native driver in CI and as an app setting:** choose the pure-Python `firebirdsql` or the native `firebird-driver` + libfbclient driver in the app (or with `FBADMIN_DRIVER`); native now covers the Query Tool, create/drop database and the Services API too; the full backend suite and the e2e suite run under both drivers in CI, with a cross-driver equivalence test; correctness and benchmark comparison in [docs/DRIVERS.md](docs/DRIVERS.md)
- ✅ **Native driver by default:** the default driver setting is *Automatic*: the native `firebird-driver` when a Firebird 4+ client library (with ICU) is available — the desktop app and Docker image bundle the Firebird 5 client, and Ubuntu 25.04+/Debian 13 ship a Firebird 4 one — otherwise, or if the client library fails, the pure-Python `firebirdsql`; both remain selectable. Service options newer than the client library (e.g. parallel workers with a Firebird 4 client) are offered only when both sides support them; the bundled client now negotiates ChaCha wire encryption
- ✅ **Server-mode startup race:** several processes on one data directory (workers, replicas, an old instance still stopping) all created the first administrator from `FBADMIN_ADMIN_*`, and all but one crashed with `UNIQUE constraint failed: users.username` / "already exists"; two people finishing the setup page at once could even create two administrators. The first user is now created atomically (`BEGIN IMMEDIATE`, also across processes), and the schema upgrade tolerates a concurrent one; regression tests start six processes at once
- ✅ **Tablet comfort:**
  - ERD: pointer events, with finger pan, move and pinch zoom, and larger touch areas for the foreign-key handles.
  - Query builder: touch dragging of tables, pinch and button zoom, and tap-to-join, since HTML drag and drop does not work with touch.
  - Table designer: grids scroll sideways with usable field widths and finger-sized controls.
  - Tested with real touch input on an emulated iPad ([docs/MOBILE.md](docs/MOBILE.md#on-a-tablet))
- ✅ **Large schemas:** with 20,000 tables:
  - Opening a database takes 0.25 s instead of 7.5 s (folder counts by `COUNT(*)`).
  - Folders with more than 400 objects render only the visible rows; expanded state and screen-reader positions are kept.
  - Autocompletion of very large schemas loads table names first (2.5 s instead of 14 s) and fetches the columns of the tables a query uses.
  - Load tests run in the backend and e2e suites ([docs/user-guide/object-explorer.md](docs/user-guide/object-explorer.md#very-large-schemas))
- ✅ **firebirdsql 1.5.1:** required (`firebirdsql>=1.5.1`); the workarounds for 1.5.0 (parameter description assert, prepared `rowcount`, the wire compression packet reader in `security/wirecompat.py`) are removed, as 1.5.1 carries the upstream fixes ([nakagami/pyfirebirdsql#144](https://github.com/nakagami/pyfirebirdsql/pull/144), [#145](https://github.com/nakagami/pyfirebirdsql/pull/145)); benchmarks rerun: rows, BLOBs and backups 1.7 to 50 times faster than 1.5.0 ([docs/DRIVERS.md](docs/DRIVERS.md#firebirdsql-151))
- ✅ **Revisit the *Automatic* driver choice with benchmarks:** measured again with firebirdsql 1.5.2 and firebird-driver 2.1.2 on Firebird 3 to 6: firebirdsql fetches rows 1.5 times faster on Firebird 4+ and inserts faster, native is 4 times faster per round trip, 4 to 15 times for BLOBs and about 2 times for backups with far less CPU; Automatic stays native ([DRIVERS.md](docs/DRIVERS.md#should-automatic-stay-native-yes-december-2026))
- 💡 **Faster row fetch with the native driver:** firebird-driver converts each value through ctypes, which makes native row fetches about 1.5 times slower than firebirdsql on Firebird 4+; decoding the row buffer in bulk (in fbadmin's adapter, or upstream in firebird-driver) would remove the one case where firebirdsql is faster (very large exports, *Fetch all*)
- ✅ **Prepared statements in fbadmin's loops:** grid edits and data compare scripts prepare each statement shape once (`fbadmin/prepared.py`), like imports, copy data, the data generator and anonymised copies already did: 1.6× faster per statement with firebirdsql through a simulated network (the native driver already reused repeated SQL text); `rowcount` after a prepared execute is patched in firebirdsql 1.5.0, as grid edits and data compare rely on it ([docs/DRIVERS.md](docs/DRIVERS.md#prepared-statements-in-fbadmins-loops))
- ✅ **Supply-chain hardening:** CycloneDX SBOMs of the Python package and the web UI on each release (the Docker image has BuildKit's), signed build provenance (GitHub attestations) for the PyPI files, the installers and the image, a cosign-signed image, a dependency audit (pip-audit, npm audit, dependency review) on every push and weekly, Dependabot for actions and npm, and a security policy ([SECURITY.md](SECURITY.md), [verifying a release](docs/PACKAGING.md#verifying-a-release))

## Milestone 2.2 — Operations ✅

- ✅ **Schema drift detection:** a scheduled *schema drift check* compares a database with its schema history in git (a branch, tag, commit or a fetched `origin/<branch>`; its own repository or another database's) or with another database; differences are listed as missing, extra or changed with both DDL versions and the script that makes the database match; object types and name patterns can be ignored; the `schema.drift` alert is sent for new or changed drift and once when it is gone ([docs/SCHEMA_DRIFT.md](docs/SCHEMA_DRIFT.md))
- ✅ **Versioned migrations:** `V<version>__<description>.sql` scripts from git (or a directory) applied in order; each database records what was applied (checksums, who, when, how long, failures) in `FBADMIN_MIGRATIONS`; changed, failed and out-of-order scripts block a run; a dry run on a metadata-only or full copy of the database reports each script and the schema changes, and apply needs a passed one; baseline for existing databases, repair after a failure, one run at a time; from the UI and with `fbadmin migrate` (locally or through an fbadmin server) ([docs/MIGRATIONS.md](docs/MIGRATIONS.md))
- ✅ **Replication setup wizard:** **Set up a replica…** configures primary and replica end to end: the plan and its checks, both `replication.conf` blocks (written by fbadmin when the file is reachable), publication, a check that the primary writes its journal, the replica made from a physical copy (`nbackup -SEQ`: no change lost or applied twice), read-only replica mode and registration, then a check row that must arrive on the replica; asynchronous or synchronous, with a shared directory or a manual transfer ([docs/REPLICATION.md](docs/REPLICATION.md#setup-wizard))
- ✅ **Backup encryption and restore drills:** backups kept by fbadmin and uploaded to the cloud can be encrypted while they stream in (AES-256-GCM in authenticated chunks, `*.fbk.enc`; keys from `FBADMIN_BACKUP_KEY` or created in the UI with a recovery key shown once; restores, test restores and drills decrypt on the way; `fbadmin backup-decrypt` without the server); scheduled restore drills restore the newest backup from the archive or from cloud storage, on another server if wanted, validate it, read every table, compare with the live database, check the backup's age and the recovery time, keep a report and raise `restore.drill_failed` ([docs/BACKUP_ENCRYPTION_DRILLS.md](docs/BACKUP_ENCRYPTION_DRILLS.md))
- ✅ **Query regression tracking:** statements seen by the history sampler (one run per execution, with its plan) and slow Query Tool statements (plan explained afterwards), grouped by their shape, with their runs and plans over time; a statement regressed when its recent median is much slower than its baseline, or its plan changed and it got slower; chart per plan, plan diff, accept as the new baseline, and the `query.regression` alert ([docs/MONITORING.md](docs/MONITORING.md#query-regressions))
- ✅ **Audit log forwarding:** every audit entry is also sent to syslog (RFC 5424 over UDP, TCP or TLS) or webhooks (signed JSON batches), in order, from a cursor per destination: nothing is lost while a destination or fbadmin is down; per-destination filters, test message, resend, pause; destinations from the UI or the environment (`FBADMIN_AUDIT_SYSLOG`, `FBADMIN_AUDIT_WEBHOOK`); one forwarder per data directory ([docs/SECURITY.md](docs/SECURITY.md#forwarding-to-syslog-or-a-webhook))
- ✅ **Kubernetes operator integration:** the ⎈ Kubernetes button in the top bar lists the `FirebirdCluster`s of the cloudnative-firebird operator with their instances, backups, scheduled backups, databases, users and events; scale, hibernate, rolling or single-instance restart, switchover, fence, back up, restore into a new file, instance logs, and register the cluster as an fbadmin server with the password from its Secret; uses fbadmin's service account (RBAC in `deploy/k8s-operator` and the Helm chart's `kubernetes` values) or a kubeconfig; every action is audited ([docs/KUBERNETES.md](docs/KUBERNETES.md))

## Milestone 2.3 — Insight and collaboration ✅

- ✅ **SQL notebooks:** SQL cells, Markdown notes, results and charts (the Query Tool's eight chart types) in one saved document; cells run through Query Tool sessions with the user's permissions; autosave with conflict detection, revision history and restore; private or shared in server mode, where saved results are only shown to users who may read the database; export as Markdown or JSON, import ([docs/NOTEBOOKS.md](docs/NOTEBOOKS.md))
- ✅ **Anonymised copies of production:** copy a database to a development or test server with masking rules per column (fake e-mails and names, pseudonyms, scrambled digits, redaction, number noise, date shifts, shuffles, fixed or empty values), suggested from column names; deterministic (keyed hash), so rules on keys follow foreign keys and parent and child keys keep matching; masked in a scratch copy on the source server (unmasked data never reaches the target) with triggers off and foreign keys recreated as proof, leak check, preview, refresh of an earlier copy ([docs/ANONYMISED_COPIES.md](docs/ANONYMISED_COPIES.md))
- ✅ **Guided performance check-up ("why is it slow?"):** one ranked report per database from what fbadmin already collects: a stuck OAT and who holds it, sweep settings and the OIT gap, the page cache against its miss rate, lock waits and their blockers, index selectivity never computed or outdated (measured with gstat), inactive indices, record versions, fragmentation, query regressions and the index advisor; a fix action per finding (*recompute selectivity*, *sweep now*, turn on automatic sweep, set the page buffers, disconnect the blocker, open the statements in the Query Tool); an optional AI inspection (with the AI assistant on) adds a diagnosis that connects the findings, recommendations ranked by impact with the SQL or settings to apply, and follow-up questions ([docs/MONITORING.md](docs/MONITORING.md#performance-check-up))
- ✅ **Database timeline:** one history per database, newest first: DDL and data changes made in fbadmin, schema history commits, migrations, drift checks, backups (manual, scheduled, nbackup), test restores and restore drills, maintenance and property changes, engine and ODS upgrades, alerts, and the audit log for administrators; jobs with their outcome and who did it; filter by category, period, "before" a time and text ([docs/TIMELINE.md](docs/TIMELINE.md))
- ✅ **Push notifications for alerts:** Web Push to the installed phone app and to browsers, next to the e-mail, Slack and webhook channels: one tap turns a device on, messages are encrypted for that device, a tap on a notification opens the incident view, several channels with their own devices, dead devices removed by themselves, administrators only in server mode ([docs/ALERTS.md](docs/ALERTS.md#push-notifications))
- ✅ **Shareable links** to an object, a saved query, a notebook or a result snapshot (`/#/link/<id>`), opened with the viewer's own permissions (the link grants nothing; snapshots only for users who may read their whole database); copy from the object menu, the library, notebooks and the Query Tool's Share view; expiry, revocation, a list of your links with open counts ([docs/SHAREABLE_LINKS.md](docs/SHAREABLE_LINKS.md))

## Milestone 2.4 — Automation and foresight ✅

- ✅ **Scheduled notebooks and reports:** a notebook runs on a cron schedule as the schedule's owner, with that user's fbadmin permissions (hidden tables stay hidden, audit log in server mode), read-only by default, stopping at the first error; results kept in the notebook; a report (the notebook as Markdown, the first rows, CSV attachments by e-mail) to e-mail, Slack or webhook channels after every run, only when a result has rows, or only on errors ([docs/NOTEBOOKS.md](docs/NOTEBOOKS.md#scheduled-notebooks-and-reports))
- ✅ **Capacity and transaction-ID forecasting:** project database growth, transaction numbers, sequences against the columns they feed and table formats from the history, and warn before a limit is reached ([docs/MONITORING.md](docs/MONITORING.md#capacity-forecast))
- ✅ **Scheduled performance check-up:** run the check-up on a schedule and alert only on what is new since the previous run (a stuck OAT, selectivity outdated after a load), with a severity floor, finding types to leave out, an optional automatic selectivity recompute and one *resolved* message ([docs/MONITORING.md](docs/MONITORING.md#scheduled-check-up))
- ✅ **Change requests with approval:** a developer with read access proposes a SQL change or migration scripts; an administrator of the database runs a dry run on a copy that shows the schema diff, approves or rejects it with a comment (not their own, in server mode), and fbadmin applies it, refusing when the schema changed since the dry run; the request's history, the audit log, the timeline and the `change.request` alert record each step ([docs/CHANGE_REQUESTS.md](docs/CHANGE_REQUESTS.md))
- ✅ **Continuous trace capture:** an optional always-on trace session per database (kept running by fbadmin, restarted with a backoff) feeding the slow statement log and query regressions with every statement that finishes above a threshold, with its explained plan, so no slow statement is missed between samples ([docs/MONITORING.md](docs/MONITORING.md#continuous-trace))
- ✅ **Comments** on objects and notebooks: short threads ("this index is needed by the nightly report") in an object's Comments tab and below a notebook's cells, visible to whoever may see the object or notebook, editable by their author, with the `comment.added` alert event ([docs/COMMENTS.md](docs/COMMENTS.md))
- ✅ **Translation fixes:** keys can carry a context (`t("Line@@chart")`, English shows "Line"), so one English word gets two translations: the "Line" chart type is no longer "line number" (cs, de, ru) and the token "Revoke" button no longer "remove the privilege" (cs, de) ([docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#translations))

## Milestone 2.5 — Fleet view and follow-ups ✅

- ✅ **Fleet health page:** one table of every database the user may read with its newest check-up, nearest capacity limit, newest backup, schema drift, change requests, history and continuous-trace state and alerts of the last day, from fbadmin's own records (no connection), worst first, filterable, each cell opening its view ([docs/FLEET.md](docs/FLEET.md))
- ✅ **Error log from the continuous trace:** the errors statements raise, grouped by their most specific error code, with lock conflicts (deadlocks, update conflicts, lock timeouts) and constraint violations called out, an example of the failing statement, and the `trace.errors` alert when a new kind of error appears or one spikes ([docs/MONITORING.md](docs/MONITORING.md#continuous-trace))
- ✅ **Unused index finder:** indices that appear in no plan recorded for 7 to 180 days (continuous trace, sampler, Query Tool; both plan formats), keeping those that enforce constraints, with their table's writes, entries from gstat, how good the evidence is, and their DROP statements for the Query Tool or a change request ([docs/MONITORING.md](docs/MONITORING.md#unused-indices))
- ✅ **Weekly digest per database:** a *Digest* schedule sends what happened over 1 to 30 days (status, check-up, forecast and growth, regressions, backups, change requests, trace errors, alerts, comments) to e-mail, Slack or webhook channels, without connecting to the database ([docs/FLEET.md](docs/FLEET.md#weekly-digest))
- ✅ **Maintenance windows:** recurring (cron and duration) or one-off windows for a database, a server or everything; alerts are muted while one is open (recorded, not sent), and an approved change request can be applied when the next window opens ([docs/MAINTENANCE.md](docs/MAINTENANCE.md#maintenance-windows))
- ✅ **Propose from the Query Tool:** when fbadmin's permissions refuse a statement, the Query Tool offers *Propose as a change request…*, which opens a new request with the SQL filled in ([docs/CHANGE_REQUESTS.md](docs/CHANGE_REQUESTS.md#proposing-a-change))
- ✅ **Change request follow-ups:** migration scripts edited in the page (rename, change, add, remove), the approvals needed set per database by its administrators, and timeline entries that open their request ([docs/CHANGE_REQUESTS.md](docs/CHANGE_REQUESTS.md))
- ✅ **Check-up follow-ups:** the report marks findings *new* since the previous run and lists the ones that are gone; a scheduled check-up can send an AI inspection with its alert when something is new ([docs/MONITORING.md](docs/MONITORING.md#scheduled-check-up))
- ✅ **Forecast in the check-up:** a capacity limit that is near (space budget, transaction counter, a sequence's column, table formats) is a check-up finding, one evidence line per limit, so a scheduled check-up alerts when a new limit comes near ([docs/MONITORING.md](docs/MONITORING.md#performance-check-up))
- ✅ **Continuous trace of PSQL:** optionally, procedures, functions and triggers that finish above the threshold are recorded as runs in query regressions, so a routine that got slower is flagged and alerts like a statement ([docs/MONITORING.md](docs/MONITORING.md#continuous-trace))

## Milestone 2.6 — Safety, release and follow-ups ✅

- ✅ **Reported issues:** fixed the issues reported on GitHub ([mariuz/fbadmin issues](https://github.com/mariuz/fbadmin/issues)): Disconnect really disconnects: tabs closed, node collapsed, no silent reconnect until Connect, everything disconnected when the last tab closes and at start (#9); restore uploads over 32 MB are streamed, limited by `FBADMIN_MAX_UPLOAD_BYTES` and free space (#10); autocompletion quotes only when needed, resolves aliases and `$` names (#2, #7, #8); Fetch all and complete exports in the Query Tool (#5, #6); tabs that scroll (#4); the All statements trace shows statements when they start (#1)
- ✅ **Server edition for Windows Server and Linux ([#11](https://github.com/mariuz/fbadmin/issues/11)):** `fbadmin-server` MSI that installs a Windows service (WinSW host, `NT SERVICE\fbadmin` virtual account, data and settings in ProgramData kept on upgrade, silent install with `PORT`, `HOST`, `FIREWALL`, update check off), deb/rpm with a systemd unit (dynamic user), the `fbadmin.toml` configuration file with environment overrides, a rotated log file, and CI that installs, checks `/api/health`, restarts and uninstalls
- ✅ **Release 2.2.0:** release notes for milestones 2.2 to 2.5, the reported issues and the server edition ([docs/release-notes/v2.2.0.md](docs/release-notes/v2.2.0.md)), and the version bump
- ✅ **Fresh documentation screenshots** of the pages added in 2.2 to 2.5: 17 pages, taken by their e2e tests (`E2E_SHOTS`) so they can be refreshed with one command ([docs/DEVELOPMENT.md](docs/DEVELOPMENT.md))
- ✅ **Production guard and database tags:** tag databases (production, staging, test, development), shown in the tree, the Query Tool and the VS Code extension; on production, SQL, grid edits, drops and data syncs that change data or metadata ask for a confirmation (typing the database name for DDL), in the web UI, the VS Code extension and the API (`X-Fbadmin-Confirm-Production`); optionally DDL there only through change requests; the 'admin' level on the database is needed to tag it ([docs/PRODUCTION_GUARD.md](docs/PRODUCTION_GUARD.md))
- ✅ **Auto-commit off by default ([#20](https://github.com/mariuz/fbadmin/issues/20)):** the Query Tool starts with auto-commit off, as isql, FlameRobin and IBExpert do, so an `UPDATE` or `DELETE` waits for **Commit**; the last choice is remembered for new tabs and can be set in Preferences; DDL is committed at once like isql's `AUTODDL` unless the transaction holds data changes ([docs/QUERY_TOOL.md](docs/QUERY_TOOL.md#transactions))
- ✅ **Transaction safety follow-ups ([#20](https://github.com/mariuz/fbadmin/issues/20)):** an administrator default (`FBADMIN_DEFAULT_AUTOCOMMIT`, or `default_autocommit` in `fbadmin.toml`) for users who have not chosen; databases tagged production always start with auto-commit off; closing a tab with an open transaction asks first; an open transaction idle for `FBADMIN_TRANSACTION_IDLE_TIMEOUT` (15 minutes) is rolled back and a later Commit says so; an `UPDATE` or `DELETE` without `WHERE` shows how many rows it changes and runs only when confirmed ([docs/QUERY_TOOL.md](docs/QUERY_TOOL.md#safety-nets))
- ✅ **Release 2.5.0:** auto-commit off and the transaction safety nets, the production guard, smarter autocompletion and the milestone 2.8 integrations ([docs/release-notes/v2.5.0.md](docs/release-notes/v2.5.0.md))
- ✅ **Release 2.6.0:** saved passwords encrypted without a master password (DPAPI, sealed systemd credential, keychain, key file), key rotation, the Saved passwords page and FlameRobin Secret Store import ([docs/release-notes/v2.6.0.md](docs/release-notes/v2.6.0.md))
- ✅ **Saved passwords protected by the operating system:** without a master password, single-user mode (the desktop app, and the fbadmin Server service unless `SERVER_MODE` is on) keeps saved Firebird and SSH passwords in plaintext in `servers.json` (`C:\ProgramData\fbadmin\servers.json` for the service), readable by local administrators, by backups of that folder and by any process running as the service account. FlameRobin offers *saved*, *encrypted with a master password* (ISAAC, keyed by the master password and the connection) and *Secret Store* (`wxSecretStore`: Windows Credential Manager, macOS Keychain, libsecret on Linux), which keeps the password out of `fr_databases.conf`. fbadmin should encrypt saved passwords at all times, with a data key the operating system protects when no master password is set:
  - ✅ Phase 1 ([docs/SECURITY.md](docs/SECURITY.md#saved-passwords-without-a-master-password)): Windows DPAPI for the service account and the desktop user; a key file outside the data directory (`FBADMIN_SECRET_KEY_FILE`, systemd `LoadCredential=` in the deb/rpm packages, a Kubernetes or Docker secret); the OS keychain through `keyring` in the desktop app when it is installed; plaintext passwords migrated at the first start; the master password still on top, and removing it returns to OS protection rather than plaintext; the command-line tools read the same key; status in the master password dialog; CI checks that the installed Windows service writes no plaintext
  - ✅ Phase 2: bundle `keyring` in the macOS and Linux desktop builds (Keychain, Secret Service); `systemd-creds` / TPM-sealed key in the Linux packages; key rotation; import the passwords FlameRobin keeps in its Secret Store (`org.flamerobin.FlameRobin:<connection>:<user>`); a *Saved passwords* page that lists where each server's password is kept
- ✅ **Tags as filters:** the fleet page filters by environment tag (with a count per tag, the tag next to each database); a maintenance window can cover only the databases with a tag, on a server or everywhere, read when it opens; a digest can cover every database with a tag in one message ([docs/FLEET.md](docs/FLEET.md), [docs/MAINTENANCE.md](docs/MAINTENANCE.md#maintenance-windows))
- ✅ **Frozen builds run system programs cleanly:** git, systemd-creds and the updater's installers no longer inherit the bundled libraries of the PyInstaller build (`LD_LIBRARY_PATH`), which broke `systemd-creds decrypt` on Ubuntu 26.04
- ✅ **@mentions and personal notifications:** `@user` in comments and change requests (description, comments, approval and rejection notes) notifies that user, only when they may see the object, notebook or database; authors hear when their request is approved, rejected, applied, fails or gets a comment; an inbox behind a bell in the top bar, @name completion, and optional e-mail through an administrator-chosen e-mail channel ([docs/NOTIFICATIONS.md](docs/NOTIFICATIONS.md))
- ✅ **Incident view:** pick a time and see the timeline, alerts, trace errors, slow statements and lock waits around it on one time axis, from fbadmin's records without connecting to the database; *Investigate…* next to an alert opens it at the alert's time ([docs/INCIDENT.md](docs/INCIDENT.md))
- ✅ **Explain a regression:** for a statement that got slower, the plan diff, the changes to its tables (DDL from the timeline, selectivity) and an optional AI suggestion; *Why slower?…* names the likely causes (a dropped or inactive index, outdated selectivity, a new full scan, a change to its tables) with the SQL that fixes each ([docs/MONITORING.md](docs/MONITORING.md#why-slower))
- ✅ **Errors next to regressions:** an error group links to its statement's regression history; the fleet page counts errors (and warns about a new kind); a tracked statement shows its errors ([docs/MONITORING.md](docs/MONITORING.md#continuous-trace), [docs/FLEET.md](docs/FLEET.md))
- ✅ **Fleet follow-ups:** a "since yesterday" column (hourly snapshots: worse or better, new and resolved problems) and saved filters per user
- ✅ **Unused index follow-up:** with partial evidence, offer to turn on the continuous trace with a low threshold for a week, put the previous settings back and remind (alert event, inbox) when the week is over ([docs/MONITORING.md](docs/MONITORING.md#collecting-better-evidence))

## Milestone 2.7 — Server edition and follow-ups ✅

- ✅ **Server MSI: server mode, first administrator and HTTPS at install:** `SERVER_MODE`, `ADMIN_USER` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` (a one-time file deleted once the account exists, hidden in MSI logs) and `CERTFILE` / `KEYFILE`, so a silent install is ready for other machines without editing `fbadmin.toml` ([docs/admin/service.md](docs/admin/service.md))
- ✅ **Reported issues (result grid):** spreadsheet-style selection of cells, rows and columns ([#14](https://github.com/mariuz/fbadmin/issues/14)), a Copy menu with headers, IN lists, INSERT / UPDATE / UPDATE OR INSERT, CSV, JSON and Markdown ([#15](https://github.com/mariuz/fbadmin/issues/15)), a context menu in the grid and the native right-click menu in the desktop app ([#16](https://github.com/mariuz/fbadmin/issues/16)), Execute + Fetch all with Shift+F5 ([#13](https://github.com/mariuz/fbadmin/issues/13)), and the Messages tab with the real row count and fetch time ([#12](https://github.com/mariuz/fbadmin/issues/12))
- ✅ **Upgrade test for the server packages:** CI installs the latest release's MSI and deb, adds data and changes settings, upgrades to the new build and checks that `fbadmin.toml`, the data, the service account and the firewall rule survive and that the new program runs; same-version rebuilds replace the installed MSI (rpm: inspected only, the runners have no rpm-based systemd)
- ✅ **Release from the Actions UI:** a manual *Cut release* workflow that checks the version and release notes, creates the tag and starts the release, so a release needs no local git
- ✅ **Disconnect follow-ups:** a browser tab that never said goodbye (a crashed browser) is forgotten after `FBADMIN_TAB_TIMEOUT` without a heartbeat, and the last one disconnects everything; an opt-in *connect when fbadmin starts* per server for desktop users ([docs/SECURITY.md](docs/SECURITY.md#disconnect))
- ✅ **Trace: one row per statement:** pair each statement's start and finish events, so a statement shows as *running* until it finishes; procedures, functions and triggers likewise, and a checkbox back to every event ([docs/MAINTENANCE.md](docs/MAINTENANCE.md#one-row-per-statement))
- ✅ **Server-side export of very large results:** stream CSV, TSV, JSON, SQL or XLSX from the server straight to a download, without going through the browser: from the result grid and the Export dialog, in a read-only snapshot transaction, XLSX over several sheets past Excel's row limit ([docs/QUERY_TOOL.md](docs/QUERY_TOOL.md#very-large-results-written-by-the-server))
- ✅ **Resumable uploads:** chunked restore uploads that continue after a dropped connection (multi-GB backups over a VPN): retries with backoff, continues from the byte that arrived, and continues a stopped upload when the same file is chosen again ([docs/MAINTENANCE.md](docs/MAINTENANCE.md#resumable-uploads))
- ✅ **Release 2.7.0:** resumable uploads, server-side export of very large results, one trace row per statement, @mentions, the incident view and regression explanations ([docs/release-notes/v2.7.0.md](docs/release-notes/v2.7.0.md))
- ✅ **Release 2.7.1:** unchecking *Save password* forgets the password at Disconnect ([#21](https://github.com/mariuz/fbadmin/issues/21)), and Disconnect in server mode ([docs/release-notes/v2.7.1.md](docs/release-notes/v2.7.1.md))
- ✅ **Release 2.7.2:** the weekly screenshot check in CI, the concurrency stress test for the native driver, and documentation screenshots of the current UI ([docs/release-notes/v2.7.2.md](docs/release-notes/v2.7.2.md))
- ✅ **Smarter autocompletion:** columns of CTEs and derived tables (and the output parameters of selectable procedures), procedure and function parameters inserted as placeholders with a signature while typing arguments, keywords that fit the clause, and the columns of the tables in scope in expressions ([guide](docs/QUERY_TOOL.md#autocompletion))
- ✅ **Topbar on narrower windows:** the desktop topbar measures its buttons and moves those that do not fit into the **⋯** menu of the tablet layout, least used first (About, Library, Schedules, Add server, the theme), so nothing is cut off at any width or in any language; they come back when the window grows; topbar items registered by features and plugins can give a `priority` ([docs/MOBILE.md](docs/MOBILE.md))
- ✅ **Readiness endpoint:** `/api/health/ready` also checks fbadmin's own storage (a write to the data directory, the security database in server mode) and that the scheduler is alive; 503 with the failing checks, each limited to 3 seconds so a hung disk cannot hang the probe; readiness probes of the Kubernetes manifests, the Helm chart and the Docker `HEALTHCHECK` use it ([docs/admin/service.md](docs/admin/service.md#health-checks))
- ✅ **Screenshot check in CI:** a weekly job regenerates the documentation screenshots (`E2E_SHOTS`) twice and opens a pull request when they changed, leaving out the pixels that differ between the two runs; `shot()` shows fixed dates and times ([docs/DEVELOPMENT.md](docs/DEVELOPMENT.md))
- ✅ **Concurrency stress test for the native driver:** disconnect, cancel, close and drop while fetching, in a loop, to catch use-after-free crashes early (`tests/test_native_stress.py`, in the native-driver CI jobs; see [DRIVERS.md](docs/DRIVERS.md#tests-and-ci))

## Milestone 2.8 — Reach and integrations ✅

- ✅ **SSH tunnel per server:** reach a Firebird server whose port is only open to its own host, or behind a bastion, with a password, a private key or the SSH agent (desktop mode); the host key is pinned at the first connection and checked afterwards; secrets are stored like Firebird passwords (vault, per user for shared servers); both drivers, the services API and the command-line tool go through it ([docs/CONNECTIONS.md](docs/CONNECTIONS.md#ssh-tunnels))
- ✅ **MCP server:** AI assistants list servers and objects, read DDL and plans and run SQL through fbadmin: `POST /api/mcp` (Streamable HTTP, API token in server mode) and `fbadmin mcp` (stdio, local or forwarding to a server); every tool call goes through the REST API with the caller's permissions, hidden objects and audit log; SQL runs in a read-only transaction unless `FBADMIN_MCP_WRITES=1` ([docs/MCP.md](docs/MCP.md))
- ✅ **Import connections from other tools:** FlameRobin `fr_databases.conf` and DBeaver `data-sources.json` (found automatically in desktop mode), grouped into servers per host, port and user, merged with servers already registered; passwords only where the tool stores them readably, and only if the user asks ([docs/CONNECTIONS.md](docs/CONNECTIONS.md#import-connections-from-flamerobin-and-dbeaver))
- ✅ **Pivot view in the result grid:** **Pivot** next to **Chart**: one or two row fields, an optional column field, count/sum/average/min/max of a column, totals, shaded cells, copy as TSV, load all rows ([docs/CHARTS.md](docs/CHARTS.md#pivot))
- ✅ **Schema lint:** tables without a primary key, redundant indices (Firebird indexes foreign keys itself, so the rule finds the extra index next to the one it made), foreign keys of another type than the referenced column, `CHAR` where `VARCHAR` fits, names that are or will become reserved words, names that need quotes; with the fix SQL; per database, per table (Lint tab) and in the check-up ([docs/SCHEMA_TOOLS.md](docs/SCHEMA_TOOLS.md#schema-lint))
- ✅ **Point-in-time restore helper:** a wizard: choose a backup (or the latest one before a time), see the level chain behind it, restore it into a new file and register it; fbadmin keeps a copy of the nbackup history so it still works when the database is lost ([docs/MAINTENANCE.md](docs/MAINTENANCE.md#point-in-time-restore))
- ✅ **VS Code extension:** a thin client to an fbadmin server: servers, databases and objects in a view, run the selection (or the editor) with results beside it and errors underlined, open DDL in the editor, autocommit or commit/rollback; API token in VS Code's secret storage for server mode; tested in VS Code stable and 1.85 against a real fbadmin ([docs/VSCODE.md](docs/VSCODE.md))
- ✅ **Release 2.8.1:** push notifications for alerts, signed releases with SBOMs and provenance, and new driver benchmarks ([docs/release-notes/v2.8.1.md](docs/release-notes/v2.8.1.md))
- ✅ **Release 2.9.0:** the web UI on React 19, Vite 8 and TypeScript 7, and updated editor and formatter packages ([docs/release-notes/v2.9.0.md](docs/release-notes/v2.9.0.md))
- ✅ **Several columns from autocompletion ([#33](https://github.com/mariuz/fbadmin/issues/33)):** tick columns in the completion list and insert them together, each with its alias ([docs/QUERY_TOOL.md](docs/QUERY_TOOL.md#autocompletion))

## Milestone 3.0 — Teams and distribution ⬜

- ⬜ **SAML sign-in** and **SCIM** user provisioning from a company directory
- ⬜ **More install channels:** apt and yum repositories, Homebrew, winget, Flatpak on Flathub
- ⬜ **Independent security review** of server mode
- ⬜ **Screen reader testing** with NVDA and VoiceOver, beyond the automated axe checks

## Ongoing ⬜

- ⬜ **Code signing** of the desktop builds (deferred; the workflow is ready and needs the owner's certificates as repository secrets)
- ⬜ **Community translations** through Weblate, and more languages
- ⬜ **Translation review:** native speakers review the terms added since 2.4 (through Weblate)
- ✅ **Phone and tablet layout** for checking on servers away from a desk: the Object Explorer as a drawer, a ⋯ menu for the toolbar, touch-sized targets, long-press and ⋮ action sheets, full-screen dialogs, the server overview as the phone landing page, a collapsible sidebar on tablets, and add-to-home-screen icons; tested on emulated Pixel, iPhone and iPad screens with accessibility audits in all themes ([docs/MOBILE.md](docs/MOBILE.md))
- ⬜ **Firebird 6.0 final release** (expected towards the end of 2027): when it ships, switch CI from the `6-snapshot` image to the release image and remove the workarounds the engine no longer needs

## How to contribute to the roadmap

Open an issue with the `roadmap` label. Describe the workflow (what you do today, for
example in isql, FlameRobin or IBExpert) and what fbadmin should do. Items are
prioritised by how many people need them and how Firebird-specific they are: things no
generic SQL tool does well come first.
