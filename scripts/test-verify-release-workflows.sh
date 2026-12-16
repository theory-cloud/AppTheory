#!/usr/bin/env bash
# Purpose: control the release lane's naming invariant, against mutants of the
#          lanes themselves, on every pull request.
#
# `scripts/verify-release-workflows.sh` now refuses a lane step that names a
# release from `VERSION` outside the publish gate. The assertion is only worth
# having if it refuses the defect it was written for, so this control runs the
# same verifier - not a copy of its logic - against trees that carry:
#
#   1. the lanes as they are (`PASS`). A mutant harness that fails on the real
#      tree would prove nothing about the mutants.
#   2. the incident at the base: `release.yml` and `prerelease.yml` as of
#      `0eeaf51bbdeb156e5401977f5cef12f3be7e11c8`, whose `Name the release and
#      the action` step fell back to `v$(./scripts/read-version.sh)`. That is the
#      state run 49639519102 failed in, refused here by name on the stable lane
#      and on the prerelease lane.
#   3. the fallback reintroduced into today's `release.yml` / `prerelease.yml`
#      (`tag="v$(./scripts/read-version.sh)"` in place of the manifest's
#      version), one mutant per lane.
#   4. the same read in a *different* step of the same job: the assertion is
#      about the gate a step sits under, not about one step's name, so a lane
#      that grows a second place to name a release from `VERSION` is refused
#      too.
#
# How the mutants are built: the verifier reads a tree, so the control gives it
# one - a directory whose every entry is a symlink to this checkout except
# `.github/workflows`, which holds real files, one of them mutated. No tracked
# file is written; nothing outside the temporary directory is touched.
#
# Usage: test-verify-release-workflows.sh
# Env:   needs bash, git, python3. No gh, no network.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
verifier="${repo_root}/scripts/verify-release-workflows.sh"
# The base this control re-runs the incident at: the commit the fix is based on.
base_commit="0eeaf51bbdeb156e5401977f5cef12f3be7e11c8"

passed=0
failed=0

work="$(mktemp -d)"
cleanup() { rm -rf "${work}"; }
trap cleanup EXIT

fail() {
  echo "release-workflows-control: FAIL ($*)" >&2
  failed=$(( failed + 1 ))
}

pass() {
  echo "release-workflows-control: PASS ($*)"
  passed=$(( passed + 1 ))
}

# A tree the verifier can read: everything symlinked in, the workflows real.
farm() { # <dir>
  local root="$1" entry
  mkdir -p "${root}/.github/workflows"
  for entry in $(ls -A "${repo_root}"); do
    [[ "${entry}" == ".github" ]] && continue
    ln -s "${repo_root}/${entry}" "${root}/${entry}"
  done
  for entry in $(ls -A "${repo_root}/.github"); do
    [[ "${entry}" == "workflows" ]] && continue
    ln -s "${repo_root}/.github/${entry}" "${root}/.github/${entry}"
  done
  for entry in $(ls -A "${repo_root}/.github/workflows"); do
    ln -s "${repo_root}/.github/workflows/${entry}" "${root}/.github/workflows/${entry}"
  done
}

# Replaces one workflow in a farm with a real file, from a program's output.
plant() { # <farm> <workflow-name> <source: file|-|-> 
  local root="$1" name="$2" source="$3"
  rm -f "${root}/.github/workflows/${name}"
  cp "${source}" "${root}/.github/workflows/${name}"
}

# Runs the verifier against a farm and requires it to pass or refuse by name.
expect() { # <farm> <pass|fail> <needle> <what>
  local root="$1" want="$2" needle="$3" what="$4"
  local log="${root}/.verifier.log"
  local status=0
  RELEASE_WORKFLOWS_ROOT="${root}" RELEASE_WORKFLOWS_SKIP_SUBTESTS=1 \
    bash "${verifier}" >"${log}" 2>&1 || status=$?
  if [[ "${want}" == "pass" ]]; then
    if [[ "${status}" -ne 0 ]]; then
      fail "${what}: the verifier refused a lane that is correct (exit ${status}): $(tail -n 4 "${log}")"
      return 0
    fi
    pass "${what}: the verifier passes"
    return 0
  fi
  if [[ "${status}" -eq 0 ]]; then
    fail "${what}: the verifier passed a lane it must refuse"
    return 0
  fi
  if ! grep -Fq "${needle}" "${log}"; then
    fail "${what}: refused without naming the fault (${needle}): $(tail -n 4 "${log}")"
    return 0
  fi
  pass "${what}: refused by name"
  return 0
}

# --- 1. the lanes as they are -------------------------------------------------
plain="${work}/plain"
farm "${plain}"
expect "${plain}" pass "" "the lanes as committed"

# --- 2. the incident at the base ----------------------------------------------
base="${work}/base"
farm "${base}"
for workflow in release.yml prerelease.yml; do
  git -C "${repo_root}" show "${base_commit}:.github/workflows/${workflow}" >"${work}/base-${workflow}"
  plant "${base}" "${workflow}" "${work}/base-${workflow}"
done
expect "${base}" fail 'must take the tag from Release Please' \
  "the lanes at ${base_commit:0:9} (run 49639519102's fallback)"

# --- 3. the fallback reintroduced, one mutant per lane -------------------------
mutant() { # <farm> <workflow> <output>
  WORKFLOW="${repo_root}/.github/workflows/$2" OUTPUT="$3" python3 - <<'PY'
import os
import pathlib

source = pathlib.Path(os.environ["WORKFLOW"]).read_text(encoding="utf-8")
# The fallback exactly as run 49639519102 ran it: when Release Please named no
# release, the tag came from the tree's VERSION.
needle = '            tag="v${manifest_version}"\n'
assert needle in source, "the lane no longer names its tag from the manifest"
mutated = source.replace(needle, '            tag="v$(./scripts/read-version.sh)"\n', 1)
pathlib.Path(os.environ["OUTPUT"]).write_text(mutated, encoding="utf-8")
PY
}

for workflow in release.yml prerelease.yml; do
  lane="${work}/fallback-${workflow}"
  farm "${lane}"
  mutant "${lane}" "${workflow}" "${work}/mutant-${workflow}"
  plant "${lane}" "${workflow}" "${work}/mutant-${workflow}"
  expect "${lane}" fail "reads VERSION" "${workflow} with the VERSION fallback reintroduced"
done

# --- 4. the same read in another step of the same job -------------------------
other="${work}/another-step"
farm "${other}"
OTHER="${repo_root}/.github/workflows/release.yml" OUTPUT="${work}/another-step-release.yml" python3 - <<'PY'
import os
import pathlib

source = pathlib.Path(os.environ["OTHER"]).read_text(encoding="utf-8")
anchor = "      - name: Name the release and the action\n"
assert anchor in source, "the lane no longer names a release in the step this control mutates"
step = (
    "      - name: Report the version this run stands on\n"
    "        env:\n"
    "          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n"
    "        run: |\n"
    "          set -euo pipefail\n"
    '          echo "v$(./scripts/read-version.sh)"\n'
)
pathlib.Path(os.environ["OUTPUT"]).write_text(source.replace(anchor, step + anchor, 1), encoding="utf-8")
PY
plant "${other}" "release.yml" "${work}/another-step-release.yml"
expect "${other}" fail "outside the publish gate" "release.yml naming a release from VERSION in a second step"

if [[ "${failed}" -ne 0 ]]; then
  echo "release-workflows-control: FAIL (${failed} case(s) of $(( passed + failed )))" >&2
  exit 1
fi

echo "release-workflows-control: PASS (${passed} case(s): the lanes pass, the base is refused, and every mutant of the fallback is refused by name)"
