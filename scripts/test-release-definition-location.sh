#!/usr/bin/env bash
# Purpose: replay the publisher's definition location exactly as the workflow
# makes it - the materialization step and the "Verify release workflow
# invariants" step are read out of the lane files and executed - and run every
# release script the publisher takes from that location from a materialized
# definition location.
#
# The block this control was built for: "Verify release workflow invariants" runs
# `"${RELEASE_DEFINITION_DIR}/scripts/verify-release-workflows.sh"`, whose first
# act is to make itself at home in the directory it lives in - the materialized
# definition location - and read its subjects there: the workflow that is
# running, the page that describes it (`docs/release-process.md`), the lane
# declaration (`.github/release-lane.json`) and the release-please configuration
# it pins the release line against. The materialization carried `scripts/` and
# `.github/workflows/` only, so the step died with
# `FileNotFoundError: [Errno 2] No such file or directory: 'docs/release-process.md'`
# (exit 1) on every publisher run - a push and a dispatch alike - before the
# evidence preflight and before Release Please. Hosted CI stayed green because CI
# runs that verifier from the full tree, and every earlier control materialized
# the definition location without ever replaying a step from it.
#
# The step is replayed, not reimplemented: the `run:` block of each step is
# extracted from the lane file byte for byte and executed with the environment a
# runner gives it (`RUNNER_TEMP`, `GITHUB_ENV`, `GITHUB_STEP_SUMMARY`,
# `GITHUB_WORKSPACE`, `GITHUB_RUN_ID`, `GITHUB_RUN_ATTEMPT`, `GITHUB_REF`,
# `DEFINITION_SHA`, `RELEASE_COMMIT`). `GITHUB_WORKSPACE` is set on purpose: it
# is what the runner sets, and a replay that unset it would be the CI-only
# difference that bit the round before this one.
#
# The fixture is the real thing: the release workspace is a full-history checkout
# of the stranded merge `f2bedd64040b39c39047290be5e98e9d052f8b64` - the RC that
# recorded `7.10.0-rc` - and the definition location is materialized from this
# checkout, `github.sha`. The two trees can record the same VERSION, and they do
# whenever the branch has already absorbed the release it is releasing, which the
# standing premain -> staging back-merge makes ordinary. So the discrimination a
# release script that derived its tree from its own path would lose is pinned to a
# third REAL tree - the nearest commit reachable from this checkout that carries
# the agreement script and records a version the release tree does not. Given that
# tree, `--tag-name` for the RELEASE tree's version must be refused by name while
# the release tree's own version is accepted; a script reading its own directory
# would answer the opposite way on both.
#
# Fails first at 18327833583f007f467f6cf52efd242c8c5e9e49: the materialization
# step there is `git archive "${DEFINITION_SHA}" scripts .github/workflows`, so
# the replayed invariants step dies on `docs/release-process.md` with the
# FileNotFoundError above. It passes once the definition location is the
# definition tree.
set -euo pipefail

# The invariants step this control replays is
# `scripts/verify-release-workflows.sh`, which runs this control. The replayed
# run is the subject, not the test, so it runs one level down; the run the gate
# starts is never skipped, and the verifier starts this control with the variable
# removed so no stray environment can skip it.
if [[ "${RELEASE_WORKFLOW_REPLAY_DEPTH:-0}" != "0" ]]; then
  echo "release-definition-location: SKIP (this run is the replayed invariants step itself; the outer run is the test)"
  exit 0
fi

# The fixture is the only release tree this control means. A release script
# defaults `--release-tree` to `$GITHUB_WORKSPACE`, which a runner sets and a
# developer's machine does not, so the control pins the environment it starts in;
# the replay below then sets the runner's variables deliberately, per step.
unset GITHUB_WORKSPACE RELEASE_TREE RELEASE_RECOVERY_ACTION

cd "$(dirname "${BASH_SOURCE[0]}")/.."
repo_root="$(pwd -P)"
definition_sha="$(git -C "${repo_root}" rev-parse HEAD)"
definition_version="$(./scripts/read-version.sh)"

# The real stranded release merge. The replay is worthless without it: it is the
# tree the operator's recovery names.
release_commit="f2bedd64040b39c39047290be5e98e9d052f8b64"

tmp="$(cd "$(mktemp -d)" && pwd -P)"
trap 'rm -rf "${tmp}"' EXIT

failures=0
pass() { echo "release-definition-location: PASS ($*)"; }
fail() {
  echo "release-definition-location: FAIL ($*)" >&2
  failures=$((failures + 1))
}

# Every script the publisher invokes from the definition location, directly or
# through a sibling call, and therefore the set replayed below.
definition_location_scripts=(
  resolve-release-commit.sh
  classify-release-phase.sh
  verify-release-dispatch-inputs.sh
  verify-release-publish-postcondition.sh
  classify-release-state.sh
  recover-release-publish.sh
  publish-release-assets.sh
  publish-release-tag.sh
  diagnose-release-state.sh
)

extract_run_block() { # <workflow> <step name> <out file>
  python3 - "$1" "$2" "$3" <<'PY'
import pathlib
import sys

workflow, step_name, out = sys.argv[1], sys.argv[2], sys.argv[3]
lines = pathlib.Path(workflow).read_text(encoding="utf-8").splitlines()
marker = f"      - name: {step_name}"
if marker not in lines:
    raise SystemExit(f"release-definition-location: the step {step_name!r} is not in {workflow}")
index = lines.index(marker) + 1
while index < len(lines) and not lines[index].startswith("        run:"):
    if lines[index].startswith("      - "):
        raise SystemExit(f"release-definition-location: the step {step_name!r} in {workflow} has no run block")
    index += 1
if index == len(lines):
    raise SystemExit(f"release-definition-location: the step {step_name!r} in {workflow} has no run block")
first = lines[index][len("        run:"):].strip()
if first != "|":
    # A one-line step: the command is the whole block.
    pathlib.Path(out).write_text(first + "\n", encoding="utf-8")
    raise SystemExit(0)
body = []
index += 1
while index < len(lines):
    line = lines[index]
    if line.strip() and not line.startswith("          "):
        break
    body.append(line[10:])
    index += 1
while body and not body[-1].strip():
    body.pop()
pathlib.Path(out).write_text("\n".join(body) + "\n", encoding="utf-8")
PY
}

declared_list() { # <step block> <variable>
  python3 - "$1" "$2" <<'PY'
import pathlib
import sys

text = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
marker = f"for {sys.argv[2]} in "
start = text.find(marker)
if start == -1:
    raise SystemExit(0)
end = text.find("; do", start)
print("\n".join(text[start + len(marker):end].replace("\\\n", " ").split()))
PY
}

if ! git cat-file -e "${release_commit}^{commit}" 2>/dev/null; then
  fail "the stranded release merge ${release_commit} is not available in this checkout; this control replays the publisher against that exact tree and cannot substitute another"
fi
if [[ "${failures}" -ne 0 ]]; then
  echo "release-definition-location: FAIL (${failures} case(s))" >&2
  exit 1
fi

# --- the fixture: the release tree -------------------------------------------
# A full-history checkout of the recorded merge, which is what the run's
# workspace is: `actions/checkout` at the resolved commit with `fetch-depth: 0`.
# Its object database therefore carries `github.sha` as well, as the runner's
# does, and the materialization step can fetch by name from it if it must.
git clone --quiet "${repo_root}" "${tmp}/workspace"
git -C "${tmp}/workspace" checkout --quiet --detach "${release_commit}"
workspace="${tmp}/workspace"
release_version="$(cd "${workspace}" && ./scripts/read-version.sh)"

# The discriminating tree. Reading this checkout's VERSION and demanding it differ
# from the release tree's made the divergence incidental: it held only while the
# branch had not yet absorbed the candidate, and the standing premain -> staging
# back-merge makes the branch record exactly the candidate's version. A converged
# pair cannot show which tree a release fact came from, so the fixture supplies a
# real divergent tree instead - derived from history rather than hardcoded, so it
# survives the next version bump.
discriminating_commit=""
discriminating_version=""
while read -r candidate; do
  git -C "${repo_root}" cat-file -e "${candidate}:scripts/verify-release-dispatch-inputs.sh" 2>/dev/null || continue
  candidate_version="$(git -C "${repo_root}" show "${candidate}:VERSION" 2>/dev/null | awk 'NR==1 {print $1}')"
  [[ -n "${candidate_version}" ]] || continue
  if [[ "${candidate_version}" != "${release_version}" ]]; then
    discriminating_commit="${candidate}"
    discriminating_version="${candidate_version}"
    break
  fi
done < <(git -C "${repo_root}" rev-list "${definition_sha}")
if [[ -z "${discriminating_commit}" ]]; then
  fail "no commit reachable from ${definition_sha} carries the agreement script and records a version other than the release tree's ${release_version}; the replay could not tell which tree a release fact came from"
  echo "release-definition-location: FAIL (${failures} case(s))" >&2
  exit 1
fi
git clone --quiet "${repo_root}" "${tmp}/discriminating"
git -C "${tmp}/discriminating" checkout --quiet --detach "${discriminating_commit}"
discriminating_tree="${tmp}/discriminating"
discriminating_recorded="$(cd "${discriminating_tree}" && ./scripts/read-version.sh)"
if [[ "${discriminating_recorded}" != "${discriminating_version}" ]]; then
  fail "the discriminating tree ${discriminating_commit} records ${discriminating_recorded}, not ${discriminating_version}"
  echo "release-definition-location: FAIL (${failures} case(s))" >&2
  exit 1
fi
pass "the fixture carries a tree whose VERSION the release tree does not record: ${discriminating_commit} records ${discriminating_version}, the release tree ${release_commit} records ${release_version}"
if [[ "${release_version}" == "${definition_version}" ]]; then
  pass "the definition location ${definition_sha} records ${definition_version}, the release tree's version; a back-merged branch releasing the candidate it carries converges, so the divergence the replay needs is the real tree above"
else
  pass "the definition tree ${definition_sha} records ${definition_version}, the release tree ${release_commit} records ${release_version}"
fi


lanes=(
  ".github/workflows/prerelease.yml|Materialize the definition tree's release scripts (release preflight)|Verify release workflow invariants (release preflight)|prerelease|premain"
  ".github/workflows/release.yml|Materialize the definition tree's release scripts (stable release preflight)|Verify release workflow invariants (stable release preflight)|stable|main"
)

release_definition_dir=""
for lane in "${lanes[@]}"; do
  file="${lane%%|*}"
  rest="${lane#*|}"
  materialize_step="${rest%%|*}"
  rest="${rest#*|}"
  invariants_step="${rest%%|*}"
  rest="${rest#*|}"
  channel="${rest%%|*}"
  ref="${rest##*|}"

  materialize_block="${tmp}/${channel}-materialize.sh"
  invariants_block="${tmp}/${channel}-invariants.sh"
  if ! extract_run_block "${file}" "${materialize_step}" "${materialize_block}"; then
    fail "${channel}: the materialization step could not be read out of ${file}"
    continue
  fi
  if ! extract_run_block "${file}" "${invariants_step}" "${invariants_block}"; then
    fail "${channel}: the invariants step could not be read out of ${file}"
    continue
  fi
  # The runner's environment for one step: the same variables, the same
  # `GITHUB_ENV` and `GITHUB_STEP_SUMMARY` files, the workspace as the release
  # tree, `github.sha` as this checkout.
  # Each lane is its own job on its own runner, so it gets its own temporary
  # directory: the definition directory is named after the run, and a second lane
  # on the same runner would refuse a directory it did not create.
  mkdir -p "${tmp}/runner-temp-${channel}"
  : > "${tmp}/${channel}-github-env"
  : > "${tmp}/${channel}-step-summary"
  step_env=(
    "DEFINITION_SHA=${definition_sha}"
    "RELEASE_COMMIT=${release_commit}"
    "GITHUB_WORKSPACE=${workspace}"
    "RUNNER_TEMP=${tmp}/runner-temp-${channel}"
    "GITHUB_RUN_ID=0"
    "GITHUB_RUN_ATTEMPT=1"
    "GITHUB_ENV=${tmp}/${channel}-github-env"
    "GITHUB_STEP_SUMMARY=${tmp}/${channel}-step-summary"
    "GITHUB_REF=refs/heads/${ref}"
    "GITHUB_REPOSITORY=theory-cloud/AppTheory"
  )

  set +e
  materialize_out="$(cd "${workspace}" && env "${step_env[@]}" bash "${materialize_block}" 2>&1)"
  materialize_status=$?
  set -e
  if [[ "${materialize_status}" -ne 0 ]]; then
    fail "${channel}: the materialization step failed (exit ${materialize_status}): $(echo "${materialize_out}" | tail -n 3)"
    continue
  fi
  lane_definition_dir="$(sed -n 's/^RELEASE_DEFINITION_DIR=//p' "${tmp}/${channel}-github-env" | tail -n 1)"
  if [[ -z "${lane_definition_dir}" ]]; then
    fail "${channel}: the materialization step did not export RELEASE_DEFINITION_DIR"
    continue
  fi
  case "${lane_definition_dir}" in
    "${workspace}" | "${workspace}"/*)
      fail "${channel}: the definition location ${lane_definition_dir} is inside the release workspace"
      continue
      ;;
  esac
  if [[ ! -d "${lane_definition_dir}" ]]; then
    fail "${channel}: the definition location ${lane_definition_dir} is not a directory"
    continue
  fi

  # Everything the materialization step itself promises is present, read out of
  # the step rather than retyped here.
  missing=""
  for path in $(declared_list "${materialize_block}" required_path); do
    [[ -f "${lane_definition_dir}/${path}" ]] || missing="${missing} ${path}"
  done
  for script in $(declared_list "${materialize_block}" required_script); do
    [[ -f "${lane_definition_dir}/scripts/${script}" ]] || missing="${missing} scripts/${script}"
  done
  if [[ -n "${missing}" ]]; then
    fail "${channel}: the definition location is missing the paths the materialization step requires:${missing}"
    continue
  fi
  pass "${channel}: the materialization step, executed as written in ${file}, produced a definition location carrying every path it requires"

  # --- the step that died: replayed as written ------------------------------
  set +e
  invariants_out="$(cd "${workspace}" && env "${step_env[@]}" "RELEASE_DEFINITION_DIR=${lane_definition_dir}" "RELEASE_WORKFLOW_REPLAY_DEPTH=1" bash "${invariants_block}" 2>&1)"
  invariants_status=$?
  set -e
  if [[ "${invariants_status}" -ne 0 ]]; then
    fail "${channel}: the invariants step, executed from the materialized definition location, failed (exit ${invariants_status}): $(echo "${invariants_out}" | tail -n 4)"
    continue
  fi
  if [[ "${invariants_out}" != *"release-workflows: PASS"* ]]; then
    fail "${channel}: the invariants step exited 0 without its PASS line; the replayed step must be the real one"
    continue
  fi
  pass "${channel}: the invariants step, executed from the materialized definition location, verifies the definition tree (exit 0)"

  # ... and the location it verified is the definition commit itself, whole. A
  # listing of paths is a second fact that has to be kept in step with what that
  # verifier reads, and the round this repair follows is what an unasserted pair
  # costs; the invariants step above only passes because every path it reads is
  # there.
  if grep -q 'git archive' "${materialize_block}"; then
    fail "${channel}: the materialization enumerates paths (`git archive`); a listing has to be kept in step with what the definition verifier reads, and the round that shipped one drifted"
    continue
  fi
  location_head="$(git -C "${lane_definition_dir}" rev-parse HEAD 2>/dev/null || true)"
  if [[ "${location_head}" != "${definition_sha}" ]]; then
    fail "${channel}: the definition location stands at [${location_head}], not at github.sha ${definition_sha}; the verifier would not be reading the definition tree"
    continue
  fi
  if [[ -n "$(git -C "${lane_definition_dir}" status --porcelain --untracked-files=all)" ]]; then
    fail "${channel}: the definition location is not a clean checkout of ${definition_sha}: $(git -C "${lane_definition_dir}" status --porcelain --untracked-files=all | head -n 3)"
    continue
  fi
  pass "${channel}: the definition location is the definition commit itself - HEAD ${definition_sha}, clean, no path list"

  if [[ -z "${release_definition_dir}" ]]; then
    release_definition_dir="${lane_definition_dir}"
  fi
done

if [[ -z "${release_definition_dir}" ]]; then
  fail "no lane's definition location survived the invariants step, so no release script could be replayed from one"
  echo "release-definition-location: FAIL (${failures} case(s))" >&2
  exit 1
fi

# --- every other script the publisher runs from the definition location ------
# Each has to work where it is: its code from the definition location, its
# repository from the release tree it is given. A script that derived its tree
# from its own path would answer with the definition location's facts - and the
# discriminating tree records a version neither the definition location nor the
# release tree answers with, so this control can see it.
for script in "${definition_location_scripts[@]}"; do
  source_path="${release_definition_dir}/scripts/${script}"
  if [[ ! -f "${source_path}" ]]; then
    fail "${script} is not at the definition location, so the publisher cannot run it"
    continue
  fi
  if grep -Eq 'release_tree="[$][{](script_dir|BASH_SOURCE)' "${source_path}"; then
    fail "${script} derives its release tree from its own path; the release tree is the workspace or its explicit --release-tree"
    continue
  fi
  set +e
  self_test_out="$(cd "${release_definition_dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE bash "scripts/${script}" --self-test 2>&1)"
  self_test_status=$?
  set -e
  if [[ "${self_test_status}" -ne 0 ]]; then
    fail "${script} --self-test, run from the definition location, failed (exit ${self_test_status}): $(echo "${self_test_out}" | tail -n 3)"
    continue
  fi
  pass "${script}: runs from the definition location and never takes its release tree from its own path"
done

# The agreement check reads the VERSION of the tree it is given. Run from the
# definition location against the release tree it must answer that tree's own
# agreement, and given the discriminating tree it must refuse the RELEASE tree's
# version by name and quote the tree it was told to read - which is what a script
# reading its own directory would get exactly backwards.
set +e
agreement_out="$(cd "${release_definition_dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE \
  bash scripts/verify-release-dispatch-inputs.sh --channel prerelease \
  --tag-name "v${release_version}" --release-tree "${workspace}" 2>&1)"
agreement_status=$?
set -e
if [[ "${agreement_status}" -ne 0 ]]; then
  fail "the agreement check, run from the definition location against the release tree, refused that tree's own VERSION ${release_version} (exit ${agreement_status}): $(echo "${agreement_out}" | tail -n 2)"
else
  pass "the agreement check, run from the definition location, reads its VERSION from --release-tree (${release_version})"
fi

set +e
disagreement_out="$(cd "${release_definition_dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE \
  bash scripts/verify-release-dispatch-inputs.sh --channel prerelease \
  --tag-name "v${release_version}" --release-tree "${discriminating_tree}" 2>&1)"
disagreement_status=$?
set -e
if [[ "${disagreement_status}" -eq 0 ]]; then
  fail "the agreement check accepted v${release_version} - the release tree's own VERSION, and the definition location's - for a tree that records ${discriminating_version}, so it is reading the wrong tree"
elif [[ "${disagreement_out}" != *"records VERSION ${discriminating_version}"* ]]; then
  fail "the agreement check refused a tree that records ${discriminating_version}, but did not name that tree's version: $(echo "${disagreement_out}" | tail -n 2)"
else
  pass "the agreement check refuses v${release_version} for the tree ${discriminating_commit} that records ${discriminating_version}, so it reads the tree it is told to"
fi

# The commit resolver looks the commit up in the repository it is given: the
# release tree has it, a fresh repository does not.
git init -q "${tmp}/elsewhere"
set +e
resolver_out="$(cd "${release_definition_dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE \
  bash scripts/resolve-release-commit.sh --channel prerelease --event-name workflow_dispatch \
  --release-commit "${release_commit}" --release-tree "${workspace}" 2>&1)"
resolver_status=$?
set -e
if [[ "${resolver_status}" -ne 0 || "${resolver_out}" != *"${release_commit}"* ]]; then
  fail "the commit resolver, run from the definition location, did not resolve the commit in the release tree (exit ${resolver_status}): $(echo "${resolver_out}" | tail -n 2)"
else
  pass "the commit resolver, run from the definition location, resolves the commit in the release tree"
fi

set +e
resolver_elsewhere="$(cd "${release_definition_dir}" && env -u GITHUB_WORKSPACE -u RELEASE_TREE \
  bash scripts/resolve-release-commit.sh --channel prerelease --event-name workflow_dispatch \
  --release-commit "${release_commit}" --release-tree "${tmp}/elsewhere" 2>&1)"
resolver_elsewhere_status=$?
set -e
if [[ "${resolver_elsewhere_status}" -eq 0 ]]; then
  fail "the commit resolver, given a repository without that commit, still resolved it; it is reading the definition location instead of --release-tree"
elif [[ "${resolver_elsewhere}" != *"is not a commit in this repository"* ]]; then
  fail "the commit resolver refused a repository without that commit, but not by name: $(echo "${resolver_elsewhere}" | tail -n 2)"
else
  pass "the commit resolver refuses a --release-tree that does not carry the commit, so it reads the tree it is told to"
fi

if [[ "${failures}" -ne 0 ]]; then
  echo "release-definition-location: FAIL (${failures} case(s))" >&2
  exit 1
fi
echo "release-definition-location: PASS"
