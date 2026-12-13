"""Smarter autocompletion (milestone 2.7): /completion sends the parameters of procedures and functions,
packaged ones keyed PKG.NAME, so the editor can show signatures and the output columns of selectable
procedures."""

from __future__ import annotations

from .conftest import requires_server


def _base(sid, dbid):
    return f"/api/servers/{sid}/databases/{dbid}"


def _run(client, sid, dbid, sql):
    r = client.post(_base(sid, dbid) + "/execute", json={"sql": sql})
    assert r.status_code == 200, r.text
    assert r.json()["error"] is None, r.json()["error"]


@requires_server
def test_completion_sends_routine_parameters(client, database):
    sid, dbid = database
    _run(client, sid, dbid, """
CREATE DOMAIN D_NAME VARCHAR(40);
SET TERM ^ ;
CREATE PROCEDURE GET_EMP (DEPT CHAR(3), "Limit" INTEGER = 10) RETURNS (EMP_NO SMALLINT, FULL_NAME D_NAME)
AS BEGIN SUSPEND; END^
CREATE FUNCTION ADD_TAX (AMOUNT NUMERIC(18, 2), RATE INTEGER) RETURNS NUMERIC(18, 2)
AS BEGIN RETURN AMOUNT * (100 + RATE) / 100; END^
CREATE PACKAGE PKG AS BEGIN
  FUNCTION F1 (A INTEGER) RETURNS VARCHAR(10);
  PROCEDURE P1 RETURNS (X BIGINT);
END^
CREATE PACKAGE BODY PKG AS BEGIN
  FUNCTION F1 (A INTEGER) RETURNS VARCHAR(10) AS BEGIN RETURN A; END
  PROCEDURE P1 RETURNS (X BIGINT) AS BEGIN X = 1; SUSPEND; END
END^
SET TERM ; ^
""")
    params = client.get(_base(sid, dbid) + "/completion").json()["params"]
    procs, funcs = params["procedures"], params["functions"]
    assert procs["GET_EMP"] == {
        "inputs": [{"name": "DEPT", "type": "CHAR(3)"}, {"name": "Limit", "type": "INTEGER"}],
        "outputs": [{"name": "EMP_NO", "type": "SMALLINT"}, {"name": "FULL_NAME", "type": "VARCHAR(40)"}],
    }
    assert funcs["ADD_TAX"] == {
        "inputs": [{"name": "AMOUNT", "type": "NUMERIC(18,2)"}, {"name": "RATE", "type": "INTEGER"}],
        "returns": "NUMERIC(18,2)",
    }
    assert funcs["PKG.F1"] == {"inputs": [{"name": "A", "type": "INTEGER"}], "returns": "VARCHAR(10)"}
    assert procs["PKG.P1"] == {"inputs": [], "outputs": [{"name": "X", "type": "BIGINT"}]}
