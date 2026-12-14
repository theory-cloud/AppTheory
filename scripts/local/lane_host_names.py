#!/usr/bin/env python3
"""A two-lane example: a run serves its lane's own host names, and a role address is withdrawn.

The fix this scenario proves is the runner's: a run joined to a lane was refused its
lane's own ``<role>.<lane>.localhost`` name, so no application could run in a lane at
all. Everything here goes through entrypoints that already exist — ``lane up``,
``lane admit``, ``lane role publish``, ``lane role withdraw``, ``plan`` and ``run`` —
and every name it uses is synthetic: no application, role, address, port, command or
memory figure is named anywhere in it.

Two things about ownership, because the first version of this scenario got them wrong:

* **The lanes registry is the daemon's, not this scenario's.** Unless a caller names
  ``--lane-root``, the lanes are allocated in the runner's own default root, so every
  admission counts every other live reservation on the same engine. Two lanes in a
  private registry would admit beside a stack another harness is running on the same
  daemon and oversubscribe the engine. Lane identifiers carry a per-run token, so they
  are unique in a root other runs also use.
* **This scenario deletes exactly one directory: its own.** It creates one directory
  exclusively for the run (logs, and the state a plan is given) and removes that
  directory - and nothing else - through ``scripts/local/cleanup_safety.py``, on
  success and on every failure. A caller-supplied ``--lane-root`` is never removed.
  The lanes it allocates are taken down by their own ``lane down``, which is what
  removes a lane's reservation, its port-block claim and its directory.

Part A — two lanes at once. Two lanes are allocated inside the port span the caller
hands in, each declares a role, both are admitted, and the same small existing
entrypoint runs in each with ``--tls --tls-host <role>.<lane>.localhost``. For each
lane an HTTPS client that trusts only that lane's CA gets the app's answer at the
lane's own name, with the name resolved by the operating system. Each lane's CA does
not verify the other lane's leaf: the certificate check fails *and* the same address
is reachable under its own CA immediately before and after, so a refusal to connect
or a timeout is a failure of this scenario and not evidence. The two lanes' ports,
host names and state directories are disjoint; taking one lane down leaves the other
serving.

Part B — a joined peer. In one lane a second role joins, publishes its address with a
commit and tree, and a run that joins the lane maps that lane host name into its
function containers. Three things are required and recorded: the joined run's log
carries the host mapping; the run's containers were **created** with the peer's lane
host name in their own configuration (`docker inspect`, `HostConfig.ExtraHosts`), which
is what a process inside one resolves; and the peer answers at its lane host name over
the lane's CA. The request itself is made from this host. What this part does not claim
is a request made from inside a function container, and it says so in its own proved
list rather than implying otherwise. The peer is then stopped
by what started it, its address is withdrawn from a separate process, and the first
role's address is still published.

Run it alone::

    python3 scripts/local/lane_host_names.py            # both parts
    python3 scripts/local/lane_host_names.py --part a    # one part
    python3 scripts/local/lane_host_names.py --self-test # this scenario's unit tests
    python3 scripts/local/lane_host_names.py --runner <path to apptheory-local>

It is also a row of the examples harness (``lane-host-names``), so every harness run
proves it; ``run_scenario`` is what that row calls.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

ROOT = Path(__file__).resolve().parents[2]
HARNESS_DIR = Path(__file__).resolve().parent
PROFILE = HARNESS_DIR / "examples-local.json"
APP = "examples/cdk/hello-world"
APP_CONTEXT = ("lang", "go")
READY = "local-run: ready"
SERVING_RE = re.compile(r"^serving httpv2 \S+ at (?P<url>https?://\S+)$", re.MULTILINE)
ADMISSION_RE = re.compile(r"^local-run: admission .*?waited=(?P<ms>\d+)ms$", re.MULTILINE)
DEFAULT_TIMEOUT = 900
# How many ports one lane's block holds here: one public listener, the runner's own
# surfaces (the Function URL listener sits two ports above the base), and room for a
# second listener without reaching another block. Two blocks fit in one worker lane's
# profile slot, which is what keeps this scenario off every other worker's ports.
LANE_PORT_BLOCK = 4
# Two roles in one lane hold two listeners, so that lane asks for two blocks.
TWO_ROLE_PORT_BLOCK = 2 * LANE_PORT_BLOCK


class ScenarioFailure(Exception):
    """One expectation of the scenario did not hold."""

    def __init__(self, message: str, output: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.output = output


@dataclass
class Lane:
    """One allocated lane, as its own record reports it."""

    lane_id: str
    name_prefix: str
    hostnames: list[str]
    first: int
    last: int
    state_dir: str

    @property
    def port_base(self) -> int:
        return self.first

    @property
    def ca(self) -> Path:
        """The lane's CA: the shared directory every run joined to the lane loads."""
        return Path(self.state_dir) / "ca" / "ca.pem"

    def host(self, role: str) -> str:
        return lane_host_name(self.lane_id, role)


@dataclass
class Run:
    """One started run, its log, and the HTTPS URL its own output reported."""

    process: subprocess.Popen
    log_path: Path
    url: str
    lane: Lane
    role: str
    name_prefix: str

    @property
    def host(self) -> str:
        return urllib.parse.urlsplit(self.url).hostname or ""

    @property
    def port(self) -> int:
        return urllib.parse.urlsplit(self.url).port or 0


class Unwinder:
    """Every successful allocation and start, unwound in reverse when anything fails.

    A step is registered as soon as the thing it tears down exists, so a failure
    between two steps still unwinds the first one. The happy path settles the steps it
    tears down itself, in the order its proof needs; whatever is left is unwound here.
    A step that fails is recorded and reported - never swallowed - and the remaining
    steps still run.
    """

    def __init__(self) -> None:
        self._steps: list[tuple[str, Callable[[], None]]] = []
        self.failures: list[str] = []

    def add(self, label: str, action: Callable[[], None]) -> None:
        self._steps.append((label, action))

    def settle(self, label: str) -> None:
        self._steps = [step for step in self._steps if step[0] != label]

    def pending(self) -> list[str]:
        return [label for label, _action in self._steps]

    def unwind(self) -> list[str]:
        failures: list[str] = []
        while self._steps:
            label, action = self._steps.pop()
            try:
                action()
            except Exception as failure:  # noqa: BLE001 - a teardown failure is reported, never hidden
                failures.append(f"{label}: {failure}")
        self.failures.extend(failures)
        return failures


# --- pure helpers the self-test pins -----------------------------------------


def lane_host_name(lane_id: str, role: str) -> str:
    """The one host name form a lane owns: <role>.<lane>.localhost."""
    return f"{role}.{lane_id}.localhost"


# HARNESS_MARKER_ENV is the variable a harness that adopts local-harness-lane v0.2
# sets in the environment of every row it runs (L9). When it is set, the run token is
# that marker, so every lane identifier this scenario creates carries the harness's
# own name and `census --marker` finds a lane this run left behind.
HARNESS_MARKER_ENV = "APPTHEORY_LOCAL_HARNESS_MARKER"

# LANE_TOKEN_MAX keeps `<prefix>-<token>` inside the contract's 41 characters, with
# the longest prefix this module uses (11 characters including the joining hyphen).
LANE_TOKEN_MAX = 29


def run_token(environment: dict | None = None) -> str:
    """A per-run token: lane identifiers carry it, so a shared registry stays unique.

    A harness's own marker is the token when one is set, which is what makes a
    leftover lane attributable to the harness that ran it; otherwise the token is
    fresh, and the only requirement is that no two runs share it. The environment
    named is the one the rows run in - the harness hands it in, so this module never
    has to guess at the caller's own - and the process's own is read when there is
    none.
    """
    source = environment if environment is not None else os.environ
    marker = re.sub(r"[^a-z0-9-]", "", (source.get(HARNESS_MARKER_ENV) or "").lower())
    marker = marker.strip("-")[:LANE_TOKEN_MAX].strip("-")
    if len(marker) >= 6:
        return marker
    return secrets.token_hex(3)


def lane_identifier(prefix: str, token: str) -> str:
    """<prefix>-<token>: one lane identifier, unique to this run."""
    lane_id = f"{prefix}-{token}"
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{5,40}", lane_id):
        raise ScenarioFailure(f"{lane_id!r} is not a lane identifier")
    return lane_id


def port_blocks(span: tuple[int, int], block: int, count: int) -> list[int]:
    """The candidate bases for count lanes of block ports inside one span.

    The blocks are adjacent from the span's first port, and the last one must end at
    or before the span's last port. Nothing is probed here: the runner allocates and
    claims each block, and this function refuses a span that cannot hold them.
    """
    first, last = span
    bases = [first + index * block for index in range(count)]
    if bases[-1] + block - 1 > last:
        raise ScenarioFailure(
            f"a span of {last - first + 1} ports ({first}-{last}) cannot hold {count} "
            f"block(s) of {block}: the runner is never asked for a block outside the span"
        )
    return bases


def blocks_disjoint(blocks: list[tuple[int, int]]) -> bool:
    """Whether every block is separate from every other one."""
    ordered = sorted(blocks)
    for (_first, last), (next_first, _next_last) in zip(ordered, ordered[1:]):
        if next_first <= last:
            return False
    return True


def parse_serving_url(text: str) -> str:
    """The first HTTPS URL a run's output reported for its HTTP API v2 surface."""
    for match in SERVING_RE.finditer(text):
        url = match.group("url")
        if url.startswith("https://"):
            return url
    raise ScenarioFailure("the run reported no https listener", text)


def admission_ms(text: str) -> int:
    """The admission waits a runner printed, summed: what the tool made a row wait."""
    return sum(int(match.group("ms")) for match in ADMISSION_RE.finditer(text))


def disjoint(values: list) -> bool:
    """Whether every value appears once."""
    return len(values) == len(set(values))


# --- the runner, driven only through its own commands ------------------------


def _run(argv: list[str], *, env: dict, timeout: int = DEFAULT_TIMEOUT, cwd: Path = ROOT) -> subprocess.CompletedProcess:
    result = subprocess.run(argv, cwd=str(cwd), env=env, capture_output=True, text=True, timeout=timeout)
    return result


def _require(result: subprocess.CompletedProcess, label: str, *, expect: int = 0) -> str:
    output = (result.stdout or "") + (result.stderr or "")
    if result.returncode != expect:
        raise ScenarioFailure(f"{label} exited {result.returncode}, want {expect}", output)
    return output


def _json_stdout(result: subprocess.CompletedProcess, label: str) -> object:
    """The JSON a --json command printed on stdout, and only there.

    The document may be an object or an array, so the first of either bracket starts
    it; a command that prints nothing parseable is a failure, not an empty result.
    """
    text = result.stdout or ""
    starts = [position for position in (text.find("{"), text.find("[")) if position >= 0]
    if not starts:
        raise ScenarioFailure(f"{label} printed no JSON", text + (result.stderr or ""))
    try:
        return json.loads(text[min(starts):])
    except json.JSONDecodeError as failure:
        raise ScenarioFailure(f"{label} printed JSON that does not parse: {failure}", text) from failure


class Runner:
    """The runner's own commands, with the lanes root every call shares.

    ``lane_root`` is None when this invocation names none: the runner then uses its
    own default root, which is the daemon's one registry for the engine, and this
    class passes no flag at all rather than a private root of its own.
    """

    def __init__(self, binary: Path, *, env: dict, lane_root: Path | None, verbose: bool = False) -> None:
        self.binary = Path(binary)
        self.env = env
        self.lane_root = Path(lane_root) if lane_root is not None else None
        self.verbose = verbose
        # The admission waits every command this runner ran reported, summed.
        self.admission_ms = 0

    def _argv(self, *args: str) -> list[str]:
        argv = [str(self.binary), *args]
        if self.lane_root is not None:
            argv.extend(["--lane-root", str(self.lane_root)])
        return argv

    def command(self, *args: str, label: str, timeout: int = DEFAULT_TIMEOUT) -> subprocess.CompletedProcess:
        argv = self._argv(*args)
        if self.verbose:
            print(f"    $ {' '.join(argv)}", flush=True)
        result = _run(argv, env=self.env, timeout=timeout)
        self.admission_ms += admission_ms((result.stdout or "") + (result.stderr or ""))
        return result

    def up(self, lane_id: str, roles: list[str], *, port_base: int, block: int = LANE_PORT_BLOCK) -> Lane:
        argv = ["lane", "up", "--lane-id", lane_id, "--port-base", str(port_base), "--port-block", str(block), "--json"]
        for role in roles:
            argv.extend(["--role", role])
        result = self.command(*argv, label=f"lane up {lane_id}")
        _require(result, f"lane up {lane_id}")
        record = _json_stdout(result, f"lane up {lane_id}")
        return Lane(
            lane_id=record["lane_id"],
            name_prefix=record["name_prefix"],
            hostnames=list(record["hostnames"]),
            first=int(record["ports"]["first"]),
            last=int(record["ports"]["last"]),
            state_dir=record["state_dir"],
        )

    def admit(self, lane: Lane, *, wait: str = "5m") -> str:
        return _require(
            self.command("lane", "admit", "--lane-id", lane.lane_id, "--wait", wait, label=f"lane admit {lane.lane_id}"),
            f"lane admit {lane.lane_id}",
        )

    def down(self, lane: Lane) -> str:
        return _require(
            self.command("lane", "down", "--lane-id", lane.lane_id, label=f"lane down {lane.lane_id}"),
            f"lane down {lane.lane_id}",
        )

    def publish(self, lane: Lane, role: str, port: int, commit: str, tree: str) -> dict:
        result = self.command(
            "lane", "role", "publish", "--lane-id", lane.lane_id, "--role", role,
            "--port", str(port), "--commit", commit, "--tree", tree, "--json",
            label=f"lane role publish {role}",
        )
        _require(result, f"lane role publish {role}")
        return _json_stdout(result, f"lane role publish {role}")

    def withdraw(self, lane: Lane, role: str, commit: str, tree: str) -> subprocess.CompletedProcess:
        """Withdraw one role's address, from this process: a later process than the run's."""
        return self.command(
            "lane", "role", "withdraw", "--lane-id", lane.lane_id, "--role", role,
            "--commit", commit, "--tree", tree, label=f"lane role withdraw {role}",
        )

    def resolve(self, lane: Lane, role: str) -> subprocess.CompletedProcess:
        return self.command("lane", "role", "resolve", "--lane-id", lane.lane_id, "--role", role, "--json",
                            label=f"lane role resolve {role}")

    def roles(self, lane: Lane) -> list[dict]:
        result = self.command("lane", "role", "list", "--lane-id", lane.lane_id, "--json", label="lane role list")
        _require(result, "lane role list")
        listed = _json_stdout(result, "lane role list")
        return listed if isinstance(listed, list) else []

    def plan(self, lane: Lane, *, role: str, port_base: int | None = None, tls_host: str | None = None,
             data_dir: Path | None = None) -> subprocess.CompletedProcess:
        """Preview, inside the lane, exactly the run: the same arguments, TLS included."""
        base = lane.port_base if port_base is None else port_base
        argv = [
            "plan", "--app", APP, "-c", f"{APP_CONTEXT[0]}={APP_CONTEXT[1]}",
            "--profile", str(PROFILE), "--port-base", str(base),
            "--lane", lane.lane_id,
        ]
        if tls_host is not None:
            argv.extend(["--tls", "--tls-host", tls_host])
        if data_dir is not None:
            argv.extend(["--data-dir", str(data_dir)])
        return self.command(*argv, label=f"plan in {lane.lane_id}")

    def start(self, lane: Lane, role: str, *, log_dir: Path, tag: str, port_base: int | None = None) -> Run:
        log_path = log_dir / f"{tag}.log"
        log = log_path.open("w", encoding="utf-8")
        name_prefix = f"{lane.name_prefix}-{tag}"
        base = lane.port_base if port_base is None else port_base
        argv = self._argv(
            "run", "--app", APP, "-c", f"{APP_CONTEXT[0]}={APP_CONTEXT[1]}",
            "--profile", str(PROFILE), "--port-base", str(base),
            "--name-prefix", name_prefix, "--lane", lane.lane_id,
            "--tls", "--tls-host", lane_host_name(lane.lane_id, role),
        )
        if self.verbose:
            print(f"    $ {' '.join(argv)} > {log_path}", flush=True)
        process = subprocess.Popen(
            argv, cwd=str(ROOT), env=self.env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True
        )
        try:
            url = self._wait_ready(process, log_path)
        except BaseException:
            stop(process)
            log.close()
            raise
        finally:
            log.close()
        return Run(process=process, log_path=log_path, url=url, lane=lane, role=role, name_prefix=name_prefix)

    def container_mapping(self, run: "Run", host: str) -> str:
        """How many of a run's containers were created with one host name mapped in.

        A container's name resolution is decided when it is created: `--add-host`
        becomes `HostConfig.ExtraHosts`, which is what every process inside it
        resolves. Reading that back is the container-side evidence for a mapping - the
        run's own log line says the runner applied it, and this says the containers
        carry it (ADV-1420-03).

        It returns one recorded line, ``n of m container(s) carry <host>:<entry>``, and
        raises when no container carries it at all.
        """
        listed = _run(
            ["docker", "ps", "-a", "--filter", f"name={run.name_prefix}", "--format", "{{.Names}}"],
            env=self.env,
            timeout=120,
        )
        if listed.returncode != 0:
            raise ScenarioFailure(
                f"docker ps could not list the run {run.name_prefix}'s containers",
                listed.stderr or listed.stdout or "",
            )
        names = [line.strip() for line in (listed.stdout or "").splitlines() if line.strip()]
        if not names:
            raise ScenarioFailure(f"the run {run.name_prefix} holds no container to inspect")
        wanted = host.lower()
        carried: list[str] = []
        for name in names:
            inspected = _run(
                ["docker", "inspect", "--format", "{{json .HostConfig.ExtraHosts}}", name],
                env=self.env,
                timeout=120,
            )
            if inspected.returncode != 0:
                raise ScenarioFailure(
                    f"docker inspect {name} exited {inspected.returncode}",
                    inspected.stderr or inspected.stdout or "",
                )
            try:
                entries = json.loads(inspected.stdout or "[]") or []
            except json.JSONDecodeError as failure:
                raise ScenarioFailure(
                    f"docker inspect {name} printed no extra-host list: {failure}", inspected.stdout or ""
                ) from failure
            for entry in entries if isinstance(entries, list) else []:
                entry_host = str(entry).split(":", 1)[0].lower()
                if entry_host == wanted:
                    carried.append(f"{name} {entry}")
                    break
        if not carried:
            raise ScenarioFailure(
                f"none of the run {run.name_prefix}'s {len(names)} container(s) carries "
                f"{host} in its creation config",
                json.dumps(carried),
            )
        return f"{len(carried)} of {len(names)} container(s) carry {host}: {carried[0]}"

    def _wait_ready(self, process: subprocess.Popen, log_path: Path, seconds: int = 600) -> str:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            text = log_path.read_text(encoding="utf-8", errors="replace")
            if process.poll() is not None:
                raise ScenarioFailure(
                    f"the run exited before it was ready (code {process.returncode})", text
                )
            if READY in text:
                self.admission_ms += admission_ms(text)
                return parse_serving_url(text)
            time.sleep(0.25)
        raise ScenarioFailure("the run did not become ready", log_path.read_text(encoding="utf-8", errors="replace"))

    def expect_run_refused(self, lane: Lane, role: str, *, tls_host: str, port_base: int, log_dir: Path,
                           tag: str, seconds: float = 300) -> str:
        """Start the run the plan refused, and require it to be refused the same way."""
        log_path = log_dir / f"{tag}.log"
        argv = self._argv(
            "run", "--app", APP, "-c", f"{APP_CONTEXT[0]}={APP_CONTEXT[1]}",
            "--profile", str(PROFILE), "--port-base", str(port_base),
            "--name-prefix", f"{lane.name_prefix}-{tag}", "--lane", lane.lane_id,
            "--tls", "--tls-host", tls_host,
        )
        if self.verbose:
            print(f"    $ {' '.join(argv)} > {log_path}", flush=True)
        result = subprocess.run(
            argv, cwd=str(ROOT), env=self.env, capture_output=True, text=True, timeout=seconds
        )
        output = (result.stdout or "") + (result.stderr or "")
        self.admission_ms += admission_ms(output)
        log_path.write_text(output, encoding="utf-8")
        if result.returncode == 0:
            raise ScenarioFailure(f"run accepted the host name {tls_host!r} that plan refused", output)
        return output


def stop(process: subprocess.Popen, seconds: float = 120) -> int:
    """Stop one process this scenario started, and wait for it to be gone."""
    if process.poll() is None:
        process.terminate()
    deadline = time.monotonic() + seconds
    while process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.2)
    if process.poll() is None:
        process.kill()
        process.wait(timeout=30)
    if process.poll() is None:
        raise ScenarioFailure(f"process {process.pid} did not stop")
    return process.returncode or 0


# --- HTTP, with one lane's CA and nothing else -------------------------------


def lane_tls_context(ca: Path) -> ssl.SSLContext:
    """A client context that trusts exactly one CA file, with the floor stated.

    ``create_default_context`` already selects client mode, checks the name and
    refuses anything below TLS 1.2; both facts are stated here as well so the
    intent is visible in the code and to a reader of the analyser's report rather
    than implied by a standard-library default.
    """
    context = ssl.create_default_context(cafile=str(ca))
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    return context


def https_get(url: str, *, ca: Path, timeout: float = 30) -> tuple[int, str]:
    """GET one lane URL trusting exactly one CA file, verifying the name."""
    context = lane_tls_context(ca)
    request = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(request, context=context, timeout=timeout) as response:
        return response.status, response.read().decode("utf-8", "replace")


def certificate_refusal(url: str, *, ca: Path, timeout: float = 30) -> str:
    """Require this CA to fail the certificate check of url, and say why it failed.

    Only a certificate verification failure counts. A refused connection, a timeout,
    a name the resolver does not know or any other error would make "the other lane's
    CA does not verify this leaf" true for a reason that has nothing to do with the
    certificate, so each of those is raised as a failure of this check instead.
    """
    parsed = urllib.parse.urlsplit(url)
    host = parsed.hostname or ""
    port = parsed.port or 443
    # A CA that cannot even be loaded is a scenario failure, not a certificate the
    # other lane's leaf failed to verify.
    try:
        context = lane_tls_context(ca)
    except (OSError, ssl.SSLError) as failure:
        raise ScenarioFailure(f"the CA {ca} could not be loaded: {failure}") from failure
    try:
        with socket.create_connection((host, port), timeout=timeout) as raw:
            with context.wrap_socket(raw, server_hostname=host):
                return ""
    except ssl.SSLCertVerificationError as failure:
        return str(failure)
    except OSError as failure:
        raise ScenarioFailure(
            f"{url} did not answer when its certificate was checked: {failure}", str(failure)
        ) from failure
    return ""


def answers(url: str, *, timeout: float = 5) -> bool:
    """Whether a TCP connection to url's listener is accepted at all."""
    parsed = urllib.parse.urlsplit(url)
    try:
        with socket.create_connection((parsed.hostname or "", parsed.port or 0), timeout=timeout):
            return True
    except OSError:
        return False


# --- ownership of the one directory this scenario creates --------------------


def run_owned_directory(prefix: str = "lane-host-names", base: Path | None = None) -> tuple[Path, Path]:
    """A directory created exclusively for this run, and the directory it is a child of.

    The returned pair is (directory, base): ``directory.parent`` is ``base``, which is
    what ``cleanup_safety.remove_owned_directory`` proves before it deletes anything.
    """
    parent = Path(base) if base is not None else Path.home() / ".cache" / "apptheory-examples-local" / prefix
    parent.mkdir(parents=True, exist_ok=True)
    directory = parent / f"run-{os.getpid()}-{secrets.token_hex(3)}"
    directory.mkdir(parents=True, exist_ok=False)
    return directory, parent


def remove_run_directory(directory: Path, base: Path, *, keep: bool = False) -> None:
    """Remove the one directory this run created, through the repository's own proof."""
    if keep:
        return
    sys.path.insert(0, str(HARNESS_DIR))
    import cleanup_safety  # noqa: PLC0415 - the repository's one recursive-delete path

    cleanup_safety.remove_owned_directory(directory, base, label="the two-lane run's own directory")


def port_range() -> tuple[int, int]:
    """The profile's port range: where a worker lane's slot lies without a harness."""
    profile = json.loads(PROFILE.read_text(encoding="utf-8"))["profile"]
    ports = profile["ports"]
    return int(ports["first"]), int(ports["last"])


# --- the scenario ------------------------------------------------------------


def _git_identity() -> tuple[str, str]:
    """The commit and tree this checkout is at: what a published address names."""
    def read(*args: str) -> str:
        result = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True, text=True)
        value = result.stdout.strip()
        return value if result.returncode == 0 and len(value) == 40 else ""

    return read("rev-parse", "HEAD"), read("rev-parse", "HEAD^{tree}")


def run_scenario(
    *,
    runner: Path,
    env: dict | None = None,
    lane_root: Path | None = None,
    parts: str = "ab",
    verbose: bool = False,
    port_span: tuple[int, int] | None = None,
    owned_base: Path | None = None,
    keep: bool = False,
) -> dict:
    """Run the scenario and return what it proved; raises ScenarioFailure on a gap.

    ``lane_root`` names the lanes registry; None uses the runner's own default, which
    is the one registry the daemon's engine has. ``port_span`` is the port range this
    invocation may use - a worker lane's profile slot in the harness - and defaults to
    the profile's whole range when the scenario is run alone.
    """
    environment = dict(env if env is not None else os.environ)
    directory, base = run_owned_directory(base=owned_base)
    log_dir = directory / "logs"
    log_dir.mkdir()
    span = tuple(port_span) if port_span is not None else port_range()
    control = Runner(runner, env=environment, lane_root=lane_root, verbose=verbose)
    commit, tree = _git_identity()
    token = run_token(environment)
    summary: dict = {
        "lane_root": str(control.lane_root) if control.lane_root is not None else "the runner's default lanes root",
        "run_directory": str(directory),
        "port_span": list(span),
        "lane_token": token,
        "parts": [],
        "proved": [],
    }
    started = time.monotonic()
    failure: ScenarioFailure | None = None
    try:
        if "a" in parts:
            summary["parts"].append("a")
            summary["part_a"] = _part_a(control, log_dir, span=span, token=token, directory=directory)
            summary["proved"].extend(summary["part_a"]["proved"])
        if "b" in parts:
            summary["parts"].append("b")
            summary["part_b"] = _part_b(control, log_dir, span=span, token=token, commit=commit, tree=tree,
                                        directory=directory)
            summary["proved"].extend(summary["part_b"]["proved"])
    except ScenarioFailure as failed:
        failure = failed
        raise
    finally:
        summary["seconds"] = round(time.monotonic() - started, 1)
        summary["admission_seconds"] = round(control.admission_ms / 1000.0, 3)
        try:
            remove_run_directory(directory, base, keep=keep)
        except Exception as cleanup_failure:  # noqa: BLE001 - a cleanup failure is never swallowed
            if failure is None:
                raise ScenarioFailure(f"the run's own directory was not removed: {cleanup_failure}") from cleanup_failure
            failure.message = f"{failure.message}; the run's own directory was not removed: {cleanup_failure}"
        summary["summary"] = (
            f"{len(summary['proved'])} assertions in {summary['seconds']:.0f}s "
            f"(parts {', '.join(summary['parts']) or 'none'}; registry {summary['lane_root']}; "
            f"lanes {summary['lane_token']}): "
            + "; ".join(summary["proved"])
        )
    return summary


def _blocks(lanes: list[Lane], span: tuple[int, int], *, label: str) -> None:
    """Every lane's block, as the runner returned it, inside the span and disjoint.

    This validates the blocks the runner returned - not the configured range against
    itself: a block outside the span would take another worker lane's ports, and two
    blocks that overlap would put two listeners on one port.
    """
    blocks = [(lane.first, lane.last) for lane in lanes]
    for lane, (first, last) in zip(lanes, blocks):
        if first > last:
            raise ScenarioFailure(f"{label}: lane {lane.lane_id} was given the empty block {first}-{last}")
        if first < span[0] or last > span[1]:
            raise ScenarioFailure(
                f"{label}: lane {lane.lane_id} was given {first}-{last}, outside this row's ports {span[0]}-{span[1]}"
            )
    if not blocks_disjoint(blocks):
        raise ScenarioFailure(f"{label}: the lane blocks overlap: {blocks}")


def _served_inside(run: Run, lane: Lane, *, label: str) -> None:
    """The listener a run actually bound, inside its own lane's block."""
    if run.host != lane.host(run.role):
        raise ScenarioFailure(f"{label}: the run reported the host {run.host!r}, want the lane's {lane.host(run.role)!r}")
    if run.port < lane.first or run.port > lane.last:
        raise ScenarioFailure(
            f"{label}: the run bound port {run.port}, outside lane {lane.lane_id}'s block {lane.first}-{lane.last}"
        )


def _part_a(control: Runner, log_dir: Path, *, span: tuple[int, int], token: str, directory: Path) -> dict:
    """Two lanes at once, each serving at its own host names over its own CA."""
    bases = port_blocks(span, LANE_PORT_BLOCK, 2)
    lanes: list[Lane] = []
    runs: list[Run] = []
    cleanup = Unwinder()
    failure: ScenarioFailure | None = None
    try:
        first = control.up(lane_identifier("lane-alpha", token), ["app"], port_base=bases[0])
        lanes.append(first)
        cleanup.add(f"lane {first.lane_id}", lambda lane=first: control.down(lane))
        second = control.up(lane_identifier("lane-beta", token), ["app"], port_base=bases[1])
        lanes.append(second)
        cleanup.add(f"lane {second.lane_id}", lambda lane=second: control.down(lane))

        _blocks(lanes, span, label="part a")
        if not disjoint([*first.hostnames, *second.hostnames]):
            raise ScenarioFailure(f"the two lanes share a host name: {first.hostnames} / {second.hostnames}")
        if first.state_dir == second.state_dir:
            raise ScenarioFailure(f"the two lanes share a state directory: {first.state_dir}")

        control.admit(first)
        control.admit(second)

        # plan previews inside each lane exactly what is then run, TLS flags included:
        # the joined lane's own host name is accepted, another lane's is refused, and
        # the run that follows is refused for the same reason.
        for lane, other in ((first, second), (second, first)):
            preview = control.plan(lane, role="app", tls_host=lane.host("app"), data_dir=directory / "state")
            _require(preview, f"plan in {lane.lane_id} with the lane's own host name")
            refused = control.plan(lane, role="app", tls_host=other.host("app"))
            if refused.returncode == 0:
                raise ScenarioFailure(f"plan in {lane.lane_id} accepted {other.host('app')!r}, another lane's name")
            refusal_text = (refused.stdout or "") + (refused.stderr or "")
            for needle in (other.host("app"), other.lane_id, lane.lane_id):
                if needle not in refusal_text:
                    raise ScenarioFailure(f"plan's refusal in {lane.lane_id} does not name {needle!r}", refusal_text)
        # The run refuses the same name plan refused, and the refusal names both lanes.
        foreign = second.host("app")
        refusal = control.expect_run_refused(
            first, "app", tls_host=foreign, port_base=bases[0], log_dir=log_dir, tag="alpha-refused"
        )
        for needle in (foreign, second.lane_id, first.lane_id):
            if needle not in refusal:
                raise ScenarioFailure(f"the run's refusal does not name {needle!r}", refusal)

        for lane in (first, second):
            run = control.start(lane, "app", log_dir=log_dir, tag=lane.lane_id, port_base=lane.port_base)
            runs.append(run)
            cleanup.add(f"run {lane.lane_id}", lambda run=run: stop(run.process))
            _served_inside(run, lane, label=f"part a {lane.lane_id}")

        answers_by_lane = {}
        # The other lane's CA does not verify this leaf - and this address is reachable
        # under its own CA immediately before and after, so the refusal is the
        # certificate's and not the connection's.
        for run, lane, other in ((runs[0], first, second), (runs[1], second, first)):
            status, body = https_get(run.url, ca=lane.ca)
            if status != 200 or json.loads(body).get("message") != "hello world":
                raise ScenarioFailure(f"{lane.lane_id} did not answer at {run.url} over its own CA", body)
            answers_by_lane[lane.lane_id] = run.url
            reason = certificate_refusal(run.url, ca=other.ca)
            if not reason:
                raise ScenarioFailure(f"{other.lane_id}'s CA verified {lane.lane_id}'s leaf")
            status, body = https_get(run.url, ca=lane.ca)
            if status != 200 or json.loads(body).get("message") != "hello world":
                raise ScenarioFailure(
                    f"{lane.lane_id} stopped answering over its own CA after the other lane's CA refused it", body
                )

        # Taking lane alpha down leaves lane beta serving, and alpha's own name stops
        # answering: only alpha's run is stopped, then only alpha's lane is removed.
        alpha, beta = runs
        stop(alpha.process)
        cleanup.settle(f"run {first.lane_id}")
        control.down(first)
        cleanup.settle(f"lane {first.lane_id}")
        try:
            status, body = https_get(answers_by_lane[second.lane_id], ca=second.ca)
        except (OSError, ssl.SSLError, urllib.error.URLError) as failure_error:
            raise ScenarioFailure("lane beta stopped serving when lane alpha was taken down", str(failure_error)) from failure_error
        if status != 200 or json.loads(body).get("message") != "hello world":
            raise ScenarioFailure("lane beta stopped serving when lane alpha was taken down", body)
        if answers(answers_by_lane[first.lane_id], timeout=2):
            raise ScenarioFailure("lane alpha's listener still answers after its lane was taken down")
        # Taking lane beta down leaves nothing serving.
        stop(beta.process)
        cleanup.settle(f"run {second.lane_id}")
        control.down(second)
        cleanup.settle(f"lane {second.lane_id}")
        if answers(answers_by_lane[second.lane_id], timeout=2):
            raise ScenarioFailure("lane beta's listener still answers after its lane was taken down")
        return {
            "lanes": [first.lane_id, second.lane_id],
            "blocks": [f"{first.first}-{first.last}", f"{second.first}-{second.last}"],
            "hostnames": [*first.hostnames, *second.hostnames],
            "served": answers_by_lane,
            "proved": [
                "two lanes served at their own host names over their own CA",
                "each lane's CA failed the other lane's certificate while its own CA answered before and after",
                "the lanes' ports, host names and state directories are disjoint",
                "plan previewed each lane's TLS run, accepting its own name and refusing the other lane's",
                "the run was refused another lane's name with every lane named",
                "taking one lane down left the other serving",
            ],
        }
    except ScenarioFailure as failed:
        failure = failed
        raise
    finally:
        teardown_failures = cleanup.unwind()
        message = "; ".join(teardown_failures)
        if message:
            if failure is not None:
                failure.message = f"{failure.message}; teardown: {message}"
                failure.output = f"{failure.output}\n{message}".strip()
            else:
                raise ScenarioFailure(f"teardown failed: {message}")


def _part_b(control: Runner, log_dir: Path, *, span: tuple[int, int], token: str, commit: str, tree: str,
            directory: Path) -> dict:
    """A joined peer: mapped into the lane's runs, published, reached, and withdrawn."""
    base = port_blocks(span, TWO_ROLE_PORT_BLOCK, 1)[0]
    lane: Lane | None = None
    peer: Run | None = None
    first_run: Run | None = None
    cleanup = Unwinder()
    failure: ScenarioFailure | None = None
    try:
        lane = control.up(lane_identifier("lane-gamma", token), ["first", "peer"], port_base=base,
                          block=TWO_ROLE_PORT_BLOCK)
        cleanup.add(f"lane {lane.lane_id}", lambda lane=lane: control.down(lane))
        _blocks([lane], span, label="part b")
        control.admit(lane)
        # Two roles in one lane hold two listeners, so each run takes its own block
        # inside the lane's.
        peer_port_base, first_port_base = lane.first, lane.first + LANE_PORT_BLOCK
        if first_port_base + LANE_PORT_BLOCK - 1 > lane.last:
            raise ScenarioFailure(f"the lane's block {lane.first}-{lane.last} cannot hold two listeners")
        # The peer joins the lane and publishes the address that names it.
        peer = control.start(lane, "peer", log_dir=log_dir, tag="peer", port_base=peer_port_base)
        cleanup.add("run peer", lambda peer=peer: stop(peer.process))
        _served_inside(peer, lane, label="part b peer")
        published_peer = control.publish(lane, "peer", peer.port, commit, tree)
        if published_peer["address"] != f"https://{lane.host('peer')}:{peer.port}":
            raise ScenarioFailure(f"the peer's published address is {published_peer['address']!r}",
                                  json.dumps(published_peer))
        # A run that joins the lane maps the lane's published host names into its
        # function containers, so the peer's name is one the joined run resolves.
        preview = control.plan(lane, role="first", port_base=first_port_base, tls_host=lane.host("first"),
                               data_dir=directory / "state")
        _require(preview, "plan for the joined run")
        first_run = control.start(lane, "first", log_dir=log_dir, tag="first", port_base=first_port_base)
        cleanup.add("run first", lambda first_run=first_run: stop(first_run.process))
        _served_inside(first_run, lane, label="part b first")
        mapped = first_run.log_path.read_text(encoding="utf-8", errors="replace")
        if lane.host("peer") not in mapped:
            raise ScenarioFailure(
                f"the joined run did not map the peer's lane host name {lane.host('peer')}", mapped
            )
        # The log says the runner applied the mapping; the containers' own creation
        # config says the mapping reached them, which is what a call from inside one
        # would resolve. Both are required, and neither is a request made from inside.
        container_evidence = control.container_mapping(first_run, lane.host("peer"))
        status, body = https_get(peer.url, ca=lane.ca)
        if status != 200 or json.loads(body).get("message") != "hello world":
            raise ScenarioFailure("the peer did not answer at its lane host name", body)
        published_first = control.publish(lane, "first", first_run.port, commit, tree)

        # The peer is stopped by what started it, and its address is withdrawn from a
        # separate process; the first role's address stands.
        stop(peer.process)
        cleanup.settle("run peer")
        withdrawn = _require(
            control.withdraw(lane, "peer", commit, tree),
            "lane role withdraw peer",
        )
        resolve_after = control.resolve(lane, "peer")
        if resolve_after.returncode == 0:
            raise ScenarioFailure("the withdrawn role still resolves", resolve_after.stdout + resolve_after.stderr)
        listed = [address["role"] for address in control.roles(lane)]
        if "peer" in listed:
            raise ScenarioFailure(f"lane role list still names the withdrawn role: {listed}")
        if "first" not in listed:
            raise ScenarioFailure(f"lane role list lost the first role: {listed}")
        if control.resolve(lane, "first").returncode != 0:
            raise ScenarioFailure("the first role's address was withdrawn with the peer's")
        # A withdrawal that does not name the recorded tree is refused, printing it.
        wrong = control.withdraw(lane, "first", commit, "0" * 40)
        if wrong.returncode == 0:
            raise ScenarioFailure("a withdrawal with a different tree was accepted")
        recorded = wrong.stdout + wrong.stderr
        for needle in (commit, tree):
            if needle not in recorded:
                raise ScenarioFailure(f"the refusal does not print the recorded {needle}", recorded)
        return {
            "lane": lane.lane_id,
            "hostnames": lane.hostnames,
            "block": f"{lane.first}-{lane.last}",
            "peer": {"address": published_peer["address"], "withdrawn": withdrawn.strip()},
            "first": {"address": published_first["address"]},
            "container_evidence": container_evidence,
            "proved": [
                "a joined peer published its address with the commit and tree that serve it",
                "the joined run's containers were created with the peer's lane host name mapped in "
                f"({container_evidence}), which is what a call from inside one resolves",
                "the peer answered at its lane host name over the lane's CA, requested from this host",
                "no request was made from inside a function container: that is what this part does "
                "not claim",
                "the peer's address was withdrawn from a separate process",
                "the first role's address was still published afterwards",
                "a withdrawal naming another tree was refused and printed the record",
            ],
        }
    except ScenarioFailure as failed:
        failure = failed
        raise
    finally:
        teardown_failures = cleanup.unwind()
        message = "; ".join(teardown_failures)
        if message:
            if failure is not None:
                failure.message = f"{failure.message}; teardown: {message}"
                failure.output = f"{failure.output}\n{message}".strip()
            else:
                raise ScenarioFailure(f"teardown failed: {message}")


# --- entrypoints -------------------------------------------------------------


def ensure_runner() -> Path:
    """Build (or reuse) the runner this checkout's harness owns."""
    sys.path.insert(0, str(HARNESS_DIR))
    import docker_daemon  # noqa: PLC0415 - a harness helper, imported where it is used

    return docker_daemon.ensure_local_runner(ROOT)


def ensure_app() -> None:
    """Install the example's CDK dependencies when its local CLI is missing."""
    directory = ROOT / APP
    if (directory / "node_modules" / ".bin" / "cdk").exists():
        return
    print(f"  ... installing {APP} dependencies (npm ci)", flush=True)
    subprocess.run(["npm", "ci", "--ignore-scripts"], cwd=str(directory), check=True)


def self_test() -> int:
    """Run this scenario's unit tests: the harness self-test file's own class."""
    sys.path.insert(0, str(HARNESS_DIR))
    import unittest  # noqa: PLC0415 - only the self-test needs it

    import test_examples_local as selftest  # noqa: PLC0415 - the harness's self-test module

    suite = unittest.TestLoader().loadTestsFromTestCase(selftest.LaneHostNamesTests)
    return 0 if unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful() else 1


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Two lanes, served at their own host names")
    parser.add_argument("--part", choices=("a", "b", "both"), default="both", help="which part to run")
    parser.add_argument("--runner", default=None, help="the apptheory-local binary (default: build from this checkout)")
    parser.add_argument("--lane-root", default=None,
                        help="the lanes registry to use (default: the runner's own, the daemon's one registry)")
    parser.add_argument("--port-span", default=None,
                        help="the ports this run may use, low-high (default: the profile's range)")
    parser.add_argument("--keep", action="store_true", help="keep this run's own directory after the run")
    parser.add_argument("--verbose", action="store_true", help="print every runner command")
    parser.add_argument("--self-test", action="store_true", help="run this scenario's unit tests")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    runner = Path(args.runner) if args.runner else ensure_runner()
    ensure_app()
    lane_root = Path(args.lane_root) if args.lane_root else None
    span = port_range()
    if args.port_span:
        low, high = args.port_span.split("-", 1)
        span = (int(low), int(high))
    parts = "ab" if args.part == "both" else args.part
    try:
        summary = run_scenario(runner=runner, lane_root=lane_root, parts=parts, verbose=args.verbose,
                               port_span=span, keep=args.keep)
    except ScenarioFailure as failure:
        print(f"lane-host-names: FAIL ({failure.message})", file=sys.stderr)
        if failure.output.strip():
            for line in failure.output.strip().splitlines()[-40:]:
                print(f"    | {line}", file=sys.stderr)
        return 1
    if args.keep:
        print(f"run directory kept at {summary['run_directory']}", file=sys.stderr)
    print(f"lane-host-names: PASS ({summary['seconds']:.0f}s, registry {summary['lane_root']})")
    for line in summary["proved"]:
        print(f"  - {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
