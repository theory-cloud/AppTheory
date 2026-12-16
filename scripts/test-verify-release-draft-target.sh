#!/usr/bin/env bash
# Purpose: control the lane's draft proofs and the bounded first-read retry,
#          against a stubbed gh, on every pull request.
#
# `scripts/verify-release-draft-target.sh` is the check that decides whether a
# release can be filled, and the check whose predecessor both stranded `v7.10.0-rc`
# and refused attempt 1 of run 49819372796. A control has to pin every half of the
# fact it rests on, or the next repair can widen it back:
#
#   * the push that created the release: the draft's target must BE this push's
#     commit. Case 2 is the one a reachability-only proof would pass - a draft
#     bound to an earlier commit on the same branch whose tree records the same
#     version - so it is the case that proves the push binding is equality and not
#     ancestry;
#   * every other state (a recovery dispatch, a leftover draft, a published
#     release): the draft's target must be **the merge commit of the merged
#     release pull request** - a commit on the release-please branch's history
#     that a merged pull request carrying release-please's label records, whose
#     tree records the tag's version. Cases 4, 5, 4b and 4c pin all four
#     directions, and 4b is the one a reachability-only proof would pass: a
#     post-release commit that records the same version but that no merged release
#     pull request produced, so a tag there would land on a tree the release never
#     versioned;
#   * the version the target's tree records must be the version the tag names, on
#     both paths (cases 6 and 7);
#   * and nothing here looks a pull request up by its title: case 1 asserts, from
#     the stub's own records, that the search index was never read, and every
#     merged pull request the fixture holds is found through the REST pulls list.
#
# The cases:
#
#   1. the push that created the release, a draft at the run's commit -> PASS, the
#      release commit is named for the caller, and no search lookup happened
#   2. the same push, a draft at an earlier commit on the branch that records the
#      same version -> refused by name (the push binding is equality)
#   3. the same push with no GITHUB_SHA -> refused by name (a run that does not
#      know its commit cannot prove the draft is its own)
#   4. a recovery dispatch, a draft at the recorded release merge -> PASS
#   4b. a recovery dispatch, a draft at a post-release commit on the branch that
#      records the same version but that no merged release pull request produced
#      -> refused by name (the recorded merge is the fact, not reachability)
#   4c. a recovery dispatch with two merged release pull requests recording one
#      version -> refused by name, naming both (a release belongs to one merge)
#   5. a recovery dispatch, a draft at a commit the branch never produced ->
#      refused by name
#   6. a recovery dispatch, a draft on the branch recording another VERSION ->
#      refused by name
#   7. the push that created the release, a draft at the run's commit recording
#      another VERSION -> refused by name (the version proof holds on both paths)
#   8. a checkout with no origin/<base> -> refused by name (a branch this run
#      cannot see cannot be searched)
#   9. no release at all -> exit 10, so the caller verifies a published release
#  10. a release already published -> exit 11, so the caller verifies it
#  11. the first read answered `release not found` once, then the release -> PASS
#      (the bounded retry, which is why a fresh draft is not a one-shot failure)
#  12. the first read answered `502` once, then the release -> PASS
#  13. a refusal that is not transient (401) -> refused at once, not retried
#  14. no GH_TOKEN -> refused by name (a publisher that cannot read state)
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
  echo "release-draft-target-control: PASS ($*)"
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

# --- the stub ---------------------------------------------------------------
export GH_BIN="${fixtures}/stub-gh"
export GH_RETRY_DELAY_SECONDS=0
export GITHUB_REPOSITORY="theory-cloud/AppTheory"
export GITHUB_OUTPUT="${work}/output"
export GH_TOKEN="fixture-token"

# The stub's state, per case: one release, targeted at the commit the case names,
# and the merged release pull request this release belongs to - a pull request
# carrying release-please's label whose merge commit is the recorded release merge.
# A draft is this release's only when it is bound to that merge, so every not-push
# case is proved against the pull request the REST pulls list answers. `MERGE`
# moves that merge; `EXTRA_MERGE` adds a second merged release pull request
# recording the same version, which is the ambiguity the proofs must refuse rather
# than resolve.
state_for() { # <file> <release-json-or-empty> <target>
  STATE_FILE="$1" RELEASE="$2" TARGET="$3" TAG="${tag}" MERGE="${release_merge}" \
    EXTRA_MERGE="${EXTRA_MERGE:-}" python3 - <<'PY'
import json
import os

tag = os.environ["TAG"]


def merged_pull(number, oid):
    return {
        "number": number,
        "title": f"fix(premain): release {tag[1:]}",
        "state": "MERGED",
        "baseRefName": "premain",
        "labels": ["autorelease: tagged"],
        "mergeCommit": {"oid": oid} if oid else None,
    }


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
extra = os.environ.get("EXTRA_MERGE", "")
if extra:
    state["pull_requests"].append(merged_pull(1415, extra))
state["pull_requests"].append(merged_pull(1422, os.environ["MERGE"]))
with open(os.environ["STATE_FILE"], "w", encoding="utf-8") as handle:
    json.dump(state, handle)
PY
}

# The search index is never read: the stub answers `gh pr list --label` with
# nothing and records the call, so this is asserted from the stub's own records.
assert_no_search_lookup() { # <name> <state-file>
  local name="$1" state_file="$2"
  if LOOKUPS_STATE="${state_file}" python3 - <<'PY'
import json
import os
import sys

state = json.load(open(os.environ["LOOKUPS_STATE"], encoding="utf-8"))
reads = [entry for entry in state.get("lookups", []) if entry.get("op") == "pr-list"]
if reads:
    sys.stderr.write(f"the lane read the pull request search index: {reads}\n")
    raise SystemExit(1)
PY
  then
    pass "${name}: the search index was never read"
  else
    fail "${name}: the lane consulted the pull request search index"
  fi
}

run_case() { # <name> <state-file> <expect-exit> <needle> [event] [sha] [created] [base]
  local name="$1" state_file="$2" expect="$3" needle="$4"
  # `${6-...}`, not `${6:-...}`: case 3 hands the lane an *empty* GITHUB_SHA, which
  # is the state a run without the variable is in, and a default would hide it.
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
    fail "${name}: the refusal does not name the fault (${needle}): ${output}"
    return
  fi
  pass "${name}"
}

# --- 1. the push that created the release ------------------------------------
state_for "${work}/state-push.json" draft "${moved_head}"
rm -f "${GITHUB_OUTPUT}"
run_case "the push that created the release, a draft at its own commit, is proven" \
  "${work}/state-push.json" 0 "is this push's commit" push "${moved_head}" true
if [[ "$(sed -n 's/^release_commit=//p' "${GITHUB_OUTPUT}" | tail -n 1)" != "${moved_head}" ]]; then
  fail "the proven release commit was not handed to the caller through GITHUB_OUTPUT"
else
  pass "the proven release commit is handed to the caller (release_commit=${moved_head})"
fi
assert_no_search_lookup "the push path" "${work}/state-push.json"

# --- 2. the push binding is equality, not ancestry ---------------------------
state_for "${work}/state-earlier.json" draft "${release_merge}"
run_case "a draft at an earlier commit on the branch is refused on the push that created the release" \
  "${work}/state-earlier.json" 1 "must be this push's own commit" push "${moved_head}" true

# --- 3. a run that does not know its commit ----------------------------------
run_case "a release-creating push with no GITHUB_SHA is refused by name" \
  "${work}/state-push.json" 1 "GITHUB_SHA is not set" push "" true

# --- 4. a recovery dispatch, the recorded release merge ---------------------
state_for "${work}/state-dispatch.json" draft "${release_merge}"
rm -f "${GITHUB_OUTPUT}"
run_case "a recovery dispatch proves a draft at the recorded release merge" \
  "${work}/state-dispatch.json" 0 "is on ${base}" workflow_dispatch "${moved_head}" false
if [[ "$(sed -n 's/^release_commit=//p' "${GITHUB_OUTPUT}" | tail -n 1)" != "${release_merge}" ]]; then
  fail "the recovery did not name the release merge as the release commit"
else
  pass "the recovery names the release merge (release_commit=${release_merge})"
fi
assert_no_search_lookup "the recovery dispatch" "${work}/state-dispatch.json"

# --- 4b. a dispatch, a post-release commit that is not a release merge ------
# The commit is on the branch and its tree records the same version - reachability
# alone passes it - but no merged release pull request was merged there, so a tag
# on it would land on a tree carrying changes merged after the release, never
# approved for this version.
state_for "${work}/state-post-release.json" draft "${moved_head}"
run_case "a recovery dispatch whose draft targets a commit on the branch that is not the recorded release merge is refused" \
  "${work}/state-post-release.json" 1 "is not the merge commit of a merged release pull request" \
  workflow_dispatch "${moved_head}" false

# --- 4c. two merged release pull requests recording one version -------------
# Both are merged, both carry the label, both record this version: which of them is
# this release is not a fact, so the lane refuses by name instead of binding the tag
# to whichever GitHub listed last.
EXTRA_MERGE="${moved_head}" state_for "${work}/state-ambiguous.json" draft "${release_merge}"
run_case "two merged release pull requests recording one version are refused by name, naming both" \
  "${work}/state-ambiguous.json" 1 "merged release pull requests record VERSION" \
  workflow_dispatch "${moved_head}" false

# --- 5. a dispatch, a commit the branch never produced ----------------------
state_for "${work}/state-foreign.json" draft "${foreign}"
run_case "a draft at a commit the branch never produced is refused" \
  "${work}/state-foreign.json" 1 "never produced" workflow_dispatch "${moved_head}" false

# --- 6. a dispatch, a commit recording another version ----------------------
state_for "${work}/state-other.json" draft "${other_version}"
run_case "a draft on the branch whose tree records another version is refused" \
  "${work}/state-other.json" 1 "records VERSION" workflow_dispatch "${moved_head}" false

# --- 7. the push path checks the version too --------------------------------
state_for "${work}/state-push-other.json" draft "${other_version}"
run_case "a release-creating push whose own commit records another version is refused" \
  "${work}/state-push-other.json" 1 "records VERSION" push "${other_version}" true

# --- 8. a checkout without the branch ---------------------------------------
git update-ref -d "refs/remotes/origin/${base}"
run_case "a checkout with no origin/${base} is refused by name" \
  "${work}/state-dispatch.json" 1 "has no origin/${base}" workflow_dispatch "${moved_head}" false
git update-ref "refs/remotes/origin/${base}" "${moved_head}"

# --- 9. no release at all ----------------------------------------------------
state_for "${work}/state-missing.json" none "${moved_head}"
rm -f "${GITHUB_OUTPUT}"
run_case "no release is reported as missing, not as refused" "${work}/state-missing.json" 10 "MISSING"

# --- 10. an already published release ---------------------------------------
state_for "${work}/state-published.json" published "${moved_head}"
run_case "a published release is reported as published, not as a draft" \
  "${work}/state-published.json" 11 "PUBLISHED"

# --- 11..13. the bounded transient retry -------------------------------------
retry_stub="${work}/gh-retry-first"
cat >"${retry_stub}" <<STUB
#!/usr/bin/env bash
# Answer the first \`release view\` with the given transient answer, then delegate.
counter="\${STUB_RETRY_COUNTER:?}"
if [[ "\${1:-}" == "release" && "\${2:-}" == "view" ]]; then
  attempts=0
  [[ -f "\${counter}" ]] && attempts="\$(cat "\${counter}")"
  if (( attempts == 0 )); then
    printf '%s\n' "\${STUB_RETRY_ANSWER:?}"
    printf '1' >"\${counter}"
    exit 1
  fi
fi
exec "${fixtures}/stub-gh" "\$@"
STUB
chmod +x "${retry_stub}"

for answer in "release not found" "HTTP 502: Bad Gateway"; do
  rm -f "${work}/counter"
  name="the first read answered '${answer}' once, then the release, and the retry proves it"
  set +e
  output="$(GH_BIN="${retry_stub}" STUB_RETRY_COUNTER="${work}/counter" STUB_RETRY_ANSWER="${answer}" \
    STUB_GH_STATE="${work}/state-push.json" GH_TOKEN=fixture-token GH_RETRY_DELAY_SECONDS=0 \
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
set +e
output="$(GH_BIN="${retry_stub}" STUB_RETRY_COUNTER="${work}/counter" \
  STUB_RETRY_ANSWER="HTTP 401: Bad credentials" STUB_GH_STATE="${work}/state-push.json" \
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

# --- 14. no token -----------------------------------------------------------
set +e
output="$(env -u GH_TOKEN -u GITHUB_TOKEN STUB_GH_STATE="${work}/state-push.json" \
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

echo "release-draft-target-control: ${passed} passed, ${failed} failed (${passed} of $(( passed + failed )) checks)"
(( failed == 0 ))
