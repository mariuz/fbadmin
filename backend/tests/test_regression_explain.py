"""Explain a query regression (roadmap 2.6): plan facts and diff, the tables' changes from the timeline,
their indices, the likely causes, and the optional AI suggestion."""

from __future__ import annotations

import time

import firebirdsql

from fbadmin import ai, timeline
from fbadmin.ai.providers import AIProvider
from fbadmin.monitoring import history, regressions
from fbadmin.monitoring import regression_explain as X

from .conftest import HOST, PASSWORD, PORT, USER, requires_server
from .test_library import desktop  # noqa: F401 - fixture

SQL = "SELECT * FROM ORDERS O JOIN CUSTOMERS C ON C.ID = O.CUSTOMER WHERE O.ORDER_DATE >= ?"
FAST = """Select Expression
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
    -> Nested Loop Join (inner)
        -> Filter
            -> Table "ORDERS" as "O" Full Scan
        -> Filter
            -> Table "CUSTOMERS" as "C" Access By ID
                -> Bitmap
                    -> Index "PK_CUSTOMERS" Unique Scan"""


class Fake(AIProvider):
    name = "fake"
    calls: list[dict] = []

    def describe(self):
        return {"provider": "fake", "model": "fake-1"}

    def complete(self, system, prompt):
        Fake.calls.append({"system": system, "prompt": prompt})
        return f"## Why it got slower\nAnswer {len(Fake.calls)}\n```sql\nCREATE INDEX IX_ORDERS_DATE ON ORDERS (ORDER_DATE);\n```"


def _job(c, jid):
    for _ in range(200):
        j = c.get(f"/api/jobs/{jid}").json()
        if j["status"] != "running":
            return j
        time.sleep(0.05)
    raise AssertionError("job still running")


def test_plan_facts_and_tables():
    f = X.plan_facts(FAST)
    assert f == {"indices": ["IX_ORDERS_DATE", "PK_CUSTOMERS"], "tables": ["ORDERS", "CUSTOMERS"], "full_scans": []}
    pc = X.plan_change(FAST, SLOW)
    assert pc["indices_dropped"] == ["IX_ORDERS_DATE"] and pc["indices_added"] == []
    assert pc["full_scans_added"] == ["ORDERS"] and pc["full_scans_removed"] == []
    legacy = X.plan_facts("PLAN JOIN (O INDEX (IX_ORDERS_DATE, IX_B), C NATURAL)\nPLAN SORT (X ORDER IX_SORT)")
    assert legacy["indices"] == ["IX_ORDERS_DATE", "IX_B", "IX_SORT"] and legacy["full_scans"] == ["C"]
    assert X.tables_of(SQL, []) == ["ORDERS", "CUSTOMERS"]
    assert X.tables_of('update "Mixed" set a = 1', []) == ["Mixed"]
    assert X.tables_of(SQL, [SLOW], known={"CUSTOMERS", "ORDERS", "OTHER"}) == ["ORDERS", "CUSTOMERS"]


def _plant(sid: str, dbid: str, now: float) -> str:
    hs = history.get_store()
    for i in range(4):  # baseline: three days ago, fast with the index
        regressions.record(hs, sid, dbid, SQL.replace("?", f"'{i}'"), 0.2 + i * 0.01, plan=FAST, ts=now - 3 * 86400 + i * 60)
    for i in range(4):  # recent: an hour ago, slow with a full scan
        regressions.record(hs, sid, dbid, SQL, 6 + i, plan=SLOW, ts=now - 3600 + i * 60)
    return regressions.sql_hash(SQL)


def test_explain_from_records(desktop, monkeypatch):  # noqa: F811
    c = desktop
    s = c.post("/api/servers", json={"name": "erp", "host": "127.0.0.1", "port": 1}).json()
    db = c.post(f"/api/servers/{s['id']}/databases", json={"name": "shop", "path": "/nowhere/shop.fdb"}).json()
    sid, dbid = s["id"], db["id"]
    now = time.time()
    h = _plant(sid, dbid, now)
    tl = timeline.get_store()
    tl.add(sid, dbid, "schema", "ddl", "DROP INDEX IX_ORDERS_DATE", detail="DROP INDEX IX_ORDERS_DATE;", username="devon",
           ts=now - 3700)
    tl.add(sid, dbid, "data", "grid", "Rows changed in the grid", detail="CUSTOMERS: 3 row(s)", ts=now - 7200)
    tl.add(sid, dbid, "schema", "ddl", "CREATE TABLE OTHER (ID INTEGER)", ts=now - 7000)  # not about its tables
    tl.add(sid, dbid, "maintenance", "selectivity", "Index selectivity recomputed", ts=now - 1800)  # after, database-wide
    base = f"/api/servers/{sid}/databases/{dbid}/monitoring/regressions/{h}/explain"

    r = c.get(base)
    assert r.status_code == 200, r.text
    x = r.json()
    assert x["analysis"]["regression"] and x["changed_at"] == now - 3600
    assert x["plan_change"]["indices_dropped"] == ["IX_ORDERS_DATE"] and x["plan_change"]["full_scans_added"] == ["ORDERS"]
    assert not x["connected"] and x["problems"][0]["source"] == "database"
    assert x["tables"] == ["ORDERS", "CUSTOMERS"]
    titles = [(e["title"], e["when"]) for e in x["events"]]
    assert titles == [("Rows changed in the grid", "before"), ("DROP INDEX IX_ORDERS_DATE", "before"),
                      ("Index selectivity recomputed", "after")]
    assert x["events"][0]["names"] == ["CUSTOMERS"] and x["events"][2]["database_wide"]
    kinds = [(k["kind"], k["names"]) for k in x["causes"]]
    assert kinds[0] == ("index_missing", ["IX_ORDERS_DATE"]) and x["causes"][0]["event"]["user"] == "devon"
    assert ("table_change", ["CUSTOMERS"]) in kinds and ("full_scan", ["ORDERS"]) not in kinds
    assert c.get(base, params={"connect": "false"}).json()["problems"] == []
    assert c.get(f"/api/servers/{sid}/databases/{dbid}/monitoring/regressions/nope/explain").status_code == 404

    # the AI suggestion: off by default, then a job; follow-ups see the earlier answer
    monkeypatch.delenv("FBADMIN_AI_PROVIDER", raising=False)
    r = c.post(base + "/ai")
    assert r.status_code == 503 and "FBADMIN_AI_PROVIDER" in r.json()["detail"]
    ai.register_provider("fake", Fake)
    monkeypatch.setenv("FBADMIN_AI_PROVIDER", "fake")
    Fake.calls = []
    pv = c.post(base + "/ai/preview").json()
    assert "## Why it got slower" in pv["system"]
    p = pv["prompt"]
    assert "JOIN CUSTOMERS C ON C.ID = O.CUSTOMER" in p and 'Index "IX_ORDERS_DATE" Range Scan' in p and 'Table "ORDERS" as "O" Full Scan' in p
    assert "indices dropped: IX_ORDERS_DATE" in p and "DROP INDEX IX_ORDERS_DATE" in p and "index_missing" in p
    assert "could not be reached" in p
    assert _job(c, c.post(base + "/ai").json()["id"])["status"] == "finished"
    assert _job(c, c.post(base + "/ai", json={"question": "Can I force the old plan?"}).json()["id"])["status"] == "finished"
    items = c.get(base).json()["ai"]
    assert [i["question"] for i in items] == [None, "Can I force the old plan?"] and items[1]["model"] == "fake-1"
    assert "Your earlier explanation:\n## Why it got slower\nAnswer 1" in Fake.calls[1]["prompt"]
    assert c.post(f"/api/servers/{sid}/databases/{dbid}/monitoring/regressions/nope/explain/ai").status_code == 404
    # a new explanation (not a follow-up) starts over
    _job(c, c.post(base + "/ai").json()["id"])
    assert [i["question"] for i in c.get(base).json()["ai"]] == [None]


@requires_server
def test_explain_with_the_database(client, database):
    sid, dbid = database
    path = client.get(f"/api/servers/{sid}").json()["databases"][0]["path"]
    con = firebirdsql.connect(host=HOST, port=PORT, database=path, user=USER, password=PASSWORD)
    cur = con.cursor()
    cur.execute("CREATE TABLE CUSTOMERS (ID INTEGER NOT NULL, CONSTRAINT PK_CUSTOMERS PRIMARY KEY (ID))")
    cur.execute("CREATE TABLE ORDERS (ID INTEGER NOT NULL PRIMARY KEY, CUSTOMER INTEGER, ORDER_DATE DATE)")
    con.commit()
    cur.execute("CREATE INDEX IX_ORDERS_DATE ON ORDERS (ORDER_DATE)")
    con.commit()
    cur.execute("ALTER INDEX IX_ORDERS_DATE INACTIVE")
    con.commit()
    con.close()
    h = _plant(sid, dbid, time.time())
    x = client.get(f"/api/servers/{sid}/databases/{dbid}/monitoring/regressions/{h}/explain").json()
    assert x["connected"] and x["version"] and x["tables"] == ["ORDERS", "CUSTOMERS"]
    ix = {i["name"]: i for i in x["indices"]}
    assert ix["IX_ORDERS_DATE"]["inactive"] and ix["IX_ORDERS_DATE"]["columns"] == ["ORDER_DATE"]
    assert x["causes"][0]["kind"] == "index_inactive" and x["causes"][0]["sql"] == "ALTER INDEX IX_ORDERS_DATE ACTIVE;"
    # active again, the optimizer still avoids it: outdated selectivity
    con = firebirdsql.connect(host=HOST, port=PORT, database=path, user=USER, password=PASSWORD)
    con.cursor().execute("ALTER INDEX IX_ORDERS_DATE ACTIVE")
    con.commit()
    con.close()
    x = client.get(f"/api/servers/{sid}/databases/{dbid}/monitoring/regressions/{h}/explain").json()
    assert x["causes"][0]["kind"] == "index_unused" and x["causes"][0]["sql"] == "SET STATISTICS INDEX IX_ORDERS_DATE;"
    # the AI prompt has the definitions
    from fbadmin.monitoring import regression_explain

    _system, prompt = regression_explain.build(sid, dbid, h)
    assert "CREATE TABLE ORDERS" in prompt and "IX_ORDERS_DATE on ORDERS (ORDER_DATE)" in prompt
