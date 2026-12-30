"""The photo space on the server's disk, and Storage choosing between it and R2 (D-209)."""

import hashlib
import json
import os
import sys
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from fakes import FakeR2, FakeStore, drain, make_worker, noise_jpeg, photo_space

from app import files as files_module
from app import storage as storage_module
from app.copier import move
from app.jobs import retention
from app.storage import ObjectMissing, ObjectTooLarge, PhotoSpaceGone, Storage, StorageUnavailable

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="the photo space is on the Linux server only"
)

MEDIA = str(uuid4())
KEY = f"{MEDIA}/public_v1_a1b2c3d4e5f6.jpg"


@pytest.fixture
def space(tmp_path):
    return photo_space(tmp_path)


@pytest.fixture
def r2():
    return FakeR2()


@pytest.fixture
def storage(space, r2):
    return Storage(r2, "bucket", space)


def names(space, folder):
    root = space.root / folder
    return sorted(p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file())


# --- where a new file goes ---


def test_a_file_goes_to_the_disk_while_the_copier_accepts(space, r2, storage):
    space.write_status(True)
    storage.put(KEY, b"blurred", "image/jpeg")
    assert names(space, "waiting") == [KEY] and names(space, "temp") == []
    assert r2.objects == {}
    assert storage.read(KEY) == b"blurred"


def test_a_file_is_flushed_before_it_has_its_name(space, monkeypatch):
    flushed = []
    real = os.fsync

    def fsync(fd):
        flushed.append((os.fstat(fd).st_ino, (space.root / "waiting" / KEY).exists()))
        real(fd)

    monkeypatch.setattr(files_module.os, "fsync", fsync)
    space.write(KEY, b"blurred")
    inode = (space.root / "waiting" / KEY).stat().st_ino
    folder = (space.root / "waiting" / MEDIA).stat().st_ino
    assert flushed[0] == (inode, False)
    assert (folder, True) in flushed


@pytest.mark.parametrize(
    "status",
    [
        None,
        "{half",
        "[]",
        {"accepting": False},
        {"accepting": 1},
        {"boot": "an-earlier-boot"},
        {"age": 10.5},
        {"at": "now"},
    ],
)
def test_a_file_goes_to_r2_when_the_status_does_not_say_yes(space, r2, storage, status):
    path = space.root / "status" / "copier.json"
    if isinstance(status, str):
        path.write_text(status, encoding="utf-8")
    elif status is not None:
        age = status.pop("age", 0)
        good = {"boot": space.boot, "at": time.monotonic() - age, "accepting": True}
        path.write_text(json.dumps(good | status), encoding="utf-8")
    storage.put(KEY, b"blurred", "image/jpeg")
    assert r2.objects == {KEY: b"blurred"} and names(space, "waiting") == []


def test_covers_stay_on_r2(space, r2, storage):
    space.write_status(True)
    key = f"events/{uuid4()}/cover_public_v1_a1b2c3d4e5f6.jpg"
    storage.put(key, b"cover", "image/jpeg")
    assert list(r2.objects) == [key] and names(space, "waiting") == []


@pytest.mark.parametrize("key", [f"{MEDIA}/../x.jpg", "../x.jpg", f"/{KEY}", f"{KEY}\n", ""])
def test_a_key_that_is_not_a_photos_never_reaches_the_disk(space, key):
    assert not space.holds(key)


def test_a_full_disk_sends_the_file_to_r2(space, r2, storage, monkeypatch):
    space.write_status(True)

    def full(_fd):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(files_module.os, "fsync", full)
    storage.put(KEY, b"blurred", "image/jpeg")
    assert r2.objects == {KEY: b"blurred"}
    assert names(space, "waiting") == [] and names(space, "temp") == []


# --- reading ---


def test_reads_waiting_then_kept_then_r2(space, r2, storage):
    r2.objects[KEY] = b"r2"
    assert storage.read(KEY) == b"r2"
    space.write(KEY, b"disk")
    assert storage.read(KEY) == b"disk"
    assert space.keep(KEY, space.open_waiting(KEY))
    space.remove_waiting(KEY)
    assert names(space, "waiting") == [] and storage.read(KEY) == b"disk"


def test_the_byte_cap_holds_on_the_disk(space, storage):
    space.write(KEY, b"x" * 17)
    assert storage.read(KEY, max_bytes=17) == b"x" * 17
    with pytest.raises(ObjectTooLarge):
        storage.read(KEY, max_bytes=16)


def test_a_file_on_neither_store_is_missing(storage):
    with pytest.raises(ObjectMissing):
        storage.read(KEY)


def test_a_photo_space_that_is_not_mounted_is_an_outage_not_a_missing_photo(space, storage):
    (space.root / "waiting").rmdir()
    with pytest.raises(StorageUnavailable, match="not mounted"):
        storage.read(KEY)


def test_without_the_disk_a_delete_empties_r2_and_says_it_is_not_done(space, r2, storage):
    r2.objects[KEY] = b"face"
    (space.root / "waiting").rmdir()
    with pytest.raises(PhotoSpaceGone):
        storage.delete(KEY)
    assert r2.objects == {}


def test_without_the_disk_only_a_list_it_could_change_is_refused(space, r2, storage):
    r2.objects["events/e/cover.jpg"] = b"cover"
    (space.root / "waiting").rmdir()
    for prefix in ("", f"{MEDIA}/"):
        with pytest.raises(PhotoSpaceGone):
            storage.list(prefix)
    assert storage.list("events/e/") == ["events/e/cover.jpg"]


def test_a_deleted_photo_waits_for_the_disk_and_then_leaves_it(space, r2):
    store = FakeStore()
    media_id = store.add_media(deleted_at="now")
    key = f"{media_id}/upload.jpg"
    space.write(key, b"photo")
    store.send({"job": "media_delete", "media_id": str(media_id)})
    waiting = space.root / "waiting"
    waiting.rename(space.root / "away")
    worker = make_worker(store, Storage(r2, "bucket", space))
    looks = []

    def look(_seconds):
        looks.append(1)
        if len(looks) == 5:
            (space.root / "away").rename(waiting)

    worker.stop.wait = look
    drain(worker)
    assert len(looks) >= 5
    assert store.state.archived == {}
    assert names(space, "waiting") == []


# --- deleting and listing ---


def test_a_delete_empties_both_folders_then_r2(space, r2, storage):
    space.write(KEY, b"face")
    assert space.keep(KEY, space.open_waiting(KEY))
    r2.objects[KEY] = b"face"
    order = []
    real = files_module.os.unlink
    space_unlink = lambda p, *a, **k: (order.append(p.relative_to(space.root).parts[0]), real(p))  # noqa: E731
    r2.before_delete = lambda _key: order.append("r2")
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(files_module.os, "unlink", space_unlink)
        storage.delete(KEY)
    assert order == ["waiting", "kept", "r2"]
    assert names(space, "waiting") == names(space, "kept") == [] and r2.objects == {}
    # No empty folder stays behind for every scan to walk.
    assert list((space.root / "waiting").iterdir()) == []


def test_a_delete_still_empties_the_disk_when_r2_is_down(space, r2, storage):
    space.write(KEY, b"face")
    r2.down = True
    with pytest.raises(StorageUnavailable):
        storage.delete(KEY)
    assert names(space, "waiting") == []


def test_a_list_names_each_file_once_wherever_it_is(space, r2, storage):
    other = f"{MEDIA}/upload.jpg"
    space.write(KEY, b"both")
    r2.objects[KEY] = b"both"
    space.write(other, b"disk only")
    r2.objects[f"{MEDIA}/public_v0.jpg"] = b"r2 only"
    space.write(f"{uuid4()}/upload.jpg", b"another photo")
    assert sorted(storage.list(f"{MEDIA}/")) == sorted([KEY, other, f"{MEDIA}/public_v0.jpg"])
    assert len(storage.list("")) == 4


def test_the_orphan_sweep_reaches_a_file_only_the_disk_has(space, r2, storage):
    store = FakeStore()
    media_id = store.add_media()
    live = f"{media_id}/upload.jpg"
    space.write(live, b"live")
    space.write(KEY, b"orphan")
    now = datetime.now(UTC)
    assert retention.clean_orphan_objects(store, storage, now=now) == 0
    later = now + timedelta(hours=2)
    assert retention.clean_orphan_objects(store, storage, now=later) == 1
    assert names(space, "waiting") == [live]


def test_the_newer_of_two_copies_ages_an_orphan(space, r2, storage):
    r2.objects[KEY] = b"x"
    r2.modified[KEY] = datetime(2020, 1, 1, tzinfo=UTC)
    space.write(KEY, b"x")
    [listed] = storage.list_objects("")
    assert listed.last_modified > datetime.now(UTC) - timedelta(minutes=1)


def test_a_laptop_has_no_photo_space():
    assert storage_module.Storage(FakeR2(), "bucket")._space is None


# --- whole jobs, with the copier between them ---


def test_a_re_blur_removes_the_old_file_from_both_stores_and_publishes_from_the_disk(space, r2):
    """The face somebody hid is in R2 and kept/, and a second old file only waits."""
    store = FakeStore()
    storage = Storage(r2, "bucket", space)
    media_id = uuid4()
    upload = noise_jpeg(320, 240)
    old = f"{media_id}/public_v1_a1b2c3d4e5f6.jpg"
    old_thumb = f"{media_id}/public_thumb_v1_a1b2c3d4e5f6.webp"
    store.add_media(
        media_id,
        content_hash=hashlib.sha256(upload).hexdigest(),
        public_key=old,
        public_thumb_key=old_thumb,
        variant_version=1,
        processed_at="earlier",
        width=320,
        height=240,
    )
    for key, data in ((f"{media_id}/upload.jpg", upload), (old, b"face")):
        space.write(key, data)
        move(space, Storage(r2, "bucket"), key)
    space.write(old_thumb, b"face")
    store.add_region(media_id, 0.25, 0.25, 0.5, 0.5)
    store.send({"job": "blur_region", "media_id": str(media_id)})
    space.write_status(True)

    drain(make_worker(store, storage))

    row = store.state.media[media_id]
    assert row["variant_version"] == 2 and row["processed_at"] is not None
    assert names(space, "waiting") == sorted([row["public_key"], row["public_thumb_key"]])
    assert names(space, "kept") == [f"{media_id}/upload.jpg"]
    assert list(r2.objects) == [f"{media_id}/upload.jpg"]


def test_media_delete_empties_both_stores_and_leaves_other_photos(space, r2):
    store = FakeStore()
    media_id, other = uuid4(), f"{uuid4()}/upload.jpg"
    store.add_media(media_id, deleted_at="now")
    copied, waits = f"{media_id}/upload.jpg", f"{media_id}/public_v1_a1b2c3d4e5f6.jpg"
    for key in (copied, waits, other):
        space.write(key, b"bytes")
    move(space, Storage(r2, "bucket"), copied)
    store.send({"job": "media_delete", "media_id": str(media_id)})

    drain(make_worker(store, Storage(r2, "bucket", space)))

    assert names(space, "waiting") == [other]
    assert names(space, "kept") == [] and r2.objects == {}
    assert store.state.messages == {} and store.state.archived == {}


def test_a_list_of_one_photo_does_not_walk_the_others(space, storage, monkeypatch):
    space.write(KEY, b"x")
    space.write(f"{uuid4()}/upload.jpg", b"x")
    opened = []
    real = os.scandir
    monkeypatch.setattr(
        files_module.os, "scandir", lambda path: (opened.append(str(path)), real(path))[1]
    )
    assert storage.list(f"{MEDIA}/") == [KEY]
    assert all(path.endswith(MEDIA) for path in opened)
