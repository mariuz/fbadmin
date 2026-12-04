"""Point-in-time restore helper (milestone 2.8): chains from the nbackup history, the saved copy of the history,
choosing a point by time, and restoring a chain into a new database."""

from __future__ import annotations

from fbadmin import pitr as P

from .test_maintenance import count, drop_path, execute, fill, mbase, new_path, ok_job


def _row(i, level, ts, guid=None):
    return {"id": i, "level": level, "timestamp": ts, "guid": guid or f"G{i}", "scn": i * 10, "file": f"/b/{i}.nbk"}


def test_chains_and_pick():
    rows = [_row(1, 0, "2026-01-01 00:00:00"), _row(2, 1, "2026-01-02 00:00:00"), _row(3, 2, "2026-01-02 12:00:00"),
            _row(4, 1, "2026-01-03 00:00:00"), _row(5, 2, "2026-01-03 06:00:00"), _row(6, 0, "2026-01-04 00:00:00"),
            _row(7, 2, "2026-01-05 00:00:00")]  # level 2 with no level 1 after the last level 0
    pts = {p["id"]: p for p in P.chains(rows)}
    assert [c["file"] for c in pts[3]["chain"]] == ["/b/1.nbk", "/b/2.nbk", "/b/3.nbk"]
    assert [c["file"] for c in pts[5]["chain"]] == ["/b/1.nbk", "/b/4.nbk", "/b/5.nbk"]  # the latest level 1
    assert pts[6]["chain"] == [{"level": 0, "timestamp": "2026-01-04 00:00:00", "file": "/b/6.nbk"}]
    assert not pts[7]["complete"] and all(pts[i]["complete"] for i in range(1, 7))
    points = P.chains(rows)
    assert P.pick(points, at="2026-01-03 05:00")["id"] == 4
    assert P.pick(points, at="2026-02-01 00:00")["id"] == 6  # 7 is incomplete
    assert P.pick(points, guid="G2")["id"] == 2
    assert P.script(pts[3], "/data/x.fdb") == "nbackup -R /data/x.fdb /b/1.nbk /b/2.nbk /b/3.nbk"
    for bad in ({"at": "2025-01-01"}, {"at": "yesterday"}, {"guid": "nope"}):
        try:
            P.pick(points, **bad)
        except ValueError:
            continue
        raise AssertionError(bad)


def test_saved_history_survives(tmp_path, monkeypatch):
    from fbadmin.config import settings

    monkeypatch.setattr(settings, "data_dir", tmp_path)
    P.save("s", "d", [_row(1, 0, "2026-01-01 00:00:00")])
    merged = P.save("s", "d", [_row(2, 1, "2026-01-02 00:00:00")])  # the database lost row 1 (restored copy)
    assert [r["id"] for r in merged] == [1, 2] and P.load("s", "d")["saved_at"]


def test_point_in_time_restore(client, database):
    sid, dbid = database
    fill(client, sid, dbid, 10)
    stem = new_path("pitr").replace(".fdb", "")
    ok_job(client, client.post(mbase(sid, dbid) + "/nbackup", json={"level": 0, "file": stem + ".nbk0"}))
    execute(client, sid, dbid, "INSERT INTO ITEMS VALUES (1000, 'after level 0', NULL); COMMIT;")
    ok_job(client, client.post(mbase(sid, dbid) + "/nbackup", json={"level": 1, "file": stem + ".nbk1"}))
    execute(client, sid, dbid, "INSERT INTO ITEMS VALUES (2000, 'after level 1', NULL); COMMIT;")
    base = mbase(sid, dbid) + "/pitr"
    r = client.get(base).json()
    assert r["source"] == "database" and [p["level"] for p in r["points"]] == [1, 0]
    l1 = r["points"][0]
    assert [c["file"] for c in l1["chain"]] == [stem + ".nbk0", stem + ".nbk1"] and l1["complete"]
    plan = client.post(base + "/plan", json={"guid": l1["guid"], "database_path": "/x.fdb"}).json()
    assert plan["command"] == f"nbackup -R /x.fdb {stem}.nbk0 {stem}.nbk1"
    db_path = next(d["path"] for d in client.get(f"/api/servers/{sid}").json()["databases"] if d["id"] == dbid)
    assert client.post(base + "/restore", json={"guid": l1["guid"], "database_path": db_path}).status_code == 400
    target = stem + "_pitr.fdb"
    try:
        ok_job(client, client.post(base + "/restore", json={"guid": l1["guid"], "database_path": target,
                                                            "register_as": "as of level 1"}))
        rid = next(d["id"] for d in client.get(f"/api/servers/{sid}").json()["databases"] if d["name"] == "as of level 1")
        assert count(client, sid, rid)[0] == 11  # the row after level 0, not the one after level 1
        client.post(f"/api/servers/{sid}/databases/{rid}/disconnect")
    finally:
        drop_path(target)
    # the database is gone: the saved history still lists the points
    client.post(f"/api/servers/{sid}/databases/{dbid}/disconnect")
    r = client.put(f"/api/servers/{sid}/databases/{dbid}", json={"name": "gone", "path": stem + "_missing.fdb"})
    assert r.status_code == 200, r.text
    r = client.get(base).json()
    assert r["source"] == "saved" and r["error"] and len(r["points"]) == 2
