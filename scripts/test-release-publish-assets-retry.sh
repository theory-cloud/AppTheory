#!/usr/bin/env bash
# Purpose: the asset publisher survives a transient upload answer, and cannot
# publish a partial asset set afterwards.
#
# Run 49451004841 uploaded four of seven assets and was answered "release not
# found" for the fifth, against a draft release that existed; one transient
# answer ended the publication. This control runs the publisher's own upload
# self-test, which drives the real upload function against a stub `gh` on the
# path:
#
#   - two transient answers then success  -> the upload completes, every attempt
#     is logged, and the exact uploaded set still verifies
#   - one 5xx then success                -> retried like the release-not-found
#     answer, because it is the same load condition
#   - transient answers up to the bound   -> fails closed, stating the count
#   - a 4xx                               -> answered once, never retried
#
# It fails first at 91e3566d because that publisher has one attempt per asset:
# there is no upload self-test to run, and `--self-test-upload` is read as a tag.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! output="$(bash scripts/publish-release-assets.sh --self-test-upload 2>&1)"; then
  printf '%s\n' "${output}" >&2
  echo "release-assets-retry: FAIL (the upload retry self-test failed)" >&2
  exit 1
fi
printf '%s\n' "${output}"

for expected in \
  "a transient answer is retried within the bound and the exact uploaded set verifies" \
  "a 5xx is retried within the bound" \
  "exhausting the bound fails closed with the count" \
  "a non-transient answer is never retried"; do
  if [[ "${output}" != *"${expected}"* ]]; then
    echo "release-assets-retry: FAIL (the upload self-test did not prove: ${expected})" >&2
    exit 1
  fi
done

# The published draft is compared against this run's build before it becomes
# public, so a retried upload can never publish a partial set.
if ! grep -Fq "assert_draft_uploaded_asset_set" scripts/publish-release-assets.sh; then
  echo "release-assets-retry: FAIL (the draft asset set must be verified before publication)" >&2
  exit 1
fi
if ! grep -Fq 'gh release edit "${tag}" --target "${source_commit}" --draft=false' \
  scripts/publish-release-assets.sh; then
  echo "release-assets-retry: FAIL (the publication step must re-pin the release target to the built source)" >&2
  exit 1
fi
# The retry is only worth anything if it is narrow and bounded.
if ! grep -Fq "upload_max_attempts=3" scripts/publish-release-assets.sh; then
  echo "release-assets-retry: FAIL (the retry bound must stay small and explicit)" >&2
  exit 1
fi
if ! grep -Fq "release not found|HTTP 5[0-9][0-9]" scripts/publish-release-assets.sh; then
  echo "release-assets-retry: FAIL (the transient predicate must stay narrow: release-not-found and 5xx only)" >&2
  exit 1
fi

echo "release-assets-retry: PASS"
