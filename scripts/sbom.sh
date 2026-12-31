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
import json, sys, uuid
py, ui, version = sys.argv[1:]
for path, name in ((py, "firebird-admin"), (ui, "firebird-admin-web-ui")):
    with open(path) as f:
        bom = json.load(f)
    comp = bom["metadata"]["component"]
    comp.update(name=name, version=version, purl=f"pkg:pypi/firebird-admin@{version}")
    if path == ui:
        comp["purl"] += "#frontend"
    # --output-reproducible leaves the serial number out, but actions/attest-sbom refuses an SBOM without
    # one: derive it from the content, so the same content still gives the same file
    bom.pop("serialNumber", None)
    digest = uuid.uuid5(uuid.NAMESPACE_URL, comp["purl"] + json.dumps(bom, sort_keys=True))
    bom["serialNumber"] = f"urn:uuid:{digest}"
    missing = [k for k in ("bomFormat", "specVersion", "serialNumber") if not bom.get(k)]
    if missing:  # what actions/attest-sbom checks, and only on a release tag
        sys.exit(f"{path}: {', '.join(missing)} missing")
    with open(path, "w") as f:
        json.dump(bom, f, indent=2)
        f.write("\n")
    print(f"{path}: {len(bom.get('components', []))} components")
PY
