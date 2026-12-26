"""Startup sweeps: 14-day deleted-event retention, orphan R2 cleanup, and unpublished reprocess
recovery (D-184, D-185, D-213, arch §5)."""

from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fakes import FakeStorage, FakeStore

from app.db import DnpSubject
from app.jobs import retention
from app.storage import PROBE_KEY


def test_purge_expired_events_deletes_expired_r2_and_rows_and_keeps_active_and_in_window():
    store, storage = FakeStore(), FakeStorage()
    now = datetime.now(UTC)

    expired = uuid4()
    in_window = uuid4()
    active = uuid4()

    for ev, deleted_at in (
        (expired, now - timedelta(days=14, minutes=5)),
        (in_window, now - timedelta(days=13, hours=23)),
        (active, None),
    ):
        cover_key = f"events/{ev}/cover_{uuid4()}.jpg"
        cover_pub = f"events/{ev}/cover_public_v1_a1b2c3d4e5f6.jpg"
        store.add_event(
            ev,
            cover_key=cover_key,
            cover_public_key=cover_pub,
            cover_version=1,
            cover_processed_at="now",
            deleted_at=deleted_at,
        )
        storage.objects[cover_key] = b"cover"
        storage.objects[cover_pub] = b"cover-pub"
        media_id = store.add_media(event_id=ev)
        storage.objects[f"{media_id}/upload.jpg"] = b"upload"
        storage.objects[f"{media_id}/public_thumb_v1_a1b2c3d4e5f6.webp"] = b"thumb"
        ref_id = store.add_reference(event_id=ev)
        storage.objects[store.state.references[ref_id]["photo_key"]] = b"ref"

    expired_media = [m for m, r in store.state.media.items() if r["event_id"] == expired]
    expired_refs = [
        r["photo_key"] for r in store.state.references.values() if r["event_id"] == expired
    ]
    kept_keys = {
        k
        for k in storage.objects
        if not k.startswith(f"events/{expired}/")
        and not any(k.startswith(f"{m}/") for m in expired_media)
        and k not in expired_refs
    }

    purged = retention.purge_expired_events(store, storage)

    assert purged == 1
    assert expired not in store.state.events
    assert in_window in store.state.events and active in store.state.events
    assert not any(r["event_id"] == expired for r in store.state.media.values())
    assert set(storage.objects) == kept_keys


def test_orphan_cleanup_deletes_stale_unreferenced_objects_and_keeps_live_uploads_and_backups():
    store, storage = FakeStore(), FakeStorage()
    now = datetime.now(UTC)
    old_time = now - timedelta(hours=2)
    recent_time = now - timedelta(minutes=10)

    event_id = uuid4()
    cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
    cover_pub = f"events/{event_id}/cover_public_v1_a1b2c3d4e5f6.jpg"
    store.add_event(
        event_id,
        cover_key=cover_key,
        cover_public_key=cover_pub,
        cover_version=1,
        cover_processed_at="now",
    )

    media_id = store.add_media(
        event_id=event_id,
        variant_version=2,
        processed_at="now",
        public_key=f"{uuid4()}/unused",
    )
    pub_key = f"{media_id}/public_v2_a1b2c3d4e5f6.jpg"
    pub_thumb = f"{media_id}/public_thumb_v2_a1b2c3d4e5f6.webp"
    pub_disp = f"{media_id}/public_display_v2_a1b2c3d4e5f6.jpg"
    store.state.media[media_id].update(
        public_key=pub_key, public_thumb_key=pub_thumb, public_display_key=pub_disp
    )
    sub_id = uuid4()
    sub = DnpSubject(
        subject_id=sub_id,
        variant_key=f"{media_id}/{sub_id}_v2_a1b2c3d4e5f6.jpg",
        variant_thumb_key=f"{media_id}/{sub_id}_thumb_v2_a1b2c3d4e5f6.webp",
        variant_display_key=f"{media_id}/{sub_id}_display_v2_a1b2c3d4e5f6.jpg",
    )
    store.state.subjects[media_id] = [sub]
    ref_id = store.add_reference(event_id=event_id)
    ref_key = store.state.references[ref_id]["photo_key"]
    avatar_key = f"users/{uuid4()}/avatar_{uuid4()}.jpg"
    store.state.avatars.add(avatar_key)

    live_keys = {
        cover_key,
        cover_pub,
        f"{media_id}/upload.jpg",
        f"{media_id}/upload_thumb.webp",
        pub_key,
        pub_thumb,
        pub_disp,
        sub.variant_key,
        sub.variant_thumb_key,
        sub.variant_display_key,
        ref_key,
        avatar_key,
    }
    protected_keys = {
        "backups/2026-12-26T120000Z.sql.age",
        PROBE_KEY,
        f"events/{event_id}/cover_{uuid4()}.jpg",  # in-flight cover upload (recent)
    }
    orphan_keys = {
        f"{media_id}/public_v1_000000000000.jpg",
        f"{uuid4()}/upload.jpg",
        f"events/{event_id}/cover_public_v1_000000000000.jpg",
        f"users/{uuid4()}/avatar_{uuid4()}.jpg",
    }

    for k in live_keys | orphan_keys | {"backups/2026-12-26T120000Z.sql.age", PROBE_KEY}:
        storage.objects[k] = b"old"
        storage.modified[k] = old_time
    inflight_cover = next(k for k in protected_keys if k.startswith("events/"))
    storage.objects[inflight_cover] = b"recent"
    storage.modified[inflight_cover] = recent_time

    deleted = retention.clean_orphan_objects(store, storage, now=now)

    assert deleted == len(orphan_keys)
    assert set(storage.deletes) == orphan_keys
    assert (live_keys | protected_keys) <= set(storage.objects)


def test_orphan_cleanup_deletes_nothing_beside_the_wrong_database(caplog):
    """A laptop's empty database, or a standby's before its restore, with the shared bucket."""
    store, storage = FakeStore(), FakeStorage()
    old = datetime.now(UTC) - timedelta(days=2)
    for _ in range(3):
        key = f"{uuid4()}/upload.jpg"
        storage.objects[key] = b"photo"
        storage.modified[key] = old
    media_id = store.add_media()
    storage.objects[f"{media_id}/upload.jpg"] = b"photo"

    assert retention.clean_orphan_objects(store, storage) == 0
    assert len(storage.objects) == 4
    assert "wrong database" in caplog.text


def test_startup_sweep_enqueues_reprocess_for_unpublished_versioned_photos():
    store, storage = FakeStore(), FakeStorage()
    event_id = uuid4()
    store.add_event(event_id)
    store.add_media(event_id=event_id, variant_version=1, processed_at=None)

    retention.run_startup_sweep(store, storage)

    queued = [m.body for m in store.state.messages.values()]
    assert queued == [
        {
            "job": "reprocess",
            "subject_id": "00000000-0000-0000-0000-000000000000",
            "event_id": str(event_id),
        }
    ]


def test_startup_sweep_queues_a_cover_never_processed_even_when_r2_is_down(monkeypatch):
    store, storage = FakeStore(), FakeStorage()
    hidden, shown = uuid4(), uuid4()
    for event_id, processed in ((hidden, None), (shown, "now")):
        cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
        store.add_event(
            event_id,
            cover_key=cover_key,
            cover_public_key=cover_key if processed else None,
            cover_version=1,
            cover_processed_at=processed,
        )

    def down(prefix):
        raise RuntimeError("R2 is down")

    monkeypatch.setattr(storage, "list_objects", down)
    with pytest.raises(RuntimeError):
        retention.run_startup_sweep(store, storage)

    queued = [m.body for m in store.state.messages.values()]
    assert queued == [{"job": "cover_process", "event_id": str(hidden), "cover_version": 1}]
