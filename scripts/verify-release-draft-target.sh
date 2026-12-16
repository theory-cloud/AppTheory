#!/usr/bin/env bash
# Purpose: prove a release's draft is the release's own - that its target is the
#          commit this release is bound to, whose tree records the draft's version
#          - and name the commit the lane must build and publish at.
#
# The three proofs, in this order, before anything is built or uploaded:
#
#   (a) the draft's target is a commit this checkout has, and it is bound to this
#       lane by an event fact - never by looking a pull request up by its title:
#
#         the push that created this release   Release Please created the draft on
#         (`GITHUB_SHA`, this run's commit)    this push, so its `sha` is this run's
#                                              commit: the draft's target must BE
#                                              `GITHUB_SHA`. On that push the run
#                                              already holds the fact it used to go
#                                              looking for, and attempt 1 of run
#                                              49819372796 was refused by the lookup
#                                              that went looking for it anyway;
#
#         every other state                    a draft the lane did not create on
#         (a recovery dispatch, a leftover     this run: the pushed state's own
#         draft on a push, a published         release merge is a commit on the
#         release)                             branch head's history, so the target
#                                              must BE that merge commit - the merge
#                                              of the merged release pull request
#                                              whose tree records the draft's
#                                              version, found through the REST pulls
#                                              list by label and `VERSION`. A commit
#                                              merged after the release also sits on
#                                              the branch and also records the
#                                              version, and a tag there would land on
#                                              a tree this release never versioned.
#
#   (b) the target's tree records the draft's version in `VERSION`;
#   (c) the tag the draft carries is `v<version>`.
#
# It does not compare the draft's target with this run's `GITHUB_SHA` on a
# recovery dispatch, and that is the correction of the defect that stranded
# `v7.10.0-rc`: Release Please's `buildRelease` sets the release's `sha` to the
# **merge commit of the merged release pull request** (`v7.9.0-rc` sits on the
# merge of #1415, `v7.9.0` on the merge of #1417), and a dispatch stands at the
# head of the branch it was dispatched at, which moves.
#
# Exit codes, so the caller can name the state instead of guessing:
#   0   a draft, proven - the caller publishes at the commit printed below
#   10  no release exists for the tag
#   11  the release exists but is published (nothing here to fill)
#   1   refused by name (a draft whose binding does not hold, an unreadable
#       release, or a missing token), or usage error
#
# Usage: verify-release-draft-target.sh <tag> <base-branch>
# Env:   GH_TOKEN (or GITHUB_TOKEN) for gh; GH_BIN to override gh;
#        GITHUB_EVENT_NAME (push|workflow_dispatch) and GITHUB_SHA, which decide
#        which binding is the fact this run holds; RELEASE_CREATED (Release
#        Please's own output) - `true` means Release Please created this release
#        on this push, so this push's commit is the release's commit;
#        GITHUB_OUTPUT (set by a workflow step) receives release_commit=<sha>.
set -euo pipefail

tag="${1:-}"
base="${2:-}"
gh_bin="${GH_BIN:-gh}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/lib/gh-retry.sh
source "${script_dir}/release/gh-retry.sh"
# shellcheck source=scripts/lib/release-pull-request.sh
source "${script_dir}/release/release-pull-request.sh"

fail() {
  echo "release-draft-target: FAIL ($*)" >&2
  exit 1
}

if [[ -z "${tag}" ]]; then
  fail "missing tag name"
fi
if [[ -z "${base}" ]]; then
  fail "missing base branch; a release is bound to a commit on a named release-please branch, and which branch is a fact the caller knows"
fi
if ! command -v "${gh_bin}" >/dev/null 2>&1; then
  fail "${gh_bin} not found"
fi

# Fail closed on a missing token before asking gh anything. gh would refuse on
# its own, but naming it here is the difference between "nothing published and
# the reason is in the log" and a gate that silently could not see a state.
if [[ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  fail "no GH_TOKEN; a release fact is read through gh, and a publisher that cannot read release state must not publish"
fi

# --- read the release, retrying only a transient answer ----------------------
# A draft created seconds ago can answer `release not found` once. That is a
# race, not a state, so it is retried - bounded, and only for that answer and a
# 5xx. Any other refusal is final and reported in GitHub's own words.
release_fields=""
answer=""
status=0
gh_retry_run answer "the release for ${tag}" \
  "${gh_bin}" release view "${tag}" --json tagName,isDraft,targetCommitish,url || status=$?

if (( status != 0 )); then
  if grep -qi 'release not found\|not found' <<<"${answer}"; then
    echo "release-draft-target: MISSING (no release for ${tag}; Release Please creates one for the manifest's current version, and a missing release is recovered by running the lane again - the recovery step resets the merged release pull request so Release Please creates it, and one is never created here)"
    exit 10
  fi
  printf '%s\n' "${answer}" >&2
  fail "${tag} release state could not be read; a publisher that cannot observe the release must not build or publish its bytes"
fi
release_fields="${answer}"

mapfile -t fields < <(
  RELEASE_FIELDS="${release_fields}" python3 - <<'PY'
import json
import os

data = json.loads(os.environ["RELEASE_FIELDS"])
print(data.get("tagName") or "")
print("true" if data.get("isDraft") is True else "false")
print(data.get("targetCommitish") or "")
print(data.get("url") or "")
PY
)

release_tag="${fields[0]:-}"
is_draft="${fields[1]:-false}"
target_commitish="${fields[2]:-}"
release_url="${fields[3]:-}"

if [[ "${release_tag}" != "${tag}" ]]; then
  fail "release reports tag ${release_tag:-<empty>} but this lane acts on ${tag}"
fi
if [[ "${is_draft}" != "true" ]]; then
  echo "release-draft-target: PUBLISHED (${tag} is already published; a published GitHub Release is immutable, so there is nothing here to fill - the lane verifies it instead)"
  exit 11
fi
if [[ -z "${target_commitish}" ]]; then
  fail "${tag} draft has no targetCommitish; refusing to fill a draft that does not name the commit it belongs to"
fi

# --- the release commit is the draft's target -------------------------------
release_commit="$(release_target_commit "${target_commitish}")"
if [[ -z "${release_commit}" ]]; then
  fail "${tag} draft target ${target_commitish} is not a commit this checkout has; fetch the branch and tags the target names (the lane's checkout is fetch-depth: 0 for exactly this reason)"
fi

# --- the facts, and which of them this run holds -----------------------------
#
# `RELEASE_CREATED` is Release Please's own output for this run, so it is the fact
# that says whether the draft was created *here*. It is only ever trusted
# together with a push event: a dispatch re-creates the release at the merged
# release pull request's merge commit, which is not the commit a dispatch stands
# at, and that is the state `v7.10.0-rc` was stranded in.
event="${GITHUB_EVENT_NAME:-push}"
release_created="${RELEASE_CREATED:-false}"

if [[ "${event}" == "push" && "${release_created}" == "true" ]]; then
  run_commit="$(printf '%s' "${GITHUB_SHA:-}" | tr 'A-Z' 'a-z')"
  if [[ -z "${run_commit}" ]]; then
    fail "${tag} draft was created by this push, but GITHUB_SHA is not set; the draft's target is proven to be this push's own commit, and a run that does not know its commit cannot prove it"
  fi
  if [[ "${release_commit}" != "${run_commit}" ]]; then
    fail "${tag} draft targets ${release_commit} but this push's commit is ${run_commit}; Release Please created this release on this push, so the draft's target must be this push's own commit - a release is the merge of its release pull request"
  fi
  recorded="$(release_version_at "${release_commit}")" || exit 1
  if [[ "${recorded}" != "${tag#v}" ]]; then
    fail "${tag} names version ${tag#v} but the tree at ${release_commit} records VERSION ${recorded}; a release is bound to the commit whose tree Release Please versioned"
  fi
  proof="${release_commit} is this push's commit and its tree records ${recorded}"
else
  proof="$(release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1
  merge_proof="$(release_require_recorded_merge release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1
  proof="${proof}; ${merge_proof}"
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'release_commit=%s\n' "${release_commit}" >>"${GITHUB_OUTPUT}"
fi

echo "release-draft-target: PASS (${tag} is a draft targeting ${release_commit}; ${proof}${release_url:+ (${release_url})})"
echo "release-draft-target: RELEASE_COMMIT=${release_commit}"
