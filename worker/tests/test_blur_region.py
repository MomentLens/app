"""blur_region through the loop, over fakes (arch §3, arch §5, D-83, D-103, D-108, D-171)."""

import hashlib
import re
from uuid import uuid4

import numpy as np
import pytest
from fakes import FakeStorage, FakeStore, drain, face_model, make_worker, noise_jpeg

from app import blur, images
from app.ai import matching, model
from app.db import DatabaseUnavailable, DnpSubject
from app.jobs import REGISTRY
from app.storage import StorageUnavailable


@pytest.fixture(autouse=True)
def fail_closed(monkeypatch):
    """Both thresholds None unless a test sets its own, so no test here runs on the worker's
    provisional values (D-104, D-182)."""
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", None)
    monkeypatch.setattr(matching, "CLUSTER_THRESHOLD", None)


# 640x512 with a region on 16-pixel boundaries: JPEG codes 16x16 blocks, so every block outside
# the region gets the same input as an unblurred encode. The decoder smooths colour across block
# edges, so the one-pixel ring just outside the region is the only outside change (RING).
WIDTH, HEIGHT = 640, 512
RECT = (0.25, 0.25, 0.25, 0.25)  # pixels 160..320 across, 128..256 down
RING = 1


def photo(store, storage, *, version=1, published=True, regions=(RECT,), **row):
    """A photo with its files in R2, its regions and its message. Published, with its public key
    pointing at the upload and a worker thumbnail, unless `row` says otherwise."""
    media_id = uuid4()
    upload = noise_jpeg(WIDTH, HEIGHT)
    fields = {
        "content_hash": hashlib.sha256(upload).hexdigest(),
        "public_key": f"{media_id}/upload.jpg",
        "public_thumb_key": f"{media_id}/public_thumb_v{version}_000000000000.webp"
        if version
        else None,
        "variant_version": version,
        "processed_at": "earlier" if published else None,
        "width": WIDTH,
        "height": HEIGHT,
    } | row
    store.add_media(media_id, **fields)
    storage.objects[f"{media_id}/upload.jpg"] = upload
    storage.objects[f"{media_id}/upload_thumb.webp"] = b"client thumbnail"
    for r in regions:
        store.add_region(media_id, *r)
    msg_id = store.send({"job": "blur_region", "media_id": str(media_id)})
    return media_id, msg_id


def attempt_of(key: str) -> str:
    match = re.search(r"_v[1-9][0-9]*_([0-9a-f]{12})\.(?:jpg|webp)$", key)
    assert match, f"missing 12-hex attempt token in {key}"
    return match.group(1)


def decoded(data):
    out = images.cv2.imdecode(np.frombuffer(data, np.uint8), images.DECODE_FLAGS)
    assert out is not None
    return out.astype(int)


def test_the_job_is_registered():
    assert "blur_region" in REGISTRY


def test_writes_new_versioned_files_and_points_the_row_at_them():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=3)
    worker = make_worker(store, storage)

    drain(worker)

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_key"])
    assert row["public_key"] == f"{media_id}/public_v4_{attempt}.jpg"
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v4_{attempt}.webp"
    assert row["variant_version"] == 4
    assert sorted(storage.puts) == [
        (f"{media_id}/public_thumb_v4_{attempt}.webp", "image/webp"),
        (f"{media_id}/public_v4_{attempt}.jpg", "image/jpeg"),
    ]
    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []


def test_pixels_outside_the_region_are_unchanged_and_inside_changed_in_the_full_file():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    out = decoded(storage.objects[store.state.media[media_id]["public_key"]])
    plain = decoded(blur.encode_full(images.decode(upload)))
    near = np.zeros((HEIGHT, WIDTH), bool)
    near[128 - RING : 256 + RING, 160 - RING : 320 + RING] = True
    assert np.array_equal(out[~near], plain[~near])
    assert np.abs(out[128:256, 160:320] - plain[128:256, 160:320]).mean() > 40


def test_pixels_outside_the_region_are_unchanged_and_inside_changed_in_the_thumbnail():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    out = decoded(storage.objects[store.state.media[media_id]["public_thumb_key"]])
    plain = decoded(blur.thumbnail(images.decode(upload)))
    assert out.shape[:2] == (480, 600)
    # The region is 150..300 across and 120..240 down at 600x480. WebP predicts each block from
    # its neighbours, so a margin of one 16-pixel block is left out on either side.
    diff = np.abs(out - plain).mean(axis=2)
    outside = np.ones(diff.shape, bool)
    outside[104:256, 134:316] = False
    assert diff[outside].mean() < 6
    assert diff[128:232, 158:292].mean() > 20


def test_the_upload_keys_are_never_written_or_deleted():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)
    store.state.media[media_id]["public_thumb_key"] = f"{media_id}/upload_thumb.webp"
    upload_keys = {f"{media_id}/upload.jpg", f"{media_id}/upload_thumb.webp"}

    drain(make_worker(store, storage))

    assert not upload_keys & {key for key, _ in storage.puts}
    assert storage.deletes == []
    assert upload_keys <= storage.objects.keys()


def test_the_replaced_versioned_files_are_deleted_after_the_commit():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=2)
    old = {
        "public_key": f"{media_id}/public_v2.jpg",
        "public_thumb_key": f"{media_id}/public_thumb_v2.webp",
    }
    store.state.media[media_id].update(old)
    for key in old.values():
        storage.objects[key] = b"old"

    drain(make_worker(store, storage))

    assert storage.deletes == list(old.values())
    assert store.state.media[media_id]["variant_version"] == 3


def test_a_failed_commit_deletes_nothing_and_leaves_the_row():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=2)
    store.state.media[media_id].update(
        public_key=f"{media_id}/public_v2.jpg", public_thumb_key=f"{media_id}/public_thumb_v2.webp"
    )
    before = dict(store.state.media[media_id])
    store.faults["delete_message"] = [RuntimeError("delete failed")]

    make_worker(store, storage).step()

    assert store.state.media[media_id] == before
    assert storage.deletes == []
    assert not store.state.messages[msg_id].hidden


def test_a_failed_put_leaves_the_row_and_the_retry_uses_a_fresh_attempt_token():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=5)
    before = dict(store.state.media[media_id])
    storage.put_faults = [RuntimeError("PUT failed")]
    worker = make_worker(store, storage)

    worker.step()

    assert store.state.media[media_id] == before
    assert store.state.messages[msg_id].read_ct == 1
    first_attempts = {attempt_of(key) for key, _ in storage.puts}
    assert len(first_attempts) == 1

    drain(worker)

    row = store.state.media[media_id]
    second_attempt = attempt_of(row["public_key"])
    assert second_attempt not in first_attempts, "a retry never reuses an attempt token (D-212)"
    full, thumb = (
        f"{media_id}/public_v6_{second_attempt}.jpg",
        f"{media_id}/public_thumb_v6_{second_attempt}.webp",
    )
    assert full in storage.objects and thumb in storage.objects
    assert row["public_key"] == full and row["public_thumb_key"] == thumb
    assert row["variant_version"] == 6


def test_an_r2_outage_on_put_leaves_the_row():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)
    before = dict(store.state.media[media_id])
    storage.put_faults = [StorageUnavailable("R2 answered 503")]

    make_worker(store, storage).step()

    assert store.state.media[media_id] == before


def test_a_gone_row_is_done_with_nothing_read():
    store, storage = FakeStore(), FakeStorage()
    msg_id = store.send({"job": "blur_region", "media_id": str(uuid4())})
    worker = make_worker(store, storage)

    drain(worker)

    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []
    assert storage.reads == [] and storage.puts == []


def test_a_deleted_photo_is_done_with_nothing_read_or_written():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, deleted_at="now")
    before = dict(store.state.media[media_id])
    worker = make_worker(store, storage)

    drain(worker)

    # Nobody can restore a deleted photo, so nothing keeps its files current (D-130).
    assert store.state.media[media_id] == before
    assert media_id not in store.state.subjects
    assert storage.reads == [] and storage.puts == [] and storage.deletes == []
    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []


def test_version_0_is_done_with_nothing_read_or_written():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=0, published=False, public_key=None)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert row["variant_version"] == 0 and row["processed_at"] is None
    assert msg_id not in store.state.messages
    assert storage.reads == [] and storage.puts == []


def test_processed_at_is_kept_when_set():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)

    drain(make_worker(store, storage))

    assert store.state.media[media_id]["processed_at"] == "earlier"


def test_processed_at_is_set_when_null_so_a_resent_message_republishes():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, published=False)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert row["processed_at"] is not None
    attempt = attempt_of(row["public_key"])
    assert row["public_key"] == f"{media_id}/public_v2_{attempt}.jpg"


def test_three_failures_unpublish_and_the_resent_message_republishes():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage)
    storage.put_faults = [RuntimeError("PUT failed")] * 3
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 3
    assert store.state.media[media_id]["processed_at"] is None

    store.send({"job": "blur_region", "media_id": str(media_id)})
    drain(worker)

    row = store.state.media[media_id]
    assert row["processed_at"] is not None and row["variant_version"] == 2


def test_with_no_region_left_public_key_reuses_upload_and_writes_fresh_worker_thumbnail():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=2, regions=())
    old = (
        f"{media_id}/public_v2_111111111111.jpg",
        f"{media_id}/public_thumb_v2_111111111111.webp",
    )
    store.state.media[media_id].update(public_key=old[0], public_thumb_key=old[1])
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_thumb_key"])
    assert row["public_key"] == row["upload_key"]
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v3_{attempt}.webp"
    assert row["public_thumb_key"] != row["upload_thumb_key"]
    assert row["variant_version"] == 3
    assert storage.puts == [(row["public_thumb_key"], "image/webp")]
    assert np.array_equal(
        decoded(storage.objects[row["public_thumb_key"]]),
        decoded(blur.thumbnail(images.decode(upload))),
    )
    assert storage.deletes == list(old)
    assert msg_id not in store.state.messages


def test_every_stored_region_is_applied():
    store, storage = FakeStore(), FakeStorage()
    second = (0.625, 0.5, 0.25, 0.25)  # pixels 400..560 across, 256..384 down
    media_id, _ = photo(store, storage, regions=(RECT, second))
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    out = decoded(storage.objects[store.state.media[media_id]["public_key"]])
    plain = decoded(blur.encode_full(images.decode(upload)))
    assert np.abs(out[128:256, 160:320] - plain[128:256, 160:320]).mean() > 40
    assert np.abs(out[256:384, 400:560] - plain[256:384, 400:560]).mean() > 40


def test_a_failed_delete_after_the_commit_is_logged_and_the_job_is_done(caplog):
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=2)
    store.state.media[media_id].update(
        public_key=f"{media_id}/public_v2.jpg", public_thumb_key=f"{media_id}/public_thumb_v2.webp"
    )
    storage.delete_faults = [StorageUnavailable("R2 answered 503")]
    worker = make_worker(store, storage)

    with caplog.at_level("WARNING", logger="momentlens.worker.jobs"):
        drain(worker)

    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []
    assert len(storage.deletes) == 2
    assert any("could not delete" in r.getMessage() for r in caplog.records)


# --- S-21: subjects' files, and faces from the stored rows (D-57, D-66, D-83) ------------------

# Two stored faces as fractions of 640x512, far apart: pixels 48..128 and 496..576 across, 64..176
# down. Their cores sit inside each grown ellipse and clear of RECT.
FACES = [(48 / 640, 64 / 512, 80 / 640, 112 / 512), (496 / 640, 64 / 512, 80 / 640, 112 / 512)]
FACE_CORES = [(100, 140, 68, 108), (100, 140, 516, 556)]


def unit(i):
    row = np.zeros(512, np.float32)
    row[i], row[511] = 0.6, 0.8
    return row


def with_faces(store, media_id):
    for i, box in enumerate(FACES):
        store.add_face(media_id, *box, embedding=unit(i))


def core_changed(out, ref, core):
    y0, y1, x0, x1 = core
    return np.abs(out[y0:y1, x0:x1] - ref[y0:y1, x0:x1]).mean()


def test_subjects_files_are_rebuilt_with_every_region_and_their_own_face_clear(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    with_faces(store, media_id)
    event_id = store.state.media[media_id]["event_id"]
    a = store.add_member(event_id, unit(0), dnp=True)
    b = store.add_member(event_id, unit(1), dnp=True)
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert row["variant_version"] == 2
    attempt = attempt_of(row["public_key"])
    subjects = {s.subject_id: s for s in store.state.subjects[media_id]}
    assert set(subjects) == {a, b}
    assert subjects[a].variant_key == f"{media_id}/{a}_v2_{attempt}.jpg"
    assert subjects[b].variant_thumb_key == f"{media_id}/{b}_thumb_v2_{attempt}.webp"
    assert len(storage.puts) == 6

    ref = decoded(blur.encode_full(images.decode(upload)))
    thumb_ref = decoded(blur.thumbnail(images.decode(upload)))
    files = {
        "public": (row["public_key"], row["public_thumb_key"], {0, 1}),
        "a": (subjects[a].variant_key, subjects[a].variant_thumb_key, {1}),
        "b": (subjects[b].variant_key, subjects[b].variant_thumb_key, {0}),
    }
    for name, (key, thumb_key, hidden) in files.items():
        out = decoded(storage.objects[key])
        assert core_changed(out, ref, (128, 256, 160, 320)) > 40, f"{name}: region"
        thumb = decoded(storage.objects[thumb_key])
        assert core_changed(thumb, thumb_ref, (128, 232, 158, 292)) > 10, f"{name}: thumb region"
        for i, core in enumerate(FACE_CORES):
            diff = core_changed(out, ref, core)
            assert (diff > 40) if i in hidden else (diff < 3), f"{name}: face {i} at {diff}"


def test_the_last_region_deleted_on_a_fail_closed_photo_keeps_its_faces_blurred():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=2, regions=())
    old = (f"{media_id}/public_v2.jpg", f"{media_id}/public_thumb_v2.webp")
    store.state.media[media_id].update(public_key=old[0], public_thumb_key=old[1])
    with_faces(store, media_id)
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_key"])
    assert row["public_key"] == f"{media_id}/public_v3_{attempt}.jpg"
    assert row["public_key"] != row["upload_key"]
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v3_{attempt}.webp"
    out = decoded(storage.objects[row["public_key"]])
    ref = decoded(blur.encode_full(images.decode(upload)))
    for core in FACE_CORES:
        assert core_changed(out, ref, core) > 40
    assert storage.deletes == list(old)
    assert msg_id not in store.state.messages


def test_the_replaced_subject_files_are_deleted_after_the_commit(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=4)
    with_faces(store, media_id)
    a = store.add_member(store.state.media[media_id]["event_id"], unit(0), dnp=True)
    old = DnpSubject(a, f"{media_id}/{a}_v4.jpg", f"{media_id}/{a}_thumb_v4.webp")
    store.state.subjects[media_id] = [old]
    storage.objects[old.variant_key] = b"old"
    storage.objects[old.variant_thumb_key] = b"old"

    drain(make_worker(store, storage))

    (new,) = store.state.subjects[media_id]
    attempt = attempt_of(new.variant_key)
    assert new.variant_key == f"{media_id}/{a}_v5_{attempt}.jpg"
    assert old.variant_key in storage.deletes and old.variant_thumb_key in storage.deletes
    assert f"{media_id}/upload.jpg" not in storage.deletes


def test_a_subject_who_is_no_longer_in_the_photo_loses_their_row_and_files(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=4)
    gone = uuid4()
    old = DnpSubject(gone, f"{media_id}/{gone}_v4.jpg", f"{media_id}/{gone}_thumb_v4.webp")
    store.state.subjects[media_id] = [old]

    drain(make_worker(store, storage))

    assert store.state.subjects[media_id] == []
    assert old.variant_key in storage.deletes and old.variant_thumb_key in storage.deletes


def test_blur_region_never_detects(monkeypatch):
    loaded = face_model([[48, 64, 128, 176, 0.9]])
    monkeypatch.setattr(model, "_loaded", loaded)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)
    with_faces(store, media_id)

    drain(make_worker(store, storage))

    assert loaded.detector.calls == 0
    assert store.state.media[media_id]["variant_version"] == 2


def test_each_face_records_the_subject_the_rebuilt_files_blur_it_for(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    with_faces(store, media_id)
    event_id = store.state.media[media_id]["event_id"]
    b = store.add_member(event_id, unit(1), dnp=True)
    # Face 0 was blurred for a subject whose Do Not Publish no longer reaches this plan.
    store.state.faces[media_id][0]["dnp_subject_id"] = uuid4()

    drain(make_worker(store, storage))

    assert [f["dnp_subject_id"] for f in store.state.faces[media_id]] == [None, b]


@pytest.mark.parametrize("status", ["removed", "blocked"])
def test_a_former_member_with_do_not_publish_on_stays_blurred_when_a_region_is_drawn(
    monkeypatch, status
):
    """The job plans against flagged references, never the active members' ones (D-175)."""
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    with_faces(store, media_id)
    event_id = store.state.media[media_id]["event_id"]
    gone = store.add_member(event_id, unit(0), status=status, dnp=True)
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    out = decoded(storage.objects[row["public_key"]])
    ref = decoded(blur.encode_full(images.decode(upload)))
    assert core_changed(out, ref, FACE_CORES[0]) > 40
    assert core_changed(out, ref, FACE_CORES[1]) < 3
    assert [f["dnp_subject_id"] for f in store.state.faces[media_id]] == [gone, None]


# --- S-40 negative tests (#307, #303, #305, D-212) ------------------------------------------


def test_stale_worker_leaves_newer_region_intact_and_deletes_only_its_own_attempt(monkeypatch):
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    v2_full = f"{media_id}/public_v2_aaaaaaaaaaaa.jpg"
    v2_thumb = f"{media_id}/public_thumb_v2_aaaaaaaaaaaa.webp"
    storage.objects[v2_full] = b"newer v2 full"
    storage.objects[v2_thumb] = b"newer v2 thumb"

    real_tx = store.transaction

    def commit_v2_first():
        store.state.media[media_id].update(
            variant_version=2,
            public_key=v2_full,
            public_thumb_key=v2_thumb,
        )
        return real_tx()

    monkeypatch.setattr(store, "transaction", commit_v2_first)
    drain(make_worker(store, storage))

    assert store.state.media[media_id]["variant_version"] == 2
    assert store.state.media[media_id]["public_key"] == v2_full
    assert storage.objects[v2_full] == b"newer v2 full"
    assert storage.objects[v2_thumb] == b"newer v2 thumb"
    assert len(storage.puts) == 2
    assert set(storage.deletes) == {k for k, _ in storage.puts}
    assert f"{media_id}/upload.jpg" in storage.objects
    assert f"{media_id}/upload_thumb.webp" in storage.objects


def test_lost_db_connection_during_blur_region_commit_deletes_nothing():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    store.faults["finish_blur_region"] = [DatabaseUnavailable("connection lost")]

    make_worker(store, storage).step()

    assert len(storage.puts) == 2
    assert storage.deletes == []


def test_tampered_upload_bytes_archive_on_first_try_and_unpublish():
    store, storage = FakeStore(), FakeStorage()
    media_id, msg_id = photo(store, storage, version=1, published=True)
    storage.objects[f"{media_id}/upload.jpg"] = noise_jpeg(WIDTH, HEIGHT, seed=99)
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.media[media_id]["processed_at"] is None
    assert store.state.media[media_id]["variant_version"] == 1
    assert storage.puts == []
    assert worker.report.calls[0]["kind"] == "hash_mismatch"


def test_blur_region_marks_shared_face_and_blurs_it_in_every_file(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage, version=1)
    with_faces(store, media_id)
    event_id = store.state.media[media_id]["event_id"]
    a, b = sorted((uuid4(), uuid4()), key=str)
    store.add_member(event_id, unit(0), dnp=True, subject_id=a)
    store.add_member(event_id, unit(0), dnp=True, subject_id=b)
    store.add_reference(event_id=event_id, subject_id=a, status="accepted", embedding=list(unit(1)))
    upload = storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    (own_a,) = store.state.subjects[media_id]
    assert own_a.subject_id == a
    ref = decoded(blur.encode_full(images.decode(upload)))
    pub = decoded(storage.objects[row["public_key"]])
    sub_a = decoded(storage.objects[own_a.variant_key])
    assert core_changed(pub, ref, FACE_CORES[0]) > 40
    assert core_changed(pub, ref, FACE_CORES[1]) > 40
    assert core_changed(sub_a, ref, FACE_CORES[0]) > 40
    assert core_changed(sub_a, ref, FACE_CORES[1]) < 3
    assert [f["dnp_shared"] for f in store.state.faces[media_id]] == [True, False]
    assert [f["dnp_subject_id"] for f in store.state.faces[media_id]] == [a, a]
