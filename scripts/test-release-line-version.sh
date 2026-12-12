#!/usr/bin/env bash
# Purpose: prove the release line declaration computes a 7.x candidate for a
# prerelease line whose history contains released breaking markers, and that a
# candidate never needs a hand-added `Release-As:` trailer.
#
# This is the regression that cost the 7.5.0-rc.1, 7.6.0 and 7.7.0 cuts a manual
# pin each: pinned release-please walks the conventional commits since the
# recorded release, finds a `!` marker, and computes a major
# (`fix(premain): release 8.0.0-rc`, PR #1364, from the range
# `v7.5.0..premain`). scripts/compute-release-line-version.sh replaces that pin
# with the `--release-as` the stable lane already uses, computed from the line
# contract in .github/release-lane.json.
#
# Offline only: the fixture is a local git repository built here, and nothing
# runs release-please or talks to GitHub. The fixture's commit subjects are the
# real released history that triggered the pin, and no commit carries a
# `Release-As:` trailer -- the test fails if one ever does, because the point is
# that the trailer is no longer required.

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

failures=0
fail() {
  echo "release-line-version: FAIL ($1)" >&2
  failures=$((failures + 1))
}

scratch="$(mktemp -d "${TMPDIR:-/tmp}/apptheory-release-line.XXXXXX")"
cleanup() {
  rm -rf -- "${scratch}"
}
trap cleanup EXIT

fixture="${scratch}/fixture"
mkdir -p "${fixture}/.github" "${fixture}/scripts"

# The script under test and the committed declaration it reads are the tracked
# ones; the fixture supplies only release state and history. `line_source` is a
# single seam: a review copy can point it at an earlier revision to show every
# control below failing first against the script that shipped then.
line_source="scripts/compute-release-line-version.sh"
install_line_script() {
  mkdir -p "$1/scripts"
  cp "${line_source}" "$1/scripts/compute-release-line-version.sh"
}

install_line_script "${fixture}"
cp .github/release-lane.json "${fixture}/.github/release-lane.json"

write_configs() {
  cat >"${fixture}/release-please-config.premain.json" <<'JSON'
{
  "release-type": "go",
  "include-v-in-tag": true,
  "prerelease": true,
  "prerelease-type": "rc",
  "versioning": "prerelease",
  "packages": {
    ".": {}
  }
}
JSON
  cat >"${fixture}/release-please-config.json" <<'JSON'
{
  "release-type": "go",
  "include-v-in-tag": true,
  "packages": {
    ".": {}
  }
}
JSON
}

write_manifests() {
  local stable="$1"
  local premain="$2"
  printf '{\n  ".": "%s"\n}\n' "${stable}" >"${fixture}/.release-please-manifest.json"
  printf '{\n  ".": "%s"\n}\n' "${premain}" >"${fixture}/.release-please-manifest.premain.json"
}

write_configs
write_manifests 7.6.0 7.6.0

git -C "${fixture}" init --quiet --initial-branch=premain
git -C "${fixture}" config user.email "apptheory-release-line@example.invalid"
git -C "${fixture}" config user.name "AppTheory Release Line Self Test"

commit() {
  git -C "${fixture}" commit --quiet --allow-empty -m "$1"
  git -C "${fixture}" rev-parse HEAD
}

computed_version() {
  # Prints the computed version for a channel, or the exit code marker on failure.
  local channel="$1"
  shift
  "${fixture}/scripts/compute-release-line-version.sh" --channel "${channel}" "$@" 2>"${scratch}/stderr.txt"
}

expect_version() {
  local label="$1"
  local channel="$2"
  local expected="$3"
  shift 3

  local actual
  if ! actual="$(computed_version "${channel}" "$@")"; then
    fail "${label}: expected ${expected}, but the computation failed: $(cat "${scratch}/stderr.txt")"
    return 0
  fi

  if [[ "${actual}" != "${expected}" ]]; then
    fail "${label}: expected ${expected}, got ${actual} ($(cat "${scratch}/stderr.txt"))"
    return 0
  fi
  echo "release-line-version: PASS (${label}: ${channel} -> ${actual})"
}

expect_blocked() {
  local label="$1"
  local expected_message="$2"
  local channel="$3"

  local status=0
  computed_version "${channel}" >/dev/null || status=$?
  if [[ "${status}" -ne 2 ]]; then
    fail "${label}: expected exit 2 (BLOCKED), got ${status}"
    return 0
  fi
  if ! grep -Fq "${expected_message}" "${scratch}/stderr.txt"; then
    fail "${label}: expected the diagnostic to name '${expected_message}', got: $(cat "${scratch}/stderr.txt")"
    return 0
  fi
  echo "release-line-version: PASS (${label}: blocked with a named reason)"
}

# --- The released history that needed the manual pin -------------------------
commit "fix(runtime): prove the invocation baseline" >/dev/null
commit "fix(main): release 7.6.0" >/dev/null
git -C "${fixture}" tag v7.6.0
# Both markers below shipped inside 7.6.0/7.7.0 and are permanent history.
commit "feat(deps)!: move TableTheory to v7.0.0" >/dev/null
commit "fix(cdk)!: query the emitted EMF schema in the observability alarms" >/dev/null
commit "feat(runtime): serve refresh reuse instead of revoking the family" >/dev/null
commit "fix(premain): release 7.7.0-rc" >/dev/null
git -C "${fixture}" tag v7.7.0-rc
commit "fix(main): release 7.7.0" >/dev/null
git -C "${fixture}" tag v7.7.0
write_manifests 7.7.0 7.7.0

# A released `!` commit sits below the recorded release; the next promotion only
# carries a fix, so the candidate is the next patch on 7.x.
commit "fix(runtime): record refusals through the SecureApp facade" >/dev/null
expect_version "released breaking markers below the release stay out of the range" premain 7.7.1-rc

# A new feature moves the minor, not the major.
commit "feat(cdk): add the jobs construct surface" >/dev/null
expect_version "a new feature moves the minor line" premain 7.8.0-rc

# A NEW breaking marker is capped: the version stays on 7.x with no Release-As.
commit "fix(cdk)!: change the alarm default for owned constructs" >/dev/null
expect_version "an unreleased breaking marker is capped at a minor" premain 7.8.0-rc

# The declaration is the only thing that can move the major.
max_bump_saved="${scratch}/release-lane.json"
cp "${fixture}/.github/release-lane.json" "${max_bump_saved}"
python3 - "${fixture}/.github/release-lane.json" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    document = json.load(handle)
document["releaseLines"]["premain"]["maxBump"] = "major"
with open(path, "w", encoding="utf-8") as handle:
    json.dump(document, handle, indent=2)
    handle.write("\n")
PY
expect_version "a declared major is the only path off the line" premain 8.0.0-rc
cp "${max_bump_saved}" "${fixture}/.github/release-lane.json"
expect_version "restoring the declared minor cap returns the line" premain 7.8.0-rc

# Mid-cycle: the line is already declared by the first RC, so only the counter
# advances (7.5.0-rc.1/.2/.3 in real history).
write_manifests 7.7.0 7.8.0-rc
git -C "${fixture}" tag v7.8.0-rc
commit "fix(runtime): follow up the jobs construct" >/dev/null
expect_version "the cycle keeps its declared line and advances the counter" premain 7.8.0-rc.1
write_manifests 7.7.0 7.8.0-rc.1
git -C "${fixture}" tag v7.8.0-rc.1
commit "feat(runtime): add a follow-up feature" >/dev/null
expect_version "a mid-cycle feature does not re-declare the line" premain 7.8.0-rc.2

# The stable lane promotes the prerelease RC baseline before any commit bump.
write_manifests 7.7.0 7.8.0-rc.2
expect_version "the stable lane promotes the RC baseline" main 7.8.0

# A stable release generated from a range that carries an unreleased breaking
# marker is capped the same way; it cannot compute its own major either.
write_manifests 7.7.0 7.7.0
expect_version "the stable lane caps an unreleased breaking marker" main 7.8.0
expect_version "the stable lane keeps the patch line for fixes" main 7.7.1 \
  --range "refs/tags/v7.7.0~1..refs/tags/v7.7.0"

# Fail closed: no recorded tag means the lane must not guess a boundary.
write_manifests 7.7.0 9.9.9
expect_blocked "a missing release tag fails closed" "no v9.9.9 tag records" premain
write_manifests 7.7.0 7.7.0

# Fail closed: an undeclared channel or an unsupported cap is a misconfiguration.
expect_blocked "an undeclared channel fails closed" "is not declared under releaseLines" nightly

python3 - "${fixture}/.github/release-lane.json" <<'PY'
import json
import sys

path = sys.argv[1]
with open(path, encoding="utf-8") as handle:
    document = json.load(handle)
document["releaseLines"]["premain"]["maxBump"] = "sometimes"
with open(path, "w", encoding="utf-8") as handle:
    json.dump(document, handle, indent=2)
    handle.write("\n")
PY
expect_blocked "an unsupported declared cap fails closed" "is not one of" premain
cp "${max_bump_saved}" "${fixture}/.github/release-lane.json"

# --- THE-3780 row 51: an override is only cut for a release-driving range -----
# release-please ships feat/fix/perf. A range whose only conventional commit is
# `docs:` builds no release pull request, so an override computed from it forces
# a version the range never asked for.
# A freshly tagged cycle boundary, so the range above it holds only what this
# scenario commits.
git -C "${fixture}" tag v7.9.0-rc
write_manifests 7.9.0 7.9.0-rc
commit "docs(readme): tidy the quickstart" >/dev/null
expect_blocked "a range with no release-driving commit is not overridden" "no release-driving commit" premain
echo "release-line-version: PASS (an override is not emitted for a docs-only range)"

# The ordinary success path: the same cycle with one release-driving commit in
# the range still advances the counter.
commit "fix(runtime): keep the reuse window measured from the response" >/dev/null
expect_version "a range with a release-driving commit still advances the RC counter" premain 7.9.0-rc.1

# The premise of the whole test: no commit in the modelled release history needed
# a Release-As trailer, and none may creep in.
if git -C "${fixture}" log --format=%B | grep -Fq "Release-As"; then
  fail "the modelled release history must not require a Release-As trailer"
else
  echo "release-line-version: PASS (the modelled history carries no Release-As trailer)"
fi

expect_blocked_in() {
  local label="$1"
  local script="$2"
  local channel="$3"
  local expected_message="$4"

  local status=0
  "${script}" --channel "${channel}" >/dev/null 2>"${scratch}/stderr.txt" || status=$?
  if [[ "${status}" -ne 2 ]]; then
    fail "${label}: expected exit 2 (BLOCKED), got ${status}"
    return 0
  fi
  if ! grep -Fq "${expected_message}" "${scratch}/stderr.txt"; then
    fail "${label}: expected the diagnostic to name '${expected_message}', got: $(cat "${scratch}/stderr.txt")"
    return 0
  fi
  echo "release-line-version: PASS (${label}: blocked with a named reason)"
}

expect_version_naming() {
  local label="$1"
  local script="$2"
  local channel="$3"
  local expected="$4"
  shift 4

  local actual
  if ! actual="$("${script}" --channel "${channel}" 2>"${scratch}/stderr.txt")"; then
    fail "${label}: expected ${expected}, but the computation failed: $(cat "${scratch}/stderr.txt")"
    return 0
  fi
  if [[ "${actual}" != "${expected}" ]]; then
    fail "${label}: expected ${expected}, got ${actual} ($(cat "${scratch}/stderr.txt"))"
    return 0
  fi

  local needle
  for needle in "$@"; do
    if ! grep -Fq "${needle}" "${scratch}/stderr.txt"; then
      fail "${label}: expected the diagnostic to name '${needle}', got: $(cat "${scratch}/stderr.txt")"
      return 0
    fi
  done
  echo "release-line-version: PASS (${label}: ${channel} -> ${actual}, naming $*)"
}

# --- An untagged prerelease manifest (a publish that failed before its tag) ----
# Run 48895436217 advanced .release-please-manifest.premain.json to 7.8.0-rc and
# failed preflight before creating refs/tags/v7.8.0-rc, so PR #1398's merge
# landed one RC version the lane could not see a tag for. These controls pin the
# recovery: the boundary is read from first-parent history and anchored on the
# last published tag, and nothing about that reading may guess.
make_release_fixture() {
  local dir="$1"
  local branch="$2"

  mkdir -p "${dir}/.github"
  install_line_script "${dir}"
  cp .github/release-lane.json "${dir}/.github/release-lane.json"
  cp "${fixture}/release-please-config.premain.json" "${dir}/release-please-config.premain.json"
  cp "${fixture}/release-please-config.json" "${dir}/release-please-config.json"
  git -C "${dir}" init --quiet --initial-branch="${branch}"
  git -C "${dir}" config user.email "apptheory-release-line@example.invalid"
  git -C "${dir}" config user.name "AppTheory Release Line Self Test"
}

fixture_manifests() {
  local dir="$1"
  local stable="$2"
  local premain="$3"

  printf '{\n  ".": "%s"\n}\n' "${stable}" >"${dir}/.release-please-manifest.json"
  printf '{\n  ".": "%s"\n}\n' "${premain}" >"${dir}/.release-please-manifest.premain.json"
}

fixture_commit() {
  local dir="$1"
  local subject="$2"

  git -C "${dir}" add -A
  git -C "${dir}" commit --quiet --allow-empty -m "${subject}"
  git -C "${dir}" rev-parse HEAD
}

untagged="${scratch}/untagged"
make_release_fixture "${untagged}" premain
untagged_script="${untagged}/scripts/compute-release-line-version.sh"

fixture_manifests "${untagged}" 7.7.0 7.7.0
fixture_commit "${untagged}" "fix(premain): release 7.7.0" >/dev/null
git -C "${untagged}" tag v7.7.0

# The generated RC pull request records 7.8.0-rc and carries its own artifact
# sync inside the pull request, exactly as PR #1398 did; the publish then failed
# before the tag existed, so no v7.8.0-rc tag is created here either.
git -C "${untagged}" switch --quiet -c release-please--branches--premain
fixture_manifests "${untagged}" 7.7.0 7.8.0-rc
fixture_commit "${untagged}" "fix(premain): release 7.8.0-rc" >/dev/null
printf '7.8.0-rc # x-release-please-version\n' >"${untagged}/VERSION"
fixture_commit "${untagged}" "fix(release): sync generated release artifacts" >/dev/null
git -C "${untagged}" switch --quiet premain
git -C "${untagged}" merge --quiet --no-ff "release-please--branches--premain" \
  -m "Merge pull request #1398 from theory-cloud/release-please--branches--premain"
rc_merge="$(git -C "${untagged}" rev-parse HEAD)"

expect_blocked_in "the RC merge's own artifact sync does not bump the line" \
  "${untagged_script}" premain "no release-driving commit"

fixture_commit "${untagged}" "docs(release): record the failed prerelease publish" >/dev/null
expect_blocked_in "a docs-only range after the RC merge does not bump the line" \
  "${untagged_script}" premain "no release-driving commit"

fixture_commit "${untagged}" "fix(runtime): ship the prerelease verifier fix" >/dev/null
expect_version_naming "an untagged RC anchors on the last published tag" \
  "${untagged_script}" premain 7.8.0-rc.1 "${rc_merge}" "v7.7.0"

# The recovery is premain-only: main never computes from an untagged boundary.
fixture_manifests "${untagged}" 9.9.9-rc 7.8.0-rc
expect_blocked_in "the untagged recovery is premain-only" \
  "${untagged_script}" main "no v9.9.9-rc tag records"
fixture_manifests "${untagged}" 7.7.0 7.8.0-rc

# A second failed publication: the chain now holds two untagged RC versions and
# still anchors on the same published tag.
fixture_manifests "${untagged}" 7.7.0 7.8.0-rc.1
second_rc="$(fixture_commit "${untagged}" "fix(premain): release 7.8.0-rc.1")"
fixture_commit "${untagged}" "fix(runtime): follow up the second failed publication" >/dev/null
expect_version_naming "a second failed RC anchors on the same published tag" \
  "${untagged_script}" premain 7.8.0-rc.2 "${second_rc}" "v7.7.0"

# A hand-edited manifest that no commit records has no boundary to anchor.
fixture_manifests "${untagged}" 7.7.0 9.9.9-rc
expect_blocked_in "an uncommitted RC manifest fails closed" \
  "${untagged_script}" premain "no v9.9.9-rc tag records"
fixture_manifests "${untagged}" 7.7.0 7.8.0-rc.1

# A committed RC manifest whose history never reaches a published tag.
noanchor="${scratch}/noanchor"
make_release_fixture "${noanchor}" premain
noanchor_script="${noanchor}/scripts/compute-release-line-version.sh"
fixture_manifests "${noanchor}" 7.7.0 7.7.0
fixture_commit "${noanchor}" "fix(premain): release 7.7.0" >/dev/null
fixture_manifests "${noanchor}" 7.7.0 7.8.0-rc
fixture_commit "${noanchor}" "fix(premain): release 7.8.0-rc" >/dev/null
fixture_commit "${noanchor}" "fix(runtime): follow up an unanchored publication" >/dev/null
expect_blocked_in "an unanchored RC history fails closed" \
  "${noanchor_script}" premain "no v7.8.0-rc tag records"

# A committed RC manifest that moves back below its published tag.
backwards="${scratch}/backwards"
make_release_fixture "${backwards}" premain
backwards_script="${backwards}/scripts/compute-release-line-version.sh"
fixture_manifests "${backwards}" 7.7.0 7.7.0
fixture_commit "${backwards}" "fix(premain): release 7.7.0" >/dev/null
git -C "${backwards}" tag v7.7.0
fixture_manifests "${backwards}" 7.7.0 7.6.0-rc
fixture_commit "${backwards}" "fix(premain): release 7.6.0-rc" >/dev/null
fixture_commit "${backwards}" "fix(runtime): follow up a backwards publication" >/dev/null
expect_blocked_in "a manifest below its published tag fails closed" \
  "${backwards_script}" premain "no v7.6.0-rc tag records"

# Fail closed: a missing non-prerelease tag is still refused on premain.
fixture_manifests "${untagged}" 7.7.0 9.9.9
expect_blocked_in "a missing non-prerelease tag stays refused on premain" \
  "${untagged_script}" premain "no v9.9.9 tag records"

if [[ "${failures}" -ne 0 ]]; then
  echo "release-line-version: FAIL (${failures} scenario(s))" >&2
  exit 1
fi

echo "release-line-version: PASS (release line declaration holds on a recorded history with released breaking markers)"
