#!/usr/bin/env bash
# Purpose: upload already-built release assets to an existing GitHub Release.
#
# The upload is the one publisher step that talks to a release that was created
# seconds earlier, and GitHub answers a draft release inconsistently inside that
# window: run 49451004841 uploaded four of seven assets and was answered
# "release not found" for the fifth, against a draft that existed, which ended
# the publication and left the release stranded. One transient answer is not a
# failed release, so the upload retries a *narrow* transient predicate - the
# `release not found` answer and a 5xx - a bounded number of times with backoff.
# Anything else (a 4xx, an auth error, a validation error) is an answer GitHub
# gave on purpose and is never retried. Exhausting the bound fails closed with
# the attempt count.
#
# A retried upload can never publish a partial set: the draft's uploaded asset
# names are compared against this run's built set before the release becomes
# public, and the published release is downloaded and checksum-verified after.
set -euo pipefail

# assert_exact_published_asset_set compares the uploaded asset names on a
# published release against the expected uploaded basenames. Both directions
# matter: a missing expected asset and an unexpected uploaded asset are equally
# untrustworthy. GitHub's auto-generated source archives are exposed as
# zipball_url/tarball_url and never appear in `gh release view --json assets`,
# so exact set equality needs no carve-out for them.
assert_exact_published_asset_set() {
  local published_names="$1"
  shift
  local expected_names=("$@")

  local expected_name
  for expected_name in "${expected_names[@]}"; do
    if ! grep -Fxq "${expected_name}" <<<"${published_names}"; then
      echo "release-assets: FAIL (published release is missing immutable asset ${expected_name})" >&2
      return 1
    fi
  done

  local published_name
  while IFS= read -r published_name; do
    if [[ -z "${published_name}" ]]; then
      continue
    fi

    local is_expected=false
    for expected_name in "${expected_names[@]}"; do
      if [[ "${published_name}" == "${expected_name}" ]]; then
        is_expected=true
        break
      fi
    done

    if [[ "${is_expected}" != "true" ]]; then
      echo "release-assets: FAIL (published release carries unexpected uploaded asset ${published_name}; refusing to trust assets outside the current build)" >&2
      return 1
    fi
  done <<<"${published_names}"

  return 0
}

# --- bounded upload retry -------------------------------------------------
#
# The bound is deliberately small: a publisher job must not approach the job
# timeout because GitHub was briefly inconsistent, and the failure this repairs
# is a sub-second read-after-create race, not an outage. Three attempts with 1 s
# doubling to 2 s is 3 s of waiting per asset in the worst case.
upload_max_attempts=3
upload_initial_backoff_seconds=1

# The transient predicate is narrow on purpose. `release not found` is what a
# draft looks like while GitHub's read path catches up with its write; a 5xx is
# the same load condition. Everything else is an answer, not a load failure.
upload_answer_is_transient() {
  local answer="$1"

  grep -Eqi 'release not found|HTTP 5[0-9][0-9]' <<<"${answer}"
}

# upload_draft_asset uploads one asset to the draft release, retrying only a
# transient answer, and logs every attempt. It never retries a non-transient
# answer and never exceeds upload_max_attempts.
upload_draft_asset() {
  local asset_path="$1"
  local asset_name=""
  local attempt=1
  local delay="${upload_initial_backoff_seconds}"
  local output=""
  local status=0

  asset_name="$(basename "${asset_path}")"

  while :; do
    set +e
    output="$(gh release upload "${tag}" "${asset_path}" --clobber 2>&1)"
    status=$?
    set -e

    if (( status == 0 )); then
      if (( attempt > 1 )); then
        echo "release-assets: RETRY (${tag} ${asset_name} uploaded on attempt ${attempt}/${upload_max_attempts})"
      fi
      return 0
    fi

    if ! upload_answer_is_transient "${output}"; then
      printf '%s\n' "${output}" >&2
      echo "release-assets: FAIL (${tag} failed to upload draft asset ${asset_name} on attempt ${attempt}/${upload_max_attempts}; the answer is not transient, so it is not retried)" >&2
      return 1
    fi

    if (( attempt >= upload_max_attempts )); then
      printf '%s\n' "${output}" >&2
      echo "release-assets: FAIL (${tag} failed to upload draft asset ${asset_name}: transient answer on ${upload_max_attempts} attempt(s), the bound, so the publication fails closed)" >&2
      return 1
    fi

    echo "release-assets: RETRY (${tag} ${asset_name} attempt ${attempt}/${upload_max_attempts} answered transiently; retrying in ${delay}s)"
    sleep "${delay}"
    delay=$(( delay * 2 ))
    attempt=$(( attempt + 1 ))
  done
}

# The upload self-test proves the retry against a stub gh that fails on the path,
# both directions: a bounded number of transient answers still completes the
# upload and the exact uploaded set still verifies, and exhausting the bound
# fails closed with the count. A non-transient answer is never retried.
run_upload_self_test() {
  local tmp failures=0 asset_names published_names
  tmp="$(mktemp -d)"
  trap 'rm -rf "${tmp}"' RETURN

  mkdir -p "${tmp}/bin" "${tmp}/state" "${tmp}/dist"
  asset_names=(
    "apptheory-7.10.0rc0.tar.gz"
    "apptheory-7.10.0rc0-py3-none-any.whl"
    "SHA256SUMS.txt"
  )
  local name
  for name in "${asset_names[@]}"; do
    printf 'asset %s\n' "${name}" >"${tmp}/dist/${name}"
  done

  cat >"${tmp}/bin/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ "${1:-}" == "release" && "${2:-}" == "upload" ]] || {
  echo "stub gh: unexpected call: $*" >&2
  exit 1
}
asset_path="${4:-}"
count_file="${STUB_STATE}/count.$(basename "${asset_path}")"
attempt=0
if [[ -f "${count_file}" ]]; then
  attempt="$(cat "${count_file}")"
fi
attempt=$((attempt + 1))
printf '%s
' "${attempt}" >"${count_file}"
printf '%s
' "$(basename "${asset_path}")" >>"${STUB_STATE}/attempts.log"

STUB_MODE="${STUB_MODE:-notfound}"
if [[ "${STUB_MODE}" == "reject" ]]; then
  echo "HTTP 422: Validation Failed" >&2
  exit 1
fi
if (( attempt <= STUB_FAILURES )); then
  if [[ "${STUB_MODE}" == "server" ]]; then
    echo "gh: Server Error (HTTP 502)" >&2
  else
    echo "release not found" >&2
  fi
  exit 1
fi
printf '%s
' "$(basename "${asset_path}")" >>"${STUB_STATE}/uploaded.log"
STUB
  chmod +x "${tmp}/bin/gh"

  tag="v7.10.0-rc"

  # Case 1: two transient answers per asset, then success. The upload completes
  # and the exact uploaded set still verifies.
  rm -f "${tmp}/state"/*.log "${tmp}/state"/count.*
  local output status
  for name in "${asset_names[@]}"; do
    set +e
    output="$(PATH="${tmp}/bin:${PATH}" STUB_STATE="${tmp}/state" STUB_FAILURES=2 STUB_MODE=notfound \
      upload_draft_asset "${tmp}/dist/${name}" 2>&1)"
    status=$?
    set -e
    if (( status != 0 )); then
      printf '%s\n' "${output}" >&2
      echo "release-assets: upload self-test FAIL (a transient answer within the bound must still upload ${name})" >&2
      failures=$((failures + 1))
    fi
    if [[ "${output}" != *"RETRY"*"attempt 1/${upload_max_attempts}"* ]] || \
      [[ "${output}" != *"uploaded on attempt 3/${upload_max_attempts}"* ]]; then
      printf '%s\n' "${output}" >&2
      echo "release-assets: upload self-test FAIL (the retry of ${name} must log each attempt and the successful one)" >&2
      failures=$((failures + 1))
    fi
  done
  published_names="$(cat "${tmp}/state/uploaded.log")"
  if ! assert_exact_published_asset_set "${published_names}" \
    "apptheory-7.10.0rc0.tar.gz" "apptheory-7.10.0rc0-py3-none-any.whl" "SHA256SUMS.txt" >/dev/null 2>&1; then
    echo "release-assets: upload self-test FAIL (a retried upload must still produce the exact uploaded set)" >&2
    failures=$((failures + 1))
  fi
  if (( failures == 0 )); then
    echo "release-assets: upload self-test PASS (a transient answer is retried within the bound and the exact uploaded set verifies)"
  fi

  # Case 2: a 5xx is the same load condition and is retried too.
  rm -f "${tmp}/state"/*.log "${tmp}/state"/count.*
  set +e
  output="$(PATH="${tmp}/bin:${PATH}" STUB_STATE="${tmp}/state" STUB_FAILURES=1 STUB_MODE=server \
    upload_draft_asset "${tmp}/dist/SHA256SUMS.txt" 2>&1)"
  status=$?
  set -e
  if (( status != 0 )) || [[ "${output}" != *"uploaded on attempt 2/${upload_max_attempts}"* ]]; then
    printf '%s\n' "${output}" >&2
    echo "release-assets: upload self-test FAIL (a 5xx must be retried like the release-not-found answer)" >&2
    failures=$((failures + 1))
  else
    echo "release-assets: upload self-test PASS (a 5xx is retried within the bound)"
  fi

  # Case 3: exhausting the bound fails closed and states the count.
  rm -f "${tmp}/state"/*.log "${tmp}/state"/count.*
  set +e
  output="$(PATH="${tmp}/bin:${PATH}" STUB_STATE="${tmp}/state" STUB_FAILURES=99 STUB_MODE=notfound \
    upload_draft_asset "${tmp}/dist/SHA256SUMS.txt" 2>&1)"
  status=$?
  set -e
  if (( status == 0 )) || [[ "${output}" != *"on ${upload_max_attempts} attempt(s), the bound"* ]]; then
    printf '%s\n' "${output}" >&2
    echo "release-assets: upload self-test FAIL (exhausting the retry bound must fail closed with the count)" >&2
    failures=$((failures + 1))
  else
    echo "release-assets: upload self-test PASS (exhausting the bound fails closed with the count)"
  fi

  # Case 4: a non-transient answer is an answer, not a load failure: one call.
  rm -f "${tmp}/state"/*.log "${tmp}/state"/count.*
  set +e
  output="$(PATH="${tmp}/bin:${PATH}" STUB_STATE="${tmp}/state" STUB_FAILURES=99 STUB_MODE=reject \
    upload_draft_asset "${tmp}/dist/SHA256SUMS.txt" 2>&1)"
  status=$?
  set -e
  calls="$(wc -l <"${tmp}/state/attempts.log" | tr -d ' ')"
  if (( status == 0 )) || [[ "${calls}" != "1" ]] || [[ "${output}" != *"not transient, so it is not retried"* ]]; then
    printf '%s\n' "${output}" >&2
    echo "release-assets: upload self-test FAIL (a 4xx must be answered once, never retried; calls=${calls})" >&2
    failures=$((failures + 1))
  else
    echo "release-assets: upload self-test PASS (a non-transient answer is never retried)"
  fi

  if (( failures > 0 )); then
    echo "release-assets: upload self-test FAIL (${failures} case(s))" >&2
    return 1
  fi
  echo "release-assets: upload self-test PASS"
  return 0
}

self_test() {
  local failures=0

  if ! assert_exact_published_asset_set \
    $'dist/apptheory-5.0.2-py3-none-any.whl\ndist/SHA256SUMS.txt' \
    'dist/apptheory-5.0.2-py3-none-any.whl' 'dist/SHA256SUMS.txt' >/dev/null 2>&1; then
    echo "release-assets: self-test FAIL (an exact uploaded asset set must pass)" >&2
    failures=$((failures + 1))
  fi

  if assert_exact_published_asset_set \
    $'dist/apptheory-5.0.2-py3-none-any.whl\ndist/unexpected-extra.tgz' \
    'dist/apptheory-5.0.2-py3-none-any.whl' >/dev/null 2>&1; then
    echo "release-assets: self-test FAIL (an extra uploaded asset must fail the inverse set check)" >&2
    failures=$((failures + 1))
  fi

  if assert_exact_published_asset_set \
    $'dist/apptheory-5.0.2-py3-none-any.whl' \
    'dist/apptheory-5.0.2-py3-none-any.whl' 'dist/SHA256SUMS.txt' >/dev/null 2>&1; then
    echo "release-assets: self-test FAIL (a missing uploaded asset must fail)" >&2
    failures=$((failures + 1))
  fi

  if (( failures > 0 )); then
    echo "release-assets: self-test FAIL (${failures} case(s))" >&2
    return 1
  fi

  echo "release-assets: self-test PASS"
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  if self_test; then
    exit 0
  fi
  exit 1
fi

if [[ "${1:-}" == "--self-test-upload" ]]; then
  if run_upload_self_test; then
    exit 0
  fi
  exit 1
fi

# The release tree is the workspace - the commit the run acts on - always. This
# script is materialized from the workflow definition's tree (a release it
# recovers may predate it), so it is never derived from this script's own path:
# it builds, tags and publishes in the release tree and nothing else.
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
release_tree="${RELEASE_TREE:-${GITHUB_WORKSPACE:-$(pwd -P)}}"
if [[ ! -d "${release_tree}" ]]; then
  echo "release-assets: FAIL (the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE)" >&2
  exit 1
fi
release_tree="$(cd "${release_tree}" && pwd -P)"
cd "${release_tree}"
# The script's own helper library travels with it from the definition tree.
# shellcheck source=scripts/lib/cleanup-safety.sh
source "${script_dir}/lib/cleanup-safety.sh"

tag=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release-tree)
      release_tree="${2:-}"
      shift 2
      ;;
    -*)
      echo "release-assets: FAIL (unknown option $1)" >&2
      exit 1
      ;;
    *)
      if [[ -n "${tag}" ]]; then
        echo "release-assets: FAIL (usage: $0 <tag> [--release-tree <dir>])" >&2
        exit 1
      fi
      tag="$1"
      shift
      ;;
  esac
done

if [[ -z "${tag}" ]]; then
  echo "release-assets: FAIL (usage: $0 <tag> [--release-tree <dir>])" >&2
  exit 1
fi

if [[ ! -d "${release_tree}" ]]; then
  echo "release-assets: FAIL (the release tree ${release_tree} is not a directory; pass --release-tree or set GITHUB_WORKSPACE)" >&2
  exit 1
fi
release_tree="$(cd "${release_tree}" && pwd -P)"
cd "${release_tree}"

# The commit this run publishes is the recorded release merge. It is not inferred
# from a branch, a tag or the run head: it is handed in by the lane, which proved
# it is the merge commit of the generated release PR, and every path below -
# create, recover, verify - is refused unless the source it would build, tag and
# publish is exactly that commit.
release_commit="${RELEASE_COMMIT:-}"
if [[ ! "${release_commit}" =~ ^[0-9a-fA-F]{40}$ ]]; then
  echo "release-assets: FAIL (RELEASE_COMMIT is [${release_commit:-<empty>}] rather than the 40-character recorded release merge; this publisher publishes the merge commit of the generated release PR, never the run head or a branch tip)" >&2
  exit 1
fi
release_commit="$(printf '%s' "${release_commit}" | tr 'A-Z' 'a-z')"

if ! command -v gh >/dev/null 2>&1; then
  echo "release-assets: FAIL (gh not found)" >&2
  exit 1
fi

remote="${GIT_REMOTE:-origin}"
main_branch="${MAIN_BRANCH:-main}"
premain_branch="${PREMAIN_BRANCH:-premain}"

release_asset_globs=(
  'dist/theory-cloud-apptheory*.tgz'
  'dist/apptheory*.whl'
  'dist/apptheory*.tar.gz'
  'dist/SHA256SUMS.txt'
)

sha256_file() {
  local path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${path}" | awk '{print $1}'
  else
    shasum -a 256 "${path}" | awk '{print $1}'
  fi
}

release_is_draft() {
  gh release view "${tag}" --json isDraft --jq '.isDraft'
}

release_target_commitish() {
  gh release view "${tag}" --json targetCommitish --jq '.targetCommitish // ""'
}

resolve_commitish() {
  local ref="$1"
  git rev-parse --verify --quiet "${ref}^{commit}" 2>/dev/null
}

collect_release_assets() {
  local -n out="$1"
  out=()

  for asset_glob in "${release_asset_globs[@]}"; do
    shopt -s nullglob
    matches=( ${asset_glob} )
    shopt -u nullglob
    if (( ${#matches[@]} == 0 )); then
      echo "release-assets: FAIL (missing asset matching ${asset_glob})" >&2
      exit 1
    fi

    out+=( "${matches[@]}" )
  done
}

release_major() {
  local release_tag="$1"

  if [[ ! "${release_tag}" =~ ^v([0-9]+)\.[0-9]+\.[0-9]+(-rc(\.[0-9]+)?)?$ ]]; then
    echo "release-assets: FAIL (unsupported release tag '${release_tag}')" >&2
    return 1
  fi
  printf '%s\n' "${BASH_REMATCH[1]}"
}

publish_and_verify_go_modules() {
  local major

  major="$(release_major "${tag}")" || return 1
  if (( major < 2 )); then
    echo "release-assets: SKIP (${tag} predates the v2 Go module tag transaction)"
    return 0
  fi

  scripts/publish-go-module-tags.sh "${tag}" "${source_commit}"
  scripts/verify-go-module-tags.sh "${tag}" "${source_commit}"
}

verify_go_modules() {
  local major

  major="$(release_major "${tag}")" || return 1
  if (( major < 2 )); then
    return 0
  fi

  scripts/verify-go-module-tags.sh "${tag}" "${source_commit}"
}

assert_release_target_matches_source() {
  local current_target="$1"
  local resolved_target=""

  if [[ -z "${current_target}" ]]; then
    echo "release-assets: FAIL (${tag} published release has no targetCommitish; refusing to trust immutable assets)" >&2
    return 1
  fi

  resolved_target="$(resolve_commitish "${current_target}" || true)"
  if [[ -z "${resolved_target}" ]]; then
    echo "release-assets: FAIL (${tag} release target ${current_target} is not available after fetching refs)" >&2
    return 1
  fi

  if [[ "${resolved_target}" != "${source_commit}" ]]; then
    echo "release-assets: FAIL (${tag} release target ${resolved_target} does not match source ${source_commit})" >&2
    return 1
  fi
}

# download_and_compare_assets downloads the assets a release carries and, for
# every file this run built, compares the downloaded bytes with the built file;
# then it requires the carried set to be exactly the built set. It is the one
# routine behind both closures: the draft's before the release becomes public,
# and the published release's after.
download_and_compare_assets() {
  local state_label="$1"
  local download_dir=""
  local carried_names=""
  local expected_names=()

  carried_names="$(gh release view "${tag}" --json assets --jq '.assets[].name')"

  download_dir="$(mktemp -d)"
  cleanup_download_dir() {
    rm -rf "${download_dir}"
  }
  trap cleanup_download_dir RETURN

  for asset_path in "${asset_paths[@]}"; do
    asset_name="$(basename "${asset_path}")"
    expected_names+=("${asset_name}")
    if ! grep -Fxq "${asset_name}" <<<"${carried_names}"; then
      echo "release-assets: FAIL (${tag} ${state_label} is missing asset ${asset_name})" >&2
      trap - RETURN
      cleanup_download_dir
      return 1
    fi

    rm -f "${download_dir}/${asset_name}"
    gh release download "${tag}" --pattern "${asset_name}" --dir "${download_dir}" >/dev/null
    if [[ ! -f "${download_dir}/${asset_name}" ]]; then
      echo "release-assets: FAIL (${tag} ${state_label} asset ${asset_name} did not download)" >&2
      trap - RETURN
      cleanup_download_dir
      return 1
    fi

    expected_sha="$(sha256_file "${asset_path}")"
    actual_sha="$(sha256_file "${download_dir}/${asset_name}")"
    if [[ "${actual_sha}" != "${expected_sha}" ]]; then
      echo "release-assets: FAIL (${tag} ${state_label} asset ${asset_name} sha256 ${actual_sha} does not match the build ${expected_sha})" >&2
      trap - RETURN
      cleanup_download_dir
      return 1
    fi
  done

  if ! assert_exact_published_asset_set "${carried_names}" "${expected_names[@]}"; then
    echo "release-assets: FAIL (${tag} ${state_label} asset set is not exactly the current build)" >&2
    trap - RETURN
    cleanup_download_dir
    return 1
  fi

  trap - RETURN
  cleanup_download_dir
  return 0
}

# The draft's bytes are proven before the release becomes public. A draft is
# rebuildable: a mismatch here leaves the release exactly where it was - still a
# draft - and the next recovery re-uploads and re-verifies. The alternative,
# verifying only after `gh release edit --draft=false`, publishes bytes nobody
# has compared and cannot unpublish them.
verify_draft_release_assets() {
  local current_target=""

  current_target="$(release_target_commitish)"
  # The publish below re-pins the target to the build commit, so the draft's
  # pre-publication target is not asserted here; the bytes and the set are.
  if ! download_and_compare_assets "draft release"; then
    echo "release-assets: FAIL (${tag} draft is not this run's build; refusing to publish it. The release is still a draft, so the next recovery re-uploads and re-verifies it)" >&2
    return 1
  fi

  echo "release-assets: PASS (${tag} draft carries exactly this run's build, byte for byte)"
}

verify_published_release_assets() {
  local current_target=""

  current_target="$(release_target_commitish)"
  assert_release_target_matches_source "${current_target}" || return 1

  if ! download_and_compare_assets "published release"; then
    return 1
  fi

  echo "release-assets: SKIP (${tag} already published with matching immutable assets)"
}

# A published release cannot be completed or corrected by anyone: GitHub makes it
# immutable, so a repair path could never execute. A published release that is not
# this run's build is therefore a named dead end, not a failure to retry.
name_published_damage() {
  echo "release-assets: FAIL (state=published-damaged: ${tag} is published at ${source_commit} of the recorded release merge, but its immutable assets are not this run's build: $(sed -n '1,3p' <<<"$1" | tr '\n' ' '))" >&2
  echo "release-assets: action (a published GitHub Release is immutable, so its assets can be neither completed nor corrected; this run publishes nothing. Recover forward by cutting a new version through the release train)" >&2
}

git fetch "${remote}" "${main_branch}" "${premain_branch}" --tags --force

release_exists=false
if gh release view "${tag}" >/dev/null 2>&1; then
  release_exists=true
fi

is_draft=""
target_commitish=""
tag_ref="refs/tags/${tag}"
source_ref=""
allow_untagged_draft=false

# The source is resolved before anything is created, built, tagged or published,
# so the create-only path is guarded exactly like every other path: a draft is
# never created for a source this run would not publish.
if git show-ref --verify --quiet "${tag_ref}"; then
  source_ref="${tag}"
else
  if [[ "${release_exists}" != "true" ]]; then
    echo "release-assets: FAIL (${tag} has no release and no git tag; refusing to create a tag from a branch default)" >&2
    exit 1
  fi

  is_draft="$(release_is_draft)"
  target_commitish="$(release_target_commitish)"

  if [[ "${is_draft}" != "true" ]]; then
    echo "release-assets: FAIL (${tag} published release has no local tag ref; refusing to trust immutable assets)" >&2
    exit 1
  fi
  if [[ -z "${target_commitish}" ]]; then
    echo "release-assets: FAIL (${tag} draft release has no tag ref and no targetCommitish)" >&2
    exit 1
  fi
  # A branch- or tag-named target is not authority either: it is resolved, and
  # the guards below judge the commit it resolves to.
  source_ref="${target_commitish}"
  allow_untagged_draft=true
fi

if ! git rev-parse --verify --quiet "${source_ref}^{commit}" >/dev/null; then
  echo "release-assets: FAIL (${tag} source ${source_ref} is not available after fetching ${main_branch}/${premain_branch}/tags)" >&2
  exit 1
fi

source_commit="$(git rev-parse "${source_ref}^{commit}")"
source_commit="$(printf '%s' "${source_commit}" | tr 'A-Z' 'a-z')"

# The guard that makes "it never publishes from a commit that is not the
# recorded release merge" true on every path: the tag, the draft's target or the
# branch a target names may point anywhere, and this run publishes only the
# merge commit the lane proved. Anything else refuses by name, before a draft
# exists, before the workspace is touched, and before a byte is built.
if [[ "${source_commit}" != "${release_commit}" ]]; then
  echo "release-assets: FAIL (${tag} resolves to source ${source_commit} but this run publishes the recorded release merge ${release_commit}: refusing to build, tag or publish another commit's bytes)" >&2
  exit 1
fi

if [[ "${release_exists}" != "true" ]]; then
  # Source code zip/tar is auto-attached by GitHub. Framework assets are uploaded below.
  gh release create "${tag}" --verify-tag --generate-notes --draft
fi

is_draft="$(release_is_draft)"

# assert_disposable_build_workspace proves the checkout this publisher builds in
# cannot carry work it would destroy.
#
# Every blessed invocation is a hosted runner's per-job workspace: the runner
# allocates it, actions/checkout cleans it, and nothing in it survives the job.
# Anything else - a developer's registered clone, a persisted CI volume - holds
# operator state, so the publisher refuses it instead of resetting or cleaning
# it (Factory docs/162: a recursive cleanup of a checkout was not this tool's to
# destroy). The tree must also already equal its HEAD, because the asset build
# must see the immutable source and nothing else: a modified or untracked file
# would change what gets published.
assert_disposable_build_workspace() {
  local workspace_real=""
  local dirty=""

  workspace_real="$(pwd -P)"
  if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
    echo "release-assets: FAIL (${workspace_real} is not a hosted runner workspace; this publisher removes the owned build output and detaches HEAD, so it never touches a checkout that may persist. Publish from the release workflow, or export the immutable source with 'git archive' into a throwaway directory and build there.)" >&2
    exit 1
  fi
  if [[ -n "${GITHUB_WORKSPACE:-}" ]] &&
    [[ "$(cd "${GITHUB_WORKSPACE}" 2>/dev/null && pwd -P)" != "${workspace_real}" ]]; then
    echo "release-assets: FAIL (${workspace_real} is not the runner's own workspace ${GITHUB_WORKSPACE})" >&2
    exit 1
  fi
  dirty="$(git status --porcelain=v1 --untracked-files=normal)"
  if [[ -n "${dirty}" ]]; then
    echo "release-assets: FAIL (the workspace carries modified or untracked files this publisher must not delete: $(printf '%s' "${dirty}" | head -n 5))" >&2
    exit 1
  fi
}

# Start the asset build from a clean tree for the resolved immutable release
# source. The only thing removed is the contents of dist/, the build output this
# publisher owns; a stale artifact left by an earlier attempt must not reach the
# checksums.
#
# dist/ is the owned root, not the workspace: the workspace is a git checkout, and
# an owned root is never a checkout or an ancestor of one (Factory docs/162,
# AT1384-CLN-ROOT-CLAIM), so proving the workspace would let this publisher reach
# tracked source. Every removal below is a strict descendant of dist/.
assert_disposable_build_workspace

# The build anchor: the workspace stands on the commit this run publishes before
# anything in it is replaced. The job checks the release commit out and proves
# it; this is the publisher proving it for itself, so the tree that builds is the
# tree being released even if a caller assembled the workspace by hand.
workspace_head="$(git rev-parse HEAD 2>/dev/null || true)"
if [[ "${workspace_head}" != "${release_commit}" ]]; then
  echo "release-assets: FAIL (the build workspace stands on ${workspace_head:-<not a checkout>} but this run publishes the recorded release merge ${release_commit}; the publisher builds only the tree being released)" >&2
  exit 1
fi

build_root="$(pwd -P)"
release_output="${build_root}/dist"
mkdir -p -- "${release_output}"
if ! release_output_real="$(cleanup_safety_owned_root "${release_output}" "release build output")"; then
  echo "release-assets: FAIL (refusing to clear ${release_output}: see cleanup-safety above)" >&2
  exit 1
fi
if ! cleanup_safety_clear_root "${release_output_real}" "release build output"; then
  echo "release-assets: FAIL (refusing to clear ${release_output}: see cleanup-safety above)" >&2
  exit 1
fi
git switch --detach "${source_commit}"

if [[ "${allow_untagged_draft}" == "true" ]]; then
  ALLOW_UNTAGGED_DRAFT_RELEASE=true \
    DRAFT_RELEASE_IS_DRAFT="${is_draft}" \
    DRAFT_RELEASE_TARGET="${target_commitish}" \
    scripts/verify-release-branch.sh "${tag}"
else
  scripts/verify-release-branch.sh "${tag}"
fi

echo "release-assets: source ${source_commit} for ${tag}"
{
  echo "### Release asset source"
  echo ""
  echo "- Tag: \`${tag}\`"
  echo "- Source commit: \`${source_commit}\`"
} >> "${GITHUB_STEP_SUMMARY:-/dev/null}"

export SOURCE_DATE_EPOCH="$(git show -s --format=%ct HEAD)"
scripts/verify-version-alignment.sh
make build
scripts/generate-checksums.sh
scripts/render-release-notes.sh "${tag}"

asset_paths=()
collect_release_assets asset_paths

# Create-only root and nested Go tags are committed before any draft release
# becomes public. Exact direct resolution is part of the same transaction.
publish_and_verify_go_modules

is_draft="$(release_is_draft)"
if [[ "${is_draft}" != "true" ]]; then
  if ! verify_published_release_assets; then
    name_published_damage
    exit 1
  fi
  git fetch "${remote}" tag "${tag}" --force
  scripts/verify-release-branch.sh "${tag}"
  echo "release-assets: PASS (${tag} source=${source_commit})"
  exit 0
fi

for asset_path in "${asset_paths[@]}"; do
  # Draft recovery must never trust pre-existing asset bytes by filename.
  # Always replace the draft asset with the artifact built and checksummed
  # from source_commit in this run before publishing the immutable release.
  if ! upload_draft_asset "${asset_path}"; then
    is_draft="$(release_is_draft)"
    if [[ "${is_draft}" != "true" ]]; then
      if ! verify_published_release_assets; then
        name_published_damage
        exit 1
      fi
      git fetch "${remote}" tag "${tag}" --force
      scripts/verify-release-branch.sh "${tag}"
      echo "release-assets: PASS (${tag} source=${source_commit})"
      exit 0
    fi

    echo "release-assets: FAIL (${tag} failed to upload draft asset $(basename "${asset_path}"))" >&2
    exit 1
  fi
done

prerelease_flag=()
if [[ "${tag}" =~ -rc(\.|$) ]]; then
  prerelease_flag=(--prerelease)
fi

is_draft="$(release_is_draft)"
if [[ "${is_draft}" != "true" ]]; then
  if ! verify_published_release_assets; then
    name_published_damage
    exit 1
  fi
  git fetch "${remote}" tag "${tag}" --force
  scripts/verify-release-branch.sh "${tag}"
  echo "release-assets: PASS (${tag} source=${source_commit})"
  exit 0
fi

# The draft carries exactly this run's build before it becomes public. Both
# directions are checked, so neither a partial upload (the state a transient
# failure used to leave) nor an asset this run did not build can be published.
assert_draft_uploaded_asset_set() {
  local uploaded_names=""
  local expected_names=()
  local asset_path=""

  if ! uploaded_names="$(gh release view "${tag}" --json assets --jq '.assets[].name')"; then
    echo "release-assets: FAIL (${tag} draft uploaded asset list could not be read; refusing to publish an unverified set)" >&2
    exit 1
  fi

  for asset_path in "${asset_paths[@]}"; do
    expected_names+=("$(basename "${asset_path}")")
  done

  if ! assert_exact_published_asset_set "${uploaded_names}" "${expected_names[@]}"; then
    echo "release-assets: FAIL (${tag} draft asset set is not exactly the current build; refusing to publish it)" >&2
    exit 1
  fi

  echo "release-assets: PASS (${tag} draft carries exactly ${#expected_names[@]} uploaded assets)"
}

assert_draft_uploaded_asset_set

# The draft's own bytes are compared with this run's build before the release
# becomes public: a mismatch fails here, still a draft, and the next recovery
# re-uploads and re-verifies. Nothing is published on an unverified draft.
verify_draft_release_assets

gh release edit "${tag}" --target "${source_commit}" --draft=false "${prerelease_flag[@]}" --notes-file dist/RELEASE_NOTES.md

git fetch "${remote}" tag "${tag}" --force
scripts/verify-release-branch.sh "${tag}"
verify_go_modules

# Publication closure: the public release downloads back to exactly the bytes
# this run built, and carries exactly this run's asset set.
if ! verify_published_release_assets; then
  name_published_damage
  exit 1
fi

echo "release-assets: PASS (${tag} source=${source_commit})"
