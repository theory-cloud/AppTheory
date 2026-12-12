#!/usr/bin/env python3
"""Private-file writes that are never momentarily readable.

The finding this module answers is narrow and real: a credential copied with
`target.write_bytes(...)` and then `target.chmod(0o600)` exists at the umask
default (usually 0644) for the whole write, and a crashed process leaves it
that way permanently. Reading the bytes a moment later cannot observe the
window, so the fix is structural: create the file with its final mode, write
into it, and only then move it into place.

`os.replace` is atomic within a directory, so a reader sees either the previous
file or the complete private file, and never a partially written or
broadly-readable one.
"""
from __future__ import annotations

import os
import tempfile
from pathlib import Path

PRIVATE_FILE_MODE = 0o600
PRIVATE_DIRECTORY_MODE = 0o700


class PrivateFileError(Exception):
    """A private-file write that could not be completed safely."""


def write_private_bytes(
    path: Path | str, data: bytes, *, mode: int = PRIVATE_FILE_MODE
) -> Path:
    """Write `data` to `path` with `mode` from the first byte, then rename."""
    target = Path(path)
    directory = target.parent
    directory.mkdir(parents=True, exist_ok=True)
    handle_fd, temporary = tempfile.mkstemp(dir=directory, prefix=f".{target.name}.", suffix=".tmp")
    try:
        os.fchmod(handle_fd, mode)
        with os.fdopen(handle_fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, target)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise
    # The rename preserves the created mode; this makes the intent explicit for
    # a caller that supplied a narrower mode than the umask would have allowed
    # the temporary file to keep on an unusual filesystem.
    os.chmod(target, mode)
    return target


def write_private_text(path: Path | str, text: str, *, mode: int = PRIVATE_FILE_MODE) -> Path:
    return write_private_bytes(path, text.encode("utf-8"), mode=mode)


def copy_private_file(
    source: Path | str, target: Path | str, *, mode: int = PRIVATE_FILE_MODE
) -> Path:
    """Copy a credential file into a private file, never a plain copy."""
    source_path = Path(source)
    if not source_path.is_file():
        raise PrivateFileError(f"no private file to copy at {source_path}")
    return write_private_bytes(target, source_path.read_bytes(), mode=mode)


def private_directory(path: Path | str) -> Path:
    """Create a directory only the owner can traverse, and enforce the mode."""
    directory = Path(path)
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, PRIVATE_DIRECTORY_MODE)
    return directory


def mode_of(path: Path | str) -> int:
    """The permission bits of a file or directory, without the type bits."""
    return os.stat(path).st_mode & 0o777
