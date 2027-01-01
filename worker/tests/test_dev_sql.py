"""The worker's SQL against the dev project, inside a transaction that rolls back (D-123).

The fakes in tests/fakes.py assume pgmq behaves a certain way. This module checks the real
queue and the real `media` table do: the read order, read_ct, unhiding, the one-transaction
writes and the lock.

It skips while DATABASE_URL is unset. `--dev-sql` reads DATABASE_URL from the repo root's .env
when it is unset and fails instead of skipping, which is how CI runs it (scripts/verify.mjs, in
the dev-project job of .github/workflows/ci.yml). Each test makes its own pgmq queue inside the
rolled-back transaction and never reads `jobs` with pgmq.read. The reprocess tests count the
messages the SQL functions sent there for their own event, which the rollback removes. The lock
test uses a random key, never the worker's, so a running dev server worker is not disturbed.
"""

import os
import secrets
import time
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import numpy as np
import psycopg
import pytest
from psycopg import sql
from psycopg.types.json import Jsonb

from app import config, queue, thumbhash
from app.db import Archive, DnpSubject, FaceUpdate, Files, NewFace, Store, vector_literal
from app.jobs.base import JobContext
from app.loop import LOCK_WAIT_S


@pytest.fixture(scope="module")
def database_url(request):
    if request.config.getoption("--dev-sql"):
        config.load_env_file()
        if not os.environ.get("DATABASE_URL"):
            pytest.fail("--dev-sql needs DATABASE_URL, from the environment or the root .env")
    url = os.environ.get("DATABASE_URL")
    if not url:
        pytest.skip("DATABASE_URL is unset. Run with --dev-sql to use the root .env (D-123)")
    return url


@pytest.fixture
def conn(database_url):
    with (
        psycopg.connect(database_url, autocommit=True) as connection,
        connection.transaction(force_rollback=True),
    ):
        yield connection


@pytest.fixture
def store(conn):
    name = f"worker_test_{secrets.token_hex(6)}"
    conn.execute("select pgmq.create(%s)", (name,))
    s = Store(connect=lambda: conn, queue_name=name)
    s.connect()
    return s


@pytest.fixture
def media_id(request, conn):
    """A finished, unprocessed photo in a throwaway event, owned by any existing account."""
    user = conn.execute("select id from auth.users limit 1").fetchone()
    if user is None:
        # Under --dev-sql a skip would pass the CI check with half the module unrun.
        stop = pytest.fail if request.config.getoption("--dev-sql") else pytest.skip
        stop("the dev project has no account to own a test photo")
    event_id = conn.execute(
        "insert into public.event (name, type, create_request_id)"
        " values ('Worker SQL test', 'other', gen_random_uuid()) returning id"
    ).fetchone()[0]
    venue_id = conn.execute(
        "insert into public.venue (event_id, name, lat, lng) values (%s, 'Hall', 0, 0)"
        " returning id",
        (event_id,),
    ).fetchone()[0]
    sub_event_id = conn.execute(
        "insert into public.sub_event (event_id, name, starts_at, ends_at, venue_id)"
        " values (%s, 'Mehndi', now(), now() + interval '1 hour', %s) returning id",
        (event_id, venue_id),
    ).fetchone()[0]
    media = uuid4()
    conn.execute(
        "insert into public.media (id, event_id, sub_event_id, uploader_user_id,"
        " uploader_role_at_upload, captured_at, content_hash, upload_key, upload_thumb_key,"
        " uploaded_at, size_bytes)"
        " values (%s, %s, %s, %s, 'guest', now(), %s, %s, %s, now(), 1)",
        (
            media,
            event_id,
            sub_event_id,
            user[0],
            uuid4().hex + uuid4().hex,
            f"{media}/upload.jpg",
            f"{media}/upload_thumb.webp",
        ),
    )
    return media


def send(conn, store, body, delay=0):
    return conn.execute(
        "select pgmq.send(%s::text, %s::jsonb, %s::integer)", (store.queue, Jsonb(body), delay)
    ).fetchone()[0]


def media_row(conn, media_id):
    return conn.execute(
        "select width, height, public_key, public_thumb_key, variant_version,"
        " processed_at is not null, upload_key, upload_thumb_key from public.media where id = %s",
        (media_id,),
    ).fetchone()


def in_archive(conn, store, msg_id):
    table = sql.Identifier("pgmq", f"a_{store.queue}")
    query = sql.SQL("select count(*) from {} where msg_id = %s").format(table)
    return conn.execute(query, (msg_id,)).fetchone()[0] == 1


def test_a_failed_message_is_read_again_before_a_newer_one(conn, store):
    first = send(conn, store, {"n": 1})
    second = send(conn, store, {"n": 2})

    message = store.read(120)
    assert (message.msg_id, message.read_ct, message.body) == (first, 1, {"n": 1})

    store.retry_later(first)
    again = store.read(120)
    assert (again.msg_id, again.read_ct) == (first, 2)

    with store.transaction() as tx:
        tx.delete_message(first)
    assert store.read(120).msg_id == second


def test_unhide_brings_back_what_a_stopped_worker_hid_and_leaves_a_delay(conn, store):
    hidden = send(conn, store, {"n": 1})
    delayed = send(conn, store, {"n": 2}, delay=60)
    assert store.read(120).msg_id == hidden
    assert store.read(120) is None

    assert store.unhide() == [hidden]

    again = store.read(120)
    assert (again.msg_id, again.read_ct) == (hidden, 2)
    assert store.read(120) is None, f"msg_id {delayed} was sent with a delay and must stay hidden"


def unit(i):
    row = np.zeros(512, np.float32)
    row[i], row[511] = 0.6, 0.8
    return row


def face(i, subject_id=None, similarity=None, cluster_id=None):
    return NewFace(
        x=0.1 * i,
        y=0.2,
        width=0.05,
        height=0.1,
        embedding=unit(i),
        matched_subject_id=subject_id,
        similarity=similarity,
        cluster_id=cluster_id,
    )


ATTEMPT = "a1b2c3d4e5f6"


def subject_row(media_id, subject_id, version, attempt=ATTEMPT):
    return DnpSubject(
        subject_id,
        f"{media_id}/{subject_id}_v{version}_{attempt}.jpg",
        f"{media_id}/{subject_id}_thumb_v{version}_{attempt}.webp",
    )


def dnp_rows(conn, media_id):
    return conn.execute(
        "select subject_id, variant_key, variant_thumb_key from public.dnp_subject"
        " where media_id = %s order by subject_id",
        (media_id,),
    ).fetchall()


def test_finish_face_process_publishes_with_its_faces_and_subjects(conn, store, media_id):
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]
    cluster = uuid4()
    subjects = [subject_row(media_id, subject_id, 1)]

    with store.transaction() as tx:
        assert tx.finish_face_process(
            media_id,
            4032,
            3024,
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            [face(0, subject_id, 0.93), face(1, cluster_id=cluster)],
            subjects,
        )

    width, height, public, public_thumb, version, published, _, _ = media_row(conn, media_id)
    assert (width, height, version, published) == (4032, 3024, 1, True)
    assert (public, public_thumb) == (
        f"{media_id}/public_v1_{ATTEMPT}.jpg",
        f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
    )
    assert dnp_rows(conn, media_id) == [
        (s.subject_id, s.variant_key, s.variant_thumb_key) for s in subjects
    ]

    stored = store.faces(media_id)
    assert len(stored) == 2
    by_x = sorted(stored, key=lambda f: f.x)
    assert np.allclose(by_x[0].embedding, unit(0)) and np.allclose(by_x[1].embedding, unit(1))
    assert (by_x[1].x, by_x[1].y, by_x[1].width, by_x[1].height) == pytest.approx(
        (0.1, 0.2, 0.05, 0.1)
    )
    matched = conn.execute(
        "select matched_subject_id, similarity, cluster_id from public.face"
        " where media_id = %s order by x",
        (media_id,),
    ).fetchall()
    assert matched == [(subject_id, pytest.approx(0.93), None), (None, None, cluster)]
    assert store.dnp_subjects(media_id) == subjects


def test_finish_face_process_with_upload_key_and_worker_thumbnail_and_no_face(
    conn, store, media_id
):
    thumb = f"{media_id}/public_thumb_v1_{ATTEMPT}.webp"
    with store.transaction() as tx:
        assert tx.finish_face_process(media_id, 10, 20, f"{media_id}/upload.jpg", thumb, [], [])
    row = media_row(conn, media_id)
    assert row[2:6] == (row[6], thumb, 1, True)
    assert store.faces(media_id) == []


def test_finish_face_process_writes_nothing_on_a_written_row(conn, store, media_id):
    publish(conn, media_id, version=2)

    with store.transaction() as tx:
        assert not tx.finish_face_process(
            media_id,
            1,
            1,
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            [face(0)],
            [],
        ), "acts only on variant_version 0"

    assert media_row(conn, media_id)[4] == 2
    assert store.faces(media_id) == []


def test_dnp_subject_refuses_an_upload_key(conn, store, media_id):
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]
    with pytest.raises(psycopg.errors.CheckViolation), store.transaction() as tx:
        tx.finish_face_process(
            media_id,
            1,
            1,
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            [],
            [DnpSubject(subject_id, f"{media_id}/upload.jpg", f"{media_id}/upload_thumb.webp")],
        )
    assert media_row(conn, media_id)[4] == 0, "the media update rolls back with the insert"


def test_the_row_write_and_the_message_delete_commit_together(conn, store, media_id, monkeypatch):
    msg_id = send(conn, store, {"job": "face_process", "media_id": str(media_id)})
    store.read(120)

    def fail(*_args):
        raise RuntimeError("delete failed")

    monkeypatch.setattr(queue, "delete", fail)
    with pytest.raises(RuntimeError):
        JobContext(store, None, msg_id, "test").commit(
            lambda tx: tx.finish_face_process(
                media_id,
                10,
                10,
                f"{media_id}/upload.jpg",
                f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
                [],
                [],
            )
        )

    assert media_row(conn, media_id)[4] == 0
    monkeypatch.undo()
    store.retry_later(msg_id)
    assert store.read(120).msg_id == msg_id


def test_media_for_job_returns_a_soft_deleted_row_and_none_for_a_gone_one(conn, store, media_id):
    assert store.media_for_job(media_id).deleted is False
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))

    row = store.media_for_job(media_id)
    assert (
        row.event_id
        == conn.execute("select event_id from public.media where id = %s", (media_id,)).fetchone()[
            0
        ]
    )
    assert (row.id, row.upload_key, row.upload_thumb_key, row.variant_version) == (
        media_id,
        f"{media_id}/upload.jpg",
        f"{media_id}/upload_thumb.webp",
        0,
    )
    assert (row.public_key, row.public_thumb_key, row.published) == (None, None, False)
    assert row.deleted is True
    assert store.media_for_job(uuid4()) is None


def neighbour_of(conn, media_id):
    """A second photo in the same event, by the same uploader, with its own keys and hash."""
    other = uuid4()
    conn.execute(
        "insert into public.media (id, event_id, sub_event_id, uploader_user_id,"
        " uploader_role_at_upload, captured_at, content_hash, upload_key, upload_thumb_key,"
        " uploaded_at, size_bytes)"
        " select %s, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload,"
        " captured_at, %s, %s, %s, uploaded_at, size_bytes from public.media where id = %s",
        (
            other,
            uuid4().hex + uuid4().hex,
            f"{other}/upload.jpg",
            f"{other}/upload_thumb.webp",
            media_id,
        ),
    )
    return other


def row_counts(conn, media_id):
    return tuple(
        conn.execute(
            f"select count(*) from public.{table} where media_id = %s",  # noqa: S608
            (media_id,),
        ).fetchone()[0]
        for table in ("face", "dnp_subject", "manual_blur_region")
    )


def test_delete_media_rows_deletes_the_photos_rows_and_leaves_a_neighbours(conn, store, media_id):
    neighbour = neighbour_of(conn, media_id)
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]
    for m in (media_id, neighbour):
        with store.transaction() as tx:
            assert tx.finish_face_process(
                m,
                640,
                480,
                f"{m}/public_v1_{ATTEMPT}.jpg",
                f"{m}/public_thumb_v1_{ATTEMPT}.webp",
                [face(0, subject_id, 0.93), face(1)],
                [subject_row(m, subject_id, 1)],
            )
        add_region(conn, m, 0.5, 0.5, 0.25, 0.25)
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))

    with store.transaction() as tx:
        assert tx.delete_media_rows(media_id) == (2, 1, 1)

    assert row_counts(conn, media_id) == (0, 0, 0)
    assert row_counts(conn, neighbour) == (2, 1, 1)
    # The media row stays, with deleted_at and its hash (D-130).
    kept = conn.execute(
        "select deleted_at is not null, content_hash is not null from public.media where id = %s",
        (media_id,),
    ).fetchone()
    assert kept == (True, True)


def publish(conn, media_id, version=1):
    conn.execute(
        "update public.media set public_key = upload_key,"
        " public_thumb_key = id::text || '/public_thumb_v' || %s::text || '_' || %s || '.webp',"
        " variant_version = %s, processed_at = now() - interval '1 day' where id = %s",
        (version, ATTEMPT, version, media_id),
    )


def add_region(conn, media_id, x, y, width, height):
    # clock_timestamp(), not the column's default now(): the fixture holds one transaction, where
    # now() never moves, so two regions would tie on created_at and sort by their random ids.
    conn.execute(
        "insert into public.manual_blur_region"
        " (id, media_id, drawn_by_user_id, x, y, width, height, created_at)"
        " select gen_random_uuid(), id, uploader_user_id, %s, %s, %s, %s, clock_timestamp()"
        " from public.media where id = %s",
        (x, y, width, height, media_id),
    )


def test_blur_regions_reads_the_photos_rows_oldest_first(conn, store, media_id):
    publish(conn, media_id)
    add_region(conn, media_id, 0.1, 0.2, 0.3, 0.4)
    conn.execute("select pg_sleep(0.01)")
    add_region(conn, media_id, 0.5, 0.5, 0.25, 0.25)

    regions = store.blur_regions(media_id)

    assert [(r.x, r.y, r.width, r.height) for r in regions] == [
        (0.1, 0.2, 0.3, 0.4),
        (0.5, 0.5, 0.25, 0.25),
    ]
    assert store.blur_regions(uuid4()) == []


def processed_at(conn, media_id):
    return conn.execute(
        "select processed_at from public.media where id = %s", (media_id,)
    ).fetchone()[0]


def test_finish_blur_region_points_the_row_at_new_keys_and_keeps_processed_at(
    conn, store, media_id
):
    publish(conn, media_id, version=2)
    before = processed_at(conn, media_id)

    with store.transaction() as tx:
        assert tx.finish_blur_region(
            media_id,
            2,
            f"{media_id}/public_v3_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v3_{ATTEMPT}.webp",
            [],
        )

    row = media_row(conn, media_id)
    assert row[2:5] == (
        f"{media_id}/public_v3_{ATTEMPT}.jpg",
        f"{media_id}/public_thumb_v3_{ATTEMPT}.webp",
        3,
    )
    assert processed_at(conn, media_id) == before


def test_finish_blur_region_sets_processed_at_when_null(conn, store, media_id):
    publish(conn, media_id)
    conn.execute("update public.media set processed_at = null where id = %s", (media_id,))

    with store.transaction() as tx:
        assert tx.finish_blur_region(
            media_id,
            1,
            f"{media_id}/upload.jpg",
            f"{media_id}/public_thumb_v2_{ATTEMPT}.webp",
            [],
        )

    assert media_row(conn, media_id)[4:6] == (2, True)


def test_finish_blur_region_refuses_a_changed_version_and_version_0(conn, store, media_id):
    with store.transaction() as tx:
        assert not tx.finish_blur_region(media_id, 0, "x", "y", [])
    publish(conn, media_id, version=4)
    with store.transaction() as tx:
        assert not tx.finish_blur_region(media_id, 3, "x", "y", [])

    assert media_row(conn, media_id)[2:5] == (
        f"{media_id}/upload.jpg",
        f"{media_id}/public_thumb_v4_{ATTEMPT}.webp",
        4,
    )


def test_finish_blur_region_replaces_the_photos_subjects(conn, store, media_id):
    publish(conn, media_id, version=2)
    kept, dropped = (
        conn.execute("insert into public.subject (user_id) values (null) returning id").fetchone()[
            0
        ]
        for _ in range(2)
    )
    conn.execute(
        "insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)"
        " values (%s, %s, %s, %s), (%s, %s, %s, %s)",
        (
            media_id,
            kept,
            f"{media_id}/{kept}_v2_{ATTEMPT}.jpg",
            f"{media_id}/{kept}_thumb_v2_{ATTEMPT}.webp",
            media_id,
            dropped,
            f"{media_id}/{dropped}_v2_{ATTEMPT}.jpg",
            f"{media_id}/{dropped}_thumb_v2_{ATTEMPT}.webp",
        ),
    )

    with store.transaction() as tx:
        assert tx.finish_blur_region(
            media_id,
            2,
            f"{media_id}/public_v3_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v3_{ATTEMPT}.webp",
            [subject_row(media_id, kept, 3)],
        )

    assert dnp_rows(conn, media_id) == [
        (
            kept,
            f"{media_id}/{kept}_v3_{ATTEMPT}.jpg",
            f"{media_id}/{kept}_thumb_v3_{ATTEMPT}.webp",
        )
    ]


@pytest.fixture
def members(conn, media_id):
    """Three throwaway accounts in the photo's event, each with an accepted reference there: an
    active member with Do Not Publish on, a removed one with it on, and an active one with it off.
    A fourth reference, in another event, belongs to the first account. The accounts go with the
    rolled-back transaction."""
    users = [
        conn.execute(
            "insert into auth.users (id, raw_user_meta_data)"
            ' values (gen_random_uuid(), \'{"full_name": "Worker SQL test"}\') returning id'
        ).fetchone()[0]
        for _ in range(3)
    ]
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    other_event = conn.execute(
        "insert into public.event (name, type, create_request_id)"
        " values ('Worker SQL test', 'other', gen_random_uuid()) returning id"
    ).fetchone()[0]
    subjects = []
    setup = [("active", True), ("removed", True), ("active", False)]
    for i, (user, (status, dnp)) in enumerate(zip(users, setup, strict=True)):
        conn.execute(
            "insert into public.subject (user_id) values (%s) on conflict (user_id) do nothing",
            (user,),
        )
        subject_id = conn.execute(
            "select id from public.subject where user_id = %s", (user,)
        ).fetchone()[0]
        subjects.append(subject_id)
        for event in (event_id, other_event):
            conn.execute(
                "insert into public.membership (event_id, user_id, role, status, dnp_activated_at)"
                " values (%s, %s, 'guest', %s, %s)",
                (event, user, status, "now" if dnp else None),
            )
        events = (event_id, other_event) if i == 0 else (event_id,)
        for event in events:
            reference = uuid4()
            conn.execute(
                "insert into public.face_reference"
                " (id, subject_id, event_id, photo_key, status, embedding)"
                " values (%s, %s, %s, %s, 'accepted', %s::extensions.vector)",
                (
                    reference,
                    subject_id,
                    event,
                    f"users/{user}/events/{event}/reference_{reference}.jpg",
                    vector_literal(unit(i if event == event_id else 9)),
                ),
            )
    return event_id, subjects


def test_flagged_references_take_every_member_with_do_not_publish_on_whatever_status(
    store, members
):
    event_id, (on_active, on_removed, _off) = members

    flagged = store.flagged_references(event_id)

    assert sorted(r.subject_id for r in flagged) == sorted([on_active, on_removed])
    by_subject = {r.subject_id: r.embedding for r in flagged}
    assert np.allclose(by_subject[on_active], unit(0)), "this event's reference, not the other's"
    assert np.allclose(by_subject[on_removed], unit(1))


def test_active_references_take_active_members_only(store, members):
    event_id, (on_active, _on_removed, off) = members

    active = store.active_references(event_id)

    assert sorted(r.subject_id for r in active) == sorted([on_active, off])
    assert len(active) == 2, "the other event's reference stays out (D-141)"


def test_clustered_faces_reads_the_events_unknown_clusters(conn, store, media_id):
    cluster = uuid4()
    with store.transaction() as tx:
        tx.finish_face_process(
            media_id,
            1,
            1,
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            [face(0, cluster_id=cluster), face(1)],
            [],
        )
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]

    clustered = store.clustered_faces(event_id)

    assert [c.cluster_id for c in clustered] == [cluster]
    assert np.allclose(clustered[0].embedding, unit(0))
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))
    assert store.clustered_faces(event_id) == []


def test_archive_clears_processed_at_in_the_same_transaction(conn, store, media_id):
    publish(conn, media_id)
    msg_id = send(conn, store, {"job": "blur_region", "media_id": str(media_id)})
    store.read(120)

    assert store.archive(msg_id, media_id, gone_is_done=True) is Archive.UNPUBLISHED

    assert media_row(conn, media_id)[5] is False
    assert in_archive(conn, store, msg_id)
    store.unhide()
    assert store.read(120) is None


def test_a_failed_archive_leaves_processed_at_set(conn, store, media_id, monkeypatch):
    publish(conn, media_id)
    msg_id = send(conn, store, {"job": "blur_region", "media_id": str(media_id)})

    def fail(*_args):
        raise RuntimeError("archive failed")

    monkeypatch.setattr(queue, "archive", fail)
    with pytest.raises(RuntimeError):
        store.archive(msg_id, media_id, gone_is_done=True)

    assert media_row(conn, media_id)[5] is True


def test_archive_deletes_a_gone_rows_message_as_done(conn, store):
    msg_id = send(conn, store, {"job": "blur_region", "media_id": str(uuid4())})

    assert store.archive(msg_id, uuid4(), gone_is_done=True) is Archive.GONE

    assert not in_archive(conn, store, msg_id)
    assert store.read(120) is None


def test_archive_deletes_a_deleted_photos_message_as_done(conn, store, media_id):
    publish(conn, media_id)
    conn.execute(
        "update public.media set deleted_at = now() where id = %s",
        (media_id,),
    )
    msg_id = send(conn, store, {"job": "blur_region", "media_id": str(media_id)})

    assert store.archive(msg_id, media_id, gone_is_done=True) is Archive.DELETED

    assert not in_archive(conn, store, msg_id)
    assert store.read(120) is None


def test_archive_keeps_media_delete_on_a_live_row_and_leaves_processed_at(conn, store, media_id):
    publish(conn, media_id)
    msg_id = send(conn, store, {"job": "media_delete", "media_id": str(media_id)})

    result = store.archive(msg_id, media_id, gone_is_done=True, deletes_media=True)

    assert result is Archive.ARCHIVED
    assert in_archive(conn, store, msg_id)
    assert media_row(conn, media_id)[5] is True


def test_archive_keeps_media_delete_whose_row_is_gone(conn, store):
    gone = uuid4()
    msg_id = send(conn, store, {"job": "media_delete", "media_id": str(gone)})

    result = store.archive(msg_id, gone, gone_is_done=True, deletes_media=True)

    assert result is Archive.ARCHIVED
    assert in_archive(conn, store, msg_id)


def test_archive_keeps_an_unknown_jobs_message_whose_row_is_gone(conn, store):
    msg_id = send(conn, store, {"job": "face_process", "media_id": str(uuid4())})

    assert store.archive(msg_id, uuid4(), gone_is_done=False) is Archive.ARCHIVED
    assert in_archive(conn, store, msg_id)


@pytest.fixture
def reference_id(conn):
    """A pending face_reference in a throwaway event, for a subject with no account (D-63)."""
    event_id = conn.execute(
        "insert into public.event (name, type, create_request_id)"
        " values ('Worker SQL test', 'other', gen_random_uuid()) returning id"
    ).fetchone()[0]
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]
    reference = uuid4()
    conn.execute(
        "insert into public.face_reference (id, subject_id, event_id, photo_key)"
        " values (%s, %s, %s, %s)",
        (
            reference,
            subject_id,
            event_id,
            f"users/{uuid4()}/events/{event_id}/reference_{reference}.jpg",
        ),
    )
    return reference


def reference_row(conn, reference_id):
    return conn.execute(
        "select status, reject_reason, embedding is not null from public.face_reference"
        " where id = %s",
        (reference_id,),
    ).fetchone()


def test_reference_for_job_reads_the_row_and_none_for_a_gone_one(conn, store, reference_id):
    row = store.reference_for_job(reference_id)
    assert row is not None
    assert (row.id, row.status) == (reference_id, "pending")
    assert row.photo_key.endswith(f"/reference_{reference_id}.jpg")
    assert store.reference_for_job(uuid4()) is None


def test_decide_reference_stores_the_embedding_as_512_floats(conn, store, reference_id):
    embedding = np.zeros(512, np.float32)
    embedding[0], embedding[511] = 0.6, 0.8
    with store.transaction() as tx:
        assert tx.decide_reference(reference_id, "accepted", None, embedding)

    assert reference_row(conn, reference_id) == ("accepted", None, True)
    dims, first, last = conn.execute(
        "select extensions.vector_dims(embedding), (embedding::real[])[1],"
        " (embedding::real[])[512] from public.face_reference where id = %s",
        (reference_id,),
    ).fetchone()
    assert (dims, first, last) == (512, pytest.approx(0.6), pytest.approx(0.8))


def test_decide_reference_rejects_and_then_refuses_a_decided_row(conn, store, reference_id):
    with store.transaction() as tx:
        assert tx.decide_reference(reference_id, "rejected", "multiple_faces", None)
    with store.transaction() as tx:
        assert not tx.decide_reference(reference_id, "rejected", "no_face", None)

    assert reference_row(conn, reference_id) == ("rejected", "multiple_faces", False)


def test_archive_rejects_a_pending_reference_as_failed(conn, store, reference_id):
    msg_id = send(conn, store, {"job": "reference_process", "face_reference_id": str(reference_id)})

    assert (
        store.archive(msg_id, None, gone_is_done=True, reference_id=reference_id)
        is Archive.REJECTED
    )

    assert reference_row(conn, reference_id) == ("rejected", "failed", False)
    assert in_archive(conn, store, msg_id)


def test_archive_deletes_a_gone_references_message_as_done(conn, store):
    msg_id = send(conn, store, {"job": "reference_process", "face_reference_id": str(uuid4())})

    assert store.archive(msg_id, None, gone_is_done=True, reference_id=uuid4()) is Archive.GONE
    assert not in_archive(conn, store, msg_id)


# The four functions that send reprocess (S-25's migration, D-84, D-178). They send to `jobs`
# itself, so these tests count the messages there for their own throwaway event, inside the
# rolled-back transaction, and never read the queue with pgmq.read.


def new_user(conn):
    return conn.execute(
        "insert into auth.users (id, raw_user_meta_data)"
        ' values (gen_random_uuid(), \'{"full_name": "Worker SQL test"}\') returning id'
    ).fetchone()[0]


@pytest.fixture
def rejoin(conn):
    """An event with an active Admin and a guest invite, and a removed Guest who kept one
    reference there. Each test sets the reference's status and the event's approval mode."""
    admin, person = new_user(conn), new_user(conn)
    event_id = conn.execute(
        "insert into public.event (name, type, create_request_id)"
        " values ('Worker SQL test', 'other', gen_random_uuid()) returning id"
    ).fetchone()[0]
    conn.execute(
        "insert into public.membership (event_id, user_id, role, status)"
        " values (%s, %s, 'admin', 'active'), (%s, %s, 'guest', 'removed')",
        (event_id, admin, event_id, person),
    )
    token = secrets.token_urlsafe(32)
    conn.execute(
        "insert into public.invite (event_id, role, token, shortcode) values (%s, 'guest', %s, %s)",
        (
            event_id,
            token,
            "".join(secrets.choice("ABCDEFGHJKMNPQRSTUVWXYZ23456789") for _ in "123456"),
        ),
    )
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (%s) returning id", (person,)
    ).fetchone()[0]
    reference = uuid4()
    conn.execute(
        "insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)"
        " values (%s, %s, %s, %s, 'accepted', %s::extensions.vector)",
        (
            reference,
            subject_id,
            event_id,
            f"users/{person}/events/{event_id}/reference_{reference}.jpg",
            vector_literal(unit(0)),
        ),
    )
    return {
        "admin": admin,
        "person": person,
        "event_id": event_id,
        "token": token,
        "subject_id": subject_id,
        "reference": reference,
    }


def set_reference(conn, reference, status):
    """Turns the accepted reference pending or rejected, which its checks tie to the embedding."""
    conn.execute(
        "update public.face_reference set status = %s, embedding = null,"
        " reject_reason = case when %s = 'rejected' then 'no_face' end where id = %s",
        (status, status, reference),
    )


def set_mode(conn, event_id, mode):
    conn.execute("update public.event set approval_mode = %s where id = %s", (mode, event_id))


def reprocess_sent(conn, event_id):
    return [
        row[0]
        for row in conn.execute(
            "select message from pgmq.q_jobs"
            " where message->>'job' = 'reprocess' and message->>'event_id' = %s order by msg_id",
            (str(event_id),),
        ).fetchall()
    ]


def join(conn, w):
    return conn.execute(
        "select outcome, status from public.join_event(%s, %s, null, 150)",
        (w["person"], w["token"]),
    ).fetchone()


def target(conn, w):
    """The person's pending row as Pending Approvals' accessVersion token holds it."""
    member_id, version = conn.execute(
        "select id, access_version from public.membership where event_id = %s and user_id = %s",
        (w["event_id"], w["person"]),
    ).fetchone()
    return (
        member_id,
        version,
        Jsonb([{"user_id": str(w["person"]), "id": str(member_id), "version": version}]),
    )


def expected(w):
    return {"job": "reprocess", "subject_id": str(w["subject_id"]), "event_id": str(w["event_id"])}


def test_an_active_rejoin_sends_reprocess_for_an_accepted_reference(conn, rejoin):
    assert join(conn, rejoin) == ("rejoined", "active")
    assert reprocess_sent(conn, rejoin["event_id"]) == [expected(rejoin)]


@pytest.mark.parametrize("status", ["pending", "rejected"])
def test_a_rejoin_with_no_accepted_reference_sends_nothing(conn, rejoin, status):
    set_reference(conn, rejoin["reference"], status)
    assert join(conn, rejoin) == ("rejoined", "active")
    assert reprocess_sent(conn, rejoin["event_id"]) == []


def test_a_pending_rejoin_sends_nothing_until_the_approval(conn, rejoin):
    set_mode(conn, rejoin["event_id"], "manual")
    assert join(conn, rejoin) == ("rejoined", "pending")
    assert reprocess_sent(conn, rejoin["event_id"]) == [], (
        "pending until approved (arch:membership)"
    )

    _, _, targets = target(conn, rejoin)
    answer = conn.execute(
        "select public.approve_requests(%s, %s, %s, 150)",
        (rejoin["event_id"], rejoin["admin"], targets),
    ).fetchone()[0]
    assert answer["outcome"] == "updated"
    assert reprocess_sent(conn, rejoin["event_id"]) == [expected(rejoin)]


def test_an_approval_with_no_accepted_reference_sends_nothing(conn, rejoin):
    set_mode(conn, rejoin["event_id"], "manual")
    set_reference(conn, rejoin["reference"], "pending")
    join(conn, rejoin)
    _, _, targets = target(conn, rejoin)
    conn.execute(
        "select public.approve_requests(%s, %s, %s, 150)",
        (rejoin["event_id"], rejoin["admin"], targets),
    )
    assert reprocess_sent(conn, rejoin["event_id"]) == []


def test_a_reject_and_a_block_send_nothing(conn, rejoin):
    set_mode(conn, rejoin["event_id"], "manual")
    join(conn, rejoin)
    _, _, targets = target(conn, rejoin)
    answer = conn.execute(
        "select public.reject_requests(%s, %s, %s)", (rejoin["event_id"], rejoin["admin"], targets)
    ).fetchone()[0]
    assert answer["outcome"] == "updated"

    join(conn, rejoin)
    member_id, version, _ = target(conn, rejoin)
    answer = conn.execute(
        "select public.block_request(%s, %s, %s, %s, %s)",
        (rejoin["event_id"], rejoin["admin"], rejoin["person"], member_id, version),
    ).fetchone()[0]
    assert answer["outcome"] == "updated"
    assert reprocess_sent(conn, rejoin["event_id"]) == []


def test_a_switch_to_auto_sends_reprocess_for_each_admitted_subject_with_one(conn, rejoin):
    set_mode(conn, rejoin["event_id"], "manual")
    join(conn, rejoin)
    # A second pending Guest with no subject at all, who is admitted and sends nothing.
    other = new_user(conn)
    conn.execute(
        "insert into public.membership (event_id, user_id, role, status)"
        " values (%s, %s, 'guest', 'pending')",
        (rejoin["event_id"], other),
    )

    outcome, admitted = conn.execute(
        "select outcome, admitted from public.update_event_settings(%s, null, null, 'auto', 150)",
        (rejoin["event_id"],),
    ).fetchone()

    assert (outcome, admitted) == ("updated", 2)
    assert reprocess_sent(conn, rejoin["event_id"]) == [expected(rejoin)]


def test_a_settings_change_that_admits_nobody_sends_nothing(conn, rejoin):
    join(conn, rejoin)  # active already, in an auto event
    sent = len(reprocess_sent(conn, rejoin["event_id"]))
    outcome, admitted = conn.execute(
        "select outcome, admitted"
        " from public.update_event_settings(%s, 'Renamed', null, 'auto', 150)",
        (rejoin["event_id"],),
    ).fetchone()
    assert (outcome, admitted) == ("updated", 0)
    assert len(reprocess_sent(conn, rejoin["event_id"])) == sent


def test_deleting_the_last_accepted_reference_sends_reprocess(conn, rejoin):
    join(conn, rejoin)
    before = len(reprocess_sent(conn, rejoin["event_id"]))

    outcome, _key = conn.execute(
        "select outcome, photo_key from public.delete_face_reference(%s, %s, %s)",
        (rejoin["reference"], rejoin["event_id"], rejoin["person"]),
    ).fetchone()

    assert outcome == "removed"
    sent = reprocess_sent(conn, rejoin["event_id"])
    assert len(sent) == before + 1, "the faces it matched lose their match (D-178)"
    assert sent[-1] == expected(rejoin)


def test_deleting_a_pending_reference_sends_nothing(conn, rejoin):
    set_reference(conn, rejoin["reference"], "pending")
    join(conn, rejoin)

    outcome, _key = conn.execute(
        "select outcome, photo_key from public.delete_face_reference(%s, %s, %s)",
        (rejoin["reference"], rejoin["event_id"], rejoin["person"]),
    ).fetchone()

    assert outcome == "removed"
    assert reprocess_sent(conn, rejoin["event_id"]) == []


def test_deleting_one_of_two_accepted_references_sends_reprocess(conn, rejoin):
    # The faces only the deleted one matched lose their match, though another is left (D-178).
    join(conn, rejoin)
    other = uuid4()
    conn.execute(
        "insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)"
        " values (%s, %s, %s, %s, 'accepted', %s::extensions.vector)",
        (
            other,
            rejoin["subject_id"],
            rejoin["event_id"],
            f"users/{rejoin['person']}/events/{rejoin['event_id']}/reference_{other}.jpg",
            vector_literal(unit(1)),
        ),
    )
    before = len(reprocess_sent(conn, rejoin["event_id"]))

    outcome, _key = conn.execute(
        "select outcome, photo_key from public.delete_face_reference(%s, %s, %s)",
        (other, rejoin["event_id"], rejoin["person"]),
    ).fetchone()

    assert outcome == "removed"
    sent = reprocess_sent(conn, rejoin["event_id"])
    assert len(sent) == before + 1
    assert sent[-1] == expected(rejoin)


def test_deleting_a_rejected_reference_sends_nothing(conn, rejoin):
    # A rejected reference has no embedding, so it matched nothing.
    set_reference(conn, rejoin["reference"], "rejected")
    join(conn, rejoin)

    outcome, _key = conn.execute(
        "select outcome, photo_key from public.delete_face_reference(%s, %s, %s)",
        (rejoin["reference"], rejoin["event_id"], rejoin["person"]),
    ).fetchone()

    assert outcome == "removed"
    assert reprocess_sent(conn, rejoin["event_id"]) == []


@pytest.mark.parametrize("role", ["anon", "authenticated"])
def test_a_client_role_cannot_send_reprocess(conn, rejoin, role):
    # Only service_role may execute it, so no phone can queue a job for any event.
    with conn.transaction(force_rollback=True):
        conn.execute(sql.SQL("set local role {}").format(sql.Identifier(role)))
        with pytest.raises(psycopg.errors.InsufficientPrivilege):
            conn.execute(
                "select public.enqueue_reprocess(%s, %s)",
                (rejoin["subject_id"], rejoin["event_id"]),
            )
    assert reprocess_sent(conn, rejoin["event_id"]) == []


def test_face_dnp_subject_id_is_set_null_with_its_subject(conn, media_id):
    subject_id = conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]
    face_id = conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height, dnp_subject_id)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.2, 0.2, %s) returning id",
        (media_id, vector_literal(unit(0)), subject_id),
    ).fetchone()[0]

    conn.execute("delete from public.subject where id = %s", (subject_id,))

    assert conn.execute(
        "select dnp_subject_id from public.face where id = %s", (face_id,)
    ).fetchone() == (None,)


# --- S-25: dnp_subject_id, reprocess's reads and writes, and its send (D-178) ----------------


def new_subject(conn):
    return conn.execute(
        "insert into public.subject (user_id) values (null) returning id"
    ).fetchone()[0]


# Ordered by x, which each test sets apart per face. Faces written in one transaction share
# created_at, so ordering by it falls to their random ids.
def face_columns(conn, media_id):
    return conn.execute(
        "select matched_subject_id, similarity, cluster_id, dnp_subject_id, dnp_shared"
        " from public.face where media_id = %s order by x, id",
        (media_id,),
    ).fetchall()


def test_finish_face_process_stores_each_faces_dnp_subject(conn, store, media_id):
    subject = new_subject(conn)
    blurred = NewFace(**{**face(0).__dict__, "dnp_subject_id": subject, "dnp_shared": True})

    with store.transaction() as tx:
        assert tx.finish_face_process(
            media_id,
            640,
            512,
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            [blurred, face(1)],
            [subject_row(media_id, subject, 1)],
        )

    assert [(r[3], r[4]) for r in face_columns(conn, media_id)] == [(subject, True), (None, False)]
    by_x = sorted(store.faces(media_id), key=lambda f: f.x)
    assert [(f.dnp_subject_id, f.dnp_shared) for f in by_x] == [(subject, True), (None, False)]


def test_finish_blur_region_sets_each_faces_dnp_subject(conn, store, media_id):
    publish(conn, media_id, version=1)
    old, new = new_subject(conn), new_subject(conn)
    conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height, dnp_subject_id)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1, %s)",
        (media_id, vector_literal(unit(0)), old),
    )
    (stored,) = store.faces(media_id)

    with store.transaction() as tx:
        assert tx.finish_blur_region(
            media_id,
            1,
            f"{media_id}/public_v2_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v2_{ATTEMPT}.webp",
            [subject_row(media_id, new, 2)],
            [(stored.id, new, True)],
        )

    assert [(r[3], r[4]) for r in face_columns(conn, media_id)] == [(new, True)]


def test_finish_reprocess_points_at_new_files_rewrites_faces_and_keeps_processed_at(
    conn, store, media_id
):
    publish(conn, media_id, version=1)
    before = processed_at(conn, media_id)
    subject = new_subject(conn)
    cluster = uuid4()
    conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height, cluster_id)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1, %s)",
        (media_id, vector_literal(unit(0)), cluster),
    )
    (stored,) = store.faces(media_id)
    assert stored.cluster_id == cluster

    with store.transaction() as tx:
        assert tx.finish_reprocess(
            media_id,
            1,
            Files(
                f"{media_id}/public_v2_{ATTEMPT}.jpg",
                f"{media_id}/public_thumb_v2_{ATTEMPT}.webp",
                [subject_row(media_id, subject, 2)],
                None,
            ),
            # Matched and leaving its cluster in one statement, as face_cluster_check needs.
            [FaceUpdate(stored.id, subject, 0.97, None, subject, True)],
        )

    row = media_row(conn, media_id)
    assert row[2:5] == (
        f"{media_id}/public_v2_{ATTEMPT}.jpg",
        f"{media_id}/public_thumb_v2_{ATTEMPT}.webp",
        2,
    )
    assert processed_at(conn, media_id) == before
    ((matched, similarity, cluster_id, dnp, shared),) = face_columns(conn, media_id)
    assert (matched, cluster_id, dnp, shared) == (subject, None, subject, True)
    assert similarity == pytest.approx(0.97)
    assert dnp_rows(conn, media_id) == [
        (
            subject,
            f"{media_id}/{subject}_v2_{ATTEMPT}.jpg",
            f"{media_id}/{subject}_thumb_v2_{ATTEMPT}.webp",
        )
    ]


def test_finish_reprocess_with_no_files_rewrites_the_match_and_leaves_the_version(
    conn, store, media_id
):
    publish(conn, media_id, version=3)
    subject = new_subject(conn)
    conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1)",
        (media_id, vector_literal(unit(0))),
    )
    (stored,) = store.faces(media_id)

    with store.transaction() as tx:
        assert tx.finish_reprocess(
            media_id, 3, None, [FaceUpdate(stored.id, subject, 1.0, None, None)]
        )

    assert media_row(conn, media_id)[4] == 3
    assert face_columns(conn, media_id)[0][0] == subject


def test_finish_reprocess_refuses_a_changed_version_a_deleted_photo_and_version_0(
    conn, store, media_id
):
    with store.transaction() as tx:
        assert not tx.finish_reprocess(media_id, 0, None, [])
    publish(conn, media_id, version=2)
    with store.transaction() as tx:
        assert not tx.finish_reprocess(media_id, 1, None, [])
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))
    with store.transaction() as tx:
        assert not tx.finish_reprocess(media_id, 2, None, [])
    assert media_row(conn, media_id)[4] == 2


def test_event_photos_reads_the_events_written_live_photos_with_faces_only(conn, store, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    publish(conn, media_id, version=1)
    for i in range(2):
        conn.execute(
            "insert into public.face (media_id, embedding, x, y, width, height, created_at)"
            " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1, clock_timestamp())",
            (media_id, vector_literal(unit(i))),
        )
    # A written photo in the same event with no face cannot change, so it is left out.
    publish(conn, neighbour_of(conn, media_id), version=1)
    other_event = conn.execute(
        "insert into public.event (name, type, create_request_id)"
        " values ('Worker SQL test', 'other', gen_random_uuid()) returning id"
    ).fetchone()[0]

    (photo,) = store.event_photos(event_id)
    assert photo.row.id == media_id and photo.row.variant_version == 1
    assert [f.embedding[0] for f in photo.faces] == pytest.approx([0.6, 0.0])
    assert store.event_photos(other_event) == []

    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))
    assert store.event_photos(event_id) == []


def test_enqueue_reprocess_sends_the_message_the_job_reads(conn, store, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    subject = new_subject(conn)

    with store.transaction() as tx:
        tx.enqueue_reprocess(subject, event_id)

    (body,) = reprocess_sent(conn, event_id)
    assert body == {"job": "reprocess", "subject_id": str(subject), "event_id": str(event_id)}
    from app.jobs import reprocess

    assert reprocess.Message.model_validate(body).event_id == event_id


def test_reference_for_job_reads_the_subject(conn, store, reference_id):
    row = store.reference_for_job(reference_id)
    expected = conn.execute(
        "select subject_id from public.face_reference where id = %s", (reference_id,)
    ).fetchone()[0]
    assert row is not None and row.subject_id == expected


def test_archive_unpublishes_the_photos_it_is_given(conn, store, media_id):
    publish(conn, media_id, version=1)
    msg_id = send(conn, store, {"job": "reprocess"})
    store.read(30)

    assert store.archive(msg_id, None, gone_is_done=True, unpublish=[media_id, uuid4()]) is (
        Archive.UNPUBLISHED
    )
    assert media_row(conn, media_id)[5] is False
    assert in_archive(conn, store, msg_id)


def test_a_second_worker_cannot_take_the_lock(database_url):
    key = secrets.randbits(63)
    first = Store(database_url, lock_key=key)
    second = Store(database_url, lock_key=key)
    try:
        first.connect()
        second.connect()
        assert first.try_lock()
        assert not second.try_lock()

        first.close()  # the lock goes with the session, as when a worker dies
        # Postgres ends the session a moment after close() returns. Wait as long as the loop does.
        deadline = time.monotonic() + LOCK_WAIT_S
        while not second.try_lock():
            assert time.monotonic() < deadline, "the lock outlived its session"
            time.sleep(0.1)
    finally:
        first.close()
        second.close()


def test_looking_ahead_never_counts_as_a_try(conn, store, media_id):
    first, second = (
        conn.execute(
            "select pgmq.send(%s, %s)", (store.queue, Jsonb({"job": "x", "n": n}))
        ).fetchone()[0]
        for n in (1, 2)
    )
    assert store.next_messages(first, 2) == [{"job": "x", "n": 2}]
    message = store.read(30)
    assert (message.msg_id, message.read_ct) == (first, 1)
    assert store.read(30).read_ct == 1, "the peek at the second message was not a read"
    assert store.next_messages(second, 2) == []


def test_upload_keys_leave_out_photos_a_job_has_handled(conn, store, media_id):
    assert store.upload_keys([uuid4(), media_id]) == [f"{media_id}/upload.jpg"]
    conn.execute("update public.media set variant_version = 1 where id = %s", (media_id,))
    assert store.upload_keys([media_id]) == []


def test_without_live_keeps_deleted_and_gone_photos_in_order(conn, store, media_id):
    gone = uuid4()
    assert store.without_live([gone, media_id]) == [gone]
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))
    assert store.without_live([media_id, gone]) == [media_id, gone]


# --- S-40: attempt tokens, worker-only thumbnails, content_hash and dnp_shared (D-212) -------


@pytest.mark.parametrize(
    ("variant_key", "thumb_key"),
    [
        # Missing attempt token.
        ("{m}/{s}_v1.jpg", "{m}/{s}_thumb_v1.webp"),
        # Uppercase hex in attempt token.
        ("{m}/{s}_v1_A1B2C3D4E5F6.jpg", "{m}/{s}_thumb_v1_A1B2C3D4E5F6.webp"),
        # Short attempt token (11 hex chars).
        ("{m}/{s}_v1_a1b2c3d4e5f.jpg", "{m}/{s}_thumb_v1_a1b2c3d4e5f.webp"),
        # Mismatched version across pair.
        ("{m}/{s}_v1_a1b2c3d4e5f6.jpg", "{m}/{s}_thumb_v2_a1b2c3d4e5f6.webp"),
        # Mismatched attempt token across pair.
        ("{m}/{s}_v1_a1b2c3d4e5f6.jpg", "{m}/{s}_thumb_v1_0123456789ab.webp"),
    ],
)
def test_dnp_subject_refuses_keys_without_matching_version_and_attempt_token(
    conn, media_id, variant_key, thumb_key
):
    subject_id = new_subject(conn)
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "insert into public.dnp_subject"
            " (media_id, subject_id, variant_key, variant_thumb_key)"
            " values (%s, %s, %s, %s)",
            (
                media_id,
                subject_id,
                variant_key.format(m=media_id, s=subject_id),
                thumb_key.format(m=media_id, s=subject_id),
            ),
        )


def test_media_refuses_publishing_upload_thumb_key(conn, store, media_id):
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "update public.media set public_key = upload_key, public_thumb_key = upload_thumb_key,"
            " variant_version = 1, processed_at = now() where id = %s",
            (media_id,),
        )
    assert media_row(conn, media_id)[4] == 0


CLEAR_CLIENT_THUMBNAILS = (
    Path(__file__).parents[2] / "supabase/migrations/20261226083000_s40_clear_client_thumbnails.sql"
)


def old_photo(conn, media_id, *, published=True, deleted=False):
    """The row as a worker from before S-40 left it: the phone's own thumbnail is the public one.
    Drops S-40's check and turns S-41's trigger off for this one write, because both came later,
    then puts the check back NOT VALID, as the server had it before the backfill."""
    conn.execute("alter table public.media drop constraint media_public_thumb_not_upload_check")
    conn.execute("alter table public.media disable trigger check_media_worker_keys")
    conn.execute(
        "update public.media set public_key = upload_key, public_thumb_key = upload_thumb_key,"
        " variant_version = 1, processed_at = case when %s then now() end,"
        " deleted_at = case when %s then now() end where id = %s",
        (published, deleted, media_id),
    )
    conn.execute("alter table public.media enable trigger check_media_worker_keys")
    conn.execute(
        "alter table public.media add constraint media_public_thumb_not_upload_check check"
        " (public_thumb_key is null or public_thumb_key <> upload_thumb_key) not valid"
    )


def clear_client_thumbnails(conn):
    """Runs S-40's backfill as it ran then, before S-41's trigger."""
    conn.execute("alter table public.media disable trigger check_media_worker_keys")
    conn.execute(CLEAR_CLIENT_THUMBNAILS.read_text())
    conn.execute("alter table public.media enable trigger check_media_worker_keys")


def blur_jobs(conn, media_id):
    return conn.execute(
        "select count(*) from pgmq.q_jobs where message->>'job' = 'blur_region'"
        " and message->>'media_id' = %s",
        (str(media_id),),
    ).fetchone()[0]


@pytest.mark.parametrize("column", ["processed_at = null", "deleted_at = now()"])
def test_an_old_photo_can_be_unpublished_and_deleted_after_the_backfill(conn, media_id, column):
    old_photo(conn, media_id)
    change = f"update public.media set {column} where id = %s"
    # Postgres checks a NOT VALID constraint on every update, so both changes were refused.
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(change, (media_id,))

    clear_client_thumbnails(conn)

    assert conn.execute(change, (media_id,)).rowcount == 1


def test_the_backfill_clears_the_client_thumbnail_and_queues_one_job(conn, media_id):
    old_photo(conn, media_id)
    clear_client_thumbnails(conn)
    clear_client_thumbnails(conn)
    _, _, public, thumb, version, published, upload, _ = media_row(conn, media_id)
    assert (public, thumb, version, published) == (upload, None, 1, True)
    assert blur_jobs(conn, media_id) == 1
    assert conn.execute(
        "select convalidated from pg_constraint"
        " where conname = 'media_public_thumb_not_upload_check'"
    ).fetchone()[0]


@pytest.mark.parametrize("state", [{"published": False}, {"deleted": True}])
def test_the_backfill_never_queues_a_photo_outside_the_album(conn, media_id, state):
    # blur_region sets processed_at when it is null, so a job here would publish the photo again.
    old_photo(conn, media_id, **state)
    clear_client_thumbnails(conn)
    assert media_row(conn, media_id)[3] is None
    assert blur_jobs(conn, media_id) == 0


def test_the_backfill_leaves_a_worker_thumbnail_alone(conn, store, media_id):
    publish(conn, media_id, version=1)
    before = media_row(conn, media_id)
    clear_client_thumbnails(conn)
    assert media_row(conn, media_id) == before
    assert blur_jobs(conn, media_id) == 0


def test_media_for_job_and_event_photos_read_content_hash(conn, store, media_id):
    expected_hash = conn.execute(
        "select content_hash from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    row = store.media_for_job(media_id)
    assert row is not None and row.content_hash == expected_hash
    publish(conn, media_id, version=1)
    conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height, dnp_shared)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1, true)",
        (media_id, vector_literal(unit(0))),
    )
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    (photo,) = store.event_photos(event_id)
    assert photo.row.content_hash == expected_hash
    assert photo.faces[0].dnp_shared is True


def test_dnp_shared_faces_are_hidden_from_album_people_and_photo_faces(conn, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    publish(conn, media_id, version=1)
    a, b, clear_user, viewer = (new_user(conn) for _ in range(4))
    for user, name, dnp in [
        (a, "Shared A", True),
        (b, "Shared B", True),
        (clear_user, "Clear C", False),
        (viewer, "Viewer V", False),
    ]:
        conn.execute(
            "insert into public.profile (user_id, full_name) values (%s, %s)"
            " on conflict (user_id) do update set full_name = excluded.full_name",
            (user, name),
        )
        conn.execute(
            "insert into public.membership (event_id, user_id, role, status, dnp_activated_at)"
            " values (%s, %s, 'guest', 'active', %s)",
            (event_id, user, "now" if dnp else None),
        )
        conn.execute(
            "insert into public.subject (user_id) values (%s) on conflict (user_id) do nothing",
            (user,),
        )
    sub_a = conn.execute("select id from public.subject where user_id = %s", (a,)).fetchone()[0]
    sub_c = conn.execute(
        "select id from public.subject where user_id = %s", (clear_user,)
    ).fetchone()[0]
    conn.execute(
        "insert into public.face"
        " (media_id, embedding, x, y, width, height, matched_subject_id, similarity,"
        " dnp_subject_id, dnp_shared)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1, %s, 0.99, %s, true),"
        " (%s, %s::extensions.vector, 0.5, 0.1, 0.1, 0.1, %s, 0.99, null, false)",
        (media_id, vector_literal(unit(0)), sub_a, sub_a, media_id, vector_literal(unit(1)), sub_c),
    )

    for who in (a, b, viewer):
        album = conn.execute(
            "select public.list_album(%s, null, null, null, null, null, null, 50, %s, %s, null)",
            (event_id, who, a),
        ).fetchone()[0]
        assert album["media"] == [] and album["section_counts"] == []

        people = conn.execute("select public.list_people(%s, %s)", (event_id, who)).fetchone()[0][
            "people"
        ]
        assert [p["user_id"] for p in people] == [str(clear_user)]

        photo_faces = conn.execute(
            "select public.list_photo_faces(%s, %s, %s)", (event_id, media_id, who)
        ).fetchone()[0]["faces"]
        assert photo_faces == [
            {"kind": "person", "user_id": str(clear_user), "full_name": "Clear C"}
        ]


def test_s41_media_and_dnp_subject_key_display_and_publish_checks(conn, media_id):
    other = uuid4()
    bad_updates = [
        (
            "update public.media set public_key = %s where id = %s",
            (f"{media_id}/public_v1.jpg", media_id),
        ),
        (
            "update public.media set public_key = %s where id = %s",
            (f"{other}/public_v1_{ATTEMPT}.jpg", media_id),
        ),
        (
            "update public.media set public_thumb_key = %s where id = %s",
            (f"{media_id}/public_thumb_v1.webp", media_id),
        ),
        (
            "update public.media set public_display_key = %s where id = %s",
            (f"{media_id}/public_display_v1.jpg", media_id),
        ),
        (
            "update public.media set processed_at = now() where id = %s",
            (media_id,),
        ),
        (
            "update public.media set public_key = upload_key,"
            " public_thumb_key = %s, variant_version = 0, processed_at = now() where id = %s",
            (f"{media_id}/public_thumb_v1_{ATTEMPT}.webp", media_id),
        ),
    ]
    for query, params in bad_updates:
        with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
            conn.execute(query, params)

    # Valid display key passes alongside valid public/thumb keys and version >= 1.
    conn.execute(
        "update public.media set public_key = %s, public_thumb_key = %s,"
        " public_display_key = %s, variant_version = 1, processed_at = now() where id = %s",
        (
            f"{media_id}/public_v1_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v1_{ATTEMPT}.webp",
            f"{media_id}/public_display_v1_{ATTEMPT}.jpg",
            media_id,
        ),
    )

    subject_id = new_subject(conn)
    # Mismatched attempt token on variant_display_key is refused; matching passes.
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "insert into public.dnp_subject"
            " (media_id, subject_id, variant_key, variant_thumb_key, variant_display_key)"
            " values (%s, %s, %s, %s, %s)",
            (
                media_id,
                subject_id,
                f"{media_id}/{subject_id}_v1_{ATTEMPT}.jpg",
                f"{media_id}/{subject_id}_thumb_v1_{ATTEMPT}.webp",
                f"{media_id}/{subject_id}_display_v1_ffffffffffff.jpg",
            ),
        )
    conn.execute(
        "insert into public.dnp_subject"
        " (media_id, subject_id, variant_key, variant_thumb_key, variant_display_key)"
        " values (%s, %s, %s, %s, %s)",
        (
            media_id,
            subject_id,
            f"{media_id}/{subject_id}_v1_{ATTEMPT}.jpg",
            f"{media_id}/{subject_id}_thumb_v1_{ATTEMPT}.webp",
            f"{media_id}/{subject_id}_display_v1_{ATTEMPT}.jpg",
        ),
    )


@pytest.mark.parametrize("column", ["deleted_at = now()", "processed_at = null"])
@pytest.mark.parametrize("thumb", ["public_thumb_v1.webp", None])
def test_s41_a_photo_with_keys_from_before_s40_can_still_leave_the_album(
    conn, media_id, column, thumb
):
    """Its keys carry no attempt token, and S-40's backfill left some with no thumbnail at all."""
    conn.execute("alter table public.media disable trigger check_media_worker_keys")
    conn.execute(
        "update public.media set public_key = %s, public_thumb_key = %s, variant_version = 1,"
        " processed_at = now() where id = %s",
        (f"{media_id}/public_v1.jpg", thumb and f"{media_id}/{thumb}", media_id),
    )
    conn.execute("alter table public.media enable trigger check_media_worker_keys")
    assert (
        conn.execute(f"update public.media set {column} where id = %s", (media_id,)).rowcount == 1
    )
    # It does not come back into the album with no thumbnail.
    if thumb is None and "processed_at" in column:
        with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
            conn.execute("update public.media set processed_at = now() where id = %s", (media_id,))


def test_s41_a_cover_never_processed_is_queued_once_at_startup(conn, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]

    def queued():
        return conn.execute(
            "select count(*) from pgmq.q_jobs where message->>'job' = 'cover_process'"
            " and message->>'event_id' = %s and (message->>'cover_version')::int = 1",
            (str(event_id),),
        ).fetchone()[0]

    # No cover, so nothing to do.
    conn.execute("select public.enqueue_unprocessed_covers()")
    assert queued() == 0

    # A cover from before S-41, as the migration's backfill leaves it.
    cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
    conn.execute(
        "update public.event set cover_key = %s, cover_version = 1 where id = %s",
        (cover_key, event_id),
    )
    conn.execute("select public.enqueue_unprocessed_covers()")
    conn.execute("select public.enqueue_unprocessed_covers()")
    assert queued() == 1

    conn.execute("delete from pgmq.q_jobs where message->>'event_id' = %s", (str(event_id),))
    conn.execute(
        "update public.event set cover_public_key = cover_key, cover_processed_at = now()"
        " where id = %s",
        (event_id,),
    )
    conn.execute("select public.enqueue_unprocessed_covers()")
    assert queued() == 0
    conn.execute(
        "update public.event set cover_processed_at = null, deleted_at = now() where id = %s",
        (event_id,),
    )
    conn.execute("select public.enqueue_unprocessed_covers()")
    assert queued() == 0


def test_s41_manual_blur_region_min_size_check(conn, media_id):
    publish(conn, media_id)
    for w, h in ((0.009, 0.05), (0.05, 0.009)):
        with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
            add_region(conn, media_id, 0.1, 0.1, w, h)
    add_region(conn, media_id, 0.1, 0.1, 0.01, 0.01)


def test_s41_cover_blur_columns_and_set_event_cover(conn, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
    first = conn.execute(
        "select outcome, cover_version, cover_processed_at, message_id"
        " from public.set_event_cover(%s, %s)",
        (event_id, cover_key),
    ).fetchone()
    assert first[0] == "updated" and first[1] == 1 and first[2] is None and first[3] is not None

    # Repeat with same key is idempotent and enqueues nothing.
    repeat = conn.execute(
        "select outcome, cover_version, cover_processed_at, message_id"
        " from public.set_event_cover(%s, %s)",
        (event_id, cover_key),
    ).fetchone()
    assert repeat == ("unchanged", 1, None, None)

    # Publishing cover_processed_at without cover_public_key is refused; malformed key is refused.
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "update public.event set cover_processed_at = now() where id = %s", (event_id,)
        )
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.CheckViolation):
        conn.execute(
            "update public.event set cover_public_key = %s where id = %s",
            (f"events/{event_id}/cover_public_v1.jpg", event_id),
        )

    # Worker finishes cover_process and sets cover_public_key + cover_processed_at.
    conn.execute(
        "update public.event set cover_public_key = %s, cover_processed_at = now() where id = %s",
        (f"events/{event_id}/cover_public_v1_{ATTEMPT}.jpg", event_id),
    )

    # Foreign event key raises invalid_parameter_value; deleted event answers not_found.
    with conn.transaction(force_rollback=True), pytest.raises(psycopg.errors.InvalidParameterValue):
        conn.execute(
            "select * from public.set_event_cover(%s, %s)",
            (event_id, f"events/{uuid4()}/cover_{uuid4()}.jpg"),
        )
    conn.execute("update public.event set deleted_at = now() where id = %s", (event_id,))
    deleted_res = conn.execute(
        "select outcome from public.set_event_cover(%s, %s)",
        (event_id, f"events/{event_id}/cover_{uuid4()}.jpg"),
    ).fetchone()
    assert deleted_res == ("not_found",)


def test_s41_enqueue_unpublished_reprocesses_and_retention_helpers(conn, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    # Unprocessed version-0 upload does not trigger the sweep.
    before = conn.execute(
        "select count(*) from pgmq.q_jobs where message->>'job' = 'reprocess'"
        " and message->>'event_id' = %s",
        (str(event_id),),
    ).fetchone()[0]
    assert before == 0
    conn.execute("select public.enqueue_unpublished_reprocesses()")
    after_v0 = conn.execute(
        "select count(*) from pgmq.q_jobs where message->>'job' = 'reprocess'"
        " and message->>'event_id' = %s",
        (str(event_id),),
    ).fetchone()[0]
    assert after_v0 == 0

    # Versioned photo whose processed_at was cleared triggers exactly one sweep job, idempotently.
    publish(conn, media_id, version=1)
    conn.execute("update public.media set processed_at = null where id = %s", (media_id,))
    conn.execute("select public.enqueue_unpublished_reprocesses()")
    conn.execute("select public.enqueue_unpublished_reprocesses()")
    queued = conn.execute(
        "select count(*) from pgmq.q_jobs where message->>'job' = 'reprocess'"
        " and message->>'event_id' = %s",
        (str(event_id),),
    ).fetchone()[0]
    assert queued == 1

    # Retention helpers keep active and in-window deleted events, and hard-delete expired ones.
    assert (
        conn.execute("select public.delete_expired_event(%s)", (event_id,)).fetchone()[0] is False
    )
    conn.execute(
        "update public.event set deleted_at = now() - interval '13 days 23 hours' where id = %s",
        (event_id,),
    )
    assert (
        conn.execute("select public.delete_expired_event(%s)", (event_id,)).fetchone()[0] is False
    )
    assert (
        conn.execute(
            "select count(*) from public.expired_deleted_events() where id = %s", (event_id,)
        ).fetchone()[0]
        == 0
    )

    conn.execute(
        "update public.event set deleted_at = now() - interval '14 days 1 minute' where id = %s",
        (event_id,),
    )
    assert (
        conn.execute(
            "select count(*) from public.expired_deleted_events() where id = %s", (event_id,)
        ).fetchone()[0]
        == 1
    )
    assert conn.execute("select public.delete_expired_event(%s)", (event_id,)).fetchone()[0] is True
    assert (
        conn.execute("select count(*) from public.event where id = %s", (event_id,)).fetchone()[0]
        == 0
    )
    assert (
        conn.execute("select count(*) from public.media where id = %s", (media_id,)).fetchone()[0]
        == 0
    )


def test_s41_queue_read_prioritizes_visible_reference_process_over_older_jobs(conn, store):
    first = send(conn, store, {"job": "face_process", "media_id": str(uuid4())})
    delayed_ref = send(
        conn, store, {"job": "reference_process", "face_reference_id": str(uuid4())}, delay=60
    )
    visible_ref = send(conn, store, {"job": "reference_process", "face_reference_id": str(uuid4())})

    msg1 = store.read(120)
    assert msg1 is not None and (msg1.msg_id, msg1.read_ct) == (visible_ref, 1)
    # Delayed reference stays hidden; next read takes the older face_process.
    msg2 = store.read(120)
    assert msg2 is not None and (msg2.msg_id, msg2.read_ct) == (first, 1)
    assert store.read(120) is None
    assert delayed_ref != visible_ref


def test_s41_finish_reprocess_republishes_only_when_files_rebuilt_and_stores_display_keys(
    conn, store, media_id
):
    publish(conn, media_id, version=1)
    conn.execute("update public.media set processed_at = null where id = %s", (media_id,))
    subject = new_subject(conn)
    conn.execute(
        "insert into public.face (media_id, embedding, x, y, width, height)"
        " values (%s, %s::extensions.vector, 0.1, 0.1, 0.1, 0.1)",
        (media_id, vector_literal(unit(0))),
    )
    (stored,) = store.faces(media_id)

    # Match-only update (files=None) leaves unpublished photo unpublished.
    with store.transaction() as tx:
        assert tx.finish_reprocess(
            media_id, 1, None, [FaceUpdate(stored.id, subject, 0.99, None, None)]
        )
    assert media_row(conn, media_id)[5] is False

    # Rebuilt files set processed_at and store public_display_key + variant_display_key.
    disp_pub = f"{media_id}/public_display_v2_{ATTEMPT}.jpg"
    disp_sub = f"{media_id}/{subject}_display_v2_{ATTEMPT}.jpg"
    sub = DnpSubject(
        subject,
        f"{media_id}/{subject}_v2_{ATTEMPT}.jpg",
        f"{media_id}/{subject}_thumb_v2_{ATTEMPT}.webp",
        disp_sub,
    )
    with store.transaction() as tx:
        assert tx.finish_reprocess(
            media_id,
            1,
            Files(
                f"{media_id}/public_v2_{ATTEMPT}.jpg",
                f"{media_id}/public_thumb_v2_{ATTEMPT}.webp",
                [sub],
                None,
                disp_pub,
            ),
            [FaceUpdate(stored.id, subject, 0.99, None, subject, False)],
        )
    assert media_row(conn, media_id)[4:6] == (2, True)
    assert store.media_for_job(media_id).public_display_key == disp_pub
    assert store.dnp_subjects(media_id) == [sub]
    referenced = store.referenced_r2_keys()
    assert {disp_pub, disp_sub, f"{media_id}/upload.jpg"} <= referenced


def test_s41_finish_cover_process_and_event_cover_for_job(conn, store, media_id):
    event_id = conn.execute(
        "select event_id from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    cover_key = f"events/{event_id}/cover_{uuid4()}.jpg"
    conn.execute("select * from public.set_event_cover(%s, %s)", (event_id, cover_key))

    row = store.event_cover_for_job(event_id)
    assert row is not None and row.cover_key == cover_key and row.cover_version == 1
    assert not row.processed and not row.deleted

    blurred = f"events/{event_id}/cover_public_v1_{ATTEMPT}.jpg"
    with store.transaction() as tx:
        assert tx.finish_cover_process(event_id, 1, blurred)
        # Stale or already-processed version is refused.
        assert not tx.finish_cover_process(event_id, 1, blurred)

    after = store.event_cover_for_job(event_id)
    assert after is not None and after.cover_public_key == blurred and after.processed


# --- S-55: each version's thumbhash ---------------------------------------------------------------


def code(seed):
    """A real thumbhash, so these tests also put the encoder's output past the columns' checks."""
    pixels = np.random.default_rng(seed).integers(0, 256, (6, 8, 3), dtype=np.uint8)
    return thumbhash.encode(pixels)


def thumbhashes(conn, media_id):
    """The photo's stored hashes, by subject, None for the public one."""
    public = conn.execute(
        "select public_thumbhash from public.media where id = %s", (media_id,)
    ).fetchone()[0]
    own = conn.execute(
        "select subject_id, variant_thumbhash from public.dnp_subject where media_id = %s",
        (media_id,),
    ).fetchall()
    return {None: public, **dict(own)}


def test_s55_every_finish_write_replaces_the_public_and_each_subjects_thumbhash(
    conn, store, media_id
):
    a, b = new_subject(conn), new_subject(conn)

    def files(version, public, own):
        return Files(
            f"{media_id}/public_v{version}_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v{version}_{ATTEMPT}.webp",
            [replace(subject_row(media_id, s, version), variant_thumbhash=h) for s, h in own],
            public,
        )

    first = files(1, code(1), [(a, code(2)), (b, code(3))])
    with store.transaction() as tx:
        assert tx.finish_face_process(
            media_id,
            640,
            512,
            first.public_key,
            first.public_thumb_key,
            [],
            first.subjects,
            public_thumbhash=first.public_thumbhash,
        )
    assert thumbhashes(conn, media_id) == {None: code(1), a: code(2), b: code(3)}
    assert {s.subject_id: s.variant_thumbhash for s in store.dnp_subjects(media_id)} == {
        a: code(2),
        b: code(3),
    }

    second = files(2, code(4), [(a, code(5))])
    with store.transaction() as tx:
        assert tx.finish_blur_region(
            media_id,
            1,
            second.public_key,
            second.public_thumb_key,
            second.subjects,
            public_thumbhash=second.public_thumbhash,
        )
    assert thumbhashes(conn, media_id) == {None: code(4), a: code(5)}

    with store.transaction() as tx:
        assert tx.finish_reprocess(media_id, 2, files(3, code(6), [(b, code(7))]), [])
    assert thumbhashes(conn, media_id) == {None: code(6), b: code(7)}

    # Only the matches changed, so the files and their hashes stay.
    with store.transaction() as tx:
        assert tx.finish_reprocess(media_id, 3, None, [])
    assert thumbhashes(conn, media_id) == {None: code(6), b: code(7)}


def test_s55_delete_media_rows_empties_the_photos_thumbhash_and_no_neighbours(
    conn, store, media_id
):
    neighbour = neighbour_of(conn, media_id)
    for m in (media_id, neighbour):
        with store.transaction() as tx:
            assert tx.finish_face_process(
                m,
                640,
                480,
                f"{m}/upload.jpg",
                f"{m}/public_thumb_v1_{ATTEMPT}.webp",
                [],
                [],
                public_thumbhash=code(1),
            )
    conn.execute("update public.media set deleted_at = now() where id = %s", (media_id,))

    with store.transaction() as tx:
        tx.delete_media_rows(media_id)

    assert thumbhashes(conn, media_id) == {None: None}
    assert thumbhashes(conn, neighbour) == {None: code(1)}

    # A row with no hash is not updated again, so Realtime sends its event's phones nothing.
    def place():
        return conn.execute(
            "select ctid::text from public.media where id = %s", (media_id,)
        ).fetchone()

    before = place()
    with store.transaction() as tx:
        tx.delete_media_rows(media_id)
    assert place() == before


def test_s57_every_job_that_changes_what_the_album_shows_takes_the_next_number(
    conn, store, media_id
):
    """Without a number the change feed never tells a phone, which keeps the older file (D-216,
    root invariant 2)."""

    def number():
        return conn.execute(
            "select change_number from public.media where id = %s", (media_id,)
        ).fetchone()[0]

    def keys(version):
        return (
            f"{media_id}/public_v{version}_{ATTEMPT}.jpg",
            f"{media_id}/public_thumb_v{version}_{ATTEMPT}.webp",
        )

    assert number() == 0
    with store.transaction() as tx:
        assert tx.finish_face_process(media_id, 10, 20, *keys(1), [], [])
    assert number() == 1
    with store.transaction() as tx:
        assert tx.finish_blur_region(media_id, 1, *keys(2), [])
    assert number() == 2
    with store.transaction() as tx:
        assert tx.finish_reprocess(media_id, 2, Files(*keys(3), [], None), [])
    assert number() == 3
    # New matches with no new file change nothing the album shows.
    with store.transaction() as tx:
        assert tx.finish_reprocess(media_id, 3, None, [])
    assert number() == 3
    with store.transaction() as tx:
        tx.unpublish(media_id)
    assert number() == 4
