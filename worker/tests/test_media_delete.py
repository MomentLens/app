"""media_delete through the loop, over fakes (arch §3, arch §5, D-123, D-130, D-177)."""

from uuid import UUID, uuid4

import numpy as np
import pytest
from fakes import FakeR2, FakeStorage, FakeStore, drain, make_worker, photo_space

from app.db import DnpSubject
from app.jobs import REGISTRY
from app.storage import DELETE_AHEAD, Storage, StorageUnavailable


def keys_of(media_id, subject_id):
    """Every object a photo with one Do Not Publish subject has at variant_version 2, and a stray
    version 1 file no row points at, as a retried job leaves (D-103)."""
    return [
        f"{media_id}/upload.jpg",
        f"{media_id}/upload_thumb.webp",
        f"{media_id}/public_v2.jpg",
        f"{media_id}/public_thumb_v2.webp",
        f"{media_id}/{subject_id}_v2.jpg",
        f"{media_id}/{subject_id}_thumb_v2.webp",
        f"{media_id}/public_v1.jpg",
    ]


def photo(store, storage, media_id=None, *, deleted=True, send=True):
    """A published photo with its files in R2, one face, one subject and one region. Deleted,
    with its media_delete message sent, unless told otherwise."""
    media_id = media_id or uuid4()
    subject_id = uuid4()
    keys = keys_of(media_id, subject_id)
    store.add_media(
        media_id,
        public_key=keys[2],
        public_thumb_key=keys[3],
        variant_version=2,
        processed_at="earlier",
        deleted_at="now" if deleted else None,
    )
    for key in keys:
        storage.objects[key] = b"bytes"
    store.add_face(media_id, 0.1, 0.1, 0.2, 0.2, np.ones(512))
    store.state.subjects[media_id] = [DnpSubject(subject_id, keys[4], keys[5])]
    store.add_region(media_id, 0.5, 0.5, 0.25, 0.25)
    msg_id = store.send({"job": "media_delete", "media_id": str(media_id)}) if send else None
    return media_id, keys, msg_id


def has_rows(store, media_id):
    state = store.state
    return media_id in state.faces and media_id in state.subjects and media_id in state.regions


def test_the_job_is_registered():
    assert "media_delete" in REGISTRY


def test_deletes_every_object_under_the_prefix_and_the_photos_rows():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage)
    worker = make_worker(store, storage)

    drain(worker)

    # The upload keys, the subject's file and thumbnail, and the stray version all go (D-130).
    assert not any(key in storage.objects for key in keys)
    assert sorted(storage.deletes) == sorted(keys)
    assert not has_rows(store, media_id)
    # The media row stays, with deleted_at, so its hash and Realtime's delete survive (D-130).
    assert store.state.media[media_id]["deleted_at"] == "now"
    assert msg_id not in store.state.messages
    assert store.state.archived == {}
    assert worker.report.calls == []


def test_a_neighbour_photo_sharing_a_leading_run_keeps_its_objects_and_rows():
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    text = str(media_id)
    neighbour = UUID(text[:-1] + ("0" if text[-1] != "0" else "1"))
    _, neighbour_keys, _ = photo(store, storage, neighbour, deleted=False, send=False)

    drain(make_worker(store, storage))

    assert all(key in storage.objects for key in neighbour_keys)
    assert has_rows(store, neighbour)
    assert storage.lists == [f"{media_id}/"]


def test_reference_photos_under_users_survive_even_when_they_name_the_photo():
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    reference = f"users/{uuid4()}/events/{uuid4()}/reference_{media_id}.jpg"
    avatar = f"users/{uuid4()}/avatar_{media_id}.jpg"
    storage.objects[reference] = storage.objects[avatar] = b"bytes"

    drain(make_worker(store, storage))

    assert reference in storage.objects
    assert avatar in storage.objects


def test_a_live_row_deletes_nothing_and_is_archived_on_the_first_try():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage, deleted=False)
    worker = make_worker(store, storage)

    drain(worker)

    assert all(key in storage.objects for key in keys)
    assert storage.deletes == []
    assert has_rows(store, media_id)
    assert store.state.archived[msg_id].read_ct == 1
    # The photo stays in the album: media_delete wrote nothing a viewer could see wrong (D-177).
    assert store.state.media[media_id]["processed_at"] == "earlier"
    assert [call["kind"] for call in worker.report.calls] == ["not_deleted"]


def test_a_gone_row_deletes_the_prefix_and_is_done():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage)
    # An event's hard delete took the row and, by cascade, its face, subject and region rows.
    for table in (
        store.state.media,
        store.state.faces,
        store.state.subjects,
        store.state.regions,
    ):
        del table[media_id]
    worker = make_worker(store, storage)

    drain(worker)

    assert not any(key in storage.objects for key in keys)
    assert msg_id not in store.state.messages
    assert store.state.archived == {}
    assert worker.report.calls == []


def test_an_unfinished_row_with_an_empty_prefix_deletes_its_rows_and_is_done():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage)
    for key in keys:
        del storage.objects[key]

    drain(make_worker(store, storage))

    assert storage.deletes == []
    assert not has_rows(store, media_id)
    assert msg_id not in store.state.messages
    assert store.state.archived == {}


def test_a_failed_row_delete_after_the_r2_deletes_finishes_on_the_retry():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage)
    store.faults["delete_media_rows"] = [RuntimeError("lost the row delete")]
    worker = make_worker(store, storage)

    worker.step()

    # The files went first, so the try that failed left only rows behind (arch §5).
    assert not any(key in storage.objects for key in keys)
    assert has_rows(store, media_id)
    assert store.state.messages[msg_id].read_ct == 1

    drain(worker)

    assert not has_rows(store, media_id)
    assert msg_id not in store.state.messages
    assert store.state.archived == {}


def test_an_r2_outage_costs_one_try_and_deletes_no_rows():
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    storage.delete_faults = [StorageUnavailable("R2 answered 503")]
    storage.probe_answers = [False, True]
    worker = make_worker(store, storage)

    worker.step()

    assert has_rows(store, media_id)
    assert storage.probes == 2
    assert not store.state.messages[msg_id].hidden

    drain(worker)

    assert not has_rows(store, media_id)
    assert store.state.archived == {}


def test_a_second_message_for_the_same_photo_is_a_no_op():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, first = photo(store, storage)
    second = store.send({"job": "media_delete", "media_id": str(media_id)})
    worker = make_worker(store, storage)

    drain(worker)

    assert sorted(storage.deletes) == sorted(keys)
    assert first not in store.state.messages
    assert second not in store.state.messages
    assert store.state.archived == {}
    assert worker.report.calls == []


def test_three_failures_on_a_deleted_row_archive_it_and_keep_the_rows():
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    store.state.messages[msg_id].read_ct = 2
    storage.delete_faults = [RuntimeError("refused")]
    worker = make_worker(store, storage)

    drain(worker)

    assert msg_id in store.state.archived
    assert has_rows(store, media_id)
    assert [call["kind"] for call in worker.report.calls] == ["failed"]


def test_three_failures_on_a_gone_row_archive_it_so_it_can_be_sent_again():
    store, storage = FakeStore(), FakeStorage()
    media_id, keys, msg_id = photo(store, storage)
    del store.state.media[media_id]
    store.state.messages[msg_id].read_ct = 2
    storage.delete_faults = [RuntimeError("refused")]
    worker = make_worker(store, storage)

    drain(worker)

    # Deleted as done, the files left under the prefix would stay with nothing to say so.
    assert msg_id in store.state.archived
    assert any(key in storage.objects for key in keys)
    assert [call["kind"] for call in worker.report.calls] == ["failed"]


# --- several deletions waiting, over the real Storage (S-88) ---------------------------------


def waiting(count, *, deleted=True):
    """`count` deleted photos whose messages wait one after another."""
    store, r2 = FakeStore(), FakeR2()
    photos = [photo(store, r2, deleted=deleted) for _ in range(count)]
    return store, r2, photos


def test_deletions_waiting_together_go_to_r2_in_one_call():
    store, r2, photos = waiting(5)
    worker = make_worker(store, Storage(r2, "bucket"))

    drain(worker)

    assert r2.objects == {}
    assert len(r2.batches) == 1
    assert sorted(r2.batches[0]) == sorted(key for _, keys, _ in photos for key in keys)
    # Each folder is listed once, and every photo still has its own message and transaction.
    assert sorted(r2.listed) == sorted(f"{media_id}/" for media_id, _, _ in photos)
    assert not any(has_rows(store, media_id) for media_id, _, _ in photos)
    assert store.state.messages == {}
    assert store.state.archived == {}


def test_more_than_one_batch_of_deletions_is_emptied_batch_by_batch():
    store, r2, _ = waiting(DELETE_AHEAD + 3)
    drain(make_worker(store, Storage(r2, "bucket")), limit=2 * DELETE_AHEAD)
    assert r2.objects == {}
    assert len(r2.batches) == 2
    assert store.state.messages == {}


def test_a_live_photo_among_the_waiting_ones_keeps_its_files():
    store, r2, photos = waiting(2)
    live, live_keys, live_msg = photo(store, r2, deleted=False)
    photo(store, r2)
    worker = make_worker(store, Storage(r2, "bucket"))

    drain(worker)

    assert sorted(r2.objects) == sorted(live_keys)
    assert has_rows(store, live)
    assert list(store.state.archived) == [live_msg]
    assert [call["kind"] for call in worker.report.calls] == ["not_deleted"]


def test_a_photo_whose_row_is_gone_is_emptied_with_the_others():
    store, r2, photos = waiting(3)
    del store.state.media[photos[1][0]]
    drain(make_worker(store, Storage(r2, "bucket")))
    assert r2.objects == {}
    assert len(r2.batches) == 1


def test_only_deletions_with_no_other_job_between_them_are_emptied_ahead():
    """The job between may still write files for the later photo."""
    store, storage = FakeStore(), FakeStorage()
    first, _, _ = photo(store, storage)
    second, _, _ = photo(store, storage)
    store.send({"job": "no_such_job"})
    third, _, _ = photo(store, storage)

    drain(make_worker(store, storage))

    assert storage.emptied_ahead == [
        [f"{first}/", f"{second}/"],
        [f"{second}/"],
        [],
        [f"{third}/"],
    ]


def test_a_file_r2_would_not_delete_fails_its_own_photo_alone():
    store, r2, photos = waiting(3)
    stuck, keys, msg_id = photos[1]
    r2.keep = {keys[2]: "InvalidRequest"}
    worker = make_worker(store, Storage(r2, "bucket"))

    drain(worker)

    # Its rows stay and somebody hears of it. Marked done, the file would stay with nobody told.
    assert list(r2.objects) == [keys[2]]
    assert has_rows(store, stuck)
    assert list(store.state.archived) == [msg_id]
    # Failing ahead cost no try, so it had all three of its own.
    assert store.state.archived[msg_id].read_ct == 3
    assert [call["kind"] for call in worker.report.calls] == ["failed"]
    assert not has_rows(store, photos[0][0]) and not has_rows(store, photos[2][0])


def test_a_photo_read_again_is_deleted_alone():
    """Ahead of a second try nothing else is risked: what stopped the worker may be the batch."""
    store, storage = FakeStore(), FakeStorage()
    _, _, msg_id = photo(store, storage)
    photo(store, storage)
    store.state.messages[msg_id].read_ct = 1

    make_worker(store, storage).step()

    assert storage.emptied_ahead == [[]]


def test_deletions_waiting_together_leave_the_disk_too(tmp_path):
    store, r2, photos = waiting(3)
    space = photo_space(tmp_path)
    for media_id, _, _ in photos:
        space.write(f"{media_id}/upload.jpg", b"bytes")
    # The disk goes first, or the copier could send the file again after R2 lost it (D-209).
    r2.before_delete = lambda key: None if space.read(key) is None else 1 / 0

    drain(make_worker(store, Storage(r2, "bucket", space)))

    assert r2.objects == {}
    assert space.objects() == []
    assert store.state.messages == {}


def test_what_was_emptied_ahead_is_forgotten_once_another_job_runs():
    """A job that runs in between may have written a file, so the folder is listed again."""
    r2 = FakeR2()
    storage = Storage(r2, "bucket")
    r2.objects = {"a/1": b"", "b/1": b""}
    storage.empty_ahead(["a/", "b/"])
    assert r2.objects == {}
    storage.empty_ahead([])
    r2.objects["b/2"] = b""
    assert storage.empty("b/") == 1
    assert r2.objects == {}


def test_more_files_than_r2_takes_in_one_call_are_split():
    r2 = FakeR2()
    r2.objects = {f"a/{i}": b"" for i in range(1001)}
    assert Storage(r2, "bucket").empty("a/") == 1001
    assert [len(keys) for keys in r2.batches] == [1000, 1]


def test_r2_refusing_a_file_for_now_is_an_outage():
    r2 = FakeR2()
    for code in ("InternalError", "SlowDown", "AccessDenied"):
        r2.objects, r2.keep = {"a/1": b""}, {"a/1": code}
        with pytest.raises(StorageUnavailable):
            Storage(r2, "bucket").empty("a/")


def test_an_empty_folder_asks_r2_to_delete_nothing():
    r2 = FakeR2()
    assert Storage(r2, "bucket").empty("a/") == 0
    assert r2.batches == []
