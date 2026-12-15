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
# expected commit is the caller's GITHUB_SHA, which classify-release-phase.sh
# already proved is the merge commit of the generated release PR, and this
# script refuses a tag whose version is not the VERSION of the tree it runs on.
#
# Usage:
#   scripts/recover-release-publish.sh <prerelease|stable> [tag]
#     [--expected-commit <sha>] [--dry-run]
#   scripts/recover-release-publish.sh --self-test
#
# Diagnostics go to stderr. Exit 0 when the release reached (or already had) the
# published state; 1 when the state is refused or a recovery step failed.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

fail() {
  echo "recover-release-publish: FAIL ($*)" >&2
  exit 1
}

usage() {
  fail "usage: $0 <prerelease|stable> [tag] [--expected-commit <sha>] [--dry-run]"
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
  scripts/classify-release-state.sh \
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
    case "${STUB_RELEASE}" in
      absent) echo "release not found" >&2; exit 1 ;;
      *) printf '%s\n' "${STUB_RELEASE}" ;;
    esac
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
    cp "${repo_root}/scripts/recover-release-publish.sh" "${fixture}/scripts/recover-release-publish.sh"
    cp "${repo_root}/scripts/classify-release-state.sh" "${fixture}/scripts/classify-release-state.sh"
    cp "${repo_root}/scripts/read-version.sh" "${fixture}/scripts/read-version.sh"

    expected="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    run_dry() {
      local event="$1" release="$2" tag_state="$3"
      (
        cd "${fixture}"
        PATH="${tmp}/bin:${PATH}" \
          STUB_RELEASE="${release}" \
          STUB_TAG="${tag_state}" \
          GITHUB_EVENT_NAME="${event}" \
          GITHUB_SHA="${expected}" \
          GITHUB_REPOSITORY="theory-cloud/AppTheory" \
          bash scripts/recover-release-publish.sh "${channel}" "${expected_tag}" \
            --expected-commit "${expected}" --dry-run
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
    expect "nothing-needs-a-dispatch" 1 "state=nothing action=refuse" \
      run_dry push absent absent
    expect "nothing-creates-only-on-a-dispatch" 0 "would create the tag" \
      run_dry workflow_dispatch absent absent
    expect "tag-elsewhere-refuses" 1 "state=elsewhere action=refuse" \
      run_dry push absent "${other}"
    expect "tag-elsewhere-names-both-commits" 1 "${other}" \
      run_dry push absent "${other}"

    # A tag that is not this tree's VERSION is never published, whatever the
    # state says: the publisher would otherwise tag a tree it did not build from.
    set +e
    out="$(
      cd "${fixture}" && PATH="${tmp}/bin:${PATH}" STUB_RELEASE="${draft_release}" \
        STUB_TAG="${expected}" GITHUB_EVENT_NAME=push GITHUB_SHA="${expected}" \
        GITHUB_REPOSITORY="theory-cloud/AppTheory" \
        bash scripts/recover-release-publish.sh "${channel}" "v9.9.9" \
          --expected-commit "${expected}" --dry-run 2>&1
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
        bash scripts/recover-release-publish.sh "${channel}" "${expected_tag}" --dry-run 2>&1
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
expected_commit="${GITHUB_SHA:-}"
event_name="${GITHUB_EVENT_NAME:-push}"
repo="${GITHUB_REPOSITORY:-}"
dry_run=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --expected-commit)
      expected_commit="${2:-}"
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

expected_tag="v$(./scripts/read-version.sh)"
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
if [[ -n "${GITHUB_SHA:-}" ]] && [[ "${expected_commit}" != "$(printf '%s' "${GITHUB_SHA}" | tr 'A-Z' 'a-z')" ]]; then
  fail "--expected-commit ${expected_commit} is not this run's recorded merge ${GITHUB_SHA}"
fi

state_line="$(classify_state)" || exit 1
printf '%s\n' "${state_line}" >&2
read -r state action <<<"${state_line}"

echo "recover-release-publish: state=${state} action=${action} tag=${tag} commit=${expected_commit} channel=${channel}"

case "${state} ${action}" in
  "published verify")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=published; would verify ${tag} immutable assets and both Go module refs, and mutate nothing)"
      exit 0
    fi
    scripts/publish-release-assets.sh "${tag}"
    ;;
  "draft recover")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=draft; would upload every missing asset of ${tag} with --clobber, verify the exact uploaded set, publish, and verify the closure)"
      exit 0
    fi
    scripts/publish-release-assets.sh "${tag}"
    ;;
  "nothing create")
    if [[ "${dry_run}" == "true" ]]; then
      echo "recover-release-publish: DRY-RUN (state=nothing; would create the tag ${tag} at ${expected_commit} create-only, then the draft, then upload and publish)"
      exit 0
    fi
    scripts/publish-release-tag.sh "${tag}" "${expected_commit}"
    scripts/publish-release-assets.sh "${tag}"
    ;;
  *)
    # classify-release-state.sh already refused with the commits named; this is
    # the belt to its braces, so an unexpected line cannot publish anything.
    fail "the state machine returned [${state_line}]; the publisher has no action for it and publishes nothing"
    ;;
esac

echo "recover-release-publish: PASS (${tag} at ${expected_commit}, channel ${channel})"
