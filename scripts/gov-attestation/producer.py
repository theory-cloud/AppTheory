#!/usr/bin/env python3
"""Isolated-execution producer for the AppTheory reference evidence lane.

The producer runs a digest-bound command plan against the *committed* candidate
tree inside a fresh workspace with an allowlisted environment, then writes:

* `execution.json` — the artifact manifest (source, plan, toolchain digests,
  per-command argv/exit/log digests, and the probed isolation facts);
* one record per gate/profile under `records/`;
* the command logs under `logs/`;
* `attestation.json` — a `theorycloud_execution_attestation.v0.1` document in
  the `isolated_local` class, `merge_eligible: false`.

The produced attestation is deliberately *not* merge-eligible: an execution
producer cannot attest itself. It becomes a protected attestation only when a
separately trusted producer (`attester.py`) reads the run back from the
protected ref.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402
import isolation  # noqa: E402

CONTRACT = attestation.CONTRACT

# Where this lane's command captures live, declared rather than assumed. The
# bundle is a run-scoped directory under the runner's temp root: the logs exist
# while the job runs and are not published, so a `log_sha256` here is provenance
# for this execution and makes no post-run checkable claim (AT1391-R0-F3). The
# binding check below still proves the digest describes the bytes this bundle
# actually carries, so the claim is never separated from its content.
LOG_AUTHORITY = "run-ephemeral"


def git(repo: Path, *args: str) -> str:
    import subprocess

    result = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, check=False
    )
    if result.returncode != 0:
        raise isolation.IsolationError(
            "source-unbound",
            f"git {' '.join(args)} failed: {result.stderr.decode('utf-8', 'replace').strip()}",
        )
    return result.stdout.decode("utf-8").strip()


def record_status(exit_code: int) -> str:
    return "PASS" if exit_code == 0 else "FAIL"


def build_manifest(
    bundle: isolation.ExecutionBundle, canonical_plan_sha256: str = ""
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "execution_id": bundle.execution_id,
        "source": {
            "repo": "theory-cloud/AppTheory",
            "sha": bundle.source_sha,
            "tree": bundle.source_tree,
            "ref": bundle.ref,
            "event_name": bundle.event_name,
        },
        # The plan digest is the plan this run *executed*; the canonical digest is
        # the one the verifier checkout names. They are recorded side by side so a
        # substitution is visible in the manifest rather than inferred later
        # (AT1392-R0-F1).
        "plan": {
            "id": bundle.plan["id"],
            "sha256": bundle.plan_sha256,
            "canonical_sha256": canonical_plan_sha256,
            "canonical": bool(canonical_plan_sha256)
            and canonical_plan_sha256 == bundle.plan_sha256,
        },
        "toolchain": {"files": bundle.toolchain, "sha256": bundle.toolchain_sha256},
        "execution": {
            "started_at": bundle.started_at,
            "completed_at": bundle.completed_at,
            "runner": {
                "kind": bundle.runner_kind,
                "fresh_workspace": True,
                "credentials": "none",
                # Measured, not asserted: the collector refuses to produce a
                # bundle unless its probe reported no egress from the context the
                # plan executed in (see isolation.observe_egress).
                "network_egress": str(bundle.sentinels["networkEgress"]),
                "network_egress_enforcement": str(bundle.sentinels["networkEgressEnforcement"]),
                "network_egress_mechanism": str(bundle.sentinels["networkEgressMechanism"]),
                "network_egress_probe": bundle.sentinels["networkEgressProbe"],
                "network_egress_mechanisms_tried": bundle.sentinels["networkEgressMechanismsTried"],
                "host_socket_mounted": bool(bundle.sentinels.get("hostSocketMounted")),
                "host_home_mounted": bool(bundle.sentinels.get("hostHomeMounted")),
            },
            "isolation": bundle.sentinels,
        },
        "commands": [
            {
                "gate": command.gate,
                "profile": command.profile,
                "argv": list(command.argv),
                "argv_sha256": command.argv_sha256(),
                "exit_code": command.exit_code,
                "started_at": command.started_at,
                "completed_at": command.completed_at,
                "log_sha256": command.log_sha256,
                "log_bytes": command.log_bytes,
                "log_ref": f"logs/{command.gate}-{command.profile}.log",
                # This lane's capture lives for the duration of the run and is
                # not published, so the digest is provenance for the job that
                # produced it and not a claim anyone can check afterwards
                # (AT1391-R0-F3). Declared, never assumed.
                "log_authority": LOG_AUTHORITY,
            }
            for command in bundle.commands
        ],
    }


def manifest_digest(manifest: dict[str, Any]) -> str:
    return isolation.digest_bytes(isolation.canonical_json(manifest))


def verify_log_bindings(commands: list[Any], logs_dir: Path) -> str | None:
    """Refuse a record whose digest does not describe the log this bundle carries.

    Returns ``None`` when every recorded ``log_sha256`` recomputes from
    ``logs/<gate>-<profile>.log``, or the refusal reason. A missing log is not a
    retention detail here: the record names a digest, so the content behind it has
    to exist in the same artifact or the digest is a claim with nothing under it
    (AT1391-R0-F3). The authority every record declares -- ``run-ephemeral`` --
    says how long that content survives, not whether it existed.
    """
    for command in commands:
        target = logs_dir / f"{command.gate}-{command.profile}.log"
        if not target.is_file():
            return (
                f"log-binding-missing: {command.gate}/{command.profile} records "
                f"{command.log_sha256} but the bundle carries no "
                f"logs/{command.gate}-{command.profile}.log"
            )
        actual = isolation.digest_bytes(target.read_bytes())
        if actual != command.log_sha256:
            return (
                f"log-binding-mismatch: {command.gate}/{command.profile} records "
                f"{command.log_sha256} but logs/{command.gate}-{command.profile}.log "
                f"hashes to {actual}"
            )
    return None


def write_records(bundle: isolation.ExecutionBundle, out_dir: Path) -> list[dict[str, Any]]:
    records: list[dict[str, Any]] = []
    records_dir = out_dir / "records"
    records_dir.mkdir(parents=True, exist_ok=True)
    for command in bundle.commands:
        record = {
            "schemaVersion": 1,
            "gate": command.gate,
            "profile": command.profile,
            "status": record_status(command.exit_code),
            # The network mechanism this command actually executed under, so a
            # PASS is never separated from the isolation it was produced in.
            "networkEgressMechanism": command.egress_mechanism,
            "argv": list(command.argv),
            "argv_sha256": command.argv_sha256(),
            "exitCode": command.exit_code,
            "startedAt": command.started_at,
            "finishedAt": command.completed_at,
            "logDigest": command.log_sha256,
            "logAuthority": LOG_AUTHORITY,
            "source": {"sha": bundle.source_sha, "tree": bundle.source_tree},
            "executionId": bundle.execution_id,
        }
        encoded = isolation.canonical_json(record)
        digest = isolation.digest_bytes(encoded)
        record["recordDigest"] = digest
        path = records_dir / f"{command.gate}-{command.profile}.json"
        path.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        records.append(
            {
                "gate": command.gate,
                "profile": command.profile,
                "status": record["status"],
                "record_sha256": digest,
                "artifact_uri": f"evidence://apptheory/{bundle.execution_id}/"
                f"{command.gate}-{command.profile}.json",
            }
        )
    return records


def build_attestation(
    *,
    bundle: isolation.ExecutionBundle,
    records: list[dict[str, Any]],
    manifest_sha256: str,
    event_name: str,
    protected_ref: str,
    verifier_checkout_sha: str,
    run_id: str,
) -> dict[str, Any]:
    eligible = False  # an execution producer can never authorize its own merge
    return {
        "contract": CONTRACT,
        "execution_id": bundle.execution_id,
        "created_at": iso_now(),
        "producer": {
            "repo": "theory-cloud/AppTheory",
            "workflow": ".github/workflows/ci.yml#attestation-lane",
            "run_id": run_id,
            "run_attempt": 1,
            "job_id": "attestation-lane",
            "trust_class": "isolated_local",
        },
        "source": {
            "repo": "theory-cloud/AppTheory",
            "sha": bundle.source_sha,
            "tree": bundle.source_tree,
            "ref": bundle.ref,
            "event_name": event_name,
        },
        "inputs": {
            "manifest_sha256": manifest_sha256,
            "command_plan_sha256": bundle.plan_sha256,
            "toolchain_lock_sha256": bundle.toolchain_sha256,
        },
        "execution": {
            "started_at": bundle.started_at,
            "completed_at": bundle.completed_at,
            "runner": {
                "kind": bundle.runner_kind,
                "image_sha256": bundle.toolchain_sha256,
                "fresh_workspace": True,
                "credentials": "none",
                "network_egress": str(bundle.sentinels["networkEgress"]),
                "host_socket_mounted": bool(bundle.sentinels.get("hostSocketMounted")),
                "host_home_mounted": bool(bundle.sentinels.get("hostHomeMounted")),
            },
            "commands": [
                {
                    "gate": command.gate,
                    "profile": command.profile,
                    "argv_sha256": command.argv_sha256(),
                    "exit_code": command.exit_code,
                    "log_sha256": command.log_sha256,
                }
                for command in bundle.commands
            ],
        },
        "records": records,
        "attestation": {
            "issuer": "https://github.com/theory-cloud/AppTheory/actions",
            "subject": f"repo:theory-cloud/AppTheory:execution:{bundle.execution_id}",
            "bundle_uri": f"attestation://apptheory/{bundle.execution_id}/execution.json",
            "verification": {
                "verified": False,
                "verifier": "not-independently-attested",
                "verified_at": bundle.completed_at,
                "verification_log_sha256": manifest_sha256,
                "verifier_checkout_sha": verifier_checkout_sha,
                "protected_ref": protected_ref,
                "protected_ref_readback": {
                    "ref": protected_ref,
                    "observed_head_sha": verifier_checkout_sha,
                    "verifier_checkout_ancestor": True,
                },
                "run_readback": {
                    "head_sha": bundle.source_sha,
                    "tree_sha": bundle.source_tree,
                    "run_attempt": 1,
                    "artifact_manifest_sha256": manifest_sha256,
                },
            },
        },
        "acceptance": {
            "merge_eligible": eligible,
            "reason": (
                "Isolated execution producer: review-only until a separately trusted "
                "producer reads the run back from the protected ref."
            ),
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


def iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the isolated reference execution plan.")
    parser.add_argument("--plan", required=True, help="path to the digest-bound command plan")
    parser.add_argument("--out", required=True, help="directory for the execution bundle")
    parser.add_argument("--repo", default=None, help="repository checkout (defaults to cwd)")
    parser.add_argument(
        "--workspace-root",
        default=None,
        help="fresh-workspace root; defaults to a new system temporary directory",
    )
    parser.add_argument(
        "--ref",
        default=None,
        help="source ref this execution names (defaults to the checkout's HEAD ref)",
    )
    parser.add_argument(
        "--event",
        default=None,
        choices=["pull_request", "workflow_dispatch", "push", "local"],
        help="source event (defaults to pull_request when a PR ref is named)",
    )
    parser.add_argument("--protected-ref", default="refs/heads/staging")
    parser.add_argument(
        "--verifier-checkout",
        default=None,
        help="the protected-ref commit this producer was invoked from",
    )
    parser.add_argument("--run-id", default=None, help="positive integer run identity")
    parser.add_argument(
        "--runner-kind",
        default="isolated_local_container",
        choices=["isolated_local_container", "fresh_ci_container"],
        help=(
            "the execution environment this run actually had: a contained local "
            "runner, or the fresh credential-free CI runner the protected lane uses"
        ),
    )
    parser.add_argument(
        "--canonical-plan-root",
        default=None,
        help=(
            "the verifier checkout whose encoded canonical plan this run must execute; when "
            "given, a canonical plan that cannot be resolved refuses the run before anything "
            "executes, and the executed plan's relationship to it is recorded in the manifest"
        ),
    )
    parser.add_argument("--keep-workspace", action="store_true")
    args = parser.parse_args(argv)

    repo = Path(args.repo).resolve() if args.repo else Path(os.getcwd()).resolve()
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    host_home = Path(os.path.expanduser("~")).resolve()
    canonical_plan_sha256 = ""

    try:
        policy = attestation.load_policy()
        schema = attestation.load_schema(policy=policy)
        plan = isolation.load_plan(Path(args.plan))
        head_sha = git(repo, "rev-parse", "HEAD")
        tree_sha = git(repo, "rev-parse", "HEAD^{tree}")
        ref = args.ref or git(repo, "rev-parse", "--symbolic-full-name", "HEAD") or "HEAD"
        event_name = args.event or ("pull_request" if ref.startswith("refs/pull/") else "local")
        verifier_checkout = args.verifier_checkout or git(repo, "rev-parse", args.protected_ref)
        isolation.require(
            verifier_checkout != head_sha,
            "verifier-self",
            "the producer cannot name its own head as the verifier checkout; pass "
            "--verifier-checkout with the protected-ref commit it was invoked from",
        )
        if args.canonical_plan_root:
            # The canonical plan is the one *that checkout* encodes: its own policy
            # names it. Reading it from this producer's policy would name a plan
            # from a different checkout in exactly the run that crosses the two.
            canonical_root = Path(args.canonical_plan_root).resolve()
            canonical_policy = attestation.load_policy(
                canonical_root / "scripts/gov-attestation/attestation-policy.json"
            )
            plan_errors = attestation.canonical_plan_errors(canonical_policy, canonical_root)
            isolation.require(
                not plan_errors,
                "command-plan-unverifiable",
                "; ".join(plan_errors)
                or f"{canonical_root} does not carry the encoded canonical plan",
            )
            canonical_plan_sha256 = attestation.canonical_plan_digest(
                canonical_policy, canonical_root
            )
        run_id = args.run_id or str(int(time.time()))
        isolation.require(
            str(run_id).isdigit() and int(run_id) > 0,
            "run-id-invalid",
            "the run identity must be a positive integer string",
        )
        root = (
            Path(args.workspace_root).resolve()
            if args.workspace_root
            else Path(tempfile.mkdtemp(prefix="apptheory-attestation-"))
        )
        workspace, home, log_dir = isolation.prepare_workspace(
            root, host_home, repo=repo, head_sha=head_sha
        )
    except (isolation.IsolationError, attestation.ContractError) as exc:
        print(f"producer: FAIL ({exc})", file=sys.stderr)
        return 1

    started = isolation.utc_timestamp()
    bundle = isolation.ExecutionBundle(
        execution_id=f"exec_apptheory_{int(time.time())}_{head_sha[:12]}",
        plan=plan,
        plan_sha256=isolation.digest_bytes(Path(args.plan).read_bytes()),
        source_sha=head_sha,
        source_tree=tree_sha,
        ref=ref,
        event_name=event_name,
        runner_kind=args.runner_kind,
        started_at=started,
        completed_at=started,
        toolchain=[],
        toolchain_sha256="",
        workspace=workspace,
        home=home,
        log_dir=log_dir,
    )
    exit_code = 0
    try:
        bundle.toolchain, bundle.toolchain_sha256 = isolation.toolchain_digests(
            repo, [str(item) for item in plan["toolchainLock"]]
        )
        env = isolation.sanitized_env(home, workspace / ".tmp")
        # Measure the network property before anything executes, enforce it by
        # running the plan inside the measured mechanism, and read it back after
        # the last command. Every one of the three can refuse the run.
        egress = isolation.observe_egress(
            isolation.egress_probe_config(policy),
            allowed=policy.network_egress,
        )
        bundle.sentinels = isolation.probe_sentinels(workspace, home, host_home, env, egress)
        bundle.commands = isolation.execute_plan(
            repo=repo,
            plan={"id": plan["id"], "commands": [
                {
                    "gate": command["gate"],
                    "profile": command["profile"],
                    "argv": [
                        str(item).replace("{workspace}", str(workspace)) for item in command["argv"]
                    ],
                    "timeoutSeconds": command.get("timeoutSeconds", 1800),
                }
                for command in plan["commands"]
            ]},
            workspace=workspace,
            home=home,
            log_dir=log_dir,
            host_home=host_home,
            egress_command=egress.command,
            egress_preexec=egress.preexec,
        )
        enforced = isolation.verify_egress_still_enforced(
            egress, isolation.egress_probe_config(policy)
        )
        bundle.sentinels["networkEgressProbe"]["enforcedAfterRun"] = enforced
        bundle.completed_at = isolation.utc_timestamp()
        manifest = build_manifest(bundle, canonical_plan_sha256=canonical_plan_sha256)
        manifest_sha256 = manifest_digest(manifest)
        records = write_records(bundle, out_dir)
        document = build_attestation(
            bundle=bundle,
            records=records,
            manifest_sha256=manifest_sha256,
            event_name=event_name,
            protected_ref=args.protected_ref,
            verifier_checkout_sha=verifier_checkout,
            run_id=str(run_id),
        )
        attestation.require_valid(document, policy, schema)
    except (isolation.IsolationError, attestation.ContractError) as exc:
        print(f"producer: FAIL ({exc})", file=sys.stderr)
        if not args.keep_workspace:
            isolation.remove_workspace(workspace)
        return 1

    logs_dir = out_dir / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    for command in bundle.commands:
        target = logs_dir / f"{command.gate}-{command.profile}.log"
        if command.log_path.exists():
            target.write_bytes(command.log_path.read_bytes())
    # Bind every recorded digest to the content this bundle ships, so a claim is
    # never separated from its evidence.
    broken = verify_log_bindings(bundle.commands, logs_dir)
    if broken is not None:
        print(f"producer: FAIL ({broken})", file=sys.stderr)
        return 1
    manifest["artifact"] = {
        "manifest_sha256": manifest_sha256,
        "attestation": "attestation.json",
        "records": "records",
        "logs": "logs",
    }
    (out_dir / "execution.json").write_text(
        json.dumps(manifest, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    (out_dir / "manifest.json").write_text(
        json.dumps({"manifest_sha256": manifest_sha256, "artifact": manifest["artifact"]},
                   indent=2, sort_keys=True)
        + "\n",
        encoding="utf-8",
    )
    (out_dir / "attestation.json").write_text(
        json.dumps(document, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )
    if not args.keep_workspace:
        isolation.remove_workspace(workspace)
    failed = [command for command in bundle.commands if command.exit_code != 0]
    summary = {
        "execution_id": bundle.execution_id,
        "head": bundle.source_sha,
        "tree": bundle.source_tree,
        "manifest_sha256": manifest_sha256,
        "commands": [
            {"gate": c.gate, "profile": c.profile, "exit_code": c.exit_code} for c in bundle.commands
        ],
        "isolation": bundle.sentinels,
    }
    print("producer: " + json.dumps(summary, sort_keys=True))
    if failed:
        for command in failed:
            print(
                f"producer: FAIL ({command.gate}/{command.profile}) exit {command.exit_code}; "
                f"log {command.log_path}",
                file=sys.stderr,
            )
        exit_code = 1
    else:
        print("producer: PASS (all plan commands exited zero)")
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
