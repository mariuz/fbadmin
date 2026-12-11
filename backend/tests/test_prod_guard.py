"""Database environment tags and the production guard (security/prodguard.py)."""

from fbadmin.security.prodguard import changes_in

from .test_access import ADMIN_PW, login, logout, srv  # noqa: F401 - srv is a fixture

H = "X-Fbadmin-Confirm-Production"


def test_changes_in():
    ddl, dml = changes_in("""select 1 from rdb$database;
create table t (id int);
insert into t values (1);
-- a comment
commit;
execute block as begin end;
update t set id = 2""")
    assert [s.split()[0].upper() for s in ddl] == ["CREATE"]
    assert [s.split()[0].upper() for s in dml] == ["INSERT", "EXECUTE", "UPDATE"]
    assert changes_in("select * from rdb$database; with x as (select 1 a from rdb$database) select a from x") == ([], [])


def test_production_guard(client, database):
    sid, dbid = database
    base = f"/api/servers/{sid}/databases/{dbid}"
    assert client.post(base + "/execute", json={"sql": "create table pg_t (id int not null primary key, v varchar(10))"}
                       ).json()["error"] is None

    # unknown tag; then tag it
    assert client.put(base + "/tag", json={"tag": "prod"}).status_code == 400
    r = client.put(base + "/tag", json={"tag": "Production"})
    assert r.status_code == 200 and r.json() == {"tag": "production", "ddl_via_changes": False}
    db = next(d for s in client.get("/api/servers").json() if s["id"] == sid for d in s["databases"] if d["id"] == dbid)
    assert db["tag"] == "production"

    # queries run as before
    assert client.post(base + "/execute", json={"sql": "select count(*) from pg_t"}).json()["error"] is None

    # DML and DDL need the confirmation header naming this database
    r = client.post(base + "/execute", json={"sql": "select 1 from rdb$database; insert into pg_t values (1, 'a')"})
    assert r.status_code == 409
    body = r.json()
    assert body["code"] == "production_confirm" and body["database_id"] == dbid and body["dml"] == 1 and body["ddl"] == 0
    assert body["statements"] == ["insert into pg_t values (1, 'a')"]
    assert client.post(base + "/execute", json={"sql": "insert into pg_t values (1, 'a')"},
                       headers={H: "some-other-db"}).status_code == 409
    r = client.post(base + "/execute", json={"sql": "insert into pg_t values (1, 'a')"}, headers={H: dbid})
    assert r.status_code == 200 and r.json()["error"] is None

    # Query Tool sessions
    s = client.post("/api/query/sessions", json={"server_id": sid, "database_id": dbid}).json()["session_id"]
    q = f"/api/query/sessions/{s}"
    assert client.post(q + "/execute", json={"sql": "select v from pg_t"}).json()["results"][0]["rows"] == [["a"]]
    r = client.post(q + "/execute", json={"sql": "update pg_t set v = 'b'"})
    assert r.status_code == 409 and r.json()["code"] == "production_confirm"
    r = client.post(q + "/execute", json={"sql": "update pg_t set v = 'b'", "autocommit": True}, headers={H: dbid})
    assert r.status_code == 200 and r.json()["error"] is None
    client.delete(q)

    # grid edits and drops
    r = client.post(base + "/tables/PG_T/data", json={"inserts": [{"values": {"ID": 2, "V": "c"}}]})
    assert r.status_code == 409 and r.json()["statements"] == ["-- edit rows of PG_T"]
    assert client.post(base + "/tables/PG_T/data", json={"inserts": [{"values": {"ID": 2, "V": "c"}}]},
                       headers={H: dbid}).status_code == 200
    r = client.delete(base + "/objects/tables/PG_T")
    assert r.status_code == 409 and r.json()["ddl"] == 1 and r.json()["statements"] == ["DROP TABLE PG_T"]

    # DDL only through change requests: refused even when confirmed; DML still confirmable
    assert client.put(base + "/tag", json={"tag": "production", "ddl_via_changes": True}).json()["ddl_via_changes"]
    r = client.post(base + "/execute", json={"sql": "alter table pg_t add w int"}, headers={H: dbid})
    assert r.status_code == 403 and r.json()["code"] == "production_ddl_change_request"
    assert client.delete(base + "/objects/tables/PG_T", headers={H: dbid}).status_code == 403
    assert client.post(base + "/execute", json={"sql": "delete from pg_t where id = 2"}, headers={H: dbid}).status_code == 200

    # other tags only label the database; ddl_via_changes applies to production only
    r = client.put(base + "/tag", json={"tag": "staging", "ddl_via_changes": True})
    assert r.json() == {"tag": "staging", "ddl_via_changes": False}
    assert client.post(base + "/execute", json={"sql": "alter table pg_t add w int"}).json()["error"] is None
    assert client.put(base + "/tag", json={"tag": None}).json()["tag"] is None


def test_tagging_needs_admin_level(srv):  # noqa: F811
    """Server mode: the 'admin' level on a database (not fbadmin admin) is needed to tag it."""
    c = srv
    login(c, "root", ADMIN_PW)
    c.post("/api/admin/users", json={"username": "dave", "password": "dave-password"})
    s = c.post("/api/servers", json={"name": "prod", "host": "h1", "shared": True}).json()
    d = c.post(f"/api/servers/{s['id']}/databases", json={"name": "sales", "path": "/db/sales.fdb"}).json()
    g = c.post("/api/admin/access/grants", json={"subject_type": "user", "subject": "dave", "server_id": s["id"],
                                                  "db_id": d["id"], "level": "ddl"}).json()
    logout(c)

    tag = f"/api/servers/{s['id']}/databases/{d['id']}/tag"
    login(c, "dave", "dave-password")
    assert c.put(tag, json={"tag": "production"}).status_code == 403
    logout(c)
    login(c, "root", ADMIN_PW)
    c.put(f"/api/admin/access/grants/{g['id']}", json={"level": "admin"})
    logout(c)
    login(c, "dave", "dave-password")
    r = c.put(tag, json={"tag": "production", "ddl_via_changes": True})
    assert r.status_code == 200, r.text
    db = c.get("/api/servers").json()[0]["databases"][0]
    assert db["tag"] == "production" and db["ddl_via_changes"] is True
    logout(c)
