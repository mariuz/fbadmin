"""The native driver stress workload (roadmap 2.7), run by test_native_stress.py in a subprocess so that a crash of
the native client (a use-after-free: a statement or attachment freed while another thread uses it) fails the test
with the Python stack of every thread (faulthandler) instead of killing pytest.

Each round, one thread fetches from the database (Query Tool pages, a fetch-all, a table's data, a streamed export
that the client abandons) while another, after a random delay, cancels the statement, closes the session,
disconnects the database or the server, or drops the database. A round that does not finish in time is a hang:
the stacks of every thread are dumped and the worker exits with code 3.

    FBADMIN_DRIVER=native FBADMIN_FBCLIENT=... python tests/native_stress_worker.py [rounds] [seed]

Prints one line per round and a summary; exit code 0 when every round ended without a crash, a hang or a server
error (HTTP 500).
"""

from __future__ import annotations

import faulthandler
import os
import random
import socket
import sys
import tempfile
import threading
import time
import traceback
import uuid
from collections import Counter
from pathlib import Path

faulthandler.enable(all_threads=True)

HOST = os.environ.get("FBADMIN_TEST_HOST", "127.0.0.1")
PORT = int(os.environ.get("FBADMIN_TEST_PORT", "3050"))
USER = os.environ.get("FBADMIN_TEST_USER", "SYSDBA")
PASSWORD = os.environ.get("FBADMIN_TEST_PASSWORD", "masterkey")
DB_DIR = os.environ.get("FBADMIN_TEST_DIR", "/var/lib/firebird/data")
ROUND_TIMEOUT = float(os.environ.get("FBADMIN_STRESS_ROUND_TIMEOUT", "60"))
ROWS = 20000

# a result much bigger than one fetch, read slowly enough for the other thread to hit it mid-fetch
BIG = ("SELECT a.ID, a.S, b.ID AS ID2 FROM T a CROSS JOIN (SELECT FIRST 50 ID FROM T) b ORDER BY a.ID, b.ID")
EXPORT = BIG.replace("FIRST 50", "FIRST 5")  # 100,000 rows: a few seconds when nothing interrupts it
SLOW = "SELECT COUNT(*) FROM RDB$FIELDS a, RDB$FIELDS b, RDB$FIELDS c, RDB$FIELDS d"

FETCHERS = ("pages", "fetch_all", "slow", "table_data", "export_abandoned", "export_full")
DISRUPTORS = ("cancel", "close_session", "disconnect_db", "disconnect_server", "drop_db", "none")


def serve():
    import uvicorn

    from fbadmin.app import create_app

    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=port, log_level="error"))
    threading.Thread(target=server.run, daemon=True, name="uvicorn").start()
    for _ in range(200):
        if server.started:
            return server, f"http://127.0.0.1:{port}"
        time.sleep(0.05)
    raise SystemExit("uvicorn did not start")


class Round:
    def __init__(self, http, sid: str, rnd: random.Random):
        self.http = http
        self.sid = sid
        self.rnd = rnd
        self.errors: list[str] = []  # HTTP 500s and unexpected exceptions
        self.db_id: str | None = None
        self.path: str | None = None
        self.session: str | None = None

    def note(self, what: str, r) -> None:
        if r.status_code >= 500:
            self.errors.append(f"{what}: HTTP {r.status_code} {r.text[:300]}")

    def create_db(self) -> None:
        self.path = f"{DB_DIR}/fbadmin_stress_{uuid.uuid4().hex[:8]}.fdb"
        r = self.http.post(f"/api/servers/{self.sid}/databases/create", json={"name": "stress", "path": self.path})
        r.raise_for_status()
        self.db_id = r.json()["id"]
        sql = ("CREATE TABLE T (ID INTEGER NOT NULL PRIMARY KEY, S VARCHAR(100)); COMMIT; "
               f"EXECUTE BLOCK AS DECLARE I INTEGER = 0; BEGIN WHILE (I < {ROWS}) DO BEGIN "
               "INSERT INTO T VALUES (:I, LPAD(:I, 100, 'x')); I = I + 1; END END; COMMIT")
        r = self.http.post(f"/api/servers/{self.sid}/databases/{self.db_id}/execute", json={"sql": sql})
        r.raise_for_status()
        assert r.json().get("error") is None, r.text

    def db(self, path: str = "") -> str:
        return f"/api/servers/{self.sid}/databases/{self.db_id}{path}"

    # --- the fetching side ------------------------------------------------------------------
    def open_session(self) -> None:
        r = self.http.post("/api/query/sessions", json={"server_id": self.sid, "database_id": self.db_id})
        self.note("open session", r)
        if r.status_code == 201:
            self.session = r.json()["session_id"]

    def fetch(self, kind: str, started: threading.Event) -> None:
        http = self.http
        q = f"/api/query/sessions/{self.session}" if self.session else None
        if kind in ("pages", "fetch_all", "slow") and q:
            started.set()
            if kind == "pages":
                r = http.post(q + "/execute", json={"sql": BIG, "max_rows": 200})
                self.note("execute", r)
                for _ in range(40):
                    r = http.post(q + "/fetch", json={"rows": 500})
                    self.note("fetch", r)
                    if r.status_code != 200 or not r.json().get("has_more"):
                        break
            elif kind == "fetch_all":
                r = http.post(q + "/execute", json={"sql": BIG, "max_rows": 100})
                self.note("execute", r)
                if r.status_code == 200:  # the UI's Fetch all: the rest in one request
                    self.note("fetch all", http.post(q + "/fetch", json={"rows": 100000}))
            else:
                self.note("slow", http.post(q + "/execute", json={"sql": SLOW}))
        elif kind == "table_data":
            started.set()
            for off in range(0, 4000, 1000):
                r = http.get(self.db("/tables/T/data"), params={"limit": 1000, "offset": off})
                self.note("table data", r)
                if r.status_code != 200:
                    break
        elif kind.startswith("export"):
            r = http.post(self.db("/result-export"), json={"sql": EXPORT, "format": "csv"})
            self.note("export", r)
            started.set()
            if r.status_code != 200:
                return
            limit = 64 * 1024 if kind == "export_abandoned" else None
            got = 0
            try:
                with http.stream("GET", r.json()["url"]) as resp:
                    self.note("export download", resp)
                    for chunk in resp.iter_bytes():
                        got += len(chunk)
                        if limit and got > limit:
                            break  # the browser tab was closed: the connection drops mid-download
            except Exception as exc:  # noqa: BLE001 - the server may end the stream when the database goes
                if "RemoteProtocolError" not in type(exc).__name__ and "ReadError" not in type(exc).__name__:
                    raise
        else:
            started.set()

    # --- the other side -----------------------------------------------------------------------
    def disrupt(self, kind: str) -> None:
        http = self.http
        if kind == "cancel" and self.session:
            self.note("cancel", http.post(f"/api/query/sessions/{self.session}/cancel"))
        elif kind == "close_session" and self.session:
            self.note("close session", http.delete(f"/api/query/sessions/{self.session}"))
        elif kind == "disconnect_db":
            self.note("disconnect db", http.post(self.db("/disconnect")))
        elif kind == "disconnect_server":
            self.note("disconnect server", http.post(f"/api/servers/{self.sid}/disconnect"))
        elif kind == "drop_db":
            r = http.post(self.db("/drop"))
            self.note("drop", r)
            if r.status_code == 204:
                self.db_id = None

    def cleanup(self) -> None:
        if self.session:
            self.http.delete(f"/api/query/sessions/{self.session}")
        if self.db_id:
            r = self.http.post(self.db("/drop"))
            if r.status_code != 204:  # still attached somewhere: try once more after the stragglers finish
                time.sleep(1)
                self.http.post(self.db("/drop"))


def run_round(http_factory, sid: str, n: int, rnd: random.Random, outcomes: Counter) -> list[str]:
    fetch_kind = rnd.choice(FETCHERS)
    # the slow statement runs for minutes: every disruption but "none" ends it
    disrupt_kind = rnd.choice(DISRUPTORS[:-1] if fetch_kind == "slow" else DISRUPTORS)
    delay = rnd.uniform(0, 0.4)
    with http_factory() as http, http_factory() as http2:
        rd = Round(http, sid, rnd)
        rd.create_db()
        if fetch_kind in ("pages", "fetch_all", "slow"):
            rd.open_session()
        other = Round(http2, sid, rnd)
        other.db_id, other.session, other.path = rd.db_id, rd.session, rd.path
        started = threading.Event()
        failures: list[str] = []

        def guarded(fn, *args):
            try:
                fn(*args)
            except Exception:  # noqa: BLE001
                failures.append(traceback.format_exc(limit=5))

        t1 = threading.Thread(target=guarded, args=(rd.fetch, fetch_kind, started), name=f"fetch-{n}")
        t2 = threading.Thread(target=lambda: (started.wait(10), time.sleep(delay), guarded(other.disrupt, disrupt_kind)),
                              name=f"disrupt-{n}")
        t0 = time.time()
        t1.start()
        t2.start()
        for t in (t1, t2):
            t.join(ROUND_TIMEOUT)
            if t.is_alive():
                print(f"round {n}: HANG in {t.name} ({fetch_kind} / {disrupt_kind}); stacks follow", flush=True)
                faulthandler.dump_traceback(all_threads=True)
                os._exit(3)
        if disrupt_kind == "drop_db" and other.db_id is None:
            rd.db_id = None
        rd.cleanup()
        errors = rd.errors + other.errors + failures
        outcomes[(fetch_kind, disrupt_kind)] += 1
        print(f"round {n}: {fetch_kind} / {disrupt_kind} after {delay * 1000:.0f} ms, {time.time() - t0:.1f} s"
              + (f", {len(errors)} error(s)" if errors else ""), flush=True)
        return errors


def main() -> int:
    rounds = int(sys.argv[1]) if len(sys.argv) > 1 else 30
    seed = int(sys.argv[2]) if len(sys.argv) > 2 else int(time.time())
    rnd = random.Random(seed)
    if not os.environ.get("FBADMIN_DATA_DIR"):
        os.environ["FBADMIN_DATA_DIR"] = tempfile.mkdtemp(prefix="fbadmin-stress-")
    from fbadmin import config

    config.settings.data_dir = Path(os.environ["FBADMIN_DATA_DIR"])
    from fbadmin.native import native_enabled

    if not native_enabled():
        print("the native driver is not selected (FBADMIN_DRIVER=native, FBADMIN_FBCLIENT)")
        return 2
    import httpx

    server, url = serve()

    def http_factory():
        return httpx.Client(base_url=url, timeout=ROUND_TIMEOUT)

    with http_factory() as http:
        r = http.post("/api/servers", json={"name": "stress", "host": HOST, "port": PORT, "user": USER,
                                             "password": PASSWORD})
        r.raise_for_status()
        sid = r.json()["id"]
    print(f"seed {seed}, {rounds} rounds", flush=True)
    outcomes: Counter = Counter()
    errors: list[str] = []
    for n in range(1, rounds + 1):
        for e in run_round(http_factory, sid, n, rnd, outcomes):
            errors.append(f"round {n}: {e}")
    server.should_exit = True
    print(f"{rounds} rounds, {len(outcomes)} combinations, {len(errors)} error(s)", flush=True)
    for e in errors:
        print(e, flush=True)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
