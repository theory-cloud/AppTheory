#!/usr/bin/env python3
"""Fail-closed controls for the v0.1 execution-attestation implementation.

Every negative case here is a *mutation* of a document this repository's own
producer can emit, so the refusal is proved against the shape the lane will
really see. Each mutation names the reason code it must be refused with; a
refusal for any other reason fails the test, because "refused" is not the same
as "refused for the right reason".

`LegacyShapeOnlyVerifierTests` keeps the R3-4 old-versus-new control honest: it
reproduces the pre-R3-1 acceptance predicate (content shape and digests, no
provenance) inside the test file, shows it accepts the forged and unsafe
documents, and shows this implementation refuses them.
"""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402
import isolation  # noqa: E402
import producer  # noqa: E402

HEAD = "1" * 40
TREE = "2" * 40
VERIFIER = "3" * 40
# The protected head the honest document observes. The reference lane checks the
# verifier out *at* the protected ref head (run-lane.sh passes one pinned protected
# commit as both `--verifier-checkout-sha` and `--protected-ref-head-sha`), so the
# commit the verifier ran from and the head it observed are the same commit. A
# fixture that kept them distinct would describe a lane shape that does not exist
# and would have hidden AT1394-R0-F1 behind an incoherent honest document.
PROTECTED_HEAD = VERIFIER
MANIFEST = "sha256:" + "5" * 64


def utc_stamp(moment: datetime | None = None) -> str:
    """An RFC3339 UTC timestamp, defaulting to now."""
    return (moment or datetime.now(timezone.utc)).strftime("%Y-%m-%dT%H:%M:%SZ")


def base_moment() -> datetime:
    """The instant the honest fixture is dated from.

    Timestamps are relative to the fixture's own construction on purpose. The
    encoded maximum attestation age is 24 hours, so a hardcoded date makes the
    whole suite expire: a day after it was written every control failed with
    `stale-attestation` instead of testing the thing it pins (observed
    2026-12-10T10:09Z against a fixture dated 2026-12-09T10:00:10Z). A fixture
    that ages out is a fixture that stops refusing for its own reasons.
    """
    return datetime.now(timezone.utc).replace(microsecond=0)
# The verifier file-set digest a protected lane pins; a merge-eligible document
# names it, so a commit name alone is never accepted as a verifier.
VERIFIER_PIN = "sha256:" + "c" * 64
# The plan a merge-eligible document has to name: the tracked reference plan, which
# is the canonical plan of this checkout (AT1392-R0-F1). A placeholder digest here
# would make every merge-eligible fixture describe a run that executed a plan the
# verifier never named.
CANONICAL_PLAN = isolation.digest_bytes((HERE / "plan/attestation-reference.json").read_bytes())


def base_document() -> dict:
    """A document in the shape the protected producer emits for a good run."""
    moment = base_moment()
    return {
        "contract": attestation.CONTRACT,
        "execution_id": "exec_apptheory_1700000000_111111111111",
        "created_at": utc_stamp(moment),
        "producer": {
            "repo": "theory-cloud/AppTheory",
            "workflow": ".github/workflows/ci.yml#attestation-lane",
            "run_id": "20000000001",
            "run_attempt": 2,
            "job_id": "attestation-lane",
            "trust_class": "protected_attestation_workflow",
        },
        "source": {
            "repo": "theory-cloud/AppTheory",
            "sha": HEAD,
            "tree": TREE,
            "ref": "refs/pull/1391/head",
            "event_name": "pull_request",
        },
        "inputs": {
            "manifest_sha256": MANIFEST,
            "command_plan_sha256": CANONICAL_PLAN,
            "toolchain_lock_sha256": "sha256:" + "7" * 64,
        },
        "execution": {
            "started_at": utc_stamp(moment - timedelta(seconds=10)),
            "completed_at": utc_stamp(moment - timedelta(seconds=5)),
            "runner": {
                "kind": "fresh_ci_container",
                "image_sha256": "sha256:" + "8" * 64,
                "fresh_workspace": True,
                "credentials": "none",
                "network_egress": "restricted",
                "host_socket_mounted": False,
                "host_home_mounted": False,
            },
            "commands": [
                {
                    "gate": "attestation-contract",
                    "profile": "default",
                    "argv_sha256": "sha256:" + "9" * 64,
                    "exit_code": 0,
                    "log_sha256": "sha256:" + "a" * 64,
                }
            ],
        },
        "records": [
            {
                "gate": "attestation-contract",
                "profile": "default",
                "status": "PASS",
                "record_sha256": "sha256:" + "b" * 64,
                "artifact_uri": "evidence://apptheory/exec_apptheory_1700000000_111111111111/"
                "attestation-contract-default.json",
            }
        ],
        "attestation": {
            "issuer": "https://github.com/theory-cloud/AppTheory/actions",
            "subject": "repo:theory-cloud/AppTheory:run:20000000001:attempt:2",
            "bundle_uri": "attestation://apptheory/exec_apptheory_1700000000_111111111111/attested.json",
            "verification": {
                "verified": True,
                "verifier": "apptheory-attestation-lane@protected:" + VERIFIER_PIN,
                "verified_at": utc_stamp(moment),
                "verification_log_sha256": MANIFEST,
                "verifier_checkout_sha": VERIFIER,
                "protected_ref": "refs/heads/staging",
                "protected_ref_readback": {
                    "ref": "refs/heads/staging",
                    "observed_head_sha": PROTECTED_HEAD,
                    "verifier_checkout_ancestor": True,
                },
                "run_readback": {
                    "head_sha": HEAD,
                    "tree_sha": TREE,
                    "run_attempt": 2,
                    "artifact_manifest_sha256": MANIFEST,
                },
            },
        },
        "acceptance": {
            "merge_eligible": True,
            "reason": "Protected producer read back the exact run, attempt, head, tree and artifact manifest.",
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


def review_only_document() -> dict:
    """The executable-on-this-PR shape: candidate verifier, review only."""
    document = base_document()
    document["producer"]["workflow"] = ".github/workflows/ci.yml#attestation-lane"
    document["producer"]["trust_class"] = "isolated_local"
    document["execution"]["runner"]["kind"] = "isolated_local_container"
    verification = document["attestation"]["verification"]
    verification["verified"] = False
    verification["verifier"] = "apptheory-attestation-lane@candidate-not-trusted:" + VERIFIER_PIN
    document["acceptance"]["merge_eligible"] = False
    document["acceptance"]["reason"] = "Review-only: the verifier was the candidate's own code"
    return document


def forged_self_attested_document() -> dict:
    """A hand-written PASS that claims the protected class without a producer."""
    document = base_document()
    document["producer"]["workflow"] = ".github/workflows/ci.yml#attestation-lane"
    verification = document["attestation"]["verification"]
    verification["verifier_checkout_sha"] = HEAD  # the candidate verified itself
    return document


def mutations() -> list[tuple[str, str, dict]]:
    cases: list[tuple[str, str, dict]] = []

    def case(label: str, code: str, mutate) -> None:
        document = base_document()
        mutate(document)
        cases.append((label, code, document))

    case(
        "forged-pass-is-refused",
        "candidate cannot verify itself",
        lambda d: d["attestation"]["verification"].__setitem__("verifier_checkout_sha", HEAD),
    )

    def head_mismatch(d: dict) -> None:
        d["attestation"]["verification"]["run_readback"]["head_sha"] = "0" * 40

    case("head-mismatch", "does not match source.sha", head_mismatch)

    def tree_mismatch(d: dict) -> None:
        d["attestation"]["verification"]["run_readback"]["tree_sha"] = "0" * 40

    case("tree-mismatch", "does not match source.tree", tree_mismatch)

    def stale_attempt(d: dict) -> None:
        d["attestation"]["verification"]["run_readback"]["run_attempt"] = 1

    case("stale-attempt", "does not match producer run_attempt", stale_attempt)

    def manifest_mismatch(d: dict) -> None:
        d["attestation"]["verification"]["run_readback"]["artifact_manifest_sha256"] = (
            "sha256:" + "0" * 64
        )

    case("manifest-mismatch", "does not match input manifest", manifest_mismatch)

    case(
        "dispatch-event-eligible",
        "only pull_request evidence can authorize a candidate merge",
        lambda d: d["source"].__setitem__("event_name", "workflow_dispatch"),
    )

    case(
        "branch-ref-with-pull-request-event",
        "must use refs/pull/<number>/head",
        lambda d: d["source"].__setitem__("ref", "refs/heads/feature"),
    )

    case(
        "host-socket-mounted",
        "host_socket_mounted: must be",
        lambda d: d["execution"]["runner"].__setitem__("host_socket_mounted", True),
    )

    case(
        "host-home-mounted",
        "host_home_mounted: must be",
        lambda d: d["execution"]["runner"].__setitem__("host_home_mounted", True),
    )

    case(
        "execution-credentials",
        "credentials: must be one of",
        lambda d: d["execution"]["runner"].__setitem__("credentials", "inherit"),
    )

    case(
        "fail-marked-eligible",
        "FAIL/BLOCKED records are ineligible",
        lambda d: (
            d["records"][0].__setitem__("status", "FAIL"),
            d["execution"]["commands"][0].__setitem__("exit_code", 1),
        ),
    )

    case(
        "zero-exit-with-fail-record",
        "zero exit requires PASS",
        lambda d: d["records"][0].__setitem__("status", "BLOCKED"),
    )

    case(
        "unprotected-verifier-lineage",
        "verifier_checkout_ancestor: must be true",
        lambda d: d["attestation"]["verification"]["protected_ref_readback"].__setitem__(
            "verifier_checkout_ancestor", False
        ),
    )

    case(
        "review-only-protected-missing-lineage",
        "required for every verified protected producer",
        lambda d: d["attestation"]["verification"].pop("protected_ref_readback"),
    )

    case(
        "lineage-ref-disagrees-with-protected-ref",
        "must match protected_ref",
        lambda d: d["attestation"]["verification"]["protected_ref_readback"].__setitem__(
            "ref", "refs/heads/main"
        ),
    )

    # AT1394-R0-F1, reproduced from the R0 adversary's hostile case verbatim: the
    # protected-ref head the document reports is a foreign 40-hex SHA while the
    # ancestor claim stays true. Before this binding the document validated and the
    # consumer answered "merge-eligible"; a document cannot prove an ancestry it
    # did not observe, so the observed head must be the verifier's own commit.
    case(
        "repro_AT1394_R0_F1_foreign_observed_protected_head",
        "must equal verifier_checkout_sha",
        lambda d: d["attestation"]["verification"]["protected_ref_readback"].__setitem__(
            "observed_head_sha", "f" * 40
        ),
    )

    case(
        "temporal-inversion",
        "must not precede execution completion",
        lambda d: d["attestation"]["verification"].__setitem__(
            "verified_at", d["execution"]["started_at"]
        ),
    )

    case(
        "created-before-verification",
        "must not precede attestation verification",
        lambda d: d.__setitem__("created_at", d["execution"]["started_at"]),
    )

    case(
        "zero-run-id",
        "must be a positive integer string",
        lambda d: d["producer"].__setitem__("run_id", "0"),
    )

    case(
        "impossible-date",
        "must be a valid RFC3339 date-time",
        lambda d: d["execution"].__setitem__("started_at", "2026-12-09T25:00:00Z"),
    )

    case(
        "local-claimed-protected",
        "local evidence cannot be merge-eligible",
        lambda d: (
            d["source"].__setitem__("event_name", "local"),
            d["source"].__setitem__("ref", "local/review"),
        ),
    )

    case(
        "credential-shaped-content",
        "credential-shaped content is forbidden",
        lambda d: d.__setitem__(
            "execution_id", "exec_apptheory_ghp_" + "a" * 30
        ),
    )

    case(
        "synthetic-canary",
        "synthetic canary content is forbidden",
        lambda d: d["proof"].__setitem__(
            "does_not_prove",
            d["proof"]["does_not_prove"] + ["SYNTHETICCANA6RY-leak"],
        ),
    )

    case(
        "personal-email",
        "personal email is forbidden",
        lambda d: d["attestation"].__setitem__("subject", "someone@example.com"),
    )

    case(
        "unknown-field-fails-closed",
        "unexpected field",
        lambda d: d.__setitem__("approved_by", "self"),
    )

    case(
        "unknown-producer-workflow",
        "is not a workflow the encoded policy names",
        lambda d: d["producer"].__setitem__("workflow", "unreviewed-lane.yml"),
    )

    case(
        "lease-without-credentials",
        "inert lease references are forbidden",
        lambda d: d["execution"]["runner"].__setitem__("lease_ref", "lease://synthetic-lease"),
    )

    case(
        "duplicate-record",
        "duplicate gate/profile record",
        lambda d: d["records"].append(copy.deepcopy(d["records"][0])),
    )

    case(
        "record-for-a-gate-that-did-not-run",
        "must exactly match executed commands",
        lambda d: d["records"][0].__setitem__("gate", "rubric"),
    )

    # AT1391-R0-F2: a commit name is not a verifier. An eligible document must
    # name the verifier file-set digest the protected lane observed, and a
    # candidate verifier can never carry an eligible verdict.
    case(
        "eligible-without-verifier-file-set-pin",
        "must name the protected attestor's verifier file-set pin",
        lambda d: d["attestation"]["verification"].__setitem__(
            "verifier", "apptheory-attestation-lane@protected"
        ),
    )
    case(
        "eligible-with-candidate-verifier-pin",
        "must name the protected attestor's verifier file-set pin",
        lambda d: d["attestation"]["verification"].__setitem__(
            "verifier", "apptheory-attestation-lane@candidate-not-trusted:" + VERIFIER_PIN
        ),
    )
    case(
        "eligible-with-unrelated-verifier-name",
        "must name the protected attestor's verifier file-set pin",
        lambda d: d["attestation"]["verification"].__setitem__(
            "verifier", "apptheory-attestation-lane@protected:" + "sha256:" + "=" * 64
        ),
    )

    return cases


class ContractRefusalTests(unittest.TestCase):
    """Each mutation is refused, and refused for the intended reason."""

    def setUp(self) -> None:
        self.policy = attestation.load_policy()
        self.schema = attestation.load_schema(policy=self.policy)

    def test_control_a_valid_protected_attestation_is_accepted(self) -> None:
        document = base_document()
        self.assertEqual(attestation.document_errors(document, self.policy, self.schema), [])
        summary = attestation.summarize(document)
        self.assertTrue(summary["merge_eligible"])
        self.assertEqual(summary["trust_class"], "protected_attestation_workflow")

    def test_control_the_honest_fixture_is_dated_now_not_a_fixed_date(self) -> None:
        """A fixture that ages out stops testing what it pins.

        The encoded maximum attestation age is 24 hours. A hardcoded `created_at`
        made every control in this file fail a day after it was written, with
        `stale-attestation` instead of the refusal each control names. This pins
        the fixture to the moment it is built.
        """
        document = base_document()
        self.assertEqual(attestation.age_errors(document, self.policy), [])
        created = datetime.strptime(document["created_at"], "%Y-%m-%dT%H:%M:%SZ").replace(
            tzinfo=timezone.utc
        )
        self.assertLess(datetime.now(timezone.utc) - created, timedelta(minutes=5))

    def test_control_a_valid_review_only_attestation_is_accepted(self) -> None:
        document = review_only_document()
        self.assertEqual(attestation.document_errors(document, self.policy, self.schema), [])
        self.assertFalse(attestation.summarize(document)["merge_eligible"])

    def test_repro_every_mutation_is_refused_for_its_intended_reason(self) -> None:
        for label, expected, document in mutations():
            with self.subTest(mutation=label):
                errors = attestation.document_errors(document, self.policy, self.schema)
                self.assertTrue(errors, f"{label}: mutation was accepted")
                joined = " | ".join(errors)
                self.assertIn(expected, joined, f"{label}: refused for the wrong reason: {joined}")

    def test_repro_unsafe_documents_cannot_be_summarized_as_eligible(self) -> None:
        for label, _expected, document in mutations():
            with self.subTest(mutation=label):
                with self.assertRaises(attestation.ContractError):
                    attestation.require_valid(document, self.policy, self.schema)


class LegacyShapeOnlyVerifierTests(unittest.TestCase):
    """The R3-4 old-versus-new control.

    `legacy_accepts` reproduces the pre-R3-1 acceptance predicate of the tracked
    evidence lane: required keys present, digests well formed, verdict PASS. It
    is a test-local replica, never a shipped verifier, and it exists so the
    difference this assignment makes is observable rather than asserted.
    """

    REQUIRED = {"contract", "execution_id", "created_at", "producer", "source", "records", "acceptance"}

    def legacy_accepts(self, document: dict) -> bool:
        if set(document) != self.REQUIRED | {
            "inputs",
            "execution",
            "attestation",
            "proof",
        }:
            return False
        if document.get("contract") != attestation.CONTRACT:
            return False
        digests = [
            document["inputs"]["manifest_sha256"],
            document["inputs"]["command_plan_sha256"],
            document["inputs"]["toolchain_lock_sha256"],
        ]
        if not all(attestation.SHA256_RE.fullmatch(value) for value in digests):
            return False
        statuses = [record["status"] for record in document["records"]]
        if not statuses or any(status != "PASS" for status in statuses):
            return False
        return True

    def test_repro_legacy_verifier_accepts_what_this_verifier_refuses(self) -> None:
        policy = attestation.load_policy()
        schema = attestation.load_schema(policy=policy)
        refused: list[str] = []
        for label, _expected, document in mutations():
            if not self.legacy_accepts(document):
                continue
            refused.append(label)
            self.assertIsInstance(document["acceptance"]["merge_eligible"], bool)
            with self.subTest(mutation=label):
                self.assertTrue(
                    attestation.document_errors(document, policy, schema),
                    f"{label}: both verifiers accepted the document",
                )
        # The old predicate really is blind to provenance, not merely to one case.
        for required in (
            "forged-pass-is-refused",
            "credential-shaped-content",
            "head-mismatch",
            "dispatch-event-eligible",
            "eligible-without-verifier-file-set-pin",
            "eligible-with-candidate-verifier-pin",
            # AT1394-R0-F1: the shape-only predicate has no opinion about lineage at
            # all, so it accepts a forged observed protected-ref head as well formed.
            "repro_AT1394_R0_F1_foreign_observed_protected_head",
        ):
            self.assertIn(required, refused)

    def test_control_the_legacy_verifier_accepts_the_honest_document(self) -> None:
        self.assertTrue(self.legacy_accepts(base_document()))


class VerifierFileSetTests(unittest.TestCase):
    """AT1391-R0-F2: the verifier is bound by content, and bound completely."""

    def test_control_the_file_set_digest_is_stable_and_complete(self) -> None:
        first = attestation.verifier_file_set_digest(HERE)
        self.assertRegex(first, r"^sha256:[a-f0-9]{64}$")
        self.assertEqual(first, attestation.verifier_file_set_digest(HERE))
        self.assertIn("run-lane.sh", attestation.VERIFIER_FILES)

    def test_repro_a_missing_verifier_file_has_no_digest(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            for name in attestation.VERIFIER_FILES:
                target = Path(tmp) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((HERE / name).read_text(encoding="utf-8"), encoding="utf-8")
            (Path(tmp) / "consumer.py").unlink()
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.verifier_file_set_digest(Path(tmp))
        self.assertEqual(caught.exception.code, "verifier-incomplete")

    def test_repro_one_changed_verifier_byte_changes_the_pin(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            for name in attestation.VERIFIER_FILES:
                target = Path(tmp) / name
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text((HERE / name).read_text(encoding="utf-8"), encoding="utf-8")
            baseline = attestation.verifier_file_set_digest(Path(tmp))
            self.assertEqual(baseline, attestation.verifier_file_set_digest(HERE))
            with (Path(tmp) / "attester.py").open("a", encoding="utf-8") as handle:
                handle.write("# a candidate edit\n")
            self.assertNotEqual(attestation.verifier_file_set_digest(Path(tmp)), baseline)

    def test_repro_a_candidate_lane_demand_is_refused_by_the_policy(self) -> None:
        import tempfile

        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["lane"]["candidateDemand"] = "merge-eligible"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "policy.json"
            path.write_text(json.dumps(raw), encoding="utf-8")
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.load_policy(path)
        self.assertEqual(caught.exception.code, "policy-invalid")
        self.assertIn("candidateDemand must be review-only", caught.exception.message)


class SchemaFailClosedTests(unittest.TestCase):
    def setUp(self) -> None:
        self.policy = attestation.load_policy()
        self.schema = attestation.load_schema(policy=self.policy)

    def test_control_the_encoded_schema_pin_matches_the_vendored_schema(self) -> None:
        self.assertEqual(
            self.policy.schema_sha256,
            "sha256:57ac8722ef534e35de9263c08a0984f02ca5572a1130de37d51c749bb8568bd1",
        )

    def test_repro_an_unknown_schema_keyword_is_refused_not_ignored(self) -> None:
        probe = {"const": attestation.CONTRACT, "futureKeyword": True}
        errors = attestation.schema_errors(attestation.CONTRACT, probe)
        self.assertTrue(any("unsupported JSON Schema keyword futureKeyword" in error for error in errors))

    def test_repro_a_foreign_schema_file_is_refused_by_the_pin(self) -> None:
        import tempfile

        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump(self.schema, handle)
            handle.write(" ")
            altered = Path(handle.name)
        try:
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.load_schema(altered, self.policy)
            self.assertEqual(caught.exception.code, "schema-digest-mismatch")
        finally:
            altered.unlink()


class PolicyTests(unittest.TestCase):
    def test_repro_an_undeclared_policy_key_is_refused(self) -> None:
        import tempfile

        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["allowUnsignedRecords"] = True
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump(raw, handle)
            path = Path(handle.name)
        try:
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.load_policy(path)
            self.assertEqual(caught.exception.code, "policy-unknown-key")
        finally:
            path.unlink()

    def test_repro_a_policy_that_admits_a_host_home_mount_is_refused(self) -> None:
        import tempfile

        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["isolation"]["hostHomeMounted"] = True
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump(raw, handle)
            path = Path(handle.name)
        try:
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.load_policy(path)
            self.assertEqual(caught.exception.code, "policy-invalid")
        finally:
            path.unlink()

    def test_control_merge_eligibility_requires_the_encoded_credential_mode(self) -> None:
        policy = attestation.load_policy()
        self.assertEqual(policy.merge_eligible_credential_mode, "none")
        self.assertIn("none", policy.credential_modes)


class WorkflowIdentityTests(unittest.TestCase):
    """THE-3780 R3-1b: a workflow identity is a pipeline, not a name.

    The pre-adoption policy named `.github/workflows/ci.yml#attestation-execution`
    and `#attestation-attestor`; the workflow declares exactly one job,
    `attestation-lane`. Both halves of every encoded identity are now resolved
    against the real workflow file, so the phantom pair is refused instead of
    being believed by a contract that only compared the document with the policy.
    """

    ROOT = HERE.parent.parent

    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)

    def _policy_with(self, **identities: str) -> attestation.TrustPolicy:
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw.update(identities)
        path = Path(self._dir.name) / "policy.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        return attestation.load_policy(path)

    def test_control_the_tracked_policy_identities_resolve_against_the_real_workflow(self) -> None:
        policy = attestation.load_policy()
        self.assertEqual(policy.producer_workflow, ".github/workflows/ci.yml#attestation-lane")
        self.assertEqual(policy.protected_verifier_workflow, policy.producer_workflow)
        self.assertEqual(attestation.workflow_identity_errors(policy, self.ROOT), [])
        # The one job the workflow declares is what both roles name: the lane job
        # executes the plan and attests the run in the same job.
        text = (self.ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        self.assertEqual(attestation.workflow_job_ids(text).count("attestation-lane"), 1)

    def test_repro_the_pre_adoption_identities_are_refused_as_unresolvable(self) -> None:
        for label, identity in (
            ("producer", ".github/workflows/ci.yml#attestation-execution"),
            ("verifier", ".github/workflows/ci.yml#attestation-attestor"),
        ):
            with self.subTest(identity=identity):
                key = "producerWorkflow" if label == "producer" else "protectedVerifierWorkflow"
                policy = self._policy_with(**{key: identity})
                errors = attestation.workflow_identity_errors(policy, self.ROOT)
                self.assertTrue(
                    any("workflow-identity-unresolvable" in error for error in errors), errors
                )
                # The refusal names the jobs that do exist, so a reviewer can see
                # what the policy should have said.
                self.assertTrue(any("attestation-lane" in error for error in errors), errors)

    def test_repro_a_nonexistent_workflow_file_is_refused(self) -> None:
        policy = self._policy_with(
            producerWorkflow=".github/workflows/absent.yml#attestation-lane"
        )
        errors = attestation.workflow_identity_errors(policy, self.ROOT)
        self.assertEqual(len(errors), 1, errors)
        self.assertIn("workflow-identity-missing", errors[0])

    def test_repro_an_unparseable_identity_is_refused(self) -> None:
        for identity in (
            "ci.yml#attestation-lane",
            ".github/workflows/ci.yml",
            ".github/workflows/ci.yml#",
            "scripts/gov-attestation/run-lane.sh#attestation-lane",
            ".github/workflows/ci.yml#attestation lane",
        ):
            with self.subTest(identity=identity):
                policy = self._policy_with(producerWorkflow=identity)
                errors = attestation.workflow_identity_errors(policy, self.ROOT)
                self.assertTrue(
                    any("workflow-identity-invalid" in error for error in errors), errors
                )

    def test_control_the_lane_job_is_the_job_that_invokes_the_lane(self) -> None:
        text = (self.ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
        block = attestation.workflow_job_block(text, "attestation-lane")
        self.assertIn("scripts/gov-attestation/run-lane.sh", block)
        self.assertNotIn("rubric:", block)
        self.assertEqual(attestation.workflow_job_block(text, "attestation-attestor"), "")

    def test_repro_a_document_naming_another_job_than_its_workflow_is_refused(self) -> None:
        document = base_document()
        document["producer"]["job_id"] = "attestation-attestor"
        errors = attestation.document_errors(document, attestation.load_policy())
        self.assertTrue(
            any("does not match the job id in producer.workflow" in error for error in errors),
            errors,
        )

    def test_control_the_protected_demand_is_adopted_and_the_candidate_demand_is_not(self) -> None:
        """Contract invariant 6: the switch is adopted without loosening a candidate.

        The demand is read from the *verifier* checkout, so the pull request that
        adopts it still answers `review-only`; a candidate policy that tries to
        demand eligibility for its own run is refused by the policy loader (see
        `test_repro_a_candidate_lane_demand_is_refused_by_the_policy`).
        """
        policy = attestation.load_policy()
        self.assertEqual(policy.protected_lane_demand, "merge-eligible")
        self.assertEqual(policy.candidate_lane_demand, "review-only")


class LogBindingTests(unittest.TestCase):
    """AT1391-R0-F3, protected-lane half: a log digest must describe its content.

    The producer writes one capture per command into the bundle it publishes and
    records its sha256 in the manifest and in the per-gate record. Before this
    control the digest was never compared with the bytes that travelled, so a
    record could name content the bundle did not carry -- the same defect the
    committed local records had, in the lane that is meant to be the stronger
    class. Each case below drives the real check the producer runs.
    """

    class Command:
        def __init__(self, gate: str, profile: str, digest: str) -> None:
            self.gate = gate
            self.profile = profile
            self.log_sha256 = digest

    def setUp(self) -> None:
        import tempfile

        self.logs = Path(tempfile.mkdtemp(prefix="producer-logs."))
        self.addCleanup(lambda: __import__("shutil").rmtree(self.logs, ignore_errors=True))

    def write_log(self, gate: str, profile: str, content: bytes) -> str:
        (self.logs / f"{gate}-{profile}.log").write_bytes(content)
        return isolation.digest_bytes(content)

    def test_control_a_bound_bundle_passes(self) -> None:
        digest = self.write_log("unit", "default", b"go test ./...\nok\n")
        command = self.Command("unit", "default", digest)
        self.assertIsNone(producer.verify_log_bindings([command], self.logs))

    def test_repro_a_missing_log_is_refused(self) -> None:
        command = self.Command("unit", "default", "sha256:" + "ab" * 32)
        reason = producer.verify_log_bindings([command], self.logs)
        self.assertIsNotNone(reason, "a record naming a log the bundle does not carry was accepted")
        self.assertIn("log-binding-missing", reason or "")

    def test_repro_a_log_that_contradicts_its_digest_is_refused(self) -> None:
        digest = self.write_log("unit", "default", b"real content\n")
        (self.logs / "unit-default.log").write_bytes(b"swapped content\n")
        command = self.Command("unit", "default", digest)
        reason = producer.verify_log_bindings([command], self.logs)
        self.assertIsNotNone(reason, "a log contradicting its own digest was accepted")
        self.assertIn("log-binding-mismatch", reason or "")

    def test_control_every_record_declares_its_log_reach(self) -> None:
        """The declaration is what stops an ephemeral digest reading as checkable."""
        self.assertEqual(producer.LOG_AUTHORITY, "run-ephemeral")
        source = (HERE / "producer.py").read_text(encoding="utf-8")
        self.assertIn('"logAuthority": LOG_AUTHORITY', source)
        self.assertIn('"log_authority": LOG_AUTHORITY', source)


class CanonicalPlanBindingTests(unittest.TestCase):
    """AT1392-R0-F1: the executed plan must be the plan the verifier names.

    The finding: the lane executed the candidate content checkout's command plan
    and recorded its digest, but nothing compared that digest with the protected
    canonical plan. Once the lane is a required check, a candidate could
    substitute a vacuous plan whose commands trivially exit 0 and receive a
    merge-eligible attestation. Every control below is about *bytes on disk at the
    verifier checkout*, never a caller's assertion of which plan is canonical.
    """

    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.dir = Path(self._dir.name)
        self.policy = attestation.load_policy()
        self.root = attestation.DEFAULT_WORKFLOW_ROOT

    def _policy(self, **canonical: str) -> attestation.TrustPolicy:
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        if canonical:
            raw["canonicalPlan"] = dict(canonical)
        path = self.dir / "policy.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        return attestation.load_policy(path)

    def _verifier_root(self, plan_bytes: bytes, pin: bool = True) -> Path:
        """A verifier checkout whose canonical plan is `plan_bytes`."""
        scripts = self.dir / "verifier/scripts/gov-attestation"
        (scripts / "plan").mkdir(parents=True, exist_ok=True)
        (scripts / "plan/attestation-reference.json").write_bytes(plan_bytes)
        if pin:
            (scripts / "attestation-policy.json").write_text(
                json.dumps(
                    {
                        "canonicalPlan": {
                            "path": attestation.CANONICAL_PLAN_PATH,
                            "sha256": isolation.digest_bytes(plan_bytes),
                        }
                    }
                ),
                encoding="utf-8",
            )
        return self.dir / "verifier"

    # --- ordinary authorized success ------------------------------------

    def test_control_the_tracked_canonical_plan_resolves_and_binds(self) -> None:
        self.assertEqual(self.policy.canonical_plan_path, attestation.CANONICAL_PLAN_PATH)
        self.assertEqual(attestation.canonical_plan_errors(self.policy, self.root), [])
        canonical = attestation.canonical_plan_digest(self.policy, self.root)
        self.assertEqual(
            canonical,
            isolation.digest_bytes((HERE / "plan/attestation-reference.json").read_bytes()),
        )
        # The tracked pin and the tracked bytes agree, so the encoded policy is not
        # a claim kept beside a different file.
        self.assertEqual(self.policy.canonical_plan_sha256, canonical)
        self.assertEqual(attestation.plan_binding_errors(self.policy, self.root, canonical), [])

    def test_control_a_policy_without_a_pin_still_binds_by_content(self) -> None:
        """The protected policy that predates this key keeps the binding.

        An absent pin is not a licence to skip the comparison: the plan is still
        resolved from the verifier checkout by content, which is what makes the
        fix reach a protected ref that has not been re-pinned yet.
        """
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw.pop("canonicalPlan")
        path = self.dir / "unpinned-policy.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        policy = attestation.load_policy(path)
        self.assertEqual(policy.canonical_plan_sha256, "")
        canonical = attestation.canonical_plan_digest(policy, self.root)
        self.assertEqual(attestation.plan_binding_errors(policy, self.root, canonical), [])
        substituted = isolation.digest_bytes(b'{"commands": []}')
        errors = attestation.plan_binding_errors(policy, self.root, substituted)
        self.assertTrue(errors)
        self.assertIn("command-plan-not-canonical", errors[0])

    # --- refused substitutions ------------------------------------------

    def test_repro_a_substituted_plan_is_not_canonical(self) -> None:
        substituted = isolation.digest_bytes(b'{"planVersion": 1, "commands": []}')
        errors = attestation.plan_binding_errors(self.policy, self.root, substituted)
        self.assertTrue(errors, "a substituted command plan was accepted as canonical")
        self.assertIn("command-plan-not-canonical", errors[0])
        self.assertIn(self.policy.canonical_plan_sha256, errors[0])

    def test_repro_an_absent_canonical_plan_is_unverifiable(self) -> None:
        errors = attestation.canonical_plan_errors(self.policy, self.dir)
        self.assertTrue(errors, "a verifier with no canonical plan still classified a run")
        self.assertIn("command-plan-unverifiable", errors[0])
        with self.assertRaises(attestation.ContractError) as raised:
            attestation.canonical_plan_digest(self.policy, self.dir)
        self.assertEqual(raised.exception.code, "command-plan-unverifiable")

    def test_repro_a_pin_that_contradicts_the_file_is_refused(self) -> None:
        """The policy's pin and the file must name one plan, not two."""
        root = self._verifier_root(b'{"planVersion": 1}\n')
        policy = self._policy(
            path=attestation.CANONICAL_PLAN_PATH, sha256="sha256:" + "e" * 64
        )
        errors = attestation.canonical_plan_errors(policy, root)
        self.assertTrue(errors, "a pin that disagrees with the tracked plan was believed")
        self.assertIn("command-plan-policy-mismatch", errors[0])

    def test_repro_a_plan_outside_the_verifier_file_set_is_refused(self) -> None:
        """A plan the verifier pin does not cover is not bindable."""
        policy = self._policy(
            path="scripts/gov-attestation/plan/not-in-the-file-set.json",
            sha256="sha256:" + "d" * 64,
        )
        errors = attestation.canonical_plan_errors(policy, self.root)
        self.assertTrue(errors)
        self.assertIn("command-plan-outside-verifier", errors[0])

    def test_repro_a_traversing_plan_path_is_refused_at_load(self) -> None:
        for bad in (
            "/etc/plan.json",
            "scripts/gov-attestation/../../plan.json",
            "scripts/gov-attestation/plan/attestation-reference.txt",
        ):
            with self.assertRaises(attestation.ContractError) as raised:
                self._policy(path=bad, sha256="sha256:" + "c" * 64)
            self.assertEqual(raised.exception.code, "policy-invalid", bad)

    def test_repro_an_unknown_canonical_plan_key_is_refused(self) -> None:
        with self.assertRaises(attestation.ContractError) as raised:
            self._policy(
                path=attestation.CANONICAL_PLAN_PATH,
                sha256="sha256:" + "c" * 64,
                allowSubstitution="yes",
            )
        self.assertEqual(raised.exception.code, "policy-unknown-key")

    # --- the classification, in one place -------------------------------

    def test_control_the_classification_binds_demand_plan_and_verifier(self) -> None:
        canonical = attestation.canonical_plan_digest(self.policy, self.root)
        klass, notices = attestation.run_classification(
            self.policy,
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=self.root,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "merge-eligible", notices)
        self.assertEqual(notices, [])

    def test_repro_a_substituted_plan_is_classified_review_only(self) -> None:
        klass, notices = attestation.run_classification(
            self.policy,
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=self.root,
            executed_plan_sha256=isolation.digest_bytes(b'{"commands": []}'),
        )
        self.assertEqual(klass, "review-only")
        self.assertTrue(any("command-plan-not-canonical" in notice for notice in notices), notices)

    def test_repro_a_candidate_that_changes_the_verifier_is_review_only(self) -> None:
        canonical = attestation.canonical_plan_digest(self.policy, self.root)
        content = self.dir / "content"
        scripts = content / "scripts/gov-attestation"
        for relative in attestation.VERIFIER_FILES:
            target = scripts / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((HERE / relative).read_bytes())
        # The candidate does not touch the verifier: merge-eligible is reachable.
        klass, notices = attestation.run_classification(
            self.policy,
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=content,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "merge-eligible", notices)
        # One changed byte in the deciding set makes the candidate review-only for
        # itself, the same asymmetry invariant 6 applies to policy (AT1392-R0-F1).
        (scripts / "consumer.py").write_text("# changed\n", encoding="utf-8")
        klass, notices = attestation.run_classification(
            self.policy,
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=content,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "review-only")
        self.assertTrue(any("verifier-divergent" in notice for notice in notices), notices)
        # An incomplete candidate verifier set is divergent too, never eligible.
        (scripts / "consumer.py").unlink()
        klass, notices = attestation.run_classification(
            self.policy,
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=content,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "review-only")
        self.assertTrue(any("verifier-incomplete" in notice for notice in notices), notices)

    def test_repro_candidate_and_review_only_demands_cannot_classify_as_eligible(self) -> None:
        canonical = attestation.canonical_plan_digest(self.policy, self.root)
        klass, _ = attestation.run_classification(
            self.policy,
            verifier_trust="candidate",
            verifier_root=self.root,
            content_root=self.root,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "review-only")
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["lane"]["protectedDemand"] = "review-only"
        path = self.dir / "pre-adoption-policy.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        klass, notices = attestation.run_classification(
            attestation.load_policy(path),
            verifier_trust="protected",
            verifier_root=self.root,
            content_root=self.root,
            executed_plan_sha256=canonical,
        )
        self.assertEqual(klass, "review-only")
        self.assertTrue(notices)

    def test_repro_an_unverifiable_canonical_plan_refuses_to_classify(self) -> None:
        """A verifier that cannot name its plan refuses instead of tolerating."""
        with self.assertRaises(attestation.ContractError) as raised:
            attestation.run_classification(
                self.policy,
                verifier_trust="protected",
                verifier_root=self.dir,
                content_root=self.root,
                executed_plan_sha256="sha256:" + "a" * 64,
            )
        self.assertEqual(raised.exception.code, "command-plan-unverifiable")


if __name__ == "__main__":
    unittest.main(verbosity=2)
