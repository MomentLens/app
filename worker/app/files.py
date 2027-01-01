"""The photo space: where a photo's files land first, on the server's own disk (D-209).

scripts/provision.sh makes the space and describes its folders. A file's path inside waiting/ and
kept/ is its object key, and the folder is the only record of where the file is:

- waiting/ holds files that R2 may not have yet, and kept/ holds files that R2 has too.
- A file goes from waiting/ to kept/ by a link and then a remove, so it is always in one of them.
  Whoever looks for it looks in waiting/ first, then kept/, then R2.
- Whoever deletes it removes it in the same order. app/copier.py relies on that order to tell a file
  that was deleted during its copy.

Any of the API, nginx, the worker and the copier can empty a photo's folder and remove it at any
moment, so everything that puts a file in one is ready to make it again.
"""

from __future__ import annotations

import contextlib
import json
import logging
import os
import re
import secrets
import shutil
import time
from collections.abc import Callable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

log = logging.getLogger("momentlens.worker.files")

# A status older than this means the copier stopped, so files go to R2. The API uses the same limit.
STATUS_MAX_AGE_S = 10

BOOT_ID = Path("/proc/sys/kernel/random/boot_id")

# A photo's own files, the only ones that come here: covers, profile photos and references stay on
# R2 (D-209). It also keeps `..` out of every path below.
_PHOTO_KEY = re.compile(r"[0-9a-f-]{36}/[A-Za-z0-9_-]+\.(?:jpg|webp)")


@dataclass(frozen=True)
class DiskFile:
    key: str
    size: int
    # When it entered its folder, in Unix seconds: its inode's change time, which a link and a
    # rename set. Never the modified time, which nginx takes from the phone's Date header.
    entered: float


class PhotoSpace:
    def __init__(self, root: Path, *, boot: str | None = None) -> None:
        self.root = root
        self.boot = _boot_id() if boot is None else boot
        self._waiting = root / "waiting"
        self._kept = root / "kept"
        self._notes = root / "notes"
        self._temp = root / "temp"
        self._status = root / "status" / "copier.json"

    def mounted(self) -> bool:
        return self._waiting.is_dir()

    def holds(self, key: str) -> bool:
        """True for a key whose file belongs here."""
        return _PHOTO_KEY.fullmatch(key) is not None

    # --- the copier's status --------------------------------------------------------------------

    def accepting(self) -> bool:
        """Whether new files go to this disk. The copier decides, and a copier that stopped, a
        status from before a reboot and one nobody can read all mean R2."""
        try:
            status = json.loads(self._status.read_text(encoding="utf-8"))
            return (
                status["accepting"] is True
                and bool(self.boot)
                and status["boot"] == self.boot
                and time.monotonic() - status["at"] < STATUS_MAX_AGE_S
            )
        except (OSError, ValueError, KeyError, TypeError):
            return False

    def write_status(self, accepting: bool, *, held: bool = False) -> None:
        # On Linux time.monotonic is CLOCK_MONOTONIC, which no clock change moves.
        status = {"boot": self.boot, "at": time.monotonic(), "accepting": accepting, "held": held}
        text = json.dumps(status)
        # Renamed into place, so nobody reads half a file.
        half = self._status.with_suffix(".new")
        half.write_text(text, encoding="utf-8")
        os.replace(half, self._status)

    def remove_status(self) -> None:
        _unlink(self._status)

    # --- the worker's side ----------------------------------------------------------------------

    def write(self, key: str, data: bytes) -> None:
        """Puts a file in waiting/. It is flushed to the disk before this returns, because the
        caller publishes the photo next (root invariant 1). Raises OSError."""
        half = self._temp / f"worker-{secrets.token_hex(8)}"
        target = self._waiting / key
        try:
            with open(half, "xb") as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
            _place(half, target, lambda: os.replace(half, target))
        finally:
            _unlink(half)
        _flush_folder(target.parent)
        _flush_folder(self._waiting)

    def read(self, key: str, *, max_bytes: int | None = None) -> bytes | None:
        """The file's bytes, one more than `max_bytes` at most, or None when it is not here."""
        for folder in (self._waiting, self._kept):
            with contextlib.suppress(FileNotFoundError), open(folder / key, "rb") as file:
                return file.read(-1 if max_bytes is None else max_bytes + 1)
        return None

    def delete(self, key: str) -> None:
        """Removes the file from both folders, for good even if the server loses power now. The
        caller deletes it from R2 after this, never before."""
        for folder in (self._waiting, self._kept):
            path = folder / key
            if _unlink(path):
                _flush_folder(path.parent)
                _remove_if_empty(path.parent)

    def objects(self, prefix: str = "") -> list[DiskFile]:
        """Every file here whose key starts with `prefix`, once each. For one photo's prefix it
        opens that photo's folder alone, because kept/ can hold thousands."""
        if not self.mounted():
            return []
        photo, slash, _ = prefix.partition("/")
        look = (lambda folder: _files(folder / photo)) if slash else _scan
        # waiting/ first: a file that moves between the two looks is then seen twice, not missed.
        found = {f.key: f for folder in (self._waiting, self._kept) for f in look(folder)}
        return [f for f in found.values() if f.key.startswith(prefix)]

    # --- the copier's side ----------------------------------------------------------------------

    def waiting(self) -> list[DiskFile]:
        """What R2 may not have yet, oldest first."""
        return sorted(_scan(self._waiting), key=lambda f: f.entered)

    def is_waiting(self, key: str) -> bool:
        return (self._waiting / key).exists()

    def is_kept(self, key: str) -> bool:
        return (self._kept / key).exists()

    def open_waiting(self, key: str) -> BinaryIO | None:
        try:
            return open(self._waiting / key, "rb")
        except FileNotFoundError:
            return None

    def note(self, key: str) -> None:
        """Records that a copy of this key started, so a copier that dies knows R2 may have it."""
        self._note(key).touch()

    def drop_note(self, key: str) -> None:
        _unlink(self._note(key))

    def notes(self) -> list[str]:
        return [name.replace("+", "/", 1) for name in os.listdir(self._notes)]

    def keep(self, key: str, copied: BinaryIO) -> bool:
        """Links the file into kept/. False when the file in waiting/ is not the one that was
        copied: it was deleted meanwhile, or another one took its place."""
        source, target = self._waiting / key, self._kept / key
        try:
            _place(source, target, lambda: os.link(source, target))
        except FileNotFoundError:
            return False
        # `copied` is still open, so no other file can have its inode number.
        if os.path.samestat(os.stat(target), os.fstat(copied.fileno())):
            return True
        _unlink(target)
        return False

    def remove_waiting(self, key: str) -> None:
        path = self._waiting / key
        _unlink(path)
        _remove_if_empty(path.parent)

    def usage(self) -> tuple[int, int]:
        """Bytes used and bytes in all."""
        disk = shutil.disk_usage(self.root)
        return disk.used, disk.total

    def free(self) -> int:
        return shutil.disk_usage(self.root).free

    def make_room(self, above: float, down_to: float) -> int:
        """When more than `above` of the space is used, removes kept files, oldest copy first, until
        `down_to` is. R2 has every one of them. Returns how many went."""
        used, total = self.usage()
        if used <= above * total:
            return 0
        removed = 0
        for file in sorted(_scan(self._kept), key=lambda f: f.entered):
            if used <= down_to * total:
                break
            # With a note left and no file here, the copier would take it for a deleted file and
            # delete R2's copy, which is the only one left.
            if self._note(file.key).exists():
                continue
            path = self._kept / file.key
            if _unlink(path):
                _remove_if_empty(path.parent)
                used -= file.size
                removed += 1
        return removed

    def sweep(self, older_than_s: float, *, now: float | None = None) -> int:
        """Removes uploads nobody claimed and half-written files. Returns how many went."""
        cutoff = (time.time() if now is None else now) - older_than_s
        removed = 0
        incoming = self.root / "incoming"
        for file in _scan(incoming):
            path = incoming / file.key
            if file.entered < cutoff and _unlink(path):
                _remove_if_empty(path.parent)
                removed += 1
        for path in self._temp.iterdir():
            with contextlib.suppress(FileNotFoundError):
                if path.is_file() and path.stat().st_ctime < cutoff and _unlink(path):
                    removed += 1
        return removed

    def _note(self, key: str) -> Path:
        # An empty file with the key as its name, so a full disk can still take one. No key has a +.
        return self._notes / key.replace("/", "+", 1)


def _boot_id() -> str:
    try:
        return BOOT_ID.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _scan(root: Path) -> Iterator[DiskFile]:
    """Every file one folder down from `root`. Raises FileNotFoundError when `root` is gone."""
    with os.scandir(root) as folders:
        for folder in folders:
            if folder.is_dir(follow_symlinks=False):
                yield from _files(Path(folder.path))


def _files(folder: Path) -> Iterator[DiskFile]:
    """The files of one photo's folder. Files and folders go away while this looks."""
    with contextlib.suppress(FileNotFoundError), os.scandir(folder) as files:
        for file in files:
            with contextlib.suppress(FileNotFoundError):
                stat = file.stat(follow_symlinks=False)
                yield DiskFile(f"{folder.name}/{file.name}", stat.st_size, stat.st_ctime)


def _place(source: Path, target: Path, act: Callable[[], None]) -> None:
    """Runs `act`, which puts `source` at `target`, making the photo's folder first, and again when
    somebody removed the empty folder in between. Raises FileNotFoundError once `source` is gone."""
    while True:
        target.parent.mkdir(exist_ok=True)
        try:
            return act()
        except FileNotFoundError:
            if not source.exists():
                raise


def _unlink(path: Path) -> bool:
    try:
        os.unlink(path)
    except FileNotFoundError:
        return False
    return True


def _remove_if_empty(folder: Path) -> None:
    with contextlib.suppress(OSError):
        os.rmdir(folder)


def _flush_folder(folder: Path) -> None:
    """Flushes the names in a folder. Somebody can remove an empty one first, and the names in it
    are then gone anyway."""
    try:
        fd = os.open(folder, os.O_RDONLY)
    except FileNotFoundError:
        return
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
