"""Concurrency stress test for the native driver (roadmap 2.7): disconnect, cancel, close and drop while fetching.

The workload is in ``native_stress_worker.py``, run in a subprocess: a use-after-free in the native client kills
the process (faulthandler prints every thread's stack) rather than pytest, and a round that hangs is dumped and
ended there. ``FBADMIN_STRESS_ROUNDS`` sets the number of rounds (default 20), ``FBADMIN_STRESS_SEED`` repeats a
run (the seed is printed in the output shown on failure).
"""

from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

from .conftest import requires_server
from .drivers_util import requires_native

WORKER = Path(__file__).with_name("native_stress_worker.py")


@requires_server
@requires_native
def test_native_driver_survives_disconnect_cancel_and_drop_while_fetching(tmp_path):
    rounds = os.environ.get("FBADMIN_STRESS_ROUNDS", "20")
    seed = os.environ.get("FBADMIN_STRESS_SEED", str(int(time.time())))
    env = {**os.environ, "FBADMIN_DRIVER": "native", "FBADMIN_DATA_DIR": str(tmp_path),
           "PYTHONPATH": str(WORKER.parent.parent)}
    proc = subprocess.run([sys.executable, "-X", "faulthandler", str(WORKER), rounds, seed], env=env,
                          capture_output=True, text=True, timeout=1200, cwd=WORKER.parent.parent)
    out = (proc.stdout + proc.stderr)[-12000:]
    what = {3: "a round hung", -11: "the native client crashed (SIGSEGV)", -6: "the native client aborted"}
    assert proc.returncode == 0, f"{what.get(proc.returncode, f'exit code {proc.returncode}')}:\n{out}"
    assert f"{rounds} rounds" in proc.stdout, out
