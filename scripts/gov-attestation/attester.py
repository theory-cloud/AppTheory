#!/usr/bin/env python3
"""Protected attestation producer: read a run back, then attest it.

This is the second half of the R3-1 journey. An isolated execution produces a
bundle; a *separately trusted producer* then reads the actual run attempt,
head, tree, artifact manifest and its own verifier ancestry back from the
source of truth and issues the attestation.

Trust is decided by where the verifier code came from, not by what the
attestation says about itself:

* `--verifier-trust protected` — the verifier was checked out from a protected
  ref. The attestation is `protected_attestation_workflow`, `verified: true`,
  and merge-eligible only for a `pull_request` source with a
  `refs/pull/<number>/head` ref and only when the verifier checkout is not the
  candidate.
* `--verifier-trust candidate` — the verifier code is the candidate's own. The
  attestation stays review-only (`verified: false`, `isolated_local`), because
  a candidate cannot make its own verifier authoritative for itself. This is
  the only honest state for the first pull request that introduces the lane.

The readback is never synthesized here: `--readback` must be a document the
caller obtained from the run API, and every value it names is compared with
the bundle before anything is issued.
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402
import isolation  # noqa: E402

READBACK_KEYS = {
    "repo",
    "run_id",
    "run_attempt",
    "event_name",
    "ref",
    "head_sha",
    "tree_sha",
    "artifact_manifest_sha256",
    "verifier_checkout_sha",
    "protected_ref",
    "protected_ref_head_sha",
    "artifacts",
}
ARTIFACT_KEYS = {"name", "digest", "size"}


def load_readback(path: Path) -> dict[str, Any]:
    try:
        readback = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise isolation.IsolationError("readback-missing", f"no readback at {path}") from exc
    except json.JSONDecodeError as exc:
        raise isolation.IsolationError("readback-invalid", f"{path}: {exc}") from exc
    isolation.require(isinstance(readback, dict), "readback-invalid", "readback must be an object")
    unknown = set(readback) - READBACK_KEYS
    isolation.require(
        not unknown, "readback-unknown-key", f"readback carries undeclared keys {sorted(unknown)}"
    )
    missing = READBACK_KEYS - set(readback) - {"artifacts"}
    isolation.require(
        not missing, "readback-missing-key", f"readback is missing {sorted(missing)}"
    )
    for artifact in readback.get("artifacts") or []:
        isolation.require(
            isinstance(artifact, dict) and set(artifact) == ARTIFACT_KEYS,
            "readback-invalid",
            "each readback artifact must carry exactly name, digest and size",
        )
    isolation.require(
        str(readback["run_id"]).isdigit() and int(readback["run_id"]) > 0,
        "run-id-invalid",
        "the readback run identity must be a positive integer string",
    )
    isolation.require(
        isinstance(readback["run_attempt"], int) and readback["run_attempt"] >= 1,
        "attempt-invalid",
        "the readback run attempt must be a positive integer",
    )
    return readback


def ancestry_holds(repo: Path | None, verifier: str, protected_head: str) -> bool:
    if verifier == protected_head:
        return True
    if repo is None:
        return False
    result = subprocess.run(
        ["git", "-C", str(repo), "merge-base", "--is-ancestor", verifier, protected_head],
        capture_output=True,
        check=False,
    )
    return result.returncode == 0


def readback_errors(readback: dict[str, Any], bundle: dict[str, Any], policy: attestation.TrustPolicy) -> list[str]:
    errors: list[str] = []
    source = bundle["source"]
    if readback.get("repo") != "theory-cloud/AppTheory":
        errors.append("source-mismatch: the readback names another repository")
    if readback.get("head_sha") != source["sha"]:
        errors.append("head-mismatch: the run read back another head than the bundle executed")
    if readback.get("tree_sha") != source["tree"]:
        errors.append("tree-mismatch: the run read back another tree than the bundle executed")
    if readback.get("ref") != source["ref"]:
        errors.append("ref-mismatch: the run read back another ref than the bundle executed")
    if readback.get("artifact_manifest_sha256") != bundle["artifact"]["manifest_sha256"]:
        errors.append("manifest-mismatch: the downloaded artifact is not the attested manifest")
    if readback.get("protected_ref") not in policy.protected_refs:
        errors.append("protected-ref-invalid: the readback names an unprotected ref")
    return errors


def build_document(
    *,
    bundle: dict[str, Any],
    document_in: dict[str, Any],
    readback: dict[str, Any],
    verifier_trust: str,
    verifier_pin: str,
    repo: Path | None,
    policy: attestation.TrustPolicy,
) -> dict[str, Any]:
    protected = verifier_trust == "protected"
    ancestor = ancestry_holds(
        repo, str(readback["verifier_checkout_sha"]), str(readback["protected_ref_head_sha"])
    )
    source = bundle["source"]
    records = [
        {
            "gate": command["gate"],
            "profile": command["profile"],
            "status": "PASS" if command["exit_code"] == 0 else "FAIL",
            "record_sha256": record["record_sha256"],
            "artifact_uri": record["artifact_uri"],
        }
        for command, record in zip(bundle["commands"], document_in["records"])
    ]
    all_pass = all(record["status"] == "PASS" for record in records)
    candidate_event = (
        readback["event_name"] == "pull_request"
        and __import__("re").fullmatch(r"refs/pull/[0-9]+/head", str(readback["ref"])) is not None
    )
    # Adoption is an encoded switch, not a side effect of the verifier's origin:
    # a protected verifier issues a merge-eligible verdict only once the trust
    # policy says the protected lane may demand one. Until then the protected run
    # is a truthful review-only document, which is exactly the state R3-1a
    # delivers and R3-1b adopts (AT1391-R0-F2).
    adoption = policy.protected_lane_demand == "merge-eligible"
    eligible = bool(
        protected
        and adoption
        and all_pass
        and candidate_event
        and ancestor
        and readback["verifier_checkout_sha"] != source["sha"]
    )
    if not protected:
        reason = "Review-only: the verifier was the candidate's own code"
    elif not adoption:
        reason = (
            "Review-only: the protected verifier ran, but the encoded policy does not yet "
            "permit a merge-eligible verdict (lane.protectedDemand is review-only)"
        )
    elif eligible:
        reason = (
            "Protected producer read back the exact run, attempt, head, tree and artifact manifest."
        )
    else:
        reason = "Review-only: a condition for merge eligibility did not hold"
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    return {
        "contract": attestation.CONTRACT,
        "execution_id": document_in["execution_id"],
        "created_at": now,
        "producer": {
            "repo": "theory-cloud/AppTheory",
            "workflow": ".github/workflows/ci.yml#attestation-attestor",
            "run_id": str(readback["run_id"]),
            "run_attempt": int(readback["run_attempt"]),
            "job_id": "attestation-attestor",
            "trust_class": "protected_attestation_workflow" if protected else "isolated_local",
        },
        "source": dict(source),
        "inputs": dict(document_in["inputs"]),
        "execution": dict(document_in["execution"]),
        "records": records,
        "attestation": {
            "issuer": "https://github.com/theory-cloud/AppTheory/actions",
            "subject": f"repo:theory-cloud/AppTheory:run:{readback['run_id']}:attempt:{readback['run_attempt']}",
            "bundle_uri": f"attestation://apptheory/{document_in['execution_id']}/attested.json",
            "verification": {
                "verified": protected,
                # The verifier is named by *content*: the file-set digest the
                # protected attestor measured on itself and the lane measured on
                # the protected checkout (AT1391-R0-F2). A commit name alone
                # would let a candidate substitute the code behind it.
                "verifier": (
                    "apptheory-attestation-attestor@protected:" + verifier_pin
                    if protected
                    else "apptheory-attestation-attestor@candidate-not-trusted:" + verifier_pin
                ),
                "verified_at": now,
                "verification_log_sha256": document_in["inputs"]["manifest_sha256"],
                "verifier_checkout_sha": str(readback["verifier_checkout_sha"]),
                "protected_ref": str(readback["protected_ref"]),
                "protected_ref_readback": {
                    "ref": str(readback["protected_ref"]),
                    "observed_head_sha": str(readback["protected_ref_head_sha"]),
                    "verifier_checkout_ancestor": bool(ancestor),
                },
                "run_readback": {
                    "head_sha": str(readback["head_sha"]),
                    "tree_sha": str(readback["tree_sha"]),
                    "run_attempt": int(readback["run_attempt"]),
                    "artifact_manifest_sha256": str(readback["artifact_manifest_sha256"]),
                },
            },
        },
        "acceptance": {
            "merge_eligible": eligible,
            "reason": reason[:256],
            "post_merge_recheck_required": True,
        },
        "proof": {
            "execution_observed": True,
            "source_bound": True,
            "does_not_prove": [
                "deployment",
                "customer_workload",
                "live_github_enforcement",
                "cloud_configuration",
                "red_team_result",
            ],
        },
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Attest an isolated run from a protected ref.")
    parser.add_argument("--bundle", required=True, help="execution bundle directory")
    parser.add_argument("--readback", required=True, help="run readback JSON from the run API")
    parser.add_argument(
        "--verifier-trust",
        required=True,
        choices=["protected", "candidate"],
        help="where the verifier code came from",
    )
    parser.add_argument("--out", required=True, help="directory for the attestation")
    parser.add_argument("--repo", default=None, help="checkout used for ancestry checks")
    parser.add_argument(
        "--policy",
        default=None,
        help=(
            "encoded trust policy to apply; defaults to this checkout's policy. A policy that "
            "adopts the non-default lane demand is a reviewed change, so tests point at a copy"
        ),
    )
    parser.add_argument(
        "--verifier-pin",
        default="",
        help=(
            "the verifier file-set digest the lane observed from the protected ref; the attester "
            "recomputes it over its own directory and refuses a mismatch"
        ),
    )
    args = parser.parse_args(argv)

    bundle_dir = Path(args.bundle).resolve()
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    repo = Path(args.repo).resolve() if args.repo else None
    try:
        policy = attestation.load_policy(Path(args.policy) if args.policy else None)
        schema = attestation.load_schema(policy=policy)
        bundle = json.loads((bundle_dir / "execution.json").read_text(encoding="utf-8"))
        document_in = json.loads((bundle_dir / "attestation.json").read_text(encoding="utf-8"))
        readback = load_readback(Path(args.readback))
        errors = readback_errors(readback, bundle, policy)
        isolation.require(not errors, "readback-mismatch", "; ".join(errors))
        # Self-measurement, not self-assertion: the digest is recomputed over the
        # files that decide this verdict and must equal the one the lane observed
        # from the protected ref.
        observed = attestation.verifier_file_set_digest(HERE)
        if args.verifier_trust == "protected":
            isolation.require(
                args.verifier_pin != "",
                "verifier-pin-missing",
                "the attester requires --verifier-pin so its verifier content is bound to the "
                "protected ref it was invoked from",
            )
            isolation.require(
                args.verifier_pin == observed,
                "verifier-pin-mismatch",
                f"the lane observed verifier file set {args.verifier_pin or 'none'} but this "
                f"attester's own files digest to {observed}",
            )
        document = build_document(
            bundle=bundle,
            document_in=document_in,
            readback=readback,
            verifier_trust=args.verifier_trust,
            verifier_pin=observed,
            repo=repo,
            policy=policy,
        )
        attestation.require_valid(document, policy, schema)
    except (isolation.IsolationError, attestation.ContractError) as exc:
        print(f"attester: FAIL ({exc})", file=sys.stderr)
        return 1
    (out_dir / "attestation.json").write_text(
        json.dumps(document, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    print("attester: " + json.dumps(attestation.summarize(document), sort_keys=True))
    eligible = document["acceptance"]["merge_eligible"]
    print(f"attester: {'PASS (merge-eligible)' if eligible else 'PASS (review-only)'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
