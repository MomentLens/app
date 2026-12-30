"""The copier: every file reaches R2 whole, and a deleted one comes back on neither store, at
whichever step it dies (D-209)."""

import base64
import contextlib
import hashlib
import json
import os
import sys
import threading
import time
from uuid import uuid4

import pytest
from fakes import Crash, FakeR2, photo_space

from app import copier as copier_module
from app.copier import Copier, move
from app.storage import Storage, StorageUnavailable

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="the photo space is on the Linux server only"
)

MEDIA = str(uuid4())
KEY = f"{MEDIA}/public_v1_a1b2c3d4e5f6.jpg"
OTHER = f"{MEDIA}/public_thumb_v1_a1b2c3d4e5f6.webp"
# What `move` calls that changes something, in its order for a plain copy.
CHANGES = ("note", "put", "keep", "remove_waiting", "drop_note", "delete")


class Stepped:
    """Passes every call through, and runs `hook(step)` before each one that changes something."""

    def __init__(self, inner, steps, hook):
        self._inner, self._steps, self._hook = inner, steps, hook

    def __getattr__(self, name):
        real = getattr(self._inner, name)
        if name not in CHANGES:
            return real

        def call(*args, **kwargs):
            self._hook(len(self._steps))
            self._steps.append(name)
            return real(*args, **kwargs)

        return call


@pytest.fixture
def space(tmp_path):
    return photo_space(tmp_path)


@pytest.fixture
def r2():
    return FakeR2()


def files_in(space, folder):
    root = space.root / folder
    return {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()}


def age(monkeypatch, seconds):
    """Every file's time in the folder, this much longer ago."""
    real = time.time
    monkeypatch.setattr(copier_module.time, "time", lambda: real() + seconds)


def run_until_empty(space, r2, **options):
    copier = Copier(space, Storage(r2, "bucket"), hold=space.root / "hold", **options)
    try:
        for _ in range(500):
            copier.step()
            if not copier.busy and not space.waiting() and not space.notes():
                return
            time.sleep(0.002)
    finally:
        copier.close()
    raise AssertionError("the copier did not finish")


def test_a_copy_moves_the_file_and_r2_checks_its_bytes(space, r2):
    space.write(KEY, b"blurred")
    space.write(OTHER, b"thumb")
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred", OTHER: b"thumb"}
    assert files_in(space, "waiting") == set() and files_in(space, "kept") == {KEY, OTHER}
    sent = {p["Key"]: p for p in r2.puts}
    assert sent[KEY]["ContentMD5"] == base64.b64encode(hashlib.md5(b"blurred").digest()).decode()
    assert sent[KEY]["ContentType"] == "image/jpeg"
    assert sent[OTHER]["ContentType"] == "image/webp"


def test_the_steps_of_a_plain_copy(space, r2):
    space.write(KEY, b"blurred")
    steps = []
    move(
        Stepped(space, steps, lambda _: None),
        Stepped(Storage(r2, "bucket"), steps, lambda _: None),
        KEY,
    )
    assert steps == ["note", "put", "keep", "remove_waiting", "drop_note"]


@pytest.mark.parametrize("step", range(6))
def test_killed_at_any_step_the_file_still_reaches_r2(space, r2, step):
    space.write(KEY, b"blurred")
    steps = []

    def die(n):
        if n == step:
            raise Crash

    try:
        move(Stepped(space, steps, die), Stepped(Storage(r2, "bucket"), steps, die), KEY)
    except Crash:
        assert len(steps) == step
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"}
    assert files_in(space, "kept") == {KEY}


@pytest.mark.parametrize("delete_at", range(6))
@pytest.mark.parametrize("die_at", [*range(1, 7), None])
def test_a_file_deleted_during_a_copy_comes_back_nowhere(space, r2, delete_at, die_at):
    """media_delete and a re-blur both call Storage.delete. It lands before each step of a copy, and
    the copier is killed at each step after it, or not at all."""
    space.write(KEY, b"a face somebody hid")
    space.write(OTHER, b"stays")
    worker = Storage(r2, "bucket", space)
    steps = []

    def hook(n):
        if n == delete_at:
            worker.delete(KEY)
        if n == die_at:
            raise Crash

    with contextlib.suppress(Crash):
        move(Stepped(space, steps, hook), Stepped(Storage(r2, "bucket"), steps, hook), KEY)
    if len(steps) <= delete_at:
        worker.delete(KEY)
    run_until_empty(space, r2)
    assert r2.objects == {OTHER: b"stays"}
    assert files_in(space, "waiting") == set() and files_in(space, "kept") == {OTHER}


def test_killed_between_the_disk_delete_and_the_r2_delete(space, r2):
    """The worker dies with the disk emptied and R2 not, while a note is open."""
    space.write(KEY, b"face")
    space.note(KEY)
    r2.objects[KEY] = b"face"
    space.delete(KEY)
    run_until_empty(space, r2)
    assert r2.objects == {}


def test_a_finished_copy_with_its_note_left_keeps_the_r2_file(space, r2):
    space.write(KEY, b"blurred")
    run_until_empty(space, r2)
    space.note(KEY)
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"} and len(r2.puts) == 1


def test_a_second_upload_of_a_copied_file_never_reaches_r2(space, r2):
    """A late claim into waiting/, after the first file left it (root invariant 7)."""
    space.write(KEY, b"first")
    run_until_empty(space, r2)
    space.write(KEY, b"swapped")
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"first"}
    assert (space.root / "kept" / KEY).read_bytes() == b"first"


def test_a_file_replaced_during_the_copy_is_copied_again(space, r2):
    space.write(KEY, b"old")
    steps = []

    def swap(n):
        if n == 2:
            space.write(KEY, b"new")

    move(Stepped(space, steps, swap), Stepped(Storage(r2, "bucket"), steps, swap), KEY)
    assert files_in(space, "waiting") == {KEY} and files_in(space, "kept") == set()
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"new"}
    assert (space.root / "kept" / KEY).read_bytes() == b"new"


def test_the_kept_folder_going_away_under_a_link_is_not_a_deleted_file(space, r2, monkeypatch):
    space.write(KEY, b"blurred")
    real, calls = os.link, []

    def link(source, target):
        calls.append(target)
        if len(calls) == 1:
            target.parent.rmdir()
        real(source, target)

    monkeypatch.setattr(os, "link", link)
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"} and len(calls) == 2


def test_an_outage_loses_nothing_and_copies_when_r2_answers(space, r2, monkeypatch):
    monkeypatch.setattr(copier_module, "PAUSE_S", (0.01, 0.01))
    space.write(KEY, b"blurred")
    r2.down = True
    copier = Copier(space, Storage(r2, "bucket"), hold=space.root / "hold")
    for _ in range(20):
        copier.step()
        time.sleep(0.002)
    copier.close()
    assert files_in(space, "waiting") == {KEY} and r2.objects == {}
    r2.down = False
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"}


def test_a_put_that_landed_before_its_answer_was_lost_is_undone_after_a_delete(space, r2):
    space.write(KEY, b"face")

    class LostAnswer(Storage):
        def put(self, *args, **kwargs):
            super().put(*args, **kwargs)
            space.delete(KEY)
            raise StorageUnavailable("no answer")

    with pytest.raises(StorageUnavailable):
        move(space, LostAnswer(r2, "bucket"), KEY)
    assert r2.objects == {KEY: b"face"}
    run_until_empty(space, r2)
    assert r2.objects == {}


def test_one_bad_file_does_not_hold_the_others(space, r2):
    space.write(KEY, b"refused")
    space.write(OTHER, b"fine")
    r2.refuse = {KEY}
    copier = Copier(space, Storage(r2, "bucket"), hold=space.root / "hold")
    for _ in range(100):
        copier.step()
        time.sleep(0.002)
    copier.close()
    assert r2.objects == {OTHER: b"fine"} and files_in(space, "waiting") == {KEY}


def test_oldest_first_by_when_it_entered_and_not_by_its_modified_time(space):
    space.write(KEY, b"first")
    time.sleep(0.02)
    space.write(OTHER, b"second")
    # nginx takes the modified time from the phone's Date header.
    os.utime(space.root / "waiting" / OTHER, (0, 0))
    time.sleep(0.02)
    os.link(space.root / "waiting" / OTHER, space.root / "incoming" / "x")
    assert [w.key for w in space.waiting()] == [KEY, OTHER]


# --- the status file ---


def status(space):
    return json.loads((space.root / "status" / "copier.json").read_text(encoding="utf-8"))


def idle(space, r2, **options):
    """One pass by a copier that cannot copy, so what waits stays."""
    r2.down = True
    copier = Copier(space, Storage(r2, "bucket"), hold=space.root / "hold", **options)
    copier.step()
    return copier


def test_an_empty_folder_accepts_photos(space, r2):
    idle(space, r2).close()
    now = status(space)
    assert now["accepting"] is True and now["boot"] == space.boot
    assert abs(time.monotonic() - now["at"]) < 5
    assert space.accepting()


def test_says_no_while_the_hold_is_on(space, r2):
    idle(space, r2).close()
    assert status(space)["held"] is False
    (space.root / "hold").touch()
    idle(space, r2).close()
    assert status(space)["accepting"] is False
    assert status(space)["held"] is True


def test_says_no_when_the_setting_is_on(space, r2):
    idle(space, r2, to_r2=True).close()
    assert status(space)["accepting"] is False


def test_says_no_when_too_much_waits(space, r2, monkeypatch):
    monkeypatch.setattr(copier_module, "MAX_WAITING_BYTES", 10)
    space.write(KEY, b"x" * 10)
    idle(space, r2).close()
    assert status(space)["accepting"] is False


@pytest.mark.parametrize(("seconds", "accepting"), [(50, True), (61, False)])
def test_says_no_when_the_oldest_waited_too_long(space, r2, monkeypatch, seconds, accepting):
    space.write(KEY, b"x")
    age(monkeypatch, seconds)
    idle(space, r2).close()
    assert status(space)["accepting"] is accepting


def test_says_no_when_little_space_is_free(space, r2, monkeypatch):
    monkeypatch.setattr(copier_module, "MIN_FREE_BYTES", 1 << 62)
    idle(space, r2).close()
    assert status(space)["accepting"] is False


def test_a_stopped_copier_takes_its_status_away(space, r2):
    copier = idle(space, r2)
    assert space.accepting()
    stop = threading.Event()
    stop.set()
    copier.run(stop)
    assert not space.accepting() and files_in(space, "status") == set()


def test_a_status_that_cannot_be_written_does_not_stop_the_copies(space, r2, monkeypatch):
    def full(_accepting, held=False):
        raise OSError(28, "No space left on device")

    monkeypatch.setattr(space, "write_status", full)
    space.write(KEY, b"blurred")
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"}


# --- making room ---


def test_makes_room_oldest_first_and_never_from_what_waits(space, r2, monkeypatch):
    keys = [f"{uuid4()}/upload.jpg" for _ in range(4)]
    for key in keys:
        space.write(key, b"x" * 100)
        run_until_empty(space, r2)
        time.sleep(0.02)
    space.write(KEY, b"y" * 100)
    monkeypatch.setattr(space, "usage", lambda: (500, 500))
    assert space.make_room(0.70, 0.60) == 2
    assert files_in(space, "kept") == set(keys[2:])
    assert files_in(space, "waiting") == {KEY}


def test_makes_no_room_from_a_file_whose_copy_has_a_note(space, r2, monkeypatch):
    space.write(KEY, b"blurred")
    run_until_empty(space, r2)
    space.note(KEY)
    monkeypatch.setattr(space, "usage", lambda: (100, 100))
    # Taken away now, the note would read as a deleted file and R2's only copy would go.
    assert space.make_room(0.70, 0.60) == 0
    run_until_empty(space, r2)
    assert r2.objects == {KEY: b"blurred"}


def test_makes_no_room_below_the_limit(space, r2, monkeypatch):
    space.write(KEY, b"blurred")
    run_until_empty(space, r2)
    monkeypatch.setattr(space, "usage", lambda: (69, 100))
    assert space.make_room(0.70, 0.60) == 0


def test_uploads_nobody_claimed_go_after_an_hour(space):
    unclaimed = space.root / "incoming" / MEDIA / "upload.jpg"
    unclaimed.parent.mkdir()
    unclaimed.write_bytes(b"x")
    half = space.root / "temp" / "0000000001"
    half.write_bytes(b"x")
    space.write(KEY, b"x")
    # An old modified time, from the phone's Date header, does not age it.
    os.utime(unclaimed, (0, 0))
    space.sweep(3600)
    assert unclaimed.exists() and half.exists()
    space.sweep(3600, now=time.time() + 3700)
    assert not unclaimed.parent.exists() and not half.exists()
    assert files_in(space, "waiting") == {KEY}


# --- starting ---


SETTINGS = {
    "DATABASE_URL": "postgresql://user@host:5432/postgres",
    "R2_ACCOUNT_ID": "account",
    "R2_ACCESS_KEY_ID": "key",
    "R2_SECRET_ACCESS_KEY": "secret",
    "R2_BUCKET": "bucket",
}


@pytest.mark.parametrize("folder", ["", "/nowhere/momentlens-files"])
def test_does_not_start_without_a_photo_space(monkeypatch, folder):
    monkeypatch.setattr(copier_module.config, "load_env_file", lambda: None)
    for name, value in (SETTINGS | {"FILES_DIR": folder}).items():
        monkeypatch.setenv(name, value)
    assert copier_module.main() == 1
