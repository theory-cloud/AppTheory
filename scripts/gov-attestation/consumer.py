#!/usr/bin/env python3
"""Fail-closed consumer verifier for AppTheory evidence attestations.

A gate that trusts a committed record is only as strong as its refusal path.
This verifier is the refusal path: it accepts an attestation only when

* the document is valid under the v0.1 contract and AppTheory's encoded policy;
* it is fresh, and its own fields are internally ordered;
* it binds the *expected* candidate — repo, head, tree, run, attempt,
  artifact manifest, verifier pin and protected ref — with no substitution;
* the class of producer it claims is the class that may authorize a merge for
  this source event.

Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED. BLOCKED is returned for exactly one
state: the protected ref does not yet carry the trust policy, so the lane has
nothing authoritative to compare against (contract invariant 6 — a candidate
cannot certify its own new policy). That tolerance is self-removing: the moment
the protected ref carries the policy path, the same invocation refuses.
BLOCKED is never a pass and never merge-eligible.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402

EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_BLOCKED = 2


def protected_path_present(repo: Path, revision: str, path: str) -> bool | None:
    """Observe, in git, whether a revision carries a path.

    `revision` is any commit-ish the caller has already decided represents the
    protected ref: a branch name where the checkout has one, or -- as in a pull
    request checkout, which has no local protected branch -- the commit the lane
    pinned as this verifier's provenance. An unresolvable revision returns
    `None` so the caller fails closed instead of guessing.
    """
    commit = subprocess.run(
        ["git", "-C", str(repo), "rev-parse", "--verify", f"{revision}^{{commit}}"],
        capture_output=True,
        check=False,
    )
    if commit.returncode != 0:
        return None
    probe = subprocess.run(
        ["git", "-C", str(repo), "cat-file", "-e", f"{revision}:{path}"],
        capture_output=True,
        check=False,
    )
    return probe.returncode == 0


def evaluate(args: argparse.Namespace) -> tuple[int, str]:
    policy = attestation.load_policy(Path(args.policy) if args.policy else None)
    schema = attestation.load_schema(Path(args.schema) if args.schema else None, policy)
    # Every workflow identity the policy names is resolved against the real
    # workflow file of the checkout this verifier runs from — in CI, the
    # protected one. A policy that names a job nothing runs would let every
    # document it authorises cite a pipeline that does not exist, so this is a
    # refusal, not a warning (THE-3780 R3-1b).
    workflow_root = (
        Path(args.workflow_root).resolve() if args.workflow_root else attestation.DEFAULT_WORKFLOW_ROOT
    )
    identity_errors = attestation.workflow_identity_errors(policy, workflow_root)
    if identity_errors:
        return EXIT_FAIL, "workflow-identity-unresolvable: " + "; ".join(identity_errors)
    try:
        document = json.loads(Path(args.attestation).read_text(encoding="utf-8"))
    except FileNotFoundError:
        return EXIT_FAIL, "attestation-missing: no attestation document to verify"
    except json.JSONDecodeError as exc:
        return EXIT_FAIL, f"attestation-invalid: {exc}"

    errors = attestation.document_errors(document, policy, schema)
    if errors:
        return EXIT_FAIL, "attestation-invalid: " + "; ".join(errors)

    # A merge-eligible demand names the plan that had to have run: the canonical plan
    # of the checkout this verifier runs from (the protected one in CI), compared by
    # content with the plan the document records. A candidate's substituted plan is
    # refused here even if every record says PASS, because "the protected plan ran
    # against this source" is the claim being accepted and it has to be true
    # (AT1392-R0-F1). `--expect-plan` lets a caller state the digest it observed,
    # the same way `--expect-verifier-files` states the verifier it observed.
    plan_digest = str(document["inputs"]["command_plan_sha256"])
    if args.expect_plan and plan_digest != args.expect_plan:
        return EXIT_FAIL, (
            f"command-plan-mismatch: the attestation names plan {plan_digest}, the caller "
            f"observed {args.expect_plan}"
        )

    expected = attestation.ExpectedCandidate(
        repo=args.expect_repo,
        head_sha=args.expect_head,
        tree_sha=args.expect_tree,
        run_id=str(args.expect_run),
        run_attempt=args.expect_attempt,
        manifest_sha256=args.expect_manifest,
        verifier_checkout_sha=args.expect_verifier,
        protected_ref=args.expect_protected_ref,
        protected_head_sha=args.expect_protected_head,
    )
    mismatches = attestation.binding_errors(document, expected, policy)
    if mismatches:
        return EXIT_FAIL, "; ".join(mismatches)

    stale = attestation.age_errors(document, policy)
    if stale:
        return EXIT_FAIL, "; ".join(stale)

    eligible = document["acceptance"]["merge_eligible"] is True
    if args.require == "merge-eligible":
        if eligible:
            # A commit name is not a verifier: the demand also names the
            # verifier file-set digest the caller observed from the protected
            # ref, and the document must carry that exact pin (AT1391-R0-F2).
            # Without it this verifier cannot tell which code decided the
            # verdict, so an otherwise eligible document is refused.
            if not args.expect_verifier_files:
                return EXIT_FAIL, (
                    "verifier-pin-required: a merge-eligible demand must name the verifier "
                    "file-set digest observed from the protected ref"
                )
            plan_errors = attestation.plan_binding_errors(policy, workflow_root, plan_digest)
            if plan_errors:
                return EXIT_FAIL, "; ".join(plan_errors)
            if not args.expect_protected_head:
                # AT1394-R0-F1: the protected-ref head a document reports is only
                # lineage if the caller observed that head itself. Without the
                # observation this verifier cannot tell a real protected-lineage
                # readback from a caller-declared one, so it refuses.
                return EXIT_FAIL, (
                    "protected-head-required: a merge-eligible demand must name the "
                    "protected-ref head the verifier observed for itself"
                )
            claimed = str(document["attestation"]["verification"].get("verifier", ""))
            if not claimed.endswith(":" + args.expect_verifier_files):
                return EXIT_FAIL, (
                    "verifier-content-mismatch: the attestation names "
                    f"{claimed!r}, not the observed verifier file set "
                    f"{args.expect_verifier_files!r}"
                )
            return EXIT_PASS, "protected attestation binds this candidate and is merge-eligible"
        if args.bootstrap_ref:
            if args.protected_path_present in {"yes", "no"}:
                present: bool | None = args.protected_path_present == "yes"
            else:
                # A pull request checkout carries no local protected branch, so
                # observing the bare ref name reports "unobserved" and turns a
                # genuine bootstrap into a FAIL. The lane pinned the protected
                # commit it took this verifier from; observe that commit.
                present = protected_path_present(
                    Path(args.repo).resolve() if args.repo else Path.cwd(),
                    args.protected_commit or args.bootstrap_ref,
                    policy.bootstrap_requires_missing_path,
                )
            blocked = attestation.bootstrap_errors(
                document, policy, ref=args.bootstrap_ref, protected_path_present=present
            )
            if not blocked:
                return (
                    EXIT_BLOCKED,
                    "protected-policy-pending: the protected ref does not yet carry "
                    f"{policy.bootstrap_requires_missing_path}; this lane is review-only and "
                    "not merge-eligible until the trust policy is independently reviewed and merged",
                )
            return EXIT_FAIL, "; ".join(blocked)
        return EXIT_FAIL, (
            "not-merge-eligible: " + str(document["acceptance"].get("reason", "no reason recorded"))
        )
    if args.require == "review-only":
        if eligible:
            return EXIT_FAIL, "unexpected-eligibility: review-only verification received a merge-eligible attestation"
        return EXIT_PASS, "review-only attestation accepted for reviewer reproduction"
    return EXIT_FAIL, f"unknown-requirement: {args.require}"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Verify an execution attestation fail-closed.")
    parser.add_argument("--attestation", required=True)
    parser.add_argument("--expect-repo", default="theory-cloud/AppTheory")
    parser.add_argument("--expect-head", required=True)
    parser.add_argument("--expect-tree", required=True)
    parser.add_argument("--expect-run", required=True)
    parser.add_argument("--expect-attempt", required=True, type=int)
    parser.add_argument("--expect-manifest", required=True)
    parser.add_argument("--expect-verifier", required=True)
    parser.add_argument("--expect-protected-ref", required=True)
    parser.add_argument(
        "--require", default="merge-eligible", choices=["merge-eligible", "review-only"]
    )
    parser.add_argument("--policy", default=None)
    parser.add_argument("--schema", default=None)
    parser.add_argument("--repo", default=None)
    parser.add_argument(
        "--bootstrap-ref",
        default=None,
        help="protected ref whose pending trust policy may be reported as BLOCKED",
    )
    parser.add_argument(
        "--protected-commit",
        default="",
        help="commit the lane pinned as the protected ref's provenance; observed when set",
    )
    parser.add_argument(
        "--expect-verifier-files",
        default="",
        help=(
            "the verifier file-set digest observed from the protected ref; required for a "
            "merge-eligible demand and compared with the verifier pin the attestation names"
        ),
    )
    parser.add_argument(
        "--workflow-root",
        default="",
        help=(
            "checkout whose .github/workflows is the protected workflow file the policy's "
            "identities are resolved against; defaults to this verifier's own checkout"
        ),
    )
    parser.add_argument(
        "--expect-plan",
        default="",
        help=(
            "the command plan digest the caller observed for this run; compared with the "
            "attestation's inputs.command_plan_sha256 when set, and for a merge-eligible demand "
            "the plan must also be the canonical plan of the checkout this verifier runs from"
        ),
    )
    parser.add_argument(
        "--expect-protected-head",
        default="",
        help=(
            "the protected-ref head the caller observed for itself; compared with the "
            "attestation's protected_ref_readback.observed_head_sha when set, and required for "
            "a merge-eligible demand so the reported lineage is an observation, not a claim"
        ),
    )
    parser.add_argument(
        "--protected-path-present",
        default="",
        choices=["", "yes", "no"],
        help="pre-observed state of the policy path on the bootstrap ref (skips git)",
    )
    args = parser.parse_args(argv)
    try:
        code, message = evaluate(args)
    except attestation.ContractError as exc:
        print(f"attestation: FAIL ({exc.code}): {exc.message}", file=sys.stderr)
        return EXIT_FAIL
    stream = sys.stdout if code == EXIT_PASS else sys.stderr
    label = {EXIT_PASS: "PASS", EXIT_FAIL: "FAIL", EXIT_BLOCKED: "BLOCKED"}[code]
    print(f"attestation: {label} ({message})", file=stream)
    return code


if __name__ == "__main__":
    raise SystemExit(main())
