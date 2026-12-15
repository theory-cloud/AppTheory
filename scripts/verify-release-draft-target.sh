#!/usr/bin/env bash
# Purpose: prove the draft release this lane is about to fill is a draft whose
#          target is the commit this run publishes.
#
# This is the one check that replaces the retired phase/state classifiers. A
# publisher used to decide *which* commits were publication-worthy by asking
# GitHub for commit-to-pull-request provenance (scripts/classify-release-phase.sh)
# and then naming a state for the expected tag (scripts/classify-release-state.sh).
# Both refused to classify anything they could not observe, and their observation
# went through `gh` - which is why run 49552765086 published nothing: six steps
# invoked definition scripts with no GH_TOKEN, `gh` refused, and a classifier that
# cannot read state fails closed.
#
# The property those two scripts protected is narrower than their surface: "the
# bytes this run publishes belong to the commit this run acts on, and nothing is
# published from a commit that is not the release merge". Release Please already
# decides the merge half - it creates a release only for a commit that changes
# the manifest, and its `release_created` output gates the asset jobs. The other
# half is a fact about the release itself: the draft's targetCommitish. That is
# asserted here, before anything is built, by reading one release.
#
# Usage: verify-release-draft-target.sh <tag> <commit>
# Env:   GH_TOKEN (or GITHUB_TOKEN) for gh; GITHUB_REPOSITORY optional.
set -euo pipefail

tag="${1:-}"
expected_commit="${2:-}"
gh_bin="${GH_BIN:-gh}"

if [[ -z "${tag}" ]]; then
  echo "release-draft-target: FAIL (missing tag name)" >&2
  exit 1
fi
if [[ -z "${expected_commit}" ]]; then
  echo "release-draft-target: FAIL (missing expected commit; the draft's target must be named, not assumed)" >&2
  exit 1
fi
if ! command -v "${gh_bin}" >/dev/null 2>&1; then
  echo "release-draft-target: FAIL (${gh_bin} not found)" >&2
  exit 1
fi

# Fail closed on a missing token before asking gh anything. gh would refuse on
# its own, but naming it here is the difference between "nothing published and
# the reason is in the log" and a gate that silently could not see a state.
if [[ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  echo "release-draft-target: FAIL (no GH_TOKEN; a release fact is read through gh, and a publisher that cannot read release state must not publish)" >&2
  exit 1
fi

release_fields="$(
  "${gh_bin}" release view "${tag}" \
    --json tagName,isDraft,targetCommitish,url 2>/dev/null
)" || {
  echo "release-draft-target: FAIL (no release for ${tag}; Release Please creates the release for the manifest's current version, so a missing release is recovered by running the lane again, never by creating one here)" >&2
  exit 1
}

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
  echo "release-draft-target: FAIL (release reports tag ${release_tag:-<empty>} but this run acts on ${tag})" >&2
  exit 1
fi
if [[ "${is_draft}" != "true" ]]; then
  echo "release-draft-target: FAIL (${tag} is already published; a published GitHub Release is immutable, so there is nothing here to fill. Verify it instead - the lane's published tag check - and if its assets are wrong, recover forward by cutting a new version through the release train)" >&2
  exit 1
fi
if [[ -z "${target_commitish}" ]]; then
  echo "release-draft-target: FAIL (${tag} draft has no targetCommitish; refusing to fill a draft that does not name the commit it belongs to)" >&2
  exit 1
fi

# A target may be a branch or tag name. It is resolved, and the commit it
# resolves to is what is judged - a branch that has moved since the draft was
# created is exactly the drift this check exists to catch.
resolved="$(git rev-parse --verify --quiet "${target_commitish}^{commit}" 2>/dev/null || true)"
if [[ -z "${resolved}" ]]; then
  # A target that is not a local ref may still be the commit itself.
  resolved="$(git rev-parse --verify --quiet "${target_commitish}" 2>/dev/null || true)"
fi
if [[ -z "${resolved}" ]]; then
  echo "release-draft-target: FAIL (${tag} draft target ${target_commitish} is not a commit this checkout has; fetch the branch and tags the target names)" >&2
  exit 1
fi
resolved="$(printf '%s' "${resolved}" | tr 'A-Z' 'a-z')"
expected="$(printf '%s' "${expected_commit}" | tr 'A-Z' 'a-z')"

if [[ "${resolved}" != "${expected}" ]]; then
  echo "release-draft-target: FAIL (${tag} draft targets ${resolved} but this run publishes ${expected}; refusing to build or publish another commit's bytes)" >&2
  exit 1
fi

echo "release-draft-target: PASS (${tag} is a draft targeting ${expected}${release_url:+ (${release_url})})"
