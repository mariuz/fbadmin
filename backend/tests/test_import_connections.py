"""Import connections from FlameRobin and DBeaver (fbadmin/importconn.py); no Firebird server needed."""

from __future__ import annotations

import base64
import json
import os

import pytest

from fbadmin import importconn as ic

FLAMEROBIN = """<?xml version="1.0" encoding="UTF-8"?>
<root>
  <nextId>5</nextId>
  <server>
    <name>Production</name>
    <host>db.example.com</host>
    <port>3051</port>
    <database>
      <id>1</id><name>Sales</name><path>/data/sales.fdb</path><charset>WIN1252</charset>
      <username>APP</username><password>plain-pw</password><role>R_SALES</role>
      <authentication>pwd</authentication>
    </database>
    <database>
      <id>2</id><name>HR</name><path>/data/hr.fdb</path><charset>UTF8</charset>
      <username>APP</username><password>xYz12</password><authentication>encpwd</authentication>
    </database>
    <database>
      <id>3</id><name>Asks</name><path>/data/asks.fdb</path><username>SYSDBA</username>
      <password></password><authentication>askpwd</authentication>
    </database>
  </server>
  <server>
    <name>Localhost</name><host>localhost</host><port></port>
    <database><id>4</id><name>Employee</name><path>employee</path><username>SYSDBA</username>
      <password>masterkey</password><encrypted>0</encrypted></database>
    <database><id>5</id><name>Old encrypted</name><path>/x/old.fdb</path><username>SYSDBA</username>
      <password>ab12</password><encrypted>1</encrypted></database>
  </server>
</root>
"""

DBEAVER = {
    "folders": {"Prod": {}},
    "connections": {
        "jaybird-1": {"provider": "jaybird", "driver": "jaybird", "name": "Sales (DBeaver)", "folder": "Prod",
                      "save-password": True,
                      "configuration": {"host": "db.example.com", "port": "3051", "database": "/data/sales.fdb",
                                        "url": "jdbc:firebirdsql://db.example.com:3051//data/sales.fdb",
                                        "auth-model": "native"}},
        "generic-2": {"provider": "generic", "driver": "firebird_jaybird", "name": "Via URL", "save-password": False,
                      "configuration": {"url": "jdbc:firebirdsql:fb.local/3052:/srv/app.fdb",
                                        "user": "REPORT", "properties": {"encoding": "UTF8"}}},
        "postgres-3": {"provider": "postgresql", "driver": "postgres-jdbc", "name": "Not Firebird",
                       "configuration": {"host": "pg", "database": "x"}},
        "jaybird-4": {"provider": "jaybird", "driver": "jaybird", "name": "Embedded",
                      "configuration": {"url": "jdbc:firebirdsql:embedded:/tmp/local.fdb"}},
    },
}


def _encrypt_credentials(data: dict) -> bytes:
    from cryptography.hazmat.primitives import padding
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    iv = os.urandom(16)
    p = padding.PKCS7(128).padder()
    raw = p.update(json.dumps(data).encode()) + p.finalize()
    enc = Cipher(algorithms.AES(ic._DBEAVER_KEY), modes.CBC(iv)).encryptor()
    return iv + enc.update(raw) + enc.finalize()


def test_flamerobin():
    c = {x.name: x for x in ic.parse("auto", FLAMEROBIN)}
    assert set(c) == {"Sales", "HR", "Asks", "Employee", "Old encrypted"}
    s = c["Sales"]
    assert (s.host, s.port, s.path, s.user, s.password, s.role, s.charset, s.group) == \
        ("db.example.com", 3051, "/data/sales.fdb", "APP", "plain-pw", "R_SALES", "WIN1252", "Production")
    assert c["HR"].password is None and "master password" in c["HR"].note
    assert c["Asks"].password is None and "asks" in c["Asks"].note
    assert c["Employee"].port == 3050 and c["Employee"].password == "masterkey"  # old file: no mode, not encrypted
    assert c["Old encrypted"].password is None
    with pytest.raises(ic.ImportFormatError):
        ic.parse("flamerobin", "<other/>")
    with pytest.raises(ic.ImportFormatError, match="DOCTYPE"):
        ic.parse("flamerobin", '<!DOCTYPE x [<!ENTITY a "b">]><root/>')


@pytest.mark.parametrize("url,expected", [
    ("jdbc:firebirdsql://h:3051//data/x.fdb", ("h", 3051, "/data/x.fdb")),
    ("jdbc:firebirdsql://h/employee", ("h", 3050, "employee")),
    ("jdbc:firebird://[::1]:3055/C:/db/x.fdb?charSet=UTF-8", ("::1", 3055, "C:/db/x.fdb")),
    ("jdbc:firebirdsql:fbhost/3052:/srv/a.fdb", ("fbhost", 3052, "/srv/a.fdb")),
    ("jdbc:firebirdsql:native:fbhost:C:\\db\\a.fdb", ("fbhost", 3050, "C:\\db\\a.fdb")),
    ("jdbc:firebirdsql:embedded:/tmp/a.fdb", None),
    ("jdbc:firebirdsql:C:\\db\\a.fdb", None),
    ("jdbc:postgresql://h/x", None),
])
def test_jdbc_urls(url, expected):
    assert ic.parse_jdbc_url(url) == expected


def test_dbeaver_and_credentials():
    text = json.dumps(DBEAVER)
    c = {x.name: x for x in ic.parse("auto", text)}
    assert set(c) == {"Sales (DBeaver)", "Via URL"}  # not PostgreSQL, not embedded
    assert c["Sales (DBeaver)"].group == "Prod" and c["Sales (DBeaver)"].password is None
    assert "credentials-config.json" in c["Sales (DBeaver)"].note
    v = c["Via URL"]
    assert (v.host, v.port, v.path, v.user) == ("fb.local", 3052, "/srv/app.fdb", "REPORT")

    cred = _encrypt_credentials({"jaybird-1": {"#connection": {"user": "APP", "password": "dbeaver-pw"}}})
    c = {x.name: x for x in ic.parse("dbeaver", text, cred)}
    assert c["Sales (DBeaver)"].user == "APP" and c["Sales (DBeaver)"].password == "dbeaver-pw"
    with pytest.raises(ic.ImportFormatError, match="credentials"):
        ic.parse("dbeaver", text, b"x" * 32)


def test_plan_groups_by_host_port_user():
    cands = ic.parse("auto", FLAMEROBIN) + ic.parse("auto", json.dumps(DBEAVER))
    plans = {p.name: p for p in ic.plan(cands, include_passwords=True)}
    prod = plans["Production"]
    # Sales from both tools is one database; HR joins it (same host, port and user)
    assert [d["path"] for d in prod.databases] == ["/data/sales.fdb", "/data/hr.fdb"]
    assert prod.password == "plain-pw" and any("HR" in n for n in prod.notes)
    assert {p.host for p in plans.values()} == {"db.example.com", "localhost", "fb.local"}
    nopw = ic.plan(cands, include_passwords=False)
    assert all(p.password is None for p in nopw)
    assert all("password" not in d and "has_password" in d for d in ic.plan_json(nopw))


def test_local_files(tmp_path):
    fr = tmp_path / ".flamerobin" / "fr_databases.conf"
    fr.parent.mkdir()
    fr.write_text(FLAMEROBIN)
    ds = tmp_path / ".local/share/DBeaverData/workspace6/General/.dbeaver/data-sources.json"
    ds.parent.mkdir(parents=True)
    ds.write_text(json.dumps(DBEAVER))
    (ds.parent / "credentials-config.json").write_bytes(_encrypt_credentials({}))
    found = ic.local_files(tmp_path, env={})
    assert [f["format"] for f in found] == ["flamerobin", "dbeaver"]
    assert found[1]["credentials"].endswith("credentials-config.json")


def test_api_preview_and_apply(client, tmp_path, monkeypatch):
    r = client.post("/api/servers", json={"name": "mine", "host": "127.0.0.1", "port": 3050, "user": "SYSDBA"})
    mine = r.json()
    r = client.post("/api/import-connections/preview", json={"content": FLAMEROBIN, "include_passwords": True})
    assert r.status_code == 200, r.text
    servers = r.json()["servers"]
    assert "plain-pw" not in r.text and "masterkey" not in r.text  # passwords stay on the server
    local = next(s for s in servers if s["host"] == "localhost")
    assert local["existing_server"] == "mine" and local["new_databases"] == 2
    prod_i = next(i for i, s in enumerate(servers) if s["name"] == "Production")
    assert servers[prod_i]["has_password"]

    r = client.post("/api/import-connections/apply", json={"content": FLAMEROBIN, "include_passwords": True,
                                                            "servers": [prod_i, servers.index(local)]})
    assert r.json() == {"servers_created": 1, "servers_updated": 1, "databases_added": 4}
    listed = {s["name"]: s for s in client.get("/api/servers").json()}
    assert listed["Production"]["group"] == "Imported" and listed["Production"]["has_password"]
    assert [d["name"] for d in listed["mine"]["databases"]] == ["Employee", "Old encrypted"]
    assert listed["mine"]["id"] == mine["id"]
    # importing everything again adds only what was left out: the Asks database (user SYSDBA: its own server)
    r = client.post("/api/import-connections/apply", json={"content": FLAMEROBIN})
    assert r.json() == {"servers_created": 1, "servers_updated": 2, "databases_added": 1}

    r = client.post("/api/import-connections/preview", json={"content": "not a settings file"})
    assert r.status_code == 400
    # desktop mode: settings files of this user
    home = tmp_path / "home"
    (home / ".flamerobin").mkdir(parents=True)
    (home / ".flamerobin" / "fr_databases.conf").write_text(FLAMEROBIN)
    monkeypatch.setattr("pathlib.Path.home", lambda: home)
    files = client.get("/api/import-connections/local").json()["files"]
    assert files and files[0]["format"] == "flamerobin"
    r = client.post("/api/import-connections/preview", json={"path": files[0]["path"]})
    assert r.status_code == 200 and r.json()["servers"]
    r = client.post("/api/import-connections/preview", json={"path": "/etc/passwd"})
    assert r.status_code == 400


def test_dbeaver_credentials_through_the_api(client):
    cred = base64.b64encode(_encrypt_credentials({"jaybird-1": {"#connection": {"user": "APP", "password": "x"}}}))
    r = client.post("/api/import-connections/preview", json={"content": json.dumps(DBEAVER), "include_passwords": True,
                                                              "credentials": cred.decode()})
    sales = next(s for s in r.json()["servers"] if s["host"] == "db.example.com")
    assert sales["user"] == "APP" and sales["has_password"]


FR_VAULT = """<?xml version="1.0" encoding="UTF-8"?>
<root>
  <server><name>Prod</name><host>db1</host><port>3051</port>
    <database><name>sales</name><path>/data/sales.fdb</path><username>APP</username>
      <authentication>vault</authentication></database>
  </server>
  <server><name>Local</name><host></host><port></port>
    <database><name>lab</name><path>C:\\db\\lab.fdb</path><username>SYSDBA</username>
      <authentication>vault</authentication></database>
  </server>
</root>"""


def test_flamerobin_secret_store(monkeypatch):
    """FlameRobin's "Secret Store" mode: the password is in the system keychain, under
    org.flamerobin.FlameRobin:<host/port:path>:<user> (FlameRobin's SecretStore.cpp)."""
    from fbadmin import importconn
    from fbadmin.security import keyprotect

    cands = importconn.parse("flamerobin", FR_VAULT)
    assert [c.secret_store for c in cands] == [
        "org.flamerobin.FlameRobin:db1/3051:/data/sales.fdb:APP",
        "org.flamerobin.FlameRobin:C:\\db\\lab.fdb:SYSDBA"]
    assert all(c.password is None for c in cands)
    keychain = {("org.flamerobin.FlameRobin:db1/3051:/data/sales.fdb:APP", "APP"): "from-keychain"}

    class Fake:
        def get_password(self, s, u):
            return keychain.get((s, u))

    monkeypatch.setattr(keyprotect, "_keyring", lambda: Fake())
    monkeypatch.setattr(importconn, "_secret_service_by_service", lambda s: None)
    assert importconn.fill_from_secret_store(cands) == 1
    assert cands[0].password == "from-keychain" and cands[0].note == "password from the system secret store"
    assert cands[1].password is None and cands[1].note == "password not found in the system secret store"
    # no keychain here (a server, or the keyring package missing): said so
    cands = importconn.parse("flamerobin", FR_VAULT)
    monkeypatch.setattr(keyprotect, "_keyring", lambda: None)
    assert importconn.fill_from_secret_store(cands) == 0
    assert "not available here" in cands[0].note


def test_secret_store_through_the_api(client, monkeypatch):
    from fbadmin import importconn
    from fbadmin.security import keyprotect

    class Fake:
        def get_password(self, s, u):
            return "kc-pw" if u == "APP" else None

    monkeypatch.setattr(keyprotect, "_keyring", lambda: Fake())
    monkeypatch.setattr(importconn, "_secret_service_by_service", lambda s: None)
    r = client.post("/api/import-connections/preview", json={"format": "flamerobin", "content": FR_VAULT,
                                                              "include_passwords": True})
    assert r.status_code == 200, r.text
    by_host = {s["host"]: s for s in r.json()["servers"]}
    assert by_host["db1"]["has_password"] is True
    # without include_passwords, the keychain is not read at all
    reads = []
    monkeypatch.setattr(importconn, "fill_from_secret_store", lambda cands: reads.append(cands))
    import fbadmin.api.import_connections as api

    monkeypatch.setattr(api, "fill_from_secret_store", lambda cands: reads.append(cands))
    r = client.post("/api/import-connections/preview", json={"format": "flamerobin", "content": FR_VAULT})
    assert r.status_code == 200 and not any(s["has_password"] for s in r.json()["servers"]) and not reads
