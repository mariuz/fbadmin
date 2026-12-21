"""Seed a fleet snapshot from a day ago for the fleet e2e test (e2e/tests/fleet.spec.ts).

Usage: FBADMIN_DATA_DIR=<dir> python fleet.py <server_id> <db_id> <status> [<problem key>=<text> ...]
Writes one hourly snapshot (fbadmin/fleet.py) 25 hours old, so the page shows how the database changed since.
"""

import json
import sys
import time

from fbadmin import fleet

sid, dbid, status = sys.argv[1:4]
problems = [dict(zip(("key", "text"), p.split("=", 1), strict=True)) for p in sys.argv[4:]]
store = fleet._db()
with store._lock:
    store._db.execute("INSERT OR REPLACE INTO fleet_status VALUES (?, ?, ?, ?, ?)",
                      (sid, dbid, time.time() - 25 * 3600, status, json.dumps(problems)))
