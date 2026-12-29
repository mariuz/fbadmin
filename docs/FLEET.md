# Fleet health

**Fleet health** (a button on the [Overview](OVERVIEW.md) page, ▦ Overview in the top bar) shows every
database you can see in one table, with the newest of what fbadmin records about it. The worst
databases come first.

![Fleet health: every database in one table](screenshots/fleet-health.png)

| Column | From |
|---|---|
| **Status** | the worst signal of the row: *critical*, *warning*, *OK*, or *unknown* when nothing is recorded yet; the problems that set it are listed under it |
| **Check-up** | the newest [performance check-up](MONITORING.md#performance-check-up), run by hand or [on a schedule](MONITORING.md#scheduled-check-up) |
| **Forecast** | the newest [capacity forecast](MONITORING.md#capacity-forecast): the nearest limit, or *no limit near* |
| **Backup** | the newest successful [scheduled backup](MAINTENANCE.md#scheduled-jobs), and whether a later one failed |
| **Drift** | the newest [schema drift check](SCHEMA_DRIFT.md) |
| **Change requests** | [change requests](CHANGE_REQUESTS.md) open, approved and failed |
| **History / trace** | when the [history](MONITORING.md#history) was last sampled, and the state of the [continuous trace](MONITORING.md#continuous-trace) |
| **Errors (24 h)** | errors the [continuous trace](MONITORING.md#continuous-trace) saw in the last 24 hours, the lock conflicts among them, and the kinds of error not seen in the week before; *–* when the trace is off and saw none |
| **Alerts (24 h)** | [alerts](ALERTS.md) sent for the database in the last 24 hours |
| **Since yesterday** | how the row changed since about a day ago: *worse* or *better*, the problems that are new (+) and those resolved (✓); see below |

Click a cell to open that view of the database. Filter by status (or *needing attention*: critical and
warning) and by [environment tag](PRODUCTION_GUARD.md) (production, staging, test, development or
*untagged*; each choice shows how many databases have it), search by name or problem, and sort by the
underlined column headers. The tag is shown next to the database name, and the tag filter is remembered
in the browser. The page refreshes every minute.

**Opening the page connects to no database.** The values come from fbadmin's own records, so the page is
quick with many databases and never asks for a password; a check that never ran shows "never run", a
database without a backup schedule "not scheduled". For live reachability, sizes and connections, use the
[server overview](OVERVIEW.md) (**Live overview** on the page).

## Since yesterday

Every hour fbadmin records the status and the problems of every registered database (a small table next
to the [history](MONITORING.md#history), kept for 8 days). The **Since yesterday** column compares each
row with the newest record that is at least a day old: *worse* when the status rose (OK to warning,
warning to critical, or a problem where nothing was recorded), *better* when it fell, and *no change*
otherwise. Under it are the problems that appeared since then and those that were resolved. Problems are
matched by kind, so "backup 40 h old" and "backup 41 h old" are the same problem.

The records are written while fbadmin runs. A fresh install or a database added today has no record a day
old: the column compares with the oldest record when it is at least 6 hours old, and shows *–* until then.
Sort by the column to see the databases that got worse first.

## Saved filters

**Save filter…** keeps the current status filter, environment tag, search and sort under a name; pick it
from **Saved filters** to apply it again. Check *open with it* (or **Make default** on a saved filter) and
the page opens with that filter. In server mode every user has their own saved filters (at most 30); they
are deleted with the user.

## What makes a row critical or a warning

| Critical | Warning |
|---|---|
| a critical check-up finding | a check-up warning |
| a critical forecast finding (a limit within 30 days, or 95 % used) | a forecast warning (within 180 days, or 80 % used) |
| the newest scheduled backup failed, or the newest successful one is more than a week old | the newest successful backup is more than 36 hours old |
| a critical alert in the last 24 hours | schema drift, a failed change request, sampling errors or no sample for an hour, the continuous trace not running, a new kind of error in 24 hours |

## Weekly digest

A **Digest** schedule ([Scheduled jobs](MAINTENANCE.md#scheduled-jobs)) sends one message per database to
e-mail, Slack, webhook or push channels: what happened over the last 1, 7, 14 or 30 days. It covers:

* the status of the database and its problems, as on this page;
* the newest check-up, and the findings scheduled check-ups found new in the period;
* the capacity forecast's nearest limit, and how much the database grew;
* query regressions (the five worst);
* backups made and failed, and the newest;
* change requests proposed, applied, open and failed;
* errors seen by the [continuous trace](MONITORING.md#continuous-trace), with lock conflicts and the
  most frequent errors;
* alerts sent, by event, and new [comments](COMMENTS.md).

**A digest for an environment tag.** Set *Covers* to a tag instead of *this database*, and one message
covers every database with that tag that the user who scheduled it may read, on every server: a status
line per database (the worst first), then a section for each, as above. "Every Monday at 7, the
production databases" is one schedule, not one per database; a database tagged later is included from
the next run. The schedule still belongs to the database it was created on, which decides who may see
and change it.

Like this page, the digest connects to no database. E-mails also carry it as a Markdown file. A run
fails only when no channel could be reached, and every run keeps the digest in the schedule's history.
In server mode the digest runs as the user who scheduled it.

## Who sees what

The table lists the databases you may read (in server mode, with at least the *read* level). The values
come from records any user of that database can open, such as the check-up report and the forecast.

## API

The digest is a schedule of kind `digest` with `{"digest": {"channels": [...], "days": 7, "tag": null}}`
(`/api/schedules`; `tag` set to an environment tag or `untagged` covers every database with it).
`GET /api/fleet` (`?tag=production`, or `untagged`) returns `{generated_at, counts, tag, tags, databases: [...]}`;
`tags` counts the databases you may read per tag, whatever the filter. Each database has `tag`, `status`,
`problems` (and their kinds in `problem_keys`), `history`, `checkup`, `forecast`, `backup`, `drift`,
`changes`, `trace`, `alerts_24h`, `errors_24h`, `schedules` and `since`: `null` when there is no record old
enough, else `{at, status, change, new, resolved}` with `change` one of `worse`, `better` or `same`.

Saved filters: `GET /api/fleet/filters` lists yours, `POST /api/fleet/filters` saves one
(`{name, status, tag, q, sort, default}`; `status` is empty, `attention`, `critical`, `warning`, `ok` or
`unknown`; `sort` is `status`, `database`, `checkup`, `backup`, `errors`, `alerts` or `since`),
`PUT /api/fleet/filters/{id}` changes it and `DELETE /api/fleet/filters/{id}` deletes it. Names are unique
per user, and only one filter is the default.
