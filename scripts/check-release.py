#!/usr/bin/env python3
"""Check that the repository is ready to release VERSION (the *Cut release* workflow runs this; it works locally too):

    python3 scripts/check-release.py 2.3.0

Every place that carries the version agrees (docs/PACKAGING.md, "Release checklist"): __version__, the UI's
package.json and package-lock.json, the Helm chart's appVersion, the Flatpak metadata's newest <release>; and the
release notes docs/release-notes/vVERSION.md exist and are not empty. Prints each problem; exit status 1 if any.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION_RE = re.compile(r"^\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?$")


def problems(version: str, root: Path = ROOT) -> list[str]:
    out: list[str] = []
    if not VERSION_RE.match(version):
        return [f"{version!r} is not a version like 2.3.0 (or 2.3.0rc1)"]

    def read(rel: str) -> str:
        p = root / rel
        if not p.is_file():
            out.append(f"{rel} is missing")
            return ""
        return p.read_text("utf-8")

    m = re.search(r'__version__ = "([^"]+)"', read("backend/fbadmin/__init__.py"))
    if not m or m.group(1) != version:
        out.append(f"backend/fbadmin/__init__.py: __version__ is {m.group(1) if m else 'missing'}, not {version}")
    text = read("frontend/package.json")
    if text and json.loads(text).get("version") != version:
        out.append(f"frontend/package.json: version is {json.loads(text).get('version')}, not {version}")
    text = read("frontend/package-lock.json")
    if text:
        lock = json.loads(text)
        found = {lock.get("version"), lock.get("packages", {}).get("", {}).get("version")}
        if found != {version}:
            out.append(f"frontend/package-lock.json: version is {', '.join(sorted(str(v) for v in found))}, not {version}")
    m = re.search(r'^appVersion:\s*"?([^"\s]+)"?', read("deploy/helm/fbadmin/Chart.yaml"), re.M)
    if not m or m.group(1) != version:
        out.append(f"deploy/helm/fbadmin/Chart.yaml: appVersion is {m.group(1) if m else 'missing'}, not {version}")
    m = re.search(r'<release version="([^"]+)"', read("packaging/flatpak/io.github.mariuz.fbadmin.metainfo.xml"))
    if not m or m.group(1) != version:
        out.append(f"packaging/flatpak/io.github.mariuz.fbadmin.metainfo.xml: the newest <release> is "
                   f"{m.group(1) if m else 'missing'}, not {version}")
    notes = root / "docs" / "release-notes" / f"v{version}.md"
    if not notes.is_file() or not notes.read_text("utf-8").strip():
        out.append(f"docs/release-notes/v{version}.md is missing or empty (it goes at the top of the GitHub Release)")
    return out


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    found = problems(argv[1].removeprefix("v"))
    for p in found:
        print(f"::error::{p}" if "GITHUB_ACTIONS" in __import__("os").environ else f"- {p}")
    if not found:
        print(f"Ready to release {argv[1]}.")
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
