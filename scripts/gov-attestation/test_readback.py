#!/usr/bin/env python3
"""Controls for the run readback shaping rules.

The readback is where a producer could quietly substitute its own claims for
the run's facts, so each rule has a refusal: another run, another attempt, an
absent or malformed head, a pull_request run that does not name its pull
request, and an unexpected payload key.
"""
from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import isolation  # noqa: E402
import readback  # noqa: E402

HEAD = "a" * 40


def run_payload(**overrides):
    payload = {
        "id": 20000000001,
        "run_attempt": 2,
        "event": "pull_request",
        "head_sha": HEAD,
        "head_branch": "apptheory/example",
        "head_repository": {"full_name": "theory-cloud/AppTheory"},
        "status": "in_progress",
        "conclusion": None,
        "path": ".github/workflows/ci.yml",
        "pull_requests": [{"number": 1391, "head": {"ref": "example"}, "base": {"ref": "staging"}}],
    }
    payload.update(overrides)
    return payload


class ReadbackShapingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tree = "b" * 40
        self.manifest = "sha256:" + "c" * 64

    def _build(self, payload, **overrides):
        kwargs = {
            "run": payload,
            "tree_sha": self.tree,
            "manifest_sha256": self.manifest,
            "protected_ref": "refs/heads/staging",
            "protected_ref_head_sha": "d" * 40,
            "verifier_checkout_sha": "d" * 40,
            "run_id": "20000000001",
        }
        kwargs.update(overrides)
        return readback.build_readback(**kwargs)

    def test_control_a_pull_request_run_becomes_the_canonical_candidate_ref(self) -> None:
        shaped = self._build(run_payload())
        self.assertEqual(shaped["ref"], "refs/pull/1391/head")
        self.assertEqual(shaped["event_name"], "pull_request")
        self.assertEqual(shaped["run_attempt"], 2)
        self.assertEqual(shaped["head_sha"], HEAD)

    def test_control_a_dispatch_run_names_its_branch_and_stays_ineligible(self) -> None:
        shaped = self._build(run_payload(event="workflow_dispatch", pull_requests=[]))
        self.assertEqual(shaped["ref"], "refs/heads/apptheory/example")
        self.assertNotEqual(shaped["event_name"], "pull_request")

    def test_repro_a_different_run_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(run_payload(), run_id="20000000002")
        self.assertEqual(caught.exception.code, "run-mismatch")

    def test_repro_a_malformed_head_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(run_payload(head_sha="deadbeef"))
        self.assertEqual(caught.exception.code, "head-unresolvable")

    def test_repro_a_pull_request_run_without_its_pull_request_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(run_payload(pull_requests=[]))
        self.assertEqual(caught.exception.code, "ref-unresolvable")

    def test_control_a_realistically_large_run_payload_is_accepted(self) -> None:
        """The run payload is a foreign document; unused fields are not a refusal."""
        shaped = self._build(
            run_payload(
                actor={"login": "someone"},
                artifacts_url="https://api.example/x",
                check_suite_id=99,
                head_commit={"id": HEAD, "message": "a commit"},
                repository={"full_name": "theory-cloud/AppTheory"},
                triggering_actor={"login": "someone"},
            )
        )
        self.assertEqual(shaped["head_sha"], HEAD)
        self.assertEqual(shaped["ref"], "refs/pull/1391/head")

    def test_repro_a_payload_missing_a_required_field_is_refused(self) -> None:
        payload = run_payload()
        payload.pop("run_attempt")
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(payload)
        self.assertEqual(caught.exception.code, "readback-incomplete")

    def test_repro_a_pull_request_entry_without_its_number_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(run_payload(pull_requests=[{"head": {"ref": "x"}, "base": {"ref": "y"}}]))
        self.assertEqual(caught.exception.code, "readback-invalid")

    def test_repro_a_non_positive_attempt_is_refused(self) -> None:
        with self.assertRaises(isolation.IsolationError) as caught:
            self._build(run_payload(run_attempt=0))
        self.assertEqual(caught.exception.code, "attempt-invalid")

    def test_repro_an_unavailable_api_is_refused_not_defaulted(self) -> None:
        def transport(url: str, token: str) -> tuple[int, bytes]:
            self.assertIn("/actions/runs/20000000001", url)
            return 404, b"{}"

        with self.assertRaises(isolation.IsolationError) as caught:
            readback.fetch_run(
                api_url="https://api.example",
                repo="theory-cloud/AppTheory",
                run_id="20000000001",
                token="synthetic",
                transport=transport,
            )
        self.assertEqual(caught.exception.code, "readback-unavailable")

    def test_control_the_fetch_uses_the_encoded_run_path(self) -> None:
        seen: list[str] = []

        def transport(url: str, token: str) -> tuple[int, bytes]:
            seen.append(url)
            return 200, json.dumps(run_payload()).encode("utf-8")

        run = readback.fetch_run(
            api_url="https://api.example/",
            repo="theory-cloud/AppTheory",
            run_id="20000000001",
            token="synthetic",
            transport=transport,
        )
        self.assertEqual(run["id"], 20000000001)
        self.assertEqual(seen, ["https://api.example/repos/theory-cloud/AppTheory/actions/runs/20000000001"])

    def test_repro_an_absent_head_cannot_derive_a_tree(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            subprocess.run(["git", "-C", str(repo), "init", "-q"], check=True)
            with self.assertRaises(isolation.IsolationError) as caught:
                readback.derive_tree(repo, "e" * 40)
            self.assertEqual(caught.exception.code, "tree-unresolvable")


if __name__ == "__main__":
    unittest.main(verbosity=2)
