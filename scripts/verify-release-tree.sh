#!/usr/bin/env bash
# Purpose: the release tree, proven - standing on the release commit, clean, in a
#          disposable runner workspace, recording the version being released.
#
# This is the guard `scripts/build-release-assets.sh` applies immediately before it
# clears `dist/` and builds, exposed as its own step for one reason: the build
# needs the whole toolchain, so the rehearsal cannot execute it, and a guard that
# the rehearsal cannot execute is a guard that meets a moved branch head for the
# first time at a release. This step runs in seconds, so the rehearsal runs it on
# every pull request against a release tree whose commit is *not* the run's commit
# - the live recovery state.
#
# Both callers share `scripts/lib/release-tree.sh`: one rule, two entry points.
#
# Usage: verify-release-tree.sh <release-tree> <release-commit>
#        the version is read from the tree's own scripts/read-version.sh
# Env:   GITHUB_ACTIONS / GITHUB_WORKSPACE as the hosted runner sets them.
set -euo pipefail

tree="${1:-}"
release_commit="${2:-}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/lib/release-tree.sh
source "${script_dir}/release/release-tree.sh"

fail() {
  echo "release-tree: FAIL ($*)" >&2
  exit 1
}

[[ -n "${tree}" ]] || fail "missing release tree; pass the checkout of the release commit"
[[ -n "${release_commit}" ]] || fail "missing release commit; the tree must be shown to stand on the commit the release is bound to"
[[ -d "${tree}" ]] || fail "${tree} is not a directory"
[[ -f "${tree}/scripts/read-version.sh" ]] ||
  fail "${tree} carries no scripts/read-version.sh, so its own reader cannot name the version it records"

version="$(cd "${tree}" && ./scripts/read-version.sh)" ||
  fail "${tree}'s own scripts/read-version.sh could not read its version"

summary="$(release_tree_require release-tree "${tree}" "${release_commit}" "${version}")" || exit 1

echo "release-tree: PASS (${summary})"
