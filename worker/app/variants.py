"""Which faces each of a photo's files blurs, and the one writer of those files (arch §5, D-57).

`plan` is the one function that decides which faces are blurred. face_process, blur_region and
reprocess all call it, so no job can blur a different set. `write` is the one place that
turns a plan into files, so every regeneration applies the same faces and every stored region
(root invariant 6).

- While arch §6 has no match threshold, every file blurs every face of the photo and nobody is a
  subject: the worker fails closed (D-104, D-172).
- With one, a face is a Do Not Publish face when it matches a reference of a subject whose
  membership in the photo's event has Do Not Publish on, whatever that membership's status
  (D-175). The public file blurs every such face. A face matching two or more Do Not Publish
  subjects (`dnp_shared`) stays blurred in every file. Each subject with at least one unshared
  face gets their own file, blurring every other hidden face and every shared face. N subjects
  give at most N+1 files and N+1 thumbnails, never 2^N (root invariant 11, D-212).
- A face matching a flagged reference at or above the threshold is blurred even when it matches an
  unflagged subject better. Blurring leans toward a match when uncertain (spec §4.11.4.5), so the
  caller passes flagged references only, never the whole event's.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass, field, replace
from typing import Protocol
from uuid import UUID

import numpy as np

from app import blur, storage, thumbhash
from app.ai import matching
from app.ai.matching import Reference
from app.db import BlurRegion, DnpSubject, Files, MediaRow

log = logging.getLogger("momentlens.worker.jobs")

# How many of one photo's files are stored at the same time. A request to R2 costs up to a second or
# more from the server, whatever its size, and a photo with one subject writes up to six files.
UPLOADS_AT_ONCE = 4

_VERSION_RE = re.compile(r"_v([1-9][0-9]*)(?:_[0-9a-f]{12})?\.(?:jpg|webp)$")


class Face(Protocol):
    """A detected or stored face: the detector's box as fractions, and its embedding."""

    x: float
    y: float
    width: float
    height: float
    embedding: np.ndarray


class Writer(Protocol):
    def put(self, key: str, data: bytes, content_type: str) -> None: ...

    def delete(self, key: str) -> None: ...

    def list(self, prefix: str) -> list[str]: ...


@dataclass(frozen=True)
class Plan:
    # Indexes into the photo's faces, in their order.
    public: tuple[int, ...]
    # Each subject's own file: the faces it blurs. Only subjects with at least one unshared face
    # get an entry (D-212). Ordered by subject_id, so writes keep one deterministic order.
    subjects: dict[UUID, tuple[int, ...]] = field(default_factory=dict)
    # Each face's best-matching Do Not Publish subject, or None, and whether two or more Do Not
    # Publish subjects matched that face. Reprocess rebuilds a photo when either differs (D-178,
    # D-212).
    face_subjects: tuple[UUID | None, ...] = ()
    face_shared: tuple[bool, ...] = ()


def plan(faces: Sequence[Face], flagged: Sequence[Reference], threshold: float | None) -> Plan:
    """Which faces the public file and each subject's file blur. `flagged` holds only the
    references of subjects with Do Not Publish on in the photo's event (Store.flagged_references).
    `threshold` is arch §6's match threshold, or None while it is not measured."""
    if threshold is None:
        # Every face blurred for nobody in particular, so no face has a subject (D-172).
        return Plan(
            public=tuple(range(len(faces))),
            face_subjects=(None,) * len(faces),
            face_shared=(False,) * len(faces),
        )
    hidden: list[int] = []
    own: dict[UUID, set[int]] = {}
    face_subjects: list[UUID | None] = []
    face_shared: list[bool] = []
    matches = matching.match_all([f.embedding for f in faces], flagged, threshold)
    for i, matched in enumerate(matches):
        if not matched:
            face_subjects.append(None)
            face_shared.append(False)
            continue
        hidden.append(i)
        best = matched[0].subject_id
        shared = len(matched) >= 2
        face_subjects.append(best)
        face_shared.append(shared)
        if not shared:
            own.setdefault(best, set()).add(i)
    return Plan(
        public=tuple(hidden),
        subjects={
            subject: tuple(i for i in hidden if i not in own[subject])
            for subject in sorted(own, key=str)
        },
        face_subjects=tuple(face_subjects),
        face_shared=tuple(face_shared),
    )


def write(
    writer: Writer,
    media_id: UUID,
    version: int,
    upload_key: str,
    load: Callable[[], np.ndarray],
    faces: Sequence[Face],
    chosen: Plan,
    regions: Sequence[BlurRegion],
) -> Files:
    """Writes the photo's derived files and thumbnails at `version` and a fresh 12-hex attempt
    token, and returns the keys for the row (arch §3, D-212), with the thumbhash of the public
    version and of each subject's, each made from the pixels its files were cut from (D-191).

    With no face to blur and no region, `public_key` keeps `upload_key`, there are no subjects,
    and the worker still cuts and writes `public_thumb_v{n}_{attempt}.webp` from the hash-verified
    upload so `upload_thumb_key` is never published (root invariant 13, D-212). A lone unshared
    subject's file is still written at its own key even when it blurs nothing, because a subject's
    row never points at an upload key (arch:dnp_subject).

    Every call mints a fresh attempt token so retries and racing workers never write the same key
    (root invariant 2, D-212).
    """
    image = load()
    attempt = storage.new_attempt()
    needs_display = max(image.shape[:2]) > blur.DISPLAY_EDGE
    public_thumb_key = storage.public_thumb_key(media_id, version, attempt)
    public_display_key = (
        storage.public_display_key(media_id, version, attempt) if needs_display else None
    )

    if not chosen.public and not regions:
        sends: list[Future[None]] = []
        written_clear: list[str] = [public_thumb_key]
        with ThreadPoolExecutor(UPLOADS_AT_ONCE, thread_name_prefix="r2-put") as pool:
            sends.append(
                pool.submit(writer.put, public_thumb_key, blur.thumbnail(image), "image/webp")
            )
            if public_display_key is not None:
                written_clear.append(public_display_key)
                sends.append(
                    pool.submit(writer.put, public_display_key, blur.display(image), "image/jpeg")
                )
        for send in sends:
            send.result()
        return Files(
            upload_key,
            public_thumb_key,
            [],
            thumbhash.encode(image),
            public_display_key=public_display_key,
            written=tuple(written_clear),
        )

    public_key = storage.public_key(media_id, version, attempt)
    subjects = [
        DnpSubject(
            subject_id=subject_id,
            variant_key=storage.subject_key(media_id, subject_id, version, attempt),
            variant_thumb_key=storage.subject_thumb_key(media_id, subject_id, version, attempt),
            variant_display_key=(
                storage.subject_display_key(media_id, subject_id, version, attempt)
                if needs_display
                else None
            ),
        )
        for subject_id in chosen.subjects
    ]
    written_list = [public_key, public_thumb_key]
    if public_display_key is not None:
        written_list.append(public_display_key)
    for s in subjects:
        written_list.extend([s.variant_key, s.variant_thumb_key])
        if s.variant_display_key is not None:
            written_list.append(s.variant_display_key)
    written = tuple(written_list)

    # Each file is blurred and encoded here and sent from the pool. Leaving the pool waits for
    # every send, a failed one included, so nothing is still writing when this returns or raises.
    sends = []
    with ThreadPoolExecutor(UPLOADS_AT_ONCE, thread_name_prefix="r2-put") as pool:

        def put(key: str, thumb_key: str, display_key: str | None, blurred: tuple[int, ...]) -> str:
            """Sends one version's files and returns its thumbhash."""
            out = blur.apply(image, [faces[i] for i in blurred], regions)
            sends.append(pool.submit(writer.put, key, blur.encode_full(out), "image/jpeg"))
            sends.append(pool.submit(writer.put, thumb_key, blur.thumbnail(out), "image/webp"))
            if display_key is not None:
                sends.append(pool.submit(writer.put, display_key, blur.display(out), "image/jpeg"))
            return thumbhash.encode(out)

        public_thumbhash = put(public_key, public_thumb_key, public_display_key, chosen.public)
        subjects = [
            replace(
                subject,
                variant_thumbhash=put(
                    subject.variant_key,
                    subject.variant_thumb_key,
                    subject.variant_display_key,
                    chosen.subjects[subject.subject_id],
                ),
            )
            for subject in subjects
        ]
    # Raises the first failure, so the job commits only when every file is stored, on the
    # server's disk or in R2 (root invariant 1).
    for send in sends:
        send.result()
    return Files(
        public_key,
        public_thumb_key,
        subjects,
        public_thumbhash,
        public_display_key=public_display_key,
        written=written,
    )


def delete_attempt(writer: Writer, where: str, keys: Sequence[str]) -> None:
    """Deletes only the keys this attempt wrote after losing a version guard (`not written`),
    never an upload key or another attempt's files. Never called after a lost database connection,
    where the commit may have succeeded (D-212)."""
    if not keys:
        return
    with ThreadPoolExecutor(UPLOADS_AT_ONCE, thread_name_prefix="r2-delete") as pool:
        deletes = [(key, pool.submit(writer.delete, key)) for key in keys]
    for key, delete in deletes:
        try:
            delete.result()
        except Exception:
            log.warning(
                "%s could not delete the unused attempt object %s", where, key, exc_info=True
            )


def _key_version(key: str) -> int | None:
    match = _VERSION_RE.search(key)
    return int(match.group(1)) if match else None


def delete_replaced(
    writer: Writer, where: str, row: MediaRow, old_subjects: Sequence[DnpSubject], files: Files
) -> None:
    """After a regeneration commits, deletes the files the rows stopped pointing at and any
    orphaned derived keys under `{media_id}/` from earlier versions or abandoned attempts
    (D-103, D-213, p5-render-03).

    Never deletes upload keys, current live keys, or keys written by a concurrent higher version.
    A failed list or delete is logged; the object stays until the next regeneration or sweep."""
    keep = {row.upload_key, row.upload_thumb_key, files.public_key, files.public_thumb_key}
    if files.public_display_key is not None:
        keep.add(files.public_display_key)
    for s in files.subjects:
        keep.add(s.variant_key)
        keep.add(s.variant_thumb_key)
        if s.variant_display_key is not None:
            keep.add(s.variant_display_key)

    replaced: list[str | None] = [row.public_key, row.public_thumb_key, row.public_display_key]
    for s in old_subjects:
        replaced.extend([s.variant_key, s.variant_thumb_key, s.variant_display_key])

    current_version = _key_version(files.public_thumb_key)
    listed: list[str] = []
    if hasattr(writer, "list"):
        try:
            listed = writer.list(storage.media_prefix(row.id))
        except Exception:
            log.warning(
                "%s could not list %s for orphan cleanup",
                where,
                storage.media_prefix(row.id),
                exc_info=True,
            )

    seen: set[str] = set()
    gone: list[str] = []
    for old in replaced:
        if old is not None and old not in keep and old not in seen:
            seen.add(old)
            gone.append(old)
    for key in listed:
        if key in keep or key in seen:
            continue
        ver = _key_version(key)
        if current_version is not None and ver is not None and ver > current_version:
            continue
        seen.add(key)
        gone.append(key)

    if not gone:
        return
    with ThreadPoolExecutor(UPLOADS_AT_ONCE, thread_name_prefix="r2-delete") as pool:
        deletes = [(old, pool.submit(writer.delete, old)) for old in gone]
    for old, delete in deletes:
        try:
            delete.result()
        except Exception:
            # The rows already point at the new files. The old one stays until media_delete.
            log.warning("%s could not delete the replaced %s", where, old, exc_info=True)
