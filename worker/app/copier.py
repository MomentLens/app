"""The copier: sends every file in the photo space's waiting/ to R2 (D-209).

A systemd service of its own, run with `python -m app.copier`, so a worker that restarts or runs out
of memory does not stop the copies. One copy, in `move`:

1. leave a note naming the key
2. PUT the file to R2, with a Content-MD5 that R2 checks
3. link it from waiting/ into kept/, which fails when it left waiting/
4. remove it from waiting/
5. remove the note

A file gone from waiting/ at step 3 was deleted meanwhile, so its R2 object is deleted again. The
worker and the API delete from waiting/, then kept/, then R2, so a face hidden during a copy comes
back on neither store. A note found later, after a crash or a lost answer, is settled the same way.

Every second the copier writes the status file that tells the API and the worker whether new files
come to this disk. When it stops, the file goes stale and new files go to R2.
"""

from __future__ import annotations

import logging
import signal
import sys
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from types import FrameType

from app import config
from app.files import DiskFile, PhotoSpace
from app.storage import Storage, StorageUnavailable

log = logging.getLogger("momentlens.copier")

# Files sent at the same time. Each is held in memory, 40 MB at most, and the unit allows 512 MB.
AT_ONCE = 4
STEP_S = 0.25
STATUS_EVERY_S = 1.0

# New files go straight to R2 past any of these. S-60's server run kept all three (docs/Benchmarks.md 4.4).
MAX_WAITING_BYTES = 2 * 1024**3
MAX_WAITING_S = 60
MIN_FREE_BYTES = 2 * 1024**3

# Kept files go, oldest copy first, once more than the first share of the space is used, until the
# second is. The gap keeps it from walking the whole of kept/ every second.
ROOM_ABOVE = 0.70
ROOM_DOWN_TO = 0.65
UNCLAIMED_S = 3600
SWEEP_EVERY_S = 60

# While R2 does not answer: the first wait and the longest, doubling between.
PAUSE_S = (1.0, 30.0)
# After any other failure, for that file alone, so one bad file never holds up the rest.
RETRY_S = 30.0

# scripts/server.mjs makes this while it waits for waiting/ to empty.
HOLD = Path("/run/momentlens/files-hold")

_TYPES = {".jpg": "image/jpeg", ".webp": "image/webp"}


def move(space: PhotoSpace, r2: Storage, key: str) -> None:
    """Copies one waiting file to R2, or settles the note of a copy that did not finish. Safe to run
    again after it stopped at any point. `r2` is a Storage with no photo space."""
    file = space.open_waiting(key)
    if file is None:
        if key in space.notes():
            _settle(space, r2, key)
        return
    with file:
        if space.is_kept(key):
            # R2 already has this key: a copy stopped before its step 4, or a late second upload was
            # claimed after the first one was copied. Sending it could swap the photo (invariant 7).
            space.remove_waiting(key)
            space.drop_note(key)
            return
        space.note(key)
        # No If-None-Match: a file that a phone put at this key through an old R2 link is not the
        # one the API claimed, and this one replaces it.
        r2.put(key, file.read(), _TYPES[Path(key).suffix], checked=True)
        if space.keep(key, file):
            space.remove_waiting(key)
            space.drop_note(key)
        elif not space.is_waiting(key):
            _settle(space, r2, key)
        # Otherwise another file took its place. The note stays, and the next pass sends that one.


def _settle(space: PhotoSpace, r2: Storage, key: str) -> None:
    """A key with a note and no file in waiting/. In kept/ its copy finished. In neither, somebody
    deleted it, and R2 may have it."""
    if not space.is_kept(key):
        r2.delete(key)
        log.info("%s was deleted during its copy, so it left R2 too", key)
    space.drop_note(key)


class Copier:
    def __init__(
        self, space: PhotoSpace, r2: Storage, *, to_r2: bool = False, hold: Path = HOLD
    ) -> None:
        self._space = space
        self._r2 = r2
        self._to_r2 = to_r2
        self._hold = hold
        self._pool = ThreadPoolExecutor(AT_ONCE, thread_name_prefix="copy")
        self._moving: dict[str, Future[None]] = {}
        self._retry_at: dict[str, float] = {}
        self._paused_until = 0.0
        self._pause = PAUSE_S[0]
        # Apart from the copies, because walking a full kept/ must not hold up the status.
        self._chores = ThreadPoolExecutor(1, thread_name_prefix="chores")
        self._chore: Future[None] | None = None
        self._chore_at = self._sweep_at = self._status_at = float("-inf")
        self._refusing: str | None = None

    @property
    def busy(self) -> bool:
        return bool(self._moving)

    def run(self, stop: threading.Event) -> None:
        try:
            while not stop.is_set():
                self.step()
                stop.wait(STEP_S)
        finally:
            # First, so new files go to R2 at once and not when the status is 10 s old.
            self._space.remove_status()
            self.close()

    def close(self) -> None:
        """Waits for the copies in progress."""
        self._pool.shutdown(cancel_futures=True)
        self._chores.shutdown(cancel_futures=True)

    def step(self) -> None:
        """One pass: collect finished copies, write the status, and start new copies."""
        now = time.monotonic()
        self._collect(now)
        waiting = self._space.waiting()
        if now - self._status_at >= STATUS_EVERY_S:
            self._write_status(waiting)
            self._status_at = now
        self._start_chore(now)
        if now < self._paused_until:
            return
        here = {f.key for f in waiting}
        # Notes with no file come first: one can be a hidden face that R2 still has.
        for key in [k for k in self._space.notes() if k not in here] + [f.key for f in waiting]:
            if len(self._moving) >= AT_ONCE:
                break
            if key in self._moving or self._retry_at.get(key, now) > now:
                continue
            self._moving[key] = self._pool.submit(move, self._space, self._r2, key)

    def _collect(self, now: float) -> None:
        for key, future in list(self._moving.items()):
            if not future.done():
                continue
            del self._moving[key]
            self._retry_at.pop(key, None)
            try:
                future.result()
                self._pause = PAUSE_S[0]
            except StorageUnavailable as error:
                # Copies started together fail together, and count as one failure.
                if now >= self._paused_until:
                    log.warning("%s. Copying again in %.0fs", error, self._pause)
                    self._paused_until = now + self._pause
                    self._pause = min(self._pause * 2, PAUSE_S[1])
            except Exception:
                log.exception("could not copy %s, trying again in %.0fs", key, RETRY_S)
                self._retry_at[key] = now + RETRY_S

    def _write_status(self, waiting: list[DiskFile]) -> None:
        refusing = self._why_not(waiting)
        if refusing != self._refusing:
            log.info("new files go to %s", f"R2: {refusing}" if refusing else "this disk again")
            self._refusing = refusing
        try:
            self._space.write_status(refusing is None, held=self._hold.exists())
        except OSError:
            # It goes stale, which sends new files to R2. The copies go on and make room.
            log.exception("could not write the status file")

    def _why_not(self, waiting: list[DiskFile]) -> str | None:
        """Why new files must not come to this disk, or None."""
        if self._to_r2:
            return "FILES_TO_R2 is on"
        if self._hold.exists():
            return "server.mjs is waiting for this disk to empty"
        if sum(f.size for f in waiting) >= MAX_WAITING_BYTES:
            return "too much waits to be copied"
        if waiting and time.time() - waiting[0].entered >= MAX_WAITING_S:
            return "the oldest file has waited too long"
        if self._space.free() < MIN_FREE_BYTES:
            return "the photo space is nearly full"
        return None

    def _start_chore(self, now: float) -> None:
        if self._chore is not None:
            if not self._chore.done():
                return
            if error := self._chore.exception():
                log.error("making room failed", exc_info=error)
            self._chore = None
        if now - self._chore_at < STATUS_EVERY_S:
            return
        self._chore_at = now
        sweep = now - self._sweep_at >= SWEEP_EVERY_S
        if sweep:
            self._sweep_at = now
        self._chore = self._chores.submit(self._tidy, sweep)

    def _tidy(self, sweep: bool) -> None:
        if removed := self._space.make_room(ROOM_ABOVE, ROOM_DOWN_TO):
            log.info("made room by removing %d file(s) that R2 has", removed)
        if sweep and (removed := self._space.sweep(UNCLAIMED_S)):
            log.info("removed %d upload(s) nobody claimed", removed)


def main() -> int:
    """Entry point for `python -m app.copier`, which is what systemd runs. Returns the exit code."""
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    try:
        config.load_env_file()
        settings = config.load()
    except config.ConfigError as error:
        log.error("cannot start: %s", error)
        return 1
    if settings.files_dir is None:
        log.error("cannot start: FILES_DIR is empty, so there is no photo space to copy from")
        return 1
    space = PhotoSpace(settings.files_dir)
    if not space.mounted():
        log.error("cannot start: no photo space is mounted at %s", settings.files_dir)
        return 1

    stop = threading.Event()

    def request_stop(signum: int, _frame: FrameType | None) -> None:
        log.info("%s received, stopping after the copies in progress", signal.Signals(signum).name)
        stop.set()

    signal.signal(signal.SIGTERM, request_stop)
    signal.signal(signal.SIGINT, request_stop)

    waiting = space.waiting()
    log.info("copier started, %d file(s) waiting", len(waiting))
    copier = Copier(space, Storage.for_r2(settings), to_r2=settings.files_to_r2)
    try:
        copier.run(stop)
    except Exception:
        log.exception("the copier died, exiting so systemd restarts it")
        return 1
    log.info("copier stopped")
    return 0


if __name__ == "__main__":
    sys.exit(main())
