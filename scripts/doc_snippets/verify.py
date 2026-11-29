#!/usr/bin/env python3
"""Verify the runnable code in a documentation page by running it.

A documentation snippet is a promise: the developer following the page runs that
code. Prose review cannot hold that promise — a snippet can grow a return value
that no longer matches the function it returns from, or call an API in a shape
the runtime does not offer, and stay on the page for as long as nobody copies
it. So the page's code blocks are executable artifacts here:

  * a language block is introduced by a marker naming the harness that renders it
    (`<!-- docsnippet: <id> template=<lang>/<file>.tmpl -->`);
  * the harness is a real program — an app, a metric sink, the guards the block
    closes over — with the block spliced in verbatim;
  * the harness is compiled and executed, and it asserts the behaviour the page
    claims (the 409, the recorded refusal, the `invalid` label, the synthesised
    alarm);
  * a language block without a marker fails the check, so a new snippet cannot
    skip verification by being written.

The block is spliced verbatim: the verifier never reformats it, so what runs is
what the reader copies.
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]

# Documents whose runnable snippets are verified. A document is added here when
# its code is expected to work; the marker rules below then apply to every
# language block in it.
DOCUMENTS = (
    "docs/features/refusal-outcomes.md",
)

TEMPLATE_ROOT = REPO_ROOT / "scripts" / "doc_snippets" / "templates"

MARKER_RE = re.compile(
    r"^<!--\s*docsnippet:\s*(?P<snippet>[A-Za-z0-9_.:-]+)\s+template=(?P<template>[A-Za-z0-9_./:-]+)\s*-->\s*$"
)
FENCE_RE = re.compile(r"^```(?P<info>[A-Za-z0-9_+.# -]*)$")
PLACEHOLDER = "@@DOCSNIPPET@@"

# Fence info string -> the template extension that renders it. Both spellings of
# a language are listed so the marker check cannot be dodged by writing `ts` when
# the template is `mjs`.
FENCE_LANGUAGES = {
    "go": ".go",
    "ts": ".mjs",
    "typescript": ".mjs",
    "python": ".py",
    "py": ".py",
}

LANGUAGE_BY_TEMPLATE_EXTENSION = {".go": "go", ".mjs": "ts", ".py": "python"}


class SnippetError(Exception):
    pass


@dataclass
class Snippet:
    snippet_id: str
    document: str
    language: str
    template: Path
    body: str
    line: int


def fail(message: str) -> None:
    raise SnippetError(message)


def read_snippets(document_root: Path, document: str) -> tuple[list[Snippet], list[str]]:
    """Extracts every marked snippet and reports unmarked language blocks."""

    path = document_root / document
    if not path.is_file():
        fail(f"missing document: {document}")

    lines = path.read_text(encoding="utf-8").splitlines()
    snippets: list[Snippet] = []
    unmarked: list[str] = []
    pending: dict | None = None
    seen_ids: set[str] = set()
    index = 0

    while index < len(lines):
        line = lines[index]
        marker = MARKER_RE.match(line)
        if marker:
            pending = {
                "id": marker.group("snippet"),
                "template": marker.group("template"),
                "line": index + 1,
            }
            index += 1
            continue

        fence = FENCE_RE.match(line)
        if fence:
            info = fence.group("info").strip()
            body: list[str] = []
            cursor = index + 1
            while cursor < len(lines) and not FENCE_RE.match(lines[cursor]):
                body.append(lines[cursor])
                cursor += 1
            if cursor >= len(lines):
                fail(f"{document}:{index + 1}: unterminated code fence")

            extension = FENCE_LANGUAGES.get(info.lower())
            if extension is not None:
                if pending is None:
                    unmarked.append(f"{document}:{index + 1} (```{info})")
                else:
                    snippet_id = pending["id"]
                    if snippet_id in seen_ids:
                        fail(
                            f"{document}:{pending['line']}: duplicate snippet marker "
                            f"{snippet_id!r}"
                        )
                    seen_ids.add(snippet_id)
                    template = TEMPLATE_ROOT / pending["template"]
                    if not template.is_file():
                        fail(
                            f"{document}:{pending['line']}: snippet {snippet_id!r} names "
                            f"a missing harness template {pending['template']!r}"
                        )
                    # The harness names its language before the `.tmpl` suffix
                    # (`go/record-refusal-app.go.tmpl` renders a ```go block).
                    suffixes = template.name.split(".")[1:]
                    if len(suffixes) != 2 or suffixes[1] != "tmpl":
                        fail(
                            f"{document}:{pending['line']}: harness {pending['template']!r} "
                            "must be named <name>.<language-extension>.tmpl"
                        )
                    template_extension = f".{suffixes[0]}"
                    if template_extension != extension:
                        fail(
                            f"{document}:{pending['line']}: snippet {snippet_id!r} is a "
                            f"```{info} block but its harness {pending['template']!r} "
                            f"renders {template_extension}"
                        )
                    snippets.append(
                        Snippet(
                            snippet_id=snippet_id,
                            document=document,
                            language=LANGUAGE_BY_TEMPLATE_EXTENSION[template_extension],
                            template=template,
                            body="\n".join(body),
                            line=index + 1,
                        )
                    )
            elif pending is not None:
                fail(
                    f"{document}:{pending['line']}: snippet marker {pending['id']!r} is not "
                    f"followed by a language block (found ```{info})"
                )
            pending = None
            index = cursor + 1
            continue

        # A marker has to introduce a fence; anything else between the marker and
        # the next fence means the block it named is gone.
        if pending is not None and line.strip():
            fail(
                f"{document}:{pending['line']}: snippet marker {pending['id']!r} is not "
                f"followed by a code fence"
            )
        index += 1

    if pending is not None:
        fail(
            f"{document}:{pending['line']}: snippet marker {pending['id']!r} has no code block"
        )
    return snippets, unmarked


def render(snippet: Snippet) -> str:
    """Splices the snippet body into its harness at the placeholder line."""

    template_lines = snippet.template.read_text(encoding="utf-8").splitlines()
    body_lines = snippet.body.splitlines()
    rendered: list[str] = []
    placed = False

    for line in template_lines:
        if line.strip() == PLACEHOLDER:
            indent = line[: len(line) - len(line.lstrip())]
            rendered.extend(f"{indent}{body_line}" if body_line else "" for body_line in body_lines)
            placed = True
            continue
        rendered.append(line)

    if not placed:
        fail(f"{snippet.template}: harness has no {PLACEHOLDER} line")
    return "\n".join(rendered) + "\n"


def absolute_import_target(path: Path) -> str:
    return path.resolve().as_uri()


def runtime_substitutions() -> dict[str, str]:
    ts_index = REPO_ROOT / "ts" / "dist" / "index.js"
    cdk_lib = REPO_ROOT / "cdk" / "lib" / "index.js"
    cdk_package = REPO_ROOT / "cdk" / "package.json"
    for required in (ts_index, cdk_lib, cdk_package):
        if not required.is_file():
            fail(f"missing built artifact for a snippet harness: {required}")
    return {
        # An ESM `import` specifier must be a URL; `require` resolves a plain
        # absolute path, and the createRequire base has to be a file path.
        "@@RUNTIME@@": absolute_import_target(ts_index),
        "@@CDK_LIB@@": str(cdk_lib.resolve()),
        "@@CDK_PACKAGE@@": str(cdk_package.resolve()),
    }


def go_directive() -> str:
    for line in (REPO_ROOT / "go.mod").read_text(encoding="utf-8").splitlines():
        if line.startswith("go "):
            return line.split(None, 1)[1].strip()
    fail("cannot read the Go directive from go.mod")


def module_path() -> str:
    for line in (REPO_ROOT / "go.mod").read_text(encoding="utf-8").splitlines():
        if line.startswith("module "):
            return line.split(None, 1)[1].strip()
    fail("cannot read the module path from go.mod")


def required_version() -> str:
    """A syntactically valid version for the require line.

    The module is `replace`d onto this checkout, so the version only has to carry
    the module's major (a `/v7` module must be required as a v7 version).
    """
    path = module_path()
    major = "v0"
    if "/v" in path:
        suffix = path.rsplit("/v", 1)[1]
        if suffix.isdigit():
            major = f"v{suffix}"
    return f"{major}.0.0"


def run_go(source: str) -> subprocess.CompletedProcess[str]:
    """Compiles and runs the harness as a throwaway module against this checkout.

    The harness is a separate module with a `replace` onto the repository, so the
    snippet compiles against the tree under test without writing into it.
    """
    if shutil.which("go") is None:
        fail("go toolchain not found")
    with tempfile.TemporaryDirectory(prefix="apptheory-docsnippet-go-") as directory:
        work = Path(directory)
        (work / "go.mod").write_text(
            "\n".join(
                [
                    "module docsnippet",
                    "",
                    f"go {go_directive()}",
                    "",
                    f"require {module_path()} {required_version()}",
                    "",
                    f"replace {module_path()} => {REPO_ROOT}",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        shutil.copyfile(REPO_ROOT / "go.sum", work / "go.sum")
        (work / "main.go").write_text(source, encoding="utf-8")
        environment = dict(os.environ)
        environment["GOFLAGS"] = "-mod=mod"
        environment["GOPROXY"] = "off"
        return subprocess.run(
            ["go", "run", "."],
            cwd=work,
            env=environment,
            capture_output=True,
            text=True,
            timeout=900,
        )


def run_node(source: str) -> subprocess.CompletedProcess[str]:
    if shutil.which("node") is None:
        fail("node not found")
    with tempfile.TemporaryDirectory(prefix="apptheory-docsnippet-node-") as directory:
        work = Path(directory)
        snippet = work / "snippet.mjs"
        snippet.write_text(source, encoding="utf-8")
        return subprocess.run(
            ["node", str(snippet)],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            timeout=900,
        )


def run_python(source: str) -> subprocess.CompletedProcess[str]:
    if shutil.which("python3") is None:
        fail("python3 not found")
    with tempfile.TemporaryDirectory(prefix="apptheory-docsnippet-python-") as directory:
        snippet = Path(directory) / "snippet.py"
        snippet.write_text(source, encoding="utf-8")
        environment = dict(os.environ)
        environment["PYTHONPATH"] = str(REPO_ROOT / "py" / "src")
        return subprocess.run(
            [sys.executable, str(snippet)],
            cwd=REPO_ROOT,
            env=environment,
            capture_output=True,
            text=True,
            timeout=900,
        )


RUNNERS = {
    "go": run_go,
    "ts": run_node,
    "python": run_python,
}


def verify(document_root: Path, only: str | None) -> int:
    substitutions = runtime_substitutions()
    verified = 0
    languages: set[str] = set()

    for document in DOCUMENTS:
        snippets, unmarked = read_snippets(document_root, document)
        if unmarked:
            print(
                "docsnippets: FAIL (language blocks without a snippet marker: "
                + ", ".join(unmarked)
                + ")",
                file=sys.stderr,
            )
            return 1
        if not snippets:
            print(f"docsnippets: FAIL ({document} declares no snippets)", file=sys.stderr)
            return 1

        for snippet in snippets:
            if only is not None and snippet.snippet_id != only:
                continue
            source = render(snippet)
            for token, value in substitutions.items():
                source = source.replace(token, value)
            runner = RUNNERS[snippet.language]
            started = time.monotonic()
            try:
                result = runner(source)
            except subprocess.TimeoutExpired:
                print(
                    f"docsnippets: FAIL ({document}:{snippet.line} {snippet.snippet_id}: timed out)",
                    file=sys.stderr,
                )
                return 1
            elapsed = time.monotonic() - started
            if result.returncode != 0:
                print(
                    f"docsnippets: FAIL ({document}:{snippet.line} {snippet.snippet_id} "
                    f"[{snippet.language}])",
                    file=sys.stderr,
                )
                if result.stdout:
                    print(result.stdout, file=sys.stderr)
                if result.stderr:
                    print(result.stderr, file=sys.stderr)
                return 1
            print(
                f"docsnippets: {snippet.snippet_id} [{snippet.language}] PASS ({elapsed:.1f}s)"
            )
            verified += 1
            languages.add(snippet.language)

    if only is not None and verified == 0:
        print(f"docsnippets: FAIL (no snippet {only!r})", file=sys.stderr)
        return 1
    if verified == 0:
        print("docsnippets: FAIL (no snippets verified)", file=sys.stderr)
        return 1
    print(f"docsnippets: PASS ({verified} snippets, languages: {', '.join(sorted(languages))})")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument(
        "--document-root",
        default=str(REPO_ROOT),
        help="root the documents are read from (the self-test points this at a copy)",
    )
    parser.add_argument("--only", default=None, help="verify a single snippet id")
    arguments = parser.parse_args()
    try:
        return verify(Path(arguments.document_root), arguments.only)
    except SnippetError as error:
        print(f"docsnippets: FAIL ({error})", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
