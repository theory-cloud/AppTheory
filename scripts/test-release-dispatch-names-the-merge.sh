#!/usr/bin/env bash
# Purpose: prove the publisher's recovery can name the recorded release merge,
# and that it is the *only* thing that makes a named commit publishable.
#
# The recovery the publisher already carries is reachable only while the
# dispatch ref's head is still the release merge. `workflow_dispatch` runs the
# workflow definition at a branch or tag ref, so the run's commit is that ref's
# head: after a promotion, `premain`'s head is the promotion merge, which the
# phase classifier answers honestly as generation phase, and the stranded RC
# release cannot be recovered at all. A re-run does not help either - it reuses
# the workflow definition from the original run's commit.
#
# This control drives the real chain, offline, against a stub `gh`, at the point
# the workflow orders it:
#
#   1. resolve-release-commit.sh turns the dispatch inputs plus the run head into
#      the commit the run acts on (and refuses a malformed, unknown, or
#      disagreeing input before any release state is read);
#   2. classify-release-phase.sh proves that commit from GitHub's
#      commit-to-pull-request provenance - the same proof a push head gets, at
#      the named commit instead of the ref's head;
#   3. recover-release-publish.sh acts on that state, standing on that commit.
#
# The fixture is a release merge with a later commit on top (the promotion
# merge) and the worktree checked out at the release merge, exactly the shape a
# recovery run has after promotion: GITHUB_SHA is the later head, the checkout
# is the named merge.
#
# Fails first at b3e8e043: there is no release_commit input and no resolver, so
# the later-head recovery cannot be expressed at all - the first case fails
# because nothing can name the merge the run acts on.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

tmp="$(mktemp -d)"
trap 'rm -rf "${tmp}"' EXIT

mkdir -p "${tmp}/bin"

# The stub answers provenance per commit - that is the whole point: the recorded
# merge has a generated release PR, the later head has none - and reports a tag
# and a release that never existed. Every call is logged so a refusal can be
# shown to have touched nothing.
cat >"${tmp}/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"${GH_CALL_LOG}"
case "$*" in
  *"commits/${STUB_MERGE_COMMIT}/pulls"*)
    cat "${STUB_MERGE_PULLS}"
    ;;
  *"/pulls"*)
    printf '[]\n'
    ;;
  *"release view"*)
    echo "release not found" >&2
    exit 1
    ;;
  *"git/ref/tags/"*)
    echo "gh: Not Found (HTTP 404)" >&2
    exit 1
    ;;
  *)
    echo "stub gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
STUB
chmod +x "${tmp}/bin/gh"

failures=0
pass() { echo "release-dispatch: PASS ($*)"; }
fail() {
  echo "release-dispatch: FAIL ($*)" >&2
  failures=$((failures + 1))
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

# Signed by the recorded merge's own recorded state: nothing is published, no tag
# exists. The recovery's job is to create both, at that commit.
build_fixture() {
  local dir="$1" version="$2"
  local i

  mkdir -p "${dir}/scripts"
  printf '%s\n' "${version}" >"${dir}/VERSION"
  for i in resolve-release-commit.sh verify-release-dispatch-inputs.sh classify-release-phase.sh \
    classify-release-state.sh recover-release-publish.sh read-version.sh; do
    cp "${repo_root}/scripts/${i}" "${dir}/scripts/${i}"
  done

  (
    cd "${dir}"
    git init -q
    git checkout -q -b recovery
    git add -A
    git -c user.name="AppTheory Release Dispatch Control" \
      -c user.email="apptheory-release-dispatch@example.invalid" \
      commit -q -m "chore: the recorded release merge"
  )
  MERGE="$(git -C "${dir}" rev-parse HEAD)"

  (
    cd "${dir}"
    printf '%s\n' "promoted" >"${dir}/PROMOTION"
    git add -A
    git -c user.name="AppTheory Release Dispatch Control" \
      -c user.email="apptheory-release-dispatch@example.invalid" \
      commit -q -m "chore: the promotion merge"
  )
  LATER="$(git -C "${dir}" rev-parse HEAD)"

  # The recovery run stands on the merge it names, while the dispatch ref's head
  # is the later commit.
  git -C "${dir}" checkout -q "${MERGE}"

  cat >"${tmp}/pulls-${version}.json" <<JSON
[
  {
    "number": 1424,
    "state": "closed",
    "merged_at": "2026-12-13T23:59:44Z",
    "merge_commit_sha": "${MERGE}",
    "base": {"ref": "${3}", "repo": {"full_name": "theory-cloud/AppTheory"}},
    "head": {"ref": "release-please--branches--${3}", "repo": {"full_name": "theory-cloud/AppTheory"}}
  }
]
JSON
}

# Runs one step of the chain inside a fixture, with the environment the workflow
# gives it: GITHUB_SHA is the dispatch ref's head, RELEASE_COMMIT the resolved
# commit, and the stub can only answer provenance for the recorded merge.
run_step() {
  local dir="$1" pulls="$2"
  shift 2
  (
    cd "${dir}"
    PATH="${tmp}/bin:${PATH}" \
      GH_CALL_LOG="${CALL_LOG}" \
      STUB_MERGE_COMMIT="${MERGE}" \
      STUB_MERGE_PULLS="${pulls}" \
      GITHUB_EVENT_NAME="workflow_dispatch" \
      GITHUB_SHA="${LATER}" \
      RELEASE_COMMIT="${MERGE}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      bash "$@"
  )
}

# Case 1 is the state premain is in after promotion: the seed of this whole
# assignment. Nothing is published, the ref's head is a later commit, and the
# dispatch names the recorded merge.
run_lane() {
  local channel="$1" version="$2" tag="$3" base_branch="$4" dir="${tmp}/$1"
  local missing="" required

  # The gap this control exists for: without a resolver and a `release_commit`
  # input, the only commit a dispatch can be classified at is the ref's head, so
  # the recovery cannot reach a release that head has moved past. This is the
  # first case, and at a tree without them it is what fails.
  for required in resolve-release-commit.sh verify-release-dispatch-inputs.sh \
    classify-release-phase.sh classify-release-state.sh recover-release-publish.sh read-version.sh; do
    [[ -f "${repo_root}/scripts/${required}" ]] || missing="${missing} scripts/${required}"
  done
  if [[ -n "${missing}" ]]; then
    fail "${channel} a dispatch naming the recorded release merge recovers from nothing while the dispatch ref's head is a later commit:${missing} is missing, so a dispatch can only be classified at the ref's head and the later-head recovery cannot be expressed"
    return
  fi

  build_fixture "${dir}" "${version}" "${base_branch}"
  local pulls="${tmp}/pulls-${version}.json"
  local merge="${MERGE}" later="${LATER}"

  CALL_LOG="${tmp}/calls-${channel}.log"
  : >"${CALL_LOG}"
  export CALL_LOG

  # A. A dispatch at a later head that names the recorded merge resolves to the
  #    merge, proves it from provenance, and would create the tag there.
  local resolved=""
  set +e
  resolved="$(
    cd "${dir}"
    PATH="${tmp}/bin:${PATH}" \
      GITHUB_EVENT_NAME="workflow_dispatch" \
      GITHUB_SHA="${later}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      bash scripts/resolve-release-commit.sh \
        --channel "${channel}" \
        --release-commit "${merge}" \
        --head "${later}" \
        --event-name workflow_dispatch 2>&1
  )"
  local status=$?
  set -e
  if [[ "${status}" != "0" ]]; then
    fail "${channel} later-head dispatch naming the recorded merge resolves: ${resolved}"
  elif [[ "${resolved}" != "${merge}" ]]; then
    fail "${channel} later-head dispatch resolves to [${resolved}], not the recorded merge [${merge}]"
  else
    pass "${channel} later-head dispatch naming the recorded merge resolves to the merge"
  fi

  # The proof is provenance at the named commit, not at the ref's head.
  expect_exit "${channel} the named merge is proved publishable" 0 "publish" \
    run_step "${dir}" "${pulls}" scripts/classify-release-phase.sh \
      --channel "${channel}" --head "${merge}" \
      --repo theory-cloud/AppTheory --event-name workflow_dispatch

  expect_exit "${channel} the later head is honestly generation phase" 1 "is not the recorded merge" \
    run_step "${dir}" "${pulls}" scripts/classify-release-phase.sh \
      --channel "${channel}" --head "${later}" \
      --repo theory-cloud/AppTheory --event-name workflow_dispatch

  # The recovery acts on the merge's state: nothing published, nothing tagged,
  # so it creates the tag at the named merge - not at the head it was dispatched
  # from.
  expect_exit "${channel} the recovery creates the tag at the named merge" 0 \
    "would create the tag ${tag} at ${merge}" \
    run_step "${dir}" "${pulls}" scripts/recover-release-publish.sh "${channel}" "${tag}" --dry-run

  # B. Without the input, the dispatch can only act on the ref's head, and the
  #    phase decision refuses it by name: the recovery is unreachable. This is
  #    the behaviour the input exists to replace, kept as a guard.
  local head_resolved=""
  head_resolved="$(
    cd "${dir}"
    PATH="${tmp}/bin:${PATH}" \
      GITHUB_SHA="${later}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      bash scripts/resolve-release-commit.sh \
        --channel "${channel}" --head "${later}" --event-name workflow_dispatch
  )"
  if [[ "${head_resolved}" != "${later}" ]]; then
    fail "${channel} a dispatch naming no commit must resolve to the ref head"
  else
    pass "${channel} a dispatch naming no commit resolves to the ref head"
  fi
  expect_exit "${channel} a bare dispatch at the later head is refused by name" 1 \
    "is not the recorded merge" \
    run_step "${dir}" "${pulls}" scripts/classify-release-phase.sh \
      --channel "${channel}" --head "${later}" \
      --repo theory-cloud/AppTheory --event-name workflow_dispatch

  # C. Naming a commit that is not the recorded merge refuses, and touches no
  #    release state: only the provenance query runs.
  : >"${CALL_LOG}"
  expect_exit "${channel} a named non-recorded commit is refused before any state" 1 \
    "is not the recorded merge" \
    run_step "${dir}" "${pulls}" scripts/classify-release-phase.sh \
      --channel "${channel}" --head "${later}" \
      --repo theory-cloud/AppTheory --event-name workflow_dispatch
  if grep -qE 'release view|git/ref/tags' "${CALL_LOG}"; then
    fail "${channel} a refused commit read release state: $(tr '\n' '|' <"${CALL_LOG}")"
  else
    pass "${channel} a refused commit read no release state"
  fi

  # D. A malformed or abbreviated SHA refuses in the resolver, before the
  #    classifier ever runs - and therefore before any state is read.
  local case_name input
  for case_name in short malformed; do
    if [[ "${case_name}" == "short" ]]; then
      input="${merge:0:7}"
    else
      input="zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz"
    fi
    : >"${CALL_LOG}"
    expect_exit "${channel} a ${case_name} release_commit is refused by name" 1 \
      "40-character commit SHA" \
      run_step "${dir}" "${pulls}" scripts/resolve-release-commit.sh \
        --channel "${channel}" --release-commit "${input}" \
        --head "${later}" --event-name workflow_dispatch
    if [[ -s "${CALL_LOG}" ]]; then
      fail "${channel} a ${case_name} release_commit reached the GitHub API: $(tr '\n' '|' <"${CALL_LOG}")"
    else
      pass "${channel} a ${case_name} release_commit touched nothing"
    fi
  done

  # E. The two inputs must agree, and the agreement is read on the tree the run
  #    checked out: a tag that tree does not record refuses by name before
  #    release-please runs and before any release state is read.
  expect_exit "${channel} the named tag agrees with the checked-out tree" 0 "${tag}" \
    run_step "${dir}" "${pulls}" scripts/verify-release-dispatch-inputs.sh \
      --channel "${channel}" --tag-name "${tag}"

  : >"${CALL_LOG}"
  expect_exit "${channel} a tag that disagrees with the named commit is refused" 1 \
    "must agree" \
    run_step "${dir}" "${pulls}" scripts/verify-release-dispatch-inputs.sh \
      --channel "${channel}" --tag-name "v0.0.1-not-this-tree"
  if [[ -s "${CALL_LOG}" ]]; then
    fail "${channel} a disagreeing tag reached the GitHub API: $(tr '\n' '|' <"${CALL_LOG}")"
  else
    pass "${channel} a disagreeing tag touched nothing"
  fi

  # Nothing was created anywhere on the way through: no ref, no release.
  if [[ -n "$(git -C "${dir}" tag -l)" ]]; then
    fail "${channel} the control created a tag: $(git -C "${dir}" tag -l | tr '\n' ' ')"
  else
    pass "${channel} no tag was created"
  fi
  if grep -qE 'release (create|edit|upload|delete)|api -X (POST|PATCH|DELETE)' "${tmp}"/calls-"${channel}".log; then
    fail "${channel} a mutating GitHub call was made: $(grep -E 'release (create|edit|upload|delete)|api -X' "${tmp}/calls-${channel}.log" | tr '\n' '|')"
  else
    pass "${channel} no release was created or mutated"
  fi
}

run_lane prerelease 7.10.0-rc v7.10.0-rc premain
run_lane stable 7.10.0 v7.10.0 main

# F. The wiring the cases above assume: both lanes declare the input, classify
#    the resolved commit rather than the run head, check that commit out, and
#    hand it to the recovery.
for workflow in .github/workflows/prerelease.yml .github/workflows/release.yml; do
  if ! grep -q '^      release_commit:$' "${workflow}"; then
    fail "${workflow} declares no release_commit dispatch input"
    continue
  fi
  classify_block="$(
    awk '
      $0 == "      - name: Classify release phase" {printing = 1}
      printing && $0 != "      - name: Classify release phase" && /^      - name: / {exit}
      printing {print}
    ' "${workflow}"
  )"
  if [[ -z "${classify_block}" ]]; then
    fail "${workflow} has no phase classification step"
    continue
  fi
  if [[ "${classify_block}" == *'GITHUB_SHA'* ]]; then
    fail "${workflow} classifies the run head instead of the commit the run acts on"
    continue
  fi
  if [[ "${classify_block}" != *'--head "${RELEASE_COMMIT}"'* ]]; then
    fail "${workflow} does not classify the resolved release commit"
    continue
  fi
  if ! grep -q 'ref: ${{ needs.release-phase.outputs.commit }}' "${workflow}"; then
    fail "${workflow} does not check the resolved release commit out"
    continue
  fi
  if ! grep -q 'verify-release-dispatch-inputs.sh' "${workflow}"; then
    fail "${workflow} never reconciles tag_name with the checked-out tree's VERSION"
    continue
  fi
  pass "${workflow} names, proves, checks out and publishes the resolved commit"
done

if ((failures > 0)); then
  echo "release-dispatch: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-dispatch: PASS"
