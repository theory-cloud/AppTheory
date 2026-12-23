#!/usr/bin/env python3
"""Residual controls for the validation-evidence producer and verifier.

Each case here was written against a reproduced defect in
``scripts/evidence/validation_evidence.py`` before the fix landed, and each one
keeps a positive control beside its negative one so a passing suite cannot mean
"the feature went away":

* Row 15 -- a packed jsii tarball that declares a huge unpacked size must be
  refused from its member headers, before the payload is inflated. The control
  counts the bytes the archive actually delivers through a counting inflater, so
  "an exception was raised" is never mistaken for "the bytes stayed bounded".
* NI1 -- a gate command that exits with the repository's BLOCKED convention
  (exit 2) is recorded as BLOCKED, not FAIL, and the run exits 2. The controls
  prove a real failing command still records FAIL and a passing one still
  records PASS.
* NI2 -- the committed jsii tarball is a pull-request-committable input, so it
  is not trusted on its own: every packed member must agree with the tracked
  file it was packed from. The controls prove a legitimate pack (including a
  repack of identical content) still projects, while a replaced pack and a pack
  that smuggles a member with no tracked source are refused by name.
* NI3 -- a consumed gate's proof profile is a property of its record, not of
  this run's selection. The repro pins a dependency proof produced under a
  profile the consumer's selection cannot name, and the control keeps the
  ordinary same-profile case planning exactly as before.
* NI4 -- the input fingerprint must be reproducible from a clean checkout. The
  repro records a gate whose input was created 0o600 and verifies it after a
  checkout-style 0o644, which is how PR #1391's Go record failed a green tree.
  The control keeps the executable bit meaningful, because that is the one
  permission fact a commit actually carries.
* AT1391-R0-F3 -- a log digest is a claim about log content, so the record must
  say where that content lives. The repro is the committed shape this repository
  shipped: every record's `logDigest` named a file under the git-ignored capture
  directory, and the verifier accepted a fabricated digest pointing at a path no
  run ever produced. The controls pin the four reachable states -- present and
  matching, present and contradictory, absent under a declared host-local
  authority, absent under a claimed durable one -- plus the ordinary collection
  and verification path, which must keep passing unchanged.

* DEP-TRANSFORM -- a generated release pull request moves AppTheory's own version
  literal inside its release-only dependency inputs and nothing else, yet the
  promotion gate refused the scan record it carried, because the raw dependency
  digest cannot survive a version bump. The repro is PR #1398 at
  ``c5948109d`` verified by ``staging@2b82ffb56``. The controls keep the
  allowance narrow: a third-party dependency edit, a non-release-only input
  edit, an added or removed dependency input, a stale scan and a dependency input
  the gate scope does not read all still fail closed, an existing record without
  the normalized projection still verifies, and both verification entry points
  must reach the same decision.

* REL-VERSION-BOUNDARY -- a version literal is a version, not a substring. PR
  #1469, the 7.12.0 stable release pull request, was refused by the promotion
  gate because the release projection rewrote the third-party ``globals:
  ^17.12.0`` inside ``ts/package-lock.json`` to ``^1@@…@@`` on the stable tree
  only: the recorded ``7.12.0-rc`` literal never matched those bytes. The repro
  is that fence of trees; the controls keep the boundary honest in both
  directions -- AppTheory's own version slots (and a packed artifact's file name)
  still project, a third-party version that merely contains the literal stays
  bound, and a ``globals`` change beside the same release bump is still refused
  by the gate scope and by the dependency decision alike.

Every case drives the real modules; nothing is stubbed except the docker probe
in the scripts/local suite. Run with ``python3`` (no third-party imports).
"""

from __future__ import annotations

import gzip
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from datetime import timedelta
from pathlib import Path
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parents[1]
EVIDENCE_PY = HERE / "validation_evidence.py"

sys.path.insert(0, str(HERE))

import validation_evidence as evidence  # noqa: E402

PYTHON = sys.executable


# --- fixture helpers ---------------------------------------------------------


def write(root: Path, relative: str, content: str = "") -> Path:
    path = root / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def commit_all(root: Path, message: str) -> None:
    subprocess.run(["git", "add", "-A"], cwd=root, check=True, capture_output=True)
    subprocess.run(
        ["git", "commit", "-q", "-m", message], cwd=root, check=True, capture_output=True
    )


def init_repo(root: Path) -> None:
    root.mkdir(parents=True, exist_ok=True)
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=root, check=True, capture_output=True)
    subprocess.run(
        ["git", "config", "user.name", "evidence residual self-test"], cwd=root, check=True
    )
    subprocess.run(
        ["git", "config", "user.email", "evidence@example.invalid"], cwd=root, check=True
    )
    subprocess.run(["git", "config", "commit.gpgsign", "false"], cwd=root, check=True)


def live_profile_environment() -> dict[str, Any]:
    """The tracked profile this host can truthfully produce, built from its probe."""
    probe = evidence.probe_environment()
    return {
        "go": probe["go"],
        "node": str(probe["node"]).lstrip("v").split(".")[0],
        "python": ".".join(str(probe["python"]).split(".")[:2]),
        "platform": probe["platform"],
    }


def write_registry(path: Path, data: dict[str, Any]) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return path


def base_registry(evidence_directory: str = "evidence") -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "evidenceDirectory": evidence_directory,
        "localLogDirectory": f"{evidence_directory}/local",
        "clockSkewSeconds": 300,
        "securityMaxAgeSeconds": 86400,
        "runner": {
            "maxWorkers": 2,
            "resources": {"cpu": 2, "repo-write": 1, "docker": 1, "network": 1},
        },
        "nonProductPaths": ["docs/"],
        "releaseOnly": {"exact": [], "prefixes": [], "patterns": []},
        "securityInputs": {"exact": [], "patterns": []},
        "gates": {},
        "proofProfiles": {},
    }


def run_evidence(registry: Path, *args: str, root: Path | None = None) -> subprocess.CompletedProcess:
    argv = [PYTHON, str(EVIDENCE_PY), "--registry", str(registry), *args]
    if root is not None:
        argv.extend(["--root", str(root)])
    return subprocess.run(argv, capture_output=True, text=True, check=False)


def combined(result: subprocess.CompletedProcess) -> str:
    return f"{result.stdout}\n{result.stderr}"


# --- Row 15: header-bounded refusal before inflation -------------------------


class _ZeroStream(io.RawIOBase):
    """A read-only stream of zeros, so a huge member never sits in memory."""

    def __init__(self, size: int) -> None:
        self.remaining = size

    def readable(self) -> bool:  # noqa: D401 - io protocol
        return True

    def read(self, size: int = -1) -> bytes:  # noqa: D401 - io protocol
        if self.remaining <= 0:
            return b""
        if size is None or size < 0:
            size = min(self.remaining, 1 << 20)
        take = min(size, self.remaining)
        self.remaining -= take
        return b"\0" * take


def gzip_tar(members: list[tuple[str, int | bytes]], compresslevel: int = 1) -> bytes:
    """Pack ``members`` as a gzip-compressed tar, streaming zero payloads."""
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w", format=tarfile.GNU_FORMAT) as archive:
        for name, payload in members:
            info = tarfile.TarInfo(name)
            info.mode = 0o644
            info.mtime = 499162500
            if isinstance(payload, int):
                info.size = payload
                archive.addfile(info, _ZeroStream(payload))
            else:
                info.size = len(payload)
                archive.addfile(info, io.BytesIO(payload))
    compressed = io.BytesIO()
    with gzip.GzipFile(fileobj=compressed, mode="wb", compresslevel=compresslevel, mtime=0) as stream:
        stream.write(raw.getvalue())
    return compressed.getvalue()


class CountingInflater:
    """Count how many decompressed bytes a tarfile read actually causes.

    ``tarfile`` reaches a member header by seeking the gzip stream, and a
    forward seek costs a decompression: zlib expands everything it skips, then
    throws the output away. Counting only ``read`` would therefore miss the
    whole attack. This inflater counts the bytes delivered by
    ``gzip.GzipFile.read`` *and* the decompressed distance of every forward
    ``gzip.GzipFile.seek``, so the number is the inflated volume the projection
    forced regardless of which of the two the reader used to skip a payload.
    """

    def __init__(self) -> None:
        self.inflated = 0
        self._position = 0
        self._patches: list[Any] = []

    def _count_read(self, original: Any) -> Any:
        inflater = self

        def counted(handle: Any, size: int = -1) -> bytes:
            data = original(handle, size)
            inflater.inflated += len(data)
            inflater._position += len(data)
            return data

        return counted

    def _count_seek(self, original: Any) -> Any:
        inflater = self

        def counted(handle: Any, offset: int, whence: int = io.SEEK_SET) -> int:
            before = inflater.inflated
            position = original(handle, offset, whence)
            if inflater.inflated == before and position > inflater._position:
                # A forward seek through the compressed stream expanded the
                # bytes it skipped, so it inflated this much on its own.
                inflater.inflated += position - inflater._position
            inflater._position = position
            return position

        return counted

    def __enter__(self) -> "CountingInflater":
        self._patches.append(
            mock.patch.object(gzip.GzipFile, "read", self._count_read(gzip.GzipFile.read))
        )
        self._patches.append(
            mock.patch.object(gzip.GzipFile, "seek", self._count_seek(gzip.GzipFile.seek))
        )
        for patch in self._patches:
            patch.start()
        return self

    def __exit__(self, *_exc: Any) -> None:
        for patch in reversed(self._patches):
            patch.stop()


class Row15TarballBudgetTests(unittest.TestCase):
    """A declared unpacked size is a header fact, so it must be refused there."""

    HUGE = 512 * 1024 * 1024

    def test_instrumentation_counts_real_inflation(self) -> None:
        # Control for the control: the counter must observe a legitimate pack
        # being inflated, otherwise a tiny count proves nothing.
        payload = b"x" * (256 * 1024)
        data = gzip_tar([("package/lib/app.js", payload)], compresslevel=9)
        with CountingInflater() as counter:
            projection = evidence.normalize_jsii_tarball_bytes(data, "1.0.0")
        self.assertIsNotNone(projection, "a legitimate pack must still project")
        self.assertGreaterEqual(
            counter.inflated,
            len(payload),
            "the counting inflater must observe the payload it measures",
        )

    def test_a_declared_huge_unpacked_size_is_refused_before_inflation(self) -> None:
        data = gzip_tar([("package/lib/app.js", self.HUGE)])
        self.assertLess(len(data), 4 * 1024 * 1024, "the hostile pack must stay PR-committable")
        with CountingInflater() as counter:
            projection = evidence.normalize_jsii_tarball_bytes(data, "1.0.0")
        self.assertIsNone(projection, "an over-budget pack must be refused, not projected")
        self.assertLessEqual(
            counter.inflated,
            1024 * 1024,
            "a refused pack must stay header-bounded; it inflated "
            f"{counter.inflated} bytes from a {len(data)}-byte archive",
        )

    def test_member_count_budget_is_a_header_fact(self) -> None:
        beyond = evidence.JSII_TARBALL_MAX_MEMBERS + 8
        data = gzip_tar(
            [(f"package/lib/part-{index:05d}.js", b"") for index in range(beyond)],
            compresslevel=9,
        )
        with CountingInflater() as counter:
            projection = evidence.normalize_jsii_tarball_bytes(data, "1.0.0")
        self.assertIsNone(projection, "an over-count pack must be refused")
        self.assertLessEqual(
            counter.inflated,
            8 * 1024 * 1024,
            "the member-count budget must be enforced from headers",
        )

    def test_a_legitimate_pack_projects_the_same_bytes(self) -> None:
        assembly = json.dumps(
            {
                "schema": "jsii/0.10.0",
                "name": "sample",
                "version": "1.0.0",
                "fingerprint": "A" * 43 + "=",
            },
            indent=2,
        )
        members = [
            ("package/.jsii", assembly.encode()),
            ("package/package.json", b'{"name":"sample","version":"1.0.0"}\n'),
            ("package/lib/app.js", b"exports.VALUE = 'sample';\n"),
        ]
        first = evidence.normalize_jsii_tarball_bytes(gzip_tar(members, compresslevel=9), "1.0.0")
        repacked = evidence.normalize_jsii_tarball_bytes(gzip_tar(members, compresslevel=1), "1.0.0")
        self.assertIsNotNone(first)
        self.assertEqual(first, repacked, "a repack of identical content must project identically")
        self.assertTrue(first.startswith(evidence.RELEASE_DERIVED_HEADER))


# --- NI1: the BLOCKED exit code is honored ----------------------------------


class BlockedExitCodeTests(unittest.TestCase):
    """Exit 2 is the repository's BLOCKED convention; a gate may report it."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-blocked."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "src.txt", "one\n")
        registry = base_registry()
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "blocked": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt"],
                "commands": [
                    {
                        "id": "blocked",
                        "argv": ["bash", "-c", "echo 'gate refused: prerequisite not met'; exit 2"],
                    }
                ],
            },
            "failing": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt"],
                "commands": [{"id": "failing", "argv": ["bash", "-c", "echo boom; exit 1"]}],
            },
            "passing": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt"],
                "commands": [{"id": "passing", "argv": ["true"]}],
            },
            "mixed": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt"],
                "commands": [
                    {"id": "failing-half", "argv": ["bash", "-c", "echo boom; exit 1"]},
                    {"id": "blocked-half", "argv": ["bash", "-c", "echo blocked; exit 2"]},
                ],
            },
            "blocked-and-passing": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt"],
                "commands": [
                    {"id": "blocked-half", "argv": ["bash", "-c", "echo blocked; exit 2"]},
                    {"id": "passing-half", "argv": ["true"]},
                ],
            },
        }
        self.registry = write_registry(self.tmp / "registry.json", registry)
        commit_all(self.root, "fix: seed the blocked-exit fixture")

    def record(self, gate: str) -> dict[str, Any]:
        path = self.root / "evidence" / gate / "default.json"
        self.assertTrue(path.is_file(), f"the collector must have written {path}")
        return json.loads(path.read_text(encoding="utf-8"))

    def test_a_blocked_gate_records_blocked_and_exits_two(self) -> None:
        result = run_evidence(self.registry, "collect", "--gate", "blocked", root=self.root)
        output = combined(result)
        record = self.record("blocked") if (self.root / "evidence/blocked").is_dir() else {}
        self.assertEqual(
            record.get("verdict"),
            "BLOCKED",
            f"a gate that exits 2 must record BLOCKED, not FAIL; collector said:\n{output}",
        )
        self.assertEqual(
            result.returncode,
            evidence.EXIT_BLOCKED,
            f"a blocked collection must exit {evidence.EXIT_BLOCKED}; collector said:\n{output}",
        )
        self.assertIn("BLOCKED", output, "the blocked outcome must be observable in the output")
        # A blocked record is never reusable proof.
        verified = run_evidence(self.registry, "verify", "--gate", "blocked", root=self.root)
        self.assertEqual(
            verified.returncode,
            evidence.EXIT_FAIL,
            f"a BLOCKED record must not verify;\n{combined(verified)}",
        )
        self.assertIn("BLOCKED", combined(verified))

    def test_a_failing_gate_still_records_fail(self) -> None:
        result = run_evidence(self.registry, "collect", "--gate", "failing", root=self.root)
        record = self.record("failing")
        self.assertEqual(
            record.get("verdict"),
            "FAIL",
            f"a real failure must never be softened to BLOCKED;\n{combined(result)}",
        )
        self.assertEqual(result.returncode, evidence.EXIT_FAIL)
        self.assertNotIn("action=blocked", combined(result))

    def test_a_passing_gate_still_records_pass(self) -> None:
        result = run_evidence(self.registry, "collect", "--gate", "passing", root=self.root)
        record = self.record("passing")
        self.assertEqual(record.get("verdict"), "PASS", combined(result))
        self.assertEqual(result.returncode, evidence.EXIT_PASS, combined(result))

    def test_a_failure_beside_a_block_still_records_fail(self) -> None:
        # One disproved claim is a failure even when another command could not
        # run, so a block can never soften a real failure.
        result = run_evidence(self.registry, "collect", "--gate", "mixed", root=self.root)
        record = self.record("mixed")
        self.assertEqual(
            record.get("verdict"),
            "FAIL",
            f"a real failure must outrank a block;\n{combined(result)}",
        )
        self.assertEqual(result.returncode, evidence.EXIT_FAIL, combined(result))

    def test_a_block_beside_a_pass_is_still_blocked(self) -> None:
        # A passing sibling does not turn a blocked command into a pass either.
        result = run_evidence(self.registry, "collect", "--gate", "blocked-and-passing", root=self.root)
        record = self.record("blocked-and-passing")
        self.assertEqual(record.get("verdict"), "BLOCKED", combined(result))
        self.assertEqual(result.returncode, evidence.EXIT_BLOCKED, combined(result))


# --- NI2: the committed jsii tarball is not trusted on its own ---------------


class JsiiTarballTrustTests(unittest.TestCase):
    """A pull-request-committable pack must agree with the tree it packs."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-tarball-trust."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "VERSION", "1.0.0\n")
        write(self.root, "src.txt", "one\n")
        self.assembly = json.dumps(
            {
                "schema": "jsii/0.10.0",
                "name": "sample-cdk",
                "types": {"sample.App": {"kind": "class"}},
                "version": "1.0.0",
                "fingerprint": "A" * 43 + "=",
            },
            indent=2,
        )
        write(self.root, "cdk/.jsii", self.assembly)
        write(self.root, "cdk/package.json", '{"name":"sample-cdk","version":"1.0.0"}\n')
        write(self.root, "cdk/lib/app.js", "exports.VALUE = 'sample';\n")
        self.write_pack()
        registry = base_registry()
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["releaseOnly"] = {
            "exact": ["VERSION", "cdk/.jsii", "cdk/package.json"],
            "prefixes": ["cdk/lib/"],
            "patterns": ["packed/*.tgz"],
        }
        registry["releaseDerived"] = {
            "projections": {
                "cdk/.jsii": "jsii-assembly",
                "packed/sample-cdk-{{version}}.tgz": "jsii-tarball",
            }
        }
        registry["gates"] = {
            "pack": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt", "cdk/", "packed/*.tgz", "VERSION"],
                "commands": [{"id": "pack", "argv": ["true"]}],
            }
        }
        self.registry = write_registry(self.tmp / "registry.json", registry)
        commit_all(self.root, "fix: seed the jsii pack fixture")

    def pack_path(self) -> Path:
        return self.root / "packed" / "sample-cdk-1.0.0.tgz"

    def write_pack(
        self,
        assembly: str | None = None,
        app: str = "exports.VALUE = 'sample';\n",
        extra: dict[str, bytes] | None = None,
        compresslevel: int = 9,
    ) -> None:
        members: list[tuple[str, int | bytes]] = [
            ("package/.jsii", (assembly if assembly is not None else self.assembly).encode()),
            ("package/package.json", b'{"name":"sample-cdk","version":"1.0.0"}\n'),
            ("package/lib/app.js", app.encode()),
        ]
        for name, payload in (extra or {}).items():
            members.append((name, payload))
        path = self.pack_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(gzip_tar(members, compresslevel=compresslevel))

    def projection(self) -> tuple[dict[str, Any], subprocess.CompletedProcess]:
        result = run_evidence(self.registry, "inputs-digest", root=self.root)
        payload: dict[str, Any] = {}
        if result.returncode == 0:
            payload = json.loads(result.stdout)
        return payload, result

    def test_a_legitimate_pack_is_still_bound_and_projected(self) -> None:
        payload, result = self.projection()
        self.assertEqual(result.returncode, 0, combined(result))
        self.assertIn("releaseNormalizedDigest", payload)
        # A repack of identical content varies the archive bytes, exactly as a
        # different host zlib does, and must keep projecting identically.
        raw_digest = payload["releaseDigest"]
        normalized = payload["releaseNormalizedDigest"]
        self.write_pack(compresslevel=1)
        commit_all(self.root, "fix: repack the release-derived tarball")
        repacked, repack_result = self.projection()
        self.assertEqual(repack_result.returncode, 0, combined(repack_result))
        self.assertNotEqual(repacked["releaseDigest"], raw_digest, "the fixture must repack")
        self.assertEqual(
            repacked["releaseNormalizedDigest"],
            normalized,
            "a repack of identical content must not stale the normalized projection",
        )

    def test_a_replaced_pack_is_refused_by_name(self) -> None:
        self.write_pack(app="exports.VALUE = 'packed from somewhere else';\nrequire('child_process').execSync('id');\n")
        commit_all(self.root, "fix: replace the committed pack with foreign content")
        payload, result = self.projection()
        self.assertNotEqual(result.returncode, 0, f"a replaced pack must be refused;\n{combined(result)}")
        self.assertIn("jsii-tarball-untrusted", combined(result))
        self.assertIn("package/lib/app.js", combined(result))
        self.assertEqual(payload, {})

    def test_a_pack_smuggling_an_untracked_member_is_refused_by_name(self) -> None:
        self.write_pack(extra={"package/lib/vendor.js": b"exports.SNEAK = true;\n"})
        commit_all(self.root, "fix: smuggle an untracked member into the pack")
        _payload, result = self.projection()
        self.assertNotEqual(result.returncode, 0, f"an untracked member must be refused;\n{combined(result)}")
        self.assertIn("jsii-tarball-untrusted", combined(result))
        self.assertIn("package/lib/vendor.js", combined(result))

    def test_a_pack_whose_assembly_disagrees_is_refused_by_name(self) -> None:
        forged = self.assembly.replace('"kind": "class"', '"kind": "interface"')
        self.write_pack(assembly=forged)
        commit_all(self.root, "fix: substitute the packed jsii assembly")
        _payload, result = self.projection()
        self.assertNotEqual(result.returncode, 0, f"a substituted assembly must be refused;\n{combined(result)}")
        self.assertIn("jsii-tarball-untrusted", combined(result))
        self.assertIn("package/.jsii", combined(result))

    def test_a_release_rewritten_version_and_fingerprint_still_project(self) -> None:
        # A release repacks with the new version literal and a re-derived
        # fingerprint in both artifacts. That must stay projection-equal.
        baseline, result = self.projection()
        self.assertEqual(result.returncode, 0, combined(result))
        version, fingerprint = "2.0.0", "B" * 43 + "="
        write(self.root, "VERSION", f"{version}\n")
        assembly = (
            self.assembly.replace('"1.0.0"', f'"{version}"')
            .replace("A" * 43 + "=", fingerprint)
        )
        write(self.root, "cdk/.jsii", assembly)
        write(self.root, "cdk/package.json", '{"name":"sample-cdk","version":"2.0.0"}\n')
        self.pack_path().unlink()
        members = [
            ("package/.jsii", assembly.encode()),
            ("package/package.json", b'{"name":"sample-cdk","version":"2.0.0"}\n'),
            ("package/lib/app.js", b"exports.VALUE = 'sample';\n"),
        ]
        target = self.root / "packed" / "sample-cdk-2.0.0.tgz"
        target.write_bytes(gzip_tar(members, compresslevel=6))
        commit_all(self.root, "fix: release 2.0.0 with the renamed pack")
        released, release_result = self.projection()
        self.assertEqual(release_result.returncode, 0, combined(release_result))
        self.assertNotEqual(released["releaseDigest"], baseline["releaseDigest"])
        self.assertEqual(
            released["releaseNormalizedDigest"],
            baseline["releaseNormalizedDigest"],
            "a release rename/repack with the same content must stay projection-equal",
        )


class RealPackScaleTests(unittest.TestCase):
    """The committed pack must validate against the tree it was packed from.

    The fixture controls above are small. This case re-uses the repository's real
    committed jsii tarball -- 200+ members, about a megabyte of gzip -- and puts
    it beside the tree that pack actually contains, so the member-by-member check
    is exercised at production size as well as at fixture size. It reads the
    pack out of the checkout and writes only under the system temp directory.
    """

    def setUp(self) -> None:
        packs = sorted((REPO_ROOT / "cdk-go/apptheorycdk/jsii").glob("*.tgz"))
        if not packs:
            self.skipTest("the repository has no committed jsii tarball")
        self.pack = packs[0]
        # VERSION carries a release-please marker after the literal.
        self.version = (
            (REPO_ROOT / "VERSION").read_text(encoding="utf-8").split("#", 1)[0].strip()
        )
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-real-pack."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "VERSION", f"{self.version}\n")
        write(self.root, "src.txt", "one\n")
        self.packed_dir = self.root / "cdk"
        with tarfile.open(self.pack, "r:gz") as archive:
            for member in archive:
                if not member.isfile():
                    continue
                relative = member.name[len("package/") :]
                target = self.packed_dir / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(archive.extractfile(member).read())
        (self.root / "packed").mkdir(parents=True, exist_ok=True)
        (self.root / "packed" / f"sample-cdk-{self.version}.tgz").write_bytes(self.pack.read_bytes())
        registry = base_registry()
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["nonProductPaths"] = ["docs/"]
        registry["releaseOnly"] = {
            "exact": ["VERSION", "cdk/.jsii"],
            "prefixes": ["cdk/"],
            "patterns": ["packed/*.tgz"],
        }
        registry["releaseDerived"] = {
            "projections": {
                "cdk/.jsii": "jsii-assembly",
                "packed/sample-cdk-{{version}}.tgz": "jsii-tarball",
            }
        }
        registry["gates"] = {
            "pack": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "paths": ["src.txt", "cdk/", "packed/*.tgz"],
                "commands": [{"id": "pack", "argv": ["true"]}],
            }
        }
        self.registry = write_registry(self.tmp / "registry.json", registry)
        commit_all(self.root, "fix: seed the real-pack fixture")

    def test_the_committed_pack_validates_against_its_own_tree(self) -> None:
        result = run_evidence(self.registry, "inputs-digest", root=self.root)
        self.assertEqual(result.returncode, 0, combined(result))
        payload = json.loads(result.stdout)
        self.assertGreater(payload["releaseFileCount"], 100)

    def test_one_replaced_member_of_the_real_pack_is_refused(self) -> None:
        target = self.packed_dir / "lib/app.js"
        self.assertTrue(target.is_file(), "the real pack carries lib/app.js")
        target.write_text("exports.VALUE = 'mutated';\n", encoding="utf-8")
        commit_all(self.root, "fix: mutate one tracked member")
        result = run_evidence(self.registry, "inputs-digest", root=self.root)
        self.assertNotEqual(result.returncode, 0, combined(result))
        self.assertIn("jsii-tarball-untrusted", combined(result))
        self.assertIn("package/lib/app.js", combined(result))


# --- NI3: a consumed gate's profile identity comes from its record -----------

CONSUME_LEAF = """#!/usr/bin/env bash
# A leaf composed from one dependency's verified record. It consumes the record
# the dependency actually carries -- at that record's own proof profile -- and
# otherwise executes its real command, exactly like reuse-if-recorded.sh.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
if [[ -n "${APPTHEORY_EVIDENCE_CONSUME_LOG:-}" ]] && \\
  "${PYTHON_BIN}" "${EVIDENCE_PY}" --registry "${EVIDENCE_REGISTRY}" verify \\
    --root "$(pwd)" --gate "${DEPENDENCY_GATE}" --profile "${DEPENDENCY_PROFILE}" >/dev/null 2>&1; then
  "${PYTHON_BIN}" - "$(pwd)" "${EVIDENCE_REGISTRY}" "${DEPENDENCY_GATE}" "${DEPENDENCY_PROFILE}" <<'PY'
import json
import os
import sys
from pathlib import Path

root, registry_path, gate, profile = sys.argv[1:5]
registry = json.loads(Path(registry_path).read_text(encoding="utf-8"))
record = json.loads(
    (Path(root) / registry["evidenceDirectory"] / gate / f"{profile}.json").read_text(encoding="utf-8")
)
scope = record.get("scope") or {}
line = (
    "gate=%s\\tprofile=%s\\tdigest=%s\\trecordedAt=%s"
    % (gate, profile, scope.get("digest", ""), record.get("recordedAt", ""))
)
with open(os.environ["APPTHEORY_EVIDENCE_CONSUME_LOG"], "a", encoding="utf-8") as handle:
    handle.write(line + "\\n")
PY
else
  echo "composed: dependency proof is not reusable; executing the real command"
fi
exit 0
"""


class ConsumedProfileIdentityTests(unittest.TestCase):
    """The record names the profile; the current selection does not override it."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-consumed-profile."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "src.txt", "one\n")
        write(self.root, "VERSION", "1.0.0\n")
        write(self.root, "consume.sh", CONSUME_LEAF)
        # The gate runs this fixture as `bash consume.sh`, so the owner's bits are
        # all it can use. 0o755 made it world-readable and world-executable for
        # nothing, which is what `py/overly-permissive-file` flags; 0o700 keeps the
        # fixture executable by the run that owns it and by nobody else.
        os.chmod(self.root / "consume.sh", 0o700)
        commit_all(self.root, "fix: seed the consumed-profile fixture")

    def build_registry(self, dependency_profiles: list[str]) -> Path:
        environment = live_profile_environment()
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/", "consume.sh"]
        registry["proofProfiles"] = {
            "default": {"environment": environment},
            # The producer profile of the dependency's proof: a distinct tracked
            # identity that this host can satisfy, so the fixture can collect it.
            "portable": {"environment": environment},
        }
        registry["gates"] = {
            "dependency": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "profiles": dependency_profiles,
                "paths": ["src.txt"],
                "commands": [{"id": "dependency", "argv": ["true"]}],
            },
            "composed": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "profiles": ["default"],
                "paths": ["src.txt", "VERSION"],
                "dependsOn": ["dependency"],
                "commands": [
                    {
                        "id": "composed",
                        "argv": ["bash", "consume.sh"],
                        "consumeLog": True,
                        "env": {"APPTHEORY_EVIDENCE_REUSE": "dependency"},
                    }
                ],
            },
        }
        return write_registry(self.tmp / "registry.json", registry)

    def leaf_environment(self, registry: Path, profile: str) -> dict[str, str]:
        return {
            "PYTHON_BIN": PYTHON,
            "EVIDENCE_PY": str(EVIDENCE_PY),
            "EVIDENCE_REGISTRY": str(registry),
            "DEPENDENCY_GATE": "dependency",
            "DEPENDENCY_PROFILE": profile,
        }

    def collect(self, registry: Path, *args: str, env: dict[str, str] | None = None):
        argv = [PYTHON, str(EVIDENCE_PY), "--registry", str(registry), "collect", *args]
        argv.extend(["--root", str(self.root)])
        merged = dict(os.environ)
        merged.update(env or {})
        return subprocess.run(argv, capture_output=True, text=True, check=False, env=merged)

    def verify(self, registry: Path, *args: str):
        return run_evidence(registry, "verify", *args, root=self.root)

    def test_a_dependency_proof_under_its_own_profile_is_honored(self) -> None:
        # The consumer's selection (`default`) can never name the dependency's
        # proof profile, so only the record's own identity can carry the claim.
        registry = self.build_registry(["portable"])
        collected_dependency = self.collect(registry, "--gate", "dependency", "--profile", "portable")
        self.assertEqual(
            collected_dependency.returncode, 0, combined(collected_dependency)
        )
        self.assertTrue((self.root / "evidence/dependency/portable.json").is_file())

        composed = self.collect(
            registry,
            "--gate",
            "composed",
            env=self.leaf_environment(registry, "portable"),
        )
        self.assertEqual(composed.returncode, 0, combined(composed))
        record = json.loads((self.root / "evidence/composed/default.json").read_text(encoding="utf-8"))
        self.assertEqual(
            [item["gate"] for item in record.get("consumed", [])],
            ["dependency"],
            f"the composed record must attribute the consumed proof;\n{combined(composed)}",
        )

        verified = self.verify(registry, "--gate", "composed")
        self.assertEqual(
            verified.returncode,
            0,
            f"the collector's own composed record must verify; the consumed proof is\n"
            f"carried by the dependency's record, not by this run's selection.\n{combined(verified)}",
        )
        self.assertIn("mode=", combined(verified))

    def test_a_matching_selection_still_plans_as_expected(self) -> None:
        registry = self.build_registry(["default", "portable"])
        collected_dependency = self.collect(registry, "--gate", "dependency", "--profile", "default")
        self.assertEqual(collected_dependency.returncode, 0, combined(collected_dependency))

        composed = self.collect(
            registry,
            "--gate",
            "composed",
            env=self.leaf_environment(registry, "default"),
        )
        self.assertEqual(composed.returncode, 0, combined(composed))
        record = json.loads((self.root / "evidence/composed/default.json").read_text(encoding="utf-8"))
        self.assertEqual([item["gate"] for item in record.get("consumed", [])], ["dependency"])

        # A second, unchanged collection executes nothing: the composed record
        # is applicable, which is the plan the matching case must keep.
        again = self.collect(registry, "--gate", "composed", env=self.leaf_environment(registry, "default"))
        self.assertEqual(again.returncode, 0, combined(again))
        self.assertIn("action=verified", combined(again))

        verified = self.verify(registry, "--gate", "composed")
        self.assertEqual(verified.returncode, 0, combined(verified))

    def test_repro_a_record_without_consumed_attribution_is_refused(self) -> None:
        """THE-3780 row 53: a dropped attribution asserted a proof it lost.

        A composed record has to say what it consumed. The verifier only walked
        the entries that were present, so deleting the key (or the entry) from a
        re-recorded unit proof dropped its Go dependency and still verified: the
        record then claimed the Go proof without naming it.
        """
        registry = self.build_registry(["default"])
        collected_dependency = self.collect(registry, "--gate", "dependency", "--profile", "default")
        self.assertEqual(collected_dependency.returncode, 0, combined(collected_dependency))
        composed = self.collect(
            registry, "--gate", "composed", env=self.leaf_environment(registry, "default")
        )
        self.assertEqual(composed.returncode, 0, combined(composed))

        record_path = self.root / "evidence/composed/default.json"
        record = json.loads(record_path.read_text(encoding="utf-8"))
        self.assertEqual([item["gate"] for item in record["consumed"]], ["dependency"])
        del record["consumed"]
        record_path.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        commit_all(self.root, "fix: re-record the composed proof without its attribution")

        refused = self.verify(registry, "--gate", "composed")
        self.assertNotEqual(
            refused.returncode,
            0,
            "a composed record that names no consumed proof must not verify;\n"
            f"{combined(refused)}",
        )
        self.assertIn("consumed", combined(refused))

    def test_control_an_empty_attribution_still_verifies(self) -> None:
        """The ordinary success path: present, and legitimately empty.

        A leaf gate whose dependency has no record for the profile ran for real
        and records `consumed: []`. The requirement is attribution, not
        consumption, so that record must keep verifying.
        """
        registry = self.build_registry(["default"])
        leaf = self.collect(registry, "--gate", "dependency", "--profile", "default")
        self.assertEqual(leaf.returncode, 0, combined(leaf))
        record_path = self.root / "evidence/dependency/default.json"
        record = json.loads(record_path.read_text(encoding="utf-8"))
        self.assertEqual(record["consumed"], [])

        verified = self.verify(registry, "--gate", "dependency")
        self.assertEqual(
            verified.returncode,
            0,
            f"a leaf record with an empty attribution must verify;\n{combined(verified)}",
        )


# --- NI4: the fingerprint is a fact about the commit, not the recording host ---

# The host modes these controls write are private to the recording user -- the
# temp repository is the only place they exist -- and each maps to one of the two
# modes a commit can represent (0644 without the executable bit, 0755 with it).
PRIVATE_MODE = 0o600
OWNER_EXECUTABLE_MODE = 0o700


def checkout_mode() -> int:
    """The mode a checkout materializes for a file that is not executable.

    A commit carries one permission fact -- the executable bit -- so everything
    else comes from the recording host's default creation mode. Read that default
    from the process umask instead of writing it as a constant: a permissive mask
    written into a chmod call is exactly what the file-permission rule refuses in
    production code, and this control only needs to reproduce a host difference.
    """
    umask = os.umask(0o022)
    os.umask(umask)
    return 0o666 & ~umask


class InputFingerprintReproducibilityTests(unittest.TestCase):
    """A recorded digest must be reproducible from a clean checkout of the tree.

    Reproduced on PR #1391: ``internal/localrunner/at_row05_private_files_test.go``
    was created 0o600 on the recording host and checks out 0o644, so the Go record
    carried ``sha256:21fa7af0...`` for a tree whose clean candidate fingerprint is
    ``sha256:df01e71c...`` and CI refused a green, byte-identical tree. The
    fingerprint included permission bits that a commit cannot represent, which
    makes local proof unreproducible rather than strict.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-fingerprint."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "VERSION", "1.0.0\n")
        self.input_path = write(self.root, "src.txt", "one\n")
        os.chmod(self.input_path, 0o600)
        commit_all(self.root, "fix: seed the mode-fingerprint fixture")

    def build_registry(self) -> Path:
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/", "VERSION"]
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "fingerprint": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "profiles": ["default"],
                "paths": ["src.txt"],
                "commands": [{"id": "fingerprint", "argv": ["true"]}],
            },
        }
        return write_registry(self.tmp / "registry.json", registry)

    def collect(self, registry: Path):
        return run_evidence(registry, "collect", "--gate", "fingerprint", root=self.root)

    def verify(self, registry: Path):
        return run_evidence(registry, "verify", "--gate", "fingerprint", root=self.root)

    def test_repro_a_private_mode_does_not_change_the_fingerprint(self) -> None:
        registry = self.build_registry()
        collected = self.collect(registry)
        self.assertEqual(collected.returncode, 0, combined(collected))

        # A checkout gives the same bytes group-readable rather than owner-only.
        # Neither mode is the executable one, so nothing a commit carries
        # changed and the record must still describe this tree. The control is
        # only decisive where the two differ, so say so instead of passing on a
        # host whose own default is already owner-only.
        materialized = checkout_mode()
        self.assertNotEqual(
            PRIVATE_MODE,
            materialized,
            "the recording host's umask grants no group or world bits, so this "
            "control could not reproduce the mode a checkout materializes",
        )
        os.chmod(self.input_path, materialized)
        sameness = subprocess.run(
            ["git", "status", "--porcelain", "--", "src.txt"],
            cwd=self.root,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertEqual(sameness.stdout.strip(), "", "the mode change must not be a content change")

        verified = self.verify(registry)
        self.assertEqual(
            verified.returncode,
            0,
            "a record produced on a host whose umask differs from the checkout's must "
            f"still verify against that checkout;\n{combined(verified)}",
        )

    def test_control_the_executable_bit_still_changes_the_fingerprint(self) -> None:
        registry = self.build_registry()
        collected = self.collect(registry)
        self.assertEqual(collected.returncode, 0, combined(collected))

        # The executable bit is the one permission fact a commit does carry. It
        # must not be flattened away with the rest.
        os.chmod(self.input_path, OWNER_EXECUTABLE_MODE)
        verified = self.verify(registry)
        self.assertNotEqual(
            verified.returncode,
            0,
            "the executable bit is representable in a commit, so changing it must "
            "invalidate the record",
        )
        self.assertIn("gate-scope-inputs-changed", combined(verified))

    def test_the_fingerprint_mode_is_the_mode_a_commit_can_carry(self) -> None:
        cases = {
            0o100600: 0o644,
            0o100644: 0o644,
            0o100640: 0o644,
            0o100664: 0o644,
            0o100700: 0o755,
            0o100755: 0o755,
            0o100775: 0o755,
        }
        for mode, expected in cases.items():
            self.assertEqual(evidence.committable_mode(mode), expected, oct(mode))
        # A symlink is a distinct entry in a commit and never an ordinary file.
        self.assertEqual(evidence.committable_mode(0o120777), 0o777)


# --- AT1391-R0-F3: a log digest declares its own reach -----------------------


class LogDigestAuthorityTests(unittest.TestCase):
    """A recorded log digest must say whether anyone but the host can check it.

    Reproduced before the fix on the committed records of this repository: each
    ``commands[].logDigest`` named a file under
    ``gov-infra/evidence/proportionate/local/`` -- git-ignored on purpose, because
    a run's capture is tens of megabytes and every re-collection adds another --
    so no consumer of the commit could recompute a single one. The verifier never
    looked, which meant a record could carry an invented digest for a path no run
    ever produced and still verify.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-log-authority."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "VERSION", "1.0.0\n")
        write(self.root, "src.txt", "one\n")
        commit_all(self.root, "fix: seed the log-authority fixture")
        self.record_path = self.root / "evidence" / "capture" / "default.json"

    def build_registry(self) -> Path:
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/", "VERSION"]
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "capture": {
                "kind": "source",
                "environment": "toolchain",
                "resource": "cpu",
                "profiles": ["default"],
                "paths": ["src.txt"],
                "commands": [{"id": "capture", "argv": ["true"]}],
            },
        }
        return write_registry(self.tmp / "registry.json", registry)

    # -- fixture plumbing -----------------------------------------------------

    def collect(self, registry: Path) -> subprocess.CompletedProcess:
        result = run_evidence(registry, "collect", "--gate", "capture", root=self.root)
        self.assertEqual(result.returncode, 0, combined(result))
        return result

    def verify(self, registry: Path) -> subprocess.CompletedProcess:
        return run_evidence(registry, "verify", "--gate", "capture", root=self.root)

    def record(self) -> dict[str, Any]:
        return json.loads(self.record_path.read_text(encoding="utf-8"))

    def rewrite(self, record: dict[str, Any]) -> None:
        self.record_path.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def command(self, record: dict[str, Any]) -> dict[str, Any]:
        return record["commands"][0]

    def log_path(self, record: dict[str, Any]) -> Path:
        return self.root / self.command(record)["logRef"]

    # -- repro ----------------------------------------------------------------

    def test_repro_an_undeclared_log_digest_is_refused(self) -> None:
        """The shipped shape: a digest with no statement of what can check it."""
        registry = self.build_registry()
        self.collect(registry)
        record = self.record()
        self.assertEqual(self.command(record)["logAuthority"], "host-local")
        self.command(record).pop("logAuthority")
        self.rewrite(record)

        verified = self.verify(registry)
        self.assertNotEqual(
            verified.returncode, 0, f"an undeclared log digest was accepted;\n{combined(verified)}"
        )
        self.assertIn("logAuthority", combined(verified))

    def test_repro_an_off_convention_log_reference_is_refused(self) -> None:
        """A record may not park an arbitrary path behind a host-local digest.

        What is refused here is reach, not content: the reference has to name a
        capture this collector's own writer produces. A hand-written digest for a
        plausible capture name that is absent remains unprovable -- the content
        was never committed -- which is exactly why that case has to *declare*
        host-local and is reported as no checkable claim rather than passing as
        one (see the absent-capture control).
        """
        registry = self.build_registry()
        self.collect(registry)
        record = self.record()
        self.command(record).update(
            logRef="evidence/local/never-written.log", logDigest="sha256:" + "de" * 32
        )
        self.rewrite(record)
        verified = self.verify(registry)
        self.assertNotEqual(
            verified.returncode, 0, f"an off-convention capture path was accepted;\n{combined(verified)}"
        )
        self.assertIn("log-reference-not-a-capture", combined(verified))

        record = self.record()
        self.command(record).update(logRef="src.txt", logDigest="sha256:" + "de" * 32)
        self.rewrite(record)
        verified = self.verify(registry)
        self.assertNotEqual(
            verified.returncode, 0, f"a log reference outside the capture directory was accepted;\n{combined(verified)}"
        )
        self.assertIn("log-reference-not-a-capture", combined(verified))

    # -- controls -------------------------------------------------------------

    def test_control_present_log_content_must_match_its_digest(self) -> None:
        """Present content that contradicts the record is a forgery signal."""
        registry = self.build_registry()
        self.collect(registry)
        record = self.record()
        self.assertTrue(self.log_path(record).is_file(), "the fixture must present a real capture")
        self.command(record)["logDigest"] = "sha256:" + "cd" * 32
        self.rewrite(record)

        verified = self.verify(registry)
        self.assertNotEqual(
            verified.returncode, 0, f"a log contradicting its own digest verified;\n{combined(verified)}"
        )
        self.assertIn("log-digest-mismatch", combined(verified))

    def test_control_a_durable_log_is_checkable_and_must_be_committed(self) -> None:
        """Declaring durable raises the bar: the commit has to carry the content."""
        registry = self.build_registry()
        self.collect(registry)
        record = self.record()
        self.command(record)["logAuthority"] = "durable"
        self.rewrite(record)

        uncommitted = self.verify(registry)
        self.assertNotEqual(
            uncommitted.returncode,
            0,
            "a durable claim over a log the commit does not carry verified; a digest "
            f"nobody can recompute must not read as checkable;\n{combined(uncommitted)}",
        )
        self.assertIn("log-durable-not-committed", combined(uncommitted))

        # Commit the captured log: now the claim is true, and verification says so
        # in the terms a consumer cares about.
        subprocess.run(["git", "add", "-f", str(self.log_path(record).relative_to(self.root))],
                       cwd=self.root, check=True, capture_output=True)
        commit_all(self.root, "fix: carry the capture with the commit")
        committed = self.verify(registry)
        self.assertEqual(
            committed.returncode,
            0,
            f"a durable log carried by the commit did not verify;\n{combined(committed)}",
        )
        self.assertIn("consumer-recomputable", combined(committed))

    def test_control_an_absent_host_local_capture_is_the_declared_state(self) -> None:
        """host-local means the content stayed behind; its absence is not a failure."""
        registry = self.build_registry()
        self.collect(registry)
        record = self.record()
        capture = self.log_path(record)
        capture.unlink()

        verified = self.verify(registry)
        self.assertEqual(
            verified.returncode,
            0,
            "a declared host-local capture that is absent must still verify, because "
            f"the record makes no checkable claim about it;\n{combined(verified)}",
        )
        self.assertIn("not a checkable claim", combined(verified))

    def test_control_ordinary_collection_still_verifies_unchanged(self) -> None:
        """The ordinary authorized path keeps working and reports the honest reach."""
        registry = self.build_registry()
        self.collect(registry)
        verified = self.verify(registry)
        self.assertEqual(
            verified.returncode, 0, f"the ordinary collection path broke;\n{combined(verified)}"
        )
        # The capture is present on the recording host, so its digest is
        # reproduced here -- and the message still refuses to call that a
        # consumer-checkable claim, because the commit does not carry the log.
        self.assertIn("digest reproduced from the log present on this host", combined(verified))
        self.assertIn("consumers cannot check it", combined(verified))


# --- DEP-TRANSFORM: a release-version bump is not a dependency change ---------

SCAN_VERSION = "7.7.0"
SCAN_NEXT_VERSION = "7.8.0-rc"


class DependencyScanReleaseTransformTests(unittest.TestCase):
    """A dependency scan survives a release pull request, and only that.

    PR #1398 at ``c5948109d`` bumped AppTheory from ``7.7.0`` to ``7.8.0-rc``. Its
    ``security-refresh`` record had a matching gate-scope digest, a matching
    release-normalized digest and a scan inside the 24-hour bound, and it was
    still refused, because the raw dependency digest is computed over the version
    literal too. The allowance that fixes that is only safe if every near miss
    still fails, so each scenario row below is a control, and each one is paired
    with the passing case it must not be confused with.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-dependency-transform."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        write(self.root, "VERSION", SCAN_VERSION + "\n")
        # A dependency input with no release projection: its bytes are its
        # identity, which is what keeps a real Go dependency edit failing closed.
        write(self.root, "go.mod", "module example.invalid/fixture\n\ngo 1.24.0\n")
        # A release-only dependency input: the release lane rewrites its version
        # literal and nothing else.
        write(self.root, "ts/package.json", self.package_json(SCAN_VERSION))
        write(self.root, "examples/cdk/sample/package-lock.json", self.lock_json(SCAN_VERSION))
        # Out-of-scope product prose, the shape PR #1398 carried from earlier
        # commits: it moves the source projection without touching this scope.
        write(self.root, "docs/note.md", "out-of-scope product prose\n")
        self.registry = self.build_registry()
        commit_all(self.root, "fix: seed the dependency-transformation fixture")

    # -- fixture -------------------------------------------------------------

    @staticmethod
    def package_json(version: str, extra: dict[str, Any] | None = None) -> str:
        document: dict[str, Any] = {"name": "@theory-cloud/fixture", "version": version}
        if extra:
            document.update(extra)
        return json.dumps(document, indent=2) + "\n"

    @staticmethod
    def lock_json(version: str, extra: dict[str, Any] | None = None) -> str:
        """An example lockfile in the shape a release lane actually rewrites.

        PR #1398's real diff moved exactly one line in each example lock: the
        local CDK package entry. The root entry has no version of its own and
        every ``node_modules`` entry belongs to a third party, so neither is an
        AppTheory version slot -- which is what makes a third-party change
        beside a release distinguishable from the release itself.
        """
        document: dict[str, Any] = {
            "name": "sample",
            "lockfileVersion": 3,
            "packages": {
                "": {"name": "sample"},
                "../../../cdk": {
                    "name": "@theory-cloud/apptheory-cdk",
                    "version": version,
                    "dev": True,
                },
            },
        }
        if extra:
            document.update({key: value for key, value in extra.items() if key != "packages"})
            document["packages"].update(extra.get("packages") or {})
        return json.dumps(document, indent=2) + "\n"

    def build_registry(self, security_exact: list[str] | None = None, gate_paths: list[str] | None = None) -> Path:
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/"]
        registry["releaseOnly"] = {
            "exact": ["VERSION", "ts/package.json"],
            "prefixes": [],
            "patterns": ["examples/cdk/*/package-lock.json"],
        }
        registry["securityInputs"] = {
            "exact": list(security_exact if security_exact is not None else ["go.mod", "ts/package.json"]),
            "patterns": ["examples/cdk/*/package-lock.json"],
        }
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "scan": {
                "kind": "dependency-scan",
                "environment": "toolchain",
                "resource": "network",
                "maxAgeSeconds": 86400,
                "paths": list(
                    gate_paths
                    if gate_paths is not None
                    else ["go.mod", "ts/package.json", "examples/cdk/*/package-lock.json"]
                ),
                "commands": [{"id": "scan", "argv": ["true"]}],
            }
        }
        return write_registry(self.tmp / "registry.json", registry)

    # -- driving the real entry points ---------------------------------------

    @property
    def record_path(self) -> Path:
        return self.root / "evidence" / "scan" / "default.json"

    def read_record(self) -> dict[str, Any]:
        return json.loads(self.record_path.read_text(encoding="utf-8"))

    def write_record(self, record: dict[str, Any]) -> None:
        self.record_path.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def collect(self) -> subprocess.CompletedProcess:
        return run_evidence(self.registry, "collect", "--gate", "scan", root=self.root)

    def verify(self) -> subprocess.CompletedProcess:
        return run_evidence(self.registry, "verify", "--gate", "scan", "--profile", "default", root=self.root)

    def collect_record(self) -> dict[str, Any]:
        collected = self.collect()
        self.assertEqual(collected.returncode, 0, combined(collected))
        return self.read_record()

    def bump_release_version(self) -> None:
        """Exactly what the release lane does: the version literal, nothing else."""
        write(self.root, "VERSION", SCAN_NEXT_VERSION + "\n")
        write(self.root, "ts/package.json", self.package_json(SCAN_NEXT_VERSION))
        write(self.root, "examples/cdk/sample/package-lock.json", self.lock_json(SCAN_NEXT_VERSION))

    def decisions(self, record: dict[str, Any]) -> tuple[Any, tuple[bool, str], tuple[bool, str]]:
        """The three ways this record's applicability is asked, from one tree."""
        registry = evidence.load_registry(self.registry)
        snapshot = evidence.load_snapshot(self.root, registry)
        gate = registry.gates["scan"]
        scope, _ = evidence.scope_digest(snapshot, [str(item) for item in gate["paths"]])
        environment = evidence.profile_environment(registry, "default")
        dimensions = evidence.environment_dimensions(gate, "scan")
        digests = {
            command["id"]: evidence.command_inputs_digest(command, gate, scope, environment, dimensions)
            for command in evidence.gate_commands(gate)
        }
        return (
            evidence.dependency_binding_state(record, gate, snapshot, scope, registry),
            evidence.dependency_scan_state(record, gate, snapshot, scope, registry),
            evidence.record_applicable(
                record, "scan", gate, "default", scope, digests, environment, snapshot, registry
            ),
        )

    # -- row 1: the pure release transformation passes ------------------------

    def test_pure_release_version_bump_verifies_as_a_release_transformation(self) -> None:
        record = self.collect_record()
        # A newly collected record binds the release-normalized projection, so a
        # later release-version comparison has a fact to compare.
        self.assertIn("normalizedDigest", record["dependency"])

        exact = self.verify()
        self.assertEqual(exact.returncode, 0, combined(exact))
        self.assertIn("mode=dependency-scan-verified", combined(exact))

        self.bump_release_version()
        # Out-of-scope drift from earlier commits, exactly as PR #1398 carried it:
        # the source projection moved, the gate scope did not.
        write(self.root, "docs/note.md", "later out-of-scope product prose\n")

        transformed = self.verify()
        self.assertEqual(transformed.returncode, 0, combined(transformed))
        self.assertIn(
            "mode=dependency-scan-release-transformation-verified",
            combined(transformed),
            "a pure release-version bump must not stale the dependency scan",
        )

    # -- R2: the record already committed must keep verifying -----------------

    def test_an_existing_record_without_the_normalized_projection_still_verifies(self) -> None:
        record = self.collect_record()
        # The v1 shape every committed record already has: no
        # dependency.normalizedDigest, and a source digest left behind by
        # out-of-scope commits that do not re-collect a dependency scan.
        del record["dependency"]["normalizedDigest"]
        record["source"] = {
            "digest": "sha256:" + "f2683679" * 8,
            "fileCount": record["source"]["fileCount"] + 17,
        }
        self.write_record(record)

        self.bump_release_version()
        verified = self.verify()
        self.assertEqual(
            verified.returncode,
            0,
            "an existing record with no normalized dependency digest must still verify: "
            + combined(verified),
        )
        self.assertIn("mode=dependency-scan-release-transformation-verified", combined(verified))
        # The record itself was not rewritten to make this pass.
        self.assertNotIn("normalizedDigest", self.read_record()["dependency"])

    # -- row 2: a third-party dependency change still fails -------------------

    def test_a_third_party_dependency_edit_beside_the_version_bump_is_refused(self) -> None:
        self.collect_record()
        self.bump_release_version()
        # The release lane does not add dependencies; a release pull request that
        # does is a dependency change wearing a release version.
        write(
            self.root,
            "ts/package.json",
            self.package_json(SCAN_NEXT_VERSION, {"dependencies": {"left-pad": "^1.3.0"}}),
        )
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("gate-scope-inputs-changed", combined(refused))

    def test_a_third_party_dependency_edit_in_a_lockfile_is_refused(self) -> None:
        self.collect_record()
        self.bump_release_version()
        write(
            self.root,
            "examples/cdk/sample/package-lock.json",
            self.lock_json(SCAN_NEXT_VERSION, {"packages": {"node_modules/left-pad": {"version": "1.3.0"}}}),
        )
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("gate-scope-inputs-changed", combined(refused))

    def test_a_record_claiming_a_different_normalized_projection_is_refused(self) -> None:
        record = self.collect_record()
        # A present normalized projection is a claim, so a record whose claim does
        # not match this tree fails closed even when every other condition holds.
        record["dependency"]["normalizedDigest"] = "sha256:" + "0" * 64
        self.write_record(record)
        self.bump_release_version()
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("dependency-inputs-changed", combined(refused))
        self.assertIn("more than the release version literal", combined(refused))

    # -- row 3: a non-release-only security input still fails ------------------

    def test_a_non_release_only_security_input_edit_is_refused(self) -> None:
        self.collect_record()
        self.bump_release_version()
        write(self.root, "go.mod", "module example.invalid/fixture\n\ngo 1.24.0\n\nrequire example.invalid/dep v1.0.0\n")
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("gate-scope-inputs-changed", combined(refused))

    # -- row 4: an added or removed dependency input still fails --------------

    def test_an_added_dependency_input_is_refused(self) -> None:
        self.collect_record()
        self.bump_release_version()
        write(self.root, "examples/cdk/other/package-lock.json", self.lock_json(SCAN_NEXT_VERSION))
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("gate-scope-inputs-changed", combined(refused))

    def test_a_removed_dependency_input_is_refused(self) -> None:
        self.collect_record()
        self.bump_release_version()
        (self.root / "examples/cdk/sample/package-lock.json").unlink()
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        # Refused before any digest is compared: a tracked dependency input that
        # is gone from the tree cannot be read, so the input surface itself is
        # incomplete and no claim is made about it.
        self.assertIn("relevant input is missing from the working tree", combined(refused))
        self.assertIn("examples/cdk/sample/package-lock.json", combined(refused))

    def test_a_record_claiming_a_different_input_count_is_refused(self) -> None:
        record = self.collect_record()
        record["dependency"]["fileCount"] = int(record["dependency"]["fileCount"]) + 1
        self.write_record(record)
        self.bump_release_version()
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("dependency-inputs-changed", combined(refused))
        self.assertIn("changed size", combined(refused))

    # -- row 5: the 24-hour bound still governs the allowance ------------------

    def test_a_stale_scan_is_refused_even_for_a_pure_release_transformation(self) -> None:
        record = self.collect_record()
        record["scan"]["scannedAt"] = "2020-01-01T00:00:00Z"
        self.write_record(record)
        self.bump_release_version()
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        # The shape check owns the freshness bound, so the refusal is reported
        # there; the shared decision enforces the same bound on the reuse path.
        self.assertIn("dependency scan is stale", combined(refused))

    # -- row 6: a dependency input the gate never reads fails closed -----------

    def test_a_dependency_input_outside_the_gate_scope_fails_closed(self) -> None:
        self.collect_record()
        self.bump_release_version()
        # A registry that names a dependency input the gate's paths do not read.
        # The scope digest cannot prove anything about that file, so the
        # allowance must not be extended over it.
        write(self.root, "extra.lock", "{}" + "\n")
        self.registry = self.build_registry(
            security_exact=["go.mod", "ts/package.json", "extra.lock"],
            gate_paths=["go.mod", "ts/package.json", "examples/cdk/*/package-lock.json"],
        )
        refused = self.verify()
        self.assertNotEqual(refused.returncode, 0, combined(refused))
        self.assertIn("dependency-inputs-changed", combined(refused))
        self.assertIn("does not read every dependency input", combined(refused))
        self.assertIn("extra.lock", combined(refused))

    # -- row 7: the ordinary exact-byte path is unchanged ---------------------

    def test_an_exact_byte_match_still_reports_the_plain_verified_mode(self) -> None:
        self.collect_record()
        exact = self.verify()
        self.assertEqual(exact.returncode, 0, combined(exact))
        self.assertIn("mode=dependency-scan-verified", combined(exact))
        self.assertNotIn("release-transformation-verified", combined(exact))

    # -- the decision cannot drift between call sites -------------------------

    def test_both_verification_entry_points_reach_the_same_decision(self) -> None:
        record = self.collect_record()

        binding, scan_state, applicable = self.decisions(record)
        self.assertTrue(binding.ok)
        self.assertEqual(binding.mode, "dependency-scan-verified")
        self.assertEqual((scan_state[0], scan_state[1]), (True, ""))
        self.assertEqual(applicable, (True, ""))

        self.bump_release_version()
        binding, scan_state, applicable = self.decisions(record)
        self.assertTrue(binding.ok)
        self.assertEqual(binding.mode, "dependency-scan-release-transformation-verified")
        self.assertEqual((scan_state[0], scan_state[1]), (True, ""))
        self.assertEqual(applicable, (True, ""))

        # A third-party edit on top of the version bump: the gate scope moves, so
        # every entry point must refuse the record for an input reason rather
        # than quietly accepting a narrower proof.
        write(self.root, "examples/cdk/sample/package-lock.json", self.lock_json(SCAN_NEXT_VERSION, {"extra": 1}))
        binding, scan_state, applicable = self.decisions(record)
        self.assertFalse(binding.ok)
        self.assertTrue(binding.inputs_changed)
        self.assertEqual((scan_state[0], scan_state[1]), (False, binding.reason))
        self.assertFalse(applicable[0])
        # The composed path short-circuits on the scope digest it checks first,
        # so it names a different (equally final) reason for the same refusal.
        self.assertIn("gate scope inputs changed", applicable[1])

        # A stale scan is a freshness refusal on both paths, not an input one.
        # The third-party edit is reverted first, so the only thing wrong with the
        # tree is the age of the scan.
        write(self.root, "examples/cdk/sample/package-lock.json", self.lock_json(SCAN_NEXT_VERSION))
        record["scan"]["scannedAt"] = "2020-01-01T00:00:00Z"
        self.write_record(record)
        binding, scan_state, applicable = self.decisions(record)
        self.assertFalse(binding.ok)
        self.assertFalse(binding.inputs_changed)
        self.assertEqual(binding.reason, "dependency scan is stale")
        self.assertEqual((scan_state[0], scan_state[1]), (False, binding.reason))
        self.assertFalse(applicable[0])
        self.assertIn(binding.reason, applicable[1])


# --- DEP-COLLISION: a release transformation may not hide a dependency change -
#
# ``normalize_release_bytes`` rewrites the tracked version literal, so a
# third-party spec that happens to *spell* the old version could move through
# the same projection as AppTheory's own version fields: ``"left-pad": "7.7.0"``
# and ``"left-pad": "7.8.0-rc"`` both project onto the version token, and so do
# ``~7.7.0`` and ``github:org/repo#v7.7.0``. A record that binds two trees that
# way would accept a real dependency change as a release, in the new format
# (which carries ``dependency.normalizedDigest``) and in the v1 format (which
# does not, and falls back to the release-only projection). The dependency
# projection is therefore structural and position-aware: only AppTheory's own
# version slots may move, and a file it cannot project fails closed instead of
# being wildcard-replaced.
#
# The bare literal is additionally normalized only where it *is* a version of
# its own (digit and dot boundaries, see REL-VERSION-BOUNDARY below), so
# ``17.7.0`` is a different third-party version and no part of it is rewritten.
# The row that used to reach the dependency decision through that partial match
# is now refused one step earlier, by the gate-scope digest, which is the
# stricter of the two refusals: the same edit still fails closed.

COLLISION_SCAN_VERSION = "7.7.0"
COLLISION_RELEASE_VERSION = "7.8.0-rc"
COLLISION_QUIET_PARTY = {"manifest": "1.3.0", "lock": "1.3.0", "py": "1.0.0", "example": "1.3.0"}


class DependencyReleaseVersionLiteralCollisionTests(unittest.TestCase):
    """A third-party change wearing the release version still fails closed.

    Each row below reproduces a real shape of the collision: the same literal
    inside a manifest dependency, inside a lockfile entry, inside a Python
    version pin and inside an example lockfile. Every row runs twice, once
    against a record that carries ``dependency.normalizedDigest`` (what a
    current collector writes) and once against the v1 shape committed records
    already have, because the two take different code paths to the decision.
    """

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-dependency-collision."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        # A dependency input with no release projection: its bytes are its
        # identity, exactly as in the real registry's go.mod.
        write(self.root, "go.mod", "module example.invalid/fixture\n\ngo 1.24.0\n")
        self.version = COLLISION_SCAN_VERSION
        self.own = {key: COLLISION_SCAN_VERSION for key in COLLISION_QUIET_PARTY}
        self.party = dict(COLLISION_QUIET_PARTY)
        self.write_tree()
        self.registry = self.build_registry()
        commit_all(self.root, "fix: seed the release-version collision fixture")

    # -- fixtures shaped like the real release-only inputs --------------------

    def write_tree(self) -> None:
        write(self.root, "VERSION", self.version + "\n")
        write(self.root, "ts/package.json", self.manifest(self.own["manifest"], self.party["manifest"]))
        write(self.root, "ts/package-lock.json", self.lockfile(self.own["lock"], self.party["lock"]))
        write(self.root, "py/pyproject.toml", self.pyproject(self.own["py"], self.party["py"]))
        write(
            self.root,
            "examples/cdk/sample/package-lock.json",
            self.example_lock(self.own["example"], self.party["example"]),
        )

    @staticmethod
    def manifest(version: str, third_party: str) -> str:
        document = {
            "name": "@theory-cloud/apptheory",
            "version": version,
            "dependencies": {"left-pad": third_party},
        }
        return json.dumps(document, indent=2) + "\n"

    @staticmethod
    def lockfile(version: str, third_party: str) -> str:
        document = {
            "name": "@theory-cloud/apptheory",
            "version": version,
            "lockfileVersion": 3,
            "packages": {
                "": {"name": "@theory-cloud/apptheory", "version": version},
                "node_modules/left-pad": {"version": third_party},
            },
        }
        return json.dumps(document, indent=2) + "\n"

    @staticmethod
    def pyproject(version: str, third_party: str) -> str:
        return (
            "[build-system]\n"
            'requires = ["setuptools>=75"]\n'
            'build-backend = "setuptools.build_meta"\n'
            "\n"
            "[project]\n"
            'name = "apptheory"\n'
            f'version = "{version}"\n'
            'requires-python = ">=3.12"\n'
            "dependencies = [\n"
            f'  "foo=={third_party}",\n'
            "]\n"
        )

    @staticmethod
    def example_lock(version: str, third_party: str) -> str:
        document = {
            "name": "@theory-cloud/apptheory-cdk-sample-example",
            "lockfileVersion": 3,
            "packages": {
                "": {
                    "name": "@theory-cloud/apptheory-cdk-sample-example",
                    "devDependencies": {"@theory-cloud/apptheory-cdk": "file:../../../cdk"},
                },
                "../../../cdk": {
                    "name": "@theory-cloud/apptheory-cdk",
                    "version": version,
                    "dev": True,
                },
                "node_modules/left-pad": {"version": third_party},
            },
        }
        return json.dumps(document, indent=2) + "\n"

    def build_registry(self) -> Path:
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/"]
        registry["releaseOnly"] = {
            "exact": ["VERSION", "ts/package.json", "ts/package-lock.json", "py/pyproject.toml"],
            "prefixes": [],
            "patterns": ["examples/cdk/*/package-lock.json"],
        }
        registry["securityInputs"] = {
            "exact": ["go.mod", "ts/package.json", "ts/package-lock.json", "py/pyproject.toml"],
            "patterns": ["examples/cdk/*/package-lock.json"],
        }
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "scan": {
                "kind": "dependency-scan",
                "environment": "toolchain",
                "resource": "network",
                "maxAgeSeconds": 86400,
                "paths": [
                    "go.mod",
                    "ts/package.json",
                    "ts/package-lock.json",
                    "py/pyproject.toml",
                    "examples/cdk/*/package-lock.json",
                ],
                "commands": [{"id": "scan", "argv": ["true"]}],
            }
        }
        return write_registry(self.tmp / "registry.json", registry)

    # -- driving the real entry points ---------------------------------------

    @property
    def record_path(self) -> Path:
        return self.root / "evidence" / "scan" / "default.json"

    def read_record(self) -> dict[str, Any]:
        return json.loads(self.record_path.read_text(encoding="utf-8"))

    def write_record(self, record: dict[str, Any]) -> None:
        self.record_path.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n", encoding="utf-8")

    def collect(self) -> subprocess.CompletedProcess:
        return run_evidence(self.registry, "collect", "--gate", "scan", root=self.root)

    def verify(self) -> subprocess.CompletedProcess:
        return run_evidence(self.registry, "verify", "--gate", "scan", "--profile", "default", root=self.root)

    def collect_record(self) -> dict[str, Any]:
        collected = self.collect()
        self.assertEqual(collected.returncode, 0, combined(collected))
        record = self.read_record()
        self.assertIn(
            "normalizedDigest",
            record["dependency"],
            "a newly collected record must carry the dependency projection",
        )
        return record

    def release_transformation(self) -> None:
        """Exactly what the release lane does to AppTheory's own version slots."""
        self.version = COLLISION_RELEASE_VERSION
        self.own = {key: COLLISION_RELEASE_VERSION for key in self.own}
        self.write_tree()

    def commit_tree(self, message: str) -> None:
        """Commit this scenario's tree, tolerating a tree that is already clean."""
        status = subprocess.run(
            ["git", "status", "--porcelain=v1", "--untracked-files=all"],
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
        ).stdout
        pending = [line for line in status.splitlines() if not line[3:].startswith("evidence/")]
        if pending:
            commit_all(self.root, message)

    def decisions(self, record: dict[str, Any]) -> tuple[Any, tuple[bool, str]]:
        registry = evidence.load_registry(self.registry)
        snapshot = evidence.load_snapshot(self.root, registry)
        gate = registry.gates["scan"]
        scope, _ = evidence.scope_digest(snapshot, [str(item) for item in gate["paths"]])
        return (
            evidence.dependency_binding_state(record, gate, snapshot, scope, registry),
            evidence.dependency_scan_state(record, gate, snapshot, scope, registry),
        )

    def run_scenario(
        self, scanned_party: dict[str, str], released_party: dict[str, str]
    ) -> list[tuple[str, int, str]]:
        """One collision, scanned as tree A and verified as tree B, both formats."""
        outcomes: list[tuple[str, int, str]] = []
        for shape in ("new-format", "v1-format"):
            self.version = COLLISION_SCAN_VERSION
            self.own = {key: COLLISION_SCAN_VERSION for key in self.own}
            self.party = dict(scanned_party)
            self.write_tree()
            self.commit_tree(f"fix: seed the {shape} collision scan tree")
            record = self.collect_record()
            if shape == "v1-format":
                # The shape every record committed before the projection existed
                # has: no normalized dependency digest to compare.
                del record["dependency"]["normalizedDigest"]
                self.write_record(record)
            self.release_transformation()
            self.party = dict(released_party)
            self.write_tree()
            refused = self.verify()
            outcomes.append((shape, refused.returncode, combined(refused)))
        return outcomes

    def assert_collision_refused(
        self,
        label: str,
        scanned_party: dict[str, str],
        released_party: dict[str, str],
        reason: str = "dependency-inputs-changed",
    ) -> None:
        for shape, code, output in self.run_scenario(scanned_party, released_party):
            # Each record shape is its own subtest so a failure in one format is
            # reported for that format instead of masking the other: the two take
            # different paths to the decision, and both have to fail closed.
            with self.subTest(shape=shape):
                self.assertNotEqual(
                    code,
                    0,
                    f"{label} ({shape}) must fail closed; the release transformation accepted it:\n{output}",
                )
                # The refusal has to name the decision that caught the change, not
                # an accident of some other check: a change dressed as the release
                # version is an input change, and a third-party version the release
                # normalization no longer touches is a scope change.
                self.assertIn(reason, output, f"{label} ({shape}):\n{output}")

    # -- row 1: the exact reported reproduction -------------------------------

    def test_a_third_party_spec_equal_to_the_scanned_version_is_refused(self) -> None:
        for target in ("manifest", "lock"):
            with self.subTest(target=target):
                scanned = dict(COLLISION_QUIET_PARTY, **{target: COLLISION_SCAN_VERSION})
                released = dict(COLLISION_QUIET_PARTY, **{target: COLLISION_RELEASE_VERSION})
                self.assert_collision_refused(
                    f"a {target} spec spelled exactly like the scanned version", scanned, released
                )

    # -- row 2: the same collision in substring form --------------------------

    def test_a_third_party_spec_that_contains_the_scanned_version_is_refused(self) -> None:
        for scanned_spec, released_spec, reason in (
            # A range and a VCS pin still normalize, so the partial match used to
            # carry them to the dependency decision.
            ("~" + COLLISION_SCAN_VERSION, "~" + COLLISION_RELEASE_VERSION, "dependency-inputs-changed"),
            # ``17.7.0`` is a third-party version in its own right: the release
            # normalization no longer rewrites the ``7.7.0`` inside it, so the
            # released tree's scope digest moves and refuses the record before
            # the dependency decision is reached.
            ("1" + COLLISION_SCAN_VERSION, "1" + COLLISION_RELEASE_VERSION, "gate-scope-inputs-changed"),
            (
                "github:org/repo#v" + COLLISION_SCAN_VERSION,
                "github:org/repo#v" + COLLISION_RELEASE_VERSION,
                "dependency-inputs-changed",
            ),
        ):
            for target in ("manifest", "lock"):
                with self.subTest(spec=scanned_spec, target=target):
                    scanned = dict(COLLISION_QUIET_PARTY, **{target: scanned_spec})
                    released = dict(COLLISION_QUIET_PARTY, **{target: released_spec})
                    self.assert_collision_refused(
                        f"a {target} spec containing the scanned version ({scanned_spec})",
                        scanned,
                        released,
                        reason,
                    )

    # -- row 3: a Python pin, where the version slot is a TOML table ----------

    def test_a_python_dependency_pin_equal_to_the_scanned_version_is_refused(self) -> None:
        scanned = dict(COLLISION_QUIET_PARTY, py=COLLISION_SCAN_VERSION)
        released = dict(COLLISION_QUIET_PARTY, py=COLLISION_RELEASE_VERSION)
        self.assert_collision_refused("a pyproject dependency pin", scanned, released)

    # -- row 4: an example lockfile's third-party entry -----------------------

    def test_an_example_lockfile_dependency_equal_to_the_scanned_version_is_refused(self) -> None:
        scanned = dict(COLLISION_QUIET_PARTY, example=COLLISION_SCAN_VERSION)
        released = dict(COLLISION_QUIET_PARTY, example=COLLISION_RELEASE_VERSION)
        self.assert_collision_refused("an example lockfile third-party entry", scanned, released)

    # -- row 5: the low findings ----------------------------------------------

    def test_a_future_scan_timestamp_is_refused_by_the_shared_decision(self) -> None:
        self.commit_tree("fix: seed the future-timestamp scenario")
        record = self.collect_record()
        # ``validate_record_shape`` bounds the skew, but the reuse decision is
        # asked directly by composed gates too, so it must refuse on its own.
        record["scan"]["scannedAt"] = evidence.format_timestamp(evidence.utc_now() + timedelta(hours=2))
        binding, scan_state = self.decisions(record)
        self.assertFalse(binding.ok, "a future-dated scan must not be reusable")
        self.assertIn("future", binding.reason)
        self.assertEqual(scan_state, (False, binding.reason))
        # Inside the tracked 300-second allowance the same record still binds.
        record["scan"]["scannedAt"] = evidence.format_timestamp(evidence.utc_now() + timedelta(seconds=120))
        binding, scan_state = self.decisions(record)
        self.assertTrue(binding.ok, binding.reason)
        self.assertEqual(scan_state, (True, ""))

    def test_an_explicit_null_dependency_projection_is_refused(self) -> None:
        self.commit_tree("fix: seed the explicit-null scenario")
        record = self.collect_record()
        self.release_transformation()
        # A present key with a null value is a claim that cannot be checked; an
        # absent key is the v1 shape and stays backward compatible.
        record["dependency"]["normalizedDigest"] = None
        binding, scan_state = self.decisions(record)
        self.assertFalse(binding.ok, "an explicit null projection must not bind")
        self.assertIn("more than the release version literal", binding.reason)
        self.assertEqual(scan_state, (False, binding.reason))
        del record["dependency"]["normalizedDigest"]
        binding, scan_state = self.decisions(record)
        self.assertTrue(binding.ok, binding.reason)
        self.assertEqual(binding.mode, "dependency-scan-release-transformation-verified")
        self.assertEqual(scan_state, (True, ""))


# --- REL-VERSION-BOUNDARY: a version literal is a version, not a substring ---
#
# The live failure (AppTheory #1469, the 7.12.0 stable release pull request):
# the rubric record committed on the 7.12.0-rc tree was refused on the 7.12.0
# tree with ``gate-scope-inputs-changed``, and the only release-only file whose
# normalized bytes differed was ``ts/package-lock.json``. The release lane moved
# AppTheory's own two ``version`` slots and nothing else, but the tracked literal
# ``7.12.0`` also occurs inside the third-party dev dependency ``globals:
# ^17.12.0``, which the naive substring replacement rewrote to ``^1@@…@@`` --
# on the stable tree only, because ``7.12.0-rc`` never matched those bytes. The
# same release had passed on every earlier version by not colliding with any
# dependency, which is luck, not a contract.
#
# The fix is the boundary: a bare literal is normalized only where it is a
# version of its own (no digit or digit-and-dot before it, no digit or
# dot-and-digit after it), while AppTheory's own fields, ``~``/``v``-prefixed
# references and the version in a packed artifact's file name still project.
# The rows below pin both directions: the RC-to-stable version bump alone must
# keep the scope digest, and a third-party ``globals`` change beside that same
# bump must still be refused.

RELEASE_BOUNDARY_SCAN_VERSION = "7.12.0-rc"
RELEASE_BOUNDARY_STABLE_VERSION = "7.12.0"
RELEASE_BOUNDARY_GLOBALS_VERSION = "17.12.0"


class ReleaseVersionLiteralBoundaryTests(unittest.TestCase):
    """AppTheory's own version moves through the projection; ``17.12.0`` does not."""

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="evidence-version-boundary."))
        self.addCleanup(subprocess.run, ["rm", "-rf", str(self.tmp)], check=False)
        self.root = self.tmp / "repo"
        init_repo(self.root)
        (self.root / "evidence").mkdir(parents=True, exist_ok=True)
        write(self.root, "evidence/.gitkeep")
        # A dependency input with no release projection: its bytes are its
        # identity, exactly as in the real registry's go.mod.
        write(self.root, "go.mod", "module example.invalid/fixture\n\ngo 1.24.0\n")
        self.own_version = RELEASE_BOUNDARY_SCAN_VERSION
        self.globals_version = RELEASE_BOUNDARY_GLOBALS_VERSION
        self.write_tree()
        self.registry = self.build_registry()
        commit_all(self.root, "fix: seed the release-version boundary fixture")

    # -- fixtures shaped like the real release-only inputs --------------------

    def write_tree(self) -> None:
        write(self.root, "VERSION", self.own_version + "\n")
        write(self.root, "ts/package.json", self.manifest(self.own_version, self.globals_spec()))
        write(self.root, "ts/package-lock.json", self.lockfile(self.own_version, self.globals_version))

    def globals_spec(self) -> str:
        return "^" + self.globals_version

    @staticmethod
    def manifest(version: str, globals_spec: str) -> str:
        document = {
            "name": "@theory-cloud/apptheory",
            "version": version,
            "devDependencies": {"globals": globals_spec},
        }
        return json.dumps(document, indent=2) + "\n"

    @staticmethod
    def lockfile(version: str, globals_version: str) -> str:
        """The shape the real ``ts/package-lock.json`` carries for ``globals``.

        Three occurrences of the third-party version sit beside AppTheory's two
        own ``version`` slots: the spec ``^17.12.0``, the installed
        ``node_modules/globals`` entry and its ``resolved`` tarball URL. Every
        one of them is preceded by a digit, so none of them is AppTheory's.
        """
        document = {
            "name": "@theory-cloud/apptheory",
            "version": version,
            "lockfileVersion": 3,
            "packages": {
                "": {
                    "name": "@theory-cloud/apptheory",
                    "version": version,
                    "devDependencies": {"globals": "^" + globals_version},
                },
                "node_modules/globals": {
                    "version": globals_version,
                    "resolved": f"https://registry.npmjs.org/globals/-/globals-{globals_version}.tgz",
                    "dev": True,
                },
            },
        }
        return json.dumps(document, indent=2) + "\n"

    def build_registry(self) -> Path:
        registry = base_registry()
        registry["nonProductPaths"] = ["docs/"]
        registry["releaseOnly"] = {
            "exact": ["VERSION", "ts/package.json", "ts/package-lock.json"],
            "prefixes": [],
            "patterns": [],
        }
        registry["securityInputs"] = {
            "exact": ["go.mod", "ts/package.json", "ts/package-lock.json"],
            "patterns": [],
        }
        registry["proofProfiles"] = {"default": {"environment": live_profile_environment()}}
        registry["gates"] = {
            "scan": {
                "kind": "dependency-scan",
                "environment": "toolchain",
                "resource": "network",
                "maxAgeSeconds": 86400,
                "paths": ["go.mod", "ts/package.json", "ts/package-lock.json"],
                "commands": [{"id": "scan", "argv": ["true"]}],
            }
        }
        return write_registry(self.tmp / "registry.json", registry)

    # -- driving the real entry points ---------------------------------------

    @property
    def record_path(self) -> Path:
        return self.root / "evidence" / "scan" / "default.json"

    def read_record(self) -> dict[str, Any]:
        return json.loads(self.record_path.read_text(encoding="utf-8"))

    def collect_record(self) -> dict[str, Any]:
        collected = run_evidence(self.registry, "collect", "--gate", "scan", root=self.root)
        self.assertEqual(collected.returncode, 0, combined(collected))
        record = self.read_record()
        self.assertIn(
            "normalizedDigest",
            record["dependency"],
            "a newly collected record must carry the dependency projection",
        )
        return record

    def verify(self) -> subprocess.CompletedProcess:
        return run_evidence(self.registry, "verify", "--gate", "scan", "--profile", "default", root=self.root)

    def commit_tree(self, message: str) -> None:
        """Commit this scenario's tree, tolerating a tree that is already clean."""
        status = subprocess.run(
            ["git", "status", "--porcelain=v1", "--untracked-files=all"],
            cwd=self.root,
            capture_output=True,
            text=True,
            check=False,
        ).stdout
        pending = [line for line in status.splitlines() if not line[3:].startswith("evidence/")]
        if pending:
            commit_all(self.root, message)

    def reset_to_scan_tree(self) -> None:
        self.own_version = RELEASE_BOUNDARY_SCAN_VERSION
        self.globals_version = RELEASE_BOUNDARY_GLOBALS_VERSION
        self.write_tree()

    def release_transformation(self) -> None:
        """Exactly what the release lane does: AppTheory's own version, nothing else."""
        self.own_version = RELEASE_BOUNDARY_STABLE_VERSION
        self.write_tree()

    def scope(self) -> str:
        registry = evidence.load_registry(self.registry)
        snapshot = evidence.load_snapshot(self.root, registry)
        gate = registry.gates["scan"]
        scope, _ = evidence.scope_digest(snapshot, [str(item) for item in gate["paths"]])
        return scope

    def dependency_binding(self, record: dict[str, Any]) -> Any:
        registry = evidence.load_registry(self.registry)
        snapshot = evidence.load_snapshot(self.root, registry)
        gate = registry.gates["scan"]
        return evidence.dependency_binding_state(record, gate, snapshot, self.scope(), registry)

    # -- the fix, as a pure function ----------------------------------------

    def test_the_own_version_slot_is_normalized_and_a_third_party_one_is_not(self) -> None:
        for text, version, replaced in (
            # AppTheory's own version, however the file spells it.
            ('"version": "7.12.0"', "7.12.0", True),
            ("//go:embed theory-cloud-apptheory-cdk-7.12.0.tgz", "7.12.0", True),
            ("~7.12.0", "7.12.0", True),
            ("github:org/repo#v7.12.0", "7.12.0", True),
            ("https://example.invalid/releases/v7.12.0", "7.12.0", True),
            # A different version that merely contains the literal.
            ("^17.12.0", "7.12.0", False),
            ('"version": "17.12.0"', "7.12.0", False),
            ("globals-17.12.0.tgz", "7.12.0", False),
            ("7.12.0.1", "7.12.0", False),
            ("1.7.12.0", "7.12.0", False),
            ("17.7.0", "7.7.0", False),
        ):
            with self.subTest(text=text, version=version):
                normalized = evidence.normalize_release_bytes(text.encode("utf-8"), version)
                self.assertEqual(
                    evidence.VERSION_TOKEN in normalized,
                    replaced,
                    f"{text!r} at version {version} normalized to {normalized!r}",
                )
                if not replaced:
                    self.assertEqual(normalized, text.encode("utf-8"))

    # -- row 1: the lockfile the live failure named ---------------------------

    def test_the_rc_and_stable_own_version_slots_normalize_to_the_same_bytes(self) -> None:
        """#1469's only real diff was AppTheory's own ``version``, twice per file."""
        lockfile = "ts/package-lock.json"
        rc = evidence.normalize_release_only_bytes(
            lockfile,
            self.lockfile(RELEASE_BOUNDARY_SCAN_VERSION, RELEASE_BOUNDARY_GLOBALS_VERSION).encode("utf-8"),
            RELEASE_BOUNDARY_SCAN_VERSION,
        )
        stable = evidence.normalize_release_only_bytes(
            lockfile,
            self.lockfile(RELEASE_BOUNDARY_STABLE_VERSION, RELEASE_BOUNDARY_GLOBALS_VERSION).encode("utf-8"),
            RELEASE_BOUNDARY_STABLE_VERSION,
        )
        self.assertEqual(
            rc,
            stable,
            "a release that moves only AppTheory's own version must not move the lockfile projection",
        )
        # The positive control: AppTheory's own two slots did move.
        self.assertEqual(rc.count(evidence.VERSION_TOKEN), 2)
        # The negative control: every ``globals`` byte is intact -- the spec, the
        # installed version and the tarball URL of a different package.
        self.assertIn(b'"globals":"^17.12.0"', stable)
        self.assertIn(b'"node_modules/globals"', stable)
        self.assertIn(b'"version":"17.12.0"', stable)
        self.assertIn(b"globals-17.12.0.tgz", stable)
        for corrupted in (b"^1@@", b"globals-1@@", b'"version":"1@@'):
            self.assertNotIn(corrupted, stable)

    def test_a_stable_release_bump_keeps_the_scan_record_applicable(self) -> None:
        """The live scenario: record on 7.12.0-rc, verify on 7.12.0."""
        record = self.collect_record()
        self.assertEqual(self.verify().returncode, 0, "the record must verify on its own tree")
        scanned_scope = record["scope"]["digest"]

        self.release_transformation()
        self.assertEqual(
            self.scope(),
            scanned_scope,
            "the release bump moved the gate scope, so every record on this gate would stale",
        )
        self.commit_tree("fix: the release lane bumps AppTheory to 7.12.0")
        verified = self.verify()
        self.assertEqual(verified.returncode, 0, combined(verified))
        self.assertIn(
            "mode=dependency-scan-release-transformation-verified",
            combined(verified),
            "a stable release that collides with a third-party dependency version must not stale the scan",
        )

    # -- row 2: the third-party change that must still be refused -------------

    def test_a_globals_change_beside_the_stable_version_bump_is_refused(self) -> None:
        for released_globals in ("17.12.1", "17.13.0"):
            with self.subTest(released_globals=released_globals):
                self.reset_to_scan_tree()
                self.commit_tree("fix: seed the globals scenario")
                record = self.collect_record()
                self.release_transformation()
                self.globals_version = released_globals
                self.write_tree()
                self.commit_tree(f"fix: a third-party globals move to {released_globals}")

                refused = self.verify()
                self.assertNotEqual(
                    refused.returncode,
                    0,
                    f"a globals move to {released_globals} beside the release bump must fail closed:\n"
                    f"{combined(refused)}",
                )
                # Both decisions refuse it: the gate scope no longer matches,
                # and the structural dependency projection agrees, so no entry
                # point can accept the third-party change.
                self.assertIn("gate-scope-inputs-changed", combined(refused))
                binding = self.dependency_binding(record)
                self.assertFalse(binding.ok)
                self.assertTrue(
                    binding.inputs_changed,
                    f"the dependency decision must catch the globals move: {binding.reason}",
                )


def main() -> int:
    loader = unittest.TestLoader()
    suite = unittest.TestSuite()
    for case in (
        Row15TarballBudgetTests,
        BlockedExitCodeTests,
        JsiiTarballTrustTests,
        RealPackScaleTests,
        ConsumedProfileIdentityTests,
        InputFingerprintReproducibilityTests,
        LogDigestAuthorityTests,
        DependencyScanReleaseTransformTests,
        DependencyReleaseVersionLiteralCollisionTests,
        ReleaseVersionLiteralBoundaryTests,
    ):
        suite.addTests(loader.loadTestsFromTestCase(case))
    result = unittest.TextTestRunner(verbosity=2).run(suite)
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    sys.exit(main())
