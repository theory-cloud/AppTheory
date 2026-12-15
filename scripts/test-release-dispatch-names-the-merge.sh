#!/usr/bin/env bash
# Purpose: prove that a recovery dispatch reaches a release the dispatch ref has
# moved past, by running the definition tree's scripts over the release tree's
# facts - on two REAL trees.
#
# The block this control was rebuilt for: a publisher run acts on one commit when
# the dispatch names nothing (a push, or a dispatch at the ref's head), but a
# dispatch that names a commit the ref has moved past is two trees. The workflow
# *definition* (and therefore every release script) comes from the ref the run is
# at, `github.sha`; the *release* - VERSION, the records, the source, the assets -
# is the named commit. An earlier revision of this control built its named-merge
# fixture out of the head's own scripts, so the fixture carried the publisher's
# code inside the release tree and the control could not see that the real
# stranded release, the merged RC at f2bedd64040b39c39047290be5e98e9d052f8b64,
# contains none of those scripts. Running the publisher there died at
# `scripts/verify-release-dispatch-inputs.sh: No such file or directory`
# (exit 127) - the recovery could not recover the release it was built for.
#
# This control therefore builds its two trees from real git objects:
#
#   release tree    `git archive` of f2bedd64040b39c39047290be5e98e9d052f8b64,
#                   byte for byte: the merged RC that recorded 7.10.0-rc, with
#                   the pre-fix scripts and without any of the publisher's new
#                   ones. One file is added - a provenance marker - so that what
#                   gets built and published can be traced to this tree and to no
#                   other.
#   definition tree this checkout's `scripts/` and `.github/workflows/` - the
#                   head of the branch, standing for premain's head after
#                   promotion. Its own marker is different, so a build or a
#                   verification that ran here instead would be visible.
#
# It then checks, offline, with stubbed `gh`/`make`/`go` and real git:
#
#   A. the two trees' provenance (the release tree lacks every new script);
#   B. the block, reproduced: the pre-fix wiring dies with exit 127;
#   C. the two-tree agreement: `tag_name` is judged against the RELEASE tree's
#      VERSION, so v7.10.0-rc agrees, and a tag that is a real commit's version
#      but not the release tree's refuses by name. That tag comes from a real
#      divergent commit of this lineage rather than from the branch head, because
#      the standing premain -> staging back-merge makes the branch record exactly
#      the release it is releasing, and a converged branch cannot supply it;
#   D. the recovery itself: it creates the tag at the recorded merge, builds the
#      release tree, publishes, and the published bytes carry the release tree's
#      marker;
#   E. which scripts actually ran, by path: the release scripts under the
#      definition location, the release-tree helpers under the release tree.
#
# Fails first at fed2c6992 (the round-0 head): there is no materialization step in
# either lane and no script accepts `--release-tree`, so assertion A fails with
# "no definition-tree materialization" before anything else can run.
set -euo pipefail

# The fixture is the only release tree this control ever means: see the note in
# scripts/test-release-recovery-reachability.sh - a release script defaults
# `--release-tree` to `$GITHUB_WORKSPACE`, which a runner sets and a developer's
# machine does not, so the control pins the environment it runs in.
unset GITHUB_WORKSPACE RELEASE_TREE RELEASE_RECOVERY_ACTION

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"

# The real stranded release. The control is worthless without it: it is the tree
# that predates the fix.
release_commit="f2bedd64040b39c39047290be5e98e9d052f8b64"
release_tag="v7.10.0-rc"
release_version="7.10.0-rc"

# Case C needs a tag that is NOT the release tree's version: refusing that tag by
# name is how it shows `tag_name` is judged against the RELEASE tree. Reading this
# checkout's VERSION for that tag made the divergence incidental - it held only
# while the branch had not yet absorbed the candidate, and the standing
# premain -> staging back-merge makes the branch record exactly the candidate's
# version. A branch that carries the release it is releasing cannot supply the
# tag, so it comes from a real commit of this lineage instead: the nearest one
# that carries the publisher's scripts and records a version the release tree does
# not. Derived from history, so the next version bump does not rot it.
divergent_commit=""
divergent_version=""
while read -r candidate; do
  git -C "${repo_root}" cat-file -e "${candidate}:scripts/verify-release-dispatch-inputs.sh" 2>/dev/null || continue
  candidate_version="$(git -C "${repo_root}" show "${candidate}:VERSION" 2>/dev/null | awk 'NR==1 {print $1}')"
  [[ -n "${candidate_version}" ]] || continue
  if [[ "${candidate_version}" != "${release_version}" ]]; then
    divergent_commit="${candidate}"
    divergent_version="${candidate_version}"
    break
  fi
done < <(git -C "${repo_root}" rev-list HEAD)

tmp="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${tmp}"' EXIT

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

# --- E (first): the wiring the rest of this control depends on ---------------
#
# At fed2c699 there is no definition-tree materialization and no release-script
# invocation from one, so this is what fails first on the head this control was
# written to replace.
for pair in ".github/workflows/prerelease.yml:prerelease" ".github/workflows/release.yml:stable"; do
  file="${pair%%:*}"
  lane="${pair##*:}"
  text="$(cat "${file}")"
  missing=""
  reason=""

  if [[ "${text}" != *"Materialize the definition tree's release scripts"* ]]; then
    missing="no definition-tree materialization"
    reason="the publisher can only run the scripts that already exist in the tree it recovers"
  elif [[ "${text}" != *'DEFINITION_SHA: ${{ github.sha }}'* ]]; then
    missing="no definition tree taken from github.sha"
    reason="a publication runs the release scripts of the ref it is at, never of the tree it recovers"
  elif [[ "${text}" != *'git -C "${definition_dir}" checkout --quiet --detach "${DEFINITION_SHA}"'* ]]; then
    missing="no checkout of the definition tree"
    reason="the definition location is a checkout of github.sha outside the workspace, not a subset of it"
  elif [[ "${text}" == *'git archive "${DEFINITION_SHA}"'* ]]; then
    missing="the definition location is an enumerated subset again"
    reason="a path list has to be kept in step with what the definition verifier reads, and the round that shipped one drifted"
  elif [[ "${text}" != *'RELEASE_DEFINITION_DIR}/scripts/recover-release-publish.sh'* ]]; then
    missing="no recovery invoked from the definition location"
    reason="the recovery must be the definition tree's copy"
  elif [[ "${text}" != *'RELEASE_DEFINITION_DIR}/scripts/verify-release-dispatch-inputs.sh'* ]]; then
    missing="no agreement check invoked from the definition location"
    reason="the agreement must be the definition tree's copy"
  elif [[ "${text}" != *'RELEASE_DEFINITION_DIR}/scripts/publish-release-assets.sh'* ]]; then
    missing="no publisher invoked from the definition location"
    reason="the publisher must be the definition tree's copy"
  elif [[ "${text}" != *"Scripts from"* ]] || [[ "${text}" != *"Release from"* ]]; then
    missing="no step summary naming both trees"
    reason="the run has to say which commit its scripts came from and which commit it released"
  else
    for needle in "bash scripts/evidence/verify-gate.sh --gate rubric" \
      "run: scripts/verify-branch-version-sync.sh" \
      "run: bash scripts/verify-branch-release-supply-chain.sh"; do
      if [[ "${text}" != *"${needle}"* ]]; then
        missing="a release fact not read in the workspace (${needle})"
        reason="the evidence preflight, the version sync and the supply-chain check read the tree being released"
        break
      fi
    done
  fi

  if [[ -n "${missing}" ]]; then
    fail "${lane}: ${missing} - ${reason}"
    continue
  fi

  # The materialization has to precede the first release script, or that script
  # would run from the release tree again.
  materialize_at="$(grep -b -o "Materialize the definition tree's release scripts" "${file}" | head -n 1 | cut -d: -f1)"
  first_script_at="$(grep -b -o 'RELEASE_DEFINITION_DIR}/scripts/' "${file}" | head -n 1 | cut -d: -f1)"
  if [[ -z "${materialize_at}" || -z "${first_script_at}" ]] ||
    (( materialize_at >= first_script_at )); then
    fail "${lane} materializes the definition tree after a release script already ran"
    continue
  fi
  pass "${lane} materializes the definition tree before the first release script and reads the release facts in the workspace"
done

# --- build the two real trees ------------------------------------------------
if ! git cat-file -e "${release_commit}^{commit}" 2>/dev/null; then
  git fetch --no-tags origin "${release_commit}" >/dev/null 2>&1 || true
fi
if ! git cat-file -e "${release_commit}^{commit}" 2>/dev/null; then
  fail "the stranded release merge ${release_commit} is not available in this checkout; this control proves the two-tree recovery against that exact tree and cannot substitute another"
  echo "release-dispatch: FAIL (${failures} case(s))" >&2
  exit 1
fi

release_tree="${tmp}/release"
definition_tree="${tmp}/definition"
mkdir -p "${release_tree}" "${definition_tree}"

git -C "${repo_root}" archive "${release_commit}" | tar -x -C "${release_tree}"
printf 'release-tree\n' >"${release_tree}/APPTHEORY_TREE_MARKER"

# The definition tree is this checkout's scripts and workflows: this control
# drives the release scripts themselves, so it needs their files rather than a
# checkout of the definition commit. `scripts/test-release-definition-location.sh`
# is the control that replays the publisher's steps from a real definition
# location - the materialization step and the invariants step, read out of the
# lane files and executed.
cp -R "${repo_root}/scripts" "${definition_tree}/scripts"
mkdir -p "${definition_tree}/.github"
cp -R "${repo_root}/.github/workflows" "${definition_tree}/.github/workflows"
printf 'definition-tree\n' >"${definition_tree}/APPTHEORY_TREE_MARKER"

# The release tree is a git checkout the publisher can build and tag in, with a
# remote carrying the release branch, and the marker committed so the workspace
# stays clean for the publisher's own guard.
(
  cd "${release_tree}"
  git init -q
  git checkout -q -b premain
  git add -A
  git -c user.name="AppTheory Release Dispatch Control" \
    -c user.email="apptheory-release-dispatch@example.invalid" \
    commit -q -m "chore: the recorded release merge"
)
release_merge="$(git -C "${release_tree}" rev-parse HEAD)"
git init -q --bare "${tmp}/origin.git"
git -C "${release_tree}" remote add origin "${tmp}/origin.git"
git -C "${release_tree}" push -q origin premain:refs/heads/premain premain:refs/heads/main

# --- A: provenance of the two trees -----------------------------------------
for absent in resolve-release-commit.sh verify-release-dispatch-inputs.sh \
  classify-release-state.sh recover-release-publish.sh publish-release-tag.sh; do
  if git -C "${repo_root}" cat-file -e "${release_commit}:scripts/${absent}" 2>/dev/null; then
    fail "the fixture is not the real release tree: ${release_commit} carries scripts/${absent}"
    continue
  fi
  if [[ ! -f "${definition_tree}/scripts/${absent}" ]]; then
    fail "the definition tree does not carry scripts/${absent}"
    continue
  fi
done
if [[ ! -f "${release_tree}/APPTHEORY_TREE_MARKER" ]] ||
  [[ "$(cat "${release_tree}/APPTHEORY_TREE_MARKER")" != "release-tree" ]]; then
  fail "the release tree lost its provenance marker"
else
  pass "A: the real release tree (${release_commit}) carries none of the publisher's scripts; the definition tree carries all of them"
fi

# --- stubs: GitHub, the build, and the module proxy -------------------------
mkdir -p "${tmp}/bin" "${tmp}/state/store"
state="${tmp}/state"

cat >"${tmp}/bin/gh" <<'STUB'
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
    printf '%s' "${STUB_MERGE}" >"${state}/target"
    : >"${state}/assets"
    ;;
  "release upload")
    cp "${4:?}" "${state}/store/$(basename "${4}")"
    printf '%s\n' "$(basename "${4}")" >>"${state}/assets"
    ;;
  "release download")
    dir=""
    pattern=""
    while [[ $# -gt 0 ]]; do
      case "$1" in
        --dir)
          dir="${2:-}"
          shift
          ;;
        --pattern)
          pattern="${2:-}"
          shift
          ;;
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
      *"git/ref/tags/"*)
        echo "gh: Not Found (HTTP 404)" >&2
        exit 1
        ;;
      *"commits/"*)
        printf '%s\n' "${STUB_BRANCH_TIP}"
        ;;
      *)
        echo "stub gh: unexpected api: $*" >&2
        exit 1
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

# The build is the one step this control does not exercise: it would compile Go,
# Node and Python. Its double writes artifacts that record WHICH tree it built in,
# which is the provenance this control is about.
cat >"${tmp}/bin/make" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-}" != "build" ]]; then
  exec "${APPTHEORY_REAL_MAKE}" "$@"
fi
version="$(./scripts/read-version.sh)"
marker="$(cat APPTHEORY_TREE_MARKER)"
mkdir -p dist
for name in "apptheory-${version}-py3-none-any.whl" \
  "apptheory-${version}.tar.gz" \
  "apptheory_cdk-${version}-py3-none-any.whl" \
  "apptheory_cdk-${version}.tar.gz" \
  "theory-cloud-apptheory-${version}.tgz" \
  "theory-cloud-apptheory-cdk-${version}.tgz"; do
  printf 'built in the %s for %s\n' "${marker}" "${name}" >"dist/${name}"
done
STUB
chmod +x "${tmp}/bin/make"

# The released tree's own module verifier asks the Go module proxy whether the
# tags resolve. That is a network round trip to the real repository, not a fact
# about these trees, so the proxy answer is doubled - while the verifier itself
# is the release tree's own script.
cat >"${tmp}/bin/go" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${1:-} ${2:-}" == "mod download" && "$*" == *"-json"* ]]; then
  target="${!#}"
  module="${target%%@*}"
  version="${target#*@}"
  # A nested module is tagged by its path below the repository, and every
  # module path ends in its major suffix (/vN); the root module is the bare tag.
  suffix="${module#github.com/theory-cloud/apptheory}"
  suffix="${suffix#/}"
  if [[ "${suffix}" =~ ^v[0-9]+$ ]]; then
    suffix=""
  elif [[ "${suffix}" =~ ^(.+)/v[0-9]+$ ]]; then
    suffix="${BASH_REMATCH[1]}"
  fi
  ref="refs/tags/${version}"
  if [[ -n "${suffix}" ]]; then
    ref="refs/tags/${suffix}/${version}"
  fi
  work="$(mktemp -d)"
  printf 'module %s\n' "${module}" >"${work}/go.mod"
  printf '{"Path":"%s","Version":"%s","GoMod":"%s/go.mod","Origin":{"VCS":"git","Hash":"%s","Ref":"%s"}}\n' \
    "${module}" "${version}" "${work}" "${STUB_SOURCE_COMMIT}" "${ref}"
  exit 0
fi
if [[ -n "${APPTHEORY_REAL_GO:-}" ]]; then
  exec "${APPTHEORY_REAL_GO}" "$@"
fi
echo "stub go: unexpected call: $*" >&2
exit 1
STUB
chmod +x "${tmp}/bin/go"

real_make="$(command -v make || true)"
real_go="$(command -v go || true)"

# Every bash script executed logs its own path, which is how the control proves
# WHICH tree's copy of each script ran.
cat >"${tmp}/probe.sh" <<'PROBE'
target="${BASH_SOURCE[1]:-$0}"
case "${target}" in
  /*) printf '%s\n' "${target}" >>"${PROBE_LOG:-/dev/null}" ;;
  *) printf '%s/%s\n' "$(cd "$(dirname "${target}")" 2>/dev/null && pwd -P)" "$(basename "${target}")" \
    >>"${PROBE_LOG:-/dev/null}" ;;
esac
PROBE

# Runs one step with the environment the workflow gives it: the release tree is
# the workspace, `github.sha` is another commit (the definition tree), and the
# release commit is the one the run acts on.
run_step() {
  local workdir="$1"
  shift
  (
    cd "${workdir}"
    PATH="${tmp}/bin:${PATH}" \
      STUB_STATE="${state}" \
      STUB_MERGE="${release_merge}" \
      STUB_BRANCH_TIP="${release_merge}" \
      STUB_SOURCE_COMMIT="${release_merge}" \
      APPTHEORY_REAL_MAKE="${real_make}" \
      APPTHEORY_REAL_GO="${real_go}" \
      BASH_ENV="${tmp}/probe.sh" \
      PROBE_LOG="${tmp}/executed.log" \
      GITHUB_ACTIONS="true" \
      GITHUB_WORKSPACE="${release_tree}" \
      GITHUB_ENV="/dev/null" \
      GITHUB_STEP_SUMMARY="/dev/null" \
      GITHUB_EVENT_NAME="workflow_dispatch" \
      GITHUB_SHA="${definition_sha}" \
      RELEASE_COMMIT="${release_merge}" \
      GITHUB_REPOSITORY="theory-cloud/AppTheory" \
      "$@"
  )
}
definition_sha="$(git -C "${repo_root}" rev-parse HEAD)"

# --- B: the block, reproduced ------------------------------------------------
# The pre-fix wiring ran every step's scripts from the release tree. On the real
# stranded release there is no such script, and the run dies exactly there.
: >"${tmp}/executed.log"
expect_exit "B: the release tree has no agreement script (exit 127)" 127 \
  "scripts/verify-release-dispatch-inputs.sh: No such file or directory" \
  run_step "${release_tree}" bash scripts/verify-release-dispatch-inputs.sh \
  --channel prerelease --tag-name "${release_tag}"

expect_exit "B: the release tree has no recovery script (exit 127)" 127 \
  "scripts/recover-release-publish.sh: No such file or directory" \
  run_step "${release_tree}" bash scripts/recover-release-publish.sh \
  prerelease "${release_tag}"

# --- C: the two-tree agreement ----------------------------------------------
definition_scripts="${definition_tree}/scripts"
expect_exit "C: the definition tree's agreement runs against the release tree" 0 "${release_tag}" \
  run_step "${release_tree}" bash "${definition_scripts}/verify-release-dispatch-inputs.sh" \
  --channel prerelease --tag-name "${release_tag}" --release-tree "${release_tree}"

if [[ -z "${divergent_commit}" ]]; then
  fail "C: no commit reachable from this checkout carries the publisher's scripts and records a version the release tree does not, so the control cannot show that tag_name is judged against the release tree"
else
  pass "C: ${divergent_commit} records ${divergent_version} while the release tree ${release_commit} records ${release_version}"
fi

expect_exit "C: a tag that is a real commit's version but not the release tree's is refused" 1 "must agree" \
  run_step "${release_tree}" bash "${definition_scripts}/verify-release-dispatch-inputs.sh" \
  --channel prerelease --tag-name "v${divergent_version}" --release-tree "${release_tree}"

expect_exit "C: the refusal names the release tree's version" 1 "records VERSION ${release_version}" \
  run_step "${release_tree}" bash "${definition_scripts}/verify-release-dispatch-inputs.sh" \
  --channel prerelease --tag-name "v${divergent_version}" --release-tree "${release_tree}"

# --- D: the recovery recovers the release the head moved past ---------------
expect_exit "D: the recovery publishes the named release merge" 0 "recover-release-publish: PASS" \
  run_step "${release_tree}" bash "${definition_scripts}/recover-release-publish.sh" \
  prerelease "${release_tag}" --release-tree "${release_tree}"

if [[ "$(git -C "${tmp}/origin.git" rev-parse "refs/tags/${release_tag}" 2>/dev/null || true)" == "${release_merge}" ]]; then
  pass "D: the tag was created at the recorded release merge, create-only"
else
  fail "D: the tag is not at the recorded release merge"
fi

if [[ "$(git -C "${tmp}/origin.git" rev-parse "refs/tags/cdk-go/apptheorycdk/${release_tag}" 2>/dev/null || true)" == "${release_merge}" ]]; then
  pass "D: the release tree's own Go module tag transaction created the nested tag at the recorded merge"
else
  fail "D: the nested Go module tag is not at the recorded release merge"
fi

# What was built and published came from the release tree: the marker is in the
# published bytes, and the definition tree's marker is nowhere near them.
published_dir="${tmp}/published"
mkdir -p "${published_dir}"
if [[ ! -f "${state}/store/theory-cloud-apptheory-${release_version}.tgz" ]]; then
  fail "D: nothing was published for ${release_tag}"
else
  if grep -q "release-tree" "${state}/store/theory-cloud-apptheory-${release_version}.tgz"; then
    pass "D: the published artifact carries the release tree's marker"
  else
    fail "D: the published artifact does not carry the release tree's marker"
  fi
  if grep -q "definition-tree" "${state}"/store/*; then
    fail "D: something was built in the definition tree: $(grep -l 'definition-tree' "${state}"/store/* | tr '\n' ' ')"
  else
    pass "D: nothing was built in the definition tree"
  fi
fi

if [[ -f "${state}/published" ]]; then
  pass "D: the release was published"
else
  fail "D: the release was left a draft"
fi

# --- E: which scripts actually ran ------------------------------------------
if [[ ! -s "${tmp}/executed.log" ]]; then
  fail "E: no executed script was recorded"
else
  for want in \
    "${definition_scripts}/verify-release-dispatch-inputs.sh" \
    "${definition_scripts}/recover-release-publish.sh" \
    "${definition_scripts}/publish-release-assets.sh" \
    "${definition_scripts}/classify-release-state.sh" \
    "${definition_scripts}/publish-release-tag.sh"; do
    if grep -Fxq "${want}" <(sort -u "${tmp}/executed.log"); then
      pass "E: ran from the definition tree: $(basename "${want}")"
    else
      fail "E: $(basename "${want}") did not run from the definition tree"
    fi
  done
  for want in \
    "${release_tree}/scripts/read-version.sh" \
    "${release_tree}/scripts/verify-release-branch.sh" \
    "${release_tree}/scripts/generate-checksums.sh" \
    "${release_tree}/scripts/verify-version-alignment.sh"; do
    if grep -Fxq "${want}" <(sort -u "${tmp}/executed.log"); then
      pass "E: ran in the release tree: $(basename "${want}")"
    else
      fail "E: $(basename "${want}") did not run in the release tree"
    fi
  done
  if grep -Fxq "${definition_scripts}/read-version.sh" <(sort -u "${tmp}/executed.log"); then
    fail "E: the definition tree's version reader ran; the release's VERSION must come from the release tree"
  else
    pass "E: the release's VERSION was read only by the release tree's own reader"
  fi
fi

if ((failures > 0)); then
  echo "release-dispatch: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-dispatch: PASS"
