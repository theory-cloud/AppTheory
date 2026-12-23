#!/usr/bin/env python3
"""Produce, verify, and schedule AppTheory validation evidence.

The evidence record binds the exact checked-in inputs a governed command set was
executed against, plus the supported proof profile that claim belongs to.
Verification recomputes the inputs digest from the candidate working tree and
compares it with the record; it never executes anything the record names.
Commands come only from the tracked gate registry
(``scripts/evidence/validation-gates.json``) and are executed as argv arrays,
never through a shell or ``eval``.

A proof profile is a tracked declaration of a supported environment (Go pin,
Node major, Python major.minor, and the producing OS/arch). The collector probes
the real versions it runs under and refuses to record a profile the live host
does not satisfy. Verification compares the recorded environment with the
tracked profile, never with the verifier runner: CI is an evidence verifier, not
the environment under test for portable source, packaging and journey claims. A
record also names the profile it was produced for, so a floor proof is reused
across every later release event for the same inputs and never doubles as a
different floor's proof. The consumed coverage a composed record attributes is
identified the same way: the dependency record carries its own proof profile, so
a proof produced under a tracked profile this run's selection cannot name is
still honoured, and one the record does not carry is never invented.

Collection is incremental. ``collect --all`` enumerates the required coverage,
then schedules only missing, failed, stale or affected gates. A second run over
unchanged inputs executes zero commands. ``--force`` is the explicit override;
it is never the documented default. Gates declare their input scope, resource
group and dependencies so independent work can overlap while conflicting
filesystem/build/Docker work serializes. Completed records are written atomically
as each gate finishes, so an interrupted run keeps its completed results and a
restart executes only the incomplete or changed work.

CI verifies these records with ``verify-gate.sh`` and never executes a gate.
``run`` remains the local record builder behind ``collect.sh`` (and the
generated-release delta smoke): it validates that the live host can truthfully
produce the requested tracked profile, executes the approved commands, and
writes the record the verifier accepts for those inputs. Failed, cancelled or
tainted work is never published as a PASS.

Identity is content-addressed, so it is independent of commit SHAs, branch names,
and evidence-only commits. Inputs are partitioned into disjoint sets:

* source inputs -- every tracked or untracked-but-not-ignored file except the
  dedicated evidence directory and the release-only set;
* release-only inputs -- the explicit version-coupled and regenerated artifact
  paths named in the registry.

A third, explicit class narrows the release-only treatment to the release history
itself: the registry's ``releaseNotes`` files (the changelog, and the
release-please manifests' version values) carry no product bytes, so no record
binds their content. Every other release-only path keeps version-literal
normalization, and a release-only JSON document is first re-serialized canonically
(parsed, then written with normalized whitespace and escapes), so a release lane
that maintains the file as a JSON extra-file cannot stale a record by re-spelling
it. A path outside the class keeps the treatment it had.

A fourth, equally explicit class covers the release-derived artifacts the release
lane rebuilds rather than edits: ``releaseDerived`` names one jsii assembly and
one anchored jsii tarball name, and projects only what a release rewrites (the
assembly's derived ``fingerprint``, and for the tarball its compressed framing
plus the same version literal and fingerprint) while every other byte of both --
including the tar's member order, modes, mtimes and contents -- stays bound. A
path whose shape the projection does not describe keeps its raw bytes, so it
fails closed instead of being silently accepted.

The tarball is a checked-in, pull-request-committable input, so the projection
never trusts it on its own: every packed member is checked against the tracked
file at the same relative path under the pack root (the clean directory of the
declared assembly), after the same projections the member receives. A pack that
disagrees with the tree, or that carries a member the tree does not contain, is
refused by name as ``jsii-tarball-untrusted`` rather than accepted as the release
lane's artifact. The read is also header-bounded: members are walked with
``archive.next()`` and charged against the member-count and unpacked-byte
budgets before the reader advances across a payload, so a small pack declaring a
huge unpacked size is refused from its headers instead of being inflated first.

Each gate carries its own declared input scope. A gate record stores a scope
digest computed over exactly that scope, with release-only files normalized by
substituting the recorded version literal and release-notes and release-derived
files projected to what they contribute. A documentation or evidence-only change
therefore does not invalidate product proof, while an edit inside a gate's scope
does. A file that matches no product scope and no declared non-product path is an
unknown input: every product gate falls back to broad execution instead of
silently reusing proof.

Exit codes: 0 PASS, 1 FAIL, 2 BLOCKED, 130 interrupted, 143 terminated. A gate
command that exits 2 is the repository's BLOCKED convention -- the work could not
run -- so it is recorded as BLOCKED with its reason, the run exits 2, and the
record is never reusable proof. A real failure is never softened into a block,
and a block is never published as a pass.
"""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import io
import json
import os
import platform
import re
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
from typing import Any

SCHEMA_VERSION = 1
SCOPE_DIGEST_VERSION = 1
COMMAND_DIGEST_VERSION = 2
EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_BLOCKED = 2
EXIT_INTERRUPTED = 130
EXIT_TERMINATED = 143
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
GATE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
# The capture file name the collector writes: <gate>-<command>-<UTC>-<pid>.log.
CAPTURE_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9-]*-[0-9]{8}T[0-9]{6}Z-[0-9]+\.log$")
PROFILE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9.-]*$")
ENVIRONMENT_DIMENSIONS = ("go", "node", "python", "platform")
ENVIRONMENT_ALIASES = {
    "none": [],
    "toolchain": ["go", "node", "python"],
    "toolchain+platform": ["go", "node", "python", "platform"],
}
VERSION_TOKEN = b"@@APPTHEORY_VERSION@@"
RELEASE_NOTES_TOKEN = b"@@APPTHEORY_RELEASE_NOTES@@\n"
RELEASE_VERSION_VALUE_RE = re.compile(rb'"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?"')
RELEASE_DERIVED_VERSION_TOKEN = "{{version}}"
RELEASE_DERIVED_VERSION_RE = re.compile(r"^v?[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.+-]+)?$")
RELEASE_DERIVED_PATH_TOKEN = "@@APPTHEORY_RELEASE_DERIVED_PATH@@"
RELEASE_DERIVED_PROJECTIONS = ("jsii-assembly", "jsii-tarball")
JSII_ASSEMBLY_FINGERPRINT_RE = re.compile(rb'(?m)^  "fingerprint": "[A-Za-z0-9+/]{43}="')
JSII_ASSEMBLY_FINGERPRINT_TOKEN = b'"fingerprint": "@@APPTHEORY_JSII_FINGERPRINT@@"'
JSII_TARBALL_ASSEMBLY_MEMBER = "package/.jsii"
JSII_TARBALL_MAX_BYTES = 64 * 1024 * 1024
JSII_TARBALL_MAX_MEMBERS = 4096
JSII_TARBALL_MAX_UNPACKED_BYTES = 256 * 1024 * 1024
SOURCE_HEADER = b"apptheory-validation-source-v1\n"
RELEASE_HEADER = b"apptheory-validation-release-v1\n"
NORMALIZED_HEADER = b"apptheory-validation-release-normalized-v1\n"
RELEASE_DERIVED_HEADER = b"apptheory-validation-release-derived-v1\n"
SCOPE_HEADER = b"apptheory-validation-scope-v1\n"
# The dependency projection has two spellings of the same file set. The raw one
# is the historical identity every committed record already carries, so its
# header and its exact bytes may never move; the normalized one is the same set
# with only AppTheory's own version fields projected out, which is what lets a
# release-version bump stay verifiable without re-running the scan. It is
# structural rather than a literal substitution precisely because a dependency
# claim must not absorb a third-party value that happens to spell the version
# (ADV-AT1403-01): see normalize_dependency_input_bytes.
DEPENDENCY_NORMALIZED_HEADER = b"apptheory-validation-dependency-normalized-v1\n"

# The version slots a release actually rewrites for AppTheory's own packages.
# Every other byte of a security input stays exactly as written, so a third-party
# spec that spells the tracked version cannot move through the projection.
DEPENDENCY_OWN_VERSION_SENTINEL = VERSION_TOKEN.decode("ascii")
DEPENDENCY_OWN_PACKAGE_NAMES = ("@theory-cloud/apptheory-cdk", "@theory-cloud/apptheory")
DEPENDENCY_OWN_MANIFESTS = ("ts/package.json", "cdk/package.json")
DEPENDENCY_OWN_LOCKFILES = ("ts/package-lock.json", "cdk/package-lock.json")
DEPENDENCY_EXAMPLE_LOCK_PATTERN = "examples/cdk/*/package-lock.json"
DEPENDENCY_PYPROJECT = "py/pyproject.toml"
DEPENDENCY_NODE_MODULES_PREFIX = "node_modules/"
DEPENDENCY_NODE_MODULES_INFIX = "/node_modules/"
TOML_TABLE_RE = re.compile(r"^\s*\[\[?(?P<name>[^\[\]]+)\]\]?\s*$")
TOML_PROJECT_VERSION_RE = re.compile(
    r"^(?P<prefix>\s*version\s*=\s*)(?P<quote>[\"'])(?P<value>[^\"']*)(?P=quote)(?P<rest>.*)$"
)

# How a dependency-scan record was accepted. The distinct spellings exist so a
# reader can tell "the security inputs are byte-identical" from "the security
# inputs differ only by the release version literal"; collapsing them would make
# the weaker claim indistinguishable from the stronger one.
DEPENDENCY_MODE_EXACT = "dependency-scan-verified"
DEPENDENCY_MODE_RELEASE_TRANSFORMATION = "dependency-scan-release-transformation-verified"

DEFAULT_RUNNER = {
    "maxWorkers": 2,
    "resources": {"cpu": 2, "repo-write": 1, "docker": 1, "network": 1},
}
DEFAULT_NON_PRODUCT_PATHS = [
    "docs/",
    "gov-infra/",
    ".github/",
    "scripts/",
    "reference/",
    "README.md",
    "LICENSE",
    "SECURITY.md",
    "CONTRIBUTING.md",
    "CODE_OF_CONDUCT.md",
]

RECORD_KEYS = {
    "schemaVersion",
    "gate",
    "kind",
    "profile",
    "description",
    "verdict",
    "reason",
    "recordedAt",
    "environment",
    "scope",
    "source",
    "releaseOnly",
    "dependency",
    "scan",
    "commands",
    "consumed",
    "reviews",
    "producer",
}

DEPENDENCY_KEYS = {
    "digest",
    "normalizedDigest",
    "fileCount",
}

COMMAND_KEYS = {
    "id",
    "argv",
    "exitCode",
    "startedAt",
    "finishedAt",
    "durationSeconds",
    "logDigest",
    "logRef",
    "logAuthority",
    "inputsDigest",
    "executed",
    "reused",
}

# A `logDigest` is a claim about log content, so the record has to say where that
# content lives and therefore whether anybody but the producing host can check it
# (AT1391-R0-F3). Two authorities are possible here:
#
#   durable    -- the log is carried by the commit, so every consumer of the
#                 record can recompute the digest from the verified root;
#   host-local -- the log stays on the producing host because the capture
#                 directory is git-ignored on purpose (build output is tens of
#                 megabytes per run and a re-collection adds another file). The
#                 digest stays as honest provenance for the run that produced it
#                 and is explicitly *not* a checkable claim.
#
# The distinction is recorded, never inferred at verification time: inference is
# how an unverifiable digest keeps looking checkable.
LOG_AUTHORITY_DURABLE = "durable"
LOG_AUTHORITY_HOST_LOCAL = "host-local"
LOG_AUTHORITY_VALUES = (LOG_AUTHORITY_DURABLE, LOG_AUTHORITY_HOST_LOCAL)


class EvidenceError(Exception):
    """A validation-evidence condition that must fail closed."""


class RunCancelled(Exception):
    """The owning run was interrupted; no partial record may be published."""


@dataclass(frozen=True)
class Registry:
    path: Path
    data: dict[str, Any]

    @property
    def evidence_directory(self) -> str:
        return self.data["evidenceDirectory"].strip("/")

    @property
    def local_log_directory(self) -> str:
        return self.data["localLogDirectory"].strip("/")

    @property
    def clock_skew_seconds(self) -> int:
        return int(self.data.get("clockSkewSeconds", 300))

    @property
    def gates(self) -> dict[str, dict[str, Any]]:
        return self.data["gates"]

    @property
    def profiles(self) -> dict[str, dict[str, Any]]:
        return self.data.get("proofProfiles") or {}

    @property
    def runner(self) -> dict[str, Any]:
        runner = self.data.get("runner") or {}
        merged = {
            "maxWorkers": int(runner.get("maxWorkers", DEFAULT_RUNNER["maxWorkers"])),
            "resources": dict(DEFAULT_RUNNER["resources"]),
        }
        merged["resources"].update(
            {str(name): int(capacity) for name, capacity in (runner.get("resources") or {}).items()}
        )
        return merged

    @property
    def non_product_paths(self) -> list[str]:
        return [str(item) for item in self.data.get("nonProductPaths", DEFAULT_NON_PRODUCT_PATHS)]


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def format_timestamp(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def parse_timestamp(text: Any, label: str) -> datetime:
    if not isinstance(text, str) or not text.endswith("Z"):
        raise EvidenceError(f"{label} must be an ISO-8601 UTC timestamp ending in Z")
    try:
        parsed = datetime.strptime(text, "%Y-%m-%dT%H:%M:%SZ")
    except ValueError as exc:
        raise EvidenceError(f"{label} is not a valid ISO-8601 UTC timestamp: {exc}") from exc
    return parsed.replace(tzinfo=timezone.utc)


def sha256_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")


def commit_carries_path(root: Path, relative_path: str) -> bool:
    """True when the commit checked out at ``root`` actually carries this path.

    A digest is only checkable by a consumer if the content it describes travels
    with the commit. ``git cat-file -e HEAD:<path>`` answers exactly that
    question: it reads the commit's tree, not the working tree and not the index,
    so an uncommitted or ignored file is never mistaken for durable content. Any
    inability to answer (no git, no checkout, no HEAD) is reported as "not
    carried", because an unprovable durable claim must fail closed rather than
    inherit trust from the absence of an answer.
    """
    try:
        completed = subprocess.run(
            ["git", "-C", str(root), "cat-file", "-e", f"HEAD:{relative_path}"],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return False
    return completed.returncode == 0


def log_authority_for(root: Path, relative_path: str) -> str:
    """Classify where a captured log lives, at collection time.

    The collector asks the commit, not the collector: a log that the commit
    already carries is ``durable``, and everything else is honestly
    ``host-local``. A log that is committed later keeps the weaker declaration it
    was written with; that direction only ever weakens the claim, so it can never
    turn an unrecomputable digest into an apparently checkable one.
    """
    if commit_carries_path(root, relative_path):
        return LOG_AUTHORITY_DURABLE
    return LOG_AUTHORITY_HOST_LOCAL


def is_capture_reference(log_ref: str, gate_id: str, local_log_directory: str) -> bool:
    """True when ``log_ref`` names a capture this collector could have written.

    The collector writes ``<local_log_directory>/<gate>-<command>-<UTC>-<pid>.log``.
    Requiring that shape keeps a ``host-local`` declaration from being a place to
    park an arbitrary path with an arbitrary digest: the reference must at least
    be one the collector's own writer produces, under the registry's declared
    capture directory.
    """
    directory = local_log_directory.strip("/")
    if not directory:
        return False
    prefix = directory + "/"
    if not log_ref.startswith(prefix):
        return False
    name = log_ref[len(prefix) :]
    if "/" in name or not name.startswith(f"{gate_id}-"):
        return False
    return bool(CAPTURE_NAME_RE.fullmatch(name))


def resolve_log_path(root: Path, log_ref: str) -> Path:
    """Resolve a record's ``logRef`` inside the verified root, or refuse it.

    A record may not reach outside the tree it is verified against: an absolute
    reference or a ``..`` segment is how a log digest would point at content the
    verifier was never asked about.
    """
    candidate = PurePosixPath(log_ref)
    if not log_ref or candidate.is_absolute() or ".." in candidate.parts:
        raise EvidenceError(f"recorded logRef {log_ref!r} is not a path inside the verified tree")
    return (root / Path(*candidate.parts)).resolve()


def verify_command_log(
    root: Path,
    command: dict[str, Any],
    gate_id: str,
    local_log_directory: str,
) -> dict[str, Any]:
    """Bind one command entry to the log content it names, or refuse the claim.

    Returns the audit note describing what could actually be checked. Raises
    ``EvidenceError`` on every shape that would let a record claim more than it
    can prove:

    * no ``logAuthority`` declaration -- an undeclared digest is exactly the
      defect this rule exists for, because it reads as checkable while nothing
      establishes that it is;
    * an unknown authority -- a value this verifier does not implement is not a
      permission slip;
    * a ``durable`` log the commit does not carry, or one that is absent from the
      checkout;
    * a ``host-local`` reference that is not a capture the collector could have
      written -- anything outside the declared capture directory, or an
      off-convention name, would let a hand-written digest point at content that
      no run ever produced;
    * any present log whose bytes disagree with the recorded digest, under either
      authority. A present log that contradicts its own record is a forgery
      signal, not a retention detail.

    What this cannot do, stated plainly: a ``host-local`` digest for a
    plausible-shaped capture that is absent from this host is unprovable, because
    the content was never committed. That is why the authority is recorded and
    surfaced in CI instead of being inferred from a digest that looks
    authoritative.
    """
    command_id = str(command.get("id", ""))
    log_ref = str(command.get("logRef") or "")
    log_digest = str(command.get("logDigest") or "")
    authority = command.get("logAuthority")
    if not log_ref or not log_digest:
        raise EvidenceError(f"recorded command {command_id!r} names no log")
    if authority is None:
        raise EvidenceError(
            f"recorded command {command_id!r} declares no logAuthority "
            "(durable|host-local); a log digest without a declared authority "
            "claims a reach nobody has established"
        )
    if authority not in LOG_AUTHORITY_VALUES:
        raise EvidenceError(
            f"recorded command {command_id!r} declares unknown logAuthority {authority!r}"
        )
    if authority == LOG_AUTHORITY_HOST_LOCAL and not is_capture_reference(
        log_ref, gate_id, local_log_directory
    ):
        raise EvidenceError(
            f"log-reference-not-a-capture: {log_ref} (gate {gate_id}) is declared "
            f"host-local but is not a capture under {local_log_directory} that this "
            "collector could have written"
        )
    log_path = resolve_log_path(root, log_ref)
    carried = commit_carries_path(root, log_ref)
    present = log_path.is_file()
    if authority == LOG_AUTHORITY_DURABLE and not carried:
        raise EvidenceError(
            f"log-durable-not-committed: {log_ref} is declared durable but the "
            f"commit at the verified root does not carry it (gate {gate_id})"
        )
    if authority == LOG_AUTHORITY_DURABLE and not present:
        raise EvidenceError(
            f"log-durable-missing: {log_ref} is declared durable but absent from "
            f"the verified root (gate {gate_id})"
        )
    if present:
        actual = sha256_bytes(log_path.read_bytes())
        if actual != log_digest:
            raise EvidenceError(
                f"log-digest-mismatch: {log_ref} records {log_digest} but its "
                f"present content hashes to {actual} (gate {gate_id})"
            )
        # The digest is reproduced from content that exists right here. That is a
        # real cross-check, but it is only a *consumer-recomputable* claim when the
        # content travels with the commit.
        return {
            "gate": gate_id,
            "command": command_id,
            "authority": authority,
            "logRef": log_ref,
            "recomputable": authority == LOG_AUTHORITY_DURABLE,
            "checked": (
                "digest reproduced from the committed log content"
                if authority == LOG_AUTHORITY_DURABLE
                else "digest reproduced from the log present on this host; the "
                "commit does not carry that log, so its consumers cannot check it"
            ),
        }
    return {
        "gate": gate_id,
        "command": command_id,
        "authority": authority,
        "logRef": log_ref,
        "recomputable": False,
        "checked": (
            "declared host-local: retained on the producing host only, so the "
            "digest is provenance and makes no checkable claim"
        ),
    }


def environment_dimensions(gate: dict[str, Any], gate_id: str) -> list[str]:
    """Return the environment dimensions a gate's claim depends on."""
    declared = gate.get("environment", "toolchain")
    if isinstance(declared, str):
        if declared not in ENVIRONMENT_ALIASES:
            raise EvidenceError(f"gate {gate_id!r} declares unknown environment binding {declared!r}")
        return list(ENVIRONMENT_ALIASES[declared])
    if not isinstance(declared, list) or not all(isinstance(item, str) for item in declared):
        raise EvidenceError(f"gate {gate_id!r} environment must be a binding name or dimension list")
    dimensions: list[str] = []
    for item in declared:
        if item not in ENVIRONMENT_DIMENSIONS:
            raise EvidenceError(f"gate {gate_id!r} declares unknown environment dimension {item!r}")
        if item not in dimensions:
            dimensions.append(item)
    return dimensions


def gate_profile_ids(gate: dict[str, Any], gate_id: str) -> list[str]:
    """Return the supported proof profiles for a gate, validated and non-empty."""
    declared = gate.get("profiles")
    if declared is None:
        declared = ["default"]
    if not isinstance(declared, list) or not declared:
        raise EvidenceError(f"gate {gate_id!r} must declare at least one supported proof profile")
    profiles: list[str] = []
    for item in declared:
        if not isinstance(item, str) or not PROFILE_ID_RE.fullmatch(item):
            raise EvidenceError(f"gate {gate_id!r} declares invalid proof profile {item!r}")
        if item not in profiles:
            profiles.append(item)
    return profiles


def validate_profile_declaration(profile_id: str, profile: Any) -> None:
    if not isinstance(profile, dict):
        raise EvidenceError(f"proof profile {profile_id!r} must be an object")
    environment = profile.get("environment")
    if not isinstance(environment, dict):
        raise EvidenceError(f"proof profile {profile_id!r} must declare an environment")
    for dimension in ("go", "node", "python"):
        value = environment.get(dimension)
        if not isinstance(value, str) or not value:
            raise EvidenceError(f"proof profile {profile_id!r} must declare {dimension}")
    if not re.fullmatch(r"go[0-9]+\.[0-9]+(\.[0-9]+)?", environment["go"]):
        raise EvidenceError(f"proof profile {profile_id!r} go pin must be a canonical goX.Y[.Z] version")
    if not re.fullmatch(r"[0-9]+", environment["node"]):
        raise EvidenceError(f"proof profile {profile_id!r} node must be the supported major")
    if not re.fullmatch(r"[0-9]+\.[0-9]+", environment["python"]):
        raise EvidenceError(f"proof profile {profile_id!r} python must be major.minor")
    platform_value = environment.get("platform")
    if not isinstance(platform_value, dict):
        raise EvidenceError(f"proof profile {profile_id!r} must declare platform os/arch")
    for key in ("os", "arch"):
        value = platform_value.get(key)
        if not isinstance(value, str) or not value:
            raise EvidenceError(f"proof profile {profile_id!r} must declare platform.{key}")


def load_registry(path: Path) -> Registry:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise EvidenceError(f"gate registry not found: {path}") from exc
    except json.JSONDecodeError as exc:
        raise EvidenceError(f"gate registry is not valid JSON: {exc}") from exc
    if not isinstance(data, dict) or data.get("schemaVersion") != SCHEMA_VERSION:
        raise EvidenceError("gate registry schemaVersion must be 1")
    if not isinstance(data.get("gates"), dict) or not data["gates"]:
        raise EvidenceError("gate registry must declare at least one gate")
    evidence_directory = data.get("evidenceDirectory")
    if not isinstance(evidence_directory, str) or not evidence_directory.strip("/"):
        raise EvidenceError("gate registry evidenceDirectory must be a non-empty path")
    profiles = data.get("proofProfiles")
    if not isinstance(profiles, dict) or not profiles:
        raise EvidenceError("gate registry must declare proofProfiles")
    for profile_id, profile in profiles.items():
        if not isinstance(profile_id, str) or not PROFILE_ID_RE.fullmatch(profile_id):
            raise EvidenceError(f"gate registry declares invalid proof profile id {profile_id!r}")
        validate_profile_declaration(profile_id, profile)
    for gate_id, gate in data["gates"].items():
        if not isinstance(gate, dict):
            raise EvidenceError(f"gate {gate_id!r} must be an object")
        environment_dimensions(gate, gate_id)
        for profile_id in gate_profile_ids(gate, gate_id):
            if profile_id not in profiles:
                raise EvidenceError(
                    f"gate {gate_id!r} supports undeclared proof profile {profile_id!r}"
                )
        fallbacks = gate.get("fallbackProfiles", [])
        if not isinstance(fallbacks, list):
            raise EvidenceError(f"gate {gate_id!r} fallbackProfiles must be a list")
        for fallback in fallbacks:
            if not isinstance(fallback, str) or fallback not in gate_profile_ids(gate, gate_id):
                raise EvidenceError(
                    f"gate {gate_id!r} declares fallback profile {fallback!r} it does not support"
                )
    runner = data.get("runner") or {}
    if int(runner.get("maxWorkers", DEFAULT_RUNNER["maxWorkers"])) < 1:
        raise EvidenceError("gate registry runner.maxWorkers must be positive")
    for name, capacity in (runner.get("resources") or {}).items():
        if int(capacity) < 1:
            raise EvidenceError(f"gate registry resource {name!r} capacity must be positive")
    if "releaseDerived" in data:
        for entry, projection in release_derived_entries(data).items():
            if not isinstance(entry, str) or not entry:
                raise EvidenceError("gate registry releaseDerived.projections must name paths")
            if projection not in RELEASE_DERIVED_PROJECTIONS:
                raise EvidenceError(
                    f"release-derived path {entry!r} declares unknown projection {projection!r}"
                )
            if entry.count(RELEASE_DERIVED_VERSION_TOKEN) > 1:
                raise EvidenceError(
                    f"release-derived path {entry!r} may use {RELEASE_DERIVED_VERSION_TOKEN} at most once"
                )
    return Registry(path=path, data=data)


def repo_root(explicit: Path | None) -> Path:
    start = explicit if explicit is not None else Path.cwd()
    completed = subprocess.run(
        ["git", "rev-parse", "--show-toplevel"],
        cwd=start,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise EvidenceError(f"{start} is not inside a git work tree")
    root = Path(completed.stdout.strip())
    if explicit is not None and root.resolve() != start.resolve():
        raise EvidenceError(f"{start} is not the work tree root ({root})")
    return root


def repo_files(root: Path) -> list[str]:
    completed = subprocess.run(
        ["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        cwd=root,
        capture_output=True,
        check=False,
    )
    if completed.returncode != 0:
        raise EvidenceError("git ls-files failed; the input surface cannot be enumerated")
    return sorted({path for path in completed.stdout.decode("utf-8", "surrogateescape").split("\0") if path})


def committable_mode(st_mode: int) -> int:
    """The mode a commit can actually carry for this entry.

    Git records exactly one permission fact about a regular file -- whether it
    is executable -- and none about its owner, group or world bits. The
    fingerprint has to say the same thing, or a proof recorded on a host whose
    umask (or a tool that created the file 0o600) differs from the checkout's
    would carry a digest that no clean checkout can ever reproduce. That is not
    a stricter check, it is a false one: it fails a green tree, and it fails in
    the direction that teaches people to re-collect until it goes green.
    """
    if stat.S_ISLNK(st_mode):
        return 0o777
    return 0o755 if st_mode & 0o111 else 0o644


def read_input_bytes(root: Path, relative: str) -> tuple[int, bytes]:
    path = root / relative
    try:
        metadata = os.lstat(path)
    except FileNotFoundError as exc:
        raise EvidenceError(f"relevant input is missing from the working tree: {relative}") from exc
    if os.path.islink(path):
        return committable_mode(metadata.st_mode), b"symlink:" + os.readlink(path).encode("utf-8", "surrogateescape")
    if not os.path.isfile(path):
        raise EvidenceError(f"relevant input is not a regular file: {relative}")
    try:
        return committable_mode(metadata.st_mode), path.read_bytes()
    except OSError as exc:
        raise EvidenceError(f"cannot read relevant input {relative}: {exc}") from exc


def is_evidence_path(relative: str, evidence_directory: str) -> bool:
    return relative == evidence_directory or relative.startswith(evidence_directory + "/")


def matches_path(relative: str, pattern: str) -> bool:
    if pattern == "**":
        return True
    if pattern.endswith("/"):
        return relative.startswith(pattern)
    return fnmatch.fnmatchcase(relative, pattern)


def matches_any(relative: str, patterns: list[str]) -> bool:
    return any(matches_path(relative, pattern) for pattern in patterns)


def matches_release_only(relative: str, registry: Registry) -> bool:
    policy = registry.data["releaseOnly"]
    if relative in set(policy.get("exact", [])):
        return True
    if any(relative.startswith(prefix) for prefix in policy.get("prefixes", [])):
        return True
    return any(fnmatch.fnmatchcase(relative, pattern) for pattern in policy.get("patterns", []))


def matches_release_notes(relative: str, registry: Registry) -> bool:
    """Files that are release history rather than release-coupled product bytes.

    The class is an explicit path list with no prefixes and no patterns, so it
    can only grow one named file at a time (``scripts/evidence/check-policy.py``
    holds the reviewed allowlist). A release-notes file must also be release-only:
    it stays out of the source projection, which is what makes a release
    back-merge a release-only change.
    """
    policy = registry.data.get("releaseNotes") or {}
    return relative in {str(item) for item in policy.get("exact", [])}


def release_derived_entries(data: dict[str, Any]) -> dict[str, str]:
    """The reviewed release-derived artifact map: path (or anchored pattern) -> projection.

    The class is deliberately tiny and explicit. An entry either names one exact
    path, or one anchored pattern with a single ``{{version}}`` placeholder in the
    file name, so the class can only grow one named artifact at a time
    (``scripts/evidence/check-policy.py`` holds the reviewed allowlist).
    """
    policy = data.get("releaseDerived")
    if policy is None:
        return {}
    if not isinstance(policy, dict) or set(policy) - {"projections"}:
        raise EvidenceError("gate registry releaseDerived must declare projections only")
    projections = policy.get("projections")
    if not isinstance(projections, dict) or not projections:
        raise EvidenceError("gate registry releaseDerived.projections must be a non-empty object")
    return {str(entry): str(projection) for entry, projection in projections.items()}


def matches_release_derived(relative: str, registry: Registry) -> tuple[str, str] | None:
    """(entry, projection) when the path is a release-derived artifact.

    A path with ``{{version}}`` is matched as one anchored pattern: the literal
    prefix, one version-shaped segment, the literal suffix. A name whose
    variable segment is not a version does not match, so it stays an ordinary
    release-only input and a rename still stales the record.
    """
    for entry, projection in release_derived_entries(registry.data).items():
        if RELEASE_DERIVED_VERSION_TOKEN not in entry:
            if relative == entry:
                return entry, projection
            continue
        prefix, _, suffix = entry.partition(RELEASE_DERIVED_VERSION_TOKEN)
        if not prefix or not suffix or not relative.startswith(prefix) or not relative.endswith(suffix):
            continue
        segment = relative[len(prefix) : len(relative) - len(suffix)]
        if len(relative) <= len(prefix) + len(suffix) or not RELEASE_DERIVED_VERSION_RE.fullmatch(segment):
            continue
        return entry, projection
    return None


def matches_security_input(relative: str, registry: Registry) -> bool:
    policy = registry.data["securityInputs"]
    if relative in set(policy.get("exact", [])):
        return True
    return any(fnmatch.fnmatchcase(relative, pattern) for pattern in policy.get("patterns", []))


def read_version(root: Path) -> str:
    version_file = root / "VERSION"
    try:
        text = version_file.read_text(encoding="utf-8")
    except FileNotFoundError:
        return ""
    for line in text.splitlines():
        stripped = line.split("#", 1)[0].strip()
        if stripped:
            return stripped
    return ""


def normalize_release_bytes(data: bytes, version: str) -> bytes:
    """Project the tracked release version literal onto its token.

    A version literal is a version, not a substring: the bare form is rewritten
    only where the literal *is* a version of its own, so the leading guard
    refuses a preceding digit (``^17.12.0``) or a digit-and-dot (``1.7.12.0``)
    and the trailing guard refuses a following digit or a dot-and-digit, which
    is how ``7.12.0`` inside the four-part ``7.12.0.1`` stays bound. A dot that
    starts a file extension is not a version continuation, so the tarball name
    a release really does rewrite --
    ``theory-cloud-apptheory-cdk-7.12.0.tgz`` -- still projects; a bare
    "followed by a dot" guard would leave that one bound, and the cdk-go-drift
    scope would stale on every release instead of only on a real edit.

    Without this boundary the projection depends on the tracked version's
    spelling rather than on the file's content. AppTheory #1469 is the live
    case: collected on ``7.12.0-rc``, ``^17.12.0`` in ``ts/package-lock.json``
    did not match the literal and stayed bound; promoted to ``7.12.0`` the same
    bytes matched at an interior substring and normalized to ``^1@@…@@``, so a
    pure release version bump changed the gate-scope digest of a file whose
    only real diff was AppTheory's own ``version`` field, and the promotion gate
    refused the record it had just collected.

    The ``v``-prefixed replacement above stays unconditional: it names a tag or
    URL that only AppTheory publishes, and every record already committed
    digests those bytes.
    """
    if not version:
        return data
    literal = version.encode("utf-8")
    data = data.replace(b"v" + literal, VERSION_TOKEN)
    pattern = re.compile(
        rb"(?<![0-9])(?<![0-9]\.)" + re.escape(literal) + rb"(?![0-9])(?!\.[0-9])"
    )
    # A function replacement, so the token is inserted literally rather than
    # parsed as a replacement template.
    return pattern.sub(lambda _match: VERSION_TOKEN, data)


def canonical_release_json_bytes(relative: str, data: bytes) -> bytes:
    """Re-serialize a release-only JSON document as its canonical spelling.

    A release lane that maintains a JSON file as an extra-file parses the
    document and writes it back, so it re-spells whitespace and string escapes
    without changing meaning: release-please turned ``"AppTheory \\u2014 ..."``
    into a literal em dash in ``ts/package.json`` (v7.4.0), and the literal
    version substitution kept that byte change visible.

    The projection binds every semantic fact and normalizes only spelling:

    * the document is parsed, so an unparseable document is a hard error that
      names the path, never a silent fallback to the raw bytes;
    * object key order is preserved (``sort_keys=False``), so a re-ordered key
      list still stales the record -- the conservative direction;
    * values keep their type: an integer stays an integer, a float stays a
      float, a string stays a string, ``true``/``false``/``null`` are unchanged;
    * whitespace and escaping are normalized: compact separators, no trailing
      newline and ASCII ``\\uXXXX`` escapes, so ``\\u2014`` and a literal
      em dash produce the same bytes;
    * number spelling is normalized beyond escape and whitespace because JSON
      has a single number type: ``1e5`` and ``100000.0`` are the same value, and
      ``json.dumps`` writes the shortest round-trip spelling of the parsed
      value. The int/float split is the only type distinction left, and it stays
      bound.

    Two shapes fail closed instead of being canonicalized: a repeated key (a
    consumer that reads the last one and one that reads the first see different
    documents) and a number outside the finite range (``1e400`` parses to an
    infinity that JSON cannot spell). Non-standard ``NaN``/``Infinity``
    literals are refused for the same reason.
    """

    def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        document: dict[str, Any] = {}
        for key, value in pairs:
            if key in document:
                raise EvidenceError(f"release-only JSON input {relative!r} repeats the key {key!r}")
            document[key] = value
        return document

    def reject_constant(literal: str) -> Any:
        raise EvidenceError(f"release-only JSON input {relative!r} uses the non-standard literal {literal!r}")

    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise EvidenceError(f"release-only JSON input {relative!r} is not UTF-8: {exc}") from exc
    try:
        document = json.loads(text, object_pairs_hook=reject_duplicate_keys, parse_constant=reject_constant)
    except json.JSONDecodeError as exc:
        raise EvidenceError(f"release-only JSON input {relative!r} is not parseable: {exc}") from exc

    stack = [document]
    while stack:
        item = stack.pop()
        if isinstance(item, float):
            if item != item or item in (float("inf"), float("-inf")):
                raise EvidenceError(f"release-only JSON input {relative!r} has a number outside the finite range")
        elif isinstance(item, dict):
            stack.extend(item.values())
        elif isinstance(item, list):
            stack.extend(item)

    return json.dumps(document, ensure_ascii=True, allow_nan=False, separators=(",", ":")).encode("ascii")


def normalize_release_json_bytes(relative: str, data: bytes, version: str) -> bytes:
    """A release-only JSON document: canonical spelling, then the version literal."""
    return normalize_release_bytes(canonical_release_json_bytes(relative, data), version)


def normalize_release_only_bytes(relative: str, data: bytes, version: str) -> bytes:
    """Project one release-only product input.

    A JSON document goes through the canonical projection first, because a
    release lane that maintains it parses and re-serializes it. Every other
    release-only path keeps version-literal normalization only, which is what
    made a re-serialized JSON document stale the record.
    """
    if relative.endswith(".json"):
        return normalize_release_json_bytes(relative, data, version)
    return normalize_release_bytes(data, version)


def parse_dependency_json_bytes(data: bytes) -> Any | None:
    """Parse a dependency input's JSON, or ``None`` when it is not one document.

    Every refusal here is deliberate and closed: an unparseable document, a
    repeated key (a consumer that reads the last one and a consumer that reads
    the first see different documents) and a non-finite number all return
    ``None``, which the caller turns into "no projection". A file the projection
    cannot read is a file whose bytes must match exactly, never one that inherits
    the release allowance by accident.
    """

    def reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
        document: dict[str, Any] = {}
        for key, value in pairs:
            if key in document:
                raise ValueError(f"repeated key {key!r}")
            document[key] = value
        return document

    def reject_constant(literal: str) -> Any:
        raise ValueError(f"non-standard literal {literal!r}")

    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return None
    try:
        return json.loads(text, object_pairs_hook=reject_duplicate_keys, parse_constant=reject_constant)
    except (ValueError, json.JSONDecodeError):
        return None


def canonical_dependency_json_bytes(document: Any) -> bytes | None:
    """Re-serialize a projected dependency document, or ``None`` if it cannot be.

    Key order is normalized because a release lane that maintains a JSON file
    parses and writes it back; the *set* of keys and every value stay bound.
    """
    try:
        return json.dumps(
            document, ensure_ascii=True, allow_nan=False, sort_keys=True, separators=(",", ":")
        ).encode("ascii")
    except (TypeError, ValueError):
        return None


def normalize_dependency_pyproject_bytes(data: bytes, version: str) -> bytes:
    """Project ``[project] version`` and nothing else out of a TOML manifest.

    The table matters: ``py/pyproject.toml`` carries version-looking strings in
    dependency constraints, in build requirements and in tool sections, and a
    release moves exactly one of them. A section header is the structural
    boundary available without a TOML parser dependency; an assignment outside
    ``[project]`` is never projected, so a third-party pin cannot be mistaken for
    AppTheory's own version. A file that is not UTF-8 is returned unchanged.
    """
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        return data
    table = ""
    projected: list[str] = []
    for line in text.splitlines(keepends=True):
        body = line.rstrip("\r\n")
        ending = line[len(body) :]
        header = TOML_TABLE_RE.match(body)
        if header:
            table = header.group("name").strip()
            projected.append(line)
            continue
        if table == "project":
            assignment = TOML_PROJECT_VERSION_RE.match(body)
            if assignment and assignment.group("value") == version:
                body = (
                    f"{assignment.group('prefix')}{assignment.group('quote')}"
                    f"{DEPENDENCY_OWN_VERSION_SENTINEL}{assignment.group('quote')}"
                    f"{assignment.group('rest')}"
                )
        projected.append(body + ending)
    return "".join(projected).encode("utf-8")


def normalize_dependency_input_bytes(relative: str, data: bytes, version: str) -> bytes:
    """Project one security input to what its *dependency content* contributes.

    ``normalize_release_bytes`` replaces every occurrence of the tracked version
    literal. That is the right question for a scope digest -- "did this file move
    on this release?" -- and the wrong one for a dependency claim -- "did this
    dependency move?" -- because a third-party spec that happens to spell
    ``7.7.0`` projects onto the same token as AppTheory's own ``7.7.0``. A
    release that moved that spec to ``7.8.0-rc`` at the same time would then look
    like a pure release version bump (ADV-AT1403-01), and so would ``17.7.0``,
    ``~7.7.0`` and ``github:org/repo#v7.7.0``.

    The projection is therefore structural and position-aware: it parses the
    file and replaces only the slots a release actually rewrites for AppTheory's
    own package --

    * ``ts/package.json`` / ``cdk/package.json``: the top-level ``version`` only.
      Every dependency map is left exactly as written.
    * ``ts/package-lock.json`` / ``cdk/package-lock.json``: the top-level
      ``version`` and ``packages[""].version`` only. Every ``node_modules``
      entry is left exactly as written.
    * ``examples/cdk/*/package-lock.json``: the local ``packages`` entries that
      are not ``node_modules`` paths and that name an AppTheory package -- the
      ``../../../cdk`` / ``../../../ts`` links a release lane rewrites. Their
      ``version`` is the only field touched; ``dependencies``, ``resolved``,
      ``integrity`` and every third-party package stay as written.
    * ``py/pyproject.toml``: the ``version`` assignment in the ``[project]``
      table only.

    Everything else -- ``go.mod``, ``go.sum``, ``requirements*.txt``, an
    unparseable document, or any future release-only input whose structure is
    not one of the shapes above -- returns its bytes unchanged. No projection
    means any change to it is a dependency change, which is the fail-closed
    direction: an unknown security input cannot inherit the release allowance by
    being unknown.
    """
    if not version:
        return data
    if relative in DEPENDENCY_OWN_MANIFESTS:
        document = parse_dependency_json_bytes(data)
        if not isinstance(document, dict):
            return data
        if document.get("version") == version:
            document["version"] = DEPENDENCY_OWN_VERSION_SENTINEL
        canonical = canonical_dependency_json_bytes(document)
        return data if canonical is None else canonical
    if relative in DEPENDENCY_OWN_LOCKFILES:
        document = parse_dependency_json_bytes(data)
        if not isinstance(document, dict):
            return data
        if document.get("version") == version:
            document["version"] = DEPENDENCY_OWN_VERSION_SENTINEL
        packages = document.get("packages")
        root = packages.get("") if isinstance(packages, dict) else None
        if isinstance(root, dict) and root.get("version") == version:
            root["version"] = DEPENDENCY_OWN_VERSION_SENTINEL
        canonical = canonical_dependency_json_bytes(document)
        return data if canonical is None else canonical
    if fnmatch.fnmatchcase(relative, DEPENDENCY_EXAMPLE_LOCK_PATTERN):
        document = parse_dependency_json_bytes(data)
        if not isinstance(document, dict):
            return data
        packages = document.get("packages")
        if isinstance(packages, dict):
            for key, entry in packages.items():
                if not isinstance(key, str) or not isinstance(entry, dict):
                    continue
                if key.startswith(DEPENDENCY_NODE_MODULES_PREFIX):
                    continue
                if DEPENDENCY_NODE_MODULES_INFIX in key:
                    continue
                if entry.get("name") not in DEPENDENCY_OWN_PACKAGE_NAMES:
                    continue
                if entry.get("version") == version:
                    entry["version"] = DEPENDENCY_OWN_VERSION_SENTINEL
        canonical = canonical_dependency_json_bytes(document)
        return data if canonical is None else canonical
    if relative == DEPENDENCY_PYPROJECT:
        return normalize_dependency_pyproject_bytes(data, version)
    return data


def normalize_release_notes_bytes(relative: str, data: bytes) -> bytes:
    """Project a release-notes file to what it contributes to product proof.

    A changelog is release history prose: release-please appends a generated
    section on every release, and no gate reads it. Its content cannot change a
    claim, so it contributes its presence and mode only, never its bytes.

    A release-please manifest is release state: every version value moves on a
    release, including versions the tracked `VERSION` literal does not name (a
    prerelease track, or a second package). Only those values are projected;
    the structure around them stays bound, so an unrelated edit to the manifest
    still fails closed. The manifest is JSON the release lane maintains, so it is
    canonicalized first, for the same reason ``ts/package.json`` is.
    """
    if relative.endswith(".json"):
        return RELEASE_VERSION_VALUE_RE.sub(
            b'"@@APPTHEORY_RELEASE_NOTES@@"', canonical_release_json_bytes(relative, data)
        )
    return RELEASE_NOTES_TOKEN


def normalize_jsii_assembly_bytes(data: bytes, version: str) -> bytes:
    """Project the jsii assembly's top-level ``fingerprint`` value.

    jsii computes that value as the base64 SHA-256 of the sorted assembly with
    the field removed, so it is a hash of exactly the bytes that stay bound: a
    release re-derives it whenever the version moves, and no other byte of the
    document is projected. A document with zero or several anchored top-level
    fingerprint lines is left fully bound, so an unreadable shape fails closed
    rather than projecting something unexpected.
    """
    if len(JSII_ASSEMBLY_FINGERPRINT_RE.findall(data)) == 1:
        data = JSII_ASSEMBLY_FINGERPRINT_RE.sub(JSII_ASSEMBLY_FINGERPRINT_TOKEN, data, count=1)
    return normalize_release_bytes(data, version)


def tarball_member_path_is_safe(name: str) -> bool:
    """Reject absolute, traversing, empty and non-file member paths."""
    if not name or name.startswith("/") or "\\" in name or "\x00" in name:
        return False
    return all(part not in ("", ".", "..") for part in name.split("/"))


def normalize_jsii_tarball_bytes(data: bytes, version: str) -> bytes | None:
    """Project a packed jsii tarball to the bytes it actually contributes.

    A release renames and repacks the tarball. npm gzips a reproducible tar with
    the host zlib, so the compressed bytes of an identical pack vary by host and
    the checked-in bytes are not a digest input; ``scripts/lib/canonicalize-jsii-
    tarballs.py`` shows the same variation. Every tar-level fact stays bound:
    member order, path, mode, mtime, size and content, with the version literal
    normalized and the packed assembly's ``fingerprint`` projected exactly as the
    standalone assembly is.

    The read is bounded and never extracts: ``tarfile`` in memory, regular files
    only, safe relative paths, hard caps. Any other shape returns ``None`` so the
    caller binds the raw archive bytes instead, which fails closed.
    """
    projection = jsii_tarball_projection(data, version)
    return None if projection is None else projection.lines


@dataclass(frozen=True)
class JsiiTarballProjection:
    """What one packed jsii tarball contributes, and the members it carries."""

    lines: bytes
    members: tuple[tuple[str, str], ...]


def jsii_tarball_projection(data: bytes, version: str) -> JsiiTarballProjection | None:
    """Project a packed tarball one member header at a time, never past budget.

    ``tarfile`` reaches a member header by seeking the gzip stream, and a forward
    seek expands -- and discards -- every byte it skips. Walking ``getmembers()``
    first therefore inflates the whole declared payload before any budget sees
    it: a 2.3 MB pack declaring 512 MiB costs the full 512 MiB of decompression.
    This walks ``archive.next()`` instead and charges each header against the
    remaining member-count and unpacked-byte budget *before* advancing, which is
    the order ``runtime/aws/artifact.go`` already uses for fetched artifacts. A
    pack that declares more than the budget allows is refused from its headers.

    Every member fact that stays bound is recorded in ``members`` so the caller
    can check the pack against the tracked tree it was packed from.
    """
    if len(data) > JSII_TARBALL_MAX_BYTES:
        return None
    try:
        archive = tarfile.open(fileobj=io.BytesIO(data), mode="r:gz")
    except (tarfile.TarError, OSError, EOFError):
        return None
    lines: list[bytes] = []
    members: list[tuple[str, str]] = []
    unpacked = 0
    with archive:
        while True:
            try:
                member = archive.next()
            except (tarfile.TarError, OSError, EOFError):
                return None
            if member is None:
                break
            # The budgets are charged from the header, before the next member
            # advances the stream across this one's payload.
            if len(members) + 1 > JSII_TARBALL_MAX_MEMBERS:
                return None
            if not member.isfile() or not tarball_member_path_is_safe(member.name):
                return None
            if member.size < 0:
                return None
            unpacked += member.size
            if unpacked > JSII_TARBALL_MAX_UNPACKED_BYTES:
                return None
            handle = archive.extractfile(member)
            if handle is None:
                return None
            try:
                payload = handle.read(member.size + 1)
            except (tarfile.TarError, OSError, EOFError):
                return None
            if len(payload) != member.size:
                return None
            if member.name == JSII_TARBALL_ASSEMBLY_MEMBER:
                payload = normalize_jsii_assembly_bytes(payload, version)
            else:
                payload = normalize_release_bytes(payload, version)
            name = normalize_release_bytes(member.name.encode("utf-8"), version)
            digest = sha256_bytes(payload)
            lines.append(
                b"%06d\t%s\t%o\t%d\t%s\n"
                % (len(members), name, member.mode, member.mtime, digest.encode("ascii"))
            )
            members.append((member.name, digest))
    if not members:
        return None
    return JsiiTarballProjection(
        lines=RELEASE_DERIVED_HEADER + b"".join(lines), members=tuple(members)
    )


def tracked_pack_anchor(registry: Registry) -> tuple[str, str]:
    """The tracked directory a jsii pack is packed from, and its assembly name.

    The reviewed ``jsii-assembly`` projection names the assembly the release lane
    rebuilds; the pack of that library is the tarball beside it. An empty anchor
    means the registry does not describe a pack root, so only members that
    collide with a tracked path can be checked.
    """
    entries = [
        entry
        for entry, projection in release_derived_entries(registry.data).items()
        if projection == "jsii-assembly" and RELEASE_DERIVED_VERSION_TOKEN not in entry
    ]
    if len(entries) != 1:
        return "", ""
    entry = entries[0]
    directory, _, name = entry.rpartition("/")
    if not directory:
        return "", name
    return directory + "/", name


def projected_tracked_digest(
    candidate: str, files: dict[str, "FileEntry"], assembly_path: str, version: str
) -> str | None:
    """The digest a pack member must carry to agree with its tracked source."""
    entry = files.get(candidate)
    if entry is None:
        return None
    if candidate == assembly_path:
        return sha256_bytes(normalize_jsii_assembly_bytes(entry.data, version))
    return sha256_bytes(normalize_release_bytes(entry.data, version))


def verify_packed_jsii_tarball(
    relative: str,
    members: tuple[tuple[str, str], ...],
    files: dict[str, "FileEntry"],
    registry: Registry,
    version: str,
) -> None:
    """Refuse a committed pack that is not the pack of its tracked tree.

    The tarball is a checked-in, pull-request-committable input, so its bytes
    cannot be trusted merely because the projection can read them. Every packed
    member is compared with the tracked file at the same relative path under the
    pack root, after exactly the projections the member itself receives, so a
    replaced pack -- or one that smuggles a member the tree does not contain --
    is refused by name instead of being accepted as the release lane's artifact.
    A pack that does not carry the tracked assembly cannot claim that root, so
    only its colliding members are checked. Because the pack is one global input
    of every record, a refused pack refuses the whole snapshot: nothing can be
    collected or verified over an input the collector will not vouch for.
    """
    anchor_root, assembly_name = tracked_pack_anchor(registry)
    assembly_path = f"{anchor_root}{assembly_name}" if assembly_name else ""
    tracked_assembly = (
        projected_tracked_digest(assembly_path, files, assembly_path, version) if assembly_path else None
    )
    anchored = bool(assembly_name) and any(
        name == f"package/{assembly_name}" and digest == tracked_assembly for name, digest in members
    )
    for name, digest in members:
        if not name.startswith("package/"):
            continue
        candidate = f"{anchor_root}{name[len('package/'):]}"
        tracked = projected_tracked_digest(candidate, files, assembly_path, version)
        if tracked is None:
            if not anchored:
                continue
            raise EvidenceError(
                f"jsii-tarball-untrusted: packed member {name!r} of {relative!r} has no tracked "
                f"source at {candidate!r}; a pack that carries the tracked {assembly_path} assembly "
                f"may only carry files from {anchor_root}"
            )
        if tracked != digest:
            raise EvidenceError(
                f"jsii-tarball-untrusted: packed member {name!r} of {relative!r} disagrees with "
                f"tracked {candidate!r} (packed {digest} tracked {tracked}); the committed pack "
                "must be the tracked tree's pack"
            )


def normalize_release_derived_path(relative: str, version: str) -> str:
    """The release-derived path with its version literal projected."""
    if not version:
        return relative
    literal = version
    return relative.replace("v" + literal, RELEASE_DERIVED_PATH_TOKEN).replace(
        literal, RELEASE_DERIVED_PATH_TOKEN
    )


def normalize_release_derived_bytes(
    relative: str, projection: str, data: bytes, version: str
) -> bytes | None:
    """Project one release-derived artifact, or ``None`` when it must stay raw.

    ``None`` means the artifact did not have the declared shape, so the caller
    binds its raw bytes: that fails closed on the next release instead of
    silently accepting an artifact the projection does not describe.
    """
    if projection == "jsii-assembly":
        return normalize_jsii_assembly_bytes(data, version)
    if projection == "jsii-tarball":
        return normalize_jsii_tarball_bytes(data, version)
    raise EvidenceError(f"release-derived artifact {relative!r} declares unknown projection {projection!r}")


@dataclass(frozen=True)
class FileEntry:
    mode: int
    data: bytes
    release_only: bool
    release_notes: bool = False
    release_derived: str = ""
    release_derived_entry: str = ""


@dataclass(frozen=True)
class Snapshot:
    files: dict[str, FileEntry]
    source_digest: str
    source_count: int
    release_digest: str
    release_normalized_digest: str
    release_count: int
    release_version: str
    dependency_digest: str
    dependency_normalized_digest: str
    dependency_count: int

    def global_identity(self) -> tuple[str, str, str]:
        return (self.source_digest, self.release_digest, self.dependency_digest)


def load_snapshot(root: Path, registry: Registry) -> Snapshot:
    evidence_directory = registry.evidence_directory
    version = read_version(root)
    files: dict[str, FileEntry] = {}
    source_lines: list[bytes] = []
    release_lines: list[bytes] = []
    normalized_lines: list[bytes] = []
    dependency_lines: list[bytes] = []
    dependency_normalized_lines: list[bytes] = []
    packed_members: dict[str, tuple[tuple[str, str], ...]] = {}
    source_count = release_count = dependency_count = 0

    for relative in repo_files(root):
        if is_evidence_path(relative, evidence_directory):
            continue
        mode, data = read_input_bytes(root, relative)
        release_only = matches_release_only(relative, registry)
        release_notes = release_only and matches_release_notes(relative, registry)
        derived = matches_release_derived(relative, registry) if release_only else None
        security_input = matches_security_input(relative, registry)
        files[relative] = FileEntry(
            mode=mode,
            data=data,
            release_only=release_only,
            release_notes=release_notes,
            release_derived=derived[1] if derived else "",
            release_derived_entry=derived[0] if derived else "",
        )
        content_digest = sha256_bytes(data)
        if security_input:
            dependency_count += 1
            dependency_lines.append(b"%d\t%s\t%s\n" % (mode, relative.encode("utf-8"), content_digest.encode("ascii")))
        if release_only:
            release_count += 1
            release_lines.append(b"%d\t%s\t%s\n" % (mode, relative.encode("utf-8"), content_digest.encode("ascii")))
            normalized_path = relative
            if derived is not None:
                projection = derived[1]
                projected: bytes | None
                if projection == "jsii-tarball":
                    # Keep the member facts, so the pack can be checked against
                    # the tracked tree it claims to pack.
                    packed = jsii_tarball_projection(data, version)
                    projected = None if packed is None else packed.lines
                    if packed is not None:
                        packed_members[relative] = packed.members
                else:
                    projected = normalize_release_derived_bytes(relative, projection, data, version)
                normalized = data if projected is None else projected
                normalized_path = normalize_release_derived_path(relative, version)
            elif release_notes:
                normalized = normalize_release_notes_bytes(relative, data)
            else:
                normalized = normalize_release_only_bytes(relative, data, version)
            normalized_lines.append(
                b"%d\t%s\t%s\n"
                % (mode, normalized_path.encode("utf-8"), sha256_bytes(normalized).encode("ascii"))
            )
            if security_input:
                # Not the release-only projection: a dependency claim must move
                # only where a release rewrites AppTheory's own version fields,
                # never on a third-party value that happens to spell the version.
                dependency_normalized_lines.append(
                    b"%d\t%s\t%s\n"
                    % (
                        mode,
                        relative.encode("utf-8"),
                        sha256_bytes(
                            normalize_dependency_input_bytes(relative, data, version)
                        ).encode("ascii"),
                    )
                )
        else:
            source_count += 1
            source_lines.append(b"%d\t%s\t%s\n" % (mode, relative.encode("utf-8"), content_digest.encode("ascii")))
            if security_input:
                # A non-release-only dependency input has no version projection:
                # its bytes are its identity, exactly as they are in the raw
                # dependency digest.
                dependency_normalized_lines.append(
                    b"%d\t%s\t%s\n" % (mode, relative.encode("utf-8"), content_digest.encode("ascii"))
                )

    require_single_release_derived_artifacts(files, registry)
    for relative, members in sorted(packed_members.items()):
        verify_packed_jsii_tarball(relative, members, files, registry, version)

    return Snapshot(
        files=files,
        source_digest=sha256_bytes(SOURCE_HEADER + b"".join(sorted(source_lines))),
        source_count=source_count,
        release_digest=sha256_bytes(RELEASE_HEADER + b"".join(sorted(release_lines))),
        release_normalized_digest=sha256_bytes(NORMALIZED_HEADER + b"".join(sorted(normalized_lines))),
        release_count=release_count,
        release_version=version,
        dependency_digest=sha256_bytes(SOURCE_HEADER + b"".join(sorted(dependency_lines))),
        dependency_normalized_digest=sha256_bytes(
            DEPENDENCY_NORMALIZED_HEADER + b"".join(sorted(dependency_normalized_lines))
        ),
        dependency_count=dependency_count,
    )


def require_single_release_derived_artifacts(files: dict[str, FileEntry], registry: Registry) -> None:
    """A versioned release-derived artifact class must name exactly one file.

    Two tarballs (a leftover beside the new one), a missing tarball, or a name
    that stopped matching all fail closed: a projection that silently covered
    zero or several artifacts would let the class hide an input instead of
    describe one.
    """
    counts: dict[str, int] = {}
    for entry in files.values():
        if entry.release_derived_entry:
            counts[entry.release_derived_entry] = counts.get(entry.release_derived_entry, 0) + 1
    for declared in release_derived_entries(registry.data):
        if RELEASE_DERIVED_VERSION_TOKEN not in declared:
            continue
        found = counts.get(declared, 0)
        if found != 1:
            raise EvidenceError(
                f"release-derived artifact set {declared!r} must name exactly one file; found {found}"
            )


def scope_digest(snapshot: Snapshot, patterns: list[str]) -> tuple[str, int]:
    lines: list[bytes] = []
    count = 0
    for relative in sorted(snapshot.files):
        if not matches_any(relative, patterns):
            continue
        entry = snapshot.files[relative]
        line_path = relative
        if entry.release_derived:
            projected = normalize_release_derived_bytes(
                relative, entry.release_derived, entry.data, snapshot.release_version
            )
            data = entry.data if projected is None else projected
            kind = b"release-derived"
            line_path = normalize_release_derived_path(relative, snapshot.release_version)
        elif entry.release_notes:
            data = normalize_release_notes_bytes(relative, entry.data)
            kind = b"release-notes"
        elif entry.release_only:
            data = normalize_release_only_bytes(relative, entry.data, snapshot.release_version)
            kind = b"release-normalized"
        else:
            data = entry.data
            kind = b"source"
        lines.append(
            b"%d\t%s\t%s\t%s\n"
            % (entry.mode, line_path.encode("utf-8"), kind, sha256_bytes(data).encode("ascii"))
        )
        count += 1
    payload = (
        SCOPE_HEADER
        + canonical_json({"version": SCOPE_DIGEST_VERSION, "patterns": patterns})
        + b"\n"
        + b"".join(lines)
    )
    return sha256_bytes(payload), count


def unmatched_inputs(snapshot: Snapshot, registry: Registry) -> list[str]:
    """Files that are neither release-only, nor in any gate scope, nor declared non-product.

    Such a file has unknown impact. The collector must not silently reuse proof for
    it; it falls back to broad execution and the verifier refuses a record.

    A catch-all scope (``**``) describes the rubric's own reading surface, not a
    classification of product impact. It is deliberately excluded here: an
    unknown file must force the narrow product gates to re-run rather than being
    absorbed by the rubric's broad scope.
    """
    scopes = [
        gate.get("paths", [])
        for gate in registry.gates.values()
        if gate.get("kind") == "source" and "**" not in gate.get("paths", [])
    ]
    unknown: list[str] = []
    for relative, entry in snapshot.files.items():
        if entry.release_only:
            continue
        if matches_security_input(relative, registry):
            continue
        if matches_any(relative, registry.non_product_paths):
            continue
        if any(matches_any(relative, patterns) for patterns in scopes):
            continue
        unknown.append(relative)
    return sorted(unknown)


_ENVIRONMENT_CACHE: dict[str, Any] | None = None
_ENVIRONMENT_LOCK = threading.Lock()


def probe_environment() -> dict[str, Any]:
    global _ENVIRONMENT_CACHE
    with _ENVIRONMENT_LOCK:
        if _ENVIRONMENT_CACHE is not None:
            return _ENVIRONMENT_CACHE
        go_version = ""
        completed = subprocess.run(["go", "version"], capture_output=True, text=True, check=False)
        if completed.returncode == 0:
            fields = completed.stdout.split()
            if len(fields) >= 3 and fields[1] == "version":
                go_version = fields[2]
        node_version = ""
        completed = subprocess.run(["node", "--version"], capture_output=True, text=True, check=False)
        if completed.returncode == 0:
            node_version = completed.stdout.strip()
        python_version = f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
        _ENVIRONMENT_CACHE = {
            "go": go_version,
            "node": node_version,
            "python": python_version,
            "platform": {
                "os": "darwin" if sys.platform == "darwin" else "linux" if sys.platform.startswith("linux") else sys.platform,
                "arch": platform.machine(),
            },
        }
        return _ENVIRONMENT_CACHE


def environment_subset(environment: dict[str, Any], dimensions: list[str]) -> dict[str, Any]:
    subset: dict[str, Any] = {}
    for dimension in dimensions:
        if dimension == "platform":
            subset["platform"] = dict(environment.get("platform") or {})
        else:
            subset[dimension] = environment.get(dimension, "")
    return subset


def _major(value: Any) -> str:
    text = str(value or "").strip().lstrip("v")
    return text.split(".", 1)[0]


def _major_minor(value: Any) -> str:
    parts = str(value or "").strip().split(".")
    return ".".join(parts[:2]) if len(parts) >= 2 else ""


# The live probe reports the machine name (`platform.machine()`), while the
# tracked profiles use the Node/GitHub runner spelling. Both name the same
# architecture, so the comparison folds the kernel aliases onto one spelling;
# a value this table does not know is compared as written and fails closed.
_ARCH_ALIASES = {
    "x86_64": "x64",
    "x86-64": "x64",
    "amd64": "x64",
    "x64": "x64",
    "aarch64": "arm64",
    "arm64": "arm64",
}


def canonical_arch(value: Any) -> str:
    text = str(value or "").strip().lower()
    return _ARCH_ALIASES.get(text, text)


def canonical_os(value: Any) -> str:
    return str(value or "").strip().lower()


def environment_mismatch(recorded: Any, declared: Any, dimensions: list[str]) -> str:
    """Compare a probed environment with the tracked profile's declaration.

    Go is matched at the repository pin, Node at its supported major, Python at
    its supported major.minor, and the OS/arch only when the gate's claim is
    platform-bound. The OS/arch comparison folds kernel arch aliases onto the
    profile spelling, so a Linux x86_64 runner satisfies the ``linux-x64``
    profile it declares. Patch levels and the runner that performs verification
    are deliberately not part of the comparison.
    """
    if not dimensions:
        return ""
    if not isinstance(recorded, dict):
        return "recorded environment is missing"
    if not isinstance(declared, dict):
        return "tracked profile environment is missing"
    for dimension in ("go", "node", "python"):
        if dimension not in dimensions:
            continue
        value = recorded.get(dimension)
        if not isinstance(value, str) or not value:
            return f"recorded {dimension} version is missing"
    if "go" in dimensions and recorded["go"] != declared.get("go"):
        return f"go {recorded['go']} != profile {declared.get('go')}"
    if "node" in dimensions:
        recorded_major = _major(recorded["node"])
        if not recorded_major or recorded_major != str(declared.get("node")):
            return f"node {recorded['node']} != profile major {declared.get('node')}"
    if "python" in dimensions:
        recorded_minor = _major_minor(recorded["python"])
        if not recorded_minor or recorded_minor != str(declared.get("python")):
            return f"python {recorded['python']} != profile {declared.get('python')}"
    if "platform" in dimensions:
        recorded_platform = recorded.get("platform")
        declared_platform = declared.get("platform")
        if not isinstance(recorded_platform, dict) or not isinstance(declared_platform, dict):
            return "platform binding requires recorded and declared os/arch"
        if (
            canonical_os(recorded_platform.get("os")) != canonical_os(declared_platform.get("os"))
            or canonical_arch(recorded_platform.get("arch")) != canonical_arch(declared_platform.get("arch"))
        ):
            return (
                f"platform {recorded_platform.get('os')}/{recorded_platform.get('arch')} "
                f"!= profile {declared_platform.get('os')}/{declared_platform.get('arch')}"
            )
    return ""


def profile_environment(registry: Registry, profile_id: str) -> dict[str, Any]:
    profile = registry.profiles.get(profile_id)
    if not isinstance(profile, dict):
        raise EvidenceError(f"proof profile {profile_id!r} is not declared in the tracked registry")
    environment = profile.get("environment")
    if not isinstance(environment, dict):
        raise EvidenceError(f"proof profile {profile_id!r} has no declared environment")
    return dict(environment)


def resolve_profile(registry: Registry, gate_id: str, requested: str | None) -> str:
    gate = registry.gates.get(gate_id)
    if not isinstance(gate, dict):
        raise EvidenceError(f"gate {gate_id!r} is not approved in the tracked registry")
    allowed = gate_profile_ids(gate, gate_id)
    profile_id = requested or allowed[0]
    if profile_id not in registry.profiles:
        raise EvidenceError(f"proof profile {profile_id!r} is not declared in the tracked registry")
    if profile_id not in allowed:
        raise EvidenceError(
            f"gate {gate_id!r} does not support proof profile {profile_id!r} "
            f"(supported: {', '.join(allowed)})"
        )
    return profile_id


def select_producing_profile(
    registry: Registry,
    gate_id: str,
    requested: str,
    environment: dict[str, Any],
) -> str:
    """Choose the tracked profile this host can truthfully produce for the gate.

    The requested profile wins whenever the live host satisfies it. Otherwise
    the gate's tracked ``fallbackProfiles`` are tried in declaration order, so a
    platform-bound claim can be produced on its explicitly supported Linux
    producer instead of being mislabeled with the macOS default. Every candidate
    is a tracked profile the gate declares; a caller can never assert an
    arbitrary environment, and the recorded environment is always the real
    probe. When nothing matches, execution is refused instead of producing
    false provenance.
    """
    gate = registry.gates[gate_id]
    candidates = [requested]
    for fallback in gate.get("fallbackProfiles", []):
        fallback_id = str(fallback)
        if fallback_id not in candidates:
            candidates.append(fallback_id)
    dimensions = environment_dimensions(gate, gate_id)
    mismatches: list[str] = []
    for profile_id in candidates:
        declared = profile_environment(registry, profile_id)
        mismatch = environment_mismatch(environment, declared, dimensions)
        if not mismatch:
            return profile_id
        mismatches.append(f"{profile_id}: {mismatch}")
    raise EvidenceError(
        f"gate {gate_id!r} cannot be produced on this host for proof profile {requested!r} "
        f"({'; '.join(mismatches)}); run it under the governed toolchain for that profile "
        "or on a host the profile declares"
    )


def working_tree_dirt(root: Path, registry: Registry) -> list[str]:
    completed = subprocess.run(
        ["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
        cwd=root,
        capture_output=True,
        check=False,
    )
    if completed.returncode != 0:
        raise EvidenceError("git status failed; the candidate cannot be proven clean")
    records = [item for item in completed.stdout.decode("utf-8", "surrogateescape").split("\0") if item]
    dirty: list[str] = []
    index = 0
    while index < len(records):
        record = records[index]
        index += 1
        if len(record) < 4:
            continue
        status = record[:2]
        path = record[3:]
        candidates = [path]
        if "R" in status or "C" in status:
            if index < len(records):
                candidates.append(records[index])
                index += 1
        for candidate in candidates:
            if not is_evidence_path(candidate, registry.evidence_directory):
                dirty.append(candidate)
    return sorted(set(dirty))


def gate_commands(gate: dict[str, Any]) -> list[dict[str, Any]]:
    commands = gate.get("commands")
    if not isinstance(commands, list) or not commands:
        raise EvidenceError("gate must declare at least one approved command")
    seen = set()
    for command in commands:
        if not isinstance(command, dict):
            raise EvidenceError("gate commands must be objects")
        command_id = command.get("id")
        argv = command.get("argv")
        if not isinstance(command_id, str) or not command_id or command_id in seen:
            raise EvidenceError("gate command ids must be unique non-empty strings")
        seen.add(command_id)
        if not isinstance(argv, list) or not argv or not all(isinstance(item, str) and item for item in argv):
            raise EvidenceError(f"gate command {command_id} must declare a non-empty argv array")
        env = command.get("env")
        if env is not None and not (isinstance(env, dict) and all(isinstance(k, str) and isinstance(v, str) for k, v in env.items())):
            raise EvidenceError(f"gate command {command_id} env must be a string map")
    return commands


def command_inputs_digest(
    command: dict[str, Any],
    gate: dict[str, Any],
    scope: str,
    environment: dict[str, Any],
    dimensions: list[str],
) -> str:
    payload = {
        "version": COMMAND_DIGEST_VERSION,
        "id": command["id"],
        "argv": command["argv"],
        "env": sorted(command_environment(gate, command).items()),
        "scope": scope,
        "environment": environment_subset(environment, dimensions),
        "resources": sorted(declared_resources(command, gate)),
    }
    return sha256_bytes(canonical_json(payload))


def declared_resources(command: dict[str, Any], gate: dict[str, Any]) -> set[str]:
    """Return the resource groups a command declares (its own, else the gate's)."""
    declared = command.get("resources")
    if declared is None:
        declared = gate.get("resources")
    if declared is None:
        single = command.get("resource", gate.get("resource", "cpu"))
        declared = [single]
    if isinstance(declared, str):
        declared = [declared]
    if not isinstance(declared, list) or not declared:
        raise EvidenceError(f"gate command {command.get('id')!r} must declare at least one resource")
    resources: set[str] = set()
    for item in declared:
        if not isinstance(item, str) or not item:
            raise EvidenceError(f"gate command {command.get('id')!r} declares an invalid resource")
        resources.add(item)
    return resources


def command_resources(command: dict[str, Any], gate: dict[str, Any], runner: dict[str, Any]) -> set[str]:
    resources = declared_resources(command, gate)
    for resource in resources:
        if resource not in runner["resources"]:
            raise EvidenceError(f"gate command {command.get('id')!r} declares unknown resource {resource!r}")
    return resources


@dataclass
class CommandPlan:
    definition: dict[str, Any]
    inputs_digest: str
    resources: set[str]
    reusable: dict[str, Any] | None = None


@dataclass
class GatePlan:
    gate_id: str
    profile_id: str
    gate: dict[str, Any]
    scope_digest: str
    scope_count: int
    commands: list[CommandPlan]
    applicable: bool
    reason: str
    depends_on: list[str]
    resources: set[str]
    prior_record: dict[str, Any] | None = None
    force: bool = False


@dataclass
class GateRunResult:
    gate_id: str
    status: str
    record_path: Path | None
    commands_executed: int
    commands_reused: int
    verdict: str
    reason: str = ""
    profile_id: str = ""


@dataclass
class RunSummary:
    verified: list[str] = field(default_factory=list)
    executed: list[GateRunResult] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    blocked: list[str] = field(default_factory=list)
    cancelled: bool = False
    input_changed: bool = False

    def exit_code(self) -> int:
        """The run's exit code, with FAIL and BLOCKED kept distinct.

        A block is the repository's exit-2 convention: the work could not run,
        so the collection made no claim. It is not a pass -- a blocked record is
        never reusable proof -- and it is not a failure, which would report a
        disproved claim that was never tested. A real failure always outranks a
        block, so a run that also disproved something still exits 1.
        """
        if self.cancelled:
            return EXIT_INTERRUPTED
        verdicts = [result.verdict for result in self.executed]
        if self.input_changed or self.failed or any(verdict == "FAIL" for verdict in verdicts):
            return EXIT_FAIL
        if self.blocked or any(verdict == "BLOCKED" for verdict in verdicts):
            return EXIT_BLOCKED
        if any(verdict != "PASS" for verdict in verdicts):
            return EXIT_FAIL
        return EXIT_PASS


def record_path_for(root: Path, registry: Registry, gate_id: str, profile_id: str) -> Path:
    return root / registry.evidence_directory / gate_id / f"{profile_id}.json"


def load_prior_record(root: Path, registry: Registry, gate_id: str, profile_id: str) -> dict[str, Any] | None:
    path = record_path_for(root, registry, gate_id, profile_id)
    if not path.is_file():
        return None
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    return value if isinstance(value, dict) else None


def find_command_entry(record: dict[str, Any], command: dict[str, Any]) -> dict[str, Any] | None:
    entries = record.get("commands")
    if not isinstance(entries, list):
        return None
    for entry in entries:
        if (
            isinstance(entry, dict)
            and entry.get("id") == command["id"]
            and entry.get("argv") == command["argv"]
        ):
            return entry
    return None


def record_tainted(record: dict[str, Any]) -> bool:
    reason = str(record.get("reason") or "")
    return "changed during the run" in reason


def security_inputs_outside_scope(snapshot: Snapshot, gate: dict[str, Any], registry: Registry) -> list[str]:
    """Dependency inputs the gate's declared scope does not read.

    The release-transformation allowance below leans on one thing that is already
    proven equal to the candidate tree: the gate's own scope digest. That
    reasoning only holds when the scope reads *every* dependency input. A
    dependency input outside the gate's paths would be a file whose bytes nothing
    binds, so the allowance would silently extend proof over content no record
    ever looked at. It is therefore a hard precondition, and one that is
    re-derived from this tree rather than trusted from the registry: adding a
    ``securityInputs`` entry without adding it to the gate's paths fails closed
    here instead of passing on a stale assumption.
    """
    patterns = [str(item) for item in gate.get("paths", [])]
    return sorted(
        relative
        for relative in snapshot.files
        if matches_security_input(relative, registry) and not matches_any(relative, patterns)
    )


@dataclass(frozen=True)
class DependencyBinding:
    """The single decision about whether a dependency-scan record binds this tree.

    ``reason`` is a bare human reason, so both call sites can present the same
    text without re-deriving the rule. ``inputs_changed`` distinguishes "the
    security inputs are not the ones this record scanned" from "the scan is no
    longer fresh", because the two have different remedies.
    """

    ok: bool
    reason: str
    mode: str
    inputs_changed: bool


def release_version_residue_detail(snapshot: Snapshot, registry: Registry) -> str:
    """Why a record without a structural projection cannot bind this tree.

    A v1 record carries no ``dependency.normalizedDigest``, so the only thing
    known about the tree it scanned is that the *blind* release projection --
    every occurrence of the version literal, anywhere -- lined up. That
    projection cannot distinguish AppTheory's own version from a third-party spec
    that happens to spell it, which is how a real dependency change
    (``"left-pad": "7.7.0"`` to ``"7.8.0-rc"``) rode a release undetected
    (ADV-AT1403-01).

    The residue test restores the distinction without touching the projection the
    committed record was produced under. For every release-only dependency input
    in the candidate tree:

    * the raw bytes may not contain the version token at all, so no value in the
      scanned tree could have been the token that the candidate reads as such;
    * after the structural projection replaces AppTheory's own version fields,
      the release version may not appear anywhere else -- as ``7.8.0-rc``, or
      inside ``17.8.0-rc``, ``~7.8.0-rc`` or ``#v7.8.0-rc``, since a substring is
      a substring.

    Both hold, and any byte sequence that differed between the scanned tree and
    this tree would have had to spell the release version (or the token) right
    here: the blind projection maps the old and new literal onto one token, so a
    differing region must contain one of them. With none present, every
    third-party byte is identical to what the scan covered.
    """
    literal = snapshot.release_version.encode("utf-8")
    if not literal:
        return "the tracked release version is missing, so no release transformation can be identified"
    for relative in sorted(snapshot.files):
        entry = snapshot.files[relative]
        if not entry.release_only or not matches_security_input(relative, registry):
            continue
        if VERSION_TOKEN in entry.data:
            return (
                f"release-only dependency input {relative!r} already carries the release version token, "
                "so the release projection cannot be trusted for it"
            )
        projected = normalize_dependency_input_bytes(relative, entry.data, snapshot.release_version)
        if literal in projected:
            return (
                f"release-only dependency input {relative!r} carries the release version "
                f"{snapshot.release_version} outside AppTheory's own version fields, so a third-party "
                "change could hide inside the release transformation"
            )
    return ""


def release_transformation_detail(
    record: dict[str, Any],
    gate: dict[str, Any],
    snapshot: Snapshot,
    scope: str,
    registry: Registry,
) -> str:
    """Why this record's dependency delta is *not* a pure release transformation.

    Returns an empty string exactly when a release-version implementation may be
    trusted for a dependency question it never re-scanned, which requires all of:

    * the record's scope digest binds this tree's gate scope, so the files the
      gate reads were proven equal by ``scope_digest`` -- for a release-only file
      that means equal after the release version is projected out, and for every
      other file that means byte-identical;
    * the gate scope reads every dependency input, so that proof covers 100% of
      them;
    * the release-only inputs actually moved and moved *only* by the release
      version literal, compared on the release-normalized projection;
    * the dependency input set is the same size, so no input was added or
      removed;
    * when the record carries its own structural dependency projection, that
      digest matches too. A record produced before the projection existed does not
      carry it; requiring it would invalidate proof that is still true, so its
      absence falls back to the residue test below, which is what makes the
      release allowance safe for those records as well.

    A present key is a claim even when its value is null: an explicit
    ``"normalizedDigest": null`` is not the v1 shape, it is a claim that cannot
    be compared, so it fails closed here as well as in ``validate_record_shape``
    (ADV-AT1403-03).
    """
    recorded_scope = record.get("scope")
    if not isinstance(recorded_scope, dict) or recorded_scope.get("digest") != scope:
        return "the record's scope digest does not bind this tree's gate scope"
    outside = security_inputs_outside_scope(snapshot, gate, registry)
    if outside:
        return (
            "the gate scope does not read every dependency input, so this proof cannot cover it: "
            + ", ".join(outside[:5])
        )
    release = record.get("releaseOnly")
    if not isinstance(release, dict):
        return "the record carries no release-only projection"
    if release.get("digest") == snapshot.release_digest:
        return (
            "the release-only inputs did not move, so a dependency delta is a real dependency change"
        )
    if release.get("normalizedDigest") != snapshot.release_normalized_digest:
        return "the release-only inputs differ by more than the release version literal"
    dependency = record.get("dependency")
    if not isinstance(dependency, dict):
        return "the record carries no dependency projection"
    if dependency.get("fileCount") != snapshot.dependency_count:
        return (
            "the dependency input set changed size: recorded "
            f"{dependency.get('fileCount')} candidate {snapshot.dependency_count}"
        )
    if "normalizedDigest" in dependency:
        if dependency["normalizedDigest"] != snapshot.dependency_normalized_digest:
            return "the dependency inputs differ by more than the release version literal"
        return ""
    return release_version_residue_detail(snapshot, registry)


def dependency_binding_state(
    record: dict[str, Any],
    gate: dict[str, Any],
    snapshot: Snapshot,
    scope: str,
    registry: Registry,
) -> DependencyBinding:
    """Decide once whether a dependency-scan record applies to this tree.

    Both the record's own gate (``verify_gate``) and every gate that consumes it
    (``dependency_scan_state`` for a composed dependency) ask this question, and
    they must answer it identically: a record that one path accepts is one the
    other must accept, or a composed proof would be weaker than the leaf it
    claims. The decision lives here, once.

    Two ways a record can bind this tree:

    * exact -- the raw dependency digest matches, so every security input is
      byte-identical to what the scan actually ran against;
    * release transformation -- the raw digest moved, but only because the
      release version literal moved inside release-only dependency inputs. See
      ``release_transformation_detail`` for the conditions, all of which fail
      closed.

    The scan-age bound is enforced on both paths. A verified transformation is
    still a claim about a scan that has to exist and be recent; letting the
    allowance outlive the 24-hour bound would make the freshness rule optional
    for exactly the releases it exists for. The bound is also two-sided here:
    ``validate_record_shape`` refuses a future-dated scan, but the composed path
    asks this decision directly, so a record that has not been scanned yet must
    be refused here too rather than relying on another caller (ADV-AT1403-02).
    """
    dependency = record.get("dependency")
    scan = record.get("scan")
    if not isinstance(dependency, dict) or not DIGEST_RE.fullmatch(str(dependency.get("digest", ""))):
        return DependencyBinding(
            False, "the record carries no usable dependency digest", "", inputs_changed=True
        )
    if not isinstance(scan, dict):
        return DependencyBinding(False, "scan freshness missing", "", inputs_changed=False)
    max_age = int(gate.get("maxAgeSeconds", -1))
    if max_age <= 0:
        return DependencyBinding(False, "tracked maxAgeSeconds missing", "", inputs_changed=False)
    try:
        scanned_at = parse_timestamp(scan.get("scannedAt"), "scan.scannedAt")
    except EvidenceError as exc:
        return DependencyBinding(False, str(exc), "", inputs_changed=False)
    now = utc_now()
    if scanned_at - now > timedelta(seconds=registry.clock_skew_seconds):
        return DependencyBinding(False, "scan.scannedAt is in the future", "", inputs_changed=False)

    exact = dependency.get("digest") == snapshot.dependency_digest
    if exact:
        mode = DEPENDENCY_MODE_EXACT
    else:
        detail = release_transformation_detail(record, gate, snapshot, scope, registry)
        if detail:
            return DependencyBinding(
                False, f"dependency inputs changed: {detail}", "", inputs_changed=True
            )
        mode = DEPENDENCY_MODE_RELEASE_TRANSFORMATION

    if now - scanned_at > timedelta(seconds=max_age):
        return DependencyBinding(False, "dependency scan is stale", "", inputs_changed=False)
    return DependencyBinding(True, "", mode, inputs_changed=False)


def dependency_scan_state(
    record: dict[str, Any],
    gate: dict[str, Any],
    snapshot: Snapshot,
    scope: str,
    registry: Registry,
) -> tuple[bool, str]:
    binding = dependency_binding_state(record, gate, snapshot, scope, registry)
    return binding.ok, binding.reason


def consumed_dependency_identity(
    root: Path,
    registry: Registry,
    consumed_gate: str,
    attributed_digest: str,
    preferred_profile: str,
) -> tuple[str, dict[str, Any], Path] | None:
    """Identify a consumed gate's record by the record itself, not by selection.

    A composed record names the dependency it consumed and the scope digest that
    proof covered. The proof profile is a property of the record -- it is the
    environment the dependency actually ran in -- so resolving it from this run's
    selection loses (or misreports) a proof the dependency genuinely carries,
    including one produced under a fallback profile. The record at the current
    selection is tried first, so the ordinary same-profile case is unchanged,
    then every other profile the consumed gate declares; a record whose own
    identity carries the attributed digest wins. A PASS record is preferred over
    a FAIL or BLOCKED one that covers the same digest, and anything that matches
    nothing is not coverage at all.
    """
    gate = registry.gates.get(consumed_gate)
    if not isinstance(gate, dict):
        return None
    candidates = [preferred_profile]
    for profile_id in gate_profile_ids(gate, consumed_gate):
        if profile_id not in candidates:
            candidates.append(profile_id)
    matches: list[tuple[str, dict[str, Any], Path]] = []
    for profile_id in candidates:
        path = record_path_for(root, registry, consumed_gate, profile_id)
        if not path.is_file():
            continue
        try:
            record = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(record, dict) or record.get("profile") != profile_id:
            continue
        scope = record.get("scope")
        if not isinstance(scope, dict) or scope.get("digest") != attributed_digest:
            continue
        matches.append((profile_id, record, path))
    for match in matches:
        if match[1].get("verdict") == "PASS":
            return match
    return matches[0] if matches else None


def record_applicable(
    record: dict[str, Any] | None,
    gate_id: str,
    gate: dict[str, Any],
    profile_id: str,
    scope: str,
    command_digests: dict[str, str],
    declared_environment: dict[str, Any],
    snapshot: Snapshot,
    registry: Registry,
) -> tuple[bool, str]:
    if record is None:
        return False, "no record"
    if record.get("gate") != gate_id or record.get("kind") != gate["kind"]:
        return False, "record does not match the tracked gate"
    if record.get("profile") != profile_id:
        return False, f"record is for proof profile {record.get('profile')!r}, not {profile_id!r}"
    if record.get("verdict") != "PASS":
        return False, f"recorded verdict is {record.get('verdict')}"
    if not isinstance(record.get("consumed"), list):
        # Present, not necessarily non-empty: a leaf gate with no same-profile
        # dependency record ran for real, and its empty list says so. A missing
        # key says nothing, so it is not applicable.
        return False, "record has no consumed coverage attribution (recollect)"
    if record_tainted(record):
        return False, "record was tainted by a during-run edit"
    recorded_scope = record.get("scope")
    if not isinstance(recorded_scope, dict):
        return False, "legacy record has no scope binding (historical; recollect)"
    if int(recorded_scope.get("version", -1)) != SCOPE_DIGEST_VERSION:
        return False, f"record scope digest version {recorded_scope.get('version')} is not supported"
    if recorded_scope.get("digest") != scope:
        return False, "gate scope inputs changed"
    dimensions = environment_dimensions(gate, gate_id)
    mismatch = environment_mismatch(record.get("environment"), declared_environment, dimensions)
    if mismatch:
        return False, f"environment-mismatch: {mismatch}"
    if gate["kind"] == "dependency-scan":
        fresh, reason = dependency_scan_state(record, gate, snapshot, scope, registry)
        if not fresh:
            return False, reason
    entries = record.get("commands")
    if not isinstance(entries, list):
        return False, "record commands are malformed"
    for command in gate_commands(gate):
        entry = find_command_entry(record, command)
        if entry is None:
            return False, f"record lacks command {command['id']}"
        if entry.get("inputsDigest") != command_digests[command["id"]]:
            return False, f"command {command['id']} inputs changed"
        if entry.get("exitCode") != 0:
            return False, f"command {command['id']} did not pass"
    return True, ""


def reusable_command_results(
    record: dict[str, Any] | None,
    gate_id: str,
    gate: dict[str, Any],
    profile_id: str,
    scope: str,
    command_digests: dict[str, str],
    declared_environment: dict[str, Any],
    snapshot: Snapshot,
    registry: Registry,
) -> dict[str, dict[str, Any]]:
    if record is None or record.get("kind") != gate["kind"]:
        return {}
    if record.get("profile") != profile_id:
        return {}
    if record_tainted(record):
        return {}
    mismatch = environment_mismatch(
        record.get("environment"), declared_environment, environment_dimensions(gate, gate_id)
    )
    if mismatch:
        return {}
    if gate["kind"] == "dependency-scan":
        fresh, _ = dependency_scan_state(record, gate, snapshot, scope, registry)
        if not fresh:
            return {}
    reusable: dict[str, dict[str, Any]] = {}
    for command in gate_commands(gate):
        entry = find_command_entry(record, command)
        if entry is None:
            continue
        if entry.get("inputsDigest") != command_digests[command["id"]]:
            continue
        if entry.get("exitCode") != 0:
            continue
        if not DIGEST_RE.fullmatch(str(entry.get("logDigest", ""))):
            continue
        # Reuse only an entry whose log claim is already declared, so a reused
        # entry can never carry an undeclared or unknown authority into a record
        # that verification would then have to refuse (AT1391-R0-F3).
        if entry.get("logAuthority") not in LOG_AUTHORITY_VALUES:
            continue
        reusable[command["id"]] = dict(entry)
    return reusable


def build_plans(
    root: Path,
    registry: Registry,
    gate_ids: list[str],
    snapshot: Snapshot,
    profile_ids: dict[str, str],
    force: bool,
) -> list[GatePlan]:
    unknown = unmatched_inputs(snapshot, registry)
    scope_cache: dict[str, tuple[str, int, dict[str, str]]] = {}

    def gate_scope(gate_id: str, profile_id: str) -> tuple[str, int, dict[str, str]]:
        # The profile is an argument, not a lookup into this run's selection: a
        # composed record names dependencies this run may not collect, and the
        # scope of one of those is still well defined by the registry (the same
        # way verification resolves it). Looking the dependency up in the
        # selection raised an uncaught KeyError on a single-gate collection over a
        # composed record (THE-3790).
        cache_key = f"{gate_id}@{profile_id}"
        if cache_key in scope_cache:
            return scope_cache[cache_key]
        gate = registry.gates[gate_id]
        paths = gate.get("paths")
        if not isinstance(paths, list) or not paths:
            raise EvidenceError(f"gate {gate_id!r} must declare a non-empty input scope")
        scope, scope_count = scope_digest(snapshot, [str(item) for item in paths])
        dimensions = environment_dimensions(gate, gate_id)
        declared_environment = profile_environment(registry, profile_id)
        command_digests = {
            command["id"]: command_inputs_digest(command, gate, scope, declared_environment, dimensions)
            for command in gate_commands(gate)
        }
        scope_cache[cache_key] = (scope, scope_count, command_digests)
        return scope_cache[cache_key]

    plans: list[GatePlan] = []
    for gate_id in gate_ids:
        gate = registry.gates[gate_id]
        profile_id = profile_ids[gate_id]
        scope, scope_count, command_digests = gate_scope(gate_id, profile_id)
        declared_environment = profile_environment(registry, profile_id)
        prior = None if force else load_prior_record(root, registry, gate_id, profile_id)
        applicable, reason = record_applicable(
            prior,
            gate_id,
            gate,
            profile_id,
            scope,
            command_digests,
            declared_environment,
            snapshot,
            registry,
        )
        if unknown and gate.get("kind") == "source":
            applicable = False
            reason = f"unknown inputs require broad validation: {', '.join(unknown[:5])}"
        depends_on = [str(item) for item in gate.get("dependsOn", [])]
        for dependency in depends_on:
            if dependency not in registry.gates:
                raise EvidenceError(f"gate {gate_id!r} depends on unknown gate {dependency!r}")
        if applicable and prior is not None:
            for item in prior.get("consumed", []) or []:
                if not isinstance(item, dict):
                    applicable = False
                    reason = "recorded coverage attribution is malformed"
                    break
                consumed_gate = item.get("gate")
                if consumed_gate not in depends_on:
                    applicable = False
                    reason = f"recorded coverage names undeclared dependency {consumed_gate!r}"
                    break
                identity = consumed_dependency_identity(
                    root, registry, consumed_gate, str(item.get("digest")), profile_id
                )
                if identity is None:
                    applicable = False
                    reason = (
                        f"recorded coverage names {consumed_gate}, but no record of that gate carries "
                        f"the attributed proof for any proof profile it declares; "
                        "inputs changed, re-execute the composed set"
                    )
                    break
                consumed_profile, _, _ = identity
                consumed_scope, _, _ = gate_scope(consumed_gate, consumed_profile)
                if item.get("digest") != consumed_scope:
                    applicable = False
                    reason = (
                        f"consumed record for {consumed_gate} does not match current inputs; "
                        "inputs changed, re-execute this gate"
                    )
                    break
        reusable = (
            {}
            if force or (unknown and gate.get("kind") == "source")
            else reusable_command_results(
                prior,
                gate_id,
                gate,
                profile_id,
                scope,
                command_digests,
                declared_environment,
                snapshot,
                registry,
            )
        )
        resources: set[str] = set()
        command_plans: list[CommandPlan] = []
        for command in gate_commands(gate):
            command_resources_set = command_resources(command, gate, registry.runner)
            resources.update(command_resources_set)
            command_plans.append(
                CommandPlan(
                    definition=command,
                    inputs_digest=command_digests[command["id"]],
                    resources=command_resources_set,
                    reusable=reusable.get(command["id"]),
                )
            )
        if not resources:
            resources = {"cpu"}
        plans.append(
            GatePlan(
                gate_id=gate_id,
                profile_id=profile_id,
                gate=gate,
                scope_digest=scope,
                scope_count=scope_count,
                commands=command_plans,
                applicable=applicable,
                reason=reason,
                depends_on=depends_on,
                resources=resources,
                prior_record=prior,
                force=force,
            )
        )
    return plans


def command_environment(gate: dict[str, Any], command: dict[str, Any]) -> dict[str, str]:
    env: dict[str, str] = {}
    for source in (gate.get("env"), command.get("env")):
        if isinstance(source, dict):
            for key, value in source.items():
                if isinstance(key, str) and isinstance(value, str):
                    env[key] = value
    return env


class ProcessRegistry:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._processes: dict[int, subprocess.Popen[bytes]] = {}

    def add(self, process: subprocess.Popen[bytes]) -> None:
        with self._lock:
            self._processes[process.pid] = process

    def remove(self, process: subprocess.Popen[bytes]) -> None:
        with self._lock:
            self._processes.pop(process.pid, None)

    def terminate_all(self, grace_seconds: float = 5.0) -> None:
        with self._lock:
            processes = list(self._processes.values())
        for process in processes:
            if process.poll() is not None:
                continue
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                continue
        deadline = time.monotonic() + grace_seconds
        while time.monotonic() < deadline:
            if all(process.poll() is not None for process in processes):
                return
            time.sleep(0.05)
        for process in processes:
            if process.poll() is not None:
                continue
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                continue


class ResourcePool:
    def __init__(self, capacities: dict[str, int]) -> None:
        self._semaphores = {name: threading.Semaphore(capacity) for name, capacity in capacities.items()}

    def acquire(self, names: set[str]) -> list[str] | None:
        acquired: list[str] = []
        for name in sorted(names):
            semaphore = self._semaphores.get(name)
            if semaphore is None:
                raise EvidenceError(f"unknown resource {name!r}")
            if not semaphore.acquire(blocking=False):
                for held in acquired:
                    self._semaphores[held].release()
                return None
            acquired.append(name)
        return acquired

    def release(self, names: list[str]) -> None:
        for name in names:
            self._semaphores[name].release()


def execute_command(
    root: Path,
    registry: Registry,
    gate_id: str,
    command: dict[str, Any],
    environment: dict[str, Any],
    processes: ProcessRegistry,
    cancel: threading.Event,
    extra_env: dict[str, str] | None = None,
) -> dict[str, Any]:
    if cancel.is_set():
        raise RunCancelled()
    started = utc_now()
    log_directory = root / registry.local_log_directory
    log_directory.mkdir(parents=True, exist_ok=True)
    log_name = f"{gate_id}-{command['id']}-{started.strftime('%Y%m%dT%H%M%SZ')}-{os.getpid()}.log"
    log_path = log_directory / log_name
    env = os.environ.copy()
    env.update(command_environment({}, command))
    if extra_env:
        env.update(extra_env)
    consume_log_path: Path | None = None
    if command.get("consumeLog"):
        handle_fd, consume_name = tempfile.mkstemp(
            prefix=f".consumed-{gate_id}-", suffix=".log", dir=log_directory
        )
        os.close(handle_fd)
        consume_log_path = Path(consume_name)
        env["APPTHEORY_EVIDENCE_CONSUME_LOG"] = str(consume_log_path)
    print(f"validation-evidence: running gate={gate_id} command={command['id']}", file=sys.stderr)
    with log_path.open("wb") as handle:
        process = subprocess.Popen(
            command["argv"],
            cwd=root,
            stdout=handle,
            stderr=subprocess.STDOUT,
            shell=False,
            start_new_session=True,
            env=env,
        )
        processes.add(process)
        if cancel.is_set():
            try:
                os.killpg(os.getpgid(process.pid), signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass
        try:
            exit_code = process.wait()
        finally:
            processes.remove(process)
    if cancel.is_set():
        raise RunCancelled()
    finished = utc_now()
    log_ref = str(log_path.relative_to(root))
    result: dict[str, Any] = {
        "id": command["id"],
        "argv": command["argv"],
        "exitCode": exit_code,
        "startedAt": format_timestamp(started),
        "finishedAt": format_timestamp(finished),
        "durationSeconds": round((finished - started).total_seconds(), 3),
        "logDigest": sha256_bytes(log_path.read_bytes()),
        "logRef": log_ref,
        # Declared from the commit's own contents, never assumed: see
        # log_authority_for. This is what keeps a host-local digest from being
        # read as a checkable claim later (AT1391-R0-F3).
        "logAuthority": log_authority_for(root, log_ref),
        "executed": True,
        "reused": False,
    }
    if consume_log_path is not None:
        consumed = parse_consumed_log(consume_log_path)
        result["_consumed"] = consumed
        try:
            consume_log_path.unlink()
        except FileNotFoundError:
            pass
    print(
        f"validation-evidence: gate={gate_id} command={command['id']} exit={exit_code}",
        file=sys.stderr,
    )
    return result


def parse_consumed_log(path: Path) -> list[dict[str, str]]:
    try:
        lines = path.read_text(encoding="utf-8").splitlines()
    except OSError:
        return []
    consumed: list[dict[str, str]] = []
    seen = set()
    for line in lines:
        fields: dict[str, str] = {}
        for item in line.split("\t"):
            if "=" in item:
                key, value = item.split("=", 1)
                fields[key] = value
        gate = fields.get("gate")
        if not gate or gate in seen:
            continue
        seen.add(gate)
        consumed.append(
            {
                "gate": gate,
                "digest": fields.get("digest", ""),
                "recordedAt": fields.get("recordedAt", ""),
            }
        )
    return sorted(consumed, key=lambda item: item["gate"])


def build_record(
    registry: Registry,
    gate_id: str,
    gate: dict[str, Any],
    plan: GatePlan,
    snapshot: Snapshot,
    environment: dict[str, Any],
    commands: list[dict[str, Any]],
    verdict: str,
    reason: str,
    reviews: list[dict[str, str]],
    consumed: list[dict[str, str]],
) -> dict[str, Any]:
    record: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "gate": gate_id,
        "kind": gate["kind"],
        "profile": plan.profile_id,
        "description": gate.get("description", ""),
        "verdict": verdict,
        "reason": reason,
        "recordedAt": format_timestamp(utc_now()),
        "environment": environment,
        "scope": {
            "version": SCOPE_DIGEST_VERSION,
            "digest": plan.scope_digest,
            "fileCount": plan.scope_count,
            "paths": [str(item) for item in gate.get("paths", [])],
        },
        "source": {
            "digest": snapshot.source_digest,
            "fileCount": snapshot.source_count,
        },
        "releaseOnly": {
            "digest": snapshot.release_digest,
            "normalizedDigest": snapshot.release_normalized_digest,
            "fileCount": snapshot.release_count,
            "version": snapshot.release_version,
        },
        "commands": commands,
        "consumed": consumed,
        "reviews": reviews,
        "producer": {
            "tool": "scripts/evidence/validation_evidence.py",
            "registry": str(registry.path.name),
        },
    }
    if gate["kind"] == "dependency-scan":
        record["dependency"] = {
            "digest": snapshot.dependency_digest,
            # The raw digest cannot survive a release-version bump, and asking a
            # release lane to re-run a vulnerability scan for its own version
            # literal is what made every generated release pull request fail its
            # promotion gate. The normalized digest is the same input set with
            # only the tracked release version projected out, so it is the fact a
            # later release-version comparison needs. It is optional on read: the
            # records already committed do not carry it and they are still true.
            "normalizedDigest": snapshot.dependency_normalized_digest,
            "fileCount": snapshot.dependency_count,
        }
        record["scan"] = {
            "scannedAt": format_timestamp(utc_now()),
            "maxAgeSeconds": int(gate.get("maxAgeSeconds", registry.data["securityMaxAgeSeconds"])),
        }
    return record


def write_record(root: Path, registry: Registry, record: dict[str, Any]) -> Path:
    directory = root / registry.evidence_directory / str(record["gate"])
    if not (root / registry.evidence_directory).is_dir():
        raise EvidenceError(f"evidence directory does not exist: {registry.evidence_directory}")
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / f"{record['profile']}.json"
    payload = json.dumps(record, indent=2, sort_keys=True) + "\n"
    handle = tempfile.NamedTemporaryFile("w", dir=directory, prefix=".evidence.", suffix=".tmp", delete=False)
    try:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())
    finally:
        handle.close()
    os.replace(handle.name, target)
    return target


def command_outcome(exit_code: Any) -> str:
    """Classify one command exit code with the repository's exit convention.

    ``0`` passed, ``2`` is the repository's BLOCKED convention -- the command has
    a prerequisite it cannot satisfy and the gate made no claim -- and every
    other non-zero code failed. A blocked command must not be recorded as a
    failure, because nothing about the claim was disproved, and it must not be
    recorded as a pass. ``1`` stays a failure, so nothing is softened.
    """
    if exit_code == EXIT_PASS:
        return "pass"
    if exit_code == EXIT_BLOCKED:
        return "blocked"
    return "fail"


def execute_gate_commands(
    root: Path,
    registry: Registry,
    plan: GatePlan,
    environment: dict[str, Any],
    processes: ProcessRegistry,
    cancel: threading.Event,
) -> tuple[list[dict[str, Any]], list[dict[str, str]], int, int, list[str], list[str]]:
    """Execute (or reuse) a plan's commands and return the honest command entries."""
    command_entries: list[dict[str, Any]] = []
    consumed: list[dict[str, str]] = []
    executed = 0
    reused = 0
    failures: list[str] = []
    blocked: list[str] = []
    for command_plan in plan.commands:
        command = command_plan.definition
        if command_plan.reusable is not None:
            entry = dict(command_plan.reusable)
            entry["executed"] = False
            entry["reused"] = True
            command_entries.append(entry)
            reused += 1
            continue
        if cancel.is_set():
            raise RunCancelled()
        # Composition, not a shared command cache, is the one dedup mechanism:
        # a leaf consumes a verified record through APPTHEORY_EVIDENCE_REUSE and
        # executes its real command whenever that record is not applicable.
        extra_env = command_environment(plan.gate, command)
        extra_env["APPTHEORY_EVIDENCE_PROFILE"] = plan.profile_id
        if plan.force:
            extra_env["EVIDENCE_FORCE_EXECUTE"] = "true"
        entry = execute_command(
            root=root,
            registry=registry,
            gate_id=plan.gate_id,
            command=command,
            environment=environment,
            processes=processes,
            cancel=cancel,
            extra_env=extra_env,
        )
        consumed.extend(entry.pop("_consumed", []))
        entry["inputsDigest"] = command_plan.inputs_digest
        outcome = command_outcome(entry.get("exitCode"))
        if outcome == "blocked":
            blocked.append(f"{command['id']} exit={entry.get('exitCode')}")
        elif outcome == "fail":
            failures.append(f"{command['id']} exit={entry.get('exitCode')}")
        command_entries.append(entry)
        executed += 1
    return command_entries, consumed, executed, reused, failures, blocked


def produced_record_problem(
    registry: Registry,
    plan: GatePlan,
    record: dict[str, Any],
    snapshot: Snapshot,
    consumed: list[dict[str, str]],
) -> str:
    """Return why a just-executed PASS record would not verify, or an empty string.

    A successful execution may only claim a record that the verifier accepts on
    this same input set and profile. Anything else is retained as a FAIL record
    instead of a green claim.
    """
    if consumed:
        return "the executed run consumed nested evidence and cannot claim a reusable PASS"
    if plan.gate.get("kind") == "source":
        unknown = unmatched_inputs(snapshot, registry)
        if unknown:
            return "unknown inputs require broad validation: " + ", ".join(unknown[:5])
    digests = {command.definition["id"]: command.inputs_digest for command in plan.commands}
    applicable, reason = record_applicable(
        record,
        plan.gate_id,
        plan.gate,
        plan.profile_id,
        plan.scope_digest,
        digests,
        profile_environment(registry, plan.profile_id),
        snapshot,
        registry,
    )
    return "" if applicable else reason


def finalize_gate_record(
    root: Path,
    registry: Registry,
    plan: GatePlan,
    snapshot: Snapshot,
    environment: dict[str, Any],
    commands: list[dict[str, Any]],
    consumed: list[dict[str, str]],
    verdict: str,
    reason: str,
    reviews: list[dict[str, str]],
    verify_when_pass: bool = False,
) -> GateRunResult:
    record = build_record(
        registry,
        plan.gate_id,
        plan.gate,
        plan,
        snapshot,
        environment,
        commands,
        verdict,
        reason,
        reviews,
        consumed,
    )
    if verdict == "PASS" and verify_when_pass:
        problem = produced_record_problem(registry, plan, record, snapshot, consumed)
        if problem:
            record["verdict"] = "FAIL"
            record["reason"] = f"produced record does not verify: {problem}"
    verdict = str(record["verdict"])
    reason = str(record.get("reason") or "")
    target = write_record(root, registry, record)
    print(
        f"validation-evidence: gate={plan.gate_id} profile={plan.profile_id} action=executed verdict={verdict} "
        f"commands={len(commands)} executed={sum(1 for item in commands if item.get('executed'))} "
        f"reused={sum(1 for item in commands if item.get('reused'))} "
        f"consumed={len(consumed)} scope={plan.scope_digest} record={target.relative_to(root)}"
        + (f" reason={reason}" if reason else ""),
        file=sys.stderr,
    )
    return GateRunResult(
        gate_id=plan.gate_id,
        status=verdict.lower(),
        record_path=target,
        commands_executed=sum(1 for item in commands if item.get("executed")),
        commands_reused=sum(1 for item in commands if item.get("reused")),
        verdict=verdict,
        reason=reason,
        profile_id=plan.profile_id,
    )


def run_gate_plan(
    root: Path,
    registry: Registry,
    plan: GatePlan,
    snapshot: Snapshot,
    environment: dict[str, Any],
    processes: ProcessRegistry,
    cancel: threading.Event,
    reviews: list[dict[str, str]],
) -> GateRunResult:
    commands, consumed, _executed, _reused, failures, blocked = execute_gate_commands(
        root=root,
        registry=registry,
        plan=plan,
        environment=environment,
        processes=processes,
        cancel=cancel,
    )
    # A failure outranks a block: one disproved claim is a failure even when
    # another command could not run. A pure block records BLOCKED, which is
    # never reusable proof.
    if failures:
        verdict = "FAIL"
        reason = "command failed: " + ", ".join(failures)
        if blocked:
            reason += "; command blocked: " + ", ".join(blocked)
    elif blocked:
        verdict = "BLOCKED"
        reason = "command blocked: " + ", ".join(blocked)
    else:
        verdict = "PASS"
        reason = ""
    return finalize_gate_record(
        root=root,
        registry=registry,
        plan=plan,
        snapshot=snapshot,
        environment=environment,
        commands=commands,
        consumed=consumed,
        verdict=verdict,
        reason=reason,
        reviews=reviews,
    )


class Scheduler:
    def __init__(
        self,
        root: Path,
        registry: Registry,
        snapshot: Snapshot,
        environment: dict[str, Any],
        reviews: list[dict[str, str]],
        max_workers: int,
        cancel: threading.Event,
        processes: ProcessRegistry,
    ) -> None:
        self.root = root
        self.registry = registry
        self.snapshot = snapshot
        self.environment = environment
        self.reviews = reviews
        self.max_workers = max_workers
        self.cancel = cancel
        self.processes = processes
        self.pool = ResourcePool(registry.runner["resources"])

    def run(self, plans: list[GatePlan]) -> list[GateRunResult]:
        pending = {plan.gate_id: plan for plan in plans}
        selected = set(pending)
        completed: dict[str, str] = {}
        results: list[GateRunResult] = []
        futures: dict[Any, tuple[str, list[str]]] = {}
        with ThreadPoolExecutor(max_workers=self.max_workers) as executor:
            while pending or futures:
                if self.cancel.is_set():
                    break
                # A gate whose prerequisite did not pass is blocked, never
                # executed through a fallback in the same failed collection. Its
                # dependents are blocked in turn; a later explicit run retries
                # only the failed or missing work.
                for gate_id in sorted(pending):
                    failed = [
                        dependency
                        for dependency in pending[gate_id].depends_on
                        if dependency in selected
                        and dependency in completed
                        and completed[dependency] != "pass"
                    ]
                    if not failed:
                        continue
                    reason = f"prerequisite {failed[0]} did not pass"
                    results.append(
                        GateRunResult(
                            gate_id=gate_id,
                            status="blocked",
                            record_path=None,
                            commands_executed=0,
                            commands_reused=0,
                            verdict="BLOCKED",
                            reason=reason,
                        )
                    )
                    completed[gate_id] = "blocked"
                    del pending[gate_id]
                    print(
                        f"validation-evidence: gate={gate_id} action=blocked reason={reason}",
                        file=sys.stderr,
                    )
                submitted = False
                for gate_id in sorted(pending):
                    if self.cancel.is_set():
                        break
                    plan = pending[gate_id]
                    if any(dependency in selected and dependency not in completed for dependency in plan.depends_on):
                        continue
                    acquired = self.pool.acquire(plan.resources)
                    if acquired is None:
                        continue
                    future = executor.submit(
                        run_gate_plan,
                        self.root,
                        self.registry,
                        plan,
                        self.snapshot,
                        self.environment,
                        self.processes,
                        self.cancel,
                        self.reviews,
                    )
                    futures[future] = (gate_id, acquired)
                    del pending[gate_id]
                    submitted = True
                    if len(futures) >= self.max_workers:
                        break
                if not futures:
                    if not submitted:
                        if not pending:
                            continue
                        raise EvidenceError(
                            "scheduler made no progress; check gate dependencies and resource capacities"
                        )
                    continue
                done, _ = wait(futures, return_when=FIRST_COMPLETED)
                for future in done:
                    gate_id, acquired = futures.pop(future)
                    self.pool.release(acquired)
                    try:
                        result = future.result()
                    except RunCancelled:
                        self.cancel.set()
                        continue
                    except Exception as exc:  # noqa: BLE001 - every failure is recorded and returns nonzero
                        failure = GateRunResult(
                            gate_id=gate_id,
                            status="failed",
                            record_path=None,
                            commands_executed=0,
                            commands_reused=0,
                            verdict="FAIL",
                            reason=f"collector exception: {exc}",
                        )
                        results.append(failure)
                        completed[gate_id] = "failed"
                        print(f"validation-evidence: gate={gate_id} action=failed reason={exc}", file=sys.stderr)
                        continue
                    results.append(result)
                    completed[gate_id] = result.status
        if self.cancel.is_set() and pending:
            for gate_id in sorted(pending):
                print(f"validation-evidence: gate={gate_id} action=cancelled", file=sys.stderr)
        return results


def select_gate_ids(registry: Registry, args: argparse.Namespace) -> list[str]:
    if args.all and args.gate:
        raise EvidenceError("collect accepts either --all or --gate, not both")
    if args.all:
        gate_ids = sorted(
            gate_id for gate_id, gate in registry.gates.items() if gate.get("kind") != "generated-delta"
        )
    else:
        gate_ids = list(args.gate or [])
        if not gate_ids:
            raise EvidenceError("collect requires --gate <id> or --all")
    for gate_id in gate_ids:
        if not GATE_ID_RE.fullmatch(gate_id) or gate_id not in registry.gates:
            raise EvidenceError(f"gate {gate_id!r} is not approved in the tracked registry")
        if registry.gates[gate_id].get("kind") == "generated-delta":
            raise EvidenceError(
                f"gate {gate_id!r} is a generated-delta smoke; it executes in CI and is not collected as reusable evidence"
            )
    return gate_ids


def plan_reason_text(plan: GatePlan) -> str:
    """Return the printed reason for a gate this run will not reuse.

    A reason that says the inputs moved is only useful if it also says what to do
    about it, so the actionable half is appended here rather than in every place
    that reports a stale input (THE-3790).
    """
    if plan.applicable:
        return ""
    reason = plan.reason or "no applicable record"
    if "inputs changed" in reason and "re-execute" not in reason:
        reason = f"{reason}, re-execute this gate"
    return f" reason={reason}"


def print_plan(plans: list[GatePlan], registry: Registry) -> None:
    for plan in sorted(plans, key=lambda item: item.gate_id):
        action = "verified" if plan.applicable else "would-run"
        print(
            f"validation-evidence: gate={plan.gate_id} profile={plan.profile_id} action={action} "
            f"scope={plan.scope_digest} files={plan.scope_count} "
            f"depends={','.join(plan.depends_on) or '-'} resources={','.join(sorted(plan.resources))}"
            + plan_reason_text(plan),
            file=sys.stderr,
        )


def resolve_collect_profiles(
    registry: Registry,
    gate_ids: list[str],
    requested: str | None,
) -> dict[str, str]:
    """Resolve the proof profile for each gate and fail closed on unsupported ones."""
    profile_ids: dict[str, str] = {}
    for gate_id in gate_ids:
        profile_ids[gate_id] = resolve_profile(registry, gate_id, requested)
    return profile_ids


def require_live_environment(
    registry: Registry,
    gate_ids: list[str],
    profile_ids: dict[str, str],
    environment: dict[str, Any],
) -> None:
    """Refuse to collect a profile the live host does not actually satisfy.

    This is what makes a receipt's environment truthful: a Node 24 host cannot
    record the Node 22 floor, and ambient Python 3.15 cannot record the tracked
    Python 3.14 profile.
    """
    mismatches: list[str] = []
    for gate_id in gate_ids:
        dimensions = environment_dimensions(registry.gates[gate_id], gate_id)
        declared = profile_environment(registry, profile_ids[gate_id])
        mismatch = environment_mismatch(environment, declared, dimensions)
        if mismatch:
            mismatches.append(f"{gate_id} (profile {profile_ids[gate_id]}): {mismatch}")
    if mismatches:
        raise EvidenceError(
            "live environment does not satisfy the requested proof profile: "
            + "; ".join(mismatches[:5])
            + " (select the governed toolchain for that profile before collecting)"
        )


def collect(args: argparse.Namespace) -> int:
    registry = load_registry(args.registry)
    root = repo_root(args.root)
    gate_ids = select_gate_ids(registry, args)
    if args.all and args.profile:
        gate_ids = [
            gate_id
            for gate_id in gate_ids
            if args.profile in gate_profile_ids(registry.gates[gate_id], gate_id)
        ]
        if not gate_ids:
            raise EvidenceError(f"proof profile {args.profile!r} is not supported by any collectable gate")
    profile_ids = resolve_collect_profiles(registry, gate_ids, args.profile)

    dirty = working_tree_dirt(root, registry)
    if dirty:
        preview = ", ".join(dirty[:10])
        raise EvidenceError(f"working tree must be clean before collecting evidence (dirty: {preview})")

    reviews = [{"ref": ref, "kind": "review-reference"} for ref in args.review_ref]
    environment = probe_environment()
    require_live_environment(registry, gate_ids, profile_ids, environment)
    before = load_snapshot(root, registry)
    plans = build_plans(root, registry, gate_ids, before, profile_ids, force=args.force)

    if args.dry_run:
        print_plan(plans, registry)
        verified = [plan.gate_id for plan in plans if plan.applicable]
        print(
            "validation-evidence: dry-run "
            f"gates={len(plans)} verified={len(verified)} would-execute={len(plans) - len(verified)}"
        )
        return EXIT_PASS

    cancel = threading.Event()
    processes = ProcessRegistry()
    received_signal: list[int] = []

    def handle_signal(signum: int, _frame: Any) -> None:
        received_signal.append(signum)
        cancel.set()
        processes.terminate_all()

    previous_int = signal.signal(signal.SIGINT, handle_signal)
    previous_term = signal.signal(signal.SIGTERM, handle_signal)
    summary = RunSummary()
    summary.verified = sorted(plan.gate_id for plan in plans if plan.applicable)
    to_run = [plan for plan in plans if not plan.applicable]
    try:
        for gate_id in summary.verified:
            record = load_prior_record(root, registry, gate_id, profile_ids[gate_id])
            scope = record.get("scope", {}).get("digest", "?") if record else "?"
            print(
                f"validation-evidence: gate={gate_id} profile={profile_ids[gate_id]} action=verified scope={scope} "
                "(no command executed in this run)"
            )
        if to_run:
            max_workers = args.jobs if args.jobs is not None else int(registry.runner["maxWorkers"])
            if max_workers < 1 or max_workers > 8:
                raise EvidenceError("--jobs must be between 1 and 8")
            scheduler = Scheduler(
                root=root,
                registry=registry,
                snapshot=before,
                environment=environment,
                reviews=reviews,
                max_workers=max_workers,
                cancel=cancel,
                processes=processes,
            )
            summary.executed = scheduler.run(to_run)
        if cancel.is_set():
            summary.cancelled = True
            processes.terminate_all()
        after = load_snapshot(root, registry)
        if after.global_identity() != before.global_identity():
            summary.input_changed = True
            for result in summary.executed:
                if result.record_path is None:
                    continue
                try:
                    record = json.loads(result.record_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                record["verdict"] = "FAIL"
                record["reason"] = "relevant inputs changed during the run; the record is not reusable"
                rewritten = write_record(root, registry, record)
            print(
                "validation-evidence: FAIL (relevant inputs changed during the run; "
                "completed records were marked FAIL and retained)",
                file=sys.stderr,
            )
    finally:
        signal.signal(signal.SIGINT, previous_int)
        signal.signal(signal.SIGTERM, previous_term)

    summary.failed = sorted(
        result.gate_id for result in summary.executed if result.status not in ("pass", "blocked")
    )
    summary.blocked = sorted(result.gate_id for result in summary.executed if result.status == "blocked")
    commands_executed = sum(result.commands_executed for result in summary.executed)
    commands_reused = sum(result.commands_reused for result in summary.executed)
    executed = len(summary.executed) - len(summary.blocked)
    print(
        "validation-evidence: summary "
        f"gates={len(plans)} verified={len(summary.verified)} executed={executed} "
        f"commands={commands_executed} reused={commands_reused} failed={len(summary.failed)} "
        f"blocked={len(summary.blocked)} "
        f"cancelled={'true' if summary.cancelled else 'false'} "
        f"inputChanged={'true' if summary.input_changed else 'false'}"
    )
    if summary.cancelled:
        code = EXIT_TERMINATED if 15 in received_signal else EXIT_INTERRUPTED
        print("validation-evidence: interrupted (completed records retained; rerun resumes)", file=sys.stderr)
        return code
    code = summary.exit_code()
    if code == EXIT_PASS:
        print(
            "validation-evidence: PASS "
            f"(source={before.source_digest}; release={before.release_digest}; "
            f"executed={executed} verified={len(summary.verified)})"
        )
    elif code == EXIT_BLOCKED:
        print(
            "validation-evidence: BLOCKED (blocked: "
            + ", ".join(summary.blocked)
            + "; a blocked gate records BLOCKED and is never reusable proof)",
            file=sys.stderr,
        )
    else:
        detail = ", ".join(summary.failed + summary.blocked) or "input change"
        print(
            "validation-evidence: FAIL (failed or blocked: "
            + detail
            + "; evidence records retained honestly)",
            file=sys.stderr,
        )
    return code


def validate_record_shape(
    registry: Registry,
    gate_id: str,
    gate: dict[str, Any],
    record: Any,
    profile_id: str,
    root: Path,
    log_notes: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if not isinstance(record, dict):
        raise EvidenceError("record must be a JSON object")
    extra = set(record) - RECORD_KEYS
    missing = {
        "schemaVersion",
        "gate",
        "kind",
        "profile",
        "verdict",
        "recordedAt",
        "scope",
        "source",
        "releaseOnly",
        "commands",
        # The coverage attribution is a required fact, not an optional one. A
        # composed record that omits it asserts a dependency it never names, and
        # an absent key is exactly how a re-recorded proof drops the leaf it
        # claims to have consumed (THE-3780 row 53).
        "consumed",
    } - set(record)
    if extra:
        raise EvidenceError(f"record has unknown keys: {', '.join(sorted(extra))}")
    if missing:
        raise EvidenceError(f"record is missing keys: {', '.join(sorted(missing))}")
    if record["schemaVersion"] != SCHEMA_VERSION:
        raise EvidenceError("record schemaVersion is not the supported version")
    if record["gate"] != gate_id:
        raise EvidenceError(f"record gate {record['gate']!r} does not match {gate_id!r}")
    if record["kind"] != gate["kind"]:
        raise EvidenceError("record kind does not match the tracked gate definition")
    if record["profile"] != profile_id:
        raise EvidenceError(
            f"record profile {record['profile']!r} does not match proof profile {profile_id!r}"
        )
    if record["profile"] not in gate_profile_ids(gate, gate_id):
        raise EvidenceError(f"record profile {record['profile']!r} is not supported by gate {gate_id!r}")
    if record["profile"] not in registry.profiles:
        raise EvidenceError(f"record profile {record['profile']!r} is not declared in the tracked registry")
    if record["verdict"] not in {"PASS", "FAIL", "BLOCKED"}:
        raise EvidenceError("record verdict must be PASS, FAIL or BLOCKED")
    if record["verdict"] != "PASS":
        # BLOCKED is recorded honestly and is never reusable proof: the work it
        # names did not run, so it cannot carry a claim either.
        raise EvidenceError(f"recorded verdict is {record['verdict']}: {record.get('reason') or 'no reason recorded'}")

    scope = record["scope"]
    if not isinstance(scope, dict):
        raise EvidenceError("record scope is malformed")
    if int(scope.get("version", -1)) != SCOPE_DIGEST_VERSION:
        raise EvidenceError(
            f"record scope version {scope.get('version')} is not supported "
            "(historical record; recollect to bind the current scope)"
        )
    if not DIGEST_RE.fullmatch(str(scope.get("digest", ""))):
        raise EvidenceError("record scope digest is malformed")

    source = record["source"]
    if not isinstance(source, dict) or not DIGEST_RE.fullmatch(str(source.get("digest", ""))):
        raise EvidenceError("record source digest is malformed")
    release = record["releaseOnly"]
    if not isinstance(release, dict):
        raise EvidenceError("record releaseOnly projection is malformed")
    for key in ("digest", "normalizedDigest"):
        if not DIGEST_RE.fullmatch(str(release.get(key, ""))):
            raise EvidenceError(f"record releaseOnly.{key} is malformed")

    expected_commands = gate_commands(gate)
    recorded_commands = record["commands"]
    if not isinstance(recorded_commands, list) or len(recorded_commands) != len(expected_commands):
        raise EvidenceError("recorded command set does not match the approved gate command set")
    for expected, recorded in zip(expected_commands, recorded_commands):
        if not isinstance(recorded, dict):
            raise EvidenceError("recorded command entry is malformed")
        extra_command = set(recorded) - COMMAND_KEYS
        if extra_command:
            raise EvidenceError(f"recorded command has unknown keys: {', '.join(sorted(extra_command))}")
        if recorded.get("id") != expected["id"] or recorded.get("argv") != expected["argv"]:
            raise EvidenceError(f"recorded command {recorded.get('id')!r} is not the approved command")
        if recorded.get("exitCode") != 0:
            raise EvidenceError(f"recorded command {expected['id']!r} exited non-zero")
        if not DIGEST_RE.fullmatch(str(recorded.get("logDigest", ""))):
            raise EvidenceError(f"recorded command {expected['id']!r} log digest is malformed")
        if not DIGEST_RE.fullmatch(str(recorded.get("inputsDigest", ""))):
            raise EvidenceError(f"recorded command {expected['id']!r} inputs digest is malformed")
        started = parse_timestamp(recorded.get("startedAt"), f"command {expected['id']} startedAt")
        finished = parse_timestamp(recorded.get("finishedAt"), f"command {expected['id']} finishedAt")
        if finished < started:
            raise EvidenceError(f"recorded command {expected['id']!r} finished before it started")
        # The log claim is part of the record's shape: an undeclared authority, an
        # unknown one, a "durable" log the commit does not carry, or content that
        # contradicts its own digest all fail closed here, so no consumer can be
        # handed a digest that looks checkable and is not (AT1391-R0-F3).
        note = verify_command_log(root, recorded, gate_id, registry.local_log_directory)
        if log_notes is not None:
            log_notes.append(note)

    recorded_at = parse_timestamp(record["recordedAt"], "recordedAt")
    now = utc_now()
    if recorded_at > now + timedelta(seconds=300):
        raise EvidenceError("recordedAt is in the future")
    for command in recorded_commands:
        if parse_timestamp(command["finishedAt"], "command finishedAt") > recorded_at + timedelta(seconds=300):
            raise EvidenceError("a command finished after the record timestamp")

    consumed = record.get("consumed", [])
    if not isinstance(consumed, list):
        raise EvidenceError("record consumed coverage must be a list")
    for item in consumed:
        if not isinstance(item, dict):
            raise EvidenceError("record consumed coverage entry is malformed")
        extra_item = set(item) - {"gate", "digest", "recordedAt"}
        if extra_item:
            raise EvidenceError(f"record consumed coverage has unknown keys: {', '.join(sorted(extra_item))}")
        if not GATE_ID_RE.fullmatch(str(item.get("gate", ""))):
            raise EvidenceError("record consumed coverage names an invalid gate")
        if not DIGEST_RE.fullmatch(str(item.get("digest", ""))):
            raise EvidenceError("record consumed coverage digest is malformed")

    if gate["kind"] == "dependency-scan":
        dependency = record.get("dependency")
        scan = record.get("scan")
        if not isinstance(dependency, dict) or not DIGEST_RE.fullmatch(str(dependency.get("digest", ""))):
            raise EvidenceError("dependency-scan record lacks a valid dependency digest")
        unknown_dependency = set(dependency) - DEPENDENCY_KEYS
        if unknown_dependency:
            raise EvidenceError(
                "dependency-scan record has unknown dependency keys: "
                + ", ".join(sorted(unknown_dependency))
            )
        # ``normalizedDigest`` is optional so that a record produced before it
        # existed verifies on the same rule it always did; a present one is a
        # claim, so it must be a well-formed digest.
        if "normalizedDigest" in dependency and not DIGEST_RE.fullmatch(
            str(dependency.get("normalizedDigest", ""))
        ):
            raise EvidenceError("dependency-scan record has a malformed normalized dependency digest")
        if not isinstance(scan, dict):
            raise EvidenceError("dependency-scan record lacks scan freshness")
        scanned_at = parse_timestamp(scan.get("scannedAt"), "scan.scannedAt")
        max_age = int(scan.get("maxAgeSeconds", -1))
        tracked_max_age = int(gate.get("maxAgeSeconds", -1))
        if tracked_max_age <= 0:
            raise EvidenceError("tracked dependency-scan gate lacks a positive maxAgeSeconds")
        if max_age != tracked_max_age:
            raise EvidenceError(
                f"record maxAgeSeconds {max_age} does not match the tracked policy {tracked_max_age}"
            )
        if scanned_at > now + timedelta(seconds=300):
            raise EvidenceError("scan.scannedAt is in the future")
        if now - scanned_at > timedelta(seconds=max_age):
            raise EvidenceError(f"dependency scan is stale ({scanned_at.isoformat()} older than {max_age}s)")

    return record


def verify(args: argparse.Namespace) -> int:
    registry = load_registry(args.registry)
    root = repo_root(args.root)
    gate_id = args.gate
    if not gate_id or gate_id not in registry.gates:
        raise EvidenceError(f"gate {gate_id!r} is not approved in the tracked registry")
    gate = registry.gates[gate_id]
    if gate.get("kind") == "generated-delta":
        raise EvidenceError(
            f"gate {gate_id!r} is a generated-delta smoke; it executes in CI and is not verified as reusable evidence"
        )
    profile_id = resolve_profile(registry, gate_id, args.profile)
    declared_environment = profile_environment(registry, profile_id)
    record_path = record_path_for(root, registry, gate_id, profile_id)
    if not record_path.is_file():
        raise EvidenceError(
            f"no evidence record at {record_path.relative_to(root)} for proof profile {profile_id!r}"
        )
    try:
        record = json.loads(record_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise EvidenceError(f"malformed evidence record: {exc}") from exc
    log_notes: list[dict[str, Any]] = []
    record = validate_record_shape(
        registry, gate_id, gate, record, profile_id, root, log_notes
    )
    # Printed on every verification, pass or fail path, so the reach of the log
    # claim is visible in CI instead of being inferred from a digest that looks
    # authoritative (AT1391-R0-F3).
    for note in log_notes:
        if note["recomputable"]:
            print(
                f"validation-evidence: log {note['logRef']} (gate {note['gate']}, "
                f"command {note['command']}) is consumer-recomputable: {note['checked']}",
                file=sys.stderr,
            )
        else:
            print(
                f"validation-evidence: log {note['logRef']} (gate {note['gate']}, "
                f"command {note['command']}) is {note['authority']}, not a checkable "
                f"claim: {note['checked']}",
                file=sys.stderr,
            )

    snapshot = load_snapshot(root, registry)
    dimensions = environment_dimensions(gate, gate_id)
    mismatch = environment_mismatch(record.get("environment"), declared_environment, dimensions)
    if mismatch:
        raise EvidenceError(f"environment-mismatch: {mismatch}")

    unknown = unmatched_inputs(snapshot, registry)
    if unknown and gate.get("kind") == "source":
        raise EvidenceError(
            "unknown-inputs: "
            + ", ".join(unknown[:10])
            + " (no declared gate scope; re-run the affected broad validation)"
        )

    scope, _ = scope_digest(snapshot, [str(item) for item in gate.get("paths", [])])
    recorded_scope = record["scope"]
    if recorded_scope["digest"] != scope:
        raise EvidenceError(
            "gate-scope-inputs-changed: recorded "
            f"{recorded_scope['digest']} candidate {scope} (the affected validation must run again)"
        )
    command_digests = {
        command["id"]: command_inputs_digest(command, gate, scope, declared_environment, dimensions)
        for command in gate_commands(gate)
    }
    for command in record["commands"]:
        expected = command_digests[command["id"]]
        if command.get("inputsDigest") != expected:
            raise EvidenceError(
                f"command-inputs-changed: {command['id']} recorded {command.get('inputsDigest')} candidate {expected}"
            )

    declared_dependencies = {str(item) for item in gate.get("dependsOn", [])}
    for item in record.get("consumed", []) or []:
        consumed_gate = str(item.get("gate", ""))
        if consumed_gate not in declared_dependencies:
            raise EvidenceError(f"consumed coverage names undeclared dependency {consumed_gate!r}")
        dependency_gate = registry.gates.get(consumed_gate)
        if dependency_gate is None:
            raise EvidenceError(f"consumed dependency {consumed_gate!r} is not an approved gate")
        # The consumed proof names its own profile: the record is the identity,
        # and this run's selection cannot rename or discard it.
        identity = consumed_dependency_identity(
            root, registry, consumed_gate, str(item.get("digest")), profile_id
        )
        if identity is None:
            raise EvidenceError(
                f"consumed dependency {consumed_gate!r} has no record carrying the attributed proof "
                f"for any proof profile it declares; the composed proof is not applicable"
            )
        dependency_profile, dependency_record, dependency_record_path = identity
        dependency_record = validate_record_shape(
            registry,
            consumed_gate,
            dependency_gate,
            json.loads(dependency_record_path.read_text(encoding="utf-8")),
            dependency_profile,
            root,
        )
        dependency_scope, _ = scope_digest(
            snapshot, [str(item) for item in dependency_gate.get("paths", [])]
        )
        if item.get("digest") != dependency_scope:
            raise EvidenceError(
                f"consumed dependency {consumed_gate!r} inputs changed; the composed proof is not applicable"
            )
        dependency_digests = {
            command["id"]: command_inputs_digest(
                command,
                dependency_gate,
                dependency_scope,
                profile_environment(registry, dependency_profile),
                environment_dimensions(dependency_gate, consumed_gate),
            )
            for command in gate_commands(dependency_gate)
        }
        dependency_ok, dependency_reason = record_applicable(
            dependency_record,
            consumed_gate,
            dependency_gate,
            dependency_profile,
            dependency_scope,
            dependency_digests,
            profile_environment(registry, dependency_profile),
            snapshot,
            registry,
        )
        if not dependency_ok:
            raise EvidenceError(
                f"consumed dependency {consumed_gate!r} is not reusable: {dependency_reason}"
            )

    mode = "evidence-verified"
    if gate["kind"] == "dependency-scan":
        binding = dependency_binding_state(record, gate, snapshot, scope, registry)
        if not binding.ok:
            if binding.inputs_changed:
                raise EvidenceError(
                    "dependency-inputs-changed: recorded "
                    f"{(record.get('dependency') or {}).get('digest')} "
                    f"candidate {snapshot.dependency_digest} ({binding.reason})"
                )
            raise EvidenceError(f"dependency-scan-not-reusable: {binding.reason}")
        mode = binding.mode
    else:
        source_changed = record["source"]["digest"] != snapshot.source_digest
        release = record["releaseOnly"]
        release_changed = release["digest"] != snapshot.release_digest
        if (
            release_changed
            and not source_changed
            and release.get("normalizedDigest") == snapshot.release_normalized_digest
        ):
            mode = "release-transformation-verified"
        elif source_changed:
            mode = "evidence-verified-declared-out-of-scope-inputs"

    reviews = record.get("reviews") or []
    review_refs = ", ".join(str(item.get("ref", "")) for item in reviews if isinstance(item, dict) and item.get("ref"))
    recorded_at = record["recordedAt"]
    print(
        "validation-evidence: "
        f"gate={gate_id} profile={profile_id} mode={mode} scope={scope} source={record['source']['digest']} "
        f"recorded={recorded_at} "
        f"environment=go{record['environment'].get('go', '?')}/node{record['environment'].get('node', '?')}/"
        f"python{record['environment'].get('python', '?')} "
        f"platform={(record['environment'].get('platform') or {}).get('os', '?')}/"
        f"{(record['environment'].get('platform') or {}).get('arch', '?')} "
        f"reviews={(review_refs or 'none')} (declared, unauthenticated)"
    )
    if args.json:
        print(
            json.dumps(
                {
                    "gate": gate_id,
                    "profile": profile_id,
                    "mode": mode,
                    "scopeDigest": scope,
                    "sourceDigest": record["source"]["digest"],
                    "recordedAt": recorded_at,
                    "reviews": reviews,
                },
                sort_keys=True,
            )
        )
    return EXIT_PASS


def run_gate(args: argparse.Namespace) -> int:
    """Execute one gate locally and persist what actually ran.

    This is the forced-execution entry point behind the generated release delta
    smoke, and the raw form of the command collection schedules. It must not
    merely print PASS: the whole policy depends on the execution writing a record
    the verifier accepts later. It therefore
    validates that the live host can truthfully produce the requested profile
    (or a tracked fallback), snapshots the inputs before and after, retains a
    FAIL record for failed or tainted work, and writes the completed record
    atomically with the same schema and builder the collector uses.
    """
    registry = load_registry(args.registry)
    root = repo_root(args.root)
    gate_id = args.gate
    if not gate_id or gate_id not in registry.gates:
        raise EvidenceError(f"gate {gate_id!r} is not approved in the tracked registry")
    gate = registry.gates[gate_id]
    requested_profile = resolve_profile(registry, gate_id, args.profile)
    forced = bool(getattr(args, "forced", False))
    if not forced:
        raise EvidenceError(
            "run executes the approved commands and records the result; pass --forced "
            "(the CI fallback path always does)"
        )
    generated_delta = gate.get("kind") == "generated-delta"
    environment = probe_environment()

    if generated_delta:
        # A generated-delta smoke is deliberately never reusable evidence: it
        # runs on the event that changed the generated artifact set and writes
        # no record, so it cannot be mistaken for proof of a later input set.
        profile_id = requested_profile
    else:
        dirty = working_tree_dirt(root, registry)
        if dirty:
            preview = ", ".join(dirty[:10])
            raise EvidenceError(
                f"working tree must be clean before executing gate evidence (dirty: {preview})"
            )
        profile_id = select_producing_profile(registry, gate_id, requested_profile, environment)
        if profile_id != requested_profile:
            print(
                f"validation-evidence: requested profile {requested_profile!r} cannot be produced on this host; "
                f"producing tracked fallback profile {profile_id!r} with its real environment",
                file=sys.stderr,
            )

    before = load_snapshot(root, registry)
    plan = build_plans(root, registry, [gate_id], before, {gate_id: profile_id}, force=True)[0]
    processes = ProcessRegistry()
    cancel = threading.Event()
    received_signal: list[int] = []

    def handle_signal(signum: int, _frame: Any) -> None:
        received_signal.append(signum)
        cancel.set()
        processes.terminate_all()

    previous_int = signal.signal(signal.SIGINT, handle_signal)
    previous_term = signal.signal(signal.SIGTERM, handle_signal)
    try:
        commands, consumed, executed, reused, failures, blocked = execute_gate_commands(
            root=root,
            registry=registry,
            plan=plan,
            environment=environment,
            processes=processes,
            cancel=cancel,
        )
    except RunCancelled:
        processes.terminate_all()
        print("validation-evidence: interrupted (no record written)", file=sys.stderr)
        return EXIT_TERMINATED if signal.SIGTERM in received_signal else EXIT_INTERRUPTED
    finally:
        signal.signal(signal.SIGINT, previous_int)
        signal.signal(signal.SIGTERM, previous_term)

    if generated_delta:
        if failures:
            print(
                "validation-evidence: FAIL (executed " + ", ".join(failures) + ")",
                file=sys.stderr,
            )
            return EXIT_FAIL
        if blocked:
            # A refused prerequisite is not a failed claim, but a generated-delta
            # smoke that never ran is not proof either.
            print(
                "validation-evidence: BLOCKED (executed "
                + ", ".join(blocked)
                + "; the smoke made no claim)",
                file=sys.stderr,
            )
            return EXIT_BLOCKED
        print(
            f"validation-evidence: PASS (executed {executed} approved command(s) for gate={gate_id} "
            f"profile={profile_id}; generated-delta smoke is never reusable evidence)"
        )
        return EXIT_PASS

    after = load_snapshot(root, registry)
    tainted = after.global_identity() != before.global_identity()
    if tainted:
        verdict = "FAIL"
        reason = "relevant inputs changed during the run; the record is not reusable"
    elif failures:
        verdict = "FAIL"
        reason = "command failed: " + ", ".join(failures)
        if blocked:
            reason += "; command blocked: " + ", ".join(blocked)
    elif blocked:
        verdict = "BLOCKED"
        reason = "command blocked: " + ", ".join(blocked)
    else:
        verdict = "PASS"
        reason = ""
    result = finalize_gate_record(
        root=root,
        registry=registry,
        plan=plan,
        snapshot=after,
        environment=environment,
        commands=commands,
        consumed=consumed,
        verdict=verdict,
        reason=reason,
        reviews=[],
        verify_when_pass=True,
    )
    record_ref = str(result.record_path.relative_to(root)) if result.record_path else "?"
    if result.verdict == "BLOCKED":
        print(
            f"validation-evidence: BLOCKED (gate={gate_id} profile={profile_id} record={record_ref} "
            f"{result.reason})",
            file=sys.stderr,
        )
        return EXIT_BLOCKED
    if result.verdict != "PASS":
        print(
            f"validation-evidence: FAIL (gate={gate_id} profile={profile_id} record={record_ref} "
            f"{result.reason})",
            file=sys.stderr,
        )
        return EXIT_FAIL
    print(
        f"validation-evidence: PASS (executed {executed} approved command(s) for gate={gate_id} "
        f"profile={profile_id} reused={reused}; wrote {record_ref})"
    )
    return EXIT_PASS


def probe(args: argparse.Namespace) -> int:
    print(json.dumps(probe_environment(), indent=2, sort_keys=True))
    return EXIT_PASS


def project(args: argparse.Namespace) -> int:
    registry = load_registry(args.registry)
    root = repo_root(args.root)
    snapshot = load_snapshot(root, registry)
    print(
        json.dumps(
            {
                "sourceDigest": snapshot.source_digest,
                "sourceFileCount": snapshot.source_count,
                "releaseDigest": snapshot.release_digest,
                "releaseNormalizedDigest": snapshot.release_normalized_digest,
                "releaseFileCount": snapshot.release_count,
                "releaseVersion": snapshot.release_version,
                "dependencyDigest": snapshot.dependency_digest,
                "dependencyFileCount": snapshot.dependency_count,
            },
            indent=2,
            sort_keys=True,
        )
    )
    return EXIT_PASS


def finalize(args: argparse.Namespace) -> int:
    registry = load_registry(args.registry)
    root = repo_root(args.root)
    gate_ids = sorted(registry.gates) if args.all else [args.gate]
    if not gate_ids or any(gate_id not in registry.gates for gate_id in gate_ids):
        raise EvidenceError("finalize requires approved gate ids")
    finalized = 0
    for gate_id in gate_ids:
        gate = registry.gates[gate_id]
        profile_id = resolve_profile(registry, gate_id, args.profile)
        record_path = record_path_for(root, registry, gate_id, profile_id)
        if not record_path.is_file():
            continue
        record = validate_record_shape(
            registry,
            gate_id,
            gate,
            json.loads(record_path.read_text(encoding="utf-8")),
            profile_id,
            root,
        )
        existing = {(item.get("ref"), item.get("kind")) for item in record.get("reviews", []) if isinstance(item, dict)}
        for ref in args.review_ref:
            if (ref, "review-reference") not in existing:
                record.setdefault("reviews", []).append({"ref": ref, "kind": "review-reference"})
        write_record(root, registry, record)
        finalized += 1
        print(
            f"validation-evidence: finalized {record_path.relative_to(root)} "
            f"profile={profile_id} reviews={len(record.get('reviews', []))}"
        )
    if finalized == 0:
        raise EvidenceError("finalize found no record for the requested gate and proof profile")
    return EXIT_PASS


def build_parser() -> argparse.ArgumentParser:
    default_registry = Path(__file__).resolve().with_name("validation-gates.json")
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--registry", type=Path, default=default_registry, help="tracked gate registry")
    subparsers = parser.add_subparsers(dest="command", required=True)

    collect_parser = subparsers.add_parser(
        "collect",
        help="schedule missing/affected approved gates and record evidence (incremental by default)",
    )
    collect_parser.add_argument("--root", type=Path)
    collect_parser.add_argument("--gate", action="append", default=[])
    collect_parser.add_argument("--all", action="store_true", help="enumerate required coverage; only affected work runs")
    collect_parser.add_argument("--profile", help="tracked proof profile to collect (default: the gate's first)")
    collect_parser.add_argument("--force", action="store_true", help="ignore applicable records and execute")
    collect_parser.add_argument("--dry-run", action="store_true", help="print the schedule without executing")
    collect_parser.add_argument("--jobs", type=int, help="bounded worker count (1-8)")
    collect_parser.add_argument("--review-ref", action="append", default=[])
    collect_parser.set_defaults(handler=collect)

    verify_parser = subparsers.add_parser("verify", help="verify evidence without executing the recorded commands")
    verify_parser.add_argument("--root", type=Path)
    verify_parser.add_argument("--gate", required=True)
    verify_parser.add_argument("--profile", help="tracked proof profile to verify (default: the gate's first)")
    verify_parser.add_argument("--json", action="store_true")
    verify_parser.set_defaults(handler=verify)

    project_parser = subparsers.add_parser("inputs-digest", help="print the current input projections")
    project_parser.add_argument("--root", type=Path)
    project_parser.set_defaults(handler=project)

    probe_parser = subparsers.add_parser("probe", help="print the probed live environment")
    probe_parser.set_defaults(handler=probe)

    run_parser = subparsers.add_parser(
        "run",
        help="execute the approved commands for one gate and record the producing environment",
    )
    run_parser.add_argument("--root", type=Path)
    run_parser.add_argument("--gate", required=True)
    run_parser.add_argument("--profile", help="tracked proof profile to record (requests a fallback when the host cannot produce it)")
    run_parser.add_argument("--forced", action="store_true", help="required: execute every command and refuse nested composition")
    run_parser.set_defaults(handler=run_gate)

    finalize_parser = subparsers.add_parser("finalize", help="add review references to an existing record")
    finalize_parser.add_argument("--root", type=Path)
    finalize_parser.add_argument("--gate")
    finalize_parser.add_argument("--profile", help="tracked proof profile whose record is finalized")
    finalize_parser.add_argument("--all", action="store_true")
    finalize_parser.add_argument("--review-ref", action="append", default=[])
    finalize_parser.set_defaults(handler=finalize)

    return parser


def main(argv: list[str]) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.handler(args)
    except EvidenceError as exc:
        print(f"validation-evidence: FAIL ({exc})", file=sys.stderr)
        return EXIT_FAIL
    except KeyboardInterrupt:
        return EXIT_INTERRUPTED


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
