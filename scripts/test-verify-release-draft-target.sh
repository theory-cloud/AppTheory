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
# Usage: test-verify-release-draft-target.sh
# Env:   TOOLCHAIN-agnostic; needs git, python3, bash.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
script="${repo_root}/scripts/verify-release-draft-target.sh"
fixtures="${repo_root}/scripts/fixtures/release-rehearsal"
cd "${repo_root}"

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

state = {
    "releases": {},
    "pull_requests": [
        {
            "number": 1422,
            "title": "fix(premain): release 7.10.0-rc",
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
    state["releases"]["v7.10.0-rc"] = {
        "tagName": "v7.10.0-rc",
        "isDraft": True,
        "isPrerelease": True,
        "targetCommitish": os.environ["MERGE"],
        "url": "https://example.invalid/v7.10.0-rc",
        "assets": {},
    }
elif release == "published":
    state["releases"]["v7.10.0-rc"] = {
        "tagName": "v7.10.0-rc",
        "isDraft": False,
        "isPrerelease": True,
        "targetCommitish": os.environ["MERGE"],
        "url": "https://example.invalid/v7.10.0-rc",
        "assets": {},
    }
with open(os.environ["STATE_FILE"], "w", encoding="utf-8") as handle:
    json.dump(state, handle)
PY
}

# The recorded release merge: the same tree as HEAD, its own commit - the merge of
# a release pull request, which no later run stands on. Built with git plumbing so
# the control's fixture is a commit in this repository, with no checkout to clean.
merge_commit="$(git -c user.name=Control -c user.email=control@example.invalid \
  commit-tree "$(git rev-parse 'HEAD^{tree}')" -p "$(git rev-parse 'HEAD^')" \
  -m "fix(premain): release 7.10.0-rc")"
if [[ "${merge_commit}" == "$(git rev-parse HEAD)" ]]; then
  echo "release-draft-target-control: FAIL (the fixture merge commit is HEAD; the control would prove nothing)" >&2
  exit 1
fi

# A commit whose tree records another version.
version_blob="$(printf '7.10.0-rc-control-other\n' | git hash-object -w --stdin)"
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
    bash "${script}" v7.10.0-rc premain 2>&1)"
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
state_for "${work}/state-draft.json" v7.10.0-rc draft "${merge_commit}"
run_case "a draft bound to the recorded release merge is proven, at the merge" \
  "${work}/state-draft.json" 0 "recorded release merge for 7.10.0-rc on premain is ${merge_commit}"
if [[ "$(sed -n 's/^release_commit=//p' "${work}/output" | tail -n 1)" != "${merge_commit}" ]]; then
  fail "the proven release commit was not handed to the caller through GITHUB_OUTPUT"
else
  pass "the proven release commit is handed to the caller (release_commit=${merge_commit})"
fi

# --- 2. a draft bound to something that is not the recorded release merge -----
state_for "${work}/state-not-merge.json" v7.10.0-rc draft "${other_commit}" 
if [[ "${other_commit}" == "${merge_commit}" ]]; then
  fail "fixture: the other-version commit is the merge commit"
fi
STATE_FILE="${work}/state-not-merge.json" TARGET="$(git rev-parse HEAD)" python3 - <<'PY'
import json
import os

path = os.environ["STATE_FILE"]
state = json.load(open(path, encoding="utf-8"))
state["releases"]["v7.10.0-rc"]["targetCommitish"] = os.environ["TARGET"]
json.dump(state, open(path, "w", encoding="utf-8"))
PY
run_case "a draft bound to a commit that is not the recorded release merge is refused" \
  "${work}/state-not-merge.json" 1 "refusing to act on a commit that is not the release merge"

# --- 3. a draft bound to a tree that records another version ------------------
state_for "${work}/state-other-version.json" v7.10.0-rc draft "${other_commit}"
run_case "a draft whose tree records another version is refused" \
  "${work}/state-other-version.json" 1 "records VERSION"

# --- 4. no release at all ----------------------------------------------------
state_for "${work}/state-missing.json" v7.10.0-rc none "${merge_commit}"
run_case "no release is reported as missing, not as refused" "${work}/state-missing.json" 10 "MISSING"

# --- 5. an already published release ----------------------------------------
state_for "${work}/state-published.json" v7.10.0-rc published "${merge_commit}"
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
    GITHUB_OUTPUT="${work}/output-retry" bash "${script}" v7.10.0-rc premain 2>&1)"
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
  bash "${script}" v7.10.0-rc premain 2>&1)"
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
  GH_BIN="${fixtures}/stub-gh" bash "${script}" v7.10.0-rc premain 2>&1)"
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
