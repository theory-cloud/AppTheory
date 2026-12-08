#!/usr/bin/env bash
# Purpose: verify TheoryCloud publish workflow dispatch configuration.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
WORKFLOW_FILE="${REPO_ROOT}/.github/workflows/theorycloud-apptheory-subtree-publish.yml"

fail() {
  echo "verify-theorycloud-publish-workflow: FAIL ($*)" >&2
  exit 1
}

assert_file_contains() {
  local needle="$1"
  if ! grep -Fq -- "${needle}" "${WORKFLOW_FILE}"; then
    fail "expected workflow to contain '${needle}'"
  fi
}

assert_file_not_contains() {
  local needle="$1"
  if grep -Fq -- "${needle}" "${WORKFLOW_FILE}"; then
    fail "workflow must not contain '${needle}'"
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  if ! grep -Fq -- "${needle}" <<<"${haystack}"; then
    fail "expected block to contain '${needle}'"
  fi
}

assert_equals() {
  local actual="$1"
  local expected="$2"
  if [[ "${actual}" != "${expected}" ]]; then
    fail "expected '${expected}' but got '${actual}'"
  fi
}

assert_not_equal() {
  local left="$1"
  local right="$2"
  if [[ "${left}" == "${right}" ]]; then
    fail "expected two distinct values but both are '${left}'"
  fi
}

if [[ ! -f "${WORKFLOW_FILE}" ]]; then
  fail "missing workflow file ${WORKFLOW_FILE}"
fi

bash -n \
  "${REPO_ROOT}/scripts/stage-theorycloud-apptheory-subtree.sh" \
  "${REPO_ROOT}/scripts/verify-theorycloud-apptheory-subtree.sh" \
  "${REPO_ROOT}/scripts/theorycloud-apptheory-env.sh" \
  "${REPO_ROOT}/scripts/sync-theorycloud-apptheory-subtree.sh" \
  "${REPO_ROOT}/scripts/trigger-theorycloud-publish.sh" \
  "${REPO_ROOT}/scripts/verify-theorycloud-apptheory-publish-config.sh" \
  "${REPO_ROOT}/scripts/verify-theorycloud-publish-workflow.sh"

bash "${REPO_ROOT}/scripts/verify-theorycloud-apptheory-publish-config.sh"
THEORYCLOUD_STAGE=lab \
THEORYCLOUD_PUBLISH_REASON='github:theory-cloud/AppTheory:premain' \
AWS_REGION=us-east-1 \
AWS_ROLE_ARN='arn:aws:iam::191637461429:role/knowledge-theory-lab-theorycloud-apptheory-publisher' \
  bash "${REPO_ROOT}/scripts/verify-theorycloud-apptheory-publish-config.sh"
THEORYCLOUD_STAGE=live \
THEORYCLOUD_PUBLISH_REASON='github:theory-cloud/AppTheory:main' \
AWS_REGION=us-east-1 \
AWS_ROLE_ARN='arn:aws:iam::634809048990:role/knowledge-theory-live-theorycloud-apptheory-publisher' \
  bash "${REPO_ROOT}/scripts/verify-theorycloud-apptheory-publish-config.sh"

assert_file_contains "name: AppTheory TheoryCloud subtree publish"
assert_file_contains "permissions:"
assert_file_contains "  contents: read"
assert_file_contains "  id-token: write"
assert_file_contains "group: apptheory-theorycloud-subtree-publish-\${{ github.ref_name }}"
assert_file_contains "AWS_REGION: us-east-1"
assert_file_contains "THEORYCLOUD_STAGE: \${{ github.ref_name == 'premain' && 'lab' || github.ref_name == 'main' && 'live' || '' }}"
assert_file_contains "AWS_ROLE_ARN: \${{ github.ref_name == 'premain' && 'arn:aws:iam::191637461429:role/knowledge-theory-lab-theorycloud-apptheory-publisher' || github.ref_name == 'main' && 'arn:aws:iam::634809048990:role/knowledge-theory-live-theorycloud-apptheory-publisher' || '' }}"

# Account coherence (KnowledgeTheory account migration, 2026-11-29).
# Each stage lives in exactly one AWS account, and a stage's publish role can
# only write that stage's source bucket and call that stage's publish API. A
# half-applied migration pins a role that cannot write the bucket it is handed,
# and the job then fails at sts:AssumeRoleWithWebIdentity or on the first
# s3:PutObject. These assertions fail here, before a run ever reaches STS, and
# they hold the workflow and the env helper to the same account topology
# instead of trusting each in isolation.
role_account() {
  sed -E 's|^arn:aws:iam::([0-9]{12}):role/.+$|\1|' <<<"$1"
}

bucket_account() {
  sed -E 's|^s3://[^/]*-([0-9]{12})(-[^/]*)?/.*$|\1|' <<<"$1"
}

workflow_role_arns="$(grep -oE 'arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9._-]+' "${WORKFLOW_FILE}" | sort -u)"
assert_equals "$(printf '%s\n' "${workflow_role_arns}" | sed '/^$/d' | wc -l | tr -d ' ')" '2'
lab_workflow_role_arn="$(printf '%s\n' "${workflow_role_arns}" | grep -E -- '-lab-' || true)"
live_workflow_role_arn="$(printf '%s\n' "${workflow_role_arns}" | grep -E -- '-live-' || true)"
assert_contains "${lab_workflow_role_arn}" 'apptheory'
assert_contains "${live_workflow_role_arn}" 'apptheory'

lab_source_uri="$(bash "${REPO_ROOT}/scripts/theorycloud-apptheory-env.sh" --source-s3-uri --stage lab)"
live_source_uri="$(bash "${REPO_ROOT}/scripts/theorycloud-apptheory-env.sh" --source-s3-uri --stage live)"
lab_publish_url="$(bash "${REPO_ROOT}/scripts/theorycloud-apptheory-env.sh" --publish-url --stage lab)"
live_publish_url="$(bash "${REPO_ROOT}/scripts/theorycloud-apptheory-env.sh" --publish-url --stage live)"

assert_equals "$(role_account "${lab_workflow_role_arn}")" "$(bucket_account "${lab_source_uri}")"
assert_equals "$(role_account "${live_workflow_role_arn}")" "$(bucket_account "${live_source_uri}")"
assert_not_equal "${lab_workflow_role_arn}" "${live_workflow_role_arn}"
assert_not_equal "${lab_source_uri}" "${live_source_uri}"
assert_not_equal "${lab_publish_url}" "${live_publish_url}"
assert_contains "${lab_source_uri}" '/theorycloud/apptheory/'
assert_contains "${live_source_uri}" '/theorycloud/apptheory/'
assert_file_contains "THEORYCLOUD_PUBLISH_REASON: \${{ format('github:{0}:{1}', github.repository, github.ref_name) }}"
assert_file_contains "uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1"
# Pin follows the reviewed github-actions group landings (2026-09-20, wave-2
# dependency consolidation, operator-ruled: v6.2.3 -> v6.3.0; 2026-12-08,
# TableTheory v7.0.2 dependency consolidation: v6.3.0 -> v6.3.2). Keep this
# assertion exact; update only with a reviewed bump.
assert_file_contains "uses: aws-actions/configure-aws-credentials@dc15517bef6b1d2dbba9c6871a971c61ecfbc08e # v6.3.2"
assert_file_contains "bash scripts/verify-theorycloud-publish-workflow.sh"
assert_file_contains "bash scripts/sync-theorycloud-apptheory-subtree.sh \\"
assert_file_contains "bash scripts/trigger-theorycloud-publish.sh \\"
assert_file_not_contains "Install awscurl"
assert_file_not_contains "pip install --user awscurl"
assert_file_not_contains "vars.AWS_REGION"
assert_file_not_contains "vars.THEORYCLOUD_AWS_ROLE_ARN_LAB"
assert_file_not_contains "vars.THEORYCLOUD_AWS_ROLE_ARN_LIVE"

branches_block="$(awk '
  /^    branches:$/ {capture=1; next}
  capture && /^[[:space:]]{4}[A-Za-z0-9_-]+:/ {exit}
  capture && /^[^[:space:]]/ {exit}
  capture {print}
' "${WORKFLOW_FILE}")"
assert_contains "${branches_block}" "- premain"
assert_contains "${branches_block}" "- main"

paths_block="$(awk '
  /^    paths:$/ {capture=1; next}
  capture && /^[^[:space:]]/ {exit}
  capture {print}
' "${WORKFLOW_FILE}")"

for required_path in \
  '".github/workflows/theorycloud-apptheory-subtree-publish.yml"' \
  '"docs/README.md"' \
  '"docs/_contract.yaml"' \
  '"docs/_concepts.yaml"' \
  '"docs/_patterns.yaml"' \
  '"docs/_decisions.yaml"' \
  '"docs/getting-started.md"' \
  '"docs/api-reference.md"' \
  '"docs/core-patterns.md"' \
  '"docs/testing-guide.md"' \
  '"docs/troubleshooting.md"' \
  '"docs/migration-guide.md"' \
  '"docs/cdk/**"' \
  '"docs/features/**"' \
  '"docs/integrations/**"' \
  '"docs/guides/**"' \
  '"docs/migration/**"' \
  '"docs/llm-faq/**"' \
  '"scripts/stage-theorycloud-apptheory-subtree.sh"' \
  '"scripts/theorycloud-apptheory-env.sh"' \
  '"scripts/sync-theorycloud-apptheory-subtree.sh"' \
  '"scripts/trigger-theorycloud-publish.sh"' \
  '"scripts/verify-theorycloud-apptheory-publish-config.sh"' \
  '"scripts/verify-theorycloud-publish-workflow.sh"'
do
  assert_contains "${paths_block}" "${required_path}"
done

for disallowed_path in \
  'docs/development/' \
  'docs/planning/' \
  'docs/internal/' \
  'docs/archive/' \
  'docs/development-guidelines.md'
do
  if grep -Fq "${disallowed_path}" <<<"${paths_block}"; then
    fail "workflow paths unexpectedly include out-of-scope content: ${disallowed_path}"
  fi
done

echo "verify-theorycloud-publish-workflow: PASS"
