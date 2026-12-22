#!/usr/bin/env bash
# Purpose: verify a published release is this run's build, at this run's commit.
#
# The lane's terminal check, and the one the retired
# scripts/verify-release-publish-postcondition.sh named as its `complete` leg.
# That script could also *decide* states, which is why it needed a classifier; a
# verifier that only judges the published end state does not. Immutability is
# what makes this check sufficient: a published GitHub Release cannot acquire,
# lose or change an asset, so "published and correct" stays correct.
#
# The state it deliberately does not absorb is `published-damaged` - a release
# that is public with the wrong bytes. Nothing can repair that, so it is named
# rather than retried, and the recovery is a new version through the release
# train.
#
# The commit a published release is verified at is the release's own commit, not
# the commit the run stands at: a recovery dispatch runs at a branch head that
# has moved past the release merge, and a verifier that compared the two would
# report a healthy release as `published-damaged`. Pass `-` as the commit and the
# release's own `targetCommitish` is taken, then proven to BE the merge commit of
# the merged release pull request whose tree records the tag's version - the same
# fact the draft path proves, so a published release and a draft are judged by one
# rule. Reachability alone is too wide: a commit merged after the release is on the
# branch and records the version too, and a published release on it is a release of
# another tree. Neither proof reads a pull request's title: the code owner's
# approval of the release or promotion pull request is the release intent (operator
# ruling, 2026-12-16).
#
# Usage: verify-published-release-tag.sh <tag> <commit|-> [dist-dir]
#        `<base-branch>` must be in RELEASE_BASE when the commit is `-`.
# Env:   GH_TOKEN (or GITHUB_TOKEN); GITHUB_REPOSITORY optional;
#        RELEASE_BASE (the release-please branch named by the bridge to the
#        release pull request); GH_BIN override.
set -euo pipefail

tag="${1:-}"
expected_commit="${2:-}"
dist_dir="${3:-}"
gh_bin="${GH_BIN:-gh}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/lib/gh-retry.sh
source "${script_dir}/release/gh-retry.sh"
# shellcheck source=scripts/lib/release-pull-request.sh
source "${script_dir}/release/release-pull-request.sh"

fail() {
  echo "release-published-tag: FAIL ($*)" >&2
  exit 1
}

[[ -n "${tag}" ]] || fail "missing tag name"
[[ -n "${expected_commit}" ]] ||
  fail "missing expected commit; pass the release commit, or '-' to take the release's own target and prove it is the recorded release merge"
command -v "${gh_bin}" >/dev/null 2>&1 || fail "${gh_bin} not found"

if [[ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  fail "no GH_TOKEN; a release fact is read through gh, and a verifier that cannot read release state must not report success"
fi

# The first read of a release can be answered `release not found` once, seconds
# after the release was created; that is the same transient answer the uploads
# retry, and it is retried here for the same reason.
release_json=""
answer=""
status=0
gh_retry_run answer "the release for ${tag}" \
  "${gh_bin}" release view "${tag}" --json tagName,isDraft,targetCommitish,url || status=$?
if (( status != 0 )); then
  printf '%s\n' "${answer}" >&2
  fail "no release for ${tag}"
fi
release_json="${answer}"

mapfile -t fields < <(
  RELEASE_JSON="${release_json}" python3 - <<'PY'
import json
import os

data = json.loads(os.environ["RELEASE_JSON"])
print(data.get("tagName") or "")
print("true" if data.get("isDraft") is True else "false")
print(data.get("targetCommitish") or "")
print(data.get("url") or "")
PY
)
release_tag="${fields[0]:-}"
is_draft="${fields[1]:-true}"
target_commitish="${fields[2]:-}"
release_url="${fields[3]:-}"

[[ "${release_tag}" == "${tag}" ]] || fail "release reports tag ${release_tag:-<empty>} but this run acts on ${tag}"
[[ "${is_draft}" == "false" ]] ||
  fail "${tag} is still a draft; a draft is not a published release. Run the lane again - the publish path completes a draft - instead of treating it as published."
[[ -n "${target_commitish}" ]] || fail "${tag} published release has no targetCommitish; refusing to trust immutable assets"

resolved="$(release_target_commit "${target_commitish}")"
[[ -n "${resolved}" ]] || fail "${tag} release target ${target_commitish} is not a commit this checkout has"

if [[ "${expected_commit}" == "-" ]]; then
  base="${RELEASE_BASE:-}"
  [[ -n "${base}" ]] ||
    fail "missing RELEASE_BASE; the release's own commit is proven to be a commit on its release-please branch"
  release_require_version_on_branch release-published-tag "${tag}" "${base}" "${resolved}" >/dev/null || exit 1
  release_require_recorded_merge release-published-tag "${tag}" "${base}" "${resolved}" >/dev/null || exit 1
  expected="${resolved}"
else
  expected="$(printf '%s' "${expected_commit}" | tr 'A-Z' 'a-z')"
  if [[ "${resolved}" != "${expected}" ]]; then
    fail "state=published-damaged: ${tag} is published at ${resolved} but this lane publishes ${expected}; a published release is immutable, so recover forward by cutting a new version through the release train"
  fi
fi

if [[ -n "${dist_dir}" ]]; then
  [[ -d "${dist_dir}" ]] || fail "missing asset directory ${dist_dir}"

  sha256_file() {
    local path="$1"
    if command -v sha256sum >/dev/null 2>&1; then
      sha256sum "${path}" | awk '{print $1}'
    else
      shasum -a 256 "${path}" | awk '{print $1}'
    fi
  }

  release_asset_globs=(
    "2|theory-cloud-apptheory*.tgz"
    "2|apptheory*.whl"
    "2|apptheory*.tar.gz"
    "1|SHA256SUMS.txt"
  )

  asset_paths=()
  for spec in "${release_asset_globs[@]}"; do
    expected_count="${spec%%|*}"
    asset_glob="${spec#*|}"
    shopt -s nullglob
    matches=( ${dist_dir}/${asset_glob} )
    shopt -u nullglob
    (( ${#matches[@]} == expected_count )) ||
      fail "${asset_glob} matched ${#matches[@]} built asset(s), expecting ${expected_count}; nothing can be compared against the published release otherwise"
    asset_paths+=( "${matches[@]}" )
  done

  expected_names=()
  for asset_path in "${asset_paths[@]}"; do
    expected_names+=( "$(basename "${asset_path}")" )
  done

  published_names="$("${gh_bin}" release view "${tag}" --json assets --jq '.assets[].name' 2>/dev/null)" ||
    fail "${tag} published asset list could not be read"

  for name in "${expected_names[@]}"; do
    grep -Fxq "${name}" <<<"${published_names}" || fail "${tag} published release is missing immutable asset ${name}"
  done
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    found=false
    for candidate in "${expected_names[@]}"; do
      [[ "${name}" == "${candidate}" ]] && found=true && break
    done
    [[ "${found}" == "true" ]] ||
      fail "${tag} published release carries unexpected uploaded asset ${name}; refusing to trust assets outside the current build"
  done <<<"${published_names}"

  download_dir="$(mktemp -d)"
  cleanup_download_dir() { rm -rf "${download_dir}"; }
  trap cleanup_download_dir EXIT

  for asset_path in "${asset_paths[@]}"; do
    asset_name="$(basename "${asset_path}")"
    rm -f "${download_dir:?}/${asset_name}"
    "${gh_bin}" release download "${tag}" --pattern "${asset_name}" --dir "${download_dir}" --clobber \
      >/dev/null 2>&1 || fail "${tag} published asset ${asset_name} did not download"
    [[ "$(sha256_file "${download_dir}/${asset_name}")" == "$(sha256_file "${asset_path}")" ]] ||
      fail "state=published-damaged: ${tag} published asset ${asset_name} is not this run's build; a published release is immutable, so recover forward by cutting a new version"
  done
fi

echo "release-published-tag: PASS (${tag} is published at ${expected}${release_url:+ (${release_url})})"
