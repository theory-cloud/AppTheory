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
* the plan, the toolchain lock and every command's argv are digest-bound;
* network egress is measured from the executing context, enforced by running
  the plan under a mechanism that was observed to remove it, and read back
  after the run (see "Network egress" below).

What this module does *not* do, and does not claim: it is not a filesystem or
kernel sandbox. It cannot prevent a command from opening an absolute host path
it guesses. It removes every pointer to host authority, measures the network
property it claims, and refuses to produce a record when the property cannot be
measured or enforced; a container runner (`isolated_local_container` or
`fresh_ci_container`) is what makes the *filesystem* isolation enforced.

Egress is deliberately a refusal rather than a label. There is no code path that
writes `restricted` for a context whose probe connected, and no path that
records a substitution as if it were enforcement: if the host has egress and no
encoded mechanism removed it, `observe_egress` raises `egress-not-restricted`
and no execution, record or attestation is produced.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Iterable, Sequence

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

# The egress probe is a real connection attempt, run as its own program so the
# same bytes measure the host and the restricted context. It is deliberately not
# an in-process check: a collector that measured from its own process could
# report a property its children do not have, which is the F1 finding.
#
# The first thing the program proves is that it can connect *at all* (a loopback
# control). Without that control, "nothing connected" would be indistinguishable
# from a probe that cannot connect, and an inconclusive probe could be recorded as
# a restricted lane.
EGRESS_PROBE_SOURCE = r"""
import json
import socket
import sys
import time

targets = json.loads(sys.argv[1])
timeout = float(sys.argv[2])
result = {
    "targets": [],
    "socketCreation": {"succeeded": False, "error": ""},
    "loopbackControl": None,
    "egress": "unrunnable",
}

# 1. Can this context create a socket at all? Without this, a context that
#    refuses every socket call would be indistinguishable from a broken probe,
#    and a broken probe must never be recorded as a restricted lane.
try:
    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    probe.settimeout(timeout)
    probe.close()
    result["socketCreation"]["succeeded"] = True
except OSError as exc:
    result["socketCreation"]["error"] = f"{type(exc).__name__}: {exc}"
    print(json.dumps(result, sort_keys=True))
    sys.exit(0)

# 2. Best-effort loopback control: records whether a *permitted* connection is
#    possible in this context (a full network deny refuses this too, which is a
#    stronger result and is recorded rather than treated as a broken probe).
control = {"target": "127.0.0.1", "port": 0, "connected": False, "error": ""}
listener = None
try:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listener.settimeout(timeout)
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    control["port"] = listener.getsockname()[1]
    client = socket.create_connection(("127.0.0.1", control["port"]), timeout=timeout)
    accepted, _ = listener.accept()
    client.close()
    accepted.close()
    control["connected"] = True
except OSError as exc:
    control["error"] = f"{type(exc).__name__}: {exc}"
finally:
    if listener is not None:
        listener.close()
result["loopbackControl"] = control

# 3. The encoded targets: these are what the claim is about.
for entry in targets:
    started = time.monotonic()
    record = {
        "host": entry["host"],
        "port": int(entry["port"]),
        "connected": False,
        "error": "",
        "durationMs": 0,
    }
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.settimeout(timeout)
        sock.connect((entry["host"], int(entry["port"])))
        sock.close()
        record["connected"] = True
    except OSError as exc:
        record["error"] = f"{type(exc).__name__}: {exc}"
    record["durationMs"] = round((time.monotonic() - started) * 1000)
    result["targets"].append(record)

result["egress"] = "open" if any(item["connected"] for item in result["targets"]) else "closed"
print(json.dumps(result, sort_keys=True))
"""

# The modes this module can observe. `restricted` is the only mode the contract
# admits for an attested execution, and it is only ever recorded when the probe
# reports no egress from the executing context.
EGRESS_RESTRICTED = "restricted"

# A kernel-level mechanism that needs no privilege at all: a seccomp filter
# installed by the child immediately before exec, denying the syscalls that can
# start an outbound flow. This is what makes the property enforceable on a
# GitHub-hosted runner, where unprivileged user namespaces are restricted
# (`/proc/self/uid_map: Operation not permitted`) and there is no macOS sandbox.
#
# The filter is deny-by-syscall, not deny-by-address: `connect`, `sendto`,
# `sendmsg` and `sendmmsg` return EPERM, so a socket can be created but nothing
# can be reached through it. An architecture whose syscall numbers this module
# does not know is killed rather than allowed, so an unrecognised host can only
# fail closed.
SECCOMP_PREEXEC = "seccomp-network-deny"
PR_SET_NO_NEW_PRIVS = 38
PR_SET_SECCOMP = 22
SECCOMP_MODE_FILTER = 2
SECCOMP_RET_ALLOW = 0x7FFF0000
SECCOMP_RET_ERRNO = 0x00050000
SECCOMP_RET_KILL_PROCESS = 0x80000000
AUDIT_ARCH = {"x86_64": 0xC000003E, "amd64": 0xC000003E, "aarch64": 0xC00000B7, "arm64": 0xC00000B7}
DENIED_SYSCALLS = {
    # connect, sendto, sendmsg, sendmmsg
    "x86_64": (42, 44, 46, 307),
    "amd64": (42, 44, 46, 307),
    "aarch64": (203, 206, 211, 269),
    "arm64": (203, 206, 211, 269),
}
BPF_LD = 0x00
BPF_W = 0x00
BPF_ABS = 0x20
BPF_JMP = 0x05
BPF_JEQ = 0x10
BPF_K = 0x00
BPF_RET = 0x06
ERRNO_EPERM = 1


def seccomp_program(machine: str) -> list[tuple[int, int, int, int]]:
    """The BPF program: deny the outbound-flow syscalls, kill an unknown arch.

    Returned as (code, jt, jf, k) tuples so the shape is testable without a
    kernel. Offsets are relative to the *next* instruction, which is what the
    classic BPF encoding means.
    """
    key = machine.lower()
    require(
        key in AUDIT_ARCH and key in DENIED_SYSCALLS,
        "egress-mechanism-unsupported",
        f"no encoded seccomp filter for architecture {machine!r}; the host cannot be measured, "
        "so it is not labelled",
    )
    arch = AUDIT_ARCH[key]
    program: list[tuple[int, int, int, int]] = [
        (BPF_LD | BPF_W | BPF_ABS, 0, 0, 4),  # A = seccomp_data.arch
    ]
    # Jump to the final KILL for any architecture this filter was not built for.
    kill_index = 0  # patched below once the program length is known
    program.append((BPF_JMP | BPF_JEQ | BPF_K, 0, 0, arch))
    program.append((BPF_LD | BPF_W | BPF_ABS, 0, 0, 0))  # A = seccomp_data.nr
    for number in DENIED_SYSCALLS[key]:
        program.append((BPF_JMP | BPF_JEQ | BPF_K, 0, 1, number))
        program.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ERRNO | ERRNO_EPERM))
    program.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_ALLOW))
    kill_index = len(program)
    program.append((BPF_RET | BPF_K, 0, 0, SECCOMP_RET_KILL_PROCESS))
    # Patch the architecture check's "not equal" branch to the KILL instruction.
    code, jt, _jf, k = program[1]
    program[1] = (code, jt, kill_index - 2, k)
    return program


def network_deny_preexec(machine: str | None = None):
    """A child-side callable that installs the egress filter, then returns.

    It is passed to `subprocess` as `preexec_fn`, so the filter is in place before
    the plan's own `exec`: the executed program inherits it and cannot drop it
    (no_new_privs is set first, so a filter cannot be escaped by gaining
    privilege later either).
    """
    import traceback

    program = seccomp_program(machine or platform.machine())

    def install() -> None:
        try:
            import ctypes

            class SockFilter(ctypes.Structure):
                _fields_ = [
                    ("code", ctypes.c_uint16),
                    ("jt", ctypes.c_uint8),
                    ("jf", ctypes.c_uint8),
                    ("k", ctypes.c_uint32),
                ]

            class SockFprog(ctypes.Structure):
                _fields_ = [
                    ("len", ctypes.c_ushort),
                    ("filter", ctypes.POINTER(SockFilter)),
                ]

            filters = (SockFilter * len(program))(
                *(SockFilter(code, jt, jf, k) for code, jt, jf, k in program)
            )
            fprog = SockFprog(len(program), filters)
            libc = ctypes.CDLL(None, use_errno=True)
            libc.prctl.argtypes = [
                ctypes.c_int,
                ctypes.c_ulong,
                ctypes.c_ulong,
                ctypes.c_ulong,
                ctypes.c_ulong,
            ]
            libc.prctl.restype = ctypes.c_int
            if libc.prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0:
                raise OSError(ctypes.get_errno(), "PR_SET_NO_NEW_PRIVS failed")
            if libc.prctl(
                PR_SET_SECCOMP, SECCOMP_MODE_FILTER, ctypes.addressof(fprog), 0, 0
            ) != 0:
                raise OSError(ctypes.get_errno(), "PR_SET_SECCOMP failed")
        except Exception:  # noqa: BLE001 - the parent must see why the child refused
            print("egress-guard: " + traceback.format_exc().strip(), file=sys.stderr)
            raise

    return install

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
    egress_mechanism: str = ""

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


# --- Network egress --------------------------------------------------------
#
# The F1 finding: the collector asserted `restricted` in code, so a plan command
# could open a live connection and the record still reported PASS with
# `restricted`. The fix has three parts, and all three are needed:
#
# 1. *Measure* the property from the executing context (the probe program above
#    runs outside and inside the mechanism, and the loopback control keeps a
#    broken probe from reading as a restricted lane).
# 2. *Enforce* the intended mode: the plan's commands run under a mechanism that
#    was observed to remove egress, so a command that needs the network fails.
# 3. *Refuse* to produce a record when neither holds. There is no mode in which
#    this module writes `restricted` for a context it did not observe to be
#    without egress, and no substitution is recorded as if it were enforcement.

@dataclass(frozen=True)
class EgressObservation:
    """What the runtime was measured to be, and how that was achieved."""

    mode: str
    enforcement: str
    mechanism: str
    command: tuple[str, ...]
    baseline: dict[str, Any]
    enforced: dict[str, Any]
    mechanisms_tried: tuple[dict[str, str], ...]
    preexec: bool = False

    def sentinels(self) -> dict[str, Any]:
        return {
            "networkEgress": self.mode,
            "networkEgressEnforcement": self.enforcement,
            "networkEgressMechanism": self.mechanism,
            "networkEgressCommand": list(self.command),
            "networkEgressPreexec": bool(self.preexec),
            "networkEgressProbe": {
                "host": self.baseline,
                "enforced": self.enforced,
            },
            "networkEgressMechanismsTried": list(self.mechanisms_tried),
        }


def egress_probe_config(policy: Any) -> dict[str, Any]:
    """The encoded probe configuration, read from the trust policy."""
    probe = getattr(policy, "network_probe", None)
    mechanisms = getattr(policy, "egress_mechanisms", None)
    require(isinstance(probe, dict), "egress-config-missing", "the trust policy encodes no network probe")
    require(
        isinstance(mechanisms, tuple) or isinstance(mechanisms, list),
        "egress-config-missing",
        "the trust policy encodes no egress mechanism list",
    )
    return {
        "targets": [dict(item) for item in probe["targets"]],
        "timeoutMs": int(probe["timeoutMs"]),
        "mechanisms": [dict(item) for item in mechanisms],
    }


def probe_payload(config: dict[str, Any]) -> tuple[str, str]:
    return json.dumps(config["targets"], sort_keys=True), str(int(config["timeoutMs"]) / 1000.0)


def run_egress_probe(
    prefix: Sequence[str],
    config: dict[str, Any],
    *,
    interpreter: str | None = None,
    runner: Any = None,
    preexec: bool = False,
) -> dict[str, Any] | None:
    """Measure egress from `prefix`'s execution context; None when it cannot run.

    The probe is always executed as a child process of the context being
    measured. `runner` exists so the measurement *logic* can be exercised
    without a network; every record that reaches an attestation comes from the
    real child.
    """
    targets, timeout = probe_payload(config)
    argv = [*prefix, interpreter or sys.executable, "-c", EGRESS_PROBE_SOURCE, targets, timeout]
    budget = max(5.0, (float(timeout) * (len(config["targets"]) + 1)) + 5.0)
    if runner is not None:
        return runner(argv)
    try:
        completed = subprocess.run(
            argv,
            capture_output=True,
            timeout=budget,
            check=False,
            stdin=subprocess.DEVNULL,
            preexec_fn=network_deny_preexec() if preexec else None,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        # A preexec mechanism that cannot install itself makes the context
        # unmeasurable, which is a refusal: `SubprocessError` is also how the
        # parent learns that the child-side filter refused to install.
        return {"egress": "unrunnable", "error": f"{type(exc).__name__}: {exc}"}
    if completed.returncode != 0:
        detail = completed.stderr.decode("utf-8", "replace").strip().splitlines()
        return {
            "egress": "unrunnable",
            "error": f"exit {completed.returncode}: {detail[-1] if detail else 'no diagnostic'}",
        }
    try:
        return json.loads(completed.stdout.decode("utf-8"))
    except json.JSONDecodeError as exc:
        return {"egress": "unrunnable", "error": f"unparsable probe output: {exc}"}


def observe_egress(
    config: dict[str, Any],
    *,
    allowed: Sequence[str] = ("none", EGRESS_RESTRICTED),
    interpreter: str | None = None,
    runner: Any = None,
    which: Any = None,
) -> EgressObservation:
    """Measure the runtime, then enforce the encoded mode or refuse to run.

    `restricted` is only ever returned after a probe from the context the plan
    will execute in reported no egress. When the host has egress and no encoded
    mechanism removes it, this refuses with `egress-not-restricted` instead of
    letting the run continue under a claim the evidence cannot support.
    """
    which = which or shutil.which
    baseline = run_egress_probe([], config, interpreter=interpreter, runner=runner)
    require(
        isinstance(baseline, dict) and baseline.get("egress") != "unrunnable",
        "egress-probe-inconclusive",
        "the egress probe could not run, so no egress claim can be made: "
        + str((baseline or {}).get("error", "no output")),
    )
    require(
        baseline.get("egress") != "unknown",
        "egress-probe-inconclusive",
        "the probe returned no usable result: " + json.dumps(baseline, sort_keys=True),
    )
    require(
        EGRESS_RESTRICTED in allowed,
        "egress-requirement-unsupported",
        f"this collector can only establish {EGRESS_RESTRICTED}; the demand {sorted(allowed)} "
        "cannot be met by construction",
    )
    if baseline.get("egress") == "closed":
        # The context the plan runs in already has no egress (a container, a
        # namespace this process inherited, or a network-denied host). Nothing is
        # added and nothing is claimed beyond what was measured.
        return EgressObservation(
            mode=EGRESS_RESTRICTED,
            enforcement="inherited",
            mechanism="inherited-network-context",
            command=(),
            baseline=baseline,
            enforced=baseline,
            mechanisms_tried=({"name": "inherited-network-context", "outcome": "measured-closed"},),
        )
    tried: list[dict[str, str]] = []
    for candidate in config["mechanisms"]:
        name = str(candidate["name"])
        if candidate.get("preexec"):
            command: list[str] = []
            preexec = True
        else:
            command = [str(item) for item in candidate["argv"]]
            preexec = False
            if which(command[0]) is None:
                tried.append(
                    {"name": name, "outcome": "unavailable", "detail": f"{command[0]} is not installed"}
                )
                continue
        inside = run_egress_probe(
            command, config, interpreter=interpreter, runner=runner, preexec=preexec
        )
        if not isinstance(inside, dict) or inside.get("egress") in {"unrunnable", "unknown"}:
            tried.append(
                {
                    "name": name,
                    "outcome": "unqualified",
                    "detail": str((inside or {}).get("error", "the mechanism could not run the probe")),
                }
            )
            continue
        if inside.get("egress") == "closed":
            tried.append({"name": name, "outcome": "enforced"})
            return EgressObservation(
                mode=EGRESS_RESTRICTED,
                enforcement="seccomp" if preexec else "namespace",
                mechanism=name,
                command=tuple(command),
                baseline=baseline,
                enforced=inside,
                mechanisms_tried=tuple(tried),
                preexec=preexec,
            )
        tried.append(
            {
                "name": name,
                "outcome": "did-not-restrict",
                "detail": f"{sum(1 for item in inside.get('targets', []) if item.get('connected'))} of "
                f"{len(config['targets'])} encoded targets still connected inside the mechanism",
            }
        )
    raise IsolationError(
        "egress-not-restricted",
        "the host has network egress and no encoded mechanism removed it, so a 'restricted' "
        "record would be an unverified claim: " + json.dumps(tried, sort_keys=True),
    )


def verify_egress_still_enforced(
    observation: EgressObservation,
    config: dict[str, Any],
    *,
    interpreter: str | None = None,
    runner: Any = None,
) -> dict[str, Any]:
    """Read the property back after execution, from the same context."""
    if not observation.command and not observation.preexec:
        return observation.enforced
    after = run_egress_probe(
        observation.command,
        config,
        interpreter=interpreter,
        runner=runner,
        preexec=observation.preexec,
    )
    require(
        isinstance(after, dict) and after.get("egress") == "closed",
        "egress-enforcement-lost",
        "the egress mechanism did not hold for the whole run: "
        + json.dumps(after, sort_keys=True),
    )
    return after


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


def probe_sentinels(
    workspace: Path,
    home: Path,
    host_home: Path,
    env: dict[str, str],
    egress: EgressObservation | None = None,
) -> dict[str, Any]:
    """Record the isolation facts the attestation binds, by probing them.

    The network facts are *not* constructed here: they are the observation the
    collector measured from the context the plan executes in. A caller that has
    no observation gets no egress key at all, so a producer that skipped the
    probe fails closed instead of inheriting a default.
    """
    require(
        egress is not None,
        "egress-unobserved",
        "isolation facts cannot be recorded without a measured network observation",
    )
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
            **egress.sentinels(),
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
    egress_command: Sequence[str] = (),
    egress_preexec: bool = False,
) -> list[CommandResult]:
    """Run every plan command inside the observed egress context.

    `egress_command` is the mechanism the collector *measured* to remove egress
    (`EgressObservation.command`). It is prepended to the plan argv, so the
    executed command is confined exactly where the probe was confined, and the
    plan argv itself stays what the attestation digest-binds.
    """
    env = sanitized_env(home, workspace / ".tmp")
    violations = env_violations(env, host_home, workspace)
    require(not violations, "ambient-authority", "; ".join(violations))
    prefix = [str(item) for item in egress_command]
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
                [*prefix, *argv],
                cwd=str(workspace),
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=handle,
                stderr=subprocess.STDOUT,
                timeout=timeout,
                check=False,
                preexec_fn=network_deny_preexec() if egress_preexec else None,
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
                egress_mechanism=(
                    " ".join(prefix)
                    if prefix
                    else (SECCOMP_PREEXEC if egress_preexec else "inherited-network-context")
                ),
            )
        )
    return results


def remove_workspace(workspace: Path) -> None:
    shutil.rmtree(workspace, ignore_errors=True)
