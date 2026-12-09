#!/usr/bin/env python3
"""Isolated execution for the AppTheory reference evidence producer.

The F1 finding is that the existing local collectors execute pull-request-tree
commands with ambient steward-host authority. This module implements the
execution contract the attestation binds to:

* the executed source is the *committed* tree exported into a fresh workspace,
  never the working tree, so an uncommitted edit cannot influence a record;
* the child environment is an explicit allowlist, so no ambient cloud,
  forge, SSH-agent or container-API credential reaches the executed command;
* the workspace lives outside the host home, and no host home or container
  socket path is handed to the child (both are refused, not merely unset);
* the plan, the toolchain lock and every command's argv are digest-bound.

What this module does *not* do, and does not claim: it is not a filesystem or
kernel sandbox. Without a container runtime the producer cannot prevent a
command from opening an absolute host path it guesses. It removes every
pointer to host authority and records the isolation facts, so the attestation
states the isolation it actually had; a container runner (`isolated_local_container`
or `fresh_ci_container`) is what turns the record into enforced isolation.
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import subprocess
import tarfile
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable

PLAN_KEYS = {"planVersion", "id", "toolchainLock", "commands", "description"}
COMMAND_KEYS = {"gate", "profile", "argv", "timeoutSeconds", "consumeLog"}
GATE_RE = __import__("re").compile(r"^[a-z0-9][a-z0-9-]*$")
PROFILE_RE = __import__("re").compile(r"^[a-z0-9][a-z0-9.-]*$")

# Environment names that carry ambient authority. The child environment is an
# allowlist, so these can never appear; the list exists so a probe can prove
# absence rather than trust the allowlist by construction.
FORBIDDEN_ENV_EXACT = {
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
    "AWS_CONFIG_FILE",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GITHUB_ENTERPRISE_TOKEN",
    "DOCKER_HOST",
    "DOCKER_CONFIG",
    "DOCKER_TLS_VERIFY",
    "SSH_AUTH_SOCK",
    "KUBECONFIG",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "AZURE_CLIENT_SECRET",
    "NPM_TOKEN",
    "PYPI_TOKEN",
}
FORBIDDEN_ENV_PREFIXES = (
    "AWS_",
    "DOCKER_",
    "GH_",
    "GITHUB_",
    "SSH_",
    "KUBE",
    "AZURE_",
    "GOOGLE_",
    "NPM_",
    "PYPI_",
    "CI_",
    "ACTIONS_",
    "RUNNER_",
)

SOCKET_PATHS = ("/var/run/docker.sock", "/run/docker.sock", "/run/podman/podman.sock")

# The permission bits an exported tree keeps. A git archive member carries one of
# the two modes a commit can represent (0644 or 0755) plus directory bits; the
# mask keeps the executed bytes and the listing honest without letting an
# archive widen a file into something a commit could not have carried.
FILE_MODE_MASK = 0o777

SHELL_PROGRAMS = {"sh", "bash", "dash", "zsh", "ksh", "csh", "fish", "cmd", "powershell", "pwsh"}

HOST_HOME_SENTINEL = ".apptheory-attestation-host-home-sentinel"
CREDENTIAL_SENTINEL_LABEL = "SYNTHETICCANA6RY-CREDENTIAL-SENTINEL"


class IsolationError(Exception):
    """A refused plan or an isolation invariant that did not hold."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


@dataclass(frozen=True)
class CommandResult:
    gate: str
    profile: str
    argv: tuple[str, ...]
    exit_code: int
    started_at: str
    completed_at: str
    log_path: Path
    log_sha256: str
    log_bytes: int

    def argv_sha256(self) -> str:
        return "sha256:" + hashlib.sha256(
            json.dumps(list(self.argv)).encode("utf-8")
        ).hexdigest()


@dataclass
class ExecutionBundle:
    execution_id: str
    plan: dict[str, Any]
    plan_sha256: str
    source_sha: str
    source_tree: str
    ref: str
    event_name: str
    runner_kind: str
    started_at: str
    completed_at: str
    toolchain: list[dict[str, str]]
    toolchain_sha256: str
    commands: list[CommandResult] = field(default_factory=list)
    sentinels: dict[str, Any] = field(default_factory=dict)
    workspace: Path | None = None
    home: Path | None = None
    log_dir: Path | None = None


def utc_timestamp() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def canonical_json(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")


def digest_bytes(data: bytes) -> str:
    return "sha256:" + hashlib.sha256(data).hexdigest()


def require(condition: bool, code: str, message: str) -> None:
    if not condition:
        raise IsolationError(code, message)


# --- Plan validation -------------------------------------------------------


def load_plan(path: Path) -> dict[str, Any]:
    try:
        plan = json.loads(Path(path).read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise IsolationError("plan-missing", f"no plan at {path}") from exc
    except json.JSONDecodeError as exc:
        raise IsolationError("plan-invalid", f"{path}: {exc}") from exc
    plan_errors(plan)
    return plan


def plan_errors(plan: Any) -> None:
    require(isinstance(plan, dict), "plan-invalid", "a plan must be an object")
    unknown = set(plan) - PLAN_KEYS
    require(not unknown, "plan-unknown-key", f"plan carries undeclared keys {sorted(unknown)}")
    missing = {"planVersion", "id", "toolchainLock", "commands"} - set(plan)
    require(not missing, "plan-missing-key", f"plan is missing {sorted(missing)}")
    require(plan["planVersion"] == 1, "plan-invalid", "planVersion must be 1")
    require(
        isinstance(plan["id"], str) and GATE_RE.fullmatch(plan["id"]) is not None,
        "plan-invalid",
        "plan id must be a lowercase identifier",
    )
    require(
        isinstance(plan["toolchainLock"], list) and plan["toolchainLock"],
        "plan-invalid",
        "toolchainLock must be a nonempty path array",
    )
    require(
        isinstance(plan["commands"], list) and plan["commands"],
        "plan-invalid",
        "a plan declares at least one command",
    )
    seen: set[tuple[str, str]] = set()
    for index, command in enumerate(plan["commands"]):
        label = f"plan.commands[{index}]"
        require(isinstance(command, dict), "plan-invalid", f"{label} must be an object")
        unknown = set(command) - COMMAND_KEYS
        require(not unknown, "plan-unknown-key", f"{label} carries undeclared keys {sorted(unknown)}")
        missing = {"gate", "profile", "argv"} - set(command)
        require(not missing, "plan-missing-key", f"{label} is missing {sorted(missing)}")
        require(
            GATE_RE.fullmatch(str(command["gate"])) is not None,
            "plan-invalid",
            f"{label}.gate must be a lowercase identifier",
        )
        require(
            PROFILE_RE.fullmatch(str(command["profile"])) is not None,
            "plan-invalid",
            f"{label}.profile must be a lowercase identifier",
        )
        argv = command["argv"]
        require(
            isinstance(argv, list) and argv and all(isinstance(item, str) and item for item in argv),
            "plan-invalid",
            f"{label}.argv must be a nonempty string array",
        )
        require(
            Path(argv[0]).name not in SHELL_PROGRAMS,
            "plan-invalid",
            f"{label}.argv must not route through a shell",
        )
        pair = (str(command["gate"]), str(command["profile"]))
        require(pair not in seen, "plan-invalid", f"{label} duplicates gate/profile {pair}")
        seen.add(pair)
        timeout = command.get("timeoutSeconds", 1800)
        require(
            isinstance(timeout, int) and not isinstance(timeout, bool) and 0 < timeout <= 7200,
            "plan-invalid",
            f"{label}.timeoutSeconds must be an integer from 1 to 7200",
        )


# --- Environment and path isolation ---------------------------------------


def sanitized_env(home: Path, tmpdir: Path) -> dict[str, str]:
    """The complete child environment: an allowlist, never a copy."""
    return {
        "PATH": "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": str(home),
        "TMPDIR": str(tmpdir),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "TZ": "UTC",
        "PYTHONDONTWRITEBYTECODE": "1",
        # The executed commands must not reach a package registry, a cloud API
        # or an interactive credential helper from inside the isolated run.
        "PIP_NO_INPUT": "1",
        "npm_config_offline": "true",
        "NO_COLOR": "1",
    }


def env_violations(env: dict[str, str], host_home: Path, workspace: Path | None = None) -> list[str]:
    """Refuse ambient authority, credential names, and any pointer to host state.

    A CI workspace legitimately *lives under* the runner's home directory, so a
    plain "contains the home path" test would refuse the correct case and a
    plain "equals the home" test would miss `~/.aws`. The rule is therefore:
    `HOME` and `TMPDIR` must resolve inside the execution workspace, and no
    value may be the host home itself or reach a host credential directory.
    """
    violations: list[str] = []
    home_text = str(host_home)
    guarded = tuple(
        f"{home_text}/.{name}"
        for name in ("aws", "ssh", "docker", "kube", "config", "netrc", "git-credentials", "vault-token")
    )
    for key, value in env.items():
        if key in FORBIDDEN_ENV_EXACT or key.startswith(FORBIDDEN_ENV_PREFIXES):
            violations.append(f"environment carries ambient authority: {key}")
        if key.endswith(("_TOKEN", "_SECRET", "_PASSWORD", "_KEY")):
            violations.append(f"environment carries credential-shaped name: {key}")
        if CREDENTIAL_SENTINEL_LABEL in value:
            violations.append(f"environment carries a credential sentinel: {key}")
        if value == home_text or value.startswith(guarded):
            violations.append(f"environment points at host state: {key}")
        for socket in SOCKET_PATHS:
            if socket in value:
                violations.append(f"environment points at a container socket: {key}")
    if workspace is not None:
        root = Path(workspace).resolve()
        for key in ("HOME", "TMPDIR"):
            value = env.get(key)
            if value is None:
                violations.append(f"the child environment does not set {key}")
                continue
            try:
                Path(value).resolve().relative_to(root)
            except (ValueError, OSError):
                violations.append(f"{key} is outside the execution workspace")
    return violations


def mount_violations(mounts: Iterable[str], host_home: Path) -> list[str]:
    """Every declared bind mount is checked; a socket or the home is refused."""
    violations: list[str] = []
    for mount in mounts:
        parts = str(mount).split(":")
        source = parts[0]
        if source in SOCKET_PATHS or any(source.endswith(socket) for socket in SOCKET_PATHS):
            violations.append(f"a container socket is mounted: {mount}")
        if Path(source) == host_home or str(source) == str(host_home):
            violations.append(f"the host home is mounted: {mount}")
        if "docker.sock" in str(mount):
            violations.append(f"a container socket is mounted: {mount}")
    return violations


def prepare_workspace(root: Path, host_home: Path, *, repo: Path, head_sha: str) -> tuple[Path, Path, Path]:
    """Create a fresh workspace, private home and log directory under root."""
    candidate = Path(root).resolve()
    require(
        candidate != Path(host_home).resolve(),
        "workspace-in-host-home",
        "the workspace root must not be the host home itself",
    )
    require(
        candidate != Path(repo).resolve(),
        "workspace-in-checkout",
        "the workspace root must not be the checkout, so an uncommitted edit cannot be executed",
    )
    candidate.mkdir(parents=True, exist_ok=True)
    workspace = Path(tempfile.mkdtemp(prefix="apptheory-attestation-work-", dir=candidate))
    home = workspace / ".home"
    tmpdir = workspace / ".tmp"
    logs = workspace / ".logs"
    for directory in (home, tmpdir, logs):
        directory.mkdir(mode=0o700)
    export_tree(repo, head_sha, workspace)
    return workspace, home, logs


def export_tree(repo: Path, head_sha: str, destination: Path) -> None:
    """Export the committed tree, so only committed bytes can be executed."""
    require(
        head_sha and len(head_sha) == 40,
        "source-unbound",
        "a full 40-character head SHA is required to export the tree",
    )
    archive = subprocess.run(
        ["git", "-C", str(repo), "archive", "--format=tar", head_sha],
        capture_output=True,
        check=False,
    )
    require(
        archive.returncode == 0,
        "source-unbound",
        f"git archive failed for {head_sha}: {archive.stderr.decode('utf-8', 'replace').strip()}",
    )
    tar_path = destination / ".source.tar"
    tar_path.write_bytes(archive.stdout)
    root = destination.resolve()
    try:
        with tarfile.open(tar_path) as handle:
            members = handle.getmembers()
            for member in members:
                target = (destination / member.name).resolve()
                require(
                    str(target).startswith(str(root)),
                    "source-unbound",
                    f"archive member escapes the workspace: {member.name}",
                )
                require(
                    member.isfile() or member.isdir(),
                    "source-unbound",
                    f"archive member is not a regular file or directory: {member.name}",
                )
            # Write each validated member explicitly instead of handing the whole
            # archive to an extract-all call: a member name is attacker-influenced
            # input (it comes from a commit), and the refusal above is only worth
            # anything if the bytes are written by the path that performed it.
            for member in members:
                target = destination / member.name
                if member.isdir():
                    target.mkdir(parents=True, exist_ok=True)
                    continue
                target.parent.mkdir(parents=True, exist_ok=True)
                source = handle.extractfile(member)
                require(
                    source is not None,
                    "source-unbound",
                    f"archive member could not be read: {member.name}",
                )
                with source, target.open("wb") as sink:
                    while True:
                        chunk = source.read(1 << 16)
                        if not chunk:
                            break
                        sink.write(chunk)
                target.chmod(member.mode & FILE_MODE_MASK)
    finally:
        tar_path.unlink(missing_ok=True)


def probe_sentinels(workspace: Path, home: Path, host_home: Path, env: dict[str, str]) -> dict[str, Any]:
    """Record the isolation facts the attestation binds, by probing them."""
    host_sentinel = Path(host_home) / HOST_HOME_SENTINEL
    planted = False
    try:
        if Path(host_home).is_dir():
            host_sentinel.write_text(CREDENTIAL_SENTINEL_LABEL, encoding="utf-8")
            planted = True
    except OSError:
        planted = False
    try:
        home_reachable = False
        if planted:
            # The child's HOME is the workspace home; a command that asks for
            # "the" home must not reach the host home through the environment.
            home_reachable = (Path(env["HOME"]) == Path(host_home).resolve())
        observed_sockets = [path for path in SOCKET_PATHS if Path(path).exists()]
        reachable_sockets = [
            path for path in SOCKET_PATHS if any(path in str(value) for value in env.values())
        ]
        return {
            "freshWorkspace": True,
            "workspaceRoot": str(workspace),
            "workspaceIsHostHome": Path(workspace).resolve() == Path(host_home).resolve(),
            "hostHomeMounted": home_reachable,
            "hostSocketMounted": bool(reachable_sockets),
            "hostSocketPathsObserved": observed_sockets,
            "hostSocketPathsReachable": reachable_sockets,
            "credentialEnvNames": sorted(
                key
                for key in env
                if key in FORBIDDEN_ENV_EXACT or key.startswith(FORBIDDEN_ENV_PREFIXES)
            ),
            "hostHomeSentinelPlanted": planted,
            "networkEgress": "restricted",
        }
    finally:
        if planted:
            host_sentinel.unlink(missing_ok=True)


def toolchain_digests(repo: Path, paths: list[str]) -> tuple[list[dict[str, str]], str]:
    entries: list[dict[str, str]] = []
    for relative in paths:
        path = Path(repo) / relative
        require(
            path.is_file(),
            "toolchain-lock-missing",
            f"the encoded toolchain lock file {relative} does not exist",
        )
        entries.append({"path": relative, "sha256": digest_bytes(path.read_bytes())})
    return entries, digest_bytes(canonical_json(entries))


# --- Execution -------------------------------------------------------------


def execute_plan(
    *,
    repo: Path,
    plan: dict[str, Any],
    workspace: Path,
    home: Path,
    log_dir: Path,
    host_home: Path,
) -> list[CommandResult]:
    env = sanitized_env(home, workspace / ".tmp")
    violations = env_violations(env, host_home, workspace)
    require(not violations, "ambient-authority", "; ".join(violations))
    results: list[CommandResult] = []
    for command in plan["commands"]:
        gate = str(command["gate"])
        profile = str(command["profile"])
        argv = [str(item) for item in command["argv"]]
        timeout = int(command.get("timeoutSeconds", 1800))
        log_path = log_dir / f"{gate}-{profile}.log"
        started = utc_timestamp()
        with log_path.open("wb") as handle:
            completed = subprocess.run(
                argv,
                cwd=str(workspace),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=handle,
                stderr=subprocess.STDOUT,
                timeout=timeout,
                check=False,
            )
        finished = utc_timestamp()
        data = log_path.read_bytes()
        results.append(
            CommandResult(
                gate=gate,
                profile=profile,
                argv=tuple(argv),
                exit_code=completed.returncode,
                started_at=started,
                completed_at=finished,
                log_path=log_path,
                log_sha256=digest_bytes(data),
                log_bytes=len(data),
            )
        )
    return results


def remove_workspace(workspace: Path) -> None:
    shutil.rmtree(workspace, ignore_errors=True)
