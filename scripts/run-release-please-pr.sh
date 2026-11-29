#!/usr/bin/env bash
# Purpose: run release-please locally for the selected release branch.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

usage() {
  cat >&2 <<'USAGE'
run-release-please-pr: usage:
  scripts/run-release-please-pr.sh \
    --target-branch <branch> \
    --config-file <path> \
    --manifest-file <path> \
    [--release-as <version>] \
    [--release-branch <branch>]
USAGE
}

target_branch=""
config_file=""
manifest_file=""
release_as=""
release_branch=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-branch)
      target_branch="${2:-}"
      shift 2
      ;;
    --config-file)
      config_file="${2:-}"
      shift 2
      ;;
    --manifest-file)
      manifest_file="${2:-}"
      shift 2
      ;;
    --release-as)
      release_as="${2:-}"
      shift 2
      ;;
    --release-branch)
      release_branch="${2:-}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "release-please-pr: FAIL (unknown argument $1)" >&2
      usage
      exit 1
      ;;
  esac
done

if [[ -z "${target_branch}" || -z "${config_file}" || -z "${manifest_file}" ]]; then
  usage
  exit 1
fi

if [[ -z "${release_branch}" ]]; then
  release_branch="release-please--branches--${target_branch}"
fi

if [[ -z "${RELEASE_PLEASE_TOKEN:-}" ]]; then
  echo "release-please-pr: FAIL (RELEASE_PLEASE_TOKEN is required)" >&2
  exit 1
fi

if [[ -z "${GITHUB_REPOSITORY:-}" ]]; then
  echo "release-please-pr: FAIL (GITHUB_REPOSITORY is required)" >&2
  exit 1
fi

if ! command -v gh >/dev/null 2>&1; then
  echo "release-please-pr: FAIL (gh not found)" >&2
  exit 1
fi

if ! command -v npm >/dev/null 2>&1; then
  echo "release-please-pr: FAIL (npm not found)" >&2
  exit 1
fi

# Reading the open release PR is three-way on purpose. A listing that comes back
# empty is a fact this run can build on: there was no open release PR. A listing
# that could not be read is an unknown, and the two must never be the same
# answer. The inherited shape swallowed the failure (`|| true`), so a transient
# 5xx on this read looked exactly like "no release PR", and a terminally failed
# run then claimed it had created the draft that was already open.
release_pr_list_state="" # found | none | error
release_pr_list_json=""

release_pr_number() {
  jq -r '.number // empty' <<<"${release_pr_list_json}" 2>/dev/null || true
}

detect_open_release_pr() {
  release_pr_list_state=""
  release_pr_list_json=""

  local listed
  if ! listed="$(gh pr list \
      --state open \
      --base "${target_branch}" \
      --head "${release_branch}" \
      --json number,isDraft,baseRefName,headRefName,state \
      --jq '.[0] // empty' 2>/dev/null)"; then
    release_pr_list_state="error"
    return 0
  fi

  if [[ -z "${listed}" ]]; then
    release_pr_list_state="none"
    return 0
  fi

  release_pr_list_json="${listed}"
  if [[ -z "$(release_pr_number)" ]]; then
    # A listing that parsed into nothing usable is an unknown, not a finding.
    release_pr_list_json=""
    release_pr_list_state="error"
    return 0
  fi

  release_pr_list_state="found"
}

draft_lock_release_pr() {
  local pr_number="$1"
  local is_draft

  is_draft="$(gh pr view "${pr_number}" --json isDraft --jq '.isDraft')"
  if [[ "${is_draft}" != "true" ]]; then
    echo "release-please-pr: draft-locking open release PR #${pr_number}"
    gh pr ready "${pr_number}" --undo
  fi

  is_draft="$(gh pr view "${pr_number}" --json isDraft --jq '.isDraft')"
  if [[ "${is_draft}" != "true" ]]; then
    echo "release-please-pr: FAIL (PR #${pr_number} could not be draft-locked)" >&2
    exit 1
  fi
}

use_existing_open_release_pr() {
  local context="$1"

  detect_open_release_pr
  case "${release_pr_list_state}" in
    none)
      return 1
      ;;
    found)
      local pr_number
      pr_number="$(release_pr_number)"
      draft_lock_release_pr "${pr_number}"
      echo "release-please-pr: PASS (${context}; using open draft ${target_branch} release PR #${pr_number})"
      return 0
      ;;
    *)
      # The listing failed, so there is nothing to lock. release-please itself
      # completed, which is the fact this exit stands on.
      echo "release-please-pr: PASS (${context}; the open ${target_branch} release PR list could not be read, so its state is unverified)"
      return 0
      ;;
  esac
}

# The head of the release branch as the open release PR carries it. A refresh
# means this branch moved, so the head is the only signal that shows a run wrote
# the release PR's content; touched metadata alone does not.
release_pr_head() {
  gh pr view "$1" --json headRefOid --jq '.headRefOid' 2>/dev/null || true
}

release_pr_updated_at() {
  gh pr view "$1" --json updatedAt --jq '.updatedAt' 2>/dev/null || true
}

draft_lock_existing_open_release_pr_before_refresh() {
  local pr_number="$1"
  if [[ -z "${pr_number}" ]]; then
    return 0
  fi

  draft_lock_release_pr "${pr_number}"
  echo "release-please-pr: found open ${target_branch} release PR #${pr_number}; refreshing it through release-please"
}

# A failed release-please run may still be a success, but only when this run
# demonstrably created or refreshed the release PR. Accepting any open draft
# release PR meant an earlier PR masked a terminal failure (a persistent 5xx on
# the history walk, a 404/422 configuration error): the lane exited 0 and the
# release PR was never refreshed.
#
# "This run created the PR" needs a baseline that says there was none. A pre-run
# listing that could not be read is not that baseline: it used to look exactly
# like "no release PR", so a failed run credited itself with creating the draft
# that was already open. An unreadable baseline therefore credits nothing.
release_pr_created_or_refreshed() {
  local prior_state="$1"
  local prior_pr_number="$2"
  local prior_head="$3"
  local context="$4"

  detect_open_release_pr
  if [[ "${release_pr_list_state}" != "found" ]]; then
    return 1
  fi

  local pr_number
  pr_number="$(release_pr_number)"
  if [[ -z "${pr_number}" ]]; then
    return 1
  fi

  if [[ "${prior_state}" == "none" ]]; then
    draft_lock_release_pr "${pr_number}"
    echo "release-please-pr: PASS (${context}; this run created open draft ${target_branch} release PR #${pr_number})"
    return 0
  fi

  if [[ "${prior_state}" != "found" ]]; then
    echo "release-please-pr: the pre-run ${target_branch} release PR listing could not be read, so this run cannot show it created or refreshed #${pr_number}" >&2
    return 1
  fi

  if [[ "${pr_number}" != "${prior_pr_number}" ]]; then
    draft_lock_release_pr "${pr_number}"
    echo "release-please-pr: PASS (${context}; this run created open draft ${target_branch} release PR #${pr_number})"
    return 0
  fi

  # Fail closed when the pre-run head could not be read: without it there is no
  # way to show this run moved the release branch.
  local current_head
  current_head="$(release_pr_head "${pr_number}")"
  if [[ -n "${prior_head}" && -n "${current_head}" && "${current_head}" != "${prior_head}" ]]; then
    draft_lock_release_pr "${pr_number}"
    echo "release-please-pr: PASS (${context}; this run refreshed open draft ${target_branch} release PR #${pr_number})"
    return 0
  fi

  local updated_at
  updated_at="$(release_pr_updated_at "${pr_number}")"
  echo "release-please-pr: open ${target_branch} release PR #${pr_number} did not move (head ${current_head:-unknown}, prior head ${prior_head:-unknown}, updated ${updated_at:-unknown}); this run neither created nor refreshed it" >&2
  return 1
}

# The baseline this run is judged against, read before release-please starts.
prior_pr_state=""
prior_pr_number=""
prior_pr_head=""

detect_open_release_pr
prior_pr_state="${release_pr_list_state}"
if [[ "${prior_pr_state}" == "found" ]]; then
  prior_pr_number="$(release_pr_number)"
  prior_pr_head="$(release_pr_head "${prior_pr_number}")"
fi
if [[ "${prior_pr_state}" == "error" ]]; then
  echo "release-please-pr: WARN (the open ${target_branch} release PR list could not be read before the run; this run has no baseline, so it will not be credited with creating or refreshing a release PR)" >&2
fi

draft_lock_existing_open_release_pr_before_refresh "${prior_pr_number}"

set +e
RELEASE_PLEASE_REPO_URL="${GITHUB_REPOSITORY}" \
  RELEASE_PLEASE_TARGET_BRANCH="${target_branch}" \
  RELEASE_PLEASE_CONFIG_FILE="${config_file}" \
  RELEASE_PLEASE_MANIFEST_FILE="${manifest_file}" \
  RELEASE_PLEASE_RELEASE_AS="${release_as}" \
  bash scripts/invoke-release-please-pr.sh
release_please_status=$?
set -e

if [[ "${release_please_status}" -ne 0 ]]; then
  if release_pr_created_or_refreshed "${prior_pr_state}" "${prior_pr_number}" "${prior_pr_head}" "release-please exited ${release_please_status} after creating or refreshing the release PR"; then
    exit 0
  fi

  echo "release-please-pr: FAIL (release-please exited ${release_please_status} and no open draft ${target_branch} release PR was created or refreshed by this run)" >&2
  exit "${release_please_status}"
fi

if use_existing_open_release_pr "release-please completed"; then
  exit 0
fi

echo "release-please-pr: PASS (release-please completed; no release PR needed for ${target_branch})"
