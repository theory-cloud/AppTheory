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
        self.staging = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", "-b", "candidate")
        (self.repo / "data.txt").write_text("v2\n", encoding="utf-8")
        git(self.repo, "commit", "-q", "-am", "candidate change")
        self.head = git(self.repo, "rev-parse", "HEAD")
        self.tree = git(self.repo, "rev-parse", "HEAD^{tree}")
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

    def _attest(self, readback: Path, trust: str) -> tuple[int, str]:
        return run_main(
            attester,
            [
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
            ],
        )

    def _consumer(self, document: Path, require: str) -> tuple[int, str]:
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

    def test_control_the_protected_attester_issues_a_merge_eligible_attestation(self) -> None:
        code, output = self._produce(runner_kind="fresh_ci_container")
        self.assertEqual(code, 0, output)
        code, output = self._attest(self._readback(), "protected")
        self.assertEqual(code, 0, output)
        document = self.root / "attested" / "attestation.json"
        self.assertTrue(
            json.loads(document.read_text(encoding="utf-8"))["acceptance"]["merge_eligible"]
        )
        code, output = self._consumer(document, "merge-eligible")
        self.assertEqual(code, 0, output)

    def test_repro_local_runner_evidence_can_never_be_merge_eligible(self) -> None:
        code, output = self._produce()
        self.assertEqual(code, 0, output)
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
