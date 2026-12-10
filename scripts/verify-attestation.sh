#!/usr/bin/env bash
# Purpose: verify the reference isolated-execution/protected-attestation lane.
#
# Runs the lane's own controls offline: the contract implementation, the
# fail-closed consumer, and the isolation producer/attester. Nothing here reads
# the network, a cloud API or a home directory credential; the protected lane
# itself only runs in CI, where the workflow supplies the run readback.
#
# Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED (a required control could not run).
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

if ! command -v python3 >/dev/null 2>&1; then
  echo "attestation: BLOCKED (python3 is required for the attestation controls)" >&2
  exit 2
fi

suites=(
  "scripts/gov-attestation/test_attestation.py"
  "scripts/gov-attestation/test_consumer.py"
  "scripts/gov-attestation/test_isolation.py"
  "scripts/gov-attestation/test_readback.py"
)

for suite in "${suites[@]}"; do
  if ! PYTHONDONTWRITEBYTECODE=1 python3 "${suite}" >/dev/null 2>&1; then
    echo "attestation: FAIL (${suite})" >&2
    PYTHONDONTWRITEBYTECODE=1 python3 "${suite}" 2>&1 | tail -n 40 >&2 || true
    exit 1
  fi
done

# The encoded policy must accept exactly the tracked reference plan: a plan the
# policy does not cover, or a policy the plan outgrows, is drift.
if ! PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, "scripts/gov-attestation")
import attestation
import isolation

policy = attestation.load_policy()
attestation.load_schema(policy=policy)
plan = isolation.load_plan(Path("scripts/gov-attestation/plan/attestation-reference.json"))
gates = sorted(command["gate"] for command in plan["commands"])
# The plan this checkout executes must be the plan it names as canonical, so the
# merge binding (AT1392-R0-F1) is checked on the tracked tree rather than only
# inside a run.
errors = attestation.plan_binding_errors(
    policy,
    Path("."),
    isolation.digest_bytes(Path(attestation.CANONICAL_PLAN_PATH).read_bytes()),
)
if errors:
    print("; ".join(errors), file=sys.stderr)
    raise SystemExit(1)
print("attestation: plan " + ",".join(gates))
print("attestation: canonical plan " + attestation.canonical_plan_digest(policy, Path(".")))
PY
then
  echo "attestation: FAIL (the encoded policy or the tracked plan is not consistent)" >&2
  exit 1
fi

# Every workflow identity the policy names must resolve against the real
# workflow file: a job nothing declares is a name, not a pipeline. The lane
# refuses this on the protected checkout; this refuses it on the tracked tree,
# so drift is caught before a pull request rather than inside one.
if ! PYTHONDONTWRITEBYTECODE=1 python3 - <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, "scripts/gov-attestation")
import attestation

policy = attestation.load_policy()
errors = attestation.workflow_identity_errors(policy, Path("."))
if errors:
    print("; ".join(errors), file=sys.stderr)
    raise SystemExit(1)
print(
    "attestation: workflow identity "
    f"{policy.protected_verifier_workflow} (demand {policy.protected_lane_demand} protected / "
    f"{policy.candidate_lane_demand} candidate)"
)
PY
then
  echo "attestation: FAIL (a policy-named workflow or job does not exist in the real workflow)" >&2
  exit 1
fi

# The lane's decision table: review-only is a class a real execution can satisfy,
# and only a protected verifier may ever answer a merge-eligible demand.
if ! bash scripts/gov-attestation/run-lane.sh --self-test >/dev/null 2>&1; then
  echo "attestation: FAIL (run-lane decision table)" >&2
  bash scripts/gov-attestation/run-lane.sh --self-test 2>&1 | tail -n 20 >&2 || true
  exit 1
fi

echo "attestation: PASS (contract, consumer and isolation controls; protected demand adopted, candidate demand review-only)"
