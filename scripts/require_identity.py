#!/usr/bin/env python3
"""Dependency identity across every Go `require` form.

The F6 finding is that dependency identity was collected by one regular
expression that matched a single-line `require module version` directive. A
`require (...)` block — the form this repository's own `go.mod` uses — and a
`// indirect` entry were invisible, so a scaffold could pin a second,
mismatched AppTheory module and still pass.

This module parses the directive forms Go accepts, then answers the question
the guard actually asks: which AppTheory module identity does this go.mod
require, and does it agree with the version major and with every import in the
project? The forms covered are recorded in `REQUIRE_FORMS` and each one has a
control in `scripts/test-require-identity.py`.

It is deliberately a parser, not a heuristic: a `require` line it cannot
interpret is a refusal, never a silent skip.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import Path
from typing import Iterable

APPTHEORY_PREFIX = "github.com/theory-cloud/apptheory"
APPTHEORY_MODULE_RE = re.compile(
    r"^github\.com/theory-cloud/apptheory(?:/v(?P<major>[2-9][0-9]*))?$"
)
VERSION_RE = re.compile(r"^v(?P<major>[0-9]+)\.(?P<rest>[^\s]+)$")
BLOCK_OPEN_RE = re.compile(r"^require\s*\(\s*(?://.*)?$")
DIRECTIVE_RE = re.compile(r"^require\s+(?P<module>\S+)\s+(?P<version>\S+)(?P<tail>.*)$")
BLOCK_ENTRY_RE = re.compile(
    r"^(?P<module>[^\s()]+)\s+(?P<version>v[^\s]+)(?P<tail>(?:\s+//.*)?)$"
)

REQUIRE_FORMS = (
    "single-line require with one module and version",
    "spread require block with one entry per line",
    "spread require block entries marked // indirect",
    "spread require block with a trailing comment on the block opener",
    "spread require block with aligned whitespace and a trailing comment",
)


class RequireParseError(Exception):
    """A require form this parser will not guess about."""

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


@dataclass(frozen=True)
class Requirement:
    module: str
    version: str
    indirect: bool
    form: str

    @property
    def major(self) -> int | None:
        match = VERSION_RE.fullmatch(self.version)
        if match is None:
            return None
        return int(match.group("major"))


def parse_requirements(gomod_text: str) -> list[Requirement]:
    """Every requirement in a go.mod, in block or single-line form."""
    requirements: list[Requirement] = []
    in_block = False
    block_line = 0
    for number, raw in enumerate(gomod_text.splitlines(), start=1):
        line = raw.strip()
        if in_block:
            if line == ")":
                in_block = False
                continue
            if line == "" or line.startswith("//"):
                continue
            entry = BLOCK_ENTRY_RE.match(line)
            if entry is None:
                raise RequireParseError(
                    f"line {number}: a require block entry {line!r} is not a module and version"
                )
            requirements.append(
                Requirement(
                    module=entry.group("module"),
                    version=entry.group("version"),
                    indirect="// indirect" in entry.group("tail").replace("  ", " "),
                    form=f"require block opened at line {block_line}",
                )
            )
            continue
        if BLOCK_OPEN_RE.match(line):
            in_block = True
            block_line = number
            continue
        if not line.startswith("require"):
            continue
        directive = DIRECTIVE_RE.match(line)
        if directive is None:
            raise RequireParseError(f"line {number}: unparseable require directive {line!r}")
        requirements.append(
            Requirement(
                module=directive.group("module"),
                version=directive.group("version"),
                indirect="// indirect" in directive.group("tail"),
                form="single-line require",
            )
        )
    if in_block:
        raise RequireParseError(f"a require block opened at line {block_line} is never closed")
    return requirements


def apptheory_requirements(requirements: Iterable[Requirement]) -> list[Requirement]:
    return [item for item in requirements if APPTHEORY_PREFIX in item.module]


def identity_errors(gomod_text: str, *, import_prefix: str = APPTHEORY_PREFIX) -> list[str]:
    """The identity rules a scaffold's go.mod and imports must satisfy.

    * exactly one AppTheory module is required, and its path matches its version
      major;
    * every requirement of an AppTheory module is that same identity, whatever
      form it was written in;
    * every AppTheory import in the project names that identity.
    """
    try:
        requirements = parse_requirements(gomod_text)
    except RequireParseError as exc:
        return [f"the go.mod requires cannot be read: {exc.message}"]
    errors: list[str] = []
    pinned = apptheory_requirements(requirements)
    if not pinned:
        return ["the go.mod requires no AppTheory module at all"]
    identities: set[str] = set()
    for requirement in pinned:
        match = APPTHEORY_MODULE_RE.fullmatch(requirement.module)
        if match is None:
            errors.append(
                f"{requirement.module} is not a versioned AppTheory module path ({requirement.form})"
            )
            continue
        major = match.group("major")
        version_major = requirement.major
        if version_major is None:
            errors.append(f"{requirement.module} {requirement.version} has no major version")
            continue
        expected = f"{import_prefix}/v{version_major}" if version_major >= 2 else import_prefix
        if requirement.module != expected:
            errors.append(
                f"module {requirement.module} does not match version major {version_major} "
                f"({requirement.form})"
            )
            continue
        identities.add(requirement.module)
    if len(identities) > 1:
        errors.append(
            "the go.mod requires more than one AppTheory module identity: "
            + ", ".join(sorted(identities))
        )
    return errors


def import_errors(
    sources: Iterable[Path], expected_module: str, *, import_prefix: str = APPTHEORY_PREFIX
) -> list[str]:
    errors: list[str] = []
    pattern = re.compile(
        r'"(?P<module>' + re.escape(import_prefix) + r'(?:/v[2-9][0-9]*)?)/'
    )
    for source in sources:
        for found in pattern.finditer(source.read_text(encoding="utf-8")):
            if found.group("module") != expected_module:
                errors.append(
                    f"{source} imports {found.group('module')}, expected {expected_module}"
                )
    return errors


def expected_module(gomod_text: str) -> str:
    """The single AppTheory module identity a go.mod pins, or raise."""
    pinned = apptheory_requirements(parse_requirements(gomod_text))
    if len(pinned) != 1:
        raise RequireParseError(
            f"the go.mod requires {len(pinned)} AppTheory modules, expected exactly one"
        )
    return pinned[0].module
