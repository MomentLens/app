"""Startup sweeps: 14-day deleted-event retention, orphan R2 cleanup, and unpublished reprocess
recovery (D-184, D-185, D-213, arch §5).

Because the dev/demo VM stays deallocated most of the day, these sweeps run once at worker
startup right after acquiring the queue advisory lock rather than on a fixed-hour cron.

1. `purge_expired_events`: hard-deletes soft-deleted events past D-184's 14-day window after
   removing every file under each event's photos, references, and `events/{id}/` folder.
2. `clean_orphan_objects`: removes unreferenced app objects older than `ORPHAN_GRACE` (1 hour,
   safely past the 15-minute presigned PUT TTL), while preserving live keys, upload keys,
   `PROBE_KEY`, keys that are not the app's, and any in-flight recent uploads.
   On the server this and the purge cover the photo space on the disk as well (D-209).
3. `enqueue_unpublished_reprocesses`: enqueues one `reprocess` job per live event holding an
   unpublished versioned photo (`p6-account-02`).
4. `enqueue_unprocessed_covers`: enqueues one `cover_process` job per live event whose cover has
   not been through it: a cover from before S-41, or one whose job failed for good.

The cover sweep runs first. It touches only Postgres, so an R2 outage that ends the others early
cannot leave covers hidden until the next start.
"""

from __future__ import annotations

import logging
import re
from datetime import UTC, datetime, timedelta

from app import storage as storage_module
from app.db import Store
from app.storage import Storage

log = logging.getLogger("momentlens.worker.retention")

# Well past the 15-minute presigned PUT TTL (D-105), so an in-flight upload whose completion
# request has not landed in Postgres yet is never mistaken for an orphan.
ORPHAN_GRACE = timedelta(hours=1)

_UUID_SEG = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
_APP_KEY_RE = re.compile(
    rf"^(?:{_UUID_SEG}/.+|events/{_UUID_SEG}/cover(?:_public)?_.+\.jpg|"
    rf"users/{_UUID_SEG}/(?:avatar_.+\.jpg|events/{_UUID_SEG}/reference_.+\.jpg))$"
)


def purge_expired_events(store: Store, storage: Storage) -> int:
    """Deletes R2 objects and then hard-deletes every soft-deleted event past the 14-day window.
    Returns the number of events hard-deleted."""
    expired = store.expired_deleted_events()
    purged = 0
    for event in expired:
        deleted_objects = 0
        for media_id in store.event_media_ids(event.id):
            for key in storage.list(storage_module.media_prefix(media_id)):
                storage.delete(key)
                deleted_objects += 1
        for ref_key in store.event_reference_keys(event.id):
            storage.delete(ref_key)
            deleted_objects += 1
        for cover_key in storage.list(storage_module.event_prefix(event.id)):
            storage.delete(cover_key)
            deleted_objects += 1
        if store.delete_expired_event(event.id):
            purged += 1
            log.info(
                "retention purged expired event_id=%s (%d R2 object(s) deleted)",
                event.id,
                deleted_objects,
            )
    return purged


def clean_orphan_objects(store: Store, storage: Storage, *, now: datetime | None = None) -> int:
    """Deletes unreferenced app objects older than ORPHAN_GRACE while preserving live rows,
    upload keys, `PROBE_KEY`, keys that are not the app's, and recent uploads. Deletes nothing when
    the database names under half of the app's objects."""
    cutoff = (now if now is not None else datetime.now(UTC)) - ORPHAN_GRACE
    referenced = store.referenced_r2_keys()
    ours = 0
    unnamed: list[storage_module.StoredObject] = []
    for obj in storage.list_objects(""):
        if obj.key == storage_module.PROBE_KEY or not _APP_KEY_RE.match(obj.key):
            continue
        ours += 1
        if obj.key not in referenced:
            unnamed.append(obj)
    # A worker beside the wrong database, a laptop's own or a standby's before its restore, finds
    # rows for few of the bucket's files or for none, and would delete everybody's photos.
    if len(unnamed) * 2 > ours:
        log.error(
            "retention deleted no orphans: the database names only %d of %d files in the bucket,"
            " so it may be the wrong database",
            ours - len(unnamed),
            ours,
        )
        return 0
    deleted = 0
    for obj in unnamed:
        if obj.last_modified is None:
            continue
        modified = (
            obj.last_modified.replace(tzinfo=UTC)
            if obj.last_modified.tzinfo is None
            else obj.last_modified
        )
        if modified > cutoff:
            continue
        storage.delete(obj.key)
        deleted += 1
    if deleted:
        log.info("retention deleted %d orphaned R2 object(s)", deleted)
    return deleted


def enqueue_unpublished_reprocesses(store: Store) -> int:
    """Enqueues one `reprocess` job per live event holding an unpublished versioned photo."""
    count = store.enqueue_unpublished_reprocesses()
    if count:
        log.info(
            "startup sweep enqueued %d reprocess job(s) for events with unpublished versioned"
            " photos (p6-account-02)",
            count,
        )
    return count


def enqueue_unprocessed_covers(store: Store) -> int:
    """Enqueues one `cover_process` job per live event whose cover nobody can see yet."""
    count = store.enqueue_unprocessed_covers()
    if count:
        log.info("startup sweep enqueued %d cover_process job(s) for unprocessed covers", count)
    return count


def run_startup_sweep(store: Store, storage: Storage) -> None:
    """Runs all four startup sweeps in order: cover recovery, expired retention, orphan R2
    cleanup, then reprocess recovery."""
    enqueue_unprocessed_covers(store)
    purge_expired_events(store, storage)
    clean_orphan_objects(store, storage)
    enqueue_unpublished_reprocesses(store)
