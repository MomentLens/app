"""variants.write when one of a photo's uploads fails (D-103, root invariant 1).

The files go to R2 side by side, so a failure can come from any of them, not only the first. A
photo with two subjects sends six: the public file, each subject's file, and a thumbnail each.
"""

import hashlib
import re

import numpy as np
import pytest
from fakes import FakeStorage, FakeStore, drain, make_worker, noise_jpeg

from app.ai import matching

WIDTH, HEIGHT = 320, 256


@pytest.fixture(autouse=True)
def thresholds(monkeypatch):
    monkeypatch.setattr(matching, "MATCH_THRESHOLD", 0.9)
    monkeypatch.setattr(matching, "CLUSTER_THRESHOLD", None)


class OneBadKey(FakeStorage):
    """R2, where every PUT of a key matching `bad` fails while `bad` is set."""

    bad: re.Pattern[str] | None = None

    def put(self, key: str, data: bytes, content_type: str) -> None:
        if self.bad is not None and self.bad.search(key):
            self.puts.append((key, content_type))
            raise RuntimeError(f"PUT of {key} failed")
        super().put(key, data, content_type)


def unit(i):
    row = np.zeros(512, np.float32)
    row[i], row[511] = 0.6, 0.8
    return row


@pytest.mark.parametrize("file", range(6))
def test_a_photo_does_not_commit_when_any_one_of_its_uploads_fails(file):
    store, storage = FakeStore(), OneBadKey()
    upload = noise_jpeg(WIDTH, HEIGHT)
    media_id = store.add_media(
        variant_version=1,
        processed_at=None,
        width=WIDTH,
        height=HEIGHT,
        content_hash=hashlib.sha256(upload).hexdigest(),
    )
    row = store.state.media[media_id]
    storage.objects[row["upload_key"]] = upload
    for i, x in enumerate((0.1, 0.6)):
        store.add_face(media_id, x, 0.2, 0.2, 0.3, embedding=unit(i))
    a, b = sorted((store.add_member(row["event_id"], unit(i), dnp=True) for i in range(2)), key=str)
    msg_id = store.send({"job": "blur_region", "media_id": str(media_id)})
    patterns = [
        re.compile(rf"^{media_id}/public_v2_[0-9a-f]{{12}}\.jpg$"),
        re.compile(rf"^{media_id}/public_thumb_v2_[0-9a-f]{{12}}\.webp$"),
        re.compile(rf"^{media_id}/{a}_v2_[0-9a-f]{{12}}\.jpg$"),
        re.compile(rf"^{media_id}/{a}_thumb_v2_[0-9a-f]{{12}}\.webp$"),
        re.compile(rf"^{media_id}/{b}_v2_[0-9a-f]{{12}}\.jpg$"),
        re.compile(rf"^{media_id}/{b}_thumb_v2_[0-9a-f]{{12}}\.webp$"),
    ]
    storage.bad = patterns[file]
    before = dict(row)
    worker = make_worker(store, storage)

    worker.step()

    # Every file was sent with one attempt token, one of them failed, and nothing was published.
    first_puts = [key for key, _ in storage.puts]
    assert len(first_puts) == 6
    assert all(any(p.match(k) for k in first_puts) for p in patterns)
    first_attempts = {k.rsplit("_", 1)[1].split(".")[0] for k in first_puts}
    assert len(first_attempts) == 1
    assert store.state.media[media_id] == before
    assert store.state.subjects.get(media_id, []) == []
    assert msg_id in store.state.messages

    storage.bad = None
    drain(worker)

    after = store.state.media[media_id]
    assert after["processed_at"] is not None and after["variant_version"] == 2
    second_puts = [key for key, _ in storage.puts[6:]]
    assert len(second_puts) == 6
    second_attempts = {k.rsplit("_", 1)[1].split(".")[0] for k in second_puts}
    assert len(second_attempts) == 1
    assert second_attempts != first_attempts, "a retry never reuses an attempt token (D-212)"
    assert all(k in storage.objects for k in second_puts)
