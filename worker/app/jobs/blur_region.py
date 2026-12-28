"""blur_region: rebuild a photo's files with every stored region (D-83).

A manual_blur_region row added or deleted sends this message (arch:manual_blur_region). No ML: the
faces are the rows face_process stored, and matching compares their stored embeddings, so nothing
detects again (D-66, root invariant 10). The job reads the photo's regions as they are now, so two
quick draws run twice and the second run carries both.

- A deleted photo's message is done with nothing read: nobody can restore it, and media_delete
  is queued behind (D-130).
- app/variants.py decides which faces the public file and each Do Not Publish subject's file blur,
  the same function face_process uses, against the event's flagged references as they are now.
- Verifies `sha256(upload.jpg) == media.content_hash` before decoding, archiving on try 1 as
  `hash_mismatch` (and clearing `processed_at`) on mismatch (root invariant 7, D-108, D-212).
- With a face to blur or a region, it writes the public file and every unshared subject's file,
  each with its thumbnail, at the next version's attempt-unique keys, then points the row and the
  subject rows at them, and sets each face's `(dnp_subject_id, dnp_shared)` (D-178, D-212).
- With neither, it points `public_key` back at `upload_key`, keeps no subject, and still writes a
  fresh worker thumbnail at `public_thumb_v{n}_{attempt}.webp` (arch §3, root invariant 13, D-212).
  While arch §6 has no match threshold every face is one to blur, so a photo with a face never
  points back at the upload.
- Either way the update bumps variant_version (root invariant 2) and sets processed_at when it is
  null, so a message re-sent from the archive republishes the photo (D-171).
- After the commit it deletes the files the rows stopped pointing at, never an upload key. On a
  lost version guard (`not written`), it deletes only this attempt's files (D-212).
"""

from __future__ import annotations

import logging
from typing import Literal

from app import images, storage, variants
from app.ai import matching
from app.db import Tx
from app.jobs.base import ArchiveNow, Job, JobContext, MediaMessage
from app.storage import HashMismatch

log = logging.getLogger("momentlens.worker.jobs")

NAME = "blur_region"


class Message(MediaMessage):
    job: Literal["blur_region"]


def run(ctx: JobContext, message: Message) -> None:
    where = ctx.where
    media_id = message.media_id

    row = ctx.store.media_for_job(media_id)
    if row is None:
        log.info("%s the row is gone, so the message is done (arch §5)", where)
        return
    if row.deleted:
        log.info("%s the photo is deleted, so the message is done (D-130)", where)
        return
    if row.variant_version == 0:
        # No job has written the row, so it has no public files to rebuild and add_blur_region
        # refuses it as unprocessed.
        log.info(
            "%s variant_version=0, nothing published to rebuild, so the message is done", where
        )
        return

    regions = ctx.store.blur_regions(media_id)
    stored = ctx.store.faces(media_id)
    old_subjects = ctx.store.dnp_subjects(media_id)
    # Read at call time, so a test's own threshold reaches it (D-104).
    threshold = matching.MATCH_THRESHOLD
    flagged = ctx.store.flagged_references(row.event_id) if stored and threshold is not None else []
    chosen = variants.plan(stored, flagged, threshold)
    version = row.variant_version + 1

    # The upload key comes from the row, which the API wrote (root invariant 12). Verify SHA-256
    # before decoding; a mismatch archives on try 1 and unpublishes the photo (D-108, D-212).
    def load():
        raw = ctx.storage.read(row.upload_key, max_bytes=storage.MAX_PHOTO_BYTES)
        try:
            storage.verify_hash(raw, row.content_hash, row.upload_key)
        except HashMismatch as error:
            raise ArchiveNow("hash_mismatch", str(error)) from None
        return images.decode(raw)

    files = variants.write(
        ctx.storage,
        media_id,
        version,
        row.upload_key,
        load,
        stored,
        chosen,
        regions,
    )

    written = False

    def write(tx: Tx) -> None:
        nonlocal written
        written = tx.finish_blur_region(
            media_id,
            row.variant_version,
            files.public_key,
            files.public_thumb_key,
            files.subjects,
            [
                (f.id, s, shared)
                for f, s, shared in zip(
                    stored, chosen.face_subjects, chosen.face_shared, strict=True
                )
            ],
            files.public_display_key,
            files.public_thumbhash,
        )

    ctx.commit(write)
    if not written:
        # Another worker won the version guard; delete only this attempt's files (D-212).
        variants.delete_attempt(ctx.storage, where, files.written)
        log.info(
            "%s the row changed or went before the update (variant_version was %s), so nothing"
            " was written",
            where,
            row.variant_version,
        )
        return

    log.info(
        "%s %s with %d face(s) blurred in the public file, %d Do Not Publish subject(s) and %d"
        " region(s) at variant_version=%s%s",
        where,
        "pointed back at the upload" if files.public_key == row.upload_key else "rebuilt",
        len(chosen.public),
        len(files.subjects),
        len(regions),
        version,
        "" if row.published else ", republished (D-171)",
    )

    variants.delete_replaced(ctx.storage, where, row, old_subjects, files)


JOB = Job(name=NAME, message=Message, run=run)
