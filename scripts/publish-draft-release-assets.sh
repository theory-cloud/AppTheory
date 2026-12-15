#!/usr/bin/env bash
# Purpose: publish an already-built release into its existing draft release.
#
# This is the whole publish path, and it is small on purpose. The release itself
# is created by Release Please (which is what makes "only a release merge
# publishes" true, without a phase classifier); this script fills that draft and
# makes it public, proving every byte on the way.
#
# The order is the contract:
#
#   1. the release exists and is still a draft, and its target is the release
#      commit this lane proved and built - nothing is uploaded to a draft that
#      belongs to another commit. `RELEASE_COMMIT` is that commit: the draft's own
#      target, proven by scripts/verify-release-draft-target.sh to be the merge
#      commit of the merged release pull request. On the push that merges a
#      release pull request it is the run's commit; on a recovery dispatch it is
#      the recorded release merge, which the run's commit is not;
#   2. the built asset set is exactly the expected set - a missing asset refuses
#      here, before anything is published;
#   3. each asset is uploaded, replacing any bytes a previous attempt left, with a
#      narrow transient retry (a fresh draft can answer "release not found" for a
#      second - run 49451004841 uploaded four of seven assets and was answered
#      that way for the fifth, which stranded the release);
#   4. the draft's uploaded set is asserted in both directions - an asset this
#      run did not build is refused as loudly as a missing one;
#   5. the draft's uploaded BYTES are downloaded and compared against the build,
#      while the release is still a draft, so a mismatch is recoverable: nothing
#      is public yet, and the next run re-uploads and re-verifies;
#   6. only then is the draft published, with its target pinned to the release
#      commit and its prerelease flag set from the tag shape;
#   7. the published release is downloaded and compared once more.
#
# Step 5 is the difference between a recoverable failure and an immutable one. A
# published GitHub Release cannot be edited, so verifying only after
# `--draft=false` would publish bytes nobody compared, and could never fix them.
#
# Usage: publish-draft-release-assets.sh <tag> <dist-dir>
# Env:   GH_TOKEN (or GITHUB_TOKEN); GITHUB_REPOSITORY optional; GH_BIN override
#        for the CI rehearsal; RELEASE_COMMIT optional (defaults to HEAD), and on
#        a release lane it is the release commit the lane proved, not the head of
#        the branch a recovery dispatch ran at.
set -euo pipefail

tag="${1:-}"
dist_dir="${2:-dist}"
gh_bin="${GH_BIN:-gh}"
script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/lib/gh-retry.sh
source "${script_dir}/release/gh-retry.sh"
repo="${GITHUB_REPOSITORY:-}"

fail() {
  echo "release-publish: FAIL ($*)" >&2
  exit 1
}

[[ -n "${tag}" ]] || fail "missing tag name"
[[ -d "${dist_dir}" ]] || fail "missing asset directory ${dist_dir}"
command -v "${gh_bin}" >/dev/null 2>&1 || fail "${gh_bin} not found"

# A publish reads and writes release state through gh. Without a token gh
# refuses in Actions, and a publisher that cannot observe state must not write.
if [[ -z "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
  fail "no GH_TOKEN; the publish path reads and writes release state through gh, and it must not run blind"
fi

if [[ -z "${repo}" ]]; then
  remote_url="$(git config --get remote.origin.url 2>/dev/null || true)"
  case "${remote_url}" in
    https://github.com/*.git | https://github.com/*)
      repo="${remote_url#https://github.com/}"
      repo="${repo%.git}"
      ;;
    git@github.com:*.git | git@github.com:*)
      repo="${remote_url#git@github.com:}"
      repo="${repo%.git}"
      ;;
  esac
fi
[[ -n "${repo}" ]] || fail "missing GITHUB_REPOSITORY and could not infer the repo from the remote"

source_commit="${RELEASE_COMMIT:-}"
if [[ -z "${source_commit}" ]]; then
  source_commit="$(git rev-parse HEAD)"
fi
source_commit="$(printf '%s' "${source_commit}" | tr 'A-Z' 'a-z')"

# The asset set. Each category is pinned by COUNT, not merely "matched at
# least once": the release carries two TypeScript packages, two Python wheels,
# two Python sdists and one checksum file, and a build that lost one of them is
# the failure this refuses. Names beyond the package prefix are not pinned
# because the wheel tag and the CDK sdist separator vary by toolchain version -
# a count is stable where a name is not, and it still refuses both a missing and
# an extra file in every category. Changing the packaged set therefore requires
# changing this list, which is the release contract doing its job.
release_asset_globs=(
  "2|theory-cloud-apptheory*.tgz"
  "2|apptheory*.whl"
  "2|apptheory*.tar.gz"
  "1|SHA256SUMS.txt"
)

sha256_file() {
  local path="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "${path}" | awk '{print $1}'
  else
    shasum -a 256 "${path}" | awk '{print $1}'
  fi
}

release_field() { # <json field name>
  "${gh_bin}" release view "${tag}" --json "$1" --jq ".[\"$1\"] // empty" 2>/dev/null
}

# --- 1. the draft belongs to this run ---------------------------------------
release_json="$("${gh_bin}" release view "${tag}" --json tagName,isDraft,targetCommitish 2>/dev/null)" ||
  fail "no release for ${tag}; Release Please creates it, so run the lane again instead of creating one here"

mapfile -t release_fields < <(
  RELEASE_JSON="${release_json}" python3 - <<'PY'
import json
import os

data = json.loads(os.environ["RELEASE_JSON"])
print(data.get("tagName") or "")
print("true" if data.get("isDraft") is True else "false")
print(data.get("targetCommitish") or "")
PY
)
release_tag="${release_fields[0]:-}"
is_draft="${release_fields[1]:-false}"
target_commitish="${release_fields[2]:-}"

[[ "${release_tag}" == "${tag}" ]] || fail "release reports tag ${release_tag:-<empty>} but this run acts on ${tag}"
if [[ "${is_draft}" != "true" ]]; then
  # Named, not retried: a published release is immutable, so this is a dead end
  # inside the lane and the recovery is a new version through the release train.
  echo "release-publish: FAIL (state=published-damaged: ${tag} is already published, so it can be neither completed nor corrected from here; verify it with verify-published-release-tag.sh and, if its immutable assets are wrong, recover forward by cutting a new version through the release train)" >&2
  exit 1
fi
[[ -n "${target_commitish}" ]] || fail "${tag} draft has no targetCommitish; refusing to fill a draft that does not name its commit"

resolved_target="$(git rev-parse --verify --quiet "${target_commitish}^{commit}" 2>/dev/null || true)"
if [[ -z "${resolved_target}" ]]; then
  resolved_target="$(git rev-parse --verify --quiet "${target_commitish}" 2>/dev/null || true)"
fi
[[ -n "${resolved_target}" ]] || fail "${tag} draft target ${target_commitish} is not a commit this checkout has"
resolved_target="$(printf '%s' "${resolved_target}" | tr 'A-Z' 'a-z')"
[[ "${resolved_target}" == "${source_commit}" ]] ||
  fail "${tag} draft targets ${resolved_target} but this lane publishes ${source_commit}; refusing to upload another commit's bytes"

# --- 2. the built set is exactly the expected set ---------------------------
asset_paths=()
for spec in "${release_asset_globs[@]}"; do
  expected_count="${spec%%|*}"
  asset_glob="${spec#*|}"
  shopt -s nullglob
  matches=( ${dist_dir}/${asset_glob} )
  shopt -u nullglob
  if (( ${#matches[@]} != expected_count )); then
    fail "${asset_glob} matched ${#matches[@]} built asset(s), expecting ${expected_count}; the release set is a contract and an incomplete build is not published"
  fi
  asset_paths+=( "${matches[@]}" )
done

expected_names=()
for asset_path in "${asset_paths[@]}"; do
  expected_names+=( "$(basename "${asset_path}")" )
done
echo "release-publish: uploading ${#expected_names[@]} assets to ${tag}"

# --- 3. upload, replacing stale bytes, with a narrow transient retry --------
# `gh_answer_is_transient` is the shared predicate: the same rule the lane's first
# release read applies, so a read and a write cannot disagree about what is worth
# retrying.
upload_is_transient() { # <answer text>
  gh_answer_is_transient "$1"
}

upload_one() { # <path>
  local path="$1"
  local attempt=1
  local max_attempts=4
  local delay=2
  local answer=""

  while (( attempt <= max_attempts )); do
    if answer="$("${gh_bin}" release upload "${tag}" "${path}" --clobber --repo "${repo}" 2>&1)"; then
      return 0
    fi
    if ! upload_is_transient "${answer}"; then
      printf '%s\n' "${answer}" >&2
      fail "${tag} upload of $(basename "${path}") was refused (not transient); not retried"
    fi
    if (( attempt == max_attempts )); then
      printf '%s\n' "${answer}" >&2
      fail "${tag} upload of $(basename "${path}") failed ${max_attempts} times on a transient answer"
    fi
    sleep "${delay}"
    delay=$(( delay * 2 ))
    attempt=$(( attempt + 1 ))
  done
}

for asset_path in "${asset_paths[@]}"; do
  upload_one "${asset_path}"
done

# --- 4. the draft's set is exact, both directions ---------------------------
uploaded_names="$("${gh_bin}" release view "${tag}" --json assets --jq '.assets[].name' 2>/dev/null)" ||
  fail "${tag} draft asset list could not be read; refusing to publish an unverified set"

assert_exact_asset_set() { # <carried names> <expected names...>
  local carried="$1"
  shift
  local expected=("$@")
  local name

  for name in "${expected[@]}"; do
    grep -Fxq "${name}" <<<"${carried}" || fail "${tag} draft is missing immutable asset ${name}"
  done

  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    local found=false
    local candidate
    for candidate in "${expected[@]}"; do
      if [[ "${name}" == "${candidate}" ]]; then
        found=true
        break
      fi
    done
    [[ "${found}" == "true" ]] ||
      fail "${tag} draft carries unexpected uploaded asset ${name}; refusing to trust assets outside the current build"
  done <<<"${carried}"
}

assert_exact_asset_set "${uploaded_names}" "${expected_names[@]}"
echo "release-publish: PASS (${tag} draft carries exactly ${#expected_names[@]} uploaded assets)"

# --- 5. the draft's bytes, while it is still a draft ------------------------
download_dir="$(mktemp -d)"
cleanup_download_dir() { rm -rf "${download_dir}"; }
trap cleanup_download_dir EXIT

for asset_path in "${asset_paths[@]}"; do
  asset_name="$(basename "${asset_path}")"
  rm -f "${download_dir:?}/${asset_name}"
  "${gh_bin}" release download "${tag}" --pattern "${asset_name}" --dir "${download_dir}" --clobber \
    --repo "${repo}" >/dev/null 2>&1 ||
    fail "${tag} draft asset ${asset_name} did not download"
  [[ -f "${download_dir}/${asset_name}" ]] || fail "${tag} draft asset ${asset_name} did not download"

  expected_sha="$(sha256_file "${asset_path}")"
  actual_sha="$(sha256_file "${download_dir}/${asset_name}")"
  if [[ "${actual_sha}" != "${expected_sha}" ]]; then
    fail "${tag} draft asset ${asset_name} sha256 ${actual_sha} does not match the build ${expected_sha}; the release is still a draft, so run the lane again to re-upload and re-verify it"
  fi
done

echo "release-publish: PASS (${tag} draft carries exactly this run's build, byte for byte)"

# --- 6. publish -------------------------------------------------------------
prerelease_flag=()
if [[ "${tag}" =~ -rc(\.[0-9]+)?$ ]]; then
  prerelease_flag=( --prerelease )
fi

notes_args=()
if [[ -f "${dist_dir}/RELEASE_NOTES.md" ]]; then
  notes_args=( --notes-file "${dist_dir}/RELEASE_NOTES.md" )
fi

"${gh_bin}" release edit "${tag}" \
  --repo "${repo}" \
  --target "${source_commit}" \
  --draft=false \
  "${prerelease_flag[@]}" \
  "${notes_args[@]}" >/dev/null ||
  fail "${tag} could not be published from its draft"

# --- 7. the published release, once more ------------------------------------
published_draft="$("${gh_bin}" release view "${tag}" --json isDraft --jq '.isDraft' 2>/dev/null)" ||
  fail "${tag} could not be read back after publication"
[[ "${published_draft}" == "false" ]] || fail "${tag} is still a draft after publication was requested"

published_names="$("${gh_bin}" release view "${tag}" --json assets --jq '.assets[].name' 2>/dev/null)" ||
  fail "${tag} published asset list could not be read"
assert_exact_asset_set "${published_names}" "${expected_names[@]}"

for asset_path in "${asset_paths[@]}"; do
  asset_name="$(basename "${asset_path}")"
  rm -f "${download_dir:?}/${asset_name}"
  "${gh_bin}" release download "${tag}" --pattern "${asset_name}" --dir "${download_dir}" --clobber \
    --repo "${repo}" >/dev/null 2>&1 ||
    fail "${tag} published asset ${asset_name} did not download"
  [[ "$(sha256_file "${download_dir}/${asset_name}")" == "$(sha256_file "${asset_path}")" ]] ||
    fail "${tag} published asset ${asset_name} does not match the build"
done

echo "release-publish: PASS (${tag} is published with exactly this run's ${#expected_names[@]}-asset build, byte for byte, at ${source_commit})"
