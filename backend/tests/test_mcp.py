"""MCP server (fbadmin/mcp.py): protocol, tools over HTTP, permissions in server mode, stdio."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys


from fbadmin import mcp

from .conftest import HOST, PASSWORD, PORT, USER, requires_server
from .test_access_fb import as_user, env, logout  # noqa: F401 - env is a fixture

SCHEMA = """
CREATE TABLE CUSTOMER (ID INTEGER NOT NULL PRIMARY KEY, NAME VARCHAR(30));
COMMENT ON TABLE CUSTOMER IS 'People who buy';
INSERT INTO CUSTOMER VALUES (1, 'Ann');
INSERT INTO CUSTOMER VALUES (2, 'Bob');
"""


def rpc(client, method, params=None, mid=1, **kw):
    r = client.post("/api/mcp", json={"jsonrpc": "2.0", "id": mid, "method": method, "params": params or {}}, **kw)
    assert r.status_code == 200, r.text
    return r.json()


def tool(client, tool_name, **args):
    res = rpc(client, "tools/call", {"name": tool_name, "arguments": args})["result"]
    text = res["content"][0]["text"]
    try:
        value = json.loads(text)
    except ValueError:
        value = text
    return value, res["isError"]


# ---------------------------------------------------------------- protocol (no Firebird)
def _handle(msg):
    async def call(method, path, body):  # never reached by these messages
        raise AssertionError(path)

    return asyncio.run(mcp.handle(msg, call))


def test_initialize_and_lists():
    r = _handle({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                 "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t"}}})
    assert r["result"]["protocolVersion"] == "2025-06-18"
    assert r["result"]["serverInfo"]["name"] == "fbadmin" and "tools" in r["result"]["capabilities"]
    r = _handle({"jsonrpc": "2.0", "id": 2, "method": "initialize", "params": {"protocolVersion": "1999-01-01"}})
    assert r["result"]["protocolVersion"] == mcp.PROTOCOL_VERSIONS[0]
    assert _handle({"jsonrpc": "2.0", "method": "notifications/initialized"}) is None
    assert _handle({"jsonrpc": "2.0", "id": 3, "method": "ping"})["result"] == {}
    tools = _handle({"jsonrpc": "2.0", "id": 4, "method": "tools/list"})["result"]["tools"]
    assert {t["name"] for t in tools} == {"list_servers", "database_info", "list_objects", "describe_object",
                                          "run_sql", "explain_plan"}
    assert all(t["inputSchema"]["type"] == "object" for t in tools)
    assert _handle({"jsonrpc": "2.0", "id": 5, "method": "nope"})["error"]["code"] == -32601
    assert _handle({"jsonrpc": "2.0", "id": 6, "method": "tools/call", "params": {"name": "nope"}})["error"]["code"] \
        == -32602
    r = _handle({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "run_sql", "arguments": {}}})
    assert r["result"]["isError"] and "server, database, sql" in r["result"]["content"][0]["text"]
    assert _handle("garbage")["error"]["code"] == -32600


def test_http_transport(client):
    assert client.get("/api/mcp").status_code == 405
    r = client.post("/api/mcp", content=b"{not json", headers={"content-type": "application/json"})
    assert r.status_code == 400 and r.json()["error"]["code"] == -32700
    r = client.post("/api/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"})
    assert r.status_code == 202
    r = client.post("/api/mcp", json=[{"jsonrpc": "2.0", "id": 1, "method": "ping"},
                                      {"jsonrpc": "2.0", "method": "notifications/initialized"}])
    assert r.json() == [{"jsonrpc": "2.0", "id": 1, "result": {}}]
    # browsers on other sites cannot call it
    r = client.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"},
                    headers={"Origin": "https://evil.example", "Sec-Fetch-Site": "cross-site"})
    assert r.status_code == 403
    servers, err = tool(client, "list_servers")
    assert servers == [] and not err


# ---------------------------------------------------------------- tools against Firebird
@requires_server
def test_tools(client, database, monkeypatch):
    sid, dbid = database
    assert client.post(f"/api/servers/{sid}/databases/{dbid}/execute", json={"sql": SCHEMA}).json()["error"] is None

    servers, _ = tool(client, "list_servers")
    assert servers[0]["id"] == sid and servers[0]["databases"][0]["id"] == dbid
    dbname = servers[0]["databases"][0]["name"]

    info, err = tool(client, "database_info", server="test", database=dbname)  # names work too
    assert not err and info["info"]["page_size"]
    tables, _ = tool(client, "list_objects", server=sid, database=dbid, type="tables")
    assert tables == [{"name": "CUSTOMER", "description": "People who buy"}]
    obj, _ = tool(client, "describe_object", server=sid, database=dbid, type="tables", name="CUSTOMER")
    assert "CREATE TABLE CUSTOMER" in obj["ddl"] and obj["details"]["columns"][1]["name"] == "NAME"
    missing, err = tool(client, "describe_object", server=sid, database=dbid, type="tables", name="NOPE")
    assert err
    _, err = tool(client, "list_objects", server="unknown", database=dbid)
    assert err

    res, err = tool(client, "run_sql", server=sid, database=dbid, sql="select id, name from customer order by id",
                    max_rows=1)
    assert not err and res["read_only"] is True
    first = res["results"][0]
    assert first["columns"] == ["ID", "NAME"] and first["rows"] == [[1, "Ann"]] and first["truncated"]

    # read-only transaction: the engine refuses changes
    res, _ = tool(client, "run_sql", server=sid, database=dbid, sql="delete from customer")
    assert "read-only" in res["error"]["message"].lower()
    # writes need FBADMIN_MCP_WRITES
    msg, err = tool(client, "run_sql", server=sid, database=dbid, sql="delete from customer where id = 2",
                    read_only=False)
    assert err and "FBADMIN_MCP_WRITES" in msg
    monkeypatch.setenv("FBADMIN_MCP_WRITES", "1")
    res, err = tool(client, "run_sql", server=sid, database=dbid, sql="delete from customer where id = 2",
                    read_only=False)
    assert not err and "error" not in res
    res, _ = tool(client, "run_sql", server=sid, database=dbid, sql="select count(*) from customer")
    assert res["results"][0]["rows"] == [[1]]
    # a database tagged production refuses changes from the assistant: it cannot confirm them
    assert client.put(f"/api/servers/{sid}/databases/{dbid}/tag", json={"tag": "production"}).status_code == 200
    msg, err = tool(client, "run_sql", server=sid, database=dbid, sql="delete from customer", read_only=False)
    assert err and "tagged production" in msg, msg
    res, err = tool(client, "run_sql", server=sid, database=dbid, sql="select count(*) from customer")
    assert not err and res["results"][0]["rows"] == [[1]]
    client.put(f"/api/servers/{sid}/databases/{dbid}/tag", json={"tag": None})

    plan, err = tool(client, "explain_plan", server=sid, database=dbid, sql="select * from customer where id = 1")
    assert not err and "CUSTOMER" in plan["plan"]
    # no Query Tool sessions are left behind
    from fbadmin.api.deps import get_state

    assert not get_state().manager._sessions


@requires_server
def test_permissions_apply_in_server_mode(env):  # noqa: F811 - fixture
    c, sid, dbs = env
    as_user(c, sid, "writer")  # write on "main", nothing on SECRET* tables there, no access to "other"
    tok = c.post("/api/access/me/tokens", json={"name": "assistant", "scope": "read-write"}).json()["token"]
    logout(c)
    h = {"headers": {"Authorization": f"Bearer {tok}"}}

    def call(tool_name, **args):
        res = rpc(c, "tools/call", {"name": tool_name, "arguments": args}, **h)["result"]
        return res["content"][0]["text"], res["isError"]

    assert c.post("/api/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "ping"}).status_code == 401  # no token
    text, _ = call("list_servers")
    servers = json.loads(text)
    assert [d["name"] for d in servers[0]["databases"]] == ["main"]
    text, _ = call("list_objects", server=sid, database=dbs["main"], type="tables")
    assert {t["name"] for t in json.loads(text)} == {"CUSTOMER", "AUDIT_LOG"}  # SECRET_PAY hidden
    text, err = call("describe_object", server=sid, database=dbs["main"], type="tables", name="SECRET_PAY")
    assert err
    text, err = call("run_sql", server=sid, database=dbs["main"], sql="select * from secret_pay")
    assert err or "error" in json.loads(text)
    text, err = call("run_sql", server=sid, database=dbs["main"], sql="select name from customer")
    assert not err and json.loads(text)["results"][0]["rows"] == [["Ann"]]
    text, err = call("database_info", server=sid, database=dbs["other"])
    assert err


# ---------------------------------------------------------------- stdio
@requires_server
def test_stdio(tmp_path):
    from fbadmin.store import ServerEntry, ServerStore

    ServerStore(tmp_path / "servers.json").add(ServerEntry(name="local", host=HOST, port=PORT, user=USER,
                                                            password=PASSWORD))
    msgs = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
        {"jsonrpc": "2.0", "method": "notifications/initialized"},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "list_servers", "arguments": {}}},
    ]
    envv = {**os.environ, "FBADMIN_DATA_DIR": str(tmp_path)}
    p = subprocess.run([sys.executable, "-m", "fbadmin", "mcp"], input="\n".join(json.dumps(m) for m in msgs) + "\n",
                       capture_output=True, text=True, env=envv, timeout=120)
    assert p.returncode == 0, p.stderr
    lines = [json.loads(x) for x in p.stdout.splitlines()]
    assert [m["id"] for m in lines] == [1, 2]  # stdout holds only protocol messages
    servers = json.loads(lines[1]["result"]["content"][0]["text"])
    assert servers[0]["name"] == "local"


def test_stdio_refuses_server_mode(tmp_path):
    envv = {**os.environ, "FBADMIN_DATA_DIR": str(tmp_path), "FBADMIN_SERVER_MODE": "1"}
    p = subprocess.run([sys.executable, "-m", "fbadmin", "mcp"], input="", capture_output=True, text=True, env=envv,
                       timeout=120)
    assert p.returncode == 2 and "server mode" in p.stderr and p.stdout == ""
