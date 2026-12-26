"""cover_process: detect and blur every face on an event cover before serving it (D-213, arch §3).

`set_event_cover` sets `event.cover_key`, clears `cover_public_key` and `cover_processed_at`,
bumps `cover_version`, and enqueues this job in one transaction. Invite previews and event reads
return `cover_public_key` only once `cover_processed_at` is set, so an unblurred face on a cover
never reaches an invite holder.

1. Acts only when the event exists, is not deleted, holds a `cover_key`, matches the message's
   `cover_version`, and has `cover_processed_at` null. Otherwise the message is done.
2. Reads `cover_key` with the 10 MB auxiliary cap and decodes it through `app.images.decode`.
3. Runs one detection pass (`app.ai.faces.detect`).
4. When zero faces are detected, reuses `cover_key` as `cover_public_key` with no extra upload.
   When one or more faces are detected, blurs every detected face at D-65/D-212's strength and
   writes `events/{event_id}/cover_public_v{cover_version}_{attempt}.jpg`.
5. Commits `cover_public_key` and `cover_processed_at = now()` with the message delete. On a lost
   version race (`not written`), deletes only this attempt's file and never `cover_key`. After a
   committed write, deletes older `cover_public_v...` objects under `events/{event_id}/`.
"""

from __future__ import annotations

import logging
import re
from typing import Literal
from uuid import UUID

from pydantic import Field

from app import blur, images, storage, variants
from app.ai import faces
from app.db import Tx
from app.jobs.base import Job, JobContext, JobMessage

log = logging.getLogger("momentlens.worker.jobs")

NAME = "cover_process"

_COVER_PUBLIC_RE = re.compile(r"/cover_public_v([1-9][0-9]*)_[0-9a-f]{12}\.jpg$")


class Message(JobMessage):
    job: Literal["cover_process"]
    event_id: UUID
    cover_version: int = Field(ge=1)


def run(ctx: JobContext, message: Message) -> None:
    where = ctx.where
    row = ctx.store.event_cover_for_job(message.event_id)
    if row is None:
        log.info("%s the event is gone, so the message is done", where)
        return
    if row.deleted:
        log.info("%s the event is deleted, so the message is done", where)
        return
    if row.cover_key is None:
        log.info("%s the event has no cover_key, so the message is done", where)
        return
    if row.cover_version != message.cover_version:
        log.info(
            "%s cover_version=%s differs from message cover_version=%s, so the message is done",
            where,
            row.cover_version,
            message.cover_version,
        )
        return
    if row.processed:
        log.info(
            "%s cover_version=%s is already processed, so the message is done",
            where,
            row.cover_version,
        )
        return

    raw = ctx.storage.read(row.cover_key, max_bytes=storage.MAX_AUX_UPLOAD_BYTES)
    image = images.decode(raw)
    found = faces.detect(image)

    written_key: str | None = None
    if found:
        attempt = storage.new_attempt()
        public_key = storage.cover_public_key(row.id, row.cover_version, attempt)
        blurred = blur.apply(image, found, ())
        ctx.storage.put(public_key, blur.encode_full(blurred), "image/jpeg")
        written_key = public_key
    else:
        public_key = row.cover_key

    written = False

    def write(tx: Tx) -> None:
        nonlocal written
        written = tx.finish_cover_process(row.id, row.cover_version, public_key)

    ctx.commit(write)
    if not written:
        if written_key is not None:
            variants.delete_attempt(ctx.storage, where, (written_key,))
        log.info(
            "%s the event cover changed or went before the update (cover_version was %s)",
            where,
            row.cover_version,
        )
        return

    _cleanup_old_covers(ctx, where, row.id, row.cover_version, row.cover_key, public_key)
    log.info(
        "%s published cover_version=%s with %d face(s) blurred",
        where,
        row.cover_version,
        len(found),
    )


def _cleanup_old_covers(
    ctx: JobContext,
    where: str,
    event_id: UUID,
    version: int,
    cover_key: str,
    public_key: str,
) -> None:
    """Deletes older derived `cover_public_v*` objects for this event, keeping the active
    `cover_key`, `public_key`, and any concurrent higher version."""
    keep = {cover_key, public_key}
    prefix = storage.event_prefix(event_id)
    try:
        listed = ctx.storage.list(prefix)
    except Exception:
        log.warning("%s could not list %s for old cover cleanup", where, prefix, exc_info=True)
        return
    gone = []
    for key in listed:
        if key in keep:
            continue
        match = _COVER_PUBLIC_RE.search(key)
        if match is None:
            continue
        if int(match.group(1)) > version:
            continue
        gone.append(key)
    variants.delete_attempt(ctx.storage, where, gone)


JOB = Job(name=NAME, message=Message, run=run)
