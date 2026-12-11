#!/usr/bin/env bash
# Purpose: negative and positive controls for the validation-evidence producer
# and verifier. Every case runs the real scripts against a throwaway git
# repository; nothing is mocked at the entry point.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
python_bin="${PYTHON:-python3}"
evidence_py="${repo_root}/scripts/evidence/validation_evidence.py"

tmp="$(mktemp -d "${TMPDIR:-/tmp}/apptheory-validation-evidence.XXXXXX")"
trap 'rm -rf "${tmp}"' EXIT

# The rubric collector runs this self-test with its own evidence environment
# exported (force/reuse/profile). The fixture controls those itself.
unset EVIDENCE_FORCE_EXECUTE APPTHEORY_EVIDENCE_REUSE APPTHEORY_EVIDENCE_PROFILE \
  APPTHEORY_EVIDENCE_CONSUME_LOG

scratch="${tmp}/repo"
registry="${tmp}/registry.json"
mkdir -p "${scratch}/evidence" "${scratch}/gen"

cat >"${registry}" <<'JSON'
{
  "schemaVersion": 1,
  "evidenceDirectory": "evidence",
  "localLogDirectory": "evidence/local",
  "clockSkewSeconds": 300,
  "securityMaxAgeSeconds": 86400,
  "runner": {"maxWorkers": 2, "resources": {"cpu": 2, "repo-write": 1, "docker": 1, "network": 1}},
  "nonProductPaths": ["docs/", "notes/", "scripts/", "bin/"],
  "releaseOnly": {
    "exact": ["VERSION", "artifact.txt", "CHANGELOG.md", ".release-please-manifest.json", "assembly.jsii"],
    "prefixes": [],
    "patterns": ["gen/*", "packed/*.tgz"]
  },
  "releaseNotes": {
    "exact": ["CHANGELOG.md", ".release-please-manifest.json"]
  },
  "releaseDerived": {
    "projections": {
      "assembly.jsii": "jsii-assembly",
      "packed/sample-{{version}}.tgz": "jsii-tarball"
    }
  },
  "securityInputs": {
    "exact": ["deps.lock"],
    "patterns": []
  },
  "gates": {
    "unit": {
      "kind": "source",
      "environment": "toolchain",
      "profiles": ["default", "portable", "wrong-floor"],
      "resource": "cpu",
      "paths": ["src.txt", "VERSION", "artifact.txt", "gen/*", "CHANGELOG.md", ".release-please-manifest.json", "assembly.jsii", "packed/*.tgz"],
      "commands": [{"id": "unit", "argv": ["true"]}]
    },
    "platform-unit": {
      "kind": "source",
      "environment": "toolchain+platform",
      "profiles": ["default", "portable"],
      "resource": "cpu",
      "paths": ["src.txt"],
      "commands": [{"id": "platform-unit", "argv": ["true"]}]
    },
    "broken": {
      "kind": "source",
      "environment": "toolchain",
      "resource": "cpu",
      "paths": ["src.txt"],
      "commands": [{"id": "broken", "argv": ["false"]}]
    },
    "mutator": {
      "kind": "source",
      "environment": "toolchain",
      "resource": "cpu",
      "paths": ["src.txt"],
      "commands": [{"id": "mutator", "argv": ["bash", "-c", "echo mutation >> src.txt"]}]
    },
    "scan": {
      "kind": "dependency-scan",
      "environment": "toolchain",
      "resource": "network",
      "maxAgeSeconds": 86400,
      "paths": ["deps.lock"],
      "commands": [{"id": "scan", "argv": ["true"]}]
    },
    "noop": {
      "kind": "source",
      "environment": "toolchain",
      "resource": "cpu",
      "paths": ["src.txt"],
      "commands": [{"id": "noop", "argv": ["true"]}]
    }
  }
}
JSON

# The tracked proof profiles are declared from this host's real probe, so the
# fixture can collect the default profile anywhere. Extra profiles exercise the
# fail-closed controls: a portable claim produced on another platform, and a
# floor the live host cannot satisfy.
live_environment_json="$("${python_bin}" "${evidence_py}" probe)"

inject_profiles() {
  local path="$1"
  local extra="${2:-false}"
  local live_json="${3:-${live_environment_json}}"
  "${python_bin}" - "${path}" "${live_json}" "${extra}" <<'PY'
import json
import sys

path, live_raw, extra = sys.argv[1], sys.argv[2], sys.argv[3] == "true"
probe = json.loads(live_raw)
live = {
    "go": probe["go"],
    "node": str(probe["node"]).lstrip("v").split(".")[0],
    "python": ".".join(str(probe["python"]).split(".")[:2]),
    "platform": probe["platform"],
}
node_major = int(live["node"])
profiles = {"default": {"environment": live}}
if extra:
    other_os = "darwin" if live["platform"]["os"] != "darwin" else "linux"
    other_arch = "arm64" if other_os == "darwin" else "x64"
    profiles["portable"] = {
        "environment": {**live, "platform": {"os": other_os, "arch": other_arch}}
    }
    profiles["wrong-floor"] = {
        "environment": {**live, "node": str(node_major + 1), "python": "9.9"}
    }
    profiles["floor-sim"] = {"environment": live}
    profiles["wrong-node"] = {"environment": {**live, "node": str(node_major - 1)}}
data = json.loads(open(path, encoding="utf-8").read())
data["proofProfiles"] = profiles
with open(path, "w", encoding="utf-8") as handle:
    json.dump(data, handle, indent=2)
    handle.write("\n")
PY
}

inject_profiles "${registry}" true

fingerprint_a="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
fingerprint_b="BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB="
fingerprint_c="CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC="

# A jsii assembly with the anchored top-level fingerprint line the projection
# recognizes, and a packed tarball of the same shape npm packs. The tarball
# builder takes the compress level explicitly so a test can repack identical
# content into different archive bytes, which is what a different host zlib does.
write_assembly() {
  local version="$1"
  local fingerprint="$2"
  local path="$3"
  "${python_bin}" - "${version}" "${fingerprint}" "${path}" <<'PY'
import sys

version, fingerprint, path = sys.argv[1], sys.argv[2], sys.argv[3]
text = (
    "{\n"
    '  "schema": "jsii/0.10.0",\n'
    '  "name": "sample",\n'
    '  "types": {"sample.App": {"kind": "class"}},\n'
    f'  "version": "{version}",\n'
    f'  "fingerprint": "{fingerprint}"\n'
    "}"
)
open(path, "w", encoding="utf-8").write(text)
PY
}

write_tarball() {
  local version="$1"
  local fingerprint="$2"
  local compresslevel="$3"
  local path="$4"
  local extra="${5:-}"
  "${python_bin}" - "${version}" "${fingerprint}" "${compresslevel}" "${path}" "${extra}" <<'PY'
import gzip
import io
import sys
import tarfile

version, fingerprint, compresslevel, path, extra = (
    sys.argv[1],
    sys.argv[2],
    int(sys.argv[3]),
    sys.argv[4],
    sys.argv[5],
)
assembly = (
    "{\n"
    '  "schema": "jsii/0.10.0",\n'
    '  "name": "sample",\n'
    f'  "version": "{version}",\n'
    f'  "fingerprint": "{fingerprint}"\n'
    "}"
).encode()
members = {
    "package/.jsii": assembly,
    "package/package.json": ('{"name":"sample","version":"%s"}\n' % version).encode(),
    "package/lib/app.js": b"exports.VALUE = 'sample';\n",
}
if extra:
    members["package/extra.txt"] = extra.encode()
tar = io.BytesIO()
with tarfile.open(fileobj=tar, mode="w", format=tarfile.GNU_FORMAT) as archive:
    for name, payload in members.items():
        info = tarfile.TarInfo(name)
        info.size = len(payload)
        info.mtime = 499162500
        info.mode = 0o644
        archive.addfile(info, io.BytesIO(payload))
out = io.BytesIO()
with gzip.GzipFile(fileobj=out, mode="wb", compresslevel=compresslevel, mtime=0) as stream:
    stream.write(tar.getvalue())
with open(path, "wb") as handle:
    handle.write(out.getvalue())
PY
}

release_derived_for() {
  local version="$1"
  local fingerprint="$2"
  local compresslevel="${3:-9}"
  rm -f "${scratch}/packed/"*.tgz
  write_assembly "${version}" "${fingerprint}" "${scratch}/assembly.jsii"
  write_tarball "${version}" "${fingerprint}" "${compresslevel}" "${scratch}/packed/sample-${version}.tgz"
}

init_repo() {
  (
    cd "${scratch}"
    git init -q -b main
    git config user.name "validation-evidence self-test"
    git config user.email "validation-evidence@example.invalid"
    git config commit.gpgsign false
    printf 'one\n' >src.txt
    printf '1.0.0\n' >VERSION
    printf 'version=1.0.0\n' >artifact.txt
    printf 'gen 1.0.0\n' >gen/a.txt
    printf 'dep\n' >deps.lock
    printf '# Changelog\n\n## [1.0.0](https://example.invalid/compare/v0.9.0...v1.0.0) (2026-01-01)\n\n* seed\n' >CHANGELOG.md
    printf '{\n  ".": "1.0.0"\n}\n' >.release-please-manifest.json
    printf 'keep\n' >evidence/.gitkeep
    mkdir -p packed
    write_assembly 1.0.0 "${fingerprint_a}" assembly.jsii
    write_tarball 1.0.0 "${fingerprint_a}" 9 packed/sample-1.0.0.tgz
    git add -A
    git commit -q -m "fix: seed"
  )
}

collect() {
  "${python_bin}" "${evidence_py}" --registry "${registry}" collect --root "${scratch}" "$@"
}

verify() {
  "${python_bin}" "${evidence_py}" --registry "${registry}" verify --root "${scratch}" "$@"
}

pass_count=0
expect_ok() {
  local label="$1"
  shift
  if ! "$@" >"${tmp}/out.log" 2>&1; then
    echo "test-validation-evidence: FAIL (${label})" >&2
    cat "${tmp}/out.log" >&2
    exit 1
  fi
  pass_count=$((pass_count + 1))
  echo "test-validation-evidence: PASS ${label}"
}

expect_fail() {
  local label="$1"
  shift
  if "$@" >"${tmp}/out.log" 2>&1; then
    echo "test-validation-evidence: FAIL (${label}; command unexpectedly passed)" >&2
    cat "${tmp}/out.log" >&2
    exit 1
  fi
  pass_count=$((pass_count + 1))
  echo "test-validation-evidence: PASS ${label}"
}

expect_output() {
  local label="$1"
  local needle="$2"
  shift 2
  if ! "$@" >"${tmp}/out.log" 2>&1; then
    echo "test-validation-evidence: FAIL (${label})" >&2
    cat "${tmp}/out.log" >&2
    exit 1
  fi
  if ! grep -Fq -- "${needle}" "${tmp}/out.log"; then
    echo "test-validation-evidence: FAIL (${label}; missing ${needle})" >&2
    cat "${tmp}/out.log" >&2
    exit 1
  fi
  pass_count=$((pass_count + 1))
  echo "test-validation-evidence: PASS ${label}"
}

commit_all() {
  (
    cd "${scratch}"
    git add -A
    git commit -q -m "$1"
  )
}

init_repo
mkdir -p "${scratch}/scripts/evidence"
cp "${evidence_py}" "${scratch}/scripts/evidence/validation_evidence.py"
cp "${registry}" "${scratch}/scripts/evidence/validation-gates.json"
cp "${repo_root}/scripts/evidence/verify-gate.sh" "${scratch}/scripts/evidence/verify-gate.sh"
cp "${repo_root}/scripts/evidence/reuse-if-recorded.sh" "${scratch}/scripts/evidence/reuse-if-recorded.sh"
cp "${repo_root}/scripts/evidence/collect.sh" "${scratch}/scripts/evidence/collect.sh"
commit_all "fix: install the evidence entry point for wrapper tests"


# 1. Positive control: real collection then verification.
expect_ok "collect source gate" collect --gate unit
expect_output "verify identical inputs" "mode=evidence-verified" verify --gate unit

# 0. The real CI entry point verifies an applicable record and fails closed,
#    naming the local collection command, when no record applies. A fork PR is
#    not special-cased: it cannot carry a record produced here, so it fails
#    closed exactly like any other tree with no applicable record, and nothing
#    executes.
expect_output "CI entry point verifies applicable evidence" "evidence-verified" \
  bash -c 'cd "$1" && bash scripts/evidence/verify-gate.sh --gate unit --profile default' _ "${scratch}"
expect_fail "CI entry point refuses a gate with no record" \
  bash -c 'cd "$1" && bash scripts/evidence/verify-gate.sh --gate noop --profile default' _ "${scratch}"
missing_status=0
missing_output="$(bash -c 'cd "$1" && bash scripts/evidence/verify-gate.sh --gate noop --profile default' _ "${scratch}" 2>&1)" || missing_status=$?
if [[ "${missing_status}" -eq 0 || "${missing_output}" != *"produce evidence locally"* ]]; then
  echo "test-validation-evidence: FAIL (a missing record did not name the local collection command)" >&2
  echo "${missing_output}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS CI entry point names the local collection command"
if [[ -f "${scratch}/evidence/state/noop.log" ]]; then
  echo "test-validation-evidence: FAIL (the CI entry point executed a gate)" >&2
  exit 1
fi
printf '{"pull_request":{"head":{"repo":{"full_name":"someone-else/AppTheory"}}}}\n' >"${tmp}/fork-event.json"
fork_status=0
fork_output="$(
  cd "${scratch}" &&
    GITHUB_EVENT_NAME=pull_request GITHUB_EVENT_PATH="${tmp}/fork-event.json" GITHUB_REPOSITORY=theory-cloud/AppTheory \
      bash scripts/evidence/verify-gate.sh --gate noop --profile default 2>&1
)" || fork_status=$?
if [[ "${fork_status:-0}" -eq 0 || "${fork_output}" != *"produce evidence locally"* ]]; then
  echo "test-validation-evidence: FAIL (a fork PR must never pass or execute a gate)" >&2
  echo "${fork_output}" >&2
  exit 1
fi
if [[ -f "${scratch}/evidence/state/noop.log" ]]; then
  echo "test-validation-evidence: FAIL (a fork PR executed a gate)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS fork PR fails closed without executing"

# 0a. The CI entry point fails closed on a record that exists but does not apply
#     to this tree. A product byte changed after collection is not the same case
#     as a missing record: a verifier that only refuses absence would pass a
#     pull request whose evidence describes a different tree. The refusal names
#     the local collection command, and the committed record is left exactly as
#     it was -- verification never re-produces evidence.
printf 'tampered-after-collection\n' >>"${scratch}/src.txt"
stale_status=0
stale_output="$(
  cd "${scratch}" &&
    bash scripts/evidence/verify-gate.sh --gate unit --profile default 2>&1
)" || stale_status=$?
if [[ "${stale_status:-0}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (the CI entry point accepted a record that does not apply to this tree)" >&2
  echo "${stale_output}" >&2
  exit 1
fi
for needle in "no applicable evidence record" "produce evidence locally"; do
  if [[ "${stale_output}" != *"${needle}"* ]]; then
    echo "test-validation-evidence: FAIL (a stale record did not name ${needle})" >&2
    echo "${stale_output}" >&2
    exit 1
  fi
done
if ! grep -Fq '"verdict": "PASS"' "${scratch}/evidence/unit/default.json"; then
  echo "test-validation-evidence: FAIL (the CI entry point rewrote the record instead of refusing it)" >&2
  exit 1
fi
(
  cd "${scratch}"
  git checkout -q -- src.txt
)
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS CI entry point refuses a record that does not apply to this tree"

# 2. Same tree, different commit SHA.
(
  cd "${scratch}"
  git commit -q --allow-empty -m "fix: empty commit proves SHA independence"
)
expect_ok "verify same tree after an empty commit" verify --gate unit

# 3. Evidence-only additions do not invalidate source identity.
printf '{"note":"reviewer inspected the logs"}\n' >"${scratch}/evidence/review-note.json"
commit_all "fix: add evidence-only review note"
expect_ok "verify after an evidence-only commit" verify --gate unit

# 4. Final-edit mutation after collection.
printf 'two\n' >>"${scratch}/src.txt"
expect_fail "verify rejects a final edit" verify --gate unit
(
  cd "${scratch}"
  git checkout -q -- src.txt
)
expect_ok "verify recovers when the source returns" verify --gate unit

# 5. Missing evidence record.
mv "${scratch}/evidence/unit/default.json" "${tmp}/unit.json.bak"
expect_fail "verify rejects missing evidence" verify --gate unit
mv "${tmp}/unit.json.bak" "${scratch}/evidence/unit/default.json"

# 6. Failed verdicts are retained honestly and never read as success.
expect_fail "collect retains a failing command" collect --gate broken
grep -Fq '"verdict": "FAIL"' "${scratch}/evidence/broken/default.json" ||
  {
    echo "test-validation-evidence: FAIL (failed record was not retained)" >&2
    exit 1
  }
expect_fail "verify rejects a recorded failure" verify --gate broken

# 7. Inputs changed during the run.
expect_fail "collect detects a during-run edit" collect --gate mutator
grep -Fq "changed during the run" "${scratch}/evidence/mutator/default.json" ||
  {
    echo "test-validation-evidence: FAIL (during-run edit was not recorded)" >&2
    exit 1
  }
(
  cd "${scratch}"
  git checkout -q -- src.txt
)
rm -f "${scratch}/evidence/mutator/default.json"

# 8. Malformed record, future timestamp, unapproved command, environment drift.
cp "${scratch}/evidence/unit/default.json" "${tmp}/unit.json.good"
printf '{not json\n' >"${scratch}/evidence/unit/default.json"
expect_fail "verify rejects malformed JSON" verify --gate unit

"${python_bin}" - "${scratch}/evidence/unit/default.json" "${tmp}/unit.json.good" <<'PY'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["recordedAt"] = "2999-01-01T00:00:00Z"
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PY
expect_fail "verify rejects a future record timestamp" verify --gate unit

"${python_bin}" - "${scratch}/evidence/unit/default.json" "${tmp}/unit.json.good" <<'PY'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["commands"][0]["argv"] = ["bash", "-c", "touch pwned"]
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PY
expect_fail "verify rejects an unapproved command" verify --gate unit
if [[ -e "${scratch}/pwned" || -e "${repo_root}/pwned" ]]; then
  echo "test-validation-evidence: FAIL (the verifier executed a recorded command)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS verifier never executes recorded commands"

"${python_bin}" - "${scratch}/evidence/unit/default.json" "${tmp}/unit.json.good" <<'PY'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["environment"]["go"] = "go0.0.0"
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PY
expect_fail "verify rejects an environment mismatch" verify --gate unit

cp "${tmp}/unit.json.good" "${scratch}/evidence/unit/default.json"
expect_ok "verify recovers the good record" verify --gate unit

# 9. Release-only version substitution is applicable; any other generated edit is not.
printf '1.1.0\n' >"${scratch}/VERSION"
printf 'version=1.1.0\n' >"${scratch}/artifact.txt"
printf 'gen 1.1.0\n' >"${scratch}/gen/a.txt"
release_derived_for 1.1.0 "${fingerprint_b}"
commit_all "fix: release 1.1.0"
expect_output "verify accepts a pure version substitution" "mode=release-transformation-verified" verify --gate unit
cp "${scratch}/gen/a.txt" "${tmp}/gen-a.txt.bak"
printf 'extra source smuggled into a generated path\n' >>"${scratch}/gen/a.txt"
commit_all "fix: smuggle a generated edit"
expect_fail "verify rejects a non-version generated edit" verify --gate unit
cp "${tmp}/gen-a.txt.bak" "${scratch}/gen/a.txt"
commit_all "fix: restore the generated artifact"
expect_output "verify accepts the restored generated artifact" "mode=release-transformation-verified" verify --gate unit

# 10. A source edit is never mistaken for a release-only transformation.
cp "${scratch}/src.txt" "${tmp}/src.txt.bak2"
printf 'runtime change\n' >>"${scratch}/src.txt"
commit_all "fix: source change"
expect_fail "verify rejects a source change" verify --gate unit
cp "${tmp}/src.txt.bak2" "${scratch}/src.txt"
commit_all "fix: restore the source"
expect_output "verify returns to the release transformation" "mode=release-transformation-verified" verify --gate unit

# 11. Dirty tree refusal and missing relevant input.
printf 'dirty\n' >"${scratch}/dirty.txt"
expect_fail "collect refuses a dirty tree" collect --gate unit
rm -f "${scratch}/dirty.txt"
mv "${scratch}/src.txt" "${tmp}/src.txt.bak"
expect_fail "verify rejects a missing relevant input" verify --gate unit
mv "${tmp}/src.txt.bak" "${scratch}/src.txt"

# 12. Dependency freshness: fresh passes, stale and future fail.
expect_ok "collect dependency scan" collect --gate scan
expect_ok "verify fresh dependency scan" verify --gate scan
cp "${scratch}/evidence/scan/default.json" "${tmp}/scan.json.good"
"${python_bin}" - "${scratch}/evidence/scan/default.json" "${tmp}/scan.json.good" <<'PY'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["scan"]["scannedAt"] = "2020-01-01T00:00:00Z"
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PY
expect_fail "verify rejects a stale dependency scan" verify --gate scan
"${python_bin}" - "${scratch}/evidence/scan/default.json" "${tmp}/scan.json.good" <<'PY'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["scan"]["scannedAt"] = "2999-01-01T00:00:00Z"
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PY
expect_fail "verify rejects a future dependency scan" verify --gate scan
"${python_bin}" - "${scratch}/evidence/scan/default.json" "${tmp}/scan.json.good" <<'PYMAXAGE'
import json
import sys
from pathlib import Path

source = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
source["scan"]["maxAgeSeconds"] = 31536000
Path(sys.argv[1]).write_text(json.dumps(source), encoding="utf-8")
PYMAXAGE
expect_fail "verify rejects a widened scan max age" verify --gate scan
cp "${tmp}/scan.json.good" "${scratch}/evidence/scan/default.json"
expect_ok "verify recovers the fresh dependency scan" verify --gate scan

# 13. Review finalization adds references without invalidating identity.
expect_ok "finalize adds review references" \
  "${python_bin}" "${evidence_py}" --registry "${registry}" finalize --root "${scratch}" --gate unit --review-ref factory-review-1
expect_output "finalized record still verifies" "reviews=factory-review-1" verify --gate unit

# 14. Proof profiles: a portable claim keeps the platform disclosure but is not
# bound to it, while a platform-bound claim refuses a profile produced on a
# different host.
expect_ok "collect a portable profile for a toolchain claim" collect --gate unit --profile portable
expect_output "portable profile verifies on a different host" "profile=portable mode=evidence-verified" \
  verify --gate unit --profile portable
expect_fail "platform-bound claim refuses a differently produced profile" \
  collect --gate platform-unit --profile portable
expect_fail "collect refuses a profile the live host does not satisfy" \
  collect --gate unit --profile wrong-floor
expect_fail "verify refuses a profile the gate does not support" verify --gate noop --profile portable
if [[ -e "${scratch}/evidence/platform-unit/portable.json" ]]; then
  echo "test-validation-evidence: FAIL (platform-bound claim published a cross-host record)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS proof profiles fail closed"

# 15. Platform binding folds the kernel arch names the live probe reports onto
# the tracked profile spelling. The Linux CI producer profile must therefore be
# producible on the x86_64 runner that declares it, while a genuinely different
# host is still refused with the tracked fail-closed error.
cat >"${tmp}/arch-check.py" <<'PY'
import json
import sys
from pathlib import Path

registry_path = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(registry_path.parent))
import validation_evidence as ve

registry = ve.load_registry(registry_path)
gate = "deterministic-builds"
dimensions = ve.environment_dimensions(registry.gates[gate], gate)
declared = registry.profiles["linux-x64"]["environment"]
assert "linux-x64" in registry.gates[gate].get("fallbackProfiles", []), registry.gates[gate]


def recorded(os_name, arch):
    return {"go": declared["go"], "node": "v24.11.0", "python": "3.14.0", "platform": {"os": os_name, "arch": arch}}


# The ubuntu runner probes `platform.machine()` as x86_64.
runner = recorded("linux", "x86_64")
assert not ve.environment_mismatch(runner, declared, dimensions), ve.environment_mismatch(runner, declared, dimensions)
assert ve.select_producing_profile(registry, gate, "linux-x64", runner) == "linux-x64"
assert ve.select_producing_profile(registry, gate, "default", runner) == "linux-x64", "the CI fallback did not select the Linux producer"

# Other spellings of the same architecture fold too.
for alias in ("amd64", "x64", "X86_64"):
    assert not ve.environment_mismatch(recorded("linux", alias), declared, dimensions), alias
assert not ve.environment_mismatch(recorded("linux", "aarch64"), {"platform": {"os": "linux", "arch": "arm64"}}, ["platform"])

# A genuinely different architecture still fails closed.
linux_arm = recorded("linux", "arm64")
mismatch = ve.environment_mismatch(linux_arm, declared, dimensions)
assert "linux/arm64" in mismatch and "linux/x64" in mismatch, mismatch
try:
    ve.select_producing_profile(registry, gate, "linux-x64", linux_arm)
except ve.EvidenceError as exc:
    assert "cannot be produced on this host" in str(exc), exc
else:
    raise AssertionError("a Linux arm host was accepted for the linux-x64 profile")
PY
expect_ok "linux-x64 profile is producible on the linux/x86_64 CI runner" \
  "${python_bin}" "${tmp}/arch-check.py" "${repo_root}/scripts/evidence/validation-gates.json"

# 16. Release history is not a product input. A release-please back-merge appends
# a changelog section and moves the manifest values on top of the version
# literals; the committed record must stay applicable, while every product input
# in the same tree keeps failing closed when it changes.
expect_ok "collect the release-notes fixture" collect --gate unit
expect_ok "verify the release-notes fixture" verify --gate unit
cat >"${scratch}/VERSION" <<'TXT'
1.2.0
TXT
printf 'version=1.2.0\n' >"${scratch}/artifact.txt"
printf 'gen 1.2.0\n' >"${scratch}/gen/a.txt"
cat >"${scratch}/.release-please-manifest.json" <<'JSON'
{
  ".": "1.2.0"
}
JSON
cat >"${scratch}/CHANGELOG.md.new" <<'MD'
## [1.2.0](https://example.invalid/compare/v1.1.0...v1.2.0) (2026-01-02)


### Bug Fixes

* **runtime:** keep the generated section out of product proof ([abcdef1](https://example.invalid/commit/abcdef1))
MD
cat "${scratch}/CHANGELOG.md.new" "${scratch}/CHANGELOG.md" >"${scratch}/CHANGELOG.md.merged"
mv "${scratch}/CHANGELOG.md.merged" "${scratch}/CHANGELOG.md"
rm -f "${scratch}/CHANGELOG.md.new"
release_derived_for 1.2.0 "${fingerprint_c}"
commit_all "fix: release 1.2.0 generated by release-please"
expect_output "verify accepts a release-please back-merge unchanged records" \
  "mode=release-transformation-verified" verify --gate unit

printf '\n* a hand-written note in an existing section\n' >>"${scratch}/CHANGELOG.md"
commit_all "fix: add a hand-written note to an existing section"
expect_ok "a changelog prose edit does not stale a record" verify --gate unit

cp "${scratch}/.release-please-manifest.json" "${tmp}/manifest.json.bak"
cat >"${scratch}/.release-please-manifest.json" <<'JSON'
{
  ".": "1.2.0",
  "ts": "9.9.9"
}
JSON
commit_all "fix: add an unexpected package to the release manifest"
expect_fail "a release-manifest structural edit still stales the record" verify --gate unit
cp "${tmp}/manifest.json.bak" "${scratch}/.release-please-manifest.json"
commit_all "fix: restore the release manifest"

cp "${scratch}/artifact.txt" "${tmp}/artifact.txt.bak"
printf 'smuggled product bytes\n' >>"${scratch}/artifact.txt"
commit_all "fix: smuggle a non-version edit into a release-only product path"
expect_fail "a non-version edit in a release-only product path still fails" verify --gate unit
cp "${tmp}/artifact.txt.bak" "${scratch}/artifact.txt"
commit_all "fix: restore the release-only product path"

cp "${scratch}/src.txt" "${tmp}/src.txt.bak3"
printf 'x\n' >>"${scratch}/src.txt"
commit_all "fix: change a product byte"
expect_fail "a product byte still stales the record behind release history" verify --gate unit
cp "${tmp}/src.txt.bak3" "${scratch}/src.txt"
commit_all "fix: restore the product byte"
expect_output "verify recovers when the product byte returns" \
  "mode=release-transformation-verified" verify --gate unit

# 17. Release-derived artifacts are bound by content, not by pack bytes. A
# release renames and repacks the jsii tarball and re-derives the assembly
# fingerprint; those are the two artifacts the release lane rebuilds rather than
# edits. The committed record must stay applicable across the rename, a repack
# with different archive bytes, and a moved fingerprint, while every packed byte,
# every other assembly byte, a second tarball and a missing tarball fail closed.
expect_ok "collect the release-derived fixture" collect --gate unit
expect_ok "verify the release-derived fixture" verify --gate unit
cp "${scratch}/packed/sample-1.2.0.tgz" "${tmp}/sample-1.2.0.tgz"
printf '1.3.0\n' >"${scratch}/VERSION"
printf 'version=1.3.0\n' >"${scratch}/artifact.txt"
printf 'gen 1.3.0\n' >"${scratch}/gen/a.txt"
cat >"${scratch}/.release-please-manifest.json" <<'JSON'
{
  ".": "1.3.0"
}
JSON
cat >"${scratch}/CHANGELOG.md.new" <<'MD'
## [1.3.0](https://example.invalid/compare/v1.2.0...v1.3.0) (2026-02-03)


### Bug Fixes

* **release:** repack the generated artifacts ([1234567](https://example.invalid/commit/1234567))
MD
cat "${scratch}/CHANGELOG.md.new" "${scratch}/CHANGELOG.md" >"${scratch}/CHANGELOG.md.merged"
mv "${scratch}/CHANGELOG.md.merged" "${scratch}/CHANGELOG.md"
rm -f "${scratch}/CHANGELOG.md.new"
release_derived_for 1.3.0 "${fingerprint_b}" 6
commit_all "fix: release 1.3.0 with a renamed tarball and a new fingerprint"

if [[ "$(shasum -a 256 "${tmp}/sample-1.2.0.tgz" | cut -d' ' -f1)" == \
  "$(shasum -a 256 "${scratch}/packed/sample-1.3.0.tgz" | cut -d' ' -f1)" ]]; then
  echo "test-validation-evidence: FAIL (the fixture did not vary the archive bytes)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS the fixture repacks to different archive bytes"

expect_output "verify accepts a renamed and repacked release-derived set" \
  "mode=release-transformation-verified" verify --gate unit

cp "${scratch}/packed/sample-1.3.0.tgz" "${tmp}/sample-1.3.0.tgz"
write_tarball 1.3.0 "${fingerprint_b}" 6 "${scratch}/packed/sample-1.3.0.tgz" "smuggled"
commit_all "fix: smuggle a non-version byte into a packed member"
expect_fail "a non-version byte inside a packed member stales the record" verify --gate unit
cp "${tmp}/sample-1.3.0.tgz" "${scratch}/packed/sample-1.3.0.tgz"
commit_all "fix: restore the packed member"
expect_output "verify recovers the packed tarball" \
  "mode=release-transformation-verified" verify --gate unit

cp "${scratch}/assembly.jsii" "${tmp}/assembly.jsii.bak"
"${python_bin}" - "${scratch}/assembly.jsii" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
text = path.read_text(encoding="utf-8")
path.write_text(
    text.replace('"types": {"sample.App": {"kind": "class"}}', '"types": {"sample.App": {"kind": "interface"}}'),
    encoding="utf-8",
)
PY
commit_all "fix: change another jsii assembly field"
expect_fail "a non-fingerprint jsii field stales the record" verify --gate unit
cp "${tmp}/assembly.jsii.bak" "${scratch}/assembly.jsii"
commit_all "fix: restore the jsii assembly field"
expect_output "verify recovers the jsii assembly" \
  "mode=release-transformation-verified" verify --gate unit

write_assembly 1.3.0 "${fingerprint_c}" "${scratch}/assembly.jsii"
commit_all "fix: re-derive only the assembly fingerprint"
expect_output "a fingerprint-only jsii edit stays bound to the rest of the document" \
  "mode=release-transformation-verified" verify --gate unit

write_tarball 1.3.0 "${fingerprint_c}" 9 "${scratch}/packed/sample-1.2.0.tgz"
commit_all "fix: leave a second tarball beside the release tarball"
two_tarballs_status=0
two_tarballs_output="$(verify --gate unit 2>&1)" || two_tarballs_status=$?
if [[ "${two_tarballs_status}" -eq 0 || "${two_tarballs_output}" != *"must name exactly one file"* ]]; then
  echo "test-validation-evidence: FAIL (two tarballs did not fail closed)" >&2
  echo "${two_tarballs_output}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS two tarballs fail closed"
rm -f "${scratch}/packed/sample-1.2.0.tgz"
commit_all "fix: remove the leftover tarball"
expect_output "verify recovers after the leftover tarball is removed" \
  "mode=release-transformation-verified" verify --gate unit

rm -f "${scratch}/packed/sample-1.3.0.tgz"
commit_all "fix: remove the release tarball"
missing_tarball_status=0
missing_tarball_output="$(verify --gate unit 2>&1)" || missing_tarball_status=$?
if [[ "${missing_tarball_status}" -eq 0 || "${missing_tarball_output}" != *"must name exactly one file; found 0"* ]]; then
  echo "test-validation-evidence: FAIL (a missing tarball did not fail closed)" >&2
  echo "${missing_tarball_output}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS a missing tarball fails closed"
write_tarball 1.3.0 "${fingerprint_c}" 6 "${scratch}/packed/sample-1.3.0.tgz"
commit_all "fix: restore the release tarball"
expect_output "verify recovers the restored release tarball" \
  "mode=release-transformation-verified" verify --gate unit

# 18. Release-only JSON documents are compared after canonical projection. A
# release lane that maintains a JSON file as an extra-file parses the document
# and writes it back, so the escaped and literal spellings of the same character
# must hash the same and only a semantic change may stale the record. The
# fixture adds its own release-only JSON path and gate here, so the earlier
# controls keep the registry they were written against.
"${python_bin}" - "${registry}" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    registry = json.load(handle)
registry["releaseOnly"]["exact"].append("meta.json")
registry["gates"]["json-release"] = {
    "kind": "source",
    "environment": "toolchain",
    "resource": "cpu",
    "paths": ["meta.json"],
    "commands": [{"id": "json-release", "argv": ["true"]}],
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(registry, handle, indent=2)
    handle.write("\n")
PY
cp "${registry}" "${scratch}/scripts/evidence/validation-gates.json"
cat >"${scratch}/meta.json" <<'JSON'
{
  "name": "sample",
  "version": "1.3.0",
  "description": "AppTheory \u2014 JSON projection fixture",
  "types": {
    "main": "lib/index.d.ts"
  },
  "count": 3
}
JSON
commit_all "fix: seed the release-only JSON document"
expect_ok "collect the release-only JSON gate" collect --gate json-release
expect_output "verify the release-only JSON fixture" "mode=evidence-verified" verify --gate json-release

# Escape spelling and whitespace are not semantics: the same document written
# with a literal em dash, four-space indentation and CRLF line endings must
# verify unchanged. The int/float split stays bound, so `count` keeps its type.
"${python_bin}" - "${scratch}/meta.json" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
path.write_bytes(
    (
        "{\r\n"
        '    "name": "sample",\r\n'
        '    "version": "1.3.0",\r\n'
        '    "description": "AppTheory \u2014 JSON projection fixture",\r\n'
        '    "types": {"main": "lib/index.d.ts"},\r\n'
        '    "count": 3\r\n'
        "}\r\n"
    ).encode("utf-8")
)
PY
commit_all "fix: re-spell the release-only JSON document without changing it"
expect_output "verify accepts a re-spelled release-only JSON document" \
  "mode=release-transformation-verified" verify --gate json-release

# The version literal is still projected inside the document.
printf '1.4.0\n' >"${scratch}/VERSION"
cat >"${scratch}/meta.json" <<'JSON'
{
  "name": "sample",
  "version": "1.4.0",
  "description": "AppTheory \u2014 JSON projection fixture",
  "types": {
    "main": "lib/index.d.ts"
  },
  "count": 3
}
JSON
commit_all "fix: bump the release-only JSON document version"
# The scope digest is the authority: the version literal inside the JSON
# document is projected, so the gate's own scope is unchanged. The snapshot-wide
# mode label is not asserted here because the other release-only fixtures in this
# throwaway repository still carry the old literal.
expect_ok "verify accepts a version bump in a release-only JSON document" verify --gate json-release

cp "${scratch}/meta.json" "${tmp}/meta.json.bak"

# A non-version value change stales the scope.
"${python_bin}" - "${scratch}/meta.json" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
path.write_text(
    path.read_text(encoding="utf-8").replace("JSON projection fixture", "JSON projection fixture, edited"),
    encoding="utf-8",
)
PY
commit_all "fix: change a non-version value in the release-only JSON document"
expect_fail "a non-version value change stales a release-only JSON document" verify --gate json-release
cp "${tmp}/meta.json.bak" "${scratch}/meta.json"
commit_all "fix: restore the release-only JSON value"
expect_ok "verify recovers the restored release-only JSON value" verify --gate json-release

# A key addition stales the scope.
"${python_bin}" - "${scratch}/meta.json" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
document = json.loads(path.read_text(encoding="utf-8"))
document["exports"] = {".": "./lib/index.js"}
path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
PY
commit_all "fix: add a key to the release-only JSON document"
expect_fail "a key addition stales a release-only JSON document" verify --gate json-release
cp "${tmp}/meta.json.bak" "${scratch}/meta.json"
commit_all "fix: restore the added release-only JSON key"
expect_ok "verify recovers after the added key is removed" verify --gate json-release

# A key removal stales the scope.
"${python_bin}" - "${scratch}/meta.json" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
document = json.loads(path.read_text(encoding="utf-8"))
del document["count"]
path.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
PY
commit_all "fix: remove a key from the release-only JSON document"
expect_fail "a key removal stales a release-only JSON document" verify --gate json-release
cp "${tmp}/meta.json.bak" "${scratch}/meta.json"
commit_all "fix: restore the removed release-only JSON key entry"
expect_ok "verify recovers the restored release-only JSON key entry" verify --gate json-release

# A re-ordered key list stales the scope. JSON object order carries no meaning,
# so binding it is the stricter choice: a reordering is a hand edit the record
# does not describe, and accepting it would also accept a lost or duplicated key
# in a reader that keeps the first occurrence.
"${python_bin}" - "${scratch}/meta.json" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
path.write_text(
    """{
  "count": 3,
  "version": "1.4.0",
  "name": "sample",
  "description": "AppTheory \\u2014 JSON projection fixture",
  "types": {
    "main": "lib/index.d.ts"
  }
}
""",
    encoding="utf-8",
)
PY
commit_all "fix: re-order the release-only JSON keys"
expect_fail "a re-ordered key list stales a release-only JSON document" verify --gate json-release
cp "${tmp}/meta.json.bak" "${scratch}/meta.json"
commit_all "fix: restore the release-only JSON key order"
expect_ok "verify recovers the restored release-only JSON key order" verify --gate json-release

# A release-only JSON document that cannot be parsed fails closed and names the
# path: no silent fallback to the raw bytes, and no reuse of the last record.
printf '{\n  "name": "sample",\n  "version": "1.4.0",\n}\n' >"${scratch}/meta.json"
commit_all "fix: break the release-only JSON document"
invalid_json_status=0
invalid_json_output="$(verify --gate json-release 2>&1)" || invalid_json_status=$?
if [[ "${invalid_json_status}" -eq 0 || "${invalid_json_output}" != *"meta.json"* || \
  "${invalid_json_output}" != *"not parseable"* ]]; then
  echo "test-validation-evidence: FAIL (invalid release-only JSON did not fail closed)" >&2
  echo "${invalid_json_output}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS invalid release-only JSON fails closed and names the path"
expect_fail "collect refuses an unparseable release-only JSON document" \
  collect --gate json-release

# A repeated key is not a canonical document either: one reader sees the last
# value and another sees the first, so the projection refuses it.
cat >"${scratch}/meta.json" <<'JSON'
{
  "name": "sample",
  "version": "1.4.0",
  "count": 3,
  "count": 4
}
JSON
commit_all "fix: duplicate a key in the release-only JSON document"
duplicate_json_status=0
duplicate_json_output="$(verify --gate json-release 2>&1)" || duplicate_json_status=$?
if [[ "${duplicate_json_status}" -eq 0 || "${duplicate_json_output}" != *"meta.json"* || \
  "${duplicate_json_output}" != *"repeats the key"* ]]; then
  echo "test-validation-evidence: FAIL (a repeated release-only JSON key did not fail closed)" >&2
  echo "${duplicate_json_output}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS a repeated release-only JSON key fails closed"
cp "${tmp}/meta.json.bak" "${scratch}/meta.json"
commit_all "fix: restore the release-only JSON document"

expect_ok "verify recovers the parseable release-only JSON document" verify --gate json-release

echo "test-validation-evidence: PASS (${pass_count} checks)"

# ---------------------------------------------------------------------------
# Scheduler semantics. Every case runs the real collector against a throwaway
# git repository with cheap fixture commands. These are scheduler proofs, not
# product proof.
# ---------------------------------------------------------------------------

sched="${tmp}/sched"
mkdir -p "${sched}/bin" "${sched}/scripts/evidence" "${sched}/evidence/state" "${sched}/docs"
for dir in alpha beta m x dep-parent dep-child shared fail fast slow prod-a prod-b pack inc-a inc-b pkg block block-child block-ind ev ev-floor ev-wrong; do
  mkdir -p "${sched}/src/${dir}"
  printf 'keep\n' >"${sched}/src/${dir}/keep.txt"
done
printf 'alpha seed\n' >"${sched}/src/alpha/x.txt"
printf 'inc-a seed\n' >"${sched}/src/inc-a/x.txt"
printf 'inc-b seed\n' >"${sched}/src/inc-b/x.txt"
printf 'note\n' >"${sched}/docs/note.md"
printf 'evidence\n' >"${sched}/evidence/.gitkeep"

cat >"${sched}/bin/job.py" <<'PYJOB'
import fcntl
import json
import os
import subprocess
import sys
import time
from pathlib import Path

MODE = sys.argv[1]
STATE = Path("evidence/state")
STATE.mkdir(parents=True, exist_ok=True)


def append(path, line):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    with target.open("a", encoding="utf-8") as handle:
        handle.write(line + "\n")


if MODE == "overlap":
    name, peer = sys.argv[2], sys.argv[3]
    (STATE / f"{name}.started").write_text("1", encoding="utf-8")
    deadline = time.time() + 10
    while not (STATE / f"{peer}.started").exists():
        if time.time() > deadline:
            print(f"overlap timeout: {name} never saw {peer}", file=sys.stderr)
            sys.exit(1)
        time.sleep(0.02)
    append(STATE / "runs.log", name)
    (STATE / f"{name}.done").write_text("1", encoding="utf-8")
elif MODE == "maxworkers":
    counter = Path(sys.argv[2])
    with counter.open("a+", encoding="utf-8") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        handle.seek(0)
        data = json.loads(handle.read() or '{"current": 0, "max": 0}')
        data["current"] += 1
        data["max"] = max(data["max"], data["current"])
        handle.seek(0)
        handle.truncate()
        json.dump(data, handle)
        handle.flush()
        os.fsync(handle.fileno())
        fcntl.flock(handle, fcntl.LOCK_UN)
    time.sleep(0.4)
    with counter.open("r+", encoding="utf-8") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        handle.seek(0)
        data = json.loads(handle.read())
        data["current"] -= 1
        handle.seek(0)
        handle.truncate()
        json.dump(data, handle)
        handle.flush()
        os.fsync(handle.fileno())
        fcntl.flock(handle, fcntl.LOCK_UN)
elif MODE == "exclusive":
    lock = Path(sys.argv[2])
    try:
        os.mkdir(lock)
    except FileExistsError:
        print("exclusive resource overlapped", file=sys.stderr)
        sys.exit(9)
    time.sleep(0.4)
    os.rmdir(lock)
elif MODE == "mark":
    append(sys.argv[2], "run")
elif MODE == "dep":
    if not Path(sys.argv[2]).exists():
        print("dependency record/marker missing", file=sys.stderr)
        sys.exit(7)
    append(STATE / "dep-child.log", "run")
elif MODE == "shared":
    append(sys.argv[2], "shared")
elif MODE == "sleepjob":
    Path(sys.argv[2]).write_text(str(os.getpid()), encoding="utf-8")
    time.sleep(float(sys.argv[3]))
elif MODE == "consume":
    for gate in sys.argv[2:]:
        completed = subprocess.run(["bash", "scripts/evidence/reuse-if-recorded.sh", gate], check=False)
        if completed.returncode != 0:
            print(f"compose failed for {gate}", file=sys.stderr)
            sys.exit(8)
    append(STATE / "consumed.log", "composed")
elif MODE == "compose-mark":
    gate, marker = sys.argv[2], sys.argv[3]
    completed = subprocess.run(["bash", "scripts/evidence/reuse-if-recorded.sh", gate], check=False)
    append(marker, "composed" if completed.returncode == 0 else "ran")
elif MODE == "fail":
    sys.exit(1)
else:
    print(f"unknown mode: {MODE}", file=sys.stderr)
    sys.exit(2)
PYJOB

cat >"${sched}/scripts/evidence/validation-gates.json" <<'JSON'
{
  "schemaVersion": 1,
  "evidenceDirectory": "evidence",
  "localLogDirectory": "evidence/local",
  "clockSkewSeconds": 300,
  "securityMaxAgeSeconds": 86400,
  "runner": {"maxWorkers": 2, "resources": {"cpu": 2, "repo-write": 1, "docker": 1, "network": 1}},
  "nonProductPaths": ["docs/", "bin/", "scripts/"],
  "releaseOnly": {"exact": [], "prefixes": [], "patterns": []},
  "securityInputs": {"exact": [], "patterns": []},
  "gates": {
    "alpha": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/alpha/"],
      "commands": [{"id": "alpha", "argv": ["python3", "bin/job.py", "overlap", "alpha", "beta"]}]},
    "beta": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/beta/"],
      "commands": [{"id": "beta", "argv": ["python3", "bin/job.py", "overlap", "beta", "alpha"]}]},
    "m1": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/m/"],
      "commands": [{"id": "m1", "argv": ["python3", "bin/job.py", "maxworkers", "evidence/state/workers.json"]}]},
    "m2": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/m/"],
      "commands": [{"id": "m2", "argv": ["python3", "bin/job.py", "maxworkers", "evidence/state/workers.json"]}]},
    "m3": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/m/"],
      "commands": [{"id": "m3", "argv": ["python3", "bin/job.py", "maxworkers", "evidence/state/workers.json"]}]},
    "m4": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/m/"],
      "commands": [{"id": "m4", "argv": ["python3", "bin/job.py", "maxworkers", "evidence/state/workers.json"]}]},
    "x1": {"kind": "source", "environment": "toolchain", "resource": "repo-write", "paths": ["src/x/"],
      "commands": [{"id": "x1", "argv": ["python3", "bin/job.py", "exclusive", "evidence/state/x.lock"]}]},
    "x2": {"kind": "source", "environment": "toolchain", "resource": "repo-write", "paths": ["src/x/"],
      "commands": [{"id": "x2", "argv": ["python3", "bin/job.py", "exclusive", "evidence/state/x.lock"]}]},
    "dep-parent": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/dep-parent/"],
      "commands": [{"id": "dep-parent", "argv": ["python3", "bin/job.py", "mark", "evidence/state/parent.done"]}]},
    "dep-child": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/dep-child/"],
      "dependsOn": ["dep-parent"],
      "commands": [{"id": "dep-child", "argv": ["python3", "bin/job.py", "dep", "evidence/state/parent.done"]}]},
    "s1": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/shared/"],
      "commands": [{"id": "s1", "argv": ["python3", "bin/job.py", "mark", "evidence/state/s1.log"]}]},
    "s2": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/shared/"],
      "commands": [{"id": "s2", "argv": ["python3", "bin/job.py", "mark", "evidence/state/s2.log"]}]},
    "pkg": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/pkg/"],
      "commands": [{"id": "pkg", "argv": ["python3", "bin/job.py", "mark", "evidence/state/pkg.log"]}]},
    "uses-a": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/pkg/"],
      "dependsOn": ["pkg"], "composedFrom": ["pkg"],
      "commands": [{"id": "uses-a", "argv": ["python3", "bin/job.py", "compose-mark", "pkg", "evidence/state/uses-a.log"],
        "consumeLog": true, "env": {"APPTHEORY_EVIDENCE_REUSE": "pkg"}}]},
    "uses-b": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/pkg/"],
      "dependsOn": ["pkg"], "composedFrom": ["pkg"],
      "commands": [{"id": "uses-b", "argv": ["python3", "bin/job.py", "compose-mark", "pkg", "evidence/state/uses-b.log"],
        "consumeLog": true, "env": {"APPTHEORY_EVIDENCE_REUSE": "pkg"}}]},
    "block-parent": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/block/"],
      "commands": [{"id": "block-parent", "argv": ["python3", "bin/job.py", "fail"]}]},
    "block-child": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/block-child/"],
      "dependsOn": ["block-parent"],
      "commands": [{"id": "block-child", "argv": ["python3", "bin/job.py", "mark", "evidence/state/block-child.log"]}]},
    "block-independent": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/block-ind/"],
      "commands": [{"id": "block-independent", "argv": ["python3", "bin/job.py", "mark", "evidence/state/block-independent.log"]}]},
    "ev-default": {"kind": "source", "environment": "toolchain", "profiles": ["default", "floor-sim"], "resource": "cpu", "paths": ["src/ev/"],
      "commands": [{"id": "ev-default", "argv": ["python3", "bin/job.py", "mark", "evidence/state/ev-default.log"]}]},
    "ev-floor": {"kind": "source", "environment": "toolchain", "profiles": ["floor-sim"], "resource": "cpu", "paths": ["src/ev-floor/"],
      "commands": [{"id": "ev-floor", "argv": ["python3", "bin/job.py", "mark", "evidence/state/ev-floor.log"]}]},
    "ev-wrong": {"kind": "source", "environment": "toolchain", "profiles": ["wrong-node"], "resource": "cpu", "paths": ["src/ev-wrong/"],
      "commands": [{"id": "ev-wrong", "argv": ["python3", "bin/job.py", "mark", "evidence/state/ev-wrong.log"]}]},
    "fail": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/fail/"],
      "commands": [{"id": "fail", "argv": ["python3", "bin/job.py", "fail"]}]},
    "a-fast": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/fast/"],
      "commands": [{"id": "a-fast", "argv": ["python3", "bin/job.py", "mark", "evidence/state/fast.done"]}]},
    "b-slow": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/slow/"],
      "commands": [{"id": "b-slow", "argv": ["python3", "bin/job.py", "sleepjob", "evidence/state/slow.pid", "3"]}]},
    "prod-a": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/prod-a/"],
      "commands": [{"id": "prod-a", "argv": ["python3", "bin/job.py", "mark", "evidence/state/prod-a.log"]}]},
    "prod-b": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/prod-b/"],
      "commands": [{"id": "prod-b", "argv": ["python3", "bin/job.py", "mark", "evidence/state/prod-b.log"]}]},
    "rubric": {"kind": "source", "environment": "toolchain", "resource": "repo-write", "paths": ["**"],
      "dependsOn": ["prod-a", "prod-b"],
      "commands": [{"id": "rubric", "argv": ["python3", "bin/job.py", "consume", "prod-a", "prod-b"],
        "consumeLog": true, "env": {"APPTHEORY_EVIDENCE_REUSE": "prod-a,prod-b"}}]},
    "pack": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/pack/"],
      "commands": [{"id": "pack", "argv": ["python3", "bin/job.py", "mark", "evidence/state/pack.log"]}]},
    "compose": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/pack/"],
      "dependsOn": ["pack"], "composedFrom": ["pack"],
      "commands": [{"id": "compose", "argv": ["python3", "bin/job.py", "fail"]}]},
    "inc-a": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/inc-a/"],
      "commands": [{"id": "inc-a", "argv": ["python3", "bin/job.py", "mark", "evidence/state/inc-a.log"]}]},
    "inc-b": {"kind": "source", "environment": "toolchain", "resource": "cpu", "paths": ["src/inc-b/"],
      "commands": [{"id": "inc-b", "argv": ["python3", "bin/job.py", "mark", "evidence/state/inc-b.log"]}]}
  }
}
JSON

# Probe the fixture repository itself: the Go toolchain is selected by the
# enclosing module, so the fixture's own directory is the live environment the
# collector will see.
sched_live_environment_json="$(cd "${sched}" && "${python_bin}" "${evidence_py}" probe)"
inject_profiles "${sched}/scripts/evidence/validation-gates.json" true "${sched_live_environment_json}"

cp "${evidence_py}" "${sched}/scripts/evidence/validation_evidence.py"
cp "${repo_root}/scripts/evidence/verify-gate.sh" "${sched}/scripts/evidence/verify-gate.sh"
cp "${repo_root}/scripts/evidence/reuse-if-recorded.sh" "${sched}/scripts/evidence/reuse-if-recorded.sh"
cp "${repo_root}/scripts/evidence/collect.sh" "${sched}/scripts/evidence/collect.sh"

(
  cd "${sched}"
  git init -q -b main
  git config user.name "validation-evidence scheduler self-test"
  git config user.email "validation-evidence@example.invalid"
  git config commit.gpgsign false
  git add -A
  git commit -q -m "fix: seed scheduler fixture"
)

sched_collect() {
  (cd "${sched}" && bash scripts/evidence/collect.sh "$@")
}
sched_verify() {
  (cd "${sched}" && python3 scripts/evidence/validation_evidence.py verify --gate "$1")
}
sched_commit() {
  (cd "${sched}" && git add -A && git commit -q -m "$1")
}

# Two independent jobs overlap. Each waits for the peer's start marker; a
# serialized scheduler would time out instead of passing. This is a barrier,
# not a timing threshold.
expect_ok "independent jobs overlap" sched_collect --gate alpha --gate beta
grep -Fxq "alpha" "${sched}/evidence/state/runs.log" || { echo "test-validation-evidence: FAIL (alpha did not run)" >&2; exit 1; }
grep -Fxq "beta" "${sched}/evidence/state/runs.log" || { echo "test-validation-evidence: FAIL (beta did not run)" >&2; exit 1; }
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS overlap barrier observed"

# The second unchanged run executes zero commands and reports verified.
: >"${sched}/evidence/state/runs.log"
expect_output "unchanged second run executes zero commands" "executed=0 commands=0" sched_collect --gate alpha --gate beta
if [[ -s "${sched}/evidence/state/runs.log" ]]; then
  echo "test-validation-evidence: FAIL (unchanged run executed a command)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS zero-command second run"

# Establish a baseline for both incremental gates, then change one input.
expect_ok "incremental baseline" sched_collect --gate inc-a --gate inc-b

# One changed gate input executes only its dependent check.
printf 'changed\n' >>"${sched}/src/inc-a/x.txt"
sched_commit "fix: change inc-a input"
: >"${sched}/evidence/state/inc-a.log"
: >"${sched}/evidence/state/inc-b.log"
expect_ok "changed gate input executes only the affected check" sched_collect --gate inc-a --gate inc-b
grep -q "run" "${sched}/evidence/state/inc-a.log" || { echo "test-validation-evidence: FAIL (inc-a did not run)" >&2; exit 1; }
if [[ -s "${sched}/evidence/state/inc-b.log" ]]; then
  echo "test-validation-evidence: FAIL (inc-b re-ran for an unrelated input change)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS affected-only scheduling"

# A documentation-only change does not invalidate product proof.
printf 'more docs\n' >>"${sched}/docs/note.md"
sched_commit "fix: docs-only change"
: >"${sched}/evidence/state/inc-a.log"
: >"${sched}/evidence/state/inc-b.log"
expect_output "docs-only change keeps product proof" "executed=0" sched_collect --gate inc-a --gate inc-b
if [[ -s "${sched}/evidence/state/inc-a.log" || -s "${sched}/evidence/state/inc-b.log" ]]; then
  echo "test-validation-evidence: FAIL (docs-only change executed a product gate)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS docs-only change does not invalidate product proof"

# An unknown file falls back to broad execution instead of silently reusing.
printf 'unknown\n' >"${sched}/unknown.bin"
sched_commit "fix: add an unknown input"
: >"${sched}/evidence/state/inc-a.log"
: >"${sched}/evidence/state/inc-b.log"
expect_ok "unknown input falls back to broad execution" sched_collect --gate inc-a --gate inc-b
grep -q "run" "${sched}/evidence/state/inc-a.log" || { echo "test-validation-evidence: FAIL (unknown input did not force inc-a)" >&2; exit 1; }
grep -q "run" "${sched}/evidence/state/inc-b.log" || { echo "test-validation-evidence: FAIL (unknown input did not force inc-b)" >&2; exit 1; }
rm -f "${sched}/unknown.bin"
sched_commit "fix: remove the unknown input"
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS unknown input fails safely"

# Worker bound: four CPU jobs with maxWorkers=2 never exceed two at once and do
# overlap at least once.
expect_ok "worker bound run" sched_collect --gate m1 --gate m2 --gate m3 --gate m4
python3 - "${sched}/evidence/state/workers.json" <<'PYBOUND'
import json
import sys

data = json.load(open(sys.argv[1], encoding="utf-8"))
if data["max"] > 2:
    raise SystemExit(f"worker bound exceeded: {data['max']}")
if data["max"] < 2:
    raise SystemExit(f"jobs did not overlap: {data['max']}")
PYBOUND
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS bounded parallel workers"

# Resource serialization: two writers on one resource never overlap.
expect_ok "same resource serializes" sched_collect --gate x1 --gate x2
test ! -e "${sched}/evidence/state/x.lock" || { echo "test-validation-evidence: FAIL (resource lock leaked)" >&2; exit 1; }
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS resource serialization"

# Dependency ordering: the child only passes when the parent's marker exists.
expect_ok "dependencies respected" sched_collect --gate dep-parent --gate dep-child
grep -q "run" "${sched}/evidence/state/dep-child.log" || { echo "test-validation-evidence: FAIL (dependent did not run)" >&2; exit 1; }
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS dependency ordering"

# Composition, not a shared command cache, is the one dedup mechanism. Two gates
# that declare the production shape (composedFrom + a leaf that consumes the
# verified record) execute the shared work once and record their attribution.
rm -f "${sched}/evidence/pkg/default.json" "${sched}/evidence/uses-a/default.json" "${sched}/evidence/uses-b/default.json"
: >"${sched}/evidence/state/pkg.log"
: >"${sched}/evidence/state/uses-a.log"
: >"${sched}/evidence/state/uses-b.log"
expect_ok "declared composition executes shared work once" sched_collect --gate pkg --gate uses-a --gate uses-b
pkg_lines="$(wc -l <"${sched}/evidence/state/pkg.log" | tr -d ' ')"
if [[ "${pkg_lines}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (shared work ran ${pkg_lines} times)" >&2
  exit 1
fi
for leaf in uses-a uses-b; do
  if ! grep -Fxq "composed" "${sched}/evidence/state/${leaf}.log"; then
    echo "test-validation-evidence: FAIL (${leaf} did not compose the shared record)" >&2
    exit 1
  fi
done
python3 - "${sched}/evidence/uses-a/default.json" <<'PYCOMPOSED'
import json
import sys

record = json.load(open(sys.argv[1], encoding="utf-8"))
consumed = {item["gate"] for item in record.get("consumed", [])}
if consumed != {"pkg"}:
    raise SystemExit(f"coverage attribution is wrong: {sorted(consumed)}")
PYCOMPOSED
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS composition deduplicates shared work"

# Forced execution refuses composition: a forced run really performs the shared
# work instead of inheriting the record.
: >"${sched}/evidence/state/uses-a.log"
(
  cd "${sched}"
  "${python_bin}" scripts/evidence/validation_evidence.py run --gate uses-a --forced
) >"${tmp}/forced-exec.log" 2>&1 || {
  echo "test-validation-evidence: FAIL (forced execution failed)" >&2
  cat "${tmp}/forced-exec.log" >&2
  exit 1
}
if ! grep -Fxq "ran" "${sched}/evidence/state/uses-a.log"; then
  echo "test-validation-evidence: FAIL (forced execution composed a record)" >&2
  cat "${tmp}/forced-exec.log" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS forced execution refuses composition"

# A prerequisite failure blocks its dependent instead of executing it through a
# fallback, keeps the independent completed record, and returns a truthful
# non-zero aggregate. A later explicit run retries only the failed work.
rm -f "${sched}/evidence/block-parent/default.json" "${sched}/evidence/block-child/default.json" "${sched}/evidence/block-independent/default.json"
rm -f "${sched}/evidence/state/block-child.log" "${sched}/evidence/state/block-independent.log"
block_status=0
sched_collect --gate block-parent --gate block-child --gate block-independent >"${tmp}/block.log" 2>&1 || block_status=$?
if [[ "${block_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (a blocked collection returned success)" >&2
  cat "${tmp}/block.log" >&2
  exit 1
fi
grep -Fq "gate=block-child action=blocked" "${tmp}/block.log" || {
  echo "test-validation-evidence: FAIL (dependent was not reported blocked)" >&2
  cat "${tmp}/block.log" >&2
  exit 1
}
if [[ -e "${sched}/evidence/state/block-child.log" ]]; then
  echo "test-validation-evidence: FAIL (blocked dependent executed its command)" >&2
  exit 1
fi
if [[ ! -f "${sched}/evidence/block-independent/default.json" ]]; then
  echo "test-validation-evidence: FAIL (independent completed record was not preserved)" >&2
  exit 1
fi
grep -Fq '"verdict": "FAIL"' "${sched}/evidence/block-parent/default.json" || {
  echo "test-validation-evidence: FAIL (failed prerequisite record was not retained)" >&2
  exit 1
}
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS dependent blocked after prerequisite failure"

# Retry: replacing the failing prerequisite command and running again executes
# the retried prerequisite and the previously-blocked dependent exactly once.
python3 - "${sched}/scripts/evidence/validation-gates.json" <<'PYRETRY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
registry = json.loads(path.read_text(encoding="utf-8"))
registry["gates"]["block-parent"]["commands"] = [
    {"id": "block-parent", "argv": ["python3", "bin/job.py", "mark", "evidence/state/block-parent.log"]}
]
path.write_text(json.dumps(registry, indent=2), encoding="utf-8")
PYRETRY
sched_commit "fix: make the blocked prerequisite pass"
: >"${sched}/evidence/state/block-child.log"
expect_ok "retry executes only failed and blocked work" sched_collect --gate block-parent --gate block-child
block_child_lines="$(wc -l <"${sched}/evidence/state/block-child.log" | tr -d ' ')"
if [[ "${block_child_lines}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (retried dependent ran ${block_child_lines} times)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS retry runs only failed work"

# Failure propagates non-zero and is retained honestly.
fail_status=0
sched_collect --gate fail >"${tmp}/fail.log" 2>&1 || fail_status=$?
if [[ "${fail_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (failing gate returned success)" >&2
  cat "${tmp}/fail.log" >&2
  exit 1
fi
grep -Fq '"verdict": "FAIL"' "${sched}/evidence/fail/default.json" || { echo "test-validation-evidence: FAIL (failed record not retained)" >&2; exit 1; }
fail_verify_status=0
sched_verify fail >"${tmp}/fail-verify.log" 2>&1 || fail_verify_status=$?
if [[ "${fail_verify_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (verify accepted a failed record)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS failure propagation"

# Interruption: the completed record survives, the incomplete gate has no
# record, the owned child is gone, and restart runs only the incomplete gate.
rm -f "${sched}/evidence/a-fast/default.json" "${sched}/evidence/b-slow/default.json" "${sched}/evidence/state/slow.pid"
(
  cd "${sched}"
  exec bash scripts/evidence/collect.sh --gate a-fast --gate b-slow --jobs 1
) >"${tmp}/interrupt.log" 2>&1 &
collector_pid=$!
for _ in $(seq 1 100); do
  if [[ -f "${sched}/evidence/a-fast/default.json" && -f "${sched}/evidence/state/slow.pid" ]]; then
    break
  fi
  sleep 0.1
done
kill -TERM "${collector_pid}" 2>/dev/null || true
interrupt_status=0
wait "${collector_pid}" 2>/dev/null || interrupt_status=$?
if [[ "${interrupt_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (interrupted collector returned success)" >&2
  cat "${tmp}/interrupt.log" >&2
  exit 1
fi
[[ -f "${sched}/evidence/a-fast/default.json" ]] || { echo "test-validation-evidence: FAIL (completed record lost on interrupt)" >&2; exit 1; }
[[ ! -f "${sched}/evidence/b-slow/default.json" ]] || { echo "test-validation-evidence: FAIL (incomplete gate published a record)" >&2; exit 1; }
slow_pid="$(cat "${sched}/evidence/state/slow.pid" 2>/dev/null || true)"
if [[ -n "${slow_pid}" ]] && kill -0 "${slow_pid}" 2>/dev/null; then
  echo "test-validation-evidence: FAIL (owned child survived cancellation)" >&2
  kill -KILL "${slow_pid}" 2>/dev/null || true
  exit 1
fi
expect_ok "restart resumes only incomplete work" sched_collect --gate a-fast --gate b-slow
[[ -f "${sched}/evidence/b-slow/default.json" ]] || { echo "test-validation-evidence: FAIL (restart did not complete the gate)" >&2; exit 1; }
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS interruption resume and child cleanup"

# Rubric composition: product gates run once, the rubric consumes their
# verified records, and the record carries explicit coverage attribution.
rm -f "${sched}/evidence/prod-a/default.json" "${sched}/evidence/prod-b/default.json" "${sched}/evidence/rubric/default.json"
: >"${sched}/evidence/state/prod-a.log"
: >"${sched}/evidence/state/prod-b.log"
expect_ok "rubric composes product records" sched_collect --gate prod-a --gate prod-b --gate rubric
a_lines="$(wc -l <"${sched}/evidence/state/prod-a.log" | tr -d ' ')"
b_lines="$(wc -l <"${sched}/evidence/state/prod-b.log" | tr -d ' ')"
if [[ "${a_lines}" != "1" || "${b_lines}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (product commands were repeated: a=${a_lines} b=${b_lines})" >&2
  exit 1
fi
python3 - "${sched}/evidence/rubric/default.json" <<'PYCOVER'
import json
import sys

record = json.load(open(sys.argv[1], encoding="utf-8"))
consumed = {item["gate"] for item in record.get("consumed", [])}
if consumed != {"prod-a", "prod-b"}:
    raise SystemExit(f"coverage attribution is wrong: {sorted(consumed)}")
PYCOVER
expect_ok "rubric record verifies with its consumed records" sched_verify rubric
cp "${sched}/evidence/prod-b/default.json" "${tmp}/prod-b.good"
rm -f "${sched}/evidence/prod-b/default.json"
expect_fail "rubric verification rejects a deleted consumed record" sched_verify rubric
cp "${tmp}/prod-b.good" "${sched}/evidence/prod-b/default.json"
expect_ok "rubric verification recovers the consumed record" sched_verify rubric
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS rubric coverage composition"

# A single-gate collection over a composed record must resolve the consumed
# gates from the registry, not from the selection. Looking them up in the
# selection raised an uncaught KeyError (THE-3790), so the whole run crashed with a
# traceback instead of verifying or reporting a stale record.
python3 - "${sched}/evidence/rubric/default.json" <<'PYCOMPOSED'
import json
import sys

record = json.load(open(sys.argv[1], encoding="utf-8"))
consumed = sorted(item["gate"] for item in record.get("consumed", []))
if consumed != ["prod-a", "prod-b"]:
    raise SystemExit(f"precondition: the prior record must be composed, got {consumed}")
PYCOMPOSED
single_status=0
sched_collect --gate rubric >"${tmp}/single-gate.log" 2>&1 || single_status=$?
if grep -Fq "Traceback" "${tmp}/single-gate.log"; then
  echo "test-validation-evidence: FAIL (a single-gate collection over a composed record crashed)" >&2
  cat "${tmp}/single-gate.log" >&2
  exit 1
fi
if [[ "${single_status}" -ne 0 ]]; then
  echo "test-validation-evidence: FAIL (a single-gate collection over a composed record did not complete)" >&2
  cat "${tmp}/single-gate.log" >&2
  exit 1
fi
if ! grep -Fq "action=verified" "${tmp}/single-gate.log"; then
  echo "test-validation-evidence: FAIL (an unchanged composed record was not verified by the single-gate collection)" >&2
  cat "${tmp}/single-gate.log" >&2
  exit 1
fi

# The same collection over a composed record whose consumed inputs moved must not
# trust the recorded coverage: it reports inputs changed, re-execute, and runs the
# gate instead of publishing the stale record as verified.
mkdir -p "${sched}/src/prod-a"
printf 'changed\n' >"${sched}/src/prod-a/extra.txt"
sched_commit "fix: move a composed gate's inputs"
# The plan says why, actionably, instead of crashing: the recorded coverage names
# a consumed gate whose inputs moved, so this collection must re-execute.
stale_status=0
sched_collect --gate rubric --dry-run >"${tmp}/single-gate-stale.log" 2>&1 || stale_status=$?
if grep -Fq "Traceback" "${tmp}/single-gate-stale.log"; then
  echo "test-validation-evidence: FAIL (a stale composed record crashed the collection)" >&2
  cat "${tmp}/single-gate-stale.log" >&2
  exit 1
fi
if [[ "${stale_status}" -ne 0 ]]; then
  echo "test-validation-evidence: FAIL (the stale composed plan did not complete)" >&2
  cat "${tmp}/single-gate-stale.log" >&2
  exit 1
fi
if ! grep -Fq "inputs changed, re-execute" "${tmp}/single-gate-stale.log"; then
  echo "test-validation-evidence: FAIL (a stale composed record was not reported as inputs changed, re-execute)" >&2
  cat "${tmp}/single-gate-stale.log" >&2
  exit 1
fi
if ! grep -Fq "would-execute=1" "${tmp}/single-gate-stale.log"; then
  echo "test-validation-evidence: FAIL (a stale composed record was planned as verified)" >&2
  cat "${tmp}/single-gate-stale.log" >&2
  exit 1
fi

# A real collection of that stale composed record fails closed rather than
# publishing an unverifiable record: the composed command cannot reuse a moved
# dependency, so the gate is FAIL and nothing claims otherwise.
stale_run_status=0
sched_collect --gate rubric >"${tmp}/single-gate-stale-run.log" 2>&1 || stale_run_status=$?
if [[ "${stale_run_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (a stale composed record was published as verified)" >&2
  cat "${tmp}/single-gate-stale-run.log" >&2
  exit 1
fi
grep -Fq '"verdict": "FAIL"' "${sched}/evidence/rubric/default.json" || {
  echo "test-validation-evidence: FAIL (the stale composed run did not retain an honest FAIL record)" >&2
  exit 1
}
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS single-gate collection resolves composed coverage"

# Composition cannot fabricate a pass: a missing product record makes the
# composed rubric command fail.
rm -f "${sched}/evidence/prod-a/default.json" "${sched}/evidence/rubric/default.json"
rubric_status=0
sched_collect --gate rubric --force >"${tmp}/rubric-fail.log" 2>&1 || rubric_status=$?
if [[ "${rubric_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (rubric passed without a product record)" >&2
  cat "${tmp}/rubric-fail.log" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS rubric rejects missing composed proof"

# Records are valid JSON, no temporary writer files remain, and the summary is
# deterministic across unchanged runs.
python3 - "${sched}/evidence" <<'PYJSON'
import json
import sys
from pathlib import Path

root = Path(sys.argv[1])
records = sorted(root.glob("*/*.json"))
if not records:
    raise SystemExit("no records written")
for path in records:
    json.loads(path.read_text(encoding="utf-8"))
leftover = list(root.glob(".evidence.*.tmp"))
if leftover:
    raise SystemExit(f"temporary record files remain: {leftover}")
PYJSON
first_summary="$(sched_collect --gate inc-a --gate inc-b 2>&1 | grep '^validation-evidence: gate=' || true)"
second_summary="$(sched_collect --gate inc-a --gate inc-b 2>&1 | grep '^validation-evidence: gate=' || true)"
if [[ "${first_summary}" != "${second_summary}" ]]; then
  echo "test-validation-evidence: FAIL (summary is not deterministic)" >&2
  printf '%s\n%s\n' "${first_summary}" "${second_summary}" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS atomic records and deterministic summary"

# The CI entry point composes a declared packaging record, and a forced local
# run still refuses composition.
expect_ok "packaging baseline" sched_collect --gate pack
expect_output "CI entry point composes a declared packaging record" "composed from pack" \
  bash -c 'cd "$1" && bash scripts/evidence/verify-gate.sh --gate compose --profile default' _ "${sched}"
forced_status=0
(cd "${sched}" && "${python_bin}" scripts/evidence/validation_evidence.py run --gate compose --forced) >"${tmp}/forced.log" 2>&1 || forced_status=$?
if [[ "${forced_status}" -eq 0 ]]; then
  echo "test-validation-evidence: FAIL (a forced run of a failing gate returned success)" >&2
  cat "${tmp}/forced.log" >&2
  exit 1
fi
if ! "${python_bin}" - "${sched}/evidence/compose/default.json" <<'PYFORCED'
import json
import sys

record = json.load(open(sys.argv[1], encoding="utf-8"))
assert record["verdict"] == "FAIL", record["verdict"]
assert record["consumed"] == [], record["consumed"]
PYFORCED
then
  echo "test-validation-evidence: FAIL (a forced run claimed composed proof)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS CI composition and force boundary"

# Legacy records without a scope binding are historical, not reusable.
cp "${sched}/evidence/inc-a/default.json" "${tmp}/inc-a.good"
python3 - "${sched}/evidence/inc-a/default.json" <<'PYLEGACY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
record = json.loads(path.read_text(encoding="utf-8"))
record.pop("scope", None)
path.write_text(json.dumps(record), encoding="utf-8")
PYLEGACY
expect_fail "legacy record without scope is not reusable" sched_verify inc-a
cp "${tmp}/inc-a.good" "${sched}/evidence/inc-a/default.json"
expect_ok "rescoped record verifies again" sched_verify inc-a

# The actual CLI wrapper uses the scheduler/reuse default and can show the
# schedule without executing.
expect_output "collect wrapper exposes the incremental dry-run" "dry-run" \
  bash -c 'cd "$1" && bash scripts/evidence/collect.sh --all --profile default --dry-run' _ "${sched}"

# ---------------------------------------------------------------------------
# Proof profiles. A record is bound to one tracked profile; the collector probes
# the live versions and refuses a profile the host does not satisfy; the
# verifier compares the record with the tracked profile, never with its own
# runner.
# ---------------------------------------------------------------------------

# A portable claim is disclosed with its producing platform, and verification on
# a different host still applies it: the record names the real environment.
expect_ok "collect a portable profile" sched_collect --gate ev-floor --profile floor-sim
portable_record="${sched}/evidence/ev-floor/floor-sim.json"
python3 - "${portable_record}" <<'PYPORTABLE'
import json
import sys

record = json.load(open(sys.argv[1], encoding="utf-8"))
if record["profile"] != "floor-sim":
    raise SystemExit(f"record profile is {record['profile']!r}")
environment = record["environment"]
if not environment.get("go") or not environment.get("node") or not environment.get("platform"):
    raise SystemExit(f"record does not disclose the real environment: {environment}")
PYPORTABLE
expect_output "verification is not the runner's own environment" "profile=floor-sim mode=evidence-verified" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-floor --profile floor-sim' _ "${sched}"
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS profile record binds the real environment"

# A profile that is not declared fails closed, and a declared profile a gate does
# not support fails closed. Neither can be used as a wildcard.
expect_fail "verify rejects an undeclared profile" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-floor --profile wildcard' _ "${sched}"
expect_fail "verify rejects a profile the gate does not support" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-default --profile wrong-node' _ "${sched}"
# A floor the live host cannot satisfy cannot be collected: no Node 24 host may
# mint a lower-floor receipt.
expect_fail "collect refuses a floor the live host does not satisfy" sched_collect --gate ev-wrong --profile wrong-node
if [[ -e "${sched}/evidence/ev-wrong/wrong-node.json" ]]; then
  echo "test-validation-evidence: FAIL (unsatisfiable profile published a record)" >&2
  exit 1
fi
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS unsupported profiles fail closed"

# A forged environment field never verifies against the trackless profile: the
# record must still match the tracked declaration.
cp "${portable_record}" "${tmp}/portable.good"
python3 - "${portable_record}" <<'PYFORGE'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
record = json.loads(path.read_text(encoding="utf-8"))
record["environment"]["node"] = "v19.0.0"
path.write_text(json.dumps(record), encoding="utf-8")
PYFORGE
expect_fail "verify rejects a forged environment field" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-floor --profile floor-sim' _ "${sched}"
cp "${tmp}/portable.good" "${portable_record}"
expect_ok "verify recovers the honest record" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-floor --profile floor-sim' _ "${sched}"

# ---------------------------------------------------------------------------
# Event cycle. Every release-train leg verifies the same per-profile record for
# unchanged inputs; no leg re-executes an already-proven profile. The counters
# are the concrete expensive-invocation counts.
# ---------------------------------------------------------------------------

rm -f "${sched}/evidence/ev-default/default.json" "${sched}/evidence/ev-floor/floor-sim.json"
: >"${sched}/evidence/state/ev-default.log"
: >"${sched}/evidence/state/ev-floor.log"
expect_ok "cycle baseline collects each profile once" \
  sched_collect --gate ev-default --profile default
expect_ok "cycle baseline collects the floor profile once" \
  sched_collect --gate ev-floor --profile floor-sim
default_baseline="$(wc -l <"${sched}/evidence/state/ev-default.log" | tr -d ' ')"
floor_baseline="$(wc -l <"${sched}/evidence/state/ev-floor.log" | tr -d ' ')"
if [[ "${default_baseline}" != "1" || "${floor_baseline}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (baseline executions default=${default_baseline} floor=${floor_baseline})" >&2
  exit 1
fi

cat >"${tmp}/own-pr-event.json" <<'JSON'
{"pull_request": {"base": {"ref": "staging"}, "head": {"ref": "feature", "repo": {"full_name": "theory-cloud/AppTheory"}}}}
JSON
cycle_rows=""
cycle_failures=0
for leg in pr-staging push-staging pr-staging-premain push-premain release-pr-premain release-merge-premain pr-premain-main push-main release-pr-main release-merge-main backmerge-main-staging; do
  case "${leg}" in
    push-*|release-merge-*) leg_event="push" ;;
    *) leg_event="pull_request" ;;
  esac
  for pair in "ev-default:default" "ev-floor:floor-sim"; do
    gate="${pair%%:*}"
    profile="${pair##*:}"
    leg_output="$(
      cd "${sched}" &&
        GITHUB_REPOSITORY=theory-cloud/AppTheory \
          GITHUB_EVENT_NAME="${leg_event}" \
          GITHUB_EVENT_PATH="${tmp}/own-pr-event.json" \
          bash scripts/evidence/verify-gate.sh --gate "${gate}" --profile "${profile}" 2>&1
    )" || {
      echo "test-validation-evidence: FAIL (leg ${leg} ${gate}/${profile} did not verify)" >&2
      echo "${leg_output}" >&2
      cycle_failures=$((cycle_failures + 1))
      continue
    }
    if [[ "${leg_output}" != *"evidence-verified"* ]]; then
      echo "test-validation-evidence: FAIL (leg ${leg} ${gate}/${profile} did not report evidence-verified)" >&2
      echo "${leg_output}" >&2
      cycle_failures=$((cycle_failures + 1))
    fi
    cycle_rows+="${leg} ${gate}/${profile} 0"$'\n'
  done
done
default_total="$(wc -l <"${sched}/evidence/state/ev-default.log" | tr -d ' ')"
floor_total="$(wc -l <"${sched}/evidence/state/ev-floor.log" | tr -d ' ')"
if [[ "${cycle_failures}" -ne 0 || "${default_total}" != "1" || "${floor_total}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (cycle repeated executions default=${default_total} floor=${floor_total} for 22 verified leg/profile pairs)" >&2
  exit 1
fi
printf '%s' "${cycle_rows}" >"${tmp}/cycle-table.txt"
{
  echo "test-validation-evidence: cycle table (leg, profile, repeated expensive invocations)"
  while IFS= read -r row; do
    [[ -n "${row}" ]] || continue
    printf '  %s\n' "${row}"
  done <"${tmp}/cycle-table.txt"
  printf '  TOTAL ev-default/default 0 repeats (%s baseline execution)\n' "${default_total}"
  printf '  TOTAL ev-floor/floor-sim 0 repeats (%s baseline execution)\n' "${floor_total}"
} >&2
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS whole event cycle reuses each proven profile (executions default=${default_total} floor=${floor_total})"

# A real source change invalidates only the profile it affects; a different
# profile's proof stays reusable.
printf 'runtime change\n' >>"${sched}/src/ev/keep.txt"
sched_commit "fix: change the ev-default input"
: >"${sched}/evidence/state/ev-default.log"
expect_ok "changed input executes only the affected profile" sched_collect --gate ev-default --profile default
affected="$(wc -l <"${sched}/evidence/state/ev-default.log" | tr -d ' ')"
if [[ "${affected}" != "1" ]]; then
  echo "test-validation-evidence: FAIL (affected profile ran ${affected} times)" >&2
  exit 1
fi
expect_ok "the other profile's proof is unaffected" \
  bash -c 'cd "$1" && python3 scripts/evidence/validation_evidence.py verify --gate ev-floor --profile floor-sim' _ "${sched}"
pass_count=$((pass_count + 1))
echo "test-validation-evidence: PASS input change invalidates only its profile"

echo "test-validation-evidence: PASS (${pass_count} checks)"
