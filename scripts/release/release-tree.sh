#!/usr/bin/env bash
# Purpose: the guard that says "this is the release tree, standing on the release
#          commit, and it is disposable" - in one place, for the two callers that
#          need it.
#
# A publication runs on two trees whenever the release commit is not the commit
# the run stands at (a recovery dispatch, where release-please re-created the
# release at the merged release pull request's merge commit):
#
#   the release tree       the commit the release is bound to. It supplies every
#                          *fact* about the release: `VERSION`, `SOURCE_DATE_EPOCH`,
#                          the source that is built, the records the evidence
#                          preflight verifies, and the bytes that are published.
#   the lane's own tree    `github.sha`, materialized outside the workspace
#                          (`RELEASE_DEFINITION_DIR`). It supplies the scripts,
#                          because the release merge may predate every script the
#                          repair added - the RC at f2bedd64 carries none of them.
#
# What must never weaken is the property the build depends on: it clears `dist/`,
# so it must stand on the release commit and nowhere else, in a workspace the
# runner owns and will discard, with no file the commit does not carry. That is
# this function. `scripts/verify-release-tree.sh` runs it as its own workflow step
# (so the rehearsal executes it), and `scripts/build-release-assets.sh` runs it
# again immediately before it builds - one rule, two entry points, never two
# implementations.
#
# Sourced, not executed: `source scripts/lib/release-tree.sh`.
#
# It lives in `scripts/release/` rather than `scripts/lib/` on purpose: the gates that
# own the build, unit, contract-test, consumer-install and examples inputs declare
# `scripts/lib/` as theirs, and a library only the release lane reads must not
# re-scope five unrelated records every time the lane changes.
#
# shellcheck shell=bash

release_tree_require() { # <prefix> <tree> <release-commit> <version>
  local prefix="${1:?missing prefix}"
  local tree="${2:?missing release tree}"
  local release_commit="${3:?missing release commit}"
  local version="${4:?missing version}"
  local tree_real workspace_real head dirty recorded

  [[ -d "${tree}" ]] || {
    echo "${prefix}: FAIL (${tree} is not a directory; the release tree is a checkout of the release commit)" >&2
    return 1
  }
  tree_real="$(cd "${tree}" && pwd -P)"
  release_commit="$(printf '%s' "${release_commit}" | tr 'A-Z' 'a-z')"

  # A publication clears its output directory, so it never runs in a checkout that
  # may persist: the workspace must belong to a hosted runner. Nothing here starts
  # a container, so the check stays a property of the environment, not a new
  # dependency.
  if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
    echo "${prefix}: FAIL (${tree_real} is not a hosted runner workspace; a publication clears its output directory, so it never runs in a checkout that may persist. Build from the release workflow, or export the release commit with 'git archive' into a throwaway directory and build there)" >&2
    return 1
  fi
  if [[ -n "${GITHUB_WORKSPACE:-}" ]]; then
    workspace_real="$(cd "${GITHUB_WORKSPACE}" 2>/dev/null && pwd -P)" || workspace_real=""
    if [[ -z "${workspace_real}" ]]; then
      echo "${prefix}: FAIL (GITHUB_WORKSPACE ${GITHUB_WORKSPACE} is not a directory)" >&2
      return 1
    fi
    case "${tree_real}" in
      "${workspace_real}" | "${workspace_real}"/*) ;;
      *)
        echo "${prefix}: FAIL (${tree_real} is outside the runner's own workspace ${workspace_real}; the release tree is the workspace the runner hands this job and discards)" >&2
        return 1
        ;;
    esac
  fi

  head="$(git -C "${tree_real}" rev-parse HEAD 2>/dev/null || true)"
  if [[ -z "${head}" ]]; then
    echo "${prefix}: FAIL (${tree_real} is not a git checkout, so it cannot be shown to stand on the release commit)" >&2
    return 1
  fi
  head="$(printf '%s' "${head}" | tr 'A-Z' 'a-z')"
  if [[ "${head}" != "${release_commit}" ]]; then
    echo "${prefix}: FAIL (the release tree stands on ${head} but the release is bound to ${release_commit}; the build and the published bytes are of the commit the release names, not of the head the run stands at)" >&2
    return 1
  fi

  dirty="$(git -C "${tree_real}" status --porcelain=v1 --untracked-files=normal)"
  if [[ -n "${dirty}" ]]; then
    echo "${prefix}: FAIL (the release tree carries modified or untracked files a publication must not delete: $(printf '%s' "${dirty}" | head -n 5 | tr '\n' ' '))" >&2
    return 1
  fi

  if [[ ! -f "${tree_real}/VERSION" ]]; then
    echo "${prefix}: FAIL (the release tree ${release_commit} has no VERSION, so it is not a release tree)" >&2
    return 1
  fi
  recorded="$(cd "${tree_real}" && ./scripts/read-version.sh 2>/dev/null)" || {
    echo "${prefix}: FAIL (the release tree's own scripts/read-version.sh could not read its version)" >&2
    return 1
  }
  if [[ "${recorded}" != "${version}" ]]; then
    echo "${prefix}: FAIL (the release tree records ${recorded} but the release is ${version}; the tree being published is the tree Release Please versioned)" >&2
    return 1
  fi

  printf 'the release tree is %s (release commit %s), clean, recording %s\n' \
    "${tree_real}" "${release_commit}" "${recorded}"
}
