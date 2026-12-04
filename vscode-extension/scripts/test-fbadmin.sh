#!/usr/bin/env bash
# Start a throwaway fbadmin (desktop mode, temporary data directory) with one Firebird server and a new
# database registered, for the extension's live tests. Prints "export FBADMIN_TEST_URL=..." lines.
#   scripts/test-fbadmin.sh [firebird-port]      (default 3050; SYSDBA/masterkey; database dir as below)
set -euo pipefail
FB_PORT="${1:-3050}"
PY="${PYTHON:-python}"
PORT="${FBADMIN_PORT:-5079}"
DATA="$(mktemp -d)"
DB_DIR="${FBADMIN_TEST_DIR:-/var/lib/firebird/data}"
FBADMIN_DATA_DIR="$DATA" nohup "$PY" -m fbadmin --no-browser --port "$PORT" > "$DATA/fbadmin.log" 2>&1 &
for _ in $(seq 1 60); do curl -sf "http://127.0.0.1:$PORT/api/version" >/dev/null && break; sleep 0.5; done
"$PY" - "$PORT" "$FB_PORT" "$DB_DIR" <<'PYEOF'
import json, sys, time, urllib.request
port, fb_port, db_dir = sys.argv[1], int(sys.argv[2]), sys.argv[3]
def call(method, path, body=None):
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"null")
srv = call("POST", "/api/servers", {"name": f"Firebird {fb_port}", "host": "127.0.0.1", "port": fb_port,
                                     "user": "SYSDBA", "password": "masterkey"})
call("POST", f"/api/servers/{srv['id']}/databases/create",
     {"name": "vscode", "path": f"{db_dir}/fbadmin_vscode_{int(time.time())}.fdb"})
PYEOF
echo "export FBADMIN_TEST_URL=http://127.0.0.1:$PORT"
