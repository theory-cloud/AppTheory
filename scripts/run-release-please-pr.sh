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

# A read-only `gh` answer, retried a bounded number of times on a transient
# failure.
#
# The draft state of an open release PR is one boolean, read with `gh pr view`.
# A single transient 5xx there used to kill the lane under `set -e`: before
# release-please ran, or -- worse -- after a fully successful run, when the whole
# promotion had already succeeded and only the reporting read was left. The read
# is idempotent and answers one value, so repeating it is safe, and the same
# partial GitHub outage that 504s GraphQL pages is what 5xxs these calls.
#
# It never repeats a 4xx: an answer GitHub gave on purpose (404, 403) is not a
# load failure, and repeating it only delays the real diagnostic. When the read
# genuinely cannot be answered the caller still fails closed.
GH_READ_MAX_ATTEMPTS=3
GH_READ_RETRY_BASE_DELAY_SECONDS=1
GH_READ_RETRY_MAX_DELAY_SECONDS=4

# True only for a failure worth repeating: a server-side answer, or a transport
# that never produced one.
gh_failure_is_transient() {
  local detail="$1"

  case "${detail}" in
    *"HTTP 4"*)
      return 1
      ;;
    *"HTTP 5"*)
      return 0
      ;;
    *"i/o timeout"* | *"TLS handshake timeout"* | *"connection reset by peer"* | *"unexpected EOF"* | *"temporary failure in name resolution"* | *"context deadline exceeded"* | *"no such host"* | *"connection refused"*)
      return 0
      ;;
  esac

  return 1
}

# The answer goes to stdout only on success. A terminal failure reports the call's
# own diagnostic on stderr and returns its status, so a caller under `set -e` still
# fails closed instead of proceeding with an unread value.
gh_read_with_retry() {
  local attempt=1
  local delay="${GH_READ_RETRY_BASE_DELAY_SECONDS}"
  local answer=""
  local detail=""
  local detail_file=""
  local status=0

  while :; do
    detail_file="$(mktemp "${TMPDIR:-/tmp}/apptheory-gh-read.XXXXXX")"
    # The assignment must sit in an `if` condition: a bare `answer="$(gh ...)"`
    # inherits the failed substitution's status, and `set -e` would exit here --
    # which is exactly the defect this helper exists to remove.
    if answer="$(gh "$@" 2>"${detail_file}")"; then
      status=0
    else
      status=$?
    fi
    detail="$(cat "${detail_file}")"
    rm -f "${detail_file}"

    if [[ "${status}" -eq 0 ]]; then
      printf '%s' "${answer}"
      return 0
    fi

    if [[ "${attempt}" -ge "${GH_READ_MAX_ATTEMPTS}" ]] || ! gh_failure_is_transient "${detail}"; then
      if [[ -n "${detail}" ]]; then
        printf '%s\n' "${detail}" >&2
      fi
      return "${status}"
    fi

    # The command name and the attempt count only: the arguments of a `gh` call are
    # not echoed, and one of them can be a pull request number an operator cares
    # about while another could carry a credential in a future caller.
    echo "release-please-pr: retrying a read-only gh call after a transient failure (attempt ${attempt}/${GH_READ_MAX_ATTEMPTS}) in ${delay}s" >&2
    sleep "${delay}"
    attempt=$((attempt + 1))
    delay=$((delay * 2))
    if [[ "${delay}" -gt "${GH_READ_RETRY_MAX_DELAY_SECONDS}" ]]; then
      delay="${GH_READ_RETRY_MAX_DELAY_SECONDS}"
    fi
  done
}

draft_lock_release_pr() {
  local pr_number="$1"
  local is_draft

  if ! is_draft="$(gh_read_with_retry pr view "${pr_number}" --json isDraft --jq '.isDraft')"; then
    echo "release-please-pr: FAIL (open release PR #${pr_number} could not be read for its draft state)" >&2
    exit 1
  fi
  if [[ "${is_draft}" != "true" ]]; then
    echo "release-please-pr: draft-locking open release PR #${pr_number}"
    gh pr ready "${pr_number}" --undo
  fi

  if ! is_draft="$(gh_read_with_retry pr view "${pr_number}" --json isDraft --jq '.isDraft')"; then
    echo "release-please-pr: FAIL (open release PR #${pr_number} could not be read for its draft state)" >&2
    exit 1
  fi
  if [[ "${is_draft}" != "true" ]]; then
    echo "release-please-pr: FAIL (PR #${pr_number} could not be draft-locked)" >&2
    exit 1
  fi
}

# The head of the release branch as the open release PR carries it. Reporting
# only: no part of the lane's exit status depends on this read succeeding.
release_pr_head() {
  gh pr view "$1" --json headRefOid --jq '.headRefOid' 2>/dev/null || true
}

release_pr_state_description() {
  detect_open_release_pr
  case "${release_pr_list_state}" in
    none)
      printf '%s' "no open ${target_branch} release PR"
      ;;
    found)
      local pr_number
      local head
      pr_number="$(release_pr_number)"
      head="$(release_pr_head "${pr_number}")"
      if [[ -n "${head}" ]]; then
        printf '%s' "open ${target_branch} release PR #${pr_number} at head ${head}"
      else
        printf '%s' "open ${target_branch} release PR #${pr_number} (head unreadable)"
      fi
      ;;
    *)
      printf '%s' "the open ${target_branch} release PR list could not be read"
      ;;
  esac
}

draft_lock_existing_open_release_pr_before_refresh() {
  local pr_number="$1"
  if [[ -z "${pr_number}" ]]; then
    return 0
  fi

  draft_lock_release_pr "${pr_number}"
  echo "release-please-pr: found open ${target_branch} release PR #${pr_number}; refreshing it through release-please"
}

# The baseline this run is judged against, read before release-please starts.
prior_pr_state=""
prior_pr_number=""
prior_pr_head=""
prior_pr_description=""

read_prior_release_pr() {
  detect_open_release_pr
  prior_pr_state="${release_pr_list_state}"

  case "${prior_pr_state}" in
    found)
      prior_pr_number="$(release_pr_number)"
      prior_pr_head="$(release_pr_head "${prior_pr_number}")"
      if [[ -n "${prior_pr_head}" ]]; then
        prior_pr_description="open ${target_branch} release PR #${prior_pr_number} at head ${prior_pr_head}"
      else
        prior_pr_description="open ${target_branch} release PR #${prior_pr_number} (head unreadable)"
      fi
      ;;
    none)
      prior_pr_description="no open ${target_branch} release PR"
      ;;
    *)
      prior_pr_description="the open ${target_branch} release PR list could not be read before the run"
      echo "release-please-pr: WARN (${prior_pr_description}; this run has no baseline, so it will not be credited with creating or refreshing a release PR)" >&2
      ;;
  esac
}

read_prior_release_pr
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
  # A failed release-please run fails the lane, always. There is no positive
  # evidence that such a run completed the release PR write, so there is nothing
  # to credit:
  #
  #   * release-please pushes the release branch and *then* creates or rewrites
  #     the pull request, so a moved release branch head is half a refresh — the
  #     title and body can still be stale, and `gh` cannot show that the metadata
  #     write landed;
  #   * an open release PR proves only that some earlier run created it, which is
  #     why accepting one let a terminal failure (a persistent 5xx on the history
  #     walk, a 404/422 configuration error) leave the release PR unrefreshed
  #     behind a green lane;
  #   * a pre-run listing that failed leaves no baseline at all, so this run
  #     cannot show that it created the PR either.
  #
  # The recovery is a re-run: release-please is idempotent and will refresh the
  # same release PR. The diagnostic says what the wrapper saw, because none of it
  # changes the decision.
  echo "release-please-pr: FAIL (release-please exited ${release_please_status}; this run has no positive evidence that it completed the release PR write, so the release PR was neither created nor refreshed by a completed run — pre-run: ${prior_pr_description}; now: $(release_pr_state_description))" >&2
  exit "${release_please_status}"
fi

# release-please completed. The lane has already passed, so everything below is
# reporting what this run achieved: created, refreshed, already up to date, or no
# release PR needed.
detect_open_release_pr

case "${release_pr_list_state}" in
  none)
    echo "release-please-pr: PASS (release-please completed; no release PR needed for ${target_branch})"
    exit 0
    ;;
  found)
    pr_number="$(release_pr_number)"
    ;;
  *)
    echo "release-please-pr: PASS (release-please completed; the open ${target_branch} release PR list could not be read afterwards, so its state is unverified)"
    exit 0
    ;;
esac

draft_lock_release_pr "${pr_number}"

current_head="$(release_pr_head "${pr_number}")"

if [[ "${prior_pr_state}" == "none" ]]; then
  echo "release-please-pr: PASS (release-please completed; this run created open draft ${target_branch} release PR #${pr_number})"
  exit 0
fi

if [[ "${prior_pr_state}" == "found" && "${pr_number}" != "${prior_pr_number}" ]]; then
  echo "release-please-pr: PASS (release-please completed; this run replaced open draft ${target_branch} release PR #${prior_pr_number} with #${pr_number})"
  exit 0
fi

if [[ "${prior_pr_state}" == "found" && -n "${prior_pr_head}" && -n "${current_head}" && "${current_head}" != "${prior_pr_head}" ]]; then
  echo "release-please-pr: PASS (release-please completed; this run refreshed open draft ${target_branch} release PR #${pr_number})"
  exit 0
fi

if [[ "${prior_pr_state}" == "found" && -n "${prior_pr_head}" && "${current_head}" == "${prior_pr_head}" ]]; then
  echo "release-please-pr: PASS (release-please completed; open draft ${target_branch} release PR #${pr_number} was already up to date)"
  exit 0
fi

echo "release-please-pr: PASS (release-please completed; open draft ${target_branch} release PR #${pr_number})"
