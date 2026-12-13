#!/usr/bin/env python3
"""A two-lane example: a run serves its lane's own host names, and a role address is withdrawn.

The fix this scenario proves is the runner's: a run joined to a lane was refused its
lane's own ``<role>.<lane>.localhost`` name, so no application could run in a lane at
all. Everything here goes through entrypoints that already exist — ``lane up``,
``lane admit``, ``lane role publish``, ``lane role withdraw``, ``plan`` and ``run`` —
and every name it uses is synthetic: no application, role, address, port, command or
memory figure is named anywhere in it.

Part A — two lanes at once. Two lanes are allocated with runner-allocated port blocks,
each declares a role, both are admitted, and the same small existing entrypoint runs in
each with ``--tls --tls-host <role>.<lane>.localhost``. For each lane an HTTPS client
that trusts only that lane's CA gets the app's answer at the lane's own name, with the
name resolved by the operating system; each lane's CA does not verify the other lane's
leaf; the two lanes' ports, host names and state directories are disjoint; and taking
one lane down leaves the other serving.

Part B — a joined peer. In one lane a second role joins, publishes its address with a
commit and tree, and a run that joins the lane maps that lane host name into its
function containers and is reached at it. The peer is then stopped by what started it,
its address is withdrawn from a separate process, and the first role's address is still
published.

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
import shutil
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

ROOT = Path(__file__).resolve().parents[2]
HARNESS_DIR = Path(__file__).resolve().parent
PROFILE = HARNESS_DIR / "examples-local.json"
APP = "examples/cdk/hello-world"
APP_CONTEXT = ("lang", "go")
READY = "local-run: ready"
SERVING_RE = re.compile(r"^serving httpv2 \S+ at (?P<url>https?://\S+)$", re.MULTILINE)
DEFAULT_TIMEOUT = 900
# How many ports one lane's block holds here: one public listener, the runner's own
# surfaces, and room for a second listener without reaching another block.
LANE_PORT_BLOCK = 12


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


# --- pure helpers the self-test pins -----------------------------------------


def lane_host_name(lane_id: str, role: str) -> str:
    """The one host name form a lane owns: <role>.<lane>.localhost."""
    return f"{role}.{lane_id}.localhost"


def parse_serving_url(text: str) -> str:
    """The first HTTPS URL a run's output reported for its HTTP API v2 surface."""
    for match in SERVING_RE.finditer(text):
        url = match.group("url")
        if url.startswith("https://"):
            return url
    raise ScenarioFailure("the run reported no https listener", text)


def port_is_free(port: int) -> bool:
    """Whether a loopback listener can bind port right now."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
        except OSError:
            return False
    return True


def free_span(low: int, high: int, span: int) -> int:
    """The first base port in [low, high] whose whole span can be bound now."""
    for base in range(low, high - span + 2):
        if all(port_is_free(port) for port in range(base, base + span)):
            return base
    raise ScenarioFailure(
        f"no free span of {span} ports inside {low}-{high}: the runner cannot allocate "
        "a block this checkout's lease covers, and neither range is widened here"
    )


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

    The document may be an object or an array, so the first of either bracket
    starts it; a command that prints nothing parseable is a failure, not an empty
    result.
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
    """The runner's own commands, with the lane root every call shares."""

    def __init__(self, binary: Path, *, env: dict, lane_root: Path, verbose: bool = False) -> None:
        self.binary = Path(binary)
        self.env = env
        self.lane_root = Path(lane_root)
        self.verbose = verbose

    def _argv(self, *args: str) -> list[str]:
        return [str(self.binary), *args, "--lane-root", str(self.lane_root)]

    def command(self, *args: str, label: str, timeout: int = DEFAULT_TIMEOUT) -> subprocess.CompletedProcess:
        argv = self._argv(*args)
        if self.verbose:
            print(f"    $ {' '.join(argv)}", flush=True)
        return _run(argv, env=self.env, timeout=timeout)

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

    def plan(self, lane: Lane, *, role: str, port_base: int | None = None) -> str:
        """Preview, inside the lane, exactly the run: the same arguments, no --tls."""
        base = lane.port_base if port_base is None else port_base
        return _require(
            self.command(
                "plan", "--app", APP, "-c", f"{APP_CONTEXT[0]}={APP_CONTEXT[1]}",
                "--profile", str(PROFILE), "--port-base", str(base),
                "--lane", lane.lane_id,
                label=f"plan in {lane.lane_id}",
            ),
            f"plan in {lane.lane_id}",
        )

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
        except ScenarioFailure:
            stop(process)
            raise
        finally:
            log.close()
        return Run(process=process, log_path=log_path, url=url, lane=lane, role=role, name_prefix=name_prefix)

    def _wait_ready(self, process: subprocess.Popen, log_path: Path, seconds: int = 600) -> str:
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            text = log_path.read_text(encoding="utf-8", errors="replace")
            if process.poll() is not None:
                raise ScenarioFailure(
                    f"the run exited before it was ready (code {process.returncode})", text
                )
            if READY in text:
                return parse_serving_url(text)
            time.sleep(0.25)
        raise ScenarioFailure("the run did not become ready", log_path.read_text(encoding="utf-8", errors="replace"))


def stop(process: subprocess.Popen, seconds: float = 120) -> int:
    """Stop one process this scenario started, and wait for it."""
    if process.poll() is None:
        process.terminate()
    deadline = time.monotonic() + seconds
    while process.poll() is None and time.monotonic() < deadline:
        time.sleep(0.2)
    if process.poll() is None:
        process.kill()
        process.wait(timeout=30)
    return process.returncode or 0


# --- HTTP, with one lane's CA and nothing else -------------------------------


def https_get(url: str, *, ca: Path, timeout: float = 30) -> tuple[int, str]:
    """GET one lane URL trusting exactly one CA file, verifying the name."""
    context = ssl.create_default_context(cafile=str(ca))
    context.check_hostname = True
    context.verify_mode = ssl.CERT_REQUIRED
    request = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(request, context=context, timeout=timeout) as response:
        return response.status, response.read().decode("utf-8", "replace")


def verify_fails(url: str, *, ca: Path, timeout: float = 30) -> bool:
    """Whether the client refuses url under this CA: the CA does not verify that leaf."""
    try:
        https_get(url, ca=ca, timeout=timeout)
    except (ssl.SSLError, urllib.error.URLError, ssl.CertificateError):
        return True
    return False


def answers(url: str, *, timeout: float = 5) -> bool:
    """Whether a TCP connection to url's listener is accepted at all."""
    parsed = urllib.parse.urlsplit(url)
    try:
        with socket.create_connection((parsed.hostname or "", parsed.port or 0), timeout=timeout):
            return True
    except OSError:
        return False


# --- the scenario ------------------------------------------------------------


def _git_identity() -> tuple[str, str]:
    """The commit and tree this checkout is at: what a published address names."""
    def read(*args: str) -> str:
        result = subprocess.run(["git", *args], cwd=str(ROOT), capture_output=True, text=True)
        value = result.stdout.strip()
        return value if result.returncode == 0 and len(value) == 40 else ""

    return read("rev-parse", "HEAD"), read("rev-parse", "HEAD^{tree}")


def scratch_lane_root(prefix: str = "lane-host-names") -> Path:
    """A uniquely named lane root under the cache directory this harness owns."""
    parent = Path.home() / ".cache" / "apptheory-examples-local" / prefix
    parent.mkdir(parents=True, exist_ok=True)
    directory = parent / f"run-{os.getpid()}-{int(time.time() * 1000)}"
    directory.mkdir(parents=True, exist_ok=False)
    return directory


def port_range() -> tuple[int, int]:
    """The profile's port range: the block a lane asks for lies inside it."""
    profile = json.loads(PROFILE.read_text(encoding="utf-8"))["profile"]
    ports = profile["ports"]
    return int(ports["first"]), int(ports["last"])


def run_scenario(
    *,
    runner: Path,
    env: dict | None = None,
    lane_root: Path | None = None,
    parts: str = "ab",
    verbose: bool = False,
) -> dict:
    """Run the scenario and return what it proved; raises ScenarioFailure on a gap."""
    environment = dict(env if env is not None else os.environ)
    root = Path(lane_root) if lane_root is not None else scratch_lane_root()
    log_dir = root / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    control = Runner(runner, env=environment, lane_root=root / "lanes", verbose=verbose)
    low, high = port_range()
    commit, tree = _git_identity()
    summary: dict = {"lane_root": str(root), "port_range": [low, high], "parts": [], "proved": []}
    started = time.monotonic()
    try:
        if "a" in parts:
            summary["parts"].append("a")
            summary["part_a"] = _part_a(control, log_dir, low=low, high=high)
            summary["proved"].extend(summary["part_a"]["proved"])
        if "b" in parts:
            summary["parts"].append("b")
            summary["part_b"] = _part_b(control, log_dir, low=low, high=high, commit=commit, tree=tree)
            summary["proved"].extend(summary["part_b"]["proved"])
    finally:
        summary["seconds"] = round(time.monotonic() - started, 1)
        summary["summary"] = (
            f"{len(summary['proved'])} assertions in {summary['seconds']:.0f}s "
            f"(parts {', '.join(summary['parts']) or 'none'}): "
            + "; ".join(summary["proved"])
        )
    return summary


def _part_a(control: Runner, log_dir: Path, *, low: int, high: int) -> dict:
    """Two lanes at once, each serving at its own host names over its own CA."""
    span = LANE_PORT_BLOCK + 1
    first_base = free_span(low, high, span)
    second_base = free_span(first_base + span, high, span)
    first = control.up("lane-alpha", ["app"], port_base=first_base)
    started: list[Run] = []
    try:
        second = control.up("lane-beta", ["app"], port_base=second_base)
    except ScenarioFailure:
        control.down(first)
        raise
    try:
        # Disjoint: the two lanes share no port, no host name and no state directory.
        if first.first <= second.last and second.first <= first.last:
            raise ScenarioFailure(f"the two lane blocks overlap: {first.first}-{first.last} and {second.first}-{second.last}")
        if not disjoint([*first.hostnames, *second.hostnames]):
            raise ScenarioFailure(f"the two lanes share a host name: {first.hostnames} / {second.hostnames}")
        if first.state_dir == second.state_dir:
            raise ScenarioFailure(f"the two lanes share a state directory: {first.state_dir}")

        control.admit(first)
        control.admit(second)
        # plan previews, inside each lane, exactly what is then run.
        control.plan(first, role="app")
        control.plan(second, role="app")

        runs = [
            control.start(first, "app", log_dir=log_dir, tag="lane-alpha", port_base=first.port_base),
            control.start(second, "app", log_dir=log_dir, tag="lane-beta", port_base=second.port_base),
        ]
        started.extend(runs)
        answers_by_lane = {}
        for run, lane in ((runs[0], first), (runs[1], second)):
            if run.host != lane_host_name(lane.lane_id, "app"):
                raise ScenarioFailure(f"the run reported {run.host!r}, want the lane host name")
            try:
                status, body = https_get(run.url, ca=lane.ca)
            except (OSError, ssl.SSLError, urllib.error.URLError) as failure:
                raise ScenarioFailure(f"{lane.lane_id} did not answer at {run.url}", str(failure)) from failure
            if status != 200 or json.loads(body).get("message") != "hello world":
                raise ScenarioFailure(f"{lane.lane_id} did not answer at {run.url}", body)
            answers_by_lane[lane.lane_id] = run.url
        # Each lane's CA does not verify the other lane's leaf.
        if not verify_fails(runs[0].url, ca=second.ca):
            raise ScenarioFailure("lane beta's CA verified lane alpha's leaf")
        if not verify_fails(runs[1].url, ca=first.ca):
            raise ScenarioFailure("lane alpha's CA verified lane beta's leaf")

        # Taking lane alpha down leaves lane beta serving, and alpha's own name stops
        # answering: only alpha's run is stopped, then only alpha's lane is removed.
        alpha, beta = runs
        stop(alpha.process)
        started.remove(alpha)
        control.down(first)
        try:
            status, body = https_get(answers_by_lane[second.lane_id], ca=second.ca)
        except (OSError, ssl.SSLError, urllib.error.URLError) as failure:
            raise ScenarioFailure("lane beta stopped serving when lane alpha was taken down", str(failure)) from failure
        if status != 200 or json.loads(body).get("message") != "hello world":
            raise ScenarioFailure("lane beta stopped serving when lane alpha was taken down", body)
        if answers(answers_by_lane[first.lane_id], timeout=2):
            raise ScenarioFailure("lane alpha's listener still answers after its lane was taken down")
        # Taking lane beta down leaves nothing serving.
        stop(beta.process)
        started.remove(beta)
        control.down(second)
        if answers(answers_by_lane[second.lane_id], timeout=2):
            raise ScenarioFailure("lane beta's listener still answers after its lane was taken down")
        return {
            "lanes": [first.lane_id, second.lane_id],
            "blocks": [f"{first.first}-{first.last}", f"{second.first}-{second.last}"],
            "hostnames": [*first.hostnames, *second.hostnames],
            "served": answers_by_lane,
            "proved": [
                "two lanes served at their own host names over their own CA",
                "each lane's CA refused the other lane's leaf",
                "the lanes' ports, host names and state directories are disjoint",
                "taking one lane down left the other serving",
            ],
        }
    finally:
        for run in started:
            stop(run.process)
        for lane in (first,):
            try:
                control.down(lane)
            except ScenarioFailure:
                pass


def _part_b(control: Runner, log_dir: Path, *, low: int, high: int, commit: str, tree: str) -> dict:
    """A joined peer: mapped into the lane's runs, published, reached, and withdrawn."""
    span = LANE_PORT_BLOCK + 1
    base = free_span(low, high, span)
    lane = control.up("lane-gamma", ["first", "peer"], port_base=base)
    peer: Run | None = None
    first_run: Run | None = None
    try:
        control.admit(lane)
        # Two roles in one lane hold two listeners, so each run takes its own ports
        # inside the lane's block: one role per port.
        peer_port_base = lane.port_base
        first_port_base = lane.port_base + 4
        if first_port_base + 4 > lane.last:
            raise ScenarioFailure(
                f"the lane's block {lane.first}-{lane.last} cannot hold two listeners"
            )
        # The peer joins the lane and publishes the address that names it.
        peer = control.start(lane, "peer", log_dir=log_dir, tag="peer", port_base=peer_port_base)
        published_peer = control.publish(lane, "peer", peer.port, commit, tree)
        if published_peer["address"] != f"https://{lane.host('peer')}:{peer.port}":
            raise ScenarioFailure(f"the peer's published address is {published_peer['address']!r}", json.dumps(published_peer))
        # A run that joins the lane maps the lane's published host names into its
        # function containers, so the peer is reached at the lane's own name.
        control.plan(lane, role="first", port_base=first_port_base)
        first_run = control.start(lane, "first", log_dir=log_dir, tag="first", port_base=first_port_base)
        mapped = first_run.log_path.read_text(encoding="utf-8", errors="replace")
        if lane.host("peer") not in mapped:
            raise ScenarioFailure(
                f"the first run did not map the peer's lane host name {lane.host('peer')}", mapped
            )
        try:
            status, body = https_get(peer.url, ca=lane.ca)
        except (OSError, ssl.SSLError, urllib.error.URLError) as failure:
            raise ScenarioFailure("the peer did not answer at its lane host name", str(failure)) from failure
        if status != 200 or json.loads(body).get("message") != "hello world":
            raise ScenarioFailure("the peer did not answer at its lane host name", body)
        published_first = control.publish(lane, "first", first_run.port, commit, tree)

        # The peer is stopped by what started it, and its address is withdrawn from a
        # separate process; the first role's address stands.
        stop(peer.process)
        peer_stopped = True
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
            "peer": {"address": published_peer["address"], "withdrawn": withdrawn.strip()},
            "first": {"address": published_first["address"]},
            "proved": [
                "a joined peer was mapped into the lane's runs and reached at its lane host name",
                "the peer's address was withdrawn from a separate process",
                "the first role's address was still published afterwards",
                "a withdrawal naming another tree was refused and printed the record",
            ],
        }
    finally:
        if peer is not None:
            stop(peer.process)
        if first_run is not None:
            stop(first_run.process)
        try:
            control.down(lane)
        except ScenarioFailure:
            pass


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
    parser.add_argument("--lane-root", default=None, help="the lane root to use (default: a new one under the cache)")
    parser.add_argument("--keep", action="store_true", help="keep the lane root after the run")
    parser.add_argument("--verbose", action="store_true", help="print every runner command")
    parser.add_argument("--self-test", action="store_true", help="run this scenario's unit tests")
    args = parser.parse_args(argv)
    if args.self_test:
        return self_test()
    runner = Path(args.runner) if args.runner else ensure_runner()
    ensure_app()
    lane_root = Path(args.lane_root) if args.lane_root else scratch_lane_root()
    parts = "ab" if args.part == "both" else args.part
    try:
        summary = run_scenario(runner=runner, lane_root=lane_root, parts=parts, verbose=args.verbose)
    except ScenarioFailure as failure:
        print(f"lane-host-names: FAIL ({failure.message})", file=sys.stderr)
        if failure.output.strip():
            for line in failure.output.strip().splitlines()[-40:]:
                print(f"    | {line}", file=sys.stderr)
        return 1
    finally:
        if args.keep:
            print(f"lane root kept at {lane_root}", file=sys.stderr)
        else:
            shutil.rmtree(lane_root, ignore_errors=True)
    print(f"lane-host-names: PASS ({summary['seconds']:.0f}s)")
    for line in summary["proved"]:
        print(f"  - {line}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
