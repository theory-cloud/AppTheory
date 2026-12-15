#!/usr/bin/env bash
# Purpose: fail closed when the release the manifest requires does not exist.
#
# This is the whole of what used to need a state machine. The retired
# scripts/classify-release-state.sh named four states for an expected tag and the
# retired scripts/verify-release-publish-postcondition.sh acted on them across
# 28 KB and two legs; between them they owned the one real question, which is this
# one: *a merge that records a version must leave a release for that version*.
#
# It is asked of the manifest and GitHub only:
#
#   the version the channel's manifest records -> the tag it must have
#   Release Please's `release_created`          -> it created it this run
#   `gh release view <tag>`                     -> it exists (drafted or published)
#
# A push that did not change the manifest releases nothing, and its version is
# already published, so it passes: that is a generation push, not a failed
# publication. A merge that did change the manifest, where Release Please then
# created nothing and no release exists, fails here - before any asset job - and
# names the recovery.
#
# It deliberately does not distinguish a draft from a published release: both are
# "the release exists", and the lane's publish job decides between filling a draft
# and verifying a published release. State naming belongs to the job that acts, in
# the step that acts, where the rehearsal runs it.
#
# Usage: verify-release-publish-postcondition.sh <prerelease|stable> <release_created> [tag_name]
# Env:   GH_TOKEN (or GITHUB_TOKEN); GITHUB_REPOSITORY optional.
set -euo pipefail

channel="${1:-}"
release_created="${2:-false}"
tag_name="${3:-}"
gh_bin="${GH_BIN:-gh}"

fail() {
  echo "release-postcondition: FAIL ($*)" >&2
  exit 1
}

case "${channel}" in
  prerelease) manifest=".release-please-manifest.premain.json" ;;
  stable) manifest=".release-please-manifest.json" ;;
  *) fail "unknown channel '${channel}' (expected prerelease or stable)" ;;
esac

[[ -f "${manifest}" ]] || fail "missing ${manifest}"

manifest_version="$(
  MANIFEST="${manifest}" python3 -I - <<'PY'
import json
import os

try:
    data = json.loads(open(os.environ["MANIFEST"], encoding="utf-8").read())
except Exception as error:  # noqa: BLE001 - a malformed manifest must refuse, not traceback
    raise SystemExit(f"release-postcondition: FAIL ({os.environ['MANIFEST']} is not valid JSON: {error})")
version = str(data.get(".", "")).strip()
if not version:
    raise SystemExit(f"release-postcondition: FAIL ({os.environ['MANIFEST']} records no version)")
print(version)
PY
)"

expected_tag="v${manifest_version}"

# Release Please named a tag: it must be the version this branch's manifest
# records, or the lane would publish a version the tree does not claim.
if [[ "${release_created}" == "true" ]]; then
  [[ -n "${tag_name}" ]] || fail "Release Please reported a created release but named no tag"
  [[ "${tag_name}" == "${expected_tag}" ]] ||
    fail "Release Please created ${tag_name} but ${manifest} records ${manifest_version}, so ${expected_tag} is the release this merge requires"
  echo "release-postcondition: PASS (Release Please created ${expected_tag})"
  exit 0
fi

if [[ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  fail "no GH_TOKEN; this check reads release state through gh, and a gate that cannot see whether a release exists must not pass"
fi
if ! command -v "${gh_bin}" >/dev/null 2>&1; then
  fail "${gh_bin} not found"
fi

if "${gh_bin}" release view "${expected_tag}" >/dev/null 2>&1; then
  echo "release-postcondition: PASS (${expected_tag} exists; the publish job fills or verifies it)"
  exit 0
fi

fail "${expected_tag} does not exist and Release Please created nothing for the version ${manifest} records; run this workflow again (workflow_dispatch at the branch) so Release Please re-creates it"
