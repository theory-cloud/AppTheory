#!/usr/bin/env python3
"""Controls for the isolated execution producer and the protected attester.

The F1 finding is that collectors execute candidate-tree commands with ambient
steward-host authority. These controls prove the producer's answer to that:
the executed bytes are the committed tree, the child environment is an
allowlist rather than a copy, a host home or container socket is refused rather
than relied upon, and the sentinel facts recorded in the bundle are probed.

They also prove the attester's trust decision: candidate verifier code produces
review-only evidence, and only a protected verifier checkout with a
`refs/pull/<n>/head` source can produce a merge-eligible attestation.
"""
from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from unittest import mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import attestation  # noqa: E402
import attester  # noqa: E402
import isolation  # noqa: E402
import producer  # noqa: E402

ORIGIN = Path(__file__).resolve().parents[2]


def git(repo: Path, *args: str) -> str:
    result = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=False)
    if result.returncode != 0:
        raise AssertionError(result.stderr.decode("utf-8", "replace"))
    return result.stdout.decode("utf-8").strip()


def run_main(module, argv: list[str]) -> tuple[int, str]:
    stdout, stderr = io.StringIO(), io.StringIO()
    with redirect_stdout(stdout), redirect_stderr(stderr):
        code = module.main(argv)
    return code, (stdout.getvalue() + stderr.getvalue()).strip()


class PlanValidationTests(unittest.TestCase):
    def test_control_the_tracked_plan_is_valid_and_digest_bound(self) -> None:
        plan = isolation.load_plan(HERE / "plan" / "attestation-reference.json")
        self.assertEqual(plan["id"], "attestation-reference")
        self.assertGreaterEqual(len(plan["commands"]), 3)
        gates = {command["gate"] for command in plan["commands"]}
        self.assertIn("attestation-contract", gates)
        self.assertIn("run-readback", gates)
        # The plan must stay self-contained: the exported workspace has no git
        # metadata, no network and no home directory to consult.
        for command in plan["commands"]:
            self.assertFalse(
                any("evidence/check-policy" in item or "verify-gate" in item for item in command["argv"]),
                f"{command['gate']}: the plan must not depend on repository metadata",
            )

    def test_repro_an_undeclared_plan_key_is_refused(self) -> None:
        plan = json.loads((HERE / "plan" / "attestation-reference.json").read_text())
        plan["allowNetwork"] = True
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.plan_errors(plan)
        self.assertEqual(caught.exception.code, "plan-unknown-key")

    def test_repro_a_shell_routed_command_is_refused(self) -> None:
        plan = {
            "planVersion": 1,
            "id": "shell-plan",
            "toolchainLock": ["go.mod"],
            "commands": [{"gate": "g", "profile": "default", "argv": ["sh", "-c", "true"]}],
        }
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.plan_errors(plan)
        self.assertEqual(caught.exception.code, "plan-invalid")

    def test_repro_a_duplicate_gate_profile_is_refused(self) -> None:
        plan = {
            "planVersion": 1,
            "id": "duplicate-plan",
            "toolchainLock": ["go.mod"],
            "commands": [
                {"gate": "g", "profile": "default", "argv": ["true"]},
                {"gate": "g", "profile": "default", "argv": ["false"]},
            ],
        }
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.plan_errors(plan)
        self.assertEqual(caught.exception.code, "plan-invalid")


class EnvironmentIsolationTests(unittest.TestCase):
    def test_control_the_child_environment_is_an_allowlist(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp) / "home"
            env = isolation.sanitized_env(home, Path(tmp) / "tmp")
        self.assertEqual(
            isolation.env_violations(env, Path("/nonexistent"), Path(tmp).resolve()), []
        )
        self.assertNotIn("AWS_ACCESS_KEY_ID", env)
        self.assertNotIn("GITHUB_TOKEN", env)

    def test_repro_a_planted_credential_sentinel_never_reaches_the_child(self) -> None:
        planted = {
            "AWS_ACCESS_KEY_ID": "SYNTHETICCANA6RY-AKID",
            "AWS_SECRET_ACCESS_KEY": "SYNTHETICCANA6RY-SECRET",
            "GITHUB_TOKEN": "SYNTHETICCANA6RY-TOKEN",
            "SSH_AUTH_SOCK": "/tmp/SYNTHETICCANA6RY-agent.sock",
            "DOCKER_HOST": "unix:///var/run/docker.sock",
        }
        saved = {key: os.environ.get(key) for key in planted}
        try:
            os.environ.update(planted)
            with tempfile.TemporaryDirectory() as tmp:
                home = Path(tmp) / "home"
                env = isolation.sanitized_env(home, Path(tmp) / "tmp")
            encoded = json.dumps(env)
            for key in planted:
                self.assertNotIn(key, env)
            self.assertNotIn("SYNTHETICCANA6RY", encoded)
            self.assertNotIn("docker.sock", encoded)
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

    def test_repro_environment_violations_are_named(self) -> None:
        host_home = Path("/home/somebody")
        env = {
            "AWS_SECRET_ACCESS_KEY": "x",
            "GITHUB_TOKEN": "y",
            "HOME": "/home/somebody",
            "DOCKER_HOST": "unix:///var/run/docker.sock",
            "AWS_SHARED_CREDENTIALS_FILE": "/home/somebody/.aws/credentials",
        }
        violations = isolation.env_violations(env, host_home)
        joined = " | ".join(violations)
        self.assertIn("AWS_SECRET_ACCESS_KEY", joined)
        self.assertIn("GITHUB_TOKEN", joined)
        self.assertIn("points at host state", joined)
        self.assertIn("container socket", joined)

    def test_control_a_ci_workspace_under_the_runner_home_is_accepted(self) -> None:
        """A GitHub runner's workspace lives under $HOME; that is not host state."""
        runner_home = Path("/home/runner")
        workspace = Path("/home/runner/work/_temp/apptheory-attestation/work/run-1")
        env = isolation.sanitized_env(workspace / ".home", workspace / ".tmp")
        self.assertEqual(isolation.env_violations(env, runner_home, workspace), [])

    def test_repro_a_child_home_outside_the_workspace_is_refused(self) -> None:
        workspace = Path("/home/runner/work/_temp/work/run-1")
        env = isolation.sanitized_env(Path("/home/runner"), workspace / ".tmp")
        violations = isolation.env_violations(env, Path("/home/runner"), workspace)
        self.assertIn("HOME is outside the execution workspace", violations)


class MountIsolationTests(unittest.TestCase):
    def test_repro_a_container_socket_mount_is_refused(self) -> None:
        violations = isolation.mount_violations(
            ["/var/run/docker.sock:/var/run/docker.sock"], Path("/home/somebody")
        )
        self.assertTrue(any("container socket" in item for item in violations))

    def test_repro_a_host_home_mount_is_refused(self) -> None:
        violations = isolation.mount_violations(
            ["/home/somebody:/home/somebody:rw"], Path("/home/somebody")
        )
        self.assertTrue(any("host home" in item for item in violations))

    def test_control_an_ordinary_read_only_workspace_mount_is_allowed(self) -> None:
        self.assertEqual(
            isolation.mount_violations(["/tmp/work:/var/task:ro"], Path("/home/somebody")), []
        )


class WorkspaceTests(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.root = Path(self._dir.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "staging")
        git(self.repo, "config", "user.email", "factory@theorycloud.ai")
        git(self.repo, "config", "user.name", "theorycloud factory")
        (self.repo / "go.mod").write_text("module example\n\ntoolchain go1.27.4\n", encoding="utf-8")
        (self.repo / "data.txt").write_text("v1\n", encoding="utf-8")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "base")
        self.base = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "candidate")
        (self.repo / "data.txt").write_text("v2\n", encoding="utf-8")
        git(self.repo, "commit", "-q", "-am", "candidate change")
        self.head = git(self.repo, "rev-parse", "HEAD")

    def test_repro_the_host_home_cannot_be_the_workspace(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.prepare_workspace(
                Path(os.path.expanduser("~")), Path(os.path.expanduser("~")),
                repo=self.repo, head_sha=self.head,
            )
        self.assertEqual(caught.exception.code, "workspace-in-host-home")

    def test_repro_the_checkout_cannot_be_the_workspace(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.prepare_workspace(
                self.repo, Path(os.path.expanduser("~")), repo=self.repo, head_sha=self.head
            )
        self.assertEqual(caught.exception.code, "workspace-in-checkout")

    def test_repro_the_executed_bytes_are_the_committed_tree_not_the_worktree(self) -> None:
        (self.repo / "data.txt").write_text("dirty-uncommitted\n", encoding="utf-8")
        workspace, _home, _logs = isolation.prepare_workspace(
            self.root / "work", Path(os.path.expanduser("~")), repo=self.repo, head_sha=self.head
        )
        self.assertEqual((workspace / "data.txt").read_text(encoding="utf-8"), "v2\n")
        self.assertFalse((workspace / ".git").exists())

    def test_repro_an_unbound_source_sha_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.export_tree(self.repo, "main", self.root / "dest")
        self.assertEqual(caught.exception.code, "source-unbound")

    def test_control_the_export_keeps_the_executable_bit(self) -> None:
        """The exported bytes keep the one mode fact a commit carries.

        A member is written by the loop that validated it, so the executable bit
        has to survive that loop rather than being assumed from an extract-all.
        """
        script = self.repo / "run.sh"
        script.write_text("#!/bin/sh\ntrue\n", encoding="utf-8")
        script.chmod(0o755)
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-am", "add an executable")
        head = git(self.repo, "rev-parse", "HEAD")
        destination = self.root / "exec-export"
        destination.mkdir()
        isolation.export_tree(self.repo, head, destination)
        exported = destination / "run.sh"
        self.assertTrue(exported.is_file())
        self.assertTrue(os.access(exported, os.X_OK), oct(exported.stat().st_mode))
        self.assertEqual(exported.read_text(encoding="utf-8"), "#!/bin/sh\ntrue\n")

    def test_repro_an_archive_member_that_is_a_link_is_refused(self) -> None:
        """A member name is commit-controlled input; only files and directories pass.

        The refusal is what lets the export write each member explicitly, so a
        link entry must never be followed into the workspace.
        """
        (self.repo / "target.txt").write_text("outside\n", encoding="utf-8")
        os.symlink("target.txt", self.repo / "link.txt")
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-am", "add a symlink")
        head = git(self.repo, "rev-parse", "HEAD")
        destination = self.root / "link-export"
        destination.mkdir()
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.export_tree(self.repo, head, destination)
        self.assertEqual(caught.exception.code, "source-unbound")
        self.assertIn("not a regular file or directory", caught.exception.message)


class ProducerAttesterEndToEndTests(unittest.TestCase):
    """The producer/attester/consumer chain, on a fixture that carries a verifier.

    A merge-eligible attestation now requires two things the fixture has to *have*,
    not assert: the canonical plan the verifier names is the plan that ran, and the
    candidate's deciding verifier file set is the verifier's own (AT1392-R0-F1).
    So the fixture builds a verifier checkout whose file set is this repository's
    verifier with one substituted plan, and a content checkout that carries the
    same file set — which is what a pull request that does not touch the verifier
    looks like. The controls that need divergence or substitution perturb exactly
    one of those two facts.
    """

    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        self.root = Path(self._dir.name)
        self.verifier = self.root / "verifier"
        self.repo = self.root / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q", "-b", "staging")
        git(self.repo, "config", "user.email", "factory@theorycloud.ai")
        git(self.repo, "config", "user.name", "theorycloud factory")
        (self.repo / "go.mod").write_text("module example\n\ntoolchain go1.27.4\n", encoding="utf-8")
        (self.repo / "data.txt").write_text("v1\n", encoding="utf-8")
        self.plan = self.root / "plan.json"
        plan = {
            "planVersion": 1,
            "id": "isolation-reference",
            "toolchainLock": ["go.mod"],
            "commands": [
                {
                    "gate": "source-binding",
                    "profile": "default",
                    "argv": [
                        "python3",
                        "-c",
                        "import pathlib,sys;sys.exit(0 if pathlib.Path('data.txt').read_text()=='v2\\n' else 9)",
                    ],
                },
                {
                    "gate": "credentials-absent",
                    "profile": "default",
                    "argv": [
                        "python3",
                        "-c",
                        "import os,sys;sys.exit(0 if 'AWS_SECRET_ACCESS_KEY' not in os.environ and 'GITHUB_TOKEN' not in os.environ else 7)",
                    ],
                },
            ],
        }
        self.plan.write_text(json.dumps(plan), encoding="utf-8")
        # A verifier checkout that decides with this repository's verifier files,
        # except for the canonical plan, which is the fixture's own. The content
        # checkout carries the same set: a candidate that does not change the
        # verifier is the ordinary authorized case.
        self.verifier_scripts = self.verifier / "scripts/gov-attestation"
        verifier_scripts = self.verifier_scripts
        for relative in attestation.VERIFIER_FILES:
            target = verifier_scripts / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            if relative == attestation.CANONICAL_PLAN_RELATIVE:
                target.write_text(self.plan.read_text(encoding="utf-8"), encoding="utf-8")
            else:
                target.write_bytes((HERE / relative).read_bytes())
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        raw["canonicalPlan"]["path"] = attestation.CANONICAL_PLAN_PATH
        raw["canonicalPlan"]["sha256"] = isolation.digest_bytes(self.plan.read_bytes())
        (verifier_scripts / "attestation-policy.json").write_text(
            json.dumps(raw, indent=2) + "\n", encoding="utf-8"
        )
        self.policy = verifier_scripts / "attestation-policy.json"
        # The verifier checkout is the checkout whose workflow the policy names, so
        # the encoded identities resolve against a file that really declares that
        # job rather than against a name (THE-3780 R3-1b).
        workflow = self.verifier / ".github/workflows/ci.yml"
        workflow.parent.mkdir(parents=True, exist_ok=True)
        workflow.write_bytes((HERE.parent.parent / ".github/workflows/ci.yml").read_bytes())
        self.verifier_pin = attestation.verifier_file_set_digest(verifier_scripts)
        # The content checkout carries the identical verifier file set.
        content_scripts = self.repo / "scripts/gov-attestation"
        for relative in attestation.VERIFIER_FILES:
            target = content_scripts / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes((verifier_scripts / relative).read_bytes())
        git(self.repo, "add", "-A")
        git(self.repo, "commit", "-q", "-m", "base")
        self.staging = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "candidate")
        (self.repo / "data.txt").write_text("v2\n", encoding="utf-8")
        git(self.repo, "commit", "-q", "-am", "candidate change")
        self.head = git(self.repo, "rev-parse", "HEAD")
        self.tree = git(self.repo, "rev-parse", "HEAD^{tree}")
        self.out = self.root / "bundle"

    def _produce(self, **extra: str) -> tuple[int, str]:
        argv = [
            "--plan",
            str(self.plan),
            "--out",
            str(self.out),
            "--repo",
            str(self.repo),
            "--workspace-root",
            str(self.root / "work"),
            "--ref",
            "refs/pull/7/head",
            "--event",
            "pull_request",
            "--verifier-checkout",
            self.staging,
            "--canonical-plan-root",
            str(self.verifier),
            "--run-id",
            "424242",
        ]
        for key, value in extra.items():
            argv.extend([f"--{key.replace('_', '-')}", value])
        return run_main(producer, argv)

    def _readback(self, event: str = "pull_request", ref: str = "refs/pull/7/head",
                  manifest: str | None = None) -> Path:
        bundle = json.loads((self.out / "execution.json").read_text(encoding="utf-8"))
        readback = {
            "repo": "theory-cloud/AppTheory",
            "run_id": "424242",
            "run_attempt": 1,
            "event_name": event,
            "ref": ref,
            "head_sha": self.head,
            "tree_sha": self.tree,
            "artifact_manifest_sha256": manifest or bundle["artifact"]["manifest_sha256"],
            "verifier_checkout_sha": self.staging,
            "protected_ref": "refs/heads/staging",
            "protected_ref_head_sha": self.staging,
            "artifacts": [
                {
                    "name": "execution-bundle",
                    "digest": bundle["artifact"]["manifest_sha256"],
                    "size": 1,
                }
            ],
        }
        path = self.root / "readback.json"
        path.write_text(json.dumps(readback), encoding="utf-8")
        return path

    def _pre_adoption_policy(self) -> Path:
        """A copy of the encoded policy in its pre-adoption (review-only) state.

        The shipped policy adopts the protected demand (THE-3780 R3-1b). The
        pre-adoption state is what a protected verifier reads while the branch
        that adopts the policy is still a pull request, so the review-only
        verdict is proved against a temporary copy of the old demand rather than
        by keeping the tracked policy switched off.
        """
        raw = json.loads(self.policy.read_text(encoding="utf-8"))
        raw["lane"]["protectedDemand"] = "review-only"
        path = self.root / "pre-adoption-policy.json"
        path.write_text(json.dumps(raw), encoding="utf-8")
        return path

    def _attester_argv(self, readback: Path, trust: str) -> list[str]:
        return [
            "--bundle",
            str(self.out),
            "--readback",
            str(readback),
            "--verifier-trust",
            trust,
            "--out",
            str(self.root / "attested"),
            "--repo",
            str(self.repo),
            # The verifier file-set digest the lane observes from the protected
            # ref. The attester recomputes it over the verifier root it is given
            # and refuses a mismatch (AT1391-R0-F2).
            "--verifier-pin",
            self.verifier_pin,
            # The deciding verifier checkout: the canonical plan is resolved here,
            # never from the candidate's copy (AT1392-R0-F1).
            "--verifier-root",
            str(self.verifier),
            "--policy",
            str(self.policy),
        ]

    def _attest(self, readback: Path, trust: str, **overrides: str) -> tuple[int, str]:
        argv = self._attester_argv(readback, trust)
        for key, value in overrides.items():
            flag = f"--{key.replace('_', '-')}"
            if flag in argv:
                argv[argv.index(flag) + 1] = value
            else:
                argv.extend([flag, value])
        return run_main(attester, argv)

    def _consumer(
        self, document: Path, require: str, plan_digest: str | None = None
    ) -> tuple[int, str]:
        import consumer

        return run_main(
            consumer,
            [
                "--attestation",
                str(document),
                "--expect-head",
                self.head,
                "--expect-tree",
                self.tree,
                "--expect-run",
                "424242",
                "--expect-attempt",
                "1",
                "--expect-manifest",
                json.loads((self.out / "execution.json").read_text(encoding="utf-8"))["artifact"][
                    "manifest_sha256"
                ],
                "--expect-verifier",
                self.staging,
                "--expect-protected-ref",
                "refs/heads/staging",
                "--expect-verifier-files",
                self.verifier_pin,
                # The protected-ref head this lane observed for itself, passed the
                # same way run-lane.sh passes it: a merge-eligible demand names the
                # observation, not the document's own claim (AT1394-R0-F1).
                "--expect-protected-head",
                self.staging,
                "--expect-plan",
                plan_digest or isolation.digest_bytes(self.plan.read_bytes()),
                "--policy",
                str(self.policy),
                "--workflow-root",
                str(self.verifier),
                "--require",
                require,
            ],
        )

    def test_control_the_isolated_execution_produces_a_valid_review_only_attestation(self) -> None:
        code, output = self._produce()
        self.assertEqual(code, 0, output)
        document = json.loads((self.out / "attestation.json").read_text(encoding="utf-8"))
        policy = attestation.load_policy()
        self.assertEqual(attestation.document_errors(document, policy), [])
        self.assertFalse(document["acceptance"]["merge_eligible"])
        self.assertEqual(document["producer"]["trust_class"], "isolated_local")
        self.assertEqual(
            [record["status"] for record in document["records"]], ["PASS", "PASS"]
        )

    def test_repro_the_recorded_isolation_facts_report_no_host_home_or_socket(self) -> None:
        code, output = self._produce()
        self.assertEqual(code, 0, output)
        bundle = json.loads((self.out / "execution.json").read_text(encoding="utf-8"))
        sentinels = bundle["execution"]["isolation"]
        self.assertFalse(sentinels["hostHomeMounted"], sentinels)
        self.assertFalse(sentinels["hostSocketMounted"], sentinels)
        self.assertTrue(sentinels["freshWorkspace"])
        self.assertEqual(
            bundle["execution"]["runner"]["host_socket_mounted"],
            sentinels["hostSocketMounted"],
        )

    def test_repro_a_failing_plan_command_produces_a_fail_record_and_a_nonzero_exit(self) -> None:
        plan = json.loads(self.plan.read_text(encoding="utf-8"))
        plan["commands"].append(
            {"gate": "unreachable-dependency", "profile": "default", "argv": ["python3", "-c", "raise SystemExit(3)"]}
        )
        self.plan.write_text(json.dumps(plan), encoding="utf-8")
        code, output = self._produce()
        self.assertEqual(code, 1, output)
        document = json.loads((self.out / "attestation.json").read_text(encoding="utf-8"))
        statuses = {record["gate"]: record["status"] for record in document["records"]}
        self.assertEqual(statuses["unreachable-dependency"], "FAIL")
        self.assertFalse(document["acceptance"]["merge_eligible"])

    def test_control_the_adopted_protected_attester_issues_a_merge_eligible_attestation(self) -> None:
        """THE-3780 R3-1b: the shipped policy adopts the protected demand.

        A protected verifier reading the tracked policy now answers a
        merge-eligible demand, and the consumer accepts the document for
        `--require merge-eligible`. This is the behaviour the pre-adoption policy
        could not reach at all.
        """
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        payload = json.loads(document.read_text(encoding="utf-8"))
        self.assertTrue(payload["acceptance"]["merge_eligible"], payload["acceptance"])
        self.assertEqual(payload["producer"]["trust_class"], "protected_attestation_workflow")
        self.assertEqual(payload["producer"]["workflow"], ".github/workflows/ci.yml#attestation-lane")
        self.assertEqual(payload["producer"]["job_id"], "attestation-lane")
        self.assertTrue(attestation.document_errors(payload, attestation.load_policy()) == [])
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 0, output)

    def test_repro_a_pre_adoption_protected_policy_stays_review_only(self) -> None:
        """The blocker reproduced: with `lane.protectedDemand: review-only` the
        protected verifier cannot issue a merge-eligible verdict, even though it
        verified the run. Adoption is the encoding, not the verifier's origin."""
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(
            self._readback(), "protected", policy=str(self._pre_adoption_policy())
        )
        self.assertEqual(code, 0, output)
        document = json.loads(
            (self.root / "attested" / "attestation.json").read_text(encoding="utf-8")
        )
        self.assertFalse(document["acceptance"]["merge_eligible"])
        self.assertEqual(document["producer"]["trust_class"], "protected_attestation_workflow")
        self.assertTrue(document["attestation"]["verification"]["verified"])
        self.assertIn("does not adopt a merge-eligible demand", document["acceptance"]["reason"])
        code, output = self._consumer(self.root / "attested" / "attestation.json", "merge-eligible")
        self.assertEqual(code, 1, output)
        code, output = self._consumer(self.root / "attested" / "attestation.json", "review-only")
        self.assertEqual(code, 0, output)

    def test_repro_local_runner_evidence_can_never_be_merge_eligible(self) -> None:
        code, output = self._produce()
        self.assertEqual(code, 0, output)
        # Even under the adopted policy a local runner cannot be eligible: the
        # refusal is about the runner class, which the contract checks itself,
        # so it survives the adoption switch rather than living behind it.
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 1, output)
        self.assertIn("protected runner kind required", output)

    def test_repro_candidate_verifier_code_can_only_produce_review_only_evidence(self) -> None:
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(self._readback(), "candidate")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        payload = json.loads(document.read_text(encoding="utf-8"))
        self.assertFalse(payload["acceptance"]["merge_eligible"])
        self.assertFalse(payload["attestation"]["verification"]["verified"])
        code, output = self._consumer(document, "review-only")
        self.assertEqual(code, 0, output)
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 1, output)

    def test_repro_dispatch_evidence_cannot_be_merge_eligible(self) -> None:
        code, output = self._produce(
            ref="refs/heads/candidate", event="workflow_dispatch",
            runner_kind="fresh_ci_container",
        )
        self.assertEqual(code, 0, output)
        readback = self._readback(event="workflow_dispatch", ref="refs/heads/candidate")
        code, output = self._attest(readback, "protected")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        self.assertFalse(
            json.loads(document.read_text(encoding="utf-8"))["acceptance"]["merge_eligible"]
        )
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 1, output)

    def test_repro_a_verifier_pin_mismatch_refuses_the_protected_attestation(self) -> None:
        """The lane's observation and the attester's own files must agree."""
        self.assertEqual(self._produce(runner_kind="fresh_ci_container")[0], 0)
        code, output = self._attest(
            self._readback(), "protected", verifier_pin="sha256:" + "f" * 64
        )
        self.assertEqual(code, 1, output)
        self.assertIn("verifier-pin-mismatch", output)

    def test_repro_a_protected_attestation_without_a_pin_is_refused(self) -> None:
        self.assertEqual(self._produce(runner_kind="fresh_ci_container")[0], 0)
        code, output = self._attest(self._readback(), "protected", verifier_pin="")
        self.assertEqual(code, 1, output)
        self.assertIn("verifier-pin-missing", output)

    def test_control_the_issued_attestation_names_the_verifier_file_set(self) -> None:
        self.assertEqual(self._produce(runner_kind="fresh_ci_container")[0], 0)
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        document = json.loads((self.root / "attested" / "attestation.json").read_text(encoding="utf-8"))
        verifier = document["attestation"]["verification"]["verifier"]
        self.assertEqual(verifier, "apptheory-attestation-lane@protected:" + self.verifier_pin)
        self.assertRegex(verifier, r"^apptheory-attestation-lane@protected:sha256:[a-f0-9]{64}$")

    def test_repro_a_substituted_artifact_manifest_is_refused_before_attestation(self) -> None:
        self.assertEqual(self._produce()[0], 0)
        readback = self._readback(manifest="sha256:" + "9" * 64)
        code, output = self._attest(readback, "protected")
        self.assertEqual(code, 1, output)
        self.assertIn("manifest-mismatch", output)

    def test_repro_the_producer_refuses_to_name_its_own_head_as_verifier(self) -> None:
        code, output = run_main(
            producer,
            [
                "--plan",
                str(self.plan),
                "--out",
                str(self.out),
                "--repo",
                str(self.repo),
                "--workspace-root",
                str(self.root / "work"),
                "--ref",
                "refs/pull/7/head",
                "--event",
                "pull_request",
                "--verifier-checkout",
                self.head,
                "--run-id",
                "424243",
            ],
        )
        self.assertEqual(code, 1, output)
        self.assertIn("verifier-self", output)


    # --- AT1392-R0-F1: the executed plan must be the canonical plan ------

    def _substituted_plan(self) -> Path:
        """A vacuous plan: one command that exits 0 without proving anything."""
        path = self.root / "vacuous-plan.json"
        path.write_text(
            json.dumps(
                {
                    "planVersion": 1,
                    "id": "attestation-vacuous",
                    "toolchainLock": ["go.mod"],
                    "commands": [
                        {
                            "gate": "vacuous-gate",
                            "profile": "default",
                            "argv": ["python3", "-c", "import sys; sys.exit(0)"],
                            "timeoutSeconds": 60,
                        }
                    ],
                }
            ),
            encoding="utf-8",
        )
        return path

    def test_repro_a_substituted_plan_is_never_merge_eligible(self) -> None:
        """The reproduced hole, end to end, with the protected verifier in place.

        Before this binding the identical chain emitted `merge_eligible: true` for
        this run — a vacuous plan, one trivially-passing gate, every identity and
        manifest field satisfied. It is now a truthful review-only document, and a
        merge-eligible demand refuses it.
        """
        vacuous = self._substituted_plan()
        code, output = run_main(
            producer,
            [
                "--plan",
                str(vacuous),
                "--out",
                str(self.out),
                "--repo",
                str(self.repo),
                "--workspace-root",
                str(self.root / "work"),
                "--ref",
                "refs/pull/7/head",
                "--event",
                "pull_request",
                "--verifier-checkout",
                self.staging,
                "--canonical-plan-root",
                str(self.verifier),
                "--runner-kind",
                "fresh_ci_container",
                "--run-id",
                "424242",
            ],
        )
        self.assertEqual(code, 0, output)
        manifest = json.loads((self.out / "execution.json").read_text(encoding="utf-8"))
        self.assertFalse(manifest["plan"]["canonical"], manifest["plan"])
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        payload = json.loads(document.read_text(encoding="utf-8"))
        self.assertFalse(payload["acceptance"]["merge_eligible"], payload["acceptance"])
        self.assertIn("command-plan-not-canonical", payload["acceptance"]["reason"])
        self.assertTrue(payload["attestation"]["verification"]["verified"])
        observed = isolation.digest_bytes(vacuous.read_bytes())
        code, output = self._consumer(document, "merge-eligible", plan_digest=observed)
        self.assertEqual(code, 1, output)
        self.assertIn("command-plan-not-canonical", output)
        # A caller that observed a different plan than the document names is
        # refused before the demand is even considered.
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 1, output)
        self.assertIn("command-plan-mismatch", output)
        code, output = self._consumer(document, "review-only", plan_digest=observed)
        self.assertEqual(code, 0, output)

    def test_repro_without_the_binding_the_substituted_plan_would_be_eligible(self) -> None:
        """The old verifier's predicate, reproduced: the hole was real.

        Patching out exactly the two new comparisons reproduces the pre-change
        acceptance path over the same run, and the document it produces is
        merge-eligible. That is the failing-first half of this control: the run
        below is one the fixed verifier refuses to grade.
        """
        vacuous = self._substituted_plan()
        code, output = run_main(
            producer,
            [
                "--plan",
                str(vacuous),
                "--out",
                str(self.out),
                "--repo",
                str(self.repo),
                "--workspace-root",
                str(self.root / "work"),
                "--ref",
                "refs/pull/7/head",
                "--event",
                "pull_request",
                "--verifier-checkout",
                self.staging,
                "--canonical-plan-root",
                str(self.verifier),
                "--runner-kind",
                "fresh_ci_container",
                "--run-id",
                "424242",
            ],
        )
        self.assertEqual(code, 0, output)
        with mock.patch.object(attestation, "plan_binding_errors", return_value=[]), mock.patch.object(
            attestation, "verifier_divergence", return_value=""
        ):
            code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        payload = json.loads((self.root / "attested/attestation.json").read_text(encoding="utf-8"))
        self.assertTrue(
            payload["acceptance"]["merge_eligible"],
            "the pre-change predicate did not reproduce the hole; the repro is not a repro",
        )
        # And the same document still names the substituted plan, so the difference
        # between the two verifiers is the binding and nothing else.
        self.assertNotEqual(payload["inputs"]["command_plan_sha256"], self._canonical_plan_digest())

    def _canonical_plan_digest(self) -> str:
        return isolation.digest_bytes(self.plan.read_bytes())

    def test_control_the_manifest_records_the_canonical_plan_binding(self) -> None:
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        manifest = json.loads((self.out / "execution.json").read_text(encoding="utf-8"))
        self.assertTrue(manifest["plan"]["canonical"], manifest["plan"])
        self.assertEqual(manifest["plan"]["canonical_sha256"], self._canonical_plan_digest())
        self.assertEqual(manifest["plan"]["sha256"], self._canonical_plan_digest())

    def test_repro_the_producer_refuses_when_the_verifier_cannot_name_its_plan(self) -> None:
        planless = self.root / "verifier-without-plan/scripts/gov-attestation"
        planless.mkdir(parents=True)
        (planless / "attestation-policy.json").write_bytes(self.policy.read_bytes())
        code, output = self._produce(canonical_plan_root=str(self.root / "verifier-without-plan"))
        self.assertEqual(code, 1, output)
        self.assertIn("command-plan-unverifiable", output)
        # Nothing executed: a run that cannot be bound to a canonical plan does not
        # produce records that could later be read as evidence.
        self.assertFalse((self.out / "records").exists())
        # A verifier checkout with no encoded policy at all refuses too, rather
        # than falling back to this producer's own policy.
        bare = self.root / "verifier-without-policy"
        (bare / "scripts/gov-attestation").mkdir(parents=True)
        code, output = self._produce(canonical_plan_root=str(bare))
        self.assertEqual(code, 1, output)
        self.assertIn("policy-missing", output)

    def test_repro_a_candidate_that_changes_the_verifier_is_review_only(self) -> None:
        """Invariant 6, applied to the verifier file set rather than the policy.

        A merge-eligible verdict says the *protected* verifier decided this run. A
        candidate that changes the deciding files is review-only for itself, so the
        verifier it would install is never the verifier that authorized it.
        """
        changed = self.repo / "scripts/gov-attestation/consumer.py"
        changed.write_text("# candidate change\n", encoding="utf-8")
        git(self.repo, "commit", "-q", "-am", "change the verifier")
        self.head = git(self.repo, "rev-parse", "HEAD")
        self.tree = git(self.repo, "rev-parse", "HEAD^{tree}")
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        payload = json.loads(document.read_text(encoding="utf-8"))
        self.assertFalse(payload["acceptance"]["merge_eligible"], payload["acceptance"])
        self.assertIn("verifier-divergent", payload["acceptance"]["reason"])
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 1, output)

    def test_control_the_same_run_with_an_unchanged_verifier_stays_eligible(self) -> None:
        """The paired success for the control above: only the divergence differs."""
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        payload = json.loads((self.root / "attested/attestation.json").read_text(encoding="utf-8"))
        self.assertTrue(payload["acceptance"]["merge_eligible"], payload["acceptance"])

    def test_repro_a_document_that_contradicts_its_own_bundle_is_refused(self) -> None:
        """The document's plan digest is not a free field beside the manifest."""
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        document_path = self.out / "attestation.json"
        payload = json.loads(document_path.read_text(encoding="utf-8"))
        payload["inputs"]["command_plan_sha256"] = isolation.digest_bytes(
            b'{"planVersion": 1, "commands": []}'
        )
        document_path.write_text(json.dumps(payload), encoding="utf-8")
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 1, output)
        self.assertIn("command-plan-mismatch", output)


class NetworkEgressTests(unittest.TestCase):
    """AT1391-R0-F1 controls: egress is measured and enforced, never asserted.

    The reproduced defect: the collector wrote `networkEgress: restricted` in
    code, so a plan command could complete a live TCP connection and the run
    still reported PASS with `restricted`. Every control below keeps one half of
    the fixed behaviour honest -- the measurement, the enforcement, or the
    refusal -- and the end-to-end controls drive the real producer.
    """

    CONFIG = {
        "targets": [{"host": "1.1.1.1", "port": 443}, {"host": "8.8.8.8", "port": 443}],
        "timeoutMs": 250,
        "mechanisms": [{"name": "encoded-mechanism", "argv": ["encoded-mechanism", "--net"]}],
    }

    @staticmethod
    def _probe(egress: str, **extra: object) -> dict:
        result = {
            "egress": egress,
            "socketCreation": {"succeeded": egress != "unrunnable", "error": ""},
            "loopbackControl": {"target": "127.0.0.1", "port": 1, "connected": True, "error": ""},
            "targets": [
                {"host": "1.1.1.1", "port": 443, "connected": egress == "open", "error": "", "durationMs": 1}
            ],
        }
        result.update(extra)
        return result

    def _runner(self, outside: dict, inside: dict | None = None):
        """A probe runner: unconfined calls get `outside`, mechanism calls `inside`."""

        def run(argv: list[str]) -> dict:
            return inside if inside is not None and len(argv) > 5 else outside

        return run

    def test_repro_unrestricted_egress_is_refused_not_labelled(self) -> None:
        config = dict(self.CONFIG, mechanisms=[])
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.observe_egress(config, runner=self._runner(self._probe("open")))
        self.assertEqual(caught.exception.code, "egress-not-restricted")
        self.assertIn("unverified claim", caught.exception.message)

    def test_repro_a_mechanism_that_does_not_remove_egress_is_not_enforcement(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.observe_egress(
                self.CONFIG,
                runner=self._runner(self._probe("open"), self._probe("open")),
                which=lambda _name: "/usr/bin/encoded-mechanism",
            )
        self.assertEqual(caught.exception.code, "egress-not-restricted")
        self.assertIn("did-not-restrict", caught.exception.message)

    def test_control_a_measured_mechanism_is_enforced_and_recorded(self) -> None:
        observation = isolation.observe_egress(
            self.CONFIG,
            runner=self._runner(self._probe("open"), self._probe("closed")),
            which=lambda _name: "/usr/bin/encoded-mechanism",
        )
        sentinels = observation.sentinels()
        self.assertEqual(sentinels["networkEgress"], "restricted")
        self.assertEqual(sentinels["networkEgressEnforcement"], "namespace")
        self.assertEqual(sentinels["networkEgressMechanism"], "encoded-mechanism")
        self.assertEqual(sentinels["networkEgressProbe"]["host"]["egress"], "open")
        self.assertEqual(sentinels["networkEgressProbe"]["enforced"]["egress"], "closed")
        self.assertEqual(
            [item["outcome"] for item in sentinels["networkEgressMechanismsTried"]], ["enforced"]
        )

    def test_control_an_already_closed_context_is_measured_not_assumed(self) -> None:
        observation = isolation.observe_egress(
            dict(self.CONFIG, mechanisms=[]), runner=self._runner(self._probe("closed"))
        )
        self.assertEqual(observation.enforcement, "inherited")
        self.assertEqual(observation.command, ())
        self.assertEqual(observation.sentinels()["networkEgress"], "restricted")

    def test_repro_a_broken_probe_is_never_a_restricted_lane(self) -> None:
        broken = {
            "egress": "unrunnable",
            "socketCreation": {"succeeded": False, "error": "PermissionError: denied"},
            "loopbackControl": None,
            "targets": [],
        }
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.observe_egress(self.CONFIG, runner=lambda _argv: broken)
        self.assertEqual(caught.exception.code, "egress-probe-inconclusive")

    def test_repro_enforcement_that_does_not_hold_is_refused(self) -> None:
        observation = isolation.observe_egress(
            self.CONFIG,
            runner=self._runner(self._probe("open"), self._probe("closed")),
            which=lambda _name: "/usr/bin/encoded-mechanism",
        )
        calls = {"count": 0}

        def runner(_argv: list[str]) -> dict:
            calls["count"] += 1
            return self._probe("closed") if calls["count"] == 0 else self._probe("open")

        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.verify_egress_still_enforced(observation, self.CONFIG, runner=runner)
        self.assertEqual(caught.exception.code, "egress-enforcement-lost")

    def test_repro_isolation_facts_cannot_be_recorded_without_an_observation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            env = isolation.sanitized_env(root, root)
            with self.assertRaises(isolation.IsolationError) as caught:
                isolation.probe_sentinels(root, root, root, env)
        self.assertEqual(caught.exception.code, "egress-unobserved")

    def test_control_the_seccomp_program_denies_only_outbound_flow(self) -> None:
        """The filter is reviewed as data: what it loads, compares and returns."""
        for machine, arch in (
            ("x86_64", isolation.AUDIT_ARCH["x86_64"]),
            ("aarch64", isolation.AUDIT_ARCH["aarch64"]),
        ):
            with self.subTest(machine=machine):
                program = isolation.seccomp_program(machine)
                # 1. It reads the architecture, and an unexpected one is killed.
                self.assertEqual(program[0], (isolation.BPF_LD | isolation.BPF_W | isolation.BPF_ABS, 0, 0, 4))
                code, jt, jf, comparison = program[1]
                self.assertEqual((code, comparison), (isolation.BPF_JMP | isolation.BPF_JEQ | isolation.BPF_K, arch))
                self.assertEqual(program[1 + 1 + jf][3], isolation.SECCOMP_RET_KILL_PROCESS)
                # 2. Every denied syscall returns EPERM rather than killing, so a
                #    command fails instead of dying without a diagnostic.
                denied = isolation.DENIED_SYSCALLS[machine]
                numbers = [entry[3] for entry in program if entry[0] == isolation.BPF_JMP | isolation.BPF_JEQ | isolation.BPF_K]
                self.assertEqual(numbers, [arch, *denied])
                errno_entries = [
                    entry[3] for entry in program if entry[0] == isolation.BPF_RET | isolation.BPF_K
                ]
                self.assertIn(isolation.SECCOMP_RET_ALLOW, errno_entries)
                self.assertEqual(
                    errno_entries.count(isolation.SECCOMP_RET_ERRNO | isolation.ERRNO_EPERM), len(denied)
                )
                # 3. Nothing else is touched: one ALLOW, one KILL, and no other
                #    return class.
                other = [
                    value
                    for value in errno_entries
                    if value
                    not in {
                        isolation.SECCOMP_RET_ALLOW,
                        isolation.SECCOMP_RET_KILL_PROCESS,
                        isolation.SECCOMP_RET_ERRNO | isolation.ERRNO_EPERM,
                    }
                ]
                self.assertEqual(other, [])
        with self.assertRaises(isolation.IsolationError) as caught:
            isolation.seccomp_program("sparc64")
        self.assertEqual(caught.exception.code, "egress-mechanism-unsupported")

    def test_control_the_preexec_mechanism_is_encoded_exactly_once(self) -> None:
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        kinds = [
            sorted(key for key in ("argv", "preexec") if key in mechanism)
            for mechanism in raw["isolation"]["egressMechanisms"]
        ]
        self.assertTrue(all(len(entry) == 1 for entry in kinds), kinds)
        self.assertIn(["preexec"], kinds)

        def refused(mutate) -> str:
            candidate = json.loads(json.dumps(raw))
            mutate(candidate["isolation"]["egressMechanisms"][0])
            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "policy.json"
                path.write_text(json.dumps(candidate), encoding="utf-8")
                with self.assertRaises(attestation.ContractError) as caught:
                    attestation.load_policy(path)
            return caught.exception.code

        self.assertEqual(refused(lambda entry: entry.__setitem__("preexec", "seccomp-network-deny")), "policy-invalid")
        self.assertEqual(
            refused(lambda entry: entry.__setitem__("preexec", "unencoded-filter")), "policy-invalid"
        )
        self.assertEqual(refused(lambda entry: entry.pop("argv")), "policy-invalid")
        self.assertEqual(refused(lambda entry: entry.__setitem__("allowlist", [])), "policy-unknown-key")

    def test_control_the_probe_targets_and_mechanisms_are_encoded(self) -> None:
        policy = attestation.load_policy()
        config = isolation.egress_probe_config(policy)
        self.assertGreaterEqual(len(config["targets"]), 2, config)
        for target in config["targets"]:
            self.assertRegex(target["host"], r"^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$")
        self.assertTrue(config["mechanisms"], config)
        # An undeclared probe or mechanism list is refused, not defaulted.
        raw = json.loads((HERE / "attestation-policy.json").read_text(encoding="utf-8"))
        del raw["isolation"]["networkProbe"]
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "policy.json"
            path.write_text(json.dumps(raw), encoding="utf-8")
            with self.assertRaises(attestation.ContractError) as caught:
                attestation.load_policy(path)
        self.assertEqual(caught.exception.code, "policy-missing-key")

    def test_control_the_shipped_plan_runs_under_the_measured_mechanism(self) -> None:
        """The plan's own gate command must observe the mechanism it ran under."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            git(root, "init", "-q", "-b", "staging")
            git(root, "config", "user.email", "factory@theorycloud.ai")
            git(root, "config", "user.name", "theorycloud factory")
            (root / "go.mod").write_text("module example\n\ntoolchain go1.27.4\n", encoding="utf-8")
            git(root, "add", "-A")
            git(root, "commit", "-q", "-m", "base")
            staging = git(root, "rev-parse", "HEAD")
            git(root, "checkout", "-q", "-b", "candidate")
            (root / "go.mod").write_text("module example\n\ntoolchain go1.27.5\n", encoding="utf-8")
            git(root, "commit", "-q", "-am", "candidate change")
            plan = Path(tmp) / "plan.json"
            plan.write_text(
                json.dumps(
                    {
                        "planVersion": 1,
                        "id": "mechanism-control",
                        "toolchainLock": ["go.mod"],
                        "commands": [
                            {
                                "gate": "mechanism",
                                "profile": "default",
                                "argv": ["python3", "-c", "raise SystemExit(0)"],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            code, output = run_main(
                producer,
                [
                    "--plan",
                    str(plan),
                    "--out",
                    str(Path(tmp) / "bundle"),
                    "--repo",
                    str(root),
                    "--workspace-root",
                    str(Path(tmp) / "work"),
                    "--ref",
                    "refs/pull/7/head",
                    "--event",
                    "pull_request",
                    "--verifier-checkout",
                    staging,
                    "--run-id",
                    "424244",
                ],
            )
            self.assertEqual(code, 0, output)
            bundle = json.loads((Path(tmp) / "bundle" / "execution.json").read_text(encoding="utf-8"))
            runner = bundle["execution"]["runner"]
            self.assertEqual(runner["network_egress"], "restricted")
            self.assertIn(runner["network_egress_enforcement"], {"namespace", "inherited"})
            self.assertEqual(
                runner["network_egress"],
                bundle["execution"]["isolation"]["networkEgress"],
            )
            record = json.loads(
                (Path(tmp) / "bundle" / "records" / "mechanism-default.json").read_text(encoding="utf-8")
            )
            self.assertEqual(record["status"], "PASS")
            self.assertTrue(record["networkEgressMechanism"], record)

    def test_repro_a_live_connect_command_cannot_pass_under_the_enforced_lane(self) -> None:
        """The exact F1 defect: a command that needs the network must fail."""
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "repo"
            root.mkdir()
            git(root, "init", "-q", "-b", "staging")
            git(root, "config", "user.email", "factory@theorycloud.ai")
            git(root, "config", "user.name", "theorycloud factory")
            (root / "go.mod").write_text("module example\n\ntoolchain go1.27.4\n", encoding="utf-8")
            git(root, "add", "-A")
            git(root, "commit", "-q", "-m", "base")
            staging = git(root, "rev-parse", "HEAD")
            git(root, "checkout", "-q", "-b", "candidate")
            (root / "go.mod").write_text("module example\n\ntoolchain go1.27.6\n", encoding="utf-8")
            git(root, "commit", "-q", "-am", "candidate change")
            plan = Path(tmp) / "plan.json"
            plan.write_text(
                json.dumps(
                    {
                        "planVersion": 1,
                        "id": "hostile-egress",
                        "toolchainLock": ["go.mod"],
                        "commands": [
                            {
                                "gate": "hostile-live-connect",
                                "profile": "default",
                                "argv": [
                                    "python3",
                                    "-c",
                                    "import socket,sys\n"
                                    "s=socket.socket(); s.settimeout(2)\n"
                                    "try:\n"
                                    "    s.connect(('1.1.1.1',443))\n"
                                    "    print('CONNECTED')\n"
                                    "    sys.exit(0)\n"
                                    "except OSError as exc:\n"
                                    "    print('blocked', exc)\n"
                                    "    sys.exit(4)\n",
                                ],
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )
            code, output = run_main(
                producer,
                [
                    "--plan",
                    str(plan),
                    "--out",
                    str(Path(tmp) / "bundle"),
                    "--repo",
                    str(root),
                    "--workspace-root",
                    str(Path(tmp) / "work"),
                    "--ref",
                    "refs/pull/7/head",
                    "--event",
                    "pull_request",
                    "--verifier-checkout",
                    staging,
                    "--run-id",
                    "424245",
                ],
            )
            bundle_dir = Path(tmp) / "bundle"
            record_path = bundle_dir / "records" / "hostile-live-connect-default.json"
            log_path = bundle_dir / "logs" / "hostile-live-connect-default.log"
            # A command that requires the network can never be reported as a pass,
            # whichever way the lane removes the network: it either runs under a
            # measured mechanism and fails, or the collector refuses to run at all.
            self.assertEqual(code, 1, output)
            if record_path.is_file():
                record = json.loads(record_path.read_text(encoding="utf-8"))
                log = log_path.read_text(encoding="utf-8")
                self.assertEqual(record["status"], "FAIL", log)
                self.assertNotIn("CONNECTED", log)
                self.assertIn("blocked", log)
                self.assertEqual(record["exitCode"], 4)
                # `restricted` is only permitted beside a probe that did not connect.
                bundle = json.loads((bundle_dir / "execution.json").read_text(encoding="utf-8"))
                runner = bundle["execution"]["runner"]
                self.assertEqual(runner["network_egress"], "restricted")
                self.assertFalse(
                    any(
                        item["connected"]
                        for item in runner["network_egress_probe"]["enforced"]["targets"]
                    ),
                    runner["network_egress_probe"]["enforced"],
                )
                self.assertNotEqual(runner["network_egress_enforcement"], "")
                self.assertEqual(record["networkEgressMechanism"].strip() != "", True)
            else:
                # No mechanism on this host and the host has egress: the collector
                # refuses the run instead of labelling it restricted.
                self.assertIn("egress-not-restricted", output)


if __name__ == "__main__":
    unittest.main(verbosity=2)
