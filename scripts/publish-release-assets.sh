#!/usr/bin/env bash
# Purpose: upload already-built release assets to an existing GitHub Release.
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

cd "$(dirname "${BASH_SOURCE[0]}")/.."
# shellcheck source=scripts/lib/cleanup-safety.sh
source "scripts/lib/cleanup-safety.sh"

tag="${1:-}"
if [[ -z "${tag}" ]]; then
  echo "release-assets: FAIL (usage: $0 <tag>)" >&2
  exit 1
fi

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
    exit 1
  fi

  resolved_target="$(resolve_commitish "${current_target}" || true)"
  if [[ -z "${resolved_target}" ]]; then
    echo "release-assets: FAIL (${tag} release target ${current_target} is not available after fetching refs)" >&2
    exit 1
  fi

  if [[ "${resolved_target}" != "${source_commit}" ]]; then
    echo "release-assets: FAIL (${tag} release target ${resolved_target} does not match source ${source_commit})" >&2
    exit 1
  fi
}

verify_published_release_assets() {
  local current_target=""
  local download_dir=""
  local published_names=""
  local expected_names=()

  current_target="$(release_target_commitish)"
  assert_release_target_matches_source "${current_target}"

  published_names="$(gh release view "${tag}" --json assets --jq '.assets[].name')"

  download_dir="$(mktemp -d)"
  cleanup_download_dir() {
    rm -rf "${download_dir}"
  }
  trap cleanup_download_dir RETURN

  for asset_path in "${asset_paths[@]}"; do
    asset_name="$(basename "${asset_path}")"
    expected_names+=("${asset_name}")
    if ! grep -Fxq "${asset_name}" <<<"${published_names}"; then
      echo "release-assets: FAIL (${tag} published release is missing immutable asset ${asset_name})" >&2
      exit 1
    fi

    rm -f "${download_dir}/${asset_name}"
    gh release download "${tag}" --pattern "${asset_name}" --dir "${download_dir}" >/dev/null
    if [[ ! -f "${download_dir}/${asset_name}" ]]; then
      echo "release-assets: FAIL (${tag} published asset ${asset_name} did not download)" >&2
      exit 1
    fi

    expected_sha="$(sha256_file "${asset_path}")"
    actual_sha="$(sha256_file "${download_dir}/${asset_name}")"
    if [[ "${actual_sha}" != "${expected_sha}" ]]; then
      echo "release-assets: FAIL (${tag} published asset ${asset_name} sha256 ${actual_sha} does not match source build ${expected_sha})" >&2
      exit 1
    fi
  done

  if ! assert_exact_published_asset_set "${published_names}" "${expected_names[@]}"; then
    echo "release-assets: FAIL (${tag} uploaded asset set is not exactly the current build)" >&2
    exit 1
  fi

  trap - RETURN
  cleanup_download_dir
  echo "release-assets: SKIP (${tag} already published with matching immutable assets)"
}

git fetch "${remote}" "${main_branch}" "${premain_branch}" --tags --force

release_exists=false
if gh release view "${tag}" >/dev/null 2>&1; then
  release_exists=true
fi

if [[ "${release_exists}" != "true" ]]; then
  if ! git show-ref --verify --quiet "refs/tags/${tag}"; then
    echo "release-assets: FAIL (${tag} has no release and no git tag; refusing to create a tag from a branch default)" >&2
    exit 1
  fi

  # Source code zip/tar is auto-attached by GitHub. Framework assets are uploaded below.
  gh release create "${tag}" --verify-tag --generate-notes --draft
fi

is_draft="$(release_is_draft)"
target_commitish="$(release_target_commitish)"
tag_ref="refs/tags/${tag}"
source_ref=""
allow_untagged_draft=false

if git show-ref --verify --quiet "${tag_ref}"; then
  source_ref="${tag}"
else
  if [[ "${is_draft}" != "true" ]]; then
    echo "release-assets: FAIL (${tag} published release has no local tag ref; refusing to trust immutable assets)" >&2
    exit 1
  fi
  if [[ -z "${target_commitish}" ]]; then
    echo "release-assets: FAIL (${tag} draft release has no tag ref and no targetCommitish)" >&2
    exit 1
  fi
  source_ref="${target_commitish}"
  allow_untagged_draft=true
fi

if ! git rev-parse --verify --quiet "${source_ref}^{commit}" >/dev/null; then
  echo "release-assets: FAIL (${tag} source ${source_ref} is not available after fetching ${main_branch}/${premain_branch}/tags)" >&2
  exit 1
fi

source_commit="$(git rev-parse "${source_ref}^{commit}")"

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
  verify_published_release_assets
  git fetch "${remote}" tag "${tag}" --force
  scripts/verify-release-branch.sh "${tag}"
  echo "release-assets: PASS (${tag} source=${source_commit})"
  exit 0
fi

for asset_path in "${asset_paths[@]}"; do
  # Draft recovery must never trust pre-existing asset bytes by filename.
  # Always replace the draft asset with the artifact built and checksummed
  # from source_commit in this run before publishing the immutable release.
  if ! gh release upload "${tag}" "${asset_path}" --clobber; then
    is_draft="$(release_is_draft)"
    if [[ "${is_draft}" != "true" ]]; then
      verify_published_release_assets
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
  verify_published_release_assets
  git fetch "${remote}" tag "${tag}" --force
  scripts/verify-release-branch.sh "${tag}"
  echo "release-assets: PASS (${tag} source=${source_commit})"
  exit 0
fi

gh release edit "${tag}" --target "${source_commit}" --draft=false "${prerelease_flag[@]}" --notes-file dist/RELEASE_NOTES.md

git fetch "${remote}" tag "${tag}" --force
scripts/verify-release-branch.sh "${tag}"
verify_go_modules

echo "release-assets: PASS (${tag} source=${source_commit})"
