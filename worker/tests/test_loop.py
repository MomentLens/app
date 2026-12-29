"""The loop's order, tries, lock, failure path and stop, over fakes (arch §5, D-103, D-123)."""

import hashlib
import io
import threading
from uuid import UUID, uuid4

import numpy as np
import pytest
from fakes import Crash, FakeStorage, FakeStore, FakeTx, drain, jpeg, make_worker

from app.db import DatabaseUnavailable
from app.jobs import REGISTRY, blur_region, face_process
from app.jobs.base import Job
from app.storage import Storage, StorageUnavailable


def photo(store, storage, data=None, **row):
    """A published photo at variant_version 1 with one blur region, so its blur_region message
    reads the upload and writes a version 2."""
    raw = jpeg(400, 300) if data is None else data
    hashed = raw[-1] if isinstance(raw, list) else raw
    row = {
        "variant_version": 1,
        "processed_at": "earlier",
        "content_hash": hashlib.sha256(hashed).hexdigest(),
    } | row
    media_id = store.add_media(**row)
    store.add_region(media_id, 0.25, 0.25, 0.5, 0.5)
    storage.objects[store.state.media[media_id]["upload_key"]] = raw
    msg_id = store.send({"job": "blur_region", "media_id": str(media_id)})
    return media_id, msg_id


def test_a_failed_message_runs_again_before_a_newer_one():
    store, storage = FakeStore(), FakeStorage()
    first, _ = photo(store, storage)
    second, _ = photo(store, storage)
    storage.put_faults = [RuntimeError("PUT failed")]

    drain(make_worker(store, storage))

    key = {m: store.state.media[m]["upload_key"] for m in (first, second)}
    assert storage.reads == [key[first], key[first], key[second]]
    assert store.state.media[first]["variant_version"] == 2
    assert store.state.media[second]["variant_version"] == 2


def test_the_next_photos_are_fetched_while_one_is_worked_on():
    store, storage = FakeStore(), FakeStorage()
    photo(store, storage)
    waiting = [store.add_media() for _ in range(3)]
    handled = store.add_media(variant_version=1)
    # Nothing behind the first message may stop it: an unknown job, a bad id, no body.
    store.send({"job": "blur_region", "media_id": str(uuid4())})
    store.send({"job": "face_process", "media_id": "not a uuid"})
    for media_id in [handled, *waiting]:
        store.send({"job": "face_process", "media_id": str(media_id)})
    worker = make_worker(store, storage)

    ahead = []
    while store.state.messages and len(ahead) < 4:
        worker.step()
        ahead = storage.ahead

    key = {m: store.state.media[m]["upload_key"] for m in waiting}
    # Itself and two messages ahead each time, and only photos face_process has still to handle.
    assert ahead == [[], [], [key[waiting[0]]], [key[waiting[0]], key[waiting[1]]]]


def test_each_upload_is_fetched_from_r2_once(monkeypatch):
    """Over the real Storage: a photo fetched early is the one its own job then reads."""
    fetched = []
    sample = jpeg(400, 300)

    class Client:
        def get_object(self, Bucket, Key):
            fetched.append(Key)
            return {"Body": io.BytesIO(sample)}

        def put_object(self, **kwargs):
            return {}

    monkeypatch.setattr(face_process.faces, "detect", lambda image: [])
    store = FakeStore()
    digest = hashlib.sha256(sample).hexdigest()
    photos = [store.add_media(content_hash=digest) for _ in range(5)]
    for media_id in photos:
        store.send({"job": "face_process", "media_id": str(media_id)})

    drain(make_worker(store, Storage(Client(), "bucket")))

    assert sorted(fetched) == sorted(store.state.media[m]["upload_key"] for m in photos)
    assert all(store.state.media[m]["processed_at"] is not None for m in photos)


def test_a_crash_counts_as_a_try():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage)
    storage.read_faults = [Crash()]

    with pytest.raises(Crash):
        make_worker(store, storage).step()
    # The process is gone, and its session and lock with it. The message stays hidden.
    store.close()
    assert store.state.messages[msg_id].hidden

    restarted = FakeStore(shared=store)
    drain(make_worker(restarted, storage))

    assert store.state.media[media_id]["variant_version"] == 2
    assert msg_id not in store.state.messages
    assert len(storage.reads) == 2


def test_a_message_three_crashes_hid_is_archived_without_running():
    store, storage = FakeStore(), FakeStorage()
    media_id = store.add_media(processed_at="earlier")
    msg_id = store.send({"job": "blur_region", "media_id": str(media_id)}, read_ct=3, hidden=True)
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 4
    assert store.state.media[media_id]["processed_at"] is None
    assert storage.reads == []
    assert [call["kind"] for call in worker.report.calls] == ["stopped"]


def test_startup_leaves_a_delayed_message_hidden():
    store = FakeStore()
    msg_id = store.send({"job": "blur_region", "media_id": str(uuid4())}, hidden=True)

    drain(make_worker(store))

    assert store.state.messages[msg_id].hidden
    assert store.state.messages[msg_id].read_ct == 0


def test_a_second_worker_cannot_take_the_lock():
    store, storage = FakeStore(), FakeStorage()
    first = make_worker(store, storage)
    assert not first.step()  # takes the lock, finds the queue empty
    assert store.locked

    other_store = FakeStore(shared=store)
    second = make_worker(other_store, storage)
    _, msg_id = photo(store, storage)

    assert not second.step()
    assert not other_store.locked
    assert store.state.messages[msg_id].read_ct == 0

    store.close()
    drain(second)
    assert other_store.locked
    assert msg_id not in store.state.messages


def test_a_lost_connection_reconnects_takes_the_lock_and_counts_the_try():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage)
    store.faults["media_for_job"] = [DatabaseUnavailable("server closed the connection")]
    worker = make_worker(store, storage)

    assert not worker.step()
    assert not store.locked and not store.connected
    assert store.state.messages[msg_id].hidden

    drain(worker)

    assert store.connects == 2
    assert store.state.media[media_id]["variant_version"] == 2
    assert len(storage.reads) == 1  # the first try died before it read R2


def test_a_lost_connection_while_connecting_is_waited_out():
    store = FakeStore()
    store.faults["connect"] = [DatabaseUnavailable("no route"), DatabaseUnavailable("no route")]
    worker = make_worker(store)

    assert not worker.step()
    assert not worker.step()
    assert not worker.step()

    assert store.locked


def test_an_r2_outage_costs_one_try_and_holds_the_queue_until_r2_answers():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage)
    storage.read_faults = [StorageUnavailable("R2 did not answer")]
    storage.probe_answers = [False, False, True]
    worker = make_worker(store, storage)

    assert worker.step()

    assert storage.probes == 3
    message = store.state.messages[msg_id]
    assert message.read_ct == 1 and not message.hidden
    assert store.state.media[media_id]["variant_version"] == 1

    drain(worker)
    assert store.state.media[media_id]["variant_version"] == 2
    assert store.state.archived == {}


def test_the_archive_and_the_unpublish_commit_together():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, data=b"not a jpeg", processed_at="earlier")
    store.state.messages[msg_id].read_ct = 2
    store.faults["archive_message"] = [RuntimeError("archive failed")]

    with pytest.raises(RuntimeError):
        make_worker(store, storage).step()

    assert store.state.media[media_id]["processed_at"] == "earlier"
    assert msg_id in store.state.messages
    assert store.state.archived == {}


def test_stop_lets_the_job_in_progress_finish_and_reads_nothing_more():
    store, storage = FakeStore(), FakeStorage()
    first, first_msg = photo(store, storage)
    _, second_msg = photo(store, storage)
    stop = threading.Event()

    def stop_midway(ctx, message):
        stop.set()  # SIGTERM arrives while this job runs
        blur_region.run(ctx, message)

    jobs = {"blur_region": Job("blur_region", blur_region.Message, stop_midway)}
    make_worker(store, storage, jobs=jobs, stop=stop).run()

    assert store.state.media[first]["variant_version"] == 2
    assert first_msg not in store.state.messages
    assert store.state.messages[second_msg].read_ct == 0


@pytest.mark.parametrize(
    "body",
    [
        "a string",
        ["a", "list"],
        {"media_id": "4b3c1d7e-2f7a-4f43-8d1b-0a8b6c5e9f10"},
        {"job": 7},
        {"job": "blur_region", "media_id": "not-a-uuid"},
        {"job": "blur_region"},
    ],
)
def test_a_message_that_does_not_parse_is_archived_on_the_first_try(body):
    store, storage = FakeStore(), FakeStorage()
    msg_id = store.send(body)
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert [call["kind"] for call in worker.report.calls] == ["malformed"]
    assert storage.reads == []


def test_a_message_that_does_not_parse_but_names_a_photo_unpublishes_it():
    store = FakeStore()
    media_id = store.add_media(processed_at="earlier")
    msg_id = store.send({"media_id": str(media_id)})

    drain(make_worker(store))

    assert msg_id in store.state.archived
    assert store.state.media[media_id]["processed_at"] is None


def test_an_unknown_job_is_archived_on_the_first_try_and_unpublishes_its_photo():
    store = FakeStore()
    media_id = store.add_media(processed_at="earlier")
    msg_id = store.send({"job": "thumbnail_dims", "media_id": str(media_id)})
    worker = make_worker(store)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.media[media_id]["processed_at"] is None
    assert [call["kind"] for call in worker.report.calls] == ["unknown_job"]


def test_an_unknown_job_is_archived_even_when_its_row_is_gone():
    store = FakeStore()
    msg_id = store.send({"job": "thumbnail_dims", "media_id": str(uuid4())})

    drain(make_worker(store))

    assert msg_id in store.state.archived


def test_registry_names_match_their_message_models():
    assert "blur_region" in REGISTRY
    for name, job in REGISTRY.items():
        assert job.name == name
        # Each message names its row by its own field; the extra one is ignored.
        body = {
            "job": name,
            "media_id": str(uuid4()),
            "face_reference_id": str(uuid4()),
            "subject_id": str(uuid4()),
            "event_id": str(uuid4()),
            "cover_version": 1,
        }
        assert job.message.model_validate(body).job == name


def test_a_deleted_photos_message_past_its_tries_is_done_without_an_archive_or_report():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, deleted_at="now")
    store.state.messages[msg_id].read_ct = 3
    worker = make_worker(store, storage)

    drain(worker)

    assert msg_id not in store.state.messages
    assert store.state.archived == {}
    assert worker.report.calls == []
    assert storage.reads == []


def test_media_delete_on_a_live_row_past_its_tries_is_archived_and_keeps_processed_at():
    store = FakeStore()
    media_id = store.add_media(variant_version=1, processed_at="earlier")
    msg_id = store.send({"job": "media_delete", "media_id": str(media_id)}, read_ct=3)
    worker = make_worker(store)

    drain(worker)

    assert msg_id in store.state.archived
    assert store.state.media[media_id]["processed_at"] == "earlier"
    assert [call["kind"] for call in worker.report.calls] == ["stopped"]


# --- a final failure of a message that names no one photo (D-178) ---------------------------


def _event_job(unpublish):
    from app.jobs.base import JobMessage

    class EventMessage(JobMessage):
        event_id: UUID

    def run(ctx, message):
        raise RuntimeError("boom")

    return Job(name="event_job", message=EventMessage, run=run, unpublish_on_failure=unpublish)


def test_a_final_failure_unpublishes_the_photos_the_job_names():
    store = FakeStore()
    event_id = uuid4()
    named = store.add_media(event_id=event_id, variant_version=1, processed_at="earlier")
    other = store.add_media(event_id=event_id, variant_version=1, processed_at="earlier")
    gone = uuid4()
    store.send({"job": "event_job", "event_id": str(event_id)})
    worker = make_worker(store, jobs={"event_job": _event_job(lambda s, m: [named, gone])})

    drain(worker)

    assert store.state.media[named]["processed_at"] is None
    assert store.state.media[other]["processed_at"] == "earlier"
    assert len(store.state.archived) == 1


def test_a_final_failure_locks_every_photo_in_id_order_before_it_unpublishes_one(monkeypatch):
    """Unpublishing takes the event's change number and holds its row. A delete holding a photo
    this archive had not locked yet would wait for that row while the archive waited for the photo
    (D-216)."""
    store = FakeStore()
    low, middle, high = (UUID(int=n) for n in (1, 2, 3))
    for media_id in (low, middle, high):
        store.add_media(media_id, variant_version=1, processed_at="earlier")
    msg_id = store.send({"job": "reprocess"})
    calls = []
    for name in ("lock_media", "unpublish"):
        real = getattr(FakeTx, name)

        def record(tx, media_id, name=name, real=real):
            calls.append((name, media_id))
            return real(tx, media_id)

        monkeypatch.setattr(FakeTx, name, record)

    store.archive(msg_id, middle, gone_is_done=True, unpublish=[high, low, middle])

    assert calls[:3] == [("lock_media", low), ("lock_media", middle), ("lock_media", high)]
    assert sorted(calls[3:]) == [("unpublish", low), ("unpublish", middle), ("unpublish", high)]


def test_when_the_job_cannot_list_them_every_photo_with_a_face_in_the_event_is_unpublished():
    store = FakeStore()
    event_id = uuid4()
    with_face = store.add_media(event_id=event_id, variant_version=1, processed_at="earlier")
    store.add_face(with_face, 0.1, 0.1, 0.1, 0.1, np.ones(512, np.float32))
    no_face = store.add_media(event_id=event_id, variant_version=1, processed_at="earlier")
    elsewhere = store.add_media(variant_version=1, processed_at="earlier")
    store.add_face(elsewhere, 0.1, 0.1, 0.1, 0.1, np.ones(512, np.float32))
    store.send({"job": "event_job", "event_id": str(event_id)})

    def broken(_store, _message):
        raise ValueError("cannot plan")

    drain(make_worker(store, jobs={"event_job": _event_job(broken)}))

    assert store.state.media[with_face]["processed_at"] is None
    assert store.state.media[no_face]["processed_at"] == "earlier"
    assert store.state.media[elsewhere]["processed_at"] == "earlier"
    assert len(store.state.archived) == 1


def test_reference_process_jumps_ahead_of_older_face_process_messages():
    store, storage = FakeStore(), FakeStorage()
    order = []

    def record(name):
        from app.jobs.base import JobMessage

        class AnyMsg(JobMessage):
            pass

        return Job(name=name, message=AnyMsg, run=lambda ctx, msg: order.append((name, ctx.msg_id)))

    first = store.send({"job": "face_process", "media_id": str(uuid4())})
    second = store.send({"job": "blur_region", "media_id": str(uuid4())})
    ref_first = store.send({"job": "reference_process", "face_reference_id": str(uuid4())})
    ref_second = store.send({"job": "reference_process", "face_reference_id": str(uuid4())})

    jobs = {
        "face_process": record("face_process"),
        "blur_region": record("blur_region"),
        "reference_process": record("reference_process"),
    }
    drain(make_worker(store, storage, jobs=jobs))

    assert order == [
        ("reference_process", ref_first),
        ("reference_process", ref_second),
        ("face_process", first),
        ("blur_region", second),
    ]


def test_startup_sweep_runs_once_when_lock_is_taken():
    from app.loop import Worker

    store, storage = FakeStore(), FakeStorage()
    sweeps = []
    worker = Worker(
        store,
        storage,
        REGISTRY,
        threading.Event(),
        startup_sweep=lambda: sweeps.append("ran"),
        poll_interval_s=0,
    )
    worker.step()
    worker.step()
    assert sweeps == ["ran"]
