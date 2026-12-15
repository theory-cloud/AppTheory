#!/usr/bin/env bash
# Purpose: reconcile the two dispatch inputs with the tree the run stands on.
#
# `release_commit` names which commit the run acts on, and the job checks that
# commit out; `tag_name` names which tag the recovery acts on. The tag must be
# the VERSION that commit records - a tree that does not carry the tag's version
# was never built from it, whatever the dispatch says - and each lane publishes
# only its own tag shape.
#
# This runs against the release tree - the commit the run acts on - before
# release-please runs and before the publisher's postcondition reads any release
# state, so a dispatch whose two inputs disagree refuses by name and creates
# nothing. The VERSION is read with the release tree's own scripts/
# read-version.sh, the one version reader: that file is a declared input of the
# build gates, whose records are produced per environment, so it is not modified
# to serve this - the comparison is made here instead, at the tree whose version
# is being claimed.
#
# The script itself is materialized from the workflow definition's tree, which is
# a different tree: the definition carries this publisher, the release commit
# carries the VERSION. The release tree is therefore never derived from this
# script's own path - it is the workspace, passed as --release-tree or
# GITHUB_WORKSPACE.
#
# Usage:
#   scripts/verify-release-dispatch-inputs.sh --channel prerelease|stable \
#     [--tag-name <tag>] [--release-tree <dir>]
#   scripts/verify-release-dispatch-inputs.sh --self-test
#
# Prints the tag this run acts on (the input, or the tree's own tag when the
# dispatch named none). Exit 1 for a tag the tree does not carry, or for a tag
# of another lane's shape.
set -euo pipefail

fail() {
  echo "release-dispatch-inputs: FAIL ($*)" >&2
  exit 1
}

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
release_tree="${RELEASE_TREE:-${GITHUB_WORKSPACE:-$(pwd -P)}}"
release_tree="$(cd "${release_tree}" 2>/dev/null && pwd -P)" || release_tree=""
if [[ -z "${release_tree}" ]]; then
  fail "the release tree is unknown; pass --release-tree or set GITHUB_WORKSPACE"
fi

usage() {
  fail "usage: $0 --channel <prerelease|stable> [--tag-name <tag>] [--release-tree <dir>]"
}

is_rc_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc(\.[0-9]+)?$ ]]
}

is_stable_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

agree() {
  local channel="$1" tag_name="$2" expected_tag

  if ! expected_tag="v$(cd "${release_tree}" && ./scripts/read-version.sh)"; then
    fail "the tree records no readable VERSION, so no tag can be reconciled with it"
  fi

  if [[ -z "${tag_name}" ]]; then
    # A dispatch that names no tag acts on the tree's own tag, exactly as a
    # push does; nothing to reconcile.
    tag_name="${expected_tag}"
  elif [[ "${tag_name}" != "${expected_tag}" ]]; then
    fail "the dispatch names tag ${tag_name} but this release commit records VERSION ${expected_tag#v}: tag_name and release_commit must agree, or the publisher would publish a build that commit never produced"
  fi

  case "${channel}" in
    prerelease)
      is_rc_tag "${tag_name}" ||
        fail "the prerelease lane publishes RC tags; ${tag_name} is not RC-shaped"
      ;;
    stable)
      is_stable_tag "${tag_name}" ||
        fail "the stable lane publishes stable tags; ${tag_name} is not stable-shaped"
      ;;
    *)
      usage
      ;;
  esac

  echo "${tag_name}"
}

self_test() {
  local tmp failures=0 tree bare channel version tag

  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN

  expect() {
    local label="$1" wanted_status="$2" wanted_text="$3"
    shift 3
    local out status
    set +e
    out="$("$@" 2>&1)"
    status=$?
    set -e
    if [[ "${status}" != "${wanted_status}" ]]; then
      printf 'release-dispatch-inputs: self-test FAIL (%s; expected exit %s, got %s)\n' \
        "${label}" "${wanted_status}" "${status}" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
      return
    fi
    if [[ -n "${wanted_text}" && "${out}" != *"${wanted_text}"* ]]; then
      printf 'release-dispatch-inputs: self-test FAIL (%s; output missing [%s])\n' \
        "${label}" "${wanted_text}" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
      return
    fi
    echo "release-dispatch-inputs: self-test ${label} PASS"
  }

  # Every fixture owns its release tree explicitly: a self-test that inherits the
  # runner\'s GITHUB_WORKSPACE would read the workspace\'s VERSION instead of the
  # fixture\'s and pass locally while failing in CI.
  run_in() {
    local dir="$1"
    shift
    ( cd "${dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE \
      bash scripts/verify-release-dispatch-inputs.sh --release-tree "${dir}" "$@" )
  }

  for channel in prerelease stable; do
    if [[ "${channel}" == "prerelease" ]]; then
      version="7.10.0-rc"
      tag="v7.10.0-rc"
    else
      version="7.10.0"
      tag="v7.10.0"
    fi

    tree="${tmp}/${channel}"
    mkdir -p "${tree}/scripts"
    printf '%s\n' "${version}" >"${tree}/VERSION"
    cp "${script_dir}/verify-release-dispatch-inputs.sh" \
      "${tree}/scripts/verify-release-dispatch-inputs.sh"
    cp "${script_dir}/read-version.sh" "${tree}/scripts/read-version.sh"

    # The two inputs agree with the tree the run checked out.
    expect "${channel} matching-tag-agrees" 0 "${tag}" \
      run_in "${tree}" --channel "${channel}" --tag-name "${tag}"
    # A dispatch naming no tag acts on the tree's own tag, as a push does.
    expect "${channel} no-tag-uses-the-tree" 0 "${tag}" \
      run_in "${tree}" --channel "${channel}" --tag-name ""
    # A tag this tree does not carry is refused by name, before anything runs.
    expect "${channel} disagreeing-tag-refused" 1 "must agree" \
      run_in "${tree}" --channel "${channel}" --tag-name "v0.0.1"
    expect "${channel} disagreeing-tag-names-the-tree-version" 1 "${tag#v}" \
      run_in "${tree}" --channel "${channel}" --tag-name "v0.0.1"
    # A lane publishes only its own tag shape, whatever the tag agrees with.
    if [[ "${channel}" == "prerelease" ]]; then
      expect "${channel} wrong-lane-shape-refused" 1 "the stable lane publishes stable tags" \
        run_in "${tree}" --channel stable --tag-name "${tag}"
    else
      expect "${channel} wrong-lane-shape-refused" 1 "the prerelease lane publishes RC tags" \
        run_in "${tree}" --channel prerelease --tag-name "${tag}"
    fi
  done

  expect "unknown-channel-refused" 1 "usage:" \
    run_in "${tmp}/stable" --channel nightly --tag-name v7.10.0

  # A tree with no VERSION cannot carry any tag, so nothing is reconciled.
  bare="${tmp}/noversion"
  mkdir -p "${bare}/scripts"
  cp "${script_dir}/verify-release-dispatch-inputs.sh" \
    "${bare}/scripts/verify-release-dispatch-inputs.sh"
  cp "${script_dir}/read-version.sh" "${bare}/scripts/read-version.sh"
  expect "missing-version-refused" 1 "no readable VERSION" \
    run_in "${bare}" --channel prerelease --tag-name v7.10.0-rc

  # Two trees: this script is materialized from the definition tree (whose
  # VERSION is the workspace's, here 7.9.0) and the release it judges is another
  # commit (here 7.10.0-rc). The tag is judged against the RELEASE tree's VERSION,
  # so the release tree's tag agrees even though the definition tree records a
  # different version - and a tag that matches only the definition tree refuses.
  definition="${tmp}/definition"
  mkdir -p "${definition}/scripts"
  printf '7.9.0\n' >"${definition}/VERSION"
  cp "${script_dir}/verify-release-dispatch-inputs.sh" \
    "${definition}/scripts/verify-release-dispatch-inputs.sh"
  cp "${script_dir}/read-version.sh" "${definition}/scripts/read-version.sh"

  run_from_definition() {
    local release_dir="$1"
    shift
    (
      cd "${definition}" &&
        env -u GITHUB_WORKSPACE -u RELEASE_TREE \
          bash scripts/verify-release-dispatch-inputs.sh --release-tree "${release_dir}" "$@"
    )
  }

  expect "definition-tree-runs-against-the-release-tree" 0 "v7.10.0-rc" \
    run_from_definition "${tmp}/prerelease" --channel prerelease --tag-name v7.10.0-rc
  expect "a-tag-only-the-definition-records-refuses" 1 "must agree" \
    run_from_definition "${tmp}/prerelease" --channel prerelease --tag-name v7.9.0
  expect "the-refusal-names-the-release-trees-version" 1 "records VERSION 7.10.0-rc" \
    run_from_definition "${tmp}/prerelease" --channel prerelease --tag-name v7.9.0

  if ((failures > 0)); then
    echo "release-dispatch-inputs: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "release-dispatch-inputs: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

channel=""
tag_name=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      channel="${2:-}"
      shift 2
      ;;
    --tag-name)
      tag_name="${2:-}"
      shift 2
      ;;
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    --help | -h)
      sed -n '3,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

case "${channel}" in
  prerelease | stable) ;;
  *) usage ;;
esac

if [[ ! -d "${release_tree}" ]]; then
  fail "the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE"
fi
release_tree="$(cd "${release_tree}" && pwd -P)"

agree "${channel}" "${tag_name}"
