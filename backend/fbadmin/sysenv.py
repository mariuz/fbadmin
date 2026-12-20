"""The environment for running system programs (git, systemd-creds, installers) from fbadmin."""
from __future__ import annotations

import os
import sys
from collections.abc import Mapping

_LIBRARY_VARS = ("LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH")


def system_env(base: Mapping[str, str] | None = None) -> dict[str, str]:
    """A copy of ``base`` (default: ``os.environ``) that is safe for a system program.

    A PyInstaller build points LD_LIBRARY_PATH (DYLD_LIBRARY_PATH on macOS) at its bundled libraries
    (OpenSSL, libz...). A system program such as git or systemd-creds must not load them: it fails with
    errors like "version OPENSSL_3.4.0 not found". Restore the original value that PyInstaller keeps in
    ``<name>_ORIG``, or drop the variable when there was none. Outside a frozen build nothing changes."""
    env = dict(os.environ if base is None else base)
    if getattr(sys, "frozen", False):
        for var in _LIBRARY_VARS:
            orig = env.pop(f"{var}_ORIG", None)
            if orig is not None:
                env[var] = orig
            else:
                env.pop(var, None)
    return env
