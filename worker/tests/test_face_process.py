"""face_process through the loop, over fakes (arch §3, arch §5, D-57, D-69, D-104, D-172, D-175).

The fake recognizer gives the i-th face the detector finds the embedding `embedding(i)`, so a
reference equal to it matches that face at similarity 1 and every other face at 0.64. A test that
needs a match threshold sets its own, never the module's (D-104).
"""

import hashlib
import re
from uuid import uuid4

import numpy as np
import pytest
from fakes import FakeStorage, FakeStore, drain, face_model, make_worker, noise_jpeg

from app import blur, images
from app.ai import matching, model
from app.db import DatabaseUnavailable
from app.jobs import REGISTRY

WIDTH, HEIGHT = 640, 512
# Three faces in a row, far enough apart that their grown ellipses never meet.
BOXES = [
    [48, 64, 128, 176, 0.9],
    [272, 64, 352, 176, 0.9],
    [496, 64, 576, 176, 0.9],
]
# A pixel square inside each face's ellipse, as (y0, y1, x0, x1), full size (640x512) and at
# 600x480 (the 600 px thumbnail scale: 15/16 of full size, D-213).
CORES = [(100, 140, 68, 108), (100, 140, 292, 332), (100, 140, 516, 556)]
THUMB_CORES = [(96, 128, 66, 98), (96, 128, 276, 308), (96, 128, 486, 518)]
# A blur region clear of every face: pixels 160..480 across, 320..448 down.
REGION = (0.25, 0.625, 0.5, 0.25)
REGION_CORE = (336, 432, 176, 464)
REGION_THUMB_CORE = (320, 400, 168, 432)


def embedding(i):
    """What the fake recognizer returns for the i-th face, normalised."""
    row = np.zeros(512, np.float32)
    row[i], row[511] = 0.6, 0.8
    return row


@pytest.fixture(autouse=True)
def fail_closed(monkeypatch):
    """Both thresholds None unless a test sets its own, so no test here runs on the worker's
    provisional values (D-104, D-182)."""
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", None)
    monkeypatch.setattr(matching, "CLUSTER_THRESHOLD", None)


@pytest.fixture
def detected(monkeypatch):
    """Loads a model whose detector finds `boxes`, and returns it."""

    def load(boxes=BOXES):
        loaded = face_model(boxes)
        monkeypatch.setattr(model, "_loaded", loaded)
        return loaded

    return load


@pytest.fixture
def threshold(monkeypatch):
    """A match threshold for this test only. 0.9 separates 1.0 from 0.64."""
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    return 0.9


def photo(store, storage, *, version=0, regions=()):
    event_id = uuid4()
    upload = noise_jpeg(WIDTH, HEIGHT)
    media_id = store.add_media(
        event_id=event_id,
        variant_version=version,
        content_hash=hashlib.sha256(upload).hexdigest(),
    )
    storage.objects[f"{media_id}/upload.jpg"] = upload
    storage.objects[f"{media_id}/upload_thumb.webp"] = b"client thumbnail"
    for r in regions:
        store.add_region(media_id, *r)
    msg_id = store.send({"job": "face_process", "media_id": str(media_id)})
    return media_id, event_id, msg_id


def attempt_of(key: str) -> str:
    match = re.search(r"_v[1-9][0-9]*_([0-9a-f]{12})\.(?:jpg|webp)$", key)
    assert match, f"missing 12-hex attempt token in {key}"
    return match.group(1)


def _decode_any(data: bytes) -> np.ndarray:
    decoded = images.cv2.imdecode(np.frombuffer(data, np.uint8), images.DECODE_FLAGS)
    assert decoded is not None
    return decoded.astype(int)


def pixels(storage, key):
    return _decode_any(storage.objects[key])


def plain(storage, media_id):
    """The upload as the worker would encode it with nothing blurred: full size, then thumbnail."""
    image = images.decode(storage.objects[f"{media_id}/upload.jpg"])
    return (
        _decode_any(blur.encode_full(image)),
        _decode_any(blur.thumbnail(image)),
    )


def changed(out, ref, core):
    y0, y1, x0, x1 = core
    return np.abs(out[y0:y1, x0:x1] - ref[y0:y1, x0:x1]).mean()


def blurred_faces(storage, media_id, key, thumb_key):
    """Which of the three faces the file and its thumbnail blur. Asserts the two agree."""
    full_ref, thumb_ref = plain(storage, media_id)
    full, thumb = pixels(storage, key), pixels(storage, thumb_key)
    result = set()
    for i, (core, thumb_core) in enumerate(zip(CORES, THUMB_CORES, strict=True)):
        in_full, in_thumb = changed(full, full_ref, core), changed(thumb, thumb_ref, thumb_core)
        assert (in_full > 40) == (in_thumb > 10), f"face {i}: file {in_full}, thumbnail {in_thumb}"
        assert in_full > 40 or in_full < 3, f"face {i} half blurred: {in_full}"
        if in_full > 40:
            result.add(i)
    return result


def test_the_job_is_registered_and_thumbnail_dims_is_gone():
    assert "face_process" in REGISTRY
    assert "thumbnail_dims" not in REGISTRY


# --- negative tests from the card ----------------------------------------------------------


def test_two_subjects_give_three_files_and_three_thumbnails(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, msg_id = photo(store, storage)
    a = store.add_member(event_id, embedding(0), dnp=True)
    b = store.add_member(event_id, embedding(1), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert row["variant_version"] == 1 and row["processed_at"] is not None
    attempt = attempt_of(row["public_key"])
    assert row["public_key"] == f"{media_id}/public_v1_{attempt}.jpg"
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v1_{attempt}.webp"
    first, second = sorted((a, b), key=str)
    assert sorted(storage.puts) == sorted(
        [
            (f"{media_id}/public_v1_{attempt}.jpg", "image/jpeg"),
            (f"{media_id}/public_thumb_v1_{attempt}.webp", "image/webp"),
            (f"{media_id}/{first}_v1_{attempt}.jpg", "image/jpeg"),
            (f"{media_id}/{first}_thumb_v1_{attempt}.webp", "image/webp"),
            (f"{media_id}/{second}_v1_{attempt}.jpg", "image/jpeg"),
            (f"{media_id}/{second}_thumb_v1_{attempt}.webp", "image/webp"),
        ]
    )
    subjects = {s.subject_id: s for s in store.state.subjects[media_id]}
    assert set(subjects) == {a, b}
    assert subjects[a].variant_key == f"{media_id}/{a}_v1_{attempt}.jpg"
    assert subjects[a].variant_thumb_key == f"{media_id}/{a}_thumb_v1_{attempt}.webp"

    assert blurred_faces(storage, media_id, row["public_key"], row["public_thumb_key"]) == {0, 1}
    own_a = subjects[a]
    assert blurred_faces(storage, media_id, own_a.variant_key, own_a.variant_thumb_key) == {1}
    own_b = subjects[b]
    assert blurred_faces(storage, media_id, own_b.variant_key, own_b.variant_thumb_key) == {0}
    assert msg_id not in store.state.messages


def test_every_file_and_thumbnail_carries_the_stored_regions(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage, regions=(REGION,))
    store.add_member(event_id, embedding(0), dnp=True)
    store.add_member(event_id, embedding(1), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    files = [(row["public_key"], row["public_thumb_key"])] + [
        (s.variant_key, s.variant_thumb_key) for s in store.state.subjects[media_id]
    ]
    assert len(files) == 3
    full_ref, thumb_ref = plain(storage, media_id)
    for key, thumb_key in files:
        assert changed(pixels(storage, key), full_ref, REGION_CORE) > 40, key
        assert changed(pixels(storage, thumb_key), thumb_ref, REGION_THUMB_CORE) > 10, thumb_key


def test_each_thumbnail_is_blurred_with_its_own_file(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    a = store.add_member(event_id, embedding(2), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    (own,) = store.state.subjects[media_id]
    assert own.subject_id == a
    # blurred_faces asserts the thumbnail blurs exactly the faces its file blurs.
    assert blurred_faces(storage, media_id, row["public_key"], row["public_thumb_key"]) == {2}
    assert blurred_faces(storage, media_id, own.variant_key, own.variant_thumb_key) == set()


def test_a_message_resent_on_a_written_row_writes_nothing(detected):
    loaded = detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage, version=2)
    store.state.media[media_id].update(
        public_key=f"{media_id}/public_v2.jpg",
        public_thumb_key=f"{media_id}/public_thumb_v2.webp",
        processed_at="earlier",
    )
    before = dict(store.state.media[media_id])
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.media[media_id] == before
    assert storage.reads == [] and storage.puts == [] and storage.deletes == []
    assert media_id not in store.state.faces and media_id not in store.state.subjects
    assert loaded.detector.calls == 0
    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []


def test_a_deleted_photo_is_done_with_nothing_read_or_written(detected):
    loaded = detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    store.state.media[media_id]["deleted_at"] = "now"
    before = dict(store.state.media[media_id])
    worker = make_worker(store, storage)

    drain(worker)

    # Nobody can restore a deleted photo, so nothing keeps its files current (D-130).
    assert store.state.media[media_id] == before
    assert storage.reads == [] and storage.puts == [] and storage.deletes == []
    assert media_id not in store.state.faces and media_id not in store.state.subjects
    assert loaded.detector.calls == 0
    assert msg_id not in store.state.messages
    assert store.state.archived == {} and worker.report.calls == []


# --- fail closed while a threshold is None ----------------------------------------------------


def test_with_no_threshold_every_face_is_blurred_and_nobody_is_a_subject(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    store.add_member(event_id, embedding(0), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_key"])
    # The two go to R2 at the same time, in either order.
    assert {key for key, _ in storage.puts} == {
        f"{media_id}/public_v1_{attempt}.jpg",
        f"{media_id}/public_thumb_v1_{attempt}.webp",
    }
    assert blurred_faces(storage, media_id, row["public_key"], row["public_thumb_key"]) == {
        0,
        1,
        2,
    }
    assert store.state.subjects[media_id] == []
    faces = store.state.faces[media_id]
    assert len(faces) == 3
    assert all(
        f["matched_subject_id"] is None
        and f["similarity"] is None
        and f["cluster_id"] is None
        and f["dnp_shared"] is False
        for f in faces
    )


def test_no_face_keeps_upload_key_and_publishes_worker_thumbnail_not_client_thumbnail(detected):
    detected([])
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_thumb_key"])
    assert row["public_key"] == row["upload_key"]
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v1_{attempt}.webp"
    assert row["public_thumb_key"] != row["upload_thumb_key"]
    assert (row["width"], row["height"]) == (WIDTH, HEIGHT)
    assert row["variant_version"] == 1 and row["processed_at"] is not None
    assert storage.puts == [(row["public_thumb_key"], "image/webp")]
    assert storage.deletes == []
    assert storage.objects[row["upload_thumb_key"]] == b"client thumbnail"
    _, expected_thumb = plain(storage, media_id)
    assert np.array_equal(pixels(storage, row["public_thumb_key"]), expected_thumb)
    assert store.state.faces[media_id] == [] and store.state.subjects[media_id] == []
    assert msg_id not in store.state.messages


# --- who counts as a subject ---------------------------------------------------------------


@pytest.mark.parametrize("status", ["removed", "blocked", "pending"])
def test_a_flagged_member_of_any_status_is_still_blurred(detected, threshold, status):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    gone = store.add_member(event_id, embedding(0), dnp=True, status=status)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert blurred_faces(storage, media_id, row["public_key"], row["public_thumb_key"]) == {0}
    assert [s.subject_id for s in store.state.subjects[media_id]] == [gone]
    # Recognition reads active members only (D-175).
    assert store.state.faces[media_id][0]["matched_subject_id"] is None


def test_an_active_flagged_member_keeps_their_match_so_they_can_find_the_photo(detected, threshold):
    """Do Not Publish hides a match from other viewers when it is read, never by leaving it out of
    the row: the subject is the one person who needs it (D-46, root invariant 4)."""
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    hidden = store.add_member(event_id, embedding(0), dnp=True)

    drain(make_worker(store, storage))

    face = store.state.faces[media_id][0]
    assert face["dnp_subject_id"] == hidden
    assert face["matched_subject_id"] == hidden
    assert face["similarity"] == pytest.approx(1.0, abs=1e-5)


def test_an_active_member_without_do_not_publish_is_recognised_and_not_blurred(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    seen = store.add_member(event_id, embedding(1))

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_thumb_key"])
    assert row["public_key"] == row["upload_key"]
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v1_{attempt}.webp"
    assert storage.puts == [(row["public_thumb_key"], "image/webp")]
    face = store.state.faces[media_id][1]
    assert face["matched_subject_id"] == seen
    assert face["similarity"] == pytest.approx(1.0, abs=1e-5)
    assert face["cluster_id"] is None
    assert [f["matched_subject_id"] for f in store.state.faces[media_id]] == [None, seen, None]


def test_a_flagged_member_of_another_event_blurs_nothing(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    store.add_member(uuid4(), embedding(0), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_thumb_key"])
    assert row["public_key"] == row["upload_key"]
    assert row["public_thumb_key"] == f"{media_id}/public_thumb_v1_{attempt}.webp"
    assert storage.puts == [(row["public_thumb_key"], "image/webp")]
    assert store.state.subjects[media_id] == []


def test_a_lone_subject_gets_a_file_at_their_own_key_with_nothing_blurred(detected, threshold):
    detected([BOXES[0]])
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    lone = store.add_member(event_id, embedding(0), dnp=True)

    drain(make_worker(store, storage))

    (own,) = store.state.subjects[media_id]
    attempt = attempt_of(own.variant_key)
    assert own.variant_key == f"{media_id}/{lone}_v1_{attempt}.jpg"
    assert own.variant_thumb_key == f"{media_id}/{lone}_thumb_v1_{attempt}.webp"
    assert own.variant_key != store.state.media[media_id]["upload_key"]
    assert own.variant_key in storage.objects and own.variant_thumb_key in storage.objects


def test_unmatched_faces_get_unknown_clusters_once_there_is_a_threshold(
    detected, threshold, monkeypatch
):
    monkeypatch.setattr(matching, "CLUSTER_THRESHOLD", 0.9)
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    store.add_member(event_id, embedding(0))

    drain(make_worker(store, storage))

    faces = store.state.faces[media_id]
    assert faces[0]["cluster_id"] is None and faces[0]["matched_subject_id"] is not None
    assert faces[1]["cluster_id"] is not None and faces[2]["cluster_id"] is not None
    assert faces[1]["cluster_id"] != faces[2]["cluster_id"]


# --- the one detection pass and the retry ----------------------------------------------------


def test_detection_runs_once_and_stores_the_box_as_fractions(detected):
    loaded = detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)

    drain(make_worker(store, storage))

    assert loaded.detector.calls == 1
    first = store.state.faces[media_id][0]
    assert (first["x"], first["y"]) == pytest.approx((48 / WIDTH, 64 / HEIGHT))
    assert (first["width"], first["height"]) == pytest.approx((80 / WIDTH, 112 / HEIGHT))
    assert len(first["embedding"]) == 512


def test_a_failed_put_writes_no_row_and_the_retry_uses_a_fresh_attempt_token(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    before = dict(store.state.media[media_id])
    storage.put_faults = [RuntimeError("PUT failed")]
    worker = make_worker(store, storage)

    worker.step()

    assert store.state.media[media_id] == before
    assert media_id not in store.state.faces
    assert store.state.messages[msg_id].read_ct == 1
    first_attempts = {attempt_of(key) for key, _ in storage.puts}
    assert len(first_attempts) == 1

    drain(worker)

    row = store.state.media[media_id]
    second_attempt = attempt_of(row["public_key"])
    assert second_attempt not in first_attempts, "a retry never reuses an attempt token (D-212)"
    full = f"{media_id}/public_v1_{second_attempt}.jpg"
    thumb = f"{media_id}/public_thumb_v1_{second_attempt}.webp"
    assert row["public_key"] == full and row["public_thumb_key"] == thumb
    assert full in storage.objects and thumb in storage.objects
    assert len(store.state.faces[media_id]) == 3


def test_three_failures_archive_the_message_and_leave_the_photo_unpublished(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    storage.put_faults = [RuntimeError("PUT failed")] * 3
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 3
    row = store.state.media[media_id]
    assert row["processed_at"] is None and row["variant_version"] == 0
    assert media_id not in store.state.faces


def test_a_missing_upload_is_archived_on_the_first_try(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    del storage.objects[f"{media_id}/upload.jpg"]

    drain(make_worker(store, storage))

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.media[media_id]["processed_at"] is None


def test_each_face_records_the_subject_its_files_blur_it_for(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    a = store.add_member(event_id, embedding(0), dnp=True)
    store.add_member(event_id, embedding(1))

    drain(make_worker(store, storage))

    # Face 1 is recognised, not blurred, so it has no Do Not Publish subject (D-178).
    assert [f["dnp_subject_id"] for f in store.state.faces[media_id]] == [a, None, None]


def test_with_no_threshold_no_face_has_a_dnp_subject(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    store.add_member(event_id, embedding(0), dnp=True)

    drain(make_worker(store, storage))

    assert [f["dnp_subject_id"] for f in store.state.faces[media_id]] == [None, None, None]
    assert [f["dnp_shared"] for f in store.state.faces[media_id]] == [False, False, False]


# --- S-40 negative tests (#305, #303, #307, D-212) ------------------------------------------


@pytest.mark.parametrize("reverse", [False, True])
def test_a_face_matching_two_flagged_subjects_blurs_in_every_file(detected, threshold, reverse):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    a, b = sorted((uuid4(), uuid4()), key=str)
    members = [(a, embedding(0)), (b, embedding(0))]
    if reverse:
        members.reverse()
    for subject_id, vec in members:
        store.add_member(event_id, vec, dnp=True, subject_id=subject_id)
    # A also has an unshared face (face 1); B has only the shared face (face 0).
    store.add_reference(
        event_id=event_id, subject_id=a, status="accepted", embedding=list(embedding(1))
    )

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert blurred_faces(storage, media_id, row["public_key"], row["public_thumb_key"]) == {0, 1}
    # Only A gets a dnp_subject row, and face 0 stays blurred even in A's own file (D-212).
    (own_a,) = store.state.subjects[media_id]
    assert own_a.subject_id == a
    assert blurred_faces(storage, media_id, own_a.variant_key, own_a.variant_thumb_key) == {0}
    stored = store.state.faces[media_id]
    assert [f["dnp_shared"] for f in stored] == [True, False, False]
    assert [f["dnp_subject_id"] for f in stored] == [a, a, None]
    assert stored[0]["matched_subject_id"] is not None and stored[0]["cluster_id"] is None


def test_a_photo_with_only_a_shared_face_writes_no_subject_variants(detected, threshold):
    detected([BOXES[0]])
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    store.add_member(event_id, embedding(0), dnp=True)
    store.add_member(event_id, embedding(0), dnp=True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert store.state.subjects[media_id] == []
    assert len(storage.puts) == 2
    full_ref, thumb_ref = plain(storage, media_id)
    assert changed(pixels(storage, row["public_key"]), full_ref, CORES[0]) > 40
    assert changed(pixels(storage, row["public_thumb_key"]), thumb_ref, THUMB_CORES[0]) > 10
    assert store.state.faces[media_id][0]["dnp_shared"] is True


def test_two_references_of_one_subject_do_not_mark_a_face_shared(detected, threshold):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id, _ = photo(store, storage)
    a = store.add_member(event_id, embedding(0), dnp=True)
    store.add_reference(
        event_id=event_id, subject_id=a, status="accepted", embedding=list(embedding(0))
    )

    drain(make_worker(store, storage))

    (own_a,) = store.state.subjects[media_id]
    assert own_a.subject_id == a
    assert blurred_faces(storage, media_id, own_a.variant_key, own_a.variant_thumb_key) == set()
    assert store.state.faces[media_id][0]["dnp_shared"] is False


def test_tampered_upload_bytes_archive_on_first_try_before_detection(detected):
    loaded = detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    storage.objects[f"{media_id}/upload.jpg"] = noise_jpeg(WIDTH, HEIGHT, seed=99)
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.media[media_id]["processed_at"] is None
    assert store.state.media[media_id]["variant_version"] == 0
    assert storage.puts == []
    assert loaded.detector.calls == 0
    assert worker.report.calls[0]["kind"] == "hash_mismatch"


def test_stale_face_process_deletes_only_its_own_attempt_files(detected, monkeypatch):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    winner_full = f"{media_id}/public_v1_aaaaaaaaaaaa.jpg"
    winner_thumb = f"{media_id}/public_thumb_v1_aaaaaaaaaaaa.webp"
    storage.objects[winner_full] = b"winner full"
    storage.objects[winner_thumb] = b"winner thumb"

    real_commit = store.transaction

    def beat_it():
        store.state.media[media_id].update(
            variant_version=1,
            public_key=winner_full,
            public_thumb_key=winner_thumb,
            processed_at="winner",
        )
        return real_commit()

    monkeypatch.setattr(store, "transaction", beat_it)
    drain(make_worker(store, storage))

    assert len(storage.puts) == 2
    assert set(storage.deletes) == {k for k, _ in storage.puts}
    assert storage.objects[winner_full] == b"winner full"
    assert storage.objects[winner_thumb] == b"winner thumb"
    assert f"{media_id}/upload.jpg" in storage.objects
    assert f"{media_id}/upload_thumb.webp" in storage.objects


def test_stale_face_process_on_a_clear_photo_keeps_the_upload(detected, monkeypatch):
    # With nothing to blur, public_key is the upload itself, which the losing attempt never wrote.
    detected([])
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    real_commit = store.transaction

    def beat_it():
        store.state.media[media_id].update(variant_version=1, processed_at="winner")
        return real_commit()

    monkeypatch.setattr(store, "transaction", beat_it)
    drain(make_worker(store, storage))

    assert len(storage.puts) == 1
    assert storage.deletes == [k for k, _ in storage.puts]
    assert f"{media_id}/upload.jpg" in storage.objects
    assert f"{media_id}/upload_thumb.webp" in storage.objects


def test_lost_db_connection_during_face_process_commit_deletes_nothing(detected):
    detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, _ = photo(store, storage)
    store.faults["finish_face_process"] = [DatabaseUnavailable("connection dropped")]

    make_worker(store, storage).step()

    assert len(storage.puts) == 2
    assert storage.deletes == []


def test_oversized_upload_archives_on_try_1_before_decoding(detected):
    from app.storage import MAX_PHOTO_BYTES

    loaded = detected()
    store, storage = FakeStore(), FakeStorage()
    media_id, _, msg_id = photo(store, storage)
    storage.objects[f"{media_id}/upload.jpg"] = b"x" * (MAX_PHOTO_BYTES + 1)
    worker = make_worker(store, storage)

    drain(worker)

    assert store.state.archived[msg_id].read_ct == 1
    assert store.state.media[media_id]["processed_at"] is None
    assert loaded.detector.calls == 0
    assert worker.report.calls[0]["kind"] == "object_too_large"


def test_photo_over_2048px_writes_public_and_subject_display_files(detected, threshold):
    # A 2400x1600 photo (> 2048 px) with one DNP subject writes full, 600 px thumb, AND 2048 px
    # display files for both public and the subject, with matching attempt tokens (D-213).
    detected([[200, 200, 500, 500, 0.9]])
    store, storage = FakeStore(), FakeStorage()
    event_id = uuid4()
    upload = noise_jpeg(2400, 1600)
    media_id = store.add_media(event_id=event_id, content_hash=hashlib.sha256(upload).hexdigest())
    storage.objects[f"{media_id}/upload.jpg"] = upload
    subject = store.add_member(event_id, embedding(0), dnp=True)
    store.send({"job": "face_process", "media_id": str(media_id)})

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    attempt = attempt_of(row["public_key"])
    assert row["public_display_key"] == f"{media_id}/public_display_v1_{attempt}.jpg"
    (own,) = store.state.subjects[media_id]
    assert own.subject_id == subject
    assert own.variant_display_key == f"{media_id}/{subject}_display_v1_{attempt}.jpg"
    pub_disp = pixels(storage, row["public_display_key"])
    sub_disp = pixels(storage, own.variant_display_key)
    assert max(pub_disp.shape[:2]) == 2048 and max(sub_disp.shape[:2]) == 2048
    # Public display blurs the face, subject display leaves their own face clear.
    scale = 2048 / 2400
    y0, y1 = int(250 * scale), int(450 * scale)
    x0, x1 = int(250 * scale), int(450 * scale)
    ref_disp = _decode_any(blur.display(images.decode(upload)))
    assert np.abs(pub_disp[y0:y1, x0:x1] - ref_disp[y0:y1, x0:x1]).mean() > 20
    assert np.abs(sub_disp[y0:y1, x0:x1] - ref_disp[y0:y1, x0:x1]).mean() < 3
