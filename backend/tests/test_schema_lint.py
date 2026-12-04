"""Schema lint (milestone 2.8, fbadmin/schemalint.py): each rule on a real database, and the redundant
index logic without a server."""

from __future__ import annotations

from fbadmin import schemalint as L

from .conftest import requires_server
from .test_maintenance import execute


def _ix(name, cols, *, unique=False, ctype=None, desc=False, rel="T"):
    return {"name": name, "rel": rel, "columns": cols, "is_unique": unique, "descending": desc, "inactive": False,
            "plain": True, "ctype": ctype, "cname": name if ctype else None}


def test_redundant_indices():
    got = L.redundant_indices([
        _ix("PK_T", ["ID"], unique=True, ctype="PRIMARY KEY"),
        _ix("IX_ID", ["ID"]),                       # same as the primary key
        _ix("FK_T", ["A", "B"], ctype="FOREIGN KEY"),
        _ix("IX_A", ["A"]),                         # leading part of the foreign key's index
        _ix("UQ_A", ["A"], unique=True),            # unique: a rule the longer index does not enforce
        _ix("IX_B_DESC", ["B"], desc=True), _ix("IX_B", ["B"]),  # different direction
        _ix("IX_C1", ["C"]), _ix("IX_C2", ["C"]),   # two identical: report the second only
    ])
    assert {(f["name"], f["params"]["other"]) for f in got} == {("IX_ID", "PK_T"), ("IX_A", "FK_T"), ("IX_C2", "IX_C1")}
    assert all(f["fix"] == f"DROP INDEX {f['name']};" for f in got)


@requires_server
def test_lint_rules(client, database):
    sid, dbid = database
    for sql in (
        "CREATE TABLE PARENT (ID INTEGER NOT NULL PRIMARY KEY, SKU VARCHAR(20) NOT NULL UNIQUE, CODE CHAR(2), TITLE CHAR(40), "
        "U CHAR(16) CHARACTER SET OCTETS)",
        "CREATE TABLE CHILD (ID INTEGER NOT NULL PRIMARY KEY, PARENT_ID INTEGER REFERENCES PARENT (ID), "
        "SKU VARCHAR(10) REFERENCES PARENT (SKU), \"Note\" VARCHAR(10), \"OVER\" INTEGER, \"CALL\" INTEGER)",
        "CREATE INDEX IX_CHILD_PARENT ON CHILD (PARENT_ID)",
        "CREATE TABLE NOKEY (A INTEGER, B VARCHAR(5) NOT NULL UNIQUE)",
    ):
        execute(client, sid, dbid, sql)
    base = f"/api/servers/{sid}/databases/{dbid}/lint"
    r = client.get(base)
    assert r.status_code == 200, r.text
    r = r.json()
    assert not r["errors"], r["errors"]
    got = {(f["rule"], f["parent"] or "", f["name"]) for f in r["findings"]}
    assert ("no_primary_key", "", "NOKEY") in got and not any(n == "PARENT" for (rule, _, n) in got if rule == "no_primary_key")
    nokey = next(f for f in r["findings"] if f["rule"] == "no_primary_key")
    assert nokey["fix"] == "ALTER TABLE NOKEY ADD CONSTRAINT PK_NOKEY PRIMARY KEY (B);"
    assert ("redundant_index", "CHILD", "IX_CHILD_PARENT") in got
    fks = [f for f in r["findings"] if f["rule"] == "fk_type_mismatch"]
    assert [(f["parent"], f["name"]) for f in fks] == [("CHILD", "SKU")]
    assert fks[0]["params"]["type"] == "VARCHAR(10)" and fks[0]["params"]["ref_type"] == "VARCHAR(20)"
    assert fks[0]["fix"] == "ALTER TABLE CHILD ALTER COLUMN SKU TYPE VARCHAR(20);"
    chars = {n for (rule, _, n) in got if rule == "char_column"}
    assert chars == {"TITLE"}  # not CHAR(2), not binary OCTETS
    assert ("quoted_name", "CHILD", "Note") in got
    over = next(f for f in r["findings"] if f["rule"] == "reserved_word" and f["name"] == "OVER")
    assert over["severity"] == "info" and over["params"]["now"]  # reserved since Firebird 3
    if r["version"] != "6.0":
        call = next(f for f in r["findings"] if f["rule"] == "reserved_word" and f["name"] == "CALL")
        assert call["severity"] == "warning" and call["params"]["since"] == "6.0"
        assert call["fix"] == 'ALTER TABLE CHILD ALTER COLUMN "CALL" TO CALL_;'
    assert "DROP INDEX IX_CHILD_PARENT;" in r["script"]

    one = client.get(base, params={"table": "PARENT"}).json()
    assert {f["parent"] or f["name"] for f in one["findings"]} == {"PARENT"}
    only = client.get(base, params={"rules": "char_column"}).json()
    assert {f["rule"] for f in only["findings"]} == {"char_column"}
