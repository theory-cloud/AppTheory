#!/usr/bin/env bash
# Purpose: decide which commit a publisher run acts on, and refuse a dispatch
# whose inputs cannot be reconciled with that commit before any release state is
# read.
#
# The publisher used to act on the run's own commit: a push head, or - for
# `workflow_dispatch` - the head of the ref the dispatch names. That is enough
# to re-run a publisher immediately after a failed publication and not enough
# for any later recovery, because a branch head moves. `workflow_dispatch` runs
# the workflow definition at the ref it is given, so the ref's head is the
# commit the run stands on, not the release being recovered: after a promotion,
# `premain`'s head is the promotion merge, classifying the promotion merge is
# generation phase, and the stranded RC release stays unpublished. A re-run does
# not help either - it reuses the workflow definition from the original run's
# commit.
#
# So a dispatch may name the recorded release merge with `release_commit`, and
# this script turns the dispatch inputs plus the run's head into the one commit
# the run acts on. It resolves and reconciles; it does not trust. That the named
# commit is the *recorded* merge of the generated release pull request remains
# scripts/classify-release-phase.sh's proof, run after this, on this output, and
# a commit that proof does not cover refuses before any state is touched.
#
# It never talks to the network: it validates the input shape, proves the commit
# is in this repository, and reconciles the tag input with that commit's
# recorded VERSION. Nothing here selects a *tag's* state.
#
# Usage:
#   scripts/resolve-release-commit.sh --channel prerelease|stable \
#     [--release-commit <sha>] [--tag-name <tag>] [--head <sha>] \
#     [--event-name push|workflow_dispatch]
#   scripts/resolve-release-commit.sh --self-test
#
# Prints the release commit on stdout (lowercase, 40 characters). Diagnostics go
# to stderr. Exit 1 for a malformed or unknown commit, for a push that names a
# commit, for a named commit that is not in this repository, or for a tag that
# disagrees with the named commit's VERSION.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

fail() {
  echo "resolve-release-commit: FAIL ($*)" >&2
  exit 1
}

usage() {
  fail "usage: $0 --channel <prerelease|stable> [--release-commit <sha>] [--tag-name <tag>] [--head <sha>] [--event-name <push|workflow_dispatch>]"
}

is_rc_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc(\.[0-9]+)?$ ]]
}

is_stable_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

lower() {
  printf '%s' "${1:-}" | tr 'A-Z' 'a-z'
}

self_test() {
  local tmp failures=0 fixture merge later other repo

  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN

  fixture="${tmp}/repo"
  mkdir -p "${fixture}/scripts"
  cp "${repo_root}/scripts/resolve-release-commit.sh" "${fixture}/scripts/resolve-release-commit.sh"
  cp "${repo_root}/scripts/read-version.sh" "${fixture}/scripts/read-version.sh"
  printf '7.10.0-rc\n' >"${fixture}/VERSION"

  (
    cd "${fixture}"
    git init -q
    git checkout -q -b premain
    git add -A
    git -c user.name="AppTheory Release Dispatch Control" \
      -c user.email="apptheory-release-dispatch@example.invalid" \
      commit -q -m "chore: the recorded release merge"
  )
  merge="$(git -C "${fixture}" rev-parse HEAD)"

  # A later commit on the same branch: after a promotion this is what the
  # dispatch ref's head is, and it is not a release merge.
  (
    cd "${fixture}"
    printf 'unrelated\n' >"${fixture}/PROMOTION"
    git add -A
    git -c user.name="AppTheory Release Dispatch Control" \
      -c user.email="apptheory-release-dispatch@example.invalid" \
      commit -q -m "chore: the promotion merge"
  )
  later="$(git -C "${fixture}" rev-parse HEAD)"
  other="cccccccccccccccccccccccccccccccccccccccc"

  resolve() {
    ( cd "${fixture}" && bash scripts/resolve-release-commit.sh "$@" )
  }

  expect() {
    local label="$1" wanted_status="$2" wanted_text="$3"
    shift 3
    local out status
    set +e
    out="$("$@" 2>&1)"
    status=$?
    set -e
    if [[ "${status}" != "${wanted_status}" ]]; then
      printf 'resolve-release-commit: self-test FAIL (%s; expected exit %s, got %s)\n' \
        "${label}" "${wanted_status}" "${status}" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
      return
    fi
    if [[ -n "${wanted_text}" && "${out}" != *"${wanted_text}"* ]]; then
      printf 'resolve-release-commit: self-test FAIL (%s; output missing [%s])\n' \
        "${label}" "${wanted_text}" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
      return
    fi
    echo "resolve-release-commit: self-test ${label} PASS"
  }

  # A dispatch may name the recorded release merge while the ref it runs at has
  # moved past it: that is the recovery the ref-head dispatch cannot express.
  expect "dispatch-names-the-recorded-merge" 0 "${merge}" \
    resolve --channel prerelease --release-commit "${merge}" --tag-name v7.10.0-rc \
      --head "${later}" --event-name workflow_dispatch
  expect "named-commit-is-not-the-ref-head" 0 "${merge}" \
    resolve --channel prerelease --release-commit "${merge}" --head "${later}" \
      --event-name workflow_dispatch
  expect "dispatch-without-a-named-commit-uses-the-ref-head" 0 "${later}" \
    resolve --channel prerelease --head "${later}" --event-name workflow_dispatch
  expect "push-acts-on-its-own-head" 0 "${merge}" \
    resolve --channel prerelease --head "${merge}" --event-name push

  # A push has no recovery input: its commit is the push head, never a caller's.
  expect "push-cannot-name-another-commit" 1 "names no release commit" \
    resolve --channel prerelease --release-commit "${merge}" --head "${later}" --event-name push

  # The input is a full commit, never an abbreviation and never a guess.
  expect "abbreviated-commit-refused" 1 "40-character commit SHA" \
    resolve --channel prerelease --release-commit "${merge:0:7}" --head "${later}" \
      --event-name workflow_dispatch
  expect "malformed-commit-refused" 1 "40-character commit SHA" \
    resolve --channel prerelease --release-commit "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" \
      --head "${later}" --event-name workflow_dispatch
  expect "empty-head-refused" 1 "no commit to act on" \
    resolve --channel prerelease --head "" --event-name push

  # A well-formed commit this repository does not have is not a release merge.
  expect "unknown-commit-refused" 1 "is not a commit in this repository" \
    resolve --channel prerelease --release-commit "${other}" --head "${later}" \
      --event-name workflow_dispatch

  # The two inputs must agree: the tag is the VERSION that commit records.
  expect "tag-disagrees-with-the-tree-refused" 1 "must agree" \
    resolve --channel prerelease --release-commit "${merge}" --tag-name v7.9.0-rc \
      --head "${later}" --event-name workflow_dispatch
  expect "tag-agreeing-with-the-tree-accepted" 0 "${merge}" \
    resolve --channel prerelease --release-commit "${merge}" --tag-name v7.10.0-rc \
      --head "${later}" --event-name workflow_dispatch

  # The lane shapes the tag: an RC tag is never published by the stable lane.
  expect "wrong-lane-tag-shape-refused" 1 "stable lane publishes" \
    resolve --channel stable --release-commit "${merge}" --tag-name v7.10.0-rc \
      --head "${later}" --event-name workflow_dispatch
  expect "unknown-channel-refused" 1 "usage:" \
    resolve --channel nightly --head "${merge}" --event-name push

  # Uppercase hex is the same commit, not a different one.
  expect "uppercase-commit-normalised" 0 "${merge}" \
    resolve --channel prerelease --release-commit "$(printf '%s' "${merge}" | tr 'a-f' 'A-F')" \
      --head "${later}" --event-name workflow_dispatch

  if ((failures > 0)); then
    echo "resolve-release-commit: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "resolve-release-commit: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

channel=""
release_commit=""
tag_name=""
head=""
event_name="${GITHUB_EVENT_NAME:-push}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --channel)
      channel="${2:-}"
      shift 2
      ;;
    --release-commit)
      release_commit="${2:-}"
      shift 2
      ;;
    --tag-name)
      tag_name="${2:-}"
      shift 2
      ;;
    --head)
      head="${2:-}"
      shift 2
      ;;
    --event-name)
      event_name="${2:-}"
      shift 2
      ;;
    --help | -h)
      sed -n '3,44p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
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

case "${event_name}" in
  push | workflow_dispatch) ;;
  *) fail "unsupported event ${event_name}; the publisher acts on a push and on a workflow_dispatch recovery" ;;
esac

if [[ -z "${head}" ]]; then
  head="${GITHUB_SHA:-}"
fi

if [[ "${event_name}" == "push" ]]; then
  # A push has no dispatch inputs, so anything here would be a caller overriding
  # the commit the push published.
  if [[ -n "${release_commit}" ]]; then
    fail "a push names no release commit (event push, release_commit ${release_commit}); a push publishes the commit it pushes, and naming another commit is a recovery dispatch"
  fi
  commit="${head}"
else
  # A dispatch naming no commit keeps its historical meaning: it is classified
  # at the head of the ref it runs at, which is only the recorded release merge
  # until that branch moves.
  commit="${release_commit:-${head}}"
fi

if [[ -z "${commit}" ]]; then
  fail "no commit to act on: the run head is unknown (pass --head or set GITHUB_SHA) and release_commit is empty"
fi
if [[ ! "${commit}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  if [[ -n "${release_commit}" ]]; then
    fail "release_commit ${release_commit} is not a full 40-character commit SHA; pass the exact recorded release merge commit (an abbreviated or malformed shorthand is refused, never expanded or guessed)"
  fi
  fail "the run head ${commit} is not a full 40-character commit SHA"
fi

commit="$(lower "${commit}")"

# The commit has to exist here: a dispatch may name a merge from an earlier
# fetch, and the publisher can only publish a tree it can check out.
if ! resolved="$(git rev-parse --verify --quiet "${commit}^{commit}" 2>/dev/null)"; then
  if [[ -n "${release_commit}" ]]; then
    fail "release_commit ${commit} is not a commit in this repository; the publisher only acts on the recorded release merge it can check out"
  fi
  fail "the run head ${commit} is not a commit in this repository"
fi
commit="$(lower "${resolved}")"

# The tag input keeps its meaning - which tag the run acts on - so it must be
# the tag that commit records. A tree that does not carry the tag's version was
# never built from it, whatever the dispatch says.
if [[ -n "${tag_name}" ]]; then
  if ! version="$(./scripts/read-version.sh --at "${commit}" 2>&1)"; then
    fail "the release commit ${commit} records no readable VERSION: ${version}"
  fi
  expected_tag="v${version}"
  if [[ "${tag_name}" != "${expected_tag}" ]]; then
    fail "the dispatch names tag ${tag_name} but the release commit ${commit} records VERSION ${version}: tag_name and release_commit must agree, or the publisher would publish a build that commit never produced"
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
  esac
fi

echo "${commit}"
