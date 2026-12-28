"""The thumbhash encoder, and the hash each job stores for each version of a photo (S-55, D-191).

A hash made from the wrong pixels shows a hidden face as a small blurry picture, and nothing
fails. Blurring a small face often leaves the hash unchanged, so a test on one passes with the
hashes swapped. The faces here are a quarter of the photo wide and the region covers half of it,
and `versions` asserts first that every version's hash differs from the others and the upload's.
"""

import base64
import hashlib
import re
from uuid import uuid4

import numpy as np
import pytest
from fakes import FakeStorage, FakeStore, drain, face_model, make_worker

from app import blur, images, thumbhash
from app.ai import matching, model
from app.db import BlurRegion

# --- the encoder ------------------------------------------------------------------------------


def ramp(width, height):
    """A picture whose red, green and blue all differ, in OpenCV's BGR order."""
    y, x = np.mgrid[0:height, 0:width]
    rgb = np.stack([x * 5 + y * 2, y * 7 + x, x * 3 + y * 11], axis=-1) % 256
    return rgb[..., ::-1].astype(np.uint8)


@pytest.mark.parametrize(
    ("width", "height", "expected"),
    [
        (64, 48, "nQcGJZIXlnZHpWZgeIZnOBh1kHH3"),
        (48, 64, "4BcKFQw1eDWJdoYFh4lnRAUWcrCR"),
        (100, 20, "3xcKKY6BYIlxc3l2gHWX+Hc="),
        (7, 100, "3fcJKRCGcFeHdXSSdoBoB6c="),
    ],
)
def test_the_hash_is_the_one_expo_image_makes(width, height, expected):
    """Each expected value is rgbaToThumbHash's, from expo-image 58.0.18's
    src/utils/thumbhash/thumbhash.ts, on ramp's pixels in RGBA."""
    assert thumbhash.encode(ramp(width, height)) == expected


def test_a_large_photo_is_shrunk_first():
    small = ramp(100, 75)
    large = small.repeat(8, axis=0).repeat(8, axis=1)
    before = large.copy()

    assert thumbhash.encode(large) == thumbhash.encode(small)
    assert np.array_equal(large, before), "the caller still has to encode this image"


@pytest.mark.parametrize(
    "size", [(1, 1), (1, 4096), (4096, 1), (3, 2), (640, 512), (512, 640), (300, 300), (4096, 9)]
)
@pytest.mark.parametrize("colour", [None, (0, 0, 0), (255, 255, 255), (0, 0, 255), (255, 0, 0)])
def test_every_shape_and_colour_fits_the_columns_check(size, colour):
    width, height = size
    image = ramp(width, height)
    if colour is not None:
        image[:] = colour
    code = thumbhash.encode(image)
    # media_public_thumbhash_check and dnp_subject_variant_thumbhash_check.
    assert re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", code)
    assert 24 <= len(code) <= 32 and len(code) % 4 == 0
    assert 17 <= len(base64.b64decode(code)) <= 24


# --- what each job stores -----------------------------------------------------------------------

WIDTH, HEIGHT = 640, 512
# Two faces, each a quarter of the photo wide.
BOXES = [[60, 30, 220, 230, 0.9], [400, 30, 560, 230, 0.9]]
FACES = [
    BlurRegion(x1 / WIDTH, y1 / HEIGHT, (x2 - x1) / WIDTH, (y2 - y1) / HEIGHT)
    for x1, y1, x2, y2, _ in BOXES
]
# The lower half, clear of both faces.
REGION = BlurRegion(0.0, 0.5, 1.0, 0.5)


@pytest.fixture(autouse=True)
def model_and_threshold(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    monkeypatch.setattr(matching, "CLUSTER_THRESHOLD", None)
    monkeypatch.setattr(model, "_loaded", face_model(BOXES))


def embedding(i):
    """What the fake recognizer returns for the i-th face, normalised."""
    row = np.zeros(512, np.float32)
    row[i], row[511] = 0.6, 0.8
    return row


def scene():
    """A coloured photo: dark hair over a bright face in each box, and wide stripes under them."""
    y, x = np.mgrid[0:HEIGHT, 0:WIDTH]
    image = np.stack([x * 200 // WIDTH, y * 200 // HEIGHT, 180 - x * 90 // WIDTH], axis=-1)
    for (x1, y1, x2, y2, _), hair in zip(BOXES, ((10, 10, 30), (120, 0, 0)), strict=True):
        image[y1:y2, x1:x2] = (110, 170, 250)
        image[y1 : y1 + 70, x1:x2] = hair
        image[y1:y2, x1 : x1 + 40] = hair
    image[256:] = (20, 20, 20)
    image[256:][:, x[0] // 91 % 2 == 0] = (120, 255, 255)
    ok, buffer = images.cv2.imencode(".jpg", image.astype(np.uint8))
    assert ok
    return buffer.tobytes()


def versions(storage, media_id, regions=()):
    """The hash of the photo with each set of faces blurred, () being the upload, worked out here
    and not by variants.py. Asserts that no two are equal, with the regions or without."""
    image = images.decode(storage.objects[f"{media_id}/upload.jpg"])

    def each(drawn):
        return {
            faces: thumbhash.encode(blur.apply(image, [FACES[i] for i in faces], drawn))
            for faces in ((), (0,), (1,), (0, 1))
        }

    plain = each(())
    if not regions:
        assert len(set(plain.values())) == 4, f"two versions share a hash: {plain}"
        return plain
    found = each(regions)
    every = [*plain.values(), *found.values()]
    assert len(set(every)) == 8, f"two versions share a hash: {every}"
    return found


def photo(store, storage, *, regions=()):
    event_id, upload = uuid4(), scene()
    media_id = store.add_media(event_id=event_id, content_hash=hashlib.sha256(upload).hexdigest())
    storage.objects[f"{media_id}/upload.jpg"] = upload
    storage.objects[f"{media_id}/upload_thumb.webp"] = b"client thumbnail"
    for r in regions:
        store.add_region(media_id, r.x, r.y, r.width, r.height)
    store.send({"job": "face_process", "media_id": str(media_id)})
    return media_id, event_id


def stored(store, media_id):
    """The hashes on the rows, by subject, None for the public one."""
    result = {None: store.state.media[media_id]["public_thumbhash"]}
    for s in store.state.subjects.get(media_id, []):
        result[s.subject_id] = s.variant_thumbhash
    return result


@pytest.mark.parametrize("regions", [(), (REGION,)], ids=["no region", "a region"])
def test_face_process_stores_each_versions_own_hash(regions):
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id = photo(store, storage, regions=regions)
    a = store.add_member(event_id, embedding(0), dnp=True)
    b = store.add_member(event_id, embedding(1), dnp=True)
    expected = versions(storage, media_id, regions)

    drain(make_worker(store, storage))

    assert stored(store, media_id) == {
        None: expected[(0, 1)],
        a: expected[(1,)],
        b: expected[(0,)],
    }


def test_a_photo_with_nothing_to_blur_stores_the_uploads_hash():
    store, storage = FakeStore(), FakeStorage()
    media_id, _ = photo(store, storage)

    drain(make_worker(store, storage))

    assert store.state.media[media_id]["public_key"] == f"{media_id}/upload.jpg"
    assert stored(store, media_id) == {None: versions(storage, media_id)[()]}


def test_a_lone_subjects_hash_shows_their_face_and_the_public_one_does_not():
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id = photo(store, storage)
    a = store.add_member(event_id, embedding(0), dnp=True)
    expected = versions(storage, media_id)

    drain(make_worker(store, storage))

    assert stored(store, media_id) == {None: expected[(0,)], a: expected[()]}


def test_blur_region_replaces_every_hash_when_a_region_is_drawn_and_removed():
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id = photo(store, storage)
    a = store.add_member(event_id, embedding(0), dnp=True)
    drain(make_worker(store, storage))
    before = stored(store, media_id)

    store.add_region(media_id, REGION.x, REGION.y, REGION.width, REGION.height)
    store.send({"job": "blur_region", "media_id": str(media_id)})
    drain(make_worker(store, storage))

    expected = versions(storage, media_id, (REGION,))
    assert stored(store, media_id) == {None: expected[(0,)], a: expected[()]}
    assert not set(before.values()) & set(stored(store, media_id).values())

    store.state.regions[media_id].clear()
    store.send({"job": "blur_region", "media_id": str(media_id)})
    drain(make_worker(store, storage))

    assert stored(store, media_id) == before


def test_reprocess_replaces_every_hash_when_do_not_publish_goes_on_and_off():
    store, storage = FakeStore(), FakeStorage()
    media_id, event_id = photo(store, storage, regions=(REGION,))
    a = store.add_member(event_id, embedding(0), dnp=True)
    b = store.add_member(event_id, embedding(1))
    drain(make_worker(store, storage))
    expected = versions(storage, media_id, (REGION,))
    assert stored(store, media_id) == {None: expected[(0,)], a: expected[()]}

    def reprocess(**flags):
        for member in store.state.members:
            member["dnp"] = flags["a" if member["subject_id"] == a else "b"]
        store.send({"job": "reprocess", "subject_id": str(b), "event_id": str(event_id)})
        drain(make_worker(store, storage))

    reprocess(a=True, b=True)
    assert stored(store, media_id) == {
        None: expected[(0, 1)],
        a: expected[(1,)],
        b: expected[(0,)],
    }

    reprocess(a=False, b=False)
    assert stored(store, media_id) == {None: expected[()]}


def test_a_photo_deleted_while_a_job_runs_ends_with_no_hash():
    class DeletedMidJob(FakeStorage):
        def put(self, key, data, content_type):
            super().put(key, data, content_type)
            # What delete_media does, while face_process is still sending files.
            store.state.media[media_id].update(deleted_at="now", public_thumbhash=None)

    store, storage = FakeStore(), DeletedMidJob()
    media_id, event_id = photo(store, storage)
    store.add_member(event_id, embedding(0), dnp=True)
    worker = make_worker(store, storage)

    worker.step()
    assert store.state.media[media_id]["public_thumbhash"] is not None, "the job wrote it back"

    store.send({"job": "media_delete", "media_id": str(media_id)})
    drain(worker)

    assert stored(store, media_id) == {None: None}
