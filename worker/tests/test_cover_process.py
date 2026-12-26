"""cover_process: detect and blur every face in an event cover before serving it
(D-213, arch §3)."""

import re
from uuid import uuid4

import numpy as np
import pytest
from fakes import FakeStorage, FakeStore, drain, face_model, jpeg, make_worker, noise_jpeg

from app import blur, images
from app.ai import model
from app.db import DatabaseUnavailable
from app.jobs import REGISTRY
from app.storage import MAX_AUX_UPLOAD_BYTES

WIDTH, HEIGHT = 640, 512
FACE_BOX = [[160, 128, 320, 288, 0.92]]
FACE_CORE = (176, 240, 208, 272)


@pytest.fixture
def detected(monkeypatch):
    def load(boxes=FACE_BOX):
        loaded = face_model(boxes)
        monkeypatch.setattr(model, "_loaded", loaded)
        return loaded

    return load


def add_cover(store, storage, *, version=1, data=None, deleted=False, processed=False):
    event_id = uuid4()
    cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
    raw = noise_jpeg(WIDTH, HEIGHT) if data is None else data
    store.add_event(
        event_id,
        cover_key=cover_key,
        cover_version=version,
        cover_processed_at="earlier" if processed else None,
        deleted_at="now" if deleted else None,
    )
    storage.objects[cover_key] = raw
    msg_id = store.send(
        {"job": "cover_process", "event_id": str(event_id), "cover_version": version}
    )
    return event_id, cover_key, msg_id


def attempt_of(key: str) -> str:
    match = re.search(r"cover_public_v[1-9][0-9]*_([0-9a-f]{12})\.jpg$", key)
    assert match, f"missing 12-hex attempt token in {key}"
    return match.group(1)


def test_the_job_is_registered():
    assert "cover_process" in REGISTRY


def test_cover_blur_hides_every_detected_face_and_publishes_after_put(detected):
    detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    event_id, cover_key, msg_id = add_cover(store, storage)
    worker = make_worker(store, storage)

    drain(worker)

    row = store.state.events[event_id]
    assert row["cover_processed_at"] is not None
    public_key = row["cover_public_key"]
    attempt = attempt_of(public_key)
    assert public_key == f"events/{event_id}/cover_public_v1_{attempt}.jpg"
    assert public_key != cover_key
    assert storage.puts == [(public_key, "image/jpeg")]
    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []

    # The face region is heavily blurred while pixels outside the grown ellipse stay intact.
    plain = images.decode(blur.encode_full(images.decode(storage.objects[cover_key]))).astype(int)
    out = images.decode(storage.objects[public_key]).astype(int)
    y0, y1, x0, x1 = FACE_CORE
    assert np.abs(out[y0:y1, x0:x1] - plain[y0:y1, x0:x1]).mean() > 40
    assert np.abs(out[0:32, 0:32] - plain[0:32, 0:32]).mean() < 3


def test_cover_with_no_face_reuses_cover_key_and_writes_no_extra_object(detected):
    detected([])
    store, storage = FakeStore(), FakeStorage()
    event_id, cover_key, msg_id = add_cover(store, storage)

    drain(make_worker(store, storage))

    row = store.state.events[event_id]
    assert row["cover_public_key"] == cover_key
    assert row["cover_processed_at"] is not None
    assert storage.puts == []
    assert msg_id not in store.state.messages


def test_stale_cover_version_is_skipped_and_never_overwrites_newer_cover(detected):
    loaded = detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    event_id, cover_key, _ = add_cover(store, storage, version=2)
    store.state.messages.clear()
    msg_id = store.send({"job": "cover_process", "event_id": str(event_id), "cover_version": 1})

    drain(make_worker(store, storage))

    row = store.state.events[event_id]
    assert row["cover_version"] == 2 and row["cover_processed_at"] is None
    assert loaded.detector.calls == 0
    assert storage.reads == [] and storage.puts == []
    assert msg_id not in store.state.messages


def test_stale_cover_race_at_commit_deletes_only_its_own_attempt_and_keeps_cover_key(
    detected, monkeypatch
):
    detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    event_id, cover_key, _ = add_cover(store, storage, version=1)
    winner = f"events/{event_id}/cover_public_v2_aaaaaaaaaaaa.jpg"
    storage.objects[winner] = b"winner"
    real_tx = store.transaction

    def beat_it():
        store.state.events[event_id].update(
            cover_version=2, cover_public_key=winner, cover_processed_at="winner"
        )
        return real_tx()

    monkeypatch.setattr(store, "transaction", beat_it)
    drain(make_worker(store, storage))

    assert len(storage.puts) == 1
    assert storage.deletes == [storage.puts[0][0]]
    assert cover_key in storage.objects and winner in storage.objects


def test_lost_db_connection_during_cover_commit_deletes_nothing(detected):
    detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    add_cover(store, storage, version=1)
    store.faults["finish_cover_process"] = [DatabaseUnavailable("connection dropped")]

    make_worker(store, storage).step()

    assert len(storage.puts) == 1
    assert storage.deletes == []


def test_oversized_or_non_jpeg_cover_archives_on_try_1_and_stays_unpublished(detected):
    loaded = detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    event_id, _, msg_id = add_cover(store, storage, data=b"x" * (MAX_AUX_UPLOAD_BYTES + 1))
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.events[event_id]["cover_processed_at"] is None
    assert loaded.detector.calls == 0
    assert worker.report.calls[0]["kind"] == "object_too_large"

    event2, _, msg2 = add_cover(store, storage, data=b"\x89PNG\r\n\x1a\nnot-a-jpeg")
    drain(worker)
    assert store.state.archived[msg2].read_ct == 1
    assert store.state.events[event2]["cover_processed_at"] is None
    assert worker.report.calls[1]["kind"] == "invalid_image"


def test_replacing_a_cover_cleans_up_previous_blurred_cover_and_keeps_original(detected):
    detected(FACE_BOX)
    store, storage = FakeStore(), FakeStorage()
    event_id, cover_key, _ = add_cover(store, storage, version=2, data=jpeg(320, 240))
    old_blurred = f"events/{event_id}/cover_public_v1_111111111111.jpg"
    storage.objects[old_blurred] = b"old blurred cover"

    drain(make_worker(store, storage))

    assert old_blurred in storage.deletes
    assert cover_key in storage.objects
    assert store.state.events[event_id]["cover_public_key"] in storage.objects
