#!/usr/bin/env bash
# Purpose: control the lane's three proofs and the bounded first-read retry,
#          against a stubbed gh, on every pull request.
#
# `scripts/verify-release-draft-target.sh` is the check that decides whether a
# release can be filled, and the check whose predecessor stranded `v7.10.0-rc`: it
# now proves the release's own commit instead of comparing it with this run's. A
# control has to pin both halves of that - that the proofs hold, and that every
# way of not holding them is refused by name - or the next repair can widen it back
# to "the release's commit is whatever commit this run stands at".
#
# The cases:
#
#   1. a draft bound to the recorded release merge, on a moved head  -> PASS, and
#      the release commit is named for the caller
#   2. a draft bound to a commit that is not the recorded release merge -> refused
#      by name
#   3. a draft bound to the release merge whose tree records another version ->
#      refused by name
#   4. no release at all -> exit 10, so the caller verifies a published release
#   5. a release already published -> exit 11, so the caller verifies it
#   6. the first read answered `release not found` once, then the release -> PASS
#      (the bounded retry, which is why a fresh draft is not a one-shot failure)
#   7. the first read answered `502` once, then the release -> PASS
#   8. a refusal that is not transient (401) -> refused at once, not retried
#   9. no GH_TOKEN -> refused by name (a publisher that cannot read state)
#
# Every fixture tree records the version it is about, built with git plumbing from
# a VERSION blob - never `HEAD^{tree}`, whose VERSION is the workspace's. The two
# agreed on a tree carrying `7.10.0-rc`, so a borrowed tree passed there and hid
# the defect; on the stable tree this control is asked to prove (`VERSION`
# `7.10.0`) the verifier rightly refuses the borrowed tree and the control, which
# had expected a pass, fails. A control that proves a version must record that
# version itself, or it proves only that the workspace agrees with itself.
#
# Usage: test-verify-release-draft-target.sh
# Env:   TOOLCHAIN-agnostic; needs git, python3, bash.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
script="${repo_root}/scripts/verify-release-draft-target.sh"
fixtures="${repo_root}/scripts/fixtures/release-rehearsal"
cd "${repo_root}"

# The version this control proves, and the tag it proves it at. Both fixture
# trees below record this version in their own VERSION, and the verifier is handed
# this tag - so the control proves the same thing on a prerelease tree and on a
# stable one, and nothing here reads the version of the tree it stands on.
version="7.10.0-rc"
tag="v${version}"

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

# The stub's state, per case: one release, one merged release pull request.
state_for() { # <file> <tag> <release-json-or-empty> <merge-commit>
  STATE_FILE="$1" TAG="$2" RELEASE="$3" MERGE="$4" python3 - <<'PY'
import json
import os

# The stub's state names the tag this control proves, handed in as TAG, so the
# version the fixture release pull request is titled with and the version its
# merge commit's tree records are the same version by construction.
tag = os.environ["TAG"]
version = tag[1:] if tag.startswith("v") else tag

state = {
    "releases": {},
    "pull_requests": [
        {
            "number": 1422,
            "title": f"fix(premain): release {version}",
            "state": "MERGED",
            "baseRefName": "premain",
            "labels": ["autorelease: tagged"],
            "mergeCommit": {"oid": os.environ["MERGE"]},
        }
    ],
    "history": [],
}
release = os.environ.get("RELEASE", "")
if release == "draft":
    state["releases"][tag] = {
        "tagName": tag,
        "isDraft": True,
        "isPrerelease": True,
        "targetCommitish": os.environ["MERGE"],
        "url": f"https://example.invalid/{tag}",
        "assets": {},
    }
elif release == "published":
    state["releases"][tag] = {
        "tagName": tag,
        "isDraft": False,
        "isPrerelease": True,
        "targetCommitish": os.environ["MERGE"],
        "url": f"https://example.invalid/{tag}",
        "assets": {},
    }
with open(os.environ["STATE_FILE"], "w", encoding="utf-8") as handle:
    json.dump(state, handle)
PY
}

# The recorded release merge: the tree Release Please versioned, its own commit -
# the merge of a release pull request, which no later run stands on. Built with
# git plumbing so the control's fixture is a commit in this repository, with no
# checkout to clean - and so its tree records the version being proved rather than
# whatever VERSION the workspace happens to carry.
proven_blob="$(printf '%s\n' "${version}" | git hash-object -w --stdin)"
merge_index="${work}/index-merge"
GIT_INDEX_FILE="${merge_index}" git read-tree "$(git rev-parse 'HEAD^{tree}')"
GIT_INDEX_FILE="${merge_index}" git update-index --add --cacheinfo "100644,${proven_blob},VERSION"
merge_tree="$(GIT_INDEX_FILE="${merge_index}" git write-tree)"
rm -f "${merge_index}"
merge_commit="$(git -c user.name=Control -c user.email=control@example.invalid \
  commit-tree "${merge_tree}" -p "$(git rev-parse 'HEAD^')" \
  -m "fix(premain): release ${version}")"
if [[ "${merge_commit}" == "$(git rev-parse HEAD)" ]]; then
  echo "release-draft-target-control: FAIL (the fixture merge commit is HEAD; the control would prove nothing)" >&2
  exit 1
fi
if [[ "$(git cat-file blob "${merge_commit}:VERSION" | sed -n '1p' | sed 's/#.*//' | tr -d ' \t\r\n')" != "${version}" ]]; then
  fail "fixture: the recorded release merge does not record ${version} in its own VERSION, so the case proves nothing"
fi

# A commit whose tree records another version.
version_blob="$(printf '%s-control-other\n' "${version}" | git hash-object -w --stdin)"
index_file="${work}/index"
GIT_INDEX_FILE="${index_file}" git read-tree "$(git rev-parse 'HEAD^{tree}')"
GIT_INDEX_FILE="${index_file}" git update-index --add --cacheinfo "100644,${version_blob},VERSION"
other_tree="$(GIT_INDEX_FILE="${index_file}" git write-tree)"
rm -f "${index_file}"
other_commit="$(git -c user.name=Control -c user.email=control@example.invalid \
  commit-tree "${other_tree}" -p "$(git rev-parse 'HEAD^')" -m "fix(premain): another tree")"

# The stub answers every call the control makes; the real CLI would ask GitHub.
export GH_BIN="${fixtures}/stub-gh"
# The retry is production behaviour, not a wait to sit through.
export GH_RETRY_DELAY_SECONDS=0
unset GITHUB_OUTPUT || true

run_case() { # <name> <state-file> <expect-exit> <needle>
  local name="$1" state_file="$2" expect="$3" needle="$4"
  local output="" status=0

  set +e
  output="$(STUB_GH_STATE="${state_file}" GH_TOKEN=fixture-token GITHUB_OUTPUT="${work}/output" \
    bash "${script}" "${tag}" premain 2>&1)"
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

# --- 1. the live state: a draft bound to the recorded release merge -----------
state_for "${work}/state-draft.json" "${tag}" draft "${merge_commit}"
run_case "a draft bound to the recorded release merge is proven, at the merge" \
  "${work}/state-draft.json" 0 "recorded release merge for ${version} on premain is ${merge_commit}"
if [[ "$(sed -n 's/^release_commit=//p' "${work}/output" | tail -n 1)" != "${merge_commit}" ]]; then
  fail "the proven release commit was not handed to the caller through GITHUB_OUTPUT"
else
  pass "the proven release commit is handed to the caller (release_commit=${merge_commit})"
fi

# --- 2. a draft bound to something that is not the recorded release merge -----
# The commit a lane would otherwise reach for: a later run's head standing on the
# release merge, which is exactly the moved head a recovery meets. Its tree
# records the version being proved, and it must: a commit recording another
# version is refused by the version proof first (case 3), so a fixture built from
# the workspace's own commit reaches whichever refusal the workspace's VERSION
# allows, and names the wrong one on a stable tree.
not_merge_commit="$(git -c user.name=Control -c user.email=control@example.invalid \
  commit-tree "$(git rev-parse "${merge_commit}^{tree}")" -p "${merge_commit}" \
  -m "fix(premain): a later run at a moved head")"
if [[ "${not_merge_commit}" == "${merge_commit}" ]]; then
  fail "fixture: the not-the-merge commit is the merge commit"
fi
state_for "${work}/state-not-merge.json" "${tag}" draft "${merge_commit}"
# The draft's target, moved off the recorded merge onto that later head; the
# merged release pull request still records the real merge commit, so only the
# merge-identity proof can refuse this draft.
STATE_FILE="${work}/state-not-merge.json" TAG="${tag}" TARGET="${not_merge_commit}" python3 - <<'PY'
import json
import os

path = os.environ["STATE_FILE"]
state = json.load(open(path, encoding="utf-8"))
state["releases"][os.environ["TAG"]]["targetCommitish"] = os.environ["TARGET"]
json.dump(state, open(path, "w", encoding="utf-8"))
PY
run_case "a draft bound to a commit that is not the recorded release merge is refused" \
  "${work}/state-not-merge.json" 1 "refusing to act on a commit that is not the release merge"

# --- 3. a draft bound to a tree that records another version ------------------
state_for "${work}/state-other-version.json" "${tag}" draft "${other_commit}"
run_case "a draft whose tree records another version is refused" \
  "${work}/state-other-version.json" 1 "records VERSION"

# --- 4. no release at all ----------------------------------------------------
state_for "${work}/state-missing.json" "${tag}" none "${merge_commit}"
run_case "no release is reported as missing, not as refused" "${work}/state-missing.json" 10 "MISSING"

# --- 5. an already published release ----------------------------------------
state_for "${work}/state-published.json" "${tag}" published "${merge_commit}"
run_case "a published release is reported as published, not as a draft" \
  "${work}/state-published.json" 11 "PUBLISHED"

# --- 6..8. the bounded transient retry --------------------------------------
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
    STUB_GH_STATE="${work}/state-draft.json" GH_TOKEN=fixture-token GH_RETRY_DELAY_SECONDS=0 \
    GITHUB_OUTPUT="${work}/output-retry" bash "${script}" "${tag}" premain 2>&1)"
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
  STUB_RETRY_ANSWER="HTTP 401: Bad credentials" STUB_GH_STATE="${work}/state-draft.json" \
  GH_TOKEN=fixture-token GH_RETRY_DELAY_SECONDS=0 GITHUB_OUTPUT="${work}/output-401" \
  bash "${script}" "${tag}" premain 2>&1)"
status=$?
set -e
if [[ "${status}" == "0" ]]; then
  fail "a 401 was retried until it succeeded; a non-transient answer is final"
elif [[ "$(cat "${work}/counter" 2>/dev/null || echo 0)" != "1" ]]; then
  fail "a 401 was retried more than once: $(cat "${work}/counter" 2>/dev/null || echo 0) attempts"
else
  pass "a non-transient answer (401) is refused at once, not retried"
fi

# --- 9. no token ------------------------------------------------------------
set +e
output="$(env -u GH_TOKEN -u GITHUB_TOKEN STUB_GH_STATE="${work}/state-draft.json" \
  GH_BIN="${fixtures}/stub-gh" bash "${script}" "${tag}" premain 2>&1)"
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
