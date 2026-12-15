#!/usr/bin/env bash
# Purpose: the release pull request and the release tree, as facts with one reader.
#
# The lane needs three facts about a release, and every one of them is about the
# *release's* commit - not about the commit the workflow run stands at:
#
#   * which merged pull request on the release-please branch produced it
#     (`autorelease: tagged` or `autorelease: pending`, titled by the config's
#     `pull-request-title-pattern`);
#   * its merge commit - Release Please's `buildRelease` sets the release's `sha`
#     to the merged pull request's merge commit and `createRelease` posts it as
#     `target_commitish`, so a re-created release is bound to that commit and
#     never to the head of the branch a dispatch runs at;
#   * the version that commit's tree records in `VERSION`.
#
# Run 49552765086 and the stranded `v7.10.0-rc` are the two ways this goes wrong:
# a step that reads these facts without a token cannot read them at all, and a
# step that assumes the facts match its own `github.sha` refuses every release a
# recovery re-creates at a branch head that has moved on. So the facts live here,
# are read the same way by the recovery step, the draft proof and the published
# verifier, and never compare themselves to `GITHUB_SHA`.
#
# Sourced, not executed: `source scripts/lib/release-pull-request.sh`.
# Env: GH_TOKEN (or GITHUB_TOKEN) for every function that reaches GitHub;
#      GH_BIN to override the gh binary (the rehearsal's stub).
#
# It lives in `scripts/release/` rather than `scripts/lib/` on purpose: the gates that
# own the build, unit, contract-test, consumer-install and examples inputs declare
# `scripts/lib/` as theirs, and a library only the release lane reads must not
# re-scope five unrelated records every time the lane changes.
#
# shellcheck shell=bash

_release_pull_request_gh_bin() {
  printf '%s' "${GH_BIN:-gh}"
}

# The title Release Please gives the pull request for this version: both configs
# set `pull-request-title-pattern: "fix${scope}: release${component} ${version}"`,
# and `${scope}` is the target branch - `fix(premain): release 7.10.0-rc`,
# `fix(main): release 7.9.0`. Confirmed against every merged release pull request
# in this repository's history, which is why the literal is safe here and was not
# safe to copy from another repository's lane.
release_expected_pull_request_title() { # <base-branch> <version>
  printf 'fix(%s): release %s' "${1:?missing base branch}" "${2:?missing version}"
}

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

# The number of the merged release pull request for this version on this branch,
# carrying one specific release-please label. Empty when there is none - and the
# two labels mean different things to the recovery: `pending` is "Release Please
# will act on it", `tagged` is "a release already exists for it, or existed and
# was lost".
release_pull_request_number_with_label() { # <base-branch> <version> <label>
  local base="${1:?missing base branch}"
  local version="${2:?missing version}"
  local label="${3:?missing label}"
  local title number

  title="$(release_expected_pull_request_title "${base}" "${version}")"
  number="$(
    EXPECTED_TITLE="${title}" "$(_release_pull_request_gh_bin)" pr list \
      --state merged \
      --base "${base}" \
      --label "${label}" \
      --limit 100 \
      --json number,title \
      --jq 'map(select(.title == env.EXPECTED_TITLE)) | .[0].number // ""' 2>/dev/null
  )" || number=""
  printf '%s' "${number}"
}

# The number of the merged release pull request for this version on this branch,
# under either release-please label. Empty when there is none.
release_pull_request_number() { # <base-branch> <version>
  local base="${1:?missing base branch}"
  local version="${2:?missing version}"
  local label number

  for label in "autorelease: tagged" "autorelease: pending"; do
    number="$(release_pull_request_number_with_label "${base}" "${version}" "${label}")"
    if [[ -n "${number}" ]]; then
      printf '%s' "${number}"
      return 0
    fi
  done
  return 0
}

# A merged pull request's merge commit. Empty when GitHub records none (a
# repository that squashes still records one; a pull request merged outside the
# merge queue that GitHub cannot attribute does not).
release_pull_request_merge_commit() { # <number>
  local number="${1:?missing pull request number}"
  local merged

  merged="$(
    "$(_release_pull_request_gh_bin)" pr view "${number}" \
      --json mergeCommit --jq '.mergeCommit.oid // empty' 2>/dev/null
  )" || merged=""
  printf '%s' "${merged}"
}

# Prove that a release's commit is the recorded release merge for its tag, and
# that the tree at that commit records the tag's version. This is the binding a
# recovery depends on: the re-created release targets the merge commit of the
# release pull request, so the lane can only fill it by acting on that commit.
#
# Prints one line of fact on success; names the reason on failure. `<prefix>` is
# the caller's message prefix, so the refusal arrives under the caller's name.
release_require_recorded_merge() { # <prefix> <tag> <base-branch> <commit>
  local prefix="${1:?missing prefix}"
  local tag="${2:?missing tag}"
  local base="${3:?missing base branch}"
  local commit="${4:?missing commit}"
  local version recorded number merge title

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
    echo "${prefix}: FAIL (${tag} names version ${version} but the tree at ${commit} records VERSION ${recorded}; the release's commit must be the merge commit whose tree Release Please versioned)" >&2
    return 1
  fi

  title="$(release_expected_pull_request_title "${base}" "${version}")"
  number="$(release_pull_request_number "${base}" "${version}")"
  if [[ -z "${number}" ]]; then
    echo "${prefix}: FAIL (no merged '${title}' pull request on ${base}; a release is the merge of its release pull request, and without that merge there is no release commit to bind)" >&2
    return 1
  fi

  merge="$(release_pull_request_merge_commit "${number}")"
  if [[ -z "${merge}" ]]; then
    echo "${prefix}: FAIL (pull request #${number} records no merge commit; the release cannot be bound to a commit GitHub does not name)" >&2
    return 1
  fi
  merge="$(printf '%s' "${merge}" | tr 'A-Z' 'a-z')"

  if [[ "${merge}" != "${commit}" ]]; then
    echo "${prefix}: FAIL (${tag} is bound to ${commit} but the recorded release merge for ${version} on ${base} is ${merge}, the merge commit of PR #${number}; refusing to act on a commit that is not the release merge)" >&2
    return 1
  fi

  printf 'recorded release merge for %s on %s is %s (PR #%s), whose tree records %s' \
    "${version}" "${base}" "${merge}" "${number}" "${recorded}"
}

# The targetCommitish of a release, resolved to a commit this checkout has.
release_target_commit() { # <target-commitish>
  local target="${1:?missing target commitish}"
  local resolved

  resolved="$(git rev-parse --verify --quiet "${target}^{commit}" 2>/dev/null || true)"
  if [[ -z "${resolved}" ]]; then
    resolved="$(git rev-parse --verify --quiet "${target}" 2>/dev/null || true)"
  fi
  printf '%s' "$(printf '%s' "${resolved}" | tr 'A-Z' 'a-z')"
}
