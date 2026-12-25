"""Server-side export of very large results (roadmap 2.7): POST runs the statement read-only and returns a
one-time link; GET streams every row as CSV, TSV, JSON, SQL or XLSX without building the file first."""

from __future__ import annotations

import csv
import datetime as dt
import decimal
import io
import json
import time
import uuid

import pytest

from fbadmin.api import result_export as RE
from fbadmin.schema.xlsx_stream import MAX_CELL, column_letters, sheet_title, stream_xlsx

from .conftest import requires_server
from .test_access_fb import as_user, env, run  # noqa: F401 - the env fixture
from .test_maintenance import execute

N = 12_345
FILL = f"""EXECUTE BLOCK AS DECLARE I INTEGER = 1; BEGIN
  WHILE (I <= {N}) DO BEGIN
    INSERT INTO BIG VALUES (:I, 'row ' || :I, DATEADD(:I DAY TO DATE '2020-01-01'), :I * 1.25);
    I = I + 1;
  END
END"""


# ------------------------------------------------------------------ XLSX writer (no server)
def test_xlsx_values_sheets_and_limits():
    openpyxl = pytest.importorskip("openpyxl")
    row = [1, "a\x01b<&>\"", dt.date(2024, 2, 29), dt.datetime(2024, 1, 2, 3, 4, 5, 500000), dt.time(12, 30),
           decimal.Decimal("1.5"), decimal.Decimal("12345678901234567890.12"), None, True, b"\x01\xff", 2**60,
           dt.date(1800, 1, 1), "x" * (MAX_CELL + 10)]
    cols = ["ID", "S", "D", "TS", "T", "N", "BIG", "NUL", "B", "BIN", "I64", "OLD", "LONG"]
    data = b"".join(stream_xlsx(cols, [[row] * 3, [row] * 2], "Q:1", max_rows=3))
    wb = openpyxl.load_workbook(io.BytesIO(data))
    assert wb.sheetnames == ["Q_1", "Q_1 (2)", "Q_1 (3)"]  # 2 rows + header per sheet
    assert [ws.max_row for ws in wb] == [3, 3, 2]
    ws = wb["Q_1"]
    assert [c.value for c in ws[1]] == cols and ws["A1"].font.b and ws.freeze_panes == "A2"
    got = [c.value for c in ws[2]]
    assert got[:2] == [1, 'ab<&>"']  # control characters dropped
    assert got[2] == dt.datetime(2024, 2, 29) and ws["C2"].number_format == "yyyy\\-mm\\-dd"
    assert got[3] == dt.datetime(2024, 1, 2, 3, 4, 5, 500000) and got[4] == dt.time(12, 30)
    assert got[5:12] == [1.5, "12345678901234567890.12", None, True, "0x01FF", str(2**60), "1800-01-01"]
    assert len(got[12]) == MAX_CELL
    assert column_letters(28)[-3:] == ["Z", "AA", "AB"]
    assert sheet_title("x" * 40, 12) == "x" * 26 + " (12)"


def test_xlsx_streams_in_constant_memory():
    import tracemalloc

    def batches():
        for _ in range(100):
            yield [[j, f"name {j}", dt.date(2024, 1, 1), decimal.Decimal("3.25")] for j in range(1000)]

    tracemalloc.start()
    try:
        chunks = sum(1 for _ in stream_xlsx(["A", "B", "C", "D"], batches()))
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert chunks > 50  # bytes leave as rows come, not at the end
    assert peak < 8 << 20


# ------------------------------------------------------------------ against Firebird
def attachments(client, sid, dbid) -> int:
    r = execute(client, sid, dbid, "SELECT COUNT(*) FROM MON$ATTACHMENTS WHERE MON$SYSTEM_FLAG = 0")
    return r["results"][0]["rows"][0][0]


@pytest.fixture
def big(client, database):
    sid, dbid = database
    execute(client, sid, dbid, "CREATE TABLE BIG (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(20), D DATE, "
                               "AMOUNT NUMERIC(12,2))")
    execute(client, sid, dbid, FILL)
    return sid, dbid, f"/api/servers/{sid}/databases/{dbid}/result-export"


def start(client, base, **body):
    return client.post(base, json={"sql": "SELECT * FROM BIG ORDER BY ID", **body})


@requires_server
def test_every_format_streams_all_rows(client, big):
    sid, dbid, base = big
    r = start(client, base, format="csv", name="big rows")
    assert r.status_code == 200, r.text
    link = r.json()
    assert link["file_name"] == "big_rows.csv" and link["columns"] == ["ID", "NAME", "D", "AMOUNT"]
    d = client.get(link["url"])
    assert d.status_code == 200 and d.headers["content-type"].startswith("text/csv")
    assert d.headers["content-disposition"] == 'attachment; filename="big_rows.csv"'
    assert "content-length" not in d.headers  # streamed as fetched
    rows = list(csv.reader(io.StringIO(d.text)))
    assert rows[0] == ["ID", "NAME", "D", "AMOUNT"] and len(rows) == N + 1
    assert rows[1] == ["1", "row 1", "2020-01-02", "1.25"] and rows[-1][0] == str(N)
    assert client.get(link["url"]).status_code == 404  # one time only

    d = client.get(start(client, base, format="csv", delimiter=";", header=False).json()["url"])
    assert d.text.splitlines()[0] == "1;row 1;2020-01-02;1.25"
    d = client.get(start(client, base, format="tsv").json()["url"])
    assert d.text.splitlines()[1] == "1\trow 1\t2020-01-02\t1.25"
    data = json.loads(client.get(start(client, base, format="json").json()["url"]).text)
    assert len(data) == N and data[0] == {"ID": 1, "NAME": "row 1", "D": "2020-01-02", "AMOUNT": "1.25"}
    sql = client.get(start(client, base, format="sql", name="BIG_COPY").json()["url"]).text
    assert sql.count("INSERT INTO BIG_COPY") == N
    openpyxl = pytest.importorskip("openpyxl")
    x = client.get(start(client, base, format="xlsx", name="big").json()["url"])
    assert x.headers["content-type"].startswith("application/vnd.openxmlformats")
    ws = openpyxl.load_workbook(io.BytesIO(x.content), read_only=True)["big"]
    got = list(ws.iter_rows(values_only=True))
    assert len(got) == N + 1 and got[1] == (1, "row 1", dt.datetime(2020, 1, 2), 1.25)


@requires_server
def test_params_schema_and_errors(client, big):
    sid, dbid, base = big
    r = client.post(base, json={"sql": "SELECT ID FROM BIG WHERE ID <= :n ORDER BY ID;", "params": {"N": 3}})
    assert client.get(r.json()["url"]).text.split() == ["ID", "1", "2", "3"]
    r = client.post(base, json={"sql": "SELECT ID FROM BIG WHERE ID <= :n"})
    assert r.status_code == 400 and ":N" in r.json()["detail"]
    r = client.post(base, json={"sql": "SELECT NOPE FROM BIG"})
    assert r.status_code == 400 and "NOPE" in r.json()["detail"]
    r = client.post(base, json={"sql": "SELECT 1 FROM RDB$DATABASE; SELECT 2 FROM RDB$DATABASE"})
    assert r.status_code == 400 and "one statement" in r.json()["detail"]
    assert client.post(base, json={"sql": "SELECT 1 FROM RDB$DATABASE", "format": "pdf"}).status_code == 400
    assert client.post(base, json={"sql": "SELECT 1 FROM RDB$DATABASE", "delimiter": ";;"}).status_code == 400
    assert client.get(base + "/nope").status_code == 404
    other = f"/api/servers/{sid}/databases/{uuid.uuid4().hex}/result-export/"
    tok = start(client, base).json()["token"]
    assert client.get(other + tok).status_code == 404  # a link belongs to its database
    assert client.get(f"{base}/{tok}").status_code == 200


@requires_server
def test_export_never_writes(client, big):
    """The statement runs in a read-only transaction: not even an autonomous transaction can write."""
    sid, dbid, base = big
    for sql in ("EXECUTE BLOCK RETURNS (N INTEGER) AS BEGIN DELETE FROM BIG; N = 1; SUSPEND; END",
                "EXECUTE BLOCK RETURNS (N INTEGER) AS BEGIN IN AUTONOMOUS TRANSACTION DO DELETE FROM BIG; "
                "N = 1; SUSPEND; END",
                "DELETE FROM BIG RETURNING ID"):
        r = client.post(base, json={"sql": sql})
        if r.status_code == 200:  # rows come only when fetched: the write fails then
            client.get(r.json()["url"])
        else:
            assert r.status_code == 400, r.text
    assert execute(client, sid, dbid, "SELECT COUNT(*) FROM BIG")["results"][0]["rows"][0][0] == N
    # the Export dialog's endpoint is read-only as well
    r = client.post(f"/api/servers/{sid}/databases/{dbid}/schema/export", json={
        "sql": "EXECUTE BLOCK RETURNS (N INTEGER) AS BEGIN IN AUTONOMOUS TRANSACTION DO DELETE FROM BIG; "
               "N = 1; SUSPEND; END", "format": "csv"})
    assert r.status_code == 400
    assert execute(client, sid, dbid, "SELECT COUNT(*) FROM BIG")["results"][0]["rows"][0][0] == N


@requires_server
def test_unclaimed_and_aborted_exports_close_their_attachment(client, big, monkeypatch):
    sid, dbid, base = big
    before = attachments(client, sid, dbid)
    link = start(client, base).json()
    assert attachments(client, sid, dbid) == before + 1  # the statement is open, waiting for the download
    monkeypatch.setattr(RE, "LINK_TTL", 0.0)
    time.sleep(0.05)
    RE._expire()
    assert client.get(link["url"]).status_code == 404
    assert attachments(client, sid, dbid) == before
    monkeypatch.setattr(RE, "LINK_TTL", 120.0)

    # a download that would never end (150 million rows), aborted by the client: through a real HTTP server,
    # which notices the disconnect (the test client does not)
    import socket
    import threading

    import httpx
    import uvicorn

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(client.app, host="127.0.0.1", port=port, lifespan="off", log_level="error"))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    try:
        for _ in range(100):
            if server.started:
                break
            time.sleep(0.05)
        link = client.post(base, json={"sql": "SELECT a.ID, b.NAME FROM BIG a CROSS JOIN BIG b",
                                       "format": "xlsx"}).json()
        with httpx.stream("GET", f"http://127.0.0.1:{port}{link['url']}") as r:
            assert r.status_code == 200
            next(r.iter_bytes())  # the first chunk, then the client goes away
        assert RE.running()["running"] == 1 or attachments(client, sid, dbid) == before
        for _ in range(100):
            if attachments(client, sid, dbid) == before and RE.running()["running"] == 0:
                break
            time.sleep(0.1)
    finally:
        server.should_exit = True
        thread.join(10)
    for _ in range(50):
        if attachments(client, sid, dbid) == before and RE.running()["running"] == 0:
            break
        time.sleep(0.1)
    assert attachments(client, sid, dbid) == before
    assert RE.running() == {"running": 0, "pending": 0, "max": 4}


@requires_server
def test_concurrency_limit(client, big, monkeypatch):
    sid, dbid, base = big
    monkeypatch.setenv("FBADMIN_EXPORT_CONCURRENCY", "1")
    first = start(client, base).json()
    r = start(client, base)
    assert r.status_code == 429 and "1 exports" in r.json()["detail"]
    assert client.get(first["url"]).status_code == 200
    assert start(client, base).status_code == 200  # the slot is free again
    RE._expire()  # (the link of the last one is left unclaimed: expire it)
    monkeypatch.setattr(RE, "LINK_TTL", 0.0)
    RE._expire()


@requires_server
def test_permissions(env):  # noqa: F811
    c, sid, dbs = env
    base = f"/api/servers/{sid}/databases/{dbs['main']}/result-export"
    as_user(c, sid, "writer")  # SECRET* hidden
    r = c.post(base, json={"sql": "SELECT * FROM CUSTOMER"})
    assert r.status_code == 200 and c.get(r.json()["url"]).text.splitlines() == ["ID,NAME", "1,Ann"]
    r = c.post(base, json={"sql": "SELECT * FROM SECRET_PAY"})
    assert r.status_code == 403 and "SECRET_PAY" in r.json()["detail"]
    link = c.post(base, json={"sql": "SELECT * FROM CUSTOMER"}).json()["url"]
    as_user(c, sid, "reader")
    assert c.get(link).status_code == 404  # a link is for the user who asked for it
    for sql in ("DELETE FROM CUSTOMER RETURNING ID",  # refused by the permission check
                # a selectable block counts as a read for the check: the read-only transaction refuses it
                "EXECUTE BLOCK RETURNS (N INTEGER) AS BEGIN "
                "IN AUTONOMOUS TRANSACTION DO DELETE FROM CUSTOMER; N = 1; SUSPEND; END"):
        r = c.post(base, json={"sql": sql})
        assert r.status_code in (400, 403), (sql, r.text)
    r = c.post(base, json={"sql": "DELETE FROM CUSTOMER RETURNING ID"})
    assert r.status_code == 403
    # the Export dialog's endpoint checks the statement too (it could write before)
    r = c.post(f"/api/servers/{sid}/databases/{dbs['main']}/schema/export",
               json={"sql": "DELETE FROM CUSTOMER RETURNING ID"})
    assert r.status_code == 403
    r = c.post(f"/api/servers/{sid}/databases/{dbs['main']}/schema/export",
               json={"sql": "EXECUTE BLOCK RETURNS (N INTEGER) AS BEGIN "
                            "IN AUTONOMOUS TRANSACTION DO DELETE FROM CUSTOMER; N = 1; SUSPEND; END"})
    assert r.status_code in (400, 403)
    assert c.post(f"/api/servers/{sid}/databases/{dbs['main']}/schema/export",
                  json={"table": "CUSTOMER"}).status_code == 200
    as_user(c, sid, "root")
    assert run(c, sid, dbs["main"], "SELECT COUNT(*) FROM CUSTOMER").json()["results"][0]["rows"] == [[1]]
