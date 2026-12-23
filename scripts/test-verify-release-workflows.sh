#!/usr/bin/env bash
# Purpose: control the release lane's invariants, against mutants of the lanes
#          and of the lane's own proof library, on every pull request.
#
# `scripts/verify-release-workflows.sh` refuses a lane step that names a release
# from `VERSION` outside the publish gate, and it refuses the return of the
# internal state reconstruction this lane deleted: a walk of the closed pull
# request list by release-please's own label, a pull request label reset, a draft
# proof that branches on the event that triggered the run. An assertion is only
# worth having if it refuses the defect it was written for, so this control runs
# the same verifier - not a copy of its logic - against trees that carry:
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
#   5. the lane's proof library without the branch-ancestry fact: `release_require_
#      version_on_branch` would accept a commit the release-please branch never
#      produced, so a tag could land on a foreign tree.
#   6. the same library without the version binding: a commit on the branch whose
#      tree records another `VERSION` would be published.
#   7. the draft proof with release-please's label walker called back into it -
#      the walk that failed run 51191266686 with E2BIG and run 51210004417 with a
#      refused draft.
#   8. the draft proof with its one proof call removed: nothing would be proved at
#      all, and the lane would publish at whatever the release names.
#   9. a lane that edits a pull request label again (`gh pr edit ... --add-label`),
#      which is the recovery step the operator deleted.
#  10. the published-tag verifier walking the closed pull request list again.
#
# How the mutants are built: the verifier reads a tree, so the control gives it
# one - a directory whose every entry is a symlink to this checkout except
# `.github/workflows` (real files, one of them mutated) and, for the mutants of
# the proof library, `scripts` (a real mirror of the directory, one file mutated).
# No tracked file is written; nothing outside the temporary directory is touched.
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
plant() { # <farm> <workflow-name> <source>
  local root="$1" name="$2" source="$3"
  rm -f "${root}/.github/workflows/${name}"
  cp "${source}" "${root}/.github/workflows/${name}"
}

# A real mirror of `scripts/` in a farm: directories are directories, files are
# symlinks. A symlinked directory would be one node to the verifier's own walk of
# `scripts/`, and a mutant inside it would be invisible.
mirror_scripts() { # <farm>
  local root="$1"
  rm -f "${root}/scripts"
  MIRROR_FROM="${repo_root}/scripts" MIRROR_TO="${root}/scripts" python3 - <<'PY'
import os
import pathlib

source = pathlib.Path(os.environ["MIRROR_FROM"])
target = pathlib.Path(os.environ["MIRROR_TO"])
for path in sorted(source.rglob("*")):
    relative = path.relative_to(source)
    destination = target / relative
    if path.is_dir():
        destination.mkdir(parents=True, exist_ok=True)
        continue
    destination.parent.mkdir(parents=True, exist_ok=True)
    if not destination.exists():
        destination.symlink_to(path)
PY
}

# Replaces one script in a mirrored farm with a mutated copy of itself.
plant_script() { # <farm> <scripts-relative path> <source>
  local root="$1" relative="$2" source="$3"
  rm -f "${root}/scripts/${relative}"
  cp "${source}" "${root}/scripts/${relative}"
}

# Writes a copy of a file with one exact substitution, asserting the anchor is
# still there: a mutant whose anchor moved would silently be a copy of the real
# file, and the case would prove nothing.
mutate() { # <source> <output> <needle> <replacement>
  SRC="$1" OUT="$2" NEEDLE="$3" REPLACEMENT="$4" python3 - <<'PY'
import os
import pathlib

source = pathlib.Path(os.environ["SRC"]).read_text(encoding="utf-8")
needle = os.environ["NEEDLE"]
if needle not in source:
    raise SystemExit(f"release-workflows-control: the mutant's anchor is gone: {needle!r}")
pathlib.Path(os.environ["OUT"]).write_text(
    source.replace(needle, os.environ["REPLACEMENT"], 1), encoding="utf-8"
)
PY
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
mutant() { # <workflow> <output>
  WORKFLOW="${repo_root}/.github/workflows/$1" OUTPUT="$2" python3 - <<'PY'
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
  mutant "${workflow}" "${work}/mutant-${workflow}"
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

# --- 5. the proof library without the branch-ancestry fact --------------------
ancestry="${work}/no-ancestry"
farm "${ancestry}"
mirror_scripts "${ancestry}"
mutate "${repo_root}/scripts/release/release-pull-request.sh" "${work}/no-ancestry.sh" \
  '  if ! git merge-base --is-ancestor "${commit}" "${branch_head}" 2>/dev/null; then' \
  '  if false; then'
plant_script "${ancestry}" "release/release-pull-request.sh" "${work}/no-ancestry.sh"
expect "${ancestry}" fail "on its release-please branch's history" \
  "the proof library with the branch-ancestry check disabled"

# --- 6. the same library without the version binding ------------------------
versioning="${work}/no-version"
farm "${versioning}"
mirror_scripts "${versioning}"
mutate "${repo_root}/scripts/release/release-pull-request.sh" "${work}/no-version.sh" \
  '  if [[ "${recorded}" != "${version}" ]]; then' \
  '  if false; then'
plant_script "${versioning}" "release/release-pull-request.sh" "${work}/no-version.sh"
expect "${versioning}" fail "must record in VERSION the version the tag names" \
  "the proof library with the VERSION binding disabled"

# --- 7. the label walker called back into the draft proof --------------------
walker="${work}/label-walker"
farm "${walker}"
mirror_scripts "${walker}"
mutate "${repo_root}/scripts/verify-release-draft-target.sh" "${work}/walker-draft-target.sh" \
  'proof="$(release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1' \
  'proof="$(release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1
release_require_recorded_merge release-draft-target "${tag}" "${base}" "${release_commit}" >/dev/null || exit 1'
plant_script "${walker}" "verify-release-draft-target.sh" "${work}/walker-draft-target.sh"
expect "${walker}" fail "release_require_recorded_merge" \
  "the draft proof calling the deleted pull request label walker"

# --- 8. the draft proof with no proof at all ---------------------------------
unproven="${work}/unproven"
farm "${unproven}"
mirror_scripts "${unproven}"
mutate "${repo_root}/scripts/verify-release-draft-target.sh" "${work}/unproven-draft-target.sh" \
  'proof="$(release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1' \
  'proof=""'
plant_script "${unproven}" "verify-release-draft-target.sh" "${work}/unproven-draft-target.sh"
expect "${unproven}" fail "the draft proof must prove the release's target is on the branch" \
  "the draft proof with its proof call removed"

# --- 9. a lane that edits a pull request label again -------------------------
labeler="${work}/label-edit"
farm "${labeler}"
mutate "${repo_root}/.github/workflows/release.yml" "${work}/label-edit-release.yml" \
  '      - name: Verify branch version sync' \
  '      - name: Reset the merged release pull request
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
        run: gh pr edit 1417 --remove-label "autorelease: tagged" --add-label "autorelease: pending"

      - name: Verify branch version sync'
plant "${labeler}" "release.yml" "${work}/label-edit-release.yml"
expect "${labeler}" fail "gh pr edit" "release.yml editing a pull request label again"

# --- 10. the published-tag verifier walking the closed pull request list ------
listwalker="${work}/pulls-walk"
farm "${listwalker}"
mirror_scripts "${listwalker}"
mutate "${repo_root}/scripts/verify-published-release-tag.sh" "${work}/pulls-walk-tag.sh" \
  'resolved="$(release_target_commit "${target_commitish}")"' \
  'gh api "repos/${GITHUB_REPOSITORY}/pulls?state=closed&base=main&per_page=100&page=1" >/dev/null
resolved="$(release_target_commit "${target_commitish}")"'
plant_script "${listwalker}" "verify-published-release-tag.sh" "${work}/pulls-walk-tag.sh"
expect "${listwalker}" fail "pulls?state=closed" \
  "the published-tag verifier walking the closed pull request list again"

if [[ "${failed}" -ne 0 ]]; then
  echo "release-workflows-control: FAIL (${failed} case(s) of $(( passed + failed )))" >&2
  exit 1
fi

echo "release-workflows-control: PASS (${passed} case(s): the lanes pass, the base is refused, and every mutant of the fallback and of the deleted label machinery is refused by name)"
