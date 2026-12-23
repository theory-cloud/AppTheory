#!/usr/bin/env bash
# Purpose: the release's commit, as a fact with one reader - and nothing but git.
#
# The lane needs two facts about a release, and both are about the *release's*
# own commit - never about the commit the workflow run stands at:
#
#   * its target - Release Please's `buildRelease` sets the release's `sha` to
#     the commit it versioned (the merge commit of the merged release pull
#     request) and `createRelease` posts it as `target_commitish`, so the release
#     object names the commit it belongs to and this lane reads it there. On the
#     push that merges a release pull request that commit is usually the push's
#     own commit and sometimes is not - run 51210004417 created draft
#     `v7.12.0-rc` on the merge commit of #1460 while the run stood at a later
#     `premain` head - and the lane acts on the release's target either way;
#   * the version that commit's tree records in `VERSION`.
#
# Three pure local git readers answer them. A release's identity is proved from
# the repository this lane has checked out: the commit exists, the branch has it
# in its history, and its tree records the version the tag names. Nothing here
# touches the network, the GitHub API, a pull request label, or the search index:
# the recovery step that did - walking every closed pull request to find the
# pull request whose label to reset - is what made this lane brittle (operator
# ruling, 2026-12-23: "this process has too many checks that are making
# everything brittle and unreliable"), and it is deleted rather than repaired.
#
# Sourced, not executed: `source scripts/release/release-pull-request.sh`.
# It needs no credential and no GitHub CLI: every function below reads the local
# repository this lane has checked out.
#
# It lives in `scripts/release/` rather than `scripts/lib/` on purpose: the gates
# that own the build, unit, contract-test, consumer-install and examples inputs
# declare `scripts/lib/` as theirs, and a library only the release lane reads must
# not re-scope five unrelated records every time the lane changes.
#
# shellcheck shell=bash

# The version a commit's tree records in VERSION, read the way
# scripts/read-version.sh reads it from a checkout: first line, release-please
# comment stripped, whitespace removed. Reading the blob at that commit is the
# same file the release tree's own reader reads, without needing that tree.
release_version_at() { # <commit>
  local commit="${1:?missing commit}"
  local raw first value

  raw="$(git cat-file blob "${commit}:VERSION" 2>/dev/null)" || {
    echo "release-version: FAIL (${commit} is not a commit this checkout has, or its tree has no VERSION)" >&2
    return 1
  }
  first="${raw%%$'\n'*}"
  first="${first%%#*}"
  value="$(printf '%s' "${first}" | tr -d ' \t\r\n')"
  if [[ -z "${value}" ]]; then
    echo "release-version: FAIL (${commit} records an empty VERSION)" >&2
    return 1
  fi
  printf '%s' "${value}"
}

# A release's targetCommitish, resolved to a commit this checkout has. `main` and a
# SHA resolve the same way, because Release Please names its target either way.
release_target_commit() { # <target-commitish>
  local target="${1:?missing target commitish}"
  local resolved

  resolved="$(git rev-parse --verify --quiet "${target}^{commit}" 2>/dev/null || true)"
  if [[ -z "${resolved}" ]]; then
    resolved="$(git rev-parse --verify --quiet "${target}" 2>/dev/null || true)"
  fi
  printf '%s' "$(printf '%s' "${resolved}" | tr 'A-Z' 'a-z')"
}

# The facts a release's commit must satisfy once the release exists: the tag names
# a version, the tree at that commit records that version, and the commit is a
# commit on the release-please branch's history - a commit this branch produced,
# not one from elsewhere.
#
# That is the whole proof, on every event this lane runs on. It does not ask
# whether the commit is *this run's* commit (a `workflow_dispatch` never stands at
# the release's commit, and neither does a push whose branch head has moved past
# the release merge), it does not ask which pull request produced it (that is a
# pull request label walk, and a label is bookkeeping rather than a fact about the
# release), and it does not ask what the release's title says.
#
# It prints one line of fact on success and names the reason on failure; `<prefix>`
# is the caller's message prefix, so the refusal arrives under the caller's name.
release_require_version_on_branch() { # <prefix> <tag> <base-branch> <commit>
  local prefix="${1:?missing prefix}"
  local tag="${2:?missing tag}"
  local base="${3:?missing base branch}"
  local commit="${4:?missing commit}"
  local version recorded branch_head

  case "${tag}" in
    v[0-9]*) ;;
    *)
      echo "${prefix}: FAIL (${tag} is not a release tag of this repository, so it names no version to bind)" >&2
      return 1
      ;;
  esac
  version="${tag#v}"

  recorded="$(release_version_at "${commit}")" || return 1
  if [[ "${recorded}" != "${version}" ]]; then
    echo "${prefix}: FAIL (${tag} names version ${version} but the tree at ${commit} records VERSION ${recorded}; a release is bound to the commit whose tree Release Please versioned)" >&2
    return 1
  fi

  branch_head="$(git rev-parse --verify --quiet "refs/remotes/origin/${base}^{commit}" 2>/dev/null || true)"
  if [[ -z "${branch_head}" ]]; then
    # A checkout that fetched the branch without its remote-tracking ref: fetch it
    # the ordinary way - a full fetch, never a shallow one, because a shallow
    # history cannot answer an ancestry question.
    git fetch --no-tags --quiet origin "${base}" >/dev/null 2>&1 || true
    branch_head="$(git rev-parse --verify --quiet "refs/remotes/origin/${base}^{commit}" 2>/dev/null || true)"
  fi
  if [[ -z "${branch_head}" ]]; then
    echo "${prefix}: FAIL (this checkout has no origin/${base}; the release's commit is proven to be a commit on ${base}'s history, and a branch this run cannot see cannot be searched (the lane's checkout is fetch-depth: 0 for exactly this reason))" >&2
    return 1
  fi
  if ! git merge-base --is-ancestor "${commit}" "${branch_head}" 2>/dev/null; then
    echo "${prefix}: FAIL (${tag} targets ${commit}, which is not a commit on ${base}'s history (origin/${base} is ${branch_head}); refusing to act on a commit the release-please branch never produced)" >&2
    return 1
  fi

  printf '%s is on %s (origin/%s is %s) and its tree records %s' \
    "${commit}" "${base}" "${base}" "${branch_head}" "${recorded}"
}
