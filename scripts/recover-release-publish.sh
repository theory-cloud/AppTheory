#!/usr/bin/env bash
# Purpose: the release lanes' single recovery entry point. One script, called by
# both publishers, acting on the state classify-release-state.sh names.
#
# It exists because "rerun the publisher" is only a recovery if the run reaches
# a step that can act. The publisher's own postcondition knows which state the
# tag is in, so the recover step is conditioned on "release-please did not
# create the release" instead of on a state it cannot see, and this script is
# what that step runs:
#
#   published  verify   the release is already public: verify its immutable
#                       assets and both Go module refs, mutate nothing
#   draft      recover  upload every missing asset with --clobber, verify the
#                       exact uploaded set, publish, verify the closure
#   nothing    create   a dispatch naming the tag at the recorded release merge:
#                       create the tag there create-only, then the draft, the
#                       upload, the exact set, the publication and the closure
#   elsewhere  refuse   the tag or the release belongs to another commit
#
# It never publishes from a commit that is not the recorded release merge: the
# expected commit is the commit the run acts on - `RELEASE_COMMIT` when the
# publisher resolved one from a dispatch input, otherwise GITHUB_SHA - which
# classify-release-phase.sh already proved is the merge commit of the generated
# release PR. It also refuses to act unless the checkout stands on exactly that
# commit, so the tree that publishes is the tree being published, and it refuses
# a tag whose version is not the VERSION of the tree it runs on.
#
# This script is materialized from the workflow definition's tree, because a
# release it recovers may predate it. The tree it acts on is the release tree -
# the workspace, the commit the run stands on - and is never derived from this
# script's own path. Its siblings (the state machine, the tag creator, the
# publisher) travel with it from the definition tree; the facts it reads
# (`VERSION`, `HEAD`) come from the release tree.
#
# Usage:
#   scripts/recover-release-publish.sh <prerelease|stable> [tag]
#     [--expected-commit <sha>] [--release-tree <dir>] [--dry-run]
#   scripts/recover-release-publish.sh --self-test
#
# RELEASE_COMMIT: the commit this run acts on, set by the publisher from the
# workflow's resolved release commit (the `release_commit` dispatch input, or
# the run head). `--expected-commit` overrides it; GITHUB_SHA is the fallback.
#
# RELEASE_RECOVERY_ACTION (written to $GITHUB_ENV when the step runs hosted): the
# action this run took, so the publication-closure postcondition knows whether
# the release that exists is the one this run published.
#
# Diagnostics go to stderr. Exit 0 when the release reached (or already had) the
# published state; 1 when the state is refused or a recovery step failed.
set -euo pipefail

fail() {
  echo "recover-release-publish: FAIL ($*)" >&2
  exit 1
}

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
release_tree="${RELEASE_TREE:-${GITHUB_WORKSPACE:-$(pwd -P)}}"
if [[ ! -d "${release_tree}" ]]; then
  fail "the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE"
fi
release_tree="$(cd "${release_tree}" && pwd -P)"

usage() {
  fail "usage: $0 <prerelease|stable> [tag] [--expected-commit <sha>] [--release-tree <dir>] [--dry-run]"
}

is_rc_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+-rc(\.[0-9]+)?$ ]]
}

is_stable_tag() {
  [[ "${1:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

# The dry run is what the reachability control executes: it performs the real
# observation and the real decision for the state, and prints the actions the
# published run would take, without mutating a ref or a release.
classify_state() {
  "${script_dir}/classify-release-state.sh" \
    --tag "${tag}" \
    --expected-commit "${expected_commit}" \
    --event-name "${event_name}" \
    --repo "${repo}"
}

self_test() {
  local tmp failures=0 channel expected_tag version

  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN
  mkdir -p "${tmp}/bin"

  # The fixture is a repository carrying this script, the state machine and the
  # version reader, so the dry run exercises the real decision with a stub gh.
  cat >"${tmp}/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *"release view"*)
    if [[ "$*" == *"--json assets"* ]]; then
      printf '%s\n' "${STUB_ASSETS}"
      exit 0
    fi
    case "${STUB_RELEASE}" in
      absent) echo "release not found" >&2; exit 1 ;;
      *) printf '%s\n' "${STUB_RELEASE}" ;;
    esac
    ;;
  *"release download"*)
    download_dir=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "--dir" ]]; then
        download_dir="${2:-}"
        shift
      fi
      shift
    done
    printf '%s\n' "${STUB_MANIFEST}" >"${download_dir}/SHA256SUMS.txt"
    ;;
  *"git/ref/tags/"*)
    case "${STUB_TAG}" in
      absent) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      *) printf 'commit %s\n' "${STUB_TAG}" ;;
    esac
    ;;
  *)
    echo "stub gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
STUB
  chmod +x "${tmp}/bin/gh"

  for channel in prerelease stable; do
    if [[ "${channel}" == "prerelease" ]]; then
      version="7.10.0-rc"
      expected_tag="v7.10.0-rc"
    else
      version="7.10.0"
      expected_tag="v7.10.0"
    fi

    fixture="${tmp}/${channel}"
    mkdir -p "${fixture}/scripts"
    printf '%s\n' "${version}" >"${fixture}/VERSION"
    cp "${script_dir}/recover-release-publish.sh" "${fixture}/scripts/recover-release-publish.sh"
    cp "${script_dir}/classify-release-state.sh" "${fixture}/scripts/classify-release-state.sh"
    cp "${script_dir}/read-version.sh" "${fixture}/scripts/read-version.sh"

    # The recovery publishes the commit it stands on, so the fixture is a real
    # checkout and the expected commit is the commit it is on. A second commit
    # stands in for the later head a dispatch ref carries after a promotion.
    (
      cd "${fixture}"
      git init -q
      git add -A
      git -c user.name="AppTheory Release Recovery Control" \
        -c user.email="apptheory-release-recovery@example.invalid" \
        commit -q -m "chore: fixture at ${version}"
    )
    expected="$(git -C "${fixture}" rev-parse HEAD)"
    (
      cd "${fixture}"
      printf '%s\n' "later" >"${fixture}/LATER"
      git add -A
      git -c user.name="AppTheory Release Recovery Control" \
        -c user.email="apptheory-release-recovery@example.invalid" \
        commit -q -m "chore: the later dispatch ref head"
    )
    later="$(git -C "${fixture}" rev-parse HEAD)"
    git -C "${fixture}" checkout -q "${expected}"

    # A published release is classified against the build its own checksum
    # sidecar records, so the fixture carries both.
    wheel="apptheory-${version}-py3-none-any.whl"
    published_assets="${wheel}"$'\n'"SHA256SUMS.txt"
    published_manifest="0000000000000000000000000000000000000000000000000000000000000000  ${wheel}"

    run_dry() {
      local event="$1" release="$2" tag_state="$3"
      local assets="${4:-${published_assets}}" manifest="${5:-${published_manifest}}"
      (
        cd "${fixture}"
        PATH="${tmp}/bin:${PATH}" \
          STUB_RELEASE="${release}" \
          STUB_TAG="${tag_state}" \
          STUB_ASSETS="${assets}" \
          STUB_MANIFEST="${manifest}" \
          GITHUB_EVENT_NAME="${event}" \
          GITHUB_SHA="${expected}" \
          RELEASE_COMMIT="${expected}" \
          GITHUB_REPOSITORY="theory-cloud/AppTheory" \
          env -u GITHUB_WORKSPACE -u RELEASE_TREE -u GITHUB_ENV \
          RELEASE_TREE="${fixture}" \
          bash scripts/recover-release-publish.sh "${channel}" "${expected_tag}" \
            --expected-commit "${expected}" --release-tree "${fixture}" --dry-run
      )
    }

    expect() {
      local label="$1" expected_status="$2" expected_text="$3"
      shift 3
      local out status
      set +e
      out="$("$@" 2>&1)"
      status=$?
      set -e
      if [[ "${status}" != "${expected_status}" ]]; then
        echo "recover-release-publish: self-test FAIL (${channel} ${label}; expected exit ${expected_status}, got ${status})" >&2
        printf '%s\n' "${out}" >&2
        failures=$((failures + 1))
        return
      fi
      if [[ "${out}" != *"${expected_text}"* ]]; then
        printf 'recover-release-publish: self-test FAIL (%s %s; output missing [%s])\n' "${channel}" "${label}" "${expected_text}" >&2
        printf '%s\n' "${out}" >&2
        failures=$((failures + 1))
        return
      fi
      echo "recover-release-publish: self-test ${channel} ${label} PASS"
    }

    local draft_release published_release
    draft_release='{"isDraft":true,"isPrerelease":false,"targetCommitish":"'${expected}'"}'
    published_release='{"isDraft":false,"isPrerelease":true,"targetCommitish":"'${expected}'"}'
    other="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"

    expect "draft-recovers" 0 "state=draft action=recover" run_dry push "${draft_release}" "${expected}"
    expect "draft-recovery-is-reachable-from-a-rerun" 0 "would upload every missing asset" \
      run_dry push "${draft_release}" "${expected}"
    expect "published-verifies" 0 "state=published action=verify" \
      run_dry push "${published_release}" "${expected}"
    # A published release that is not the build it published with is a named dead
    # end: nothing can complete or correct an immutable release, so the recovery
    # refuses instead of attempting a repair it could never perform.
    expect "published-damaged-refuses-by-name" 1 "state=published-damaged action=refuse" \
      run_dry push "${published_release}" "${expected}" "SHA256SUMS.txt"
    expect "published-damaged-names-the-forward-recovery" 1 \
      "recover forward by cutting a new version through the release train" \
      run_dry push "${published_release}" "${expected}" "SHA256SUMS.txt"
    expect "nothing-needs-a-dispatch" 1 "state=nothing action=refuse" \
      run_dry push absent absent
    expect "nothing-creates-only-on-a-dispatch" 0 "would create the tag" \
      run_dry workflow_dispatch absent absent
    expect "tag-elsewhere-refuses" 1 "state=elsewhere action=refuse" \
      run_dry push absent "${other}"
    expect "tag-elsewhere-names-both-commits" 1 "${other}" \
      run_dry push absent "${other}"

    # A dispatch at a later head, naming the recorded merge and standing on it:
    # the state of the tag is the merge's state, and the run acts on the merge.
    run_dry_named() {
      local stand="$1" named="$2" event="$3" release="$4" tag_state="$5"
      local status=0
      (
        cd "${fixture}"
        git checkout -q "${stand}"
        PATH="${tmp}/bin:${PATH}" \
          STUB_RELEASE="${release}" \
          STUB_TAG="${tag_state}" \
          GITHUB_EVENT_NAME="${event}" \
          GITHUB_SHA="${later}" \
          RELEASE_COMMIT="${named}" \
          GITHUB_REPOSITORY="theory-cloud/AppTheory" \
          env -u GITHUB_WORKSPACE -u RELEASE_TREE -u GITHUB_ENV \
          RELEASE_TREE="${fixture}" \
          bash scripts/recover-release-publish.sh "${channel}" "${expected_tag}" \
            --release-tree "${fixture}" --dry-run
      ) || status=$?
      git -C "${fixture}" checkout -q "${expected}" || true
      return "${status}"
    }

    expect "dispatch-at-a-later-head-recovers-the-named-merge" 0 \
      "would create the tag ${expected_tag} at ${expected}" \
      run_dry_named "${expected}" "${expected}" workflow_dispatch absent absent

    # Naming a commit is not a way around the checkout: a run standing on another
    # commit publishes nothing, because the tree it would publish is not that merge.
    expect "a-later-checkout-cannot-publish-the-named-merge" 1 \
      "is not the recorded release merge" \
      run_dry_named "${later}" "${expected}" workflow_dispatch absent absent

    # A tag that is not this tree's VERSION is never published, whatever the
    # state says: the publisher would otherwise tag a tree it did not build from.
    set +e
    out="$(
      cd "${fixture}" && PATH="${tmp}/bin:${PATH}" STUB_RELEASE="${draft_release}" \
        STUB_TAG="${expected}" GITHUB_EVENT_NAME=push GITHUB_SHA="${expected}" \
        GITHUB_REPOSITORY="theory-cloud/AppTheory" \
        env -u GITHUB_WORKSPACE -u RELEASE_TREE -u GITHUB_ENV \
        RELEASE_TREE="${fixture}" \
        bash scripts/recover-release-publish.sh "${channel}" "v9.9.9" \
          --expected-commit "${expected}" --release-tree "${fixture}" --dry-run 2>&1
    )"
    status=$?
    set -e
    if [[ "${status}" != "1" || "${out}" != *"does not carry"* ]]; then
      echo "recover-release-publish: self-test FAIL (${channel} mismatched-tag; a tag whose version is not this tree's VERSION must be refused)" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
    else
      echo "recover-release-publish: self-test ${channel} mismatched-tag PASS"
    fi

    # A dispatch that names no recorded merge is refused before any state is read.
    set +e
    out="$(
      cd "${fixture}" && PATH="${tmp}/bin:${PATH}" STUB_RELEASE="${draft_release}" \
        STUB_TAG="${expected}" GITHUB_EVENT_NAME=push GITHUB_SHA="" \
        GITHUB_REPOSITORY="theory-cloud/AppTheory" \
        env -u GITHUB_WORKSPACE -u RELEASE_TREE -u GITHUB_ENV \
        RELEASE_TREE="${fixture}" \
        bash scripts/recover-release-publish.sh "${channel}" "${expected_tag}" \
          --release-tree "${fixture}" --dry-run 2>&1
    )"
    status=$?
    set -e
    if [[ "${status}" != "1" || "${out}" != *"recorded release merge"* ]]; then
      echo "recover-release-publish: self-test FAIL (${channel} unrecorded-commit; an unknown recorded merge must be refused)" >&2
      printf '%s\n' "${out}" >&2
      failures=$((failures + 1))
    else
      echo "recover-release-publish: self-test ${channel} unrecorded-commit PASS"
    fi
  done

  if (( failures > 0 )); then
    echo "recover-release-publish: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "recover-release-publish: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  self_test
  exit $?
fi

channel="${1:-}"
[[ -n "${channel}" ]] || usage
shift
case "${channel}" in
  prerelease | stable) ;;
  *) fail "unknown channel ${channel}; the publisher recovers the prerelease or stable lane, never a caller-supplied one" ;;
esac

tag=""
expected_commit="${RELEASE_COMMIT:-${GITHUB_SHA:-}}"
event_name="${GITHUB_EVENT_NAME:-push}"
repo="${GITHUB_REPOSITORY:-}"
dry_run=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --expected-commit)
      expected_commit="${2:-}"
      shift 2
      ;;
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    --dry-run)
      dry_run=true
      shift
      ;;
    --help | -h)
      sed -n '3,30p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    -*)
      fail "unknown option $1"
      ;;
    *)
      if [[ -n "${tag}" ]]; then
        usage
      fi
      tag="$1"
      shift
      ;;
  esac
done

expected_tag="v$(cd "${release_tree}" && ./scripts/read-version.sh)"
if [[ -z "${tag}" ]]; then
  tag="${expected_tag}"
fi

if [[ "${tag}" != "${expected_tag}" ]]; then
  fail "the requested tag ${tag} is not this tree's ${expected_tag}: the tree does not carry ${tag#v}, so publishing it would tag a build this merge never produced"
fi

case "${channel}" in
  prerelease)
    is_rc_tag "${tag}" || fail "the prerelease lane publishes an RC tag; ${tag} is not RC-shaped"
    ;;
  stable)
    is_stable_tag "${tag}" || fail "the stable lane publishes a stable tag; ${tag} is not stable-shaped"
    ;;
esac

if [[ ! "${expected_commit}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  fail "the recorded release merge commit is unknown (${expected_commit:-<empty>}); the recovery runs only at the merge commit of the generated release pull request"
fi
expected_commit="$(printf '%s' "${expected_commit}" | tr 'A-Z' 'a-z')"

# The publisher publishes the tree it stands on, so the checkout must be the
# commit it acts on. On a push those are the same commit by construction; on a
# recovery dispatch the commit is named by the input and checked out by the job,
# and this is what keeps the named commit and the checked-out tree from
# diverging.
if ! head_commit="$(git -C "${release_tree}" rev-parse HEAD 2>/dev/null)"; then
  fail "this is not a git checkout of ${expected_commit}; the recovery publishes the commit it stands on"
fi
head_commit="$(printf '%s' "${head_commit}" | tr 'A-Z' 'a-z')"
if [[ "${head_commit}" != "${expected_commit}" ]]; then
  fail "the checked-out commit ${head_commit} is not the recorded release merge ${expected_commit}: the run must check the named commit out (actions/checkout ref) before the recovery acts on it"
fi

state_line="$(classify_state)" || exit 1
printf '%s\n' "${state_line}" >&2
read -r state action <<<"${state_line}"

echo "recover-release-publish: state=${state} action=${action} tag=${tag} commit=${expected_commit} channel=${channel}"

# The publication-closure postcondition pairs the release that exists with the
# templates that shipped. It has to know whether this run is the one that
# published that release: `create` and `recover` publish it, `verify` only looks
# at a release an earlier run published.
if [[ -n "${GITHUB_ENV:-}" ]]; then
  printf 'RELEASE_RECOVERY_ACTION=%s\n' "${action}" >>"${GITHUB_ENV}"
fi

case "${state} ${action}" in
  "published verify")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=published; would verify ${tag} immutable assets and both Go module refs, and mutate nothing)"
      exit 0
    fi
    "${script_dir}/publish-release-assets.sh" "${tag}" --release-tree "${release_tree}"
    ;;
  "draft recover")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=draft; would upload every missing asset of ${tag} with --clobber, verify the exact uploaded set, publish, and verify the closure)"
      exit 0
    fi
    "${script_dir}/publish-release-assets.sh" "${tag}" --release-tree "${release_tree}"
    ;;
  "nothing create")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=nothing; would create the tag ${tag} at ${expected_commit} create-only, then the draft, then upload and publish)"
      exit 0
    fi
    "${script_dir}/publish-release-tag.sh" "${tag}" "${expected_commit}" --release-tree "${release_tree}"
    "${script_dir}/publish-release-assets.sh" "${tag}" --release-tree "${release_tree}"
    ;;
  "published-damaged refuse")
    # The state machine already refused with the action named; this is the belt
    # to its braces. A published release is immutable, so there is nothing here
    # to repair and nothing is touched.
    fail "state=published-damaged: ${tag} is published and its asset set is not the build it published with. A published GitHub Release cannot be completed or corrected, so this run publishes nothing: recover forward by cutting a new version through the release train"
    ;;
  *)
    # classify-release-state.sh already refused with the commits named; this is
    # the belt to its braces, so an unexpected line cannot publish anything.
    fail "the state machine returned [${state_line}]; the publisher has no action for it and publishes nothing"
    ;;
esac

echo "recover-release-publish: PASS (${tag} at ${expected_commit}, channel ${channel})"
