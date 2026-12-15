#!/usr/bin/env bash
# Purpose: rehearse the release lane's publish steps on every pull request.
#
# The lane runs only on a release merge, so a defect in it meets GitHub for the
# first time in production. This runs the lane's own publish steps - extracted
# from the workflow file byte for byte, with each step's declared environment -
# against a stubbed GitHub, and fails on the pull request that broke them.
#
# Usage: rehearse-release-publish.sh [--tree <commit>] [--channel prerelease|stable]
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

exec python3 "${repo_root}/scripts/fixtures/release-rehearsal/rehearse.py" "$@"
