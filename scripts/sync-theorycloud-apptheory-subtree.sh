#!/usr/bin/env bash
# Purpose: copy the generated AppTheory docs subtree into the TheoryCloud publishing checkout.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "${SCRIPT_DIR}/theorycloud-apptheory-env.sh"

usage() {
  cat <<'EOF_USAGE'
Usage:
  bash scripts/sync-theorycloud-apptheory-subtree.sh [--stage STAGE] [--branch BRANCH] [--source-s3-uri URI] [--output DIR]

Environment:
  THEORYCLOUD_STAGE                          Optional explicit stage override
  THEORYCLOUD_BRANCH_NAME                    Optional branch-name override for premain/main mapping
  THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR   Staging output directory.
                                             Default: <temp root>/apptheory-theorycloud/subtree, where
                                             <temp root> is $RUNNER_TEMP, else $TMPDIR, else /tmp.
                                             <temp root>/apptheory-theorycloud is created by this script
                                             and proved as the staging output's owned root.
  THEORYCLOUD_APPTHEORY_SOURCE_S3_URI        Optional override for the subtree destination S3 URI
  KT_SOURCE_S3_URI                           Alternate override for the subtree destination S3 URI
  THEORYCLOUD_S3_SYNC_DELETE                 Default: true. When true, prune objects under theorycloud/apptheory/
  THEORYCLOUD_S3_SYNC_DRY_RUN                Default: false. When true, print the sync plan without calling AWS
EOF_USAGE
}

fail() {
  echo "sync-theorycloud-apptheory-subtree: FAIL ($*)" >&2
  exit 1
}

require_s3_uri() {
  local value="$1"
  local label="$2"
  if [[ -z "${value}" ]]; then
    fail "missing ${label}"
  fi
  if [[ "${value}" != s3://* ]]; then
    fail "${label} must be an s3:// URI: ${value}"
  fi
}

# subtree_temp_root: the temp directory this run may create its staging root
# inside. The runner's own temp directory comes first, then the process TMPDIR,
# then /tmp; the trailing separator is dropped so the paths below never double
# it. This is a resolution, not an operator setting: no variable has to be set
# for the publish path to reach the default.
subtree_temp_root() {
  local root="${RUNNER_TEMP:-}"
  if [[ -z "${root}" ]]; then
    root="${TMPDIR:-}"
  fi
  if [[ -z "${root}" ]]; then
    root="/tmp"
  fi
  printf '%s\n' "${root%/}"
}

STAGE="${THEORYCLOUD_STAGE:-}"
BRANCH_NAME="${THEORYCLOUD_BRANCH_NAME:-}"
# The staging output sits one level inside a directory this run creates under
# the temp root, never directly in the shared temp directory itself. The stage
# script proves the output's parent as an owned root, and the cleanup guard
# refuses a root it cannot prove free of a git checkout: on a GitHub-hosted
# runner /tmp holds entries the runner user cannot enter, so that scan cannot
# finish and the refusal is correct (run 48800088663, 2026-12-11). Naming our
# own fresh directory as the parent asks the guard for a proof it can give.
OUTPUT_DIR="${THEORYCLOUD_APPTHEORY_SUBTREE_OUTPUT_DIR:-$(subtree_temp_root)/apptheory-theorycloud/subtree}"
SOURCE_S3_URI="${THEORYCLOUD_APPTHEORY_SOURCE_S3_URI:-${KT_SOURCE_S3_URI:-}}"
SYNC_DELETE="${THEORYCLOUD_S3_SYNC_DELETE:-true}"
SYNC_DRY_RUN="${THEORYCLOUD_S3_SYNC_DRY_RUN:-false}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --stage)
      STAGE="$2"
      shift 2
      ;;
    --branch)
      BRANCH_NAME="$2"
      shift 2
      ;;
    --source-s3-uri)
      SOURCE_S3_URI="$2"
      shift 2
      ;;
    --output)
      OUTPUT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

STAGE="$(THEORYCLOUD_BRANCH_NAME="${BRANCH_NAME}" apptheory_theorycloud_resolve_stage "${STAGE}")"
if [[ -z "${SOURCE_S3_URI}" ]]; then
  SOURCE_S3_URI="$(apptheory_theorycloud_source_s3_uri_for_stage "${STAGE}" || true)"
fi
require_s3_uri "${SOURCE_S3_URI}" "THEORYCLOUD_APPTHEORY_SOURCE_S3_URI"
SOURCE_S3_URI="${SOURCE_S3_URI%/}/"

bash "${SCRIPT_DIR}/stage-theorycloud-apptheory-subtree.sh" --output "${OUTPUT_DIR}"

if [[ ! -f "${OUTPUT_DIR}/source-manifest.json" ]]; then
  fail "missing staged provenance manifest at ${OUTPUT_DIR}/source-manifest.json"
fi

sync_flags=()
if [[ "${SYNC_DELETE}" == "true" ]]; then
  sync_flags+=(--delete)
fi

if [[ "${SYNC_DRY_RUN}" == "true" ]]; then
  echo "sync-theorycloud-apptheory-subtree: DRY RUN"
  echo "stage=${STAGE}"
  if [[ -n "${BRANCH_NAME}" ]]; then
    echo "branch=${BRANCH_NAME}"
  fi
  echo "source=${OUTPUT_DIR%/}/"
  echo "destination=${SOURCE_S3_URI}"
  if [[ "${SYNC_DELETE}" == "true" ]]; then
    echo "delete=true"
  else
    echo "delete=false"
  fi
  echo "command=aws s3 sync ${OUTPUT_DIR%/}/ ${SOURCE_S3_URI} ${sync_flags[*]:-}"
  echo "sync-theorycloud-apptheory-subtree: PASS (dry-run; target=${SOURCE_S3_URI})"
  exit 0
fi

command -v aws >/dev/null 2>&1 || fail "aws CLI is required"

echo "syncing AppTheory subtree to ${SOURCE_S3_URI}"
if ! aws s3 sync "${OUTPUT_DIR%/}/" "${SOURCE_S3_URI}" "${sync_flags[@]}"; then
  fail "aws s3 sync failed for ${SOURCE_S3_URI}"
fi

echo "sync-theorycloud-apptheory-subtree: PASS (target=${SOURCE_S3_URI})"
