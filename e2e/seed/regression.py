"""Seed a query regression for the e2e test of "Why slower?" (e2e/tests/regression-explain.spec.ts).

Usage: FBADMIN_DATA_DIR=<dir> python regression.py <server_id> <db_id> <path> <host> <port> <user> <password>
Creates ORDERS and CUSTOMERS with an index that is then made inactive (directly, so fbadmin's timeline only
has the event planted here, an hour before the statement got slower), runs before and after, and
deadlocks the continuous trace saw on it.
"""

import sys
import time

import firebirdsql
from fbadmin import timeline
from fbadmin.monitoring import history, regressions, trace_errors

sid, dbid, path, host, port, user, password = sys.argv[1:8]
con = firebirdsql.connect(host=host, port=int(port), database=path, user=user, password=password)
cur = con.cursor()
cur.execute("CREATE TABLE CUSTOMERS (ID INTEGER NOT NULL, NAME VARCHAR(60), CONSTRAINT PK_CUSTOMERS PRIMARY KEY (ID))")
cur.execute("CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY, CUSTOMER_ID INTEGER, ORDER_DATE DATE, TOTAL NUMERIC(12,2))")
con.commit()
cur.execute("CREATE INDEX IX_ORDERS_DATE ON ORDERS (ORDER_DATE)")
con.commit()
cur.execute("ALTER INDEX IX_ORDERS_DATE INACTIVE")
con.commit()
con.close()

SQL = ("SELECT O.ID, O.TOTAL, C.NAME FROM ORDERS O JOIN CUSTOMERS C ON C.ID = O.CUSTOMER_ID "
       "WHERE O.ORDER_DATE >= ? ORDER BY O.ORDER_DATE")
FAST = """Select Expression
    -> Sort (record length: 52, key length: 8)
        -> Nested Loop Join (inner)
            -> Filter
                -> Table "ORDERS" as "O" Access By ID
                    -> Bitmap
                        -> Index "IX_ORDERS_DATE" Range Scan (lower bound: 1/1)
            -> Filter
                -> Table "CUSTOMERS" as "C" Access By ID
                    -> Bitmap
                        -> Index "PK_CUSTOMERS" Unique Scan"""
SLOW = """Select Expression
    -> Sort (record length: 52, key length: 8)
        -> Nested Loop Join (inner)
            -> Filter
                -> Table "ORDERS" as "O" Full Scan
            -> Filter
                -> Table "CUSTOMERS" as "C" Access By ID
                    -> Bitmap
                        -> Index "PK_CUSTOMERS" Unique Scan"""
now = time.time()
hs = history.get_store()
for i in range(12):
    regressions.record(hs, sid, dbid, SQL, 0.18 + (i % 4) * 0.02, plan=FAST, source="trace", ts=now - 4 * 86400 + i * 21600)
for i in range(6):
    regressions.record(hs, sid, dbid, SQL, 7.5 + i * 0.6, plan=SLOW, source="trace", ts=now - 3000 + i * 300)
tl = timeline.get_store()
tl.add(sid, dbid, "schema", "ddl", "ALTER INDEX IX_ORDERS_DATE INACTIVE", detail="ALTER INDEX IX_ORDERS_DATE INACTIVE;",
       username="devon", ts=now - 3300)
tl.add(sid, dbid, "data", "grid", "Rows changed in the grid", detail="CUSTOMERS: 12 row(s)", username="maria",
       ts=now - 2 * 86400)
dead = trace_errors.parse({"type": "ERROR AT JStatement::execute",
                           "text": "h\n335544336 : deadlock\n335544878 : concurrent transaction number is 4821"})
for i in range(5):  # deadlocks on the statement, with its literals: the same statement for the regressions
    trace_errors.record(sid, dbid, dead, sql=SQL.replace("?", f"'2026-12-{10 + i}'"), user="APP", attachment=300 + i,
                        ts=now - 2400 + i * 200)
print(regressions.sql_hash(SQL))
