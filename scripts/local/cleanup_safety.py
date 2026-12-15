#!/usr/bin/env python3
"""Owned-root deletion for AppTheory's host-local scripts.

`shutil.rmtree(caller_path, ignore_errors=True)` is how a cleanup helper deletes
an operator's home (Factory docs/162, the 2026-12-07 incident). A temporary
directory API is not evidence on its own: the value that reaches the delete is
what matters, and a caller-controlled override replaces it silently.

This module is the one path every recursive delete under `scripts/` takes
instead. It resolves the value, proves it is a strict descendant of a root the
caller names and owns, and refuses *before* deleting when the proof is
ambiguous:

* an empty or relative value is refused, never resolved against the working
  directory, and `~` is refused rather than expanded;
* a target that is itself a symlink is refused, and a target whose intermediate
  directory is a symlink is refused unless the link still resolves inside the
  owned root;
* `/`, `$HOME`, the process working directory and the checkout that contains
  them are refused as targets, and so is any ancestor of those;
* a root is refused when it *is* one of those protected locations or an
  *ancestor* of one, because `rmtree` beneath an accepted parent reaches the
  protected tree below it, and when it is a git checkout or carries one
  anywhere beneath it, because deleting inside either can take a checkout's
  history (Factory docs/162 R3, AT1384-CLN-ROOT-CLAIM);
* a strict descendant of an owned temporary or cache root - the documented
  `$HOME/.cache/<tool>` default - stays a legitimate root, so ownership is a
  resolved declaration rather than a guess about names;
* a delete that fails reports the failure. Nothing here is
  `ignore_errors=True`, so cleanup cannot hide an unsafe target.

The owned root is the caller's declaration, not a guess: a run-scratch root is
the state directory the harness created, and build output is owned by the tree
that produces it. Where a script owns one directory inside a shared one -
a row's own scratch inside the harness state directory - the root it proves is
that directory, not the shared tree around it, because the proof walks the root
and a shared tree grows without bound.
"""

from __future__ import annotations

import os
import shutil
import tempfile
from pathlib import Path

__all__ = [
    "UnsafeCleanup",
    "checkout_root",
    "make_scratch",
    "owned_root",
    "owned_work_root",
    "remove_file",
    "remove_owned_directory",
    "remove_tree",
    "resolve_owned_target",
]


class UnsafeCleanup(RuntimeError):
    """A path that cannot be proven to belong to the caller doing the cleanup."""


def _absolute(value: str | os.PathLike[str], label: str) -> Path:
    """Return an absolute path, or refuse the value."""
    text = str(value).strip()
    if not text:
        raise UnsafeCleanup(
            f"{label} is empty; an empty cleanup path is never resolved against the working directory"
        )
    if text.startswith("~"):
        raise UnsafeCleanup(f"{label} {text!r} asks for home expansion; name the absolute path instead")
    path = Path(text)
    if not path.is_absolute():
        raise UnsafeCleanup(f"{label} {text!r} is relative; a cleanup path must be absolute")
    return path


def _canonical(path: Path) -> Path:
    return Path(os.path.realpath(path))


def home_root() -> Path | None:
    """`$HOME` as the process sees it, or None when it has no home."""
    expanded = os.path.expanduser("~")
    if not expanded or expanded == "~":
        return None
    return _canonical(Path(expanded))


def checkout_root(*paths: Path) -> Path | None:
    """The nearest enclosing git checkout of the first path that has one."""
    for start in paths:
        current = _canonical(start)
        while True:
            if (current / ".git").exists():
                return current
            if current.parent == current:
                break
            current = current.parent
    return None


def _protected() -> dict[str, Path]:
    """Paths no deletion may target or contain, and no owned root may be or hold."""
    protected: dict[str, Path] = {"the filesystem root": Path("/")}
    home = home_root()
    if home is not None:
        protected["$HOME"] = home
    cwd = _canonical(Path.cwd())
    protected["the working directory"] = cwd
    checkout = checkout_root(cwd)
    if checkout is not None:
        protected["the checkout"] = checkout
    return protected


def contained_checkout(root_path: Path) -> Path | None:
    """The first git checkout beneath `root_path`, or None when it carries none.

    The root's own `.git` is a separate refusal, so the walk starts one level
    down. A tree that cannot be read is reported rather than assumed clean: an
    uninspected tree is not a tree proved free of a checkout.
    """
    try:
        for directory, names, _files in os.walk(root_path):
            current = Path(directory)
            if current == root_path:
                continue
            if ".git" in names or (current / ".git").is_file():
                return current
    except OSError as error:
        raise UnsafeCleanup(f"owned root {root_path} cannot be read: {error}") from None
    return None


def _refuse_unowned_root(root_path: Path) -> None:
    """Refuse a root that is protected, holds a protected path, or is a checkout."""
    for name, path in _protected().items():
        if name == "the filesystem root":
            # `Path("/") == Path(root_path.anchor)` also covers platforms whose
            # anchor is not "/", so the root is refused by its own anchor here.
            if root_path == Path(root_path.anchor):
                raise UnsafeCleanup(f"owned root {root_path} is the filesystem root, which no script owns")
            continue
        if root_path == path:
            raise UnsafeCleanup(f"owned root {root_path} is {name}, which no script owns")
        # Containment runs from the root towards the protected path: a root that
        # is an ancestor of one holds it, so `rmtree` beneath the root reaches
        # it. The reverse direction - a root inside a protected path - is the
        # legitimate owned cache root and is not refused here.
        if root_path in path.parents:
            raise UnsafeCleanup(
                f"owned root {root_path} contains {name} {path}; an owned root is never an ancestor of it"
            )
    if (root_path / ".git").exists():
        raise UnsafeCleanup(f"owned root {root_path} is a git checkout; its history is not cleanup state")
    contained = contained_checkout(root_path)
    if contained is not None:
        raise UnsafeCleanup(
            f"owned root {root_path} contains the git checkout {contained}; an owned root never carries one"
        )


def owned_root(root: str | os.PathLike[str]) -> Path:
    """Resolve and validate a root a caller declares it owns."""
    root_input = _absolute(root, "owned root")
    if root_input.is_symlink():
        raise UnsafeCleanup(f"owned root {root_input} is a symlink; an owned root is a real directory")
    root_path = _canonical(root_input)
    _refuse_unowned_root(root_path)
    if not root_path.is_dir():
        raise UnsafeCleanup(f"owned root {root_path} is not an existing directory")
    return root_path


def resolve_owned_target(
    target: str | os.PathLike[str],
    root: str | os.PathLike[str],
    *,
    label: str = "cleanup target",
) -> Path:
    """Prove `target` is removable inside `root`, and return the resolved target."""
    target_input = _absolute(target, label)
    # The root is proved first, so a dangerous root is refused before the target
    # is inspected (AT1384-CLN-ROOT-CLAIM).
    root_path = owned_root(root)
    if target_input.is_symlink():
        raise UnsafeCleanup(f"{label} {target_input} is a symlink; a link is never followed or deleted")
    target_path = _canonical(target_input)
    if target_path == root_path:
        raise UnsafeCleanup(f"{label} {target_path} is the owned root itself, not a descendant of it")
    for name, path in _protected().items():
        if target_path == path:
            raise UnsafeCleanup(f"{label} {target_path} is {name}")
        if target_path in path.parents:
            raise UnsafeCleanup(f"{label} {target_path} contains {name} {path}")
    if (target_path / ".git").exists():
        raise UnsafeCleanup(f"{label} {target_path} is a git checkout; its history is not cleanup state")
    if root_path not in target_path.parents:
        raise UnsafeCleanup(f"{label} {target_path} is outside the owned root {root_path}")
    return target_path


def _widen_for_removal(target: Path) -> None:
    """Make a tree removable when something inside it left a read-only directory.

    Vibe's plugin cache unpacks package directories mode 0555; unlinking their
    contents then needs the directory writable again. Every path widened here is
    already proven to sit inside the owned root.
    """
    for directory, _names, _files in os.walk(target):
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass


def remove_tree(
    target: str | os.PathLike[str],
    root: str | os.PathLike[str],
    *,
    label: str = "cleanup target",
) -> Path:
    """Recursively delete `target`, which must sit strictly inside `root`."""
    resolved = resolve_owned_target(target, root, label=label)
    if not resolved.exists():
        return resolved
    if not resolved.is_dir():
        raise UnsafeCleanup(f"{label} {resolved} is not a directory; a recursive delete needs a directory target")
    _widen_for_removal(resolved)
    shutil.rmtree(resolved)
    return resolved


def remove_owned_directory(
    directory: str | os.PathLike[str],
    root: str | os.PathLike[str],
    *,
    label: str = "owned directory",
) -> Path:
    """Recursively delete a directory the caller owns outright, proving it alone.

    `remove_tree` proves the *root* before it deletes, and on a shared state
    directory that proof walks everything the directory holds: every other row's
    work, every scratch left behind by an earlier run, every published handler.
    A row that only ever wrote one child of it then pays for - and, when another
    row removes something mid-walk, fails on - state it does not own.

    Here the directory is what the caller owns: it was created for this row
    alone. The proof covers that directory and nothing beside it, and the delete
    stays confined to it. `root` names the directory it must be a child of, so a
    caller cannot fall back to naming a shared tree, and no part of `root` is
    read.

    The refusals are the ones a root is held to: a symlink, `/`, `$HOME`, the
    working directory, a path that contains one of those, and a git checkout -
    here, or anywhere beneath. A delete that fails reports the failure.
    """
    root_path = _canonical(_absolute(root, "owned root"))
    directory_input = _absolute(directory, label)
    if directory_input.is_symlink():
        raise UnsafeCleanup(f"{label} {directory_input} is a symlink; a link is never followed or deleted")
    path = _canonical(directory_input)
    if path == root_path:
        raise UnsafeCleanup(f"{label} {path} is the owned root itself, not a directory of its own")
    if path.parent != root_path:
        raise UnsafeCleanup(f"{label} {path} is not a directory of the owned root {root_path}")
    for name, protected in _protected().items():
        if path == protected:
            raise UnsafeCleanup(f"{label} {path} is {name}")
        if path in protected.parents:
            raise UnsafeCleanup(f"{label} {path} contains {name} {protected}")
    if (path / ".git").exists():
        raise UnsafeCleanup(f"{label} {path} is a git checkout; its history is not cleanup state")
    contained = contained_checkout(path)
    if contained is not None:
        raise UnsafeCleanup(f"{label} {path} contains the git checkout {contained}; an owned directory never carries one")
    if not path.exists():
        return path
    if not path.is_dir():
        raise UnsafeCleanup(f"{label} {path} is not a directory; a recursive delete needs a directory target")
    _widen_for_removal(path)
    shutil.rmtree(path)
    return path


def remove_file(
    target: str | os.PathLike[str],
    root: str | os.PathLike[str],
    *,
    label: str = "cleanup file",
    missing_ok: bool = True,
) -> Path:
    """Delete the single file `target`, which must sit strictly inside `root`."""
    resolved = resolve_owned_target(target, root, label=label)
    if not resolved.exists():
        if missing_ok:
            return resolved
        raise UnsafeCleanup(f"{label} {resolved} does not exist")
    if resolved.is_dir():
        raise UnsafeCleanup(f"{label} {resolved} is a directory; a recursive delete needs remove_tree")
    resolved.unlink()
    return resolved


def make_scratch(root: str | os.PathLike[str], prefix: str) -> Path:
    """Create one fresh scratch directory inside an owned root."""
    root_path = owned_root(root)
    root_path.mkdir(parents=True, exist_ok=True)
    return Path(tempfile.mkdtemp(prefix=prefix, dir=str(root_path)))


def owned_work_root(
    raw: str | os.PathLike[str],
    *,
    label: str = "work directory",
    protect: tuple[Path, ...] = (),
    create: bool = True,
) -> Path:
    """Prove a caller-supplied work root before anything is created or removed under it.

    A `--work-dir`-style flag names the directory a script fills with scratch and
    then clears. The documented owned default is `$HOME/.cache/<tool>`; an
    override is held to the same proof a delete needs: absolute, not a symlink,
    not `/`, `$HOME`, the working directory or any path in `protect`, and not an
    ancestor of those.
    """
    candidate = Path(str(raw))
    if not str(raw).strip():
        raise UnsafeCleanup(f"{label} is empty; an empty path is never resolved against the working directory")
    if not candidate.is_absolute():
        raise UnsafeCleanup(f"{raw} is relative; the {label} must be absolute")
    if candidate.is_symlink():
        raise UnsafeCleanup(f"{candidate} is a symlink; the {label} must be a real directory")
    resolved = _canonical(candidate)
    protected: list[tuple[str, Path]] = [
        ("the filesystem root", Path("/")),
        ("the working directory", _canonical(Path.cwd())),
    ]
    home = home_root()
    if home is not None:
        protected.append(("$HOME", home))
    protected.extend((f"protected path {path}", path) for path in protect)
    for name, path in protected:
        if resolved == path:
            raise UnsafeCleanup(f"{resolved} is {name}")
        if resolved in path.parents:
            raise UnsafeCleanup(f"{resolved} contains {name} {path}")
    if (resolved / ".git").exists():
        raise UnsafeCleanup(f"{resolved} is a git checkout; its history is not cleanup state")
    contained = contained_checkout(resolved)
    if contained is not None:
        raise UnsafeCleanup(f"{resolved} contains the git checkout {contained}; a work root never carries one")
    if create:
        resolved.mkdir(parents=True, exist_ok=True)
    return owned_root(resolved)
