"""The consumer loop: one message at a time from `jobs`, oldest first, under the queue lock.

The rules are arch §5's, from D-103, D-108 and D-123:

- One reader. The worker holds a Postgres advisory lock while it reads, and a second worker
  logs that the queue is taken and waits.
- A try is a read, counted by pgmq's read_ct, so a crash counts as one. After a failed try the
  message goes back to the head of the line, and the worker waits and reads it again before any
  newer one. Taking the lock unhides every message a stopped worker left hidden.
- The third failure archives the message and clears its photo's processed_at in one
  transaction, or rejects its pending reference as `failed` (D-172), then logs it and reports it
  to Sentry. A missing upload object, a message that does not parse and an unknown job are
  archived on their first try.
- A message whose photo or reference row is gone, or whose photo is deleted, is deleted as done,
  with no archive and no report. media_delete is the exception: it is archived either way, and
  never unpublishes a photo (D-130, D-177).
- A lost connection to Postgres or R2 is waited out here, never by exiting, because every exit
  costs the unit's 10-second RestartSec and a fresh start. R2 refusing the worker's key or
  bucket is waited out the same way.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from typing import Any
from uuid import UUID

import sentry_sdk
from pydantic import ValidationError

from app.db import Archive, DatabaseUnavailable, Store
from app.images import DecodeError
from app.jobs import face_process, media_delete
from app.jobs.base import ArchiveNow, Job, JobContext, JobMessage
from app.queue import Message
from app.storage import (
    DELETE_AHEAD,
    READ_AHEAD,
    ObjectMissing,
    ObjectTooLarge,
    PhotoSpaceGone,
    Storage,
    StorageUnavailable,
    media_prefix,
)

log = logging.getLogger("momentlens.worker.loop")

MAX_TRIES = 3
VISIBILITY_TIMEOUT_S = 120
# An idle queue is asked ten times a second. At one a second a photo waited 570 ms at the median
# before its job began, and a read of the empty queue costs Postgres well under a millisecond.
POLL_INTERVAL_S = 0.1
RETRY_WAIT_S = 5.0
LOCK_WAIT_S = 10.0

# Errors that say what went wrong in their message, so their traceback adds nothing to the log.
_EXPECTED = (DecodeError, ObjectTooLarge, StorageUnavailable)


def report_archive(
    *,
    kind: str,
    job: str | None,
    msg_id: int,
    media_id: UUID | None,
    read_ct: int,
    reason: str,
    error: BaseException | None = None,
    reference_id: UUID | None = None,
) -> None:
    """Sends one archived message to Sentry, the only thing the worker reports (D-123).

    A no-op while Sentry is off. The event carries ids and the reason, never a photo or a person.
    """
    with sentry_sdk.new_scope() as scope:
        scope.set_tag("job", job or "unknown")
        scope.set_tag("archive_reason", kind)
        scope.set_context(
            "message",
            {
                "msg_id": msg_id,
                "media_id": str(media_id) if media_id else None,
                "face_reference_id": str(reference_id) if reference_id else None,
                "read_ct": read_ct,
            },
        )
        scope.fingerprint = ["worker-archive", job or "unknown", kind]
        if error is not None and not isinstance(error, _EXPECTED):
            sentry_sdk.capture_exception(error)
        else:
            sentry_sdk.capture_message(
                f"Archived a {job or 'malformed'} message: {reason}", "error"
            )


@dataclass
class Worker:
    store: Store
    storage: Storage
    jobs: Mapping[str, Job]
    stop: threading.Event
    report: Callable[..., None] = report_archive
    startup_sweep: Callable[[], None] | None = None
    retry_wait_s: float = RETRY_WAIT_S
    poll_interval_s: float = POLL_INTERVAL_S
    lock_wait_s: float = LOCK_WAIT_S
    # First wait and longest wait, doubling between.
    reconnect_wait_s: tuple[float, float] = (1.0, 60.0)
    storage_wait_s: tuple[float, float] = (5.0, 60.0)
    _reconnect_wait: float = field(init=False)
    _waiting_for_lock: bool = field(init=False, default=False)
    _startup_swept: bool = field(init=False, default=False)

    def __post_init__(self) -> None:
        self._reconnect_wait = self.reconnect_wait_s[0]

    def run(self) -> None:
        """Runs until `stop` is set. A job in progress finishes first."""
        while not self.stop.is_set():
            self.step()

    def step(self) -> bool:
        """One pass: take the queue if needed, then read and handle one message.

        True when a message was handled. An error that is not about a connection propagates,
        and main exits so systemd restarts the worker.
        """
        try:
            if not self.store.locked and not self._take_queue():
                return False
            message = self.store.read(VISIBILITY_TIMEOUT_S)
            self._reconnect_wait = self.reconnect_wait_s[0]
            if message is None:
                self.stop.wait(self.poll_interval_s)
                return False
            self._read_ahead(message)
            self._empty_ahead(message)
            self._handle(message)
            return True
        except DatabaseUnavailable as error:
            log.warning(
                "lost the database connection (%s), connecting again in %.0fs",
                error,
                self._reconnect_wait,
            )
            self.store.close()
            self.stop.wait(self._reconnect_wait)
            self._reconnect_wait = min(self._reconnect_wait * 2, self.reconnect_wait_s[1])
            return False

    # --- taking the queue -------------------------------------------------------------------

    def _take_queue(self) -> bool:
        self.store.connect()
        if not self.store.try_lock():
            if not self._waiting_for_lock:
                log.warning(
                    "the %s queue is taken: another worker holds its lock. Waiting until that"
                    " worker stops (hb §13.4)",
                    self.store.queue,
                )
                self._waiting_for_lock = True
            self.stop.wait(self.lock_wait_s)
            return False
        self._waiting_for_lock = False
        unhidden = self.store.unhide()
        log.info("took the %s queue lock", self.store.queue)
        if unhidden:
            log.warning(
                "made %d message(s) a stopped worker left hidden readable again, each read"
                " counted as a try: msg_ids=%s",
                len(unhidden),
                unhidden,
            )
        if self.startup_sweep is not None and not self._startup_swept:
            try:
                self.startup_sweep()
                self._startup_swept = True
            except DatabaseUnavailable:
                raise
            except Exception:
                log.exception("startup sweep failed; continuing to serve the queue")
        return True

    def _read_ahead(self, message: Message) -> None:
        """Starts fetching the uploads of this photo and the next ones in the queue. A fetch from R2
        takes longer than the median photo's whole computation, so the worker used to wait for most
        of it. This photo is in the list so that its own early fetch is kept, not let go."""
        bodies = [message.body, *self.store.next_messages(message.msg_id, READ_AHEAD)]
        ids = [
            media_id
            for body in bodies
            if isinstance(body, dict) and body.get("job") == face_process.NAME
            if (media_id := _uuid(body.get("media_id"))) is not None
        ]
        self.storage.read_ahead(self.store.upload_keys(ids) if ids else [])

    def _empty_ahead(self, message: Message) -> None:
        """Deletes the files of this deletion and of those right behind it in one go. It stops at
        the first message of another job, which may still write files for a photo further back.
        Each deletion is then read, counted and committed on its own as before.

        A message read before is left to its job alone: if the batch is what stopped the worker, the
        third read has to come to the archive."""
        ids: list[UUID] = []
        if _deletes(message.body) is not None and message.read_ct == 1:
            behind = self.store.next_messages(message.msg_id, DELETE_AHEAD - 1)
            for body in [message.body, *behind]:
                media_id = _deletes(body)
                if media_id is None:
                    break
                ids.append(media_id)
        allowed = self.store.without_live(ids) if ids else []
        self.storage.empty_ahead([media_prefix(media_id) for media_id in allowed])

    # --- one message ------------------------------------------------------------------------

    def _handle(self, message: Message) -> None:
        parsed = self._parse(message)
        if parsed is None:
            return
        job, body = parsed
        ids = Ids(
            getattr(body, "media_id", None),
            getattr(body, "face_reference_id", None),
            getattr(body, "event_id", None),
            unpublish=None
            if job.unpublish_on_failure is None
            else lambda: job.unpublish_on_failure(self.store, body),
        )
        where = _where(job.name, message, ids)

        if message.read_ct > MAX_TRIES:
            self._final(
                message,
                job.name,
                ids,
                kind="stopped",
                known=True,
                reason=f"{message.read_ct - 1} earlier reads never finished, so the worker"
                " stopped during each try",
            )
            return

        ctx = JobContext(self.store, self.storage, message.msg_id, where)
        started = time.monotonic()
        try:
            job.run(ctx, body)
            if not ctx.committed:
                self.store.delete(message.msg_id)
        except DatabaseUnavailable:
            raise
        except ObjectMissing as error:
            self._final(
                message, job.name, ids, kind="missing_object", known=True, reason=str(error)
            )
        except ObjectTooLarge as error:
            self._final(
                message, job.name, ids, kind="object_too_large", known=True, reason=str(error)
            )
        except DecodeError as error:
            self._final(message, job.name, ids, kind=error.kind, known=True, reason=str(error))
        except ArchiveNow as error:
            self._final(message, job.name, ids, kind=error.kind, known=True, reason=str(error))
        except StorageUnavailable as error:
            self._failed_try(message, job.name, ids, error)
            self._wait_for_storage(disk=isinstance(error, PhotoSpaceGone))
        except Exception as error:
            self._failed_try(message, job.name, ids, error)
        else:
            log.info("%s done in %dms", where, (time.monotonic() - started) * 1000)

    def _parse(self, message: Message) -> tuple[Job, JobMessage] | None:
        body = message.body
        name = body.get("job") if isinstance(body, dict) else None
        if not isinstance(name, str):
            self._final(
                message,
                None,
                _ids_in(body),
                kind="malformed",
                known=False,
                reason="the message has no job name",
            )
            return None
        job = self.jobs.get(name)
        if job is None:
            self._final(
                message,
                name,
                _ids_in(body),
                kind="unknown_job",
                known=False,
                reason=f"this worker has no job named {name!r}",
            )
            return None
        try:
            return job, job.message.model_validate(body)
        except ValidationError as error:
            self._final(
                message,
                name,
                _ids_in(body),
                kind="malformed",
                known=False,
                reason=f"the message does not parse: {_summary(error)}",
            )
            return None

    def _failed_try(self, message: Message, job: str, ids: Ids, error: Exception) -> None:
        trace = None if isinstance(error, _EXPECTED) else error
        if message.read_ct >= MAX_TRIES:
            self._final(
                message,
                job,
                ids,
                kind="failed",
                known=True,
                reason=f"failed {MAX_TRIES} tries, the last with {type(error).__name__}: {error}",
                error=error,
            )
            return
        log.warning(
            "%s failed with %s: %s. Reading it again in %.0fs, before any newer message",
            _where(job, message, ids),
            type(error).__name__,
            error,
            self.retry_wait_s,
            exc_info=trace,
        )
        self.store.retry_later(message.msg_id)
        self.stop.wait(self.retry_wait_s)

    def _final(
        self,
        message: Message,
        job: str | None,
        ids: Ids,
        *,
        kind: str,
        known: bool,
        reason: str,
        error: Exception | None = None,
    ) -> None:
        """Archives the message, or deletes it as done when its known job's row is gone or its
        photo is deleted."""
        where = _where(job, message, ids)
        result = self.store.archive(
            message.msg_id,
            ids.media_id,
            gone_is_done=known,
            reference_id=ids.reference_id,
            deletes_media=job == media_delete.NAME,
            unpublish=self._to_unpublish(where, ids),
        )
        if result is Archive.GONE:
            log.info("%s the row is gone, so the message is done (arch §5)", where)
            return
        if result is Archive.DELETED:
            log.info("%s the photo is deleted, so the message is done (D-130)", where)
            return
        if result is Archive.UNPUBLISHED:
            unpublished = " Cleared processed_at, so the photo left the album (D-108)."
        elif result is Archive.REJECTED:
            unpublished = " Set the reference rejected as failed, so the app stops waiting (D-172)."
        else:
            unpublished = ""
        log.error(
            "%s archived, %s: %s.%s Send it from pgmq.a_%s back to %s to run it again (arch §5)",
            where,
            kind,
            reason,
            unpublished,
            self.store.queue,
            self.store.queue,
            exc_info=None if error is None or isinstance(error, _EXPECTED) else error,
        )
        self.report(
            kind=kind,
            job=job,
            msg_id=message.msg_id,
            media_id=ids.media_id,
            read_ct=message.read_ct,
            reason=reason,
            error=error,
            reference_id=ids.reference_id,
        )

    def _to_unpublish(self, where: str, ids: Ids) -> list[UUID]:
        """The photos a final failure of a message that names no one photo takes out of the
        album (D-178). A lost connection propagates, so the message is read again after the
        reconnect and archived then."""
        if ids.unpublish is None:
            return []
        try:
            return list(ids.unpublish())
        except DatabaseUnavailable:
            raise
        except Exception:
            # The job's own reading of what changed failed too. Archiving without unpublishing
            # could leave a photo up with a face it should now blur, and raising would restart
            # the worker onto the same message. So it fails closed: every photo with a face in
            # the event leaves the album until the message is sent again.
            log.exception(
                "%s could not tell which photos changed, so every photo with a face in the event"
                " is unpublished",
                where,
            )
            if ids.event_id is None:
                raise
            return [p.row.id for p in self.store.event_photos(ids.event_id)]

    def _wait_for_storage(self, *, disk: bool = False) -> None:
        """Holds the next read until R2 answers, so an outage costs one try, not three. `disk` also
        waits for the photo space, which the failed job needs (D-209)."""
        wait = self.storage_wait_s[0]
        failed = False
        while not self.stop.is_set():
            if disk and not self.storage.disk_ready():
                why = "the photo space is not mounted (hb §13.3.3)"
            elif not self.storage.reachable():
                why = "R2 does not answer or refuses the worker's R2_* settings"
            else:
                if failed:
                    log.info("storage answers again")
                return
            failed = True
            log.warning("%s, checking again in %.0fs before the next read", why, wait)
            self.stop.wait(wait)
            wait = min(wait * 2, self.storage_wait_s[1])


@dataclass(frozen=True)
class Ids:
    """The row a message names: a photo, or a reference for reference_process (D-172)."""

    media_id: UUID | None = None
    reference_id: UUID | None = None
    # reprocess names an event, not a photo (arch §5).
    event_id: UUID | None = None
    # The photos to unpublish on a final failure, for a job that has the hook.
    unpublish: Callable[[], Any] | None = field(default=None, compare=False)


def _where(job: str | None, message: Message, ids: Ids) -> str:
    if ids.reference_id is not None:
        row = f"face_reference_id={ids.reference_id}"
    elif ids.media_id is None and ids.event_id is not None:
        row = f"event_id={ids.event_id}"
    else:
        row = f"media_id={ids.media_id}"
    return f"job={job or '?'} msg_id={message.msg_id} {row} try={message.read_ct}"


def _ids_in(body: Any) -> Ids:
    """The rows a message names, when it names any, even if the rest does not parse."""
    if not isinstance(body, dict):
        return Ids()
    return Ids(_uuid(body.get("media_id")), _uuid(body.get("face_reference_id")))


def _deletes(body: Any) -> UUID | None:
    """The photo a media_delete message names, or None for any other message."""
    if not isinstance(body, dict) or body.get("job") != media_delete.NAME:
        return None
    return _uuid(body.get("media_id"))


def _uuid(value: Any) -> UUID | None:
    try:
        return UUID(str(value))
    except ValueError:
        return None


def _summary(error: ValidationError) -> str:
    # Field names and pydantic's messages, never the values, which could be anything.
    return "; ".join(
        f"{'.'.join(str(part) for part in item['loc']) or 'message'}: {item['msg']}"
        for item in error.errors()
    )
