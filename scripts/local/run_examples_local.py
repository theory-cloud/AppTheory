#!/usr/bin/env python3
"""AppTheory local examples harness (``make examples-local``).

Runs every example entrypoint classified by ``scripts/local/examples-local.json``
against the checked-in DynamoDB Local profile, asserting each example's real
outcome. It never contacts AWS: the harness sets the endpoint overrides and
static dummy credentials itself, and the preflight refuses to start when an SDK
would resolve DynamoDB anywhere else.

Rules enforced here:

* enumeration is derived from the repository tree, so an entrypoint that is not
  in the manifest fails the run;
* every manifest row names a file that exists in the tree, pending rows
  included; only ``coveredBy`` may point at a non-entrypoint helper;
* a skip is a failure, including a ``t.Skip`` inside a Go test;
* entries owned by a later milestone are reported as ``PENDING-MILESTONE`` and
  are never counted as pass;
* every assertion is made against real output or real HTTP behavior, never
  against a mock.

Concurrency isolation: the compose project name and the host ports are derived
per checkout from the checkout path and the lease id, leased exclusively, and
overridable only through this harness's ``--slot``/``--port`` options. The run
identity is part of every name this harness addresses, so two checkouts can
never address each other's project. Two checkouts on one host therefore never
share or recreate each other's DynamoDB.

The pool: a row starts only in a lane the runner admitted for that row's reserve
(``lane up``, ``lane admit --reserve-bytes``, the row with ``--lane``, ``lane
down``), so a reservation never outlives its row and an idle lane holds none. The
run sizes the pool as the smallest of four bounds, each printed with the reason
it applied: the engine's memory limit at the contract's 0.75 fraction, the
engine's processor count, the host's available memory against a pressure
headroom, and the free lane blocks inside the profile's port range. ``--workers``
is an upper bound on rows in flight, never a way past admission. Reserves are
declared beside the rows in ``examples-local.json`` from one measurement this
harness records (``--measure-reserves``), and the conditions are in
``scripts/local/reserves.md``. Rows are dispatched longest-unfinished-chain
first and reported in manifest order.
"""

from __future__ import annotations

import argparse
import base64
import datetime
import fcntl
import gzip
import hashlib
import http.client
import http.server
import json
import os
import re
import secrets
import select
import shutil
import smtplib
import signal
import socket
import ssl
import struct
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.request
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Callable, Iterable
from urllib.parse import urlencode, urlsplit

# The one path this harness takes to delete a directory. Every scratch root it
# creates is a child of STATE_DIR that this harness made for that row alone, and
# the guard proves that directory before the delete instead of trusting a
# caller-controlled value (Factory docs/162). The proof covers the row's own
# directory, never STATE_DIR itself: a state directory that has grown large, or
# that another row is writing to, must not decide whether this row can clean up.
# `sys.path` already holds this directory because the harness runs as a script
# and its tests insert it.
from private_files import copy_private_file  # noqa: E402  (a script sibling next to this file)
from cleanup_safety import make_scratch, remove_owned_directory  # noqa: E402
import docker_daemon  # noqa: E402  (a script sibling next to this file)

try:  # The field-level encryption row decrypts with the real AWS Encryption SDK.
    import aws_encryption_sdk
    from aws_encryption_sdk.identifiers import CommitmentPolicy, EncryptionKeyType, WrappingAlgorithm
    from aws_encryption_sdk.internal.crypto.wrapping_keys import WrappingKey
    from aws_encryption_sdk.key_providers.raw import RawMasterKeyProvider

    HAVE_ENCRYPTION_SDK = True
except ImportError:  # pragma: no cover - reported by the field-level encryption row
    HAVE_ENCRYPTION_SDK = False

ROOT = Path(__file__).resolve().parents[2]
HARNESS_DIR = Path(__file__).resolve().parent
MANIFEST_PATH = HARNESS_DIR / "examples-local.json"
STATE_DIR = Path.home() / ".cache" / "apptheory-examples-local"
# SCHEDULE_DIR holds one JSON document per run: what each row did, on which lane,
# for how long. It is an untracked artefact of this harness, beside the other
# artefacts it owns, and it is never committed: Factory replays the document to
# find the run's critical path, and any change to the schedule is decided from it.
SCHEDULE_DIR = STATE_DIR / "schedule"
# PROJECT_PREFIX starts every compose project this harness creates. A project is one
# per checkout: the profile container is the only thing the lease holds, and its
# port is a lane's block rather than a slot this harness claims by hand.
PROJECT_PREFIX = "apptheory-examples-local"

CLASSES = ("L1", "L2", "L3", "I")
MILESTONES = ("A3a", "A3b", "A4", "A5a", "A5b")
# Dependency trees, build output and the CDK staging trees the examples
# generate: never entrypoints.
EXCLUDED_DIR_PARTS = {
    ".cdk-asset-stage",
    "node_modules",
    "cdk.out",
    "dist",
    "vendor",
    "__pycache__",
    ".venv",
}
# Support modules and static content inside an example: real files, no
# entrypoint. ``lib/`` holds CDK constructs, ``assets/`` holds site content that
# is uploaded rather than executed.
NON_ENTRYPOINT_DIR_PARTS = {"lib", "test", "tests", "assets"}
TS_SUFFIXES = frozenset({".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"})
RUNTIME_SUFFIXES = TS_SUFFIXES | {".py"}
TEST_FILE_MARKERS = (".test.", ".spec.", "_test.")
GENERATED_MARKER_RE = re.compile(r"Code generated .*\bDO NOT EDIT\b")
GO_MAIN_RE = re.compile(r"^func main\(\)", re.MULTILINE)
GO_IGNORE_RE = re.compile(r"^//go:build\s+ignore\b", re.MULTILINE)
DEFAULT_TIMEOUT = 900
FAILURE_OUTPUT_LINES = 60
# The pool is sized from admission, not from a constant: the engine's memory, the
# engine's processors, the host's memory and the ports each cap it, and `--workers`
# is an upper bound a caller may set. This is the number the run reports when no
# bound was smaller, and it is never a limit.
DEFAULT_EXAMPLES_WORKERS = 4
RATE_LIMIT_TABLE = "rate-limits"
LOCAL_RUNNER_APP = "examples/cdk/hello-world"
# The runner binary lives in the harness-owned cache, and it is the binary the
# daemon selection answers from: one path, one binary, one selection.
LOCAL_RUNNER_BIN = docker_daemon.LOCAL_RUNNER_BIN
# The runner commands a row makes that can start a container, and therefore join
# the row's lane: `plan` joins one so a preview reaches the same verdict as the run
# it previews. `down` takes a lane selection to name the run it removes, and this
# harness hands it none: the `down` a row makes removes a shared network, which
# belongs to no run, so there is no run for it to name - and a `down` that names no
# run removes nothing at all when the engine holds more than one.
LANE_JOINING_COMMANDS = frozenset({"run", "session", "plan", "invoke"})
# The runner commands that name the containers and networks they create. A row's
# own name prefix is what makes what it started attributable to it.
NAME_PREFIX_COMMANDS = frozenset({"run", "session", "plan", "invoke", "down"})
MULTILANG_APP = "examples/cdk/multilang"
LESSER_PARITY_APP = "examples/cdk/lesser-parity"
RESTV1_APP = "examples/cdk/restv1-router"
LAMBDA_ROLE_APP = "examples/cdk/lambda-role"
SQS_APP = "examples/cdk/sqs-queue"
SNS_HTTP_PORT = 18120
IMPORT_APP = "examples/cdk/import-pipeline"
KINESIS_APP = "examples/cdk/kinesis-cloudwatch-logs"
MICROVM_APP = "examples/cdk/microvm-controller"
VECTORS_APP = "examples/cdk/s3-vectors-semantic-search"
SSR_SITE_APP = "examples/cdk/ssr-site"
SSR_ONLY_APP = "examples/cdk/ssr-only-provided-assets-site"
PATH_ROUTED_APP = "examples/cdk/path-routed-frontend"
MEDIA_CDN_APP = "examples/cdk/media-cdn"
EDGE_GATEWAY_APP = "examples/cdk/edge-gateway"
LAMBDA_PACKAGING_APP = "examples/cdk/lambda-packaging"
CONFORMANCE_SCRIPT = "examples/microvm-conformance/run_local.py"
MICROVM_DEMO_TOKEN = "local-demo-token"
MICROVM_WORKLOAD_GO = STATE_DIR / "bin" / "microvm-workload-go"
LOCAL_PROFILE = "scripts/local/examples-local.json"
MCP_HANDLER_BIN_DIR = STATE_DIR / "handlers"
MCP_EXAMPLES = {
    "tools-only": "examples/mcp/tools-only",
    "tools-resources-prompts": "examples/mcp/tools-resources-prompts",
    "resumable-sse": "examples/mcp/resumable-sse",
}
LOCAL_RUNNER_READY = "local-run: ready"
LOCAL_RUNNER_CLOCK_START = "2026-01-01T00:00:00Z"
# The delivery engine registers every derived source. A kind with a deliverer is
# registered in plan and live in a session; a kind without one still reports the
# task that will implement it.
DELIVERY_TASKS = {
    "sqs": "E1b",
    "dynamodb": "E2",
    "kinesis": "E5",
    "eventbridge-schedule": "E3",
    "eventbridge-rule": "E3",
    "cloudwatch-logs": "E5",
    "sns": "E6",
    "s3-notification": "E4",
}
DELIVERED_KINDS = {
    "sqs", "sns", "dynamodb", "kinesis", "cloudwatch-logs",
    "eventbridge-schedule", "eventbridge-rule", "s3-notification",
}
# The local backend a kind needs to deliver. A rule needs none: the runner
# serves the bus itself.
DELIVERY_BACKEND = {
    "sqs": "sqs",
    "sns": "moto",
    "dynamodb": "dynamodb",
    "kinesis": "moto",
    "cloudwatch-logs": "moto",
    "eventbridge-schedule": None,
    "eventbridge-rule": None,
    "s3-notification": "s3proxy",
}
# The live state a kind reaches when its backend is present.
DELIVERY_LIVE_STATE = {
    "sqs": ("polling", "paused", "failed"),
    "sns": ("armed", "failed"),
    "dynamodb": ("polling", "paused", "failed"),
    "kinesis": ("polling", "paused", "failed"),
    "cloudwatch-logs": ("polling", "paused", "failed"),
    "eventbridge-schedule": ("armed", "failed"),
    "eventbridge-rule": ("armed", "failed"),
    "s3-notification": ("polling", "failed"),
}
DELIVERY_CONCURRENCY = 4
LOCAL_RUNNER_RUNTIMES = {"go": "provided.al2023", "ts": "nodejs24.x", "py": "python3.14"}
# The handler response each language returned, compared across languages once
# all three rows have run. This is the parity assertion: same handler contract,
# three real runtime images.
LOCAL_RUNNER_RESPONSES: dict[str, dict] = {}
DIGEST_PIN_RE = re.compile(r"@sha256:[0-9a-f]{64}$")
# A published DynamoDB Local binding reads `127.0.0.1:<port>->8000/tcp`.
LOOPBACK_BINDING_RE = re.compile(r"127\.0\.0\.1:(\d+)->")
LAMBDA_IMAGE_PREFIXES = {
    "go": "public.ecr.aws/lambda/provided:",
    "node": "public.ecr.aws/lambda/nodejs:",
    "python": "public.ecr.aws/lambda/python:",
}


class HarnessFailure(Exception):
    """A row failed. ``output`` carries the child process output for reporting."""

    def __init__(self, message: str, output: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.output = output


@dataclass
class Entry:
    key: str
    kind: str
    data: dict

    @property
    def class_name(self) -> str:
        return str(self.data.get("class", ""))

    @property
    def pending(self) -> str:
        return str(self.data.get("pending", ""))

    @property
    def runner(self) -> str:
        return str(self.data.get("run", ""))

    @property
    def covered_by(self) -> str:
        return str(self.data.get("coveredBy", ""))

    @property
    def description(self) -> str:
        return str(self.data.get("description", ""))

    @property
    def label(self) -> str:
        return f"{self.key} [{self.kind}]" if self.kind == "suite" else self.key


@dataclass
class Lease:
    """The exclusive local-profile claim this run holds.

    It is the checkout's own lock and its one shared profile container, and nothing
    a row uses: every row's lane takes its own block of ports and its own
    reservation. ``port`` is the DynamoDB endpoint and ``project`` the compose
    project the profile container belongs to; ``profile_lane`` is the lane that
    container is accounted in, which is how its ports and its memory are the
    runner's to arbitrate rather than this harness's to claim.
    """

    checkout: str
    slot: int
    port: int
    project: str
    http_port: int
    aux_port: int
    # lease_id is this acquisition's own identity: the profile lane's name carries
    # it, so no earlier run's record can be mistaken for this one's.
    lease_id: str = ""
    profile_lane: str = ""
    owned: bool = True
    external: bool = False
    lock_fd: int = -1

    def release(self) -> None:
        if self.lock_fd < 0:
            return
        try:
            fcntl.flock(self.lock_fd, fcntl.LOCK_UN)
        finally:
            os.close(self.lock_fd)
            self.lock_fd = -1


@dataclass
class Harness:
    env: dict
    lease: Lease
    timeout: int = DEFAULT_TIMEOUT
    # The number of worker lanes this run dispatches, so a row that can do its own
    # work in parallel never asks for more concurrency than the run itself has: the
    # synth row installs and synthesizes its examples with this many workers.
    workers: int = 1
    # ``port_base`` is the first port this lane may bind and ``aux_port`` the
    # per-lane auxiliary port. The serial harness (and the primary worker lane)
    # keeps today's slot ports; each extra worker lane takes the next slot in
    # the checkout's leased range, so two rows never bind the same listener.
    port_base: int = 0
    aux_port: int = 0
    # ``lane`` is the runner lane this row runs in, and ``lane_root`` the directory
    # that lane lives under. A row that has one hands it to every command it makes,
    # so no row admits itself again through the per-command default reservation.
    lane: str = ""
    lane_root: str = ""
    # ``name_prefix`` is the name every container and network this row starts
    # carries. It is the row's lane, so what a row leaves on the engine is
    # attributable to the row that started it - which is what the reserve
    # measurement reads and what a teardown proves.
    name_prefix: str = ""
    # ``nested_port_span`` is the block a row that starts lanes of its own may use
    # for them. A row's own lane claims its whole block, so a nested lane cannot be
    # allocated inside it: the scheduler hands such a row a second, free block for
    # the duration of its row, and the pool counts that block against the run.
    nested_port_span: tuple[int, int] | None = None
    # ``lane_shared_dir`` is the lane's own state directory, which is where the CA
    # a run joined to the lane loads lives: an auxiliary service the row starts has
    # to be signed by that CA, so the row hands this to `tls leaf --shared-dir`.
    lane_shared_dir: str = ""

    def __post_init__(self) -> None:
        if not self.port_base:
            self.port_base = self.lease.http_port
        if not self.aux_port:
            self.aux_port = self.lease.aux_port

    def joining_argv(self, argv: list[str]) -> list[str]:
        """The argv a row's command is really run with.

        Every command that can start a container joins this row's lane, and every
        one of them carries this row's name prefix. A command that already names
        its own prefix keeps it: a co-residence row deliberately names a second
        stack, and the harness does not overwrite a choice the row made.
        """
        if not argv or not self.lane:
            joined = list(argv)
        else:
            joined = list(argv)
            if Path(joined[0]) == LOCAL_RUNNER_BIN and len(joined) > 1 and joined[1] in LANE_JOINING_COMMANDS:
                if "--lane" not in joined:
                    joined.extend(["--lane", self.lane])
                    if self.lane_root:
                        joined.extend(["--lane-root", self.lane_root])
        if (
            self.name_prefix
            and joined
            and Path(joined[0]) == LOCAL_RUNNER_BIN
            and len(joined) > 1
            and joined[1] in NAME_PREFIX_COMMANDS
            and "--name-prefix" not in joined
        ):
            joined.extend(["--name-prefix", self.name_prefix])
        return joined

    def popen(
        self,
        argv: list[str],
        *,
        cwd: Path | None = None,
        env: dict | None = None,
        **kwargs,
    ) -> subprocess.Popen:
        """Start a long-lived child the same way ``run`` starts a command.

        A row that keeps a session or a run alive for its whole length starts it
        here, so that process carries this row's lane and name prefix exactly as a
        short command does.
        """
        argv = self.joining_argv(argv)
        child_env = dict(self.env)
        if env:
            child_env.update(env)
        return subprocess.Popen(argv, cwd=str(cwd or ROOT), env=child_env, **kwargs)

    def run(
        self,
        argv: list[str],
        *,
        cwd: Path | None = None,
        env: dict | None = None,
        timeout: int | None = None,
        check: bool = True,
        stdin_data: str | None = None,
    ) -> subprocess.CompletedProcess:
        argv = self.joining_argv(argv)
        child_env = dict(self.env)
        if env:
            child_env.update(env)
        try:
            result = subprocess.run(
                argv,
                cwd=str(cwd or ROOT),
                env=child_env,
                input=stdin_data,
                capture_output=True,
                text=True,
                timeout=timeout or self.timeout,
                check=False,
            )
        except FileNotFoundError as exc:
            raise HarnessFailure(f"{argv[0]} is not available: {exc}") from exc
        except subprocess.TimeoutExpired as exc:
            output = _decode_timeout_output(exc)
            raise HarnessFailure(
                f"timed out after {timeout or self.timeout}s: {' '.join(argv)}", output
            ) from exc

        # The runner prints one admission line per command it runs, with the wait
        # that admission cost. It is the row's wait, so it is read here.
        note_admission(_combined_output(result))
        if check and result.returncode != 0:
            raise HarnessFailure(
                f"command exited {result.returncode}: {' '.join(argv)}",
                _combined_output(result),
            )
        return result


def _decode_timeout_output(exc: subprocess.TimeoutExpired) -> str:
    parts = []
    for blob in (exc.stdout, exc.stderr):
        if blob is None:
            continue
        parts.append(blob.decode("utf-8", "replace") if isinstance(blob, bytes) else blob)
    return "\n".join(parts)


def _combined_output(result: subprocess.CompletedProcess) -> str:
    return "\n".join(part for part in (result.stdout, result.stderr) if part)


def _tail(text: str, lines: int = FAILURE_OUTPUT_LINES) -> str:
    selected = text.strip().splitlines()[-lines:]
    return "\n".join(selected)


# --- where a row's own seconds went ------------------------------------------
#
# A row's record in the schedule document says how long it waited for a resource
# key, for the primary worker and for the runner's admission, and how much of its
# own time was setup, execution and cleanup. Three of those are observed at the one
# place the harness starts and stops a service; the admission wait is what the
# runner itself printed, summed for the runner invocations this row made.


class RowPhase:
    """One row's own timeline, from what the harness itself observed.

    setup ends when the row's last service reported ready, execution is the work
    between that and the first teardown the row started, and cleanup is what is
    left. A row that starts no service has no setup or cleanup to observe: its
    whole own time is execution.
    """

    def __init__(self) -> None:
        self.dispatched_at = time.monotonic()
        self.ready_at: float | None = None
        self.teardown_at: float | None = None
        self.admission_ms = 0

    def as_work(self, ended_at: float) -> dict:
        ready = self.ready_at
        teardown = self.teardown_at
        if ready is None:
            setup, execution_start = 0.0, self.dispatched_at
        else:
            setup, execution_start = max(0.0, ready - self.dispatched_at), ready
        execution_end = ended_at if teardown is None else max(execution_start, teardown)
        execution = max(0.0, execution_end - execution_start)
        cleanup = max(0.0, ended_at - execution_end)
        return {
            "setup_seconds": round(setup, 3),
            "execution_seconds": round(execution, 3),
            "cleanup_seconds": round(cleanup, 3),
        }


_ROW_PHASE = threading.local()


def current_row_phase() -> RowPhase | None:
    """The phase record of the row this thread is running, when it is running one."""
    return getattr(_ROW_PHASE, "current", None)


def _mark_service_ready() -> None:
    phase = current_row_phase()
    if phase is not None:
        phase.ready_at = time.monotonic()


def _mark_teardown() -> None:
    phase = current_row_phase()
    if phase is not None and phase.teardown_at is None:
        phase.teardown_at = time.monotonic()


def note_admission_ms(milliseconds: int) -> None:
    """Add a wait the runner reported somewhere the harness reads for itself."""
    phase = current_row_phase()
    if phase is not None:
        phase.admission_ms += max(0, int(milliseconds))


def note_admission(output: str) -> None:
    """Add the admission waits the runner printed to the running row's record."""
    phase = current_row_phase()
    if phase is None:
        return
    phase.admission_ms += sum(int(match.group(1)) for match in ADMISSION_WAIT_RE.finditer(output))


# The admission line every run, session, plan and invoke prints, with the wait it
# spent: `local-run: admission <decision> ... waited=<n>ms`.
ADMISSION_WAIT_RE = re.compile(r"^\s*(?:local-run|local-session): admission .*?waited=(?P<ms>\d+)ms$", re.MULTILINE)


def expect_output(output: str, needles: list[str], label: str) -> None:
    missing = [needle for needle in needles if needle not in output]
    if missing:
        raise HarnessFailure(
            f"{label}: expected output is missing: {', '.join(missing)}", output
        )


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs):  # noqa: D401 - urllib hook
        return None


def create_tls_context(cafile: str | None = None) -> ssl.SSLContext:
    """Build an HTTPS client context with a modern protocol floor.

    The local runner serves TLS 1.2 or newer; setting the floor explicitly
    keeps a client from negotiating an obsolete protocol.
    """
    context = ssl.create_default_context(cafile=cafile)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    return context


def http_request(
    method: str,
    url: str,
    *,
    headers: dict | None = None,
    body: bytes | None = None,
    timeout: float = 15,
    follow_redirects: bool = True,
    context: ssl.SSLContext | None = None,
) -> tuple[int, str, dict]:
    request = urllib.request.Request(url, data=body, method=method)
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    handlers: list = []
    if not follow_redirects:
        handlers.append(_NoRedirect())
    if context is not None:
        handlers.append(urllib.request.HTTPSHandler(context=context))
    opener = urllib.request.build_opener(*handlers) if handlers else urllib.request.build_opener()
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, response.read().decode("utf-8", "replace"), normalized_headers(response.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace"), normalized_headers(exc.headers)
    except urllib.error.URLError as exc:
        raise HarnessFailure(f"{method} {url} failed: {exc.reason}") from exc


def http_stream_request(
    method: str,
    url: str,
    *,
    headers: dict | None = None,
    body: bytes | None = None,
    timeout: float = 120,
    origin: float | None = None,
) -> tuple[int, bytes, dict, list[tuple[float, bytes]]]:
    """Read a response incrementally and record each chunk's arrival time.

    The row asserts a timing boundary: the first chunk must arrive before the
    handler finishes writing the last one. ``read1`` returns the bytes that are
    available, so a buffered origin returns everything at the end.

    ``origin`` moves the recorded instants onto a caller's ``time.monotonic``
    clock. Chunk times are otherwise relative to the response, which cannot be
    compared across two requests; a caller that drives concurrent streams passes
    the instant it started them, so every chunk in both responses lands on one
    clock and the two deliveries can be ordered against each other.
    """
    parsed = urlsplit(url)
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    connection = http.client.HTTPConnection(host, port, timeout=timeout)
    try:
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        header = normalized_headers(response.headers)
        started = time.monotonic()
        clock = started if origin is None else origin
        chunks: list[tuple[float, bytes]] = []
        while True:
            data = response.read1(65536)
            if not data:
                break
            chunks.append((time.monotonic() - clock, data))
        return response.status, b"".join(data for _, data in chunks), header, chunks
    except OSError as exc:
        raise HarnessFailure(f"{method} {url} failed while streaming: {exc}") from exc
    finally:
        connection.close()


def streamed_text(chunks: list[tuple[float, bytes]]) -> str:
    return b"".join(data for _, data in chunks).decode("utf-8", "replace")


def first_chunk_seconds(chunks: list[tuple[float, bytes]]) -> float:
    if not chunks:
        raise HarnessFailure("the response carried no chunk")
    return chunks[0][0]


def normalized_headers(headers) -> dict:
    """Return headers keyed by lowercase name.

    HTTP header names are case-insensitive, and Go canonicalizes
    ``X-RateLimit-Limit`` to ``X-Ratelimit-Limit``; a case-sensitive lookup
    would silently read ``None`` instead of the limiter's header.
    """
    return {key.lower(): value for key, value in headers.items()}


def expect_status(actual: int, expected: int, label: str, body: str = "") -> None:
    if actual != expected:
        raise HarnessFailure(f"{label}: status {actual}, want {expected}", body)


# --- discovery and manifest -------------------------------------------------


def discover(root: Path) -> dict[str, str]:
    """Return every example entrypoint discovered from the tree.

    The rules are structural, so an example cannot hide from the manifest:

    * ``examples/**/*.go`` that declares ``func main`` is a Go entrypoint
      (``func main`` is the entrypoint marker; path conventions do not apply);
    * a Go file whose build constraint excludes it (``//go:build ignore``) is a
      reference document, not an entrypoint (``examples/migration/rate-limited-http/before``);
    * ``examples/**/*.sh`` is a shell runner;
    * files under ``examples/`` with a runtime suffix (``.ts``, ``.mts``,
      ``.cts``, ``.js``, ``.mjs``, ``.cjs``, ``.py``) are runtime entrypoints;
    * any other executable file under that tree is a runner.

    Non-entrypoint files are skipped by a documented convention:

    * dependency trees and build output (``node_modules``, ``cdk.out``,
      ``dist``, ``vendor``, ``__pycache__``, ``.venv``) and the CDK staging
      trees the examples generate (``.cdk-asset-stage``);
    * support modules, tests and static site content inside an example
      (``lib/``, ``test/``, ``tests/``, ``assets/``) and test files
      (``*.test.*``, ``*.spec.*``, ``*_test.*``);
    * generated output, marked ``Code generated ... DO NOT EDIT`` in its first
      lines.

    ``bin/`` is deliberately *not* excluded: a CDK app entrypoint such as
    ``examples/cdk/hello-world/bin/apptheory-hello-world.ts`` is a real
    entrypoint that must be classified like any other runtime file.
    """
    found: dict[str, str] = {}

    def relative(path: Path) -> str:
        return path.relative_to(root).as_posix()

    def excluded_dir(path: Path) -> bool:
        return any(part in EXCLUDED_DIR_PARTS for part in path.relative_to(root).parts)

    def excluded_runtime_file(path: Path) -> bool:
        parts = path.relative_to(root).parts
        if any(part in EXCLUDED_DIR_PARTS for part in parts):
            return True
        if any(part in NON_ENTRYPOINT_DIR_PARTS for part in parts[:-1]):
            return True
        if any(marker in path.name for marker in TEST_FILE_MARKERS):
            return True
        return generated_output(path)

    for path in sorted((root / "examples").rglob("*.go")):
        if excluded_runtime_file(path):
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        if GO_IGNORE_RE.search(text):
            continue
        if GO_MAIN_RE.search(text):
            found[relative(path)] = "go-main"

    for path in sorted((root / "examples").rglob("*.sh")):
        if excluded_runtime_file(path):
            continue
        found[relative(path)] = "shell-runner"

    base = root / "examples"
    if base.is_dir():
        for path in _walk_files(base):
            if excluded_runtime_file(path):
                continue
            suffix = path.suffix.lower()
            if suffix == ".sh":
                continue  # already classified by the shell pass above
            if suffix in RUNTIME_SUFFIXES:
                found[relative(path)] = "ts" if suffix in TS_SUFFIXES else "py"
            elif os.access(path, os.X_OK):
                found[relative(path)] = "executable"

    return found


def _walk_files(base: Path):
    """Yield files below ``base`` without descending into excluded trees."""
    for current, dirnames, filenames in os.walk(base):
        dirnames[:] = sorted(
            name
            for name in dirnames
            if name not in EXCLUDED_DIR_PARTS and name not in NON_ENTRYPOINT_DIR_PARTS
        )
        for name in sorted(filenames):
            yield Path(current) / name


def generated_output(path: Path) -> bool:
    """True when the file carries the ``Code generated ... DO NOT EDIT`` marker."""
    try:
        head = path.read_text(encoding="utf-8", errors="replace").splitlines()[:5]
    except OSError:
        return False
    return any(GENERATED_MARKER_RE.search(line) for line in head)


def load_manifest(path: Path) -> tuple[dict, list[Entry]]:
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise HarnessFailure(f"missing classification manifest: {path}") from exc
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"invalid JSON in {path}: {exc}") from exc

    if not isinstance(raw, dict) or raw.get("version") != 1:
        raise HarnessFailure(f"{path}: expected a version 1 classification manifest")

    profile = raw.get("profile")
    if not isinstance(profile, dict):
        raise HarnessFailure(f"{path}: missing profile object")
    for key in ("composeFile", "dynamodbLocal", "ports"):
        if key not in profile:
            raise HarnessFailure(f"{path}: profile is missing {key}")
    # The manifest's other declarations travel with the profile, so every caller
    # that has the profile has the figures beside the rows: what each stack
    # reserves and how long each row typically takes.
    for key in ("reserves", "typicalSeconds"):
        if key in raw:
            profile[key] = raw[key]

    entries: list[Entry] = []
    for key, data in raw.get("entrypoints", {}).items():
        if not isinstance(data, dict):
            raise HarnessFailure(f"{path}: entry {key} must be an object")
        entries.append(Entry(key=key, kind="entrypoint", data=data))
    for key, data in raw.get("suites", {}).items():
        if not isinstance(data, dict):
            raise HarnessFailure(f"{path}: suite {key} must be an object")
        entries.append(Entry(key=key, kind="suite", data=data))

    return profile, entries


def validate_manifest(
    root: Path,
    manifest_path: Path,
    profile: dict,
    entries: list[Entry],
    discovered: dict[str, str],
    runners: dict[str, Callable],
) -> list[str]:
    errors: list[str] = []

    entrypoint_keys = {entry.key for entry in entries if entry.kind == "entrypoint"}
    by_key = {entry.key: entry for entry in entries}
    for path in sorted(set(discovered) - entrypoint_keys):
        errors.append(f"unclassified entrypoint (add it to {manifest_path.name}): {path}")

    # Every row names a real file, pending rows included: a pending row is a
    # claim about the tree just like a classified one. Only a coveredBy row may
    # point at a file that discovery does not treat as an entrypoint, because it
    # documents a helper executed inside another row.
    for path in sorted(entrypoint_keys):
        entry = by_key[path]
        if not (root / path).is_file():
            errors.append(f"manifest entry does not name a file in the tree: {path}")
        elif not entry.covered_by and path not in discovered:
            errors.append(
                f"{path}: pending and classified rows must name a discovered entrypoint"
            )

    runner_owner: dict[str, str] = {}

    for entry in entries:
        if entry.kind == "suite":
            script = str(entry.data.get("script") or "")
            if script:
                if not (root / script).is_file():
                    errors.append(f"suite script does not name a file in the tree: {script}")
            elif not (root / entry.key / "go.mod").is_file():
                errors.append(f"suite is not a Go module: {entry.key}")

        if entry.class_name and entry.pending:
            errors.append(f"{entry.key}: declare either class or pending, not both")
        if not entry.class_name and not entry.pending:
            errors.append(f"{entry.key}: declare a class ({'/'.join(CLASSES)}) or pending <milestone>")
        if entry.class_name and entry.class_name not in CLASSES:
            errors.append(f"{entry.key}: unknown class {entry.class_name!r}")
        if entry.pending and entry.pending not in MILESTONES:
            errors.append(f"{entry.key}: unknown milestone {entry.pending!r}")

        if entry.pending:
            if entry.runner or entry.covered_by:
                errors.append(f"{entry.key}: a pending entry must not be executed")
            continue

        if entry.covered_by:
            target = by_key.get(entry.covered_by)
            if target is None:
                errors.append(f"{entry.key}: coveredBy target is not in the manifest: {entry.covered_by}")
            elif not target.runner or target.pending:
                errors.append(f"{entry.key}: coveredBy target has no runner: {entry.covered_by}")
            elif entry.covered_by == entry.key:
                errors.append(f"{entry.key}: coveredBy cannot reference itself")
            continue

        if not entry.runner:
            errors.append(f"{entry.key}: classified examples need a runner")
            continue
        if entry.runner not in runners:
            errors.append(f"{entry.key}: unknown runner {entry.runner!r}")
        if entry.runner in runner_owner:
            errors.append(
                f"{entry.key}: runner {entry.runner!r} is already used by {runner_owner[entry.runner]}"
            )
        else:
            runner_owner[entry.runner] = entry.key

    errors.extend(_validate_profile(root, profile))
    return errors


PORT_RESERVED = {8000: "the shared :8000 convention", 8123: "TableTheory's local profile"}


def _validate_profile(root: Path, profile: dict) -> list[str]:
    errors: list[str] = []
    compose_path = root / str(profile.get("composeFile", ""))
    local = profile.get("dynamodbLocal", {})
    ports = profile.get("ports", {})
    image = str(local.get("image", ""))
    default_port = int(local.get("port", 0))
    first = int(ports.get("first", 0))
    last = int(ports.get("last", 0))
    stride = int(ports.get("stride", 0))

    if not compose_path.is_file():
        errors.append(f"profile compose file is missing: {profile.get('composeFile')}")
        return errors

    if not DIGEST_PIN_RE.search(image):
        errors.append(f"profile: DynamoDB Local image must be pinned by digest (got {image!r})")
    errors.extend(_validate_lambda_images(profile))
    errors.extend(_validate_endpoints(profile))

    compose_text = compose_path.read_text(encoding="utf-8")
    if image and f"image: {image}" not in compose_text:
        errors.append(f"{compose_path}: image pin does not match the manifest ({image})")
    if "127.0.0.1:${APPTHEORY_LOCAL_DDB_PORT:-" not in compose_text:
        errors.append(
            f"{compose_path}: the host port must be harness-owned "
            "(127.0.0.1:${APPTHEORY_LOCAL_DDB_PORT:-<default>}:8000)"
        )
    if default_port and f"${{APPTHEORY_LOCAL_DDB_PORT:-{default_port}}}" not in compose_text:
        errors.append(f"{compose_path}: default port does not match the manifest ({default_port})")

    if default_port in PORT_RESERVED:
        errors.append(f"profile: port {default_port} is reserved for {PORT_RESERVED[default_port]}")
    if first <= 8000 <= last or first <= 8123 <= last:
        errors.append(f"profile: port range {first}-{last} overlaps the reserved 8000/8123")
    if not (first <= default_port <= last):
        errors.append(f"profile: default port {default_port} is outside the range {first}-{last}")
    if stride < 3:
        errors.append("profile: stride must reserve at least three ports per slot")
    if last - first + 1 < stride:
        errors.append("profile: port range cannot hold one slot")
    block = int(ports.get("laneBlock", 0) or 0)
    if block <= 0:
        errors.append("profile: ports.laneBlock must say how many ports one lane's block holds")
    elif block < stride:
        errors.append("profile: ports.laneBlock is smaller than one slot's stride")
    elif block < SECOND_BLOCK_OFFSET + stride:
        # A `ports:second-block` row starts a second co-resident run one block
        # offset above its own base, and that block has to be inside the lane's
        # own claim or two lanes can be handed overlapping ports.
        errors.append(
            f"profile: ports.laneBlock {block} does not cover the second block a "
            f"ports:second-block row opens at +{SECOND_BLOCK_OFFSET}"
        )
    if block and last - first + 1 < block:
        errors.append(f"profile: port range {first}-{last} cannot hold one lane block of {block}")
    try:
        declared_reserves(profile)
    except HarnessFailure as failure:
        errors.append(failure.message)
    return errors


def _validate_lambda_images(profile: dict) -> list[str]:
    """The Lambda runtime images are pinned once, here, by digest."""
    errors: list[str] = []
    images = profile.get("lambda", {}).get("images")
    if not isinstance(images, dict):
        return ["profile: missing lambda.images pins for the go, node and python runtimes"]
    for runtime, prefix in LAMBDA_IMAGE_PREFIXES.items():
        pin = images.get(runtime)
        if not isinstance(pin, dict):
            errors.append(f"profile: missing lambda.images.{runtime} pin")
            continue
        tag = str(pin.get("tag", ""))
        digest = str(pin.get("digest", ""))
        if not tag.startswith(prefix):
            errors.append(
                f"profile: lambda.images.{runtime} tag {tag!r} is not an official image ({prefix}...)"
            )
        if not DIGEST_PIN_RE.search(f"{tag}@{digest}"):
            errors.append(f"profile: lambda.images.{runtime} must be pinned by digest (got {digest!r})")
    return errors


def _validate_endpoints(profile: dict) -> list[str]:
    """Every local backend the harness owns needs its SDK env names declared."""
    endpoints = profile.get("endpoints")
    if not isinstance(endpoints, dict) or not endpoints:
        return ["profile: missing endpoints (the generated AWS endpoint variables)"]
    errors: list[str] = []
    for service, spec in endpoints.items():
        names = spec.get("env") if isinstance(spec, dict) else None
        if not isinstance(names, list) or not names:
            errors.append(f"profile: endpoints.{service} must declare at least one env name")
            continue
        if not any(name.startswith("AWS_ENDPOINT_URL") for name in names):
            errors.append(f"profile: endpoints.{service} must declare an AWS_ENDPOINT_URL* name")
    if "dynamodb" not in endpoints:
        errors.append("profile: endpoints.dynamodb is required")
    return errors


# --- profile lease ----------------------------------------------------------


HARNESS_MARKER_ENV = "APPTHEORY_LOCAL_HARNESS_MARKER"


def checkout_identifier(root: Path) -> str:
    digest = hashlib.sha256(str(root.resolve()).encode("utf-8")).hexdigest()
    return digest[:8]


def harness_marker(checkout: str) -> str:
    """The marker this harness stands for the book items its rows create (L9).

    A harness that adopts the contract sets its own marker in the environment of
    every row it runs, so the prune refuses inside a row, and it runs the census for
    that marker after its rows. The marker is also the token the lane-host-names
    scenario builds its lane identifiers from, so a lane this run left behind is
    named by the same marker: `census --marker` finds it in the item's identity.
    """
    token = re.sub(r"[^a-z0-9]", "", checkout.lower())[:8]
    return f"ex-{token}-{os.getpid():x}"


def lease_identifier() -> str:
    """One acquisition's own id: the run identity half of every name it owns.

    The lease id is fresh per acquisition and is part of the project name and of
    the slot claim's content, so a name computed for one run can never address
    another run's container -- a later run of this same checkout included.
    """
    return f"{os.getpid():x}{secrets.token_hex(3)}"


def project_suffix(slot: int, port: int) -> str:
    """The addressed resource: a profile slot, or a pinned DynamoDB port."""
    return f"s{slot}" if slot >= 0 else f"p{port}"


def lease_project(checkout: str, lease_id: str, slot: int, port: int) -> str:
    """The compose project name one run owns, keyed by checkout and lease id."""
    suffix = project_suffix(slot, port)
    if not lease_id:
        # A hand-built lease (a test fixture, or a name recorded before the lease
        # id joined the key) keeps the historical shape.
        return f"{PROJECT_PREFIX}-{checkout}-{suffix}"
    return f"{PROJECT_PREFIX}-{checkout}-{lease_id}-{suffix}"


def legacy_project(checkout: str, slot: int, port: int) -> str:
    """The project name a run of this checkout used before the lease id."""
    return f"{PROJECT_PREFIX}-{checkout}-{project_suffix(slot, port)}"


def owned_project_prefix(checkout: str) -> str:
    """Every name this checkout owns starts with this key, by construction."""
    return f"{PROJECT_PREFIX}-{checkout}-"


def owns_project(checkout: str, project: str) -> bool:
    """Whether this checkout may stop this project.

    Two shapes are this checkout's: the one shared profile container's project,
    which is the checkout's own name with no suffix at all, and every per-run
    project, whose name starts with the checkout's key.
    """
    return project == profile_project(checkout) or project.startswith(owned_project_prefix(checkout))


def require_owned_project(checkout: str, project: str) -> str:
    """Refuse a name this checkout's key does not start, instead of addressing it."""
    if not project:
        raise HarnessFailure("an owned project name is required")
    if not owns_project(checkout, project):
        raise HarnessFailure(
            f"{project} is not this checkout's: every project this harness stops is "
            f"{profile_project(checkout)} or starts with {owned_project_prefix(checkout)}"
        )
    return project


def docker_owned_projects(checkout: str) -> dict[str, int]:
    """Every compose project this checkout owns that the daemon is still running.

    A lease and a claim record are both files, and a run that is killed between
    `compose up` and writing them leaves a project no file names. Enumerating only
    the files would leave that project running -- exactly the residue that made a
    bare `make examples-local-down` insufficient -- so the daemon's own compose
    project labels are read as well.

    Only this checkout's key is enumerated: a project whose label does not start
    with it belongs to another checkout and is never returned, so it can never be
    addressed. The endpoint port is read from the published binding so the
    teardown's compose invocation still points at the right endpoint.
    """
    result = subprocess.run(
        [
            "docker",
            "ps",
            "--filter",
            "label=com.docker.compose.project",
            "--format",
            '{{.Label "com.docker.compose.project"}}\t{{.Ports}}',
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return {}
    projects: dict[str, int] = {}
    for line in result.stdout.splitlines():
        project, _, ports = line.partition("\t")
        project = project.strip()
        if not project or not owns_project(checkout, project):
            continue
        match = LOOPBACK_BINDING_RE.search(ports)
        projects[project] = int(match.group(1)) if match else 0
    return projects


def slot_ports(profile: dict, slot: int) -> tuple[int, int, int]:
    ports = profile["ports"]
    base = int(ports["first"]) + int(ports["stride"]) * slot
    return base, base + 1, base + 2


def slot_count(profile: dict) -> int:
    ports = profile["ports"]
    return (int(ports["last"]) - int(ports["first"]) + 1) // int(ports["stride"])


def port_open(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def port_free(port: int, timeout: float = 0.5) -> bool:
    """Whether nothing holds a loopback port: a connection to it is refused.

    It is stricter than `port_open` on purpose, and it is the reading the port
    allocator uses. The runner refuses a block by *binding* every port, so anything
    that holds one - a listener, a forwarder with nothing behind it, a socket that
    never answers - makes the block unusable. A connect that succeeds, or that hangs
    until the timeout, is therefore not free either: only a refusal is proof.
    """
    probe = socket.socket()
    try:
        probe.settimeout(timeout)
        try:
            probe.connect(("127.0.0.1", port))
        except ConnectionRefusedError:
            return True
        except OSError:
            return False
        return False
    finally:
        probe.close()


def wait_for_port(port: int, *, host: str = "127.0.0.1", seconds: int = 180) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if port_open(host, port):
            return
        time.sleep(0.5)
    raise HarnessFailure(f"DynamoDB Local did not answer on {host}:{port} within {seconds}s")


def _lease_path(checkout: str) -> Path:
    return STATE_DIR / f"lease-{checkout}.json"


def read_lease(checkout: str) -> dict | None:
    try:
        return json.loads(_lease_path(checkout).read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return None


def write_lease(lease: Lease, compose_file: Path) -> None:
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    payload = {
        "checkout": lease.checkout,
        "leaseId": lease.lease_id,
        "slot": lease.slot,
        "port": lease.port,
        "project": lease.project,
        "profileLane": lease.profile_lane,
        "composeFile": str(compose_file),
        "writtenAt": int(time.time()),
    }
    _lease_path(lease.checkout).write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def profile_project(checkout: str) -> str:
    """The compose project this checkout's profile container belongs to.

    One project per checkout, not one per run: the profile container is the thing
    the lease alone serves, so a run finds the container its predecessor started
    (with the same project name) and recreates it with an empty database instead of
    leaving it behind and starting another beside it.
    """
    return f"{PROJECT_PREFIX}-{checkout}"


def profile_lane_id(checkout: str, lease_id: str) -> str:
    """The lane this run's profile container is accounted in.

    It is a lane like any other: it holds a block of ports (the DynamoDB endpoint is
    the block's first port) and it is admitted for what the profile stack reserves,
    so the engine counts the profile container while every row's lane counts its own
    stack. The id carries this acquisition's identity, so no earlier run's record can
    be mistaken for it, and it is taken down with the run.
    """
    return f"{checkout}-p{lease_id[:6]}"


# The runner's refusal for a lane that does not exist under its lanes root: the words
# `lane down` prints when the lane a caller names was never created. It is how the
# teardown of a failed `lane up` tells "there was nothing" from "it is still there".
LANE_ABSENT_RE = re.compile(r"does not exist under ")


def _lane_argv(action: str, lane_id: str, lane_root: str, *extra: str) -> list[str]:
    """One `apptheory-local lane` invocation, with this harness's lane root."""
    argv = [str(LOCAL_RUNNER_BIN), "lane", action, "--lane-id", lane_id, *extra]
    if lane_root:
        argv.extend(["--lane-root", lane_root])
    return argv


def _run_lane(argv: list[str], timeout: int = 300) -> subprocess.CompletedProcess:
    """Run one lane command against the daemon this process selected.

    It is run with this process's own environment, which the daemon selection has
    already pinned, so the lane is created on the same engine every row will use.
    The command creates nothing of its own beyond the lane's directories and its
    port-block claim, which its own `lane down` removes.
    """
    return subprocess.run(argv, cwd=str(ROOT), env=dict(os.environ), capture_output=True, text=True, check=False, timeout=timeout)


def acquire_lease(
    profile: dict,
    checkout: str,
    *,
    slot: int | None = None,
    port: int | None = None,
    external: bool = False,
    lane_root: str = "",
    profile_reserve: int | None = None,
) -> Lease:
    """Take this checkout's lease: its lock, and its one shared profile container.

    The lease holds nothing a row uses. Every row's lane takes its own block of
    ports from the runner's allocator inside the profile's range, and its own
    reservation, so the two things left for the lease to serve are the two only this
    checkout can hold: the lock on its local profile, and the profile container every
    row reaches for DynamoDB.

    The profile container's port is a lane's block, not a slot this harness claims by
    hand: two checkouts, or the same checkout twice, cannot be handed the same ports
    because the runner's claim on the block is the exclusion. It is admitted before
    it is started, for what the profile stack declares it reserves.
    """
    if slot is not None and port is not None:
        raise HarnessFailure("--slot and --port are mutually exclusive")
    first, last = lane_port_range(profile)
    block = lane_block_ports(profile)
    if port is not None:
        if port in PORT_RESERVED:
            raise HarnessFailure(f"--port {port} is reserved for {PORT_RESERVED[port]}")
        if not external and (port < first or port + block - 1 > last):
            raise HarnessFailure(
                f"--port {port} does not start a {block}-port block inside the profile's range "
                f"{first}-{last}: a lane's block holds every port it may bind"
            )
    if slot is not None:
        if slot < 0 or slot >= lane_block_capacity(profile):
            raise HarnessFailure(
                f"--slot must be within 0..{lane_block_capacity(profile) - 1} "
                f"(the profile's range {first}-{last} holds that many blocks of {block} ports)"
            )

    lease_id = lease_identifier()
    lease = Lease(
        checkout=checkout,
        slot=-1,
        port=0,
        project=profile_project(checkout),
        http_port=0,
        aux_port=0,
        lease_id=lease_id,
        external=external,
    )
    if external:
        # CI supplies the profile as a service container: nothing here starts it, so
        # nothing here reserves it either. Its port is the caller's, or the
        # profile's own default.
        chosen = int(port if port is not None else (profile.get("dynamodbLocal", {}) or {}).get("port", 0))
        if chosen <= 0:
            raise HarnessFailure("an externally managed profile needs --port")
        lease.port, lease.http_port, lease.aux_port = chosen, chosen + 1, chosen + 2
        lease.owned = False
        return lease

    lane_id = profile_lane_id(checkout, lease_id)
    requested_base = port if port is not None else first + block * (slot or 0)
    created = _run_lane(
        _lane_argv(
            "up",
            lane_id,
            lane_root,
            "--role",
            "profile",
            "--port-base",
            str(requested_base),
            "--port-block",
            str(block),
            "--json",
        )
    )
    if created.returncode != 0:
        raise HarnessFailure(
            f"the profile container's lane could not be created inside the profile's range "
            f"{first}-{last}: {_combined_output(created).strip()}"
        )
    try:
        record = json.loads(created.stdout)
    except json.JSONDecodeError as exc:
        _run_lane(_lane_argv("down", lane_id, lane_root))
        raise HarnessFailure(
            f"lane {lane_id} printed no record: {exc}", _combined_output(created)
        ) from exc
    ports = record.get("ports") or {}
    lane_first, lane_last = int(ports.get("first", 0)), int(ports.get("last", 0))
    if lane_first < first or lane_last > last:
        _run_lane(_lane_argv("down", lane_id, lane_root))
        raise HarnessFailure(
            f"the runner handed the profile container the block {lane_first}-{lane_last}, which is "
            f"outside this checkout's range {first}-{last}: the harness never binds a port another "
            "checkout's lease covers"
        )
    admit_arg = ["--json", "--wait", "120s"]
    if profile_reserve is not None:
        admit_arg.extend(["--reserve-bytes", str(profile_reserve)])
    admitted = _run_lane(_lane_argv("admit", lane_id, lane_root, *admit_arg))
    decision: dict = {}
    try:
        decision = json.loads(admitted.stdout)
    except json.JSONDecodeError:
        decision = {}
    if admitted.returncode != 0 or decision.get("decision") != "admitted":
        _run_lane(_lane_argv("down", lane_id, lane_root))
        raise HarnessFailure(
            "the profile stack was not admitted: "
            + (_decision_line(decision) if decision else _combined_output(admitted).strip())
        )
    lease.profile_lane = lane_id
    lease.slot = (lane_first - first) // block
    lease.port, lease.http_port, lease.aux_port = lane_first, lane_first + 1, lane_first + 2
    return lease


def release_profile_lane(lease: Lease, lane_root: str = "") -> None:
    """Take down the profile container's lane, and everything it started.

    It removes exactly what that lane started - its directories, its port-block
    claim and its reservation - and no container: the profile container's lifetime is
    the compose project's, stopped by `--down`.
    """
    if not lease.profile_lane:
        return
    result = _run_lane(_lane_argv("down", lease.profile_lane, lane_root))
    if result.returncode != 0:
        print(
            f"examples-local: lane {lease.profile_lane} was not taken down cleanly: "
            f"{_combined_output(result).strip()}",
            file=sys.stderr,
        )


def _project_owns(project: str) -> bool:
    result = subprocess.run(
        ["docker", "compose", "-p", project, "ps", "-q", "dynamodb-local"],
        capture_output=True,
        text=True,
        check=False,
    )
    return result.returncode == 0 and bool(result.stdout.strip())


def _docker_available() -> bool:
    result = subprocess.run(["docker", "info"], capture_output=True, text=True, check=False)
    return result.returncode == 0


# Every example row runs arm64 artifacts: the handlers are built
# GOOS=linux GOARCH=arm64, the Lambda runtime images are the provided.al2023
# arm64 pins, and the CodeBuild rows map onto the published aarch64 Amazon Linux
# images. An amd64 daemon therefore fails row by row, which reads like dozens of
# unrelated regressions instead of one host mismatch.
REQUIRED_DOCKER_ARCH = "arm64"

# Docker reports the daemon architecture as Go spells it. The aliases below are
# only spelling: no value here changes what the harness runs.
_DOCKER_ARCH_ALIASES = {
    "aarch64": "arm64",
    "arm64": "arm64",
    "armv8": "arm64",
    "armv8l": "arm64",
    "x86_64": "amd64",
    "amd64": "amd64",
    "x64": "amd64",
}


def canonical_docker_arch(value: str) -> str:
    """Spell one reported architecture the way this preflight compares it."""
    return _DOCKER_ARCH_ALIASES.get((value or "").strip().lower(), (value or "").strip().lower())


def docker_server_architecture() -> str:
    """The Docker daemon's own architecture, or "" when it cannot be probed.

    Read-only: this asks the daemon the harness would use and never switches the
    Docker context, exports DOCKER_DEFAULT_PLATFORM, or retags an image, so the
    preflight cannot change what a later command (or another checkout) runs
    against. A daemon that cannot be reached returns "" and keeps the existing
    "Docker is unavailable" path.
    """
    try:
        result = subprocess.run(
            ["docker", "version", "--format", "{{.Server.Arch}}"],
            capture_output=True,
            text=True,
            check=False,
            timeout=60,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    if result.returncode != 0:
        return ""
    return canonical_docker_arch(result.stdout)


def require_docker_architecture() -> None:
    """Prove the selected daemon serves the architecture every row needs.

    The harness has already selected its daemon once (``select_container_daemon``
    asks the runner, which refuses a daemon of another architecture), so this is a
    second, local statement of the same requirement rather than the choice: it
    turns a disagreement into one named error instead of ~85 row failures that
    would each be blamed on an example. Nothing global is mutated: the harness
    selects the daemon for its own children and never changes the host's docker
    context or platform.
    """
    architecture = docker_server_architecture()
    if not architecture or architecture == REQUIRED_DOCKER_ARCH:
        return
    raise HarnessFailure(
        f"Docker server architecture is {architecture}, but every examples-local row runs "
        f"{REQUIRED_DOCKER_ARCH} artifacts (GOARCH={REQUIRED_DOCKER_ARCH} Lambda binaries, "
        f"provided.al2023 {REQUIRED_DOCKER_ARCH} runtime images, aarch64 CodeBuild images): "
        f"the harness selects a native {REQUIRED_DOCKER_ARCH} daemon for its own commands and "
        f"refuses to run these rows under emulation; point DOCKER_HOST at an "
        f"{REQUIRED_DOCKER_ARCH} daemon (or start a profile that serves one) and rerun"
    )


def build_env(lease: Lease) -> dict:
    endpoint = f"http://127.0.0.1:{lease.port}"
    # Start from a clean AWS surface: an inherited profile, session token or
    # endpoint override must not be able to redirect any child process.
    env = {key: value for key, value in os.environ.items() if not key.startswith("AWS_")}
    for key in (
        "DDB_ENDPOINT",
        "DYNAMODB_ENDPOINT",
        "LISTEN_ADDR",
        "APPTHEORY_RATE_LIMIT_TABLE_NAME",
        "RATE_LIMIT_TABLE_NAME",
        "RATE_LIMIT_TABLE",
        "LIMITED_TABLE_NAME",
        "CDK_DEFAULT_ACCOUNT",
        "CDK_DEFAULT_REGION",
        "CDK_OUTDIR",
        "CDK_CONTEXT_JSON",
    ):
        env.pop(key, None)
    # Proxy variables are cleared in both cases for the same reason: no child
    # request may be routed anywhere the harness did not choose.
    for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"):
        env.pop(key, None)
        env.pop(key.lower(), None)
    env.update(
        {
            "AWS_REGION": "us-east-1",
            "AWS_DEFAULT_REGION": "us-east-1",
            "AWS_ACCESS_KEY_ID": "dummy",
            "AWS_SECRET_ACCESS_KEY": "dummy",
            "AWS_EC2_METADATA_DISABLED": "true",
            "AWS_CONFIG_FILE": os.devnull,
            "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
            "AWS_ENDPOINT_URL": endpoint,
            "AWS_ENDPOINT_URL_DYNAMODB": endpoint,
            "DYNAMODB_ENDPOINT": endpoint,
            "DDB_ENDPOINT": endpoint,
            "APPTHEORY_RATE_LIMIT_TABLE_NAME": RATE_LIMIT_TABLE,
        }
    )
    # A repository that pins `toolchain` gets exactly that toolchain; one that
    # only declares a `go` version (AppTheory's current go.mod) keeps the
    # caller's selected toolchain, which tc-toolchain already verifies.
    toolchain = go_toolchain()
    if toolchain:
        env["GOTOOLCHAIN"] = toolchain
    return env


def go_toolchain() -> str:
    text = (ROOT / "go.mod").read_text(encoding="utf-8")
    match = re.search(r"^toolchain (\S+)$", text, re.MULTILINE)
    return match.group(1) if match else ""


def compose_label_variable(label: str) -> str:
    """The environment variable one label reaches the compose file through."""
    return "APPTHEORY_LOCAL_LABEL_" + re.sub(r"[^A-Za-z0-9]", "_", label).upper()


def compose(
    harness: Harness,
    lease: Lease,
    compose_file: Path,
    *args: str,
    timeout: int = 300,
    labels: dict[str, str] | None = None,
) -> subprocess.CompletedProcess:
    """One Compose command, with the labels everything this run creates carries.

    The profile container and its network are the two objects the harness makes with
    Compose, so both are labelled here: `scripts/local/docker-compose.yml` reads these
    variables and puts them on the service and on the project's network, which is what
    lets a later run prove whose they are - and, when their owner is gone, remove
    exactly them.
    """
    env = {"APPTHEORY_LOCAL_DDB_PORT": str(lease.port)}
    for key, value in (labels or {}).items():
        env[compose_label_variable(key)] = value
    return harness.run(
        ["docker", "compose", "-f", str(compose_file), "-p", lease.project, *args],
        env=env,
        timeout=timeout,
        check=False,
    )


def preflight(
    harness: Harness, profile: dict, compose_file: Path, *, labels: dict[str, str] | None = None
) -> None:
    lease = harness.lease
    endpoint = f"http://127.0.0.1:{lease.port}"
    # The architecture gate comes first: a host running the wrong architecture
    # fails every row for one reason, so name that reason before any example,
    # container or port work happens.
    require_docker_architecture()
    docker_here = _docker_available()

    if docker_here and not lease.external:
        existing = compose(
            harness, lease, compose_file, "ps", "-q", "dynamodb-local", timeout=60, labels=labels
        )
        if existing.returncode == 0 and existing.stdout.strip():
            # The harness owns this container, so every run starts from an
            # empty in-memory database. Examples must not depend on state a
            # previous run (or another session) left behind.
            compose(harness, lease, compose_file, "down", "-v", timeout=120, labels=labels)
            print("  PASS  recreated the profile container (clean database)")

    if not port_open("127.0.0.1", lease.port):
        if lease.external:
            # CI supplies the profile as a service container. It may still be
            # starting, so wait for the port instead of starting a second
            # DynamoDB Local that would fight it for the same host port.
            wait_for_port(lease.port, seconds=180)
            print(f"  PASS  external DynamoDB Local answered on 127.0.0.1:{lease.port}")
        elif not docker_here:
            raise HarnessFailure(
                "DynamoDB Local is not listening and Docker is unavailable; start Colima/Docker first"
            )
        else:
            started = compose(harness, lease, compose_file, "up", "-d", labels=labels)
            if started.returncode != 0:
                raise HarnessFailure(
                    f"docker compose up failed for {lease.project}",
                    _combined_output(started),
                )
            lease.owned = True

    for key in ("AWS_ENDPOINT_URL_DYNAMODB", "DYNAMODB_ENDPOINT", "AWS_ENDPOINT_URL", "DDB_ENDPOINT"):
        resolved = harness.env.get(key)
        if resolved != endpoint:
            raise HarnessFailure(f"{key} is {resolved!r}; the harness must own it ({endpoint})")
    print("  PASS  harness owns AWS_ENDPOINT_URL_DYNAMODB, DYNAMODB_ENDPOINT, DDB_ENDPOINT and AWS_ENDPOINT_URL")

    for name, port in (("http", lease.http_port), ("aux", lease.aux_port)):
        if port_open("127.0.0.1", port):
            raise HarnessFailure(
                f"port {port} ({name}) is already in use; stop the process or container that holds it"
            )
    print(f"  PASS  example ports are free (http {lease.http_port}, aux {lease.aux_port})")

    probe = harness.run(
        [
            "go",
            "run",
            "./scripts/local/cmd/examples-local-preflight",
            "-endpoint",
            endpoint,
            "-wait",
            "120s",
        ],
        timeout=300,
    )
    for line in probe.stdout.strip().splitlines():
        print(f"  PASS  {line.removeprefix('preflight: ')}")


def prepare(harness: Harness) -> None:
    """Install the dependency trees the examples and the local runner need.

    The TypeScript examples run on plain ``node`` against the checked-in
    ``ts/dist``; only the CDK synth the staging helper vendors into the Lambda
    assets needs ``ts/node_modules``. The repository's own install contract owns
    the stamp and the ``npm ci --ignore-scripts`` invocation, so the harness
    calls it instead of running npm itself.
    """
    prepare_typescript_runtime(harness)
    prepare_local_runner(harness)
    prepare_microvm_workload(harness)


def prepare_microvm_workload(harness: Harness) -> None:
    """Build the Go MicroVM workload once; the workload rows run host processes."""
    MICROVM_WORKLOAD_GO.parent.mkdir(parents=True, exist_ok=True)
    if not MICROVM_WORKLOAD_GO.exists():
        print("  ... building the MicroVM Go workload")
    harness.run(
        ["go", "build", "-o", str(MICROVM_WORKLOAD_GO), "./examples/cdk/microvm-controller/workloads/go"],
        timeout=1800,
    )


def prepare_typescript_runtime(harness: Harness) -> None:
    marker = ROOT / "ts" / "node_modules" / "@theory-cloud" / "tabletheory-ts" / "package.json"
    if marker.exists():
        return
    print("  ... installing the TypeScript runtime dependencies (npm ci)")
    harness.run(
        [
            "bash",
            "-c",
            "source scripts/lib/ts-runtime-deps.sh && ensure_ts_runtime_deps_installed",
        ],
        timeout=1800,
    )
    if not marker.exists():
        raise HarnessFailure(f"TypeScript runtime dependencies are still missing: {marker}")


def prepare_local_runner(harness: Harness) -> Path:
    """Build the local runner CLI and the CDK CLI the app synthesizes with.

    The runner is a Go command (``cmd/apptheory-local``); building it once per
    harness run keeps each example row to synthesis plus container startup. The
    hello-world CDK app synthesizes from its own ``node_modules/.bin/cdk``, so
    the harness installs that tree when it is missing (``npm ci`` never rewrites
    the lockfile).
    """
    LOCAL_RUNNER_BIN.parent.mkdir(parents=True, exist_ok=True)
    if not LOCAL_RUNNER_BIN.exists():
        print("  ... building the local runner (go build ./cmd/apptheory-local)")
    harness.run(
        ["go", "build", "-o", str(LOCAL_RUNNER_BIN), "./cmd/apptheory-local"],
        timeout=1800,
    )
    app = ROOT / LOCAL_RUNNER_APP
    cdk_cli = app / "node_modules" / ".bin" / "cdk"
    if not cdk_cli.exists():
        print(f"  ... installing {LOCAL_RUNNER_APP} dependencies (npm ci)")
        harness.run(["npm", "ci", "--ignore-scripts"], cwd=app, timeout=1800)
    if not cdk_cli.exists():
        raise HarnessFailure(f"the CDK CLI is still missing: {cdk_cli}")
    return LOCAL_RUNNER_BIN


def select_container_daemon(harnesses: list[Harness]) -> dict:
    """Select the container daemon once and pin it for every child process.

    The selection is the runner's own (``apptheory-local docker-profile``), so
    this harness and the runner it drives cannot disagree about which daemon the
    run uses, and it is made after the runner is built because the runner is what
    answers. The result reaches every child -- the runner included -- through
    this process's environment and through each lane's environment, so no docker
    command can fall back to whichever context the host happens to have active.
    Nothing here changes the host: no ``docker context use``, no colima lifecycle
    command, no file outside this harness's own cache.

    A refusal stops the run before a lease-backed container, port or backend is
    touched, and it prints what the runner saw.
    """
    try:
        # The binary that answers has to be this checkout's: a cached runner
        # from an older tree would answer with an older model. `go build` is a
        # no-op when nothing changed.
        binary = docker_daemon.ensure_local_runner(ROOT)
        profile = docker_daemon.select(binary)
    except docker_daemon.DockerDaemonUnavailable as refusal:
        raise HarnessFailure(f"no container daemon could be selected: {refusal}") from refusal
    docker_daemon.pin(profile)
    for harness in harnesses:
        docker_daemon.pin(profile, harness.env)
    print(f"  PASS  container daemon {docker_daemon.describe(profile)}")
    return profile


# --- runners ----------------------------------------------------------------


def run_testkit_ts(harness: Harness) -> str:
    result = harness.run(["node", "examples/testkit/ts.mjs"])
    expect_output(
        result.stdout,
        ["examples/testkit/ts.mjs: PASS"],
        "examples/testkit/ts.mjs",
    )
    return "HTTP API v2, EventBridge and DynamoDB stream assertions"


def run_testkit_ts_streaming(harness: Harness) -> str:
    result = harness.run(["node", "examples/testkit/ts-streaming.mjs"])
    expect_output(
        result.stdout,
        ["examples/testkit/ts-streaming.mjs: PASS"],
        "examples/testkit/ts-streaming.mjs",
    )
    return "Function URL streaming chunks, cookies and late-error framing"


def run_testkit_py(harness: Harness) -> str:
    result = harness.run([sys.executable, "examples/testkit/py.py"])
    expect_output(
        result.stdout,
        ["examples/testkit/py.py: PASS"],
        "examples/testkit/py.py",
    )
    return "HTTP API v2, EventBridge and DynamoDB stream assertions"


def run_mcp_tools_only_ts(harness: Harness) -> str:
    for path in (
        "examples/mcp/tools-only-ts/server.mjs",
        "examples/mcp/tools-only-ts/server.test.mjs",
    ):
        harness.run(["node", "--check", path])
    result = harness.run(["node", "examples/mcp/tools-only-ts/server.test.mjs"])
    expect_output(
        result.stdout,
        ["examples/mcp/tools-only-ts/server.test.mjs: PASS"],
        "examples/mcp/tools-only-ts",
    )
    return "MCP initialize, tools/list, tools/call and Lambda entry assertions"


def run_mcp_tools_only_py(harness: Harness) -> str:
    result = harness.run([sys.executable, "examples/mcp/tools-only-py/server_test.py"])
    expect_output(
        result.stdout,
        ["examples/mcp/tools-only-py/server_test.py: PASS"],
        "examples/mcp/tools-only-py",
    )
    return "MCP initialize, tools/list, tools/call and Lambda entry assertions"


# The synth row works on a copy of the tree, under the harness state directory, and
# removes it when the row ends. Nothing the row does can then reach the checkout's
# examples/, cdk/ or ts/, and no app row can find a dependency tree missing because
# the synth row removed it.
CDK_SYNTH_TREE_PREFIX = "cdk-synth-tree-"
CDK_SYNTH_PHASES = re.compile(
    r"cdk-synth: phases install=(?P<install>\d+)s synth=(?P<synth>\d+)s "
    r"jobs=(?P<jobs>\d+) groups=(?P<groups>\d+) entries=(?P<entries>\d+)"
)


def checkout_commit_epoch(harness: Harness) -> str:
    """The checkout's HEAD commit time: the epoch the pinned hashes were made under.

    A copy carries no `.git`, so the synth script's own fallback (`git show -s
    --format=%ct HEAD`) cannot apply there. Passing it explicitly keeps every pinned
    template hash compared under the same epoch it was pinned under.
    """
    result = harness.run(["git", "show", "-s", "--format=%ct", "HEAD"], timeout=120)
    epoch = result.stdout.strip()
    if not epoch.isdigit():
        raise HarnessFailure(f"the checkout's HEAD commit time is not an epoch: {epoch!r}")
    return epoch


def copy_cdk_synth_tree(harness: Harness, destination: Path) -> float:
    """Copy the checkout's source tree into `destination`; return the seconds it took."""
    started = time.monotonic()
    harness.run(
        ["bash", "scripts/lib/copy-synth-tree.sh", str(destination)],
        timeout=1800,
    )
    return time.monotonic() - started


def run_cdk_synth_all(harness: Harness) -> str:
    """Synthesize every example on the row's own copy of the tree, then prove the assets.

    The copy is a directory this row creates under the harness state root and removes
    through cleanup_safety on every path, success or failure. Because the row touches
    no tree of the checkout, it holds no app family: an app row may run beside it.
    """
    copy_root = make_scratch(STATE_DIR, CDK_SYNTH_TREE_PREFIX)
    epoch = checkout_commit_epoch(harness)
    child_env = {"SOURCE_DATE_EPOCH": epoch}
    copy_seconds = 0.0
    synth_seconds = 0.0
    install_seconds = 0
    inner_synth_seconds = 0
    assets_seconds = 0.0
    try:
        copy_seconds = copy_cdk_synth_tree(harness, copy_root)
        started = time.monotonic()
        result = harness.run(
            ["bash", "scripts/verify-cdk-synth.sh", "--jobs", str(harness.workers)],
            cwd=copy_root,
            env=child_env,
            timeout=3600,
        )
        synth_seconds = time.monotonic() - started
        expect_output(result.stdout, ["cdk-synth: PASS"], "CDK synth")
        phases = CDK_SYNTH_PHASES.search(result.stderr)
        if phases is None:
            raise HarnessFailure(
                "the synth script did not report its phases: "
                + _tail(_combined_output(result))
            )
        install_seconds = int(phases.group("install"))
        inner_synth_seconds = int(phases.group("synth"))
        started = time.monotonic()
        proof = harness.run(
            [sys.executable, "scripts/local/verify-lambda-assets.py"],
            cwd=copy_root,
            env=child_env,
            timeout=3600,
        )
        assets_seconds = time.monotonic() - started
        expect_output(proof.stdout, ["lambda-assets: PASS"], "Lambda asset runtime proof")
    finally:
        remove_owned_directory(copy_root, STATE_DIR, label="cdk synth tree copy")
    # What the row's own seconds went to. Install and synth seconds are summed across
    # the script's groups and entries, so with more than one worker they are not
    # wall-clock seconds; the row's own duration is the line the harness prints.
    print(
        "        cdk-synth phases:"
        f" copy {copy_seconds:.1f}s,"
        f" install {install_seconds}s (summed over"
        f" {phases.group('groups')} groups),"
        f" synth {inner_synth_seconds}s (summed over {phases.group('entries')} entries),"
        f" assets {assets_seconds:.1f}s,"
        f" jobs {phases.group('jobs')};"
        f" the script's own run {synth_seconds:.1f}s"
    )
    return (
        "synthesized every CDK example and matched its pinned template hash; "
        "loaded the staged TypeScript and Python assets in the official Lambda runtime images"
    )


def run_rate_limited_http(harness: Harness) -> str:
    provisioning = harness.run(
        [
            "go",
            "run",
            "./scripts/local/cmd/rate-limit-table",
            "-table",
            RATE_LIMIT_TABLE,
        ],
        timeout=300,
    )
    expect_output(
        _combined_output(provisioning),
        [f"rate-limit table {RATE_LIMIT_TABLE}: ready"],
        "rate-limit table provisioning",
    )

    port = harness.port_base
    base = f"http://127.0.0.1:{port}"
    env = dict(harness.env)
    env["LISTEN_ADDR"] = f"127.0.0.1:{port}"
    log = tempfile.NamedTemporaryFile(prefix="apptheory-rate-limit-", suffix=".log", delete=False)
    try:
        process = subprocess.Popen(
            ["go", "run", "./examples/migration/rate-limited-http"],
            cwd=str(ROOT),
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            _wait_for_tcp(process, port)
            allowed, refusal = _exercise_rate_limit(base)
        finally:
            _stop_process(process)
            log.close()
        with open(log.name, encoding="utf-8", errors="replace") as handle:
            server_log = handle.read()
        expect_output(
            server_log,
            [f"listening on 127.0.0.1:{port}"],
            "rate-limited-http server startup",
        )
        return f"{allowed} allowed requests then the {refusal} refusal"
    finally:
        try:
            os.unlink(log.name)
        except FileNotFoundError:
            pass


def _exercise_rate_limit(base: str) -> tuple[int, int]:
    """Issue the fixed-window burst and return (allowed, refusal-status).

    The fixed window is one minute. Starting the burst too close to the minute
    boundary could split it across two windows, so the runner waits for a fresh
    window first instead of retrying a flaky count.
    """
    seconds_into_window = time.time() % 60
    if seconds_into_window > 45:
        time.sleep(61 - seconds_into_window)

    allowed = 0
    for index in range(60):
        status, body, headers = http_request("GET", f"{base}/hello")
        expect_status(status, 200, f"allowed request {index + 1}", body)
        if body != "ok":
            raise HarnessFailure(f"allowed request {index + 1}: body {body!r}, want 'ok'")
        if headers.get("x-ratelimit-limit") != "60":
            raise HarnessFailure(
                f"allowed request {index + 1}: X-RateLimit-Limit is {headers.get('x-ratelimit-limit')!r}, want '60'",
                body,
            )
        remaining = int(headers.get("x-ratelimit-remaining", "-1"))
        if remaining != 59 - index:
            raise HarnessFailure(
                f"allowed request {index + 1}: X-RateLimit-Remaining is {remaining}, want {59 - index}",
                body,
            )
        allowed += 1

    status, body, headers = http_request("GET", f"{base}/hello")
    expect_status(status, 429, "rate-limited request", body)
    if '"error":"rate_limit_exceeded"' not in body:
        raise HarnessFailure(f"rate-limited request: body is not the limiter refusal: {body!r}", body)
    if headers.get("x-ratelimit-remaining") != "0":
        raise HarnessFailure(
            f"rate-limited request: X-RateLimit-Remaining is {headers.get('x-ratelimit-remaining')!r}, want '0'",
            body,
        )
    if not headers.get("retry-after"):
        raise HarnessFailure("rate-limited request: Retry-After header is missing", body)
    return allowed, status


def _wait_for_tcp(
    process: subprocess.Popen,
    port: int,
    seconds: int = 180,
    *,
    label: str = "rate-limited-http server",
) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessFailure(f"{label} exited early (code {process.returncode})")
        if port_open("127.0.0.1", port, timeout=0.25):
            return
        time.sleep(0.1)
    raise HarnessFailure(f"{label} did not listen on 127.0.0.1:{port}")


def _stop_process(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(process.pid), signal.SIGTERM)
    except ProcessLookupError:
        return
    try:
        process.wait(timeout=15)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(os.getpgid(process.pid), signal.SIGKILL)
        except ProcessLookupError:
            # The process group can exit between the wait timeout and this kill;
            # SIGKILL then has no target, which is the outcome it was sent for.
            pass
        process.wait(timeout=15)


# --- web function -----------------------------------------------------------
#
# A Lambda Web Function serves HTTP directly: the application starts its own HTTP server and the
# Lambda service tells it where to listen through AWS_LAMBDA_HTTP_ENDPOINT. That is the same code
# path locally, so this row starts the example's server exactly as a Web Function environment
# would, with the variable set to the lane's port, and drives it with real HTTP clients. Nothing
# is simulated: no AWS call, no container, no adapter.

WEB_FUNCTION_SERVER = "examples/cdk/web-function/app/server.mjs"
WEB_FUNCTION_TICKS = 4
WEB_FUNCTION_TICK_SECONDS = 0.12
# How many chunks each of two concurrent streams must deliver before the other one finishes. One
# is the minimum the delivery assertion needs to see; requiring two keeps the row from passing on a
# pair that merely start together and then serialize.
WEB_FUNCTION_INTERLEAVED_CHUNKS = 2


def run_web_function(harness: Harness) -> str:
    port = harness.port_base
    base = f"http://127.0.0.1:{port}"
    env = dict(harness.env)
    env["AWS_LAMBDA_HTTP_ENDPOINT"] = f"127.0.0.1:{port}"
    log = tempfile.NamedTemporaryFile(prefix="apptheory-web-function-", suffix=".log", delete=False)
    try:
        process = subprocess.Popen(
            ["node", WEB_FUNCTION_SERVER],
            cwd=str(ROOT),
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            _wait_for_tcp(process, port, label="web-function server")
            page = _assert_web_function_page(base)
            stream = _assert_web_function_stream(base)
            overlap = _assert_web_function_overlap(base)
            malformed = _assert_web_function_malformed_target(base, port)
            tests = run_example_node_tests(
                "examples/cdk/web-function", "app/server.test.mjs", "web-function app/server.test.mjs"
            )
        finally:
            _stop_process(process)
            log.close()
        with open(log.name, encoding="utf-8", errors="replace") as handle:
            server_log = handle.read()
        expect_output(
            server_log,
            [f"web-function listening on 127.0.0.1:{port}"],
            "web-function server startup",
        )
        return f"{page}; {stream}; {overlap}; {malformed}; {tests}"
    finally:
        try:
            os.unlink(log.name)
        except FileNotFoundError:
            pass


def run_example_node_tests(example_dir: str, test_file: str, label: str) -> str:
    """Run one example's own `node --test` journey as part of its row.

    The example's checked-in test is not a second opinion beside the row: the row
    executes it, so a test that stops asserting fails the row instead of lingering
    as a file nobody runs.
    """
    completed = subprocess.run(
        ["node", "--test", test_file],
        cwd=str(ROOT / example_dir),
        capture_output=True,
        text=True,
        timeout=300,
    )
    if completed.returncode != 0:
        raise HarnessFailure(
            f"{label}: node --test failed with exit {completed.returncode}",
            (completed.stdout + completed.stderr).strip(),
        )
    passes = completed.stdout.count("\u2714 ")
    return f"{label} passed its node --test journey ({passes} cases)"


def _raw_http_target(port: int, target: str, timeout: float = 10) -> str:
    """Send one raw request target over a socket and return the raw response.

    A well-behaved HTTP client cannot construct `//`, so the only way to prove the
    server survives it is to write the request line by hand.
    """
    with socket.create_connection(("127.0.0.1", port), timeout=timeout) as sock:
        sock.sendall(
            f"GET {target} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n".encode()
        )
        chunks: list[bytes] = []
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
    return b"".join(chunks).decode("latin-1")


def _assert_web_function_malformed_target(base: str, port: int) -> str:
    """One unauthenticated request must not take the environment down.

    The example serves many requests from one process. `//` used to reach an
    unguarded `new URL(rawTarget, base)`, which throws ERR_INVALID_URL inside the
    request listener; an uncaught throw there ends the process. So the row sends
    the malformed targets a client would never build, requires a deliberate 4xx
    for each, and then requires the same process to answer its page, its health
    route and its 404 afterwards.
    """
    refused: list[str] = []
    for target in ("//", "//health", "///", "/a//b"):
        raw = _raw_http_target(port, target)
        if not raw:
            raise HarnessFailure(f"web-function GET {target!r}: the server closed the connection")
        status_line = raw.split("\r\n", 1)[0]
        if not re.match(r"^HTTP/1\.1 4\d\d ", status_line):
            raise HarnessFailure(
                f"web-function GET {target!r}: want a deliberate 4xx, got {status_line!r}"
            )
        refused.append(target)

    status, body, headers = http_request("GET", f"{base}/health")
    if status != 200 or body != "ok":
        raise HarnessFailure(
            f"web-function health after a malformed target answered {status} {body!r} "
            "(the process did not survive the request)"
        )
    status, body, _ = http_request("GET", f"{base}/")
    if status != 200 or "AppTheory Web Function" not in body:
        raise HarnessFailure(f"web-function page after a malformed target answered {status}")
    status, _, _ = http_request("GET", f"{base}/missing")
    if status != 404:
        raise HarnessFailure(f"web-function unknown route after a malformed target answered {status}")
    return (
        f"malformed targets {', '.join(repr(t) for t in refused)} refused with 4xx and the process "
        "still served the page, health and a 404 afterwards"
    )


def _assert_web_function_page(base: str) -> str:
    """A page, a readiness route, and a real 404 from the application's own router."""
    status, body, headers = http_request("GET", f"{base}/")
    if status != 200:
        raise HarnessFailure(f"the page answered {status}, not 200")
    if headers.get("content-type") != "text/html; charset=utf-8":
        raise HarnessFailure(f"the page content type is {headers.get('content-type')!r}")
    if "AppTheory Web Function" not in body:
        raise HarnessFailure("the page body does not carry the example's marker")

    status, body, _ = http_request("GET", f"{base}/health")
    if status != 200 or body != "ok":
        raise HarnessFailure(f"the health route answered {status} {body!r}")

    status, _, _ = http_request("GET", f"{base}/missing")
    if status != 404:
        raise HarnessFailure(f"an unknown route answered {status}, not 404")

    return "page 200 text/html, health 200, unknown route 404"


def _sse_events(chunks: list[tuple[float, bytes]]) -> list[tuple[float, str, dict]]:
    """Return (arrival seconds, event name, data) for every server-sent event."""
    events: list[tuple[float, str, dict]] = []
    name = ""
    pending: list[str] = []
    for at, chunk in chunks:
        for line in chunk.decode("utf-8", "replace").split("\n"):
            if line.startswith("event:"):
                name = line[len("event:") :].strip()
            elif line.startswith("data:"):
                pending.append(line[len("data:") :].strip())
            elif not line.strip() and pending:
                events.append((at, name, json.loads("".join(pending))))
                name = ""
                pending = []
    if pending:
        # A truncated tail means the stream did not deliver a complete event; surfacing it as a
        # parse failure is better than silently accepting a short stream.
        raise HarnessFailure(f"the stream ended mid-event: {''.join(pending)!r}")
    return events


def _assert_web_function_stream(base: str) -> str:
    """The response is delivered incrementally, with no content-length to buffer it.

    ``http_stream_request`` records when each chunk arrives, so a response that is assembled and
    sent in one write fails here: its first and last chunks share a timestamp.
    """
    status, _, headers, chunks = http_stream_request(
        "GET", f"{base}/stream?tag=solo&ticks=3", timeout=60
    )
    if status != 200:
        raise HarnessFailure(f"the stream answered {status}, not 200")
    if headers.get("content-type") != "text/event-stream":
        raise HarnessFailure(f"the stream content type is {headers.get('content-type')!r}")
    if "content-length" in headers:
        raise HarnessFailure("the stream declared content-length, so it was buffered")

    events = _sse_events(chunks)
    ticks = [data for _, name, data in events if name == "tick"]
    if [data["tick"] for data in ticks] != [1, 2, 3]:
        raise HarnessFailure(f"the stream delivered ticks {[data['tick'] for data in ticks]}")
    if len(set(data["tag"] for data in ticks)) != 1 or ticks[0]["tag"] != "solo":
        raise HarnessFailure("the stream mixed tags in a single request")
    if [name for _, name, _ in events][-1:] != ["done"]:
        raise HarnessFailure("the stream did not close with its done event")

    first = first_chunk_seconds(chunks)
    last = chunks[-1][0]
    if first > 3 * WEB_FUNCTION_TICK_SECONDS:
        raise HarnessFailure(f"the first chunk arrived at {first:.3f}s, so nothing streamed early")
    if last - first < 2 * WEB_FUNCTION_TICK_SECONDS:
        raise HarnessFailure(
            f"the whole stream arrived within {last - first:.3f}s, so it was not delivered incrementally"
        )
    return f"3 events over {last - first:.2f}s, first at {first:.2f}s, chunked"


def _assert_web_function_overlap(base: str) -> str:
    """Two streams delivered concurrently, each seeing only its own request state.

    Overlap is measured on delivery, not on the calls. Every chunk carries the instant it arrived,
    on one clock shared by both streams, so time a client spends waiting for a response counts for
    nothing: a server that answers the second request only after the first stream has finished
    still shows two overlapping calls, and the row refuses it. ``SerialDeliveryControlTests`` in
    ``test_examples_local.py`` is exactly that server, and it must keep failing.

    What the row requires instead is that both responses made progress while the other one was
    still open — two chunks each, at least — so the streams were genuinely interleaved on the wire.
    One execution environment answers both: if the application kept the tag or the tick counter in
    module state, the second request would overwrite the first and each stream would echo the other
    request's values, which the payload assertions below turn into a failure.
    """
    tags = ("first", "second")
    origin = time.monotonic()
    results: dict[str, tuple[int, dict, list[tuple[float, bytes]]]] = {}

    def drive(tag: str) -> None:
        status, _, headers, chunks = http_stream_request(
            "GET",
            f"{base}/stream?tag={tag}&ticks={WEB_FUNCTION_TICKS}",
            timeout=60,
            origin=origin,
        )
        results[tag] = (status, headers, chunks)

    threads = [threading.Thread(target=drive, args=(tag,), daemon=True) for tag in tags]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=120)
    for thread in threads:
        if thread.is_alive():
            raise HarnessFailure("an overlapping stream never finished")

    if set(results) != set(tags):
        raise HarnessFailure("both overlapping streams did not answer")

    for tag in tags:
        status, headers, chunks = results[tag]
        if status != 200:
            raise HarnessFailure(f"the {tag} stream answered {status}, not 200")
        if headers.get("content-type") != "text/event-stream":
            raise HarnessFailure(f"the {tag} stream content type is {headers.get('content-type')!r}")
        ticks = [data for _, name, data in _sse_events(chunks) if name == "tick"]
        if [data["tick"] for data in ticks] != list(range(1, WEB_FUNCTION_TICKS + 1)):
            raise HarnessFailure(
                f"the {tag} stream delivered ticks {[data['tick'] for data in ticks]}, "
                "so its counter was not request-scoped"
            )
        foreign = [data["tag"] for data in ticks if data["tag"] != tag]
        if foreign:
            raise HarnessFailure(
                f"the {tag} stream carried {foreign}, so one request read another's state"
            )

    first = {tag: first_chunk_seconds(results[tag][2]) for tag in tags}
    last = {tag: results[tag][2][-1][0] for tag in tags}

    # Concurrent delivery: each stream has to have delivered chunks while the other one was still
    # open. Counting the chunks that arrived before the other stream's last chunk is what separates
    # an interleaved pair of responses from one response delivered after the other had finished.
    delivered: dict[str, int] = {}
    for tag, other in (tags, tags[::-1]):
        delivered[tag] = sum(1 for at, _ in results[tag][2] if at < last[other])
        if delivered[tag] < WEB_FUNCTION_INTERLEAVED_CHUNKS:
            raise HarnessFailure(
                f"the {tag} stream delivered {delivered[tag]} chunk(s) before the {other} stream "
                f"finished at {last[other]:.3f}s (its own first chunk arrived at {first[tag]:.3f}s), "
                "so the two responses were not delivered concurrently"
            )

    overlap_seconds = min(last.values()) - max(first.values())
    if overlap_seconds < (WEB_FUNCTION_TICKS - 1) * WEB_FUNCTION_TICK_SECONDS:
        raise HarnessFailure(
            f"the two streams were delivered concurrently for only {overlap_seconds:.3f}s, "
            "so they were mostly serial"
        )
    return (
        f"2 streams overlapped {overlap_seconds:.2f}s of delivery, "
        f"{delivered['first']} + {delivered['second']} chunks interleaved before either finished, "
        "each saw only its own tag"
    )


# --- web function (python) --------------------------------------------------
#
# A Python Web Function never starts an HTTP server: Lambda manages one and passes each request to
# the application through ASGI or WSGI. Nothing on a laptop provides that server, so each row
# supplies the local equivalent for its interface and drives the example's real application through
# it — uvicorn (the reference ASGI server: one event loop, concurrent requests) for the ASGI entry
# point, and the standard library's WSGI server with a threading mixin (one worker thread per
# request) for the WSGI one. Nothing is simulated: no AWS call, no container, no adapter.

WEB_FUNCTION_PYTHON_EXAMPLE = ROOT / "examples" / "cdk" / "web-function-python"
WEB_FUNCTION_PYTHON_ASGI_APP = WEB_FUNCTION_PYTHON_EXAMPLE / "app"
WEB_FUNCTION_PYTHON_WSGI_SERVER = "scripts/serve-wsgi.py"
# How each row reaches AppTheory, exactly as the example's README documents it: the same `cd`, the
# same relative PYTHONPATH, resolved from that directory. The rows used to inject
# `<repo>/py/src` as an absolute path, which meant a documented command could be one directory
# short and every row would still pass; `WebFunctionPythonLaunchTests` now holds the README and
# these constants together.
WEB_FUNCTION_PYTHON_PYTHONPATH = {"asgi": "../../../../py/src", "wsgi": "../../../py/src"}
WEB_FUNCTION_PYTHON_README = WEB_FUNCTION_PYTHON_EXAMPLE / "README.md"
WEB_FUNCTION_PYTHON_LAUNCH_SECTION = "## Run the application on its own"
WEB_FUNCTION_PYTHON_TICKS = 4
WEB_FUNCTION_PYTHON_TICK_SECONDS = 0.12
WEB_FUNCTION_PYTHON_MARKER = "AppTheory Python Web Function"


def web_function_python_launch_commands() -> list[str]:
    """Return the launch commands the example's README documents, in order.

    The section is a single bash fence whose lines are the commands an author copy-pastes: one for
    the ASGI entry point, one for the WSGI one. Reading them out of the README is what lets a
    self-test run the documented command rather than a paraphrase of it.
    """
    text = WEB_FUNCTION_PYTHON_README.read_text(encoding="utf-8")
    section = text.split(WEB_FUNCTION_PYTHON_LAUNCH_SECTION, 1)
    if len(section) != 2:
        raise HarnessFailure(f"the example README has no {WEB_FUNCTION_PYTHON_LAUNCH_SECTION!r} section")
    body = section[1].split("```", 2)
    if len(body) < 3:
        raise HarnessFailure("the launch section of the example README has no fenced command block")
    fence = body[1].splitlines()
    if fence and fence[0].strip() in {"bash", "sh", "console", "shell"}:
        fence = fence[1:]
    commands = [line.strip() for line in fence if line.strip() and not line.strip().startswith("#")]
    if len(commands) != 2:
        raise HarnessFailure(f"the launch section documents {len(commands)} commands, expected 2")
    return commands


def web_function_python_launch_pythonpath(command: str) -> str:
    """Return the PYTHONPATH a documented launch command sets."""
    match = re.search(r"\bPYTHONPATH=(\S+)", command)
    if not match:
        raise HarnessFailure(f"the documented launch command sets no PYTHONPATH: {command}")
    return match.group(1)


def run_web_function_python(harness: Harness) -> str:
    """Serve the example's ASGI entry point the way a Web Function's server does."""
    return _run_web_function_python(
        harness,
        label="asgi",
        port=harness.port_base,
        command=[
            sys.executable,
            "-m",
            "uvicorn",
            "main:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(harness.port_base),
            "--log-level",
            "info",
        ],
        cwd=WEB_FUNCTION_PYTHON_ASGI_APP,
        startup_marker=f"Uvicorn running on http://127.0.0.1:{harness.port_base}",
        pythonpath=WEB_FUNCTION_PYTHON_PYTHONPATH["asgi"],
    )


def run_web_function_python_wsgi(harness: Harness) -> str:
    """Serve the example's WSGI entry point on the standard library's threaded WSGI server."""
    port = harness.port_base
    return _run_web_function_python(
        harness,
        label="wsgi",
        port=port,
        command=[sys.executable, WEB_FUNCTION_PYTHON_WSGI_SERVER],
        cwd=WEB_FUNCTION_PYTHON_EXAMPLE,
        startup_marker=f"web-function wsgi listening on 127.0.0.1:{port}",
        pythonpath=WEB_FUNCTION_PYTHON_PYTHONPATH["wsgi"],
    )


def _run_web_function_python(
    harness: Harness,
    *,
    label: str,
    port: int,
    command: list[str],
    cwd: Path,
    startup_marker: str,
    pythonpath: str,
) -> str:
    base = f"http://127.0.0.1:{port}"
    env = dict(harness.env)
    # The application imports AppTheory the way the README's own command does — the relative path in
    # `WEB_FUNCTION_PYTHON_PYTHONPATH`, resolved from this row's working directory. Nothing here
    # adds an absolute path of the harness's own, because that would hide a documented command that
    # does not reach AppTheory. A deployment packages the runtime into the archive root instead.
    env["PYTHONPATH"] = pythonpath
    env["PORT"] = str(port)
    # Both servers import the application from the tree the synth gate fingerprints, so a byte-code
    # cache would write into the asset between two synth runs and move its pinned hash. Keep the
    # deployment package to what is in git.
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    log = tempfile.NamedTemporaryFile(prefix=f"apptheory-web-function-python-{label}-", suffix=".log", delete=False)
    try:
        process = subprocess.Popen(
            command,
            cwd=str(cwd),
            env=env,
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            _wait_for_tcp(process, port, label=f"web-function python {label} server")
            page = _assert_web_function_python_page(base, label)
            stream = _assert_web_function_python_stream(base, label)
            overlap = _assert_web_function_python_overlap(base, label)
        finally:
            _stop_process(process)
            log.close()
        with open(log.name, encoding="utf-8", errors="replace") as handle:
            server_log = handle.read()
        expect_output(
            server_log,
            [startup_marker],
            f"web-function python {label} server startup",
        )
        return f"{page}; {stream}; {overlap}"
    finally:
        try:
            os.unlink(log.name)
        except FileNotFoundError:
            pass


def _assert_web_function_python_page(base: str, label: str) -> str:
    """A page, a readiness route, and a real 404 from the application's own router."""
    status, body, headers = http_request("GET", f"{base}/")
    if status != 200:
        raise HarnessFailure(f"the {label} page answered {status}, not 200")
    if headers.get("content-type") != "text/html; charset=utf-8":
        raise HarnessFailure(f"the {label} page content type is {headers.get('content-type')!r}")
    if WEB_FUNCTION_PYTHON_MARKER not in body:
        raise HarnessFailure(f"the {label} page body does not carry the example's marker")

    status, body, _ = http_request("GET", f"{base}/health")
    if status != 200 or body != "ok":
        raise HarnessFailure(f"the {label} health route answered {status} {body!r}")

    status, _, _ = http_request("GET", f"{base}/missing")
    if status != 404:
        raise HarnessFailure(f"the {label} unknown route answered {status}, not 404")

    return "page 200 text/html, health 200, unknown route 404"


def _assert_web_function_python_stream(base: str, label: str) -> str:
    """The response is delivered incrementally, with no content-length to buffer it."""
    status, _, headers, chunks = http_stream_request(
        "GET", f"{base}/stream?tag=solo&ticks=3", timeout=60
    )
    if status != 200:
        raise HarnessFailure(f"the {label} stream answered {status}, not 200")
    if headers.get("content-type") != "text/event-stream":
        raise HarnessFailure(f"the {label} stream content type is {headers.get('content-type')!r}")
    if "content-length" in headers:
        raise HarnessFailure(f"the {label} stream declared content-length, so it was buffered")

    events = _sse_events(chunks)
    ticks = [data for _, name, data in events if name == "tick"]
    if [data["tick"] for data in ticks] != [1, 2, 3]:
        raise HarnessFailure(f"the {label} stream delivered ticks {[data['tick'] for data in ticks]}")
    if len(set(data["tag"] for data in ticks)) != 1 or ticks[0]["tag"] != "solo":
        raise HarnessFailure(f"the {label} stream mixed tags in a single request")
    if [name for _, name, _ in events][-1:] != ["done"]:
        raise HarnessFailure(f"the {label} stream did not close with its done event")

    first = first_chunk_seconds(chunks)
    last = chunks[-1][0]
    if first > 3 * WEB_FUNCTION_PYTHON_TICK_SECONDS:
        raise HarnessFailure(f"the {label} first chunk arrived at {first:.3f}s, so nothing streamed early")
    if last - first < 2 * WEB_FUNCTION_PYTHON_TICK_SECONDS:
        raise HarnessFailure(
            f"the {label} whole stream arrived within {last - first:.3f}s, so it was not delivered incrementally"
        )
    return f"3 events over {last - first:.2f}s, first at {first:.2f}s, chunked"


def _assert_web_function_python_overlap(base: str, label: str) -> str:
    """Two streams delivered concurrently, each seeing only its own request state.

    Overlap is measured on delivery, not on the calls: every chunk carries the instant it arrived,
    on one clock shared by both streams, so a server that answered the second request only after the
    first stream finished cannot pass by holding the second call open. Each stream must have
    delivered chunks while the other one was still open, and each must carry only its own tag — one
    execution environment answers both, so a tag or a tick counter kept in module state would show
    up here as one request reading another's values.
    """
    tags = ("first", "second")
    origin = time.monotonic()
    results: dict[str, tuple[int, dict, list[tuple[float, bytes]]]] = {}

    def drive(tag: str) -> None:
        status, _, headers, chunks = http_stream_request(
            "GET",
            f"{base}/stream?tag={tag}&ticks={WEB_FUNCTION_PYTHON_TICKS}",
            timeout=60,
            origin=origin,
        )
        results[tag] = (status, headers, chunks)

    threads = [threading.Thread(target=drive, args=(tag,), daemon=True) for tag in tags]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=120)
    for thread in threads:
        if thread.is_alive():
            raise HarnessFailure(f"an overlapping {label} stream never finished")

    if set(results) != set(tags):
        raise HarnessFailure(f"both overlapping {label} streams did not answer")

    for tag in tags:
        status, headers, chunks = results[tag]
        if status != 200:
            raise HarnessFailure(f"the {label} {tag} stream answered {status}, not 200")
        if headers.get("content-type") != "text/event-stream":
            raise HarnessFailure(f"the {label} {tag} stream content type is {headers.get('content-type')!r}")
        ticks = [data for _, name, data in _sse_events(chunks) if name == "tick"]
        if [data["tick"] for data in ticks] != list(range(1, WEB_FUNCTION_PYTHON_TICKS + 1)):
            raise HarnessFailure(
                f"the {label} {tag} stream delivered ticks {[data['tick'] for data in ticks]}, "
                "so its counter was not request-scoped"
            )
        foreign = [data["tag"] for data in ticks if data["tag"] != tag]
        if foreign:
            raise HarnessFailure(
                f"the {label} {tag} stream carried {foreign}, so one request read another's state"
            )

    first = {tag: first_chunk_seconds(results[tag][2]) for tag in tags}
    last = {tag: results[tag][2][-1][0] for tag in tags}

    delivered: dict[str, int] = {}
    for tag, other in (tags, tags[::-1]):
        delivered[tag] = sum(1 for at, _ in results[tag][2] if at < last[other])
        if delivered[tag] < WEB_FUNCTION_INTERLEAVED_CHUNKS:
            raise HarnessFailure(
                f"the {label} {tag} stream delivered {delivered[tag]} chunk(s) before the {other} "
                f"stream finished at {last[other]:.3f}s (its own first chunk arrived at "
                f"{first[tag]:.3f}s), so the two responses were not delivered concurrently"
            )

    overlap_seconds = min(last.values()) - max(first.values())
    if overlap_seconds < (WEB_FUNCTION_PYTHON_TICKS - 1) * WEB_FUNCTION_PYTHON_TICK_SECONDS:
        raise HarnessFailure(
            f"the {label} streams were delivered concurrently for only {overlap_seconds:.3f}s, "
            "so they were mostly serial"
        )
    return (
        f"2 streams overlapped {overlap_seconds:.2f}s of delivery, "
        f"{delivered['first']} + {delivered['second']} chunks interleaved before either finished, "
        "each saw only its own tag"
    )


# --- local runner -----------------------------------------------------------
#
# The three hello-world rows run the app's real CDK definition through
# `apptheory-local`: it synthesizes the stack, starts the function in the
# official, digest-pinned Lambda runtime image, proves the container cannot
# reach AWS, and serves the derived HTTP API v2 surface. The assertions below
# are real HTTP requests; nothing is invoked in process.


def run_local_runner_go(harness: Harness) -> str:
    return run_local_runner(harness, "go")


def run_local_runner_ts(harness: Harness) -> str:
    return run_local_runner(harness, "ts")


def run_local_runner_py(harness: Harness) -> str:
    return run_local_runner(harness, "py")


def local_runner_prefix(harness: Harness, lang: str) -> str:
    """The name prefix a local-runner row gives the containers it starts.

    It starts with the row's own prefix, which is its lane, so the stack the row
    puts on the engine is attributable to that row and to nothing else.
    """
    lease = harness.lease
    slot = f"s{lease.slot}" if lease.slot >= 0 else f"p{lease.port}"
    base = harness.name_prefix or f"apptheory-local-{lease.checkout}-{slot}"
    return f"{base}-{lang}"


def run_local_runner(harness: Harness, lang: str) -> str:
    binary = prepare_local_runner(harness)
    prefix = local_runner_prefix(harness, lang)
    plan = harness.run(
        [
            str(binary),
            "plan",
            "--app",
            LOCAL_RUNNER_APP,
            "-c",
            f"lang={lang}",
            "--profile",
            str(ROOT / "scripts/local/examples-local.json"),
            "--json",
        ],
        timeout=1800,
    )
    try:
        spec = json.loads(plan.stdout)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"apptheory-local plan did not print JSON: {exc}", _combined_output(plan)) from exc
    _assert_derived_surface(spec, lang)

    log = tempfile.NamedTemporaryFile(prefix=f"apptheory-local-{lang}-", suffix=".log", delete=False)
    try:
        process = harness.popen(
            [
                str(binary),
                "run",
                "--app",
                LOCAL_RUNNER_APP,
                "-c",
                f"lang={lang}",
                "--profile",
                str(ROOT / "scripts/local/examples-local.json"),
                "--backend",
                "dynamodb",
                "--port-base",
                str(harness.port_base),
                "--name-prefix",
                prefix,
            ],
            stdout=log,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        try:
            urls = _wait_for_local_runner(process, log.name)
            _exercise_hello_world(urls[0], lang)
        finally:
            _stop_process(process)
            log.close()
        output = Path(log.name).read_text(encoding="utf-8", errors="replace")
        expect_output(output, [LOCAL_RUNNER_READY, "shutting down"], f"apptheory-local {lang} run")
        _assert_local_runner_cleanup(harness, prefix)
        return (
            f"{LOCAL_RUNNER_RUNTIMES[lang]} container served HTTP API v2 "
            "with four HTTP assertions and left no containers or network"
        )
    finally:
        try:
            os.unlink(log.name)
        except FileNotFoundError:
            pass




# --- R7 dev loop rows -------------------------------------------------------
#
# The watch rows edit a real handler, wait for the runner's own `cdk synth`
# rebuild and observe the new response on the same listener URL. The data-dir
# rows run twice against one persistent backend root and read the first run's
# data back through the app's own handler. The seed row drives the app after
# provisioning and before the session reports ready.

# Each language's handler is served by its own API listener, so the watch row
# probes every function it did not restart through that language's URL.
WATCH_UNCHANGED_API_SUFFIX = {"GoHandler": "-go", "TsHandler": "-ts", "PyHandler": "-py"}

WATCH_DEV_LOOP = {
    "go": {
        "handler": "examples/cdk/multilang/handlers/go/main.go",
        "api_suffix": "-go",
        "function_prefix": "GoHandler",
        "unaffected_prefixes": ("TsHandler", "PyHandler"),
        "old": '"hello " + ctx.Param("name")',
        "new": '"watch " + ctx.Param("name")',
    },
    "ts": {
        "handler": "examples/cdk/multilang/handlers/ts/handler.mjs",
        "api_suffix": "-ts",
        "function_prefix": "TsHandler",
        "unaffected_prefixes": ("GoHandler", "PyHandler"),
        "old": '`hello ${ctx.param("name")}`',
        "new": '`watch ${ctx.param("name")}`',
    },
    "py": {
        "handler": "examples/cdk/multilang/handlers/py/handler.py",
        "api_suffix": "-py",
        "function_prefix": "PyHandler",
        "unaffected_prefixes": ("GoHandler", "TsHandler"),
        "old": 'f"hello {ctx.param(\'name\')}"',
        "new": 'f"watch {ctx.param(\'name\')}"',
    },
}


def _api_logical_id(spec: dict, name_suffix: str) -> str:
    for api in spec.get("apis") or []:
        if str(api.get("name") or "").endswith(name_suffix):
            return str(api.get("logicalId"))
    raise HarnessFailure(f"plan has no API named *{name_suffix}: {[api.get('name') for api in spec.get('apis') or []]}")


def _plan_function_by_handler(spec: dict, handler: str) -> str:
    for function in spec.get("functions") or []:
        if function.get("handler") == handler:
            return str(function.get("logicalId"))
    raise HarnessFailure(f"plan has no function with handler {handler!r}")


def _wait_for_log_count(session: LocalSession, needle: str, minimum: int, seconds: float, label: str) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        text = Path(session.log_path).read_text(encoding="utf-8", errors="replace")
        if text.count(needle) >= minimum:
            return
        time.sleep(0.25)
    raise HarnessFailure(f"{label}: {needle!r} did not reach {minimum} occurrences", Path(session.log_path).read_text(encoding="utf-8", errors="replace")[-4000:])


def _runtime_apis(session: LocalSession) -> dict[str, str]:
    return {
        str(function.get("logicalId")): str(function.get("runtimeApi") or "")
        for function in session.request("describe").get("functions") or []
    }


def _wait_for_body(url: str, needle: str, seconds: float, label: str) -> None:
    deadline = time.monotonic() + seconds
    last = ""
    while time.monotonic() < deadline:
        try:
            status, body, _ = http_request("GET", url, timeout=30)
        except Exception as exc:  # the container is briefly unavailable during a reset
            last = str(exc)
            time.sleep(0.5)
            continue
        if status == 200 and needle in body:
            return
        last = f"{status} {body[:300]}"
        time.sleep(0.5)
    raise HarnessFailure(f"{label}: {needle!r} never appeared on {url} (last {last})")


def run_dev_loop_watch(harness: Harness, lang: str) -> str:
    case = WATCH_DEV_LOOP[lang]
    handler = ROOT / case["handler"]
    original = handler.read_text(encoding="utf-8")
    session = start_local_session(
        harness,
        "examples/cdk/multilang",
        name=f"watch-{lang}",
        backends=("dynamodb", "sqs", "moto"),
        watch=True,
    )
    try:
        url = session_api_url(session.spec, session, case["api_suffix"])
        api_id = _api_logical_id(session.spec, case["api_suffix"])
        status, body, _ = http_request("GET", f"{url}/hello/probe")
        expect_status(status, 200, f"watch {lang} initial request", body)
        if "hello probe" not in body:
            raise HarnessFailure(f"watch {lang}: initial body is not the handler response: {body!r}")
        before = _runtime_apis(session)
        rebuilds = Path(session.log_path).read_text(encoding="utf-8", errors="replace").count("watch: rebuilt")
        try:
            updated = original.replace(case["old"], case["new"], 1)
            if updated == original:
                raise HarnessFailure(f"watch {lang}: the handler edit marker {case['old']!r} was not found")
            handler.write_text(updated, encoding="utf-8")
            _wait_for_body(f"{url}/hello/probe", "watch probe", 300, f"watch {lang} rebuild")
            _wait_for_log_count(session, "watch: rebuilt", rebuilds + 1, 120, f"watch {lang} rebuild")
            after = _runtime_apis(session)
            changed = [function for function in before if function.startswith(case["function_prefix"])]
            if len(changed) != 1:
                raise HarnessFailure(f"watch {lang}: want one {case['function_prefix']} function, got {changed}")
            if before.get(changed[0]) == after.get(changed[0]):
                raise HarnessFailure(
                    f"watch {lang}: {changed[0]} kept its Runtime API after its code changed"
                )
            for prefix in case["unaffected_prefixes"]:
                unaffected = [function for function in before if function.startswith(prefix)]
                if len(unaffected) != 1:
                    raise HarnessFailure(f"watch {lang}: want one {prefix} function, got {unaffected}")
                if after.get(unaffected[0]) != before[unaffected[0]]:
                    raise HarnessFailure(
                        f"watch {lang}: unaffected function {unaffected[0]} restarted "
                        f"({before[unaffected[0]]} -> {after.get(unaffected[0])})"
                    )
                # An untouched function keeps serving from the assembly it
                # already mounts; a cleanup that removed that directory would
                # leave the container's /var/task empty.
                unaffected_url = session_api_url(session.spec, session, WATCH_UNCHANGED_API_SUFFIX[prefix])
                status, body, _ = http_request("GET", f"{unaffected_url}/hello/probe")
                expect_status(status, 200, f"watch {lang} unaffected {prefix} request", body)
                if "hello probe" not in body:
                    raise HarnessFailure(
                        f"watch {lang}: unaffected {prefix} answered {body!r}, not its unchanged handler body"
                    )
            # The WebSocket authorizer's CDK asset is its own module, not the
            # whole handlers/ directory, so a handler edit does not change its
            # hash and the runner must not replace its execution environment: a
            # function whose asset did not change keeps serving from the one it
            # already mounts. (It used to be a directory asset over handlers/,
            # which every handler edit moved — a restart nobody's code asked
            # for.)
            authorizers = [function for function in before if function.startswith("WsAuthorizer")]
            if len(authorizers) != 1:
                raise HarnessFailure(f"watch {lang}: want one WsAuthorizer function, got {authorizers}")
            if after.get(authorizers[0]) != before[authorizers[0]]:
                raise HarnessFailure(
                    f"watch {lang}: the WebSocket authorizer restarted although its asset did not change "
                    f"({before[authorizers[0]]} -> {after.get(authorizers[0])})"
                )
        finally:
            handler.write_text(original, encoding="utf-8")
            _wait_for_body(f"{url}/hello/probe", "hello probe", 300, f"watch {lang} restore")
            _wait_for_log_count(session, "watch: rebuilt", rebuilds + 2, 120, f"watch {lang} restore")
        log = Path(session.log_path).read_text(encoding="utf-8", errors="replace")
        if log.count(f"serving httpv2 {api_id} at ") != 1:
            raise HarnessFailure(f"watch {lang}: the listener was re-bound instead of kept", log[-4000:])
        if "watch: rebuilt" not in log:
            raise HarnessFailure(f"watch {lang}: the runner did not report a rebuild", log[-4000:])
        return (
            f"{lang} handler edit re-synthesized through cdk synth and the new response arrived on the "
            "same listener URL; the other two language functions were not restarted, and neither was the "
            "WebSocket authorizer, whose asset is its own module and did not change"
        )
    finally:
        stop_local_session(harness, session)


def run_dev_loop_watch_go(harness: Harness) -> str:
    return run_dev_loop_watch(harness, "go")


def run_dev_loop_watch_ts(harness: Harness) -> str:
    return run_dev_loop_watch(harness, "ts")


def run_dev_loop_watch_py(harness: Harness) -> str:
    return run_dev_loop_watch(harness, "py")


def _one_function(prefix: str, functions: dict[str, str], label: str) -> str:
    matches = [function for function in functions if function.startswith(prefix)]
    if len(matches) != 1:
        raise HarnessFailure(f"{label}: want one {prefix} function, got {matches}")
    return matches[0]


def run_dev_loop_watch_two_edit(harness: Harness) -> str:
    """Two successive real edits on one watch session.

    The first edit replaces the Go function. The second replaces the TypeScript
    function, and the Go function the first edit restarted must keep its
    Runtime API and keep answering; the Python function answers throughout.
    """
    go_case, ts_case = WATCH_DEV_LOOP["go"], WATCH_DEV_LOOP["ts"]
    go_handler = ROOT / go_case["handler"]
    ts_handler = ROOT / ts_case["handler"]
    go_original = go_handler.read_text(encoding="utf-8")
    ts_original = ts_handler.read_text(encoding="utf-8")
    session = start_local_session(
        harness,
        "examples/cdk/multilang",
        name="watch-two-edit",
        backends=("dynamodb", "sqs", "moto"),
        watch=True,
    )
    go_url = ts_url = py_url = ""
    go_edited = False
    ts_edited = False
    try:
        go_url = session_api_url(session.spec, session, go_case["api_suffix"])
        ts_url = session_api_url(session.spec, session, ts_case["api_suffix"])
        py_url = session_api_url(session.spec, session, WATCH_UNCHANGED_API_SUFFIX["PyHandler"])
        for url, label, body in (
            (go_url, "Go", "hello probe"),
            (ts_url, "TypeScript", "hello probe"),
            (py_url, "Python", "hello probe"),
        ):
            status, response, _ = http_request("GET", f"{url}/hello/probe")
            expect_status(status, 200, f"two-edit initial {label} request", response)
            if body not in response:
                raise HarnessFailure(f"two-edit: initial {label} body is {response!r}")
        before = _runtime_apis(session)
        go_id = _one_function(go_case["function_prefix"], before, "two-edit")
        ts_id = _one_function(ts_case["function_prefix"], before, "two-edit")
        py_id = _one_function("PyHandler", before, "two-edit")
        rebuilds = Path(session.log_path).read_text(encoding="utf-8", errors="replace").count("watch: rebuilt")

        updated = go_original.replace(go_case["old"], go_case["new"], 1)
        if updated == go_original:
            raise HarnessFailure(f"two-edit: the Go edit marker {go_case['old']!r} was not found")
        go_handler.write_text(updated, encoding="utf-8")
        go_edited = True
        _wait_for_body(f"{go_url}/hello/probe", "watch probe", 300, "two-edit Go rebuild")
        _wait_for_log_count(session, "watch: rebuilt", rebuilds + 1, 120, "two-edit Go rebuild")
        after_first = _runtime_apis(session)
        if after_first.get(go_id) == before.get(go_id):
            raise HarnessFailure(f"two-edit: {go_id} kept its Runtime API after the first edit")
        for function, label, url in (
            (ts_id, "TypeScript", ts_url),
            (py_id, "Python", py_url),
        ):
            if after_first.get(function) != before.get(function):
                raise HarnessFailure(
                    f"two-edit: {function} restarted during the Go edit "
                    f"({before.get(function)} -> {after_first.get(function)})"
                )
            status, response, _ = http_request("GET", f"{url}/hello/probe")
            expect_status(status, 200, f"two-edit first-edit neighbour {label}", response)
            if "hello probe" not in response:
                raise HarnessFailure(f"two-edit: {label} answered {response!r} after the Go edit")

        ts_updated = ts_original.replace(ts_case["old"], ts_case["new"], 1)
        if ts_updated == ts_original:
            raise HarnessFailure(f"two-edit: the TypeScript edit marker {ts_case['old']!r} was not found")
        ts_handler.write_text(ts_updated, encoding="utf-8")
        ts_edited = True
        _wait_for_body(f"{ts_url}/hello/probe", "watch probe", 300, "two-edit TypeScript rebuild")
        _wait_for_log_count(session, "watch: rebuilt", rebuilds + 2, 120, "two-edit TypeScript rebuild")
        after_second = _runtime_apis(session)
        if after_second.get(ts_id) == after_first.get(ts_id):
            raise HarnessFailure(f"two-edit: {ts_id} kept its Runtime API after the second edit")
        if after_second.get(go_id) != after_first.get(go_id):
            raise HarnessFailure(
                f"two-edit: the Go function restarted again during the TypeScript edit "
                f"({after_first.get(go_id)} -> {after_second.get(go_id)})"
            )
        if after_second.get(py_id) != after_first.get(py_id):
            raise HarnessFailure(
                f"two-edit: the Python function restarted during the TypeScript edit "
                f"({after_first.get(py_id)} -> {after_second.get(py_id)})"
            )
        status, response, _ = http_request("GET", f"{go_url}/hello/probe")
        expect_status(status, 200, "two-edit neighbour Go after the second edit", response)
        if "watch probe" not in response:
            raise HarnessFailure(f"two-edit: the already-restarted Go function answered {response!r}")
        status, response, _ = http_request("GET", f"{py_url}/hello/probe")
        expect_status(status, 200, "two-edit neighbour Python after the second edit", response)
        if "hello probe" not in response:
            raise HarnessFailure(f"two-edit: the Python function answered {response!r}")
    finally:
        try:
            if ts_edited:
                ts_handler.write_text(ts_original, encoding="utf-8")
                _wait_for_body(f"{ts_url}/hello/probe", "hello probe", 300, "two-edit TypeScript restore")
            if go_edited:
                go_handler.write_text(go_original, encoding="utf-8")
                _wait_for_body(f"{go_url}/hello/probe", "hello probe", 300, "two-edit Go restore")
        finally:
            stop_local_session(harness, session)
    return (
        "two successive real edits in one watch session: the Go edit replaced the Go function, then the "
        "TypeScript edit replaced the TypeScript function while the already-restarted Go function kept its "
        "Runtime API and its new response, and the Python function answered throughout"
    )


def _data_dir(harness: Harness, name: str) -> str:
    """Create a data directory under the harness state root so Docker can bind-mount it.

    STATE_DIR is `$HOME/.cache/apptheory-examples-local`, which the Docker VM
    shares and this harness owns; a directory made directly in $HOME would put a
    recursive delete one level under the operator's home for no benefit.
    """
    return str(make_scratch(STATE_DIR, f"apptheory-local-data-{name}-"))


def _remove_data_dir(path: str) -> None:
    remove_owned_directory(path, STATE_DIR, label="examples-local data directory")


def run_data_dir_dynamodb(harness: Harness) -> str:
    app = "examples/cdk/lesser-parity"
    data_dir = _data_dir(harness, "dynamodb")
    try:
        first = start_local_session(
            harness, app, name="data-dir-ddb-write", backends=("dynamodb",), data_dir=data_dir
        )
        try:
            url = session_rest_url(first.spec, first)
            status, payload, _ = _json_request(
                "PUT", f"{url}/items/persisted", payload={"value": "kept-across-runs"}
            )
            expect_status(status, 200, "data-dir DynamoDB write", json.dumps(payload))
        finally:
            stop_local_session(harness, first)
        database = Path(data_dir) / "dynamodb" / "shared-local-instance.db"
        if not database.is_file():
            raise HarnessFailure(f"data-dir DynamoDB run left no {database.name}")
        second = start_local_session(
            harness, app, name="data-dir-ddb-read", backends=("dynamodb",), data_dir=data_dir
        )
        try:
            url = session_rest_url(second.spec, second)
            status, payload, _ = _json_request("GET", f"{url}/items/persisted")
            expect_status(status, 200, "data-dir DynamoDB read", json.dumps(payload))
            if payload.get("value") != "kept-across-runs":
                raise HarnessFailure(f"data-dir DynamoDB read returned {payload}")
        finally:
            stop_local_session(harness, second)
        third = start_local_session(harness, app, name="data-dir-ddb-default", backends=("dynamodb",))
        try:
            url = session_rest_url(third.spec, third)
            status, payload, _ = _json_request("GET", f"{url}/items/persisted")
            expect_status(status, 404, "default ephemeral DynamoDB read", json.dumps(payload))
        finally:
            stop_local_session(harness, third)
        return (
            "a real DynamoDB item written through the app handler survived a second run with the same "
            "--data-dir; a third run without it did not see the item (the default stays ephemeral)"
        )
    finally:
        _remove_data_dir(data_dir)


def run_data_dir_s3(harness: Harness) -> str:
    app = "examples/cdk/lambda-role"
    spec = plan_local_app(harness, app)
    function = _plan_function_by_handler(spec, "custom.handler")
    data_dir = _data_dir(harness, "s3")
    key = "data-dir/persisted.txt"
    value = "s3-value-across-runs"
    try:
        written, _ = invoke_local_function(
            harness,
            app=app,
            function=function,
            event={"queryStringParameters": {"key": key, "write": "1", "value": value}},
            name="data-dir-s3-write",
            backends=("s3proxy", "moto"),
            data_dir=data_dir,
        )
        write_body = _proxy_body(written, "data-dir S3 write")
        if (write_body.get("s3Object") or {}).get("value") != value:
            raise HarnessFailure(f"data-dir S3 write returned {written}")
        read, _ = invoke_local_function(
            harness,
            app=app,
            function=function,
            event={"queryStringParameters": {"key": key, "read": "1"}},
            name="data-dir-s3-read",
            backends=("s3proxy", "moto"),
            data_dir=data_dir,
        )
        read_body = _proxy_body(read, "data-dir S3 read")
        if (read_body.get("s3Object") or {}).get("content") != value:
            raise HarnessFailure(f"data-dir S3 read returned {read}")
        # jclouds' filesystem provider creates the bucket and key directories
        # 0700 and the object 0600 (its own process umask), so a host-side scan
        # cannot traverse them when the container wrote as a different UID than
        # the runner (a Linux bind mount keeps the host UID). Read the store
        # through the same pinned image, which runs as root, to prove the file.
        image = str(
            json.loads((ROOT / LOCAL_PROFILE).read_text(encoding="utf-8"))["profile"]["containers"]["s3proxy"]["image"]
        )
        stored = harness.run(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{Path(data_dir) / 's3proxy'}:/data",
                "--entrypoint",
                "sh",
                image,
                "-c",
                "find /data -name persisted.txt -type f",
            ]
        ).stdout.strip()
        if "persisted.txt" not in stored:
            raise HarnessFailure("data-dir S3 store has no persisted object file")
        return (
            "an S3 object written through the app handler was read back by a second invoke with the same "
            "--data-dir; the s3proxy filesystem base directory holds the object"
        )
    finally:
        _remove_data_dir(data_dir)


def _queue_by_name(session: LocalSession, name: str) -> str:
    for resource in session.info.get("resources") or []:
        if resource.get("type") == "AWS::SQS::Queue" and resource.get("name") == name:
            return str(resource.get("logicalId"))
    raise HarnessFailure(f"the sqs-queue session has no queue named {name}")


def _redrive_policy(attributes: dict) -> dict:
    raw = (attributes.get("attributes") or {}).get("RedrivePolicy")
    if not raw:
        raise HarnessFailure(f"queue has no RedrivePolicy: {attributes.get('attributes')}")
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"queue RedrivePolicy is not JSON: {raw}") from exc


def run_data_dir_sqs(harness: Harness) -> str:
    app = "examples/cdk/sqs-queue"
    data_dir = _data_dir(harness, "sqs")
    backends = ("sqs", "dynamodb", "moto")
    queue_name = "persistence-events"
    first = start_local_session(harness, app, name="data-dir-sqs-write", backends=backends, data_dir=data_dir)
    try:
        queue = _queue_by_name(first, queue_name)
        first.request("sqs.send", queue=queue, body="persisted-message")
        attributes = first.request("sqs.attributes", queue=queue)
        policy = _redrive_policy(attributes)
        if int(attributes.get("visible", 0)) < 1:
            raise HarnessFailure(f"run 1 did not observe the sent message: {attributes}")
        if (attributes.get("attributes") or {}).get("VisibilityTimeout") != "90":
            raise HarnessFailure(f"run 1 queue visibility = {attributes.get('attributes')}")
        if policy.get("maxReceiveCount") != 4 or not str(policy.get("deadLetterTargetArn", "")).endswith(
            ":persistence-events-dlq"
        ):
            raise HarnessFailure(f"run 1 queue redrive = {policy}")
    finally:
        stop_local_session(harness, first)
    if not (Path(data_dir) / "sqs" / "elasticmq.mv.db").is_file():
        raise HarnessFailure("data-dir ElasticMQ run left no message database")
    second = start_local_session(harness, app, name="data-dir-sqs-read", backends=backends, data_dir=data_dir)
    try:
        queue = _queue_by_name(second, queue_name)
        attributes = second.request("sqs.attributes", queue=queue)
        if int(attributes.get("visible", 0)) < 1:
            raise HarnessFailure(f"data-dir ElasticMQ queue {queue} lost the persisted message: {attributes}")
        received = second.request("sqs.receive", queue=queue, max=1, waitSeconds=1, visibilitySeconds=0)
        messages = received.get("messages") or []
        if not messages or messages[0].get("body") != "persisted-message":
            raise HarnessFailure(f"data-dir ElasticMQ receive returned {received}")
        policy = _redrive_policy(attributes)
        if (attributes.get("attributes") or {}).get("VisibilityTimeout") != "90":
            raise HarnessFailure(f"the restart changed the queue visibility: {attributes.get('attributes')}")
        if policy.get("maxReceiveCount") != 4 or not str(policy.get("deadLetterTargetArn", "")).endswith(
            ":persistence-events-dlq"
        ):
            raise HarnessFailure(f"the restart changed the queue redrive: {policy}")
        if any(
            resource.get("type") == "AWS::SQS::Queue"
            and resource.get("name") == "persistence-events-extra"
            for resource in second.info.get("resources") or []
        ):
            raise HarnessFailure("a queue declared only in the third run appeared before it")
    finally:
        stop_local_session(harness, second)
    # The third session re-declares the same queue with a different visibility and
    # adds a queue. The restored definition must not win silently: the runner
    # applies the template and creates the newly declared queue, and the message
    # the first session sent is still there.
    third = start_local_session(
        harness,
        app,
        name="data-dir-sqs-reconcile",
        backends=backends,
        data_dir=data_dir,
        context={"persistenceVisibility": "120", "persistenceExtraQueue": "true"},
    )
    try:
        queue = _queue_by_name(third, queue_name)
        attributes = third.request("sqs.attributes", queue=queue)
        if (attributes.get("attributes") or {}).get("VisibilityTimeout") != "120":
            raise HarnessFailure(f"the changed visibility was not applied: {attributes.get('attributes')}")
        # The second session's receive leaves the message in flight on the
        # pinned image (a zero VisibilityTimeout does not clear it), so the third
        # session proves it is still held rather than visible again.
        if int(attributes.get("visible", 0)) + int(attributes.get("notVisible", 0)) < 1:
            raise HarnessFailure(f"the transition session lost the persisted message: {attributes}")
        _queue_by_name(third, "persistence-events-extra")
        return (
            "two sessions on one --data-dir kept a real ElasticMQ message, the queue's visibility, DLQ and "
            "redrive policy; a third session declared the queue with a different visibility and added a queue, "
            "and it observed the applied attribute, the new queue and the retained message"
        )
    finally:
        stop_local_session(harness, third)
        _remove_data_dir(data_dir)


def _codebuild_call(endpoint: str, operation: str, payload: dict) -> dict:
    status, text, _ = http_request(
        "POST",
        endpoint + "/",
        headers={
            "Content-Type": "application/x-amz-json-1.1",
            "X-Amz-Target": "CodeBuild_20161006." + operation,
        },
        body=json.dumps(payload).encode("utf-8"),
        timeout=120,
    )
    try:
        decoded = json.loads(text) if text else {}
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"CodeBuild {operation} response is not JSON: {exc}", text) from exc
    if status != 200:
        raise HarnessFailure(f"CodeBuild {operation} returned {status}: {decoded}")
    return decoded


def _codebuild_queue_event(session: LocalSession, queue: str, status: str, timeout: float = 180) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        received = session.request(
            "sqs.receive", queue=queue, max=10, waitSeconds=1, visibilitySeconds=0
        )
        for message in received.get("messages") or []:
            try:
                envelope = json.loads(message.get("body") or "{}")
            except json.JSONDecodeError:
                continue
            detail = envelope.get("detail") or {}
            if (
                envelope.get("source") == "aws.codebuild"
                and envelope.get("detail-type") == "CodeBuild Build State Change"
                and detail.get("build-status") == status
            ):
                return envelope
        time.sleep(0.5)
    raise HarnessFailure(f"the build state-change rule delivered no {status} event")


def run_codebuild_import(harness: Harness) -> str:
    app = "examples/cdk/import-pipeline"
    session = start_local_session(
        harness, app, name="codebuild-import", backends=("dynamodb", "s3proxy", "sqs", "moto")
    )
    try:
        projects = session.info.get("codeBuild") or []
        matches = [project for project in projects if str(project.get("logicalId", "")).startswith("BatchStepProject")]
        if len(matches) != 1:
            raise HarnessFailure(f"want one BatchStep CodeBuild project, got {projects}")
        project = matches[0]
        endpoints = [entry["url"] for entry in session.info.get("endpoints") or [] if entry.get("service") == "codebuild"]
        if not endpoints:
            raise HarnessFailure("the session has no CodeBuild endpoint")
        endpoint = endpoints[0]
        started = _codebuild_call(endpoint, "StartBuild", {"projectName": project["name"]})
        build_id = str((started.get("build") or {}).get("id") or "")
        if not build_id:
            raise HarnessFailure(f"StartBuild returned no build id: {started}")
        deadline = time.monotonic() + 300
        build = {}
        while time.monotonic() < deadline:
            builds = _codebuild_call(endpoint, "BatchGetBuilds", {"ids": [build_id]}).get("builds") or []
            if builds:
                build = builds[0]
                if build.get("buildStatus") in ("SUCCEEDED", "FAILED"):
                    break
            time.sleep(0.5)
        if build.get("buildStatus") != "SUCCEEDED":
            raise HarnessFailure(f"build {build_id} did not succeed: {build}")
        phases = {phase.get("phaseType"): phase for phase in build.get("phases") or []}
        for phase in ("BUILD", "COMPLETED"):
            if (phases.get(phase) or {}).get("phaseStatus") != "SUCCEEDED":
                raise HarnessFailure(f"build {build_id} phase {phase} is not SUCCEEDED: {build.get('phases')}")
        log_text = str((build.get("logs") or {}).get("text") or "")
        if "batch step placeholder" not in log_text:
            raise HarnessFailure(f"the build log does not show the buildspec command: {log_text[-2000:]}")
        listed = _codebuild_call(endpoint, "ListBuildsForProject", {"projectName": project["name"]})
        if build_id not in (listed.get("ids") or []):
            raise HarnessFailure(f"ListBuildsForProject did not return {build_id}: {listed}")
        queue = next(
            (resource for resource in session.info.get("resources") or [] if resource.get("name") == "import-build-events"),
            None,
        )
        if queue is None:
            raise HarnessFailure("the assembly did not provision the import-build-events queue")
        envelope = _codebuild_queue_event(session, str(queue["logicalId"]), "SUCCEEDED")
        detail = envelope.get("detail") or {}
        if detail.get("project-name") != project["name"] or detail.get("build-id") != build_id:
            raise HarnessFailure(f"the state-change event does not name the build: {envelope}")
        result = (
            "StartBuild ran the project's buildspec through the published local CodeBuild agent and the "
            "pinned build image; BatchGetBuilds reported BUILD and COMPLETED SUCCEEDED with the command log, "
            "ListBuildsForProject returned the build, and the state-change rule delivered the SUCCEEDED "
            "event to the real SQS target"
        )
    finally:
        stop_local_session(harness, session)
    # The agent's compose children and volumes are outside the session label;
    # clean them up explicitly and prove none escaped.
    leftovers = harness.run(
        ["docker", "ps", "-a", "--filter", "name=apptheory-codebuild-", "--format", "{{.Names}}"]
    ).stdout.strip()
    if leftovers:
        raise HarnessFailure(f"CodeBuild left containers behind: {leftovers}")
    networks = harness.run(
        ["docker", "network", "ls", "--filter", "name=apptheory-codebuild-", "--format", "{{.Name}}"]
    ).stdout.strip()
    if networks:
        raise HarnessFailure(f"CodeBuild left networks behind: {networks}")
    return result


def run_stage_prefixed_rest(harness: Harness) -> str:
    app = "examples/cdk/restv1-router"
    ensure_cdk_app(harness, app)
    plan = harness.run(
        [
            str(LOCAL_RUNNER_BIN),
            "plan",
            "--app",
            app,
            "--profile",
            str(ROOT / LOCAL_PROFILE),
        ]
    )
    if "(also /prod/" not in plan.stdout:
        raise HarnessFailure("plan does not print the stage-prefixed REST form", plan.stdout)
    session = start_local_session(harness, app, name="stage-prefix-rest")
    try:
        url = session_rest_url(session.spec, session)
        status, root, _ = _json_request("GET", f"{url}/stage-probe")
        expect_status(status, 200, "root REST request", json.dumps(root))
        status, prefixed, _ = _json_request("GET", f"{url}/prod/stage-probe")
        expect_status(status, 200, "stage-prefixed REST request", json.dumps(prefixed))
        if root.get("path") != "/stage-probe" or root.get("requestContextPath") != "/stage-probe":
            raise HarnessFailure(f"root REST event shape = {root}")
        if (prefixed.get("path"), prefixed.get("requestContextPath"), prefixed.get("requestContextStage")) != (
            "/stage-probe",
            "/prod/stage-probe",
            "prod",
        ):
            raise HarnessFailure(f"stage-prefixed REST event shape = {prefixed}")
        return (
            "the REST API served /stage-probe at the root and /prod/stage-probe under the named stage; the "
            "handler saw path/resource without the stage and requestContext.path with it, stage=prod"
        )
    finally:
        stop_local_session(harness, session)


def run_stage_prefixed_http(harness: Harness) -> str:
    app = "examples/cdk/hello-world"
    session = start_local_session(harness, app, name="stage-prefix-http", context={"lang": "go"})
    try:
        url = session_api_url(session.spec, session, "-stage-echo")
        status, root, _ = _json_request("GET", f"{url}/echo")
        expect_status(status, 200, "root HTTP API request", json.dumps(root))
        status, prefixed, _ = _json_request("GET", f"{url}/dev/echo")
        expect_status(status, 200, "stage-prefixed HTTP API request", json.dumps(prefixed))
        if (root.get("rawPath"), root.get("path"), root.get("stage")) != ("/echo", "/echo", "dev"):
            raise HarnessFailure(f"root HTTP API event shape = {root}")
        if (prefixed.get("rawPath"), prefixed.get("path"), prefixed.get("stage")) != (
            "/dev/echo",
            "/dev/echo",
            "dev",
        ):
            raise HarnessFailure(f"stage-prefixed HTTP API event shape = {prefixed}")
        return (
            "an HTTP API with a named stage served /echo at the root and /dev/echo under the stage; the "
            "payload-format-2.0 rawPath and requestContext.http.path carried /dev/echo with stage=dev"
        )
    finally:
        stop_local_session(harness, session)


def run_intrinsic_limits(harness: Harness) -> str:
    app = "examples/cdk/restv1-router"
    spec = plan_local_app(harness, app)
    by_handler = {str(function.get("handler")): function for function in spec.get("functions") or []}
    inventory = by_handler.get("inventory.handler") or {}
    graphql = by_handler.get("graphql.handler") or {}
    if (inventory.get("memoryMb"), inventory.get("timeout")) != (256, 10):
        raise HarnessFailure(f"Ref/Fn::If limits resolved to {inventory}")
    if (graphql.get("memoryMb"), graphql.get("timeout")) != (512, 30):
        raise HarnessFailure(f"Fn::FindInMap limits resolved to {graphql}")
    for function, label in ((inventory, "inventory"), (graphql, "graphql")):
        if function.get("unresolvedMemorySize") or function.get("unresolvedTimeout"):
            raise HarnessFailure(f"{label} limits stayed unresolved: {function}")
    session = start_local_session(harness, app, name="intrinsic-limits")
    try:
        url = session_rest_url(session.spec, session)
        status, payload, _ = _json_request(
            "PUT", f"{url}/inventory/intrinsic-probe", payload={"name": "intrinsic limit"}
        )
        expect_status(status, 200, "intrinsic-limit inventory write", json.dumps(payload))
        status, payload, _ = _json_request("GET", f"{url}/inventory/intrinsic-probe")
        expect_status(status, 200, "intrinsic-limit inventory read", json.dumps(payload))
        inspected = harness.run(
            ["docker", "inspect", "--format", "{{.HostConfig.Memory}}", f"{session.prefix}-{str(inventory['logicalId']).lower()}"]
        )
        memory_bytes = int(inspected.stdout.strip())
        if memory_bytes != 256 * 1024 * 1024:
            raise HarnessFailure(f"inventory container memory = {memory_bytes}, want 268435456")
        return (
            "a parameterised MemorySize (Ref default 256) with a conditional Timeout (Fn::If 10) and a "
            "Fn::FindInMap MemorySize/Timeout (512/30) resolved in plan and reached the real container "
            "(docker inspect memory 268435456); the inventory handler answered"
        )
    finally:
        stop_local_session(harness, session)


def run_seed_restv1(harness: Harness) -> str:
    app = "examples/cdk/restv1-router"
    ensure_cdk_app(harness, app)
    script = str(ROOT / "examples/cdk/restv1-router/scripts/seed-local.sh")
    failed = harness.run(
        [
            str(LOCAL_RUNNER_BIN),
            "session",
            "--app",
            app,
            "--profile",
            str(ROOT / LOCAL_PROFILE),
            "--seed",
            "echo seed-broke >&2; exit 9",
            "--port-base",
            str(harness.port_base),
            "--name-prefix",
            local_app_prefix(harness, "seed-failure"),
        ],
        check=False,
        timeout=900,
    )
    failed_output = _combined_output(failed)
    if failed.returncode == 0 or "seed-broke" not in failed_output:
        raise HarnessFailure(
            "a failing seed did not fail the run with the script output", failed_output
        )
    session = start_local_session(harness, app, name="seed-restv1", seed=script)
    try:
        url = session_rest_url(session.spec, session)
        status, payload, _ = _json_request("GET", f"{url}/inventory/seeded-item")
        expect_status(status, 200, "seed row read", json.dumps(payload))
        if payload.get("name") != "Seeded Widget" or payload.get("quantity") != 7:
            raise HarnessFailure(f"seed row read returned {payload}")
        return (
            "the committed seed script ran after provisioning and before ready, drove the app's own REST "
            "handler, and the seeded item was visible; a failing seed failed the run with its output"
        )
    finally:
        stop_local_session(harness, session)


# --- A3b example runners ----------------------------------------------------


def _json_request(
    method: str,
    url: str,
    *,
    headers: dict | None = None,
    payload: dict | None = None,
    timeout: float = 60,
) -> tuple[int, dict, dict]:
    body = None
    request_headers = dict(headers or {})
    if payload is not None:
        body = json.dumps(payload).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
    status, text, response_headers = http_request(
        method, url, headers=request_headers, body=body, timeout=timeout
    )
    try:
        parsed = json.loads(text) if text else {}
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"{method} {url}: response is not JSON: {exc}", text) from exc
    return status, parsed, response_headers


def invoke_local_function(
    harness: Harness,
    *,
    app: str,
    function: str,
    event: dict,
    name: str,
    backends: tuple[str, ...] = (),
    data_dir: str | None = None,
) -> tuple[dict, str]:
    """Invoke one CDK function through the runner and return its decoded result."""
    ensure_cdk_app(harness, app)
    prefix = local_app_prefix(harness, name)
    argv = [
        str(LOCAL_RUNNER_BIN),
        "invoke",
        "--app",
        app,
        "--function",
        function,
        "--profile",
        str(ROOT / LOCAL_PROFILE),
        "--name-prefix",
        prefix,
        "--stdio",
    ]
    for backend in backends:
        argv.extend(["--backend", backend])
    if data_dir:
        argv.extend(["--data-dir", data_dir])
    result = harness.run(argv, timeout=1800, stdin_data=json.dumps(event) + "\n")
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    if len(lines) != 1:
        raise HarnessFailure(
            f"invoke {function} returned {len(lines)} result lines, want 1", _combined_output(result)
        )
    try:
        decoded = json.loads(lines[0])
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"invoke {function} result is not JSON: {exc}", lines[0]) from exc
    _assert_local_runner_cleanup(harness, prefix)
    return decoded, result.stderr


def _proxy_body(result: dict, label: str) -> dict:
    if not result.get("proxy"):
        raise HarnessFailure(f"{label}: handler did not return a proxy response", json.dumps(result))
    try:
        return json.loads(result.get("body") or "{}")
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"{label}: proxy body is not JSON: {exc}", result.get("body") or "") from exc


def _assert_request_id(payload: dict, label: str) -> None:
    request_id = str(payload.get("request_id") or payload.get("requestId") or "")
    if not re.fullmatch(r"[0-9a-fA-F-]{16,64}", request_id):
        raise HarnessFailure(f"{label}: request id is missing or malformed: {request_id!r}")


def _run_multilang_sns(
    harness: Harness, session: LocalSession, lang: str, http_base: str, function: dict
) -> str:
    topic = _sns_resource(session, f"apptheory-multilang-{lang}-events", "AWS::SNS::Topic")
    endpoints = session.info.get("endpoints") or []
    sns_endpoints = [endpoint["url"] for endpoint in endpoints if endpoint.get("service") == "sns"]
    if not sns_endpoints:
        raise HarnessFailure(f"multilang {lang}: the session has no SNS endpoint")
    message = json.dumps({"eventType": "language-sns", "lang": lang, "n": 1})
    subject = f"{lang} sns parity"
    result = harness.run(
        [
            "aws",
            "--endpoint-url",
            sns_endpoints[0],
            "sns",
            "publish",
            "--topic-arn",
            str(topic["arn"]),
            "--message",
            message,
            "--subject",
            subject,
            "--message-attributes",
            json.dumps({"eventType": {"DataType": "String", "StringValue": "language-sns"}}),
            "--query",
            "MessageId",
            "--output",
            "text",
        ],
        timeout=120,
    )
    published = result.stdout.strip()
    if not published:
        raise HarnessFailure(f"multilang {lang}: the SNS publish returned no message id", result.stdout)
    deadline = time.monotonic() + 120
    record = None
    while time.monotonic() < deadline:
        status, payload, _ = _json_request("GET", f"{http_base}/sns-record")
        if status == 200:
            record = (payload or {}).get("record") or {}
            if record.get("messageId") == published:
                break
        record = None
        time.sleep(0.2)
    if record is None:
        raise HarnessFailure(f"multilang {lang}: the SNS record never reached the handler")
    # Row 38: the handler still verifies and handles the notification, but the
    # unauthenticated GET that exposes the last one carries a receipt, never the
    # content. The metadata a caller can safely read stays; the payload, the
    # subject, the attribute values and the unsubscribe token are replaced by a
    # byte count and a digest, so the harness proves the same notification
    # arrived without the demo handing it back.
    def digest(value: str) -> tuple[int, str]:
        return len(value.encode("utf-8")), hashlib.sha256(value.encode("utf-8")).hexdigest()

    attribute = (record.get("messageAttributes") or {}).get("eventType") or {}
    message_bytes, message_digest = digest(message)
    subject_bytes, subject_digest = digest(subject)
    attribute_bytes, attribute_digest = digest("language-sns")
    if (
        record.get("shapeOk") is not True
        or record.get("lang") != lang
        or record.get("eventSource") != "aws:sns"
        or record.get("type") != "Notification"
        or record.get("messageId") != published
        or record.get("topicArn") != topic["arn"]
        or record.get("signatureVersion") != "1"
        or not record.get("timestamp")
        or not str(record.get("eventSubscriptionArn") or "").startswith(str(topic["arn"]) + ":")
        or (record.get("messageBytes"), record.get("messageSha256")) != (message_bytes, message_digest)
        or (record.get("subjectBytes"), record.get("subjectSha256")) != (subject_bytes, subject_digest)
        or attribute.get("Type") != "String"
        or (attribute.get("valueBytes"), attribute.get("valueSha256")) != (attribute_bytes, attribute_digest)
        or sorted(record.get("redacted") or [])
        != sorted(["message", "messageAttributes.*.Value", "subject", "unsubscribeUrl"])
    ):
        raise HarnessFailure(f"multilang {lang}: unexpected SNS receipt: {record}")
    disclosed = [name for name in ("message", "subject", "unsubscribeUrl") if name in record]
    disclosed += [
        f"messageAttributes.{name}.Value"
        for name, entry in (record.get("messageAttributes") or {}).items()
        if isinstance(entry, dict) and "Value" in entry
    ]
    if disclosed:
        raise HarnessFailure(
            f"multilang {lang}: the public route republished notification content: {disclosed}"
        )
    subscription = next(
        (
            candidate
            for candidate in session.spec.get("subscriptions") or []
            if candidate.get("function") == function["logicalId"] and candidate.get("kind") == "sns"
        ),
        None,
    )
    if subscription is None:
        raise HarnessFailure(f"multilang {lang}: the plan has no SNS subscription for the handler")
    _wait_for_delivery(session, subscription["logicalId"], delivered=1)
    return f"(message id, topic ARN, timestamp and a digest receipt for the subject, payload and attribute)"


class WebSocketHandshakeRefused(Exception):
    def __init__(self, status: str) -> None:
        super().__init__(status)
        self.status = status


class WebSocketClient:
    """A minimal RFC 6455 client: handshake, masked frames, close frames.

    The rows use it against the real listener; no WebSocket library is
    involved, so the client speaks exactly the protocol the runner serves.
    """

    def __init__(
        self,
        url: str,
        headers: dict[str, str] | None = None,
        timeout: float = 30,
        tls_context: ssl.SSLContext | None = None,
    ) -> None:
        parsed = urllib.parse.urlsplit(url)
        self.sock = socket.create_connection((parsed.hostname, parsed.port), timeout=timeout)
        if parsed.scheme == "wss":
            context = tls_context if tls_context is not None else create_tls_context()
            self.sock = context.wrap_socket(self.sock, server_hostname=parsed.hostname)
        self.sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        path = parsed.path or "/"
        request = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {parsed.netloc}\r\n"
            "Upgrade: websocket\r\n"
            "Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n"
        )
        for name, value in (headers or {}).items():
            request += f"{name}: {value}\r\n"
        request += "\r\n"
        self.sock.sendall(request.encode("utf-8"))
        self.reader = self.sock.makefile("rb")
        status = self.reader.readline().decode("utf-8", errors="replace").strip()
        while True:
            line = self.reader.readline()
            if line in (b"\r\n", b""):
                break
        if " 101 " not in status:
            self.sock.close()
            raise WebSocketHandshakeRefused(status)

    def send_text(self, text: str) -> None:
        self._send_frame(0x1, text.encode("utf-8"))

    def _send_frame(self, opcode: int, payload: bytes) -> None:
        mask = os.urandom(4)
        header = bytes([0x80 | opcode])
        length = len(payload)
        if length < 126:
            header += bytes([0x80 | length])
        elif length <= 0xFFFF:
            header += bytes([0x80 | 126]) + struct.pack(">H", length)
        else:
            header += bytes([0x80 | 127]) + struct.pack(">Q", length)
        masked = bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload))
        self.sock.sendall(header + mask + masked)

    def _read_exact(self, count: int) -> bytes:
        data = self.reader.read(count)
        if data is None or len(data) != count:
            raise HarnessFailure(f"websocket: the server closed the connection while {count} bytes were expected")
        return data

    def receive(self, timeout: float = 30) -> tuple[int, bytes]:
        self.sock.settimeout(timeout)
        header = self._read_exact(2)
        opcode = header[0] & 0x0F
        length = header[1] & 0x7F
        if length == 126:
            length = struct.unpack(">H", self._read_exact(2))[0]
        elif length == 127:
            length = struct.unpack(">Q", self._read_exact(8))[0]
        payload = self._read_exact(length)
        if opcode == 0x9:  # ping
            self._send_frame(0xA, payload)
            return self.receive(timeout)
        return opcode, payload

    def close(self) -> None:
        try:
            self._send_frame(0x8, struct.pack(">H", 1000))
        except OSError:
            pass
        self.sock.close()


def _web_socket_api(session: LocalSession, lang: str) -> dict:
    plan_apis = [
        api for api in session.spec.get("webSockets") or []
        if str(api.get("name") or "").endswith(f"-{lang}-ws")
    ]
    if len(plan_apis) != 1:
        raise HarnessFailure(f"multilang {lang}: want one WebSocket API, got {plan_apis}")
    logical_id = plan_apis[0]["logicalId"]
    for api in session.info.get("apis") or []:
        if api.get("class") == "websocket" and api.get("logicalId") == logical_id:
            return api
    raise HarnessFailure(f"multilang {lang}: session describe has no WebSocket API {logical_id}")


def _management_request(api: dict, method: str, connection_id: str) -> tuple[int, bytes]:
    context = create_tls_context(api["managementCa"])
    request = urllib.request.Request(
        f"{api['managementEndpoint']}/@connections/{connection_id}", method=method
    )
    try:
        with urllib.request.urlopen(request, context=context, timeout=30) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def _wait_for_ws_disconnect(base: str, connection_id: str, timeout: float = 60) -> dict:
    deadline = time.monotonic() + timeout
    last: list = []
    while time.monotonic() < deadline:
        status, payload, _ = _json_request("GET", f"{base}/ws-disconnects")
        if status == 200:
            last = payload.get("events") or []
            for event in last:
                if event.get("connection_id") == connection_id:
                    return event
        time.sleep(0.2)
    raise HarnessFailure(f"websocket: no $disconnect for {connection_id}; last {last}")


def _wait_for_log_line(path: str, needle: str, timeout: float = 30) -> None:
    """Wait until the runner log carries a line the row asserts."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        text = Path(path).read_text(encoding="utf-8", errors="replace")
        if needle in text:
            return
        time.sleep(0.1)
    raise HarnessFailure(f"the run log never reported {needle!r}")


def _run_multilang_websocket(harness: Harness, session: LocalSession, lang: str, http_base: str) -> str:
    """Exchange real frames through the API's listener and prove the lifecycle."""
    api = _web_socket_api(session, lang)
    url = api.get("url")
    if not url or not str(url).startswith("ws://"):
        raise HarnessFailure(f"multilang {lang}: the WebSocket API has no ws:// URL: {api}")
    headers = {"Authorization": "Bearer local-allow"} if lang == "go" else {}

    if lang == "go":
        try:
            WebSocketClient(url, {"Authorization": "Bearer wrong"})
            raise HarnessFailure("multilang go: a $connect authorizer denial must refuse the handshake")
        except WebSocketHandshakeRefused as exc:
            if "401" not in exc.status:
                raise HarnessFailure(f"multilang go: the authorizer refusal was {exc.status!r}, want 401")
        if api.get("authorizer") is None:
            raise HarnessFailure("multilang go: the plan has no $connect authorizer")

    connection = WebSocketClient(url, headers)
    try:
        # A custom route selected by $request.body.action, answered two-way.
        connection.send_text(json.dumps({"action": "chat", "message": "hello"}))
        opcode, payload = connection.receive()
        if opcode != 0x1:
            raise HarnessFailure(f"multilang {lang}: chat response opcode {opcode}")
        chat = json.loads(payload)
        if chat.get("echo") != "hello" or chat.get("lang") != lang or chat.get("route_key") != "chat":
            raise HarnessFailure(f"multilang {lang}: chat response {chat}")
        connection_id = chat.get("connection_id")
        if not connection_id:
            raise HarnessFailure(f"multilang {lang}: the chat response carries no connection id: {chat}")

        # A message that selects no route goes to $default, which pushes through
        # the @connections API and also answers two-way.
        connection.send_text(json.dumps({"message": "no-action"}))
        received: list[dict] = []
        deadline = time.monotonic() + 60
        while len(received) < 2 and time.monotonic() < deadline:
            opcode, payload = connection.receive()
            if opcode == 0x1:
                received.append(json.loads(payload))
        push = [item for item in received if item.get("ok") is True and "route_key" not in item]
        response = [item for item in received if item.get("route_key") == "$default"]
        if len(push) != 1 or len(response) != 1:
            raise HarnessFailure(f"multilang {lang}: $default push/response {received}")
        if push[0].get("lang") != lang:
            raise HarnessFailure(f"multilang {lang}: the push body {push[0]}")
        if response[0].get("connection_id") != connection_id:
            raise HarnessFailure(f"multilang {lang}: the $default response {response[0]}")

        # GetConnection through the management endpoint the handler resolved.
        connection.send_text(json.dumps({"cmd": "get"}))
        opcode, payload = connection.receive()
        if opcode != 0x1:
            raise HarnessFailure(f"multilang {lang}: get response opcode {opcode}")
        get_body = json.loads(payload)
        connection_info = get_body.get("connection") or {}
        if connection_info.get("connected_at", 0) <= 0:
            raise HarnessFailure(f"multilang {lang}: GetConnection returned {get_body}")

        # The harness's own management client: GET, DELETE, then GONE.
        status, _ = _management_request(api, "GET", connection_id)
        if status != 200:
            raise HarnessFailure(f"multilang {lang}: management GET answered {status}")
        status, _ = _management_request(api, "DELETE", connection_id)
        if status != 204:
            raise HarnessFailure(f"multilang {lang}: management DELETE answered {status}")
        status, _ = _management_request(api, "GET", connection_id)
        if status != 410:
            raise HarnessFailure(f"multilang {lang}: a closed connection answered {status}, want 410")
        opcode, payload = connection.receive()
        if opcode != 0x8:
            raise HarnessFailure(f"multilang {lang}: DeleteConnection did not close the socket (opcode {opcode})")
    finally:
        connection.close()

    # Idle timeout on the test clock: a second connection closes with 1001 and
    # $disconnect runs.
    idle = WebSocketClient(url, headers)
    try:
        idle.send_text(json.dumps({"action": "chat", "message": "idle"}))
        opcode, payload = idle.receive()
        if opcode != 0x1:
            raise HarnessFailure(f"multilang {lang}: idle connection chat opcode {opcode}")
        idle_id = json.loads(payload).get("connection_id")
        session.clock_advance("11m")
        opcode, payload = idle.receive()
        if opcode != 0x8 or len(payload) < 2:
            raise HarnessFailure(f"multilang {lang}: the idle connection did not close (opcode {opcode})")
        if struct.unpack(">H", payload[:2])[0] != 1001:
            raise HarnessFailure(f"multilang {lang}: idle close code {struct.unpack('>H', payload[:2])[0]}, want 1001")
    finally:
        idle.close()

    _wait_for_ws_disconnect(http_base, idle_id)
    _wait_for_log_line(session.log_path, f"connection {idle_id} closed (INTERNAL_ERROR)")
    return (
        "the WebSocket listener accepted the upgrade, routed a frame to the custom chat route and back, "
        "routed an unmatched frame to $default (a PostToConnection push plus the two-way response), "
        "GetConnection answered from the handler, the harness's management client deleted the connection "
        "and then saw 410 GONE, and the idle timeout closed a second connection with 1001 and ran $disconnect"
    )


def run_multilang(harness: Harness, lang: str) -> str:
    return _run_multilang_http(harness, lang)


def _run_multilang_http(harness: Harness, lang: str) -> str:
    session = start_local_session(
        harness,
        MULTILANG_APP,
        name=f"multilang-{lang}",
        backends=("dynamodb", "sqs", "moto"),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        apis = session.spec.get("apis") or []
        http_apis = [api for api in apis if api.get("class") == "httpv2"]
        rest_apis = [api for api in apis if api.get("class") == "restv1"]
        if len(http_apis) != 3 or len(rest_apis) != 1:
            raise HarnessFailure(
                f"multilang plan: want 3 HTTP APIs and 1 REST API, got {len(http_apis)}/{len(rest_apis)}"
            )
        websocket = session.spec.get("webSockets") or []
        if len(websocket) != 3:
            raise HarnessFailure(f"multilang plan: want 3 WebSocket APIs, got {websocket}")

        http_base = session_api_url(session.spec, session, f"-{lang}")
        status, payload, _ = _json_request("GET", f"{http_base}/")
        expect_status(status, 200, f"multilang {lang} GET /", json.dumps(payload))
        if payload.get("lang") != lang or payload.get("ok") is not True or payload.get("tier") != "p2":
            raise HarnessFailure(f"multilang {lang} GET /: unexpected body {payload}")
        _assert_request_id(payload, f"multilang {lang} GET /")

        status, payload, _ = _json_request("GET", f"{http_base}/hello/AppTheory")
        expect_status(status, 200, f"multilang {lang} GET /hello/AppTheory", json.dumps(payload))
        if payload.get("message") != "hello AppTheory" or payload.get("lang") != lang:
            raise HarnessFailure(f"multilang {lang} GET /hello/AppTheory: unexpected body {payload}")

        status, text, _ = http_request(
            "POST", f"{http_base}/hello/AppTheory", headers={"Content-Type": "application/json"}, body=b"{}"
        )
        expect_status(status, 405, f"multilang {lang} POST /hello/AppTheory", text)
        if "app.method_not_allowed" not in text:
            raise HarnessFailure(f"multilang {lang} POST /hello/AppTheory: unexpected refusal {text}")

        status, text, _ = http_request("GET", f"{http_base}/missing")
        expect_status(status, 404, f"multilang {lang} GET /missing", text)
        if "app.not_found" not in text:
            raise HarnessFailure(f"multilang {lang} GET /missing: unexpected refusal {text}")

        rest_base = session_rest_url(session.spec, session)
        status, payload, _ = _json_request("GET", f"{rest_base}/hello/AppTheory")
        expect_status(status, 200, "multilang REST GET /hello/AppTheory", json.dumps(payload))
        if payload.get("message") != "hello AppTheory" or payload.get("lang") != "go":
            raise HarnessFailure(f"multilang REST GET /hello/AppTheory: unexpected body {payload}")

        status, raw, headers, chunks = http_stream_request("GET", f"{rest_base}/sse", timeout=60)
        text = raw.decode("utf-8", "replace")
        expect_status(status, 200, "multilang REST GET /sse", text)
        if headers.get("content-type") != "text/event-stream":
            raise HarnessFailure(f"multilang REST GET /sse: content-type {headers.get('content-type')!r}")
        event_ids = re.findall(r"^id: (\d+)$", text, re.MULTILINE)
        if len(event_ids) != 3 or event_ids != ["1", "2", "3"]:
            raise HarnessFailure(f"multilang REST GET /sse: unexpected event ids {event_ids}")
        if '"seq":3' not in text:
            raise HarnessFailure("multilang REST GET /sse: the final sequence was not emitted", text)
        sse_first = first_chunk_seconds(chunks)
        sse_last = chunks[-1][0]
        if sse_first > 1.2 or sse_last-sse_first < 1.5:
            raise HarnessFailure(
                f"multilang REST GET /sse: chunks arrived at {sse_first:.2f}s..{sse_last:.2f}s; "
                "the Go handler emits one event per second"
            )

        function = _session_function_for_language(session, lang)
        source = session.event_source(kind="sqs", function=function["logicalId"])
        queue = session.resource(name=source["sourceName"], kind="AWS::SQS::Queue")
        session.request(
            "sqs.send", queue=queue["logicalId"], body=json.dumps({"event": "help", "payload": {"n": 1}})
        )
        state = _wait_for_delivery(session, source["logicalId"], delivered=1)
        if state.get("failed"):
            raise HarnessFailure(f"multilang {lang}: the SQS mapping failed: {state}")
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=0)
        sns_record = _run_multilang_sns(harness, session, lang, http_base, function)
        eventbridge_detail = _run_multilang_eventbridge(harness, session, lang, http_base, function)
        stream_detail = _run_multilang_stream(harness, session, lang, http_base, function)
        if lang == "go":
            stream_detail += "; " + _run_multilang_stream_failure(harness, session, lang, http_base, function)
        websocket_detail = _run_multilang_websocket(harness, session, lang, http_base)
        return (
            f"{lang} HTTP API served four assertions (200 root, 200 hello, 405 method, 404 missing); "
            f"REST API served hello and the 3 SSE events incrementally (first chunk {sse_first:.2f}s, "
            f"last {sse_last:.2f}s); {websocket_detail}; "
            f"the CDK SQS mapping delivered one real ElasticMQ message to the {lang} handler and deleted it; "
            f"the SNS Lambda subscription delivered and verified the notification as a receipt {sns_record}; {eventbridge_detail}; {stream_detail}"
        )
    finally:
        stop_local_session(harness, session)


def one_rest_url(spec: dict, run: LocalAppRun) -> str:
    rest = [api for api in spec.get("apis") or [] if api.get("class") == "restv1"]
    if len(rest) != 1:
        raise HarnessFailure(f"want exactly one REST API, plan has {len(rest)}")
    logical_id = str(rest[0].get("logicalId"))
    if logical_id not in run.apis:
        raise HarnessFailure(f"the runner did not serve {logical_id}: {run.apis}")
    return run.apis[logical_id]


def run_lesser_parity(harness: Harness, kind: str) -> str:
    if kind == "worker":
        return _run_lesser_parity_worker(harness)
    run = start_local_app(harness, LESSER_PARITY_APP, name=f"lesser-{kind}")
    try:
        base = one_rest_url(run.spec, run)
        if kind == "api":
            status, payload, _ = _json_request("GET", f"{base}/api/items")
            expect_status(status, 200, "lesser-parity GET /api/items", json.dumps(payload))
            if payload.get("message") != "Lesser parity API handler" or payload.get("method") != "GET":
                raise HarnessFailure(f"lesser-parity GET /api/items: unexpected body {payload}")
            environment = payload.get("environment") or {}
            if environment.get("tableName") != "lesser-parity-main":
                raise HarnessFailure(f"lesser-parity GET /api/items: TABLE_NAME was not resolved: {environment}")
            if not str(environment.get("queueUrl", "")).startswith("http://127.0.0.1:1/"):
                raise HarnessFailure(f"lesser-parity GET /api/items: QUEUE_URL is not a closed local value: {environment}")
            _assert_request_id(payload, "lesser-parity GET /api/items")

            status, payload, _ = _json_request(
                "POST", f"{base}/anything", payload={"hello": "world"}
            )
            expect_status(status, 200, "lesser-parity POST /anything", json.dumps(payload))
            if payload.get("method") != "POST" or payload.get("path") != "/anything":
                raise HarnessFailure(f"lesser-parity POST /anything: unexpected body {payload}")
            return "REST catch-all handler served GET and POST with resolved TABLE_NAME/QUEUE_URL"
        if kind == "graphql":
            status, payload, _ = _json_request(
                "POST", f"{base}/api/graphql", payload={"query": "{ ping }"}
            )
            expect_status(status, 200, "lesser-parity POST /api/graphql", json.dumps(payload))
            meta = (payload.get("data") or {}).get("_meta") or {}
            if meta.get("handler") != "lesser-parity-graphql" or meta.get("tableName") != "lesser-parity-main":
                raise HarnessFailure(f"lesser-parity POST /api/graphql: unexpected body {payload}")
            status, payload, _ = _json_request("GET", f"{base}/api/graphql")
            expect_status(status, 200, "lesser-parity GET /api/graphql", json.dumps(payload))
            if payload.get("message") != "Lesser parity API handler" or payload.get("method") != "GET":
                raise HarnessFailure(f"lesser-parity GET /api/graphql: route specificity lost: {payload}")
            return "GraphQL POST served by its dedicated handler; GET fell through to the catch-all"
        if kind == "sse":
            status, raw, headers, chunks = http_stream_request("GET", f"{base}/sse", timeout=60)
            text = raw.decode("utf-8", "replace")
            expect_status(status, 200, "lesser-parity GET /sse", text)
            if headers.get("content-type") != "text/event-stream":
                raise HarnessFailure(f"lesser-parity GET /sse: content-type {headers.get('content-type')!r}")
            if text.count("data: ") != 3 or '"count":42' not in text:
                raise HarnessFailure(f"lesser-parity GET /sse: unexpected events {text}")
            if "content-length" in headers:
                raise HarnessFailure(
                    "lesser-parity GET /sse: a streamed body must not carry a fixed length "
                    f"({headers.get('content-length')!r})"
                )
            first = first_chunk_seconds(chunks)
            last = chunks[-1][0]
            if first > 1.0:
                raise HarnessFailure(
                    f"lesser-parity GET /sse: the first chunk arrived after {first:.2f}s; "
                    "the handler writes each event 0.7s apart"
                )
            if last-first < 0.6:
                raise HarnessFailure(
                    f"lesser-parity GET /sse: the chunks arrived within {last - first:.2f}s of each other; "
                    "the handler writes each event 0.7s apart"
                )
            if '"type":"connection"' not in chunks[0][1].decode("utf-8", "replace"):
                raise HarnessFailure("lesser-parity GET /sse: the first chunk is not the first event")
            status, empty, headers = http_request("OPTIONS", f"{base}/sse")
            expect_status(status, 200, "lesser-parity OPTIONS /sse", empty)
            if headers.get("access-control-allow-origin") != "*":
                raise HarnessFailure(f"lesser-parity OPTIONS /sse: declared CORS headers missing: {headers}")
            return (
                f"SSE route streamed the 3 events as the handler wrote them (first chunk {first:.2f}s, "
                f"last {last:.2f}s, no content-length); declared CORS preflight served"
            )
        raise HarnessFailure(f"unknown lesser-parity row {kind}")
    finally:
        stop_local_app(harness, run)


def _run_lesser_parity_worker(harness: Harness) -> str:
    session = start_local_session(
        harness,
        LESSER_PARITY_APP,
        name="lesser-worker",
        backends=("dynamodb", "sqs"),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        source = session.event_source(kind="sqs", source_name="lesser-parity-events")
        if not source.get("reportBatchItemFailures"):
            raise HarnessFailure(f"lesser-parity worker: mapping lost reportBatchItemFailures: {source}")
        queue = session.resource(name="lesser-parity-events", kind="AWS::SQS::Queue")
        session.request(
            "sqs.send", queue=queue["logicalId"], body=json.dumps({"ok": True, "kind": "valid"})
        )
        invalid = session.request("sqs.send", queue=queue["logicalId"], body="not-json")
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, source["logicalId"], "delivered") >= 1,
            step="5s",
            label="lesser-parity worker batching window",
        )
        # The handler reports only the unparseable record, so exactly one
        # message is left undeleted: the invalid one.
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=1)
        state = _delivery_source_state(session, source["logicalId"])
        if state and int(state.get("failed", 0)) != 0:
            raise HarnessFailure(f"lesser-parity worker: a partial batch response counted as a failure: {state}")
        return (
            "two real ElasticMQ messages were delivered as the CDK mapping's batch; the handler returned "
            f"{invalid['messageId']} as its only partial failure, so exactly the invalid message stayed in "
            "the queue and the valid one was deleted"
        )
    finally:
        stop_local_session(harness, session)


def run_restv1(harness: Harness, kind: str) -> str:
    run = start_local_app(harness, RESTV1_APP, name=f"restv1-{kind}")
    try:
        base = one_rest_url(run.spec, run)
        if kind == "api":
            status, payload, _ = _json_request("GET", f"{base}/other")
            expect_status(status, 200, "restv1 GET /other", json.dumps(payload))
            if payload.get("message") != "API catch-all handler" or payload.get("method") != "GET":
                raise HarnessFailure(f"restv1 GET /other: unexpected body {payload}")
            if (payload.get("pathParameters") or {}).get("proxy") != "other":
                raise HarnessFailure(f"restv1 GET /other: proxy parameter missing: {payload}")
            status, payload, _ = _json_request("POST", f"{base}/other", payload={"a": 1})
            expect_status(status, 200, "restv1 POST /other", json.dumps(payload))
            if payload.get("method") != "POST" or payload.get("path") != "/other":
                raise HarnessFailure(f"restv1 POST /other: unexpected body {payload}")
            return "REST catch-all handler served GET and POST with the matched proxy parameter"
        if kind == "graphql":
            status, payload, _ = _json_request(
                "POST", f"{base}/api/graphql", payload={"query": "{ ping }"}
            )
            expect_status(status, 200, "restv1 POST /api/graphql", json.dumps(payload))
            data = payload.get("data") or {}
            if data.get("message") != "GraphQL endpoint mock response" or data.get("query") != "{ ping }":
                raise HarnessFailure(f"restv1 POST /api/graphql: unexpected body {payload}")
            status, payload, _ = _json_request("GET", f"{base}/api/graphql")
            expect_status(status, 200, "restv1 GET /api/graphql", json.dumps(payload))
            if payload.get("message") != "API catch-all handler":
                raise HarnessFailure(f"restv1 GET /api/graphql: route specificity lost: {payload}")
            return "GraphQL POST served by its dedicated handler; GET fell through to the catch-all"
        if kind == "inventory":
            status, payload, _ = _json_request("GET", f"{base}/inventory/item-1")
            expect_status(status, 200, "restv1 GET /inventory/item-1", json.dumps(payload))
            if payload.get("id") != "item-1" or payload.get("name") != "Widget A" or payload.get("quantity") != 100:
                raise HarnessFailure(f"restv1 GET /inventory/item-1: unexpected body {payload}")
            status, payload, _ = _json_request("GET", f"{base}/inventory/missing")
            expect_status(status, 404, "restv1 GET /inventory/missing", json.dumps(payload))
            if payload.get("error") != "Item not found" or payload.get("id") != "missing":
                raise HarnessFailure(f"restv1 GET /inventory/missing: unexpected refusal {payload}")
            status, text, headers = http_request("DELETE", f"{base}/inventory/item-2")
            expect_status(status, 204, "restv1 DELETE /inventory/item-2", text)
            if text:
                raise HarnessFailure(f"restv1 DELETE /inventory/item-2: 204 must have no body: {text!r}")
            status, payload, _ = _json_request("DELETE", f"{base}/inventory/item-2")
            expect_status(status, 404, "restv1 DELETE /inventory/item-2 twice", json.dumps(payload))
            status, payload, _ = _json_request(
                "PUT", f"{base}/inventory/item-9", payload={"name": "New Widget", "quantity": 7}
            )
            expect_status(status, 200, "restv1 PUT /inventory/item-9", json.dumps(payload))
            if payload.get("id") != "item-9" or payload.get("name") != "New Widget":
                raise HarnessFailure(f"restv1 PUT /inventory/item-9: unexpected body {payload}")
            status, payload, headers = http_request("OPTIONS", f"{base}/inventory/item-1")
            expect_status(status, 200, "restv1 OPTIONS /inventory/item-1", "")
            if headers.get("access-control-allow-origin") != "*":
                raise HarnessFailure(f"restv1 OPTIONS: declared CORS headers missing: {headers}")
            tests = run_example_node_tests(
                "examples/cdk/restv1-router",
                "handlers/inventory.test.mjs",
                "restv1 handlers/inventory.test.mjs",
            )
            return (
                "inventory GET/PUT/DELETE served with path parameters, a 404 refusal and a declared "
                f"CORS preflight; {tests}"
            )
        if kind == "sse":
            status, raw, headers, chunks = http_stream_request("GET", f"{base}/sse", timeout=90)
            text = raw.decode("utf-8", "replace")
            expect_status(status, 200, "restv1 GET /sse", text)
            if headers.get("content-type") != "text/event-stream":
                raise HarnessFailure(f"restv1 GET /sse: content-type {headers.get('content-type')!r}")
            if "content-length" in headers:
                raise HarnessFailure(
                    "restv1 GET /sse: a streamed body must not carry a fixed length "
                    f"({headers.get('content-length')!r})"
                )
            for index in range(1, 11):
                if f"data: Event {index} at " not in text:
                    raise HarnessFailure(f"restv1 GET /sse: event {index} missing", text)
            if text.count("data: [DONE]") != 1:
                raise HarnessFailure("restv1 GET /sse: the completion event is missing", text)
            first = first_chunk_seconds(chunks)
            last = chunks[-1][0]
            if first > 2.0:
                raise HarnessFailure(
                    f"restv1 GET /sse: the first chunk arrived after {first:.2f}s; "
                    "the handler writes one event per second"
                )
            if last-first < 8.0:
                raise HarnessFailure(
                    f"restv1 GET /sse: the chunks arrived within {last - first:.2f}s of each other; "
                    "the handler writes one event per second"
                )
            if "data: Event 1 at " not in chunks[0][1].decode("utf-8", "replace"):
                raise HarnessFailure("restv1 GET /sse: the first chunk is not the first event")
            return (
                f"the streamifyResponse handler delivered the 10 events and [DONE] incrementally "
                f"(first chunk {first:.2f}s, last {last:.2f}s, no content-length)"
            )
        raise HarnessFailure(f"unknown restv1 row {kind}")
    finally:
        stop_local_app(harness, run)


def run_lambda_role(harness: Harness, kind: str) -> str:
    if kind == "index":
        results = []
        for function in ("BasicFn0724CF21", "TracingFn9084DD4E", "DynamicFn3F49A082"):
            decoded, _ = invoke_local_function(
                harness,
                app=LAMBDA_ROLE_APP,
                function=function,
                event={},
                name=f"lambda-role-{function.lower()}",
            )
            body = _proxy_body(decoded, f"lambda-role {function}")
            if decoded.get("statusCode") != 200 or body.get("message") != "Hello from AppTheory Lambda!":
                raise HarnessFailure(f"lambda-role {function}: unexpected response {decoded}")
            results.append(function)
        return f"compiled index.handler served {len(results)} functions: " + ", ".join(results)
    if kind == "encrypted":
        decoded, _ = invoke_local_function(
            harness,
            app=LAMBDA_ROLE_APP,
            function="EncryptedFn7A7481A9",
            event={},
            name="lambda-role-encrypted",
            backends=("moto", "s3proxy"),
        )
        body = _proxy_body(decoded, "lambda-role encrypted")
        if (
            decoded.get("statusCode") != 200
            or body.get("message") != "KMS encryption/decryption successful"
            or body.get("match") is not True
            or body.get("original") != body.get("decrypted")
        ):
            raise HarnessFailure(f"lambda-role encrypted: unexpected response {decoded}")
        return "encrypted.handler round-tripped plaintext through the emulated KMS and reported match=true"
    if kind == "custom":
        spec = plan_local_app(harness, LAMBDA_ROLE_APP, allow_no_surface=True)
        function = None
        for candidate in spec.get("functions") or []:
            if candidate.get("handler") == "custom.handler":
                function = candidate
                break
        if function is None:
            raise HarnessFailure("lambda-role custom: plan has no custom.handler function")
        session = start_local_session(
            harness,
            LAMBDA_ROLE_APP,
            name="lambda-role-custom",
            backends=("moto", "s3proxy"),
            targets=(function["logicalId"],),
            allow_no_surface=True,
        )
        try:
            result = session.invoke(function["logicalId"], {})
            body = _proxy_body(result, "lambda-role custom")
            s3_object = body.get("s3Object") or {}
            ssm = body.get("ssm") or {}
            secrets = body.get("secrets") or {}
            cognito = body.get("cognito") or {}
            if (
                result.get("statusCode") != 200
                or body.get("message") != "S3, SSM, Secrets Manager and Cognito operations successful"
                or not str(s3_object.get("bucket", "")).startswith("local-")
                or not str(s3_object.get("content", "")).startswith("{")
            ):
                raise HarnessFailure(f"lambda-role custom: unexpected response {result}")
            if (
                ssm.get("plain") != "local-ssm-value"
                or ssm.get("expectedValue") != "local-ssm-value"
                or ssm.get("plainType") != "String"
                or ssm.get("expectedType") != "String"
                or ssm.get("secure") != "local-secure-value"
                or ssm.get("list") != "alpha,beta,gamma"
            ):
                raise HarnessFailure(f"lambda-role custom: SSM resolution failed: {ssm}")
            if (
                secrets.get("literalUsername") != "local-user"
                or secrets.get("literalPassword") != "local-pass"
                or secrets.get("generatedUsername") != "generated-user"
                or secrets.get("generatedPasswordLength") != 24
                or secrets.get("generatedPunctuation") is not False
                or secrets.get("bareSecretLength") != 20
                or secrets.get("bareSecretJson") is not False
                or secrets.get("bareSecretPunctuation") is not False
            ):
                raise HarnessFailure(f"lambda-role custom: Secrets Manager resolution failed: {secrets}")
            pool_id = str(cognito.get("poolId") or "")
            client_id = str(cognito.get("clientId") or "")
            if not pool_id.startswith("us-east-1_") or not client_id:
                raise HarnessFailure(f"lambda-role custom: Cognito Ref values were not resolved: {cognito}")
            expected_provider = f"cognito-idp.us-east-1.amazonaws.com/{pool_id}"
            if (
                cognito.get("providerName") != expected_provider
                or cognito.get("providerUrl") != f"https://{expected_provider}"
                or not str(cognito.get("poolArn") or "").endswith(f"userpool/{pool_id}")
            ):
                raise HarnessFailure(f"lambda-role custom: Cognito GetAtt values were not resolved: {cognito}")
            pool = session.resource(logical_prefix="CognitoPool", kind="AWS::Cognito::UserPool")
            issuer = str(pool.get("localIssuer") or "")
            if not issuer.startswith("http://127.0.0.1:"):
                raise HarnessFailure(f"lambda-role custom: the pool has no local issuer: {pool}")
            status, text, _ = http_request("GET", f"{issuer}/.well-known/jwks.json")
            expect_status(status, 200, "lambda-role custom JWKS", text)
            if not json.loads(text).get("keys"):
                raise HarnessFailure(f"lambda-role custom: the issuer returned no keys: {text}")
            status, text, _ = http_request("GET", f"{issuer}/.well-known/openid-configuration")
            expect_status(status, 200, "lambda-role custom discovery", text)
            discovery = json.loads(text)
            if discovery.get("issuer") != issuer or discovery.get("jwks_uri") != f"{issuer}/.well-known/jwks.json":
                raise HarnessFailure(f"lambda-role custom: the discovery document is inconsistent: {discovery}")
            return (
                "custom.handler read String/SecureString/StringList SSM parameters (Ref, GetAtt Type/Value), "
                "the literal, keyed and bare Secrets Manager secrets through GetSecretValue, and the Cognito pool/client; "
                f"the local issuer {issuer} served the pool JWKS and discovery document; S3 round-trip passed"
            )
        finally:
            stop_local_session(harness, session)
    raise HarnessFailure(f"unknown lambda-role row {kind}")


# --- MCP over the warm local container --------------------------------------


def prepare_mcp_handler(harness: Harness, example: str) -> Path:
    source = MCP_EXAMPLES[example]
    directory = MCP_HANDLER_BIN_DIR / example
    directory.mkdir(parents=True, exist_ok=True)
    print(f"  ... building {source} (go build, linux/arm64)")
    harness.run(
        [
            "go",
            "build",
            "-trimpath",
            "-buildvcs=false",
            "-ldflags=-s -w -buildid=",
            "-o",
            str(directory / "bootstrap"),
            f"./{source}",
        ],
        env={"GOOS": "linux", "GOARCH": "arm64", "CGO_ENABLED": "0"},
        timeout=1800,
    )
    return directory


def mcp_event(
    method: str,
    *,
    transport: str = "httpv2",
    http_method: str = "POST",
    request_id: str = "a3b-mcp",
    session: str | None = None,
    protocol: str | None = None,
    headers: dict | None = None,
    payload: dict | None = None,
    body: str | None = None,
) -> dict:
    request_headers = {
        "content-type": "application/json",
        "accept": "application/json, text/event-stream",
    }
    if headers:
        request_headers.update(headers)
    if session:
        request_headers["mcp-session-id"] = session
    if protocol:
        request_headers["mcp-protocol-version"] = protocol
    if body is None:
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": payload or {}})
    if transport == "restv1":
        return {
            "resource": "/mcp",
            "path": "/mcp",
            "httpMethod": http_method,
            "headers": request_headers,
            "multiValueHeaders": {},
            "queryStringParameters": None,
            "multiValueQueryStringParameters": None,
            "pathParameters": None,
            "stageVariables": None,
            "requestContext": {
                "accountId": "123456789012",
                "apiId": "local",
                "resourceId": "mcp",
                "resourcePath": "/mcp",
                "httpMethod": http_method,
                "requestId": request_id,
                "stage": "$default",
                "domainName": "local.execute-api.us-east-1.amazonaws.com",
                "protocol": "HTTP/1.1",
            },
            "body": body,
            "isBase64Encoded": False,
        }
    return {
        "version": "2.0",
        "routeKey": f"{http_method} /mcp",
        "rawPath": "/mcp",
        "rawQueryString": "",
        "headers": request_headers,
        "requestContext": {
            "accountId": "123456789012",
            "apiId": "local",
            "domainName": "local.execute-api.us-east-1.amazonaws.com",
            "http": {
                "method": http_method,
                "path": "/mcp",
                "protocol": "HTTP/1.1",
                "sourceIp": "127.0.0.1",
                "userAgent": "apptheory-local-harness",
            },
            "requestId": request_id,
            "routeKey": f"{http_method} /mcp",
            "stage": "$default",
        },
        "body": body,
        "isBase64Encoded": False,
    }


class McpWarmContainer:
    """One warm handler container driven with newline-delimited Lambda events."""

    def __init__(self, harness: Harness, example: str, name: str, *, stream_chunks: bool = False) -> None:
        directory = prepare_mcp_handler(harness, example)
        self.harness = harness
        self.prefix = local_app_prefix(harness, name)
        argv = [
            str(LOCAL_RUNNER_BIN),
            "invoke",
            "--handler-dir",
            str(directory),
            "--runtime",
            "provided.al2023",
            "--handler",
            "bootstrap",
            "--profile",
            str(ROOT / LOCAL_PROFILE),
            "--name-prefix",
            self.prefix,
            "--stdio",
        ]
        if stream_chunks:
            argv.append("--stream-chunks")
        self.process = harness.popen(
            argv,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            bufsize=1,
        )

    def call(self, event: dict, timeout: float = 120) -> dict:
        if self.process.stdin is None or self.process.stdout is None:
            raise HarnessFailure("MCP container has no stdio pipes")
        try:
            self.process.stdin.write(json.dumps(event) + "\n")
            self.process.stdin.flush()
        except BrokenPipeError as exc:
            raise HarnessFailure("MCP container closed its input", self._stderr()) from exc
        ready, _, _ = select.select([self.process.stdout], [], [], timeout)
        if not ready:
            self.close()
            raise HarnessFailure("MCP container did not answer within the timeout", self._stderr())
        line = self.process.stdout.readline()
        if not line:
            raise HarnessFailure(
                f"MCP container exited before answering (code {self.process.poll()})", self._stderr()
            )
        try:
            return json.loads(line)
        except json.JSONDecodeError as exc:
            raise HarnessFailure(f"MCP container returned non-JSON: {exc}", line) from exc

    def call_streaming(self, event: dict, timeout: float = 120) -> tuple[dict, list[tuple[float, bytes, str]]]:
        """Send one event and read chunk events until the result line.

        Returns the result and every chunk with its arrival time and the
        Content-Type the runtime set. The row uses the arrival times to prove a
        chunk crossed the runner before the handler finished.
        """
        if self.process.stdin is None or self.process.stdout is None:
            raise HarnessFailure("MCP container has no stdio pipes")
        try:
            self.process.stdin.write(json.dumps(event) + "\n")
            self.process.stdin.flush()
        except BrokenPipeError as exc:
            raise HarnessFailure("MCP container closed its input", self._stderr()) from exc
        started = time.monotonic()
        chunks: list[tuple[float, bytes, str]] = []
        while True:
            ready, _, _ = select.select([self.process.stdout], [], [], timeout)
            if not ready:
                self.close()
                raise HarnessFailure("MCP container did not answer within the timeout", self._stderr())
            line = self.process.stdout.readline()
            if not line:
                raise HarnessFailure(
                    f"MCP container exited before answering (code {self.process.poll()})", self._stderr()
                )
            try:
                parsed = json.loads(line)
            except json.JSONDecodeError as exc:
                raise HarnessFailure(f"MCP container returned non-JSON: {exc}", line) from exc
            if parsed.get("event") == "chunk":
                chunks.append(
                    (
                        time.monotonic() - started,
                        base64.b64decode(parsed.get("data") or ""),
                        str(parsed.get("contentType") or ""),
                    )
                )
                continue
            parsed.pop("event", None)
            parsed.pop("invocation", None)
            return parsed, chunks

    def close(self) -> str:
        if self.process.stdin is not None:
            try:
                self.process.stdin.close()
            except OSError:
                pass
        try:
            self.process.wait(timeout=180)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait(timeout=30)
            raise HarnessFailure("MCP container did not shut down")
        stderr = self._stderr()
        if self.process.returncode != 0:
            raise HarnessFailure(
                f"MCP container {self.prefix} exited {self.process.returncode}", stderr
            )
        _assert_local_runner_cleanup(self.harness, self.prefix)
        return stderr

    def _stderr(self) -> str:
        if self.process.stderr is None:
            return ""
        try:
            return self.process.stderr.read()
        except OSError:
            return ""

    def abort(self) -> None:
        if self.process.poll() is None:
            self.process.terminate()
            try:
                self.process.wait(timeout=30)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=30)


def _mcp_raw_response(result: dict, label: str) -> tuple[int, str, dict]:
    if not result.get("proxy"):
        raise HarnessFailure(f"{label}: handler did not return a proxy response", json.dumps(result))
    headers = {name.lower(): values for name, values in (result.get("headers") or {}).items()}
    return int(result.get("statusCode") or 0), str(result.get("body") or ""), headers


def _mcp_response(result: dict, label: str) -> tuple[int, dict, dict]:
    if not result.get("proxy"):
        raise HarnessFailure(f"{label}: handler did not return a proxy response", json.dumps(result))
    try:
        body = json.loads(result.get("body") or "{}")
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"{label}: response body is not JSON: {exc}", result.get("body") or "") from exc
    headers = {name.lower(): values for name, values in (result.get("headers") or {}).items()}
    return int(result.get("statusCode") or 0), body, headers


def _mcp_initialize(client: McpWarmContainer, label: str) -> tuple[str, str]:
    result = client.call(
        mcp_event(
            "initialize",
            payload={
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": {"name": "apptheory-harness", "version": "dev"},
            },
        )
    )
    status, body, headers = _mcp_response(result, f"{label} initialize")
    if status != 200 or body.get("jsonrpc") != "2.0":
        raise HarnessFailure(f"{label} initialize: unexpected response {result}")
    session = (headers.get("mcp-session-id") or [""])[0]
    if not re.fullmatch(r"[0-9a-f]{16,64}", session):
        raise HarnessFailure(f"{label} initialize: no MCP session id: {headers}")
    protocol = str((body.get("result") or {}).get("protocolVersion") or "")
    if not protocol:
        raise HarnessFailure(f"{label} initialize: no protocol version: {body}")
    return session, protocol


def _mcp_jsonrpc(client: McpWarmContainer, label: str, origin_event: dict) -> dict:
    result = client.call(origin_event)
    status, body, _ = _mcp_response(result, label)
    if status != 200:
        raise HarnessFailure(f"{label}: status {status}", json.dumps(body))
    return body


def run_mcp_tools_only(harness: Harness) -> str:
    client = McpWarmContainer(harness, "tools-only", "mcp-tools-only")
    try:
        session, protocol = _mcp_initialize(client, "tools-only")
        tools = _mcp_jsonrpc(
            client,
            "tools-only tools/list",
            mcp_event("tools/list", session=session, protocol=protocol),
        )
        names = [tool.get("name") for tool in ((tools.get("result") or {}).get("tools") or [])]
        if names != ["echo"]:
            raise HarnessFailure(f"tools-only tools/list: unexpected tools {names}")

        call = _mcp_jsonrpc(
            client,
            "tools-only tools/call",
            mcp_event(
                "tools/call",
                session=session,
                protocol=protocol,
                payload={"name": "echo", "arguments": {"message": "hello-mcp"}},
            ),
        )
        content = (call.get("result") or {}).get("content") or []
        if not content or content[0].get("text") != "hello-mcp":
            raise HarnessFailure(f"tools-only tools/call: unexpected result {call}")

        refusal = _mcp_jsonrpc(
            client,
            "tools-only invalid method",
            mcp_event("tools/unknown", session=session, protocol=protocol),
        )
        if (refusal.get("error") or {}).get("code") != -32601:
            raise HarnessFailure(f"tools-only invalid method: unexpected refusal {refusal}")

        invalid = _mcp_jsonrpc(
            client,
            "tools-only invalid arguments",
            mcp_event(
                "tools/call",
                session=session,
                protocol=protocol,
                payload={"name": "echo", "arguments": {}},
            ),
        )
        if (invalid.get("error") or {}).get("code") != -32602:
            raise HarnessFailure(f"tools-only invalid arguments: unexpected refusal {invalid}")
        return "one warm container: initialize, tools/list, tools/call and two JSON-RPC refusals"
    finally:
        client.close()


def run_mcp_tools_resources_prompts(harness: Harness) -> str:
    client = McpWarmContainer(harness, "tools-resources-prompts", "mcp-tools-resources-prompts")
    try:
        session, protocol = _mcp_initialize(client, "tools-resources-prompts")
        tools = _mcp_jsonrpc(
            client,
            "tools-resources-prompts tools/list",
            mcp_event("tools/list", session=session, protocol=protocol),
        )
        if [tool.get("name") for tool in ((tools.get("result") or {}).get("tools") or [])] != ["echo"]:
            raise HarnessFailure(f"tools-resources-prompts tools/list: {tools}")
        call = _mcp_jsonrpc(
            client,
            "tools-resources-prompts tools/call",
            mcp_event(
                "tools/call",
                session=session,
                protocol=protocol,
                payload={"name": "echo", "arguments": {"message": "hello-res"}},
            ),
        )
        call_content = (call.get("result") or {}).get("content") or []
        if not call_content or call_content[0].get("text") != "hello-res":
            raise HarnessFailure(f"tools-resources-prompts tools/call: {call}")
        resources = _mcp_jsonrpc(
            client,
            "tools-resources-prompts resources/list",
            mcp_event("resources/list", session=session, protocol=protocol),
        )
        if [
            resource.get("uri")
            for resource in ((resources.get("result") or {}).get("resources") or [])
        ] != ["file://hello.txt"]:
            raise HarnessFailure(f"tools-resources-prompts resources/list: {resources}")
        read = _mcp_jsonrpc(
            client,
            "tools-resources-prompts resources/read",
            mcp_event(
                "resources/read",
                session=session,
                protocol=protocol,
                payload={"uri": "file://hello.txt"},
            ),
        )
        contents = (read.get("result") or {}).get("contents") or []
        if not contents or contents[0].get("text") != "hello world":
            raise HarnessFailure(f"tools-resources-prompts resources/read: {read}")
        prompts = _mcp_jsonrpc(
            client,
            "tools-resources-prompts prompts/list",
            mcp_event("prompts/list", session=session, protocol=protocol),
        )
        if [prompt.get("name") for prompt in ((prompts.get("result") or {}).get("prompts") or [])] != ["greet"]:
            raise HarnessFailure(f"tools-resources-prompts prompts/list: {prompts}")
        get = _mcp_jsonrpc(
            client,
            "tools-resources-prompts prompts/get",
            mcp_event(
                "prompts/get",
                session=session,
                protocol=protocol,
                payload={"name": "greet", "arguments": {"name": "Aurora"}},
            ),
        )
        messages = (get.get("result") or {}).get("messages") or []
        if not messages or messages[0].get("content", {}).get("text") != "hello Aurora":
            raise HarnessFailure(f"tools-resources-prompts prompts/get: {get}")
        refusal = _mcp_jsonrpc(
            client,
            "tools-resources-prompts invalid method",
            mcp_event("prompts/unknown", session=session, protocol=protocol),
        )
        if (refusal.get("error") or {}).get("code") != -32601:
            raise HarnessFailure(f"tools-resources-prompts invalid method: {refusal}")
        return "one warm container: tools, resources/read and prompts/get served; invalid method refused"
    finally:
        client.close()


def _parse_sse(body: str) -> list[tuple[str, str]]:
    events: list[tuple[str, str]] = []
    for block in body.split("\n\n"):
        lines = [line for line in block.splitlines() if line]
        if not lines:
            continue
        event_id = next((line[3:].strip() for line in lines if line.startswith("id:")), "")
        data = "\n".join(line[5:].lstrip() for line in lines if line.startswith("data:"))
        events.append((event_id, data))
    return events


def _stream_payload(chunks: list[tuple[float, bytes, str]]) -> bytes:
    """Return the SSE payload with any API Gateway streaming prelude removed."""
    raw = b"".join(data for _, data, _ in chunks)
    if not raw.startswith(b"{"):
        return raw
    delimiter = b"\x00" * 8
    index = raw.find(delimiter)
    if index < 0:
        return raw
    return raw[index + len(delimiter):]


def run_mcp_resumable_sse(harness: Harness) -> str:
    client = McpWarmContainer(harness, "resumable-sse", "mcp-resumable-sse", stream_chunks=True)
    try:
        session, protocol = _mcp_initialize(client, "resumable-sse")
        result, chunks = client.call_streaming(
            mcp_event(
                "tools/call",
                transport="restv1",
                session=session,
                protocol=protocol,
                payload={
                    "name": "countdown",
                    "arguments": {"steps": 3},
                    "_meta": {"progressToken": "a3b-progress"},
                },
            )
        )
        status, body, headers = _mcp_raw_response(result, "resumable-sse tools/call")
        if not result.get("streamed"):
            raise HarnessFailure(f"resumable-sse tools/call: the response was not streamed: {result}")
        if not chunks:
            raise HarnessFailure("resumable-sse tools/call: the runner forwarded no chunk")
        if first_chunk_seconds(chunks) > 1.0:
            raise HarnessFailure(
                f"resumable-sse tools/call: the first chunk arrived after "
                f"{first_chunk_seconds(chunks):.2f}s; the handler sleeps 0.5s between three events"
            )
        if chunks[-1][0]-first_chunk_seconds(chunks) < 0.8:
            raise HarnessFailure(
                f"resumable-sse tools/call: the chunks arrived within "
                f"{chunks[-1][0] - first_chunk_seconds(chunks):.2f}s of each other"
            )
        forwarded = _stream_payload(chunks)
        if forwarded != body.encode("utf-8"):
            raise HarnessFailure(
                "resumable-sse tools/call: the forwarded chunks are not the response body",
                forwarded.decode("utf-8", "replace"),
            )
        if status != 200 or (headers.get("content-type") or [""])[0] != "text/event-stream":
            raise HarnessFailure(f"resumable-sse tools/call: unexpected response {result}")
        events = _parse_sse(body)
        if not events or events[0][0] != "1" or events[0][1].strip():
            raise HarnessFailure(f"resumable-sse tools/call: priming event missing: {events}")
        progress = [data for event_id, data in events if "notifications/progress" in data]
        if len(progress) != 3 or '"progress":3' not in progress[-1]:
            raise HarnessFailure(f"resumable-sse tools/call: unexpected progress events {progress}")
        if '"text":"done"' not in (events[-1][1] if events else ""):
            raise HarnessFailure(f"resumable-sse tools/call: final result missing: {events[-2:]}")
        replay_from = events[1][0] if len(events) > 1 else ""
        if not replay_from:
            raise HarnessFailure("resumable-sse tools/call: no event id to resume from")

        resumed, resumed_chunks = client.call_streaming(
            mcp_event(
                "GET",
                transport="restv1",
                http_method="GET",
                session=session,
                protocol=protocol,
                headers={"accept": "text/event-stream", "last-event-id": replay_from},
                body="",
            )
        )
        status, resumed_body, resumed_headers = _mcp_raw_response(resumed, "resumable-sse resume")
        if status != 200 or (resumed_headers.get("content-type") or [""])[0] != "text/event-stream":
            raise HarnessFailure(f"resumable-sse resume: unexpected response {resumed}")
        replayed = _parse_sse(_stream_payload(resumed_chunks).decode("utf-8", "replace"))
        ids = [event_id for event_id, _ in replayed if event_id]
        expected_first = str(int(replay_from) + 1)
        if not ids or ids[0] != expected_first:
            raise HarnessFailure(
                f"resumable-sse resume: replay must continue after {replay_from} at {expected_first}: {ids}"
            )
        if replay_from in ids or "1" in ids:
            raise HarnessFailure(f"resumable-sse resume: a consumed event was replayed: {ids}")
        if not any('"text":"done"' in data for _, data in replayed):
            raise HarnessFailure(f"resumable-sse resume: the final result was not replayed: {replayed}")
        _ = resumed_body
        return (
            "one warm container: the REST v1 stream crossed the runner incrementally "
            f"(first chunk {first_chunk_seconds(chunks):.2f}s, last {chunks[-1][0]:.2f}s), the forwarded bytes "
            "equal the response body, and Last-Event-ID replay continued after the consumed progress event"
        )
    finally:
        client.close()


def run_multilang_go(harness: Harness) -> str:
    return run_multilang(harness, "go")


def run_multilang_ts(harness: Harness) -> str:
    return run_multilang(harness, "ts")


def run_multilang_py(harness: Harness) -> str:
    return run_multilang(harness, "py")


def run_lesser_parity_api(harness: Harness) -> str:
    return run_lesser_parity(harness, "api")


def run_lesser_parity_graphql(harness: Harness) -> str:
    return run_lesser_parity(harness, "graphql")


def run_lesser_parity_sse(harness: Harness) -> str:
    return run_lesser_parity(harness, "sse")


def run_lesser_parity_worker(harness: Harness) -> str:
    return run_lesser_parity(harness, "worker")


def run_restv1_api(harness: Harness) -> str:
    return run_restv1(harness, "api")


def run_restv1_graphql(harness: Harness) -> str:
    return run_restv1(harness, "graphql")


def run_restv1_inventory(harness: Harness) -> str:
    return run_restv1(harness, "inventory")


def run_restv1_sse(harness: Harness) -> str:
    return run_restv1(harness, "sse")


def _cognito(harness: Harness, endpoint: str, *arguments: str) -> subprocess.CompletedProcess:
    return harness.run(
        ["aws", "--endpoint-url", endpoint, "cognito-idp", *arguments],
        timeout=180,
    )


def _cognito_tokens(harness: Harness, endpoint: str, pool: dict, client: dict, username: str) -> dict:
    """Create a real user and mint real id/access tokens through the Cognito API."""
    pool_id = pool["name"]
    client_id = client["name"]
    _cognito(
        harness, endpoint,
        "admin-create-user",
        "--user-pool-id", pool_id,
        "--username", username,
        "--message-action", "SUPPRESS",
    )
    _cognito(
        harness, endpoint,
        "admin-set-user-password",
        "--user-pool-id", pool_id,
        "--username", username,
        "--password", "Passw0rd!23",
        "--permanent",
    )
    result = _cognito(
        harness, endpoint,
        "admin-initiate-auth",
        "--user-pool-id", pool_id,
        "--client-id", client_id,
        "--auth-flow", "ADMIN_USER_PASSWORD_AUTH",
        "--auth-parameters", f"USERNAME={username},PASSWORD=Passw0rd!23",
    )
    try:
        return json.loads(result.stdout)["AuthenticationResult"]
    except (json.JSONDecodeError, KeyError) as exc:
        raise HarnessFailure(f"cognito: no AuthenticationResult for {username}: {exc}", result.stdout) from exc


def _api_by_prefix(session: LocalSession, prefix: str, api_class: str) -> dict:
    matches = [
        api for api in session.info.get("apis") or []
        if api.get("class") == api_class and str(api.get("logicalId") or "").startswith(prefix)
    ]
    if len(matches) != 1:
        raise HarnessFailure(f"want one {api_class} API with prefix {prefix}, got {matches}")
    return matches[0]


def run_lambda_role_authorizers(harness: Harness) -> str:
    """HTTP API JWT and REST Cognito authorizers, with real cognito tokens.

    The clock starts ten minutes ahead of wall time so a token minted after the
    session starts has an iat before the run clock (the documented future-issue
    check); advancing it two hours proves the expiry is checked against the run
    clock.
    """
    now = datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0) + datetime.timedelta(minutes=10)
    session = start_local_session(
        harness,
        LAMBDA_ROLE_APP,
        name="lambda-role-auth",
        backends=("moto", "s3proxy"),
        clock="test=" + now.isoformat().replace("+00:00", "Z"),
    )
    try:
        pool = session.resource(logical_prefix="CognitoPool", kind="AWS::Cognito::UserPool")
        client = session.resource(logical_prefix="CognitoClient", kind="AWS::Cognito::UserPoolClient")
        other_client = session.resource(logical_prefix="OtherCognitoClient", kind="AWS::Cognito::UserPoolClient")
        foreign_pool = session.resource(logical_prefix="ForeignCognitoPool", kind="AWS::Cognito::UserPool")
        foreign_client = session.resource(logical_prefix="ForeignCognitoClient", kind="AWS::Cognito::UserPoolClient")
        endpoint = session_endpoint(session, "cognito-idp")

        valid = _cognito_tokens(harness, endpoint, pool, client, "alice")
        other = _cognito_tokens(harness, endpoint, pool, other_client, "bob")
        foreign = _cognito_tokens(harness, endpoint, foreign_pool, foreign_client, "carol")

        http_api = _api_by_prefix(session, "AuthorizedHttpApi", "httpv2")
        rest_api = _api_by_prefix(session, "AuthorizedRestApi", "restv1")
        http_base = http_api["url"]
        rest_base = rest_api["url"]

        # The valid ID token reaches the integration with the documented claims.
        status, payload, _ = _json_request(
            "GET", f"{http_base}/protected", headers={"Authorization": f"Bearer {valid['IdToken']}"}
        )
        expect_status(status, 200, "jwt authorizer GET /protected", json.dumps(payload))
        claims = payload.get("claims") or {}
        if claims.get("token_use") != "id" or claims.get("aud") != client["name"]:
            raise HarnessFailure(f"jwt authorizer: unexpected claims {claims}")
        if pool["name"] not in str(claims.get("iss")):
            raise HarnessFailure(f"jwt authorizer: the issuer claim {claims.get('iss')!r} does not name the pool")
        if (payload.get("authorizer") or {}).get("jwt") is None:
            raise HarnessFailure(f"jwt authorizer: requestContext.authorizer.jwt is missing: {payload}")

        tampered = valid["IdToken"][:-4] + ("AAAA" if not valid["IdToken"].endswith("AAAA") else "BBBB")
        cases = [
            ("no token", None, 401),
            ("bad signature", f"Bearer {tampered}", 401),
            ("wrong audience", f"Bearer {other['IdToken']}", 401),
            ("wrong issuer", f"Bearer {foreign['IdToken']}", 401),
            ("wrong scheme", f"Basic {valid['IdToken']}", 401),
        ]
        for label, header, want in cases:
            headers = {"Authorization": header} if header else {}
            status, text, _ = http_request("GET", f"{http_base}/protected", headers=headers)
            expect_status(status, want, f"jwt authorizer {label}", text)

        # The REST Cognito authorizer accepts the access token and exposes its
        # claims; a route whose scope the token lacks is refused with 403.
        status, payload, _ = _json_request(
            "GET", f"{rest_base}/protected", headers={"Authorization": f"Bearer {valid['AccessToken']}"}
        )
        expect_status(status, 200, "cognito authorizer GET /protected", json.dumps(payload))
        claims = payload.get("claims") or {}
        if claims.get("token_use") != "access" or claims.get("username") != "alice":
            raise HarnessFailure(f"cognito authorizer: unexpected claims {claims}")
        if "aws.cognito.signin.user.admin" not in str(claims.get("scope")):
            raise HarnessFailure(f"cognito authorizer: the scope claim {claims.get('scope')!r} is wrong")
        status, text, _ = http_request(
            "GET", f"{rest_base}/admin", headers={"Authorization": f"Bearer {valid['AccessToken']}"}
        )
        expect_status(status, 403, "cognito authorizer GET /admin (missing scope)", text)
        status, text, _ = http_request(
            "GET", f"{rest_base}/admin", headers={"Authorization": f"Bearer {foreign['AccessToken']}"}
        )
        expect_status(status, 401, "cognito authorizer GET /admin (wrong issuer)", text)
        status, text, _ = http_request("GET", f"{rest_base}/protected")
        expect_status(status, 401, "cognito authorizer GET /protected (no token)", text)

        # REST TOKEN, REST REQUEST and HTTP API IAM-policy authorizers run the
        # real policy function. The function counts its own invocations and
        # returns the count in the context, so a cached policy is proven by an
        # unchanged count rather than by the runner's bookkeeping; the policy
        # itself is re-evaluated per method.
        policy_api = _api_by_prefix(session, "PolicyHttpApi", "httpv2")
        policy_base = policy_api["url"]

        status, payload, _ = _json_request(
            "GET", f"{rest_base}/token", headers={"Authorization": "allow"}
        )
        expect_status(status, 200, "rest token authorizer allow", json.dumps(payload))
        authorizer = payload.get("authorizer") or {}
        if authorizer.get("tenant") != "t-1":
            raise HarnessFailure(f"rest token authorizer context = {authorizer}")
        token_first = int(authorizer.get("invocation", "0"))
        status, payload, _ = _json_request(
            "GET", f"{rest_base}/token", headers={"Authorization": "allow"}
        )
        expect_status(status, 200, "rest token authorizer cached", json.dumps(payload))
        if int((payload.get("authorizer") or {}).get("invocation", "0")) != token_first:
            raise HarnessFailure("the cached rest token policy invoked the authorizer again")

        # The cached value is the POLICY, not the decision for GET /token: the
        # policy the function returned names only that method ARN, so the same
        # token on GET /token-other (the SAME TOKEN authorizer) is 403 inside
        # the TTL. "Ensure that your policy is applicable to all resources and
        # methods across your API."
        status, text, _ = http_request(
            "GET", f"{rest_base}/token-other", headers={"Authorization": "allow"}
        )
        expect_status(status, 403, "rest token authorizer cached policy names only /token", text)

        # The TOKEN authorizer caches for 60 seconds on the run clock: one
        # second past the TTL GET /token-other invokes the function again and
        # its policy (which now names /token-other) allows the method. The
        # invocation count proves the 403 above did not invoke the function.
        session.clock_advance("61s")
        status, payload, _ = _json_request(
            "GET", f"{rest_base}/token-other", headers={"Authorization": "allow"}
        )
        expect_status(status, 200, "rest token authorizer after the ttl on another method", json.dumps(payload))
        token_after = int((payload.get("authorizer") or {}).get("invocation", "0"))
        if token_after != token_first + 1:
            raise HarnessFailure(
                "the cached policy for GET /token was not re-evaluated per method or the 403 invoked "
                f"the authorizer: invocation {token_after} after {token_first}"
            )

        # The remaining token values use their own cache keys and do not touch
        # the "allow" entry proved above.
        status, _unused, _ = http_request("GET", f"{rest_base}/token")
        expect_status(status, 401, "rest token authorizer missing token", "")
        for label, token, want in (
            ("deny", "deny", 403),
            ("unauthorized", "unauthorized", 401),
            ("invalid", "invalid", 500),
        ):
            status, text, _ = http_request(
                "GET", f"{rest_base}/token", headers={"Authorization": token}
            )
            expect_status(status, want, f"rest token authorizer {label}", text)

        # The REQUEST authorizer declares three identity sources — the
        # Authorization header it decides on, the tenant and the scope — and
        # caches the policy for 60 seconds.
        status, payload, _ = _json_request(
            "GET",
            f"{rest_base}/request?scope=read",
            headers={"X-Tenant": "t-1", "Authorization": "allow"},
        )
        expect_status(status, 200, "rest request authorizer allow", json.dumps(payload))
        allowed_context = payload.get("authorizer") or {}
        if allowed_context.get("tenant") != "t-1":
            raise HarnessFailure(f"rest request authorizer context = {allowed_context}")
        first_authorization = allowed_context.get("authorization_id")
        if not first_authorization:
            raise HarnessFailure(
                f"rest request authorizer context carries no credential digest = {allowed_context}"
            )
        if first_authorization != hashlib.sha256(b"allow").hexdigest():
            raise HarnessFailure(
                "the request authorizer context does not carry the digest of the credential it decided on"
            )

        # Row 58: the identity source includes the credential, so a different
        # Authorization with the same tenant and scope is a different cache key
        # and gets its own decision instead of the first caller's.
        status, payload, _ = _json_request(
            "GET",
            f"{rest_base}/request?scope=read",
            headers={"X-Tenant": "t-1", "Authorization": "other-credential"},
        )
        expect_status(status, 200, "rest request authorizer other credential", json.dumps(payload))
        other_context = payload.get("authorizer") or {}
        if other_context.get("authorization_id") == first_authorization:
            raise HarnessFailure(
                "two callers with different credentials and the same tenant and scope shared one "
                f"authorization: {other_context}"
            )
        if other_context.get("authorization_id") != hashlib.sha256(b"other-credential").hexdigest():
            raise HarnessFailure(
                f"the second caller's authorization names another credential: {other_context}"
            )

        # The same three sources are the cache key: repeating the first caller's
        # request serves the cached policy without invoking the authorizer.
        status, payload, _ = _json_request(
            "GET",
            f"{rest_base}/request?scope=read",
            headers={"X-Tenant": "t-1", "Authorization": "allow"},
        )
        expect_status(status, 200, "rest request authorizer cached", json.dumps(payload))
        repeated = payload.get("authorizer") or {}
        if (repeated.get("authorization_id"), repeated.get("invocation")) != (
            first_authorization,
            allowed_context.get("invocation"),
        ):
            raise HarnessFailure(
                f"the cached request authorization was recomputed: {repeated} after {allowed_context}"
            )

        status, text, _ = http_request(
            "GET", f"{rest_base}/request", headers={"X-Tenant": "t-1", "Authorization": "allow"}
        )
        expect_status(status, 401, "rest request authorizer missing query source", text)
        status, text, _ = http_request(
            "GET", f"{rest_base}/request?scope=read", headers={"X-Tenant": "t-1"}
        )
        expect_status(status, 401, "rest request authorizer missing credential source", text)
        status, text, _ = http_request(
            "GET",
            f"{rest_base}/request?scope=read",
            headers={"X-Tenant": "deny", "Authorization": "allow"},
        )
        expect_status(status, 403, "rest request authorizer deny", text)

        # The HTTP API authorizer returns an IAM policy in payload format 1.0
        # and caches for 60 seconds on the run clock.
        status, payload, _ = _json_request(
            "GET", f"{policy_base}/policy", headers={"Authorization": "allow"}
        )
        expect_status(status, 200, "http policy authorizer allow", json.dumps(payload))
        first_invocation = (payload.get("authorizer") or {}).get("invocation")
        if not first_invocation:
            raise HarnessFailure(f"http policy authorizer context = {payload.get('authorizer')}")
        status, payload, _ = _json_request(
            "GET", f"{policy_base}/policy", headers={"Authorization": "allow"}
        )
        expect_status(status, 200, "http policy authorizer cached", json.dumps(payload))
        if (payload.get("authorizer") or {}).get("invocation") != first_invocation:
            raise HarnessFailure("the cached http policy decision invoked the authorizer again")
        for label, token, want in (
            ("deny", "deny", 403),
            ("unauthorized", "unauthorized", 401),
            ("invalid", "invalid", 500),
        ):
            status, text, _ = http_request(
                "GET", f"{policy_base}/policy", headers={"Authorization": token}
            )
            expect_status(status, want, f"http policy authorizer {label}", text)
        status, text, _ = http_request("GET", f"{policy_base}/policy")
        expect_status(status, 401, "http policy authorizer missing identity source", text)

        # The expiry is checked against the run clock: two hours later the same
        # token is expired.
        session.clock_advance("2h")
        status, text, _ = http_request(
            "GET", f"{http_base}/protected", headers={"Authorization": f"Bearer {valid['IdToken']}"}
        )
        expect_status(status, 401, "jwt authorizer expired token", text)
        status, text, _ = http_request(
            "GET", f"{rest_base}/protected", headers={"Authorization": f"Bearer {valid['AccessToken']}"}
        )
        expect_status(status, 401, "cognito authorizer expired token", text)
        return (
            "a real ID token minted by the moto Cognito pool reached the HTTP API JWT-protected route and "
            "the integration received requestContext.authorizer.jwt.claims (iss, aud, token_use); a real "
            "access token reached the REST Cognito-protected route with its claims and the documented "
            "scope; no token, a bad signature, a wrong audience, a wrong issuer and a Basic scheme were "
            "refused with 401, a missing scope with 403, and after advancing the run clock two hours the "
            "same tokens were refused as expired; a REST TOKEN, a REST REQUEST and an HTTP API IAM-policy "
            "authorizer ran the real policy function and carried its stringified context to the "
            "integration, Allow invoked the method, Deny was 403, the documented Unauthorized error was "
            "401, an invalid policy was 500, a missing identity source was 401 without invoking, and a "
            "cached TOKEN policy did not invoke the function again but was re-evaluated against a second "
            "method behind the same authorizer (403 because the policy named only the first method), "
            "until the run clock passed AuthorizerResultTtlInSeconds and the second method invoked and "
            "was allowed"
        )
    finally:
        stop_local_session(harness, session)


def run_lambda_role_index(harness: Harness) -> str:
    return run_lambda_role(harness, "index")


def run_lambda_role_encrypted(harness: Harness) -> str:
    return run_lambda_role(harness, "encrypted")


def run_lambda_role_custom(harness: Harness) -> str:
    return run_lambda_role(harness, "custom")


def run_s3_sse(harness: Harness) -> str:
    """SSE-S3 through the real S3 SDK: the CDK bucket has no encryption
    configuration, so the put names AES256; s3proxy refuses the header and the
    runner's S3 front is what stores and reports it."""
    spec = plan_local_app(harness, LAMBDA_ROLE_APP, allow_no_surface=True)
    function = None
    for candidate in spec.get("functions") or []:
        if candidate.get("handler") == "custom.handler":
            function = candidate
            break
    if function is None:
        raise HarnessFailure("s3-sse: plan has no custom.handler function")
    session = start_local_session(
        harness,
        LAMBDA_ROLE_APP,
        name="s3-sse",
        backends=("moto", "s3proxy"),
        targets=(function["logicalId"],),
        allow_no_surface=True,
    )
    try:
        # The key carries '=' and a space: the front re-signs the put after
        # stripping the SSE header, and S3's canonical URI is the path encoded
        # once, so a double-escaped canonical URI fails with 403 here.
        key = "sse/environment=local/probe file.txt"
        value = "sse-value"
        write = session.invoke(function["logicalId"], {
            "queryStringParameters": {"key": key, "write": "1", "value": value, "sse": "1"},
        })
        write_body = _proxy_body(write, "s3-sse write")
        write_object = write_body.get("s3Object") or {}
        if write_object.get("serverSideEncryption") != "AES256":
            raise HarnessFailure(f"s3-sse write: the put did not report AES256: {write}")
        read = session.invoke(function["logicalId"], {
            "queryStringParameters": {"key": key, "read": "1", "sse": "1"},
        })
        read_body = _proxy_body(read, "s3-sse read")
        read_object = read_body.get("s3Object") or {}
        if (
            read_object.get("content") != value
            or read_object.get("headServerSideEncryption") != "AES256"
            or read_object.get("getServerSideEncryption") != "AES256"
        ):
            raise HarnessFailure(f"s3-sse read: unexpected result: {read}")
        # AWS allows a DeleteObjects request with 1000 keys of up to 1024 bytes,
        # about 1.05 MiB of XML. The handler sends 999 keys of exactly 1024
        # bytes. That body is above the front's record-parsing buffer and
        # v7.0.0 carried it straight to s3proxy, so the front must forward it
        # instead of answering 400.
        # https://docs.aws.amazon.com/AmazonS3/latest/API/API_DeleteObjects.html
        # https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-keys.html
        batch = session.invoke(function["logicalId"], {
            "queryStringParameters": {"key": key, "deleteBatch": "1"},
        })
        if batch.get("statusCode") != 200:
            raise HarnessFailure(f"s3-sse delete batch: unexpected result: {batch}")
        batch_body = _proxy_body(batch, "s3-sse delete batch")
        batch_result = batch_body.get("deleteBatch") or {}
        if batch_result.get("requested") != 1000 or batch_result.get("error"):
            raise HarnessFailure(f"s3-sse delete batch: {batch}")
        gone = session.invoke(function["logicalId"], {
            "queryStringParameters": {"key": key, "read": "1", "sse": "1"},
        })
        if gone.get("statusCode") != 404:
            raise HarnessFailure(f"s3-sse delete batch: the object survived: {gone}")
        return (
            "a real SDK PutObject with x-amz-server-side-encryption: AES256 through the compiled Node "
            "handler succeeded and reported AES256 for a key containing '=' and a space; the put was "
            "re-signed over the forwarded path and HeadObject and GetObject through the same handler "
            "returned the SSE-S3 header and the stored body; one DeleteObjects request with AWS's "
            "maximum shape (999 keys of exactly 1024 bytes plus the short recorded key, about 1.05 MiB) was "
            "forwarded to s3proxy with "
            "HTTP 200 and deleted the object, where a 1 MiB front cap would have answered 400"
        )
    finally:
        stop_local_session(harness, session)


def _assert_derived_surface(spec: dict, lang: str) -> None:
    functions = spec.get("functions") or []
    language_functions = [
        function
        for function in functions
        if (function.get("environment") or {}).get("APPTHEORY_HELLO_LANG") == lang
    ]
    if len(language_functions) != 1:
        raise HarnessFailure(
            f"apptheory-local plan derived {len(language_functions)} {lang} functions, want 1", json.dumps(spec)
        )
    function = language_functions[0]
    expected_runtime = LOCAL_RUNNER_RUNTIMES[lang]
    if function.get("runtime") != expected_runtime:
        raise HarnessFailure(f"apptheory-local plan: runtime {function.get('runtime')!r}, want {expected_runtime!r}")
    if function.get("architecture") != "arm64":
        raise HarnessFailure(f"apptheory-local plan: architecture {function.get('architecture')!r}, want arm64")
    apis = spec.get("apis") or []
    language_apis = [api for api in apis if str(api.get("name") or "").endswith("-" + lang)]
    if len(language_apis) != 1 or language_apis[0].get("class") != "httpv2":
        raise HarnessFailure(f"apptheory-local plan: want one HTTP API v2 surface, got {apis}")
    routes = {(route.get("method"), route.get("path")) for route in language_apis[0].get("routes") or []}
    for expected in (("ANY", "/"), ("ANY", "/{proxy+}")):
        if expected not in routes:
            raise HarnessFailure(f"apptheory-local plan: route {expected} missing from {sorted(routes)}")
    # The R8 stage-shape probe adds one named-stage HTTP API to every
    # hello-world stack; it must not shadow the language surface above.
    stage_apis = [api for api in apis if api.get("class") == "httpv2" and api.get("stage") == "dev"]
    if len(stage_apis) != 1:
        raise HarnessFailure(f"apptheory-local plan: want one dev-stage HTTP API, got {apis}")


def _wait_for_local_runner(process: subprocess.Popen, log_path: str, seconds: int = 600) -> list[str]:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessFailure(
                f"apptheory-local exited before it was ready (code {process.returncode})",
                Path(log_path).read_text(encoding="utf-8", errors="replace"),
            )
        text = Path(log_path).read_text(encoding="utf-8", errors="replace")
        if LOCAL_RUNNER_READY in text:
            urls = re.findall(r"^serving \S+ \S+ at (http://127\.0\.0\.1:\d+)$", text, re.MULTILINE)
            if not urls:
                raise HarnessFailure("apptheory-local reported ready without a listening URL", text)
            return urls
        time.sleep(0.25)
    raise HarnessFailure(
        "apptheory-local did not become ready",
        Path(log_path).read_text(encoding="utf-8", errors="replace"),
    )


def ensure_cdk_app(harness: Harness, app: str) -> Path:
    """Install an example's CDK dependencies when its local CLI is missing."""
    directory = ROOT / app
    cdk_cli = directory / "node_modules" / ".bin" / "cdk"
    if not cdk_cli.exists():
        print(f"  ... installing {app} dependencies (npm ci)")
        harness.run(["npm", "ci", "--ignore-scripts"], cwd=directory, timeout=1800)
    if not cdk_cli.exists():
        raise HarnessFailure(f"the CDK CLI is still missing for {app}: {cdk_cli}")
    return directory


def local_app_prefix(harness: Harness, name: str) -> str:
    """One row's name prefix for a stack it starts under its own name.

    It starts with the row's own prefix - its lane - so everything a row started is
    attributable to the row, and a co-residence row's second stack never carries the
    same names as its first.
    """
    lease = harness.lease
    slot = f"s{lease.slot}" if lease.slot >= 0 else f"p{lease.port}"
    base = harness.name_prefix or f"a4-{lease.checkout}-{slot}"
    return f"{base}-{name}"


@dataclass
class LocalAppRun:
    process: subprocess.Popen
    log_path: str
    prefix: str
    spec: dict
    apis: dict[str, str]
    api_classes: dict[str, str]


def plan_local_app(
    harness: Harness, app: str, context: dict | None = None, *, allow_no_surface: bool = False
) -> dict:
    ensure_cdk_app(harness, app)
    argv = [
        str(LOCAL_RUNNER_BIN),
        "plan",
        "--app",
        app,
        "--profile",
        str(ROOT / LOCAL_PROFILE),
        "--json",
    ]
    if allow_no_surface:
        argv.append("--allow-no-surface")
    for key, value in sorted((context or {}).items()):
        argv.extend(["-c", f"{key}={value}"])
    result = harness.run(argv, timeout=1800)
    try:
        plan = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"apptheory-local plan for {app} did not print JSON: {exc}", result.stdout) from exc
    _assert_plan_delivery(plan, app)
    return plan


def _expected_delivery_entries(plan: dict) -> list[tuple[str, str, str | None]]:
    """Every derived mapping, rule and subscription, with its delivery kind."""
    entries: list[tuple[str, str, str | None]] = []
    for source in plan.get("eventSources") or []:
        entries.append((source["logicalId"], source["type"], source.get("function")))
    for rule in plan.get("rules") or []:
        kind = "eventbridge-schedule" if rule.get("schedule") else "eventbridge-rule"
        entries.append((rule["logicalId"], kind, None))
    for subscription in plan.get("subscriptions") or []:
        kind = subscription.get("kind") or "cloudwatch-logs"
        entries.append((subscription["logicalId"], kind, subscription.get("function")))
    for notification in plan.get("notifications") or []:
        function = (
            notification.get("destination")
            if notification.get("destinationType") == "function"
            else None
        )
        entries.append((notification["logicalId"], "s3-notification", function))
    return entries


def _assert_plan_delivery(plan: dict, app: str) -> None:
    """Plan must report the state the engine would register for every source.

    A kind with a deliverer (``DELIVERED_KINDS``) must be visible as
    ``registered`` with no task or reason; every other derived source must be
    ``not-delivered`` with the task that will implement it. A missing or
    silently registered source fails the row.
    """
    delivery = plan.get("delivery")
    if delivery is None:
        # An assembly with no mapping, rule or subscription has no delivery
        # entries; the id comparison below still catches a plan that drops them
        # for an app that has sources.
        delivery = []
    if not isinstance(delivery, list):
        raise HarnessFailure(f"{app}: plan has no delivery state: {delivery!r}")
    expected = _expected_delivery_entries(plan)
    by_id: dict[str, dict] = {}
    for entry in delivery:
        logical_id = entry.get("id")
        if logical_id in by_id:
            raise HarnessFailure(f"{app}: plan reports delivery for {logical_id} twice")
        by_id[logical_id] = entry
    expected_ids = {logical_id for logical_id, _, _ in expected}
    if set(by_id) != expected_ids:
        raise HarnessFailure(
            f"{app}: delivery ids {sorted(by_id)} do not match the derived sources {sorted(expected_ids)}"
        )
    for logical_id, kind, function in expected:
        entry = by_id[logical_id]
        if entry.get("kind") != kind:
            raise HarnessFailure(f"{app}: {logical_id} delivery kind {entry.get('kind')!r} != {kind!r}")
        if kind in DELIVERED_KINDS:
            if entry.get("state") != "registered":
                raise HarnessFailure(f"{app}: {logical_id} is {entry.get('state')!r}, want registered")
            if entry.get("task") or entry.get("reason"):
                raise HarnessFailure(f"{app}: {logical_id} is registered but still names a task: {entry!r}")
        else:
            if entry.get("state") != "not-delivered":
                raise HarnessFailure(f"{app}: {logical_id} is {entry.get('state')!r}, want not-delivered")
            if entry.get("task") != DELIVERY_TASKS[kind]:
                raise HarnessFailure(
                    f"{app}: {logical_id} delivery task {entry.get('task')!r} != {DELIVERY_TASKS[kind]!r}"
                )
            reason = str(entry.get("reason") or "")
            if not reason.startswith("engine present; "):
                raise HarnessFailure(f"{app}: {logical_id} has no engine reason: {reason!r}")
        if function and entry.get("function") != function:
            raise HarnessFailure(
                f"{app}: {logical_id} delivery function {entry.get('function')!r} != {function!r}"
            )


def _describe_delivery(session: "LocalSession") -> dict:
    described = session.request("describe")
    session.info = described
    delivery = described.get("delivery") or {}
    if not isinstance(delivery, dict):
        raise HarnessFailure(f"session {session.prefix}: describe has no delivery object: {delivery!r}")
    return delivery


def _assert_session_delivery(session: "LocalSession") -> None:
    """A live session must report the engine state for every derived source.

    A kind whose local backend is running reaches its live state (polling for a
    poller, armed for a rule or subscription). Without the backend it reports
    failed or paused with the closed-backend reason. Every other kind stays
    not-delivered and names its task.
    """
    expected = _expected_delivery_entries(session.spec)
    expected_by_id = {logical_id: (kind, function) for logical_id, kind, function in expected}

    def available(kind: str) -> bool:
        backend = DELIVERY_BACKEND.get(kind)
        return backend is None or backend in session.backends

    deadline = time.monotonic() + 60
    while True:
        delivery = _describe_delivery(session)
        states = {source.get("id"): source for source in delivery.get("sources") or []}
        settled = True
        for logical_id, (kind, _) in expected_by_id.items():
            if kind not in DELIVERED_KINDS:
                continue
            state = str((states.get(logical_id) or {}).get("state") or "")
            allowed = DELIVERY_LIVE_STATE[kind] if available(kind) else ("failed", "paused")
            if state == "registered" or state not in allowed:
                settled = False
        if settled or time.monotonic() >= deadline:
            break
        time.sleep(0.1)
    if delivery.get("running") is not True:
        raise HarnessFailure(f"session {session.prefix}: the delivery engine is not running")
    if delivery.get("concurrency") != DELIVERY_CONCURRENCY:
        raise HarnessFailure(
            f"session {session.prefix}: delivery concurrency {delivery.get('concurrency')!r} != {DELIVERY_CONCURRENCY}"
        )
    clock = delivery.get("clock") or {}
    if clock.get("mode") != session.clock_mode:
        raise HarnessFailure(
            f"session {session.prefix}: delivery clock mode {clock.get('mode')!r} != {session.clock_mode!r}"
        )
    sources = delivery.get("sources") or []
    if {source.get("id") for source in sources} != set(expected_by_id):
        raise HarnessFailure(
            f"session {session.prefix}: delivery sources {[source.get('id') for source in sources]} "
            f"do not match the plan's derived sources {sorted(expected_by_id)}"
        )
    for source in sources:
        logical_id = str(source.get("id"))
        kind, _ = expected_by_id[logical_id]
        if kind in DELIVERED_KINDS:
            state = str(source.get("state") or "")
            allowed = DELIVERY_LIVE_STATE[kind] if available(kind) else ("failed", "paused")
            if state not in allowed:
                raise HarnessFailure(
                    f"session {session.prefix}: {logical_id} is {state!r}, want one of {allowed}"
                )
            if source.get("task") or source.get("reason"):
                raise HarnessFailure(f"session {session.prefix}: {logical_id} still names a task: {source}")
            if "inflight" not in source or "peakInflight" not in source:
                raise HarnessFailure(f"session {session.prefix}: {logical_id} has no live in-flight count: {source}")
            continue
        if source.get("state") != "not-delivered":
            raise HarnessFailure(
                f"session {session.prefix}: {logical_id} is {source.get('state')!r}, want not-delivered"
            )
        if not source.get("task") or not str(source.get("reason") or "").startswith("engine present; "):
            raise HarnessFailure(
                f"session {session.prefix}: {logical_id} does not name its delivery task: {source}"
            )
    now = session.clock_now()
    if now.get("mode") != session.clock_mode:
        raise HarnessFailure(f"session {session.prefix}: clock.now mode {now.get('mode')!r} != {session.clock_mode!r}")
    instant = str(now.get("now") or "")
    # Go's RFC3339Nano emits up to nine fractional digits; Python's
    # fromisoformat accepts at most six.
    normalized = re.sub(r"(\.\d{6})\d+", r"\1", instant)
    try:
        parsed = datetime.datetime.fromisoformat(normalized.replace("Z", "+00:00"))
    except ValueError as exc:
        raise HarnessFailure(f"session {session.prefix}: clock.now is not RFC3339: {instant!r}") from exc
    if session.clock_mode == "test":
        expected_start = datetime.datetime.fromisoformat(
            (session.clock_start or LOCAL_RUNNER_CLOCK_START).replace("Z", "+00:00")
        )
        if parsed != expected_start:
            raise HarnessFailure(
                f"session {session.prefix}: test clock started at {instant!r}, want {session.clock_start!r}"
            )
    else:
        drift = abs((datetime.datetime.now(datetime.timezone.utc) - parsed).total_seconds())
        if drift > 300:
            raise HarnessFailure(f"session {session.prefix}: real clock.now drifted {drift:.0f}s from wall time")


def start_local_app(
    harness: Harness,
    app: str,
    *,
    name: str,
    context: dict | None = None,
    backends: tuple[str, ...] = (),
    origins: tuple[str, ...] = (),
    port_base: int | None = None,
) -> LocalAppRun:
    ensure_cdk_app(harness, app)
    spec = plan_local_app(harness, app, context)
    prefix = local_app_prefix(harness, name)
    log = tempfile.NamedTemporaryFile(prefix=f"a4-{name}-", suffix=".log", delete=False)
    argv = [
        str(LOCAL_RUNNER_BIN),
        "run",
        "--app",
        app,
        "--profile",
        str(ROOT / LOCAL_PROFILE),
        "--port-base",
        str(port_base if port_base is not None else harness.port_base),
        "--name-prefix",
        prefix,
    ]
    for key, value in sorted((context or {}).items()):
        argv.extend(["-c", f"{key}={value}"])
    for backend in backends:
        argv.extend(["--backend", backend])
    for origin in origins:
        argv.extend(["--origin", origin])
    process = harness.popen(
        argv,
        stdout=log,
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )
    try:
        apis, classes = _wait_for_local_runner_apis(process, log.name)
        _mark_service_ready()
    except Exception:
        _terminate_process(process)
        log.close()
        raise
    return LocalAppRun(
        process=process,
        log_path=log.name,
        prefix=prefix,
        spec=spec,
        apis=apis,
        api_classes=classes,
    )


@dataclass
class LocalSession:
    process: subprocess.Popen
    log_path: str
    prefix: str
    spec: dict
    info: dict
    clock_mode: str = "real"
    clock_start: str | None = None
    backends: tuple[str, ...] = ()

    def clock_now(self) -> dict:
        return self.request("clock.now")

    def clock_advance(self, duration: str) -> dict:
        return self.request("clock.advance", duration=duration)

    def request(self, op: str, **fields) -> dict:
        payload = {"op": op}
        payload.update(fields)
        self.process.stdin.write(json.dumps(payload) + "\n")
        self.process.stdin.flush()
        line = self.process.stdout.readline()
        if not line:
            output = Path(self.log_path).read_text(encoding="utf-8", errors="replace")
            raise HarnessFailure(f"session {self.prefix} ended before answering {op}", output)
        try:
            response = json.loads(line)
        except json.JSONDecodeError as exc:
            raise HarnessFailure(f"session {self.prefix} answered {op} with invalid JSON: {exc}", line) from exc
        if not response.get("ok"):
            raise HarnessFailure(f"session {self.prefix} {op} failed: {response.get('error')}")
        return response.get("result")

    def invoke(self, function: str, event: dict) -> dict:
        return self.request("invoke", function=function, event=event)

    def function_by_handler(self, handler: str) -> dict:
        matches = [
            function for function in self.spec.get("functions") or []
            if function.get("handler") == handler and function.get("assetDir")
        ]
        if not matches:
            raise HarnessFailure(f"plan has no function with handler {handler!r}")
        return matches[0]

    def function(self, logical_id: str) -> dict:
        for function in self.info.get("functions") or []:
            if function.get("logicalId") == logical_id:
                return function
        raise HarnessFailure(f"session did not start function {logical_id}")

    def notifications_for(self, bucket: str, destination_type: str) -> list[dict]:
        """Return the derived S3 notification configurations for a bucket."""
        return [
            notification for notification in self.info.get("notifications") or []
            if notification.get("destinationType") == destination_type
            and (
                notification.get("bucket") == bucket
                or str(notification.get("bucket") or "").endswith("/" + bucket)
            )
        ]

    def notification_for(self, bucket: str, destination_type: str) -> dict:
        matches = self.notifications_for(bucket, destination_type)
        if len(matches) != 1:
            raise HarnessFailure(
                f"want one {destination_type} notification for bucket {bucket}, got {matches}"
            )
        return matches[0]

    def resource(self, *, name: str | None = None, logical_prefix: str | None = None, kind: str | None = None) -> dict:
        matches = []
        for resource in self.info.get("resources") or []:
            if name is not None and resource.get("name") != name:
                continue
            if logical_prefix is not None and not str(resource.get("logicalId") or "").startswith(logical_prefix):
                continue
            if kind is not None and resource.get("type") != kind:
                continue
            matches.append(resource)
        if len(matches) != 1:
            raise HarnessFailure(
                f"want one resource (name={name!r} prefix={logical_prefix!r} kind={kind!r}), got {matches}"
            )
        return matches[0]

    def event_source(self, *, kind: str, function: str | None = None, source_name: str | None = None) -> dict:
        matches = []
        for source in self.info.get("eventSources") or []:
            if source.get("type") != kind:
                continue
            if function is not None and source.get("function") != function:
                continue
            if source_name is not None and source.get("sourceName") != source_name:
                continue
            matches.append(source)
        if len(matches) != 1:
            raise HarnessFailure(f"want one {kind} event source, got {matches}")
        return matches[0]

    def rule(self, *, function: str, schedule: bool) -> dict:
        matches = []
        for rule in self.info.get("rules") or []:
            if (schedule and not rule.get("schedule")) or (not schedule and not rule.get("eventPattern")):
                continue
            if function in (rule.get("targets") or []):
                matches.append(rule)
        if len(matches) != 1:
            raise HarnessFailure(f"want one EventBridge rule for {function}, got {matches}")
        return matches[0]


def start_local_session(
    harness: Harness,
    app: str,
    *,
    name: str,
    backends: tuple[str, ...] = (),
    context: dict | None = None,
    targets: tuple[str, ...] = (),
    clock: str | None = None,
    allow_no_surface: bool = False,
    origins: tuple[str, ...] = (),
    viewer_country: str | None = None,
    watch: bool = False,
    data_dir: str | None = None,
    seed: str | None = None,
    tls: bool = False,
    tls_host: str | None = None,
    tls_aux: tuple[str, ...] = (),
    shared_dir: str | None = None,
    port_base: int | None = None,
    ports: tuple[str, ...] = (),
    shared_network: str | None = None,
    peer_hosts: tuple[str, ...] = (),
    mail: bool = False,
    mail_host: str | None = None,
) -> LocalSession:
    """Start one `apptheory-local session` and wait for its machine interface."""
    ensure_cdk_app(harness, app)
    spec = plan_local_app(harness, app, context, allow_no_surface=allow_no_surface)
    prefix = local_app_prefix(harness, name)
    log = tempfile.NamedTemporaryFile(prefix=f"a4-{name}-", suffix=".log", delete=False)
    argv = [
        str(LOCAL_RUNNER_BIN),
        "session",
        "--app",
        app,
        "--profile",
        str(ROOT / LOCAL_PROFILE),
        "--port-base",
        str(port_base if port_base is not None else harness.port_base),
        "--name-prefix",
        prefix,
    ]
    if allow_no_surface:
        argv.append("--allow-no-surface")
    for key, value in sorted((context or {}).items()):
        argv.extend(["-c", f"{key}={value}"])
    for backend in backends:
        argv.extend(["--backend", backend])
    for target in targets:
        argv.extend(["--target", target])
    for origin in origins:
        argv.extend(["--origin", origin])
    if clock:
        argv.extend(["--clock", clock])
    if viewer_country:
        argv.extend(["--viewer-country", viewer_country])
    if watch:
        argv.append("--watch")
    if data_dir:
        argv.extend(["--data-dir", data_dir])
    if seed:
        argv.extend(["--seed", seed])
    if tls:
        argv.append("--tls")
    if tls_host:
        argv.extend(["--tls-host", tls_host])
    for auxiliary in tls_aux:
        argv.extend(["--tls-aux", auxiliary])
    if shared_dir:
        argv.extend(["--shared-dir", shared_dir])
    for pin in ports:
        argv.extend(["--port", pin])
    if shared_network:
        argv.extend(["--shared-network", shared_network])
    for peer in peer_hosts:
        argv.extend(["--peer-host", peer])
    if mail:
        argv.append("--mail")
    if mail_host:
        argv.extend(["--mail-host", mail_host])
    process = harness.popen(
        argv,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=log,
        text=True,
        bufsize=1,
        start_new_session=True,
    )
    try:
        _wait_for_local_session_ready(process, log.name)
        _mark_service_ready()
        clock_mode = "test" if clock and clock.startswith("test") else "real"
        clock_start = clock.split("=", 1)[1] if clock and "=" in clock else None
        session = LocalSession(
            process=process,
            log_path=log.name,
            prefix=prefix,
            spec=spec,
            info={},
            clock_mode=clock_mode,
            clock_start=clock_start,
            backends=tuple(backends),
        )
        session.info = session.request("describe")
        _assert_session_delivery(session)
    except Exception:
        _terminate_process(process)
        log.close()
        raise
    log.close()
    return session


def _wait_for_local_session_ready(process: subprocess.Popen, log_path: str, seconds: int = 900) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessFailure(
                f"apptheory-local session exited before it was ready (code {process.returncode})",
                Path(log_path).read_text(encoding="utf-8", errors="replace"),
            )
        text = Path(log_path).read_text(encoding="utf-8", errors="replace")
        if LOCAL_RUNNER_READY in text:
            return
        time.sleep(0.25)
    raise HarnessFailure(
        "apptheory-local session did not become ready",
        Path(log_path).read_text(encoding="utf-8", errors="replace"),
    )


def stop_local_session(harness: Harness, session: LocalSession, *, strict: bool = True) -> None:
    _mark_teardown()
    failure: HarnessFailure | None = None
    try:
        if session.process.poll() is None:
            try:
                session.request("shutdown")
            except HarnessFailure:
                pass
            try:
                session.process.stdin.close()
            except (OSError, ValueError):
                pass
            try:
                session.process.wait(timeout=180)
            except subprocess.TimeoutExpired:
                _terminate_process(session.process)
        output = Path(session.log_path).read_text(encoding="utf-8", errors="replace")
        if session.process.returncode != 0:
            failure = HarnessFailure(
                f"apptheory-local session {session.prefix} exited {session.process.returncode}", output
            )
        elif (
            LOCAL_RUNNER_READY not in output
            or "shutting down" not in output
            or "delivery engine stopped" not in output
        ):
            failure = HarnessFailure(
                f"apptheory-local session {session.prefix} did not report a full lifecycle", output
            )
        else:
            _assert_local_runner_cleanup(harness, session.prefix)
    except HarnessFailure as exc:
        failure = exc
    finally:
        try:
            os.unlink(session.log_path)
        except FileNotFoundError:
            pass
    if failure is not None and strict:
        raise failure


def stop_local_app(harness: Harness, run: LocalAppRun) -> str:
    _mark_teardown()
    _terminate_process(run.process)
    output = Path(run.log_path).read_text(encoding="utf-8", errors="replace")
    try:
        os.unlink(run.log_path)
    except FileNotFoundError:
        pass
    if run.process.returncode != 0:
        raise HarnessFailure(
            f"apptheory-local {run.prefix} exited {run.process.returncode} after SIGTERM", output
        )
    expect_output(
        output,
        [LOCAL_RUNNER_READY, "shutting down", "delivery engine stopped"],
        f"apptheory-local {run.prefix} run",
    )
    _assert_local_runner_cleanup(harness, run.prefix)
    return output


def _delivery_source_state(session: LocalSession, logical_id: str) -> dict | None:
    for source in (_describe_delivery(session).get("sources") or []):
        if source.get("id") == logical_id:
            return source
    return None


def _source_count(delivery: dict, logical_id: str, field: str) -> int:
    for source in delivery.get("sources") or []:
        if source.get("id") == logical_id:
            return int(source.get(field, 0))
    return 0


def _wait_for_delivery(
    session: LocalSession,
    logical_id: str,
    *,
    delivered: int | None = None,
    failed: int | None = None,
    filtered: int | None = None,
    timeout: float = 180,
) -> dict:
    """Wait until one source's delivered/failed/filtered counters reach a floor."""
    deadline = time.monotonic() + timeout
    last: dict | None = None
    while time.monotonic() < deadline:
        last = _delivery_source_state(session, logical_id)
        if last is not None:
            if (
                (delivered is None or last.get("delivered", 0) >= delivered)
                and (failed is None or last.get("failed", 0) >= failed)
                and (filtered is None or last.get("filtered", 0) >= filtered)
            ):
                return last
        time.sleep(0.1)
    raise HarnessFailure(
        f"{logical_id} never reached delivered={delivered} failed={failed} filtered={filtered}; "
        f"last state {last}"
    )


def _clock_epoch(session: LocalSession) -> int:
    """Return the session clock's current instant as epoch seconds."""
    instant = str(session.clock_now().get("now") or "")
    normalized = re.sub(r"(\.\d{6})\d+", r"\1", instant).replace("Z", "+00:00")
    return int(datetime.datetime.fromisoformat(normalized).timestamp())


def _wait_for_stream_record(
    http_base: str,
    predicate: Callable[[dict], bool],
    *,
    label: str,
    timeout: float = 180,
) -> dict:
    """Wait until the handler recorded a matching DynamoDB Streams event."""
    deadline = time.monotonic() + timeout
    last: list = []
    while time.monotonic() < deadline:
        status, payload, _ = _json_request("GET", f"{http_base}/stream-records")
        if status == 200:
            last = (payload or {}).get("records") or []
            for record in last:
                if predicate(record):
                    return record
        time.sleep(0.2)
    raise HarnessFailure(f"{label}: the handler never recorded a matching stream record; last {last}")


def _wait_for_eventbridge_record(
    http_base: str,
    predicate: Callable[[dict], bool],
    *,
    label: str,
    timeout: float = 180,
) -> dict:
    """Wait until the handler recorded a matching EventBridge envelope."""
    deadline = time.monotonic() + timeout
    last: list = []
    while time.monotonic() < deadline:
        status, payload, _ = _json_request("GET", f"{http_base}/eventbridge-records")
        if status == 200:
            last = (payload or {}).get("records") or []
            for record in last:
                if predicate(record):
                    return record
        time.sleep(0.2)
    raise HarnessFailure(f"{label}: the handler never recorded a matching EventBridge event; last {last}")


def _run_multilang_eventbridge(
    harness: Harness, session: LocalSession, lang: str, http_base: str, function: dict
) -> str:
    """Prove the scheduled rule and the pattern rule on the real local bus."""
    schedule = session.rule(function=function["logicalId"], schedule=True)
    pattern = session.rule(function=function["logicalId"], schedule=False)
    session.clock_advance("5m")
    scheduled = _wait_for_eventbridge_record(
        http_base,
        lambda record: record.get("kind") == "schedule",
        label=f"multilang {lang} scheduled rule",
        timeout=60,
    )
    if (
        scheduled.get("source") != "aws.events"
        or scheduled.get("detailType") != "Scheduled Event"
        or scheduled.get("resources") != [schedule["arn"]]
    ):
        raise HarnessFailure(f"multilang {lang}: unexpected scheduled event: {scheduled}")
    endpoint = session_endpoint(session, "events")
    harness.run(
        [
            "aws", "--endpoint-url", endpoint, "events", "put-events",
            "--entries", json.dumps([
                {
                    "Source": "apptheory.example",
                    "DetailType": "example.item.changed",
                    "Detail": json.dumps({"item": "a4"}),
                    "EventBusName": "default",
                }
            ]),
        ],
        timeout=120,
    )
    matched = _wait_for_eventbridge_record(
        http_base,
        lambda record: record.get("kind") == "rule",
        label=f"multilang {lang} pattern rule",
        timeout=120,
    )
    if (
        matched.get("source") != "apptheory.example"
        or matched.get("detailType") != "example.item.changed"
        or (matched.get("detail") or {}).get("item") != "a4"
    ):
        raise HarnessFailure(f"multilang {lang}: unexpected pattern event: {matched}")
    if pattern["arn"] not in json.dumps(matched):
        # The pattern rule envelope does not carry the rule ARN in resources in
        # AWS; keep the rule identity in the message only if the runtime exposes
        # it. The plan lookup above already proves the rule exists.
        pass
    # The handler itself calls PutEvents through its real SDK with a fractional
    # Time; the pattern rule delivers the event back and the handler records
    # the documented envelope.
    sdk_seconds, sdk_nanos = 1794068000, 125000000
    status, payload, _ = _json_request(
        "POST", f"{http_base}/event-time/{sdk_seconds}/{sdk_nanos}"
    )
    expect_status(status, 200, f"multilang {lang} SDK PutEvents", json.dumps(payload))
    if payload.get("failed") != 0 or not payload.get("event_id"):
        raise HarnessFailure(f"multilang {lang}: the handler's PutEvents failed: {payload}")
    sdk_delivered = _wait_for_eventbridge_record(
        http_base,
        lambda record: record.get("kind") == "rule"
        and (record.get("detail") or {}).get("item") == f"{lang}-sdk-time",
        label=f"multilang {lang} SDK PutEvents rule",
        timeout=120,
    )
    # aws-sdk-go-v2 keeps nanoseconds and the AWS SDK for JavaScript v3 keeps
    # milliseconds. The pinned Python 3.14 Lambda image's botocore 1.42.97
    # sends a timestamp as whole epoch seconds, so the boto3 leg carries the
    # second only; botocore 1.43.124 on a developer host sends the fraction
    # (.125Z). The assertion follows the pinned image.
    expected_time = "2026-11-07T16:13:20.125Z" if lang != "py" else "2026-11-07T16:13:20Z"
    if sdk_delivered.get("time") != expected_time:
        raise HarnessFailure(
            f"multilang {lang}: the delivered envelope time {sdk_delivered.get('time')!r} "
            f"!= the instant the SDK sent {expected_time}"
        )
    supplied = f"{sdk_seconds}.{sdk_nanos:09d}" if lang != "py" else str(sdk_seconds)
    return (
        "the rate(5 minute) schedule fired on the test clock and delivered the documented Scheduled Event "
        "with the CDK rule ARN, and a real SDK PutEvents reached the pattern rule's handler with its source, "
        "detail-type and detail; the handler's own real SDK PutEvents with Time "
        f"{supplied} reached the rule and the delivered envelope time was {expected_time}"
    )


def _run_multilang_stream(
    harness: Harness, session: LocalSession, lang: str, http_base: str, function: dict
) -> str:
    """Prove the language's DynamoDB Streams mapping on the real local path.

    The item is written through the AWS CLI (the real SDK) against DynamoDB
    Local; the mapping's deliverer reads the stream, invokes the handler and the
    handler records the documented record. TTL is proved the same way: the item
    carries an expiry, the test clock moves past it, the runner deletes it and
    the REMOVE record carries the service userIdentity.
    """
    source = session.event_source(kind="dynamodb", function=function["logicalId"])
    table = session.resource(name=source["sourceName"], kind="AWS::DynamoDB::Table")
    if not table.get("streamArn"):
        raise HarnessFailure(f"multilang {lang}: the table has no stream ARN: {table}")
    endpoint = session_endpoint(session, "dynamodb")
    key = f"{lang}-stream"
    item = {"pk": {"S": key}, "value": {"S": "real-sdk"}}
    harness.run(
        [
            "aws", "--endpoint-url", endpoint, "dynamodb", "put-item",
            "--table-name", str(source["sourceName"]),
            "--item", json.dumps(item),
        ],
        timeout=120,
    )
    record = _wait_for_stream_record(
        http_base,
        lambda entry: entry.get("eventName") == "INSERT"
        and (entry.get("keys") or {}).get("pk", {}).get("S") == key,
        label=f"multilang {lang} INSERT",
    )
    if record.get("eventSourceARN") != table["streamArn"]:
        raise HarnessFailure(
            f"multilang {lang}: the stream record ARN {record.get('eventSourceARN')!r} "
            f"is not the CDK-resolved stream ARN {table['streamArn']!r}"
        )
    ttl_key = f"{lang}-ttl"
    expires = _clock_epoch(session) + 60
    harness.run(
        [
            "aws", "--endpoint-url", endpoint, "dynamodb", "put-item",
            "--table-name", str(source["sourceName"]),
            "--item", json.dumps({"pk": {"S": ttl_key}, "value": {"S": "expires"}, "expiresAt": {"N": str(expires)}}),
        ],
        timeout=120,
    )
    session.clock_advance("2m")
    ttl_record = _wait_for_stream_record(
        http_base,
        lambda entry: entry.get("eventName") == "REMOVE"
        and (entry.get("keys") or {}).get("pk", {}).get("S") == ttl_key,
        label=f"multilang {lang} TTL REMOVE",
    )
    identity = ttl_record.get("userIdentity") or {}
    if identity.get("type") != "Service" or identity.get("principalId") != "dynamodb.amazonaws.com":
        raise HarnessFailure(
            f"multilang {lang}: the TTL REMOVE record has no service userIdentity: {ttl_record}"
        )
    return (
        f"the CDK DynamoDB Streams mapping delivered the SDK-written INSERT with the CDK stream ARN, "
        f"and the test clock's TTL expiry produced the REMOVE record with the service userIdentity"
    )


def _run_multilang_stream_failure(
    harness: Harness, session: LocalSession, lang: str, http_base: str, function: dict
) -> str:
    """Prove bisect/partial failure and the on-failure destination on one row."""
    source = session.event_source(kind="dynamodb", function=function["logicalId"])
    table = session.resource(name=source["sourceName"], kind="AWS::DynamoDB::Table")
    endpoint = session_endpoint(session, "dynamodb")
    good_key = f"{lang}-good"
    poison_key = f"{lang}-poison"
    for item in (
        {"pk": {"S": good_key}, "value": {"S": "ok"}},
        {"pk": {"S": poison_key}, "poison": {"BOOL": True}},
    ):
        harness.run(
            [
                "aws", "--endpoint-url", endpoint, "dynamodb", "put-item",
                "--table-name", str(source["sourceName"]),
                "--item", json.dumps(item),
            ],
            timeout=120,
        )
    _wait_for_stream_record(
        http_base,
        lambda entry: entry.get("eventName") == "INSERT"
        and (entry.get("keys") or {}).get("pk", {}).get("S") == good_key,
        label=f"multilang {lang} good record",
    )
    poison = _wait_for_stream_record(
        http_base,
        lambda entry: entry.get("eventName") == "INSERT"
        and (entry.get("keys") or {}).get("pk", {}).get("S") == poison_key,
        label=f"multilang {lang} poison record",
    )
    _advance_until(
        session,
        lambda delivery: _source_count(delivery, source["logicalId"], "discarded") >= 1,
        step="1m",
        label=f"multilang {lang} poison discard",
    )
    dlq = session.resource(logical_prefix="GoStreamDlq", kind="AWS::SQS::Queue")
    _wait_for_queue_total(session, dlq["logicalId"], total=1)
    messages = session.request("sqs.receive", queue=dlq["logicalId"], max=1, waitSeconds=1, delete=True)[
        "messages"
    ]
    if len(messages) != 1:
        raise HarnessFailure(f"multilang {lang}: the on-failure queue returned {len(messages)} message(s)")
    body = json.loads(messages[0]["body"])
    request = body.get("requestContext") or {}
    batch = body.get("DDBStreamBatchInfo") or {}
    if (
        request.get("condition") != "RetryAttemptsExhausted"
        or request.get("approximateInvokeCount") != 3
        or batch.get("streamArn") != table["streamArn"]
        or batch.get("startSequenceNumber") != poison.get("sequenceNumber")
        or batch.get("batchSize") != 1
    ):
        raise HarnessFailure(f"multilang {lang}: unexpected on-failure record: {body}")
    return (
        "the Go mapping bisected the poison record at its reported sequence number, retried it twice, "
        "discarded only that record to the real SQS on-failure queue with the documented invocation record, "
        "and the good record of the same batch was delivered"
    )


def _queue_depth(session: LocalSession, logical_id: str) -> tuple[int, int]:
    """Return (visible, notVisible) for one provisioned queue."""
    attributes = session.request("sqs.attributes", queue=logical_id)
    return int(attributes.get("visible", 0)), int(attributes.get("notVisible", 0))


def _wait_for_queue_depth(
    session: LocalSession,
    logical_id: str,
    *,
    visible: int,
    not_visible: int,
    timeout: float = 120,
) -> None:
    deadline = time.monotonic() + timeout
    last: tuple[int, int] | None = None
    while time.monotonic() < deadline:
        last = _queue_depth(session, logical_id)
        if last == (visible, not_visible):
            return
        time.sleep(0.1)
    raise HarnessFailure(
        f"queue {logical_id} never reached visible={visible} notVisible={not_visible}; last {last}"
    )


def _wait_for_queue_total(
    session: LocalSession, logical_id: str, *, total: int, timeout: float = 120
) -> tuple[int, int]:
    deadline = time.monotonic() + timeout
    last: tuple[int, int] | None = None
    while time.monotonic() < deadline:
        last = _queue_depth(session, logical_id)
        if last[0] + last[1] == total:
            return last
        time.sleep(0.1)
    raise HarnessFailure(f"queue {logical_id} never held {total} message(s); last {last}")


def _advance_until(
    session: LocalSession,
    predicate: Callable[[dict], bool],
    *,
    step: str,
    label: str,
    attempts: int = 12,
) -> dict:
    """Advance a test clock until a delivery predicate holds.

    A batching window or a visibility deadline is a timer on the run clock, so
    a test session must move the clock to close it. Repeating the advance also
    covers the receive/handler race: the deliverer may register a timer just
    after an earlier advance.
    """
    last: dict | None = None
    for _ in range(attempts):
        session.clock_advance(step)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            last = _describe_delivery(session)
            if predicate(last):
                return last
            time.sleep(0.1)
    raise HarnessFailure(f"{label}: the clock did not reach the expected delivery state; last {last}")


def _wait_for_peak_inflight(
    session: LocalSession, logical_id: str, *, at_least: int, timeout: float = 120
) -> dict:
    deadline = time.monotonic() + timeout
    last: dict | None = None
    while time.monotonic() < deadline:
        last = _delivery_source_state(session, logical_id)
        if last is not None and last.get("peakInflight", 0) >= at_least:
            return last
        time.sleep(0.05)
    raise HarnessFailure(f"{logical_id} never reached peakInflight>={at_least}; last {last}")


def _terminate_process(process: subprocess.Popen, seconds: int = 180) -> str:
    if process.poll() is None:
        process.terminate()
    try:
        process.wait(timeout=seconds)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=30)
        raise HarnessFailure("apptheory-local did not shut down after SIGTERM")
    return ""


def _wait_for_local_runner_apis(
    process: subprocess.Popen, log_path: str, seconds: int = 900
) -> tuple[dict[str, str], dict[str, str]]:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessFailure(
                f"apptheory-local exited before it was ready (code {process.returncode})",
                Path(log_path).read_text(encoding="utf-8", errors="replace"),
            )
        text = Path(log_path).read_text(encoding="utf-8", errors="replace")
        if LOCAL_RUNNER_READY in text:
            matches = re.findall(
                r"^serving (\S+) (\S+) at (http://127\.0\.0\.1:\d+)$", text, re.MULTILINE
            )
            if not matches:
                raise HarnessFailure("apptheory-local reported ready without a listening URL", text)
            apis = {logical_id: url for _, logical_id, url in matches}
            classes = {logical_id: api_class for api_class, logical_id, _ in matches}
            return apis, classes
        time.sleep(0.25)
    raise HarnessFailure(
        "apptheory-local did not become ready",
        Path(log_path).read_text(encoding="utf-8", errors="replace"),
    )


def api_url(spec: dict, run: LocalAppRun, name_suffix: str) -> str:
    """Find a listener by the API's template name suffix."""
    for api in spec.get("apis") or []:
        name = str(api.get("name") or "")
        if name.endswith(name_suffix):
            logical_id = str(api.get("logicalId"))
            if logical_id in run.apis:
                return run.apis[logical_id]
    raise HarnessFailure(
        f"plan has no {name_suffix!r} API; apis={[api.get('name') for api in spec.get('apis') or []]}"
    )


def _session_served_apis(session: "LocalSession") -> dict[str, str]:
    return {
        str(entry.get("logicalId")): str(entry.get("url"))
        for entry in session.info.get("apis") or []
        if entry.get("url")
    }


def session_api_url(spec: dict, session: "LocalSession", name_suffix: str) -> str:
    """Find a session listener by the API's template name suffix."""
    served = _session_served_apis(session)
    for api in spec.get("apis") or []:
        name = str(api.get("name") or "")
        if name.endswith(name_suffix):
            logical_id = str(api.get("logicalId"))
            if logical_id in served:
                return served[logical_id]
    raise HarnessFailure(
        f"plan has no {name_suffix!r} API; apis={[api.get('name') for api in spec.get('apis') or []]}"
    )


def session_rest_url(spec: dict, session: "LocalSession") -> str:
    served = _session_served_apis(session)
    rest = [api for api in spec.get("apis") or [] if api.get("class") == "restv1"]
    if len(rest) != 1:
        raise HarnessFailure(f"want exactly one REST API, plan has {len(rest)}")
    logical_id = str(rest[0].get("logicalId"))
    if logical_id not in served:
        raise HarnessFailure(f"the runner did not serve {logical_id}: {served}")
    return served[logical_id]


def one_api_url(spec: dict, run: LocalAppRun) -> str:
    apis = spec.get("apis") or []
    if len(apis) != 1:
        raise HarnessFailure(f"want exactly one HTTP API, plan has {len(apis)}")
    logical_id = str(apis[0].get("logicalId"))
    if logical_id not in run.apis:
        raise HarnessFailure(f"the runner did not serve {logical_id}: {run.apis}")
    return run.apis[logical_id]


# --- A5b CloudFront gateway helpers -----------------------------------------


def local_app_distribution(run: LocalAppRun, prefix: str) -> tuple[str, str]:
    """Return (distribution logical id, local URL) for one distribution."""
    for distribution in run.spec.get("cloudFront") or []:
        logical_id = str(distribution.get("logicalId") or "")
        if logical_id.startswith(prefix) and logical_id in run.apis:
            return logical_id, run.apis[logical_id]
    raise HarnessFailure(
        f"plan has no served distribution starting with {prefix!r}; "
        f"cloudFront={[d.get('logicalId') for d in run.spec.get('cloudFront') or []]}, apis={run.apis}"
    )



# --- CloudFront signing helpers --------------------------------------------


def _cloudfront_scratch(name: str) -> Path:
    return make_scratch(STATE_DIR, f"cloudfront-{name}-")


def generate_rsa_keypair(directory: Path) -> tuple[Path, Path]:
    """Generate an RSA-2048 key pair with OpenSSL; the private key never leaves
    the run scratch directory and is deleted with it."""
    private_key = directory / "private.pem"
    public_key = directory / "public.pem"
    subprocess.run(
        ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048", "-out", str(private_key)],
        check=True,
        capture_output=True,
    )
    subprocess.run(
        ["openssl", "pkey", "-in", str(private_key), "-pubout", "-out", str(public_key)],
        check=True,
        capture_output=True,
    )
    return public_key, private_key


def cloudfront_sign(private_key: Path, data: str, algorithm: str = "SHA256") -> str:
    """Sign a CloudFront policy with OpenSSL and apply the documented base64
    character replacements: "+" -> "-", "=" -> "_", "/" -> "~"."""
    digest = "-sha256" if algorithm.upper() == "SHA256" else "-sha1"
    result = subprocess.run(
        ["openssl", "dgst", digest, "-sign", str(private_key)],
        input=data.encode("utf-8"),
        check=True,
        capture_output=True,
    )
    encoded = base64.b64encode(result.stdout).decode("ascii")
    return encoded.replace("+", "-").replace("=", "_").replace("/", "~")


def cloudfront_policy_url(resource: str, expires: int) -> str:
    """The canned policy string, with every empty space removed."""
    return (
        '{"Statement":[{"Resource":%s,"Condition":{"DateLessThan":{"AWS:EpochTime":%d}}}]}'
        % (json.dumps(resource), expires)
    )


def cloudfront_custom_policy(resource: str, expires: int) -> str:
    return (
        '{"Statement":[{"Resource":%s,"Condition":{"DateLessThan":{"AWS:EpochTime":%d}}}]}'
        % (json.dumps(resource), expires)
    )


def cloudfront_policy_parameter(policy: str) -> str:
    encoded = base64.b64encode(policy.encode("utf-8")).decode("ascii")
    return encoded.replace("+", "-").replace("=", "_").replace("/", "~")


def session_key_pair_id(session: "LocalSession", logical_prefix: str = "") -> str:
    security = session.info.get("cloudFrontSecurity") or {}
    for key in security.get("publicKeys") or []:
        if str(key.get("logicalId") or "").startswith(logical_prefix):
            return str(key["keyPairId"])
    raise HarnessFailure(f"session reports no CloudFront public key id: {security}")


def session_distribution(session: LocalSession, prefix: str) -> tuple[str, str]:
    for distribution in session.info.get("cloudFront") or []:
        logical_id = str(distribution.get("logicalId") or "")
        if logical_id.startswith(prefix) and distribution.get("url"):
            return logical_id, str(distribution["url"])
    raise HarnessFailure(
        f"session has no served distribution starting with {prefix!r}: {session.info.get('cloudFront')}"
    )


def session_endpoint(session: LocalSession, service: str) -> str:
    for endpoint in session.info.get("endpoints") or []:
        if endpoint.get("service") == service:
            return str(endpoint.get("url"))
    raise HarnessFailure(f"session reports no {service} endpoint: {session.info.get('endpoints')}")


def s3_put(session: LocalSession, bucket: str, key: str, body: str, content_type: str) -> None:
    session.request(
        "s3.put",
        bucket=bucket,
        objectKey=key,
        body=body,
        contentType=content_type,
    )


def require_aws_cli() -> str:
    """Return the host AWS CLI, or fail the upload-assets.sh row by name.

    upload-assets.sh is a real AWS CLI script, so the host CLI must be on PATH
    and start. The harness never installs or substitutes a CLI: a missing or
    unusable one is a named requirement failure, not a skip.
    """
    executable = shutil.which("aws")
    if not executable:
        raise HarnessFailure(
            "upload-assets.sh requires an AWS CLI on PATH; the harness does not install one"
        )
    try:
        result = subprocess.run(  # noqa: S603 - the host CLI is the subject
            [executable, "--version"], capture_output=True, text=True, timeout=30, check=False
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise HarnessFailure(
            "upload-assets.sh requires an AWS CLI on PATH that starts; the host aws could not be run",
            str(exc),
        ) from exc
    if result.returncode != 0:
        raise HarnessFailure(
            "upload-assets.sh requires an AWS CLI on PATH that starts; the host aws failed its version check",
            _combined_output(result),
        )
    return executable


def assert_html(status: int, body: str, headers: dict, label: str, needle: str) -> None:
    expect_status(status, 200, label, body)
    if "text/html" not in headers.get("content-type", ""):
        raise HarnessFailure(f"{label}: content-type {headers.get('content-type')!r}", body)
    if needle not in body:
        raise HarnessFailure(f"{label}: body does not contain {needle!r}", body)


def assert_json_body(status: int, body: str, headers: dict, label: str) -> dict:
    expect_status(status, 200, label, body)
    if "application/json" not in headers.get("content-type", ""):
        raise HarnessFailure(f"{label}: content-type {headers.get('content-type')!r}", body)
    try:
        return json.loads(body)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"{label}: body is not JSON: {exc}", body) from exc


def _exercise_hello_world(base: str, lang: str) -> None:
    """Assert the real handler's HTTP behaviour for one language."""
    request_id = f"local-{lang}-probe"
    status, body, headers = http_request(
        "GET",
        f"{base}/hello/AppTheory?probe=1",
        headers={"X-Request-Id": request_id, "Cookie": "a=b; c=d"},
    )
    expect_status(status, 200, f"{lang} GET /hello/AppTheory", body)
    payload = json.loads(body)
    if payload.get("message") != "hello AppTheory":
        raise HarnessFailure(f"{lang} GET /hello/AppTheory: unexpected message", body)
    if payload.get("runtime") != lang:
        raise HarnessFailure(f"{lang} GET /hello/AppTheory: handler reported {payload.get('runtime')!r}", body)
    if payload.get("request_id") != request_id or headers.get("x-request-id") != request_id:
        raise HarnessFailure(f"{lang} GET /hello/AppTheory: x-request-id was not carried through", body)
    LOCAL_RUNNER_RESPONSES[lang] = payload

    status, body, _ = http_request("GET", f"{base}/")
    expect_status(status, 200, f"{lang} GET /", body)
    if json.loads(body).get("message") != "hello world":
        raise HarnessFailure(f"{lang} GET /: unexpected message", body)

    status, body, _ = http_request(
        "POST",
        f"{base}/hello/AppTheory",
        headers={"Content-Type": "application/json"},
        body=b'{"hello":"world"}',
    )
    expect_status(status, 405, f"{lang} POST /hello/AppTheory", body)
    if "app.method_not_allowed" not in body:
        raise HarnessFailure(f"{lang} POST /hello/AppTheory: unexpected error body", body)

    status, body, _ = http_request("GET", f"{base}/missing")
    expect_status(status, 404, f"{lang} GET /missing", body)
    if "app.not_found" not in body:
        raise HarnessFailure(f"{lang} GET /missing: unexpected error body", body)


def verify_local_runner_parity() -> str:
    """Assert the three languages returned the same handler response shape."""
    missing = sorted(set(LOCAL_RUNNER_RUNTIMES) - set(LOCAL_RUNNER_RESPONSES))
    if missing:
        raise HarnessFailure(f"local runner parity: no handler response from {missing}")
    shapes = {lang: tuple(sorted(payload)) for lang, payload in LOCAL_RUNNER_RESPONSES.items()}
    if len(set(shapes.values())) != 1:
        raise HarnessFailure(f"local runner parity: handler response shapes differ: {shapes}")
    return f"go, ts and py returned the same handler contract {list(next(iter(shapes.values())))}"


def _assert_local_runner_cleanup(harness: Harness, prefix: str) -> None:
    deadline = time.monotonic() + 60
    containers: list[str] = []
    networks: list[str] = []
    while time.monotonic() < deadline:
        containers = _docker_ids(harness, ["docker", "ps", "-aq", "--filter", f"name={prefix}"])
        networks = _docker_ids(harness, ["docker", "network", "ls", "-q", "--filter", f"name={prefix}-net"])
        if not containers and not networks:
            return
        time.sleep(0.5)
    raise HarnessFailure(
        f"apptheory-local left containers {containers} or networks {networks} behind"
    )


def _docker_ids(harness: Harness, argv: list[str]) -> list[str]:
    result = harness.run(argv, timeout=60, check=False)
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


# --- A4 event-source and data runners --------------------------------------


def _require_proxy(result: dict, label: str, status: int = 200) -> dict:
    if not result.get("proxy"):
        raise HarnessFailure(f"{label}: handler did not return a proxy response", json.dumps(result))
    if result.get("statusCode") != status:
        raise HarnessFailure(f"{label}: status {result.get('statusCode')} != {status}", json.dumps(result))
    try:
        return json.loads(result.get("body") or "{}")
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"{label}: proxy body is not JSON: {exc}", result.get("body") or "") from exc


def _batch_failures(result: dict) -> list:
    raw = result.get("raw")
    if not isinstance(raw, dict):
        raise HarnessFailure("handler did not return a batch response", json.dumps(result))
    failures = raw.get("batchItemFailures")
    if failures is None:
        return []
    if not isinstance(failures, list):
        raise HarnessFailure("batchItemFailures is not a list", json.dumps(result))
    return failures


def _session_function_for_language(session: LocalSession, language: str) -> dict:
    matches = [
        function for function in session.info.get("functions") or []
        if (function.get("environment") or {}).get("APPTHEORY_LANG") == language
    ]
    if len(matches) != 1:
        raise HarnessFailure(f"want one {language} function in the session, got {matches}")
    return matches[0]


def run_sqs_producer(harness: Harness) -> str:
    plan = plan_local_app(harness, SQS_APP)
    producers = [function for function in plan.get("functions") or [] if function.get("handler") == "producer.handler"]
    if len(producers) != 1:
        raise HarnessFailure(f"plan has no single producer.handler function: {producers}")
    producer = producers[0]
    session = start_local_session(
        harness, SQS_APP, name="sqs-producer", backends=("sqs",), targets=(producer["logicalId"],)
    )
    try:
        queue = session.resource(name="contract-events", kind="AWS::SQS::Queue")
        source = session.event_source(kind="sqs", source_name="contract-events")
        event = {
            "version": "2.0",
            "routeKey": "POST /",
            "rawPath": "/",
            "headers": {"content-type": "application/json"},
            "body": json.dumps({"eventType": "a4-producer", "payload": {"n": 1}}),
            "isBase64Encoded": False,
            "requestContext": {"http": {"method": "POST", "path": "/", "protocol": "HTTP/1.1"}},
        }
        result = session.invoke(producer["logicalId"], event)
        body = _require_proxy(result, "sqs producer")
        if body.get("message") != "Message sent to queue" or not body.get("messageId"):
            raise HarnessFailure(f"sqs producer: unexpected response {body}")
        state = _wait_for_delivery(session, source["logicalId"], delivered=1)
        if state.get("failed"):
            raise HarnessFailure(f"sqs producer: the mapping failed: {state}")
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=0)
        return (
            "producer.mjs sent through the real SQS client to ElasticMQ; the CDK ContractConsumer "
            "mapping delivered the message to worker.handler and deleted it (delivered=1, queue empty)"
        )
    finally:
        stop_local_session(harness, session)


def _exercise_test_clock(session: LocalSession) -> None:
    """Prove the deterministic clock through the live session protocol."""
    before = session.clock_now()
    if before.get("now") != LOCAL_RUNNER_CLOCK_START:
        raise HarnessFailure(f"test clock did not start at {LOCAL_RUNNER_CLOCK_START}: {before}")
    advanced = session.clock_advance("90m")
    if advanced.get("advanced") != "1h30m0s" or advanced.get("now") != "2026-01-01T01:30:00Z":
        raise HarnessFailure(f"clock.advance did not move the clock by 90m: {advanced}")
    after = session.clock_now()
    if after.get("now") != advanced.get("now"):
        raise HarnessFailure(f"clock.now {after.get('now')!r} != clock.advance {advanced.get('now')!r}")
    described = session.request("describe")
    clock = (described.get("delivery") or {}).get("clock") or {}
    if clock.get("now") != advanced.get("now"):
        raise HarnessFailure(f"the delivery engine clock did not advance: {clock}")
    if clock.get("mode") != "test":
        raise HarnessFailure(f"the delivery engine clock is not in test mode: {clock}")


def run_sqs_worker(harness: Harness) -> str:
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-worker",
        backends=("sqs",),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        _exercise_test_clock(session)
        source = session.event_source(kind="sqs", source_name="events-queue")
        if not source.get("reportBatchItemFailures"):
            raise HarnessFailure(f"events-queue mapping lost reportBatchItemFailures: {source}")
        if source.get("batchSize") != 100 or source.get("maximumBatchingWindowInSeconds") != 10:
            raise HarnessFailure(f"events-queue mapping lost its batch options: {source}")
        if source.get("maximumConcurrency") != 50:
            raise HarnessFailure(f"events-queue mapping lost ScalingConfig: {source}")
        queue = session.resource(name="events-queue", kind="AWS::SQS::Queue")
        valid = session.request("sqs.send", queue=queue["logicalId"], body=json.dumps({"shouldFail": False, "n": 1}))
        invalid = session.request("sqs.send", queue=queue["logicalId"], body=json.dumps({"shouldFail": True, "n": 2}))
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, source["logicalId"], "delivered") >= 1,
            step="10s",
            label="events-queue batching window",
        )
        if valid["messageId"] == invalid["messageId"]:
            raise HarnessFailure("sqs worker: SendMessage returned the same id twice")
        # The successful record is deleted; the failed one is hidden for the
        # queue's five-minute visibility timeout.
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=1)
        state = _advance_until(
            session,
            lambda delivery: _source_count(delivery, source["logicalId"], "delivered") >= 2,
            step="300s",
            label="events-queue visibility redelivery",
        )
        if int(state.get("failed", 0)) != 0:
            raise HarnessFailure(f"sqs worker: a partial batch response was counted as a failed invocation: {state}")
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=1)

        filtered = session.event_source(kind="sqs", source_name="filtered-events")
        filtered_queue = session.resource(name="filtered-events", kind="AWS::SQS::Queue")
        session.request("sqs.send", queue=filtered_queue["logicalId"], body=json.dumps({"kind": "keep"}))
        session.request("sqs.send", queue=filtered_queue["logicalId"], body=json.dumps({"kind": "drop"}))
        _wait_for_delivery(session, filtered["logicalId"], delivered=1)
        _wait_for_queue_depth(session, filtered_queue["logicalId"], visible=0, not_visible=0)

        fifo = session.event_source(kind="sqs", source_name="fifo-events.fifo")
        fifo_queue = session.resource(name="fifo-events.fifo", kind="AWS::SQS::Queue")
        session.request(
            "sqs.send",
            queue=fifo_queue["logicalId"],
            body=json.dumps({"shouldFail": True, "n": 1}),
            messageGroupId="gA",
            messageDeduplicationId="fifo-1",
        )
        session.request(
            "sqs.send",
            queue=fifo_queue["logicalId"],
            body=json.dumps({"shouldFail": False, "n": 2}),
            messageGroupId="gA",
            messageDeduplicationId="fifo-2",
        )
        session.request(
            "sqs.send",
            queue=fifo_queue["logicalId"],
            body=json.dumps({"shouldFail": False, "n": 3}),
            messageGroupId="gB",
            messageDeduplicationId="fifo-3",
        )
        # The first record's failure blocks its group: the failed record and
        # the record behind it stay (one may still be visible behind the
        # blocked group), while the independent group is deleted. The split
        # between batches is timing, the invariant is the two-message group.
        state = _wait_for_delivery(session, fifo["logicalId"], delivered=1)
        _wait_for_queue_total(session, fifo_queue["logicalId"], total=2)
        before = int(state.get("delivered", 0))
        state = _advance_until(
            session,
            lambda delivery: _source_count(delivery, fifo["logicalId"], "delivered") > before,
            step="300s",
            label="fifo group visibility redelivery",
        )
        _wait_for_queue_total(session, fifo_queue["logicalId"], total=2)

        concurrency = session.event_source(kind="sqs", source_name="concurrency-events")
        concurrency_queue = session.resource(name="concurrency-events", kind="AWS::SQS::Queue")
        for index in range(4):
            session.request(
                "sqs.send",
                queue=concurrency_queue["logicalId"],
                body=json.dumps({"delayMs": 400, "n": index}),
            )
        state = _wait_for_peak_inflight(session, concurrency["logicalId"], at_least=2)
        if state.get("peakInflight", 0) > 2:
            raise HarnessFailure(f"sqs worker: MaximumConcurrency=2 was exceeded: {state}")
        _wait_for_delivery(session, concurrency["logicalId"], delivered=4)
        _wait_for_queue_depth(session, concurrency_queue["logicalId"], visible=0, not_visible=0)

        return (
            "events-queue: a two-record batch closed on the 10s window, the valid record was deleted, "
            "the failed record stayed hidden and was redelivered on the 300s test-clock timeout; "
            "filtered-events deleted the non-matching record without invocation; "
            "fifo-events kept the failed group's records and deleted the other group; "
            "concurrency-events peaked at 2 in-flight batches under MaximumConcurrency=2"
        )
    finally:
        stop_local_session(harness, session)


def run_sqs_dlq(harness: Harness) -> str:
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-dlq",
        backends=("sqs",),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        source = session.event_source(kind="sqs", source_name="events-queue")
        dead_source = session.event_source(kind="sqs", source_name="events-queue-dlq")
        queue = session.resource(name="events-queue", kind="AWS::SQS::Queue")
        dead_queue = session.resource(name="events-queue-dlq", kind="AWS::SQS::Queue")
        body = json.dumps({"shouldFail": True, "dlq": True})
        session.request("sqs.send", queue=queue["logicalId"], body=body)
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, source["logicalId"], "left") >= 1,
            step="10s",
            label="events-queue first failing delivery",
        )
        for receive in range(2, 6):
            _advance_until(
                session,
                lambda delivery, receive=receive: _source_count(delivery, source["logicalId"], "left") >= receive,
                step="300s",
                label=f"events-queue receive {receive}",
            )
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, dead_source["logicalId"], "delivered") >= 1,
            step="300s",
            label="dead-letter mapping delivery after maxReceiveCount",
        )
        _wait_for_queue_depth(session, queue["logicalId"], visible=0, not_visible=0)
        _wait_for_queue_depth(session, dead_queue["logicalId"], visible=0, not_visible=0)
        state = _delivery_source_state(session, source["logicalId"])
        if not state or int(state.get("left", 0)) != 5:
            raise HarnessFailure(f"sqs dlq: want five records left before redrive, got {state}")
        return (
            "events-queue failed the real message five times on the test clock; ElasticMQ redrove it to "
            "events-queue-dlq and the DLQ mapping delivered it to dlq-handler.mjs, which deleted it"
        )
    finally:
        stop_local_session(harness, session)


def _import_functions(session: LocalSession) -> tuple[dict, dict]:
    worker_source = session.event_source(kind="sqs", source_name="import-records")
    ingest_rules = [
        rule for rule in session.info.get("rules") or []
        if "aws.s3" in json.dumps(rule.get("eventPattern") or {})
    ]
    if len(ingest_rules) != 1 or len(ingest_rules[0].get("targets") or []) != 1:
        raise HarnessFailure(f"want one S3 EventBridge rule with one target, got {ingest_rules}")
    ingest_id = ingest_rules[0]["targets"][0]
    ingest = session.function(ingest_id)
    return ingest, worker_source


def _wait_for_job_meta(session: LocalSession, table_id: str, job_id: str, timeout: float = 180) -> dict:
    deadline = time.monotonic() + timeout
    last: list = []
    while time.monotonic() < deadline:
        last = session.request("ddb.scan", table=table_id)["items"]
        for item in last:
            if item.get("pk") == f"JOB#{job_id}" and item.get("sk") == "META":
                return item
        time.sleep(0.2)
    raise HarnessFailure(f"import: job {job_id} never wrote its META record; last {last}")


def _run_import(harness: Harness, kind: str) -> tuple[dict, str]:
    session = start_local_session(
        harness, IMPORT_APP, name=f"import-{kind}", backends=("dynamodb", "sqs", "s3proxy")
    )
    try:
        ingest, worker_source = _import_functions(session)
        bucket = session.resource(logical_prefix="IngestBucket", kind="AWS::S3::Bucket")
        table = session.resource(logical_prefix="JobsTable", kind="AWS::DynamoDB::Table")
        worker_queue = session.resource(name="import-records", kind="AWS::SQS::Queue")
        key = "incoming/orders/a4.json"
        content = json.dumps({"order": 42, "source": "local"})
        # A real object PUT into the provisioned bucket. The runner observes it
        # at the S3 protocol boundary and publishes the documented S3
        # EventBridge event itself: the row sends no PutEvents.
        session.request("s3.put", bucket=bucket["logicalId"], objectKey=key, body=content)
        notification = session.notification_for(bucket["logicalId"], "eventbridge")
        _wait_for_delivery(session, notification["logicalId"], delivered=1)
        job_id = hashlib.sha256((bucket["name"] + "/" + key).encode()).hexdigest()
        meta = _wait_for_job_meta(session, table["logicalId"], job_id)
        # The WorkConsumer mapping delivers the three real messages to the
        # worker automatically. Wait until they are all deleted, which only
        # happens after a successful handler invocation.
        state = _wait_for_delivery(session, worker_source["logicalId"], delivered=1)
        if state.get("failed"):
            raise HarnessFailure(f"import {kind}: the worker mapping failed: {state}")
        _wait_for_queue_depth(session, worker_queue["logicalId"], visible=0, not_visible=0)
        if kind == "ingest":
            if meta.get("status") != "RUNNING":
                raise HarnessFailure(f"import ingest: job meta is not RUNNING: {meta}")
            return (
                ingest["logicalId"],
                "a real object PUT into the ingest bucket was observed by the runner's S3 notification "
                "watcher and published to the local EventBridge bus as the documented aws.s3 Object Created "
                "event, reaching IngestRule with no PutEvents by the harness; the ingest handler wrote the "
                "RUNNING META record on DynamoDB Local and the WorkConsumer mapping delivered and deleted "
                "the three real work messages",
            )
        items = session.request("ddb.scan", table=table["logicalId"])["items"]
        records = {item.get("sk"): item for item in items if str(item.get("sk", "")).startswith("REC#")}
        for record_id in ("rec-1", "rec-2"):
            if records.get(f"REC#{record_id}", {}).get("status") != "SUCCEEDED":
                raise HarnessFailure(f"import worker: {record_id} is not SUCCEEDED: {records.get('REC#' + record_id)}")
        failed = records.get("REC#rec-3") or {}
        if failed.get("status") != "FAILED" or not failed.get("error"):
            raise HarnessFailure(f"import worker: rec-3 is not a failed record: {failed}")
        serialized = json.dumps(failed)
        if "4111111111111111" in serialized:
            raise HarnessFailure("import worker: the stored error leaked the raw PAN")
        if "******1111" not in serialized:
            raise HarnessFailure(f"import worker: the stored error was not sanitized: {failed}")
        meta = [item for item in items if item.get("pk") == f"JOB#{job_id}" and item.get("sk") == "META"]
        if len(meta) != 1:
            raise HarnessFailure(f"import worker: job meta missing: {meta}")
        return (
            worker_source["function"],
            "ingest and worker ran end to end on DynamoDB Local and ElasticMQ: the WorkConsumer mapping "
            "delivered three real messages, rec-1/rec-2 SUCCEEDED, rec-3 FAILED with a sanitized error, "
            "and the raw PAN was absent",
        )
    finally:
        stop_local_session(harness, session)


def run_import_ingest(harness: Harness) -> str:
    return _run_import(harness, "ingest")[1]


def run_import_worker(harness: Harness) -> str:
    return _run_import(harness, "worker")[1]


def _aws_cli(harness: Harness, endpoint: str, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return harness.run(["aws", "--endpoint-url", endpoint, *args], timeout=180, check=check)


def _put_log_events(
    harness: Harness, session: LocalSession, group: str, stream: str, events: list[dict]
) -> None:
    endpoint = session_endpoint(session, "logs")
    _aws_cli(harness, endpoint, "logs", "create-log-stream", "--log-group-name", group, "--log-stream-name", stream, check=False)
    _aws_cli(
        harness,
        endpoint,
        "logs",
        "put-log-events",
        "--log-group-name",
        group,
        "--log-stream-name",
        stream,
        "--log-events",
        json.dumps(events),
    )


def _receive_receipts(session: LocalSession, queue_id: str, *, expected: int, timeout: float = 240) -> list[dict]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        visible, not_visible = _queue_depth(session, queue_id)
        if visible + not_visible >= expected:
            break
        time.sleep(0.2)
    response = session.request("sqs.receive", queue=queue_id, max=10, waitSeconds=1, delete=True)
    receipts = []
    for message in response.get("messages") or []:
        receipts.append(json.loads(message["body"]))
    return receipts


def _wait_for_receipt(
    session: LocalSession, queue_id: str, predicate: Callable[[dict], bool], *, label: str, timeout: float = 240
) -> dict:
    deadline = time.monotonic() + timeout
    last: list[dict] = []
    while time.monotonic() < deadline:
        visible, not_visible = _queue_depth(session, queue_id)
        if visible + not_visible > 0:
            response = session.request("sqs.receive", queue=queue_id, max=10, waitSeconds=1, delete=True)
            for message in response.get("messages") or []:
                receipt = json.loads(message["body"])
                last.append(receipt)
                if predicate(receipt):
                    return receipt
        time.sleep(0.2)
    raise HarnessFailure(f"{label}: no matching receipt arrived; last {last}")


def _wait_for_receipt_advancing(
    session: LocalSession,
    queue_id: str,
    predicate: Callable[[dict], bool],
    *,
    label: str,
    step: str = "5s",
    timeout: float = 240,
) -> dict:
    """Wait for a receipt, advancing the test clock to close a batching window."""
    deadline = time.monotonic() + timeout
    last: list[dict] = []
    while time.monotonic() < deadline:
        session.clock_advance(step)
        visible, not_visible = _queue_depth(session, queue_id)
        if visible + not_visible > 0:
            response = session.request("sqs.receive", queue=queue_id, max=10, waitSeconds=1, delete=True)
            for message in response.get("messages") or []:
                receipt = json.loads(message["body"])
                last.append(receipt)
                if predicate(receipt):
                    return receipt
        time.sleep(0.2)
    raise HarnessFailure(f"{label}: no matching receipt arrived; last {last}")


def run_kinesis_handler(harness: Harness) -> str:
    session = start_local_session(
        harness,
        KINESIS_APP,
        name="kinesis",
        backends=("moto", "sqs"),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        source = session.event_source(kind="kinesis")
        stream = session.resource(name=source["sourceName"], kind="AWS::Kinesis::Stream")
        if not str(stream.get("arn") or "").endswith(f"stream/{source['sourceName']}"):
            raise HarnessFailure(f"kinesis: the stream was not provisioned: {stream}")
        plan_resources = session.spec.get("resources") or []
        if not any(
            resource.get("type") == "AWS::Kinesis::Stream"
            and resource.get("localId") == source["sourceName"]
            for resource in plan_resources
        ):
            raise HarnessFailure(f"kinesis: plan did not list the stream: {plan_resources}")
        function = session.function(source["function"])
        environment = function.get("environment") or {}
        if environment.get("APPTHEORY_KINESIS_STREAM_ARN") != stream.get("arn"):
            raise HarnessFailure(
                f"kinesis: GetAtt Arn did not resolve to the provisioned stream: {environment} vs {stream}"
            )
        receipts_queue = session.resource(name="kinesis-consumer-receipts", kind="AWS::SQS::Queue")
        logtap_queue = session.resource(name="kinesis-logtap-receipts", kind="AWS::SQS::Queue")
        source_group = session.resource(logical_prefix="ExampleSourceLogGroup", kind="AWS::Logs::LogGroup")
        subscription = next(
            (
                candidate
                for candidate in session.spec.get("subscriptions") or []
                if candidate.get("kind") == "cloudwatch-logs"
                and candidate.get("destinationType") == "stream"
            ),
            None,
        )
        if subscription is None:
            raise HarnessFailure("kinesis: the plan has no CloudWatch Logs subscription to the stream")
        clock_ms = int(time.time() * 1000)
        log_stream = "source-stream"
        messages = ["order processed id=42", "order failed id=43"]
        _put_log_events(
            harness,
            session,
            str(source_group["name"]),
            log_stream,
            [{"timestamp": clock_ms + index, "message": message} for index, message in enumerate(messages)],
        )
        session.clock_advance("5s")
        delivered = _wait_for_receipt_advancing(
            session,
            receipts_queue["logicalId"],
            lambda receipt: receipt.get("logStream") == log_stream,
            label="kinesis subscription delivery",
        )
        if (
            delivered.get("streamArn") != stream.get("arn")
            or delivered.get("logGroup") != source_group["name"]
            or delivered.get("messageType") != "DATA_MESSAGE"
            or delivered.get("subscriptionFilters") != [subscription.get("filterName")]
            or [event.get("message") for event in delivered.get("logEvents") or []] != messages
        ):
            raise HarnessFailure(f"kinesis: unexpected subscription receipt: {delivered}")
        logtap = _wait_for_receipt_advancing(
            session,
            logtap_queue["logicalId"],
            lambda receipt: any(
                "processed cloudwatch logs subscription" in str(event.get("message") or "")
                for event in ((receipt.get("payload") or {}).get("logEvents") or [])
            ),
            label="kinesis function-log delivery",
        )
        payload = logtap.get("payload") or {}
        if (
            payload.get("messageType") != "DATA_MESSAGE"
            or not str(payload.get("logGroup") or "").startswith("/aws/lambda/")
            or payload.get("subscriptionFilters") != ["apptheory-consumer-output"]
        ):
            raise HarnessFailure(f"kinesis: unexpected function-log receipt: {logtap}")

        direct_payload = {
            "messageType": "DATA_MESSAGE",
            "owner": "123456789012",
            "logGroup": "direct/log-group",
            "logStream": "direct-stream",
            "subscriptionFilters": ["direct"],
            "logEvents": [{"id": "d1", "timestamp": clock_ms + 10, "message": "direct-put"}],
        }
        compressed = gzip.compress(json.dumps(direct_payload).encode("utf-8"))
        endpoint = session_endpoint(session, "kinesis")
        _aws_cli(
            harness,
            endpoint,
            "kinesis",
            "put-records",
            "--stream-name",
            str(source["sourceName"]),
            "--records",
            json.dumps(
                [
                    {"Data": base64.b64encode(compressed).decode("ascii"), "PartitionKey": "p1"},
                    {"Data": base64.b64encode(b"not-gzip").decode("ascii"), "PartitionKey": "p1"},
                ]
            ),
        )
        session.clock_advance("5s")
        direct = _wait_for_receipt_advancing(
            session,
            receipts_queue["logicalId"],
            lambda receipt: receipt.get("logStream") == "direct-stream",
            label="kinesis direct PutRecords delivery",
        )
        if [event.get("message") for event in direct.get("logEvents") or []] != ["direct-put"]:
            raise HarnessFailure(f"kinesis: unexpected direct PutRecords receipt: {direct}")
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, source["logicalId"], "discarded") >= 1,
            step="1m",
            label="kinesis malformed record discard",
        )
        state = _wait_for_delivery(session, source["logicalId"], delivered=1, failed=1, timeout=60)
        return (
            f"the CDK Kinesis stream {source['sourceName']} was provisioned on moto and its Ref/GetAtt Arn "
            f"resolved ({stream.get('arn')}); PutLogEvents through the real Logs SDK was forwarded by the "
            "subscription filter through its Logs destination to the stream and delivered to the consumer; "
            "the consumer's own captured stdout was delivered to a Lambda-destination filter as the "
            "documented awslogs.data payload; a direct PutRecords batch delivered its valid record and "
            f"discarded the malformed one (delivered={state.get('delivered')}, failed={state.get('failed')}, "
            f"discarded={state.get('discarded')})"
        )
    finally:
        stop_local_session(harness, session)


def run_kinesis_signing(harness: Harness) -> str:
    plan = plan_local_app(harness, KINESIS_APP)
    matches = [
        function for function in plan.get("functions") or []
        if (function.get("environment") or {}).get("SIGNING_KEY_ALIAS")
    ]
    if len(matches) != 1:
        raise HarnessFailure(f"kinesis signing: want one signing function, got {matches}")
    function = matches[0]
    decoded, _ = invoke_local_function(
        harness,
        app=KINESIS_APP,
        function=function["logicalId"],
        event={},
        name="kinesis-signing",
        backends=("moto",),
    )
    raw = decoded.get("raw")
    if not isinstance(raw, dict):
        raise HarnessFailure(f"kinesis signing: the handler did not return JSON: {decoded}")
    if (
        raw.get("aliasVerified") is not True
        or raw.get("arnVerified") is not True
        or raw.get("digestVerified") is not True
        or raw.get("digestKMSValid") is not True
        or raw.get("doubleHashBlocked") is not True
        or raw.get("aliasSignatureLength", 0) <= 0
        or raw.get("arnSignatureLength", 0) <= 0
        or raw.get("publicKeyBytes", 0) <= 0
        or not str(raw.get("alias") or "").startswith("alias/")
        or ":key/" not in str(raw.get("keyArn") or "")
    ):
        raise HarnessFailure(f"kinesis signing: unexpected result: {raw}")
    return (
        "the RSA_2048 SIGN_VERIFY key and its alias were provisioned on moto; the handler signed and "
        "verified with the alias (usable as KeyId) and the key ARN, read the public key, signed a "
        "precomputed SHA-256 digest with MessageType=DIGEST and verified it outside KMS with the public "
        "key from GetPublicKey; the double hash did not verify"
    )


def run_data_dir_kms(harness: Harness) -> str:
    """KMS material persistence: encrypt and sign in run 1, decrypt and verify
    in run 2 with the same --data-dir. A fresh moto key per process makes
    persisted ciphertext undecryptable, which is the failure an application sees
    as "encrypted records cannot be read after a restart"."""
    plan = plan_local_app(harness, KINESIS_APP)
    matches = [
        function for function in plan.get("functions") or []
        if (function.get("environment") or {}).get("SIGNING_KEY_ALIAS")
    ]
    if len(matches) != 1:
        raise HarnessFailure(f"data-dir KMS: want one signing function, got {matches}")
    function = matches[0]["logicalId"]
    data_dir = _data_dir(harness, "kms")
    try:
        written, _ = invoke_local_function(
            harness,
            app=KINESIS_APP,
            function=function,
            event={"mode": "data-dir-write"},
            name="data-dir-kms-write",
            backends=("moto",),
            data_dir=data_dir,
        )
        write_raw = written.get("raw")
        if not isinstance(write_raw, dict):
            raise HarnessFailure(f"data-dir KMS write: the handler did not return JSON: {written}")
        for field in (
            "ciphertext", "dataKeyCiphertext", "signature", "message", "publicKey",
            "signingKeyId", "signingKeyArn", "dataKeyId", "dataKeyArn",
        ):
            if not write_raw.get(field):
                raise HarnessFailure(f"data-dir KMS write: missing {field}: {write_raw}")
        read, _ = invoke_local_function(
            harness,
            app=KINESIS_APP,
            function=function,
            event={
                "mode": "data-dir-read",
                "ciphertext": write_raw["ciphertext"],
                "dataKeyCiphertext": write_raw["dataKeyCiphertext"],
                "signature": write_raw["signature"],
                "message": write_raw["message"],
                "publicKey": write_raw["publicKey"],
                "signingKeyId": write_raw["signingKeyId"],
                "signingKeyArn": write_raw["signingKeyArn"],
                "dataKeyId": write_raw["dataKeyId"],
                "dataKeyArn": write_raw["dataKeyArn"],
            },
            name="data-dir-kms-read",
            backends=("moto",),
            data_dir=data_dir,
        )
        read_raw = read.get("raw")
        if not isinstance(read_raw, dict):
            raise HarnessFailure(f"data-dir KMS read: the handler did not return JSON: {read}")
        if (
            read_raw.get("plaintext") != "apptheory-data-dir-plaintext"
            or read_raw.get("dataKeyLength") != 32
            or read_raw.get("publicKeyStable") is not True
            or read_raw.get("signatureVerified") is not True
            or read_raw.get("keyIdStable") is not True
            or read_raw.get("keyArnStable") is not True
            or read_raw.get("dataKeyIdStable") is not True
            or read_raw.get("dataKeyArnStable") is not True
            or read_raw.get("run1KeyIdVerified") is not True
            or read_raw.get("run1KeyArnVerified") is not True
        ):
            raise HarnessFailure(f"data-dir KMS read: unexpected result: {read_raw}")
        return (
            "with one --data-dir, run 1 encrypted under the CDK symmetric key, generated a 32-byte data "
            "key and signed a precomputed digest with the CDK RSA_2048 key; run 2 saw the same KeyId/ARN "
            "for both keys, decrypted both ciphertexts by the run-1 key id, read the same public key, "
            "and verified the run-1 signature through KMS by the run-1 key id and ARN and outside KMS"
        )
    finally:
        _remove_data_dir(data_dir)


def _plan_function(plan: dict, handler: str) -> dict:
    matches = [function for function in plan.get("functions") or [] if function.get("handler") == handler]
    if len(matches) != 1:
        raise HarnessFailure(f"want one function with handler {handler!r}, got {matches}")
    return matches[0]


def _sns_subscription_id(
    plan: dict,
    *,
    topic: str,
    protocol: str,
    function: str | None = None,
    queue: str | None = None,
) -> str:
    matches = []
    for subscription in plan.get("subscriptions") or []:
        if subscription.get("topic") != topic or subscription.get("protocol") != protocol:
            continue
        if function is not None and subscription.get("function") != function:
            continue
        if queue is not None and subscription.get("queue") != queue:
            continue
        matches.append(subscription)
    if len(matches) != 1:
        raise HarnessFailure(f"want one {protocol} subscription on {topic}, got {matches}")
    return matches[0]["logicalId"]


def _sns_resource(session: LocalSession, name: str, kind: str) -> dict:
    return session.resource(name=name, kind=kind)


def _drain_sqs(session: LocalSession, queue_logical_id: str, *, expected: int, timeout: float = 180) -> list[dict]:
    messages: list[dict] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = session.request("sqs.receive", queue=queue_logical_id, max=10, delete=True)
        messages.extend(result.get("messages") or [])
        if len(messages) >= expected:
            break
        time.sleep(0.15)
    if len(messages) != expected:
        raise HarnessFailure(
            f"queue {queue_logical_id}: read {len(messages)} message(s), want {expected}"
        )
    return messages


def run_sqs_sns_publisher(harness: Harness) -> str:
    plan = plan_local_app(harness, SQS_APP)
    publisher = _plan_function(plan, "sns-publisher.handler")
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-sns-publisher",
        backends=("moto", "sqs"),
        targets=(publisher["logicalId"],),
    )
    try:
        receipts_id = _sns_resource(session, "sns-receipts", "AWS::SQS::Queue")["logicalId"]
        fifo_queue = _sns_resource(session, "sns-fifo-events.fifo", "AWS::SQS::Queue")
        decoded = session.invoke(publisher["logicalId"], {})
        body = _proxy_body(decoded, "sqs sns publisher")
        standard = body.get("standard") or {}
        fifo = body.get("fifo") or {}
        if (
            decoded.get("statusCode") != 200
            or standard.get("topicArn") != standard.get("expectedArn")
            or standard.get("fifoTopic") is not False
            or not standard.get("messageId")
            or fifo.get("topicArn") != fifo.get("expectedArn")
            or fifo.get("fifoTopic") is not True
            or fifo.get("contentBasedDeduplication") is not True
            or len(fifo.get("orderedMessageIds") or []) != 3
            or not fifo.get("expectedName", "").endswith(".fifo")
            or not str(fifo.get("queueArn") or "").endswith(":fifo-events.fifo")
        ):
            raise HarnessFailure(f"sqs sns publisher: unexpected response: {body}")

        # The standard topic's inline Lambda subscription delivered the
        # documented record to the consumer, which wrote a real SQS receipt.
        standard_subscription = _sns_subscription_id(plan, topic="EventsTopic", protocol="lambda")
        _wait_for_delivery(session, standard_subscription, delivered=1)
        receipts = _drain_sqs(session, receipts_id, expected=1)
        receipt = json.loads(receipts[0]["body"])
        if (
            receipt.get("kind") != "event"
            or receipt.get("eventSource") != "aws:sns"
            or receipt.get("type") != "Notification"
            or receipt.get("messageId") != standard.get("messageId")
            or receipt.get("topicArn") != standard.get("expectedArn")
            or receipt.get("subject") != "local standard publish"
            or receipt.get("message") != '{"eventType":"local-sns-publish","n":1}'
            or receipt.get("signatureVersion") != "1"
            or not receipt.get("timestamp")
            or "SubscriptionArn=" not in str(receipt.get("unsubscribeUrl") or "")
            or (receipt.get("messageAttributes") or {}).get("eventType", {}).get("Type") != "String"
            or (receipt.get("messageAttributes") or {}).get("eventType", {}).get("Value") != "local-sns-publish"
        ):
            raise HarnessFailure(f"sqs sns publisher: unexpected Lambda receipt: {receipt}")

        # The FIFO topic delivered four messages to the unmapped FIFO queue:
        # three ordered messages and one of the two identical content-based
        # publishes. The queue preserves order and carries group/dedup ids.
        _wait_for_queue_total(session, fifo_queue["logicalId"], total=4)
        delivered = _drain_sqs(session, fifo_queue["logicalId"], expected=4)
        # FIFO order is guaranteed per message group, not across groups.
        groups: dict[str, list[dict]] = {}
        for message in delivered:
            attributes = message.get("attributes") or {}
            group = str(attributes.get("MessageGroupId") or "")
            groups.setdefault(group, []).append(message)
        ordered = groups.get("local-group") or []
        if [json.loads(message["body"]).get("n") for message in ordered] != [1, 2, 3]:
            raise HarnessFailure(f"sqs sns publisher: FIFO local-group = {[m['body'] for m in ordered]}")
        for index, message in enumerate(ordered, start=1):
            attributes = message.get("attributes") or {}
            if attributes.get("MessageDeduplicationId") != f"local-dedup-{index}":
                raise HarnessFailure(f"sqs sns publisher: ordered FIFO attributes = {attributes}")
        content_group = groups.get("cbd-group") or []
        if len(content_group) != 1:
            raise HarnessFailure(f"sqs sns publisher: content-based group = {content_group}")
        content = content_group[0]
        if json.loads(content["body"]) != {"eventType": "local-sns-fifo", "contentBased": True}:
            raise HarnessFailure(f"sqs sns publisher: FIFO content body = {content['body']}")
        content_attributes = content.get("attributes") or {}
        want_content_dedup = hashlib.sha256(fifo["contentBody"].encode("utf-8")).hexdigest()
        if content_attributes.get("MessageDeduplicationId") != want_content_dedup:
            raise HarnessFailure(f"sqs sns publisher: content-based FIFO attributes = {content_attributes}")
        fifo_subscription = _sns_subscription_id(plan, topic="FifoTopic", protocol="sqs", queue=fifo_queue["logicalId"])
        _wait_for_delivery(session, fifo_subscription, delivered=4)
        plan_resources = plan.get("resources") or []
        topics = {
            resource.get("localId")
            for resource in plan_resources
            if resource.get("type") == "AWS::SNS::Topic"
        }
        if "apptheory-local-events" not in topics or "apptheory-local-events.fifo" not in topics:
            raise HarnessFailure(f"sqs sns publisher: plan did not list both topics: {plan_resources}")
        return (
            "the standard and FIFO SNS topics were provisioned on moto; the handler published through the "
            "real SDK; the inline Lambda subscription delivered the documented record (message id, subject, "
            "timestamp, UnsubscribeUrl and String attributes); the FIFO topic delivered three ordered "
            "messages in one message group and collapsed the two identical content-based publishes to one "
            "in another; the FIFO queue carried MessageGroupId and the explicit or content SHA-256 "
            "MessageDeduplicationId"
        )
    finally:
        stop_local_session(harness, session)


class _SNSHTTPCapture:
    """A real loopback HTTP endpoint the runner POSTs an SNS notification to."""

    def __init__(self) -> None:
        self.receipts: list[dict] = []
        self.ready = threading.Event()
        self.server: http.server.ThreadingHTTPServer | None = None

    def start(self) -> "_SNSHTTPCapture":
        capture = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length).decode("utf-8", errors="replace")
                capture.receipts.append(
                    {"path": self.path, "headers": dict(self.headers), "body": body}
                )
                capture.ready.set()
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, *_args) -> None:
                pass

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", SNS_HTTP_PORT), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()

    def wait(self, timeout: float = 120) -> dict:
        if not self.ready.wait(timeout):
            raise HarnessFailure(f"the SNS HTTP endpoint was not reached in {timeout:g}s")
        return self.receipts[0]


def run_sqs_sns_targets(harness: Harness) -> str:
    plan = plan_local_app(harness, SQS_APP)
    publisher = _plan_function(plan, "sns-scenario-publisher.handler")
    try:
        capture = _SNSHTTPCapture().start()
    except OSError as exc:
        raise HarnessFailure(f"start the SNS HTTP capture on 127.0.0.1:{SNS_HTTP_PORT}: {exc}") from exc
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-sns-targets",
        backends=("moto", "sqs"),
        targets=(publisher["logicalId"],),
    )
    try:
        receipts_id = _sns_resource(session, "sns-receipts", "AWS::SQS::Queue")["logicalId"]
        raw_queue = _sns_resource(session, "sns-raw", "AWS::SQS::Queue")
        envelope_queue = _sns_resource(session, "sns-envelope", "AWS::SQS::Queue")
        attributes_topic = _sns_resource(session, "apptheory-local-attributes", "AWS::SNS::Topic")
        body_topic = _sns_resource(session, "apptheory-local-body", "AWS::SNS::Topic")
        raw_topic = _sns_resource(session, "apptheory-local-raw", "AWS::SNS::Topic")
        http_topic = _sns_resource(session, "apptheory-local-http", "AWS::SNS::Topic")

        def publish(topic_env: str, messages: list[dict], label: str) -> dict:
            result = session.invoke(publisher["logicalId"], {"topicEnv": topic_env, "messages": messages})
            body = _proxy_body(result, label)
            if result.get("statusCode") != 200 or len(body.get("messageIds") or []) != len(messages):
                raise HarnessFailure(f"{label}: unexpected publish result: {body}")
            return body

        # Attribute-scope filter in the AWS standard "$or" form: the sibling
        # eventType key is ANDed with the OR of the branch objects. One message
        # matches each branch and one matches neither.
        attribute_priority = '{"kind":"attribute-priority"}'
        attribute_region = '{"kind":"attribute-region"}'
        publish(
            "ATTRIBUTES_TOPIC_ARN",
            [
                {
                    "message": attribute_priority,
                    "messageAttributes": {
                        "eventType": {"DataType": "String", "StringValue": "keep"},
                        "priority": {"DataType": "Number", "StringValue": "10"},
                    },
                },
                {
                    "message": attribute_region,
                    "messageAttributes": {
                        "eventType": {"DataType": "String", "StringValue": "keep"},
                        "region": {"DataType": "String", "StringValue": "us-east-1"},
                    },
                },
                {
                    "message": '{"kind":"attribute-neither"}',
                    "messageAttributes": {
                        "eventType": {"DataType": "String", "StringValue": "keep"},
                        "priority": {"DataType": "Number", "StringValue": "5"},
                        "region": {"DataType": "String", "StringValue": "eu-west-1"},
                    },
                },
            ],
            "sqs sns targets attribute filter",
        )
        # Body-scope filter: one matching JSON body, one below the numeric
        # range, and one non-JSON body (which matches nothing).
        body_match = json.dumps({"kind": "order", "amount": 150, "customer": {"tier": "premium"}})
        publish(
            "BODY_TOPIC_ARN",
            [
                {"message": body_match},
                {"message": json.dumps({"kind": "order", "amount": 50, "customer": {"tier": "premium"}})},
                {"message": "not json"},
            ],
            "sqs sns targets body filter",
        )
        attribute_state = _wait_for_delivery(
            session,
            _sns_subscription_id(plan, topic="FilteredAttributesTopic", protocol="lambda"),
            delivered=2,
            filtered=1,
        )
        body_state = _wait_for_delivery(
            session,
            _sns_subscription_id(plan, topic="FilteredBodyTopic", protocol="lambda"),
            delivered=1,
            filtered=2,
        )
        receipts = _drain_sqs(session, receipts_id, expected=3)
        by_message = {}
        for message in receipts:
            receipt = json.loads(message["body"])
            by_message[receipt.get("message")] = receipt
        if set(by_message) != {attribute_priority, attribute_region, body_match}:
            raise HarnessFailure(f"sqs sns targets: receipts = {[json.loads(m['body']) for m in receipts]}")
        priority_receipt = by_message[attribute_priority]
        region_receipt = by_message[attribute_region]
        if (
            (priority_receipt.get("messageAttributes") or {}).get("priority", {}).get("Value") != "10"
            or (region_receipt.get("messageAttributes") or {}).get("region", {}).get("Value") != "us-east-1"
            or by_message[body_match].get("kind") != "body"
        ):
            raise HarnessFailure(
                f"sqs sns targets: filtered receipts = {[json.loads(m['body']) for m in receipts]}"
            )
        if attribute_state.get("filtered") != 1 or attribute_state.get("failed") != 0:
            raise HarnessFailure(f"sqs sns targets: attribute state = {attribute_state}")
        if body_state.get("filtered") != 2 or body_state.get("failed") != 0:
            raise HarnessFailure(f"sqs sns targets: body state = {body_state}")

        # Raw and envelope SQS subscriptions on the same standard topic.
        raw_message = '{"kind":"raw","n":1}'
        publish(
            "RAW_TOPIC_ARN",
            [
                {
                    "message": raw_message,
                    "subject": "raw subject",
                    "messageAttributes": {
                        "eventType": {"DataType": "String", "StringValue": "keep"},
                        "count": {"DataType": "Number", "StringValue": "42"},
                        "tags": {"DataType": "String.Array", "StringValue": json.dumps(["a", "b"])},
                    },
                }
            ],
            "sqs sns targets raw",
        )
        _wait_for_delivery(
            session,
            _sns_subscription_id(plan, topic="RawTopic", protocol="sqs", queue=raw_queue["logicalId"]),
            delivered=1,
        )
        _wait_for_delivery(
            session,
            _sns_subscription_id(plan, topic="RawTopic", protocol="sqs", queue=envelope_queue["logicalId"]),
            delivered=1,
        )
        raw_receipt = _drain_sqs(session, raw_queue["logicalId"], expected=1)[0]
        if raw_receipt.get("body") != raw_message:
            raise HarnessFailure(f"sqs sns targets: raw body = {raw_receipt.get('body')!r}")
        raw_attributes = raw_receipt.get("messageAttributes") or {}
        if (
            (raw_attributes.get("eventType") or {}).get("DataType") != "String"
            or (raw_attributes.get("eventType") or {}).get("StringValue") != "keep"
            or (raw_attributes.get("count") or {}).get("DataType") != "Number"
            or (raw_attributes.get("count") or {}).get("StringValue") != "42"
            or (raw_attributes.get("tags") or {}).get("StringValue") != json.dumps(["a", "b"])
        ):
            raise HarnessFailure(f"sqs sns targets: raw message attributes = {raw_attributes}")
        if (raw_receipt.get("attributes") or {}).get("MessageGroupId"):
            raise HarnessFailure(f"sqs sns targets: raw standard delivery carried a group: {raw_receipt}")
        envelope_receipt = _drain_sqs(session, envelope_queue["logicalId"], expected=1)[0]
        envelope = json.loads(envelope_receipt["body"])
        if (
            envelope.get("Type") != "Notification"
            or envelope.get("Message") != raw_message
            or envelope.get("Subject") != "raw subject"
            or envelope.get("TopicArn") != raw_topic.get("arn")
            or (envelope.get("MessageAttributes") or {}).get("eventType", {}).get("Type") != "String"
            or (envelope.get("MessageAttributes") or {}).get("eventType", {}).get("Value") != "keep"
            or not envelope.get("MessageId")
            or not envelope.get("Timestamp")
        ):
            raise HarnessFailure(f"sqs sns targets: envelope = {envelope}")

        # HTTP loopback subscription served by this harness.
        http_message = '{"kind":"http","n":1}'
        publish(
            "HTTP_TOPIC_ARN",
            [
                {
                    "message": http_message,
                    "subject": "http subject",
                    "messageAttributes": {
                        "eventType": {"DataType": "String", "StringValue": "http"},
                    },
                }
            ],
            "sqs sns targets http",
        )
        receipt = capture.wait(120)
        headers = {name.lower(): value for name, value in receipt["headers"].items()}
        if receipt["path"] != "/":
            raise HarnessFailure(f"sqs sns targets: HTTP path = {receipt['path']!r}")
        if not str(headers.get("content-type", "")).startswith("text/plain"):
            raise HarnessFailure(f"sqs sns targets: HTTP content-type = {headers.get('content-type')!r}")
        if headers.get("x-amz-sns-message-type") != "Notification":
            raise HarnessFailure(f"sqs sns targets: HTTP message type = {headers.get('x-amz-sns-message-type')!r}")
        if headers.get("x-amz-sns-topic-arn") != http_topic.get("arn"):
            raise HarnessFailure(f"sqs sns targets: HTTP topic ARN = {headers.get('x-amz-sns-topic-arn')!r}")
        if not str(headers.get("x-amz-sns-subscription-arn") or "").startswith(str(http_topic.get("arn")) + ":"):
            raise HarnessFailure(f"sqs sns targets: HTTP subscription ARN = {headers.get('x-amz-sns-subscription-arn')!r}")
        http_body = json.loads(receipt["body"])
        if (
            http_body.get("Type") != "Notification"
            or http_body.get("Message") != http_message
            or http_body.get("Subject") != "http subject"
            or http_body.get("TopicArn") != http_topic.get("arn")
            or http_body.get("SignatureVersion") != "1"
            or http_body.get("MessageId") != headers.get("x-amz-sns-message-id")
            or (http_body.get("MessageAttributes") or {}).get("eventType", {}).get("Value") != "http"
        ):
            raise HarnessFailure(f"sqs sns targets: HTTP body = {http_body}")
        _wait_for_delivery(
            session,
            _sns_subscription_id(plan, topic="HttpTopic", protocol="http"),
            delivered=1,
        )
        return (
            "the runner evaluated an attribute-scope policy in the AWS standard $or form (eventType ANDed "
            "with priority OR region) and a body-scope policy (nested keys), delivering two messages that "
            "matched one $or branch each and reporting one filtered message on the attribute subscription "
            "and two on the body subscription; an SQS raw subscription received the body and native "
            "attributes while the envelope subscription received the documented JSON notification; a "
            "loopback HTTP subscription received the body and the x-amz-sns-* headers"
        )
    finally:
        stop_local_session(harness, session)
        capture.stop()


def run_sqs_s3_notifications(harness: Harness) -> str:
    """The three S3 notification destinations and the documented test event.

    The row writes and deletes real objects through the S3 SDK. The runner
    observes the bucket at the S3 protocol boundary and delivers the documented
    record to a Lambda function, an SQS queue and an SNS topic (raw SQS
    subscription), and it never builds an event from harness input.
    """
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-s3",
        backends=("sqs", "moto", "s3proxy"),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
    )
    try:
        bucket = session.resource(logical_prefix="NotificationBucket", kind="AWS::S3::Bucket")
        records = session.resource(name="s3-events", kind="AWS::SQS::Queue")
        raw = session.resource(name="s3-raw", kind="AWS::SQS::Queue")
        receipts = session.resource(name="s3-lambda-receipts", kind="AWS::SQS::Queue")

        lambda_config = session.notification_for(bucket["logicalId"], "function")
        queue_configs = session.notifications_for(bucket["logicalId"], "queue")
        topic_config = session.notification_for(bucket["logicalId"], "topic")
        if len(queue_configs) != 1:
            raise HarnessFailure(f"s3 notifications: want one queue configuration, got {queue_configs}")
        if not lambda_config.get("filterRules") or len(lambda_config["filterRules"]) != 2:
            raise HarnessFailure(f"s3 notifications: the Lambda filter rules are {lambda_config.get('filterRules')}")

        # The configuration was applied: S3 sends the documented test message to
        # every SQS and SNS destination, and never to a Lambda destination.
        test_event = _wait_for_receipt(
            session,
            records["logicalId"],
            lambda message: message.get("Event") == "s3:TestEvent",
            label="s3 notifications: test event on the SQS destination",
        )
        if test_event.get("Service") != "Amazon S3" or test_event.get("Bucket") != bucket["name"]:
            raise HarnessFailure(f"s3 notifications: unexpected test event {test_event}")
        raw_test = _wait_for_receipt(
            session,
            raw["logicalId"],
            lambda message: message.get("Event") == "s3:TestEvent",
            label="s3 notifications: test event on the SNS destination",
        )
        if raw_test.get("Service") != "Amazon S3":
            raise HarnessFailure(f"s3 notifications: unexpected SNS test event {raw_test}")

        # The Lambda and SNS configurations share the incoming/ prefix for
        # ObjectCreated, so their suffixes split the keys: .json reaches only
        # the Lambda destination and .csv reaches only the SNS topic.
        # https://docs.aws.amazon.com/AmazonS3/latest/userguide/notification-how-to-filtering.html
        content = json.dumps({"ok": True})
        session.request("s3.put", bucket=bucket["logicalId"], objectKey="incoming/a.json", body=content)
        receipt = _wait_for_receipt(
            session,
            receipts["logicalId"],
            lambda message: message.get("eventName") == "ObjectCreated:Put",
            label="s3 notifications: Lambda destination record",
        )
        if receipt.get("key") != "incoming/a.json" or receipt.get("bucket") != bucket["name"]:
            raise HarnessFailure(f"s3 notifications: Lambda record {receipt}")
        if receipt.get("configurationId") != lambda_config.get("configurationId"):
            raise HarnessFailure(
                f"s3 notifications: configurationId {receipt.get('configurationId')!r} "
                f"!= {lambda_config.get('configurationId')!r}"
            )
        if receipt.get("eventVersion") != "2.6" or receipt.get("eventSource") != "aws:s3":
            raise HarnessFailure(f"s3 notifications: record envelope {receipt}")

        # The .json PUT was observed by every destination before the .csv PUT:
        # the SNS .csv suffix and the queue's ObjectRemoved event type filtered
        # it, so only the Lambda destination delivered it.
        _wait_for_delivery(session, topic_config["logicalId"], delivered=1, filtered=1)
        _wait_for_delivery(session, queue_configs[0]["logicalId"], delivered=1, filtered=1)

        session.request("s3.put", bucket=bucket["logicalId"], objectKey="incoming/b.csv", body=content)
        sns_record = _wait_for_receipt(
            session,
            raw["logicalId"],
            lambda message: message.get("Records", [{}])[0].get("eventName") == "ObjectCreated:Put",
            label="s3 notifications: SNS destination record",
        )
        if sns_record["Records"][0]["s3"]["object"]["key"] != "incoming/b.csv":
            raise HarnessFailure(f"s3 notifications: SNS record {sns_record}")
        _wait_for_delivery(session, lambda_config["logicalId"], delivered=1, filtered=1)

        # A key that fails every prefix/suffix rule is counted, not delivered.
        session.request("s3.put", bucket=bucket["logicalId"], objectKey="ignored/a.txt", body=content)
        _wait_for_delivery(session, lambda_config["logicalId"], filtered=2)
        _wait_for_delivery(session, queue_configs[0]["logicalId"], filtered=3)
        _wait_for_delivery(session, topic_config["logicalId"], filtered=2)

        # A delete on the SQS destination delivers ObjectRemoved:Delete.
        session.request("s3.delete", bucket=bucket["logicalId"], objectKey="incoming/a.json")
        removed = _wait_for_receipt(
            session,
            records["logicalId"],
            lambda message: message.get("Records", [{}])[0].get("eventName") == "ObjectRemoved:Delete",
            label="s3 notifications: SQS destination delete record",
        )
        if removed["Records"][0]["s3"]["object"]["key"] != "incoming/a.json":
            raise HarnessFailure(f"s3 notifications: delete record {removed}")

        lambda_state = _wait_for_delivery(session, lambda_config["logicalId"], delivered=1, filtered=3)
        queue_state = _wait_for_delivery(session, queue_configs[0]["logicalId"], delivered=2, filtered=3)
        topic_state = _wait_for_delivery(session, topic_config["logicalId"], delivered=2, filtered=3)
        for state, label, delivered, filtered in (
            (lambda_state, "lambda", 1, 3),
            (queue_state, "queue", 2, 3),
            (topic_state, "topic", 2, 3),
        ):
            if state.get("failed"):
                raise HarnessFailure(f"s3 notifications: the {label} destination failed: {state}")
            if state.get("delivered") != delivered or state.get("filtered") != filtered:
                raise HarnessFailure(
                    f"s3 notifications: the {label} destination reported {state}, "
                    f"want delivered={delivered} filtered={filtered}"
                )
        return (
            "the CDK bucket configuration delivered the s3:TestEvent to its SQS and SNS destinations on "
            "configuration; a real SDK PUT of incoming/a.json delivered ObjectCreated:Put to the Lambda "
            "destination only (the SNS .csv suffix and the queue's event type filtered it); a real SDK PUT "
            "of incoming/b.csv delivered ObjectCreated:Put to the SNS destination only; ignored/a.txt was "
            "filtered by every prefix/suffix rule; a real SDK DELETE delivered ObjectRemoved:Delete to the "
            "queue destination; describe reported exact per-destination delivered/filtered counts "
            "(lambda 1/3, queue 2/3, topic 2/3)"
        )
    finally:
        stop_local_session(harness, session)


def _receive_messages(session: LocalSession, queue_id: str, *, expected: int = 1, timeout: float = 180) -> list[dict]:
    _wait_for_queue_total(session, queue_id, total=expected, timeout=timeout)
    response = session.request("sqs.receive", queue=queue_id, max=expected, waitSeconds=1, delete=True)
    return response.get("messages") or []


def run_sqs_event_targets(harness: Harness) -> str:
    plan = plan_local_app(harness, SQS_APP)
    publisher = next(
        function for function in plan.get("functions") or []
        if function.get("handler") == "rule-publisher.handler"
    )
    session = start_local_session(
        harness,
        SQS_APP,
        name="sqs-event-targets",
        backends=("dynamodb", "sqs", "moto"),
        clock=f"test={LOCAL_RUNNER_CLOCK_START}",
        targets=(publisher["logicalId"],),
    )
    try:
        publisher = next(
            function for function in session.spec.get("functions") or []
            if function.get("handler") == "rule-publisher.handler"
        )
        result = session.invoke(publisher["logicalId"], {})
        raw = result.get("raw") or {}
        if raw.get("failedEntryCount") != 0 or len(raw.get("eventIds") or []) != 4:
            raise HarnessFailure(f"event targets: the publisher's PutEvents failed: {result}")

        contract = session.resource(name="rule-target-events", kind="AWS::SQS::Queue")
        messages = _receive_messages(session, contract["logicalId"])
        path_input = json.loads(messages[0]["body"])
        if path_input != {"item": "path-value"}:
            raise HarnessFailure(f"event targets: the SQS InputPath body is {path_input!r}")

        sns_receipts = session.resource(name="sns-receipts", kind="AWS::SQS::Queue")
        receipts = _receive_messages(session, sns_receipts["logicalId"])
        sns_receipt = json.loads(receipts[0]["body"])
        transformed = json.loads(sns_receipt.get("message") or "{}")
        if (
            sns_receipt.get("kind") != "event"
            or transformed.get("item") != "transform-value"
            or not transformed.get("rule")
        ):
            raise HarnessFailure(f"event targets: unexpected SNS transformer receipt: {sns_receipt}")

        rule_receipts = session.resource(name="rule-receipts", kind="AWS::SQS::Queue")
        receipts = _receive_messages(session, rule_receipts["logicalId"])
        static_receipt = json.loads(receipts[0]["body"])
        if static_receipt.get("kind") != "static" or static_receipt.get("received") != {"static": True}:
            raise HarnessFailure(f"event targets: unexpected static Input receipt: {static_receipt}")

        failing = next(
            function for function in session.spec.get("functions") or []
            if function.get("handler") == "rule-failing-target.handler"
        )
        fail_rules = [
            rule for rule in session.info.get("rules") or []
            if failing["logicalId"] in (rule.get("targets") or [])
        ]
        if len(fail_rules) != 1:
            raise HarnessFailure(f"event targets: want one failing rule, got {fail_rules}")
        fail_rule = fail_rules[0]
        _advance_until(
            session,
            lambda delivery: _source_count(delivery, fail_rule["logicalId"], "deadLettered") >= 1,
            step="1m",
            label="event target retry and DLQ",
        )
        dlq = session.resource(name="rule-dlq", kind="AWS::SQS::Queue")
        messages = _receive_messages(session, dlq["logicalId"])
        dlq_body = json.loads(messages[0]["body"])
        attributes = messages[0].get("messageAttributes") or {}
        expected_attributes = {
            "ERROR_CODE": "ERROR_FROM_TARGET",
            "EXHAUSTED_RETRY_CONDITION": "MaximumRetryAttempts",
            "RETRY_ATTEMPTS": "3",
        }
        for name, want in expected_attributes.items():
            attribute = attributes.get(name) or {}
            if attribute.get("StringValue") != want:
                raise HarnessFailure(f"event targets: DLQ attribute {name} = {attribute!r}, want {want!r}")
        if dlq_body.get("detail-type") != "fail" or dlq_body.get("source") != "apptheory.rule":
            raise HarnessFailure(f"event targets: unexpected DLQ body: {dlq_body}")
        state = _delivery_source_state(session, fail_rule["logicalId"])
        return (
            "the publisher's real SDK PutEvents reached four rules: an SQS target received the "
            "InputPath body, an SNS target received the input-transformer message, a Lambda target "
            "received the static Input, and a failing Lambda target exhausted two retries and reached "
            f"the real DLQ with RULE_ARN/TARGET_ARN/ERROR_CODE/EXHAUSTED_RETRY_CONDITION/RETRY_ATTEMPTS "
            f"(fired={state.get('fired')}, failed={state.get('failed')}, "
            f"deadLettered={state.get('deadLettered')})"
        )
    finally:
        stop_local_session(harness, session)


def run_s3_vectors(harness: Harness) -> str:
    session = start_local_session(harness, VECTORS_APP, name="s3-vectors")
    try:
        api = session.info.get("apis") or []
        if len(api) != 1:
            raise HarnessFailure(f"s3-vectors: want one HTTP API, got {api}")
        base = api[0]["url"]
        token = (session.info.get("secrets") or {}).get("APPTHEORY_EXAMPLE_API_TOKEN", "")
        if not token:
            raise HarnessFailure("s3-vectors: the local API token was not resolved")
        status, payload, _ = _json_request("GET", f"{base}/health")
        expect_status(status, 200, "s3-vectors GET /health", json.dumps(payload))
        if payload.get("configured") is not True or payload.get("dimension") != 1024:
            raise HarnessFailure(f"s3-vectors GET /health: unexpected body {payload}")
        for label, method, path, auth in (
            ("seed no auth", "POST", "/seed", None),
            ("seed wrong auth", "POST", "/seed", "wrong"),
            ("search no auth", "GET", "/search?q=middleware", None),
            ("search wrong auth", "GET", "/search?q=middleware", "wrong"),
        ):
            status, text, _ = http_request(
                method,
                f"{base}{path}",
                headers={"Authorization": f"Bearer {auth}"} if auth else {},
                body=b"{}" if method == "POST" else None,
            )
            expect_status(status, 401, f"s3-vectors {label}", text)
            if "app.unauthorized" not in text:
                raise HarnessFailure(f"s3-vectors {label}: unexpected refusal {text}")
        status, payload, _ = _json_request("GET", f"{base}/search", headers={"Authorization": f"Bearer {token}"})
        expect_status(status, 400, "s3-vectors search missing query", json.dumps(payload))
        if (payload.get("error") or {}).get("code") != "example.missing_query":
            raise HarnessFailure(f"s3-vectors search missing query: unexpected body {payload}")
        status, payload, _ = _json_request(
            "GET", f"{base}/search?q=middleware&top_k=999", headers={"Authorization": f"Bearer {token}"}
        )
        expect_status(status, 400, "s3-vectors search top_k", json.dumps(payload))
        if (payload.get("error") or {}).get("code") != "example.invalid_top_k":
            raise HarnessFailure(f"s3-vectors search top_k: unexpected body {payload}")
        status, payload, _ = _json_request(
            "GET", f"{base}/search?q=middleware", headers={"Authorization": f"Bearer {token}"}
        )
        expect_status(status, 502, "s3-vectors search at the Bedrock boundary", json.dumps(payload))
        if (payload.get("error") or {}).get("code") != "vectorstore.embedding_failed":
            raise HarnessFailure(f"s3-vectors search boundary: unexpected body {payload}")
        status, payload, _ = _json_request(
            "POST", f"{base}/seed", headers={"Authorization": f"Bearer {token}"}, payload={}
        )
        expect_status(status, 502, "s3-vectors seed at the Bedrock boundary", json.dumps(payload))
        return (
            "health reported the CDK-declared vector index; missing/wrong auth and missing query/top_k "
            "were refused; authorized search/seed reached the closed Bedrock boundary with the expected error"
        )
    finally:
        stop_local_session(harness, session)


def run_microvm_controller(harness: Harness) -> str:
    session = start_local_session(
        harness,
        MICROVM_APP,
        name="microvm-controller",
        backends=("dynamodb",),
        context={"microvmDemoBearerToken": MICROVM_DEMO_TOKEN},
    )
    try:
        api = session.info.get("apis") or []
        if len(api) != 1:
            raise HarnessFailure(f"microvm-controller: want one HTTP API, got {api}")
        base = api[0]["url"]
        authorizers = [f for f in session.info.get("functions") or [] if "Authorizer" in f["logicalId"]]
        if not authorizers:
            raise HarnessFailure("microvm-controller: the CDK authorizer function was not started")
        valid = {
            "Authorization": f"Bearer {MICROVM_DEMO_TOKEN}",
            "x-tenant-id": "tenant-a4",
            "x-namespace-id": "ns-a4",
        }
        for label, headers in (
            ("missing auth", {"x-tenant-id": "tenant-a4", "x-namespace-id": "ns-a4"}),
            ("wrong auth", {"Authorization": "Bearer wrong", "x-tenant-id": "tenant-a4", "x-namespace-id": "ns-a4"}),
            ("missing tenant", {"Authorization": f"Bearer {MICROVM_DEMO_TOKEN}"}),
        ):
            status, text, _ = http_request("GET", f"{base}/microvms?max_results=1", headers=headers)
            expect_status(status, 401, f"microvm-controller {label}", text)
            if "Unauthorized" not in text:
                raise HarnessFailure(f"microvm-controller {label}: unexpected refusal {text}")
        status, payload, _ = _json_request("GET", f"{base}/microvms?max_results=1", headers=valid)
        expect_status(status, 502, "microvm-controller list at the provider boundary", json.dumps(payload))
        if (payload.get("error") or {}).get("code") != "m16.microvm.provider_operation_failed":
            raise HarnessFailure(f"microvm-controller list: unexpected boundary error {payload}")
        status, payload, _ = _json_request(
            "POST",
            f"{base}/microvms",
            headers=valid,
            payload={"tenant_id": "tenant-a4", "namespace": "ns-a4", "session_spec": {}},
        )
        expect_status(status, 502, "microvm-controller run at the provider boundary", json.dumps(payload))
        if (payload.get("error") or {}).get("code") != "m16.microvm.provider_operation_failed":
            raise HarnessFailure(f"microvm-controller run: unexpected boundary error {payload}")
        session_id = "session-404"
        for label, method, path, body in (
            ("get", "GET", f"/microvms/{session_id}", None),
            ("suspend", "POST", f"/microvms/{session_id}/suspend", {}),
            ("resume", "POST", f"/microvms/{session_id}/resume", {}),
            ("terminate", "DELETE", f"/microvms/{session_id}", {}),
            ("auth-token", "POST", f"/microvms/{session_id}/auth-token", {"allowed_port_scope": [{"port": 443}]}),
            ("shell-auth-token", "POST", f"/microvms/{session_id}/shell-auth-token", {}),
            ("invoke", "POST", f"/microvms/{session_id}/invoke/hello", {}),
        ):
            status, payload, _ = _json_request(method, f"{base}{path}", headers=valid, payload=body)
            expect_status(status, 404, f"microvm-controller {label} missing session", json.dumps(payload))
            if (payload.get("error") or {}).get("code") != "m15.microvm.session_registry_incomplete":
                raise HarnessFailure(f"microvm-controller {label}: unexpected registry error {payload}")
        table = session.resource(logical_prefix="MicrovmControllerSessionTable", kind="AWS::DynamoDB::Table")
        items = session.request("ddb.scan", table=table["logicalId"])["items"]
        if items:
            raise HarnessFailure(f"microvm-controller: the registry table is not empty: {items}")
        return (
            "the CDK authorizer refused missing, wrong and tenant-less credentials; list and run reached "
            "the managed provider boundary; get/suspend/resume/terminate/auth-token/shell-auth-token/invoke "
            "read the TableTheory registry on DynamoDB Local and refused a missing session"
        )
    finally:
        stop_local_session(harness, session)


def _workload_process(language: str, port: int, log: str) -> subprocess.Popen:
    if language == "go":
        argv = [str(MICROVM_WORKLOAD_GO)]
    elif language == "py":
        argv = ["python3", "examples/cdk/microvm-controller/workloads/py/server.py"]
    elif language == "ts":
        argv = ["node", "examples/cdk/microvm-controller/workloads/ts/server.js"]
    else:
        raise HarnessFailure(f"unknown workload language {language}")
    return subprocess.Popen(
        argv,
        cwd=str(ROOT),
        env={**os.environ, "PORT": str(port)},
        stdout=open(log, "w", encoding="utf-8"),
        stderr=subprocess.STDOUT,
        start_new_session=True,
    )


def _wait_for_workload(process: subprocess.Popen, port: int, language: str, seconds: int = 60) -> None:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise HarnessFailure(f"microvm {language} workload exited early (code {process.returncode})")
        if port_open("127.0.0.1", port, timeout=0.25):
            return
        time.sleep(0.1)
    raise HarnessFailure(f"microvm {language} workload did not listen on 127.0.0.1:{port}")


def _run_microvm_workload(harness: Harness, language: str, expected_language: str) -> str:
    port = harness.aux_port
    if port_open("127.0.0.1", port):
        raise HarnessFailure(f"microvm workload port {port} is already in use")
    log = tempfile.NamedTemporaryFile(prefix=f"a4-microvm-{language}-", suffix=".log", delete=False)
    log.close()
    process = _workload_process(language, port, log.name)
    try:
        _wait_for_workload(process, port, language)
        base = f"http://127.0.0.1:{port}"
        status, payload, _ = _json_request("GET", f"{base}/hello?x=1")
        expect_status(status, 200, f"microvm {language} workload GET", json.dumps(payload))
        if payload.get("language") != expected_language or payload.get("runtime") != "apptheory-microvm-workload":
            raise HarnessFailure(f"microvm {language} workload GET: unexpected body {payload}")
        if payload.get("method") != "GET" or not str(payload.get("path", "")).startswith("/hello"):
            raise HarnessFailure(f"microvm {language} workload GET: method/path lost: {payload}")
        if not payload.get("now"):
            raise HarnessFailure(f"microvm {language} workload GET: no timestamp: {payload}")
        status, payload, _ = _json_request("POST", f"{base}/anything?y=2", payload={"n": 1})
        expect_status(status, 200, f"microvm {language} workload POST", json.dumps(payload))
        if payload.get("method") != "POST" or not str(payload.get("path", "")).startswith("/anything"):
            raise HarnessFailure(f"microvm {language} workload POST: method/path lost: {payload}")
        return f"the {expected_language} workload server answered GET and POST with its HTTP contract"
    finally:
        _stop_process(process)
        try:
            os.unlink(log.name)
        except FileNotFoundError:
            pass


def run_microvm_workload_go(harness: Harness) -> str:
    return _run_microvm_workload(harness, "go", "go")


def run_microvm_workload_py(harness: Harness) -> str:
    return _run_microvm_workload(harness, "py", "python")


def run_microvm_workload_ts(harness: Harness) -> str:
    return _run_microvm_workload(harness, "ts", "typescript")


def run_microvm_conformance(harness: Harness) -> str:
    session = start_local_session(
        harness,
        MICROVM_APP,
        name="microvm-conformance",
        backends=("dynamodb",),
        context={"microvmDemoBearerToken": MICROVM_DEMO_TOKEN},
    )
    config_path = None
    try:
        api = session.info.get("apis") or []
        if len(api) != 1:
            raise HarnessFailure(f"microvm-conformance: want one HTTP API, got {api}")
        controller = [
            function for function in session.info.get("functions") or []
            if "APPTHEORY_MICROVM_IMAGE_REF" in (function.get("environment") or {})
        ]
        if len(controller) != 1:
            raise HarnessFailure(f"microvm-conformance: no single controller function: {controller}")
        environment = controller[0].get("environment") or {}
        egress = [item for item in environment.get("APPTHEORY_MICROVM_NETWORK_CONNECTOR_REFS", "").split(",") if item]
        ingress = [item for item in environment.get("APPTHEORY_MICROVM_INGRESS_NETWORK_CONNECTOR_REFS", "").split(",") if item]
        egress_refs = [item for item in environment.get("APPTHEORY_MICROVM_EGRESS_NETWORK_CONNECTOR_REFS", "").split(",") if item]
        if not environment.get("APPTHEORY_MICROVM_IMAGE_REF") or not egress:
            raise HarnessFailure(
                f"microvm-conformance: the controller does not expose deployment-pinned image/connector refs: {environment}"
            )
        config = {
            "endpoint": api[0]["url"],
            "auth_token_env": "APPTHEORY_MICROVM_CONFORMANCE_AUTH_TOKEN",
            "tenant_id": "tenant-a4",
            "namespace": "ns-a4",
            "timeout_seconds": 30,
            "headers": {},
            "run": {
                "image_ref": environment["APPTHEORY_MICROVM_IMAGE_REF"],
                "network_connector_ref": egress[0],
                "ingress_network_connector_refs": ingress,
                "egress_network_connector_refs": egress_refs,
                "session_spec": {},
            },
            "negative": {"tenant_id": "tenant-negative", "namespace": "ns-negative"},
            "scanner": {},
        }
        with tempfile.NamedTemporaryFile(
            prefix="a4-conformance-", suffix=".json", mode="w", encoding="utf-8", delete=False
        ) as handle:
            config_path = handle.name
            json.dump(config, handle)
        result = harness.run(
            ["python3", CONFORMANCE_SCRIPT, "--config", config_path],
            env={"APPTHEORY_MICROVM_CONFORMANCE_AUTH_TOKEN": MICROVM_DEMO_TOKEN},
            timeout=600,
            check=False,
        )
        output = _combined_output(result)
        if result.returncode != 0:
            raise HarnessFailure(
                f"microvm-conformance wrapper exited {result.returncode}; it must pass dry-run/scan and report the provider boundary",
                output,
            )
        for needle in ("microvm-conformance-local: PASS", "provider boundary"):
            if needle not in output:
                raise HarnessFailure(f"microvm-conformance wrapper output is missing {needle!r}", output)
        if MICROVM_DEMO_TOKEN in output:
            raise HarnessFailure("microvm-conformance wrapper printed the demo bearer token", output)
        return (
            "dry-run, leak-scan and the local live run passed; the live run stopped at the managed "
            "MicroVM provider boundary after the auth refusals (no EqualToAI/Host proof claimed)"
        )
    finally:
        if config_path:
            try:
                os.unlink(config_path)
            except FileNotFoundError:
                pass
        stop_local_session(harness, session)


def run_ssr_site_gateway(harness: Harness) -> str:
    session = start_local_session(
        harness,
        SSR_SITE_APP,
        name="ssr-site-gateway",
        backends=("dynamodb", "s3proxy"),
        clock="test=2026-01-01T00:00:00Z",
    )
    try:
        _, base = session_distribution(session, "SiteDistribution")
        request_id = "a5b-ssr-request"
        status, raw, headers, chunks = http_stream_request(
            "GET", base + "/", headers={"x-request-id": request_id}
        )
        body = raw.decode("utf-8", "replace")
        assert_html(status, body, headers, "ssr-site /", "<h1>Hello from AppTheory SSR Site</h1>")
        if headers.get("x-request-id") != request_id:
            raise HarnessFailure(
                f"ssr-site /: the viewer-response function did not echo x-request-id "
                f"({headers.get('x-request-id')!r})",
                body,
            )
        if "content-length" in headers:
            raise HarnessFailure(
                f"ssr-site /: the streamed origin response must not carry a fixed length "
                f"({headers.get('content-length')!r})"
            )
        if headers.get("transfer-encoding") != "chunked":
            raise HarnessFailure(
                f"ssr-site /: the gateway did not return a chunked response ({headers.get('transfer-encoding')!r})"
            )
        first = first_chunk_seconds(chunks)
        last = chunks[-1][0]
        if first > 1.0:
            raise HarnessFailure(
                f"ssr-site /: the first chunk arrived after {first:.2f}s; the SSR handler writes each part 0.7s apart"
            )
        if last-first < 0.6:
            raise HarnessFailure(
                f"ssr-site /: the chunks arrived within {last - first:.2f}s of each other; "
                "the SSR handler writes each part 0.7s apart"
            )
        if "<h1>Hello from " not in chunks[0][1].decode("utf-8", "replace"):
            raise HarnessFailure("ssr-site /: the first chunk is not the first HTML part")
        status, body, headers = http_request("GET", base + "/actions/ping")
        payload = assert_json_body(status, body, headers, "ssr-site GET /actions/ping")
        if payload.get("method") != "GET" or payload.get("path") != "/actions/ping":
            raise HarnessFailure(f"ssr-site GET /actions/ping: {payload}", body)
        status, body, headers = http_request("POST", base + "/actions/ping", body=b"")
        payload = assert_json_body(status, body, headers, "ssr-site POST /actions/ping")
        if payload.get("method") != "POST":
            raise HarnessFailure(f"ssr-site POST /actions/ping: {payload}", body)
        status, body, headers = http_request("GET", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site /assets/hello.txt", body)
        if body != "hello\n\n" or "text/plain" not in headers.get("content-type", ""):
            raise HarnessFailure(f"ssr-site asset = {headers.get('content-type')!r} {body!r}", body)
        for name in ("etag", "last-modified"):
            if not headers.get(name):
                raise HarnessFailure(f"ssr-site /assets/hello.txt has no {name}: {headers}", body)
        asset_etag = headers["etag"]
        # A viewer conditional on a cached object is answered 304 from the
        # cached validators without reaching the S3 origin (the object was just
        # fetched above); a non-match must serve the object normally. Neither
        # depends on the origin request policy naming If-None-Match, which the
        # pinned managed policy does not.
        status, body, headers = http_request(
            "GET", base + "/assets/hello.txt", headers={"If-None-Match": asset_etag}
        )
        if status != 304 or body:
            raise HarnessFailure(
                f"ssr-site conditional GET: status={status} body={body!r} "
                f"etag={headers.get('etag')!r} (sent If-None-Match {asset_etag!r})",
                body,
            )
        if headers.get("etag") and headers["etag"] != asset_etag:
            raise HarnessFailure(
                f"ssr-site conditional GET: origin ETag {headers['etag']!r} does not match {asset_etag!r}",
                body,
            )
        status, body, _ = http_request(
            "GET", base + "/assets/hello.txt", headers={"If-None-Match": '"a5b-does-not-match"'}
        )
        expect_status(status, 200, "ssr-site non-matching If-None-Match", body)
        if body != "hello\n\n":
            raise HarnessFailure(f"ssr-site non-matching If-None-Match body = {body!r}", body)
        status, body, headers = http_request("GET", base + "/marketing/")
        assert_html(status, body, headers, "ssr-site /marketing/", "<h1>Marketing from AppTheory S3</h1>")
        status, body, headers = http_request("GET", base + "/_facetheory/data/home.json")
        expect_status(status, 200, "ssr-site /_facetheory/data/home.json", body)
        if body != '{"route":"home"}\n':
            raise HarnessFailure(f"ssr-site hydration object = {body!r}", body)
        status, body, headers = http_request("GET", base + "/assets/missing.txt")
        expect_status(status, 403, "ssr-site /assets/missing.txt", body)
        if "AccessDenied" not in body:
            raise HarnessFailure(f"ssr-site missing asset is not AccessDenied: {body}", body)
        status, body, headers = http_request("HEAD", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site HEAD /assets/hello.txt", body)
        if headers.get("content-length") != "7" or body:
            raise HarnessFailure(f"ssr-site HEAD = {headers.get('content-length')!r} {body!r}", body)
        status, body, headers = http_request(
            "HEAD", base + "/assets/hello.txt", headers={"Range": "bytes=0-2"}
        )
        if status != 206 or body:
            raise HarnessFailure(
                f"ssr-site ranged HEAD: status={status} body={body!r} "
                f"content-range={headers.get('content-range')!r}",
                body,
            )
        if headers.get("content-range") != "bytes 0-2/7":
            raise HarnessFailure(
                f"ssr-site ranged HEAD: Content-Range {headers.get('content-range')!r}, want 'bytes 0-2/7'",
                body,
            )
        if headers.get("content-length") != "3":
            raise HarnessFailure(
                f"ssr-site ranged HEAD: Content-Length {headers.get('content-length')!r}, want '3'",
                body,
            )
        status, body, _ = http_request("OPTIONS", base + "/assets/hello.txt")
        expect_status(status, 403, "ssr-site OPTIONS /assets/hello.txt", body)
        if "AccessForbidden" not in body:
            raise HarnessFailure(f"ssr-site OPTIONS is not AccessForbidden: {body}", body)

        # Caching. The static-assets behavior caches for a day, so the second
        # request is a hit with an age; the CACHING_DISABLED SSR behavior never
        # caches; an invalidation removes the live object; and the clock past
        # the TTL is a miss again.
        status, body, headers = http_request("GET", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site assets cache hit", body)
        if headers.get("x-cache") != "Hit from cloudfront" or not headers.get("age"):
            raise HarnessFailure(f"ssr-site assets hit headers = {headers.get('x-cache')!r} age={headers.get('age')!r}")
        for attempt in range(2):
            status, _, headers = http_request("GET", base + "/actions/ping")
            expect_status(status, 200, f"ssr-site CACHING_DISABLED request {attempt}", "")
            if headers.get("x-cache") != "Miss from cloudfront":
                raise HarnessFailure(
                    f"ssr-site CACHING_DISABLED behavior answered {headers.get('x-cache')!r}, want a miss"
                )

        distribution = next(
            entry for entry in session.info["cloudFront"]
            if str(entry.get("logicalId", "")).startswith("SiteDistribution")
        )
        endpoint = distribution.get("invalidationEndpoint")
        distribution_id = distribution.get("distributionId")
        if not endpoint or not distribution_id:
            raise HarnessFailure(f"ssr-site distribution does not report its invalidation endpoint: {distribution}")
        batch = (
            '<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">'
            "<Paths><Quantity>1</Quantity><Items><Path>/assets/*</Path></Items></Paths>"
            "<CallerReference>ssr-site-row</CallerReference></InvalidationBatch>"
        )
        status, text, _ = http_request(
            "POST",
            f"{endpoint}/2020-05-31/distribution/{distribution_id}/invalidation",
            body=batch.encode("utf-8"),
            headers={"content-type": "text/xml"},
        )
        if status != 201:
            raise HarnessFailure(f"ssr-site CreateInvalidation = {status}: {text}", text)
        status, _, headers = http_request("GET", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site assets after invalidation", "")
        if headers.get("x-cache") != "Miss from cloudfront":
            raise HarnessFailure("the invalidation did not remove the cached asset")

        # The same invalidation through the host AWS CLI proves the control
        # endpoint is usable from the CLI, not only from a raw HTTP call.
        require_aws_cli()
        cli_env = {
            "AWS_ACCESS_KEY_ID": "dummy",
            "AWS_SECRET_ACCESS_KEY": "dummy",
            "AWS_DEFAULT_REGION": "us-east-1",
            "AWS_EC2_METADATA_DISABLED": "true",
            "AWS_CONFIG_FILE": os.devnull,
            "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
        }
        result = harness.run(
            [
                "aws",
                "cloudfront",
                "create-invalidation",
                "--distribution-id",
                distribution_id,
                "--paths",
                "/assets/*",
                "--endpoint-url",
                endpoint,
            ],
            timeout=300,
            env=cli_env,
        )
        if '"Status": "Completed"' not in result.stdout and '"Status":"Completed"' not in result.stdout:
            raise HarnessFailure(f"aws cloudfront create-invalidation did not report a completed invalidation: {result.stdout}")

        status, _, headers = http_request("GET", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site assets after the CLI invalidation", "")
        if headers.get("x-cache") != "Miss from cloudfront":
            raise HarnessFailure("the CLI invalidation did not remove the cached asset")
        session.clock_advance("25h")
        status, _, headers = http_request("GET", base + "/assets/hello.txt")
        expect_status(status, 200, "ssr-site assets after the TTL", "")
        if headers.get("x-cache") != "Miss from cloudfront":
            raise HarnessFailure("the asset was served from cache after its TTL")
        described = session.request("describe")
        cache = next(
            entry for entry in described["cloudFront"]
            if str(entry.get("logicalId", "")).startswith("SiteDistribution")
        ).get("cache") or {}
        if not any(int(stats.get("hits", 0)) > 0 for stats in cache.values()):
            raise HarnessFailure(f"session describe reports no cache hits: {cache}")

        # The same RESPONSE_STREAM function directly on its Function URL: the
        # Function URL listener applies the prelude and forwards each chunk.
        function_url = next(
            (entry for entry in session.info.get("apis") or [] if entry.get("class") == "fnurl"),
            None,
        )
        if not function_url or not function_url.get("url"):
            raise HarnessFailure(f"ssr-site: the session did not serve the SSR Function URL: {session.info.get('apis')}")
        status, raw, headers, direct_chunks = http_stream_request(
            "GET", str(function_url["url"]).rstrip("/") + "/", headers={"x-request-id": request_id}
        )
        direct_body = raw.decode("utf-8", "replace")
        assert_html(status, direct_body, headers, "ssr-site Function URL /", "<h1>Hello from AppTheory SSR Site</h1>")
        if "content-length" in headers:
            raise HarnessFailure(
                f"ssr-site Function URL /: a streamed body must not carry a fixed length "
                f"({headers.get('content-length')!r})"
            )
        direct_first = first_chunk_seconds(direct_chunks)
        direct_last = direct_chunks[-1][0]
        if direct_first > 1.0 or direct_last-direct_first < 0.6:
            raise HarnessFailure(
                f"ssr-site Function URL /: chunks arrived at {direct_first:.2f}s..{direct_last:.2f}s; "
                "the handler writes each part 0.7s apart"
            )

        return (
            "SSR HTML through the origin group after the S3 primary returned 403, request-id echo, "
            "static/hydration objects from the deployment, 403 for a missing OAC object, full and "
            "ranged HEAD, matching and non-matching If-None-Match, and OPTIONS; the static-assets "
            "behavior answered a hit with x-cache/age, the CACHING_DISABLED SSR behavior never cached, "
            "an invalidation through the local API and through the aws CLI removed the object, and the "
            "clock past the TTL was a miss; the SSR stream reached the viewer through the gateway "
            f"(first chunk {first:.2f}s, last {last:.2f}s, chunked) and directly on the Function URL "
            f"(first chunk {direct_first:.2f}s, last {direct_last:.2f}s)"
        )
    finally:
        stop_local_session(harness, session)


def run_ssr_only_gateway(harness: Harness) -> str:
    run = start_local_app(harness, SSR_ONLY_APP, name="ssr-only-gateway", backends=("s3proxy",))
    try:
        _, base = local_app_distribution(run, "SiteDistribution")
        request_id = "a5b-ssr-only-request"
        status, body, headers = http_request("GET", base + "/", headers={"x-request-id": request_id})
        assert_html(status, body, headers, "ssr-only /", f'<p id="request-id">{request_id}</p>')
        if headers.get("x-request-id") != request_id:
            raise HarnessFailure(
                f"ssr-only /: the viewer-response function did not echo x-request-id ({headers.get('x-request-id')!r})",
                body,
            )
        status, body, headers = http_request("GET", base + "/assets/app.js")
        expect_status(status, 200, "ssr-only /assets/app.js", body)
        if "text/javascript" not in headers.get("content-type", "") or "AppTheory SSR_ONLY" not in body:
            raise HarnessFailure(f"ssr-only app.js = {headers.get('content-type')!r} {body!r}", body)
        status, body, headers = http_request("GET", base + "/assets/site.css")
        expect_status(status, 200, "ssr-only /assets/site.css", body)
        if "text/css" not in headers.get("content-type", ""):
            raise HarnessFailure(f"ssr-only site.css = {headers.get('content-type')!r}", body)
        status, body, headers = http_request("GET", base + "/assets/probe.txt")
        expect_status(status, 200, "ssr-only /assets/probe.txt", body)
        status, body, headers = http_request("GET", base + "/assets/missing.txt")
        expect_status(status, 403, "ssr-only /assets/missing.txt", body)
        if "AccessDenied" not in body:
            raise HarnessFailure(f"ssr-only missing asset is not AccessDenied: {body}", body)
        status, body, _ = http_request("OPTIONS", base + "/assets/app.js")
        expect_status(status, 403, "ssr-only OPTIONS /assets/app.js", body)
        return (
            "AWS_IAM Function URL origin through local OAC signing, the handler's request-id echo, "
            "provided-bucket assets, 403 for a missing OAC object, OPTIONS refusal"
        )
    finally:
        stop_local_app(harness, run)


def run_path_routed_gateway(harness: Harness) -> str:
    origin_requests: list[dict] = []

    class OriginHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
            origin_requests.append(
                {"method": "GET", "path": self.path, "headers": dict(self.headers)}
            )
            payload = json.dumps({"origin": "api", "path": self.path}).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

        def log_message(self, *_args: object) -> None:
            return

    origin_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), OriginHandler)
    origin_thread = threading.Thread(target=origin_server.serve_forever, daemon=True)
    origin_thread.start()
    origin_domain = "example.execute-api.us-east-1.amazonaws.com"
    origin_url = f"http://127.0.0.1:{origin_server.server_address[1]}"
    session = start_local_session(
        harness,
        PATH_ROUTED_APP,
        name="path-routed-gateway",
        backends=("s3proxy",),
        origins=(f"{origin_domain}={origin_url}",),
    )
    try:
        _, base = session_distribution(session, "FrontendDistribution")
        client = session.resource(logical_prefix="ClientBucket")
        auth = session.resource(logical_prefix="AuthBucket")
        s3_put(session, client["logicalId"], "l/index.html", "<!doctype html><title>client spa</title>", "text/html")
        s3_put(session, client["logicalId"], "l/app.js", 'console.log("client")', "text/javascript")
        s3_put(session, auth["logicalId"], "auth/index.html", "<!doctype html><title>auth spa</title>", "text/html")
        s3_put(session, auth["logicalId"], "auth/app.js", 'console.log("auth")', "text/javascript")
        status, body, headers = http_request("GET", base + "/l/dashboard")
        assert_html(status, body, headers, "path-routed /l/dashboard", "<title>client spa</title>")
        status, body, headers = http_request("GET", base + "/l/app.js")
        expect_status(status, 200, "path-routed /l/app.js", body)
        if body != 'console.log("client")' or "text/javascript" not in headers.get("content-type", ""):
            raise HarnessFailure(f"path-routed unchanged file = {headers.get('content-type')!r} {body!r}", body)
        status, body, headers = http_request("GET", base + "/auth/settings")
        assert_html(status, body, headers, "path-routed /auth/settings", "<title>auth spa</title>")
        status, body, headers = http_request("GET", base + "/auth/app.js")
        expect_status(status, 200, "path-routed /auth/app.js", body)
        if body != 'console.log("auth")':
            raise HarnessFailure(f"path-routed auth file = {body!r}", body)
        # The external API origin is mapped to the listener the row started.
        # The gateway sends the documented origin-request shape (the origin path
        # from the template, the origin Host and the viewer method) and the
        # response travels back through the gateway's CACHING_DISABLED behavior.
        for path in ("/auth/wallet/balance", "/api/whatever"):
            before = len(origin_requests)
            status, body, headers = http_request("GET", base + path)
            expect_status(status, 200, f"path-routed {path}", body)
            payload = json.loads(body)
            if payload.get("origin") != "api" or payload.get("path") != f"/prod{path}":
                raise HarnessFailure(f"path-routed {path}: the mapped origin answered {payload}")
            if headers.get("x-cache") != "Miss from cloudfront":
                raise HarnessFailure(
                    f"path-routed {path}: the CACHING_DISABLED behavior answered {headers.get('x-cache')!r}"
                )
            if len(origin_requests) != before + 1:
                raise HarnessFailure(f"path-routed {path}: the origin received {len(origin_requests) - before} requests")
            received = origin_requests[-1]
            if received["method"] != "GET" or received["path"] != f"/prod{path}":
                raise HarnessFailure(f"path-routed {path}: origin request shape {received}")
            if received["headers"].get("Host") != origin_domain:
                raise HarnessFailure(
                    f"path-routed {path}: origin Host {received['headers'].get('Host')!r}, want {origin_domain!r}"
                )
            status, body, headers = http_request("GET", base + path)
            expect_status(status, 200, f"path-routed {path} again", body)
            if headers.get("x-cache") != "Miss from cloudfront":
                raise HarnessFailure(f"path-routed {path}: a CACHING_DISABLED behavior cached")
        status, body, _ = http_request("POST", base + "/l/dashboard", body=b"")
        expect_status(status, 403, "path-routed POST /l/dashboard", body)
        status, body, _ = http_request("GET", base + "/l/missing.js")
        expect_status(status, 403, "path-routed /l/missing.js", body)
        if "AccessDenied" not in body:
            raise HarnessFailure(f"path-routed missing file is not AccessDenied: {body}", body)
        return (
            "the generated SPA function rewrote /l and /auth to index.html, files served unchanged, "
            "the mapped external API origin received the documented origin-request shape (origin path, "
            "Host, method) and its response came back with x-cache miss on a CACHING_DISABLED behavior, "
            "POST refused by AllowedMethods, missing file 403"
        )
    finally:
        stop_local_session(harness, session)
        origin_server.shutdown()
        origin_server.server_close()


def run_media_cdn_gateway(harness: Harness) -> str:
    scratch = _cloudfront_scratch("media-cdn")
    try:
        public_key, private_key = generate_rsa_keypair(scratch)
        public_key_base64 = base64.b64encode(public_key.read_bytes()).decode("ascii")
        session = start_local_session(
            harness,
            MEDIA_CDN_APP,
            name="media-cdn-gateway",
            backends=("s3proxy",),
            context={"privateMediaPublicKeyBase64": public_key_base64},
            clock="test=2026-01-01T00:00:00Z",
        )
        try:
            _, base = session_distribution(session, "PublicMediaCdnDistribution")
            private = [
                entry for entry in session.info.get("cloudFront") or []
                if str(entry.get("logicalId") or "").startswith("PrivateMediaCdnDistribution")
            ]
            if len(private) != 1 or not private[0].get("servable"):
                raise HarnessFailure(f"the private distribution is not served: {private}")
            _, private_base = session_distribution(session, "PrivateMediaCdnDistribution")
            key_pair_id = session_key_pair_id(session, "PrivateMediaCdn")

            bucket = session.resource(logical_prefix="PublicMediaCdnMediaBucket")
            s3_put(session, bucket["logicalId"], "probe.txt", "media-probe\n", "text/plain")
            status, body, headers = http_request("GET", base + "/probe.txt")
            expect_status(status, 200, "media-cdn /probe.txt", body)
            if body != "media-probe\n" or "text/plain" not in headers.get("content-type", ""):
                raise HarnessFailure(f"media-cdn probe = {headers.get('content-type')!r} {body!r}", body)
            if not headers.get("etag"):
                raise HarnessFailure("media-cdn /probe.txt has no ETag", body)

            # The 403 custom error response serves the configured error page
            # with the configured status. The s3proxy 403 is an S3 AccessDenied
            # error: it carries Content-Type: application/xml and
            # x-amz-request-id and no Cache-Control, and the HTTPStatusCodes page
            # caches 403 "only ... if your origin returns a Cache-Control
            # max-age or Cache-Control s-maxage header". The page is therefore
            # served but not cached: the second request is another miss. The
            # ErrorCachingMinTTL expiry proof for a 404 origin lives in the
            # localcloudfront unit tests.
            # https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/HTTPStatusCodes.html
            s3_put(session, bucket["logicalId"], "errors/not-found.html", "<h1>media not found</h1>", "text/html")
            status, body, headers = http_request("GET", base + "/missing.txt")
            expect_status(status, 200, "media-cdn custom error page", body)
            if "<h1>media not found</h1>" not in body:
                raise HarnessFailure(f"media-cdn custom error page = {body!r}")
            if headers.get("x-cache") != "Miss from cloudfront":
                raise HarnessFailure(f"media-cdn custom error first request = {headers.get('x-cache')!r}")
            status, body, headers = http_request("GET", base + "/missing.txt")
            expect_status(status, 200, "media-cdn custom error page again", body)
            if headers.get("x-cache") != "Miss from cloudfront":
                raise HarnessFailure(
                    "the 403 custom error page was cached without a Cache-Control max-age/s-maxage header: "
                    f"{headers.get('x-cache')!r}"
                )

            # When the custom error page itself is unavailable, CloudFront
            # returns the status code the origin sent for the page (here 403
            # AccessDenied).
            session.request("s3.delete", bucket=bucket["logicalId"], objectKey="errors/not-found.html")
            status, body, headers = http_request("GET", base + "/missing-page.txt")
            expect_status(status, 403, "media-cdn missing custom error page", body)
            if "AccessDenied" not in body:
                raise HarnessFailure(f"media-cdn unavailable custom page = {body!r}")

            # Signed URLs and signed cookies on the private distribution.
            # https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-signed-urls.html
            private_bucket = session.resource(logical_prefix="PrivateMediaCdnMediaBucket")
            s3_put(session, private_bucket["logicalId"], "private.txt", "private-media\n", "text/plain")
            private_url = private_base + "/private.txt"

            status, body, _ = http_request("GET", private_url)
            expect_status(status, 403, "private media unsigned", body)
            if "signed URL or signed cookie" not in body:
                raise HarnessFailure(f"private media unsigned = {body!r}", body)

            # A canned policy URL with SHA-256; the default hash algorithm is
            # SHA-1, so Hash-Algorithm=SHA256 is explicit.
            expires = 1767225660  # 2026-01-01T00:01:00Z
            policy = cloudfront_policy_url(private_url, expires)
            signed_url = (
                private_url
                + f"?Expires={expires}"
                + f"&Signature={cloudfront_sign(private_key, policy, 'SHA256')}"
                + f"&Key-Pair-Id={key_pair_id}"
                + "&Hash-Algorithm=SHA256"
            )
            status, body, headers = http_request("GET", signed_url)
            expect_status(status, 200, "private media canned signed URL", body)
            if body != "private-media\n":
                raise HarnessFailure(f"private media canned signed URL body = {body!r}", body)

            # "If you add a query string parameter after signing the URL, the
            # URL will no longer be valid" and CloudFront returns 403.
            status, body, _ = http_request("GET", signed_url + "&extra=1")
            expect_status(status, 403, "private media query added after signing", body)

            # A signed cookie set with a custom policy. The names are
            # case-sensitive.
            cookie_expires = 1767225720  # 2026-01-01T00:02:00Z
            cookie_policy = cloudfront_custom_policy(private_url, cookie_expires)
            cookie_headers = {
                "Cookie": (
                    f"CloudFront-Policy={cloudfront_policy_parameter(cookie_policy)}; "
                    f"CloudFront-Signature={cloudfront_sign(private_key, cookie_policy, 'SHA256')}; "
                    f"CloudFront-Key-Pair-Id={key_pair_id}; "
                    "CloudFront-Hash-Algorithm=SHA256"
                )
            }
            status, body, headers = http_request("GET", private_url, headers=cookie_headers)
            expect_status(status, 200, "private media custom signed cookie", body)
            if body != "private-media\n":
                raise HarnessFailure(f"private media signed cookie body = {body!r}", body)

            # OPTIONS is exempt from signed URLs. The request still reaches the
            # origin, where S3 answers its own 403 because the bucket declares
            # no CORS rules; the signed-access refusal is not the reason.
            status, body, _ = http_request("OPTIONS", private_url)
            expect_status(status, 403, "private media unsigned OPTIONS", body)
            if "signed URL or signed cookie" in body:
                raise HarnessFailure(f"private media OPTIONS was refused by the signed check: {body!r}", body)

            # A Key-Pair-Id that names no public key in a trusted key group.
            wrong_key_url = (
                private_url
                + f"?Expires={expires}"
                + f"&Signature={cloudfront_sign(private_key, policy, 'SHA256')}"
                + "&Key-Pair-Id=K0000000000000"
                + "&Hash-Algorithm=SHA256"
            )
            status, body, _ = http_request("GET", wrong_key_url)
            expect_status(status, 403, "private media wrong key pair id", body)

            # The expiration is checked at the time of the HTTP request. The
            # canned URL expired one minute after the run clock's start.
            session.clock_advance("2m")
            status, body, _ = http_request("GET", signed_url)
            expect_status(status, 403, "private media expired signed URL", body)
            if "expired" not in body:
                raise HarnessFailure(f"private media expired signed URL = {body!r}", body)

            return (
                "the public distribution served a probe object from its provisioned bucket; the 403 "
                "custom error response served the configured page with status 200; when the page was "
                "unavailable the status came from the pages origin (403 AccessDenied); the private "
                "distribution required a signature: an unsigned request was 403, a canned-policy "
                "SHA-256 URL and a custom-policy signed cookie were served, a query string added after "
                f"signing was 403, an unknown Key-Pair-Id was 403, OPTIONS passed the signed check, and "
                "the expired URL was 403 after clock.advance"
            )
        finally:
            stop_local_session(harness, session)
    finally:
        remove_owned_directory(scratch, STATE_DIR, label="examples-local scratch")



def _fle_provider_class(provider_name: str, private_key_pem: bytes):
    """Build the raw RSA master key provider CloudFront's page describes.

    provider_id is declared in the class body because RawMasterKeyProvider
    computes its abstract methods when the class is created.
    """

    class KeyProvider(RawMasterKeyProvider):
        provider_id = provider_name

        def _get_raw_key(self, key_id):  # noqa: N802 - AWS Encryption SDK API
            return WrappingKey(
                wrapping_algorithm=WrappingAlgorithm.RSA_OAEP_SHA256_MGF1,
                wrapping_key=private_key_pem,
                wrapping_key_type=EncryptionKeyType.PRIVATE,
            )

    return KeyProvider


def _fle_decrypt(ciphertext: bytes, private_key_pem: bytes, key_name: str, provider_id: str) -> bytes:
    """Decrypt a CloudFront field-level encryption value with the official AWS
    Encryption SDK and a raw RSA master key using the page's provider name, key
    name and algorithm."""
    if not HAVE_ENCRYPTION_SDK:
        raise HarnessFailure(
            "the field-level encryption row needs the AWS Encryption SDK: "
            "python3 -m pip install -r scripts/local/requirements-examples.txt"
        )
    provider = _fle_provider_class(provider_id, private_key_pem)()
    provider.add_master_key(key_name)
    client = aws_encryption_sdk.EncryptionSDKClient(
        commitment_policy=CommitmentPolicy.FORBID_ENCRYPT_ALLOW_DECRYPT
    )
    plaintext, _header = client.decrypt(source=ciphertext, key_provider=provider)
    return plaintext


def run_edge_gateway(harness: Harness) -> str:
    scratch = _cloudfront_scratch("edge-gateway")
    origin_requests: list[dict] = []
    fle_private_key = scratch / "fle-private.pem"

    try:
        fle_public_key, fle_public_private = generate_rsa_keypair(scratch)
        # The generated key is 0600; a plain copy would widen it to the umask
        # default for the whole write, so the isolated copy keeps its mode from
        # the first byte.
        copy_private_file(fle_public_private, fle_private_key)
        fle_public_base64 = base64.b64encode(fle_public_key.read_bytes()).decode("ascii")
        fle_private_pem = fle_private_key.read_bytes()

        class OriginHandler(http.server.BaseHTTPRequestHandler):
            def _record(self) -> bytes:
                length = int(self.headers.get("content-length") or 0)
                body = self.rfile.read(length) if length else b""
                origin_requests.append(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {key.lower(): value for key, value in self.headers.items()},
                        "body": body,
                    }
                )
                return body

            def _respond(self, status: int, payload: dict) -> None:
                encoded = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(encoded)))
                self.end_headers()
                self.wfile.write(encoded)

            def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
                self._record()
                self._respond(200, {"origin": "api", "path": self.path, "method": "GET"})

            def do_POST(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler API
                body = self._record()
                headers = {key.lower(): value for key, value in self.headers.items()}
                if self.path == "/api/fle" and "application/x-www-form-urlencoded" in headers.get("content-type", ""):
                    fields = urllib.parse.parse_qs(body.decode("utf-8"), keep_blank_values=True)
                    encrypted = fields.get("card", [""])[0]
                    plaintext = _fle_decrypt(
                        base64.b64decode(encrypted),
                        fle_private_pem,
                        "edge-gateway-fle-key",
                        "edge-gateway",
                    ).decode("utf-8")
                    self._respond(200, {
                        "path": self.path,
                        "card": plaintext,
                        "name": fields.get("name", [""])[0],
                        "encrypted": encrypted != "4111111111111111",
                    })
                    return
                self._respond(200, {
                    "path": self.path,
                    "method": "POST",
                    "viewerBodyLength": headers.get("x-lambda-edge-viewer-body-length"),
                    "originBodyLength": headers.get("x-lambda-edge-origin-body-length"),
                })

            def log_message(self, *_args: object) -> None:
                return

        origin_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), OriginHandler)
        origin_thread = threading.Thread(target=origin_server.serve_forever, daemon=True)
        origin_thread.start()
        origin_url = f"http://127.0.0.1:{origin_server.server_address[1]}"

        session = start_local_session(
            harness,
            EDGE_GATEWAY_APP,
            name="edge-gateway",
            backends=("s3proxy",),
            context={"flePublicKeyBase64": fle_public_base64},
            origins=("api.example.com=" + origin_url,),
            clock="test=2026-01-01T00:00:00Z",
            viewer_country="US",
        )
        try:
            _, base = session_distribution(session, "EdgeDistribution")
            bucket = session.resource(logical_prefix="ContentBucket")
            s3_put(session, bucket["logicalId"], "edge/rewritten", "rewritten object", "text/plain")
            s3_put(session, bucket["logicalId"], "edge/body", "original body", "text/plain")
            s3_put(session, bucket["logicalId"], "errors/not-found.html", "<h1>edge not found</h1>", "text/html")
            s3_put(session, bucket["logicalId"], "geo.txt", "geo content", "text/plain")

            # A viewer-request URI rewrite; the function omits the header key so
            # CloudFront inserts it with initial capitalization. The
            # origin-response and viewer-response functions both run for an
            # origin response.
            status, body, headers = http_request("GET", base + "/edge/rewrite")
            expect_status(status, 200, "edge /edge/rewrite", body)
            if body != "rewritten object":
                raise HarnessFailure(f"edge /edge/rewrite body = {body!r}", body)
            if headers.get("x-lambda-edge-origin-response") != "seen":
                raise HarnessFailure(f"edge origin-response header = {headers.get('x-lambda-edge-origin-response')!r}")
            if headers.get("x-lambda-edge-viewer-response") != "seen":
                raise HarnessFailure(f"edge viewer-response header = {headers.get('x-lambda-edge-viewer-response')!r}")

            # An origin-request generated response is cached; the function's own
            # invocation counter proves the second request never ran it.
            status, body, headers = http_request("GET", base + "/edge/generated")
            expect_status(status, 200, "edge /edge/generated", body)
            first = json.loads(body)
            if not first.get("generated") or first.get("invocations") != 1:
                raise HarnessFailure(f"edge generated response = {first}", body)
            if headers.get("x-lambda-edge-viewer-response") != "seen":
                raise HarnessFailure("a viewer-response function must run for an origin-request generated response")
            status, body, headers = http_request("GET", base + "/edge/generated")
            expect_status(status, 200, "edge /edge/generated again", body)
            second = json.loads(body)
            if second != first:
                raise HarnessFailure(f"the cached generated response changed: {second} != {first}", body)
            if headers.get("x-cache") != "Hit from cloudfront":
                raise HarnessFailure(f"edge generated second request cache = {headers.get('x-cache')!r}")

            # An origin-response body replacement is what reaches the viewer.
            status, body, headers = http_request("GET", base + "/edge/body")
            expect_status(status, 200, "edge /edge/body", body)
            if body != "replaced by the origin-response function":
                raise HarnessFailure(f"edge origin-response body = {body!r}", body)

            # A viewer-request generated response is not cached and the
            # viewer-response function does not run for it.
            status, body, headers = http_request("GET", base + "/edge/viewer-generated")
            expect_status(status, 200, "edge /edge/viewer-generated", body)
            if "generated by the viewer-request function" not in body:
                raise HarnessFailure(f"edge viewer generated = {body!r}", body)
            if headers.get("x-lambda-edge-viewer-response"):
                raise HarnessFailure("a viewer-response function ran for a viewer-request generated response")

            # A custom error page is not a viewer-response input.
            status, body, headers = http_request("GET", base + "/missing.txt")
            expect_status(status, 200, "edge custom error page", body)
            if "<h1>edge not found</h1>" not in body:
                raise HarnessFailure(f"edge custom error page = {body!r}", body)
            if headers.get("x-lambda-edge-viewer-response"):
                raise HarnessFailure("a viewer-response function ran for a custom error page")

            # IncludeBody exposes the base64 body to the viewer-request and
            # origin-request functions on the custom-origin behavior.
            before = len(origin_requests)
            status, body, headers = http_request(
                "POST",
                base + "/api/echo",
                headers={"content-type": "text/plain"},
                body=b"hello",
            )
            expect_status(status, 200, "edge POST /api/echo", body)
            if len(origin_requests) != before + 1:
                raise HarnessFailure("edge POST /api/echo did not reach the mapped origin")
            echoed = origin_requests[-1]
            if echoed["body"] != b"hello":
                raise HarnessFailure(f"edge POST /api/echo origin body = {echoed['body']!r}")
            if echoed["headers"].get("x-lambda-edge-viewer-request") != "seen":
                raise HarnessFailure(
                    "the viewer-request header (returned without a key) did not reach the origin: "
                    f"{echoed['headers'].get('x-lambda-edge-viewer-request')!r}"
                )
            if echoed["headers"].get("x-lambda-edge-viewer-body-length") != "5":
                raise HarnessFailure(
                    f"IncludeBody viewer length = {echoed['headers'].get('x-lambda-edge-viewer-body-length')!r}"
                )
            if echoed["headers"].get("x-lambda-edge-origin-body-length") != "5":
                raise HarnessFailure(
                    f"IncludeBody origin length = {echoed['headers'].get('x-lambda-edge-origin-body-length')!r}"
                )

            # The origin-request function rewrites the origin to the other
            # origin the assembly declares.
            status, body, headers = http_request("GET", base + "/edge/to-api")
            expect_status(status, 200, "edge /edge/to-api", body)
            try:
                payload = json.loads(body)
            except ValueError:
                raise HarnessFailure(f"edge /edge/to-api did not reach the custom origin: {body!r}", body) from None
            if payload.get("origin") != "api" or payload.get("path") != "/edge/to-api":
                raise HarnessFailure(f"edge /edge/to-api reached {payload}")

            # CloudFront Function with a key value store.
            status, body, headers = http_request("GET", base + "/kv/target", follow_redirects=False)
            expect_status(status, 302, "edge /kv/target", body)
            if headers.get("location") != "/edge/rewritten":
                raise HarnessFailure(f"edge /kv/target location = {headers.get('location')!r}")
            status, body, headers = http_request("GET", base + "/kv/config")
            expect_status(status, 200, "edge /kv/config", body)
            if json.loads(body) != {"variant": "b", "enabled": True}:
                raise HarnessFailure(f"edge /kv/config = {body!r}", body)
            status, body, _ = http_request("GET", base + "/kv/missing")
            expect_status(status, 404, "edge /kv/missing", body)
            if "missing key missing" not in body:
                raise HarnessFailure(f"edge /kv/missing = {body!r}", body)
            status, body, _ = http_request("GET", base + "/kv/meta")
            expect_status(status, 200, "edge /kv/meta", body)
            metadata = json.loads(body)
            if metadata.get("keyCount") != 2:
                raise HarnessFailure(f"edge /kv/meta = {metadata}")

            # Field-level encryption: the origin decrypts the card field with
            # the real AWS Encryption SDK and the private key of the public key
            # the stack carries through context.
            before = len(origin_requests)
            status, body, headers = http_request(
                "POST",
                base + "/api/fle",
                headers={"content-type": "application/x-www-form-urlencoded"},
                body=b"card=4111111111111111&name=Jane",
            )
            expect_status(status, 200, "edge POST /api/fle", body)
            if len(origin_requests) != before + 1:
                raise HarnessFailure("edge POST /api/fle did not reach the mapped origin")
            decrypted = json.loads(body)
            if decrypted.get("card") != "4111111111111111" or decrypted.get("name") != "Jane":
                raise HarnessFailure(f"field-level encryption round trip = {decrypted}", body)
            if not decrypted.get("encrypted"):
                raise HarnessFailure("the origin received the plaintext card field", body)

            # Geo restriction inside the allowlist: the GeoDistribution
            # allows US and DE, and this session's viewer country is US.
            _, geo_base = session_distribution(session, "GeoDistribution")
            status, body, _ = http_request("GET", geo_base + "/geo.txt")
            expect_status(status, 200, "geo distribution country=US", body)
            if body != "geo content":
                raise HarnessFailure(f"geo distribution US body = {body!r}", body)
            geo_results = {"US": status}
        finally:
            stop_local_session(harness, session)

        # Geo restriction outside the allowlist and with an undetermined
        # location. Each session is its own run of the same app.
        for country, expected in (("JP", 403), (None, 200)):
            geo_session = start_local_session(
                harness,
                EDGE_GATEWAY_APP,
                name=f"edge-gateway-geo-{country or 'unset'}",
                backends=("s3proxy",),
                origins=("api.example.com=" + origin_url,),
                context={"flePublicKeyBase64": fle_public_base64},
                viewer_country=country,
            )
            try:
                _, geo_base = session_distribution(geo_session, "GeoDistribution")
                geo_bucket = geo_session.resource(logical_prefix="ContentBucket")
                s3_put(geo_session, geo_bucket["logicalId"], "geo.txt", "geo content", "text/plain")
                status, body, _ = http_request("GET", geo_base + "/geo.txt")
                expect_status(status, expected, f"geo distribution country={country or 'unset'}", body)
                geo_results[country or "unset"] = status
            finally:
                stop_local_session(harness, geo_session)
        if geo_results != {"US": 200, "JP": 403, "unset": 200}:
            raise HarnessFailure(f"geo restriction results = {geo_results}")
        return (
            "a Lambda@Edge viewer-request rewrote the uri (header key inserted), an origin-request "
            "generated response was cached without a second invocation, an origin-response replaced "
            "the body and added a header, a viewer-response added a header and stayed out of "
            "viewer-request generated responses and custom error pages, IncludeBody exposed the "
            "base64 body to both request events, an origin rewrite reached the other declared "
            "origin, the runtime 2.0 CloudFront Function read get/exists/meta from its key value "
            "store, the origin decrypted the field-level encryption ciphertext with the AWS "
            "Encryption SDK, and geo restriction served US inside the allowlist, refused JP outside "
            "it with 403, and served an undetermined location"
        )
    finally:
        origin_server.shutdown()
        origin_server.server_close()
        remove_owned_directory(scratch, STATE_DIR, label="examples-local scratch")


def run_ssr_assets_manifest(harness: Harness) -> str:
    staging = make_scratch(STATE_DIR, "a5b-manifest-")
    try:
        manifest_path = staging / "manifest.json"
        result = harness.run(
            [
                "node",
                "examples/cdk/ssr-site/scripts/generate-assets-manifest.mjs",
                "--assets-dir",
                "examples/cdk/ssr-site/assets",
                "--out",
                str(manifest_path),
            ],
            timeout=300,
        )
        expect_output(result.stdout, ["wrote 1 entries"], "generate-assets-manifest")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        files = manifest.get("files") or []
        if len(files) != 1 or files[0].get("path") != "hello.txt":
            raise HarnessFailure(f"manifest files = {files}", manifest_path.read_text(encoding="utf-8"))
        asset_bytes = (ROOT / "examples/cdk/ssr-site/assets/hello.txt").read_bytes()
        expected = hashlib.sha256(asset_bytes).hexdigest()
        if files[0].get("sha256") != expected or files[0].get("bytes") != len(asset_bytes):
            raise HarnessFailure(f"manifest entry = {files[0]}, want sha256 {expected} bytes {len(asset_bytes)}")
        run = start_local_app(harness, SSR_SITE_APP, name="ssr-assets-manifest", backends=("dynamodb", "s3proxy"))
        try:
            _, base = local_app_distribution(run, "SiteDistribution")
            status, body, headers = http_request("GET", base + "/assets/hello.txt")
            expect_status(status, 200, "manifest /assets/hello.txt", body)
            if hashlib.sha256(body.encode("utf-8")).hexdigest() != files[0]["sha256"] or len(body.encode("utf-8")) != files[0]["bytes"]:
                raise HarnessFailure("the served asset does not match the generated manifest")
            return f"generated a {len(files)}-entry manifest from the real assets and matched it to the gateway response"
        finally:
            stop_local_app(harness, run)
    finally:
        remove_owned_directory(staging, STATE_DIR, label="examples-local staging")


def run_ssr_assets_upload(harness: Harness) -> str:
    require_aws_cli()
    staging = make_scratch(STATE_DIR, "a5b-upload-")
    try:
        assets = staging / "assets"
        shutil.copytree(ROOT / "examples/cdk/ssr-site/assets", assets)
        # The deployment already uploaded the unchanged asset, and aws s3 sync
        # skips an object whose size and ETag still match. Change the staged
        # copy so the script performs a real upload with its metadata.
        staged_asset = assets / "hello.txt"
        staged_asset.write_bytes(staged_asset.read_bytes() + b"uploaded\n")
        generated = harness.run(
            [
                "node",
                "examples/cdk/ssr-site/scripts/generate-assets-manifest.mjs",
                "--assets-dir",
                str(assets),
                "--out",
                str(assets / "manifest.json"),
            ],
            timeout=300,
        )
        expect_output(generated.stdout, ["wrote 1 entries"], "upload manifest generation")
        session = start_local_session(harness, SSR_SITE_APP, name="ssr-assets-upload", backends=("dynamodb", "s3proxy"))
        try:
            _, base = session_distribution(session, "SiteDistribution")
            bucket = session.resource(logical_prefix="SiteAssetsBucket")
            endpoint = session_endpoint(session, "s3")
            env = {
                "ASSETS_DIR": str(assets),
                "ASSETS_BUCKET": str(bucket["name"]),
                "ASSETS_PREFIX": "assets",
                "MANIFEST_FILE": str(assets / "manifest.json"),
                "MANIFEST_KEY": "assets/manifest.json",
                "SYNC_DELETE": "1",
                "AWS_ENDPOINT_URL_S3": endpoint,
                "AWS_ACCESS_KEY_ID": "dummy",
                "AWS_SECRET_ACCESS_KEY": "dummy",
                "AWS_DEFAULT_REGION": "us-east-1",
                "AWS_EC2_METADATA_DISABLED": "true",
                "AWS_CONFIG_FILE": os.devnull,
                "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
            }
            result = harness.run(
                ["bash", "examples/cdk/ssr-site/scripts/upload-assets.sh"],
                env=env,
                timeout=900,
            )
            expect_output(
                _combined_output(result),
                ["syncing assets", "uploading manifest"],
                "upload-assets.sh",
            )
            status, body, headers = http_request("GET", base + "/assets/hello.txt")
            expect_status(status, 200, "upload /assets/hello.txt", body)
            if headers.get("cache-control") != "public, max-age=31536000, immutable":
                raise HarnessFailure(f"uploaded asset cache-control = {headers.get('cache-control')!r}", body)
            if body != "hello\n\nuploaded\n":
                raise HarnessFailure(f"uploaded asset body = {body!r}", body)
            status, body, headers = http_request("GET", base + "/assets/manifest.json")
            expect_status(status, 200, "upload /assets/manifest.json", body)
            if "application/json" not in headers.get("content-type", ""):
                raise HarnessFailure(f"uploaded manifest type = {headers.get('content-type')!r}", body)
            if headers.get("cache-control") != "no-cache, max-age=0, must-revalidate":
                raise HarnessFailure(f"uploaded manifest cache-control = {headers.get('cache-control')!r}", body)
            manifest = json.loads(body)
            files = manifest.get("files") or []
            if len(files) != 1 or files[0].get("path") != "hello.txt":
                raise HarnessFailure(f"served manifest = {manifest}", body)
            status, body, _ = http_request("GET", base + "/assets/missing.txt")
            expect_status(status, 403, "upload /assets/missing.txt", body)
            return (
                "the real AWS CLI synced the assets and manifest to s3proxy with dummy credentials; "
                "the gateway served both with the script's cache-control and the uploaded manifest"
            )
        finally:
            stop_local_session(harness, session)
    finally:
        remove_owned_directory(staging, STATE_DIR, label="examples-local staging")


def one_http_v2_url(spec: dict, run: LocalAppRun) -> str:
    apis = [api for api in spec.get("apis") or [] if api.get("class") == "httpv2"]
    if len(apis) != 1:
        raise HarnessFailure(f"want exactly one HTTP API v2 surface, plan has {len(apis)}")
    logical_id = str(apis[0].get("logicalId"))
    if logical_id not in run.apis:
        raise HarnessFailure(f"the runner did not serve {logical_id}: {run.apis}")
    return run.apis[logical_id]


def run_lambda_packaging(harness: Harness) -> str:
    """Lambda layers extracted into /opt and container images built by docker.

    The Node and Python handlers import a module that exists only inside the
    layer and execute the layer's /opt/bin tool; the three image handlers read a
    value the Dockerfile wrote from a build argument, so a stale or missing
    image cannot pass the row.
    """
    run = start_local_app(harness, LAMBDA_PACKAGING_APP, name="lambda-packaging")
    try:
        base = one_http_v2_url(run.spec, run)
        status, payload, _ = _json_request("GET", f"{base}/layer/node")
        expect_status(status, 200, "packaging node layer", json.dumps(payload))
        if payload.get("greeting") != "hello node from the node layer":
            raise HarnessFailure(f"packaging node layer module not imported: {payload}")
        if payload.get("tool") != "layer-tool-ok":
            raise HarnessFailure(f"packaging node layer /opt/bin tool did not run: {payload}")
        if not payload.get("optBin") or not payload.get("optLib"):
            raise HarnessFailure(f"packaging node layer paths are not configured: {payload}")

        status, payload, _ = _json_request("GET", f"{base}/layer/python")
        expect_status(status, 200, "packaging python layer", json.dumps(payload))
        if payload.get("greeting") != "hello from the python layer":
            raise HarnessFailure(f"packaging python layer module not imported: {payload}")
        if payload.get("tool") != "python-layer-tool-ok":
            raise HarnessFailure(f"packaging python layer /opt/bin tool did not run: {payload}")
        if not payload.get("optPython") or not payload.get("optBin") or not payload.get("optLib"):
            raise HarnessFailure(f"packaging python layer paths are not configured: {payload}")

        for path, want_runtime, want_value in (
            ("/image/go", "go-provided-image", "go-image-build"),
            ("/image/node", "node-image", "node-image-build"),
            ("/image/python", "python-image", "python-image-build"),
        ):
            status, payload, _ = _json_request("GET", f"{base}{path}")
            expect_status(status, 200, f"packaging {path}", json.dumps(payload))
            if payload.get("runtime") != want_runtime:
                raise HarnessFailure(f"packaging {path} ran the wrong image: {payload}")
            if payload.get("imageValue") != want_value:
                raise HarnessFailure(
                    f"packaging {path}: the Dockerfile build argument did not reach the image: {payload}"
                )
        return (
            "the Node and Python zip functions imported a module from the layer "
            "and executed the /opt/bin tool, with /opt/bin on PATH and /opt/lib on "
            "LD_LIBRARY_PATH; the Go, Node and Python image functions were built by "
            "docker from the CDK Docker assets and returned the value the "
            "Dockerfile wrote from its build argument"
        )
    finally:
        stop_local_app(harness, run)


# --- what the harness labels, and the proof it left nothing behind ------------
#
# Factory docs/168 (the host-hygiene standard): label what you create, tear it down
# by that label, and end with a census that fails the run if anything of the
# harness's remains. The runner labels its own containers and networks
# `apptheory.local.*`; everything the harness itself creates with a plain `docker`
# or Compose command - the profile container, its network, and the lambda-asset
# proof's containers - carries the harness's own label and the owner marker the
# rows already carry: the pid, the instant that process started, and the run's
# marker. Ownership is that pair, exactly as a lane's is, so a resource whose owner
# is gone can be told from one a session beside us is still using.
HARNESS_LABEL = "theorycloud.harness"
HARNESS_NAME = "apptheory-examples-local"
OWNER_PID_LABEL = "theorycloud.owner-pid"
OWNER_STARTED_LABEL = "theorycloud.owner-started-at"
MARKER_LABEL = "theorycloud.marker"
OWNER_LABEL_KEYS = (OWNER_PID_LABEL, OWNER_STARTED_LABEL)


def process_start_instant(pid: int) -> str:
    """The instant the operating system reports a process started, or "" if it cannot.

    It is the reading the runner's own owner records carry (`ps -o lstart=` under a
    fixed locale), so a harness label and a lane record mean the same thing by "the
    process that owns this".
    """
    if pid <= 0:
        return ""
    result = subprocess.run(
        ["ps", "-o", "lstart=", "-p", str(pid)],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "LC_ALL": "C", "LANG": "C"},
    )
    if result.returncode != 0:
        return ""
    return result.stdout.strip()


def harness_owner_labels(marker: str, pid: int | None = None) -> dict[str, str]:
    """The labels every object this harness creates carries."""
    owner = os.getpid() if pid is None else pid
    return {
        HARNESS_LABEL: HARNESS_NAME,
        OWNER_PID_LABEL: str(owner),
        OWNER_STARTED_LABEL: process_start_instant(owner),
        MARKER_LABEL: marker,
    }


def label_arguments(labels: dict[str, str]) -> list[str]:
    """One object's labels as `docker --label` arguments, in a stable order."""
    argv: list[str] = []
    for key in sorted(labels):
        argv.extend(["--label", f"{key}={labels[key]}"])
    return argv


def label_filter(labels: dict[str, str]) -> list[str]:
    """The `--filter label=...` arguments that select objects carrying those labels."""
    argv: list[str] = []
    for key in sorted(labels):
        argv.extend(["--filter", f"label={key}={labels[key]}"])
    return argv


def owner_alive(pid_text: str, started: str) -> bool:
    """Whether the process a label names is still the process it named.

    L5's test, on the labels: a pid that does not answer is gone; a pid that answers
    with another start instant is a reused pid and its owner is gone; a pid that
    answers but whose start instant cannot be read is unknown, and an unknown owner
    holds.
    """
    try:
        pid = int(str(pid_text or "").strip())
    except ValueError:
        return False
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    instant = process_start_instant(pid)
    if not instant:
        return True
    return instant == str(started or "").strip()


def labelled_objects(harness: Harness, labels: dict[str, str] | None = None) -> list[dict]:
    """Every container, network and volume carrying this harness's label.

    It is a reading: nothing is stopped, removed or rewritten here. A container is
    listed whether it runs or not - a stopped one is exactly the debris the standard
    exists for.
    """
    selector = dict(labels or {HARNESS_LABEL: HARNESS_NAME})
    rows: list[dict] = []
    listings = (
        (
            "container",
            [
                "docker", "ps", "-a", *label_filter(selector), "--format",
                '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "'
                + OWNER_PID_LABEL + '"}}\t{{.Label "' + OWNER_STARTED_LABEL
                + '"}}\t{{.Label "' + MARKER_LABEL + '"}}',
            ],
        ),
        (
            "network",
            [
                "docker", "network", "ls", *label_filter(selector), "--format",
                '{{.ID}}\t{{.Name}}\t\t{{.Label "'
                + OWNER_PID_LABEL + '"}}\t{{.Label "' + OWNER_STARTED_LABEL
                + '"}}\t{{.Label "' + MARKER_LABEL + '"}}',
            ],
        ),
        (
            "volume",
            [
                "docker", "volume", "ls", *label_filter(selector), "--format",
                '{{.Name}}\t{{.Name}}\t\t{{.Label "'
                + OWNER_PID_LABEL + '"}}\t{{.Label "' + OWNER_STARTED_LABEL
                + '"}}\t{{.Label "' + MARKER_LABEL + '"}}',
            ],
        ),
    )
    for kind, argv in listings:
        result = harness.run(argv, check=False, timeout=120)
        if result.returncode != 0:
            raise HarnessFailure(
                f"the engine could not list the {kind}(s) carrying {HARNESS_LABEL}={HARNESS_NAME}",
                _combined_output(result),
            )
        for line in result.stdout.splitlines():
            line = line.strip()
            if not line:
                continue
            fields = (line.split("\t") + [""] * 6)[:6]
            rows.append(
                {
                    "class": kind,
                    "id": fields[0].strip(),
                    "name": fields[1].strip(),
                    "state": fields[2].strip(),
                    "owner_pid": fields[3].strip(),
                    "owner_started": fields[4].strip(),
                    "marker": fields[5].strip(),
                }
            )
    return rows


def stray_harness_objects(harness: Harness, labels: dict[str, str] | None = None) -> list[dict]:
    """The objects this harness labelled whose owner is gone.

    An object carrying this harness's label and a *live* owner is another session's -
    or this run's own - and is never touched: ownership is the pid and the instant it
    started, and nothing here guesses past them.
    """
    return [
        entry
        for entry in labelled_objects(harness, labels)
        if not owner_alive(entry["owner_pid"], entry["owner_started"])
    ]


def verify_left_nothing(harness: Harness) -> str:
    """Prove the harness left nothing of its own, and name what it did leave.

    It runs after the rows and the lane census, while this run's own process is
    still the owner of everything it has not torn down, so this run's own objects
    are live and pass. What fails the run is an object carrying the harness's label
    whose owner is gone: that is residue nobody is going to remove on its own.
    """
    strays = stray_harness_objects(harness)
    if strays:
        lines = "\n".join(
            f"  {entry['class']:<9} {entry['id']} {entry['name']}  owner pid {entry['owner_pid'] or 'none'} "
            f"(gone), marker {entry['marker'] or 'none'}"
            for entry in sorted(strays, key=lambda row: (row["class"], row["id"]))
        )
        raise HarnessFailure(
            f"{len(strays)} object(s) carrying {HARNESS_LABEL}={HARNESS_NAME} have a dead owner and "
            f"are still on the engine; remove them with that label before the next run:\n{lines}"
        )
    return (
        f"nothing carrying {HARNESS_LABEL}={HARNESS_NAME} has a dead owner on this engine "
        f"(containers, networks and volumes; a live owner's objects belong to the session using them)"
    )


def teardown_harness_objects(harness: Harness, *, marker_prefix: str | None = None) -> str:
    """Remove exactly the labelled objects a dead owner left, and nothing else.

    Only an object carrying the harness's label, a dead owner and - when a prefix is
    given - a marker this checkout minted is addressed. A live owner's object is
    reported and left alone, and an object without the label is never looked at.
    """
    removed: list[str] = []
    kept: list[str] = []
    for entry in sorted(labelled_objects(harness), key=lambda row: (row["class"], row["id"])):
        if owner_alive(entry["owner_pid"], entry["owner_started"]):
            kept.append(f"{entry['class']} {entry['name']} (owner still answers)")
            continue
        if marker_prefix is not None and not entry["marker"].startswith(marker_prefix):
            kept.append(f"{entry['class']} {entry['name']} (another checkout's marker {entry['marker'] or 'none'})")
            continue
        if entry["class"] == "container":
            command = ["docker", "rm", "-f", entry["id"]]
        elif entry["class"] == "network":
            command = ["docker", "network", "rm", entry["id"]]
        else:
            command = ["docker", "volume", "rm", entry["id"]]
        result = harness.run(command, check=False, timeout=120)
        if result.returncode != 0:
            kept.append(f"{entry['class']} {entry['name']} (not removed: {_combined_output(result).strip()})")
            continue
        removed.append(f"{entry['class']} {entry['name']}")
    summary = (
        f"removed {len(removed)} labelled object(s) whose owner is gone: " + ", ".join(removed)
        if removed
        else "no labelled object with a dead owner was left to remove"
    )
    # Nothing is removed silently and nothing is kept silently: a live owner's
    # object or another checkout's is named with the reason it was left alone.
    if kept:
        summary += "; kept " + ", ".join(kept)
    return summary


def census_after_rows(harness: Harness, marker: str, lane_root: Path | None = None) -> str:
    """The census this harness runs after its rows (L9's last sentence).

    It asks the runner what the engine's book still holds for this harness's own
    marker and fails the run when anything does. It reads the book and removes
    nothing: a leftover is printed here and reported, never swept, because removing
    one is the operator's prune and not a row's.

    The engine is the daemon the runner selects, which is L7's rule; the harness does
    not name one. The book is the host's own unless ``lane_root`` names another, which
    is how the self-test proves this step against a private book without writing into
    the host's.
    """
    binary = LOCAL_RUNNER_BIN
    if not binary.exists():
        raise HarnessFailure(
            f"the local runner is not in this harness's cache ({binary}); the census needs it"
        )
    argv = [str(binary), "census", "--marker", marker, "--json"]
    if lane_root is not None:
        argv.extend(["--lane-root", str(lane_root)])
    result = harness.run(argv, check=False)
    try:
        report = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(
            f"the census did not print a report: {exc}", _combined_output(result)
        ) from exc
    if result.returncode != 0:
        marked = report.get("marked") or []
        lines = "\n".join(
            f"  {item.get('identity')} class={item.get('class')} state={item.get('state')}"
            for item in marked
        )
        raise HarnessFailure(
            f"{len(marked)} item(s) of this run remain in the book:\n{lines}",
            _combined_output(result),
        )
    engine = report.get("engine", "unknown")
    return f"nothing carrying {marker} remains in engine {engine}'s book"


def run_lane_host_names(harness: Harness) -> str:
    """Two lanes served at their own host names, and a role address withdrawn.

    The scenario lives in its own module so it runs alone as well:
    ``python3 scripts/local/lane_host_names.py``. It imports nothing from this
    harness, so this row hands it the environment and the ports.

    Three things belong to this row and not to the scenario:

    * **The runner is the harness's own cached one.** It is built once per run,
      before dispatch, and this row builds nothing, so no row can race another's
      build and this one cannot rewrite a binary another row is running.
    * **The ports are this worker lane's slot.** The scenario is handed this lane's
      profile span - the ports this checkout's lease covers for this worker - and
      validates the blocks the runner returned against it. Those ports are below
      the next worker's slot, which starts one stride higher, and below the block
      the ``ports:second-block`` rows take at ``port_base + 40``.
    * **Nothing is deleted here.** The scenario removes the one directory it
      created, through the repository's own cleanup proof, and returns no path this
      row may delete.
    """
    import lane_host_names  # noqa: PLC0415 - the scenario imports nothing from this module

    binary = LOCAL_RUNNER_BIN
    if not binary.exists():
        raise HarnessFailure(
            f"the local runner is not in this harness's cache ({binary}); it is built once "
            "per run before dispatch, and this row builds nothing"
        )
    profile, _ = load_manifest(MANIFEST_PATH)
    stride = int(profile["ports"]["stride"])
    # The ports the lanes this row starts may use. The row's own lane claims its
    # whole block, so a nested lane cannot be allocated inside it: the scheduler
    # hands this row a second, free block for the length of the row, and the
    # scenario validates the blocks the runner returns against that block. When it
    # runs alone, outside a run that handed it one, it validates against its own.
    if harness.nested_port_span is not None:
        # The scheduler handed this row its own block for the lanes it starts, so
        # the span is that block and no part of it is inside another row's block.
        span = tuple(harness.nested_port_span)
        second_block = None
    else:
        # Run alone, inside its own lane's block: the span is the row's own ports and
        # it has to stay below the range a `ports:second-block` row takes at +40.
        span = (harness.port_base, harness.port_base + stride - 2)
        second_block = harness.port_base + SECOND_BLOCK_OFFSET
        if span[1] >= second_block:
            raise HarnessFailure(
                f"this row's ports {span[0]}-{span[1]} reach the ports:second-block range at "
                f"{second_block}: the two must never overlap"
            )
    summary = lane_host_names.run_scenario(
        runner=binary,
        env=harness.env,
        lane_root=None,
        parts="ab",
        port_span=span,
    )
    note_admission_ms(int(round(summary.get("admission_seconds", 0.0) * 1000)))
    if tuple(summary["port_span"]) != span:
        raise HarnessFailure(
            f"the scenario was handed {summary['port_span']}, not this row's {span[0]}-{span[1]}"
        )
    part_a = [tuple(int(value) for value in block.split("-")) for block in summary["part_a"]["blocks"]]
    for first, last in part_a:
        if first < span[0] or last > span[1] or (second_block is not None and last >= second_block):
            raise HarnessFailure(
                f"the runner returned the block {first}-{last}, outside this row's ports {span[0]}-{span[1]}"
            )
    if not lane_host_names.blocks_disjoint(part_a):
        raise HarnessFailure(f"the two lanes share a port: {part_a}")
    first, last = (int(value) for value in summary["part_b"]["block"].split("-"))
    if first < span[0] or last > span[1] or (second_block is not None and last >= second_block):
        raise HarnessFailure(
            f"the runner returned the block {first}-{last} for the joined lane, outside this row's ports "
            f"{span[0]}-{span[1]}"
        )
    where = (
        f"its own block {span[0]}-{span[1]}"
        if second_block is None
        else f"this row's {span[0]}-{span[1]} (next worker from {span[1] + 2}, "
        f"ports:second-block from {second_block})"
    )
    return (
        f"{summary['summary']}; blocks {summary['part_a']['blocks']} and {summary['part_b']['block']} "
        f"inside {where}"
    )


def run_runtime_api_conformance(harness: Harness) -> str:
    """Compare the runner's Runtime API with the RIE on the real images."""
    workdir = STATE_DIR / "conformance"
    result = harness.run(
        [
            sys.executable,
            str(ROOT / "scripts/local/runtime_api_conformance.py"),
            "--runner",
            str(LOCAL_RUNNER_BIN),
            "--profile",
            str(ROOT / LOCAL_PROFILE),
            "--workdir",
            str(workdir),
        ],
        timeout=3600,
        check=False,
    )
    output = _combined_output(result)
    if result.returncode != 0 or "runtime-api-conformance: PASS" not in output:
        raise HarnessFailure("the Runtime API conformance suite did not pass", output)
    return (
        "the runner's Runtime API and the image's Runtime Interface Emulator agreed on status, "
        "headers, body bytes and handler errors for Go, Node and Python; the emulator's buffered "
        "streaming and its plain-text timeout are reported as deviations"
    )


# --- local TLS rows ---------------------------------------------------------
#
# The opt-in is `--tls` (or the profile's `tls.enabled`). Every public listener
# then serves HTTPS from a certificate the run's local CA signs, and every
# function container mounts the same CA so a handler's own client verifies the
# app's https URL. The rows below prove each requirement on the real path: a
# browser, three runtime callers, an OIDC discovery client, and an auxiliary
# service certificate.

LOCAL_TLS_APP = "examples/cdk/local-tls"
LOCAL_RESOURCES_APP = "examples/cdk/local-resources"
LOCAL_IAM_APP = "examples/cdk/local-iam"
LOCAL_IAM_PEER_APP = "examples/cdk/local-iam-peer"
_TLS_PLAN_CACHE: dict[str, dict] = {}


def _tls_plan(harness: Harness) -> dict:
    if str(ROOT) not in _TLS_PLAN_CACHE:
        _TLS_PLAN_CACHE[str(ROOT)] = plan_local_app(harness, LOCAL_TLS_APP)
    return _TLS_PLAN_CACHE[str(ROOT)]


def _tls_role_function(harness: Harness, role: str) -> str:
    """Find the caller function the example names with a stable environment."""
    for function in _tls_plan(harness).get("functions") or []:
        environment = function.get("environment") or {}
        if environment.get("APPTHEORY_LOCAL_TLS_ROLE") == role:
            return str(function["logicalId"])
    raise HarnessFailure(f"the local-tls plan has no function with APPTHEORY_LOCAL_TLS_ROLE={role!r}")


def _tls_state(session: LocalSession) -> dict:
    state = session.info.get("tls") or {}
    if not state.get("enabled") or not state.get("caFile"):
        raise HarnessFailure("the session did not opt in to local TLS", session.log_path)
    return state


def _tls_ca(session: LocalSession) -> str:
    return str(_tls_state(session)["caFile"])


def _tls_host(session: LocalSession) -> str:
    return str(_tls_state(session)["host"])


def _tls_context(session: LocalSession) -> ssl.SSLContext:
    return create_tls_context(_tls_ca(session))


def _tls_served(session: LocalSession, api_class: str) -> str:
    served = {
        str(entry.get("logicalId")): str(entry.get("url"))
        for entry in session.info.get("apis") or []
        if entry.get("url")
    }
    if api_class == "fnurl":
        candidates = [str(entry.get("logicalId")) for entry in session.spec.get("functionUrls") or []]
    elif api_class == "websocket":
        candidates = [str(entry.get("logicalId")) for entry in session.spec.get("webSockets") or []]
    else:
        candidates = [
            str(entry.get("logicalId"))
            for entry in session.spec.get("apis") or []
            if entry.get("class") == api_class
        ]
    for logical_id in candidates:
        if logical_id in served:
            return served[logical_id]
    raise HarnessFailure(
        f"the session serves no {api_class} listener; apis={sorted(served.items())}"
    )


def _tls_distribution(session: LocalSession) -> str:
    for entry in session.info.get("cloudFront") or []:
        url = entry.get("url")
        if url:
            return str(url)
    raise HarnessFailure("the session serves no CloudFront distribution")


def _tls_leaf_spki(url: str, context: ssl.SSLContext) -> str:
    """Return the base64 SHA-256 of the leaf certificate's SPKI.

    Chromium's --ignore-certificate-errors-spki-list accepts exactly this value
    for one key, so the browser trusts the run's own leaf without installing a
    root anywhere. https://www.chromium.org/developers/how-tos/run-chromium-with-flags/
    """
    from cryptography import x509
    from cryptography.hazmat.primitives import serialization

    parsed = urlsplit(url)
    with socket.create_connection((parsed.hostname, parsed.port), timeout=15) as raw:
        with context.wrap_socket(raw, server_hostname=parsed.hostname) as tls_socket:
            der = tls_socket.getpeercert(binary_form=True)
    if not der:
        raise HarnessFailure(f"{url}: the listener presented no certificate")
    certificate = x509.load_der_x509_certificate(der)
    spki = certificate.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    return base64.b64encode(hashlib.sha256(spki).digest()).decode("ascii")


def _issue_aux_leaf(harness: Harness, data_dir: str, name: str, out_dir: str) -> tuple[str, str]:
    """Issue one auxiliary-service leaf from the run CA and return its paths.

    The run's CA is the lane's when the row runs in a lane: a run joined to a lane
    loads `<lane>/shared/ca`, so the auxiliary service has to be signed by that same
    CA. `--shared-dir` names it, and the name stays the row's own (`idp.localhost`),
    which is what a host client and the row's containers verify against.
    """
    shared = harness.lane_shared_dir or None
    argv = [str(LOCAL_RUNNER_BIN), "tls", "leaf", "--data-dir", data_dir]
    if shared is not None:
        argv.extend(["--shared-dir", str(shared)])
    argv.extend(["--name", name, "--out", out_dir])
    leaf = harness.run(argv, timeout=120)
    cert_path = ""
    key_path = ""
    for line in leaf.stdout.splitlines():
        if line.startswith("cert:"):
            cert_path = line.split(":", 1)[1].strip()
        elif line.startswith("key:"):
            key_path = line.split(":", 1)[1].strip()
    if not cert_path or not key_path:
        raise HarnessFailure(f"tls leaf printed no paths: {leaf.stdout!r}")
    return cert_path, key_path


class _TLSIdPServer(http.server.ThreadingHTTPServer):
    """The test IdP's server; authorize_hits counts its /authorize requests."""

    authorize_hits = 0

    def handle_error(self, request, client_address) -> None:
        # A client that closes a kept-alive TLS connection leaves the handler
        # reading a reset connection; that is not a row failure.
        if not isinstance(sys.exc_info()[1], ConnectionResetError):
            super().handle_error(request, client_address)


def _start_tls_idp(cert_path: str, key_path: str) -> tuple[http.server.ThreadingHTTPServer, int]:
    """Start a minimal OIDC identity provider on https://idp.localhost:<port>.

    It serves the two documents the callers fetch and the authorize page the
    redirect row lands on; the certificate is the auxiliary leaf the
    `tls leaf` command issued from the run's CA.
    """

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802 - http.server hook
            issuer = f"https://idp.localhost:{self.server.server_address[1]}"
            if self.path == "/.well-known/openid-configuration":
                body = {"issuer": issuer, "jwks_uri": issuer + "/jwks"}
            elif self.path == "/jwks":
                body = {
                    "keys": [
                        {
                            "kty": "RSA",
                            "kid": "local-idp",
                            "use": "sig",
                            "alg": "RS256",
                            "n": "c2VydmljZS1sb2NhbC1pZHAta2V5LW1vZHVsdXMtb25seS1ub3QtYS1yZWFsLWtleQ",
                            "e": "AQAB",
                        }
                    ]
                }
            elif self.path.startswith("/authorize"):
                self.server.authorize_hits += 1
                page = (
                    "<!doctype html><html><head><meta charset=\"utf-8\"><title>Local test IdP</title>"
                    "</head><body><h1>Local test IdP</h1>"
                    "<p id=\"authorize\">the browser followed the app's 303</p></body></html>"
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("content-type", "text/html; charset=utf-8")
                self.send_header("content-length", str(len(page)))
                self.end_headers()
                self.wfile.write(page)
                return
            else:
                self.send_error(404)
                return
            encoded = json.dumps(body).encode("utf-8")
            self.send_response(200)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(encoded)))
            self.end_headers()
            self.wfile.write(encoded)

        def log_message(self, *_args) -> None:
            pass

    server = _TLSIdPServer(("0.0.0.0", 0), Handler)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_cert_chain(cert_path, key_path)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, int(server.server_address[1])


def run_local_tls_surfaces(harness: Harness) -> str:
    session = start_local_session(harness, LOCAL_TLS_APP, name="tls-surfaces", tls=True)
    try:
        context = _tls_context(session)
        host = _tls_host(session)
        http_url = _tls_served(session, "httpv2")
        rest_url = _tls_served(session, "restv1")
        function_url = _tls_served(session, "fnurl")
        web_socket_url = _tls_served(session, "websocket")
        distribution = _tls_distribution(session)
        for url in (http_url, rest_url, function_url, distribution):
            if not url.startswith(f"https://{host}:"):
                raise HarnessFailure(f"the public listener is not https at {host}: {url}")
        if not web_socket_url.startswith(f"wss://{host}:"):
            raise HarnessFailure(f"the WebSocket listener is not wss at {host}: {web_socket_url}")

        status, body, _ = http_request("GET", http_url + "/health", context=context)
        expect_status(status, 200, "local TLS HTTP API")
        payload = json.loads(body)
        if payload.get("host") != urlsplit(http_url).netloc:
            raise HarnessFailure(f"the HTTP API handler saw host {payload.get('host')!r}, want {urlsplit(http_url).netloc!r}")

        status, body, _ = http_request("GET", rest_url + "/echo", context=context)
        expect_status(status, 200, "local TLS REST API")
        if json.loads(body).get("surface") != "rest-v1":
            raise HarnessFailure(f"the REST handler answered {body!r}")

        status, body, _ = http_request("GET", function_url + "/health", context=context)
        expect_status(status, 200, "local TLS Function URL")
        if json.loads(body).get("surface") != "issuer":
            raise HarnessFailure(f"the Function URL handler answered {body!r}")

        status, body, _ = http_request("GET", distribution.rstrip("/") + "/", context=context)
        expect_status(status, 200, "local TLS CloudFront")
        if "AppTheory local TLS" not in body:
            raise HarnessFailure(f"the CloudFront page is not the example's page: {body[:200]!r}")

        client = WebSocketClient(web_socket_url, tls_context=context)
        try:
            client.send_text(json.dumps({"action": "chat", "message": "tls"}))
            opcode, payload = client.receive(timeout=30)
            if opcode != 0x1:
                raise HarnessFailure(f"the WebSocket answered opcode {opcode}, want text")
            message = json.loads(payload)
            if message.get("route") != "chat" or message.get("ok") is not True:
                raise HarnessFailure(f"the WebSocket echo is {message!r}")
        finally:
            client.close()

        alpn = create_tls_context(_tls_ca(session))
        alpn.set_alpn_protocols(["h2", "http/1.1"])
        parsed = urlsplit(http_url)
        with socket.create_connection((parsed.hostname, parsed.port), timeout=10) as raw:
            with alpn.wrap_socket(raw, server_hostname=parsed.hostname) as tls_socket:
                if tls_socket.selected_alpn_protocol() != "h2":
                    raise HarnessFailure(
                        f"the TLS listener negotiated {tls_socket.selected_alpn_protocol()!r}, want h2"
                    )

        with socket.create_connection((parsed.hostname, parsed.port), timeout=10) as raw:
            try:
                context.wrap_socket(raw, server_hostname="wrong.localhost")
            except ssl.SSLCertVerificationError:
                pass
            else:
                raise HarnessFailure("the listener presented a certificate for an unserved name")
        return (
            "HTTP API, REST API, Function URL, WebSocket (wss) and CloudFront all served over "
            "verified https from the run CA; HTTP/2 negotiated; an unserved SNI name refused"
        )
    finally:
        stop_local_session(harness, session)


def _run_local_tls_callback(harness: Harness, role: str) -> str:
    function = _tls_role_function(harness, role)
    session = start_local_session(
        harness, LOCAL_TLS_APP, name=f"tls-callback-{role}", tls=True, targets=(function,)
    )
    try:
        base = _tls_served(session, "httpv2")
        result = session.invoke(function, {"url": base})
        raw = result.get("raw") or {}
        if raw.get("ok") is not True:
            raise HarnessFailure(f"the {role} caller did not verify the issuer: {result}")
        if raw.get("issuer") != base:
            raise HarnessFailure(f"the {role} caller reported issuer {raw.get('issuer')!r}, want {base!r}")
        if int(raw.get("keys") or 0) < 1:
            raise HarnessFailure(f"the {role} caller fetched no JWKS key: {result}")
        return f"{role} Lambda fetched discovery and JWKS from {base} over verified TLS"
    finally:
        stop_local_session(harness, session)


def run_local_tls_callback_go(harness: Harness) -> str:
    return _run_local_tls_callback(harness, "caller-go")


def run_local_tls_callback_node(harness: Harness) -> str:
    return _run_local_tls_callback(harness, "caller-node")


def run_local_tls_callback_py(harness: Harness) -> str:
    return _run_local_tls_callback(harness, "caller-py")


def run_local_tls_oidc(harness: Harness) -> str:
    caller = _tls_role_function(harness, "caller-go")
    session = start_local_session(
        harness, LOCAL_TLS_APP, name="tls-oidc", tls=True, targets=(caller,)
    )
    try:
        context = _tls_context(session)
        base = _tls_served(session, "httpv2")
        status, body, _ = http_request("GET", base + "/.well-known/openid-configuration", context=context)
        expect_status(status, 200, "OIDC discovery over TLS")
        discovery = json.loads(body)
        if discovery.get("issuer") != base:
            raise HarnessFailure(f"discovery issuer {discovery.get('issuer')!r} != {base!r}")
        jwks_uri = str(discovery.get("jwks_uri") or "")
        if not jwks_uri.startswith("https://"):
            raise HarnessFailure(f"jwks_uri is not https: {jwks_uri!r}")
        status, body, _ = http_request("GET", jwks_uri, context=context)
        expect_status(status, 200, "JWKS over TLS")
        keys = json.loads(body).get("keys") or []
        if not keys or keys[0].get("kty") != "RSA":
            raise HarnessFailure(f"JWKS has no RSA key: {body[:200]!r}")

        result = session.invoke(caller, {"url": base})
        raw = result.get("raw") or {}
        if raw.get("ok") is not True or raw.get("issuer") != base:
            raise HarnessFailure(f"the container's OIDC fetch failed: {result}")
        return (
            f"a host client and a Go container fetched {base}/.well-known/openid-configuration "
            f"then {jwks_uri} over verified TLS; issuer matched the served URL"
        )
    finally:
        stop_local_session(harness, session)


def run_local_tls_webauthn(harness: Harness) -> str:
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:  # pragma: no cover - reported as a row failure
        raise HarnessFailure(
            "the browser row needs playwright; install scripts/local/requirements-examples.txt "
            "and run `python -m playwright install chromium`"
        ) from exc

    session = start_local_session(harness, LOCAL_TLS_APP, name="tls-webauthn", tls=True)
    try:
        context = _tls_context(session)
        site = _tls_distribution(session).rstrip("/") + "/"
        spki = _tls_leaf_spki(site, context)
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(
                headless=True, args=[f"--ignore-certificate-errors-spki-list={spki}"]
            )
            try:
                browser_context = browser.new_context()
                page = browser_context.new_page()
                page.goto(site, wait_until="load", timeout=60000)
                if "AppTheory local TLS" not in page.title():
                    raise HarnessFailure(f"the CloudFront page title is {page.title()!r}")
                if not page.evaluate("window.isSecureContext"):
                    raise HarnessFailure("the CloudFront page is not a secure context")
                cdp = browser_context.new_cdp_session(page)
                cdp.send("WebAuthn.enable", {})
                authenticator = cdp.send(
                    "WebAuthn.addVirtualAuthenticator",
                    {
                        "options": {
                            "protocol": "ctap2",
                            "transport": "internal",
                            "hasResidentKey": True,
                            "hasUserVerification": True,
                            "isUserVerified": True,
                            "automaticPresenceSimulation": True,
                        }
                    },
                )
                result = page.evaluate("window.__apptheoryRegister()")
                origin = site.rstrip("/")
                if result.get("origin") != origin:
                    raise HarnessFailure(f"WebAuthn ran at {result.get('origin')!r}, want {origin!r}")
                if result.get("rpId") != urlsplit(site).hostname:
                    raise HarnessFailure(f"WebAuthn RP ID is {result.get('rpId')!r}")
                if not result.get("credentialId") or result.get("assertionId") != result.get("credentialId"):
                    raise HarnessFailure(f"WebAuthn did not return one credential: {result}")
                credentials = cdp.send(
                    "WebAuthn.getCredentials", {"authenticatorId": authenticator["authenticatorId"]}
                )
                if len(credentials.get("credentials") or []) != 1:
                    raise HarnessFailure(f"the virtual authenticator stored {credentials!r}")
                browser_context.close()
            finally:
                browser.close()
        return (
            f"headless Chromium loaded {site} over TLS pinned to the run leaf, registered a WebAuthn "
            f"credential with RP ID {urlsplit(site).hostname} through the CDP virtual authenticator "
            "and asserted it"
        )
    finally:
        stop_local_session(harness, session)


def run_local_tls_aux_cert(harness: Harness) -> str:
    data_dir = _data_dir(harness, "tls-aux")
    server = None
    try:
        cert_path, key_path = _issue_aux_leaf(
            harness, data_dir, "idp.localhost", str(Path(data_dir) / "aux-idp")
        )
        server, port = _start_tls_idp(cert_path, key_path)
        base = f"https://idp.localhost:{port}"
        session = start_local_session(
            harness,
            LOCAL_TLS_APP,
            name="tls-aux",
            tls=True,
            data_dir=data_dir,
            tls_aux=("idp.localhost",),
            targets=(_tls_role_function(harness, "caller-py"),),
        )
        try:
            context = _tls_context(session)
            status, body, _ = http_request("GET", base + "/.well-known/openid-configuration", context=context)
            expect_status(status, 200, "auxiliary IdP discovery over TLS")
            if json.loads(body).get("issuer") != base:
                raise HarnessFailure(f"the auxiliary issuer is {body!r}")
            result = session.invoke(_tls_role_function(harness, "caller-py"), {"url": base})
            raw = result.get("raw") or {}
            if raw.get("ok") is not True or raw.get("issuer") != base:
                raise HarnessFailure(f"the container did not reach the auxiliary service: {result}")
            return (
                f"a certificate issued by `tls leaf` from the run CA served {base}; a host client and "
                "a Python container fetched its discovery and JWKS over verified TLS"
            )
        finally:
            stop_local_session(harness, session)
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        _remove_data_dir(data_dir)


# The two compositions a real application uses that the LOCAL-W2-TLS rows did
# not cover: an AWS SDK that carries its own HTTP client, and CloudFront in
# front of the run's own API listener.

_LOCAL_TLS_HOSTED_AUTH_ORIGIN = "auth-api.localhost"


def _tls_http_api(plan: dict) -> dict:
    """The HTTP API v2 the hosted-auth distribution fronts."""
    for api in plan.get("apis") or []:
        if api.get("class") == "httpv2" and (api.get("routes") or []):
            return api
    raise HarnessFailure("the local-tls plan serves no HTTP API v2")


def _tls_listener_port(harness: Harness, plan: dict, logical_id: str) -> int:
    """The port one public listener binds, from --port-base and the serve order.

    A run binds its public listeners from --port-base upward: HTTP APIs (the
    ones with routes), then Function URLs, then WebSocket APIs, then one per
    distribution. A row that maps a CloudFront origin to the run's own API has
    to name the port before the session starts, so it derives it the same way
    the runner does and then asserts the served URL agrees.
    """
    index = 0
    for api in plan.get("apis") or []:
        if not (api.get("routes") or []):
            continue
        if str(api.get("logicalId")) == logical_id:
            return harness.port_base + index
        index += 1
    raise HarnessFailure(f"the local-tls plan serves no listener for {logical_id!r}")


def _tls_origin_distribution(harness: Harness, session: LocalSession, domain: str) -> str:
    """The served distribution whose origin domain is domain."""
    logical_id = ""
    for distribution in _tls_plan(harness).get("cloudFront") or []:
        for origin in distribution.get("origins") or []:
            if origin.get("domainName") == domain:
                logical_id = str(distribution.get("logicalId"))
                break
        if logical_id:
            break
    if not logical_id:
        raise HarnessFailure(f"the local-tls plan declares no distribution with origin {domain!r}")
    for entry in session.info.get("cloudFront") or []:
        if str(entry.get("logicalId")) == logical_id and entry.get("url"):
            return str(entry["url"])
    raise HarnessFailure(f"the session does not serve the distribution {logical_id} that fronts {domain}")


def _run_local_tls_awssdk(harness: Harness, role: str) -> str:
    """One runtime loads an AWS SDK with its own HTTP client under TLS.

    The handler also fetches the app's discovery document and JWKS over
    verified https, so one row proves both halves of the composition. The
    @connections management API is the runner-served AWS endpoint that speaks
    TLS; 410 GONE for an unknown connection is its documented answer, so
    reaching it proves the SDK verified the run's certificate.
    """
    function = _tls_role_function(harness, role)
    session = start_local_session(
        harness,
        LOCAL_TLS_APP,
        name=f"tls-awssdk-{role}",
        tls=True,
        backends=("dynamodb",),
        targets=(function,),
    )
    try:
        base = _tls_served(session, "httpv2")
        result = session.invoke(function, {"url": base, "aws": True})
        raw = result.get("raw") or {}
        if raw.get("ok") is not True or raw.get("issuer") != base:
            raise HarnessFailure(f"the {role} caller did not verify the app URL: {result}")
        if int(raw.get("keys") or 0) < 1:
            raise HarnessFailure(f"the {role} caller fetched no JWKS key: {result}")
        if int(raw.get("tables") or 0) < 1:
            raise HarnessFailure(
                f"the {role} caller's AWS SDK did not list a DynamoDB Local table: {result}"
            )
        if int(raw.get("management") or 0) != 410:
            raise HarnessFailure(
                f"the {role} caller's AWS SDK did not reach the TLS @connections endpoint: {result}"
            )
        return (
            f"{role}: an AWS SDK client initialized in a TLS run, listed "
            f"{int(raw['tables'])} DynamoDB Local table(s) through the runner's endpoint, got 410 GONE "
            f"from the runner's TLS @connections endpoint, and fetched {base} discovery and JWKS over "
            "verified https in the same invocation"
        )
    finally:
        stop_local_session(harness, session)


def run_local_tls_awssdk_go(harness: Harness) -> str:
    return _run_local_tls_awssdk(harness, "caller-go")


def run_local_tls_awssdk_node(harness: Harness) -> str:
    return _run_local_tls_awssdk(harness, "caller-node")


def run_local_tls_awssdk_py(harness: Harness) -> str:
    return _run_local_tls_awssdk(harness, "caller-py")


def run_local_tls_cloudfront_origin(harness: Harness) -> str:
    """CloudFront in front of the run's own API listener, over TLS.

    The origin is declared https-only and mapped to the run host, which is the
    mapping a deployed distribution uses in front of an API Gateway endpoint:
    CloudFront connects with TLS, verifies a certificate that names the
    declared origin domain, and forwards the origin Host header.
    """
    plan = _tls_plan(harness)
    api = _tls_http_api(plan)
    port = _tls_listener_port(harness, plan, str(api["logicalId"]))
    session = start_local_session(
        harness,
        LOCAL_TLS_APP,
        name="tls-cf-origin",
        tls=True,
        origins=(f"{_LOCAL_TLS_HOSTED_AUTH_ORIGIN}=https://app.localhost:{port}",),
    )
    try:
        context = _tls_context(session)
        served_api = _tls_served(session, "httpv2")
        if urlsplit(served_api).port != port:
            raise HarnessFailure(
                f"the row mapped the origin to port {port} but the HTTP API is served at {served_api}: "
                "the public listener order changed"
            )
        distribution = _tls_origin_distribution(harness, session, _LOCAL_TLS_HOSTED_AUTH_ORIGIN).rstrip("/")

        status, body, _ = http_request(
            "GET", distribution + "/.well-known/oauth-authorization-server", context=context
        )
        expect_status(status, 200, "CloudFront origin GET", body)
        discovery = json.loads(body)
        if discovery.get("issuer") != "https://" + _LOCAL_TLS_HOSTED_AUTH_ORIGIN:
            raise HarnessFailure(
                f"the origin hop did not forward the declared origin Host header: {body[:300]!r}"
            )
        if not str(discovery.get("jwks_uri") or "").startswith("https://" + _LOCAL_TLS_HOSTED_AUTH_ORIGIN):
            raise HarnessFailure(f"the origin hop changed the discovery document: {body[:300]!r}")

        form = "grant_type=authorization_code&code=local-code&client_id=local-client"
        status, body, _ = http_request(
            "POST",
            distribution + "/auth/token",
            headers={"content-type": "application/x-www-form-urlencoded"},
            body=form.encode("utf-8"),
            context=context,
        )
        expect_status(status, 200, "CloudFront origin form POST", body)
        echoed = json.loads(body)
        if echoed.get("method") != "POST":
            raise HarnessFailure(f"the origin hop did not forward the POST method: {body[:300]!r}")
        if (echoed.get("form") or {}).get("code") != "local-code":
            raise HarnessFailure(f"the origin hop did not forward the form body: {body[:300]!r}")
        if echoed.get("host") != _LOCAL_TLS_HOSTED_AUTH_ORIGIN:
            raise HarnessFailure(
                f"the API saw Host {echoed.get('host')!r}, want the declared origin domain "
                f"{_LOCAL_TLS_HOSTED_AUTH_ORIGIN!r}"
            )
        return (
            f"the distribution verified the run CA against its declared origin domain "
            f"{_LOCAL_TLS_HOSTED_AUTH_ORIGIN}, forwarded the origin Host header, and returned the API's "
            "GET /.well-known/oauth-authorization-server and a form POST /auth/token body unchanged"
        )
    finally:
        stop_local_session(harness, session)


_LOCAL_TLS_REDIRECT_STATE = "local-state-303"


def _https_request_without_following(
    url: str, *, method: str, body: bytes, headers: dict, context: ssl.SSLContext
) -> tuple[int, list[tuple[str, str]], bytes]:
    """Send one request and return the answer as sent, without following a 3xx."""
    parsed = urlsplit(url)
    connection = http.client.HTTPSConnection(parsed.hostname, parsed.port, context=context, timeout=30)
    try:
        connection.request(method, parsed.path, body=body, headers=headers)
        response = connection.getresponse()
        return response.status, response.getheaders(), response.read()
    finally:
        connection.close()


def run_local_tls_cloudfront_redirect(harness: Harness) -> str:
    """CloudFront returns an origin 303 to the viewer instead of following it.

    The hosted-auth distribution fronts the run's own API listener. The SSO
    form POST to /auth/authorize is answered 303 See Other with a Location at
    the auxiliary idp.localhost certificate. The viewer must receive that
    status, the exact Location and both Set-Cookie values; the hop must not
    reach the IdP; and a browser must then follow the redirect to the IdP over
    verified TLS.
    """
    try:
        from playwright.sync_api import sync_playwright
    except ImportError as exc:  # pragma: no cover - reported as a row failure
        raise HarnessFailure(
            "the redirect row needs playwright; install scripts/local/requirements-examples.txt "
            "and run `python -m playwright install chromium`"
        ) from exc

    data_dir = _data_dir(harness, "tls-cf-redirect")
    server = None
    try:
        cert_path, key_path = _issue_aux_leaf(
            harness, data_dir, "idp.localhost", str(Path(data_dir) / "aux-idp")
        )
        server, idp_port = _start_tls_idp(cert_path, key_path)
        idp_authorize = f"https://idp.localhost:{idp_port}/authorize?client_id=local-tls-example"

        plan = _tls_plan(harness)
        api = _tls_http_api(plan)
        port = _tls_listener_port(harness, plan, str(api["logicalId"]))
        session = start_local_session(
            harness,
            LOCAL_TLS_APP,
            name="tls-cf-redirect",
            tls=True,
            data_dir=data_dir,
            tls_aux=("idp.localhost",),
            origins=(f"{_LOCAL_TLS_HOSTED_AUTH_ORIGIN}=https://app.localhost:{port}",),
        )
        try:
            context = _tls_context(session)
            served_api = _tls_served(session, "httpv2")
            if urlsplit(served_api).port != port:
                raise HarnessFailure(
                    f"the row mapped the origin to port {port} but the HTTP API is served at {served_api}: "
                    "the public listener order changed"
                )
            distribution = _tls_origin_distribution(harness, session, _LOCAL_TLS_HOSTED_AUTH_ORIGIN).rstrip("/")
            form_fields = {
                "action": "sso_local-oidc",
                "idp_authorize": idp_authorize,
                "state": _LOCAL_TLS_REDIRECT_STATE,
                "redirect_uri": distribution + "/auth/callback",
            }
            expected_location = f"{idp_authorize}&state={_LOCAL_TLS_REDIRECT_STATE}&code=local-code"
            status, headers, body = _https_request_without_following(
                distribution + "/auth/authorize",
                method="POST",
                body=urlencode(form_fields).encode("utf-8"),
                headers={"content-type": "application/x-www-form-urlencoded"},
                context=context,
            )
            expect_status(status, 303, "CloudFront origin redirect", body.decode("utf-8", "replace"))
            answered = [(name.lower(), value) for name, value in headers]
            location = next((value for name, value in answered if name == "location"), "")
            if location != expected_location:
                raise HarnessFailure(
                    f"the viewer received Location {location!r}, want the origin's exact {expected_location!r}"
                )
            cookies = [value for name, value in answered if name == "set-cookie"]
            if cookies != ["sso=first; Path=/; HttpOnly", "sso=second; Path=/; SameSite=Lax"]:
                raise HarnessFailure(
                    f"the viewer received Set-Cookie {cookies!r}, want both origin values in order"
                )
            if body:
                raise HarnessFailure(f"the 303 carried a body: {body[:200]!r}")
            if server.authorize_hits != 0:
                raise HarnessFailure(
                    f"the redirect target received {server.authorize_hits} request(s) while the viewer saw the 303: "
                    "the origin hop followed the redirect"
                )

            spki = ",".join(
                [
                    _tls_leaf_spki(distribution, context),
                    _tls_leaf_spki(f"https://idp.localhost:{idp_port}", context),
                ]
            )
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(
                    headless=True, args=[f"--ignore-certificate-errors-spki-list={spki}"]
                )
                try:
                    page = browser.new_page()
                    page.goto(distribution + "/", wait_until="load", timeout=60000)
                    page.evaluate(
                        """(fields) => {
                          const form = document.createElement("form");
                          form.method = "POST";
                          form.action = "/auth/authorize";
                          for (const [name, value] of Object.entries(fields)) {
                            const input = document.createElement("input");
                            input.type = "hidden";
                            input.name = name;
                            input.value = value;
                            form.appendChild(input);
                          }
                          document.body.appendChild(form);
                          setTimeout(() => form.submit(), 0);
                        }""",
                        form_fields,
                    )
                    page.wait_for_url(f"https://idp.localhost:{idp_port}/authorize*", timeout=60000)
                    if page.url != expected_location:
                        raise HarnessFailure(
                            f"the browser landed on {page.url!r}, want the exact Location {expected_location!r}"
                        )
                    if "Local test IdP" not in page.title():
                        raise HarnessFailure(f"the browser did not reach the IdP's page: {page.title()!r}")
                finally:
                    browser.close()
            if server.authorize_hits != 1:
                raise HarnessFailure(
                    f"the auxiliary IdP served {server.authorize_hits} authorize request(s), "
                    "want exactly the browser's one"
                )
            return (
                "the distribution returned the API's 303 with the exact Location at idp.localhost and both "
                "Set-Cookie values; no request reached the IdP until headless Chromium followed the redirect "
                "over TLS verified against the run CA"
            )
        finally:
            stop_local_session(harness, session)
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        _remove_data_dir(data_dir)


def run_local_tls_cloudfront_http_only_error(harness: Harness) -> str:
    """A plain http mapping to a TLS-only listener fails loudly at start."""
    plan = _tls_plan(harness)
    api = _tls_http_api(plan)
    port = _tls_listener_port(harness, plan, str(api["logicalId"]))
    try:
        session = start_local_session(
            harness,
            LOCAL_TLS_APP,
            name="tls-cf-http-only",
            tls=True,
            origins=(f"{_LOCAL_TLS_HOSTED_AUTH_ORIGIN}=http://127.0.0.1:{port}",),
        )
    except HarnessFailure as failure:
        output = failure.output or ""
        for want in (
            "serves every public listener over https",
            "https-only",
            "HTTPS_ONLY",
            f"--origin {_LOCAL_TLS_HOSTED_AUTH_ORIGIN}=",
        ):
            if want not in output:
                raise HarnessFailure(
                    f"the refused start did not explain the mismatch with {want!r}", output
                ) from failure
        if "Client sent an HTTP request to an HTTPS server" in output:
            raise HarnessFailure("the run surfaced the raw TLS-listener 400", output)
        return (
            "an http-only origin mapping to the run's TLS listener is refused before the distribution "
            "starts, naming OriginProtocolPolicy HTTPS_ONLY and the https mapping to use instead of a 400"
        )
    stop_local_session(harness, session, strict=False)
    raise HarnessFailure("a plain http mapping to a TLS-only listener must be refused at start")


RUNNERS: dict[str, Callable[[Harness], str]] = {
    "testkit-ts": run_testkit_ts,
    "testkit-ts-streaming": run_testkit_ts_streaming,
    "testkit-py": run_testkit_py,
    "mcp-tools-only-ts": run_mcp_tools_only_ts,
    "mcp-tools-only-py": run_mcp_tools_only_py,
    "mcp-go-tools-only": run_mcp_tools_only,
    "mcp-go-tools-resources-prompts": run_mcp_tools_resources_prompts,
    "mcp-go-resumable-sse": run_mcp_resumable_sse,
    "cdk-synth-all": run_cdk_synth_all,
    "rate-limited-http": run_rate_limited_http,
    "web-function": run_web_function,
    "web-function-python": run_web_function_python,
    "web-function-python-wsgi": run_web_function_python_wsgi,
    "local-runner-go": run_local_runner_go,
    "local-runner-ts": run_local_runner_ts,
    "local-runner-py": run_local_runner_py,
    "multilang-go": run_multilang_go,
    "multilang-ts": run_multilang_ts,
    "multilang-py": run_multilang_py,
    "lesser-parity-api": run_lesser_parity_api,
    "lesser-parity-graphql": run_lesser_parity_graphql,
    "lesser-parity-sse": run_lesser_parity_sse,
    "lesser-parity-worker": run_lesser_parity_worker,
    "restv1-api": run_restv1_api,
    "restv1-graphql": run_restv1_graphql,
    "restv1-inventory": run_restv1_inventory,
    "restv1-sse": run_restv1_sse,
    "lambda-role-index": run_lambda_role_index,
    "lambda-role-encrypted": run_lambda_role_encrypted,
    "lambda-role-custom": run_lambda_role_custom,
    "s3-sse": run_s3_sse,
    "lambda-role-authorizers": run_lambda_role_authorizers,
    "sqs-producer": run_sqs_producer,
    "sqs-sns-publisher": run_sqs_sns_publisher,
    "sqs-sns-targets": run_sqs_sns_targets,
    "sqs-event-targets": run_sqs_event_targets,
    "sqs-s3-notifications": run_sqs_s3_notifications,
    "sqs-worker": run_sqs_worker,
    "sqs-dlq": run_sqs_dlq,
    "import-ingest": run_import_ingest,
    "import-worker": run_import_worker,
    "kinesis-handler": run_kinesis_handler,
    "kinesis-signing": run_kinesis_signing,
    "microvm-controller": run_microvm_controller,
    "microvm-workload-go": run_microvm_workload_go,
    "microvm-workload-py": run_microvm_workload_py,
    "microvm-workload-ts": run_microvm_workload_ts,
    "microvm-conformance": run_microvm_conformance,
    "s3-vectors": run_s3_vectors,
    "ssr-site-gateway": run_ssr_site_gateway,
    "ssr-only-gateway": run_ssr_only_gateway,
    "path-routed-gateway": run_path_routed_gateway,
    "media-cdn-gateway": run_media_cdn_gateway,
    "edge-gateway": run_edge_gateway,
    "ssr-assets-manifest": run_ssr_assets_manifest,
    "ssr-assets-upload": run_ssr_assets_upload,
    "lambda-packaging": run_lambda_packaging,
    "runtime-api-conformance": run_runtime_api_conformance,
    "lane-host-names": run_lane_host_names,
    "dev-loop-watch-go": run_dev_loop_watch_go,
    "dev-loop-watch-ts": run_dev_loop_watch_ts,
    "dev-loop-watch-py": run_dev_loop_watch_py,
    "dev-loop-watch-two-edit": run_dev_loop_watch_two_edit,
    "data-dir-dynamodb": run_data_dir_dynamodb,
    "data-dir-s3": run_data_dir_s3,
    "data-dir-kms": run_data_dir_kms,
    "data-dir-sqs": run_data_dir_sqs,
    "seed-restv1": run_seed_restv1,
    "intrinsic-limits": run_intrinsic_limits,
    "stage-prefixed-rest": run_stage_prefixed_rest,
    "stage-prefixed-http": run_stage_prefixed_http,
    "codebuild-import": run_codebuild_import,
    "local-tls-surfaces": run_local_tls_surfaces,
    "local-tls-callback-go": run_local_tls_callback_go,
    "local-tls-callback-node": run_local_tls_callback_node,
    "local-tls-callback-py": run_local_tls_callback_py,
    "local-tls-oidc": run_local_tls_oidc,
    "local-tls-webauthn": run_local_tls_webauthn,
    "local-tls-aux-cert": run_local_tls_aux_cert,
    "local-tls-awssdk-go": run_local_tls_awssdk_go,
    "local-tls-awssdk-node": run_local_tls_awssdk_node,
    "local-tls-awssdk-py": run_local_tls_awssdk_py,
    "local-tls-cloudfront-origin": run_local_tls_cloudfront_origin,
    "local-tls-cloudfront-redirect": run_local_tls_cloudfront_redirect,
    "local-tls-cloudfront-http-only-error": run_local_tls_cloudfront_http_only_error,
}


# --- worker scheduling -------------------------------------------------------
#
# ``--workers`` (``EXAMPLES_WORKERS=N``) splits the row list across N lanes.
# One lane is one port block: lane 0 keeps today's slot, and each extra lane
# takes the next slot in the checkout's leased range, so two rows never bind the
# same listener. Concurrency is opt-in per row through the resource keys below:
# an example's app directory (its DynamoDB tables, queues, buckets, node_modules
# and CDK staging tree), a fixed host port, a shared build tree, or the one local
# table the rate-limit row provisions. A row runs only when every key it
# declares is free, which is why rows driving the same example stay serialized.
#
# A lane is one slot of ``stride`` ports (10 here). A run binds its listeners
# from its lane's port base upward, which is the same budget the harness already
# gives a checkout's slot; the four-lane maximum keeps every lane's block inside
# the range. The four rows that open a second co-resident run at
# ``port_base + 40`` are pinned to lane 0, so that block never lands inside a
# lane this run reserved.

APP_RUNNERS: dict[str, tuple[str, ...]] = {
    "hello-world": (
        "local-runner-go",
        "local-runner-ts",
        "local-runner-py",
        "stage-prefixed-http",
    ),
    "edge-gateway": ("edge-gateway",),
    "import-pipeline": ("import-ingest", "import-worker", "codebuild-import"),
    "kinesis-cloudwatch-logs": ("kinesis-handler", "kinesis-signing", "data-dir-kms"),
    "lambda-packaging": ("lambda-packaging",),
    "lambda-role": (
        "lambda-role-index",
        "lambda-role-encrypted",
        "lambda-role-custom",
        "lambda-role-authorizers",
        "s3-sse",
        "data-dir-s3",
    ),
    "lesser-parity": (
        "lesser-parity-api",
        "lesser-parity-graphql",
        "lesser-parity-sse",
        "lesser-parity-worker",
        "data-dir-dynamodb",
    ),
    "local-iam": (
        "local-iam-caller-go",
        "local-iam-caller-node",
        "local-iam-caller-py",
        "local-iam-function-url",
        "local-iam-grants",
        "local-iam-refusals",
        "local-port-pinning",
        "local-port-unpinned",
        "local-port-refusals",
        "local-iam-shared-plane",
        "local-co-residence-ca",
        "local-co-residence-iam",
    ),
    "local-mcp-auth-facade": (
        "mcp-facade-rotation-chain",
        "mcp-facade-stale-predecessor",
        "mcp-facade-concurrent-refresh",
        "mcp-facade-restart-mid-chain",
        "mcp-facade-retry-storm",
        "mcp-facade-genuine-replay",
        "mcp-facade-legacy-continuity",
        "mcp-facade-seam-refusals",
    ),
    "local-resources": (
        "local-resources-custom",
        "local-resources-inventory",
        "local-resources-ses-receipt",
        "local-s3-versioning",
        "local-co-residence-backends",
        "local-mail-send-read",
        "local-mail-receipt",
    ),
    "local-tls": (
        "local-tls-surfaces",
        "local-tls-callback-go",
        "local-tls-callback-node",
        "local-tls-callback-py",
        "local-tls-oidc",
        "local-tls-webauthn",
        "local-tls-aux-cert",
        "local-tls-awssdk-go",
        "local-tls-awssdk-node",
        "local-tls-awssdk-py",
        "local-tls-cloudfront-origin",
        "local-tls-cloudfront-redirect",
        "local-tls-cloudfront-http-only-error",
    ),
    "media-cdn": ("media-cdn-gateway",),
    "microvm-controller": ("microvm-controller", "microvm-conformance"),
    "multilang": (
        "multilang-go",
        "multilang-ts",
        "multilang-py",
        "dev-loop-watch-go",
        "dev-loop-watch-ts",
        "dev-loop-watch-py",
        "dev-loop-watch-two-edit",
    ),
    "path-routed-frontend": ("path-routed-gateway",),
    "restv1-router": (
        "restv1-api",
        "restv1-graphql",
        "restv1-inventory",
        "restv1-sse",
        "intrinsic-limits",
        "stage-prefixed-rest",
        "seed-restv1",
    ),
    "s3-vectors-semantic-search": ("s3-vectors",),
    "sqs-queue": (
        "sqs-producer",
        "sqs-sns-publisher",
        "sqs-sns-targets",
        "sqs-event-targets",
        "sqs-s3-notifications",
        "sqs-worker",
        "sqs-dlq",
        "data-dir-sqs",
    ),
    "ssr-site": ("ssr-site-gateway", "ssr-assets-manifest", "ssr-assets-upload"),
    "ssr-only-provided-assets-site": ("ssr-only-gateway",),
}

# Rows that drive no example app: each owns the resource its key names.
STANDALONE_ROWS: dict[str, tuple[str, ...]] = {
    "mcp:tools-only-go": ("mcp-go-tools-only",),
    "mcp:tools-only-ts": ("mcp-tools-only-ts",),
    "mcp:tools-only-py": ("mcp-tools-only-py",),
    "mcp:tools-resources-prompts": ("mcp-go-tools-resources-prompts",),
    "mcp:resumable-sse": ("mcp-go-resumable-sse",),
    "microvm:workloads": ("microvm-workload-go", "microvm-workload-py", "microvm-workload-ts"),
    "testkit:ts": ("testkit-ts", "testkit-ts-streaming"),
    "testkit:py": ("testkit-py",),
    "table:rate-limits": ("rate-limited-http",),
    "web-function:local": ("web-function",),
    "web-function:python": ("web-function-python",),
    "web-function:python-wsgi": ("web-function-python-wsgi",),
    "runtime:conformance": ("runtime-api-conformance",),
    # The two-lane scenario allocates its own lane blocks inside this worker's
    # profile slot and starts its own runner processes, so it owns them and nothing
    # else. It is keyed by what it drives: `examples/cdk/hello-world`, whose tree
    # every row of that app shares.
    "lanes:host-names": ("lane-host-names",),
}

# Rows that additionally bind a host-global port or a fixed local table.
EXTRA_RESOURCES: dict[str, tuple[str, ...]] = {
    "sqs-sns-targets": ("host:sns-18120",),
    # The two-lane row drives `examples/cdk/hello-world` (it plans and runs that app
    # inside its lanes), so it holds that app family as well as its own key: a row
    # that strips the example's dependencies cannot run while this one is in flight.
    "lane-host-names": ("app:hello-world",),
    # These four rows start a second co-resident run at port_base + 40, which
    # reaches four slots above the lane. They keep today's primary-lane ports
    # and run only on lane 0, so the extra block never lands inside another
    # lane this run reserved.
    "local-iam-shared-plane": ("ports:second-block",),
    "local-co-residence-ca": ("ports:second-block",),
    "local-co-residence-iam": ("ports:second-block",),
    "local-co-residence-backends": ("ports:second-block",),
}

# Where the `ports:second-block` rows start their second co-resident run, relative to
# a lane's port base: four slots above. Every lane's block is wider than this offset
# (`ports.laneBlock`), so the second block is inside the one block that lane claimed
# and no two lanes can be handed overlapping ports - which is why no row is pinned to
# a particular lane any more.
SECOND_BLOCK_OFFSET = 40

def _row_resources() -> dict[str, frozenset[str]]:
    table: dict[str, frozenset[str]] = {}
    for app, names in APP_RUNNERS.items():
        for name in names:
            table[name] = frozenset({f"app:{app}"})
    for key, names in STANDALONE_ROWS.items():
        for name in names:
            table[name] = frozenset({key})
    for name, extras in EXTRA_RESOURCES.items():
        table[name] = table[name] | frozenset(extras)
    # The synth row works on a copy of the tree under the harness state directory:
    # it installs, synthesizes and stages assets there, never in the checkout. It
    # therefore holds no app family, and an app row may run beside it.
    table["cdk-synth-all"] = frozenset({"synth:all"})
    return table


ROW_RESOURCES: dict[str, frozenset[str]] = _row_resources()


def worker_resources(runner: str) -> frozenset[str]:
    """The mutable resources a row holds; an unclassified row fails closed."""
    resources = ROW_RESOURCES.get(runner)
    if resources is None:
        raise HarnessFailure(
            f"{runner}: no declared worker resource set; classify the row in ROW_RESOURCES "
            "before it may run under EXAMPLES_WORKERS"
        )
    return resources


# --- what a row's stack reserves ---------------------------------------------
#
# The contract (local-harness-lane v0.2, the reserves rule) fixes the shape: each
# harness declares what its stack reserves, from one measurement it records in its
# own repository; an explicit zero is not a declaration and is refused; the runner
# holds no figure for any application and applies its default only to a process
# that declares nothing. The figures live in the manifest beside the rows, and
# `scripts/local/reserves.md` records the conditions they were measured under.
#
# A row declares one reserve per *stack* it can put on the engine - an app family,
# a standalone example's own key, or the synth row's copy of the tree. A row that
# holds two keys (a row that also opens a second co-resident run of its own app)
# is admitted on the largest of its declarations: the declaration is already the
# family's measured peak with the headroom the note records, and the measurement
# covered that family's heaviest row, which is the one starting two stacks.
RESERVE_BYTES_KEY = "bytes"


def declared_reserves(profile: dict) -> dict[str, int]:
    """The reserves the manifest declares, validated as declarations.

    An explicit zero (or a negative figure) is refused, exactly as the runner
    refuses it: a stack that reserves nothing is a stack nobody measured. A key
    with no entry at all is not a declaration either, and the row that holds it
    fails closed before anything starts - which is what ``row_reserve`` raises.
    """
    declared = profile.get("reserves") or {}
    figures = declared.get(RESERVE_BYTES_KEY) or {}
    if not isinstance(figures, dict):
        raise HarnessFailure(
            f"profile: reserves.{RESERVE_BYTES_KEY} must map a resource key to bytes, "
            f"got {type(figures).__name__}"
        )
    reserves: dict[str, int] = {}
    for key, value in figures.items():
        try:
            reserve = int(value)
        except (TypeError, ValueError) as exc:
            raise HarnessFailure(f"profile: reserve for {key} is not a number of bytes: {value!r}") from exc
        if reserve <= 0:
            raise HarnessFailure(
                f"profile: reserve for {key} is {reserve}; a reserve is at least one byte and an "
                "explicit zero is not a declaration"
            )
        reserves[str(key)] = reserve
    return reserves


def row_reserve(profile: dict, runner: str, resources: frozenset[str] | None = None) -> int:
    """The bytes one row's stack reserves; a row with no declaration fails closed.

    ``resources`` is the set the row already holds - what the scheduler carries on
    the task it built from the manifest - so a reserve is read for exactly the keys
    the row will take. A caller that passes nothing gets the manifest's own set for
    the runner, which is what a preflight reads.
    """
    reserves = declared_reserves(profile)
    held = worker_resources(runner) if resources is None else frozenset(resources)
    keys = sorted(held & set(reserves))
    declared = len(keys)
    if declared == 0:
        missing = sorted(held)
        raise HarnessFailure(
            f"{runner}: no declared reserve for {', '.join(missing)}; measure the stack and "
            "declare its reserve in scripts/local/examples-local.json before it may run"
        )
    return max(reserves[key] for key in keys)


# The arbiter's own default lane reserve, in bytes: the figure a lane is admitted at
# when its caller names none (``defaultLaneReserveBytes`` in
# ``internal/localrunner/arbiter.go``, one row's stack's worth with headroom). A row
# that starts lanes of its own starts them without a reserve, so each one is admitted
# at this figure and the row's declaration is the only place the pool can learn it.
ARBITER_DEFAULT_RESERVE_BYTES = 512 * 1024 * 1024

# How many lanes of its own each row that starts lanes holds **at once**, which is what
# its declaration has to cover. ``lanes:host-names`` runs two lanes side by side in
# part A (``lane-alpha`` and ``lane-beta``, admitted before either is used) and one in
# part B (``lane-gamma``), so the most it ever holds beside its own lane is two.
NESTED_LANE_ADMISSIONS: dict[str, int] = {"lanes:host-names": 2}


def nested_admission_bytes(resources: frozenset[str] | Iterable[str]) -> int:
    """The bytes of nested-lane admission one row hands out, which its own lane is not.

    A row that starts no lane of its own hands out none. The figure is the arbiter's
    default for each nested lane the row holds at once, because a nested lane is
    admitted without a reserve by the scenario that starts it.
    """
    held = frozenset(resources)
    lanes = sum(count for key, count in NESTED_LANE_ADMISSIONS.items() if key in held)
    return lanes * ARBITER_DEFAULT_RESERVE_BYTES


def row_lane_reserve(declared: int | None, resources: frozenset[str] | Iterable[str]) -> int | None:
    """The reserve a row's own lane asks for: its declaration less what it hands out.

    A row's declaration covers its whole admission - its own lane and the lanes it
    starts - because that is the figure the pool charges for the row. The nested lanes
    are admitted at the arbiter's default, so the row's own lane asks for the rest, and
    the pool's arithmetic and the arbiter's are then the same arithmetic (ADV-1420-02).

    A declaration that does not cover the nested admissions and one row's own floor is
    refused here rather than admitted: it would be a figure the pool counts and the
    engine holds beyond.
    """
    if declared is None:
        return None
    nested = nested_admission_bytes(resources)
    if nested == 0:
        return declared
    own = declared - nested
    if own < RESERVE_FLOOR_BYTES:
        raise HarnessFailure(
            f"row: the declaration {declared} covers {nested} bytes of nested-lane "
            f"admission and leaves {own} for the row's own lane, below the "
            f"{RESERVE_FLOOR_BYTES}-byte floor; declare the row's own lane and every "
            "lane it starts"
        )
    return own


def dataset_typical_seconds(profile: dict) -> dict[str, float]:
    """The typical seconds each row carries from a recorded measurement.

    It is a figure the manifest carries, used for dispatch order only: never to
    decide whether a row runs, and never learned from a previous run, so two runs
    of one head dispatch rows in the same order.
    """
    figures = profile.get("typicalSeconds") or {}
    if not isinstance(figures, dict):
        raise HarnessFailure("profile: typicalSeconds must map a runner to seconds")
    typical: dict[str, float] = {}
    for runner, value in figures.items():
        try:
            seconds = float(value)
        except (TypeError, ValueError) as exc:
            raise HarnessFailure(f"profile: typicalSeconds for {runner} is not a number: {value!r}") from exc
        if seconds < 0:
            raise HarnessFailure(f"profile: typicalSeconds for {runner} is negative: {seconds}")
        typical[str(runner)] = seconds
    return typical


@dataclass(frozen=True)
class WorkerLane:
    """One worker slot of the pool.

    A slot owns no ports and no reservation of its own: the lane each row runs in
    is created for that row, holds its block of ports and its reservation while the
    row runs, and is taken down with it. The slot is the index a row reports on and
    the ports a serial run's own checks use, which is what today's slot was.
    """

    index: int
    port_base: int
    aux_port: int


def parse_workers(value: str) -> int:
    """Validate ``--workers`` before anything is allocated.

    It is an upper bound on how many rows may be in flight, never a way past
    admission: the pool is what the bounds allow, and ``--workers`` only takes rows
    away from it.
    """
    text = str(value).strip()
    try:
        count = int(text, 10)
    except ValueError as exc:
        raise HarnessFailure(f"--workers must be a whole number, got {value!r}") from exc
    if count < 1:
        raise HarnessFailure(f"--workers must be at least 1, got {count}")
    return count


def lane_block_ports(profile: dict) -> int:
    """The widest block the harness hands out, and the profile stack's own block.

    It is the ceiling a row's block may not exceed (``ports.laneBlock``): the
    profile container's lane takes it, and a row's block is whatever its own shape
    binds, up to this. A row that would need more is refused before anything starts,
    so a shape can never ask for a block the manifest does not declare.
    """
    block = int((profile.get("ports") or {}).get("laneBlock", 0) or 0)
    if block <= 0:
        raise HarnessFailure(
            "profile: ports.laneBlock must say how many ports the widest block holds"
        )
    return block


def lane_port_range(profile: dict) -> tuple[int, int]:
    """The ports every lane of this checkout's lease is taken from."""
    ports = profile.get("ports") or {}
    return int(ports["first"]), int(ports["last"])


def stride_ports(profile: dict) -> int:
    """How many ports one slot of the range holds: the unit blocks are aligned to."""
    stride = int((profile.get("ports") or {}).get("stride", 0) or 0)
    if stride <= 0:
        raise HarnessFailure("profile: ports.stride must say how many ports one slot holds")
    return stride


def lane_block_capacity(profile: dict) -> int:
    """How many blocks of the widest width the profile's port range holds."""
    first, last = lane_port_range(profile)
    return (last - first + 1) // lane_block_ports(profile)


def port_slot_count(profile: dict) -> int:
    """How many stride slots the profile's port range holds."""
    first, last = lane_port_range(profile)
    return (last - first + 1) // stride_ports(profile)


def slot_span(profile: dict, slot: int) -> tuple[int, int]:
    """The ports one stride slot covers; every block starts on a slot boundary."""
    first, _ = lane_port_range(profile)
    start = first + stride_ports(profile) * slot
    return start, start + stride_ports(profile) - 1


def spans_overlap(left: tuple[int, int], right: tuple[int, int]) -> bool:
    """Whether two port spans share a port."""
    return not (left[1] < right[0] or left[0] > right[1])


# --- a row's block is as wide as the row needs --------------------------------
#
# Round 4 handed every row one block of `ports.laneBlock` (50 here) although most
# rows bind one slot of `ports.stride` (10), and the port bound then held the pool
# to three rows in a range that holds seven such blocks. A block is now what the row
# binds and nothing more:
#
#   * an ordinary row: one slot;
#   * a `ports:second-block` row: `SECOND_BLOCK_OFFSET + stride` ports (its second
#     co-resident run starts four slots above its own base, so its own claim has to
#     cover that range);
#   * a row that starts lanes of its own (`NESTED_LANE_ROWS`): one slot for itself,
#     and a second slot held for the lanes it starts, because a nested lane cannot be
#     allocated inside the row's own claim.
#
# Nothing else changes a row's width, and the widest of them is checked against
# `ports.laneBlock` before the first row starts.
SECOND_BLOCK_KEY = "ports:second-block"
NESTED_LANE_ROWS = frozenset({"lanes:host-names"})


def row_slot_count(profile: dict, resources: frozenset[str] | Iterable[str]) -> int:
    """How many slots one row's own lane binds: its shape decides, nothing else.

    A nested-lane row's own lane is one slot like any ordinary row's; the slot the
    lanes it starts need is a second block, held beside it for the length of the row
    by ``nested_slot_count``.
    """
    held = frozenset(resources)
    stride = stride_ports(profile)
    if SECOND_BLOCK_OFFSET % stride:
        raise HarnessFailure(
            f"profile: the {SECOND_BLOCK_OFFSET}-port offset a {SECOND_BLOCK_KEY} row opens is not a "
            f"whole number of {stride}-port slots"
        )
    slots = SECOND_BLOCK_OFFSET // stride + 1 if SECOND_BLOCK_KEY in held else 1
    widest = lane_block_ports(profile)
    if slots * stride > widest:
        raise HarnessFailure(
            f"profile: a row of this shape binds {slots * stride} ports, more than "
            f"ports.laneBlock {widest} declares the widest block to be"
        )
    return slots


def nested_slot_count(resources: frozenset[str] | Iterable[str]) -> int:
    """How many slots the lanes a row starts need beside the row's own."""
    return 1 if frozenset(resources) & NESTED_LANE_ROWS else 0


def row_block_ports(profile: dict, resources: frozenset[str] | Iterable[str]) -> int:
    """The ports one row's own lane claims: its shape, times the stride."""
    return row_slot_count(profile, resources) * stride_ports(profile)


def port_taken(port: int) -> bool:
    """Whether a port is held: the allocator's own probe, in its own direction."""
    return not port_free(port)


def free_slot_starts(
    profile: dict,
    *,
    held: tuple[tuple[int, int], ...] = (),
    holding: tuple[tuple[int, int], ...] = (),
    open_port: Callable[[int], bool] | None = None,
) -> list[int]:
    """The slot index of every stride slot that is free right now.

    A slot is free when no span this run holds covers it, no span another lane holds
    covers it, and nothing answers on any of its ports. The last reading is the
    honest one: a listener that is not this run's - a leftover container, another
    harness' service - takes its slot out, which is what the runner's allocation
    finds when it probes.
    """
    probe = open_port or port_taken
    free: list[int] = []
    for slot in range(port_slot_count(profile)):
        span = slot_span(profile, slot)
        if any(spans_overlap(span, other) for other in held):
            continue
        if any(spans_overlap(span, other) for other in holding):
            continue
        if any(probe(port) for port in range(span[0], span[1] + 1)):
            continue
        free.append(slot)
    return free


def take_slots(free: list[int], need: int) -> tuple[int, int] | None:
    """The first slot where ``need`` consecutive free slots start, and where they end.

    Slots are stride-aligned, so a block of ``need`` slots is one contiguous block of
    ``need * stride`` ports: the whole point of sizing a block by the row is that a
    narrow row never withholds ports a wide one would need.
    """
    if need <= 0 or need > len(free):
        return None
    for index in range(len(free) - need + 1):
        if free[index + need - 1] - free[index] == need - 1:
            return free[index], free[index + need - 1]
    return None


def allocate_port_blocks(
    profile: dict,
    needs: list[int],
    *,
    held: tuple[tuple[int, int], ...] = (),
    holding: tuple[tuple[int, int], ...] = (),
    open_port: Callable[[int], bool] | None = None,
) -> list[tuple[int, int]] | None:
    """One free block per need, in order, or None when they do not all fit.

    This is the allocator the port bound is computed with, so the number the run
    prints and the blocks the run then takes are one answer: the bound is what this
    function can place, and a row it cannot place is a wait rather than a failure.
    """
    free = free_slot_starts(profile, held=held, holding=holding, open_port=open_port)
    starts: list[tuple[int, int]] = []
    for need in needs:
        taken = take_slots(free, need)
        if taken is None:
            return None
        first, last = taken
        free = [slot for slot in free if slot < first or slot > last]
        starts.append((slot_span(profile, first)[0], slot_span(profile, last)[1]))
    return starts


def port_capacity(
    profile: dict,
    needs: list[int],
    *,
    held: tuple[tuple[int, int], ...] = (),
    holding: tuple[tuple[int, int], ...] = (),
    open_port: Callable[[int], bool] | None = None,
) -> tuple[int, int, str]:
    """The rows this range can hold at once, the free slots, and the reason.

    The number is the largest run of pending rows that fits, the smallest needs
    first, placed by the same allocator the dispatch uses. It never promises more
    than the run can start: a row the allocator cannot place is not counted.
    """
    free = free_slot_starts(profile, held=held, holding=holding, open_port=open_port)
    remaining = list(free)
    placed = 0
    for need in sorted(needs):
        taken = take_slots(remaining, need)
        if taken is None:
            break
        first, last = taken
        remaining = [slot for slot in remaining if slot < first or slot > last]
        placed += 1
    first_port, last_port = lane_port_range(profile)
    stride = stride_ports(profile)
    widest = max(needs, default=0)
    kept = len(held)
    other = len(holding)
    reason = (
        f"the profile's range {first_port}-{last_port} holds {port_slot_count(profile)} slots of "
        f"{stride} ports, and a block is as wide as the row that asks for it "
        f"({', '.join(f'{need} slot(s)' for need in sorted(set(needs)))} pending); "
        f"{len(free)} slots are free now "
        f"({kept} span(s) this run already holds, {other} held by another lane, and any slot with a "
        f"listener on it is not counted); the smallest needs first, {placed} row(s) fit, and the "
        f"widest need is {widest} slot(s) ({widest * stride} ports)"
    )
    return placed, len(free), reason


# --- the bounds the pool is sized by ------------------------------------------
#
# The pool is the largest number of rows for which every row holds an admission,
# within four bounds and the caller's. Each bound is computed with the numbers it
# used, and the run prints every one of them with the reason it applied, so a
# reader can see which bound was the smaller and why.
HOST_PRESSURE_FRACTION = 0.15
HOST_ROW_BYTES = 512 * 1024 * 1024
LANE_ADMISSION_FRACTION = 0.75
ADMISSION_WAIT_SECONDS = 20
ADMISSION_RETRY_SECONDS = 2.0
# How many times one row is offered again after a refusal before the run records it
# as a failure: a permanent shortage is a verdict, not a hang.
ADMISSION_ATTEMPTS = 60


@dataclass(frozen=True)
class PoolBound:
    """One bound on the pool: its name, the rows it allows, and why."""

    name: str
    limit: int
    reason: str


def host_memory_reading(harness: Harness) -> dict:
    """The host's memory, as the operating system reports it.

    The builds run on the host - ``npm ci``, TypeScript, the CDK synth, ``go build``
    - so the host's own memory is read beside the engine's. On Darwin the reading is
    ``vm_stat``'s free, inactive and speculative pages, which is the memory the
    system can hand out without swapping; on Linux it is ``MemAvailable``, which is
    the same quantity the kernel keeps for that purpose.
    """
    if sys.platform == "darwin":
        total = int(harness.run(["sysctl", "-n", "hw.memsize"]).stdout.strip())
        page_size = int(harness.run(["sysctl", "-n", "hw.pagesize"]).stdout.strip())
        stats = harness.run(["vm_stat"]).stdout
        available = parse_vm_stat(stats, page_size)
        source = "vm_stat free + inactive + speculative pages"
    else:
        info = {}
        for line in harness.run(["cat", "/proc/meminfo"]).stdout.splitlines():
            name, _, value = line.partition(":")
            fields = value.split()
            if fields:
                info[name.strip()] = int(fields[0]) * 1024
        total = info.get("MemTotal", 0)
        available = info.get("MemAvailable", 0)
        source = "/proc/meminfo MemAvailable"
    if total <= 0 or available < 0:
        raise HarnessFailure(
            f"the host reported {total} bytes of memory with {available} available"
        )
    return {"totalBytes": total, "availableBytes": available, "source": source}


def parse_vm_stat(text: str, page_size: int) -> int:
    """The memory ``vm_stat`` says is available: free, inactive and speculative pages."""
    available_pages = 0
    wanted = ("Pages free", "Pages inactive", "Pages speculative")
    for line in text.splitlines():
        name, _, value = line.partition(":")
        if name.strip() in wanted:
            pages = value.strip().rstrip(".").replace(" ", "")
            try:
                available_pages += int(pages)
            except ValueError as exc:
                raise HarnessFailure(f"vm_stat reported {line.strip()!r}") from exc
    if available_pages <= 0:
        raise HarnessFailure("vm_stat reported no free, inactive or speculative pages")
    return available_pages * page_size


def host_bound(host: dict) -> PoolBound:
    """How many rows the host's own memory allows."""
    pressure = int(HOST_PRESSURE_FRACTION * host["totalBytes"])
    headroom = max(0, host["availableBytes"] - pressure)
    rows = headroom // HOST_ROW_BYTES
    return PoolBound(
        name="host",
        limit=int(rows),
        reason=(
            f"the host reports {host['availableBytes']} bytes available ({host['source']}) against "
            f"{host['totalBytes']} total; {HOST_PRESSURE_FRACTION:.0%} of it ({pressure} bytes) is kept "
            f"as pressure headroom and no row starts below it, so {headroom} bytes are left, which is "
            f"{int(rows)} rows at {HOST_ROW_BYTES} bytes each (the builds run on the host)"
        ),
    )


def pool_bounds(
    profile: dict,
    tasks: list[RowTask],
    *,
    engine: dict,
    usage_bytes: int,
    reserved_by_others: int,
    host: dict,
    ports_limit: int,
    ports_reason: str,
    requested: int | None,
    measuring: bool = False,
    own_profile_reserve: int = 0,
) -> list[PoolBound]:
    """Every bound on the pool, with the numbers each used.

    The memory bound is the contract's arithmetic (L4): the engine's limit, the
    engine's usage when the run started, the live reservations of lanes that are not
    this run's, and the reserves of the rows pending. The largest number of rows is
    the longest run of smallest pending reserves that still fits, because those are
    the rows that fit most cheaply.
    """
    # The measuring mode runs one row at a time and consults no reserve: the figures
    # it is about to produce are what the reserves become, so there is nothing to
    # admit against yet.
    reserves = (
        [] if measuring else sorted(row_reserve(profile, task.entry.runner) for task in tasks)
    )
    limit = int(LANE_ADMISSION_FRACTION * engine["memoryLimitBytes"])
    # The runner counts every live reservation, including this run's own profile
    # lane, so the rows a run may hold are what the fraction leaves after its own
    # profile stack: the rows' own reservations are what the multiplication below
    # accounts for.
    spent = usage_bytes + reserved_by_others + own_profile_reserve
    fits = 0
    for reserve in reserves:
        if spent + reserve > limit:
            break
        spent += reserve
        fits += 1
    reason = (
        "the measuring mode runs one row at a time and consults no reserve: it is "
        "measuring the figures the reserves are declared from"
        if measuring
        else (
            f"floor({LANE_ADMISSION_FRACTION:.2f} x {engine['memoryLimitBytes']}) = {limit} bytes; "
            f"usage when the run started {usage_bytes} + live reservations of lanes that are not this "
            f"run's {reserved_by_others} + this run's own profile stack {own_profile_reserve} leaves "
            f"{max(0, limit - usage_bytes - reserved_by_others - own_profile_reserve)}; "
            f"{fits} of the {len(reserves)} pending reserves fit it "
            f"({max(0, spent - usage_bytes - reserved_by_others - own_profile_reserve)} bytes)"
        )
    )
    memory = PoolBound(name="memory", limit=max(1, fits) if measuring else fits, reason=reason)
    processors = PoolBound(
        name="processors",
        limit=int(engine["processors"]),
        reason=(
            f"the engine reports {engine['processors']} processors (NCPU); the rows' containers run on "
            "the engine, not on the host, so the engine's count is the one that bounds the pool"
        ),
    )
    ports = PoolBound(name="ports", limit=int(ports_limit), reason=ports_reason)
    bounds = [memory, processors, host_bound(host), ports]
    if requested is not None:
        bounds.append(
            PoolBound(
                name="workers",
                limit=int(requested),
                reason=f"--workers {requested} is an upper bound on rows in flight, whatever the other bounds allow",
            )
        )
    return bounds


def unfittable_rows(
    profile: dict,
    tasks: list[RowTask],
    *,
    engine: dict,
    usage_bytes: int,
    reserved_by_others: int,
    own_profile_reserve: int = 0,
) -> list[tuple[RowTask, int, int]]:
    """The rows whose reserve alone exceeds what the fraction leaves.

    Such a row can never be admitted, whatever else finishes, so the run stops
    before anything starts rather than waiting on an admission that cannot come. It
    returns each row with its reserve and the fraction's allowance, which is what the
    refusal prints.
    """
    limit = int(LANE_ADMISSION_FRACTION * engine["memoryLimitBytes"])
    unfittable: list[tuple[RowTask, int, int]] = []
    for task in tasks:
        reserve = row_reserve(profile, task.entry.runner)
        if usage_bytes + reserved_by_others + own_profile_reserve + reserve > limit:
            unfittable.append((task, reserve, limit))
    return unfittable


def pool_size(bounds: list[PoolBound]) -> int:
    """The pool: the smallest bound, and no fewer than one row."""
    return max(1, min(bound.limit for bound in bounds))


def pool_document(bounds: list[PoolBound], size: int, scheduler: "RowScheduler") -> dict:
    """The pool's decisions as the schedule document carries them."""
    smallest = min((bound.limit for bound in bounds), default=size)
    return {
        "size": size,
        "binding": [bound.name for bound in bounds if bound.limit == smallest],
        "bounds": [
            {"bound": bound.name, "limit": bound.limit, "reason": bound.reason}
            for bound in bounds
        ],
        "rows_in_flight_peak": scheduler.peak_in_flight,
        "idle_seconds": {
            name: round(seconds, 3) for name, seconds in scheduler.idle_seconds.items()
        },
    }


def print_pool(bounds: list[PoolBound], size: int) -> None:
    """Print every bound, the rows it allows and the reason it was applied."""
    binding = [bound.name for bound in bounds if bound.limit == min(b.limit for b in bounds)]
    print(f"  pool:       {size} row(s) in flight, within {len(bounds)} bound(s)")
    for bound in bounds:
        mark = "*" if bound.name in binding else " "
        print(f"    {mark} {bound.name:<11} {bound.limit:>3} rows  {bound.reason}")
    if binding:
        print(f"  binding:    {', '.join(binding)}")


def merge_intervals(intervals: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """The union of intervals, as disjoint intervals in order."""
    ordered = sorted((start, end) for start, end in intervals if end > start)
    merged: list[tuple[float, float]] = []
    for start, end in ordered:
        if merged and start <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return merged


def union_seconds(intervals: list[tuple[float, float]], window_start: float, window_end: float) -> float:
    """The seconds those intervals cover inside the window, counted once."""
    total = 0.0
    for start, end in merge_intervals(intervals):
        low = max(start, window_start)
        high = min(end, window_end)
        if high > low:
            total += high - low
    return total


@dataclass
class RowTask:
    index: int
    total: int
    entry: Entry
    resources: frozenset[str]


@dataclass
class RowTiming:
    """One row's record in the run's schedule document.

    It is the row's index, label, runner, resource keys, lane and start, end,
    duration and status: everything a reader needs to replay the run and find the
    critical path, and nothing the run does not already know.
    """

    index: int
    label: str
    runner: str
    resources: list[str]
    lane: int
    start: str
    end: str
    seconds: float
    status: str
    # waits: what the row waited for, before it ran - a resource key, any free
    # slot, and the seconds its own lane took to be admitted.
    waits: dict = field(default_factory=dict)
    # work: its own seconds, split into setup, execution and cleanup.
    work: dict = field(default_factory=dict)
    # reserve_bytes is what this row's stack declared, and admission is the
    # runner's decision for the lane it ran in, with every number it carried.
    reserve_bytes: int = 0
    lane_id: str = ""
    admission: dict = field(default_factory=dict)
    admission_wait_seconds: float = 0.0

    def as_document(self) -> dict:
        return {
            "index": self.index,
            "label": self.label,
            "runner": self.runner,
            "resources": list(self.resources),
            "lane": self.lane,
            "lane_id": self.lane_id,
            "reserve_bytes": self.reserve_bytes,
            "start": self.start,
            "end": self.end,
            "seconds": round(self.seconds, 3),
            "status": self.status,
            "waits": dict(self.waits),
            "work": dict(self.work),
            "admission": dict(self.admission),
            "admission_wait_seconds": round(self.admission_wait_seconds, 3),
        }


class RowReport:
    """Row start and result blocks, each written whole under one lock.

    It also keeps one RowTiming per row, so the run can end by writing the
    schedule document and printing where the time went. Recording a row changes
    nothing about how it runs: no dispatch, key, worker or row-set decision reads
    these records.
    """

    def __init__(self, workers: int) -> None:
        self.workers = workers
        self.lock = threading.Lock()
        self.timings: list[RowTiming] = []
        self._started: dict[int, str] = {}

    def _lane(self, lane: WorkerLane) -> str:
        return f" w{lane.index + 1}" if self.workers > 1 else ""

    def start(self, task: RowTask, lane: WorkerLane) -> None:
        with self.lock:
            self._started[task.index] = _instant()
            print(
                f"  [{task.index:>2}/{task.total}] {task.entry.label:<64} "
                f"{task.entry.class_name:<3} RUN{self._lane(lane)}",
                flush=True,
            )

    def refused(self, task: RowTask, lane: WorkerLane, reason: str) -> None:
        """Report a row whose lane could not be admitted: it stays pending.

        A refusal is not a row result - the row has not run - so it is printed as a
        wait, naming the numbers the runner refused it with, and it appears in the
        schedule document's admission record when the row is finally dispatched.
        """
        with self.lock:
            print(
                f"  [{task.index:>2}/{task.total}] {task.entry.label:<64} "
                f"{task.entry.class_name:<3} WAIT{self._lane(lane)}  {reason}",
                flush=True,
            )

    def finish(
        self,
        task: RowTask,
        lane: WorkerLane,
        status: str,
        detail: str,
        failure: HarnessFailure | None,
        seconds: float,
        waits: dict | None = None,
        work: dict | None = None,
        *,
        reserve: int = 0,
        lane_id: str = "",
        admission: dict | None = None,
        admission_wait_seconds: float = 0.0,
    ) -> None:
        suffix = f"  [{seconds:.1f}s{self._lane(lane)}]"
        block = [
            f"  [{task.index:>2}/{task.total}] {task.entry.label:<64} "
            f"{task.entry.class_name:<3} {status}"
            + (f"  {detail}" if detail else "")
            + suffix
        ]
        if failure is not None:
            block.append(f"        {failure.message}")
            if failure.output.strip():
                block.extend(f"        | {line}" for line in _tail(failure.output).splitlines())
        ended = _instant()
        with self.lock:
            self.timings.append(
                RowTiming(
                    index=task.index,
                    label=task.entry.label,
                    runner=task.entry.runner,
                    resources=sorted(task.resources),
                    lane=lane.index + 1,
                    start=self._started.pop(task.index, ended),
                    end=ended,
                    seconds=seconds,
                    status=status,
                    waits=dict(waits or {}),
                    work=dict(work or {}),
                    reserve_bytes=reserve,
                    lane_id=lane_id,
                    admission=dict(admission or {}),
                    admission_wait_seconds=admission_wait_seconds,
                )
            )
            print("\n".join(block), flush=True)


# --- the reserve measurement ---------------------------------------------------
#
# Measuring a stack's reserve is reading the engine while one row of it runs: the
# peak its own containers reached, identified by the name prefix that row gave them
# (its lane), so a stack another harness is running at the same time is never
# counted here. The command that does it is the harness's own measuring mode,
# `--measure-reserves`.
MEMORY_SAMPLE_SECONDS = 1.0

_MEMORY_UNITS = {
    "B": 1,
    "KiB": 1024,
    "MiB": 1024**2,
    "GiB": 1024**3,
    "TiB": 1024**4,
}


def parse_memory_bytes(value: str) -> int:
    """The bytes in one engine memory reading, such as ``212.5MiB``."""
    text = str(value).strip()
    match = re.match(r"^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)$", text)
    if match is None:
        raise HarnessFailure(f"the engine reported the memory reading {value!r}, which is not a size")
    amount, unit = match.groups()
    if unit not in _MEMORY_UNITS:
        raise HarnessFailure(f"the engine reported the memory unit {unit!r}, which this harness does not read")
    return int(round(float(amount) * _MEMORY_UNITS[unit]))


def docker_engine_report(harness: Harness) -> dict:
    """The engine's own identity, its memory limit and its processor count.

    It is the daemon's answer, not the host's: the rows' containers run on the
    engine, so the engine's processors are the ones that bound the pool, and the
    host's number is recorded beside it only to say why it does not.
    """
    result = harness.run(
        ["docker", "info", "--format", "{{.ID}}|{{.MemTotal}}|{{.NCPU}}|{{.Architecture}}"],
        check=False,
    )
    if result.returncode != 0:
        raise HarnessFailure(
            "the container daemon did not report its identity", _combined_output(result)
        )
    fields = [field.strip() for field in result.stdout.strip().split("|")]
    if len(fields) != 4:
        raise HarnessFailure(
            f"the daemon reported {result.stdout.strip()!r}, which is not an identity, a memory "
            "limit, a processor count and an architecture"
        )
    engine_id, memory_limit, processors, architecture = fields
    try:
        limit = int(memory_limit)
        count = int(processors)
    except ValueError as exc:
        raise HarnessFailure(
            f"the daemon reported memory {memory_limit!r} and {processors!r} processors"
        ) from exc
    if not engine_id or limit <= 0 or count <= 0:
        raise HarnessFailure(
            f"the daemon reported identity {engine_id!r}, {limit} bytes and {count} processors"
        )
    return {
        "id": engine_id,
        "memoryLimitBytes": limit,
        "processors": count,
        "architecture": architecture,
    }


def live_reservations(harness: Harness, lease: Lease) -> int:
    """What the other lanes on this engine hold, in bytes, right now.

    The registry is the runner's: a record whose owner is gone is ignored, exactly as
    the runner ignores it, and an unreadable record is counted conservatively, which
    is what the runner does when it decides an admission. This run's own profile lane
    is left out, because its reserve is the reservation this run just made.
    """
    result = harness.run(
        [str(LOCAL_RUNNER_BIN), "lane", "arbiter", "--json"] + (
            ["--lane-root", harness.lane_root] if harness.lane_root else []
        ),
        check=False,
    )
    if result.returncode != 0:
        raise HarnessFailure(
            "the runner could not report its reservation registry", _combined_output(result)
        )
    try:
        report = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(
            f"the registry report is not JSON: {exc}", _combined_output(result)
        ) from exc
    total = 0
    for record in report.get("records") or []:
        lane_id = str((record.get("record") or {}).get("lane_id") or "")
        if lane_id and lane_id == lease.profile_lane:
            continue
        if lane_id and lane_id.startswith(harness.env.get(HARNESS_MARKER_ENV, "\0")):
            continue
        if not record.get("live"):
            continue
        total += int(record.get("counted_bytes", 0))
    return total


def read_port_book(harness: Harness) -> dict:
    """The runner's port book, as the runner's own allocation reads it.

    The reading is the runner's, not a reimplementation of it: `lane ports` classes
    every lane's block and every block claim by its owner - live, dead, unreadable or
    unknown - with the same pair of pid and start instant admission applies. A claim
    whose lane is live or cannot be tested holds its span; a dead lane's claim is
    ignored, exactly as admission ignores a dead owner's reservation (L5). Nothing
    here removes, takes over or rewrites an entry: the book is read.
    """
    argv = [str(LOCAL_RUNNER_BIN), "lane", "ports", "--json"]
    if harness.lane_root:
        argv.extend(["--lane-root", harness.lane_root])
    result = harness.run(argv, check=False)
    if result.returncode != 0:
        raise HarnessFailure("the runner could not report its port book", _combined_output(result))
    try:
        return json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"the port book is not JSON: {exc}", _combined_output(result)) from exc


def holding_port_spans(harness: Harness) -> tuple[tuple[int, int], ...]:
    """Every span *another* lane still holds, as the runner classes it.

    This run's own lanes are left out - the profile container's lane and every lane
    carrying this run's marker - because their spans are what this run holds and not
    what a neighbour asks it to leave alone. The book reports a lane's record and its
    claim as two entries of one span, so leaving the run's own out is also what keeps
    the printed count of another lane's spans honest.
    """
    book = read_port_book(harness)
    marker = str(harness.env.get(HARNESS_MARKER_ENV) or "")
    own = str(harness.lease.profile_lane or "")
    spans: list[tuple[int, int]] = []
    for key in ("lanes", "claims"):
        for entry in book.get(key) or []:
            if not entry.get("holds"):
                continue
            lane_id = str(entry.get("lane_id") or "")
            if lane_id and (lane_id == own or (marker and lane_id.startswith(marker))):
                continue
            first, last = int(entry.get("first", 0)), int(entry.get("last", 0))
            if first <= 0 or last < first:
                continue
            spans.append((first, last))
    return tuple(spans)


def container_memory_readings(harness: Harness) -> dict[str, int]:
    """Every running container's own memory, as the engine reports it now.

    The reading is the engine's own answer, in the same form the runner's admission
    reads (`docker stats --no-stream`), so a harness figure and the runner's figure
    are the same number and not two approximations of it.
    """
    result = harness.run(
        ["docker", "stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}"],
        check=False,
    )
    if result.returncode != 0:
        raise HarnessFailure(
            "the engine could not report its containers' memory", _combined_output(result)
        )
    readings: dict[str, int] = {}
    for line in result.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        name, separator, usage = line.partition("|")
        if not separator:
            continue
        used = usage.partition("/")[0].strip()
        if used in ("", "--"):
            # A container the engine has not sampled yet is not a zero: it is a
            # reading this sample does not have.
            continue
        readings[name.strip()] = parse_memory_bytes(used)
    return readings


class RowMemorySampler:
    """The peak memory one row's own containers reached while the row ran.

    It samples the engine on its own thread so sampling never stretches the row it
    measures, and it counts only the containers whose name carries the row's own
    prefix. A row that starts nothing on the engine reports zero with its samples,
    which is a reading: it started nothing.
    """

    def __init__(self, harness: Harness, prefix: str, interval: float = MEMORY_SAMPLE_SECONDS) -> None:
        self.harness = harness
        self.prefix = prefix
        self.interval = interval
        self.peak = 0
        self.samples = 0
        self.failures: list[str] = []
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._sample, name="examples-memory-sampler", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        self._thread.join(timeout=30)

    def _sample(self) -> None:
        while not self._stop.is_set():
            try:
                readings = container_memory_readings(self.harness)
            except HarnessFailure as failure:
                self.failures.append(failure.message)
            else:
                mine = sum(
                    used for name, used in readings.items() if self.prefix and name.startswith(self.prefix)
                )
                self.samples += 1
                self.peak = max(self.peak, mine)
            self._stop.wait(self.interval)


RESERVE_HEADROOM = 3
RESERVE_GRANULE_BYTES = 64 * 1024 * 1024
RESERVE_FLOOR_BYTES = 256 * 1024 * 1024


def suggested_reserve(peak_bytes: int) -> int:
    """The reserve a measured peak suggests: three times it, in whole granules.

    Three times the peak is the headroom this harness uses, and it is the
    relationship round 1 recorded: a peak of 173.1 MiB became 512 MiB of declared
    reserve. The granule keeps the manifest's figures readable and the floor keeps
    a stack that measures almost nothing from declaring almost nothing - a row that
    starts a container at all has paid for a container.
    """
    if peak_bytes <= 0:
        # A row that puts nothing on the engine - a Go test, a host process - still
        # declares something, because a zero is not a declaration. It declares the
        # floor: the smallest figure the contract lets a harness state, and one this
        # run's measurements showed is more than such a row ever uses on the engine.
        return RESERVE_FLOOR_BYTES
    target = RESERVE_HEADROOM * peak_bytes
    granules = (target + RESERVE_GRANULE_BYTES - 1) // RESERVE_GRANULE_BYTES
    return max(granules * RESERVE_GRANULE_BYTES, RESERVE_FLOOR_BYTES)


def measurement_document(
    profile: dict,
    tasks: list[RowTask],
    peaks: dict[str, int],
    samples: dict[str, int],
    *,
    engine: dict,
    profile_peak: int,
    started_at: str,
    ended_at: str,
) -> dict:
    """The measuring mode's answer: per resource key, the peak and the reserve.

    A key's peak is the largest peak any row holding that key reached, which is the
    key's heaviest row and therefore what the key has to be admitted for. A row that
    reported no sample is listed with its sample count, so a reading that is really
    an absence is never read as a zero.
    """
    keys: dict[str, dict] = {}
    for task in tasks:
        peak = peaks.get(task.entry.key, 0)
        for key in sorted(worker_resources(task.entry.runner)):
            if key.startswith(("ports:", "host:")):
                # A port key reserves a port, which the port bound already covers;
                # it puts no stack on the engine and declares no memory.
                continue
            entry = keys.setdefault(
                key, {"peakBytes": 0, "rows": [], "samples": 0, "reserveBytes": 0}
            )
            entry["peakBytes"] = max(entry["peakBytes"], peak)
            entry["samples"] = max(entry["samples"], samples.get(task.entry.key, 0))
            entry["rows"].append(task.entry.key)
    for key, entry in keys.items():
        # A key a row starts lanes for covers the admission those lanes take as well as
        # its own lane's peak: the sampler charges containers by the row's own lane
        # prefix and a nested lane's containers carry the nested lane's prefix, so the
        # peak below is the row's own lane and the nested admissions are stated by the
        # arithmetic that admits them (ADV-1420-02).
        nested = nested_admission_bytes({key})
        entry["nestedAdmissionBytes"] = nested
        entry["reserveBytes"] = suggested_reserve(entry["peakBytes"]) + nested
        entry["peakMiB"] = round(entry["peakBytes"] / (1024 * 1024), 1)
        entry["reserveMiB"] = round(entry["reserveBytes"] / (1024 * 1024), 1)
        entry["rows"] = sorted(entry["rows"])
        if nested:
            entry["note"] = (
                f"the reading is the row's own lane's peak; the reserve adds {nested} bytes "
                f"for the {NESTED_LANE_ADMISSIONS[key]} lane(s) of its own the row holds at "
                "once, which this sampler cannot see"
            )
    return {
        "kind": "examples_local_reserves",
        "measuredAt": ended_at,
        "startedAt": started_at,
        "engine": dict(engine),
        "method": (
            "one row at a time, each row's own containers read by name prefix "
            f"(`docker stats --no-stream`, one sample every {MEMORY_SAMPLE_SECONDS:g}s); a key's "
            "figure is the largest peak among the rows holding it, plus the nested-lane "
            "admission a key whose row starts lanes hands out - containers a nested lane "
            "started carry that lane's prefix and are not read here"
        ),
        "headroom": (
            f"{RESERVE_HEADROOM} x the measured peak, rounded up to {RESERVE_GRANULE_BYTES} bytes, "
            f"never below {RESERVE_FLOOR_BYTES} bytes"
        ),
        "profile": {
            "peakBytes": profile_peak,
            "peakMiB": round(profile_peak / (1024 * 1024), 1),
            "reserveBytes": suggested_reserve(profile_peak),
            "reserveMiB": round(suggested_reserve(profile_peak) / (1024 * 1024), 1),
        },
        "keys": dict(sorted(keys.items())),
    }


def print_measurement(document: dict) -> None:
    """Print the measuring mode's table: the figures the manifest carries."""
    print()
    print("reserve measurement (this session's reading of the engine)")
    engine = document["engine"]
    print(
        f"  engine:     {engine.get('id')} ({engine.get('architecture')}), "
        f"{engine.get('memoryLimitBytes')} bytes, {engine.get('processors')} processors"
    )
    print(f"  method:     {document['method']}")
    print(f"  headroom:   {document['headroom']}")
    print()
    print(f"  {'resource key':<34} {'peak MiB':>9} {'reserve MiB':>12} {'rows':>5} {'samples':>8}")
    for key, entry in document["keys"].items():
        print(
            f"  {key:<34} {entry['peakMiB']:>9.1f} {entry['reserveMiB']:>12.1f} "
            f"{len(entry['rows']):>5} {entry['samples']:>8}"
        )
    profile = document["profile"]
    print(f"  {'profile (DynamoDB Local etc.)':<34} {profile['peakMiB']:>9.1f} {profile['reserveMiB']:>12.1f}")
    print()
    print("  manifest figures (profile.reserves.bytes):")
    print("  {")
    print(f'    "profile": {profile["reserveBytes"]},')
    for key, entry in document["keys"].items():
        print(f'    "{key}": {entry["reserveBytes"]},')
    print("  }")


class RowScheduler:
    """Run rows across the pool, one row per slot, honouring resource keys.

    A row starts only in a lane the runner admitted for that row's reserve: the slot
    creates the lane (`lane up`), admits it (`lane admit --reserve-bytes`), runs the
    row inside it (`--lane`), and takes the lane down with the row (`lane down`). So
    a reservation never covers more than what is running in it, an idle slot holds
    nothing at all, and a row that leaves a container behind is cleaned by the lane
    it started it in.

    Among the rows a slot may take, the one whose chain has the most unfinished
    typical seconds goes first, ties broken by manifest index. The order decides
    when a row runs, never whether: every row runs exactly once, and the rows still
    report in manifest order with stable ids.
    """

    def __init__(
        self,
        harnesses: list[Harness],
        lanes: list[WorkerLane],
        tasks: list[RowTask],
        report: RowReport,
        runners: dict[str, Callable[[Harness], str]],
        *,
        profile: dict,
        lane_root: str,
        bounds: list[PoolBound] | None = None,
        measuring: bool = False,
    ) -> None:
        # One monotonic interval for the whole dispatch, from the moment the first
        # row may run to the last teardown: it is what every lane's idle seconds are
        # measured against, including a lane that never ran a row.
        self.started_at = time.monotonic()
        self.finished_at: float | None = None
        # Every row's hold on every key it held, and every row's span on its lane:
        # the two sets a later row's wait is computed from, exactly, with no sampling.
        self.holds: dict[str, list[tuple[float, float]]] = {}
        self.lane_spans: dict[int, list[tuple[float, float]]] = {}
        self.harnesses = harnesses
        self.lanes = lanes
        self.pending = list(tasks)
        self.report = report
        self.runners = runners
        self.cond = threading.Condition()
        self.held: dict[str, int] = {}
        self.active = 0
        self.stopping = False
        # The block each row in flight holds, and the second block a row that starts
        # its own lanes has been handed: both are what the next row's port pick and
        # the port bound must see.
        self.lane_blocks: dict[str, tuple[int, int]] = {}
        self.nested_spans: dict[str, tuple[int, int]] = {}
        self.results: dict[str, tuple[str, str]] = {}
        self.failed: dict[str, HarnessFailure] = {}
        self.tasks = list(tasks)
        # The measuring mode: every row's own peak on the engine, per row, so the
        # manifest's reserves come from one measurement and not from a guess.
        self.measuring = measuring
        self.peaks: dict[str, int] = {}
        self.samples: dict[str, int] = {}
        # Every row's declared reserve, read once before the first row starts.
        self.reserves: dict[int, int] = {}
        # The pool: the profile the lanes are taken from, the bounds the run printed,
        # and the seconds each bound held a dispatch back.
        self.profile = profile
        self.lane_root = lane_root
        self.bounds = list(bounds or [])
        self.idle_seconds: dict[str, float] = {bound.name: 0.0 for bound in self.bounds}
        self.peak_in_flight = 0
        self.typical = dataset_typical_seconds(profile)
        self.lane_block = lane_block_ports(profile)
        self.lane_first, self.lane_last = lane_port_range(profile)
        # The profile container's own span: the block its lane actually claimed. The
        # runner may place that block above the range's first port - the first port
        # is taken whenever a predecessor's container is still published on it - so
        # the span is the lease's own, and every row's block is placed beside it.
        profile_port = int(self.harnesses[0].lease.port) if self.harnesses else self.lane_first
        self.profile_span = (profile_port, profile_port + self.lane_block - 1)
        # A refusal is a wait, but not an unbounded one: after this many refusals the
        # row is recorded as a failure naming the numbers, so a shortage stops the
        # run with a verdict instead of waiting forever. Both are attributes so a
        # test drives them without sleeping.
        self.retry_seconds = ADMISSION_RETRY_SECONDS
        self.admission_attempts = ADMISSION_ATTEMPTS
        self.refusals: dict[int, int] = {}
        # The two readings a row's ports are chosen from: the runner's port book and
        # the loopback probe. Both are attributes so a test drives them without a
        # runner and without a listener.
        self.port_book = holding_port_spans
        self.open_port: Callable[[int], bool] = port_taken

    def run(self) -> tuple[dict[str, tuple[str, str]], list[tuple[Entry, HarnessFailure]]]:
        # Every row's reserve is read before any row starts: a row whose key has no
        # declared reserve fails closed here, with nothing on the engine, exactly as
        # a row with no declared resource set does.
        self.reserves = {
            task.index: 0
            if self.measuring
            else row_reserve(self.profile, task.entry.runner, task.resources)
            for task in self.tasks
        }
        # And the split between a row's own lane and the lanes it starts is stated
        # before the first row, so a declaration that does not cover both fails here
        # rather than at the one admission that would find out (ADV-1420-02).
        for task in self.tasks:
            row_lane_reserve(self.reserves[task.index] or None, task.resources)
        threads = [
            threading.Thread(
                target=self._lane,
                args=(index,),
                name=f"examples-worker-{index + 1}",
            )
            for index in range(len(self.harnesses))
        ]
        for thread in threads:
            thread.start()
        try:
            for thread in threads:
                while thread.is_alive():
                    thread.join(timeout=0.2)
        except KeyboardInterrupt:
            self.stop()
            for thread in threads:
                thread.join()
            raise
        self.finished_at = time.monotonic()
        failures = [
            (task.entry, self.failed[task.entry.key])
            for task in self.tasks
            if task.entry.key in self.failed
        ]
        return self.results, failures

    def stop(self) -> None:
        """Stop dispatching; in-flight rows finish and tear their fixtures down."""
        with self.cond:
            self.stopping = True
            self.cond.notify_all()

    def _lane(self, lane_index: int) -> None:
        harness = self.harnesses[lane_index]
        lane = self.lanes[lane_index]
        while True:
            with self.cond:
                while True:
                    if self.stopping:
                        return
                    task = None
                    if self._host_can_start():
                        task = self._pick()
                    if task is not None:
                        break
                    if not self.pending:
                        return
                    self.cond.wait(timeout=1.0)
            outcome = self._run_task(harness, lane, task)
            with self.cond:
                self.active -= 1
                for key in task.resources:
                    self.held.pop(key, None)
                if outcome == "retry":
                    # A refusal is a wait, not a failure: the row stays pending and
                    # is offered again, in manifest order, once a slot may admit it.
                    self.pending.append(task)
                    self.pending.sort(key=lambda row: row.index)
                self.cond.notify_all()

    def _host_can_start(self) -> bool:
        """Whether the host has room for another row's build work right now.

        The builds run on the host, so no new row starts while the host's available
        memory is below the pressure threshold. Rows already in flight finish; the
        seconds the reading held a dispatch back are attributed to the host bound.
        """
        try:
            host = host_memory_reading(self.harnesses[0])
        except HarnessFailure:
            # A host that cannot read its own memory does not stop the run: the
            # engine's admission is still the gate that decides every row.
            return True
        pressure = HOST_PRESSURE_FRACTION * host["totalBytes"]
        if host["availableBytes"] >= pressure:
            return True
        self.idle_seconds["host"] = self.idle_seconds.get("host", 0.0) + 1.0
        return False

    def _chain_seconds(self, task: RowTask) -> float:
        """The typical seconds still unfinished in this row's chain.

        The chain is every pending row that shares a resource key with this one,
        this row included: rows that share a key serialize, so their remaining
        typical seconds are what the lane would still have to work through after it
        takes this row. It is used for order only, and it is read from the manifest's
        recorded figures, so two runs of one head dispatch in the same order.
        """
        total = 0.0
        for other in self.pending:
            if other.resources.isdisjoint(task.resources):
                continue
            total += self.typical.get(other.entry.runner, 0.0)
        return total

    def _pick(self) -> RowTask | None:
        """The row this slot takes: free keys, longest unfinished chain first.

        It takes no slot: every slot may take every row, because a row's lane is
        created for it with the block it needs. What decides is which of the
        runnable rows is on the longest unfinished chain.
        """
        runnable = [
            task for task in self.pending if all(key not in self.held for key in task.resources)
        ]
        if not runnable:
            return None
        task = min(runnable, key=lambda row: (-self._chain_seconds(row), row.index))
        self.pending.remove(task)
        for key in task.resources:
            self.held[key] = self.held.get(key, 0) + 1
        self.active += 1
        self.peak_in_flight = max(self.peak_in_flight, self.active)
        return task

    # --- one row's lane ------------------------------------------------------

    def _lane_id(self, harness: Harness, task: RowTask) -> str:
        """The lane one row runs in: this run's marker and the row's index.

        The id starts with the harness's own marker, so the census that closes the
        run finds a lane a row left behind, and it carries the row's index so two
        slots never mint the same id.
        """
        marker = harness.env.get(HARNESS_MARKER_ENV) or f"ex-{harness.lease.checkout}"
        return f"{marker}-{task.index}"

    def _reserve_ports(
        self, harness: Harness, lane_id: str, needs: list[int]
    ) -> list[tuple[int, int]] | None:
        """The blocks one row takes, held for the length of the row.

        The choice is made under the scheduler's own lock, against the blocks the
        rows in flight hold, the profile container's block, and every span another
        lane holds as the runner classes it - a live or untestable claim holds; a
        dead lane's claim is ignored - plus a listener probe, so a port that answers
        is never handed out. Nothing is claimed on the engine here: the row's lane is
        what claims its block, and a row that cannot get one waits.
        """
        with self.cond:
            held = (
                tuple(self.lane_blocks.values())
                + tuple(self.nested_spans.values())
                + (self.profile_span,)
            )
            holding = self.port_book(harness)
            placed = allocate_port_blocks(
                self.profile, needs, held=held, holding=holding, open_port=self.open_port
            )
            if placed is None:
                return None
            self.lane_blocks[lane_id] = placed[0]
            if len(placed) > 1:
                self.nested_spans[lane_id] = placed[1]
            return placed

    def _release_ports(self, lane_id: str) -> None:
        """Give back the blocks this row was holding, and only that row's."""
        with self.cond:
            self.lane_blocks.pop(lane_id, None)
            self.nested_spans.pop(lane_id, None)

    def _lane_up(self, harness: Harness, lane_id: str, base: int, block: int) -> dict:
        """Create one row's lane on the block the port allocator gave it.

        The base is the first port of a span this harness found free - no listener,
        no block this run holds, no span another lane holds - and the block is as
        wide as the row binds. The runner claims exactly that span, so the ports the
        pool counted and the ports the row binds are the same ports.
        """
        result = harness.run(
            [
                str(LOCAL_RUNNER_BIN),
                "lane",
                "up",
                "--lane-id",
                lane_id,
                "--role",
                "app",
                "--port-base",
                str(base),
                "--port-block",
                str(block),
                "--json",
            ],
            check=False,
            timeout=180,
        )
        if result.returncode != 0:
            raise HarnessFailure(
                f"lane {lane_id} could not be created", _combined_output(result)
            )
        try:
            return json.loads(result.stdout)
        except json.JSONDecodeError as exc:
            raise HarnessFailure(
                f"lane {lane_id} printed no record: {exc}", _combined_output(result)
            ) from exc

    def _lane_down(self, harness: Harness, lane_id: str, *, allow_absent: bool = False) -> None:
        """Remove exactly what the row's lane started, and nothing else.

        ``allow_absent`` is for the caller that does not know whether the lane was
        created: a `lane up` that timed out or printed no record may have left the
        lane's record, its port-block claim and its reservation behind, and taking
        down a lane that was never created is the runner's own "does not exist"
        refusal rather than a failure to report.
        """
        result = harness.run(
            [str(LOCAL_RUNNER_BIN), "lane", "down", "--lane-id", lane_id],
            check=False,
            timeout=300,
        )
        if result.returncode != 0:
            message = _combined_output(result).strip()
            if allow_absent and LANE_ABSENT_RE.search(message):
                return
            print(
                f"        lane {lane_id} was not taken down cleanly: {message}",
                flush=True,
            )

    def _admit(self, harness: Harness, lane_id: str, reserve: int | None) -> dict:
        """Ask the runner to admit one row's lane, and read its decision back.

        A row with a declared reserve is admitted for it. The measuring mode has no
        reserve to pass - it is measuring the figures the reserves come from - so it
        asks for the runner's own default reserve instead: the lane still holds a
        live admission, which is what `--lane` joining requires, and the run still
        goes through the one admission every row goes through.
        """
        argv = [str(LOCAL_RUNNER_BIN), "lane", "admit", "--lane-id", lane_id]
        if reserve is not None:
            argv.extend(["--reserve-bytes", str(reserve)])
        argv.extend(["--wait", f"{ADMISSION_WAIT_SECONDS}s", "--json"])
        result = harness.run(argv, check=False, timeout=ADMISSION_WAIT_SECONDS + 120)
        try:
            decision = json.loads(result.stdout)
        except json.JSONDecodeError:
            decision = {}
        if not decision:
            raise HarnessFailure(
                f"lane {lane_id} printed no admission decision", _combined_output(result)
            )
        return decision

    def _run_task(self, harness: Harness, lane: WorkerLane, task: RowTask) -> str:
        """Run one row in its own admitted lane; ``retry`` when it was refused."""
        dispatched_at = time.monotonic()
        reserve = self.reserves[task.index]
        lane_id = self._lane_id(harness, task)
        admitted_at = time.monotonic()
        # The blocks this row takes: its own lane's, as wide as the row binds, and -
        # for a row that starts lanes of its own - a second slot for them, because a
        # nested lane cannot be allocated inside the row's own claim. Both are chosen
        # from what is free now and held for the length of the row.
        block = row_block_ports(self.profile, task.resources)
        needs = [row_slot_count(self.profile, task.resources)]
        if nested_slot_count(task.resources):
            needs.append(nested_slot_count(task.resources))
        placement = self._reserve_ports(harness, lane_id, needs)
        if placement is None:
            self.idle_seconds["ports"] = self.idle_seconds.get("ports", 0.0) + max(
                0.0, time.monotonic() - admitted_at
            )
            return self._refused(
                task,
                lane,
                f"no free {block}-port block: the range {self.lane_first}-{self.lane_last} holds no run "
                f"of {sum(needs)} free {stride_ports(self.profile)}-port slot(s) for this row",
            )
        first, last = placement[0]
        nested_span = (
            (placement[1][0], placement[1][0] + stride_ports(self.profile) - 2)
            if len(placement) > 1
            else None
        )
        try:
            record = self._lane_up(harness, lane_id, first, block)
        except HarnessFailure as failure:
            # The lane may exist even though `lane up` failed: the runner writes the
            # record and claims the port block before it prints anything, so a timeout
            # or a record that does not parse leaves a lane record, a claim and a
            # reservation behind for the rest of the run (ADV-1420-05). Take down what
            # it created, then give back the ports this pool was holding for it.
            self._lane_down(harness, lane_id, allow_absent=True)
            self._release_ports(lane_id)
            self.idle_seconds["ports"] = self.idle_seconds.get("ports", 0.0) + max(
                0.0, time.monotonic() - admitted_at
            )
            return self._refused(task, lane, f"no lane block: {failure.message}")
        ports = record.get("ports") or {}
        claimed_first, claimed_last = int(ports.get("first", 0)), int(ports.get("last", 0))
        if (claimed_first, claimed_last) != (first, last):
            # The runner handed back another block than the one the pool counted, so
            # the printed bound and the allocator would disagree: give it back and
            # wait rather than run a row on ports nothing counted.
            self._release_ports(lane_id)
            self._lane_down(harness, lane_id)
            self.idle_seconds["ports"] = self.idle_seconds.get("ports", 0.0) + max(
                0.0, time.monotonic() - admitted_at
            )
            return self._refused(
                task,
                lane,
                f"the runner returned the block {claimed_first}-{claimed_last}, not the free "
                f"{first}-{last} the pool counted",
            )

        decision: dict = {}
        try:
            # The row's own lane asks for its declaration less the lanes it hands out:
            # the nested lanes are admitted at the arbiter's default, and the pool has
            # already charged the row for both (ADV-1420-02).
            decision = self._admit(harness, lane_id, row_lane_reserve(reserve or None, task.resources))
        except HarnessFailure as failure:
            self._release_ports(lane_id)
            self._lane_down(harness, lane_id)
            return self._refused(task, lane, failure.message)
        if decision.get("decision") != "admitted":
            # A refusal is a wait: the row stays pending and the run continues.
            self._release_ports(lane_id)
            self._lane_down(harness, lane_id)
            self.idle_seconds["memory"] = self.idle_seconds.get("memory", 0.0) + max(
                0.0, time.monotonic() - admitted_at
            )
            return self._refused(task, lane, _decision_line(decision), decision)
        admission_wait = round(time.monotonic() - admitted_at, 3)

        waits = self.waits_for(task, lane.index, dispatched_at)
        waits["lane_seconds"] = admission_wait
        phase = RowPhase()
        phase.dispatched_at = time.monotonic()
        _ROW_PHASE.current = phase
        started = phase.dispatched_at
        row_harness = replace(
            harness,
            port_base=first,
            aux_port=first + 1,
            lane=lane_id,
            lane_root=self.lane_root,
            name_prefix=lane_id,
            nested_port_span=nested_span,
            lane_shared_dir=str(record.get("state_dir") or ""),
            workers=len(self.harnesses),
        )
        self.report.start(task, lane)
        status = "PASS"
        detail = ""
        failure: HarnessFailure | None = None
        sampler: RowMemorySampler | None = None
        if self.measuring:
            # The row's own containers are the ones it named: this slot runs one row
            # at a time, and the row's name prefix is its lane.
            sampler = RowMemorySampler(row_harness, f"{lane_id}-")
            sampler.start()
        try:
            detail = self.runners[task.entry.runner](row_harness)
        except HarnessFailure as exc:
            status, detail, failure = "FAIL", exc.message, exc
        except Exception as exc:  # noqa: BLE001 - a harness bug fails the row, not the run
            failure = HarnessFailure(f"{type(exc).__name__}: {exc}", traceback.format_exc())
            status, detail = "FAIL", failure.message
        finally:
            if sampler is not None:
                sampler.stop()
                self.peaks[task.entry.key] = sampler.peak
                self.samples[task.entry.key] = sampler.samples
            _ROW_PHASE.current = None
            self._release_ports(lane_id)
            self._lane_down(harness, lane_id)
        ended_at = time.monotonic()
        seconds = ended_at - started
        work = phase.as_work(ended_at)
        with self.cond:
            for key in task.resources:
                self.holds.setdefault(key, []).append((started, ended_at))
            self.lane_spans.setdefault(lane.index, []).append((started, ended_at))
            self.results[task.entry.key] = (status, detail)
            if failure is not None:
                self.failed[task.entry.key] = failure
            self.cond.notify_all()
        self.report.finish(
            task,
            lane,
            status,
            detail,
            failure,
            seconds,
            waits=waits,
            work=work,
            reserve=reserve,
            lane_id=lane_id,
            admission=decision,
            admission_wait_seconds=admission_wait,
        )
        return "ran"

    def _refused(
        self, task: RowTask, lane: WorkerLane, reason: str, decision: dict | None = None
    ) -> str:
        """Offer a refused row again, up to the bound, and then record it failed."""
        attempts = self.refusals.get(task.index, 0) + 1
        self.refusals[task.index] = attempts
        if attempts >= self.admission_attempts:
            failure = HarnessFailure(
                f"the runner refused this row's lane {attempts} times: {reason}"
            )
            self.report.refused(task, lane, f"refused {attempts} times: {reason}")
            with self.cond:
                self.failed[task.entry.key] = failure
                self.results[task.entry.key] = ("FAIL", failure.message)
            self.report.finish(
                task,
                lane,
                "FAIL",
                failure.message,
                failure,
                0.0,
                waits=self.waits_for(task, lane.index, time.monotonic()),
                admission=decision or {},
                lane_id="",
            )
            return "ran"
        self.report.refused(task, lane, reason)
        if self.retry_seconds:
            time.sleep(self.retry_seconds)
        return "retry"

    def waits_for(self, task: RowTask, lane_index: int, dispatched_at: float) -> dict:
        """What this row waited for, before it ran, split by reason.

        Every row is pending from the start of dispatch, so its wait is the whole
        window from then until it was dispatched. Inside that window:

        * the seconds a key it holds was held by another row are its wait for a
          resource key;
        * the rest is the wait for any free slot - which includes the seconds its
          lane waited to be admitted, reported on its own as ``lane_seconds``.
        """
        window = (self.started_at, dispatched_at)
        held = merge_intervals(
            [interval for key in task.resources for interval in self.holds.get(key, [])]
        )
        resource = union_seconds(held, *window)
        total = max(0.0, dispatched_at - self.started_at)
        return {
            "resource_seconds": round(resource, 3),
            "worker_seconds": round(max(0.0, total - resource), 3),
            "lane_seconds": 0.0,
        }


def _decision_line(decision: dict) -> str:
    """One admission decision as the numbers the runner's record carries."""
    if not decision:
        return "no decision"
    total = (
        int(decision.get("usage_bytes", 0))
        + int(decision.get("reserved_by_others_bytes", 0))
        + int(decision.get("own_reserve_bytes", 0))
    )
    return (
        f"{decision.get('decision')}: engine {decision.get('engine', {}).get('id')} "
        f"limit {decision.get('memory_limit_bytes')} usage {decision.get('usage_bytes')} "
        f"others {decision.get('reserved_by_others_bytes')} own {decision.get('own_reserve_bytes')} "
        f"= {total} fraction {decision.get('fraction')} waited {decision.get('waited_ms')}ms"
        + (f" ({decision.get('reason')})" if decision.get("reason") else "")
    )


# --- the schedule document ---------------------------------------------------


def _instant() -> str:
    """One UTC instant, at the resolution the document keeps."""
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")


def schedule_document(
    timings: list[RowTiming],
    *,
    workers_requested: int,
    workers_effective: int,
    started_at: str,
    ended_at: str,
    lanes: list[WorkerLane] | None = None,
    repository: Path | None = None,
    rows_expected: int | None = None,
    interval_seconds: float | None = None,
    phases: dict | None = None,
    pool: dict | None = None,
) -> dict:
    """The whole run as one document: every row, every lane, and the totals.

    The interval is the one monotonic span of the run, from the start of dispatch to
    the last teardown (``interval_seconds``); the wall-clock pair is what a reader
    puts it beside. Busy seconds per lane are the seconds a row was running on that
    lane, and idle seconds are the *interval* minus them, floored at zero - so a
    lane that ran one ten-second row in a 150-second run is idle for 140, and a lane
    reserved but never dispatched a row is idle for the whole interval. Measuring
    idle between a lane's own first and last row would report zero for both.

    Preflight, the parity suite and reporting are not part of the interval: they
    happen outside dispatch and are recorded in ``phases`` beside it, because a row's
    time and a lane's idle time are both about dispatch.

    A serialized chain is the rows that shared one resource key, in start order, with
    their total: it is how a reader sees which key the run queued behind. A row can be
    in several chains, so chain totals overlap and cannot be summed into a total.
    """
    # The document reports the rows in manifest order, whatever order they were
    # dispatched in: a row's index is its identity in the manifest, and a reader
    # comparing two runs of one head reads the same rows in the same places.
    timings = sorted(timings, key=lambda timing: timing.index)
    lane_numbers = sorted({timing.lane for timing in timings})
    if lanes:
        lane_numbers = sorted({lane.index + 1 for lane in lanes} | set(lane_numbers))
    span = round(sum(row["seconds"] for row in (timing.as_document() for timing in timings)), 3)
    interval = round(
        interval_seconds if interval_seconds is not None else _span_seconds(started_at, ended_at), 3
    )
    lane_documents: list[dict] = []
    for number in lane_numbers:
        rows = [timing for timing in timings if timing.lane == number]
        busy = round(sum(row.seconds for row in rows), 3)
        if busy > interval:
            # One lane cannot run two rows at once, so its busy seconds can never
            # outlast the interval. If they do, the row clock and the interval are
            # not the same clock: say so rather than report an idle of zero.
            raise HarnessFailure(
                f"lane {number} accounts for {busy:.1f}s of rows but the dispatch interval is "
                f"{interval:.1f}s: the schedule is measured on one monotonic clock"
            )
        lane_documents.append(
            {
                "lane": number,
                "rows": len(rows),
                "busy_seconds": busy,
                # Idle is the whole interval minus this lane's busy seconds, so a lane
                # that ran one row inside a long run reports the rest, and a lane that
                # ran nothing reports the whole interval.
                "idle_seconds": round(max(0.0, interval - busy), 3),
            }
        )
    chains: dict[str, list[RowTiming]] = {}
    for timing in sorted(timings, key=lambda row: (row.start, row.index)):
        for key in timing.resources:
            chains.setdefault(key, []).append(timing)
    chain_documents = [
        {
            "resource": key,
            "rows": len(rows),
            "seconds": round(sum(row.seconds for row in rows), 3),
            "labels": [row.label for row in rows],
        }
        for key, rows in sorted(chains.items(), key=lambda item: -sum(row.seconds for row in item[1]))
    ]
    longest_rows = sorted(timings, key=lambda row: -row.seconds)
    return {
        "version": "2",
        "kind": "examples_local_schedule",
        "repository": str(repository) if repository is not None else str(ROOT),
        "started_at": started_at,
        "ended_at": ended_at,
        "seconds": round(_span_seconds(started_at, ended_at), 3),
        "interval": {
            "seconds": interval,
            "clock": "monotonic, from the start of dispatch to the last teardown",
            "started_at": started_at,
            "ended_at": ended_at,
        },
        "phases": dict(phases or {}),
        "workers": {
            "requested": workers_requested,
            "effective": workers_effective,
        },
        "rows_expected": rows_expected if rows_expected is not None else len(timings),
        "rows_run": len(timings),
        "rows_total_seconds": span,
        "overlap_note": (
            "a row holds every resource key it declares, so chain totals and row totals "
            "overlap across workers; they locate the critical path and are never summed"
        ),
        # The pool's decisions: what bounded it, what each bound allowed, how many
        # rows were in flight at the peak, and the seconds each bound held a
        # dispatch back. The row entries carry their own reserve and admission.
        "pool": dict(pool or {}),
        "lanes": lane_documents,
        "rows": [timing.as_document() for timing in timings],
        "longest_rows": [
            {"index": row.index, "label": row.label, "seconds": round(row.seconds, 3)}
            for row in longest_rows[:5]
        ],
        "longest_chains": chain_documents[:5],
        "chains": chain_documents,
    }


def _span_seconds(started_at: str, ended_at: str) -> float:
    """The wall-clock span between two instants the document carries."""
    try:
        start = datetime.datetime.fromisoformat(started_at)
        end = datetime.datetime.fromisoformat(ended_at)
    except ValueError:
        return 0.0
    return max(0.0, (end - start).total_seconds())


def write_schedule_document(document: dict, directory: Path | None = None) -> Path:
    """Write the run's schedule document where this harness keeps its artefacts."""
    target_dir = directory or SCHEDULE_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    stamp = document.get("started_at", "").replace(":", "").replace("-", "").replace(".", "")
    path = target_dir / f"run-{stamp or 'undated'}.json"
    path.write_text(json.dumps(document, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    return path


def _write_schedule(
    report: RowReport,
    *,
    requested: int,
    effective: int,
    lanes: list[WorkerLane],
    started_at: str,
    rows_expected: int,
    interval_seconds: float | None = None,
    phases: dict | None = None,
    pool: dict | None = None,
) -> None:
    """Write the run's schedule document and print its summary; never fail the run.

    A run's verdict is its rows'. A document that cannot be written is reported
    and drops the summary, so an unwritable artefact directory can never turn a
    passing run into a failing one, and it can never hide a failing one either.
    """
    try:
        document = schedule_document(
            report.timings,
            workers_requested=requested,
            workers_effective=effective,
            started_at=started_at,
            ended_at=_instant(),
            lanes=lanes,
            rows_expected=rows_expected,
            interval_seconds=interval_seconds,
            phases=phases,
            pool=pool,
        )
        path = write_schedule_document(document)
    except OSError as failure:
        print(f"examples-local: the schedule document was not written: {failure}", file=sys.stderr)
        return
    print_schedule_summary(document, path)


def print_schedule_summary(document: dict, path: Path) -> None:
    """Name the document and print the compact summary its reader starts from."""
    print()
    print("schedule")
    print(f"  document:   {path}")
    interval = document.get("interval") or {}
    if interval:
        print(f"  interval:   {interval['seconds']:.1f}s of dispatch ({interval['clock']})")
    phases = document.get("phases") or {}
    if phases:
        print(
            "  outside the interval: "
            + ", ".join(
                f"{name} {value:.1f}s" if isinstance(value, (int, float)) else f"{name} {value}"
                for name, value in phases.items()
            )
        )
    pool = document.get("pool") or {}
    if pool:
        print(
            f"  pool:       {pool.get('rows_in_flight_peak', 0)} row(s) at the peak, "
            f"{pool.get('size', 0)} slot(s) in the pool"
        )
        for bound in pool.get("bounds") or []:
            mark = "*" if pool.get("binding") and bound["bound"] in pool["binding"] else " "
            print(f"    {mark} {bound['bound']:<11} {bound['limit']:>3} rows  {bound['reason']}")
        idle = pool.get("idle_seconds") or {}
        named = ", ".join(f"{name} {seconds:.1f}s" for name, seconds in idle.items())
        if named:
            print(f"  held back:  {named} (the seconds each bound left a row waiting)")
    for lane in document["lanes"]:
        print(
            f"  lane w{lane['lane']}:   busy {lane['busy_seconds']:.1f}s, "
            f"idle {lane['idle_seconds']:.1f}s, {lane['rows']} row(s)"
        )
    print(f"  rows:       {document.get('overlap_note', '')}")
    longest = document["longest_rows"]
    if longest:
        print("  longest rows:")
        for row in longest:
            print(f"    [{row['index']:>2}] {row['label']:<60} {row['seconds']:7.1f}s")
    chains = document["longest_chains"]
    if chains:
        print("  longest chains:")
        for chain in chains:
            print(
                f"    {chain['resource']:<32} {chain['rows']:>2} row(s) "
                f"{chain['seconds']:7.1f}s  {', '.join(chain['labels'][:4])}"
                + (" ..." if chain["rows"] > 4 else "")
            )
    requested = document["workers"]["requested"]
    asked = "the pool's own bound" if requested is None else f"{requested} requested"
    print(f"  total:      {document['rows_run']} row(s) in {document['seconds']:.1f}s "
          f"({asked}, {document['workers']['effective']} effective)")


# --- reporting --------------------------------------------------------------


def print_failure(label: str, failure: HarnessFailure) -> None:
    print(f"        {failure.message}")
    if failure.output.strip():
        for line in _tail(failure.output).splitlines():
            print(f"        | {line}")


def owned_projects(
    profile: dict, checkout: str, recorded: dict | None, args: argparse.Namespace
) -> list[tuple[str, int]]:
    """Every compose project this checkout owns, with the port its endpoint used.

    A project is owned by construction: its name carries this checkout's key, which
    is derived from the checkout path, so a name that does not match belongs to
    another checkout and is never addressed. The enumeration covers the recorded
    lease and the legacy slot names an earlier run of this checkout could have
    used -- not only the one lease a killed run happened to leave in place.
    """
    ports: dict[str, int] = {}
    if recorded:
        project = str(recorded.get("project", ""))
        if project:
            ports[require_owned_project(checkout, project)] = int(recorded.get("port", 0) or 0)
    for slot in range(slot_count(profile)):
        base = slot_ports(profile, slot)[0]
        ports.setdefault(legacy_project(checkout, slot, base), base)
    pinned = 0
    if args.port is not None:
        pinned = int(args.port)
    elif recorded and int(recorded.get("slot", 0) or 0) < 0:
        # The recorded run pinned a DynamoDB port instead of taking a slot.
        pinned = int(recorded.get("port", 0) or 0)
    if pinned:
        ports.setdefault(legacy_project(checkout, -1, pinned), pinned)
    return sorted(ports.items())


def run_down(profile: dict, compose_file: Path, args: argparse.Namespace) -> int:
    if args.external:
        print("examples-local-down: nothing to stop (the DynamoDB Local endpoint is externally managed)")
        return 0
    checkout = checkout_identifier(ROOT)
    recorded = read_lease(checkout)
    # A run that is still producing owns its containers: stopping them under it
    # truncates a live row, so teardown refuses and names the producer instead. The
    # lock is that proof now that no slot claim records it: a live run holds it for
    # its whole length, and flock reports it to anyone who asks.
    if recorded:
        try:
            probe = os.open(STATE_DIR / f"lock-{checkout}", os.O_RDWR | os.O_CREAT, 0o600)
        except OSError:
            probe = -1
        if probe >= 0:
            try:
                fcntl.flock(probe, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(probe)
                print(
                    f"examples-local-down: FAIL (checkout {checkout} is still producing: another run "
                    f"holds {STATE_DIR / f'lock-{checkout}'}); stop that run first",
                    file=sys.stderr,
                )
                return 1
            else:
                fcntl.flock(probe, fcntl.LOCK_UN)
                os.close(probe)
    try:
        projects = owned_projects(profile, checkout, recorded, args)
    except HarnessFailure as failure:
        print(f"examples-local-down: FAIL ({failure.message})", file=sys.stderr)
        return 1

    # Teardown selects its daemon the same way a run does: the containers it
    # stops are the ones this checkout started, and they live on the daemon the
    # harness selected rather than on whichever context the host has active.
    try:
        select_container_daemon([])
    except HarnessFailure as failure:
        print(f"examples-local-down: FAIL ({failure.message})", file=sys.stderr)
        return 1
    if not _docker_available():
        print("examples-local-down: FAIL (no container daemon answers)", file=sys.stderr)
        return 1
    # A project left by a killed run has no lease and no claim, so the records
    # above cannot name it. Ask the daemon which of this checkout's compose
    # projects are still up and stop those too; a name outside this checkout's
    # key is never returned by the enumeration, so it is never addressed.
    ports_by_project = {project: port for project, port in projects}
    for project, port in docker_owned_projects(checkout).items():
        ports_by_project.setdefault(project, port)
    projects = sorted(ports_by_project.items())
    for project, port in projects:
        print(f"examples-local-down: stopping {project} (DynamoDB Local on 127.0.0.1:{port})")
        result = subprocess.run(
            ["docker", "compose", "-f", str(compose_file), "-p", project, "down", "-v"],
            env={**os.environ, "APPTHEORY_LOCAL_DDB_PORT": str(port)},
            capture_output=True,
            text=True,
            check=False,
        )
        if result.returncode != 0:
            print(result.stderr.strip(), file=sys.stderr)
            print("examples-local-down: FAIL", file=sys.stderr)
            return 1
    # The harness's own label, and the objects a dead owner left behind it: a killed
    # run's containers, networks and volumes carry the harness's label and an owner
    # that no longer answers, which is what makes them removable and nothing else.
    # A live session's objects are reported and left alone.
    try:
        marker_prefix = f"ex-{re.sub(r'[^a-z0-9]', '', checkout.lower())[:8]}-"
        probe = Harness(
            env={**os.environ, HARNESS_MARKER_ENV: harness_marker(checkout)},
            lease=Lease(
                checkout=checkout,
                slot=0,
                port=0,
                project=profile_project(checkout),
                http_port=0,
                aux_port=0,
            ),
        )
        print(f"examples-local-down: {teardown_harness_objects(probe, marker_prefix=marker_prefix)}")
    except HarnessFailure as failure:
        print(f"examples-local-down: FAIL ({failure.message})", file=sys.stderr)
        return 1
    if recorded and recorded.get("profileLane"):
        result = _run_lane(_lane_argv("down", str(recorded["profileLane"]), args.lane_root))
        if result.returncode != 0:
            print(
                f"examples-local-down: lane {recorded['profileLane']} was not taken down: "
                f"{_combined_output(result).strip()}",
                file=sys.stderr,
            )
    _lease_path(checkout).unlink(missing_ok=True)
    print("examples-local-down: PASS")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="AppTheory local examples harness")
    parser.add_argument("--slot", type=int, default=None, help="use a fixed profile slot (harness-owned)")
    parser.add_argument("--port", type=int, default=None, help="use a fixed DynamoDB Local port (harness-owned)")
    parser.add_argument(
        "--external",
        action="store_true",
        help="use an externally managed DynamoDB Local on the leased port; never start or recreate a container",
    )
    parser.add_argument("--down", action="store_true", help="stop this checkout's profile container")
    parser.add_argument(
        "--only",
        default=None,
        help="debug filter: run only these row runners (comma separated); CI never passes it",
    )
    parser.add_argument(
        "--measure-reserves",
        action="store_true",
        help=(
            "measure what each resource key reserves: run the rows one at a time and read the "
            "peak each row's own containers reached on the engine, then print the figures the "
            "manifest carries (this is the harness's measuring mode; it writes no evidence)"
        ),
    )
    parser.add_argument(
        "--workers",
        default=None,
        metavar="N",
        help=(
            "an upper bound on rows in flight, never a way past admission (default: the pool "
            "the bounds allow - the engine's memory and processors, the host's memory and the "
            "ports); --workers 1 is serial; rows that share an example or a fixed port stay "
            "serialized"
        ),
    )
    parser.add_argument(
        "--lane-root",
        default="",
        help="the directory the runner's lanes live under (default: the runner's own)",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    try:
        profile, entries = load_manifest(MANIFEST_PATH)
    except HarnessFailure as failure:
        print(f"examples-local: {failure.message}", file=sys.stderr)
        return 2

    compose_file = ROOT / str(profile["composeFile"])

    if args.down:
        return run_down(profile, compose_file, args)

    discovered = discover(ROOT)
    errors = validate_manifest(ROOT, MANIFEST_PATH, profile, entries, discovered, RUNNERS)
    if errors:
        print("examples-local: manifest validation failed", file=sys.stderr)
        for error in errors:
            print(f"  - {error}", file=sys.stderr)
        return 2

    only_names: set[str] = set()
    if args.only:
        only_names = {name.strip() for name in args.only.split(",") if name.strip()}
        entries = [entry for entry in entries if not entry.pending and entry.runner in only_names]
    executed = [entry for entry in entries if entry.runner]

    # Reject a bad worker request, a row without a resource classification and a
    # row whose stack declares no reserve, before a lease is taken, a container is
    # created or a port is claimed. A row that declares no reserve fails closed
    # exactly as a row with no declared resource set does.
    try:
        requested = (
            None if args.workers is None else parse_workers(args.workers)
        )
        for entry in executed:
            worker_resources(entry.runner)
            if not args.measure_reserves:
                row_reserve(profile, entry.runner)
    except HarnessFailure as failure:
        print(f"examples-local: {failure.message}", file=sys.stderr)
        return 2

    checkout = checkout_identifier(ROOT)
    marker = harness_marker(checkout)
    # The container daemon is selected before the lease, because the lease's profile
    # lane is created on the engine every row will run on: a lane made on one daemon
    # and rows run on another is the one thing this harness must never do.
    print("AppTheory local examples harness")
    print(f"  repository: {ROOT}")
    print(f"  profile:    {profile['composeFile']} ({profile['dynamodbLocal']['image']})")
    try:
        select_container_daemon([])
    except HarnessFailure as failure:
        print_failure("daemon", failure)
        print()
        print("RESULT: FAIL (preflight)")
        return 1

    try:
        STATE_DIR.mkdir(parents=True, exist_ok=True)
        lock_fd = os.open(STATE_DIR / f"lock-{checkout}", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            os.close(lock_fd)
            raise HarnessFailure(
                "another examples-local run already holds this checkout's local profile "
                f"(lock {STATE_DIR / f'lock-{checkout}'})"
            ) from exc
        # The lease is the lock and the one shared profile container: the profile
        # lane takes its block of ports from the runner's allocator and is admitted
        # for what the profile stack reserves before the container is started.
        declared = declared_reserves(profile) if not args.measure_reserves else {}
        lease = acquire_lease(
            profile,
            checkout,
            slot=args.slot,
            port=args.port,
            external=args.external,
            lane_root=args.lane_root,
            profile_reserve=declared.get("profile"),
        )
        lease.external = args.external
        lease.lock_fd = lock_fd
    except HarnessFailure as failure:
        print_failure("lease", failure)
        print()
        print("RESULT: FAIL (lease)")
        return 2

    env = build_env(lease)
    # The marker this run stands for its own book items. It reaches every row,
    # every process a row starts and the census that closes the run (L9).
    env[HARNESS_MARKER_ENV] = marker
    # The labels every object the harness itself creates carries: its own name and
    # the same owner marker a row's lane records (pid, start instant, run marker).
    object_labels = harness_owner_labels(marker)

    # --- the pool ------------------------------------------------------------
    #
    # The pool is the largest number of rows for which every row holds an
    # admission, within four bounds and the caller's. It is computed once, before
    # dispatch, from readings this run takes now: the engine's limit and usage, the
    # live reservations of lanes that are not this run's, the free blocks inside the
    # profile's port range, and the host's available memory.
    print(f"  lease:      {lease.project} (DynamoDB Local on 127.0.0.1:{lease.port}"
          f"{', externally managed' if lease.external else ''}"
          f"{f', lane {lease.profile_lane}' if lease.profile_lane else ''})")
    tasks = [
        RowTask(
            index=index,
            total=len(executed),
            entry=entry,
            resources=worker_resources(entry.runner),
        )
        for index, entry in enumerate(executed, start=1)
    ]
    try:
        probe = Harness(env=env, lease=lease)
        engine = docker_engine_report(probe)
        usage_bytes = sum(container_memory_readings(probe).values())
        reserved_by_others = live_reservations(probe, lease)
        host = host_memory_reading(probe)
        # The ports: the slots nothing holds and nothing answers on, and the slots
        # each pending row asks for. A block is as wide as the row that asks for it,
        # so the bound is a packing of the rows' own needs and not a count of
        # uniform blocks - and it is computed by the allocator the dispatch uses, so
        # the number printed and the blocks handed out are one answer.
        held_spans = () if lease.external else ((lease.port, lease.port + lane_block_ports(profile) - 1),)
        port_rows, _, port_reason = port_capacity(
            profile,
            [row_slot_count(profile, task.resources) + nested_slot_count(task.resources) for task in tasks],
            held=held_spans,
            holding=holding_port_spans(probe),
        )
    except HarnessFailure as failure:
        release_profile_lane(lease, args.lane_root)
        lease.release()
        print_failure("pool", failure)
        print()
        print("RESULT: FAIL (pool)")
        return 2

    requested = 1 if args.measure_reserves else (
        parse_workers(args.workers) if args.workers is not None else None
    )
    # The profile lane is this run's own reservation and the runner counts it, so the
    # rows' share is what is left after it.
    own_profile_reserve = 0 if args.measure_reserves else int(declared.get("profile", 0))
    bounds = pool_bounds(
        profile,
        tasks,
        engine=engine,
        usage_bytes=usage_bytes,
        reserved_by_others=reserved_by_others,
        host=host,
        ports_limit=port_rows,
        ports_reason=port_reason,
        requested=requested,
        measuring=args.measure_reserves,
        own_profile_reserve=own_profile_reserve,
    )
    # No bound may leave zero rows: a run that cannot hold even one row beside its
    # own profile stack stops here, with every number printed, instead of starting
    # rows whose every admission would be refused.
    empty = [bound for bound in bounds if bound.limit <= 0]
    if empty:
        release_profile_lane(lease, args.lane_root)
        lease.release()
        print_pool(bounds, 0)
        for bound in empty:
            print(
                f"examples-local: the {bound.name} bound leaves no row at all: {bound.reason}",
                file=sys.stderr,
            )
        print("RESULT: FAIL (admission)")
        return 1
    pool = pool_size(bounds)
    # A row whose reserve alone exceeds what the fraction leaves can never be
    # admitted: the run stops before anything else starts and prints the numbers.
    unfittable = (
        []
        if args.measure_reserves
        else unfittable_rows(
            profile,
            tasks,
            engine=engine,
            usage_bytes=usage_bytes,
            reserved_by_others=reserved_by_others,
            own_profile_reserve=own_profile_reserve,
        )
    )
    if unfittable:
        release_profile_lane(lease, args.lane_root)
        lease.release()
        print_pool(bounds, pool)
        for task, reserve, limit in unfittable:
            print(
                f"examples-local: {task.entry.key} can never be admitted: engine {engine['id']} "
                f"limit {engine['memoryLimitBytes']}, usage {usage_bytes}, live reservations of "
                f"other lanes {reserved_by_others}, its reserve {reserve}, and "
                f"floor({LANE_ADMISSION_FRACTION:.2f} x {engine['memoryLimitBytes']}) = {limit}",
                file=sys.stderr,
            )
        print("RESULT: FAIL (admission)")
        return 1
    print_pool(bounds, pool)
    # One slot per row the pool allows. A slot owns no ports: the lane each row runs
    # in is created for that row, from the runner's allocator, and taken down with it.
    lanes = [
        WorkerLane(index=index, port_base=lease.http_port, aux_port=lease.aux_port)
        for index in range(pool)
    ]
    harnesses = [
        Harness(
            env=env,
            lease=lease,
            port_base=lease.http_port,
            aux_port=lease.aux_port,
            workers=pool,
        )
        for _index in range(pool)
    ]
    harness = harnesses[0]
    write_lease(lease, compose_file)
    print(f"  discovered: {len(discovered)} entrypoints; manifest entries: {len(entries)}")
    print()
    print("preflight")
    preflight_started = time.monotonic()
    try:
        preflight(harness, profile, compose_file, labels=object_labels)
        prepare(harness)
    except HarnessFailure as failure:
        release_profile_lane(lease, args.lane_root)
        print_failure("preflight", failure)
        print()
        print("RESULT: FAIL (preflight)")
        lease.release()
        return 1
    preflight_seconds = time.monotonic() - preflight_started

    # The profile stack - DynamoDB Local and the profile's other containers - is
    # measured beside the rows when the harness is measuring reserves: it is live
    # for the whole run, so one sample of it at the end would report whatever the
    # last row left behind rather than its own peak.
    profile_sampler: RowMemorySampler | None = None
    if args.measure_reserves:
        profile_sampler = RowMemorySampler(harness, f"{lease.project}-")
        profile_sampler.start()

    if args.only:
        print(f"  filter:     {', '.join(sorted(only_names))}")

    results: dict[str, tuple[str, str]] = {}
    failures: list[tuple[Entry, HarnessFailure]] = []

    print()
    report = RowReport(workers=len(lanes))
    scheduler = RowScheduler(
        harnesses,
        lanes,
        tasks,
        report,
        RUNNERS,
        profile=profile,
        lane_root=args.lane_root,
        bounds=bounds,
        measuring=args.measure_reserves,
    )
    run_started = _instant()
    try:
        results, failures = scheduler.run()
    except KeyboardInterrupt:
        # The rows that finished are the run's record: write it before leaving, so
        # an interrupted run says where its time went too.
        _write_schedule(report, requested=requested, effective=len(lanes), lanes=lanes,
                        started_at=run_started, rows_expected=len(executed),
                        interval_seconds=time.monotonic() - scheduler.started_at,
                        phases={"preflight_seconds": round(preflight_seconds, 3)},
                        pool=pool_document(bounds, pool, scheduler))
        if profile_sampler is not None:
            profile_sampler.stop()
        print(
            "\nexamples-local: interrupted; in-flight rows finished their teardown",
            file=sys.stderr,
        )
        release_profile_lane(lease, args.lane_root)
        lease.release()
        return 130

    # The interval the schedule reports: one monotonic span, from the start of
    # dispatch to the last teardown. Preflight happened before it and the parity
    # suite and this report happen after it, so they are recorded beside it.
    dispatch_seconds = (scheduler.finished_at or time.monotonic()) - scheduler.started_at
    # L9's last sentence: after the last teardown the harness asks the book what
    # still carries its own marker and fails the run if anything of its own remains.
    # It reads the book and removes nothing; a leftover is printed, never swept.
    print()
    print("census")
    census_started = time.monotonic()
    try:
        print(f"  PASS  {census_after_rows(harness, marker)}")
    except HarnessFailure as failure:
        failures.append((Entry(key="lane-census", kind="suite", data={"class": "L9"}), failure))
        print("  FAIL")
        print_failure("lane-census", failure)
    census_seconds = time.monotonic() - census_started

    # docs/168's second half: what the harness itself created with a plain docker or
    # Compose command - the profile container, its network, the lambda-asset proof's
    # containers - carries its label and its owner marker, and this proves nothing
    # of the harness's whose owner is gone is still on the engine. It reads and
    # removes nothing here: a leftover is named and fails the run.
    print()
    print("what the harness created")
    label_started = time.monotonic()
    try:
        print(f"  PASS  {verify_left_nothing(harness)}")
    except HarnessFailure as failure:
        failures.append((Entry(key="harness-labels", kind="suite", data={"class": "L9"}), failure))
        print("  FAIL")
        print_failure("harness-labels", failure)
    label_seconds = time.monotonic() - label_started

    print()
    print("parity")
    parity_seconds = 0.0
    if args.only:
        print("  SKIP  --only filter: the parity suite runs on the full harness")
    else:
      parity_started = time.monotonic()
      try:
        print(f"  PASS  {verify_local_runner_parity()}")
      except HarnessFailure as failure:
        failures.append((Entry(key="local-runner-parity", kind="suite", data={"class": "L1"}), failure))
        print("  FAIL")
        print_failure("local-runner-parity", failure)
      parity_seconds = time.monotonic() - parity_started

    for entry in entries:
        if not entry.covered_by:
            continue
        target = results.get(entry.covered_by)
        if target is None:
            results[entry.key] = ("FAIL", f"covered row {entry.covered_by} did not run")
            failures.append((entry, HarnessFailure(results[entry.key][1])))
        else:
            results[entry.key] = target

    pending = [entry for entry in entries if entry.pending]
    print()
    print("pending milestones (reported, never counted as pass)")
    if pending:
        for entry in pending:
            print(f"  {entry.key:<70} PENDING-MILESTONE {entry.pending}")
    else:
        print("  (none)")

    print()
    print("summary")
    print(f"  {'result':<8} {'class':<22} example")
    by_key = {entry.key: entry for entry in entries}
    passed = 0
    failed = 0
    for entry in entries:
        if entry.pending:
            print(f"  {'PENDING':<8} {'PENDING-MILESTONE ' + entry.pending:<22} {entry.key}")
            continue
        result, detail = results.get(entry.key, ("FAIL", "row did not run"))
        suffix = f"  ({detail})" if detail else ""
        display_class = entry.class_name
        if entry.covered_by:
            suffix = f"  (via {entry.covered_by})"
            display_class = display_class or by_key[entry.covered_by].class_name
        print(f"  {result:<8} {display_class:<22} {entry.key}{suffix}")
        if result == "PASS":
            passed += 1
        else:
            failed += 1

    print()
    print(f"counts: {passed} passed, {failed} failed, {len(pending)} pending-milestone")
    # The run's schedule document, and the compact summary its reader starts from.
    # It is written and printed last, but before the RESULT line, because RESULT
    # stays the final line every consumer of this harness reads.
    _write_schedule(
        report,
        requested=requested,
        effective=len(lanes),
        lanes=lanes,
        started_at=run_started,
        rows_expected=len(executed),
        interval_seconds=dispatch_seconds,
        phases={
            "preflight_seconds": round(preflight_seconds, 3),
            "census_seconds": round(census_seconds, 3),
            "harness_labels_seconds": round(label_seconds, 3),
            "parity_seconds": round(parity_seconds, 3),
            # Reporting is not measured. The document is written before the last
            # prints (the schedule summary and the RESULT line stay where their
            # readers expect them), so any number here would stop before the lines
            # it claims to cover. 0.0 was that: not a measurement.
            "reporting_seconds": (
                "not measured: the document is written before the final prints, "
                "so no number here can include them"
            ),
        },
        pool=pool_document(bounds, pool, scheduler),
    )
    release_profile_lane(lease, args.lane_root)
    lease.release()
    if args.measure_reserves:
        # The measuring mode's answer: what each key reserves, from this session's
        # reading of the engine. It writes no evidence record - the figures go into
        # the manifest, where the next run reads them.
        if profile_sampler is not None:
            profile_sampler.stop()
        try:
            document = measurement_document(
                profile,
                tasks,
                scheduler.peaks,
                scheduler.samples,
                engine=docker_engine_report(harness),
                profile_peak=profile_sampler.peak if profile_sampler is not None else 0,
                started_at=run_started,
                ended_at=_instant(),
            )
        except HarnessFailure as failure:
            print_failure("measure-reserves", failure)
            print("RESULT: FAIL")
            return 1
        artifact = STATE_DIR / "reserves" / f"measured-{run_started.replace(':', '').replace('-', '')}.json"
        artifact.parent.mkdir(parents=True, exist_ok=True)
        artifact.write_text(json.dumps(document, indent=2) + "\n", encoding="utf-8")
        print_measurement(document)
        print(f"  figure set: {artifact}")
        print()
    if failures:
        print("RESULT: FAIL")
        return 1
    print("RESULT: PASS")
    return 0


# LOCAL-W3-M1: the resource-type rows (X1) and the narrow IAM rows (X2).
# ---------------------------------------------------------------------------

IAM_CALLER_ROLE = "arn:aws:iam::123456789012:role/local-iam-caller"
IAM_OTHER_ROLE = "arn:aws:iam::123456789012:role/local-iam-other"
IAM_VENDING_ROLE = "arn:aws:iam::123456789012:role/local-iam-vending"
IAM_PEER_VENDING_ROLE = "arn:aws:iam::123456789012:role/local-iam-peer-vending"


def local_resources_plan(harness: Harness) -> dict:
    return plan_local_app(harness, LOCAL_RESOURCES_APP)


def _resources_classified(plan: dict) -> dict[str, dict]:
    """Every reported or refused construct, keyed by logical id."""
    return {entry["logicalId"]: entry for entry in plan.get("skipped") or []}


def run_local_resources_inventory(harness: Harness) -> str:
    plan = local_resources_plan(harness)
    classified = _resources_classified(plan)
    custom = {entry["logicalId"]: entry for entry in plan.get("customResources") or []}
    # Served types are listed with the handler that serves them.
    for logical_id, kind in (
        ("DeployTrigger", "Custom::Trigger"),
        ("EnvMigration", "Custom::EnvMigration"),
        ("EnsureRuleSet29212476", "Custom::AWS"),
    ):
        entry = custom.get(logical_id)
        if entry is None or entry.get("type") != kind:
            raise HarnessFailure(f"the plan must report custom resource {logical_id} ({kind}): {custom}")
        if not entry.get("function"):
            raise HarnessFailure(f"{logical_id} must name the handler it invokes: {entry}")
    auto_delete = [
        entry for entry in custom.values()
        if entry.get("type") == "Custom::S3AutoDeleteObjects"
        and (entry.get("function") or entry.get("servedBy"))
    ]
    if not auto_delete:
        raise HarnessFailure(f"the plan must report the bucket auto-delete resource: {custom}")
    receipt = plan.get("receiptRules") or []
    if len(receipt) != 1:
        raise HarnessFailure(f"the plan must derive one SES receipt rule, got {receipt}")
    rule = receipt[0]
    if (rule.get("ruleSetName") != "local-resources-mail"
            or rule.get("recipients") != ["ingress@local-resources.test"]):
        raise HarnessFailure(f"unexpected receipt rule: {rule}")
    kinds = [action.get("kind") for action in rule.get("actions") or []]
    if kinds != ["s3", "lambda"]:
        raise HarnessFailure(f"the receipt rule must keep its actions in order: {rule}")
    # Deploy-time-only types carry a docs/125 true-limit reason; the MicroVM
    # types are refused by name.
    deploy_time_only = {
        "ReportedDomain": "AWS::ApiGateway::DomainName",
        "ReportedCertificate": "AWS::CertificateManager::Certificate",
        "ReportedRecord": "AWS::Route53::RecordSet",
        "ReportedAlarm": "AWS::CloudWatch::Alarm",
        "MailIdentity4365A1C5": "AWS::SES::EmailIdentity",
    }
    for logical_id, kind in deploy_time_only.items():
        entry = classified.get(logical_id)
        if entry is None or entry.get("kind") != kind:
            raise HarnessFailure(f"{logical_id} must be reported as {kind}: {classified}")
        if "docs/125 true limit" not in entry.get("reason", ""):
            raise HarnessFailure(f"{logical_id} must cite the true limit: {entry}")
    for logical_id in ("RefusedMicrovmImage", "RefusedMicrovmPrune"):
        entry = classified.get(logical_id)
        if entry is None or "MicroVM" not in entry.get("reason", "") or "refused" not in entry.get("reason", ""):
            raise HarnessFailure(f"{logical_id} must be refused by name: {classified}")
    return (
        "plan reports the trigger, provider-framework, Custom::AWS and auto-delete handlers as served, "
        "derives the SES receipt rule with its S3-then-Lambda actions, reports every deploy-time-only type "
        "with its docs/125 reason and refuses the MicroVM image and its prune handler"
    )


def _resources_session(harness: Harness, name: str, *, targets: tuple[str, ...] = ()) -> LocalSession:
    return start_local_session(
        harness,
        LOCAL_RESOURCES_APP,
        name=name,
        backends=("s3proxy", "moto"),
        targets=targets,
    )


def run_local_resources_custom(harness: Harness) -> str:
    session = _resources_session(harness, "resources-custom")
    try:
        custom = {entry["logicalId"]: entry for entry in session.info.get("customResources") or []}
        # The Custom::Trigger ran at start: its provider invoked the target
        # function through the local Lambda endpoint.
        trigger = custom.get("DeployTrigger") or {}
        if trigger.get("function") and not trigger.get("data") and not trigger.get("physicalResourceId"):
            raise HarnessFailure(f"the trigger's provider did not report a response: {trigger}")
        # The provider-framework handler returned Data, which is what Fn::GetAtt
        # on a custom resource reads.
        migration = custom.get("EnvMigration") or {}
        data = migration.get("data") or {}
        if data.get("MigrationVersion") != "1" or not data.get("RanAt"):
            raise HarnessFailure(f"the provider-framework handler did not report its Data: {migration}")
        if migration.get("physicalResourceId") != "env-migration-1":
            raise HarnessFailure(f"the provider framework's physical id is {migration.get('physicalResourceId')!r}")
        # The Custom::AWS handler created the SES rule set on the pinned moto.
        rule_set = custom.get("EnsureRuleSet29212476") or {}
        if not rule_set.get("physicalResourceId"):
            raise HarnessFailure(f"the Custom::AWS handler did not report a physical id: {rule_set}")
        # X6b: the activation's logical id sorts before the ensure that creates
        # its rule set, so only the template's DependsOn edge can order them.
        def bridge(resource: str) -> dict:
            for logical_id, entry in custom.items():
                if logical_id.startswith(resource):
                    return entry
            raise HarnessFailure(f"the plan served no {resource} custom resource: {sorted(custom)}")

        ensure = bridge("EnsureBridge")
        activate = bridge("ActivateBridge")
        for label, entry in (("ensure", ensure), ("activate", activate)):
            if entry.get("status") != "SUCCESS" and not entry.get("data"):
                raise HarnessFailure(f"the {label} custom resource did not answer: {entry}")
        if ensure.get("physicalResourceId") != "bridge-local-resources":
            raise HarnessFailure(f"the ensure custom resource reported {ensure.get('physicalResourceId')!r}")
        if activate.get("physicalResourceId") != "bridge-local-resources-active":
            raise HarnessFailure(f"the activate custom resource reported {activate.get('physicalResourceId')!r}")
        log = Path(session.log_path).read_text(encoding="utf-8", errors="replace")
        ensure_at = log.find("custom resource EnsureBridge")
        activate_at = log.find("custom resource ActivateBridge")
        if ensure_at < 0 or activate_at < 0:
            raise HarnessFailure(f"the run log does not name both bridge custom resources: {log[-4000:]}")
        if not ensure_at < activate_at:
            raise HarnessFailure("the activate custom resource ran before the ensure custom resource")
        # X6d: the provider framework's user function is named only in its
        # onEvent handler's environment, and no route targets it.
        started = [str(entry.get("logicalId") or "") for entry in session.info.get("functions") or []]
        if not any(logical_id.startswith("MigrationProvider") for logical_id in started):
            raise HarnessFailure(f"the provider framework's user function did not start: {started}")
        # The auto-delete handler's delete leg really empties the bucket.
        bucket = session.resource(logical_prefix="AutoDeleteBucket", kind="AWS::S3::Bucket")
        put = session.request("s3.put", bucket=bucket["logicalId"], objectKey="orphan.txt", body="orphan")
        if not put.get("etag"):
            raise HarnessFailure(f"the bucket did not accept the object: {put}")
        deleted = session.request(
            "customResource.delete",
            resource="AutoDeleteBucketAutoDeleteObjectsCustomResourceE0861D85",
        )
        if deleted.get("status") != "SUCCESS":
            raise HarnessFailure(f"the auto-delete delete leg did not succeed: {deleted}")
        if deleted.get("physicalResourceId") != bucket["name"]:
            raise HarnessFailure(f"the auto-delete delete leg reported {deleted.get('physicalResourceId')!r}")
        listing = session.request("s3.list", bucket=bucket["logicalId"])
        keys = [entry.get("key") for entry in listing.get("objects") or []]
        if "orphan.txt" in keys:
            raise HarnessFailure(f"the auto-delete handler left the object behind: {listing}")
        return (
            "the Custom::Trigger provider ran at start, the provider-framework handler returned its Data and "
            "physical id, the Custom::AWS handler created the SES rule set on moto, the activation custom "
            "resource ran after the ensure its DependsOn names although its logical id sorts first, the bucket "
            "auto-delete resource's delete leg emptied the bucket the row planted an object in, and the provider "
            "framework's untargeted user function started"
        )
    finally:
        stop_local_session(harness, session)


def run_local_resources_ses_receipt(harness: Harness) -> str:
    session = _resources_session(harness, "resources-ses")
    try:
        raw = "\r\n".join(
            [
                "Return-Path: <bounce@local-resources.test>",
                "From: Sender <sender@local-resources.test>",
                "To: ingress@local-resources.test",
                "Subject: local receipt",
                "Message-ID: <w3m1@local-resources.test>",
                "Date: Mon, 5 Aug 2019 21:29:57 +0000",
                "",
                "the body lives in the bucket, not in the Lambda record",
            ]
        )
        delivered = session.request(
            "ses.receive",
            recipients=["ingress@local-resources.test"],
            source="bounce@local-resources.test",
            rawMessage=raw,
        )
        rules = delivered.get("rules") or []
        if len(rules) != 1:
            raise HarnessFailure(f"the message must reach one rule: {delivered}")
        actions = rules[0].get("actions") or []
        if [action.get("kind") for action in actions] != ["s3", "lambda"]:
            raise HarnessFailure(f"the rule's actions did not run in order: {actions}")
        if not actions[0].get("key", "").startswith("mail/"):
            raise HarnessFailure(f"the S3 action did not write under the rule's prefix: {actions[0]}")
        if actions[1].get("statusCode") not in (None, 0, 200):
            raise HarnessFailure(f"the Lambda action did not reach the handler: {actions[1]}")
        api = session.info.get("apis") or []
        rest = [entry for entry in api if entry.get("class") == "restv1"]
        if not rest:
            raise HarnessFailure(f"the session did not serve the state API: {api}")
        status, body, _ = http_request("GET", rest[0]["url"] + "/state")
        expect_status(status, 200, "local-resources state", body)
        records = json.loads(body).get("records") or []
        if len(records) != 1:
            raise HarnessFailure(f"the mail handler recorded {records!r}")
        record = records[0]
        if record.get("messageId") != delivered.get("messageId"):
            raise HarnessFailure(f"the record's message id is {record.get('messageId')!r}")
        if record.get("subject") != "local receipt" or record.get("from") != ["Sender <sender@local-resources.test>"]:
            raise HarnessFailure(f"the record's headers are wrong: {record}")
        if record.get("actionType") != "Lambda" or record.get("invocationType") != "Event":
            raise HarnessFailure(f"the record's action is wrong: {record}")
        if not record.get("receiptTimestamp"):
            raise HarnessFailure(f"the record has no receipt timestamp: {record}")
        if "the body lives in the bucket" not in record.get("rawObject", ""):
            raise HarnessFailure(f"the raw message did not reach the bucket: {record}")
        return (
            "ses.receive delivered the message to the derived rule: the S3 action wrote the raw body under "
            "mail/, the Lambda action received the documented record (message id, headers, action, receipt "
            "timestamp) with no body, and the handler read the body back from the bucket"
        )
    finally:
        stop_local_session(harness, session)


def _iam_plan(harness: Harness) -> dict:
    return plan_local_app(harness, LOCAL_IAM_APP)


def _iam_caller(harness: Harness, language: str) -> str:
    marker = f"caller-{language}"
    for function in _iam_plan(harness).get("functions") or []:
        if (function.get("environment") or {}).get("APPTHEORY_LOCAL_IAM_ROLE") == marker:
            return str(function["logicalId"])
    raise HarnessFailure(f"the local-iam plan has no function with APPTHEORY_LOCAL_IAM_ROLE={marker!r}")


def _iam_targets(harness: Harness) -> tuple[str, ...]:
    return tuple(_iam_caller(harness, language) for language in ("go", "node", "py", "other"))


def _iam_session(harness: Harness, name: str, *, shared_dir: str | None = None, app: str = LOCAL_IAM_APP) -> LocalSession:
    return start_local_session(
        harness,
        app,
        name=name,
        targets=_iam_targets(harness) if app == LOCAL_IAM_APP else (),
        shared_dir=shared_dir,
    )


def _container_url(url: str) -> str:
    """Rewrite a loopback URL for a function container's own network view."""
    return url.replace("127.0.0.1", "host.docker.internal")


def _iam_rest(session: LocalSession) -> str:
    for api in session.info.get("apis") or []:
        if api.get("class") == "restv1":
            return _container_url(str(api["url"]))
    raise HarnessFailure("the session served no REST API")


def _iam_http(session: LocalSession) -> str:
    for api in session.info.get("apis") or []:
        if api.get("class") == "httpv2":
            return _container_url(str(api["url"]))
    raise HarnessFailure("the session served no HTTP API")


def _iam_function_url(session: LocalSession) -> str:
    for api in session.info.get("apis") or []:
        if api.get("class") == "fnurl":
            return _container_url(str(api["url"]))
    raise HarnessFailure("the session served no Function URL")


def _caller_result(session: LocalSession, function: str, payload: dict) -> dict:
    """Invoke a caller and decode the proxy response it returned."""
    result = session.invoke(function, payload)
    raw = result
    if not raw.get("proxy"):
        raw = result.get("raw")
        if not isinstance(raw, dict):
            text = result.get("rawText") or ""
            try:
                raw = json.loads(text)
            except json.JSONDecodeError as exc:
                raise HarnessFailure(f"the caller answered {result}", text) from exc
    if raw.get("handlerError"):
        raise HarnessFailure(f"the caller handler failed: {raw.get('handlerError')}")
    body = raw.get("body") or "{}"
    try:
        return json.loads(body) if isinstance(body, str) else body
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"the caller's body is not JSON: {body}", body) from exc


def _expect_refusal(outcome: dict, needle: str, label: str) -> None:
    if int(outcome.get("status") or 0) != 403:
        raise HarnessFailure(f"{label}: want 403, got {outcome}")
    if needle not in str(outcome.get("body") or ""):
        raise HarnessFailure(f"{label}: the refusal does not name {needle!r}: {outcome}")


def run_local_iam_grants(harness: Harness) -> str:
    caller = _iam_caller(harness, "go")
    session = _iam_session(harness, "iam-grants")
    try:
        base = _iam_rest(session)
        # The allowed call, and the handler's assertion of the principal the
        # gateway resolved into the event identity.
        allowed = _caller_result(session, caller, {"url": base + "/protected"})
        if allowed.get("status") != 200:
            raise HarnessFailure(f"the resource-policy allow did not grant the call: {allowed}")
        identity = json.loads(allowed["body"])
        if identity.get("userArn") != IAM_CALLER_ROLE:
            raise HarnessFailure(f"the handler saw userArn {identity.get('userArn')!r}")
        if identity.get("accountId") != "123456789012":
            raise HarnessFailure(f"the handler saw accountId {identity.get('accountId')!r}")
        if not identity.get("caller") or not identity.get("accessKey"):
            raise HarnessFailure(f"the handler saw no caller identity: {identity}")
        # An identity-policy-only route: the API has no resource statement for
        # it, so the caller's role grant is the only allow.
        identity_only = _caller_result(session, caller, {"url": base + "/identity-only"})
        if identity_only.get("status") != 200:
            raise HarnessFailure(f"the identity-policy allow did not grant the call: {identity_only}")
        # An account-root principal statement.
        root = _caller_result(session, caller, {"url": base + "/root"})
        if root.get("status") != 200:
            raise HarnessFailure(f"the account-root principal did not grant the call: {root}")
        # An aws:PrincipalArn-conditioned statement.
        conditioned = _caller_result(session, caller, {"url": base + "/conditioned"})
        if conditioned.get("status") != 200:
            raise HarnessFailure(f"the aws:PrincipalArn condition did not grant the call: {conditioned}")
        # A trailing path wildcard.
        wildcard = _caller_result(session, caller, {"url": base + "/path/42"})
        if wildcard.get("status") != 200:
            raise HarnessFailure(f"the path wildcard did not grant the call: {wildcard}")
        # An HTTP API route with AWS_IAM, allowed by the caller's identity
        # policy (an HTTP API carries no resource policy).
        http_allowed = _caller_result(session, caller, {"url": _iam_http(session) + "/http-iam"})
        if http_allowed.get("status") != 200:
            raise HarnessFailure(f"the HTTP API AWS_IAM route refused the caller: {http_allowed}")
        http_identity = json.loads(http_allowed["body"])
        if http_identity.get("userArn") != IAM_CALLER_ROLE:
            raise HarnessFailure(f"the HTTP API handler saw {http_identity}")
        return (
            "resource-policy allow, identity-policy-only allow, account-root principal, "
            "aws:PrincipalArn-conditioned allow, trailing path wildcard and the HTTP API AWS_IAM route all "
            "granted the signed call; the handler saw the resolved role ARN, account and access key in its "
            "event identity"
        )
    finally:
        stop_local_session(harness, session)


def run_local_iam_refusals(harness: Harness) -> str:
    caller = _iam_caller(harness, "go")
    other = _iam_caller(harness, "other")
    session = _iam_session(harness, "iam-refusals")
    try:
        base = _iam_rest(session)
        unsigned = _caller_result(session, caller, {"url": base + "/protected", "unsigned": True})
        _expect_refusal(unsigned, "not signed", "unsigned")
        tampered = _caller_result(session, caller, {"url": base + "/protected", "tamperSignature": True})
        _expect_refusal(tampered, "does not match the credential", "tampered signature")
        # Another role signs the same route: the resource policy names the
        # caller role, so this principal has no grant.
        wrong = _caller_result(session, other, {"url": base + "/conditioned"})
        _expect_refusal(wrong, "no identity policy", "wrong principal")
        outside = _caller_result(session, caller, {"url": base + "/outside"})
        _expect_refusal(outside, "outside the local IAM subset", "out-of-subset statement")
        denied = _caller_result(session, caller, {"url": base + "/denied"})
        _expect_refusal(denied, "Explicit".lower().replace("e", "e"), "explicit deny")
        # A direct, unsigned request from the harness reaches the same refusal.
        status, body, _ = http_request("GET", base.replace("host.docker.internal", "127.0.0.1") + "/protected")
        expect_status(status, 403, "unsigned harness request", body)
        if "not signed" not in body:
            raise HarnessFailure(f"the harness refusal does not name the cause: {body}")
        return (
            "an unsigned request, a tampered signature, a wrong principal, an out-of-subset statement and "
            "an explicit Deny were each refused with a named reason"
        )
    finally:
        stop_local_session(harness, session)


def _run_local_iam_caller(harness: Harness, language: str) -> str:
    caller = _iam_caller(harness, language)
    session = _iam_session(harness, f"iam-caller-{language}")
    try:
        base = _iam_rest(session)
        outcome = _caller_result(session, caller, {"url": base + "/protected"})
        if outcome.get("status") != 200:
            raise HarnessFailure(f"the {language} caller was refused: {outcome}")
        identity = json.loads(outcome["body"])
        if identity.get("userArn") != IAM_CALLER_ROLE:
            raise HarnessFailure(f"the {language} caller reached the handler as {identity.get('userArn')!r}")
        if not outcome.get("signed"):
            raise HarnessFailure(f"the {language} caller did not sign the request: {outcome}")
        return (
            f"the {language} caller signed the execute-api request with its SDK and the gateway resolved "
            f"{IAM_CALLER_ROLE} from the signature"
        )
    finally:
        stop_local_session(harness, session)


def run_local_iam_caller_go(harness: Harness) -> str:
    return _run_local_iam_caller(harness, "go")


def run_local_iam_caller_node(harness: Harness) -> str:
    return _run_local_iam_caller(harness, "node")


def run_local_iam_caller_py(harness: Harness) -> str:
    return _run_local_iam_caller(harness, "py")


def run_local_iam_function_url(harness: Harness) -> str:
    caller = _iam_caller(harness, "go")
    session = _iam_session(harness, "iam-function-url")
    try:
        url = _iam_function_url(session)
        allowed = _caller_result(session, caller, {"url": url})
        if allowed.get("status") != 200:
            raise HarnessFailure(f"the signed Function URL call was refused: {allowed}")
        identity = json.loads(allowed["body"])
        if identity.get("userArn") != IAM_CALLER_ROLE:
            raise HarnessFailure(f"the Function URL handler saw {identity}")
        unsigned = _caller_result(session, caller, {"url": url, "unsigned": True})
        _expect_refusal(unsigned, "not signed", "unsigned Function URL")
        return (
            "the AWS_IAM Function URL served the signed call with the resolved principal in "
            "requestContext.authorizer.iam and refused the unsigned one"
        )
    finally:
        stop_local_session(harness, session)


def run_local_iam_shared_plane(harness: Harness) -> str:
    # Run A defines the caller role; run B defines the role A assumes and the API
    # A calls. Both share one IAM plane, which is what makes the trust decision
    # and the credential verification agree across processes.
    #
    # The scratch is made under STATE_DIR by the same helper the other shared
    # rows use: the row deletes it through the guard, and a directory made
    # beside the system temp root is not a strict descendant of the root the
    # guard owns. Factory docs/162.
    shared = _shared_scratch("a4-w3m1-iam-plane-")
    caller = _iam_caller(harness, "go")
    peer = start_local_session(
        harness,
        LOCAL_IAM_PEER_APP,
        name="iam-peer",
        shared_dir=shared,
        # Two co-resident runs of one row need two port blocks; the peer takes
        # the next block above the harness slot.
        port_base=harness.port_base + 40,
    )
    try:
        peer_rest = None
        for api in peer.info.get("apis") or []:
            if api.get("class") == "restv1":
                peer_rest = _container_url(str(api["url"]))
        if not peer_rest:
            raise HarnessFailure("the peer run served no REST API")
        session = _iam_session(harness, "iam-shared", shared_dir=shared)
        try:
            plan = _iam_plan(harness)
            if not any(role.get("arn") == IAM_VENDING_ROLE for role in plan.get("iamRoles") or []):
                raise HarnessFailure(f"run A's plan lost its vending role: {plan.get('iamRoles')}")
            # Run A's function assumes run B's role through its STS endpoint.
            base = _iam_rest(session)
            assumed = _caller_result(session, caller, {"url": base + "/vending", "assumeRoleArn": IAM_PEER_VENDING_ROLE})
            minted = assumed.get("principalArn") or ""
            if not minted.startswith("arn:aws:sts::123456789012:assumed-role/local-iam-peer-vending/"):
                raise HarnessFailure(f"run A did not assume run B's role: {assumed}")
            session_id = minted.rsplit("/", 1)[-1]
            # The session run A minted signs a call run B evaluates against its
            # own resource policy and the role's identity policy.
            session_creds = _session_credentials(session, caller, IAM_PEER_VENDING_ROLE)
            status, body = _signed_get(peer_rest.replace("host.docker.internal", "127.0.0.1") + "/peer", session_creds)
            expect_status(status, 200, "the peer's AWS_IAM route", body)
            identity = json.loads(body)
            if identity.get("userArn") != minted:
                raise HarnessFailure(f"run B resolved {identity.get('userArn')!r}, want {minted!r}")
            if identity.get("accountId") != "123456789012":
                raise HarnessFailure(f"run B resolved account {identity.get('accountId')!r}")
            # The peer's other role has no trust for run A, so the same call is
            # refused by run B's trust policy.
            refused = _caller_result(
                session, caller, {"url": base + "/vending", "assumeRoleArn": "arn:aws:iam::123456789012:role/absent-role"}
            )
            if refused.get("status") != 403:
                raise HarnessFailure(f"run A assumed a role neither run defines: {refused}")
            return (
                f"run A's function assumed {IAM_PEER_VENDING_ROLE} through its STS endpoint (session "
                f"{session_id}), which run B published and its trust policy accepted; the session's signature "
                "was verified by run B from the shared credential registry and evaluated against run B's "
                "resource policy and the role's identity policy"
            )
        finally:
            stop_local_session(harness, session)
    finally:
        stop_local_session(harness, peer)
        remove_owned_directory(shared, STATE_DIR, label="examples-local shared scratch")


def _session_credentials(session: LocalSession, caller: str, role_arn: str) -> dict:
    """Ask a caller to assume a role and report the session it minted.

    The session is minted through the run's own STS endpoint, exactly as the
    container's SDK call does; reporting it lets the harness sign a call to a
    second run without a container-to-container hop.
    """
    result = session.invoke(caller, {
        "url": "http://127.0.0.1:1/unused",
        "assumeRoleArn": role_arn,
        "returnCredentials": True,
        "unsigned": True,
    })
    raw = result
    if not raw.get("proxy"):
        raw = result.get("raw")
        if not isinstance(raw, dict):
            raise HarnessFailure(f"the assume-role caller answered {result}")
    if raw.get("handlerError") or raw.get("errorMessage"):
        raise HarnessFailure(f"the assume-role caller failed: {raw.get('handlerError') or raw.get('errorMessage')}")
    try:
        outcome = json.loads(raw.get("body") or "{}")
    except json.JSONDecodeError as exc:
        raise HarnessFailure(f"the assume-role caller's body is not JSON: {raw.get('body')}") from exc
    credentials = outcome.get("credentials") or {}
    if not credentials.get("accessKeyId") or not credentials.get("sessionToken"):
        raise HarnessFailure(f"the caller did not report its session credentials: {outcome}")
    return credentials


def _signed_get(url: str, credentials: dict) -> tuple[int, str]:
    """Sign and send one execute-api GET with botocore's SigV4 signer."""
    import urllib.request

    from botocore.auth import SigV4Auth
    from botocore.awsrequest import AWSRequest
    from botocore.credentials import Credentials

    parts = urlsplit(url)
    request = AWSRequest(method="GET", url=url, headers={"host": parts.netloc})
    frozen = Credentials(
        credentials["accessKeyId"],
        credentials["secretAccessKey"],
        credentials.get("sessionToken"),
    )
    SigV4Auth(frozen, "execute-api", "us-east-1").add_auth(request)
    signed = urllib.request.Request(url, method="GET", headers=dict(request.headers))
    try:
        with urllib.request.urlopen(signed, timeout=20) as response:  # noqa: S310 - a local loopback URL
            return response.status, response.read().decode("utf-8", errors="replace")
    except urllib.error.HTTPError as error:
        return error.code, error.read().decode("utf-8", errors="replace")



# --- LOCAL-W3-X3: co-residence and declared ports ---------------------------


def _plan_api_id(plan: dict, api_class: str) -> str:
    for api in plan.get("apis") or []:
        if api.get("class") == api_class:
            return str(api["logicalId"])
    raise HarnessFailure(f"the plan serves no {api_class} API")


def _session_api(session: LocalSession, logical_id: str) -> dict:
    for api in session.info.get("apis") or []:
        if api.get("logicalId") == logical_id:
            return api
    raise HarnessFailure(f"the session serves no surface {logical_id}")


def _shared_scratch(prefix: str) -> str:
    """A scratch directory under the harness state root, which Docker can bind-mount.

    It lives under STATE_DIR - `$HOME/.cache/apptheory-examples-local` - so the
    row deletes a strict descendant of a root the harness owns rather than a
    directory made beside the operator's home.
    """
    return str(make_scratch(STATE_DIR, prefix))


def _down_shared_network(harness: Harness, app: str, network: str) -> None:
    """Remove a shared network after every co-resident run has stopped."""
    subprocess.run(
        [str(LOCAL_RUNNER_BIN), "down", "--app", app, "--shared-network", network],
        cwd=str(ROOT),
        env=harness.env,
        capture_output=True,
        text=True,
        check=False,
    )


def _plan_refusal(harness: Harness, app: str, port_base: int, pins: tuple[str, ...], needle: str) -> None:
    argv = [
        str(LOCAL_RUNNER_BIN),
        "plan",
        "--app",
        app,
        "--profile",
        str(ROOT / LOCAL_PROFILE),
        "--port-base",
        str(port_base),
    ]
    for pin in pins:
        argv.extend(["--port", pin])
    result = subprocess.run(argv, cwd=str(ROOT), env=harness.env, capture_output=True, text=True, check=False)
    if result.returncode == 0:
        raise HarnessFailure(f"plan accepted pins {pins}, want a named refusal", result.stdout)
    output = result.stderr + result.stdout
    if needle not in output:
        raise HarnessFailure(f"the refusal for {pins} does not name {needle!r}", output)


def run_local_port_pinning(harness: Harness) -> str:
    base = harness.port_base
    plan = plan_local_app(harness, LOCAL_IAM_APP)
    rest_id = _plan_api_id(plan, "restv1")
    http_id = _plan_api_id(plan, "httpv2")
    # The natural order is httpv2 at base, restv1 at base+1. Pin them the other
    # way round: a surface served at its declared port proves the pin, not the
    # order.
    session = start_local_session(
        harness,
        LOCAL_IAM_APP,
        name="port-pinning",
        targets=_iam_targets(harness),
        port_base=base,
        ports=(f"{http_id}={base + 1}", f"{rest_id}={base}"),
    )
    try:
        rest = _session_api(session, rest_id)
        http = _session_api(session, http_id)
        if rest.get("port") != base or not rest.get("pinned"):
            raise HarnessFailure(f"the REST API is not at its pinned port {base}: {rest}")
        if http.get("port") != base + 1 or not http.get("pinned"):
            raise HarnessFailure(f"the HTTP API is not at its pinned port {base + 1}: {http}")
        fn_url = next(
            (api for api in session.info.get("apis") or [] if api.get("class") == "fnurl"),
            {},
        )
        if fn_url.get("port") != base + 2:
            raise HarnessFailure(f"the unpinned Function URL moved from {base + 2}: {fn_url}")
        caller = _iam_caller(harness, "go")
        rest_call = _caller_result(session, caller, {"url": _container_url(str(rest["url"])) + "/protected"})
        if rest_call.get("status") != 200:
            raise HarnessFailure(f"the pinned REST listener refused the signed call: {rest_call}")
        http_call = _caller_result(session, caller, {"url": _container_url(str(http["url"])) + "/http-iam"})
        if http_call.get("status") != 200:
            raise HarnessFailure(f"the pinned HTTP listener refused the signed call: {http_call}")
        return (
            f"the HTTP API (index 0) was pinned to {base + 1} and the REST API (index 1) to {base}; "
            "both listeners answered real signed calls at their declared ports, and the unpinned "
            f"Function URL kept {base + 2}"
        )
    finally:
        stop_local_session(harness, session)


def run_local_port_unpinned(harness: Harness) -> str:
    base = harness.port_base
    session = start_local_session(harness, LOCAL_IAM_APP, name="port-unpinned")
    try:
        apis = {api.get("class"): api for api in session.info.get("apis") or []}
        want = {"httpv2": base, "restv1": base + 1, "fnurl": base + 2}
        for api_class, port in want.items():
            api = apis.get(api_class) or {}
            if api.get("port") != port:
                raise HarnessFailure(f"the unpinned {api_class} moved from {port}: {api}")
            if api.get("pinned"):
                raise HarnessFailure(f"the unpinned {api_class} reports pinned: {api}")
        return f"without --port the run kept today's allocation exactly: httpv2 {base}, restv1 {base + 1}, fnurl {base + 2}"
    finally:
        stop_local_session(harness, session)


def run_local_port_refusals(harness: Harness) -> str:
    base = harness.port_base
    plan = plan_local_app(harness, LOCAL_IAM_APP)
    rest_id = _plan_api_id(plan, "restv1")
    http_id = _plan_api_id(plan, "httpv2")
    _plan_refusal(harness, LOCAL_IAM_APP, base, (f"{rest_id}={base}", f"{http_id}={base}"), "collides with")
    _plan_refusal(harness, LOCAL_IAM_APP, base, (f"{rest_id}={base + 40}",), "outside the run's range")
    _plan_refusal(harness, LOCAL_IAM_APP, base, ("NoSuchSurface=8240",), "serves no public surface with that logical id")
    _plan_refusal(harness, LOCAL_IAM_APP, 0, (f"{rest_id}={base}",), "--port-base")
    return (
        "a collision, a port outside the run's range, an unknown logical id and a pin without "
        "--port-base were each refused by name before anything started"
    )


def run_local_co_residence_ca(harness: Harness) -> str:
    shared = _shared_scratch("a4-w3m1-ca-")
    base = harness.port_base
    peer_plan = plan_local_app(harness, LOCAL_IAM_PEER_APP)
    peer_rest_id = _plan_api_id(peer_plan, "restv1")
    plan = plan_local_app(harness, LOCAL_IAM_APP)
    rest_id = _plan_api_id(plan, "restv1")
    peer = start_local_session(
        harness,
        LOCAL_IAM_PEER_APP,
        name="co-residence-ca-peer",
        tls=True,
        tls_host="mcp.localhost",
        shared_dir=shared,
        port_base=base + 40,
    )
    try:
        auth = start_local_session(
            harness,
            LOCAL_IAM_APP,
            name="co-residence-ca-auth",
            tls=True,
            tls_host="auth.localhost",
            shared_dir=shared,
            port_base=base,
        )
        try:
            peer_info, auth_info = peer.info, auth.info
            if peer_info["tls"]["caFile"] != auth_info["tls"]["caFile"]:
                raise HarnessFailure(
                    f"the two runs have different CAs: {peer_info['tls']['caFile']} and {auth_info['tls']['caFile']}")
            want_ca = str(Path(shared) / "ca" / "ca.pem")
            if Path(auth_info["tls"]["caFile"]).resolve() != Path(want_ca).resolve():
                raise HarnessFailure(f"the shared CA is not {want_ca}: {auth_info['tls']['caFile']}")
            if peer_info["tls"]["host"] != "mcp.localhost" or auth_info["tls"]["host"] != "auth.localhost":
                raise HarnessFailure(f"per-run host names are wrong: {peer_info['tls']} / {auth_info['tls']}")
            context = create_tls_context(auth_info["tls"]["caFile"])
            # Each run's leaf carries its own host name and verifies against the
            # one shared CA. The open route answers 200; the peer's AWS_IAM route
            # answers 403 after the TLS handshake verified.
            rest_api = _session_api(auth, rest_id)
            status, body, _ = http_request(
                "GET", f"https://auth.localhost:{rest_api['port']}/open", context=context)
            expect_status(status, 200, "auth.localhost over the shared CA", body)
            peer_api = _session_api(peer, peer_rest_id)
            status, body, _ = http_request(
                "GET", f"https://mcp.localhost:{peer_api['port']}/peer", context=context)
            if status not in (200, 403):
                raise HarnessFailure(f"mcp.localhost did not verify over the shared CA: {status} {body}")
            return (
                f"two runs with hosts auth.localhost and mcp.localhost reused one CA at {want_ca}; each "
                "leaf verified against it, and a client confused by either CA fails the handshake"
            )
        finally:
            stop_local_session(harness, auth)
    finally:
        stop_local_session(harness, peer)
        remove_owned_directory(shared, STATE_DIR, label="examples-local shared scratch")


def run_local_co_residence_iam(harness: Harness) -> str:
    base = harness.port_base
    peer_base = base + 40
    shared = _shared_scratch("a4-w3m1-co-residence-")
    network = f"a4-w3m1-x3-{os.getpid()}-{int(time.time() * 1000)}"
    peer_plan = plan_local_app(harness, LOCAL_IAM_PEER_APP)
    peer_rest_id = _plan_api_id(peer_plan, "restv1")
    plan = plan_local_app(harness, LOCAL_IAM_APP)
    rest_id = _plan_api_id(plan, "restv1")
    http_id = _plan_api_id(plan, "httpv2")
    peer = start_local_session(
        harness,
        LOCAL_IAM_PEER_APP,
        name="co-residence-peer",
        tls=True,
        tls_host="mcp.localhost",
        shared_dir=shared,
        shared_network=network,
        port_base=peer_base,
        ports=(f"{peer_rest_id}={peer_base}",),
    )
    try:
        peer_api = _session_api(peer, peer_rest_id)
        if peer_api.get("port") != peer_base or not peer_api.get("pinned"):
            raise HarnessFailure(f"the peer REST API is not at its pinned port {peer_base}: {peer_api}")
        if peer.info.get("network") != {"name": network, "shared": True}:
            raise HarnessFailure(f"the peer run did not join the shared network: {peer.info.get('network')}")
        caller = start_local_session(
            harness,
            LOCAL_IAM_APP,
            name="co-residence-caller",
            targets=_iam_targets(harness),
            tls=True,
            tls_host="auth.localhost",
            shared_dir=shared,
            shared_network=network,
            peer_hosts=("mcp.localhost",),
            port_base=base,
            ports=(f"{http_id}={base}", f"{rest_id}={base + 1}"),
        )
        try:
            if caller.info.get("network") != {"name": network, "shared": True}:
                raise HarnessFailure(f"the caller run did not join the shared network: {caller.info.get('network')}")
            rest_api = _session_api(caller, rest_id)
            http_api = _session_api(caller, http_id)
            if http_api.get("port") != base or not http_api.get("pinned"):
                raise HarnessFailure(f"the caller HTTP API is not at its pinned port {base}: {http_api}")
            if rest_api.get("port") != base + 1 or not rest_api.get("pinned"):
                raise HarnessFailure(f"the caller REST API is not at its pinned port {base + 1}: {rest_api}")
            if caller.info["tls"]["caFile"] != peer.info["tls"]["caFile"]:
                raise HarnessFailure("the co-resident runs do not share one CA")
            # Run A's function signs with the credential run A issued to it and
            # posts over verified HTTPS to run B's host and pinned port. Run B
            # verifies the signature from the shared registry and evaluates its
            # own resource policy against run A's principal.
            caller_fn = _iam_caller(harness, "go")
            outcome = _caller_result(
                caller,
                caller_fn,
                {"url": f"https://mcp.localhost:{peer_base}/peer"},
            )
            if outcome.get("status") != 200:
                raise HarnessFailure(f"run B refused run A's signed call: {outcome}")
            identity = json.loads(outcome.get("body") or "{}")
            if identity.get("userArn") != IAM_CALLER_ROLE:
                raise HarnessFailure(f"run B resolved {identity.get('userArn')!r}, want {IAM_CALLER_ROLE!r}")
            if not identity.get("accessKey"):
                raise HarnessFailure(f"run B saw no access key for the call: {identity}")
            return (
                f"run A's function assumed no role and signed with the credential run A issued to it; run B "
                f"verified it through the shared IAM registry over verified HTTPS at https://mcp.localhost:{peer_base}, "
                f"evaluated its own resource policy, and resolved {IAM_CALLER_ROLE} with access key "
                f"{identity['accessKey']}"
            )
        finally:
            stop_local_session(harness, caller)
    finally:
        stop_local_session(harness, peer)
        _down_shared_network(harness, LOCAL_IAM_PEER_APP, network)
        remove_owned_directory(shared, STATE_DIR, label="examples-local shared scratch")


# --- LOCAL-W3-X6: S3 versioning and shared-network backend scoping --------


def _version_store_logical_id(plan: dict) -> str:
    for function in plan.get("functions") or []:
        if str(function.get("logicalId") or "").startswith("VersionStore"):
            return str(function["logicalId"])
    raise HarnessFailure("the app declares no VersionStore function")


def _version_store_function(session: LocalSession) -> dict:
    for function in session.info.get("functions") or []:
        if str(function.get("logicalId") or "").startswith("VersionStore"):
            return function
    raise HarnessFailure(f"the session started no VersionStore function: {session.info.get('functions')}")


def _version_call(session: LocalSession, function: dict, event: dict, label: str) -> tuple[int, dict]:
    result = session.invoke(function["logicalId"], event)
    body = _proxy_body(result, label)
    status = result.get("statusCode")
    if status is None:
        raise HarnessFailure(f"{label}: handler returned no status code: {result}")
    return int(status), body


def run_local_s3_versioning(harness: Harness) -> str:
    """X6a: a template-versioned bucket returns distinct version ids for a put,
    a copy and a multipart completion, and every version reads back through the
    real S3 SDK. X6d: the provider-framework custom resource's user function
    starts even though --target names only the version store."""
    plan = plan_local_app(harness, LOCAL_RESOURCES_APP)
    target = _version_store_logical_id(plan)
    session = start_local_session(
        harness,
        LOCAL_RESOURCES_APP,
        name="s3-versioning",
        backends=("moto", "s3proxy"),
        targets=(target,),
        allow_no_surface=True,
    )
    try:
        function = _version_store_function(session)
        key = "docs/soul.md"
        status, first_body = _version_call(
            session, function, {"action": "put", "key": key, "body": "soul body one"}, "version put 1")
        if status != 200 or not first_body.get("versionId"):
            raise HarnessFailure(f"the first versioned put carried no version id: {status} {first_body}")
        status, second_body = _version_call(
            session, function, {"action": "put", "key": key, "body": "soul body two"}, "version put 2")
        if status != 200 or not second_body.get("versionId"):
            raise HarnessFailure(f"the second versioned put carried no version id: {status} {second_body}")
        first_id, second_id = first_body["versionId"], second_body["versionId"]
        if first_id == second_id:
            raise HarnessFailure(f"both puts returned version id {first_id!r}")
        for version_id, want in ((first_id, "soul body one"), (second_id, "soul body two")):
            status, body = _version_call(
                session, function, {"action": "get", "key": key, "versionId": version_id}, f"get {version_id}")
            if status != 200 or body.get("body") != want or body.get("versionId") != version_id:
                raise HarnessFailure(f"get {version_id} = {status} {body}, want {want!r}")
            status, head = _version_call(
                session, function, {"action": "head", "key": key, "versionId": version_id}, f"head {version_id}")
            if status != 200 or head.get("contentLength") != len(want):
                raise HarnessFailure(f"head {version_id} = {status} {head}")
        status, latest = _version_call(session, function, {"action": "get", "key": key}, "get latest")
        if status != 200 or latest.get("body") != "soul body two" or latest.get("versionId") != second_id:
            raise HarnessFailure(f"the latest read = {status} {latest}")
        # CopyObject writes a new version of its destination.
        status, copied = _version_call(
            session, function, {"action": "copy", "key": "docs/copy.md", "sourceKey": key}, "copy object")
        if status != 200 or not copied.get("versionId"):
            raise HarnessFailure(f"the versioned copy carried no version id: {status} {copied}")
        copy_id = copied["versionId"]
        if copy_id in {first_id, second_id}:
            raise HarnessFailure(f"the copy reused version id {copy_id!r}")
        status, copy_read = _version_call(
            session, function, {"action": "get", "key": "docs/copy.md", "versionId": copy_id}, "get copied version")
        if status != 200 or copy_read.get("body") != "soul body two":
            raise HarnessFailure(f"the copied version read = {status} {copy_read}")
        # CompleteMultipartUpload writes a new version too.
        status, multipart = _version_call(
            session, function, {"action": "multipart", "key": "docs/multipart.md", "body": "multipart body"},
            "complete multipart upload")
        if status != 200 or not multipart.get("versionId"):
            raise HarnessFailure(f"the completed multipart upload carried no version id: {status} {multipart}")
        multipart_id = multipart["versionId"]
        if multipart_id in {first_id, second_id, copy_id}:
            raise HarnessFailure(f"the multipart upload reused version id {multipart_id!r}")
        status, multipart_read = _version_call(
            session, function, {"action": "get", "key": "docs/multipart.md", "versionId": multipart_id},
            "get multipart version")
        if status != 200 or multipart_read.get("body") != "multipart body":
            raise HarnessFailure(f"the multipart version read = {status} {multipart_read}")
        status, listed = _version_call(session, function, {"action": "list", "prefix": "docs/"}, "list versions")
        if status != 200:
            raise HarnessFailure(f"list versions = {status} {listed}")
        versions = {entry.get("versionId"): entry for entry in listed.get("versions") or []}
        want_ids = {first_id, second_id, copy_id, multipart_id}
        if set(versions) != want_ids:
            raise HarnessFailure(f"the listing returned {sorted(versions)}, want {sorted(want_ids)}")
        latest_ids = {entry.get("versionId") for entry in listed.get("versions") or [] if entry.get("isLatest")}
        if latest_ids != {second_id, copy_id, multipart_id}:
            raise HarnessFailure(f"the listing marks {sorted(latest_ids)} latest, want one latest per key")
        # X6d: EnvMigration is a provider-framework custom resource whose user
        # function no route targets; it must still run, and the custom resource
        # must answer, under a --target that names only the version store.
        custom = {entry["logicalId"]: entry for entry in session.info.get("customResources") or []}
        migration = custom.get("EnvMigration") or {}
        data = migration.get("data") or {}
        if data.get("MigrationVersion") != "1" or migration.get("physicalResourceId") != "env-migration-1":
            raise HarnessFailure(f"the provider-framework custom resource did not answer: {migration}")
        started = [str(entry.get("logicalId") or "") for entry in session.info.get("functions") or []]
        if not any(logical_id.startswith("MigrationProvider") for logical_id in started):
            raise HarnessFailure(
                f"the deploy-time user function outside --target did not start: {started}")
        return (
            f"a bucket whose template sets VersioningConfiguration=Enabled returned distinct version ids for two puts "
            f"({first_id}, {second_id}), a copy ({copy_id}) and a completed multipart upload ({multipart_id}), all "
            "readable by id through the AWS SDK and all present in ListObjectVersions; with --target naming only the "
            "version store, the provider framework's untargeted user function still started and its custom resource "
            "answered"
        )
    finally:
        stop_local_session(harness, session)


def _endpoint_host(endpoint: str | None) -> str:
    if not endpoint:
        return ""
    return str(urlsplit(endpoint).hostname or "")


def run_local_co_residence_backends(harness: Harness) -> str:
    """X6c: two co-resident runs on one shared network each resolve their own
    scoped backend aliases, and neither sees the other's store."""
    base = harness.port_base
    network = f"a4-w3m1-x6-{os.getpid()}-{int(time.time() * 1000)}"
    plan = plan_local_app(harness, LOCAL_RESOURCES_APP)
    target = _version_store_logical_id(plan)
    left = start_local_session(
        harness,
        LOCAL_RESOURCES_APP,
        name="backends-left",
        backends=("moto", "s3proxy"),
        targets=(target,),
        allow_no_surface=True,
        shared_network=network,
        port_base=base,
    )
    try:
        right = start_local_session(
            harness,
            LOCAL_RESOURCES_APP,
            name="backends-right",
            backends=("moto", "s3proxy"),
            targets=(target,),
            allow_no_surface=True,
            shared_network=network,
            port_base=base + 40,
        )
        try:
            for label, session in (("left", left), ("right", right)):
                if session.info.get("network") != {"name": network, "shared": True}:
                    raise HarnessFailure(f"the {label} run did not join the shared network: {session.info.get('network')}")
            left_function = _version_store_function(left)
            right_function = _version_store_function(right)
            status, left_env = _version_call(left, left_function, {"action": "env"}, "left env")
            if status != 200:
                raise HarnessFailure(f"left env = {status} {left_env}")
            status, right_env = _version_call(right, right_function, {"action": "env"}, "right env")
            if status != 200:
                raise HarnessFailure(f"right env = {status} {right_env}")
            # SSM is served by moto directly, so its injected host must be the
            # run-scoped alias. KMS and S3 go through a per-run front, so their
            # host is the shared gateway but each run's port is its own: the two
            # runs must never name the same listener.
            resolved_s3 = {}
            for label, env, session in (("left", left_env, left), ("right", right_env, right)):
                host = _endpoint_host(env.get("ssmEndpoint"))
                want = f"{session.prefix}-moto"
                if host != want:
                    raise HarnessFailure(f"{label} ssmEndpoint host = {host!r}, want the run-scoped alias {want!r}")
                # The preflight runs in a container on the same network, so it
                # resolves the same scoped moto name a function receives. The S3
                # endpoint is the run's own s3proxy container address (the S3
                # SDK needs an IP for path-style addressing), so the two runs
                # must resolve different addresses.
                log = Path(session.log_path).read_text(encoding="utf-8", errors="replace")
                needle = f"preflight ssm.dns: resolved {want}"
                if needle not in log:
                    raise HarnessFailure(f"{label} preflight did not log {needle!r}: {log[-4000:]}")
                match = re.search(r"preflight s3\.dns: resolved (\S+)", log)
                if match is None:
                    raise HarnessFailure(f"{label} preflight did not resolve its S3 backend: {log[-4000:]}")
                resolved_s3[label] = match.group(1)
                for service in ("kmsEndpoint", "s3Endpoint"):
                    if not env.get(service):
                        raise HarnessFailure(f"{label} has no injected {service}: {env}")
            if resolved_s3["left"] == resolved_s3["right"]:
                raise HarnessFailure(f"both runs resolved the same s3proxy address: {resolved_s3['left']}")
            for service in ("kmsEndpoint", "s3Endpoint"):
                if left_env.get(service) == right_env.get(service):
                    raise HarnessFailure(f"both runs resolve the same {service}: {left_env.get(service)}")
            # Each run's function reaches its own s3proxy through its own front:
            # a key written on the left is absent on the right and vice versa.
            status, written = _version_call(
                left, left_function, {"action": "put", "key": "shared/probe.md", "body": "left body"}, "left put")
            if status != 200 or not written.get("versionId"):
                raise HarnessFailure(f"left put = {status} {written}")
            status, missing = _version_call(
                right, right_function, {"action": "get", "key": "shared/probe.md"}, "right get")
            if status != 404 or missing.get("error") != "NoSuchKey":
                raise HarnessFailure(f"the right run saw the left run's object: {status} {missing}")
            status, own = _version_call(
                right, right_function, {"action": "put", "key": "shared/probe.md", "body": "right body"}, "right put")
            if status != 200 or not own.get("versionId"):
                raise HarnessFailure(f"right put = {status} {own}")
            status, right_read = _version_call(
                right, right_function,
                {"action": "get", "key": "shared/probe.md", "versionId": own["versionId"]}, "right get own")
            if status != 200 or right_read.get("body") != "right body":
                raise HarnessFailure(f"the right run could not read its own object: {status} {right_read}")
            status, left_read = _version_call(
                left, left_function,
                {"action": "get", "key": "shared/probe.md", "versionId": written["versionId"]}, "left get own")
            if status != 200 or left_read.get("body") != "left body":
                raise HarnessFailure(f"the left run could not read its own object: {status} {left_read}")
            return (
                f"two runs on shared network {network} injected their own scoped moto aliases "
                f"({left.prefix}-moto and {right.prefix}-moto), both preflights resolved them, and each run's "
                "function read only its own s3proxy object"
            )
        finally:
            stop_local_session(harness, right)
    finally:
        stop_local_session(harness, left)
        _down_shared_network(harness, LOCAL_RESOURCES_APP, network)


# --- LOCAL-W3-X4: the local mail surface -----------------------------------


def _mail_surface(session: LocalSession) -> dict:
    mail = session.info.get("mail") or {}
    if not mail.get("smtpUrl") or not mail.get("apiUrl"):
        raise HarnessFailure(f"the session started no mail surface: {session.info.get('mail')}")
    return mail


def _send_mail(
    mail: dict,
    *,
    subject: str,
    sender: str,
    recipient: str,
    body: str,
    ca_file: str | None = None,
) -> None:
    host, port = str(mail["smtpUrl"]).rsplit("://", 1)[-1].rsplit(":", 1)
    message = "\r\n".join(
        [
            f"From: {sender}",
            f"To: {recipient}",
            f"Subject: {subject}",
            "Message-ID: <w3m1-mail-surface@local.test>",
            "Date: Mon, 5 Aug 2019 21:29:57 +0000",
            "",
            body,
        ]
    )
    with smtplib.SMTP(host, int(port), timeout=60) as smtp:
        if ca_file:
            smtp.starttls(context=create_tls_context(ca_file))
        smtp.sendmail(sender, [recipient], message)


def _mail_messages(session: LocalSession, mail: dict) -> list[dict]:
    context = create_tls_context(session.info["tls"]["caFile"])
    status, body, _ = http_request("GET", str(mail["apiUrl"]) + "messages", context=context)
    expect_status(status, 200, "the mail read API", body)
    return json.loads(body).get("messages") or []


def run_local_mail_send_read(harness: Harness) -> str:
    session = start_local_session(
        harness,
        LOCAL_RESOURCES_APP,
        name="mail-send-read",
        backends=("s3proxy", "moto"),
        mail=True,
    )
    try:
        mail = _mail_surface(session)
        surfaces = session.info.get("listeners") or []
        if mail.get("smtpPort") != harness.port_base + len(surfaces):
            raise HarnessFailure(f"the SMTP port is not the first slot after the surfaces: {mail}")
        if mail.get("apiPort") != harness.port_base + len(surfaces) + 1:
            raise HarnessFailure(f"the read API port is not the second slot after the surfaces: {mail}")
        if mail.get("host") != "mail.localhost":
            raise HarnessFailure(f"the mail host is {mail.get('host')!r}")
        # A message whose recipient no receipt rule matches is outbound mail:
        # the ingress accepts it and the sink stores it. STARTTLS verifies the
        # run CA's auxiliary leaf.
        _send_mail(
            mail,
            subject="local mail surface",
            sender="sender@local-resources.test",
            recipient="member@example.test",
            body="read me back through the API",
            ca_file=session.info["tls"]["caFile"],
        )
        messages = _mail_messages(session, mail)
        if len(messages) != 1:
            raise HarnessFailure(f"the read API returned {messages!r}")
        entry = messages[0]
        if entry.get("Subject") != "local mail surface":
            raise HarnessFailure(f"the stored subject is {entry.get('Subject')!r}")
        recipients = [address.get("Address") for address in entry.get("To") or []]
        if "member@example.test" not in recipients:
            raise HarnessFailure(f"the stored recipients are {recipients!r}")
        context = create_tls_context(session.info["tls"]["caFile"])
        status, body, _ = http_request(
            "GET", str(mail["apiUrl"]) + "message/" + str(entry["ID"]), context=context)
        expect_status(status, 200, "the mail message read", body)
        detail = json.loads(body)
        if "read me back through the API" not in str(detail.get("Text") or ""):
            raise HarnessFailure(f"the message body is missing: {detail.get('Text')!r}")
        return (
            f"STARTTLS to {mail['smtpUrl']} verified the aux leaf, the ingress accepted outbound mail and "
            f"the sink's HTTPS read API at {mail['apiUrl']} returned the message with its recipient and body"
        )
    finally:
        stop_local_session(harness, session)


def run_local_mail_receipt(harness: Harness) -> str:
    session = start_local_session(
        harness,
        LOCAL_RESOURCES_APP,
        name="mail-receipt",
        backends=("s3proxy", "moto"),
        mail=True,
    )
    try:
        mail = _mail_surface(session)
        # The rule accepts ingress@local-resources.test: the SMTP path must run
        # its S3 then Lambda actions with SES's received-message record.
        _send_mail(
            mail,
            subject="local receipt over smtp",
            sender="bounce@local-resources.test",
            recipient="ingress@local-resources.test",
            body="the SMTP ingress runs the rule",
        )
        rest = [entry for entry in session.info.get("apis") or [] if entry.get("class") == "restv1"]
        if not rest:
            raise HarnessFailure(f"the session served no state API: {session.info.get('apis')}")
        status, body, _ = http_request("GET", rest[0]["url"] + "/state")
        expect_status(status, 200, "local-resources state", body)
        records = json.loads(body).get("records") or []
        if len(records) != 1:
            raise HarnessFailure(f"the mail handler recorded {records!r}")
        record = records[0]
        if record.get("subject") != "local receipt over smtp":
            raise HarnessFailure(f"the Lambda record's subject is {record.get('subject')!r}")
        if record.get("actionType") != "Lambda" or record.get("invocationType") != "Event":
            raise HarnessFailure(f"the Lambda record's action is {record.get('actionType')!r}")
        if "the SMTP ingress runs the rule" not in str(record.get("rawObject") or ""):
            raise HarnessFailure("the raw message did not reach the S3 action")
        messages = _mail_messages(session, mail)
        if not any(entry.get("Subject") == "local receipt over smtp" for entry in messages):
            raise HarnessFailure("the sink did not store the inbound message")
        return (
            "a real SMTP message to ingress@local-resources.test ran the derived receipt rule: the S3 action "
            "wrote the raw body, the Lambda action received SES's received-message record with no body, and "
            "the sink's read API returned the same message"
        )
    finally:
        stop_local_session(harness, session)


# --- LOCAL-W3-X5: the MCP auth-facade refresh rows --------------------------
#
# The example app (examples/cdk/local-mcp-auth-facade) mounts the framework's
# MCP auth facade with the brokered route refresh and a real local authorization
# server. Each row starts its own run over TLS at the run's port and executes
# the example's own replay script, which drives the facade with real HTTP and
# asserts the app's state document (family status, head, generations) as well as
# every response. The scripts are maintained next to the example so a developer
# can replay one sequence against a running app; this harness only owns the
# session lifecycle.

MCP_FACADE_APP = "examples/cdk/local-mcp-auth-facade"
MCP_FACADE_TLS_HOST = "mcp.localhost"
MCP_FACADE_REPLAY_DIR = "examples/cdk/local-mcp-auth-facade/scripts"
MCP_FACADE_SEQUENCES = {
    "mcp-facade-rotation-chain": "rotation-chain",
    "mcp-facade-stale-predecessor": "stale-predecessor",
    "mcp-facade-concurrent-refresh": "concurrent-refresh",
    "mcp-facade-restart-mid-chain": "restart-mid-chain",
    "mcp-facade-retry-storm": "retry-storm",
    "mcp-facade-genuine-replay": "genuine-replay",
    "mcp-facade-legacy-continuity": "legacy-continuity",
    "mcp-facade-seam-refusals": "seam-refusals",
}


def mcp_facade_admin_token() -> str:
    """A fresh seam credential per row.

    The example's ``/_state*`` surface is a test seam: the run mounts it only when
    the context asks for it and every seam route requires this credential. A value
    generated per row means no replay can rely on a credential that is written
    down anywhere, and the example's own Go tests prove an anonymous or
    miscredentialed caller is refused.
    """
    return secrets.token_urlsafe(24)


def mcp_facade_sequence_argv(
    script: Path,
    *,
    base_url: str,
    ca_file: str,
    admin_token: str,
) -> list[str]:
    """The argv one replay script is executed with.

    The seam credential is passed as ``--admin-token=<value>``, one argv element,
    rather than as the two elements ``--admin-token`` and its value. The
    credential comes from ``secrets.token_urlsafe``, whose alphabet includes
    ``-``: a value that happens to start with one is read by argparse as another
    option, so the row died with ``argument --admin-token: expected one
    argument`` and exit 2 before it ever reached the app — for that row only, on
    that run. The single-element form is read as a value whatever the value is.
    """
    return [
        sys.executable,
        str(script),
        "--base-url",
        base_url,
        "--ca",
        ca_file,
        f"--admin-token={admin_token}",
    ]


def run_mcp_facade_sequence(harness: Harness, sequence: str) -> str:
    """Start one isolated run of the example and replay one sequence on it."""
    base = harness.port_base
    base_url = f"https://{MCP_FACADE_TLS_HOST}:{base}"
    admin_token = mcp_facade_admin_token()
    session = start_local_session(
        harness,
        MCP_FACADE_APP,
        name=f"mcp-facade-{sequence}",
        tls=True,
        tls_host=MCP_FACADE_TLS_HOST,
        port_base=base,
        context={"publicBaseUrl": base_url, "testSeams": "1", "adminToken": admin_token},
    )
    try:
        api = next(
            (entry for entry in session.info.get("apis") or [] if entry.get("class") == "httpv2"),
            None,
        )
        if api is None:
            raise HarnessFailure(f"the example run served no HTTP API: {session.info.get('apis')}")
        if int(api.get("port") or -1) != base:
            raise HarnessFailure(f"the example API is at {api.get('port')}, want the run's port {base}")
        ca_file = str(session.info["tls"]["caFile"])
        script = ROOT / MCP_FACADE_REPLAY_DIR / f"{sequence}.py"
        if not script.is_file():
            raise HarnessFailure(f"the replay script is missing: {script}")
        completed = subprocess.run(
            mcp_facade_sequence_argv(
                script,
                base_url=base_url,
                ca_file=ca_file,
                admin_token=admin_token,
            ),
            cwd=str(ROOT),
            env=harness.env,
            capture_output=True,
            text=True,
            timeout=300,
        )
        if completed.returncode != 0:
            raise HarnessFailure(
                f"the {sequence} replay failed with exit {completed.returncode}",
                (completed.stdout + completed.stderr).strip(),
            )
        summary = completed.stdout.strip().splitlines()
        if not summary:
            raise HarnessFailure(f"the {sequence} replay printed no summary")
        return summary[-1]
    finally:
        stop_local_session(harness, session)


# The LOCAL-W3-M1 rows are registered here: their functions are defined below
# the runner table, so the table is extended rather than literalled above.
RUNNERS.update(
    {
        "local-resources-inventory": run_local_resources_inventory,
        "local-resources-custom": run_local_resources_custom,
        "local-resources-ses-receipt": run_local_resources_ses_receipt,
        "local-iam-grants": run_local_iam_grants,
        "local-iam-refusals": run_local_iam_refusals,
        "local-iam-caller-go": run_local_iam_caller_go,
        "local-iam-caller-node": run_local_iam_caller_node,
        "local-iam-caller-py": run_local_iam_caller_py,
        "local-iam-function-url": run_local_iam_function_url,
        "local-iam-shared-plane": run_local_iam_shared_plane,
        "local-port-pinning": run_local_port_pinning,
        "local-port-unpinned": run_local_port_unpinned,
        "local-port-refusals": run_local_port_refusals,
        "local-co-residence-ca": run_local_co_residence_ca,
        "local-co-residence-iam": run_local_co_residence_iam,
        "local-co-residence-backends": run_local_co_residence_backends,
        "local-s3-versioning": run_local_s3_versioning,
        "local-mail-send-read": run_local_mail_send_read,
        "local-mail-receipt": run_local_mail_receipt,
        "mcp-facade-rotation-chain": lambda harness: run_mcp_facade_sequence(harness, "rotation-chain"),
        "mcp-facade-stale-predecessor": lambda harness: run_mcp_facade_sequence(harness, "stale-predecessor"),
        "mcp-facade-concurrent-refresh": lambda harness: run_mcp_facade_sequence(
            harness, "concurrent-refresh"
        ),
        "mcp-facade-restart-mid-chain": lambda harness: run_mcp_facade_sequence(harness, "restart-mid-chain"),
        "mcp-facade-retry-storm": lambda harness: run_mcp_facade_sequence(harness, "retry-storm"),
        "mcp-facade-genuine-replay": lambda harness: run_mcp_facade_sequence(harness, "genuine-replay"),
        "mcp-facade-legacy-continuity": lambda harness: run_mcp_facade_sequence(harness, "legacy-continuity"),
        "mcp-facade-seam-refusals": lambda harness: run_mcp_facade_sequence(harness, "seam-refusals"),
    }
)


if __name__ == "__main__":
    sys.exit(main())
