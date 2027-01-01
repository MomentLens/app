"""In-memory stand-ins for Postgres with pgmq, and for R2.

FakeStore keeps pgmq's semantics the loop depends on: a read takes the oldest visible message,
counts it in read_ct and hides it; make_visible puts it back; unhide reveals what a stopped
worker hid. tests/test_dev_sql.py checks the real queue does the same. Store.archive is the real
method, run over FakeTx, so the tests here exercise its transaction boundary.
"""

from __future__ import annotations

import copy
import io
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import numpy as np
from botocore.exceptions import ClientError, EndpointConnectionError

from app.ai.matching import ClusterFace, Reference
from app.ai.model import FaceModel
from app.db import (
    BlurRegion,
    DnpSubject,
    EventCoverRow,
    EventPhoto,
    ExpiredEventRow,
    FaceUpdate,
    Files,
    LockedMedia,
    MediaRow,
    NewFace,
    ReferenceRow,
    Store,
    StoredFace,
)
from app.files import PhotoSpace
from app.images import cv2
from app.queue import PRIORITY_JOB, Message
from app.storage import ObjectMissing, ObjectTooLarge, StoredObject


class Crash(BaseException):
    """The process dying mid-job. BaseException, so no handler in the loop catches it."""


@dataclass
class FakeMessage:
    msg_id: int
    body: Any
    read_ct: int = 0
    hidden: bool = False


@dataclass
class State:
    messages: dict[int, FakeMessage] = field(default_factory=dict)
    archived: dict[int, FakeMessage] = field(default_factory=dict)
    media: dict[UUID, dict[str, Any]] = field(default_factory=dict)
    # A photo's manual_blur_region rows, oldest first, as BlurRegion.
    regions: dict[UUID, list[BlurRegion]] = field(default_factory=dict)
    # face_reference rows by id: status, reject_reason, embedding (a list of floats or None),
    # photo_key, event_id and subject_id.
    references: dict[UUID, dict[str, Any]] = field(default_factory=dict)
    # A membership seen through its subject: event_id, subject_id, status and dnp (Do Not
    # Publish on in that event).
    members: list[dict[str, Any]] = field(default_factory=list)
    # A photo's face rows, as NewFace plus their id, in insert order.
    faces: dict[UUID, list[dict[str, Any]]] = field(default_factory=dict)
    # A photo's dnp_subject rows.
    subjects: dict[UUID, list[DnpSubject]] = field(default_factory=dict)
    # Events by id: cover_key, cover_public_key, cover_version, cover_processed_at, deleted_at.
    events: dict[UUID, dict[str, Any]] = field(default_factory=dict)
    # Referenced profile avatar keys.
    avatars: set[str] = field(default_factory=set)


class FakeTx:
    def __init__(self, store: FakeStore) -> None:
        self._store = store

    @property
    def _state(self) -> State:
        return self._store.state

    def delete_message(self, msg_id: int) -> None:
        self._store.fault("delete_message")
        self._state.messages.pop(msg_id, None)

    def archive_message(self, msg_id: int) -> None:
        self._store.fault("archive_message")
        message = self._state.messages.pop(msg_id, None)
        if message is not None:
            self._state.archived[msg_id] = message

    def lock_media(self, media_id: UUID) -> LockedMedia | None:
        row = self._state.media.get(media_id)
        if row is None:
            return None
        return LockedMedia(
            published=row["processed_at"] is not None, deleted=row["deleted_at"] is not None
        )

    def delete_media_rows(self, media_id: UUID) -> tuple[int, int, int]:
        self._store.fault("delete_media_rows")
        state = self._state
        state.media[media_id]["public_thumbhash"] = None
        return (
            len(state.faces.pop(media_id, [])),
            len(state.subjects.pop(media_id, [])),
            len(state.regions.pop(media_id, [])),
        )

    def unpublish(self, media_id: UUID) -> None:
        self._state.media[media_id]["processed_at"] = None

    def finish_face_process(
        self,
        media_id: UUID,
        width: int,
        height: int,
        public_key: str,
        public_thumb_key: str,
        faces: list[NewFace],
        subjects: list[DnpSubject],
        public_display_key: str | None = None,
        public_thumbhash: str | None = None,
    ) -> bool:
        self._store.fault("finish_face_process")
        row = self._state.media.get(media_id)
        if row is None or row["variant_version"] != 0:
            return False
        row.update(
            width=width,
            height=height,
            public_key=public_key,
            public_thumb_key=public_thumb_key,
            public_display_key=public_display_key,
            public_thumbhash=public_thumbhash,
            variant_version=1,
            processed_at="now",
        )
        self._state.faces[media_id] = [
            {"id": uuid4(), **f.__dict__, "embedding": np.asarray(f.embedding, np.float32)}
            for f in faces
        ]
        self._state.subjects[media_id] = list(subjects)
        return True

    def finish_blur_region(
        self,
        media_id: UUID,
        read_version: int,
        public_key: str,
        public_thumb_key: str,
        subjects: list[DnpSubject],
        face_subjects: Any = (),
        public_display_key: str | None = None,
        public_thumbhash: str | None = None,
    ) -> bool:
        self._store.fault("finish_blur_region")
        row = self._state.media.get(media_id)
        if row is None or row["variant_version"] != read_version or read_version == 0:
            return False
        row.update(
            public_key=public_key,
            public_thumb_key=public_thumb_key,
            public_display_key=public_display_key,
            public_thumbhash=public_thumbhash,
            variant_version=read_version + 1,
            processed_at=row["processed_at"] or "now",
        )
        self._state.subjects[media_id] = list(subjects)
        by_id = {entry[0]: entry[1:] for entry in face_subjects}
        for f in self._state.faces.get(media_id, []):
            if f["id"] in by_id:
                subject_id, shared = by_id[f["id"]]
                f["dnp_subject_id"] = subject_id
                f["dnp_shared"] = shared
        return True

    def finish_reprocess(
        self, media_id: UUID, read_version: int, files: Files | None, faces: list[FaceUpdate]
    ) -> bool:
        self._store.fault("finish_reprocess")
        row = self._state.media.get(media_id)
        if (
            row is None
            or row["variant_version"] != read_version
            or read_version == 0
            or row["deleted_at"] is not None
        ):
            return False
        if files is not None:
            row.update(
                public_key=files.public_key,
                public_thumb_key=files.public_thumb_key,
                public_display_key=files.public_display_key,
                public_thumbhash=files.public_thumbhash,
                variant_version=read_version + 1,
                processed_at=row["processed_at"] or "now",
            )
            self._state.subjects[media_id] = list(files.subjects)
        by_id = {f.id: f for f in faces}
        for f in self._state.faces.get(media_id, []):
            new = by_id.get(f["id"])
            if new is not None:
                assert new.matched_subject_id is None or new.cluster_id is None, (
                    "face_cluster_check: a matched face has no cluster"
                )
                f.update(
                    matched_subject_id=new.matched_subject_id,
                    similarity=new.similarity,
                    cluster_id=new.cluster_id,
                    dnp_subject_id=new.dnp_subject_id,
                    dnp_shared=new.dnp_shared,
                )
        return True

    def finish_cover_process(
        self, event_id: UUID, read_version: int, cover_public_key: str
    ) -> bool:
        self._store.fault("finish_cover_process")
        row = self._state.events.get(event_id)
        if (
            row is None
            or row["deleted_at"] is not None
            or row["cover_key"] is None
            or row["cover_version"] != read_version
            or row["cover_processed_at"] is not None
        ):
            return False
        row.update(cover_public_key=cover_public_key, cover_processed_at="now")
        return True

    def enqueue_reprocess(self, subject_id: UUID, event_id: UUID) -> None:
        self._store.fault("enqueue_reprocess")
        self._store.send(
            {"job": "reprocess", "subject_id": str(subject_id), "event_id": str(event_id)}
        )

    def lock_reference(self, reference_id: UUID) -> str | None:
        row = self._state.references.get(reference_id)
        return None if row is None else row["status"]

    def fail_reference(self, reference_id: UUID) -> None:
        row = self._state.references[reference_id]
        if row["status"] == "pending":
            row.update(status="rejected", reject_reason="failed")

    def decide_reference(
        self, reference_id: UUID, status: str, reject_reason: str | None, embedding: Any
    ) -> bool:
        self._store.fault("decide_reference")
        row = self._state.references.get(reference_id)
        if row is None or row["status"] != "pending":
            return False
        row.update(
            status=status,
            reject_reason=reject_reason,
            embedding=None if embedding is None else [float(v) for v in embedding],
        )
        return True


class FakeStore:
    """One worker's session. Stores built with the same `shared` see one database and lock."""

    def __init__(self, shared: FakeStore | None = None, queue_name: str = "jobs") -> None:
        self.state: State = shared.state if shared else State()
        self._locks: set[str] = shared._locks if shared else set()
        self._next_id: list[int] = shared._next_id if shared else [1]
        self.queue = queue_name
        self.locked = False
        self.connected = False
        self.connects = 0
        # Method name to the errors its next calls raise, in order.
        self.faults: dict[str, list[BaseException]] = {}

    archive = Store.archive

    def fault(self, name: str) -> None:
        pending = self.faults.get(name)
        if pending:
            raise pending.pop(0)

    # --- test setup -------------------------------------------------------------------------

    def send(self, body: Any, *, read_ct: int = 0, hidden: bool = False) -> int:
        msg_id = self._next_id[0]
        self._next_id[0] += 1
        self.state.messages[msg_id] = FakeMessage(msg_id, body, read_ct, hidden)
        return msg_id

    def add_event(self, event_id: UUID | None = None, **overrides: Any) -> UUID:
        event_id = event_id or uuid4()
        self.state.events[event_id] = {
            "cover_key": None,
            "cover_public_key": None,
            "cover_version": 0,
            "cover_processed_at": None,
            "deleted_at": None,
        } | overrides
        return event_id

    def add_media(self, media_id: UUID | None = None, **overrides: Any) -> UUID:
        media_id = media_id or uuid4()
        self.state.media[media_id] = {
            "event_id": uuid4(),
            "upload_key": f"{media_id}/upload.jpg",
            "upload_thumb_key": f"{media_id}/upload_thumb.webp",
            "content_hash": "0" * 64,
            "public_key": None,
            "public_thumb_key": None,
            "public_display_key": None,
            "public_thumbhash": None,
            "variant_version": 0,
            "width": None,
            "height": None,
            "processed_at": None,
            "deleted_at": None,
        } | overrides
        return media_id

    def add_region(
        self, media_id: UUID, x: float, y: float, width: float, height: float
    ) -> BlurRegion:
        region = BlurRegion(x=x, y=y, width=width, height=height)
        self.state.regions.setdefault(media_id, []).append(region)
        return region

    def add_reference(self, reference_id: UUID | None = None, **overrides: Any) -> UUID:
        reference_id = reference_id or uuid4()
        event_id = overrides.pop("event_id", uuid4())
        self.state.references[reference_id] = {
            "event_id": event_id,
            "subject_id": uuid4(),
            "photo_key": f"users/{uuid4()}/events/{event_id}/reference_{reference_id}.jpg",
            "status": "pending",
            "reject_reason": None,
            "embedding": None,
        } | overrides
        return reference_id

    def add_member(
        self,
        event_id: UUID,
        embedding: Any,
        *,
        status: str = "active",
        dnp: bool = False,
        subject_id: UUID | None = None,
    ) -> UUID:
        """A member of the event with one accepted reference there. Returns their subject_id."""
        subject_id = subject_id or uuid4()
        self.state.members.append(
            {"event_id": event_id, "subject_id": subject_id, "status": status, "dnp": dnp}
        )
        self.add_reference(
            event_id=event_id,
            subject_id=subject_id,
            status="accepted",
            embedding=[float(v) for v in embedding],
        )
        return subject_id

    def add_face(
        self,
        media_id: UUID,
        x: float,
        y: float,
        width: float,
        height: float,
        embedding: Any,
        **columns: Any,
    ) -> UUID:
        """A stored face row, as face_process would have left it. Returns its id."""
        face_id = uuid4()
        self.state.faces.setdefault(media_id, []).append(
            {
                "id": face_id,
                "x": x,
                "y": y,
                "width": width,
                "height": height,
                "embedding": np.asarray(embedding, np.float32),
                "matched_subject_id": None,
                "similarity": None,
                "cluster_id": None,
                "dnp_subject_id": None,
                "dnp_shared": False,
            }
            | columns
        )
        return face_id

    # --- the Store interface ----------------------------------------------------------------

    def connect(self) -> None:
        self.fault("connect")
        if not self.connected:
            self.connected = True
            self.connects += 1

    def close(self) -> None:
        if self.locked:
            self._locks.discard(self.queue)
        self.connected = False
        self.locked = False

    def try_lock(self) -> bool:
        self.fault("try_lock")
        if self.queue in self._locks and not self.locked:
            return False
        self._locks.add(self.queue)
        self.locked = True
        return True

    @contextmanager
    def transaction(self) -> Iterator[FakeTx]:
        self.fault("transaction")
        before = copy.deepcopy(self.state)
        try:
            yield FakeTx(self)
        except BaseException:
            # In place, so stores built with the same `shared` keep seeing one State.
            self.state.__dict__.update(before.__dict__)
            raise

    def read(self, visibility_timeout_s: int) -> Message | None:
        self.fault("read")
        visible = [m for m in self.state.messages.values() if not m.hidden]
        if not visible:
            return None
        priority = [
            m for m in visible if isinstance(m.body, dict) and m.body.get("job") == PRIORITY_JOB
        ]
        message = min(priority or visible, key=lambda m: m.msg_id)
        message.read_ct += 1
        message.hidden = True
        return Message(message.msg_id, message.read_ct, copy.deepcopy(message.body))

    def next_messages(self, after: int, limit: int) -> list[Any]:
        waiting = [m for i, m in sorted(self.state.messages.items()) if i > after and not m.hidden]
        return [m.body for m in waiting[:limit]]

    def upload_keys(self, media_ids: list[UUID]) -> list[str]:
        rows = [self.state.media[i] for i in media_ids if i in self.state.media]
        return [
            r["upload_key"] for r in rows if r["variant_version"] == 0 and r["deleted_at"] is None
        ]

    def without_live(self, media_ids: list[UUID]) -> list[UUID]:
        media = self.state.media
        return [i for i in media_ids if i not in media or media[i]["deleted_at"] is not None]

    def delete(self, msg_id: int) -> None:
        self.fault("delete")
        self.state.messages.pop(msg_id, None)

    def retry_later(self, msg_id: int) -> None:
        self.fault("retry_later")
        self.state.messages[msg_id].hidden = False

    def unhide(self) -> list[int]:
        unhidden = []
        for message in self.state.messages.values():
            if message.hidden and message.read_ct > 0:
                message.hidden = False
                unhidden.append(message.msg_id)
        return sorted(unhidden)

    def media_for_job(self, media_id: UUID) -> MediaRow | None:
        self.fault("media_for_job")
        row = self.state.media.get(media_id)
        if row is None:
            return None
        return MediaRow(
            id=media_id,
            event_id=row["event_id"],
            upload_key=row["upload_key"],
            upload_thumb_key=row["upload_thumb_key"],
            content_hash=row["content_hash"],
            public_key=row["public_key"],
            public_thumb_key=row["public_thumb_key"],
            public_display_key=row.get("public_display_key"),
            variant_version=row["variant_version"],
            published=row["processed_at"] is not None,
            deleted=row["deleted_at"] is not None,
        )

    def event_cover_for_job(self, event_id: UUID) -> EventCoverRow | None:
        self.fault("event_cover_for_job")
        row = self.state.events.get(event_id)
        if row is None:
            return None
        return EventCoverRow(
            id=event_id,
            cover_key=row["cover_key"],
            cover_public_key=row["cover_public_key"],
            cover_version=row["cover_version"],
            processed=row["cover_processed_at"] is not None,
            deleted=row["deleted_at"] is not None,
        )

    def enqueue_unpublished_reprocesses(self) -> int:
        events = sorted(
            {
                r["event_id"]
                for r in self.state.media.values()
                if r["deleted_at"] is None
                and r["processed_at"] is None
                and r["variant_version"] > 0
                and self.state.events.get(r["event_id"], {}).get("deleted_at") is None
            },
            key=str,
        )
        enqueued = 0
        for ev in events:
            already = any(
                m.read_ct == 0
                and isinstance(m.body, dict)
                and m.body.get("job") == "reprocess"
                and m.body.get("event_id") == str(ev)
                for m in self.state.messages.values()
            )
            if not already:
                self.send(
                    {
                        "job": "reprocess",
                        "subject_id": "00000000-0000-0000-0000-000000000000",
                        "event_id": str(ev),
                    }
                )
                enqueued += 1
        return enqueued

    def enqueue_unprocessed_covers(self) -> int:
        self.fault("enqueue_unprocessed_covers")
        enqueued = 0
        for ev_id, row in self.state.events.items():
            if (
                row["deleted_at"] is not None
                or row["cover_key"] is None
                or row["cover_processed_at"] is not None
                or row["cover_version"] < 1
            ):
                continue
            body = {
                "job": "cover_process",
                "event_id": str(ev_id),
                "cover_version": row["cover_version"],
            }
            if not any(m.read_ct == 0 and m.body == body for m in self.state.messages.values()):
                self.send(body)
                enqueued += 1
        return enqueued

    def expired_deleted_events(self) -> list[ExpiredEventRow]:
        cutoff = datetime.now(UTC) - timedelta(days=14)
        out = []
        for ev_id, row in self.state.events.items():
            deleted_at = row.get("deleted_at")
            if isinstance(deleted_at, datetime) and deleted_at <= cutoff:
                out.append(
                    ExpiredEventRow(
                        id=ev_id,
                        cover_key=row["cover_key"],
                        cover_public_key=row["cover_public_key"],
                        deleted_at=deleted_at,
                    )
                )
        return sorted(out, key=lambda e: (e.deleted_at, str(e.id)))

    def event_media_ids(self, event_id: UUID) -> list[UUID]:
        return sorted(
            (m for m, r in self.state.media.items() if r["event_id"] == event_id), key=str
        )

    def event_reference_keys(self, event_id: UUID) -> list[str]:
        return [
            r["photo_key"]
            for r in self.state.references.values()
            if r["event_id"] == event_id and r.get("photo_key")
        ]

    def delete_expired_event(self, event_id: UUID) -> bool:
        cutoff = datetime.now(UTC) - timedelta(days=14)
        row = self.state.events.get(event_id)
        if (
            row is None
            or not isinstance(row.get("deleted_at"), datetime)
            or row["deleted_at"] > cutoff
        ):
            return False
        del self.state.events[event_id]
        for media_id in [m for m, r in self.state.media.items() if r["event_id"] == event_id]:
            del self.state.media[media_id]
            self.state.faces.pop(media_id, None)
            self.state.subjects.pop(media_id, None)
            self.state.regions.pop(media_id, None)
        for ref_id in [r for r, v in self.state.references.items() if v["event_id"] == event_id]:
            del self.state.references[ref_id]
        return True

    def referenced_r2_keys(self) -> set[str]:
        keys: set[str] = set()
        for r in self.state.media.values():
            if r["deleted_at"] is None:
                for col in (
                    "upload_key",
                    "upload_thumb_key",
                    "public_key",
                    "public_thumb_key",
                    "public_display_key",
                ):
                    if r.get(col):
                        keys.add(r[col])
        for subs in self.state.subjects.values():
            for s in subs:
                keys.add(s.variant_key)
                keys.add(s.variant_thumb_key)
                if s.variant_display_key:
                    keys.add(s.variant_display_key)
        for e in self.state.events.values():
            if e.get("cover_key"):
                keys.add(e["cover_key"])
            if e.get("cover_public_key"):
                keys.add(e["cover_public_key"])
        for ref in self.state.references.values():
            if ref.get("photo_key"):
                keys.add(ref["photo_key"])
        keys.update(self.state.avatars)
        return keys

    def reference_for_job(self, reference_id: UUID) -> ReferenceRow | None:
        self.fault("reference_for_job")
        row = self.state.references.get(reference_id)
        if row is None:
            return None
        return ReferenceRow(
            id=reference_id,
            event_id=row["event_id"],
            subject_id=row["subject_id"],
            photo_key=row["photo_key"],
            status=row["status"],
        )

    def blur_regions(self, media_id: UUID) -> list[BlurRegion]:
        self.fault("blur_regions")
        return list(self.state.regions.get(media_id, []))

    def faces(self, media_id: UUID) -> list[StoredFace]:
        self.fault("faces")
        return [_stored(f) for f in self.state.faces.get(media_id, [])]

    def event_photos(self, event_id: UUID) -> list[EventPhoto]:
        self.fault("event_photos")
        photos = []
        for media_id, row in self.state.media.items():
            faces = self.state.faces.get(media_id)
            if (
                row["event_id"] != event_id
                or row["deleted_at"] is not None
                or row["variant_version"] == 0
                or not faces
            ):
                continue
            media = self.media_for_job(media_id)
            assert media is not None
            photos.append(EventPhoto(row=media, faces=[_stored(f) for f in faces]))
        return photos

    def dnp_subjects(self, media_id: UUID) -> list[DnpSubject]:
        return list(self.state.subjects.get(media_id, []))

    def clustered_faces(self, event_id: UUID) -> list[ClusterFace]:
        return [
            ClusterFace(f["cluster_id"], f["embedding"])
            for media_id, faces in self.state.faces.items()
            if self.state.media.get(media_id, {}).get("event_id") == event_id
            for f in faces
            if f["cluster_id"] is not None
        ]

    def active_references(self, event_id: UUID) -> list[Reference]:
        return self._references(event_id, lambda m: m["status"] == "active")

    def flagged_references(self, event_id: UUID) -> list[Reference]:
        return self._references(event_id, lambda m: m["dnp"])

    def _references(self, event_id: UUID, keep: Any) -> list[Reference]:
        chosen = {
            m["subject_id"] for m in self.state.members if m["event_id"] == event_id and keep(m)
        }
        return [
            Reference(r["subject_id"], np.asarray(r["embedding"], np.float32))
            for r in self.state.references.values()
            if r["event_id"] == event_id and r["status"] == "accepted" and r["subject_id"] in chosen
        ]


def _stored(f: dict[str, Any]) -> StoredFace:
    return StoredFace(
        id=f["id"],
        x=f["x"],
        y=f["y"],
        width=f["width"],
        height=f["height"],
        embedding=f["embedding"],
        matched_subject_id=f["matched_subject_id"],
        similarity=f["similarity"],
        cluster_id=f["cluster_id"],
        dnp_subject_id=f.get("dnp_subject_id"),
        dnp_shared=bool(f.get("dnp_shared", False)),
    )


class FakeStorage:
    """R2. An object is bytes, or a list of bytes handed out one per read, the last repeating."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes | list[bytes]] = {}
        self.modified: dict[str, datetime] = {}
        self.reads: list[str] = []
        # Every PUT as (key, content type), and every DELETE by key, in order, failed ones included.
        self.puts: list[tuple[str, str]] = []
        self.deletes: list[str] = []
        # Every prefix listed, in order.
        self.lists: list[str] = []
        # Errors the next PUTs of a full file, or DELETEs, raise in order. A thumbnail takes
        # none: it goes up beside its full file, and one try would otherwise use up two errors.
        self.put_faults: list[Exception] = []
        self.delete_faults: list[Exception] = []
        # Errors the next reads raise, in order, before any object is looked up.
        self.read_faults: list[Exception] = []
        # What the next probes answer, in order. True once the list runs out.
        self.probe_answers: list[bool] = []
        self.probes = 0
        # What the loop last asked to fetch ahead, one entry per message.
        self.ahead: list[list[str]] = []
        # The photos' folders the loop last asked to empty ahead, one entry per message.
        self.emptied_ahead: list[list[str]] = []

    def empty_ahead(self, prefixes: list[str]) -> None:
        self.emptied_ahead.append(list(prefixes))

    def empty(self, prefix: str) -> int:
        keys = self.list(prefix)
        for key in keys:
            self.delete(key)
        return len(keys)

    def read_ahead(self, keys: list[str], *, max_bytes: int | None = None) -> None:
        self.ahead.append(list(keys))

    def read(self, key: str, *, max_bytes: int | None = None) -> bytes:
        self.reads.append(key)
        if self.read_faults:
            raise self.read_faults.pop(0)
        value = self.objects.get(key)
        if value is None:
            raise ObjectMissing(f"no object at {key}")
        data = (value.pop(0) if len(value) > 1 else value[0]) if isinstance(value, list) else value
        if max_bytes is not None and len(data) > max_bytes:
            raise ObjectTooLarge(f"{key} is {len(data)} bytes, over the {max_bytes}-byte cap")
        return data

    def put(self, key: str, data: bytes, content_type: str) -> None:
        self.puts.append((key, content_type))
        if self.put_faults and content_type == "image/jpeg":
            raise self.put_faults.pop(0)
        self.objects[key] = data

    def delete(self, key: str) -> None:
        self.deletes.append(key)
        if self.delete_faults:
            raise self.delete_faults.pop(0)
        self.objects.pop(key, None)

    def list_objects(self, prefix: str) -> list[StoredObject]:
        self.lists.append(prefix)
        return [
            StoredObject(key=k, last_modified=self.modified.get(k))
            for k in sorted(self.objects)
            if k.startswith(prefix)
        ]

    def list(self, prefix: str) -> list[str]:
        return [obj.key for obj in self.list_objects(prefix)]

    def reachable(self) -> bool:
        self.probes += 1
        return self.probe_answers.pop(0) if self.probe_answers else True


class FakeR2:
    """The boto client's calls that Storage makes, over a dict, for tests of the real Storage."""

    def __init__(self) -> None:
        self.objects: dict[str, bytes] = {}
        self.modified: dict[str, datetime] = {}
        self.puts: list[dict[str, Any]] = []
        self.down = False
        # Keys whose PUT R2 answers with a 400.
        self.refuse: set[str] = set()
        self.before_delete: Any = lambda _key: None
        # Every batch of keys one call deleted, and the keys it answers with an error code.
        self.batches: list[list[str]] = []
        self.keep: dict[str, str] = {}
        self.listed: list[str] = []

    def _answer(self) -> None:
        if self.down:
            raise EndpointConnectionError(endpoint_url="https://r2.example")

    def put_object(self, **request: Any) -> None:
        self._answer()
        if request["Key"] in self.refuse:
            raise ClientError(
                {"Error": {"Code": "BadDigest"}, "ResponseMetadata": {"HTTPStatusCode": 400}},
                "PutObject",
            )
        self.puts.append(request)
        self.objects[request["Key"]] = request["Body"]

    def get_object(self, *, Bucket: str, Key: str) -> dict[str, Any]:
        self._answer()
        if Key not in self.objects:
            raise ClientError(
                {"Error": {"Code": "NoSuchKey"}, "ResponseMetadata": {"HTTPStatusCode": 404}},
                "GetObject",
            )
        data = self.objects[Key]
        return {"Body": io.BytesIO(data), "ContentLength": len(data)}

    def delete_object(self, *, Bucket: str, Key: str) -> None:
        self._answer()
        self.before_delete(Key)
        self.objects.pop(Key, None)

    def delete_objects(self, *, Bucket: str, Delete: dict[str, Any]) -> dict[str, Any]:
        self._answer()
        keys = [item["Key"] for item in Delete["Objects"]]
        assert 1 <= len(keys) <= 1000, "R2 takes 1 to 1,000 keys in one call"
        self.batches.append(keys)
        for key in keys:
            if key not in self.keep:
                self.before_delete(key)
                self.objects.pop(key, None)
        errors = [{"Key": k, "Code": self.keep[k], "Message": "no"} for k in keys if k in self.keep]
        return {"Errors": errors} if errors else {}

    def list_objects_v2(self, *, Bucket: str, Prefix: str) -> dict[str, Any]:
        self._answer()
        self.listed.append(Prefix)
        return {
            "IsTruncated": False,
            "Contents": [
                {"Key": key, "LastModified": self.modified.get(key)}
                for key in sorted(self.objects)
                if key.startswith(Prefix)
            ],
        }


def photo_space(root: Path) -> PhotoSpace:
    """An empty photo space with the folders provision.sh makes."""
    for folder in ("temp", "incoming", "waiting", "kept", "notes", "status"):
        (root / folder).mkdir()
    space = PhotoSpace(root, boot="this-boot")
    # Never the test machine's own disk, which can be nearly full.
    space.usage = lambda: (0, 100)
    space.free = lambda: 1 << 40
    return space


class Reports:
    """Stands in for Sentry. Each call is one archived message reported."""

    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    def __call__(self, **kwargs: Any) -> None:
        self.calls.append(kwargs)


def jpeg(width: int, height: int, *, orientation: int | None = None) -> bytes:
    """A JPEG of the given stored size, optionally carrying an EXIF orientation tag."""
    image = np.zeros((height, width, 3), np.uint8)
    image[:, : width // 2] = 255
    ok, buffer = cv2.imencode(".jpg", image)
    assert ok
    data = buffer.tobytes()
    if orientation is None:
        return data
    # One IFD entry, tag 0x0112 (Orientation), type SHORT, count 1, big-endian TIFF.
    ifd = (
        (1).to_bytes(2, "big")
        + (0x0112).to_bytes(2, "big")
        + (3).to_bytes(2, "big")
        + (1).to_bytes(4, "big")
        + orientation.to_bytes(2, "big")
        + b"\x00\x00"
        + (0).to_bytes(4, "big")
    )
    payload = b"Exif\x00\x00" + b"MM\x00\x2a" + (8).to_bytes(4, "big") + ifd
    app1 = b"\xff\xe1" + (len(payload) + 2).to_bytes(2, "big") + payload
    return data[:2] + app1 + data[2:]


def noise_jpeg(width: int, height: int, seed: int = 7) -> bytes:
    """A JPEG of random pixels, so any blur shows as a large change."""
    image = np.random.default_rng(seed).integers(0, 256, (height, width, 3), dtype=np.uint8)
    ok, buffer = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 95])
    assert ok
    return buffer.tobytes()


def make_worker(
    store: FakeStore | None = None,
    storage: FakeStorage | None = None,
    jobs: Any = None,
    stop: Any = None,
) -> Any:
    """A Worker over fakes, with every wait at zero. Its reports are on `worker.report`."""
    import threading

    from app.jobs import REGISTRY
    from app.loop import Worker

    return Worker(
        store or FakeStore(),
        storage or FakeStorage(),
        REGISTRY if jobs is None else jobs,
        stop or threading.Event(),
        report=Reports(),
        retry_wait_s=0,
        poll_interval_s=0,
        lock_wait_s=0,
        reconnect_wait_s=(0, 0),
        storage_wait_s=(0, 0),
    )


def drain(worker: Any, limit: int = 50) -> None:
    """Steps until no message is left to read."""
    for _ in range(limit):
        handled = worker.step()
        visible = [m for m in worker.store.state.messages.values() if not m.hidden]
        if not handled and not visible:
            return
    raise AssertionError(f"the queue did not drain in {limit} steps")


class FakeDetector:
    """SCRFD's detect(): rows of x1, y1, x2, y2, score in pixels, and five landmarks per face."""

    def __init__(self, boxes):
        self.boxes = np.array(boxes, np.float32).reshape(-1, 5)
        self.calls = 0

    def detect(self, img, max_num=0, metric="default"):
        self.calls += 1
        kpss = []
        for x1, y1, x2, y2, _ in self.boxes:
            cx, cy, w = (x1 + x2) / 2, (y1 + y2) / 2, x2 - x1
            kpss.append(
                [
                    [cx - w / 5, cy - w / 6],
                    [cx + w / 5, cy - w / 6],
                    [cx, cy],
                    [cx - w / 6, cy + w / 5],
                    [cx + w / 6, cy + w / 5],
                ]
            )
        return self.boxes, np.array(kpss, np.float32).reshape(-1, 5, 2)


class FakeRecognizer:
    """ArcFace's get_feat(): one 512-float row per aligned crop, never of length 1."""

    input_size = (112, 112)

    def __init__(self):
        self.crops = []

    def get_feat(self, imgs):
        self.crops.extend(imgs)
        rows = np.zeros((len(imgs), 512), np.float32)
        for i in range(len(imgs)):
            rows[i, i] = 3.0
            rows[i, 511] = 4.0
        return rows


def face_model(boxes: Any) -> FaceModel:
    """buffalo_l stand-in whose detector finds `boxes`: rows of x1, y1, x2, y2, score."""
    return FaceModel(detector=FakeDetector(boxes), recognizer=FakeRecognizer())
