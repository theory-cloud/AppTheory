#!/usr/bin/env bash
# Purpose: build the release asset set deterministically from the commit this
#          run publishes, into dist/.
#
# This is the half of the old publisher (scripts/publish-release-assets.sh) that
# produced bytes; the other half uploaded and published them and is now
# scripts/publish-draft-release-assets.sh. They are separate because they fail
# differently: a build failure is retried by building again, and a publish
# failure has to reason about what GitHub already holds.
#
# Two properties moved here from the retired publisher, unchanged:
#
#   * the build runs from the immutable source and nothing else. The workspace
#     must stand on the commit this run publishes, must be clean, and must be a
#     disposable hosted-runner workspace - this script clears dist/, so a
#     checkout that may hold operator state is refused rather than cleaned
#     (Factory docs/162: a recursive cleanup of a checkout was not a tool's to
#     destroy).
#   * SOURCE_DATE_EPOCH comes from the commit, not the clock, so the same commit
#     builds the same bytes.
#
# Usage: build-release-assets.sh <version> [dist-dir]
# Env:   RELEASE_COMMIT (defaults to HEAD); GITHUB_WORKSPACE / GITHUB_ACTIONS
#        as the hosted runner sets them.
set -euo pipefail

version="${1:-}"
dist_dir="${2:-dist}"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
cd "${repo_root}"

fail() {
  echo "release-build: FAIL ($*)" >&2
  exit 1
}

[[ -n "${version}" ]] || fail "missing version"
[[ -f VERSION ]] || fail "missing VERSION"

# shellcheck source=scripts/lib/cleanup-safety.sh
source "${repo_root}/scripts/lib/cleanup-safety.sh"

release_commit="${RELEASE_COMMIT:-$(git rev-parse HEAD)}"
release_commit="$(printf '%s' "${release_commit}" | tr 'A-Z' 'a-z')"

recorded_version="$(./scripts/read-version.sh)"
[[ "${recorded_version}" == "${version}" ]] ||
  fail "this tree records version ${recorded_version} but the release is ${version}; the build is of the commit being released"

# --- the workspace is disposable and stands on the release commit -----------
workspace_real="$(pwd -P)"
[[ "${GITHUB_ACTIONS:-}" == "true" ]] ||
  fail "${workspace_real} is not a hosted runner workspace; this build clears dist/, so it never runs in a checkout that may persist. Build from the release workflow, or export the immutable source with 'git archive' into a throwaway directory and build there."
if [[ -n "${GITHUB_WORKSPACE:-}" ]] &&
  [[ "$(cd "${GITHUB_WORKSPACE}" 2>/dev/null && pwd -P)" != "${workspace_real}" ]]; then
  fail "${workspace_real} is not the runner's own workspace ${GITHUB_WORKSPACE}"
fi

workspace_head="$(git rev-parse HEAD 2>/dev/null || true)"
[[ "${workspace_head}" == "${release_commit}" ]] ||
  fail "the build workspace stands on ${workspace_head:-<not a checkout>} but this run publishes ${release_commit}; the build is of the tree being released"

dirty="$(git status --porcelain=v1 --untracked-files=normal)"
[[ -z "${dirty}" ]] ||
  fail "the workspace carries modified or untracked files this build must not delete: $(printf '%s' "${dirty}" | head -n 5)"

# --- deterministic and owned -------------------------------------------------
# dist/ is the owned output root, never the workspace: an owned root is not a
# checkout and not an ancestor of one (Factory docs/162, AT1384-CLN-ROOT-CLAIM),
# so every removal below is a strict descendant of dist/.
release_output="${workspace_real}/${dist_dir}"
mkdir -p -- "${release_output}"
release_output_real="$(cleanup_safety_owned_root "${release_output}" "release build output")" ||
  fail "refusing to clear ${release_output}: see cleanup-safety above"
cleanup_safety_clear_root "${release_output_real}" "release build output" ||
  fail "refusing to clear ${release_output}: see cleanup-safety above"

export SOURCE_DATE_EPOCH="$(git show -s --format=%ct HEAD)"
echo "release-build: source ${release_commit} at SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH}"

./scripts/verify-version-alignment.sh
make build
./scripts/generate-checksums.sh
./scripts/render-release-notes.sh "v${version}"

built=0
for pattern in "${release_output}"/*.tgz "${release_output}"/*.whl "${release_output}"/*.tar.gz; do
  [[ -f "${pattern}" ]] && built=$(( built + 1 ))
done
(( built > 0 )) || fail "the build produced no release artifacts in ${release_output}"

echo "release-build: PASS (${built} artifacts plus checksums in ${release_output})"
