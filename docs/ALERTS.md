# Alerts

fbadmin can send a message when something needs attention: a scheduled backup failed, a backup
could not be restored, validation found errors, the transaction gap is growing, a replica is
falling behind, or a database cannot be reached. Open **🔔 Alerts** in the toolbar, or
**Alert rules…** in a database's context menu.

Alerts have two parts:

- **Channels** say where messages go: email, Slack, a webhook or push notifications.
- **Rules** say when to send and to which channels.

## Channels

| Kind | Settings | Notes |
|---|---|---|
| Email (SMTP) | host, port, security (`starttls`, `ssl`, `none`), user name, password, from, to | `to` takes several addresses separated by commas. The default port is 587 for STARTTLS, 465 for SSL and 25 for plain SMTP. |
| Slack-compatible webhook | incoming webhook URL | Works with Slack, Mattermost, Rocket.Chat and other services that accept Slack-style `{"text": …}` payloads. |
| Webhook (JSON) | URL, optional signing secret | fbadmin POSTs the alert as JSON (see below). |
| Push notification | optional contact | Notifications on phones and in browsers (see [Push notifications](#push-notifications)). |

**Send test** delivers a test message right away and shows the error if delivery fails.

### Secrets

Passwords, webhook URLs and signing secrets are never shown again after saving:

- The API returns `********` in their place.
- Saving the form with `********` keeps the stored value.

Any setting can be written as `env:NAME`; fbadmin then reads it from its environment each time
it sends. That keeps secrets out of the data directory, which suits Docker and Kubernetes
secrets:

```yaml
# docker compose
environment:
  SLACK_WEBHOOK: https://hooks.slack.com/services/...
# the channel's webhook URL setting: env:SLACK_WEBHOOK
```

Channels and rules are stored in `<data dir>/alerts.json` (file mode `0600`). In server mode,
only administrators can see or change alerts.

### Webhook payload

```json
{
  "id": "3f9c1a2b7d4e",
  "event": "backup.verify_failed",
  "level": "critical",
  "title": "Backup of sales failed its test restore",
  "message": "The backup sales_20261020-020000.fbk of /data/sales.fdb could not be restored: …",
  "server": "production", "server_id": "a1b2c3", "database": "sales", "database_id": "d4e5f6",
  "time": 1792461600.0,
  "rule": "Backups", "rule_id": "9a8b7c",
  "details": {"file": "…"}
}
```

The headers are:

- `X-Fbadmin-Event`: the event id.
- `X-Fbadmin-Signature`: sent when the channel has a signing secret. Its value is
  `sha256=<hex HMAC-SHA256 of the raw body, keyed with the secret>`. Check it on the receiving
  side before trusting the payload.

### Push notifications

A push channel sends alerts to phones and browsers as notifications, also while fbadmin is closed.

1. Open **🔔 Alerts** on the phone or in the browser that should get them.
2. Under **Push notifications**, choose **Notify this device** and allow notifications. The first
   time, this also creates a channel named *Push notifications*.
3. Tick the channel in your [rules](#rules), and use **Send test** to try it.

Tapping a notification opens the database's [incident view](INCIDENT.md) at the time
of the alert, or the Alerts tab when the alert is not about a database you can open.

You can have several push channels, for example one for critical alerts and one for everything.
Each device chooses its channels. The table lists every device with its last notification or error,
and removes devices you no longer have.

**Requirements**

- Browsers allow push notifications only over **HTTPS**, or on `localhost`.
- **iPhone and iPad** (16.4 or later): first [add fbadmin to the home screen](MOBILE.md#add-to-the-home-screen)
  and open it from there.
- The fbadmin server must reach the push services over HTTPS: `fcm.googleapis.com` (Chrome and
  others), `updates.push.services.mozilla.com` (Firefox), `web.push.apple.com` (Safari) and
  `*.notify.windows.com` (Edge on Windows). `HTTPS_PROXY` is respected.

**What the push service sees.** The message is encrypted for the one browser that gets it
([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)); the push service sees its size and time, and the
channel's **contact**. That is an e-mail address or `https://` URL where the service's operators can
reach you, and without one fbadmin sends its project page. The notification itself can appear on a
locked screen: choose the rules with that in mind.

**Limits.** The text is cut to 600 characters. A push service keeps a message for a device that is
switched off for 24 hours.

**Storage.** fbadmin's push keys and the devices are in `<data dir>/webpush.json` (file mode `0600`).
Keep this file when you move the data directory: with new keys, every device has to be turned on
again. A device whose browser turned notifications off is removed with the next message. In server
mode a device belongs to the administrator who turned it on, and gets nothing while that account is
disabled or no longer an administrator; deleting the account deletes its devices.

## Rules

A rule picks an event, an optional scope, the channels and a **cool-down**. While a rule is
cooling down, the same alert is not sent again (60 minutes by default; 0 sends every time).

### Events

fbadmin raises these when they happen. A rule can cover all servers, one server or one
database.

| Event | When |
|---|---|
| `schedule.failed` | Any scheduled job fails: a backup, sweep or validation, a failed test restore, a failed upload, or validation errors. |
| `backup.verify_failed` | A scheduled backup could not be restored in its [test restore](MAINTENANCE.md#test-restores). |
| `validation.errors` | A scheduled online validation reported errors. |
| `upload.failed` | A backup could not be uploaded to its [cloud storage target](MAINTENANCE.md#cloud-storage-targets). |
| `query.regression` | A statement got slower, or changed its plan and got slower ([Query regressions](MONITORING.md#query-regressions)). Sent again when the regression changes, and once (*resolved*) when it is back to normal. |
| `trace.errors` | The [continuous trace](MONITORING.md#continuous-trace) sees a kind of error not seen in the previous 7 days, or a spike of one (deadlocks, lock conflicts, …). |
| `comment.added` | Someone [comments](COMMENTS.md) on an object or a notebook. |
| `change.request` | A [change request](CHANGE_REQUESTS.md) is proposed, approved, rejected, withdrawn, applied or fails. |
| `checkup.findings` | A [scheduled check-up](MONITORING.md#scheduled-check-up) has new findings: a finding that appears, gets more severe or names new objects. One *resolved* message follows when they are gone. |
| `capacity.forecast` | A [capacity forecast](MONITORING.md#capacity-forecast) finds a limit near: the space budget, the transaction counter, a sequence's column or a table's 255 formats. Sent once per finding and severity, when it appears or gets worse. |
| `restore.drill_failed` | A [restore drill](BACKUP_ENCRYPTION_DRILLS.md#restore-drills) failed: no backup or too old, missing key, the restore, the validation or reading a table failed. When a drill works again, one *resolved* message follows. |
| `unused.evidence` | An [evidence collection](MONITORING.md#collecting-better-evidence) for the unused index finder is over: the continuous trace saw every statement above a low threshold for a week (or the days chosen). |
| `schema.drift` | A scheduled [drift check](SCHEMA_DRIFT.md) found differences from its baseline. A different drift is sent at once, even during the cool-down; when the drift is gone, one *resolved* message follows. |

During a [maintenance window](MAINTENANCE.md#maintenance-windows) that mutes alerts, alerts for what it
covers are recorded in the history, marked *muted*, but not sent.

`schedule.failed` also covers the three more specific events. A rule on `schedule.failed` and
another on `backup.verify_failed` therefore both send their message when a test restore fails.

### Conditions

Condition rules watch one database. A background thread checks them every minute
(`FBADMIN_ALERT_INTERVAL`, in seconds); **Check now** runs a check at once.

| Condition | Threshold (default) | What is checked |
|---|---|---|
| `oat_gap` | 10,000 transactions | Next transaction minus the oldest active transaction (OAT), from `MON$DATABASE`. The alert names the attachment holding the OAT: user, address and process. It is critical at ten times the threshold. |
| `long_transaction` | 3,600 seconds | Transactions older than the threshold in `MON$TRANSACTIONS`. fbadmin's own and system attachments are ignored. |
| `replication_lag` | 5 segments | How many journal segments the replica's replication sequence is behind the primary's. The rule names both sides (Firebird 4 or newer). |
| `database.unreachable` | — | fbadmin cannot open its metadata connection. |

How a condition is reported:

- An alert is sent when the condition starts.
- While it lasts, the alert repeats each time the cool-down ends.
- One **Resolved** message is sent when it clears; this can be turned off per rule.
- The rules table shows each rule's last check (ok, firing or error) and the error when the
  check could not run, for example a password that is not saved.

The checks use the database's metadata connection, so the server password must be saved. On
the monitoring tables, use an account that sees all attachments (SYSDBA, the owner, or a user
with the `MONITOR_ANY_ATTACHMENT` privilege). Otherwise other users' transactions are not
visible.

## History

**Sent alerts** lists the last 500 alerts with the delivery result for each channel. It is
stored in `<data dir>/alert_history.json`. A failed delivery is recorded there and logged; it
never stops the job that raised the alert. **Investigate…** next to an alert for a database opens the
[incident view](INCIDENT.md) at the time of the alert.

## API

| Endpoint | Purpose |
|---|---|
| `GET /api/alerts/events` | event and condition types with default thresholds |
| `GET/POST /api/alerts/channels`, `PUT/DELETE /api/alerts/channels/{id}` | channels (secrets masked) |
| `POST /api/alerts/channels/{id}/test` | send a test message (`{ok, result}` or `{ok: false, error}`) |
| `GET/POST /api/alerts/rules`, `PUT/DELETE /api/alerts/rules/{id}` | rules, with the last check of condition rules |
| `POST /api/alerts/rules/{id}/check` | run a condition rule's check now |
| `GET/DELETE /api/alerts/history` | sent alerts |

## Testing

`backend/tests/test_alerts.py` covers several layers:

- Webhook and Slack deliveries go to a real local HTTP server, and the HMAC signature is
  checked.
- The condition checks run against a real Firebird server, with a transaction held open.
- Test restores and validation run on real schedules.
- Email goes to a real SMTP server (Mailpit) when `FBADMIN_TEST_SMTP_HOST` is set:

```bash
scripts/smtp-test-server.sh            # prints the FBADMIN_TEST_SMTP_* exports
scripts/storage-test-servers.sh        # S3/Azure/GCS emulators, for the backup-upload test
pytest -q backend/tests/test_alerts.py
```
