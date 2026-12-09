#!/usr/bin/env bash
# Purpose: run the reference evidence lane — isolated execution, protected
# readback, attestation, and fail-closed verification — in one place.
#
# The lane is deliberately explicit about where its verifier code came from:
#
#   * when the protected ref carries this lane, the attester and the consumer
#     are executed from that checkout, and the consumer demands a
#     merge-eligible attestation;
#   * when the protected ref does not yet carry it (the pull request that
#     introduces the lane), the candidate's own attester runs and can only
#     produce review-only evidence: the consumer is asked for exactly that
#     class, and it fails closed if the document it is handed claims any
#     eligibility at all.
#
# Review-only is a truthful classification, not a tolerated failure: the lane
# exits 0 only after a real isolated execution was read back and bound, and the
# document it accepted says `merge_eligible: false`. A merge decision is a
# different demand (--require merge-eligible) and is refused unless the verifier
# came from the protected ref.
#
# Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../.."
repo_root="$(pwd)"

bundle="${APPTHEORY_ATTESTATION_BUNDLE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/bundle}"
work_root="${APPTHEORY_ATTESTATION_WORKSPACE_ROOT:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/work}"
attested="${APPTHEORY_ATTESTATION_ATTESTED:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/attested}"
protected_dir="${APPTHEORY_ATTESTATION_PROTECTED_DIR:-}"
readback_file="${APPTHEORY_ATTESTATION_READBACK:-}"
local_readback=""
self_test=""
source_ref="${APPTHEORY_ATTESTATION_REF:-}"
source_event="${APPTHEORY_ATTESTATION_EVENT:-}"
protected_ref="${APPTHEORY_ATTESTATION_PROTECTED_REF:-refs/heads/staging}"
runner_kind="${APPTHEORY_ATTESTATION_RUNNER_KIND:-isolated_local_container}"
plan="${APPTHEORY_ATTESTATION_PLAN:-scripts/gov-attestation/plan/attestation-reference.json}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --plan) plan="$2"; shift 2 ;;
    --bundle) bundle="$2"; shift 2 ;;
    --workspace-root) work_root="$2"; shift 2 ;;
    --attested) attested="$2"; shift 2 ;;
    --protected-dir) protected_dir="$2"; shift 2 ;;
    --readback) readback_file="$2"; shift 2 ;;
    # A reviewer-only dry run: build the readback from this checkout instead of
    # the run API. The CI job never passes this, and it prints a notice, because
    # a locally synthesized readback proves orchestration, never the run.
    --local-readback) local_readback="1"; shift ;;
    --ref) source_ref="$2"; shift 2 ;;
    --event) source_event="$2"; shift 2 ;;
    --protected-ref) protected_ref="$2"; shift 2 ;;
    --runner-kind) runner_kind="$2"; shift 2 ;;
    --self-test) self_test="1"; shift ;;
    *) echo "lane: FAIL (unknown argument $1)" >&2; exit 1 ;;
  esac
done

mkdir -p "${bundle}" "${attested}" "${work_root}"

fail() {
  echo "lane: FAIL ($1)" >&2
  exit 1
}
blocked() {
  echo "lane: BLOCKED ($1)"
  exit 2
}

# lane_verdict <verifier-trust> <consumer-status>: the lane's whole decision
# table, in one place so it can be pinned without executing a plan.
#
#   0  the consumer accepted the document it was handed
#   1  the lane refuses to report a verdict (never a pass)
#
# A candidate verifier is asked for review-only evidence and may only produce a
# pass that claims no authority. A protected verifier is asked for a
# merge-eligible attestation and cannot fall back to anything weaker: BLOCKED
# under that demand means the protected ref has not adopted the policy, which is
# a refusal for a lane that is supposed to be authoritative, not a review result.
lane_verdict() {
  local trust="$1" status="$2"
  case "${trust}:${status}" in
    candidate:0 | protected:0) return 0 ;;
    candidate:2)
      echo "lane: FAIL (a review-only demand cannot be answered with BLOCKED; the consumer refused to decide)" >&2
      return 1
      ;;
    protected:2)
      echo "lane: FAIL (a protected verifier demand was answered with BLOCKED; the count is not authoritative)" >&2
      return 1
      ;;
    *)
      echo "lane: FAIL (the consumer did not accept the attestation)" >&2
      return 1
      ;;
  esac
}

# candidate_verifier_allowed <protected-policy-present>: a candidate verifier is
# tolerated only while the protected ref has not adopted the policy. Once the
# policy is on the protected ref, its own verifier is the only authoritative one.
candidate_verifier_allowed() {
  [[ "$1" != "yes" ]]
}

run_self_test() {
  local failures=0
  local case_name trust status expected actual
  while IFS='|' read -r case_name trust status expected; do
    [[ -n "${case_name}" ]] || continue
    set +e
    lane_verdict "${trust}" "${status}" >/dev/null 2>&1
    actual=$?
    set -e
    if [[ "${actual}" != "${expected}" ]]; then
      echo "lane self-test: FAIL (${case_name}: expected exit ${expected}, got ${actual})" >&2
      failures=$((failures + 1))
    fi
  done <<'CASES'
review-only-accepted|candidate|0|0
protected-eligible-accepted|protected|0|0
review-only-cannot-be-blocked|candidate|2|1
protected-cannot-be-blocked|protected|2|1
review-only-refuses-a-failure|candidate|1|1
protected-refuses-a-failure|protected|1|1
CASES
  if candidate_verifier_allowed yes; then
    echo "lane self-test: FAIL (a candidate verifier ran while the protected ref carries the policy)" >&2
    failures=$((failures + 1))
  fi
  if ! candidate_verifier_allowed no; then
    echo "lane self-test: FAIL (a candidate verifier was refused while the protected ref carries no policy)" >&2
    failures=$((failures + 1))
  fi
  if [[ "${failures}" -ne 0 ]]; then
    echo "lane self-test: FAIL (${failures} case(s))" >&2
    exit 1
  fi
  echo "lane self-test: PASS (review-only is a class, not a red result; only a protected verifier may be merge-eligible)"
}

if [[ -n "${self_test}" ]]; then
  run_self_test
  exit 0
fi

head_sha="$(git rev-parse HEAD)"
tree_sha="$(git rev-parse "HEAD^{tree}")"
if [[ -z "${source_ref}" ]]; then
  if [[ -n "${GITHUB_EVENT_PATH:-}" && -f "${GITHUB_EVENT_PATH}" ]]; then
    source_ref="$(python3 - "${GITHUB_EVENT_PATH}" <<'PY'
import json, sys
event = json.load(open(sys.argv[1]))
number = (event.get("pull_request") or {}).get("number")
print(f"refs/pull/{number}/head" if number else "")
PY
)"
  fi
fi
[[ -n "${source_ref}" ]] || fail "source-ref-unknown: pass --ref or run from a pull_request event"

if [[ -z "${source_event}" ]]; then
  case "${source_ref}" in
    refs/pull/*) source_event="pull_request" ;;
    *) source_event="workflow_dispatch" ;;
  esac
fi

# The protected ref commit the verifier code is pinned to. It must be a real
# commit in this checkout, and it must not be the candidate head.
git fetch --no-tags --depth=1 origin "+${protected_ref}:refs/remotes/protected/${protected_ref##*/}" >/dev/null 2>&1 || true
protected_head="$(git rev-parse "refs/remotes/protected/${protected_ref##*/}" 2>/dev/null || true)"
[[ -n "${protected_head}" ]] || fail "protected-ref-unresolvable: ${protected_ref} is not observable in this checkout"

# 1. Isolated execution of the digest-bound plan, on the committed candidate tree.
python3 scripts/gov-attestation/producer.py \
  --plan "${plan}" \
  --out "${bundle}" \
  --workspace-root "${work_root}" \
  --ref "${source_ref}" \
  --event "${source_event}" \
  --protected-ref "${protected_ref}" \
  --verifier-checkout "${protected_head}" \
  --runner-kind "${runner_kind}" \
  --run-id "${GITHUB_RUN_ID:-1}" \
  || fail "execution-plan-failed: see the producer output above"

manifest_sha256="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["manifest_sha256"])' "${bundle}/manifest.json")"

# 2. Choose verifier code by origin, never by claim.
if [[ -z "${protected_dir}" ]]; then
  protected_dir="${work_root}/protected"
  mkdir -p "${protected_dir}"
  if ! git archive "${protected_head}" | tar -x -C "${protected_dir}"; then
    blocked "protected-checkout-unavailable: ${protected_ref} could not be exported"
  fi
fi
verifier_trust="candidate"
attester="scripts/gov-attestation/attester.py"
consumer="scripts/gov-attestation/consumer.py"
if [[ -f "${protected_dir}/scripts/gov-attestation/attester.py" \
      && -f "${protected_dir}/scripts/gov-attestation/consumer.py" ]]; then
  verifier_trust="protected"
  attester="${protected_dir}/scripts/gov-attestation/attester.py"
  consumer="${protected_dir}/scripts/gov-attestation/consumer.py"
fi

# 3. Read the actual run back: identity, attempt, head, event, ref and tree.
if [[ -n "${local_readback}" ]]; then
  echo "lane: NOTICE (local readback: this proves orchestration only, never the run)"
  readback_file="${bundle}/readback-local.json"
  python3 - "${readback_file}" "${head_sha}" "${tree_sha}" "${manifest_sha256}" \
    "${protected_ref}" "${protected_head}" "${source_ref}" "${source_event}" <<'LOCALREADBACK'
import json
import os
import sys

out, head, tree, manifest, protected_ref, protected_head, ref, event = sys.argv[1:9]
json.dump(
    {
        "repo": "theory-cloud/AppTheory",
        "run_id": os.environ.get("GITHUB_RUN_ID", "1"),
        "run_attempt": 1,
        "event_name": event,
        "ref": ref,
        "head_sha": head,
        "tree_sha": tree,
        "artifact_manifest_sha256": manifest,
        "verifier_checkout_sha": protected_head,
        "protected_ref": protected_ref,
        "protected_ref_head_sha": protected_head,
        "artifacts": [],
    },
    open(out, "w"),
    indent=2,
    sort_keys=True,
)
LOCALREADBACK
elif [[ -n "${readback_file}" ]]; then
  [[ -f "${readback_file}" ]] || fail "readback-missing: ${readback_file}"
else
  readback_file="${bundle}/readback.json"
  [[ -n "${GITHUB_RUN_ID:-}" ]] || fail "readback-unavailable: no run identity in this environment"
  python3 scripts/gov-attestation/readback.py \
    --repo "${GITHUB_REPOSITORY:?}" \
    --run-id "${GITHUB_RUN_ID}" \
    --out "${readback_file}" \
    --api-url "${GITHUB_API_URL:-https://api.github.com}" \
    --checkout "${repo_root}" \
    --manifest-sha256 "${manifest_sha256}" \
    --protected-ref "${protected_ref}" \
    --protected-ref-head-sha "${protected_head}" \
    --verifier-checkout-sha "${protected_head}" \
    || fail "readback-failed: the run API did not read back"
fi

# 4. Attest the readback. Trust is decided by where the verifier code came from.
python3 "${attester}" \
  --bundle "${bundle}" \
  --readback "${readback_file}" \
  --verifier-trust "${verifier_trust}" \
  --out "${attested}" \
  --repo "${repo_root}" \
  || fail "attestation-refused: the readback did not match the execution"

# 5. Verify the attestation fail-closed.
consumer_args=(
  --attestation "${attested}/attestation.json"
  --expect-head "${head_sha}"
  --expect-tree "${tree_sha}"
  --expect-run "${GITHUB_RUN_ID:-1}"
  --expect-attempt "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["run_attempt"])' "${readback_file}")"
  --expect-manifest "${manifest_sha256}"
  --expect-verifier "${protected_head}"
  --expect-protected-ref "${protected_ref}"
)
if [[ "${verifier_trust}" == "candidate" ]]; then
  # A candidate verifier cannot authorize a merge (contract invariant 6), so the
  # lane asks for the review-only class explicitly instead of demanding an
  # eligibility this verifier can never produce. The consumer refuses a
  # merge-eligible document under this demand, which is the guard that keeps a
  # self-attested PASS from being reported as a satisfied gate.
  #
  # If the protected commit already carries the trust policy, the protected ref
  # has adopted the lane and its own verifier should have run: observing the
  # policy on a candidate-verified run is an inconsistent state, not a
  # bootstrap, and it fails closed here rather than reporting review-only for it.
  bootstrap_policy_path="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["bootstrap"]["requiresMissingPath"])' "scripts/gov-attestation/attestation-policy.json")"
  if git -C "${repo_root}" cat-file -e "${protected_head}:${bootstrap_policy_path}" 2>/dev/null; then
    fail "protected-policy-present-but-verifier-candidate: ${protected_ref} at ${protected_head} carries ${bootstrap_policy_path}, so this lane must run the protected verifier"
  fi
  consumer_args+=(--require review-only)
else
  consumer_args+=(--require merge-eligible)
fi

set +e
consumer_output="$(python3 "${consumer}" "${consumer_args[@]}" 2>&1)"
consumer_status=$?
set -e
echo "${consumer_output}"

if ! lane_verdict "${verifier_trust}" "${consumer_status}"; then
  fail "attestation-not-accepted: ${consumer_output}"
fi
if [[ "${verifier_trust}" == "candidate" ]]; then
  # Real execution, really read back, accepted only because it claims no
  # authority: the document the consumer passed says merge_eligible false.
  echo "lane: PASS (review-only evidence for ${head_sha}; merge_eligible=false)"
else
  echo "lane: PASS (protected attestation eligible for ${head_sha})"
fi
