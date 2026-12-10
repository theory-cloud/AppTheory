#!/usr/bin/env python3
"""theorycloud_execution_attestation v0.1, implemented inside AppTheory.

This module is the AppTheory reference consumer of the Factory-owned contract
`contracts/gov-evidence/execution-attestation/v0.1`. It implements the JSON
Schema offline with the Python standard library, refuses unknown schema
keywords instead of silently ignoring them, and then applies the contract's
semantic invariants plus AppTheory's encoded trust policy.

Every entry point fails closed: a document that cannot be proved valid is
refused with a stable, named reason code, never accepted by default. Nothing
here reads the network, a home directory or ambient credentials; the caller
supplies evidence, and the only encoded configuration is
`attestation-policy.json`.

Proof limits: passing here proves the *document* is internally consistent and
bound to the values the caller read back. It does not prove that GitHub
enforcement, a Keeper trust policy, a deployment or a customer workload exists.
Those are separate read-only observations.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

CONTRACT = "theorycloud_execution_attestation.v0.1"
POLICY_PATH = Path(__file__).resolve().parent / "attestation-policy.json"
SCHEMA_PATH = Path(__file__).resolve().parent / "attestation.schema.json"

PROTECTED_REF_RE = re.compile(r"^refs/heads/(staging|premain|main)$")
# The verifier file set: everything that decides a verdict. Its digest is what
# binds an attestation to the verifier *content* and not only to a commit name
# (AT1391-R0-F2). The list is canonical and ordered; the lane computes it from
# the protected checkout, the attester computes it from its own directory, and
# they must agree before anything is issued.
VERIFIER_FILES = (
    "attestation-policy.json",
    "attestation.schema.json",
    "attestation.py",
    "attester.py",
    "consumer.py",
    "isolation.py",
    "producer.py",
    "readback.py",
    "run-lane.sh",
    "plan/attestation-reference.json",
)
# The canonical command plan: the one plan a merge-eligible verdict may describe.
# It lives inside the verifier file set (so its bytes are covered by the verifier
# pin) and it is named relative to the repository root, because the lane resolves
# it from the *verifier* checkout and never from the candidate's copy
# (AT1392-R0-F1). A candidate that executes any other plan may not be attested
# merge-eligible, however self-consistent its own tree looks.
CANONICAL_PLAN_RELATIVE = "plan/attestation-reference.json"
CANONICAL_PLAN_PATH = "scripts/gov-attestation/" + CANONICAL_PLAN_RELATIVE
PROTECTED_VERIFIER_RE = re.compile(
    r"^apptheory-attestation-lane@protected:sha256:[a-f0-9]{64}$"
)
CANDIDATE_VERIFIER_RE = re.compile(
    r"^apptheory-attestation-lane@candidate-not-trusted:sha256:[a-f0-9]{64}$"
)
PULL_HEAD_REF_RE = re.compile(r"^refs/pull/[0-9]+/head$")
SHA_RE = re.compile(r"^[a-f0-9]{40}$")
SHA256_RE = re.compile(r"^sha256:[a-f0-9]{64}$")
POSITIVE_INTEGER_RE = re.compile(r"^[0-9]{1,20}$")
RUN_ID_RE = re.compile(r"^[0-9]{1,20}$")
DATE_TIME_RE = re.compile(
    r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$"
)

# Credential-shaped content is refused outright: an attestation carries
# pointers and digests, never bearer material. The heuristics are deliberately
# broad and are not the primary control; exact digest binding and protected
# producer readback are.
CREDENTIAL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{10,}"),
    re.compile(r"eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    re.compile(r"(?:AKIA|ASIA)[0-9A-Z]{16}"),
    re.compile(
        r"(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}"
        r"|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{20,}"
        r"|pypi-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}"
        r"|sk-[A-Za-z0-9]{20,}|FwoG[A-Za-z0-9+/=]{20,})"
    ),
    re.compile(r"(?i)(?:aws_secret_access_key|aws_session_token|api_key)\s*="),
    re.compile(r"AIza[0-9A-Za-z_-]{20,}"),
    re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |)?PRIVATE KEY-----"),
)
CANARY_PREFIX = "SYNTHETICCANA6RY"
EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
ALLOWED_EMAIL = "factory@theorycloud.ai"

# The keywords this offline evaluator implements. A schema that grows a
# keyword this module does not evaluate must fail closed rather than skip it.
SUPPORTED_SCHEMA_KEYWORDS = {
    "$schema",
    "$id",
    "$defs",
    "$ref",
    "title",
    "const",
    "enum",
    "type",
    "properties",
    "required",
    "additionalProperties",
    "items",
    "minItems",
    "uniqueItems",
    "minLength",
    "maxLength",
    "pattern",
    "format",
    "minimum",
    "maximum",
}

POLICY_KEYS = {
    "policyVersion",
    "contract",
    "contractSchema",
    "protectedRefs",
    "protectedVerifierWorkflow",
    "producerWorkflow",
    "candidateEvent",
    "maxAttestationAgeSeconds",
    "maxClockSkewSeconds",
    "isolation",
    "bootstrap",
    "lane",
    "proofLimits",
}
# An encoded key that may be absent. Its absence is not a licence: with no pin the
# canonical plan is still the file at CANONICAL_PLAN_PATH, resolved from the
# verifier checkout and compared by content, so an older protected policy keeps
# the binding it never had to declare (AT1392-R0-F1). Its presence must agree with
# the bytes on disk, so a pin that drifts from the file is refused rather than
# believed.
POLICY_OPTIONAL_KEYS = {"canonicalPlan"}
ISOLATION_KEYS = {
    "protectedRunnerKind",
    "localRunnerKind",
    "credentialModes",
    "mergeEligibleCredentialMode",
    "networkEgress",
    "hostHomeMounted",
    "hostSocketMounted",
    "freshWorkspace",
    # The egress probe is encoded configuration: the targets it connects to and
    # the mechanisms it may try. A probe target is an IP literal so the result
    # never depends on resolver state, and an unlisted mechanism is not tried.
    "networkProbe",
    "egressMechanisms",
}
NETWORK_PROBE_KEYS = {"targets", "timeoutMs"}
PROBE_TARGET_KEYS = {"host", "port"}
EGRESS_MECHANISM_KEYS = {"name", "argv", "preexec"}
EGRESS_PREEXEC_KINDS = {"seccomp-network-deny"}
IPV4_RE = re.compile(r"^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$")
BOOTSTRAP_KEYS = {"allowPendingProtectedPolicyForRefs", "requiresMissingPath", "maximumAgeSeconds"}
LANE_KEYS = {"protectedDemand", "candidateDemand"}
LANE_DEMANDS = {"review-only": "review-only", "merge-eligible": "merge-eligible"}


class ContractError(Exception):
    """A refused attestation, carrying a stable reason code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True)
class TrustPolicy:
    version: int
    contract: str
    schema_path: str
    schema_sha256: str
    protected_refs: tuple[str, ...]
    protected_verifier_workflow: str
    producer_workflow: str
    candidate_event: str
    candidate_ref_pattern: str
    max_attestation_age_seconds: int
    max_clock_skew_seconds: int
    protected_runner_kind: str
    local_runner_kind: str
    credential_modes: tuple[str, ...]
    merge_eligible_credential_mode: str
    network_egress: tuple[str, ...]
    network_probe: dict[str, Any]
    egress_mechanisms: tuple[dict[str, Any], ...]
    host_home_mounted: bool
    host_socket_mounted: bool
    fresh_workspace: bool
    bootstrap_refs: tuple[str, ...]
    bootstrap_requires_missing_path: str
    bootstrap_maximum_age_seconds: int
    protected_lane_demand: str
    candidate_lane_demand: str
    proof_limits: tuple[str, ...]
    canonical_plan_path: str
    canonical_plan_sha256: str


def verifier_file_set_digest(root: Path) -> str:
    """The digest of the verifier file set rooted at `root`, or a refusal.

    A missing file is a refusal, not a zero: a verifier that cannot account for
    every file that decides its verdict has no digest to pin.
    """
    import hashlib

    root = Path(root)
    entries: list[tuple[str, str]] = []
    for relative in VERIFIER_FILES:
        path = root / relative
        if not path.is_file():
            raise ContractError(
                "verifier-incomplete", f"the verifier file set is missing {relative} under {root}"
            )
        entries.append((relative, "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()))
    return "sha256:" + hashlib.sha256(
        "\n".join(f"{name}\x00{digest}" for name, digest in entries).encode("utf-8")
    ).hexdigest()


def canonical_plan_errors(policy: TrustPolicy, root: Path) -> list[str]:
    """Resolve the plan the encoded policy names under the *verifier* checkout.

    Three refusals, all fail-closed and all about the verifier's own ability to say
    what the canonical plan is:

    * `command-plan-outside-verifier` — the named plan is not one of the files whose
      bytes the verifier pin covers, so nothing bindable was named;
    * `command-plan-unverifiable` — the file does not exist (or is not a regular
      file) where the verifier checkout carries it;
    * `command-plan-policy-mismatch` — the encoded digest and the file disagree, so
      the policy and the tree name two different plans and neither is canonical.

    An absent pin is not an error: the binding is the *bytes*, and the file is
    resolved from this root either way. A present pin has to agree with them.
    """
    import hashlib

    root = Path(root)
    named = str(policy.canonical_plan_path or CANONICAL_PLAN_PATH)
    errors: list[str] = []
    relative = None
    if named.startswith(CANONICAL_PLAN_PATH[:-len(CANONICAL_PLAN_RELATIVE)]):
        relative = named[len(CANONICAL_PLAN_PATH) - len(CANONICAL_PLAN_RELATIVE):]
    if relative not in VERIFIER_FILES:
        return [
            f"command-plan-outside-verifier: the encoded canonical plan {named!r} is not in "
            "the verifier file set, so the verifier pin does not cover it"
        ]
    path = root / named
    if not path.is_file():
        return [
            f"command-plan-unverifiable: {named} does not exist under {root}, so this "
            "verifier cannot say what the canonical plan is"
        ]
    digest = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    if policy.canonical_plan_sha256 and digest != policy.canonical_plan_sha256:
        errors.append(
            f"command-plan-policy-mismatch: {named} under {root} hashes to {digest}, the "
            f"encoded policy pins {policy.canonical_plan_sha256}"
        )
    return errors


def canonical_plan_digest(policy: TrustPolicy, root: Path) -> str:
    """The digest of the canonical plan the policy names, or a refusal."""
    errors = canonical_plan_errors(policy, root)
    if errors:
        code, _, message = errors[0].partition(": ")
        raise ContractError(code, message)
    named = str(policy.canonical_plan_path or CANONICAL_PLAN_PATH)
    import hashlib

    return "sha256:" + hashlib.sha256((Path(root) / named).read_bytes()).hexdigest()


def plan_binding_errors(policy: TrustPolicy, root: Path, executed_sha256: str) -> list[str]:
    """Is the plan this run *executed* the canonical plan the verifier names?

    A substituted plan is not a tolerance to record; it is the difference between
    "the protected plan ran against this source" and "something ran". The executed
    digest is compared with the bytes on disk at the verifier checkout, so a
    candidate's declaration of which plan is canonical is never the input: the
    file is (AT1392-R0-F1).
    """
    errors = canonical_plan_errors(policy, root)
    if errors:
        return errors
    canonical = canonical_plan_digest(policy, root)
    if str(executed_sha256) != canonical:
        errors.append(
            f"command-plan-not-canonical: this run executed {executed_sha256}, the canonical "
            f"plan {policy.canonical_plan_path or CANONICAL_PLAN_PATH} at {root} is {canonical}"
        )
    return errors


def verifier_divergence(policy: TrustPolicy, verifier_root: Path, content_root: Path | None) -> str:
    """The reason a candidate's verifier file set is not the protected one, or "".

    A merge-eligible verdict says the *protected* verifier decided this run. That
    claim is only complete if the verifier the candidate would install is the
    verifier that ran, so a candidate that changes any file in the deciding set is
    review-only for itself — the same asymmetry invariant 6 applies to policy
    (AT1392-R0-F1). Comparison is by digest over the whole set, so it is measured
    rather than declared; an unreadable or incomplete candidate set is divergent.
    """
    if content_root is None:
        return "verifier-unobservable: no candidate checkout was supplied to compare"
    try:
        content_pin = verifier_file_set_digest(Path(content_root) / "scripts/gov-attestation")
    except ContractError as exc:
        return (
            "verifier-incomplete: the candidate's verifier file set cannot be measured "
            f"({exc.message})"
        )
    except OSError as exc:
        return f"verifier-unreadable: the candidate's verifier file set cannot be read ({exc})"
    protected_pin = verifier_file_set_digest(Path(verifier_root) / "scripts/gov-attestation")
    if content_pin != protected_pin:
        return (
            "verifier-divergent: this candidate changes the deciding verifier file set "
            f"({content_pin} != {protected_pin}); review-only until that verifier is "
            "independently reviewed and merged"
        )
    return ""


def run_classification(
    policy: TrustPolicy,
    *,
    verifier_trust: str,
    verifier_root: Path,
    content_root: Path | None,
    executed_plan_sha256: str,
) -> tuple[str, list[str]]:
    """The class a run may answer — `merge-eligible` or `review-only` — and why.

    One implementation for the lane and the protected producer, so the demand the
    consumer is asked for and the verdict the attester issues cannot disagree. A
    verifier that cannot state its canonical plan refuses here rather than
    classifying: without it there is no binding to decide with.
    """
    if verifier_trust != "protected":
        return "review-only", ["the verifier was the candidate's own code"]
    if policy.protected_lane_demand != "merge-eligible":
        return "review-only", ["the encoded policy does not adopt a merge-eligible demand"]
    # The canonical plan has to be resolvable *before* anything is classified: a
    # verifier that cannot say which plan is canonical has no binding to decide
    # with, and refusing here is the difference between "unverifiable" and
    # "vacuously review-only".
    canonical_plan_digest(policy, verifier_root)
    notices: list[str] = []
    klass = "merge-eligible"
    plan_errors = plan_binding_errors(policy, verifier_root, executed_plan_sha256)
    if plan_errors:
        klass = "review-only"
        notices.extend(plan_errors)
    divergence = verifier_divergence(policy, verifier_root, content_root)
    if divergence:
        klass = "review-only"
        notices.append(divergence)
    return klass, notices


# A workflow identity is `<workflow path>#<job id>`: the file the platform runs
# and the job key inside it. Both halves are resolved against the real workflow
# file, because an identity that is only internally consistent is still a name
# for something that does not exist (THE-3780 R3-1b).
WORKFLOW_IDENTITY_RE = re.compile(
    r"^(?P<path>\.github/workflows/[A-Za-z0-9_.-]+\.ya?ml)#(?P<job>[A-Za-z0-9][A-Za-z0-9_-]*)$"
)
JOB_KEY_RE = re.compile(r"^  (?P<job>[A-Za-z0-9][A-Za-z0-9_-]*):\s*$")
# Where this module's repository root is: the directory two levels above
# scripts/gov-attestation. A caller that validates a document about another
# checkout passes its own root instead of relying on this one.
DEFAULT_WORKFLOW_ROOT = Path(__file__).resolve().parent.parent.parent


def parse_workflow_identity(identity: str) -> tuple[str, str]:
    """Split an encoded `<workflow path>#<job id>` identity, or refuse it."""
    match = WORKFLOW_IDENTITY_RE.fullmatch(str(identity))
    if match is None:
        raise ContractError(
            "workflow-identity-invalid",
            f"{identity!r} is not <path under .github/workflows>#<job id>",
        )
    return match.group("path"), match.group("job")


def workflow_job_ids(workflow_text: str) -> tuple[str, ...]:
    """The job keys a workflow file actually declares under its `jobs:` block."""
    jobs: list[str] = []
    in_jobs = False
    for line in workflow_text.splitlines():
        if not in_jobs:
            if line.startswith("jobs:"):
                in_jobs = True
            continue
        if line.strip() and not line.startswith(" "):
            break
        match = JOB_KEY_RE.match(line)
        if match is not None:
            jobs.append(match.group("job"))
    return tuple(jobs)


def workflow_job_block(workflow_text: str, job: str) -> str:
    """The text of one job's block, so a caller can inspect what the job runs."""
    lines = workflow_text.splitlines()
    try:
        start = next(
            index
            for index, line in enumerate(lines)
            if (match := JOB_KEY_RE.match(line)) is not None and match.group("job") == job
        )
    except StopIteration:
        return ""
    block = [lines[start]]
    for line in lines[start + 1 :]:
        if line.strip() and not line.startswith("    "):
            break
        block.append(line)
    return "\n".join(block)


def workflow_identity_errors(policy: TrustPolicy, root: Path) -> list[str]:
    """Resolve every workflow identity the policy names against the real file.

    Fail closed on all three states: an unparseable identity, a workflow file
    that does not exist at `root`, and a job the file does not declare. A policy
    that names a job nothing runs is a claim about a pipeline that does not
    exist, and every document it authorises inherits that claim.
    """
    errors: list[str] = []
    root = Path(root)
    for label, identity in (
        ("producerWorkflow", policy.producer_workflow),
        ("protectedVerifierWorkflow", policy.protected_verifier_workflow),
    ):
        try:
            relative, job = parse_workflow_identity(identity)
        except ContractError as exc:
            errors.append(f"{label}: {exc.code}: {exc.message}")
            continue
        workflow = root / relative
        try:
            text = workflow.read_text(encoding="utf-8")
        except FileNotFoundError:
            errors.append(
                f"{label}: workflow-identity-missing: {relative} does not exist under {root}"
            )
            continue
        except OSError as exc:
            errors.append(f"{label}: workflow-identity-unreadable: {relative}: {exc}")
            continue
        jobs = workflow_job_ids(text)
        if job not in jobs:
            errors.append(
                f"{label}: workflow-identity-unresolvable: {relative} declares no job {job!r} "
                f"(declared: {', '.join(jobs) or 'none'})"
            )
    return errors


def _require_keys(
    obj: Any, keys: Iterable[str], label: str, optional: Iterable[str] = ()
) -> None:
    if not isinstance(obj, dict):
        raise ContractError("policy-invalid", f"{label} must be an object")
    unknown = set(obj) - set(keys) - set(optional)
    if unknown:
        raise ContractError(
            "policy-unknown-key", f"{label} carries undeclared keys {sorted(unknown)}"
        )
    missing = set(keys) - set(obj)
    if missing:
        raise ContractError("policy-missing-key", f"{label} is missing {sorted(missing)}")


def _string_tuple(value: Any, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or not value or not all(isinstance(item, str) for item in value):
        raise ContractError("policy-invalid", f"{label} must be a nonempty string array")
    return tuple(value)


def load_policy(path: Path | None = None) -> TrustPolicy:
    """Load and validate the encoded trust policy. Unknown keys fail closed."""
    policy_path = Path(path) if path is not None else POLICY_PATH
    try:
        raw = json.loads(policy_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ContractError("policy-missing", f"no trust policy at {policy_path}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError("policy-invalid", f"{policy_path}: {exc}") from exc
    _require_keys(raw, POLICY_KEYS, "trust policy", optional=POLICY_OPTIONAL_KEYS)
    if raw["policyVersion"] != 1:
        raise ContractError("policy-invalid", "policyVersion must be 1")
    if raw["contract"] != CONTRACT:
        raise ContractError("policy-invalid", f"contract must be {CONTRACT}")
    schema = raw["contractSchema"]
    _require_keys(schema, {"path", "sha256"}, "contractSchema")
    if not SHA256_RE.fullmatch(str(schema["sha256"])):
        raise ContractError("policy-invalid", "contractSchema.sha256 must be a sha256 digest")
    refs = _string_tuple(raw["protectedRefs"], "protectedRefs")
    for ref in refs:
        if not PROTECTED_REF_RE.fullmatch(ref):
            raise ContractError("policy-invalid", f"protectedRefs carries non-protected {ref!r}")
    candidate = raw["candidateEvent"]
    _require_keys(candidate, {"event", "refPattern"}, "candidateEvent")
    isolation = raw["isolation"]
    _require_keys(isolation, ISOLATION_KEYS, "isolation")
    bootstrap = raw["bootstrap"]
    _require_keys(bootstrap, BOOTSTRAP_KEYS, "bootstrap")
    lane = raw["lane"]
    _require_keys(lane, LANE_KEYS, "lane")
    # A candidate-driven lane can never demand a merge-eligible verdict: that
    # demand only an independently trusted verifier may answer (contract
    # invariant 6). The protected demand is the adoption switch and is reviewed
    # with the policy, not inferred from where the lane happens to run.
    if lane["candidateDemand"] != "review-only":
        raise ContractError(
            "policy-invalid",
            "lane.candidateDemand must be review-only: a candidate-driven lane cannot demand a "
            "merge-eligible verdict",
        )
    if lane["protectedDemand"] not in LANE_DEMANDS:
        raise ContractError("policy-invalid", "lane.protectedDemand must name a known demand")
    if lane["candidateDemand"] not in LANE_DEMANDS:
        raise ContractError("policy-invalid", "lane.candidateDemand must name a known demand")
    for key in ("maxAttestationAgeSeconds", "maxClockSkewSeconds"):
        value = raw[key]
        if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
            raise ContractError("policy-invalid", f"{key} must be a positive integer")
    for key in ("hostHomeMounted", "hostSocketMounted", "freshWorkspace"):
        if isolation[key] is not False and isolation[key] is not True:
            raise ContractError("policy-invalid", f"isolation.{key} must be a boolean")
    if isolation["hostHomeMounted"] is not False or isolation["hostSocketMounted"] is not False:
        raise ContractError(
            "policy-invalid", "isolation must forbid host-home and host-socket mounts"
        )
    if isolation["freshWorkspace"] is not True:
        raise ContractError("policy-invalid", "isolation.freshWorkspace must be true")
    probe = isolation["networkProbe"]
    _require_keys(probe, NETWORK_PROBE_KEYS, "isolation.networkProbe")
    targets = probe["targets"]
    if not isinstance(targets, list) or not targets:
        raise ContractError("policy-invalid", "isolation.networkProbe.targets must be a nonempty array")
    for target in targets:
        _require_keys(target, PROBE_TARGET_KEYS, "isolation.networkProbe.targets[]")
        if not IPV4_RE.fullmatch(str(target["host"])):
            raise ContractError(
                "policy-invalid",
                "isolation.networkProbe.targets[].host must be an IPv4 literal so the probe "
                "result cannot depend on resolver state",
            )
        port = target["port"]
        if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
            raise ContractError("policy-invalid", "isolation.networkProbe.targets[].port must be 1-65535")
    timeout_ms = probe["timeoutMs"]
    if not isinstance(timeout_ms, int) or isinstance(timeout_ms, bool) or not 100 <= timeout_ms <= 10000:
        raise ContractError("policy-invalid", "isolation.networkProbe.timeoutMs must be 100-10000")
    mechanisms = isolation["egressMechanisms"]
    if not isinstance(mechanisms, list) or not mechanisms:
        raise ContractError("policy-invalid", "isolation.egressMechanisms must be a nonempty array")
    seen_mechanisms: set[str] = set()
    for mechanism in mechanisms:
        # A mechanism entry has one required key and exactly one kind, so the
        # all-keys form of _require_keys does not fit: unknown keys are still
        # refused, and a missing name is refused too.
        unknown_mechanism = set(mechanism) - EGRESS_MECHANISM_KEYS
        if unknown_mechanism:
            raise ContractError(
                "policy-unknown-key",
                f"isolation.egressMechanisms[] carries undeclared keys {sorted(unknown_mechanism)}",
            )
        if "name" not in mechanism:
            raise ContractError("policy-missing-key", "isolation.egressMechanisms[] is missing ['name']")
        name = str(mechanism["name"])
        if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", name):
            raise ContractError("policy-invalid", "isolation.egressMechanisms[].name must be a lowercase identifier")
        if name in seen_mechanisms:
            raise ContractError("policy-invalid", f"isolation.egressMechanisms names {name} twice")
        seen_mechanisms.add(name)
        # Exactly one mechanism kind: an external program (argv) or a filter this
        # collector installs in the child before exec (preexec). Two kinds on one
        # entry would leave the qualified context ambiguous.
        kinds = [key for key in ("argv", "preexec") if key in mechanism]
        if len(kinds) != 1:
            raise ContractError(
                "policy-invalid",
                "isolation.egressMechanisms[] must declare exactly one of argv or preexec",
            )
        if "preexec" in mechanism and mechanism["preexec"] not in EGRESS_PREEXEC_KINDS:
            raise ContractError(
                "policy-invalid",
                f"isolation.egressMechanisms[].preexec {mechanism['preexec']!r} is not an encoded kind",
            )
        if "argv" in mechanism:
            argv = mechanism["argv"]
            if (
                not isinstance(argv, list)
                or not argv
                or not all(isinstance(item, str) and item for item in argv)
            ):
                raise ContractError(
                    "policy-invalid",
                    "isolation.egressMechanisms[].argv must be a nonempty string array",
                )
    # The canonical plan may be declared or left to the encoded default; either
    # way the path is validated here and the *bytes* are compared where the plan is
    # resolved. A declared pin that cannot be a digest is a policy error, not a
    # plan that silently stops being bound (AT1392-R0-F1).
    canonical_plan = raw.get("canonicalPlan")
    canonical_plan_path = CANONICAL_PLAN_PATH
    canonical_plan_sha = ""
    if canonical_plan is not None:
        _require_keys(canonical_plan, {"path", "sha256"}, "canonicalPlan")
        canonical_plan_path = str(canonical_plan["path"])
        canonical_plan_sha = str(canonical_plan["sha256"])
        if (
            not canonical_plan_path
            or canonical_plan_path.startswith("/")
            or "\\" in canonical_plan_path
            or ".." in canonical_plan_path.split("/")
            or not canonical_plan_path.endswith(".json")
        ):
            raise ContractError(
                "policy-invalid",
                "canonicalPlan.path must be a repository-relative .json path with no "
                "traversal, so it names a file inside the verifier checkout",
            )
        if not SHA256_RE.fullmatch(canonical_plan_sha):
            raise ContractError("policy-invalid", "canonicalPlan.sha256 must be a sha256 digest")
    return TrustPolicy(
        version=1,
        contract=raw["contract"],
        schema_path=str(schema["path"]),
        schema_sha256=str(schema["sha256"]),
        protected_refs=refs,
        protected_verifier_workflow=str(raw["protectedVerifierWorkflow"]),
        producer_workflow=str(raw["producerWorkflow"]),
        candidate_event=str(candidate["event"]),
        candidate_ref_pattern=str(candidate["refPattern"]),
        max_attestation_age_seconds=int(raw["maxAttestationAgeSeconds"]),
        max_clock_skew_seconds=int(raw["maxClockSkewSeconds"]),
        protected_runner_kind=str(isolation["protectedRunnerKind"]),
        local_runner_kind=str(isolation["localRunnerKind"]),
        credential_modes=_string_tuple(isolation["credentialModes"], "isolation.credentialModes"),
        merge_eligible_credential_mode=str(isolation["mergeEligibleCredentialMode"]),
        network_egress=_string_tuple(isolation["networkEgress"], "isolation.networkEgress"),
        network_probe={
            "targets": [{"host": str(item["host"]), "port": int(item["port"])} for item in targets],
            "timeoutMs": int(timeout_ms),
        },
        egress_mechanisms=tuple(
            (
                {"name": str(item["name"]), "preexec": str(item["preexec"])}
                if "preexec" in item
                else {"name": str(item["name"]), "argv": [str(arg) for arg in item["argv"]]}
            )
            for item in mechanisms
        ),
        host_home_mounted=bool(isolation["hostHomeMounted"]),
        host_socket_mounted=bool(isolation["hostSocketMounted"]),
        fresh_workspace=bool(isolation["freshWorkspace"]),
        bootstrap_refs=_string_tuple(
            bootstrap["allowPendingProtectedPolicyForRefs"],
            "bootstrap.allowPendingProtectedPolicyForRefs",
        ),
        bootstrap_requires_missing_path=str(bootstrap["requiresMissingPath"]),
        bootstrap_maximum_age_seconds=int(bootstrap["maximumAgeSeconds"]),
        protected_lane_demand=str(lane["protectedDemand"]),
        candidate_lane_demand=str(lane["candidateDemand"]),
        proof_limits=_string_tuple(raw["proofLimits"], "proofLimits"),
        canonical_plan_path=canonical_plan_path,
        canonical_plan_sha256=canonical_plan_sha,
    )


# --- Offline JSON Schema evaluation -----------------------------------------


def load_schema(path: Path | None = None, policy: TrustPolicy | None = None) -> dict[str, Any]:
    schema_path = Path(path) if path is not None else SCHEMA_PATH
    try:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ContractError("schema-missing", f"no contract schema at {schema_path}") from exc
    except json.JSONDecodeError as exc:
        raise ContractError("schema-invalid", f"{schema_path}: {exc}") from exc
    if not isinstance(schema, dict):
        raise ContractError("schema-invalid", "contract schema must be an object")
    if policy is not None:
        import hashlib

        digest = "sha256:" + hashlib.sha256(schema_path.read_bytes()).hexdigest()
        if digest != policy.schema_sha256:
            raise ContractError(
                "schema-digest-mismatch",
                f"{schema_path.name} is {digest}, policy pins {policy.schema_sha256}",
            )
    return schema


def _date_time(value: Any) -> datetime | None:
    if not isinstance(value, str) or not DATE_TIME_RE.fullmatch(value):
        return None
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


_TYPE_CHECKS = {
    "object": lambda item: isinstance(item, dict),
    "array": lambda item: isinstance(item, list),
    "string": lambda item: isinstance(item, str),
    "boolean": lambda item: isinstance(item, bool),
    "integer": lambda item: isinstance(item, int) and not isinstance(item, bool),
}


def schema_errors(value: Any, schema: dict[str, Any], path: str = "$",
                  root: dict[str, Any] | None = None) -> list[str]:
    """Evaluate the contract schema offline; unknown keywords fail closed."""
    root = schema if root is None else root
    errors: list[str] = []
    for keyword in sorted(set(schema) - SUPPORTED_SCHEMA_KEYWORDS):
        errors.append(f"{path}: unsupported JSON Schema keyword {keyword}")
    if "$ref" in schema:
        ref = schema["$ref"]
        if not isinstance(ref, str) or not ref.startswith("#/"):
            return errors + [f"{path}: unsupported $ref {ref!r}"]
        target: Any = root
        for part in ref[2:].split("/"):
            target = target[part.replace("~1", "/").replace("~0", "~")]
        return errors + schema_errors(value, target, path, root)
    if "const" in schema and value != schema["const"]:
        errors.append(f"{path}: must be {schema['const']!r}")
    if "enum" in schema and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {schema['enum']}")
    expected = schema.get("type")
    if expected and not _TYPE_CHECKS[expected](value):
        errors.append(f"{path}: must be {expected}")
        return errors
    if isinstance(value, dict):
        properties = schema.get("properties", {})
        for field in schema.get("required", []):
            if field not in value:
                errors.append(f"{path}: missing required field {field}")
        if schema.get("additionalProperties") is False:
            for field in sorted(set(value) - set(properties)):
                errors.append(f"{path}: unexpected field {field}")
        for field, child in value.items():
            if field in properties:
                errors.extend(schema_errors(child, properties[field], f"{path}.{field}", root))
    elif isinstance(value, list):
        if len(value) < schema.get("minItems", 0):
            errors.append(f"{path}: too few items")
        if schema.get("uniqueItems"):
            encoded = [json.dumps(item, sort_keys=True) for item in value]
            if len(encoded) != len(set(encoded)):
                errors.append(f"{path}: items must be unique")
        if "items" in schema:
            for index, child in enumerate(value):
                errors.extend(schema_errors(child, schema["items"], f"{path}[{index}]", root))
    elif isinstance(value, str):
        if len(value) < schema.get("minLength", 0):
            errors.append(f"{path}: shorter than minLength")
        if len(value) > schema.get("maxLength", 2**63 - 1):
            errors.append(f"{path}: longer than maxLength")
        if "pattern" in schema and not re.search(schema["pattern"], value):
            errors.append(f"{path}: does not match required pattern")
        if schema.get("format") == "date-time" and _date_time(value) is None:
            errors.append(f"{path}: must be a valid RFC3339 date-time")
    elif isinstance(value, int) and not isinstance(value, bool):
        if value < schema.get("minimum", -(2**63)):
            errors.append(f"{path}: below minimum")
        if value > schema.get("maximum", 2**63 - 1):
            errors.append(f"{path}: above maximum")
    return errors


# --- Semantic invariants ---------------------------------------------------


def _walk(value: Any, path: str = "$") -> Iterable[tuple[str, Any]]:
    yield path, value
    if isinstance(value, dict):
        for key, child in value.items():
            yield from _walk(child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _walk(child, f"{path}[{index}]")


def credential_shaped_errors(doc: Any) -> list[str]:
    """Refuse credential-shaped content and personal emails anywhere."""
    errors: list[str] = []
    for path, value in _walk(doc):
        if not isinstance(value, str):
            continue
        if CANARY_PREFIX in value:
            errors.append(f"{path}: synthetic canary content is forbidden in an attestation")
            continue
        for pattern in CREDENTIAL_PATTERNS:
            if pattern.search(value):
                errors.append(f"{path}: credential-shaped content is forbidden")
                break
        for email in EMAIL_RE.findall(value):
            if email != ALLOWED_EMAIL:
                errors.append(f"{path}: personal email is forbidden")
    return errors


def remaining_gate_profile_pairs(commands: list[Any], records: list[Any]) -> list[str]:
    """Every executed command has exactly one record for the same gate/profile."""
    command_pairs = [(item.get("gate"), item.get("profile")) for item in commands if isinstance(item, dict)]
    record_pairs = [(item.get("gate"), item.get("profile")) for item in records if isinstance(item, dict)]
    if len(command_pairs) != len(set(command_pairs)):
        return ["$.execution.commands: duplicate gate/profile command"]
    if len(record_pairs) != len(set(record_pairs)):
        return ["$.records: duplicate gate/profile record"]
    if set(command_pairs) != set(record_pairs):
        return ["$.records: gate/profile set must exactly match executed commands"]
    return []


def semantic_errors(doc: dict[str, Any], policy: TrustPolicy) -> list[str]:
    """Apply the contract semantics plus AppTheory's encoded trust policy."""
    errors: list[str] = []
    producer = doc["producer"]
    source = doc["source"]
    inputs = doc["inputs"]
    execution = doc["execution"]
    runner = execution["runner"]
    commands = execution["commands"]
    records = doc["records"]
    attestation = doc["attestation"]
    verification = attestation["verification"]
    readback = verification["run_readback"]
    acceptance = doc["acceptance"]
    proof = doc["proof"]

    # Contract invariant 3: one command and one record per gate/profile with a
    # real exit code, and PASS requires a zero exit.
    errors.extend(remaining_gate_profile_pairs(commands, records))
    statuses = {(item.get("gate"), item.get("profile")): item.get("status") for item in records}
    for index, command in enumerate(commands):
        pair = (command.get("gate"), command.get("profile"))
        status = statuses.get(pair)
        if command.get("exit_code") == 0 and status != "PASS":
            errors.append(f"$.execution.commands[{index}]: zero exit requires PASS")
        if command.get("exit_code") != 0 and status == "PASS":
            errors.append(f"$.execution.commands[{index}]: nonzero exit cannot be PASS")

    # Contract invariant 2: fresh, isolated execution without ambient authority.
    if runner.get("fresh_workspace") is not True:
        errors.append("$.execution.runner.fresh_workspace: must be true")
    if runner.get("host_socket_mounted") is not False:
        errors.append("$.execution.runner.host_socket_mounted: must be false")
    if runner.get("host_home_mounted") is not False:
        errors.append("$.execution.runner.host_home_mounted: must be false")
    if runner.get("credentials") not in policy.credential_modes:
        errors.append("$.execution.runner.credentials: credential mode is not encoded in policy")
    if runner.get("credentials") == "bounded_lease" and not str(runner.get("lease_ref", "")).startswith("lease://"):
        errors.append("$.execution.runner.lease_ref: required for bounded_lease")
    if runner.get("credentials") == "none" and "lease_ref" in runner:
        errors.append(
            "$.execution.runner.lease_ref: inert lease references are forbidden when credentials are none"
        )
    if runner.get("network_egress") not in policy.network_egress:
        errors.append("$.execution.runner.network_egress: must be none or restricted")
    if runner.get("kind") not in {policy.protected_runner_kind, policy.local_runner_kind}:
        errors.append("$.execution.runner.kind: unknown runner kind")

    # Contract invariant 4: the readback must name the exact source and inputs.
    if readback.get("head_sha") != source["sha"]:
        errors.append("$.attestation.verification.run_readback.head_sha: does not match source.sha")
    if readback.get("tree_sha") != source["tree"]:
        errors.append("$.attestation.verification.run_readback.tree_sha: does not match source.tree")
    if readback.get("run_attempt") != producer["run_attempt"]:
        errors.append(
            "$.attestation.verification.run_readback.run_attempt: does not match producer run_attempt"
        )
    if readback.get("artifact_manifest_sha256") != inputs["manifest_sha256"]:
        errors.append(
            "$.attestation.verification.run_readback.artifact_manifest_sha256: "
            "does not match input manifest"
        )
    if producer["workflow"] not in {policy.producer_workflow, policy.protected_verifier_workflow}:
        errors.append("$.producer.workflow: is not a workflow the encoded policy names")
    # The identity a document emits must be one identity: the job it names is
    # the job in the workflow it names, and both halves resolve. A document that
    # says job A ran workflow file job B is naming a pipeline that does not
    # exist (THE-3780 R3-1b).
    try:
        _, workflow_job = parse_workflow_identity(str(producer["workflow"]))
    except ContractError as exc:
        errors.append(f"$.producer.workflow: {exc.message}")
    else:
        if str(producer["job_id"]) != workflow_job:
            errors.append(
                "$.producer.job_id: does not match the job id in producer.workflow "
                f"({producer['job_id']!r} != {workflow_job!r})"
            )

    # Contract invariant 6: the candidate cannot verify itself, and the verifier
    # must descend from a protected ref with an explicit ancestry readback.
    if verification.get("verifier_checkout_sha") == source["sha"]:
        errors.append("$.attestation.verification.verifier_checkout_sha: candidate cannot verify itself")
    if verification.get("protected_ref") not in policy.protected_refs:
        errors.append("$.attestation.verification.protected_ref: must name a protected branch")
    lineage = verification.get("protected_ref_readback")
    # AT1394-R0-F1: a protected-ref observation a document reports about itself is
    # only as strong as the head it names. The head the producer observed must be
    # the commit the verifier itself ran from; a document cannot prove an ancestry
    # it did not observe, so a *distinct* observed head is refused rather than
    # believed, however true the accompanying ancestor boolean claims to be.
    # Independent observation of the protected ref is bound by the consumer's own
    # expectation (`--expect-protected-head`), never by this document field.
    if isinstance(lineage, dict) and lineage.get("observed_head_sha") != verification.get(
        "verifier_checkout_sha"
    ):
        errors.append(
            "$.attestation.verification.protected_ref_readback.observed_head_sha: "
            "must equal verifier_checkout_sha; a document cannot prove a protected-ref "
            "head it did not observe"
        )
    if producer["trust_class"] == "protected_attestation_workflow" and verification.get("verified") is True:
        if not isinstance(lineage, dict):
            errors.append(
                "$.attestation.verification.protected_ref_readback: "
                "required for every verified protected producer"
            )
        else:
            if lineage.get("ref") != verification.get("protected_ref"):
                errors.append(
                    "$.attestation.verification.protected_ref_readback.ref: must match protected_ref"
                )
            if lineage.get("verifier_checkout_ancestor") is not True:
                errors.append(
                    "$.attestation.verification.protected_ref_readback.verifier_checkout_ancestor: "
                    "must be true"
                )

    # Contract invariant 5: only a pull_request event with refs/pull/<n>/head can
    # authorize a candidate merge; local evidence is review-only.
    eligible = acceptance.get("merge_eligible")
    if not isinstance(eligible, bool):
        errors.append("$.acceptance.merge_eligible: must be boolean")
        return errors
    if producer["trust_class"] == "isolated_local" and eligible:
        errors.append("$.acceptance.merge_eligible: isolated local evidence is review-only")
    if eligible and source.get("event_name") == policy.candidate_event:
        if not re.fullmatch(policy.candidate_ref_pattern, str(source.get("ref", ""))):
            errors.append("$.source.ref: pull_request evidence must use refs/pull/<number>/head")
    if eligible and (source.get("event_name") == "local" or runner.get("kind") == policy.local_runner_kind):
        errors.append(
            "$.acceptance.merge_eligible: local evidence cannot be merge-eligible regardless of "
            "claimed producer class"
        )
    if eligible and source.get("event_name") != policy.candidate_event:
        errors.append("$.acceptance.merge_eligible: only pull_request evidence can authorize a candidate merge")
    if eligible:
        if producer["trust_class"] != "protected_attestation_workflow":
            errors.append("$.acceptance.merge_eligible: protected attestation producer required")
        if verification.get("verified") is not True:
            errors.append("$.acceptance.merge_eligible: independent verification required")
        if any(status != "PASS" for status in statuses.values()):
            errors.append("$.acceptance.merge_eligible: FAIL/BLOCKED records are ineligible")
        if runner.get("credentials") != policy.merge_eligible_credential_mode:
            errors.append(
                "$.acceptance.merge_eligible: the merge lane requires the encoded credential mode"
            )
        if runner.get("kind") != policy.protected_runner_kind:
            errors.append("$.acceptance.merge_eligible: protected runner kind required")
        if attestation.get("issuer") in {"", "unknown"}:
            errors.append("$.attestation.issuer: must name the protected issuer")
        if not PROTECTED_VERIFIER_RE.fullmatch(str(verification.get("verifier", ""))):
            errors.append(
                "$.attestation.verification.verifier: a merge-eligible attestation must name the "
                "protected attestor's verifier file-set pin "
                "(apptheory-attestation-lane@protected:sha256:<digest>)"
            )

    # Contract invariant 4: real, ordered timestamps and a positive run id.
    if not POSITIVE_INTEGER_RE.fullmatch(str(producer["run_id"])) or int(producer["run_id"]) < 1:
        errors.append("$.producer.run_id: must be a positive integer string")
    started = _date_time(execution.get("started_at"))
    completed = _date_time(execution.get("completed_at"))
    verified_at = _date_time(verification.get("verified_at"))
    created_at = _date_time(doc.get("created_at"))
    if started is None or completed is None or verified_at is None or created_at is None:
        errors.append("$.temporal: valid RFC3339 timestamps are required")
    else:
        if completed < started:
            errors.append("$.execution.completed_at: must not precede started_at")
        if verified_at < completed:
            errors.append("$.attestation.verification.verified_at: must not precede execution completion")
        if created_at < verified_at:
            errors.append("$.created_at: must not precede attestation verification")

    # Contract invariant 7: the document states its own limits.
    if proof.get("execution_observed") is not True or proof.get("source_bound") is not True:
        errors.append("$.proof: execution_observed and source_bound must be true")
    if not set(policy.proof_limits) <= set(proof.get("does_not_prove") or []):
        errors.append("$.proof.does_not_prove: required proof limits are missing")
    return errors


def document_errors(doc: Any, policy: TrustPolicy, schema: dict[str, Any] | None = None) -> list[str]:
    """Full offline validation: schema, then semantics, then secret shape."""
    contract_schema = schema if schema is not None else load_schema(policy=policy)
    errors = schema_errors(doc, contract_schema)
    if not isinstance(doc, dict):
        return errors or ["$: attestation must be an object"]
    errors.extend(credential_shaped_errors(doc))
    if errors:
        return errors
    return semantic_errors(doc, policy)


def require_valid(doc: Any, policy: TrustPolicy, schema: dict[str, Any] | None = None) -> None:
    errors = document_errors(doc, policy, schema)
    if errors:
        raise ContractError("attestation-invalid", "; ".join(errors))


# --- Binding to an observed candidate --------------------------------------


@dataclass(frozen=True)
class ExpectedCandidate:
    """The values an independent readback must reproduce for this candidate."""

    repo: str
    head_sha: str
    tree_sha: str
    run_id: str
    run_attempt: int
    manifest_sha256: str
    verifier_checkout_sha: str
    protected_ref: str
    # The protected-ref head the trusted caller observed for itself, never a value
    # taken from the document. Empty when the caller observed none; a
    # merge-eligible demand requires it, so the lineage a document asserts and the
    # lineage a verifier observed have to agree (AT1394-R0-F1).
    protected_head_sha: str = ""


def binding_errors(doc: dict[str, Any], expected: ExpectedCandidate, policy: TrustPolicy) -> list[str]:
    """Refuse a valid-but-mismatched attestation (stale, replayed or foreign)."""
    errors: list[str] = []
    source = doc["source"]
    producer = doc["producer"]
    verification = doc["attestation"]["verification"]
    readback = verification["run_readback"]
    if source.get("repo") != expected.repo:
        errors.append("source-mismatch: attestation names another repository")
    if source.get("sha") != expected.head_sha:
        errors.append("head-mismatch: attestation does not bind the candidate head")
    if source.get("tree") != expected.tree_sha:
        errors.append("tree-mismatch: attestation does not bind the candidate tree")
    if readback.get("head_sha") != expected.head_sha:
        errors.append("readback-head-mismatch: the producer read back another head")
    if readback.get("tree_sha") != expected.tree_sha:
        errors.append("readback-tree-mismatch: the producer read back another tree")
    if producer.get("run_id") != expected.run_id:
        errors.append("run-mismatch: attestation names another run")
    if producer.get("run_attempt") != expected.run_attempt or readback.get("run_attempt") != expected.run_attempt:
        errors.append("attempt-mismatch: attestation names another run attempt")
    if readback.get("artifact_manifest_sha256") != expected.manifest_sha256:
        errors.append("manifest-mismatch: attestation names another artifact manifest")
    if verification.get("verifier_checkout_sha") != expected.verifier_checkout_sha:
        errors.append("verifier-pin-mismatch: attestation names another verifier checkout")
    if verification.get("protected_ref") != expected.protected_ref:
        errors.append("protected-ref-mismatch: attestation names another protected ref")
    # AT1394-R0-F1: the protected-ref head a document reports is compared with the
    # head the caller observed, so a self-consistent document cannot substitute its
    # own lineage. The document validator already refuses a head that disagrees with
    # the verifier checkout; this refuses a head that disagrees with reality.
    if expected.protected_head_sha:
        lineage = verification.get("protected_ref_readback")
        observed = lineage.get("observed_head_sha") if isinstance(lineage, dict) else None
        if observed != expected.protected_head_sha:
            errors.append("protected-head-mismatch: the producer observed another protected-ref head")
    return errors


def age_errors(doc: dict[str, Any], policy: TrustPolicy, now: datetime | None = None) -> list[str]:
    """Refuse a stale or future-dated attestation."""
    current = now or datetime.now(timezone.utc)
    created = _date_time(doc.get("created_at"))
    if created is None:
        return ["temporal-inversion: created_at is not a valid date-time"]
    if created > current + timedelta(seconds=policy.max_clock_skew_seconds):
        return ["temporal-future: created_at is in the future"]
    if current - created > timedelta(seconds=policy.max_attestation_age_seconds):
        return ["stale-attestation: created_at is older than the encoded maximum age"]
    return []


def bootstrap_errors(
    doc: dict[str, Any],
    policy: TrustPolicy,
    *,
    ref: str,
    protected_path_present: bool | None,
) -> list[str]:
    """The narrow, self-removing bootstrap state.

    A candidate cannot make its own new trust policy authoritative (contract
    invariant 6). Until the protected ref carries the policy and verifier, the
    lane may report `not-yet-applicable`, but only while the protected ref
    genuinely lacks that path and the review-only attestation is fresh and
    otherwise refused for merge. Once the path exists on the protected ref this
    returns an error, so the tolerance disappears on merge.
    """
    if ref not in policy.bootstrap_refs:
        return [f"bootstrap-ref-not-encoded: {ref} is not an encoded bootstrap ref"]
    if protected_path_present is None:
        return ["bootstrap-unverified: the protected ref was not observed for the encoded path"]
    if protected_path_present:
        return [
            "bootstrap-closed: the protected ref already carries "
            f"{policy.bootstrap_requires_missing_path}"
        ]
    errors = age_errors(doc, policy)
    created = _date_time(doc.get("created_at"))
    current = datetime.now(timezone.utc)
    if created is not None and current - created > timedelta(seconds=policy.bootstrap_maximum_age_seconds):
        errors.append("stale-attestation: bootstrap attestation exceeds the encoded bootstrap age")
    if doc["acceptance"].get("merge_eligible") is not False:
        errors.append("bootstrap-eligible: bootstrap evidence cannot be merge-eligible")
    return errors


def _lineage_observed_head(doc: dict[str, Any]) -> str:
    """The protected-ref head a document reports observing, or '' when it reports none."""
    lineage = doc["attestation"]["verification"].get("protected_ref_readback")
    return str(lineage.get("observed_head_sha", "")) if isinstance(lineage, dict) else ""


def summarize(doc: dict[str, Any]) -> dict[str, Any]:
    """The stable, non-secret summary a workflow or reviewer cites."""
    return {
        "contract": doc["contract"],
        "execution_id": doc["execution_id"],
        "trust_class": doc["producer"]["trust_class"],
        "head_sha": doc["source"]["sha"],
        "tree_sha": doc["source"]["tree"],
        "event_name": doc["source"]["event_name"],
        "ref": doc["source"]["ref"],
        "run_id": doc["producer"]["run_id"],
        "run_attempt": doc["producer"]["run_attempt"],
        "manifest_sha256": doc["inputs"]["manifest_sha256"],
        "verifier_checkout_sha": doc["attestation"]["verification"]["verifier_checkout_sha"],
        "protected_ref": doc["attestation"]["verification"]["protected_ref"],
        # The protected-ref lineage the document reports. It is summarized so a
        # reviewer compares the observed head with the protected ref they checked,
        # instead of having to trust a document field that is no longer taken on
        # its own (AT1394-R0-F1).
        "protected_head_sha": _lineage_observed_head(doc),
        "merge_eligible": doc["acceptance"]["merge_eligible"],
        "records": [
            {"gate": item["gate"], "profile": item["profile"], "status": item["status"]}
            for item in doc["records"]
        ],
        "does_not_prove": doc["proof"]["does_not_prove"],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate a v0.1 execution attestation offline.")
    parser.add_argument("document", help="path to an attestation JSON document")
    parser.add_argument("--policy", default=None, help="path to the encoded trust policy")
    parser.add_argument("--schema", default=None, help="path to the contract schema")
    args = parser.parse_args(argv)
    try:
        policy = load_policy(Path(args.policy) if args.policy else None)
        schema = load_schema(Path(args.schema) if args.schema else None, policy)
        doc = json.loads(Path(args.document).read_text(encoding="utf-8"))
        require_valid(doc, policy, schema)
    except ContractError as exc:
        print(f"attestation: FAIL ({exc.code}): {exc.message}", file=sys.stderr)
        return 1
    print("attestation: PASS " + json.dumps(summarize(doc), sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
