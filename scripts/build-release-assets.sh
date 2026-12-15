#!/usr/bin/env bash
# Purpose: build the release asset set deterministically from the release tree,
#          into its dist/.
#
# This is the half of the old publisher (scripts/publish-release-assets.sh) that
# produced bytes; the other half uploaded and published them and is now
# scripts/publish-draft-release-assets.sh. They are separate because they fail
# differently: a build failure is retried by building again, and a publish
# failure has to reason about what GitHub already holds.
#
# Two properties moved here from the retired publisher, unchanged:
#
#   * the build runs from the immutable source and nothing else. The release tree
#     must stand on the release commit, must be clean, and must be a disposable
#     hosted-runner workspace - this script clears dist/, so a checkout that may
#     hold operator state is refused rather than cleaned (Factory docs/162: a
#     recursive cleanup of a checkout was not a tool's to destroy). The guard is
#     `scripts/lib/release-tree.sh`, which `scripts/verify-release-tree.sh` also
#     runs as its own step, so the rehearsal executes it.
#   * SOURCE_DATE_EPOCH comes from the release commit, not the clock, so the same
#     commit builds the same bytes.
#
# `--release-tree` exists because a publication can run on two trees: a recovery
# dispatch stands at a branch head that has moved past the release merge, and the
# release the recovery fills is bound to that merge. The script comes from the
# run's tree (`RELEASE_DEFINITION_DIR`, outside the workspace); the tree it builds
# is the release tree. On the push that merges a release pull request the two are
# the same commit, and the same steps run.
#
# Usage: build-release-assets.sh [--release-tree <dir>] <version> [dist-dir]
#        --release-tree defaults to this checkout.
# Env:   RELEASE_COMMIT (defaults to the release tree's HEAD); GITHUB_WORKSPACE /
#        GITHUB_ACTIONS as the hosted runner sets them.
set -euo pipefail

release_tree=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    --release-tree=*)
      release_tree="${1#--release-tree=}"
      shift
      ;;
    --help | -h)
      sed -n '1,40p' "${BASH_SOURCE[0]}" | sed -n 's/^# \{0,1\}//p'
      exit 0
      ;;
    --)
      shift
      break
      ;;
    -*)
      echo "release-build: FAIL (unknown option $1)" >&2
      exit 1
      ;;
    *)
      break
      ;;
  esac
done

version="${1:-}"
dist_dir="${2:-dist}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/lib/release-tree.sh
source "${script_dir}/release/release-tree.sh"
# shellcheck source=scripts/lib/cleanup-safety.sh
source "${script_dir}/lib/cleanup-safety.sh"

fail() {
  echo "release-build: FAIL ($*)" >&2
  exit 1
}

[[ -n "${version}" ]] || fail "missing version"

if [[ -z "${release_tree}" ]]; then
  release_tree="$(cd "${script_dir}/.." && pwd -P)"
fi
[[ -d "${release_tree}" ]] || fail "release tree ${release_tree} is not a directory"
release_tree="$(cd "${release_tree}" && pwd -P)"
[[ -f "${release_tree}/VERSION" ]] || fail "release tree ${release_tree} has no VERSION"

release_commit="${RELEASE_COMMIT:-$(git -C "${release_tree}" rev-parse HEAD)}"
release_commit="$(printf '%s' "${release_commit}" | tr 'A-Z' 'a-z')"

# --- the release tree is the release, and it is disposable -------------------
summary="$(release_tree_require release-build "${release_tree}" "${release_commit}" "${version}")" || exit 1

cd "${release_tree}"

# --- deterministic and owned -------------------------------------------------
# dist/ is the owned output root, never the workspace: an owned root is not a
# checkout and not an ancestor of one (Factory docs/162, AT1384-CLN-ROOT-CLAIM),
# so every removal below is a strict descendant of dist/.
release_output="${release_tree}/${dist_dir}"
mkdir -p -- "${release_output}"
release_output_real="$(cleanup_safety_owned_root "${release_output}" "release build output")" ||
  fail "refusing to clear ${release_output}: see cleanup-safety above"
cleanup_safety_clear_root "${release_output_real}" "release build output" ||
  fail "refusing to clear ${release_output}: see cleanup-safety above"

export SOURCE_DATE_EPOCH="$(git show -s --format=%ct "${release_commit}")"
echo "release-build: source ${release_commit} at SOURCE_DATE_EPOCH=${SOURCE_DATE_EPOCH} (${summary})"

# The release tree's own recipe and its own checks: the build is of that tree, so
# it is that tree's build. Nothing here reimplements it.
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
