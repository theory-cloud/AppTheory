#!/usr/bin/env python3
"""Unit tests for the local real-client target's pure helpers.

The suite itself drives installed client binaries against the example app and is
never a CI job; these tests cover the parts that decide where Vibe's keychain
items live and what the suite records, with every shell command mocked, so a
mistake in the dedicated-alias handling fails here before any real keychain is
touched.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import local_clients as suite
import private_files


class TtlTests(unittest.TestCase):
    def test_seconds_from_ttl(self) -> None:
        self.assertEqual(30, suite._seconds_from_ttl("30s"))
        self.assertEqual(600, suite._seconds_from_ttl("600"))
        self.assertEqual(30, suite._seconds_from_ttl("not-a-lifetime"))


class VibeActionLogTests(unittest.TestCase):
    def test_reads_only_open_url_actions(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / "actions.jsonl"
            path.write_text(
                "\n".join(
                    [
                        json.dumps({"kind": "open_url", "url": "https://one.example/authorize"}),
                        json.dumps({"kind": "clipboard", "text": "ignored"}),
                        "not json",
                        json.dumps({"kind": "open_url", "url": "https://two.example/authorize"}),
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertEqual(
                ["https://one.example/authorize", "https://two.example/authorize"],
                suite.vibe_action_urls(path),
            )

    def test_missing_action_log_is_empty(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            self.assertEqual([], suite.vibe_action_urls(Path(scratch) / "absent.jsonl"))


class VibeObservationTests(unittest.TestCase):
    def test_the_three_observed_outcomes(self) -> None:
        self.assertEqual(
            "login",
            suite.vibe_terminal_observation(
                "OAuth refresh failed for MCP server 'x'. Run `/mcp login x` to re-authenticate."
            ),
        )
        self.assertEqual(
            "login", suite.vibe_terminal_observation("This MCP server requires authentication")
        )
        self.assertEqual(
            "login",
            suite.vibe_terminal_observation(
                "The echo call failed with error code `mcp_authorization_required`"
            ),
        )
        self.assertEqual(
            "waited", suite.vibe_terminal_observation("Waiting for the OAuth callback")
        )
        self.assertEqual("none", suite.vibe_terminal_observation("Calling 1 tool, thinking"))


def _completed(returncode: int) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode, stdout="", stderr="")


class VibeKeychainTests(unittest.TestCase):
    def test_accounts_use_metadata_only_find_without_w(self) -> None:
        calls: list[list[str]] = []

        def fake_run(command, **_kwargs):
            calls.append(list(command))
            return _completed(0 if command[-1].endswith(":tokens") else 1)

        with mock.patch("local_clients.subprocess.run", side_effect=fake_run):
            present = suite.vibe_keychain_accounts("apptheory-local-clients")

        self.assertEqual(["mcp-oauth:apptheory-local-clients:tokens"], present)
        self.assertEqual(3, len(calls))
        for command in calls:
            self.assertEqual("/usr/bin/security", command[0])
            self.assertIn("find-generic-password", command)
            self.assertNotIn("-w", command)
            self.assertNotIn("-g", command)
            self.assertEqual(["ai.mistral.vibe"], [command[command.index("-s") + 1]])
            account = command[command.index("-a") + 1]
            self.assertTrue(account.startswith("mcp-oauth:apptheory-local-clients:"))

    def test_delete_only_names_the_alias_three_accounts(self) -> None:
        calls: list[list[str]] = []

        def fake_run(command, **_kwargs):
            calls.append(list(command))
            return _completed(0)

        with mock.patch("local_clients.subprocess.run", side_effect=fake_run):
            suite.vibe_keychain_delete("apptheory-local-clients")

        self.assertEqual(3, len(calls))
        accounts = sorted(command[command.index("-a") + 1] for command in calls)
        self.assertEqual(
            [
                "mcp-oauth:apptheory-local-clients:client_info",
                "mcp-oauth:apptheory-local-clients:fingerprint",
                "mcp-oauth:apptheory-local-clients:tokens",
            ],
            accounts,
        )
        for command in calls:
            self.assertIn("delete-generic-password", command)
            self.assertNotIn("-w", command)
            self.assertEqual(["ai.mistral.vibe"], [command[command.index("-s") + 1]])

    def test_clear_reports_what_still_exists(self) -> None:
        responses = [
            _completed(0),  # pre-check: tokens exists
            _completed(1),
            _completed(1),
            _completed(0),  # delete three
            _completed(0),
            _completed(0),
            _completed(1),  # post-check: only client_info remains
            _completed(0),
            _completed(1),
        ]
        with mock.patch("local_clients.subprocess.run", side_effect=responses):
            remaining = suite.vibe_keychain_clear("apptheory-local-clients")
        self.assertEqual(["mcp-oauth:apptheory-local-clients:client_info"], remaining)


class ScratchCleanupTests(unittest.TestCase):
    def test_remove_scratch_handles_read_only_directories(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch) / "run"
            plugin = root / "home" / "logs" / "plugins" / "pkg"
            plugin.mkdir(parents=True)
            (plugin / "SKILL.md").write_text("x", encoding="utf-8")
            plugin.chmod(0o500)
            suite.remove_scratch(root, Path(scratch))
            self.assertFalse(root.exists())

    def test_remove_scratch_refuses_a_target_outside_the_owned_root(self) -> None:
        """A sibling of the scratch root is not the scratch root's to delete."""
        with tempfile.TemporaryDirectory() as scratch:
            owned = Path(scratch) / "owned"
            sibling = Path(scratch) / "sibling"
            owned.mkdir()
            sibling.mkdir()
            (sibling / "keep.txt").write_text("survives\n", encoding="utf-8")

            with self.assertRaises(suite.UnsafeCleanup):
                suite.remove_scratch(sibling, owned)

            self.assertTrue((sibling / "keep.txt").is_file())

    def test_remove_scratch_refuses_the_owned_root_itself(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            owned = Path(scratch) / "owned"
            owned.mkdir()
            (owned / "keep.txt").write_text("survives\n", encoding="utf-8")

            with self.assertRaises(suite.UnsafeCleanup):
                suite.remove_scratch(owned, owned)

            self.assertTrue((owned / "keep.txt").is_file())

    def test_remove_scratch_refuses_a_relative_target(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            with self.assertRaises(suite.UnsafeCleanup):
                suite.remove_scratch(Path("relative-scratch"), Path(scratch))


class PromptCommandTests(unittest.TestCase):
    def test_vibe_prompt_is_trusted_and_auto_approved(self) -> None:
        command = suite.vibe_prompt_command("prompt text")
        self.assertEqual("-p", command[1])
        self.assertIn("--trust", command)
        self.assertIn("--auto-approve", command)

    def test_other_clients_keep_their_own_flags(self) -> None:
        self.assertEqual("-p", suite.client_prompt_command("kimi_code", "example", "p")[1])
        with self.assertRaises(ValueError):
            suite.client_prompt_command("not-a-client", "example", "p")


class PrivateCredentialFileTests(unittest.TestCase):
    """THE-3780 row 05 (F4): a credential file is private from its first byte.

    A copy written with `write_bytes` and then `chmod` is readable at the umask
    default for the whole write. These controls pin the replacement: the file is
    created with its final mode, filled, and renamed into place, so the
    destination never exists with any other mode.
    """

    def test_control_a_private_write_lands_at_0600_with_its_content(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            target = Path(scratch) / "credential.json"
            private_files.write_private_text(target, '{"token": "synthetic"}\n')
            self.assertEqual(private_files.mode_of(target), 0o600)
            self.assertEqual(target.read_text(encoding="utf-8"), '{"token": "synthetic"}\n')

    def test_control_a_copy_never_widens_the_source_mode(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            source = Path(scratch) / "source.json"
            source.write_text("{}", encoding="utf-8")
            source.chmod(0o644)
            target = Path(scratch) / "nested" / "copy.json"
            private_files.copy_private_file(source, target)
            self.assertEqual(private_files.mode_of(target), 0o600)
            self.assertEqual(private_files.mode_of(source), 0o644)

    def test_repro_the_destination_never_exists_at_another_mode(self) -> None:
        observed: list[tuple[bool, int]] = []
        real_replace = os.replace

        def recording_replace(source: str, destination: str) -> None:
            observed.append((Path(str(destination)).exists(), private_files.mode_of(source)))
            real_replace(source, destination)

        with tempfile.TemporaryDirectory() as scratch:
            target = Path(scratch) / "credential.json"
            with mock.patch.object(private_files.os, "replace", recording_replace):
                private_files.write_private_text(target, "{}")
        self.assertEqual(observed, [(False, 0o600)])

    def test_repro_an_existing_credential_is_replaced_atomically_not_rewritten(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            target = Path(scratch) / "credential.json"
            target.write_text("first", encoding="utf-8")
            target.chmod(0o600)
            private_files.write_private_text(target, "second")
            self.assertEqual(target.read_text(encoding="utf-8"), "second")
            self.assertEqual(private_files.mode_of(target), 0o600)
            leftovers = [name for name in os.listdir(scratch) if name != "credential.json"]
            self.assertEqual(leftovers, [])

    def test_repro_a_failed_write_leaves_no_private_temporary_behind(self) -> None:
        with tempfile.TemporaryDirectory() as scratch:
            target = Path(scratch) / "credential.json"

            def refuse(source: str, destination: str) -> None:
                raise OSError("synthetic rename failure")

            with mock.patch.object(private_files.os, "replace", refuse):
                with self.assertRaises(OSError):
                    private_files.write_private_text(target, "{}")
            self.assertEqual(os.listdir(scratch), [])

    def test_repro_the_client_module_no_longer_writes_then_chmods(self) -> None:
        client_source = (Path(__file__).resolve().parent / "local_clients.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn(".chmod(0o600)", client_source)
        harness_source = (Path(__file__).resolve().parent / "run_examples_local.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("fle_private_key.write_bytes", harness_source)



if __name__ == "__main__":
    unittest.main()
