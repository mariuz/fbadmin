"""Objects new in Firebird 6: tablespaces, constants in packages, aggregate functions and local temporary
tables - in the catalog (tree), the dialogs' DDL, the DDL extract and the schema diff.

The live tests run on Firebird 6 only; on Firebird 3, 4 and 5 the same code must report "not there"."""

# ruff: noqa: F811 - make_db is a fixture imported from another test module
from __future__ import annotations

import uuid
from urllib.parse import quote

import pytest

from fbadmin.metadata import ddlgen

from .conftest import DB_DIR, requires_server
from .test_objects_03 import DB
from .test_schema_tools import diff, extract, make_db, run_sql  # noqa: F401


def ts_file() -> str:
    return f"{DB_DIR}/fbadmin_ts_{uuid.uuid4().hex[:8]}.ts"


AGG = """CREATE OR ALTER AGGREGATE FUNCTION AGG_SUM (X INTEGER) RETURNS BIGINT
AS
  DECLARE TOTAL BIGINT = 0;
BEGIN
  ON ACCUMULATE DO
  BEGIN
    TOTAL = TOTAL + COALESCE(X, 0);
  END
  ON GROUP DO
  BEGIN
    RETURN TOTAL;
  END
END"""

PACKAGE = """CREATE PACKAGE PK AS
BEGIN
  CONSTANT C_MAX INTEGER = 10;
  CONSTANT C_NAME VARCHAR(10) = 'abc';
  FUNCTION F RETURNS INTEGER;
END"""

PACKAGE_BODY = """CREATE PACKAGE BODY PK AS
BEGIN
  CONSTANT C_HIDDEN INTEGER = 3;
  FUNCTION F RETURNS INTEGER AS BEGIN RETURN C_MAX + C_HIDDEN; END
END"""


@pytest.fixture
def db(client, database):
    return DB(client, *database)


@pytest.fixture
def fb6(db):
    if db.engine < 6:
        pytest.skip("needs Firebird 6")
    return db


def counts(db) -> dict:
    return db.c.get(db.b + "/info").json()["counts"]


# ---------------------------------------------------------------- older servers
@requires_server
def test_older_servers_report_nothing(db):
    if db.engine >= 6:
        pytest.skip("Firebird 3, 4 and 5 only")
    c = counts(db)
    assert "tablespaces" not in c and "local_temporary_tables" not in c
    assert db.c.get(db.b + "/objects/tablespaces").json() == []
    assert db.c.get(db.b + "/objects/local_temporary_tables").json() == []
    lk = db.c.get(db.b + "/designer/lookups").json()
    assert lk["tablespaces"] == [] and lk["table_tablespaces"] == {}
    db.run("CREATE TABLE T (ID INTEGER NOT NULL PRIMARY KEY, A INTEGER); CREATE INDEX IX_A ON T (A)")
    assert "TABLESPACE" not in db.obj("tables", "T")["ddl"]
    assert db.spec("tables", "T")["tablespace"] is None
    assert db.spec("indices", "IX_A")["tablespace"] is None
    r = db.ddl("tablespace", {"name": "TS1", "file": "/tmp/x.ts"}, ok=False)
    assert r.status_code == 400 and "Firebird 6" in r.json()["detail"]
    r = db.ddl("function", {"name": "F", "returns": {"data_type": "INTEGER"}, "aggregate": True,
                            "body": "BEGIN END"}, ok=False)
    assert r.status_code == 400 and "Firebird 6" in r.json()["detail"]


def test_generators_unit():
    sc = ddlgen.generate("tablespace", {"name": "TS1", "file": "/data/ts1.ts", "comment": "fast disk"}, None, 6)
    assert sc.statements == ["CREATE TABLESPACE TS1 FILE '/data/ts1.ts'", "COMMENT ON TABLESPACE TS1 IS 'fast disk'"]
    sc = ddlgen.generate("tablespace", {"name": "TS1", "file": "/data/new.ts"},
                         {"name": "TS1", "file": "/data/ts1.ts"}, 6)
    assert sc.statements == ["ALTER TABLESPACE TS1 SET FILE TO '/data/new.ts'"] and sc.warnings
    with pytest.raises(ddlgen.DDLError):
        ddlgen.generate("tablespace", {"name": "PRIMARY", "file": "/x"}, None, 6)
    with pytest.raises(ddlgen.DDLError):
        ddlgen.generate("tablespace", {"name": "TS1", "file": ""}, None, 6)
    assert ddlgen.index_move("IX", "TS1") == "ALTER INDEX IX SET TABLESPACE TO TS1"
    assert ddlgen.index_move("IX", None) == "ALTER INDEX IX SET TABLESPACE TO PRIMARY"
    # an index or key that names no tablespace follows its table (the server's rule); one that names "none"
    # while its table is in a tablespace says PRIMARY
    idx = {"name": "IX", "table": "T", "columns": ["A"]}
    assert ddlgen.generate("index", idx, None, 6).statements == ["CREATE INDEX IX ON T (A)"]
    assert ddlgen.generate("index", {**idx, "tablespace": None, "table_tablespace": "TS1"}, None, 6).statements == [
        "CREATE INDEX IX ON T (A) TABLESPACE PRIMARY"]
    assert ddlgen.generate("index", {**idx, "tablespace": "TS2"}, None, 6).statements == [
        "CREATE INDEX IX ON T (A) TABLESPACE TS2"]
    sc = ddlgen.generate("index", {**idx, "tablespace": "TS2"}, None, 5)
    assert sc.statements == ["CREATE INDEX IX ON T (A)"] and sc.warnings
    tbl = {"name": "T", "tablespace": "TS1", "columns": [{"name": "ID", "data_type": "INTEGER", "not_null": True}],
           "constraints": [{"name": "PK_T", "type": "PRIMARY KEY", "columns": ["ID"]},
                           {"name": "UQ_T", "type": "UNIQUE", "columns": ["ID"], "tablespace": None}]}
    sql = ddlgen.generate("table", tbl, None, 6).statements[0]
    assert "PRIMARY KEY (ID),\n" in sql and "UNIQUE (ID) TABLESPACE PRIMARY" in sql and sql.endswith(") TABLESPACE TS1")


# ------------------------------------------------------------------ tablespaces
@requires_server
def test_tablespace_dialog_tree_and_drop(fb6):
    db = fb6
    file = ts_file()
    assert counts(db)["tablespaces"] == 0
    db.apply("tablespace", {"name": "TS1", "file": file, "comment": "fast disk"})
    assert counts(db)["tablespaces"] == 1
    assert [t["name"] for t in db.c.get(db.b + "/objects/tablespaces").json()] == ["TS1"]
    assert db.c.get(db.b + "/designer/lookups").json()["tablespaces"] == ["TS1"]
    o = db.obj("tablespaces", "TS1")
    assert o["properties"]["File"] == file and o["properties"]["Comment"] == "fast disk"
    assert f"CREATE TABLESPACE TS1 FILE '{file}';" in o["ddl"] and "COMMENT ON TABLESPACE TS1" in o["ddl"]
    spec = db.spec("tablespaces", "TS1")
    assert spec == {"name": "TS1", "file": file, "comment": "fast disk", "tables": 0, "indices": 0}

    # only the comment changes
    out = db.apply("tablespace", {**spec, "comment": "slow disk"}, spec)
    assert out["statements"] == ["COMMENT ON TABLESPACE TS1 IS 'slow disk'"]

    # a table, its primary key and an index in the tablespace
    out = db.apply("table", {
        "name": "T", "tablespace": "TS1",
        "columns": [{"name": "ID", "data_type": "INTEGER", "not_null": True}, {"name": "A", "data_type": "INTEGER"}],
        "constraints": [{"name": "PK_T", "type": "PRIMARY KEY", "columns": ["ID"], "tablespace": "TS1"}],
    })
    assert out["sql"].count("TABLESPACE TS1") == 2, out["sql"]
    db.apply("index", {"name": "IX_A", "table": "T", "columns": ["A"], "tablespace": "TS1"})
    t = db.obj("tables", "T")
    assert t["properties"]["Tablespace"] == "TS1" and t["ddl"].count("TABLESPACE TS1") >= 2, t["ddl"]
    assert "TABLESPACE TS1" in db.obj("indices", "IX_A")["ddl"]
    tspec, ispec = db.spec("tables", "T"), db.spec("indices", "IX_A")
    assert tspec["tablespace"] == "TS1" and tspec["constraints"][0]["tablespace"] == "TS1"
    assert ispec["tablespace"] == "TS1" and ispec["table_tablespace"] == "TS1"
    assert db.c.get(db.b + "/designer/lookups").json()["table_tablespaces"] == {"T": "TS1"}
    # an index is created in its table's tablespace, so one for the database file has to say so
    out = db.apply("index", {"name": "IX_ID_A", "table": "T", "columns": ["ID", "A"], "tablespace": None,
                             "table_tablespace": "TS1"})
    assert out["statements"] == ["CREATE INDEX IX_ID_A ON T (ID, A) TABLESPACE PRIMARY"]
    assert db.obj("indices", "IX_ID_A")["ddl"].startswith("CREATE INDEX IX_ID_A ON T (ID, A) TABLESPACE PRIMARY;")
    assert db.spec("indices", "IX_ID_A")["tablespace"] is None
    tspec = db.spec("tables", "T")
    o = db.obj("tablespaces", "TS1")
    assert o["properties"]["Tables"] == "T" and "IX_A" in o["properties"]["Indices"]

    # it cannot be dropped while something is stored in it: the preview says what
    p = db.c.get(db.b + "/objects/tablespaces/TS1/drop-preview").json()
    assert p["sql"].startswith("DROP TABLESPACE TS1")
    assert {(d["type"], d["name"]) for d in p["dependents"]} >= {("tables", "T"), ("indices", "IX_A")}

    # move everything back to the database file
    out = db.apply("index", {**ispec, "tablespace": None}, ispec)
    assert out["statements"] == ["ALTER INDEX IX_A SET TABLESPACE TO PRIMARY"]
    moved = {**tspec, "tablespace": None, "constraints": [{**tspec["constraints"][0], "tablespace": None}]}
    out = db.apply("table", moved, tspec)
    assert "ALTER TABLE T SET TABLESPACE TO PRIMARY" in out["statements"], out
    assert any(s.startswith("ALTER INDEX") and s.endswith("SET TABLESPACE TO PRIMARY") for s in out["statements"])
    t = db.obj("tables", "T")
    assert "Tablespace" not in t["properties"] and "TABLESPACE" not in t["ddl"]
    p = db.c.get(db.b + "/objects/tablespaces/TS1/drop-preview").json()
    assert p["dependents"] == []
    db.run(p["sql"])
    assert counts(db)["tablespaces"] == 0


# ------------------------------------------------------ constants and aggregates
@requires_server
def test_package_constants(fb6):
    db = fb6
    db.run("SET TERM ^ ;\n" + PACKAGE + "^\n" + PACKAGE_BODY + "^\nSET TERM ; ^\n"
           "COMMENT ON CONSTANT PK.C_MAX IS 'the limit';")
    o = db.obj("packages", "PK")
    consts = {c["name"]: c for c in o["constants"]}
    assert consts["C_MAX"] == {"name": "C_MAX", "data_type": "INTEGER", "value": "10", "private": False,
                               "description": "the limit"}
    assert consts["C_NAME"]["data_type"] == "VARCHAR(10)" and consts["C_NAME"]["value"] == "'abc'"
    assert consts["C_HIDDEN"]["private"] is True
    assert "C_MAX" in o["properties"]["Constants"] and "C_HIDDEN" in o["properties"]["Constants"]
    assert "CONSTANT C_MAX INTEGER = 10" in o["ddl"]
    assert "COMMENT ON CONSTANT PK.C_MAX IS 'the limit';" in o["ddl"]

    # the comments dialog lists the constants
    spec = db.c.get(db.b + "/designer/comments/packages/PK").json()
    assert [(i["name"], i["kind"], i["comment"]) for i in spec["items"]] == [
        ("C_MAX", "constant", "the limit"), ("C_NAME", "constant", None), ("C_HIDDEN", "constant", None)]
    new = {**spec, "items": [{**i, "comment": "a name" if i["name"] == "C_NAME" else i["comment"]}
                             for i in spec["items"]]}
    out = db.apply("comments", new, spec)
    assert out["statements"] == ["COMMENT ON CONSTANT PK.C_NAME IS 'a name'"]
    consts = {c["name"]: c for c in db.obj("packages", "PK")["constants"]}
    assert consts["C_NAME"]["description"] == "a name"


@requires_server
def test_aggregate_function_dialog(fb6):
    db = fb6
    db.run("SET TERM ^ ;\n" + AGG + "^\nSET TERM ; ^")
    listed = {f["name"]: f for f in db.c.get(db.b + "/objects/functions").json()}
    assert listed["AGG_SUM"]["is_aggregate"]
    o = db.obj("functions", "AGG_SUM")
    assert o["aggregate"] is True and "aggregate" in o["properties"]["Kind"]
    assert o["ddl"].startswith("CREATE OR ALTER AGGREGATE FUNCTION AGG_SUM")
    assert db.run("SELECT AGG_SUM(X) FROM (SELECT 1 AS X FROM RDB$DATABASE UNION ALL "
                  "SELECT 2 FROM RDB$DATABASE)")["results"][0]["rows"] == [[3]]

    # the dialog: edit the body, keep it an aggregate
    spec = db.spec("functions", "AGG_SUM")
    assert spec["aggregate"] is True
    out = db.apply("function", {**spec, "body": spec["body"].replace("COALESCE(X, 0)", "COALESCE(X, 0) * 2")}, spec)
    assert out["sql"].startswith("CREATE OR ALTER AGGREGATE FUNCTION")
    assert db.run("SELECT AGG_SUM(X) FROM (SELECT 1 AS X FROM RDB$DATABASE UNION ALL "
                  "SELECT 2 FROM RDB$DATABASE)")["results"][0]["rows"] == [[6]]

    # scalar <-> aggregate: dropped and created again, with a warning
    spec = db.spec("functions", "AGG_SUM")
    out = db.apply("function", {**spec, "aggregate": False, "body": "BEGIN\n  RETURN X;\nEND"}, spec)
    assert out["statements"][0] == "DROP FUNCTION AGG_SUM" and out["warnings"]
    assert db.obj("functions", "AGG_SUM")["aggregate"] is False


# ------------------------------------------------------- local temporary tables
@requires_server
def test_local_temporary_tables_in_the_tree(fb6):
    db = fb6
    db.run("CREATE LOCAL TEMPORARY TABLE LT (ID INTEGER NOT NULL, NAME VARCHAR(20), D DATE, B BLOB) "
           "ON COMMIT PRESERVE ROWS")
    listed = db.c.get(db.b + "/objects/local_temporary_tables").json()
    assert len(listed) == 1 and listed[0]["name"].startswith("LT #"), listed
    assert counts(db)["local_temporary_tables"] == 1
    o = db.obj("local_temporary_tables", quote(listed[0]["name"]))
    assert o["properties"]["Name"] == "LT" and o["properties"]["On commit"] == "Preserve rows"
    assert [(c["name"], c["data_type"], c["not_null"]) for c in o["columns"]] == [
        ("ID", "INTEGER", True), ("NAME", "VARCHAR(20)", False), ("D", "DATE", False), ("B", "BLOB", False)]
    assert o["ddl"].startswith("CREATE LOCAL TEMPORARY TABLE LT (") and "ON COMMIT PRESERVE ROWS" in o["ddl"]
    assert "dependencies" not in o
    # they are not ordinary tables
    assert db.c.get(db.b + "/objects/tables").json() == []
    assert db.c.get(db.b + "/objects/local_temporary_tables/NOPE").status_code == 404


# ----------------------------------------------------------- extract and diff
SCHEMA = """
CREATE TABLESPACE {ts} FILE '{file}';
COMMENT ON TABLESPACE {ts} IS 'second disk';
CREATE TABLE T (ID INTEGER NOT NULL, A INTEGER, B INTEGER,
    CONSTRAINT PK_T PRIMARY KEY (ID) TABLESPACE {ts}) TABLESPACE {ts};
CREATE INDEX IX_A ON T (A) TABLESPACE {ts};
CREATE INDEX IX_B ON T (B) TABLESPACE PRIMARY;
CREATE INDEX IX_C ON T (ID, A);
CREATE TABLE PLAIN (ID INTEGER NOT NULL PRIMARY KEY);
SET TERM ^ ;
""" + AGG + "^\n" + PACKAGE + "^\n" + PACKAGE_BODY + """^
CREATE VIEW V_SUM AS SELECT AGG_SUM(A) AS TOTAL FROM T^
SET TERM ; ^
COMMENT ON CONSTANT PK.C_MAX IS 'the limit';
"""


@pytest.fixture
def engine6(client, server, database):
    if DB(client, *database).engine < 6:
        pytest.skip("needs Firebird 6")


@requires_server
def test_extract_roundtrip(client, server, engine6, make_db):
    sid = server["id"]
    a = make_db(SCHEMA.format(ts="TS_A", file=ts_file()))
    sql = extract(client, sid, a)
    assert sql.index("CREATE TABLESPACE TS_A") < sql.index("CREATE TABLE T (")
    assert "CONSTRAINT PK_T PRIMARY KEY (ID) TABLESPACE TS_A" in sql
    assert "CREATE INDEX IX_A ON T (A) TABLESPACE TS_A" in sql
    # an index is created in its table's tablespace: one that is not says so, the other is named all the same
    assert "CREATE INDEX IX_B ON T (B) TABLESPACE PRIMARY" in sql
    assert "CREATE INDEX IX_C ON T (ID, A) TABLESPACE TS_A" in sql
    assert "CREATE AGGREGATE FUNCTION AGG_SUM" in sql and "CREATE OR ALTER AGGREGATE FUNCTION AGG_SUM" in sql
    assert "COMMENT ON CONSTANT PK.C_MAX IS 'the limit'" in sql and "COMMENT ON TABLESPACE TS_A" in sql
    # the script builds an identical database (the tablespace needs its own file there)
    file_a = sql.split("CREATE TABLESPACE TS_A FILE '")[1].split("'")[0]
    b = make_db(sql.replace(file_a, ts_file()))
    res = diff(client, {"server_id": sid, "db_id": a}, {"server_id": sid, "db_id": b})
    assert [(i["type"], i["name"]) for i in res["items"]] == [("tablespaces", "TS_A")]  # only the file differs
    assert "the file differs" in " ".join(res["warnings"])


@requires_server
def test_diff_creates_moves_and_drops(client, server, engine6, make_db):
    sid = server["id"]
    file = ts_file()
    a = make_db(SCHEMA.format(ts="TS_A", file=file))
    # the target: no tablespace, everything in the database file, AGG_SUM a scalar function, another tablespace
    b = make_db(f"""
CREATE TABLESPACE TS_OLD FILE '{ts_file()}';
CREATE TABLE T (ID INTEGER NOT NULL, A INTEGER, B INTEGER, CONSTRAINT PK_T PRIMARY KEY (ID));
CREATE INDEX IX_A ON T (A);
CREATE INDEX IX_B ON T (B) TABLESPACE TS_OLD;
CREATE INDEX IX_C ON T (ID, A);
CREATE TABLE PLAIN (ID INTEGER NOT NULL PRIMARY KEY) TABLESPACE TS_OLD;
SET TERM ^ ;
CREATE FUNCTION AGG_SUM (X INTEGER) RETURNS BIGINT AS BEGIN RETURN X; END^
CREATE VIEW V_SUM AS SELECT AGG_SUM(A) AS TOTAL FROM T^
{PACKAGE}^
{PACKAGE_BODY}^
SET TERM ; ^
""")
    src, tgt = {"server_id": sid, "db_id": a}, {"server_id": sid, "db_id": b}
    res = diff(client, src, tgt)
    kinds = {(i["type"], i["name"]): i["status"] for i in res["items"]}
    assert kinds[("tablespaces", "TS_A")] == "create" and kinds[("tablespaces", "TS_OLD")] == "drop"
    assert kinds[("tables", "T")] == "alter" and kinds[("indices", "IX_A")] == "alter"
    assert kinds[("functions", "AGG_SUM")] == "alter" and kinds[("packages", "PK")] == "alter"
    script = res["script"]
    for stmt in ("ALTER TABLE T SET TABLESPACE TO TS_A", "ALTER INDEX PK_T SET TABLESPACE TO TS_A",
                 "ALTER INDEX IX_A SET TABLESPACE TO TS_A", "ALTER INDEX IX_B SET TABLESPACE TO PRIMARY",
                 "ALTER TABLE PLAIN SET TABLESPACE TO PRIMARY", "DROP FUNCTION AGG_SUM",
                 "DROP TABLESPACE TS_OLD", "COMMENT ON CONSTANT PK.C_MAX IS 'the limit'"):
        assert stmt in script, (stmt, script)
    # moved, not recreated: no key or index is dropped
    assert "DROP CONSTRAINT" not in script and "DROP INDEX" not in script
    assert script.index("CREATE TABLESPACE TS_A") < script.index("ALTER TABLE T SET TABLESPACE")
    assert any("scalar and aggregate" in w for w in res["warnings"])
    # the script names the source's file (and warns about it): on the same server it needs another one
    assert any("file of the source database" in w for w in res["warnings"])
    run_sql(client, sid, b, script.replace(file, ts_file()))
    after = diff(client, src, tgt)
    assert [(i["type"], i["name"]) for i in after["items"]] == [("tablespaces", "TS_A")], after["items"]
    assert "the file differs" in " ".join(after["warnings"]) and "ALTER" not in after["script"]

    # and back: the aggregate becomes a scalar function again, the tablespace goes away
    c = make_db(f"""
CREATE TABLE T (ID INTEGER NOT NULL, A INTEGER, B INTEGER, CONSTRAINT PK_T PRIMARY KEY (ID));
CREATE INDEX IX_A ON T (A);
CREATE INDEX IX_B ON T (B);
CREATE INDEX IX_C ON T (ID, A);
CREATE TABLE PLAIN (ID INTEGER NOT NULL PRIMARY KEY);
SET TERM ^ ;
CREATE FUNCTION AGG_SUM (X INTEGER) RETURNS BIGINT AS BEGIN RETURN X; END^
CREATE VIEW V_SUM AS SELECT AGG_SUM(A) AS TOTAL FROM T^
{PACKAGE}^
{PACKAGE_BODY}^
SET TERM ; ^
""")
    src = {"server_id": sid, "db_id": c}
    res = diff(client, src, tgt)
    assert "DROP TABLESPACE TS_A" in res["script"] and "COMMENT ON CONSTANT PK.C_MAX IS NULL" in res["script"]
    run_sql(client, sid, b, res["script"])
    after = diff(client, src, tgt)
    assert after["items"] == [], [(i["type"], i["name"], i["source_ddl"], i["target_ddl"]) for i in after["items"]]


def test_schema_history_reads_snapshots_stored_before():
    """A snapshot stored by an older fbadmin has none of the Firebird 6 fields: the diff must still run."""
    from fbadmin.schema.diff import compare
    from fbadmin.schemahistory.layout import empty_snapshot, snapshot_data, snapshot_from_data

    old = snapshot_data(empty_snapshot())
    for gone in ("tablespaces", "view_function_deps"):
        old.pop(gone, None)
    pk = {"name": "PK_T", "type": "PRIMARY KEY", "auto": False, "ddl": "CONSTRAINT PK_T PRIMARY KEY (ID)",
          "key": "PK_T", "columns": ["ID"], "ref_table": None, "ref_columns": None}
    col = {"name": "ID", "fragment": "ID INTEGER NOT NULL"}
    old["tables"] = {"T": {"name": "T", "relation_type": 0, "external_file": None, "description": None,
                           "columns": [col], "create": "CREATE TABLE T (ID INTEGER NOT NULL)",
                           "create_placeholder": "CREATE TABLE T (ID INTEGER NOT NULL)", "deferred_cols": [],
                           "deferred": [], "pkuk": [pk], "fks": [], "checks": []}}
    old["indices"] = {"IX": {"table": "T", "create": "CREATE INDEX IX ON T (ID)", "inactive": False,
                             "ddl": ["CREATE INDEX IX ON T (ID)"], "description": None,
                             "active_ddl": "CREATE INDEX IX ON T (ID)"}}
    a, b = snapshot_from_data(old), snapshot_from_data(old)
    assert a.tablespaces == {} and a.view_function_deps == set()
    assert a.tables["T"]["tablespace"] is None and a.tables["T"]["pkuk"][0]["base"] == pk["ddl"]
    assert a.indices["IX"]["base"] == "CREATE INDEX IX ON T (ID)" and a.indices["IX"]["tablespace"] is None
    assert compare(a, b)["items"] == []
    res = compare(a, snapshot_from_data(snapshot_data(empty_snapshot())))
    assert "CREATE TABLE T" in res["script"] and "CREATE INDEX IX" in res["script"]
    # a current snapshot survives the round trip through JSON
    a.view_function_deps = {("V", "F")}
    assert snapshot_from_data(snapshot_data(a)).view_function_deps == {("V", "F")}
