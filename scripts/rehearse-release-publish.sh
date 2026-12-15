#!/usr/bin/env bash
# Purpose: rehearse the release lane's publish steps and its recovery states on
#          every pull request.
#
# The lane runs only on a release merge, so a defect in it meets GitHub for the
# first time in production. This runs the lane's own steps - extracted from the
# workflow file byte for byte, with each step's declared environment - against a
# stubbed GitHub, and fails on the pull request that broke them. It runs the
# ordinary push that merges a release pull request *and* the state that strands
# one: a merged, tagged release pull request whose release is missing, with a run
# commit that is not the release pull request's merge commit.
#
# Usage: rehearse-release-publish.sh [--tree <commit>] [--channel prerelease|stable]
#                                    [--case <name>|all] [--list] [--keep]
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

exec python3 "${repo_root}/scripts/fixtures/release-rehearsal/rehearse.py" "$@"
