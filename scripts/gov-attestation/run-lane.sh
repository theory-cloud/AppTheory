#!/usr/bin/env bash
# Purpose: run the reference evidence lane — isolated execution, protected
# readback, attestation, and fail-closed verification — in one place.
#
# The lane separates two checkouts, because they answer different questions
# (AT1391-R0-F2):
#
#   * the *content* checkout is the candidate: it is what the plan executes and
#     what the attestation is about;
#   * the *verifier* checkout is only ever the protected ref. Its files must be
#     byte-identical to the blobs at the protected commit, the protected
#     commit's workflow must still invoke this lane, and the file-set digest it
#     produces is pinned into the attestation the protected attester issues.
#
# Selection is therefore by origin, never by claim:
#
#   * `--verifier-mode protected` runs only from the protected checkout, with
#     verifier content that matches the protected commit exactly. A candidate
#     copy may not act as the protected verifier, and a writable directory
#     handed to `--protected-dir` is refused unless its bytes are the protected
#     commit's bytes;
#   * `--verifier-mode bootstrap` runs the candidate's own copy of this lane,
#     and is refused outright once the protected ref carries the verifier. That
#     refusal is the point: a candidate cannot keep driving the lane after its
#     verifier has been independently reviewed and merged.
#
# The demand — review-only or merge-eligible — is an encoded trust decision
# (`lane.protectedDemand` / `lane.candidateDemand` in attestation-policy.json),
# not something a caller chooses. A candidate-driven lane may never demand a
# merge-eligible verdict, and the policy loader refuses a policy that says
# otherwise. The protected demand is adopted: a protected verifier answers
# `merge-eligible`, which is only reachable once the policy that demands it is
# itself on the protected ref. The demand is read from the *verifier* checkout,
# so a pull request that changes this policy cannot make its own run eligible —
# its run is decided by the policy already on the protected ref (contract
# invariant 6, THE-3780 R3-1b).
#
# Review-only is a truthful classification, not a tolerated failure: the lane
# exits 0 only after a real isolated execution was read back and bound, and the
# document it accepted says `merge_eligible: false`.
#
# The *class* this run may answer is narrower than the demand, and it is decided by
# measurement rather than by the caller (AT1392-R0-F1): the executed plan has to be
# the encoded canonical plan of the verifier checkout, and the candidate's deciding
# verifier file set has to be the protected one. A substituted plan cannot be
# attested merge-eligible however trivially its commands pass, and a candidate that
# changes the verifier is review-only for itself — the asymmetry invariant 6
# applies to policy, applied to the file set that decides the verdict. A verifier
# that cannot resolve its canonical plan refuses before anything executes.
#
# Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED.
set -euo pipefail

script_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

bundle="${APPTHEORY_ATTESTATION_BUNDLE:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/bundle}"
work_root="${APPTHEORY_ATTESTATION_WORKSPACE_ROOT:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/work}"
attested="${APPTHEORY_ATTESTATION_ATTESTED:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/apptheory-attestation/attested}"
protected_dir="${APPTHEORY_ATTESTATION_PROTECTED_DIR:-}"
content_dir="${APPTHEORY_ATTESTATION_CONTENT_DIR:-}"
readback_file="${APPTHEORY_ATTESTATION_READBACK:-}"
verifier_mode="${APPTHEORY_ATTESTATION_VERIFIER_MODE:-}"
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
    --content-dir) content_dir="$2"; shift 2 ;;
    --verifier-mode) verifier_mode="$2"; shift 2 ;;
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

fail() {
  echo "lane: FAIL ($1)" >&2
  exit 1
}

# lane_verdict <verifier-origin> <demand> <consumer-status>: the lane's whole
# decision table, in one place so it can be pinned without executing a plan.
#
#   0  the consumer accepted the document it was handed
#   1  the lane refuses to report a verdict (never a pass)
#
# Only the protected verifier may answer a merge-eligible demand. A
# candidate-driven lane answers review-only, and any other combination — an
# unanswered demand, a refused document, or a demand the origin may not carry —
# is a failure, never a partial pass.
lane_verdict() {
  local origin="$1" demand="$2" status="$3"
  case "${origin}:${demand}:${status}" in
    protected:merge-eligible:0) return 0 ;;
    protected:review-only:0) return 0 ;;
    candidate:review-only:0) return 0 ;;
    candidate:merge-eligible:0)
      echo "lane: FAIL (a candidate-driven lane may not answer a merge-eligible demand)" >&2
      return 1
      ;;
    *:2)
      echo "lane: FAIL (the consumer refused to decide; BLOCKED is never a pass)" >&2
      return 1
      ;;
    *)
      echo "lane: FAIL (the consumer did not accept the attestation)" >&2
      return 1
      ;;
  esac
}

# candidate_lane_allowed <protected-carries-verifier>: a candidate copy of this
# lane runs only while the protected ref does not carry the verifier.
candidate_lane_allowed() {
  [[ "$1" != "yes" ]]
}

# protected_lane_bound <script-root> <protected-root>: the running script must be
# the protected checkout's own copy, not a candidate file wearing its name.
protected_lane_bound() {
  local running="$1" protected="$2"
  [[ -d "${running}" && -d "${protected}" ]] || return 1
  [[ "$(cd "${running}" && pwd -P)" == "$(cd "${protected}" && pwd -P)" ]]
}

run_self_test() {
  local failures=0
  local case_name origin demand status expected actual
  while IFS='|' read -r case_name origin demand status expected; do
    [[ -n "${case_name}" ]] || continue
    set +e
    lane_verdict "${origin}" "${demand}" "${status}" >/dev/null 2>&1
    actual=$?
    set -e
    if [[ "${actual}" != "${expected}" ]]; then
      echo "lane self-test: FAIL (${case_name}: expected exit ${expected}, got ${actual})" >&2
      failures=$((failures + 1))
    fi
  done <<'CASES'
protected-merge-eligible-accepted|protected|merge-eligible|0|0
protected-review-only-accepted|protected|review-only|0|0
candidate-review-only-accepted|candidate|review-only|0|0
candidate-cannot-answer-merge-eligible|candidate|merge-eligible|0|1
protected-cannot-be-blocked|protected|review-only|2|1
review-only-cannot-be-blocked|candidate|review-only|2|1
protected-refuses-a-failure|protected|merge-eligible|1|1
candidate-refuses-a-failure|candidate|review-only|1|1
CASES
  if candidate_lane_allowed yes; then
    echo "lane self-test: FAIL (a candidate lane ran while the protected ref carries the verifier)" >&2
    failures=$((failures + 1))
  fi
  if ! candidate_lane_allowed no; then
    echo "lane self-test: FAIL (a candidate lane was refused while the protected ref carries no verifier)" >&2
    failures=$((failures + 1))
  fi
  local one two
  one="$(mktemp -d)"
  two="$(mktemp -d)"
  if protected_lane_bound "${one}" "${two}"; then
    echo "lane self-test: FAIL (a candidate copy was accepted as the protected verifier)" >&2
    failures=$((failures + 1))
  fi
  if ! protected_lane_bound "${one}" "${one}"; then
    echo "lane self-test: FAIL (the protected checkout's own copy was refused)" >&2
    failures=$((failures + 1))
  fi
  if protected_lane_bound "${one}" "${one}/does-not-exist"; then
    echo "lane self-test: FAIL (a nonexistent protected checkout was accepted)" >&2
    failures=$((failures + 1))
  fi
  rmdir "${one}" "${two}" 2>/dev/null || true
  if [[ "${failures}" -ne 0 ]]; then
    echo "lane self-test: FAIL (${failures} case(s))" >&2
    exit 1
  fi
  echo "lane self-test: PASS (origin decides the class; a candidate copy may not act as the protected verifier)"
}

if [[ -n "${self_test}" ]]; then
  run_self_test
  exit 0
fi

verifier_pin_of() {
  python3 - "$1" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import attestation  # noqa: E402

print(attestation.verifier_file_set_digest(Path(sys.argv[1])))
PY
}

policy_demand_of() {
  python3 - "$1" "$2" "$3" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import attestation  # noqa: E402

policy = attestation.load_policy(Path(sys.argv[2]))
print(policy.protected_lane_demand if sys.argv[3] == "protected" else policy.candidate_lane_demand)
PY
}

content_root="$(cd "${content_dir:-${script_root}}" && pwd -P)"
[[ -d "${content_root}/.git" || -f "${content_root}/.git" ]] \
  || fail "content-not-a-checkout: ${content_root} is not a git checkout"

mkdir -p "${bundle}" "${attested}" "${work_root}"

head_sha="$(git -C "${content_root}" rev-parse HEAD)"
tree_sha="$(git -C "${content_root}" rev-parse "HEAD^{tree}")"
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

# The protected ref commit the verifier is pinned to.
if [[ -n "${protected_dir}" ]]; then
  [[ -d "${protected_dir}" ]] \
    || fail "protected-checkout-unavailable: ${protected_dir} is not a directory"
  protected_root="$(cd "${protected_dir}" && pwd -P)"
  # A directory is not a protected verifier until it is a checkout of a commit
  # that carries one. Refusing here is what makes a hand-written "protected"
  # directory useless (AT1391-R0-F2).
  git -C "${protected_root}" rev-parse --verify HEAD >/dev/null 2>&1 \
    || fail "protected-checkout-unavailable: ${protected_root} is not a git checkout"
  protected_head="$(git -C "${protected_root}" rev-parse HEAD)"
  carries_repo="${protected_root}"
else
  git -C "${content_root}" fetch --no-tags --depth=1 origin \
    "+${protected_ref}:refs/remotes/protected/${protected_ref##*/}" >/dev/null 2>&1 || true
  protected_head="$(git -C "${content_root}" rev-parse "refs/remotes/protected/${protected_ref##*/}" 2>/dev/null || true)"
  [[ -n "${protected_head}" ]] \
    || fail "protected-ref-unresolvable: ${protected_ref} is not observable in ${content_root}"
  protected_root="${work_root}/protected"
  mkdir -p "${protected_root}"
  if [[ ! -f "${protected_root}/scripts/gov-attestation/run-lane.sh" ]]; then
    git -C "${content_root}" archive "${protected_head}" | tar -x -C "${protected_root}" \
      || fail "protected-checkout-unavailable: ${protected_ref} could not be exported"
  fi
  carries_repo="${content_root}"
fi

protected_carries="no"
if git -C "${carries_repo}" cat-file -e "${protected_head}:scripts/gov-attestation/run-lane.sh" 2>/dev/null; then
  protected_carries="yes"
fi

if [[ -z "${verifier_mode}" ]]; then
  if protected_lane_bound "${script_root}" "${protected_root}"; then
    verifier_mode="protected"
  else
    verifier_mode="bootstrap"
  fi
fi

case "${verifier_mode}" in
  protected)
    [[ "${protected_carries}" == "yes" ]] \
      || fail "protected-verifier-missing: ${protected_ref} at ${protected_head} does not carry scripts/gov-attestation/run-lane.sh"
    protected_lane_bound "${script_root}" "${protected_root}" \
      || fail "candidate-lane-for-protected-verifier: the protected ref carries the verifier, so only its own copy (${protected_root}) may run it, not ${script_root}"
    ;;
  bootstrap)
    # A bootstrap run trusts nothing, so it may not be handed a verifier
    # directory either: the protected ref's head is read from the remote, never
    # from a directory the caller chose.
    [[ -z "${protected_dir}" ]] \
      || fail "protected-dir-in-bootstrap: a candidate-driven run may not name the protected verifier; the protected ref is observed from the remote"
    # The refusal that makes the protected verifier authoritative in practice:
    # once the protected ref carries this lane, a candidate copy may not run it.
    candidate_lane_allowed "${protected_carries}" \
      || fail "candidate-controlled-lane: ${protected_ref} at ${protected_head} carries the lane verifier, so a candidate copy may not drive this run"
    ;;
  *)
    fail "verifier-mode-invalid: ${verifier_mode} is not protected or bootstrap"
    ;;
esac

# Bind the verifier to the protected commit's bytes: a writable directory whose
# content is not the protected commit's content is not a protected verifier.
if [[ "${verifier_mode}" == "protected" ]]; then
  for relative in $(cd "${protected_root}" && printf '%s\n' \
    attestation-policy.json attestation.schema.json attestation.py attester.py consumer.py \
    isolation.py producer.py readback.py run-lane.sh plan/attestation-reference.json); do
    tracked="$(git -C "${protected_root}" rev-parse "HEAD:scripts/gov-attestation/${relative}" 2>/dev/null || true)"
    [[ -n "${tracked}" ]] \
      || fail "verifier-content-unbound: ${relative} is not tracked at ${protected_head}"
    on_disk="$(git -C "${protected_root}" hash-object -- "scripts/gov-attestation/${relative}")"
    [[ "${tracked}" == "${on_disk}" ]] \
      || fail "verifier-content-mismatch: scripts/gov-attestation/${relative} differs from ${protected_head}"
  done
  # The verifier must be the protected ref itself, not merely a commit that
  # carries lane-shaped files. When the remote is observable, its protected head
  # is the authority; when it is not, the lane says so instead of implying it.
  remote_head=""
  git -C "${content_root}" fetch --no-tags --depth=1 origin \
    "+${protected_ref}:refs/remotes/protected/${protected_ref##*/}" >/dev/null 2>&1 || true
  remote_head="$(git -C "${content_root}" rev-parse "refs/remotes/protected/${protected_ref##*/}" 2>/dev/null || true)"
  if [[ -n "${remote_head}" ]]; then
    [[ "${remote_head}" == "${protected_head}" ]] \
      || fail "protected-ref-mismatch: the verifier is ${protected_head} but ${protected_ref} is ${remote_head}"
  else
    echo "lane: NOTICE (${protected_ref} is not observable from the content checkout; the verifier is bound to the checked-out commit only)"
  fi
  untracked="$(git -C "${protected_root}" status --porcelain --untracked-files=all -- scripts/gov-attestation)"
  [[ -z "${untracked}" ]] \
    || fail "verifier-content-unbound: the protected verifier directory carries untracked or modified files: ${untracked}"
  # The protected ref's workflow content must still invoke this lane, so the
  # verifier that runs is the verifier the protected pipeline actually selects.
  # Both halves of every encoded identity — the workflow file and the job inside
  # it — are resolved against that file, and the job that will run the verifier
  # must be the job that invokes this script. A policy that names a job nothing
  # runs is refused rather than believed (THE-3780 R3-1b).
  workflow_binding="$(python3 - "${protected_root}/scripts/gov-attestation" "${protected_root}" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import attestation  # noqa: E402

root = Path(sys.argv[2])
policy = attestation.load_policy(root / "scripts/gov-attestation/attestation-policy.json")
errors = attestation.workflow_identity_errors(policy, root)
if errors:
    print("; ".join(errors))
    raise SystemExit(1)
relative, job = attestation.parse_workflow_identity(policy.protected_verifier_workflow)
block = attestation.workflow_job_block((root / relative).read_text(encoding="utf-8"), job)
if "scripts/gov-attestation/run-lane.sh" not in block:
    print(f"the protected verifier job {job!r} in {relative} does not invoke scripts/gov-attestation/run-lane.sh")
    raise SystemExit(1)
print(f"{relative}#{job}")
PY
)" || fail "protected-workflow-unbound: the encoded workflow identity does not resolve to a job that runs the lane (${workflow_binding:-unresolved})"
  echo "lane: protected workflow ${workflow_binding}"
fi

verifier_root="${protected_root}"
if [[ "${verifier_mode}" == "bootstrap" ]]; then
  verifier_root="${script_root}"
fi

verifier_trust="candidate"
[[ "${verifier_mode}" == "protected" ]] && verifier_trust="protected"
verifier_pin="$(verifier_pin_of "${verifier_root}/scripts/gov-attestation")" \
  || fail "verifier-incomplete: ${verifier_root}/scripts/gov-attestation does not carry the whole verifier file set"
demand="$(policy_demand_of "${verifier_root}/scripts/gov-attestation" \
  "${verifier_root}/scripts/gov-attestation/attestation-policy.json" "${verifier_trust}")" \
  || fail "lane-demand-unavailable: the verifier policy did not name a demand"
case "${demand}" in
  review-only|merge-eligible) ;;
  *) fail "lane-demand-invalid: the verifier policy named ${demand}" ;;
esac

attester="${verifier_root}/scripts/gov-attestation/attester.py"
consumer="${verifier_root}/scripts/gov-attestation/consumer.py"
producer="${verifier_root}/scripts/gov-attestation/producer.py"
readback_tool="${verifier_root}/scripts/gov-attestation/readback.py"

case "${plan}" in
  /*) plan_path="${plan}" ;;
  *) plan_path="${content_root}/${plan}" ;;
esac

echo "lane: verifier=${verifier_trust} pin=${verifier_pin} demand=${demand}"
echo "lane: content=${content_root}@${head_sha} protected=${protected_ref}@${protected_head}"
# The demand this run answers is the verifier's, never the content's. When the
# content tree carries a different protected demand — the pull request that
# adopts it — say so, so the log shows contract invariant 6 rather than implying
# it: the candidate's own policy cannot set the demand for the candidate's run.
# The value is read from JSON only; no module of the content tree is executed to
# obtain it.
content_demand="$(python3 - "${content_root}/scripts/gov-attestation/attestation-policy.json" <<'PY'
import json
import sys
from pathlib import Path

try:
    lane = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8")).get("lane") or {}
except (OSError, ValueError):
    raise SystemExit(0)
value = lane.get("protectedDemand")
if isinstance(value, str):
    print(value)
PY
)"
if [[ -n "${content_demand}" && "${content_demand}" != "${demand}" ]]; then
  echo "lane: NOTICE (the content tree's protected demand is ${content_demand}; this run answers ${demand} from the ${verifier_trust} verifier policy, because a pull request cannot set the demand for its own run)"
fi

# The class this run may answer is decided by the *verifier* checkout and by the
# plan it actually executes. The encoded canonical plan must be resolvable there —
# a verifier that cannot say which plan is canonical refuses to classify at all —
# the executed plan must be that plan, and the candidate's deciding verifier file
# set must be the protected one. `demand` is what the policy asks for; `run_class`
# is what this run is entitled to claim, and the consumer is asked for exactly
# that, so a substituted plan can never be accepted as merge-eligible
# (AT1392-R0-F1).
plan_digest="$(python3 - "${verifier_root}/scripts/gov-attestation" "${plan_path}" <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import isolation  # noqa: E402

print(isolation.digest_bytes(Path(sys.argv[2]).read_bytes()))
PY
)" || fail "command-plan-unreadable: ${plan_path}"

class_output="$(python3 - "${verifier_root}/scripts/gov-attestation" "${verifier_root}" \
  "${content_root}" "${verifier_trust}" "${plan_digest}" 2>&1 <<'PY'
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
import attestation  # noqa: E402

verifier_root = Path(sys.argv[2])
policy = attestation.load_policy(verifier_root / "scripts/gov-attestation/attestation-policy.json")
klass, notices = attestation.run_classification(
    policy,
    verifier_trust=sys.argv[4],
    verifier_root=verifier_root,
    content_root=Path(sys.argv[3]),
    executed_plan_sha256=sys.argv[5],
)
print(f"class={klass}")
for notice in notices:
    print(f"notice={notice}")
PY
)" || fail "command-plan-unverifiable: ${class_output:-the verifier could not classify this run}"
run_class=""
while IFS= read -r line; do
  case "${line}" in
    class=*) run_class="${line#class=}" ;;
    notice=*) echo "lane: NOTICE (${line#notice=})" ;;
  esac
done <<< "${class_output}"
case "${run_class}" in
  merge-eligible|review-only) ;;
  *) fail "run-class-invalid: the verifier did not name a class (${class_output})" ;;
esac
if [[ "${run_class}" == "merge-eligible" && "${verifier_trust}" != "protected" ]]; then
  fail "run-class-invalid: a candidate-driven lane may not answer a merge-eligible demand"
fi
echo "lane: class=${run_class} plan=${plan_digest}"

# 1. Isolated execution of the digest-bound plan, on the committed candidate tree.
python3 "${producer}" \
  --plan "${plan_path}" \
  --out "${bundle}" \
  --repo "${content_root}" \
  --workspace-root "${work_root}" \
  --ref "${source_ref}" \
  --event "${source_event}" \
  --protected-ref "${protected_ref}" \
  --verifier-checkout "${protected_head}" \
  --runner-kind "${runner_kind}" \
  --run-id "${GITHUB_RUN_ID:-1}" \
  || fail "execution-plan-failed: see the producer output above"

manifest_sha256="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["manifest_sha256"])' "${bundle}/manifest.json")"

# 2. Read the actual run back: identity, attempt, head, event, ref and tree.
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
  python3 "${readback_tool}" \
    --repo "${GITHUB_REPOSITORY:?}" \
    --run-id "${GITHUB_RUN_ID}" \
    --out "${readback_file}" \
    --api-url "${GITHUB_API_URL:-https://api.github.com}" \
    --checkout "${content_root}" \
    --manifest-sha256 "${manifest_sha256}" \
    --protected-ref "${protected_ref}" \
    --protected-ref-head-sha "${protected_head}" \
    --verifier-checkout-sha "${protected_head}" \
    || fail "readback-failed: the run API did not read back"
fi

# 3. Attest the readback. Trust is decided by where the verifier code came from,
#    and the attester must agree with the file-set digest observed here.
python3 "${attester}" \
  --bundle "${bundle}" \
  --readback "${readback_file}" \
  --verifier-trust "${verifier_trust}" \
  --verifier-pin "${verifier_pin}" \
  --verifier-root "${verifier_root}" \
  --out "${attested}" \
  --repo "${content_root}" \
  || fail "attestation-refused: the readback did not match the execution"

# The document must claim exactly the class this run is entitled to. The attester
# computes it from the same binding (one implementation), so a disagreement is a
# defect in one of them, never a tolerance.
claimed_class="$(python3 - "${attested}/attestation.json" <<'PY'
import json
import sys
from pathlib import Path

document = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
print("merge-eligible" if document["acceptance"]["merge_eligible"] is True else "review-only")
PY
)" || fail "attestation-invalid: ${attested}/attestation.json"
if [[ "${claimed_class}" != "${run_class}" ]]; then
  fail "attestation-class-mismatch: the protected producer answered ${claimed_class} but this run is entitled to ${run_class}"
fi

# 4. Verify the attestation fail-closed, under the encoded demand.
consumer_args=(
  --attestation "${attested}/attestation.json"
  --expect-head "${head_sha}"
  --expect-tree "${tree_sha}"
  --expect-run "${GITHUB_RUN_ID:-1}"
  --expect-attempt "$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["run_attempt"])' "${readback_file}")"
  --expect-manifest "${manifest_sha256}"
  --expect-verifier "${protected_head}"
  --expect-protected-ref "${protected_ref}"
  --expect-verifier-files "${verifier_pin}"
  --expect-plan "${plan_digest}"
  # The protected-ref head this lane observed for itself. The lane derives it from
  # the same pinned protected commit the verifier was checked out at, so the
  # lineage the document reports is compared with an observation rather than
  # believed (AT1394-R0-F1).
  --expect-protected-head "${protected_head}"
  --require "${run_class}"
)

set +e
consumer_output="$(python3 "${consumer}" "${consumer_args[@]}" 2>&1)"
consumer_status=$?
set -e
echo "${consumer_output}"

if ! lane_verdict "${verifier_trust}" "${run_class}" "${consumer_status}"; then
  fail "attestation-not-accepted: ${consumer_output}"
fi
if [[ "${run_class}" == "review-only" ]]; then
  echo "lane: PASS (review-only evidence for ${head_sha} from the ${verifier_trust} verifier; merge_eligible=false)"
else
  echo "lane: PASS (protected attestation eligible for ${head_sha}; verifier ${verifier_pin})"
fi
