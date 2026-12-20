"""Seed fbadmin's monitoring records for the incident view e2e test (e2e/tests/incident.spec.ts).

Usage: FBADMIN_DATA_DIR=<dir> python incident.py <server_id> <db_id> <at>
Writes history samples with a lock-wait burst, trace errors, statement runs and timeline events around <at>.
"""

import sys

from fbadmin import timeline
from fbadmin.monitoring import history, probes, regressions, trace_errors

sid, dbid, at = sys.argv[1], sys.argv[2], float(sys.argv[3])
hs = history.get_store()
waits = reads = 0
for m in range(-45, 46):
    burst = -3 <= m <= 6
    waits += 900 if burst else 6
    reads += 240_000 if burst else 90_000 + 4_000 * (m % 5)
    snap = {k: 0 for k in probes.COUNTERS + probes.GAUGES}
    snap.update(ts=at + m * 60, record_waits=waits, page_reads=reads, next_transaction=50_000 + m * 40, oat=49_000,
                attachments=38 + (m % 4), active_statements=(14 if burst else 4) + (m % 3),
                stalled_statements=6 if burst else 0, transactions=40)
    hs.add_sample(sid, dbid, snap)

dead = trace_errors.parse({"type": "ERROR AT JStatement::execute",
                           "text": "h\n335544336 : deadlock\n335544878 : concurrent transaction number is 48211"})
conflict = trace_errors.parse({"type": "ERROR AT JStatement::execute",
                               "text": "h\n335544345 : lock conflict on no wait transaction"})
for i in range(14):
    trace_errors.record(sid, dbid, dead if i % 3 else conflict, sql="UPDATE ORDERS SET STATE = ? WHERE ID = ?",
                        user="APP", attachment=700 + i, ts=at - 150 + i * 35)
for i, (sec, sql) in enumerate([(48.2, "SELECT * FROM ORDERS WHERE ORDER_DATE >= ? ORDER BY CUSTOMER_ID"),
                                (31.0, "SELECT * FROM ORDERS WHERE ORDER_DATE >= ? ORDER BY CUSTOMER_ID"),
                                (12.4, "UPDATE ORDERS SET STATE = ? WHERE ID = ?"),
                                (6.8, "SELECT SUM(TOTAL) FROM ORDER_LINES WHERE ORDER_ID = ?"),
                                (2.1, "SELECT COUNT(*) FROM CUSTOMERS")]):
    regressions.record(hs, sid, dbid, sql, sec, source="trace", ts=at - 200 + i * 110)
for m in range(-40, 41, 7):
    regressions.record(hs, sid, dbid, "SELECT COUNT(*) FROM CUSTOMERS", 1.2 + (m % 3) * 0.4, source="trace", ts=at + m * 60)

tl = timeline.get_store()
tl.add(sid, dbid, "schema", "ddl", "DROP INDEX IX_ORDERS_DATE", detail="DROP INDEX IX_ORDERS_DATE;", username="devon",
       ts=at - 720)
tl.add(sid, dbid, "backup", "backup", "Backup started (nightly)", username="scheduler", ts=at - 2400)
tl.add(sid, dbid, "maintenance", "sweep", "Sweep", username="admin", ts=at + 1500)
