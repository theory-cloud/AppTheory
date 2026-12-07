#!/usr/bin/env python3
"""The shared examples-lint gate: the four reference-curriculum invariants.

The examples in this repository are teaching artifacts, and they are also the
code deployments copy. A pattern that is merely convenient in a demo becomes a
defect at scale, so the four invariants below are enforced mechanically instead of
described in prose:

  unauthenticated-route      a route that accepts a mutating method (POST, PUT,
                             PATCH, DELETE, ANY) must be authorized: the
                             registration carries an authorization guard, or the
                             source verifies a credential, or the route carries a
                             reviewed in-source annotation saying why it does not.

  ungated-test-seam          a route whose first path segment names a test seam
                             (`_state`, `_test`, `_debug`, `_seed`, `_fixture`,
                             `_fixtures`, `_control`, `_reset`, `_probe`,
                             `_harness`) must be mounted conditionally: the source
                             has to read a seam/test/admin flag before it exists.
                             A seam that is always mounted is a seam in production.

  middleware-skipping-route  a route must not opt out of the middleware chain to
                             get around authorization, rate limiting or the error
                             envelope.

  hardcoded-authorized-guard a guard that reports "authorized" without checking
                             anything is a fixture masquerading as an
                             authorization decision.

Each rule is yours to satisfy, not to silence: an exemption is a comment above the
line (or on the same line) in the form

    examples-lint: allow <rule-id> <reason>

or, when a whole file is deliberately shaped that way — a routing stack whose
every route is probed anonymously — 

    examples-lint: allow-file <rule-id> <reason>

The reason is read by a reviewer, so it has to say something. A short reason fails
the gate (`annotation-too-short`), an annotation naming an unknown rule fails it
(`unknown-rule`), and an annotation that excuses nothing fails it
(`stale-annotation`) — an exemption that outlives its cause is worse than none.

Scope: this gate reads example source (Go, TypeScript, JavaScript, Python) under
`examples/`, skipping dependency trees, build output and the CDK staging trees
the examples generate. Test files are read too, because a test seam's own test is
where a bypass usually appears first.

The gate is static. It proves the shape of the code, not its runtime behaviour:
the behavioural proof for a given example lives in that example's own tests and in
the local examples suite.

Usage:
    python3 scripts/examples_lint.py                  # check the tree
    python3 scripts/examples_lint.py --root DIR       # check another tree
    python3 scripts/examples_lint.py --format json    # machine-readable
    python3 scripts/examples_lint.py --list-rules     # print the rule ids

Exit codes: 0 clean, 1 violations, 2 the gate could not run.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from dataclasses import dataclass, field
from pathlib import Path

RULE_UNAUTHENTICATED_ROUTE = "unauthenticated-route"
RULE_UNGATED_TEST_SEAM = "ungated-test-seam"
RULE_MIDDLEWARE_SKIPPING_ROUTE = "middleware-skipping-route"
RULE_HARDCODED_AUTHORIZED_GUARD = "hardcoded-authorized-guard"

# The annotation-integrity findings. They are reported, but an annotation cannot
# excuse them: an exemption is reviewed, not self-certified.
RULE_UNKNOWN_RULE = "unknown-rule"
RULE_ANNOTATION_TOO_SHORT = "annotation-too-short"
RULE_STALE_ANNOTATION = "stale-annotation"

# Rules an annotation may name.
RULE_IDS = (
    RULE_UNAUTHENTICATED_ROUTE,
    RULE_UNGATED_TEST_SEAM,
    RULE_MIDDLEWARE_SKIPPING_ROUTE,
    RULE_HARDCODED_AUTHORIZED_GUARD,
)

# Every rule id the gate can report.
ALL_RULE_IDS = RULE_IDS + (RULE_UNKNOWN_RULE, RULE_ANNOTATION_TOO_SHORT, RULE_STALE_ANNOTATION)

# A reason shorter than this is not a reason; it is a shrug. The number is a
# framework constant, not configuration: change it here and every adoption of the
# gate changes with it.
MIN_ANNOTATION_REASON_CHARS = 24

SOURCE_SUFFIXES = {".go", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs", ".py"}

# Dependency trees and generated output are not curriculum.
EXCLUDED_DIR_PARTS = {
    "node_modules",
    "cdk.out",
    "dist",
    "vendor",
    "__pycache__",
    ".venv",
    ".cdk-asset-stage",
    "testdata",
}

MUTATING_METHODS = {"POST", "PUT", "PATCH", "DELETE", "ANY"}

# Route path naming contract: the first segment of a test seam starts with an
# underscore and names the surface it exposes.
SEAM_SEGMENT = re.compile(
    r"^_(state|test|debug|seed|fixture|fixtures|control|reset|probe|harness|seams)$"
)

# <receiver>.<Method>( registrations, one per supported runtime shape.
ROUTE_REGISTRATION = re.compile(
    r"\b(?P<receiver>[A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?P<method>(?i:"
    r"Get|Post|Put|Patch|Delete|Any|Route|HandleFunc|AddRoute|add_route"
    r"|addLambdaIntegration|addMethod|add_resource|addResource))\s*\("
)

# Any quoted route literal on a registration line.
ROUTE_LITERAL = re.compile(r"""["'](?P<path>/[^"']*)["']""")

# Authorization evidence: a guard on the registration itself, or a credential
# check in the file.
AUTHORIZATION_GUARD = re.compile(
    r"(?i)\b(require_?auth|with_?auth|auth_?middleware|authorizer|authorization_?type"
    r"|require_?admin|require_?seam|require_?token|require_?bearer|guard|verify_?token)\b"
)
CREDENTIAL_CHECK = re.compile(
    r"(?i)(constant_?time_?compare|compare_digest|timingSafeEqual|secure_?compare"
    r"|subtle\.ConstantTimeCompare)"
)

# Env-gating evidence: the seam must be conditional on a named flag.
ENV_READ = re.compile(
    r"(?i)(getenv|lookupenv|os\.environ|process\.env|env\s*\[|env\.get|getProperty)"
)
SEAM_FLAG = re.compile(r"(?i)(seam|test_?seams|testonly|test_?only|admin|debug|fixture)")

# Middleware-skipping evidence.
MIDDLEWARE_SKIP = re.compile(
    r"(?i)(skip_?middleware|skip_?auth|without_?middleware|bypass_?middleware"
    r"|no_?middleware|unauthenticated\s*[:=]\s*true|auth\s*[:=]\s*false)"
)

# A guard that is a constant: the word "authorized" in a value position.
AUTHORIZED_LITERAL = re.compile(r"""["'](?:authorized|authorised)["']""")

ANNOTATION = re.compile(
    r"examples-lint:\s*allow(?P<scope>-file)?\s+(?P<rule>[a-z0-9-]+)\s*(?P<reason>.*)"
)

# An annotation excuses the block it introduces: the lines directly above it, and
# the contiguous run of non-blank lines below it (capped so one annotation cannot
# blanket a file). A route group is exactly that shape.
ANNOTATION_LOOKBEHIND = 2
MAX_ANNOTATION_BLOCK_LINES = 8


@dataclass
class Violation:
    rule: str
    path: str
    line: int
    message: str

    def as_dict(self) -> dict:
        return {"rule": self.rule, "path": self.path, "line": self.line, "message": self.message}


@dataclass
class Annotation:
    rule: str
    line: int
    reason: str
    # Inclusive 1-based line range this annotation excuses. A file-scoped
    # annotation excuses the whole file, which is what a stack whose every route
    # is deliberately anonymous needs instead of one annotation per route.
    covered_from: int = 0
    covered_to: int = 0
    file_scope: bool = False
    used: bool = field(default=False)


@dataclass
class SourceFile:
    path: Path
    relative: str
    text: str
    lines: list[str]

    def annotations(self) -> list[Annotation]:
        found: list[Annotation] = []
        for index, line in enumerate(self.lines, start=1):
            match = ANNOTATION.search(line)
            if not match:
                continue
            block_end = index
            cursor = index
            while (
                cursor < len(self.lines)
                and self.lines[cursor].strip()
                and block_end - index < MAX_ANNOTATION_BLOCK_LINES
            ):
                block_end = cursor + 1
                cursor += 1
            file_scope = match.group("scope") is not None
            found.append(
                Annotation(
                    rule=match.group("rule").strip(),
                    line=index,
                    reason=match.group("reason").strip(),
                    covered_from=1 if file_scope else max(1, index - ANNOTATION_LOOKBEHIND),
                    covered_to=len(self.lines) if file_scope else max(block_end, index),
                    file_scope=file_scope,
                )
            )
        return found

    def covered(self, annotations: list[Annotation], rule: str, line: int) -> bool:
        """True when a well-formed annotation for `rule` covers `line`."""
        for annotation in annotations:
            if annotation.rule != rule:
                continue
            if annotation.covered_from <= line <= annotation.covered_to:
                annotation.used = True
                return True
        return False


def discover_examples(root: Path) -> list[Path]:
    examples = root / "examples"
    if not examples.is_dir():
        raise SystemExit(f"examples-lint: FAIL (no examples/ directory under {root})")
    found: list[Path] = []
    for path in sorted(examples.rglob("*")):
        if not path.is_file() or path.suffix not in SOURCE_SUFFIXES:
            continue
        if any(part in EXCLUDED_DIR_PARTS for part in path.relative_to(root).parts):
            continue
        found.append(path)
    return found


def route_paths_on(lines: list[str], index: int) -> list[str]:
    """Every route literal on a registration, including multi-line calls."""
    joined: list[str] = []
    for offset in range(0, 3):
        if index + offset < len(lines):
            joined.append(lines[index + offset])
    return [match.group("path") for match in ROUTE_LITERAL.finditer("\n".join(joined))]


def registration_methods_on(lines: list[str], index: int, method: str) -> set[str]:
    upper = method.upper()
    if upper not in {"ADDROUTE", "ADDLAMBDAINTEGRATION", "ADDMETHOD", "ADD_RESOURCE", "ADDRESOURCE"}:
        return {upper}
    verbs: set[str] = set()
    window = "\n".join(lines[index : index + 3])
    for verb in ("GET", "POST", "PUT", "PATCH", "DELETE", "ANY", "HEAD", "OPTIONS"):
        if re.search(rf"""["']{verb}["']""", window):
            verbs.add(verb)
    return verbs


def seam_paths(paths: list[str]) -> list[str]:
    seams = []
    for path in paths:
        first = path.split("/", 2)[1] if path.count("/") >= 1 else ""
        if SEAM_SEGMENT.match(first):
            seams.append(path)
    return seams


def has_credential_verification(text: str) -> bool:
    return bool(CREDENTIAL_CHECK.search(text))


def has_env_gate(text: str) -> bool:
    for line in text.splitlines():
        if not ENV_READ.search(line):
            continue
        if SEAM_FLAG.search(line):
            return True
    return False


def check_file(source: SourceFile) -> list[Violation]:
    violations: list[Violation] = []
    annotations = source.annotations()
    text = source.text
    credential_check = has_credential_verification(text)
    env_gate = has_env_gate(text)

    for index, line in enumerate(source.lines):
        number = index + 1

        skip = MIDDLEWARE_SKIP.search(line)
        if skip and not source.covered(annotations, RULE_MIDDLEWARE_SKIPPING_ROUTE, number):
            violations.append(
                Violation(
                    RULE_MIDDLEWARE_SKIPPING_ROUTE,
                    source.relative,
                    number,
                    f"route opts out of the middleware chain via {skip.group(0)!r}",
                )
            )

        if AUTHORIZED_LITERAL.search(line) and not credential_check:
            if not source.covered(annotations, RULE_HARDCODED_AUTHORIZED_GUARD, number):
                violations.append(
                    Violation(
                        RULE_HARDCODED_AUTHORIZED_GUARD,
                        source.relative,
                        number,
                        "a guard returns the literal \"authorized\" and the file verifies no credential",
                    )
                )

        registration = ROUTE_REGISTRATION.search(line)
        if not registration:
            continue
        methods = registration_methods_on(source.lines, index, registration.group("method"))
        paths = route_paths_on(source.lines, index)
        if not paths:
            continue

        seam = seam_paths(paths)
        if seam and not env_gate:
            if not source.covered(annotations, RULE_UNGATED_TEST_SEAM, number):
                violations.append(
                    Violation(
                        RULE_UNGATED_TEST_SEAM,
                        source.relative,
                        number,
                        f"test seam {seam[0]!r} is mounted unconditionally (no seam/test/admin flag is read in this file)",
                    )
                )

        mutating = methods & MUTATING_METHODS
        if not mutating:
            continue
        guarded = bool(AUTHORIZATION_GUARD.search(line)) or credential_check
        if guarded:
            continue
        if source.covered(annotations, RULE_UNAUTHENTICATED_ROUTE, number):
            continue
        violations.append(
            Violation(
                RULE_UNAUTHENTICATED_ROUTE,
                source.relative,
                number,
                f"{'/'.join(sorted(mutating))} {paths[0]!r} is registered with no authorization guard",
            )
        )

    violations.extend(stale_and_malformed_annotations(source, annotations, violations))
    return violations


def stale_and_malformed_annotations(
    source: SourceFile, annotations: list[Annotation], violations: list[Violation]
) -> list[Violation]:
    """An exemption has to be well formed and has to excuse something."""
    found: list[Violation] = []
    for annotation in annotations:
        if annotation.rule not in RULE_IDS:
            found.append(
                Violation(
                    RULE_UNKNOWN_RULE,
                    source.relative,
                    annotation.line,
                    f"annotation names unknown rule {annotation.rule!r}",
                )
            )
            continue
        if len(annotation.reason) < MIN_ANNOTATION_REASON_CHARS:
            found.append(
                Violation(
                    RULE_ANNOTATION_TOO_SHORT,
                    source.relative,
                    annotation.line,
                    f"the reason for {annotation.rule!r} is {len(annotation.reason)} characters, "
                    f"want at least {MIN_ANNOTATION_REASON_CHARS}",
                )
            )
            continue
        if not annotation.used and not _annotation_directly_excuses(annotation, violations):
            found.append(
                Violation(
                    RULE_STALE_ANNOTATION,
                    source.relative,
                    annotation.line,
                    f"{annotation.rule!r} is exempted here but nothing on the covered lines violates it",
                )
            )
    return found


def _annotation_directly_excuses(annotation: Annotation, violations: list[Violation]) -> bool:
    """A covered violation is what marks an annotation used; this is a safety net."""
    return any(
        violation.rule == annotation.rule and abs(violation.line - annotation.line) <= ANNOTATION_LOOKBEHIND + 1
        for violation in violations
    )


def run(root: Path) -> list[Violation]:
    violations: list[Violation] = []
    for path in discover_examples(root):
        source = SourceFile(
            path=path,
            relative=path.relative_to(root).as_posix(),
            text=path.read_text(encoding="utf-8", errors="replace"),
            lines=[],
        )
        source.lines = source.text.splitlines()
        violations.extend(check_file(source))
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Enforce the shared examples-lint invariants")
    parser.add_argument("--root", default=".", help="repository root to check")
    parser.add_argument("--format", choices=("text", "json"), default="text")
    parser.add_argument("--list-rules", action="store_true", help="print the rule ids and exit")
    args = parser.parse_args(argv)

    if args.list_rules:
        for rule in ALL_RULE_IDS:
            print(rule)
        return 0

    root = Path(args.root).resolve()
    violations = sorted(run(root), key=lambda v: (v.path, v.line, v.rule))

    if args.format == "json":
        print(json.dumps({"violations": [v.as_dict() for v in violations]}, indent=2))
    else:
        for violation in violations:
            print(f"{violation.path}:{violation.line}: {violation.rule}: {violation.message}")
        if violations:
            rules = sorted({violation.rule for violation in violations})
            print()
            print(f"examples-lint: FAIL ({len(violations)} findings across {len(rules)} rules: {', '.join(rules)})")
        else:
            print("examples-lint: PASS")

    return 1 if violations else 0


if __name__ == "__main__":
    sys.exit(main())
