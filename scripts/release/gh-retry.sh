#!/usr/bin/env bash
# Purpose: one bounded transient retry for a release read or upload, and the one
#          definition of "transient" for the whole publish path.
#
# GitHub answers a just-created draft inconsistently: `gh release view <tag>` can
# say `release not found` for a second or two after the release exists. That is
# not a state, it is a race - run 49451004841 uploaded four of seven assets and
# was answered `release not found` for the fifth, which stranded the release. A
# publisher that treats that answer as a fact fails a release that was never
# broken.
#
# So the rule is narrow on purpose: only `release not found` and a 5xx answer are
# retried, only a bounded number of times, and anything else fails at once with
# GitHub's own words. A retry that swallowed a real refusal would turn a broken
# publication into a slow one.
#
# Sourced, not executed:
#   source scripts/lib/gh-retry.sh
#
# `gh_retry_run` runs a command and retries it while its combined output is a
# transient answer, up to `GH_RETRY_ATTEMPTS` times (default 4) with an
# exponential delay starting at `GH_RETRY_DELAY_SECONDS` (default 2). The final
# answer is written to `<result-var>` and its exit status returned.
#
# It lives in `scripts/release/` rather than `scripts/lib/` on purpose: the gates that
# own the build, unit, contract-test, consumer-install and examples inputs declare
# `scripts/lib/` as theirs, and a library only the release lane reads must not
# re-scope five unrelated records every time the lane changes.
#
# shellcheck shell=bash

gh_answer_is_transient() { # <answer text>
  local answer="${1:-}"
  grep -qi 'release not found' <<<"${answer}" && return 0
  grep -qE '\b(500|502|503|504)\b' <<<"${answer}" && return 0
  return 1
}

gh_retry_run() { # <result-var> <what> <command...>
  local result_var="${1:?missing result variable}"
  local what="${2:?missing description}"
  shift 2

  local attempt=1
  local max_attempts="${GH_RETRY_ATTEMPTS:-4}"
  local delay="${GH_RETRY_DELAY_SECONDS:-2}"
  # Bash scopes dynamically, so a local here would shadow the caller's variable
  # and `printf -v "<result-var>"` would write to this function's copy.
  local _gh_retry_answer=""
  local status=0

  while (( attempt <= max_attempts )); do
    status=0
    _gh_retry_answer="$("$@" 2>&1)" || status=$?
    if (( status == 0 )); then
      printf -v "${result_var}" '%s' "${_gh_retry_answer}"
      return 0
    fi
    if ! gh_answer_is_transient "${_gh_retry_answer}"; then
      printf -v "${result_var}" '%s' "${_gh_retry_answer}"
      return "${status}"
    fi
    if (( attempt == max_attempts )); then
      printf -v "${result_var}" '%s' "${_gh_retry_answer}"
      return "${status}"
    fi
    sleep "${delay}"
    delay=$(( delay * 2 ))
    attempt=$(( attempt + 1 ))
  done
  printf -v "${result_var}" '%s' "${_gh_retry_answer}"
  return "${status}"
}
