#!/usr/bin/env bash
# CycloneDX SBOMs of a release (docs/PACKAGING.md, "Verifying a release"):
#   scripts/sbom.sh [dist] [outdir]   -> outdir/firebird-admin-X.Y.Z.python.cdx.json
#                                        outdir/firebird-admin-X.Y.Z.web-ui.cdx.json
# The Python SBOM lists what `pip install` of the wheel in dist/ brings on this platform (Linux,
# this Python); the web UI SBOM lists the npm packages bundled into the UI inside the wheel.
# Needs cyclonedx-bom (`pip install cyclonedx-bom`) for ${PYTHON:-python3}, npm, and the
# frontend's node_modules (scripts/build-dist.sh installs them).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dist="$(cd "${1:-$root/dist}" && pwd)"
mkdir -p "${2:-$root/sbom}"
out="$(cd "${2:-$root/sbom}" && pwd)"
PY="${PYTHON:-python3}"

wheel=$(ls "$dist"/firebird_admin-*-py3-none-any.whl)
version=$(basename "$wheel" | sed -E 's/^firebird_admin-([^-]+)-.*/\1/')
env="$(mktemp -d)"
trap 'rm -rf -- "$env"' EXIT
"$PY" -m venv --without-pip "$env/venv"   # no pip or setuptools in the list
"$PY" -m pip --python "$env/venv/bin/python" install --quiet --disable-pip-version-check "$wheel"

py="$out/firebird-admin-$version.python.cdx.json"
"$PY" -m cyclonedx_py environment "$env/venv/bin/python" --pyproject "$root/backend/pyproject.toml" \
  --mc-type application --output-reproducible --output-format JSON --output-file "$py"
ui="$out/firebird-admin-$version.web-ui.cdx.json"
(cd "$root/frontend" && npm sbom --sbom-format cyclonedx --omit dev > "$ui")

# the root components: the released version (pyproject.toml's is dynamic) and the package's name
"$PY" - "$py" "$ui" "$version" <<'PY'
import json, sys
py, ui, version = sys.argv[1:]
for path, name in ((py, "firebird-admin"), (ui, "firebird-admin-web-ui")):
    with open(path) as f:
        bom = json.load(f)
    comp = bom["metadata"]["component"]
    comp.update(name=name, version=version, purl=f"pkg:pypi/firebird-admin@{version}")
    if path == ui:
        comp["purl"] += "#frontend"
    with open(path, "w") as f:
        json.dump(bom, f, indent=2)
        f.write("\n")
    print(f"{path}: {len(bom.get('components', []))} components")
PY
