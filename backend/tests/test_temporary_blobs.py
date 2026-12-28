"""Temporary BLOBs (computed values, not stored in a table) read through both drivers.

Firebird 6 snapshots from 6.0.0.2561 (December 2026) answered "invalid BLOB ID" when firebirdsql
read one; the native driver was not affected. Snapshot 6.0.0.2610 reads them again with the same
firebirdsql 1.5.1, so the engine changed back (docs/FIREBIRD6.md). This test catches a recurrence
on any version.
"""

from __future__ import annotations

import pytest

from .conftest import requires_server
from .drivers_util import native_status, use_driver

DRIVERS = ["firebirdsql", pytest.param("native", marks=pytest.mark.skipif(
    not native_status()[0], reason="native driver unavailable"))]

SETUP = """
CREATE PROCEDURE ECHO (S VARCHAR(100)) RETURNS (B BLOB SUB_TYPE TEXT) AS
BEGIN
  B = S || S;
  SUSPEND;
END;
COMMIT
"""

CASES = [
    ("a cast", "SELECT CAST('cast' AS BLOB SUB_TYPE TEXT) FROM RDB$DATABASE", ["cast"]),
    ("several rows", "SELECT CAST('row' || n AS BLOB SUB_TYPE TEXT) FROM "
                     "(SELECT 1 AS n FROM RDB$DATABASE UNION ALL SELECT 2 FROM RDB$DATABASE) ORDER BY 1",
     ["row1", "row2"]),
    ("a procedure output", "SELECT B FROM ECHO('pro')", ["propro"]),
    ("EXECUTE BLOCK output", "EXECUTE BLOCK RETURNS (B BLOB SUB_TYPE TEXT) AS "
                             "BEGIN B = 'eb'; SUSPEND; B = (SELECT B FROM ECHO('x')); SUSPEND; END",
     ["eb", "xx"]),
    ("a large one", "SELECT LPAD(CAST('' AS BLOB SUB_TYPE TEXT), 100000, 'z') FROM RDB$DATABASE", ["z" * 100000]),
]


@requires_server
@pytest.mark.parametrize("driver", DRIVERS)
def test_temporary_blobs(client, database, monkeypatch, driver):
    use_driver(monkeypatch, driver)
    sid, dbid = database
    base = f"/api/servers/{sid}/databases/{dbid}"
    r = client.post(base + "/execute", json={"sql": SETUP}).json()
    assert r.get("error") is None, r
    q = client.post("/api/query/sessions", json={"server_id": sid, "database_id": dbid}).json()["session_id"]
    try:
        for what, sql, expected in CASES:
            res = client.post(f"/api/query/sessions/{q}/execute", json={"sql": sql}).json()["results"][-1]
            assert res.get("error") is None and res.get("kind") != "error", (what, res)
            assert [row[0] for row in res["rows"]] == expected, what
    finally:
        client.delete(f"/api/query/sessions/{q}")
