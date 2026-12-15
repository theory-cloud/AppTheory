#!/usr/bin/env bash
# Purpose: prove the publisher's four publication guards, each on a fixture that
# reproduces the state the adversary built, and each failing first at the round-0
# head (fed2c6992) where the guard did not exist.
#
#   A. the source guard      - a draft pinned to a branch whose tip is not the
#                              recorded release merge carries the same VERSION,
#                              and the round-0 publisher detached to that tip and
#                              proceeded: it would have built and published a
#                              commit the release never came from. The guard
#                              refuses: nothing built, no tag, nothing published.
#                              The positive: a branch-named target whose tip IS
#                              the recorded merge recovers.
#   B. published-damaged     - a published release at the recorded merge whose
#                              asset set is not the build it published with is a
#                              named refusal, and a published release whose bytes
#                              differ is the same state. Nothing is uploaded,
#                              nothing is edited.
#   C. the draft's bytes     - a draft whose uploaded bytes differ from this
#                              run's build is refused BEFORE it becomes public:
#                              the release is still a draft, nothing public.
#   D. the pairing check     - the publication closure pairs the release the
#                              recovery published, not only one release-please
#                              created.
#
# Offline: git works on a real fixture repository, and `gh`, `make` and the
# release-tree helpers this control does not exercise are doubles.
set -euo pipefail

# The fixture is the only release tree this control ever means: see the note in
# scripts/test-release-recovery-reachability.sh - a release script defaults
# `--release-tree` to `$GITHUB_WORKSPACE`, which a runner sets and a developer's
# machine does not, so the control pins the environment it runs in.
unset GITHUB_WORKSPACE RELEASE_TREE RELEASE_RECOVERY_ACTION

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

tmp="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${tmp}"' EXIT

failures=0
pass() { echo "release-guards: PASS ($*)"; }
fail() {
  echo "release-guards: FAIL ($*)" >&2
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

# --- the fixture ------------------------------------------------------------
build_fixture() {
  local dir="$1" version="$2" base_branch="$3"

  mkdir -p "${dir}/scripts/lib" "${dir}/dist"
  printf '%s\n' "${version}" >"${dir}/VERSION"
  printf 'records: %s\n' "${version}" >"${dir}/TREE_MARKER"

  for real in read-version.sh lib/cleanup-safety.sh; do
    mkdir -p "$(dirname "${dir}/scripts/${real}")"
    cp "${repo_root}/scripts/${real}" "${dir}/scripts/${real}"
  done

  # The helpers this control does not exercise: the build, its checksums, the
  # notes, the branch and module verifiers. Their answers are not the subject;
  # the guards below are.
  for double in verify-release-branch.sh verify-version-alignment.sh render-release-notes.sh \
    generate-checksums.sh publish-go-module-tags.sh verify-go-module-tags.sh; do
    cat >"${dir}/scripts/${double}" <<SH
#!/usr/bin/env bash
echo "${double%.sh}: fixture double"
exit 0
SH
    chmod +x "${dir}/scripts/${double}"
  done

  # The pairing verifier is a knob: D needs it to fail.
  cat >"${dir}/scripts/verify-release-pairing.sh" <<'SH'
#!/usr/bin/env bash
if [[ "${FIXTURE_PAIRING_BROKEN:-}" == "true" ]]; then
  echo "verify-release-pairing: FAIL (fixture: the published CDK asset does not pair with the shipped templates)" >&2
  exit 1
fi
echo "verify-release-pairing: PASS (fixture)"
SH
  chmod +x "${dir}/scripts/verify-release-pairing.sh"

  (
    cd "${dir}"
    git init -q
    git checkout -q -b "${base_branch}"
    git add -A
    git -c user.name="AppTheory Release Guards Control" \
      -c user.email="apptheory-release-guards@example.invalid" \
      commit -q -m "chore: the recorded release merge"
  )
  MERGE="$(git -C "${dir}" rev-parse HEAD)"
  git init -q --bare "${dir}.origin.git"
  git -C "${dir}" remote add origin "${dir}.origin.git"
  git -C "${dir}" push -q origin "${base_branch}:refs/heads/${base_branch}" \
    "${base_branch}:refs/heads/main"
  BRANCH_TIP="$(git -C "${dir}" rev-parse HEAD)"
}

copy_definition_scripts() {
  local dir="$1"
  mkdir -p "${dir}/scripts/lib"
  cp "${repo_root}/scripts/lib/cleanup-safety.sh" "${dir}/scripts/lib/cleanup-safety.sh"
  for script in classify-release-state.sh recover-release-publish.sh \
    publish-release-assets.sh publish-release-tag.sh verify-release-publish-postcondition.sh; do
    cp "${repo_root}/scripts/${script}" "${dir}/scripts/${script}"
  done
}

# --- stubs ------------------------------------------------------------------
write_stubs() {
  local bin="$1"

  cat >"${bin}/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
state="${STUB_STATE}"
exists() { [[ -f "${state}/exists" ]]; }
is_draft() { [[ "$(cat "${state}/isDraft" 2>/dev/null || true)" == "true" ]]; }
printf '%s\n' "$*" >>"${state}/calls.log"
case "${1:-} ${2:-}" in
  "release view")
    if [[ "$*" == *"--json isDraft,isPrerelease,targetCommitish"* ]]; then
      if ! exists; then echo "release not found" >&2; exit 1; fi
      printf '{"isDraft":%s,"isPrerelease":true,"targetCommitish":"%s"}\n' \
        "$(is_draft && echo true || echo false)" "$(cat "${state}/target")"
      exit 0
    fi
    if [[ "$*" == *"--json isDraft,isPrerelease --jq"* ]]; then
      if ! exists; then echo "release not found" >&2; exit 1; fi
      if is_draft; then
        printf '\n'
      elif [[ "$*" == *"isPrerelease == true"* ]]; then
        printf 'published-prerelease\n'
      else
        printf 'published-stable\n'
      fi
      exit 0
    fi
    if [[ "$*" == *"--json isDraft --jq"* ]]; then
      if ! exists; then echo "release not found" >&2; exit 1; fi
      is_draft && echo true || echo false
      exit 0
    fi
    if [[ "$*" == *"--json targetCommitish --jq"* ]]; then
      if ! exists; then echo "release not found" >&2; exit 1; fi
      cat "${state}/target"
      exit 0
    fi
    if [[ "$*" == *"--json assets"* ]]; then
      if ! exists; then echo "release not found" >&2; exit 1; fi
      cat "${state}/assets" 2>/dev/null || true
      exit 0
    fi
    if exists; then exit 0; fi
    echo "release not found" >&2
    exit 1
    ;;
  "release create")
    touch "${state}/exists"
    printf 'true' >"${state}/isDraft"
    printf '%s' "${STUB_TARGET:-${STUB_MERGE}}" >"${state}/target"
    : >"${state}/assets"
    ;;
  "release upload")
    name="$(basename "${4:?}")"
    if [[ "${name}" == "${STUB_CORRUPT_AFTER_UPLOAD:-}" ]]; then
      printf 'corrupted in flight\n' >"${state}/store/${name}"
    else
      cp "${4}" "${state}/store/${name}"
    fi
    printf '%s\n' "${name}" >>"${state}/assets"
    ;;
  "release download")
    dir=""
    pattern=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --dir) dir="${2:-}"; shift ;;
        --pattern) pattern="${2:-}"; shift ;;
      esac
      shift
    done
    if [[ -f "${state}/store/${pattern}" ]]; then
      cp "${state}/store/${pattern}" "${dir}/${pattern}"
    else
      echo "release not found" >&2
      exit 1
    fi
    ;;
  "release edit")
    touch "${state}/published"
    printf 'false' >"${state}/isDraft"
    ;;
  api\ repos/*)
    case "$*" in
      *"git/ref/tags/"*) echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
      *"commits/"*) printf '%s\n' "${STUB_BRANCH_TIP}" ;;
      *) echo "stub gh: unexpected api: $*" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "stub gh: unexpected call: $*" >&2
    exit 1
    ;;
esac
STUB
  chmod +x "${bin}/gh"

  cat >"${bin}/make" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
version="$(./scripts/read-version.sh)"
marker="$(cat TREE_MARKER)"
mkdir -p dist
for name in "apptheory-${version}-py3-none-any.whl" "apptheory-${version}.tar.gz" \
  "theory-cloud-apptheory-${version}.tgz" "SHA256SUMS.txt"; do
  printf 'built %s for %s\n' "${marker}" "${name}" >"dist/${name}"
done
STUB
  chmod +x "${bin}/make"
}

# Runs one release step the way the workflow runs it: the release tree as the
# workspace, the scripts under test from the definition location, and the
# recorded release merge handed in.
run_step() {
  local workdir="$1" definition="$2" state_dir="$3"
  shift 3
  (
    cd "${workdir}"
    PATH="${tmp}/bin:${PATH}" \
      STUB_STATE="${state_dir}" \
      STUB_MERGE="${MERGE}" \
      STUB_BRANCH_TIP="${STUB_BRANCH_TIP:-${MERGE}}" \
      STUB_TARGET="${STUB_TARGET:-${MERGE}}" \
      STUB_CORRUPT_AFTER_UPLOAD="${STUB_CORRUPT_AFTER_UPLOAD:-}" \
      FIXTURE_PAIRING_BROKEN="${FIXTURE_PAIRING_BROKEN:-}" \
      GITHUB_ACTIONS="true" \
      GITHUB_WORKSPACE="${workdir}" \
      GITHUB_ENV="/dev/null" \
      GITHUB_STEP_SUMMARY="/dev/null" \
      GITHUB_EVENT_NAME="${STEP_EVENT:-workflow_dispatch}" \
      GITHUB_SHA="${MERGE}" \
      RELEASE_COMMIT="${MERGE}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      "$@"
  )
}

mkdir -p "${tmp}/bin"
write_stubs "${tmp}/bin"

# --- A: the source guard ----------------------------------------------------
# The adversary's fixture: a draft for the exact tag, no tag ref, pinned to the
# branch `premain`, whose tip is a later commit carrying the same VERSION. At the
# round-0 head the publisher detached to that tip and proceeded.
source_case() {
  local label="$1" branch_tip="$2" expected_status="$3" expected_text="$4"
  local slug="${label%% *}"
  local dir="${tmp}/source-${slug}" definition="${tmp}/source-definition-${slug}"
  local state_dir="${tmp}/source-state-${slug}"

  rm -rf "${dir}" "${definition}" "${state_dir}"
  mkdir -p "${dir}" "${definition}" "${state_dir}/store"
  build_fixture "${dir}" "7.10.0-rc" "premain"
  copy_definition_scripts "${definition}"

  # `premain`'s tip becomes a later commit on the same branch that carries the
  # same VERSION - the tip a branch-named draft would resolve to.
  (
    cd "${dir}"
    printf 'later\n' >LATER
    git add -A
    git -c user.name="AppTheory Release Guards Control" \
      -c user.email="apptheory-release-guards@example.invalid" \
      commit -q -m "chore: a later commit carrying the same VERSION"
  )
  local later
  later="$(git -C "${dir}" rev-parse HEAD)"
  git -C "${dir}" push -q origin premain:refs/heads/premain --force
  git -C "${dir}" checkout -q "${MERGE}"
  if [[ "${branch_tip}" == "merge" ]]; then
    # The positive: the branch a draft names points back at the recorded merge.
    git -C "${dir}" branch -f premain "${MERGE}"
  fi

  # The draft exists for the exact tag, its target names the branch, and the
  # branch tip is what a round-0 publisher would have built from.
  touch "${state_dir}/exists"
  printf 'true' >"${state_dir}/isDraft"
  printf 'premain' >"${state_dir}/target"
  : >"${state_dir}/assets"
  git -C "${dir}" tag v7.10.0-rc "${MERGE}"
  git -C "${dir}" push -q origin "refs/tags/v7.10.0-rc"

  local tags_before
  tags_before="$(git -C "${dir}.origin.git" for-each-ref --format='%(refname) %(objectname)' refs/tags)"

  local tip="${MERGE}"
  if [[ "${branch_tip}" == "later" ]]; then
    tip="${later}"
  fi

  STEP_EVENT="workflow_dispatch" STUB_BRANCH_TIP="${tip}" \
    expect_exit "${label}" "${expected_status}" "${expected_text}" \
    run_step "${dir}" "${definition}" "${state_dir}" \
    bash "${definition}/scripts/recover-release-publish.sh" prerelease v7.10.0-rc \
    --release-tree "${dir}"

  if [[ "${expected_status}" != "0" ]]; then
    if [[ -f "${state_dir}/published" ]]; then
      fail "${label}: a refused recovery published the release"
    elif grep -qE 'release (upload|create|edit)' "${state_dir}/calls.log"; then
      fail "${label}: a refused recovery mutated the release: $(grep -E 'release (upload|create|edit)' "${state_dir}/calls.log" | tr '\n' '|')"
    elif [[ "$(git -C "${dir}.origin.git" for-each-ref --format='%(refname) %(objectname)' refs/tags)" != "${tags_before}" ]]; then
      fail "${label}: a refused recovery created or moved a tag"
    else
      pass "${label}: nothing was built, tagged, uploaded or published"
    fi
  elif [[ ! -f "${state_dir}/published" ]]; then
    fail "${label}: the recovery did not publish"
  else
    pass "${label}: the recovery published"
  fi
}

source_case "A1 a branch-named target that is not the recorded merge is elsewhere" later 1 \
  "state=elsewhere action=refuse"
source_case "A2 a branch-named target that is the recorded merge recovers" merge 0 \
  "recover-release-publish: PASS"

# The publisher's own guard, independent of the classifier: the script resolves
# the source itself and refuses before a draft is created, a byte is built or a
# ref is written.
publisher_guard_case() {
  local dir="${tmp}/guard" definition="${tmp}/guard-definition" state_dir="${tmp}/guard-state"
  rm -rf "${dir}" "${definition}" "${state_dir}"
  mkdir -p "${dir}" "${definition}" "${state_dir}/store"
  build_fixture "${dir}" "7.10.0-rc" "premain"
  copy_definition_scripts "${definition}"
  (
    cd "${dir}"
    printf 'later\n' >LATER
    git add -A
    git -c user.name="AppTheory Release Guards Control" \
      -c user.email="apptheory-release-guards@example.invalid" \
      commit -q -m "chore: a later commit carrying the same VERSION"
  )
  local later
  later="$(git -C "${dir}" rev-parse HEAD)"
  git -C "${dir}" push -q origin premain:refs/heads/premain --force
  git -C "${dir}" checkout -q "${MERGE}"
  touch "${state_dir}/exists"
  printf 'true' >"${state_dir}/isDraft"
  printf 'premain' >"${state_dir}/target"
  : >"${state_dir}/assets"
  # The adversary's shape exactly: no tag ref at all, so the only thing the
  # publisher could resolve is the branch the draft names.
  git -C "${dir}" tag -d v7.10.0-rc >/dev/null 2>&1 || true
  git -C "${dir}" push -q origin :refs/tags/v7.10.0-rc >/dev/null 2>&1 || true

  STUB_BRANCH_TIP="${later}" \
    expect_exit "A3 the publisher refuses a source that is not the recorded merge" 1 \
    "refusing to build, tag or publish another commit's bytes" \
    run_step "${dir}" "${definition}" "${state_dir}" \
    bash "${definition}/scripts/publish-release-assets.sh" v7.10.0-rc --release-tree "${dir}"

  if [[ -d "${dir}/dist" ]] && [[ -n "$(ls -A "${dir}/dist" 2>/dev/null)" ]]; then
    fail "A3: the publisher built before it refused"
  elif grep -qE 'release (upload|edit)' "${state_dir}/calls.log"; then
    fail "A3: the publisher uploaded or edited before it refused"
  else
    pass "A3: nothing was built, uploaded or edited before the refusal"
  fi
}

publisher_guard_case

# --- B: published-damaged ---------------------------------------------------
# A published release at the recorded merge whose own SHA256SUMS.txt records a
# build it no longer carries.
damaged_case() {
  local label="$1" mutate="$2"
  local slug="${label%% *}"
  local dir="${tmp}/damaged-${slug}" definition="${tmp}/damaged-definition-${slug}"
  local state_dir="${tmp}/damaged-state-${slug}"
  rm -rf "${dir}" "${definition}" "${state_dir}"
  mkdir -p "${dir}" "${definition}" "${state_dir}/store"
  build_fixture "${dir}" "7.10.0-rc" "premain"
  copy_definition_scripts "${definition}"

  local version="7.10.0-rc"
  local names=("apptheory-${version}-py3-none-any.whl" "apptheory-${version}.tar.gz" \
    "theory-cloud-apptheory-${version}.tgz")
  local name
  for name in "${names[@]}"; do
    printf 'the published build of %s\n' "${name}" >"${state_dir}/store/${name}"
    printf '%s\n' "${name}" >>"${state_dir}/assets"
  done
  {
    for name in "${names[@]}"; do
      printf '0000000000000000000000000000000000000000000000000000000000000000  %s\n' "${name}"
    done
  } >"${state_dir}/store/SHA256SUMS.txt"
  printf 'SHA256SUMS.txt\n' >>"${state_dir}/assets"

  touch "${state_dir}/exists"
  printf 'false' >"${state_dir}/isDraft"
  printf '%s' "${MERGE}" >"${state_dir}/target"
  git -C "${dir}" tag v7.10.0-rc "${MERGE}"
  git -C "${dir}" push -q origin "refs/tags/v7.10.0-rc"

  local tags_before
  tags_before="$(git -C "${dir}.origin.git" for-each-ref --format='%(refname) %(objectname)' refs/tags)"

  case "${mutate}" in
    missing)
      # One asset the manifest records is not on the release.
      grep -v '^theory-cloud-apptheory-' "${state_dir}/assets" >"${state_dir}/assets.tmp"
      mv "${state_dir}/assets.tmp" "${state_dir}/assets"
      ;;
    bytes)
      # Every name is there; one asset's bytes are not the recorded build.
      printf 'not the published build\n' >"${state_dir}/store/apptheory-${version}.tar.gz"
      ;;
  esac

  STEP_EVENT="workflow_dispatch" \
    expect_exit "${label}" 1 "state=published-damaged" \
    run_step "${dir}" "${definition}" "${state_dir}" \
    bash "${definition}/scripts/recover-release-publish.sh" prerelease v7.10.0-rc \
    --release-tree "${dir}"

  if grep -qE 'release (upload|edit)' "${state_dir}/calls.log"; then
    fail "${label}: the refusal uploaded or edited a published release"
  elif [[ "$(git -C "${dir}.origin.git" for-each-ref --format='%(refname) %(objectname)' refs/tags)" != "${tags_before}" ]]; then
    fail "${label}: the refusal created or moved a tag"
  else
    pass "${label}: nothing uploaded, nothing edited, no tag created"
  fi
}

damaged_case "B1 a published release missing an asset is published-damaged" missing
damaged_case "B2 a published release whose bytes differ is published-damaged" bytes

# --- C: the draft's bytes, before publication -------------------------------
draft_bytes_case() {
  local label="$1" corrupt="$2" expected_status="$3" expected_text="$4"
  local slug="${label%% *}"
  local dir="${tmp}/draft-${slug}" definition="${tmp}/draft-definition-${slug}"
  local state_dir="${tmp}/draft-state-${slug}"
  rm -rf "${dir}" "${definition}" "${state_dir}"
  mkdir -p "${dir}" "${definition}" "${state_dir}/store"
  build_fixture "${dir}" "7.10.0-rc" "premain"
  copy_definition_scripts "${definition}"

  touch "${state_dir}/exists"
  printf 'true' >"${state_dir}/isDraft"
  printf '%s' "${MERGE}" >"${state_dir}/target"
  : >"${state_dir}/assets"
  git -C "${dir}" tag v7.10.0-rc "${MERGE}"
  git -C "${dir}" push -q origin "refs/tags/v7.10.0-rc"

  STEP_EVENT="push" STUB_CORRUPT_AFTER_UPLOAD="${corrupt}" \
    expect_exit "${label}" "${expected_status}" "${expected_text}" \
    run_step "${dir}" "${definition}" "${state_dir}" \
    bash "${definition}/scripts/publish-release-assets.sh" v7.10.0-rc --release-tree "${dir}"

  if [[ "${expected_status}" != "0" ]]; then
    if [[ -f "${state_dir}/published" ]]; then
      fail "${label}: a mismatched draft was published anyway"
    elif grep -qE 'release edit' "${state_dir}/calls.log"; then
      fail "${label}: a mismatched draft reached gh release edit"
    else
      pass "${label}: the release is still a draft and nothing became public"
    fi
  else
    if [[ -f "${state_dir}/published" ]]; then
      pass "${label}: the verified draft was published"
    else
      fail "${label}: the verified draft was not published"
    fi
  fi
}

draft_bytes_case "C1 a draft whose uploaded bytes differ is refused before publication" \
  "theory-cloud-apptheory-7.10.0-rc.tgz" 1 "refusing to publish it"
draft_bytes_case "C2 a matching draft publishes after verification" "" 0 \
  "release-assets: PASS"

# --- D: the pairing check on the recovery path ------------------------------
pairing_case() {
  local dir="${tmp}/pairing" definition="${tmp}/pairing-definition" state_dir="${tmp}/pairing-state"
  rm -rf "${dir}" "${definition}" "${state_dir}"
  mkdir -p "${dir}" "${definition}" "${state_dir}/store"
  build_fixture "${dir}" "7.10.0-rc" "premain"
  copy_definition_scripts "${definition}"

  local version="7.10.0-rc"
  local name="apptheory-${version}-py3-none-any.whl"
  printf 'the published build of %s\n' "${name}" >"${state_dir}/store/${name}"
  printf '%s\n' "${name}" >>"${state_dir}/assets"
  printf '0000000000000000000000000000000000000000000000000000000000000000  %s\n' "${name}" \
    >"${state_dir}/store/SHA256SUMS.txt"
  printf 'SHA256SUMS.txt\n' >>"${state_dir}/assets"
  touch "${state_dir}/exists" "${state_dir}/published"
  printf 'false' >"${state_dir}/isDraft"
  printf '%s' "${MERGE}" >"${state_dir}/target"
  git -C "${dir}" tag v7.10.0-rc "${MERGE}"
  git -C "${dir}" push -q origin "refs/tags/v7.10.0-rc"

  # The recovery published this release: the closure must pair it.
  STEP_EVENT="workflow_dispatch" FIXTURE_PAIRING_BROKEN="true" \
    RELEASE_RECOVERY_ACTION="create" \
    expect_exit "D1 a recovered release whose pairing is broken fails the closure" 1 \
    "does not pair with the shipped templates" \
    run_step "${dir}" "${definition}" "${state_dir}" \
    bash "${definition}/scripts/verify-release-publish-postcondition.sh" prerelease "false" "" complete \
    --release-tree "${dir}"
}

pairing_case

if ((failures > 0)); then
  echo "release-guards: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-guards: PASS"
