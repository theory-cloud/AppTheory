#!/usr/bin/env python3
"""Ask the one implementation which container daemon this harness runs on.

A local harness must not depend on which docker context the last session left
active on the host, and must not fix that by changing the host's setting. It
chooses the daemon for each command it starts, and the choice is made once, by
the runner's own ``docker-profile`` subcommand (``cmd/apptheory-local``), so the
runner and the harness that drives it cannot disagree.

This module is the harness half of that: it builds the runner when the caller has
not, asks it for the selection, and pins the result in the environment of the
processes this harness starts. It states nothing about which daemon is right --
that is ``internal/localrunner/dockerprofile.go`` -- and it never runs
``docker context use``, ``colima start`` or ``colima stop``, and writes no file
outside the harness's own cache.

The record it reads is ``apptheory_local_docker_profile.v1``:

    {"schema": "apptheory_local_docker_profile.v1", "hostArch": "arm64",
     "requiredArch": "arm64", "mode": "discovered", "source": "context",
     "endpoint": "unix:///...", "serverArch": "arm64", "considered": [...]}
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
# The harness-owned cache. The examples harness builds the runner here too, so a
# checkout builds it once and every script that needs the selection reuses it.
CACHE_DIR = Path.home() / ".cache" / "apptheory-examples-local"
LOCAL_RUNNER_BIN = CACHE_DIR / "bin" / "apptheory-local"
# The variables that steer the docker CLI, in the order the CLI resolves them.
# DOCKER_HOST outranks DOCKER_CONTEXT, so pinning one form clears the other, and
# a TLS pair belonging to a different endpoint goes with it. This mirrors
# dockerSelectorVariables in internal/localrunner/dockerprofile.go.
SELECTOR_VARIABLES = ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH")
SELECTION_TIMEOUT_SECONDS = 300


class DockerDaemonUnavailable(RuntimeError):
    """The runner could not select a daemon, so nothing must run."""


def ensure_local_runner(root: Path = ROOT) -> Path:
    """Build the runner the selection comes from.

    ``go build`` rewrites the binary only when the checkout changed, so calling
    this where the harness already built the runner costs one fast no-op and
    guarantees the binary that answers is this checkout's.
    """
    LOCAL_RUNNER_BIN.parent.mkdir(parents=True, exist_ok=True)
    result = subprocess.run(
        ["go", "build", "-o", str(LOCAL_RUNNER_BIN), "./cmd/apptheory-local"],
        cwd=str(root),
        capture_output=True,
        text=True,
        check=False,
        timeout=1800,
    )
    if result.returncode != 0:
        raise DockerDaemonUnavailable(
            "building the local runner (go build ./cmd/apptheory-local) failed: "
            + (result.stderr.strip() or result.stdout.strip())
        )
    return LOCAL_RUNNER_BIN


def select(runner: Path, *, required_arch: str = "") -> dict:
    """Ask the runner which daemon this invocation uses, once.

    A refusal is raised with what the runner saw: the daemons it looked at and
    the architecture each one serves.
    """
    argv = [str(runner), "docker-profile"]
    if required_arch:
        argv.extend(["--arch", required_arch])
    try:
        result = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            check=False,
            timeout=SELECTION_TIMEOUT_SECONDS,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise DockerDaemonUnavailable(f"the local runner could not be asked for its daemon: {error}") from error
    if result.returncode != 0:
        raise DockerDaemonUnavailable(
            result.stderr.strip() or f"{' '.join(argv)} exited {result.returncode}"
        )
    try:
        profile = json.loads(result.stdout)
    except ValueError as error:
        raise DockerDaemonUnavailable(f"the runner printed no docker profile: {error}") from error
    if not isinstance(profile, dict) or not str(profile.get("endpoint") or "").strip():
        raise DockerDaemonUnavailable(f"the runner printed no endpoint: {result.stdout.strip()}")
    return profile


def pin(profile: dict, environ: dict | None = None) -> str:
    """Pin the selection in an environment dict and return the endpoint.

    ``DOCKER_HOST`` outranks every other selector, so a caller's own
    ``DOCKER_CONTEXT`` cannot redirect a child; the TLS pair and the context are
    removed rather than left to disagree with the endpoint. The harness calls
    this once with its own process environment and once per lane environment,
    because a lane builds each child's environment from a dict rather than
    inheriting it.
    """
    environment = os.environ if environ is None else environ
    endpoint = str(profile["endpoint"]).strip()
    for name in SELECTOR_VARIABLES:
        environment.pop(name, None)
    environment["DOCKER_HOST"] = endpoint
    return endpoint


def describe(profile: dict) -> str:
    """One line naming the endpoint, its server architecture and the choice."""
    return (
        f"{profile.get('endpoint')} (server architecture {profile.get('serverArch')}, "
        f"{profile.get('mode')} from {profile.get('source')}, "
        f"required {profile.get('requiredArch')})"
    )


def main(argv: list[str] | None = None) -> int:
    """Print the selection for a shell caller, for hand verification."""
    runner = ensure_local_runner()
    try:
        profile = select(runner)
    except DockerDaemonUnavailable as refusal:
        print(f"docker-daemon: {refusal}", file=sys.stderr)
        return 1
    print(describe(profile))
    return 0


if __name__ == "__main__":
    sys.exit(main())
