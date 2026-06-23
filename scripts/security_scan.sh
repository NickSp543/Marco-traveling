#!/usr/bin/env bash
# Supply-chain security scan (T17 / OWASP LLM03 — Supply Chain).
#
# Runs three checks that the runtime never depends on:
#   1. pip-audit   — flag installed dependencies with known CVEs (OSV / PyPI).
#   2. pip-compile — produce a fully-resolved, hash-pinned lockfile so installs
#                    are reproducible and tamper-evident (defeats dependency
#                    substitution / typosquat between resolve and install).
#   3. cyclonedx   — emit an SBOM (sbom.json) for transparency / inventory.
#
# Non-breaking by design: it only reads requirements.txt and the installed env;
# it never modifies runtime code. Wire it into CI (see .github/workflows).
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> [1/3] pip-audit (known-CVE scan)"
pip-audit -r requirements.txt --strict || {
  echo "!! pip-audit found vulnerable dependencies — review before release." >&2
  AUDIT_FAILED=1
}

echo "==> [2/3] pip-compile (hash-pinned lockfile -> requirements.lock)"
pip-compile --generate-hashes --output-file requirements.lock requirements.txt

echo "==> [3/3] cyclonedx SBOM (-> sbom.json)"
cyclonedx-py requirements requirements.txt -o sbom.json || \
  cyclonedx-bom -r -i requirements.txt -o sbom.json || \
  echo "!! SBOM generation skipped (cyclonedx not installed)" >&2

echo "==> Done. Commit requirements.lock + sbom.json; install in prod with:"
echo "    pip install --require-hashes -r requirements.lock"
exit "${AUDIT_FAILED:-0}"
