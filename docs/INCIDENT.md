# Incident view

**Incident view…** (database context menu) answers "what happened around 14:05?": it puts what fbadmin
recorded about the database around a time on one time axis. It reads fbadmin's own records only, so it
opens without connecting to the database, even when the database is down or refusing connections.

![Incident view](screenshots/incident-view.png)

Pick the time in **Around** and the **Window** (± 10 minutes to ± 12 hours; the part after now is cut
off). Click anywhere on the chart to centre the view on that moment. **Investigate…** next to an alert in
the [alert history](ALERTS.md#history) opens the view at the time of the alert.

## Lanes

Each lane has its own scale (its maximum is shown on the right) and shares the time axis; hover a lane to
read the values at that moment. The dashed line marks the incident time.

| Lane | What | From |
|---|---|---|
| **Lock waits /s** | record waits per second | [history](MONITORING.md) samples |
| **Page reads /s** | page reads per second | history samples |
| **Active statements** | running statements; the tooltip adds the stalled ones | history samples |
| **Statement time** | one dot per statement run, on a log scale, with its text in the tooltip | the continuous trace and the statement history |
| **Errors** | one tick per error the trace saw; lock conflicts and deadlocks in the warning color, other errors in the danger color | the continuous trace |
| **Alerts** | alerts sent for the database or its server | the [alert](ALERTS.md) history |
| **Changes and jobs** | schema and data changes, backups, maintenance and upgrades | the [timeline](TIMELINE.md), without the parts that need a connection (`RDB$BACKUP_HISTORY`, migrations) |

The lanes from history samples stay empty when history is not recorded for the database, and the statement
and error lanes when the continuous trace is off; the view says so.

## Summary and tables

The cards above the tables give the peak lock-wait rate and when it happened, the number of errors (lock
errors apart, and the most frequent), the slowest statement, the last change before the incident time and
the number of alerts. Below them:

- **Changes, jobs and alerts**: every timeline event and alert in the window, with how long before or after the incident time;
- **Errors seen by the trace**: errors grouped by message, with the first and last time;
- **Slowest statements**: the 20 slowest runs in the window, with when they ran and how long they took.

## API

`GET /api/servers/{server_id}/databases/{db_id}/incident?at=&before=&after=` (read access to the
database): `at` is a Unix time (default now, a future time is refused), `before` and `after` are minutes
(default 30, at most 24 hours each). The answer holds `series` (samples with per-second rates), `events`,
`errors`, `statements`, `summary`, and `sources` (whether history and the continuous trace are on).
