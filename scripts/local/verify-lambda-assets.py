#!/usr/bin/env python3
"""Prove the CDK TypeScript/Python Lambda assets load in the official runtime.

``scripts/verify-cdk-synth.sh`` proves the templates are deterministic; this
script proves the *code* those templates deploy actually runs. It synthesizes
the hello-world TypeScript and Python stacks and the multilang TypeScript and
Python assets, finds the asset directories CDK produced, and invokes each one in
the official Lambda runtime image (``public.ecr.aws/lambda/nodejs:24`` /
``python:3.14``, both of which embed the Runtime Interface Emulator).

Running the built asset, not an in-process import, is the point: LOCAL-A0 found
that the staged TypeScript assets shipped only ``ts/dist`` and failed at init in
a clean runtime with ``ERR_MODULE_NOT_FOUND`` for
``@theory-cloud/tabletheory-ts``. An in-process test that resolves modules from
the checkout cannot see that failure.

Every container and the scratch synthesis tree live under ``$HOME`` (the
Docker/colima share) and are removed afterwards. Nothing here contacts AWS:
the images and the local Docker daemon are the only dependencies.

The script is runnable standalone on a fresh checkout: when the ``cdk/`` or
``ts/`` dependency trees the examples link against are missing, it installs
them with ``npm ci`` (the same prerequisite the synth gate provisions) and
prints what it is doing. A Docker daemon is always required.
"""

from __future__ import annotations

import argparse
import hashlib
import http.client
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from cleanup_safety import UnsafeCleanup, owned_root, owned_work_root, remove_tree  # noqa: E402
import docker_daemon  # noqa: E402  (a script sibling next to this file)

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_WORK = Path.home() / ".cache" / "apptheory-lambda-assets"
# The work root the run resolved from --work-dir. `synthesize` runs inside a
# loop, so the proven root is carried here instead of being re-derived from an
# unproven value.
WORK_ROOT: list[Path] = [DEFAULT_WORK]


def resolve_work_root(raw: Path) -> Path:
    """Prove `--work-dir` is a directory this script owns before using it.

    The default (`$HOME/.cache/apptheory-lambda-assets`) is the documented owned
    root; an override is held to the same proof a delete needs, and the checkout
    is protected because synthesized assets must never land in it.
    """
    return owned_work_root(raw, label="work directory", protect=(ROOT,))


SYNTH_TIMEOUT = 900
INVOKE_TIMEOUT = 120
READY_TIMEOUT = 120
INVOCATION_PATH = "/2015-03-31/functions/function/invocations"


@dataclass(frozen=True)
class AssetCase:
    name: str
    example: str
    language: str
    synth_args: tuple[str, ...]
    asset_marker: str
    path: str
    expected: dict
    environment: dict


CASES: tuple[AssetCase, ...] = (
    AssetCase(
        name="hello-world-ts",
        example="examples/cdk/hello-world",
        language="ts",
        synth_args=("-c", "lang=ts"),
        asset_marker="vendor/apptheory/index.js",
        path="/hello/AppTheory",
        expected={"message": "hello AppTheory", "runtime": "ts"},
        environment={"APPTHEORY_HELLO_LANG": "ts", "APPTHEORY_TIER": "p2"},
    ),
    AssetCase(
        name="hello-world-py",
        example="examples/cdk/hello-world",
        language="py",
        synth_args=("-c", "lang=py"),
        asset_marker="apptheory/__init__.py",
        path="/hello/AppTheory",
        expected={"message": "hello AppTheory", "runtime": "py"},
        environment={"APPTHEORY_HELLO_LANG": "py", "APPTHEORY_TIER": "p2"},
    ),
    AssetCase(
        name="multilang-ts",
        example="examples/cdk/multilang",
        language="ts",
        synth_args=(),
        asset_marker="vendor/apptheory/index.js",
        path="/",
        expected={"ok": True, "lang": "ts"},
        environment={
            "APPTHEORY_LANG": "ts",
            "APPTHEORY_TIER": "p2",
            "APPTHEORY_DEMO_NAME": "apptheory-multilang",
        },
    ),
    AssetCase(
        name="multilang-py",
        example="examples/cdk/multilang",
        language="py",
        synth_args=(),
        asset_marker="apptheory/__init__.py",
        path="/",
        expected={"ok": True, "lang": "py"},
        environment={
            "APPTHEORY_LANG": "py",
            "APPTHEORY_TIER": "p2",
            "APPTHEORY_DEMO_NAME": "apptheory-multilang",
        },
    ),
)

IMAGES = {
    "ts": "public.ecr.aws/lambda/nodejs:24",
    "py": "public.ecr.aws/lambda/python:3.14",
}


class AssetFailure(Exception):
    def __init__(self, message: str, output: str = "") -> None:
        super().__init__(message)
        self.message = message
        self.output = output


def run(argv: list[str], *, cwd: Path | None = None, env: dict | None = None, timeout: int) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            argv,
            cwd=str(cwd or ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise AssetFailure(f"{argv[0]} is not available: {exc}") from exc
    except subprocess.TimeoutExpired as exc:
        output = "\n".join(
            part.decode("utf-8", "replace") if isinstance(part, bytes) else part
            for part in (exc.stdout, exc.stderr)
            if part
        )
        raise AssetFailure(f"timed out after {timeout}s: {' '.join(argv)}", output) from exc


def combined(result: subprocess.CompletedProcess) -> str:
    return "\n".join(part for part in (result.stdout, result.stderr) if part)


def synth_env() -> dict:
    """Dummy, endpoint-free AWS surface for every synthesis child."""
    env = {key: value for key, value in os.environ.items() if not key.startswith("AWS_")}
    for key in ("CDK_DEFAULT_ACCOUNT", "CDK_DEFAULT_REGION", "CDK_CONTEXT_JSON", "CDK_OUTDIR"):
        env.pop(key, None)
    env.update(
        {
            "AWS_REGION": "us-east-1",
            "AWS_DEFAULT_REGION": "us-east-1",
            "AWS_ACCESS_KEY_ID": "dummy",
            "AWS_SECRET_ACCESS_KEY": "dummy",
            "AWS_EC2_METADATA_DISABLED": "true",
            "AWS_CONFIG_FILE": os.devnull,
            "AWS_SHARED_CREDENTIALS_FILE": os.devnull,
        }
    )
    return env


def npm_ci(project_dir: Path) -> None:
    print(f"  ... installing {project_dir.relative_to(ROOT)} dependencies (npm ci)")
    result = run(
        ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"],
        cwd=project_dir,
        timeout=1800,
    )
    if result.returncode != 0:
        raise AssetFailure(
            f"npm ci failed for {project_dir.relative_to(ROOT)}; the CDK examples need this dependency tree "
            "before they can be synthesized (run `make examples-local` or `scripts/verify-cdk-synth.sh` "
            "to provision it)",
            combined(result),
        )


def ensure_cdk_dependencies() -> None:
    """Install the cdk/ tree the examples link against, when it is missing."""
    cdk_dir = ROOT / "cdk"
    if not cdk_dir.is_dir():
        raise AssetFailure(f"missing {cdk_dir}; run this script from an AppTheory checkout")
    complete = (cdk_dir / "node_modules" / "constructs" / "package.json").is_file() and (
        cdk_dir / "node_modules" / "aws-cdk-lib" / "package.json"
    ).is_file()
    if complete:
        return
    npm_ci(cdk_dir)
    if not (cdk_dir / "node_modules" / "constructs" / "package.json").is_file():
        raise AssetFailure(
            "cdk/node_modules is still incomplete after npm ci (missing constructs); "
            "run `cd cdk && npm ci --ignore-scripts` and retry"
        )


def ensure_ts_dependencies() -> None:
    """Install the ts/ tree whose dist and dependency closure the assets vendor."""
    ts_dir = ROOT / "ts"
    if not ts_dir.is_dir():
        raise AssetFailure(f"missing {ts_dir}; run this script from an AppTheory checkout")
    marker = ts_dir / "node_modules" / "@theory-cloud" / "tabletheory-ts" / "package.json"
    if marker.is_file():
        return
    npm_ci(ts_dir)
    if not marker.is_file():
        raise AssetFailure(
            "ts/node_modules is still incomplete after npm ci (missing @theory-cloud/tabletheory-ts); "
            "run `cd ts && npm ci --ignore-scripts` and retry"
        )


def ensure_example_dependencies(example_dir: Path) -> None:
    cdk = example_dir / "node_modules" / ".bin" / "cdk"
    if cdk.is_file():
        return
    if not example_dir.is_dir():
        raise AssetFailure(
            f"example directory is missing: {example_dir.relative_to(ROOT)} "
            "(run this script from the AppTheory checkout root)"
        )
    npm_ci(example_dir)
    if not cdk.is_file():
        raise AssetFailure(f"cdk CLI is still missing after npm ci: {cdk}")


def synthesize(case: AssetCase, out_dir: Path) -> Path:
    example_dir = ROOT / case.example
    ensure_example_dependencies(example_dir)
    remove_tree(out_dir, WORK_ROOT[0], label=f"{case.name} synthesis output")
    out_dir.mkdir(parents=True, exist_ok=True)
    result = run(
        [
            str(example_dir / "node_modules" / ".bin" / "cdk"),
            "synth",
            *case.synth_args,
            "--quiet",
            "--no-notices",
            "--no-version-reporting",
            "-o",
            str(out_dir),
        ],
        cwd=example_dir,
        env=synth_env(),
        timeout=SYNTH_TIMEOUT,
    )
    if result.returncode != 0:
        raise AssetFailure(f"cdk synth failed for {case.name}", combined(result))

    candidates = sorted(
        directory
        for directory in out_dir.glob("asset.*")
        if directory.is_dir() and (directory / case.asset_marker).is_file()
    )
    if len(candidates) != 1:
        raise AssetFailure(
            f"{case.name}: expected exactly one asset containing {case.asset_marker}, found {len(candidates)}"
        )
    return candidates[0]


def event_body(case: AssetCase) -> bytes:
    payload = {
        "version": "2.0",
        "routeKey": f"GET {case.path}",
        "rawPath": case.path,
        "rawQueryString": "",
        "headers": {"host": "127.0.0.1"},
        "requestContext": {
            "http": {
                "method": "GET",
                "path": case.path,
                "protocol": "HTTP/1.1",
                "sourceIp": "127.0.0.1",
            },
            "requestId": f"lambda-assets-{case.name}",
            "stage": "$default",
        },
        "isBase64Encoded": False,
    }
    return json.dumps(payload).encode("utf-8")


def container_name(case: AssetCase, checkout: str) -> str:
    return f"apptheory-lambda-assets-{checkout}-{case.name}"


# The same label and owner marker the examples harness puts on everything it
# creates, so a container this proof leaves behind - a killed run's - can be proved
# whose it is and removed by that label and no other (Factory docs/168).
HARNESS_LABEL = "theorycloud.harness"
HARNESS_NAME = "apptheory-examples-local"
OWNER_PID_LABEL = "theorycloud.owner-pid"
OWNER_STARTED_LABEL = "theorycloud.owner-started-at"


def process_start_instant(pid: int) -> str:
    """The instant the operating system reports a process started, in UTC."""
    result = subprocess.run(
        ["ps", "-o", "lstart=", "-p", str(pid)],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "LC_ALL": "C", "LANG": "C"},
    )
    return result.stdout.strip() if result.returncode == 0 else ""


def owner_labels() -> list[str]:
    """This process's ownership of the container, as `docker --label` arguments."""
    owner = os.getpid()
    labels = {
        HARNESS_LABEL: HARNESS_NAME,
        OWNER_PID_LABEL: str(owner),
        OWNER_STARTED_LABEL: process_start_instant(owner),
    }
    return [item for key in sorted(labels) for item in ("--label", f"{key}={labels[key]}")]


def remove_container(name: str) -> None:
    subprocess.run(["docker", "rm", "-f", name], capture_output=True, text=True, check=False)


def start_container(case: AssetCase, asset: Path, name: str) -> None:
    remove_container(name)
    result = run(
        [
            "docker",
            "run",
            "-d",
            "--rm",
            "--name",
            name,
            *owner_labels(),
            "-p",
            "127.0.0.1:0:8080",
            "-v",
            f"{asset}:/var/task:ro",
            *[item for key, value in case.environment.items() for item in ("-e", f"{key}={value}")],
            IMAGES[case.language],
            "handler.handler",
        ],
        timeout=900,
    )
    if result.returncode != 0:
        raise AssetFailure(f"{case.name}: docker run failed", combined(result))


def host_port(name: str) -> int:
    result = run(
        [
            "docker",
            "inspect",
            "-f",
            '{{(index (index .NetworkSettings.Ports "8080/tcp") 0).HostPort}}',
            name,
        ],
        timeout=60,
    )
    if result.returncode != 0:
        raise AssetFailure(f"{name}: docker inspect failed", combined(result))
    try:
        return int(result.stdout.strip())
    except ValueError as exc:
        raise AssetFailure(f"{name}: unexpected published port {result.stdout.strip()!r}") from exc


# These are the ways a container that is still binding its port answers, and the
# loop below exists to retry them until READY_TIMEOUT. A reset while the response
# head is read arrives as `http.client.RemoteDisconnected` -- an HTTPException,
# not a URLError -- and used to escape this loop as a traceback, so a woken
# runtime was reported as a broken asset instead of a retried attempt.
RETRYABLE_INVOKE_ERRORS: tuple[type[BaseException], ...] = (
    urllib.error.URLError,
    TimeoutError,
    ConnectionError,
    http.client.HTTPException,
    json.JSONDecodeError,
)


def invoke(
    name: str,
    port: int,
    case: AssetCase,
    *,
    opener: Callable[..., Any] | None = None,
    monotonic: Callable[[], float] | None = None,
    sleep: Callable[[float], None] | None = None,
    log_reader: Callable[[], object] | None = None,
) -> dict:
    opener = urllib.request.urlopen if opener is None else opener
    monotonic = time.monotonic if monotonic is None else monotonic
    sleep = time.sleep if sleep is None else sleep
    log_reader = (lambda: run(["docker", "logs", name], timeout=60)) if log_reader is None else log_reader
    deadline = monotonic() + READY_TIMEOUT
    last_error = ""
    while monotonic() < deadline:
        request = urllib.request.Request(
            f"http://127.0.0.1:{port}{INVOCATION_PATH}",
            data=event_body(case),
            method="POST",
            headers={"content-type": "application/json"},
        )
        try:
            with opener(request, timeout=INVOKE_TIMEOUT) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            last_error = f"HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')}"
        except RETRYABLE_INVOKE_ERRORS as exc:
            last_error = f"{type(exc).__name__}: {exc}"
        sleep(0.5)
    raise AssetFailure(f"{case.name}: runtime never answered ({last_error})", combined(log_reader()))


def assert_invocation(case: AssetCase, result: dict) -> None:
    if "errorType" in result:
        raise AssetFailure(f"{case.name}: runtime returned {result.get('errorType')}: {result.get('errorMessage')}")
    status = result.get("statusCode")
    if status != 200:
        raise AssetFailure(f"{case.name}: statusCode {status!r}, want 200", json.dumps(result))
    body_text = result.get("body")
    if not isinstance(body_text, str):
        raise AssetFailure(f"{case.name}: body is not a string: {body_text!r}")
    body = json.loads(body_text)
    for key, expected in case.expected.items():
        if body.get(key) != expected:
            raise AssetFailure(
                f"{case.name}: body[{key!r}] is {body.get(key)!r}, want {expected!r}",
                body_text,
            )


def run_case(case: AssetCase, work_dir: Path, checkout: str, keep: bool) -> str:
    name = container_name(case, checkout)
    asset = synthesize(case, work_dir / case.name)
    try:
        start_container(case, asset, name)
        port = host_port(name)
        result = invoke(name, port, case)
        assert_invocation(case, result)
        return f"{case.name} loaded and answered {case.path} in {IMAGES[case.language]}"
    finally:
        remove_container(name)
        if not keep:
            remove_tree(work_dir / case.name, work_dir, label=f"{case.name} built asset")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run the built Lambda assets in the official runtime images")
    parser.add_argument("--work-dir", type=Path, default=DEFAULT_WORK)
    parser.add_argument("--keep", action="store_true", help="keep the synthesized assets for inspection")
    args = parser.parse_args(argv)

    # The work root is created, filled with synthesized assets and cleared again.
    # It comes from a flag, so it is proved to be a directory this script owns
    # before anything is written or removed beneath it: an empty, relative,
    # symlinked, $HOME, root, working-directory or checkout value is refused
    # (Factory docs/162).
    try:
        work_root = resolve_work_root(args.work_dir)
    except UnsafeCleanup as refusal:
        print(f"lambda-assets: FAIL (refusing --work-dir: {refusal})", file=sys.stderr)
        return 1
    WORK_ROOT[0] = work_root
    args.work_dir = work_root

    # The container daemon is selected once, by the runner, and pinned for every
    # child process this script starts. The host's own docker context is never
    # read for the decision and never changed, so the daemon that runs these
    # assets is the one the record names.
    try:
        runner = docker_daemon.ensure_local_runner(ROOT)
        daemon = docker_daemon.select(runner)
    except docker_daemon.DockerDaemonUnavailable as refusal:
        print(f"lambda-assets: FAIL ({refusal})", file=sys.stderr)
        return 1
    docker_daemon.pin(daemon)
    print(f"lambda-assets: container daemon {docker_daemon.describe(daemon)}")
    if subprocess.run(["docker", "info"], capture_output=True, text=True, check=False).returncode != 0:
        print("lambda-assets: FAIL (the selected container daemon does not answer)", file=sys.stderr)
        return 1

    checkout = hashlib.sha256(str(ROOT.resolve()).encode("utf-8")).hexdigest()[:8]
    args.work_dir.mkdir(parents=True, exist_ok=True)

    print("lambda-assets: built assets in the official Lambda runtime images")
    try:
        ensure_cdk_dependencies()
        ensure_ts_dependencies()
    except AssetFailure as failure:
        print(f"  FAIL  {failure.message}", file=sys.stderr)
        for line in failure.output.strip().splitlines()[-40:]:
            print(f"        | {line}", file=sys.stderr)
        print("lambda-assets: FAIL", file=sys.stderr)
        return 1
    staged = run(
        ["node", "examples/cdk/hello-world/handlers/ts/staged-asset.test.mjs"],
        timeout=300,
    )
    if staged.returncode != 0 or "staged-asset.test.mjs: PASS" not in staged.stdout:
        print("  FAIL  staged TypeScript asset self-test failed", file=sys.stderr)
        for line in combined(staged).strip().splitlines()[-40:]:
            print(f"        | {line}", file=sys.stderr)
        print("lambda-assets: FAIL", file=sys.stderr)
        return 1
    print("  PASS  staged TypeScript asset resolves its dependencies without the checkout")
    for case in CASES:
        try:
            detail = run_case(case, args.work_dir, checkout, args.keep)
        except AssetFailure as failure:
            print(f"  FAIL  {failure.message}", file=sys.stderr)
            if failure.output.strip():
                for line in failure.output.strip().splitlines()[-40:]:
                    print(f"        | {line}", file=sys.stderr)
            print("lambda-assets: FAIL", file=sys.stderr)
            return 1
        print(f"  PASS  {detail}")

    if not args.keep:
        # The work root is the one directory this script owns, so removing it is
        # allowed only while it is still that same proven directory and is empty.
        work_root_path = owned_root(WORK_ROOT[0])
        if work_root_path == Path(work_root_path.anchor).resolve():
            raise UnsafeCleanup(f"refusing to remove the filesystem root {work_root_path}")
        try:
            work_root_path.rmdir()
        except OSError:
            pass
    print("lambda-assets: PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
