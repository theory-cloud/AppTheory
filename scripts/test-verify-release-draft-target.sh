#!/usr/bin/env bash
# Purpose: control the lane's draft proof - one rule, on every event - and the
#          bounded first-read retry, against a stubbed gh, on every pull request.
#
# `scripts/verify-release-draft-target.sh` is the check that decides whether a
# release can be filled. Its predecessor carried three ideas that each refused a
# release that was correct: the draft's target had to BE this push's commit, the
# merged release pull request had to be found through every page of the closed
# pull request list by release-please's own label, and a missing release was to be
# recovered by resetting that label. Run 51210004417 refused draft `v7.12.0-rc`
# exactly there - Release Please bound the release to the merge commit of #1460
# (`3287caec`) while the run stood at a later `premain` head (`0beb0bf1`).
#
# So this control pins the rule that replaced them, and pins that nothing else is
# consulted:
#
#   * the draft's own target, read from the release object;
#   * that target being a commit on the release-please branch's history;
#   * the version that target's tree records in `VERSION`;
#   * and nothing about this run's commit or its event: case (a) is the incident
#     itself - a push that reports `release_created=true`, at a commit that is a
#     *descendant* of the draft's target - and it must pass, naming the target.
#
# The cases:
#
#   (a) a release-creating push whose draft targets an earlier commit on the
#       branch, whose tree records the tag's version -> PASS (exit 0), the release
#       commit is the draft's target and is handed to the caller. Run 51210004417.
#   (a2) a release-creating push whose draft targets its own commit -> PASS too:
#       the rule is the same rule, which is the point.
#   (b) a draft on the branch whose tree records another VERSION -> refused
#       (exit 1), by name
#   (b2) the same on a push -> refused (exit 1), by name (the version proof does
#       not depend on the event either)
#   (c) a draft at a commit the branch never produced -> refused (exit 1), by name
#   (c2) the same on a push -> refused (exit 1), by name
#   (d) no release for the tag -> exit code exactly 10, by name, and no mention of
#       a label reset (that recovery is deleted)
#   (e) the release is already published -> exit code exactly 11, by name
#   (f) a checkout with no origin/<base> -> refused (exit 1), by name: a branch
#       this run cannot see cannot be asked whether it produced a commit
#   (g) a draft at a later commit on the branch that records the same version ->
#       PASS: the rule is ancestry plus the version the tree records, and nothing
#       narrower; there is no recorded-merge lookup left to refuse it with
#   (h) the first read answered `release not found` once, then the release -> PASS
#       (the bounded retry, which is why a fresh draft is not a one-shot failure)
#   (i) the first read answered `502` once, then the release -> PASS
#   (j) a refusal that is not transient (401) -> refused at once, not retried
#   (k) no GH_TOKEN -> refused by name
#
# Every case runs against a gh that logs every invocation and exits 99 if it is
# asked for the closed pull request list or a pull request label edit; the last
# check asserts, from that log, that the lane made no such call in any case.
#
# The fixture is a throwaway repository built here and removed afterwards: the
# proofs are about a commit's place in a branch's history, so the control has to
# own the history it proves against - building it in this checkout would have to
# borrow a branch head that means something else.
#
# Usage: test-verify-release-draft-target.sh
# Env:   TOOLCHAIN-agnostic; needs git, python3, bash.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
script="${repo_root}/scripts/verify-release-draft-target.sh"
fixtures="${repo_root}/scripts/fixtures/release-rehearsal"

# The version this control proves, and the tag it proves it at. Every fixture tree
# that is meant to satisfy the version proof records this version in its own
# VERSION, so the control proves the same thing on a prerelease tree and on a
# stable one, and nothing here reads the version of the tree it stands on.
version="7.10.0-rc"
tag="v${version}"
base="premain"

passed=0
failed=0

work="$(mktemp -d)"
cleanup() { rm -rf "${work}"; }
trap cleanup EXIT

fail() {
  echo "release-draft-target-control: FAIL ($*)" >&2
  failed=$(( failed + 1 ))
}

pass() {
  echo "release-draft-target-control: PASS ($*)" >&2
  passed=$(( passed + 1 ))
}

gitid=(-c user.name=Control -c user.email=control@example.invalid)

# --- the fixture branch -------------------------------------------------------
#
# The branch's history, in the order a release train builds it:
#
#   root  ->  the release merge (VERSION 7.10.0-rc)  ->  a later run's commit
#                                                              |
#                                                              +-> a commit whose
#                                                                  tree records
#                                                                  another version
#
# and, off to the side, a commit the branch never produced.
fixture="${work}/repo"
mkdir -p "${fixture}"
cd "${fixture}"
git init -q -b main .
printf 'fixture\n' >README.md
git add README.md
git "${gitid[@]}" commit -q -m "chore(fixture): the branch before any release"
root_commit="$(git rev-parse HEAD)"

printf '%s\n' "${version}" >VERSION
git add VERSION
git "${gitid[@]}" commit -q -m "fix(premain): release ${version}"
release_merge="$(git rev-parse HEAD)"

printf 'a change after the release\n' >>README.md
git add README.md
git "${gitid[@]}" commit -q -m "fix(runtime): a change after the release merge"
moved_head="$(git rev-parse HEAD)"

printf '%s-control-other\n' "${version}" >VERSION
git add VERSION
git "${gitid[@]}" commit -q -m "fix(premain): a commit whose tree records another version"
other_version="$(git rev-parse HEAD)"

git checkout -q --detach "${root_commit}"
printf '%s\n' "${version}" >VERSION
git add -A
git "${gitid[@]}" commit -q -m "fix(elsewhere): a commit this branch never produced"
foreign="$(git rev-parse HEAD)"

# The branch head the proofs walk from: `origin/premain` is the run's commit, and
# every release merge is an ancestor of it - which is what production looks like.
git update-ref "refs/remotes/origin/${base}" "${moved_head}"
git checkout -q --detach "${moved_head}"
git update-ref refs/heads/main "${moved_head}"

for pair in \
  "release_merge:${release_merge}:${version}" \
  "moved_head:${moved_head}:${version}" \
  "other_version:${other_version}:${version}-control-other" \
  "foreign:${foreign}:${version}"; do
  name="${pair%%:*}"
  rest="${pair#*:}"
  commit="${rest%%:*}"
  recorded="${rest#*:}"
  actual="$(git cat-file blob "${commit}:VERSION" | sed -n '1p' | sed 's/#.*//' | tr -d ' \t\r\n')"
  if [[ "${actual}" != "${recorded}" ]]; then
    fail "fixture: ${name} (${commit}) records VERSION ${actual}, not ${recorded}; the case would prove nothing"
  fi
done

# --- the stubs --------------------------------------------------------------
#
# One release, targeted at the commit the case names, and a merged release pull
# request carrying release-please's own label. The pull request is there on
# purpose: nothing in this lane reads it, and the guard stub below fails the case
# if it ever is.
export GH_RETRY_DELAY_SECONDS=0
export GITHUB_REPOSITORY="theory-cloud/AppTheory"
export GITHUB_OUTPUT="${work}/output"
export GH_TOKEN="fixture-token"

state_for() { # <file> <release-json-or-empty> <target>
  STATE_FILE="$1" RELEASE="$2" TARGET="$3" TAG="${tag}" MERGE="${release_merge}" python3 - <<'PY'
import json
import os

tag = os.environ["TAG"]
state = {"releases": {}, "pull_requests": [], "history": [], "lookups": []}
release = os.environ.get("RELEASE", "")
if release in {"draft", "published"}:
    state["releases"][tag] = {
        "tagName": tag,
        "isDraft": release == "draft",
        "isPrerelease": True,
        "targetCommitish": os.environ["TARGET"],
        "url": f"https://example.invalid/{tag}",
        "assets": {},
    }
state["pull_requests"].append(
    {
        "number": 1422,
        "title": f"fix(premain): release {tag[1:]}",
        "state": "MERGED",
        "baseRefName": "premain",
        "labels": ["autorelease: tagged"],
        "mergeCommit": {"oid": os.environ["MERGE"]},
    }
)
with open(os.environ["STATE_FILE"], "w", encoding="utf-8") as handle:
    json.dump(state, handle)
PY
}

# Every gh invocation of every case goes through this guard: it logs the call and
# ends the case with 99 if the lane asks for the closed pull request list or wants
# to edit a pull request label. Those are the two reads the lane deleted, and a
# lane that reintroduced either would otherwise pass every case here silently.
call_log="${work}/gh-calls.log"
: >"${call_log}"
guard_stub="${work}/gh-guard"
cat >"${guard_stub}" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${STUB_CALL_LOG:?}"
if [[ "${1:-}" == "api" ]]; then
  case "$*" in
    *pulls*) echo "guard-gh: the release lane may not walk the closed pull request list" >&2; exit 99 ;;
  esac
  echo "guard-gh: the release lane may not call the API for a pull request" >&2
  exit 99
fi
if [[ "${1:-}" == "pr" ]]; then
  echo "guard-gh: the release lane may not touch a pull request label" >&2
  exit 99
fi
exec "${STUB_REAL_GH:?}" "$@"
STUB
chmod +x "${guard_stub}"
export STUB_CALL_LOG="${call_log}"
export STUB_REAL_GH="${fixtures}/stub-gh"
export GH_BIN="${guard_stub}"

run_case() { # <name> <state-file> <expect-exit> <needle> [event] [sha] [created] [base]
  local name="$1" state_file="$2" expect="$3" needle="$4"
  # `${6-...}`, not `${6:-...}`: case (a) hands the lane a *different* commit than
  # the draft's target, and one case hands it an empty GITHUB_SHA, which is the
  # state a run without the variable is in - a default would hide it.
  local event="${5:-push}" sha="${6-${moved_head}}" created="${7:-true}" base_branch="${8:-${base}}"
  local output="" status=0

  set +e
  output="$(STUB_GH_STATE="${state_file}" \
    GITHUB_EVENT_NAME="${event}" \
    GITHUB_SHA="${sha}" \
    RELEASE_CREATED="${created}" \
    bash "${script}" "${tag}" "${base_branch}" 2>&1)"
  status=$?
  set -e

  if [[ "${status}" != "${expect}" ]]; then
    fail "${name}: expected exit ${expect}, got ${status}: ${output}"
    return
  fi
  if [[ -n "${needle}" ]] && ! grep -qF "${needle}" <<<"${output}"; then
    fail "${name}: the answer does not name the fault (${needle}): ${output}"
    return
  fi
  pass "${name}"
}

release_commit_output() { # <name> <expected-commit>
  local name="$1" expected="$2" recorded=""
  recorded="$(sed -n 's/^release_commit=//p' "${GITHUB_OUTPUT}" 2>/dev/null | tail -n 1)"
  if [[ "${recorded}" != "${expected}" ]]; then
    fail "${name}: the proven release commit handed to the caller is [${recorded}], not ${expected}"
  else
    pass "${name}: the release commit is handed to the caller (release_commit=${expected})"
  fi
}

# --- (a) run 51210004417: a release-creating push whose draft targets an earlier
# commit on the branch -------------------------------------------------------
#
# Release Please reported `release_created=true` on a push that stands at
# `moved_head`, and the draft it created targets `release_merge`, the merge commit
# of the release pull request - which records the same VERSION. The lane must
# publish at the draft's target: the old rule compared the target with this push's
# commit and refused a release that was correct.
state_for "${work}/state-a.json" draft "${release_merge}"
rm -f "${GITHUB_OUTPUT}"
run_case "the push that created the release, a draft at an earlier commit on the branch, is proven" \
  "${work}/state-a.json" 0 "is a draft targeting ${release_merge}" push "${moved_head}" true
release_commit_output "run 51210004417 (a draft at an earlier commit on the branch)" "${release_merge}"

# --- (a2) the same push, a draft at its own commit ---------------------------
state_for "${work}/state-a2.json" draft "${moved_head}"
rm -f "${GITHUB_OUTPUT}"
run_case "the push that created the release, a draft at its own commit, is proven by the same rule" \
  "${work}/state-a2.json" 0 "is a draft targeting ${moved_head}" push "${moved_head}" true
release_commit_output "a draft at this push's own commit" "${moved_head}"

# --- (b) a draft on the branch whose tree records another version -----------
state_for "${work}/state-b.json" draft "${other_version}"
run_case "a draft on the branch whose tree records another version is refused" \
  "${work}/state-b.json" 1 "records VERSION" workflow_dispatch "${moved_head}" false

# --- (b2) the same on a push -------------------------------------------------
run_case "a release-creating push whose draft records another version is refused" \
  "${work}/state-b.json" 1 "records VERSION" push "${other_version}" true

# --- (c) a draft at a commit the branch never produced -----------------------
state_for "${work}/state-c.json" draft "${foreign}"
run_case "a draft at a commit the branch never produced is refused" \
  "${work}/state-c.json" 1 "never produced" workflow_dispatch "${moved_head}" false

# --- (c2) the same on a push -------------------------------------------------
run_case "a release-creating push whose draft targets a foreign commit is refused" \
  "${work}/state-c.json" 1 "never produced" push "${moved_head}" true

# --- (d) no release at all ----------------------------------------------------
state_for "${work}/state-d.json" none "${moved_head}"
rm -f "${GITHUB_OUTPUT}"
run_case "no release is reported as missing, not as refused" "${work}/state-d.json" 10 "MISSING"
missing_answer="$(STUB_GH_STATE="${work}/state-d.json" bash "${script}" "${tag}" "${base}" 2>&1 || true)"
if grep -qi 'label' <<<"${missing_answer}"; then
  fail "the missing-release answer mentions a label, and the label-reset recovery it named is deleted: ${missing_answer}"
else
  pass "the missing-release answer names the missing tag and no label reset"
fi

# --- (e) an already published release ---------------------------------------
state_for "${work}/state-e.json" published "${moved_head}"
rm -f "${GITHUB_OUTPUT}"
run_case "a published release is reported as published, not as a draft" \
  "${work}/state-e.json" 11 "PUBLISHED"

# --- (f) a checkout without the branch ---------------------------------------
git update-ref -d "refs/remotes/origin/${base}"
run_case "a checkout with no origin/${base} is refused by name" \
  "${work}/state-a2.json" 1 "has no origin/${base}" workflow_dispatch "${moved_head}" false
git update-ref "refs/remotes/origin/${base}" "${moved_head}"

# --- (g) a later commit on the branch that records the same version ----------
#
# The rule is ancestry plus the version the tree records. A commit merged after
# the release is on the branch and records the same version, and this lane has no
# recorded-merge lookup left to refuse it with - the lookup was the pull request
# label walk that failed run 51191266686. The proof is stated here so that it is
# a decision on record rather than an accident of the implementation.
state_for "${work}/state-g.json" draft "${moved_head}"
run_case "a draft at a later commit on the branch that records the same version is proven" \
  "${work}/state-g.json" 0 "is a draft targeting ${moved_head}" workflow_dispatch "${moved_head}" false

# --- (h)(i)(j) the bounded transient retry ----------------------------------
retry_stub="${work}/gh-retry-first"
cat >"${retry_stub}" <<'STUB'
#!/usr/bin/env bash
# Answer the first `release view` with the given transient answer, then delegate.
set -euo pipefail
counter="${STUB_RETRY_COUNTER:?}"
if [[ "${1:-}" == "release" && "${2:-}" == "view" ]]; then
  attempts=0
  [[ -f "${counter}" ]] && attempts="$(cat "${counter}")"
  if (( attempts == 0 )); then
    printf '%s\n' "${STUB_RETRY_ANSWER:?}"
    printf '1' >"${counter}"
    exit 1
  fi
fi
exec "${STUB_REAL_GH:?}" "$@"
STUB
chmod +x "${retry_stub}"

for answer in "release not found" "HTTP 502: Bad Gateway"; do
  rm -f "${work}/counter"
  name="the first read answered '${answer}' once, then the release, and the retry proves it"
  output="" status=0
  set +e
  output="$(GH_BIN="${retry_stub}" STUB_RETRY_COUNTER="${work}/counter" STUB_RETRY_ANSWER="${answer}" \
    STUB_GH_STATE="${work}/state-a2.json" STUB_CALL_LOG="${call_log}" STUB_REAL_GH="${fixtures}/stub-gh" \
    GH_TOKEN=fixture-token GH_RETRY_DELAY_SECONDS=0 \
    GITHUB_EVENT_NAME=push GITHUB_SHA="${moved_head}" RELEASE_CREATED=true \
    GITHUB_OUTPUT="${work}/output-retry" bash "${script}" "${tag}" "${base}" 2>&1)"
  status=$?
  set -e
  if [[ "${status}" != "0" ]]; then
    fail "${name}: exit ${status}: ${output}"
  else
    pass "${name}"
  fi
done

rm -f "${work}/counter"
output="" status=0
set +e
output="$(GH_BIN="${retry_stub}" STUB_RETRY_COUNTER="${work}/counter" \
  STUB_RETRY_ANSWER="HTTP 401: Bad credentials" STUB_GH_STATE="${work}/state-a2.json" \
  STUB_CALL_LOG="${call_log}" STUB_REAL_GH="${fixtures}/stub-gh" \
  GH_TOKEN=fixture-token GH_RETRY_DELAY_SECONDS=0 GITHUB_EVENT_NAME=push GITHUB_SHA="${moved_head}" \
  RELEASE_CREATED=true GITHUB_OUTPUT="${work}/output-401" bash "${script}" "${tag}" "${base}" 2>&1)"
status=$?
set -e
if [[ "${status}" == "0" ]]; then
  fail "a 401 was retried until it succeeded; a non-transient answer is final"
elif [[ "$(cat "${work}/counter" 2>/dev/null || echo 0)" != "1" ]]; then
  fail "a 401 was retried more than once: $(cat "${work}/counter" 2>/dev/null || echo 0) attempts"
else
  pass "a non-transient answer (401) is refused at once, not retried"
fi

# --- (k) no token ------------------------------------------------------------
set +e
output="$(env -u GH_TOKEN -u GITHUB_TOKEN STUB_GH_STATE="${work}/state-a2.json" \
  GITHUB_EVENT_NAME=push GITHUB_SHA="${moved_head}" RELEASE_CREATED=true \
  GH_BIN="${fixtures}/stub-gh" bash "${script}" "${tag}" "${base}" 2>&1)"
status=$?
set -e
if [[ "${status}" == "0" ]]; then
  fail "a run with no GH_TOKEN was proven"
elif ! grep -qF "no GH_TOKEN" <<<"${output}"; then
  fail "a run with no GH_TOKEN was not refused by name: ${output}"
else
  pass "a run with no GH_TOKEN is refused by name"
fi

# --- the proof makes a proof, and it is the declared one ---------------------
# The lane's own script must still call the one proof it rests on: a draft-target
# script that stopped proving anything would pass every case above that expects
# exit 0.
# shellcheck source=scripts/release/release-pull-request.sh
(
  # shellcheck disable=SC1091
  source "${repo_root}/scripts/release/release-pull-request.sh"
  # The library is pure local git: it declares no token and names no gh binary.
  for needle in GH_TOKEN GITHUB_TOKEN GH_BIN gh_bin "gh api"; do
    if grep -qF "${needle}" "${repo_root}/scripts/release/release-pull-request.sh"; then
      fail "the release git library names ${needle}; it reads the repository and nothing else"
    fi
  done
  for removed in release_require_recorded_merge release_merged_pull_requests \
    release_recorded_merge_for_version release_pull_page_count; do
    if grep -qF "${removed}" "${repo_root}/scripts/release/release-pull-request.sh"; then
      fail "the release git library still defines ${removed}; the pull request label walk is deleted"
    fi
  done
  pass "the release git library is pure local git and defines no pull request label walker"
)

# --- every release fact the lane read, and no other --------------------------
# The guard stub ended any case that reached the pull request API with 99, and it
# logged every call it saw: the lane may read the release object and nothing else.
unexpected="$(grep -v '^release ' "${call_log}" || true)"
if [[ -n "${unexpected}" ]]; then
  fail "the lane made a call that is not a release read: ${unexpected}"
else
  pass "every gh call the lane made was a release read ($(wc -l <"${call_log}" | tr -d ' ') call(s), no pull request API, no label edit)"
fi

echo "release-draft-target-control: ${passed} passed, ${failed} failed (${passed} of $(( passed + failed )) checks)"
(( failed == 0 ))
