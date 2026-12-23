#!/usr/bin/env bash
# Purpose: prove a release's draft is the release's own - that its target is a
#          commit this release is bound to, on its release-please branch's history,
#          whose tree records the draft's version - and name the commit the lane
#          must build and publish at.
#
# ONE rule, for every event this lane runs on (a push, a dispatch, a re-run):
#
#   (a) the draft's target is a commit this checkout has;
#   (b) the commit is on the release-please branch's history;
#   (c) the tree at that commit records the version the tag names;
#   (d) the tag the release carries is the tag this lane asked about.
#
# There is no second rule for the push that created the release, and there is no
# lookup of the pull request that produced it. Both were wrong:
#
#   * the push rule said the draft's target must BE this run's own commit. Run
#     51210004417 created draft `v7.12.0-rc` on the merge commit of release
#     request #1460 (`3287caec`) while the run stood at a later `premain` head
#     (`0beb0bf1`), because Release Please's `buildRelease` binds a release to the
#     commit it versioned and not to the push that triggered the run. The lane
#     refused a draft that was correct, and that refusal is what this script no
#     longer has;
#   * the other rule asked GitHub for every closed pull request on the branch and
#     matched them by release-please's own label, so it needed a token, a REST
#     walk of megabytes of pull request JSON, and it could refuse a release for
#     reasons that had nothing to do with the release. Operator ruling,
#     2026-12-23: "this process has too many checks that are making everything
#     brittle and unreliable". A label is bookkeeping; the release object's own
#     target is the fact.
#
# The release object is the authority on which commit a release belongs to, and
# the repository this lane has checked out is the authority on what that commit
# says. Nothing here reads a pull request, a label, a title, or the search index.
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
#        GITHUB_OUTPUT (set by a workflow step) receives release_commit=<sha>.
set -euo pipefail

tag="${1:-}"
base="${2:-}"
gh_bin="${GH_BIN:-gh}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/release/gh-retry.sh
source "${script_dir}/release/gh-retry.sh"
# shellcheck source=scripts/release/release-pull-request.sh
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
    echo "release-draft-target: MISSING (there is no release for ${tag}; this lane fills or verifies a release that exists, and it never creates one)"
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

# --- the one proof: on the branch, and the version its tree records ----------
proof="$(release_require_version_on_branch release-draft-target "${tag}" "${base}" "${release_commit}")" || exit 1

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  printf 'release_commit=%s\n' "${release_commit}" >>"${GITHUB_OUTPUT}"
fi

echo "release-draft-target: PASS (${tag} is a draft targeting ${release_commit}; ${proof}${release_url:+ (${release_url})})"
echo "release-draft-target: RELEASE_COMMIT=${release_commit}"
