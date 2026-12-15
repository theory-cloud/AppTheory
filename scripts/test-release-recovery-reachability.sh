#!/usr/bin/env bash
# Purpose: prove the publisher's recovery is *reachable*, on both lanes, in the
# exact state a failed publication leaves behind.
#
# The failure this control exists for is not "the recover step is missing". Both
# lanes already had a "Recover or verify existing release" step. It could not
# run: the publisher's prepublish postcondition treated release-please's no-op as
# a failed publish and exited non-zero, and every later step in the job is
# skipped once a step fails. A rerun was therefore a dead end, and the recovery
# written for a stranded draft was unreachable in exactly the state it was
# written for.
#
# This control drives the real scripts, offline, against a stub `gh`, at the two
# points the workflow orders them:
#
#   1. the prepublish postcondition, per state: draft and nothing (dispatch)
#      pass so the job continues; nothing on a push and a tag elsewhere still
#      fail closed;
#   2. the recover step's own logic (`recover-release-publish.sh --dry-run`) acts
#      on that same state: a draft would be uploaded and published, and
#      nothing-plus-dispatch would create the tag at the recorded merge first;
#   3. the complete postcondition refuses a draft the recovery did not publish,
#      so a recovery that silently does nothing cannot pass the closure gate;
#   4. the workflow's recover step is conditioned on the release not having been
#      created, in both lanes.
#
# Fails first at 91e3566d: there the draft state fails the prepublish gate, so
# assertion 1 fails before anything else can.
set -euo pipefail

# The fixture is the only release tree this control ever means. A release script
# defaults `--release-tree` to `$GITHUB_WORKSPACE` when it is set — which it is on
# a runner, and is not on a developer's machine — so a control that left that
# variable in place would silently read this checkout's VERSION on CI and the
# fixture's locally. Invocation helpers below pin the tree per call as well;
# this line makes the fixture's environment the same everywhere.
unset GITHUB_WORKSPACE RELEASE_TREE RELEASE_RECOVERY_ACTION

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

mkdir -p "${tmp}/bin"
cat >"${tmp}/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  *"release view"*)
    if [[ "$*" == *"--json assets"* ]]; then
      # The published state is classified against the release's own checksum
      # sidecar, so the stub reports the build record too.
      printf '%s\n' "${STUB_ASSETS}"
      exit 0
    fi
    if [[ "$*" == *"--jq"* ]]; then
      # A jq-filtered projection is only ever published-state detection.
      case "${STUB_RELEASE}" in
        absent)
          echo "release not found" >&2
          exit 1
          ;;
        *'"isDraft":true'*)
          printf '\n'
          ;;
        *)
          printf '%s\n' "${STUB_PUBLISHED}"
          ;;
      esac
      exit 0
    fi
    case "${STUB_RELEASE}" in
      absent)
        echo "release not found" >&2
        exit 1
        ;;
      *)
        printf '%s\n' "${STUB_RELEASE}"
        ;;
    esac
    ;;
  *"release download"*)
    download_dir=""
    for ((i = 1; i <= $#; i++)); do
      if [[ "${!i}" == "--dir" ]]; then
        j=$((i + 1))
        download_dir="${!j}"
      fi
    done
    printf '%s\n' "${STUB_MANIFEST}" >"${download_dir}/SHA256SUMS.txt"
    ;;
  *"git/ref/tags/"*)
    case "${STUB_TAG}" in
      absent)
        echo "gh: Not Found (HTTP 404)" >&2
        exit 1
        ;;
      *)
        printf 'commit %s\n' "${STUB_TAG}"
        ;;
    esac
    ;;
  *)
    echo "stub gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
STUB
chmod +x "${tmp}/bin/gh"

failures=0
pass() { echo "release-recovery: PASS ($*)"; }
fail() {
  echo "release-recovery: FAIL ($*)" >&2
  failures=$((failures + 1))
}

expected=""
other="bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
draft_release=""
published_release=""

# One fixture per lane: the publisher reads the expected tag from VERSION, so the
# lane's own version shapes which tag the state belongs to.
build_fixture() {
  local channel="$1" version="$2" tag="$3" base_branch="$4" dir="$5"

  mkdir -p "${dir}/scripts"
  printf '%s\n' "${version}" >"${dir}/VERSION"
  cp "${repo_root}/scripts/read-version.sh" "${dir}/scripts/read-version.sh"
  cp "${repo_root}/scripts/classify-release-state.sh" "${dir}/scripts/classify-release-state.sh"
  cp "${repo_root}/scripts/recover-release-publish.sh" "${dir}/scripts/recover-release-publish.sh"
  cp "${repo_root}/scripts/verify-release-publish-postcondition.sh" \
    "${dir}/scripts/verify-release-publish-postcondition.sh"

  # The two trees, in the fixture: the scripts above stand in for the definition
  # tree's copies and the fixture is the release tree, named explicitly, so no
  # fixture inherits the runner's workspace.
  fixture_release_tree="${dir}"

  # A double for the Go module resolver: this control is about whether the
  # publisher's recovery is reachable, not about VCS resolution, which has its
  # own verifier and self-test.
  cat >"${dir}/scripts/verify-go-module-tags.sh" <<'DOUBLE'
#!/usr/bin/env bash
echo "verify-go-module-tags: fixture double (not the subject of this control)"
DOUBLE
  chmod +x "${dir}/scripts/verify-go-module-tags.sh"

  (
    cd "${dir}"
    git init -q
    git checkout -q -b "${base_branch}"
    git add -A
    git -c user.name="AppTheory Release Recovery Control" \
      -c user.email="apptheory-release-recovery@example.invalid" \
      commit -q -m "chore: fixture at ${version}"
    git update-ref "refs/tags/${tag}" HEAD
  )

  # The publisher acts on the commit it stands on: the fixture's own commit.
  expected="$(git -C "${dir}" rev-parse HEAD)"
}

run_postcondition() {
  local dir="$1" channel="$2" phase="$3" event="$4" release="$5" tag_state="$6" published="$7"
  (
    cd "${dir}"
    PATH="${tmp}/bin:${PATH}" \
      STUB_RELEASE="${release}" \
      STUB_TAG="${tag_state}" \
      STUB_PUBLISHED="${published}" \
      STUB_ASSETS="${STUB_ASSETS_OVERRIDE:-${published_assets}}" \
      STUB_MANIFEST="${published_manifest}" \
      GITHUB_EVENT_NAME="${event}" \
      GITHUB_SHA="${expected}" \
      RELEASE_COMMIT="${expected}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      env -u GITHUB_WORKSPACE -u RELEASE_TREE -u RELEASE_RECOVERY_ACTION \
      RELEASE_TREE="${dir}" \
      bash scripts/verify-release-publish-postcondition.sh "${channel}" "false" "" "${phase}" \
        --release-tree "${dir}"
  )
}

run_recover_dry() {
  local dir="$1" channel="$2" tag="$3" event="$4" release="$5" tag_state="$6"
  (
    cd "${dir}"
    PATH="${tmp}/bin:${PATH}" \
      STUB_RELEASE="${release}" \
      STUB_TAG="${tag_state}" \
      GITHUB_EVENT_NAME="${event}" \
      GITHUB_SHA="${expected}" \
      RELEASE_COMMIT="${expected}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      bash scripts/recover-release-publish.sh "${channel}" "${tag}" \
        --expected-commit "${expected}" --dry-run
  )
}

expect_exit() {
  local label="$1" wanted="$2" wanted_text="$3"
  shift 3
  local out status
  set +e
  out="$("$@" 2>&1)"
  status=$?
  set -e
  if [[ "${status}" != "${wanted}" ]]; then
    printf '%s\n' "${out}" >&2
    fail "${label}: expected exit ${wanted}, got ${status}"
    return
  fi
  if [[ -n "${wanted_text}" && "${out}" != *"${wanted_text}"* ]]; then
    printf '%s\n' "${out}" >&2
    fail "${label}: output does not say [${wanted_text}]"
    return
  fi
  pass "${label}"
}

run_lane() {
  local channel="$1" version="$2" tag="$3" base_branch="$4" published="$5" workflow="$6" step_name="$7"
  local dir="${tmp}/${channel}" step_block=""

  build_fixture "${channel}" "${version}" "${tag}" "${base_branch}" "${dir}"

  # The state the stub reports belongs to this lane's commit.
  draft_release='{"isDraft":true,"isPrerelease":false,"targetCommitish":"'"${expected}"'"}'
  published_release='{"isDraft":false,"isPrerelease":true,"targetCommitish":"'"${expected}"'"}'
  # A published release is classified against the build its own sidecar records.
  published_assets="apptheory-${version}-py3-none-any.whl"$'\n'"SHA256SUMS.txt"
  published_manifest="0000000000000000000000000000000000000000000000000000000000000000  apptheory-${version}-py3-none-any.whl"

  # 1. The draft state no longer fails before the recover step: the job reaches it.
  expect_exit "${channel} draft reaches the recover step" 0 "state=draft" \
    run_postcondition "${dir}" "${channel}" prepublish push "${draft_release}" "${expected}" "${published}"
  # The recover step's own logic then acts on that state.
  expect_exit "${channel} draft step would upload and publish" 0 "would upload every missing asset" \
    run_recover_dry "${dir}" "${channel}" "${tag}" push "${draft_release}" "${expected}"

  # 2. The "nothing" state is recoverable only by a dispatch at the recorded merge.
  expect_exit "${channel} nothing on a push still fails closed" 1 "state=nothing" \
    run_postcondition "${dir}" "${channel}" prepublish push absent absent "${published}"
  expect_exit "${channel} nothing dispatch reaches the recover step" 0 "state=nothing" \
    run_postcondition "${dir}" "${channel}" prepublish workflow_dispatch absent absent "${published}"
  expect_exit "${channel} nothing dispatch would create the tag at the merge" 0 \
    "would create the tag ${tag} at ${expected}" \
    run_recover_dry "${dir}" "${channel}" "${tag}" workflow_dispatch absent absent

  # 3. A tag at another commit still fails closed, naming both commits.
  expect_exit "${channel} tag elsewhere fails closed" 1 "${other}" \
    run_postcondition "${dir}" "${channel}" prepublish push absent "${other}" "${published}"

  # 4. The closure leg refuses a draft the recovery did not publish.
  expect_exit "${channel} closure refuses an unpublished draft" 1 "the recovery did not publish" \
    run_postcondition "${dir}" "${channel}" complete push "${draft_release}" "${expected}" "${published}"
  expect_exit "${channel} closure refuses an uncreated release" 1 "the recovery did not create and publish" \
    run_postcondition "${dir}" "${channel}" complete workflow_dispatch absent absent "${published}"

  # 5. A published release is still a legitimate no-op at the closure leg.
  expect_exit "${channel} published closure still passes" 0 "legitimate no-op" \
    run_postcondition "${dir}" "${channel}" complete push "${published_release}" "${expected}" "${published}"

  # 6. The workflow's recover step is conditioned on the release not having been
  #    created, so it is admitted exactly in the states the gate above admits.
  step_block="$(
    awk -v step="${step_name}" '
      $0 == step {printing = 1}
      printing && $0 != step && /^      - name: / {exit}
      printing {print}
    ' "${repo_root}/${workflow}"
  )"
  if [[ -z "${step_block}" ]]; then
    fail "${channel} recover step is missing from ${workflow}"
  elif [[ "${step_block}" != *"release_created != 'true'"* ]]; then
    fail "${channel} recover step must be conditioned on release_created != 'true'"
  elif [[ "${step_block}" == *"release_created == 'true'"* ]]; then
    fail "${channel} recover step must not be conditioned on release_created == 'true'"
  elif [[ "${step_block}" != *"recover-release-publish.sh\" ${channel}"* ]]; then
    fail "${channel} recover step must act on the shared state machine"
  else
    pass "${channel} recover step is reachable and acts on the state machine"
  fi
}

run_lane prerelease 7.10.0-rc v7.10.0-rc premain published-prerelease \
  .github/workflows/prerelease.yml "      - name: Recover or verify existing prerelease"
run_lane stable 7.10.0 v7.10.0 main published-stable \
  .github/workflows/release.yml "      - name: Recover or verify existing stable release"

if (( failures > 0 )); then
  echo "release-recovery: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-recovery: PASS"
