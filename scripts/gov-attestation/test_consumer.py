#!/usr/bin/env python3
"""Controls for the fail-closed consumer verifier.

The consumer is the refusal path a CI gate depends on, so every case here is
either an ordinary authorized success or a mismatch that must be refused with
its own code. A document that is valid but describes a different head, tree,
run, attempt, manifest, verifier pin or protected ref is exactly the stale or
substituted evidence the lane exists to reject.
"""
from __future__ import annotations

import copy
import io
import json
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402
import consumer  # noqa: E402
import isolation  # noqa: E402
from test_attestation import (  # noqa: E402
    CANONICAL_PLAN,
    HEAD,
    MANIFEST,
    PROTECTED_HEAD,
    TREE,
    VERIFIER,
    VERIFIER_PIN,
    base_document,
    forged_self_attested_document,
    review_only_document,
)


class ConsumerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.dir = Path(self._dir.name)

    def _write(self, document: dict) -> Path:
        path = self.dir / "attestation.json"
        path.write_text(json.dumps(document), encoding="utf-8")
        return path

    def _run(self, document: dict, **overrides: str) -> tuple[int, str]:
        path = self._write(document)
        argv = [
            "--attestation",
            str(path),
            "--expect-head",
            HEAD,
            "--expect-tree",
            TREE,
            "--expect-run",
            "20000000001",
            "--expect-attempt",
            "2",
            "--expect-manifest",
            MANIFEST,
            "--expect-verifier",
            VERIFIER,
            "--expect-protected-ref",
            "refs/heads/staging",
            # The verifier file-set digest the protected lane observed. A
            # merge-eligible demand without it is refused (AT1391-R0-F2).
            "--expect-verifier-files",
            VERIFIER_PIN,
            # The protected-ref head the lane observed for itself. A merge-eligible
            # demand without it is refused (AT1394-R0-F1).
            "--expect-protected-head",
            PROTECTED_HEAD,
        ]
        for key, value in overrides.items():
            argv.extend([f"--{key.replace('_', '-')}", value])
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = consumer.main(argv)
        return code, (stdout.getvalue() + stderr.getvalue()).strip()

    # --- ordinary authorized success ------------------------------------

    def test_control_a_merge_eligible_attestation_for_this_candidate_passes(self) -> None:
        code, output = self._run(base_document())
        self.assertEqual(code, consumer.EXIT_PASS, output)
        self.assertIn("attestation: PASS", output)

    def test_control_a_review_only_attestation_passes_review_only_verification(self) -> None:
        code, output = self._run(review_only_document(), require="review-only")
        self.assertEqual(code, consumer.EXIT_PASS, output)

    # --- the encoded identities are resolved against the real workflow ---

    def test_control_the_encoded_identities_resolve_against_the_real_workflow(self) -> None:
        """The consumer refuses nothing about a document that names the real job.

        `--workflow-root` defaults to this verifier's own checkout, which is the
        protected one in CI; the ordinary authorized document still passes.
        """
        code, output = self._run(base_document())
        self.assertEqual(code, consumer.EXIT_PASS, output)
        self.assertIn("merge-eligible", output)

    def test_repro_a_policy_naming_a_phantom_job_is_refused_before_the_document(self) -> None:
        """THE-3780 R3-1b: `#attestation-attestor` is a name, not a pipeline."""
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["protectedVerifierWorkflow"] = ".github/workflows/ci.yml#attestation-attestor"
        policy = self.dir / "phantom-job-policy.json"
        policy.write_text(json.dumps(raw), encoding="utf-8")
        code, output = self._run(base_document(), policy=str(policy))
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("workflow-identity-unresolvable", output)
        self.assertIn("attestation-lane", output)

    def test_repro_an_absent_protected_workflow_file_is_refused(self) -> None:
        code, output = self._run(base_document(), workflow_root=str(self.dir))
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("workflow-identity-missing", output)

    # --- refused substitutions ------------------------------------------

    def test_repro_a_forged_self_attested_document_is_refused(self) -> None:
        code, output = self._run(forged_self_attested_document())
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("candidate cannot verify itself", output)

    def test_repro_each_binding_mismatch_is_refused_with_its_own_code(self) -> None:
        cases = {
            "head-mismatch": ("--expect-head", "9" * 40),
            "tree-mismatch": ("--expect-tree", "9" * 40),
            "run-mismatch": ("--expect-run", "20000000002"),
            "attempt-mismatch": ("--expect-attempt", "3"),
            "manifest-mismatch": ("--expect-manifest", "sha256:" + "9" * 64),
            "verifier-pin-mismatch": ("--expect-verifier", "9" * 40),
            "protected-ref-mismatch": ("--expect-protected-ref", "refs/heads/main"),
        }
        for label, (flag, value) in cases.items():
            with self.subTest(case=label):
                argv = [
                    "--attestation",
                    str(self._write(base_document())),
                    "--expect-head",
                    HEAD,
                    "--expect-tree",
                    TREE,
                    "--expect-run",
                    "20000000001",
                    "--expect-attempt",
                    "2",
                    "--expect-manifest",
                    MANIFEST,
                    "--expect-verifier",
                    VERIFIER,
                    "--expect-protected-ref",
                    "refs/heads/staging",
                    "--expect-verifier-files",
                    VERIFIER_PIN,
                    flag,
                    value,
                ]
                stdout, stderr = io.StringIO(), io.StringIO()
                with redirect_stdout(stdout), redirect_stderr(stderr):
                    code = consumer.main(argv)
                output = stdout.getvalue() + stderr.getvalue()
                self.assertEqual(code, consumer.EXIT_FAIL, f"{label}: {output}")
                self.assertIn(label, output, f"{label}: refused for the wrong reason: {output}")

    def test_repro_merge_eligibility_without_a_verifier_pin_is_refused(self) -> None:
        """A commit pin is not a verifier pin (AT1391-R0-F2)."""
        document = base_document()
        path = self._write(document)
        argv = [
            "--attestation",
            str(path),
            "--expect-head",
            HEAD,
            "--expect-tree",
            TREE,
            "--expect-run",
            "20000000001",
            "--expect-attempt",
            "2",
            "--expect-manifest",
            MANIFEST,
            "--expect-verifier",
            VERIFIER,
            "--expect-protected-ref",
            "refs/heads/staging",
        ]
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = consumer.main(argv)
        output = stdout.getvalue() + stderr.getvalue()
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("verifier-pin-required", output)

    # --- AT1392-R0-F1: the executed plan must be the canonical plan ------

    def test_control_the_observed_canonical_plan_is_accepted(self) -> None:
        code, output = self._run(base_document(), expect_plan=CANONICAL_PLAN)
        self.assertEqual(code, consumer.EXIT_PASS, output)
        self.assertIn("merge-eligible", output)

    def test_repro_a_substituted_command_plan_is_refused(self) -> None:
        """The reproduced hole: a vacuous plan received a merge-eligible verdict.

        The document below is internally consistent and every record is PASS — it
        is exactly what the lane emitted for a substituted plan before this
        binding existed. It is now refused because the plan it names is not the
        plan the verifier checkout carries.
        """
        document = base_document()
        document["inputs"]["command_plan_sha256"] = isolation.digest_bytes(
            b'{"planVersion": 1, "commands": []}'
        )
        code, output = self._run(document)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("command-plan-not-canonical", output)
        self.assertNotIn("PASS", output)

    def test_repro_an_unverifiable_canonical_plan_is_refused(self) -> None:
        """A verifier checkout that carries no canonical plan refuses the demand.

        The identities still resolve here — the workflow file is real — so the
        refusal is the plan binding itself, not an earlier guard.
        """
        root = self.dir / "verifier"
        workflow = root / ".github/workflows/ci.yml"
        workflow.parent.mkdir(parents=True, exist_ok=True)
        workflow.write_bytes((HERE.parent.parent / ".github/workflows/ci.yml").read_bytes())
        code, output = self._run(base_document(), workflow_root=str(root))
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("command-plan-unverifiable", output)

    def test_repro_an_observed_plan_that_differs_is_refused(self) -> None:
        code, output = self._run(base_document(), expect_plan="sha256:" + "b" * 64)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("command-plan-mismatch", output)

    def test_control_review_only_evidence_is_accepted_for_what_it_ran(self) -> None:
        """Review-only evidence states what ran; it is not a merge claim.

        A substituted plan in a review-only document is accepted *as review-only*
        and refused for a merge-eligible demand, which is the whole difference the
        binding makes: the classification falls, the grade does not.
        """
        document = review_only_document()
        document["inputs"]["command_plan_sha256"] = isolation.digest_bytes(
            b'{"planVersion": 1, "commands": []}'
        )
        code, output = self._run(document, require="review-only")
        self.assertEqual(code, consumer.EXIT_PASS, output)
        code, output = self._run(document)
        self.assertEqual(code, consumer.EXIT_FAIL, output)

    def test_repro_a_substituted_verifier_file_set_is_refused(self) -> None:
        code, output = self._run(
            base_document(), expect_verifier_files="sha256:" + "e" * 64
        )
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("verifier-content-mismatch", output)

    def test_control_the_observed_verifier_file_set_is_accepted(self) -> None:
        code, output = self._run(base_document(), expect_verifier_files=VERIFIER_PIN)
        self.assertEqual(code, consumer.EXIT_PASS, output)

    def test_repro_a_stale_attestation_is_refused(self) -> None:
        document = base_document()
        document["created_at"] = "2025-01-01T00:00:00Z"
        document["attestation"]["verification"]["verified_at"] = "2025-01-01T00:00:00Z"
        document["execution"]["started_at"] = "2024-12-31T23:59:00Z"
        document["execution"]["completed_at"] = "2024-12-31T23:59:59Z"
        code, output = self._run(document)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("stale-attestation", output)

    def test_repro_review_only_evidence_cannot_satisfy_merge_verification(self) -> None:
        code, output = self._run(review_only_document())
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("not-merge-eligible", output)

    # --- AT1394-R0-F1: the observed protected head is an observation -----

    def test_repro_the_r0_adversary_foreign_observed_head_is_refused(self) -> None:
        """The reviewer's hostile case, preserved: exit 0 before this binding.

        Only `protected_ref_readback.observed_head_sha` changes, to a foreign
        40-hex SHA, and the caller-declared `verifier_checkout_ancestor` stays
        true. The document is otherwise the honest merge-eligible one, so a
        refusal here cannot come from an earlier guard.
        """
        document = base_document()
        document["attestation"]["verification"]["protected_ref_readback"]["observed_head_sha"] = "f" * 40
        self.assertIs(
            document["attestation"]["verification"]["protected_ref_readback"][
                "verifier_checkout_ancestor"
            ],
            True,
        )
        code, output = self._run(document)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("must equal verifier_checkout_sha", output)
        self.assertNotIn("attestation: PASS", output)

    def test_repro_an_observed_head_that_differs_from_the_observed_ref_head_is_refused(self) -> None:
        """A self-consistent document cannot substitute its own lineage.

        The document is valid here — its observed head equals its verifier
        checkout — and is still refused because the protected head the caller
        observed is a different commit.
        """
        code, output = self._run(base_document(), expect_protected_head="9" * 40)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("protected-head-mismatch", output)

    def test_repro_merge_eligibility_without_an_observed_protected_head_is_refused(self) -> None:
        path = self._write(base_document())
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = consumer.main(
                [
                    "--attestation",
                    str(path),
                    "--expect-head",
                    HEAD,
                    "--expect-tree",
                    TREE,
                    "--expect-run",
                    "20000000001",
                    "--expect-attempt",
                    "2",
                    "--expect-manifest",
                    MANIFEST,
                    "--expect-verifier",
                    VERIFIER,
                    "--expect-protected-ref",
                    "refs/heads/staging",
                    "--expect-verifier-files",
                    VERIFIER_PIN,
                ]
            )
        output = stdout.getvalue() + stderr.getvalue()
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("protected-head-required", output)

    def test_control_the_observed_protected_head_is_accepted(self) -> None:
        code, output = self._run(base_document(), expect_protected_head=PROTECTED_HEAD)
        self.assertEqual(code, consumer.EXIT_PASS, output)

    def test_repro_review_only_evidence_is_bound_to_the_observed_head_when_given(self) -> None:
        """Review-only is a class, not an exemption from the lineage binding."""
        document = review_only_document()
        code, output = self._run(document, require="review-only", expect_protected_head=PROTECTED_HEAD)
        self.assertEqual(code, consumer.EXIT_PASS, output)
        code, output = self._run(document, require="review-only", expect_protected_head="9" * 40)
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("protected-head-mismatch", output)

    # --- the narrow, self-removing bootstrap state -----------------------

    def test_repro_bootstrap_reports_blocked_while_the_protected_ref_lacks_policy(self) -> None:
        code, output = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/staging",
            protected_path_present="no",
        )
        self.assertEqual(code, consumer.EXIT_BLOCKED, output)
        self.assertIn("protected-policy-pending", output)

    def test_repro_bootstrap_closes_the_moment_the_protected_ref_carries_policy(self) -> None:
        code, output = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/staging",
            protected_path_present="yes",
        )
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("bootstrap-closed", output)

    def test_repro_an_encoded_bootstrap_ref_is_the_only_tolerated_one(self) -> None:
        code, output = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/main",
            protected_path_present="no",
        )
        self.assertEqual(code, consumer.EXIT_FAIL, output)
        self.assertIn("bootstrap-ref-not-encoded", output)

    def test_repro_a_merge_eligible_document_cannot_use_the_bootstrap_state(self) -> None:
        code, output = self._run(
            base_document(),
            bootstrap_ref="refs/heads/staging",
            protected_path_present="no",
        )
        self.assertEqual(code, consumer.EXIT_PASS, output)

    def test_repro_bootstrap_observation_reads_the_real_ref(self) -> None:
        """The bootstrap state is observed in git, not asserted by a flag."""
        repo = self.dir / "repo"
        repo.mkdir()
        self._git(repo, "init", "-q", "-b", "staging")
        self._git(repo, "config", "user.email", "factory@theorycloud.ai")
        self._git(repo, "config", "user.name", "theorycloud factory")
        (repo / "README.md").write_text("base\n", encoding="utf-8")
        self._git(repo, "add", "README.md")
        self._git(repo, "commit", "-q", "-m", "base")
        before = self._run(
            review_only_document(), bootstrap_ref="refs/heads/staging", repo=str(repo)
        )
        self.assertEqual(before[0], consumer.EXIT_BLOCKED, before[1])
        self.assertIn("protected-policy-pending", before[1])
        policy_path = repo / attestation.load_policy().bootstrap_requires_missing_path
        policy_path.parent.mkdir(parents=True, exist_ok=True)
        policy_path.write_text("{}\n", encoding="utf-8")
        self._git(repo, "add", "-A")
        self._git(repo, "commit", "-q", "-m", "policy")
        # A `--repo` is required for git observation; it defaults to the cwd.
        path = self._write(review_only_document())
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = consumer.main(
                [
                    "--attestation",
                    str(path),
                    "--expect-head",
                    HEAD,
                    "--expect-tree",
                    TREE,
                    "--expect-run",
                    "20000000001",
                    "--expect-attempt",
                    "2",
                    "--expect-manifest",
                    MANIFEST,
                    "--expect-verifier",
                    VERIFIER,
                    "--expect-protected-ref",
                    "refs/heads/staging",
                    "--bootstrap-ref",
                    "refs/heads/staging",
                    "--repo",
                    str(repo),
                ]
            )
        self.assertEqual(code, consumer.EXIT_FAIL, stdout.getvalue() + stderr.getvalue())
        self.assertIn("bootstrap-closed", stdout.getvalue() + stderr.getvalue())

    def test_repro_a_pull_request_checkout_observes_the_pinned_protected_commit(self) -> None:
        """A PR checkout has no local protected branch; the pinned commit is the observation.

        Reproduced in run 48313296983 (PR #1391): the lane had already pinned the
        protected commit it took the verifier from, but the consumer observed the
        bare ref name, found no local `refs/heads/staging`, and reported
        `bootstrap-unverified` for a genuine bootstrap. The authorised end state
        for an unreviewed trust policy is BLOCKED, not FAIL.
        """
        repo = self.dir / "pr-checkout"
        repo.mkdir()
        self._git(repo, "init", "-q", "-b", "work")
        self._git(repo, "config", "user.email", "factory@theorycloud.ai")
        self._git(repo, "config", "user.name", "theorycloud factory")
        (repo / "README.md").write_text("base\n", encoding="utf-8")
        self._git(repo, "add", "README.md")
        self._git(repo, "commit", "-q", "-m", "the protected ref's head")
        protected_head = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        # The candidate commit: no local branch refs are created for the protected
        # ref, exactly as `actions/checkout` leaves a pull request checkout.
        (repo / "candidate.txt").write_text("candidate\n", encoding="utf-8")
        self._git(repo, "add", "candidate.txt")
        self._git(repo, "commit", "-q", "-m", "the candidate")

        unobserved = self._run(
            review_only_document(), bootstrap_ref="refs/heads/staging", repo=str(repo)
        )
        self.assertEqual(unobserved[0], consumer.EXIT_FAIL, unobserved[1])
        self.assertIn("bootstrap-unverified", unobserved[1])

        observed = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/staging",
            protected_commit=protected_head,
            repo=str(repo),
        )
        self.assertEqual(observed[0], consumer.EXIT_BLOCKED, observed[1])
        self.assertIn("protected-policy-pending", observed[1])

    def test_control_the_pinned_commit_closes_the_bootstrap_once_it_carries_policy(self) -> None:
        repo = self.dir / "closed"
        repo.mkdir()
        self._git(repo, "init", "-q", "-b", "work")
        self._git(repo, "config", "user.email", "factory@theorycloud.ai")
        self._git(repo, "config", "user.name", "theorycloud factory")
        policy_path = attestation.load_policy().bootstrap_requires_missing_path
        target = repo / policy_path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text("{}\n", encoding="utf-8")
        self._git(repo, "add", "-A")
        self._git(repo, "commit", "-q", "-m", "the policy is already protected")
        protected_head = subprocess.run(
            ["git", "-C", str(repo), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
        ).stdout.strip()
        closed = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/staging",
            protected_commit=protected_head,
            repo=str(repo),
        )
        self.assertEqual(closed[0], consumer.EXIT_FAIL, closed[1])
        self.assertIn("bootstrap-closed", closed[1])

    def test_repro_an_unresolvable_pinned_commit_still_fails_closed(self) -> None:
        observed = self._run(
            review_only_document(),
            bootstrap_ref="refs/heads/staging",
            protected_commit="9" * 40,
            repo=str(self.dir),
        )
        self.assertEqual(observed[0], consumer.EXIT_FAIL, observed[1])
        self.assertIn("bootstrap-unverified", observed[1])

    def test_repro_an_absent_attestation_is_refused_not_treated_as_passing(self) -> None:
        stdout, stderr = io.StringIO(), io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            code = consumer.main(
                [
                    "--attestation",
                    str(self.dir / "missing.json"),
                    "--expect-head",
                    HEAD,
                    "--expect-tree",
                    TREE,
                    "--expect-run",
                    "20000000001",
                    "--expect-attempt",
                    "2",
                    "--expect-manifest",
                    MANIFEST,
                    "--expect-verifier",
                    VERIFIER,
                    "--expect-protected-ref",
                    "refs/heads/staging",
                ]
            )
        self.assertEqual(code, consumer.EXIT_FAIL)
        self.assertIn("attestation-missing", stdout.getvalue() + stderr.getvalue())

    def test_repro_an_unknown_requirement_never_passes(self) -> None:
        with self.assertRaises(SystemExit):
            with redirect_stderr(io.StringIO()):
                consumer.main(["--attestation", "x", "--expect-head", HEAD])

    def _git(self, repo: Path, *args: str) -> None:
        subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=True)


class SummaryTests(unittest.TestCase):
    def test_control_the_summary_carries_no_credential_or_email(self) -> None:
        summary = attestation.summarize(base_document())
        encoded = json.dumps(summary)
        self.assertNotIn("SYNTHETICCANA6RY", encoded)
        self.assertNotIn("@", encoded)

    def test_control_the_summary_names_the_observed_protected_head(self) -> None:
        """A reviewer compares the summarized lineage with the ref they checked."""
        summary = attestation.summarize(base_document())
        self.assertEqual(summary["protected_head_sha"], PROTECTED_HEAD)
        self.assertEqual(summary["protected_head_sha"], summary["verifier_checkout_sha"])

    def test_control_a_document_without_lineage_summarizes_no_observed_head(self) -> None:
        document = review_only_document()
        document["attestation"]["verification"].pop("protected_ref_readback")
        self.assertEqual(attestation.summarize(document)["protected_head_sha"], "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
