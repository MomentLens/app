"""Every similarity comparison in the system: matching to references, and Unknown clusters (D-74).

Both thresholds mirror arch §6, and tests/test_matching.py reads arch §6 to keep them equal
(D-173). The values below are provisional, picked from typical buffalo_l scores and not measured
(D-182). S-26 replaces them with `python -m bench.calibrate` on the team's photos, and arch §6
changes in the same commit. While a threshold is None the worker fails closed: nothing matches and
nothing is clustered, and face_process blurs every detected face (D-104, D-172). A test passes its
own threshold, never these (D-104).

Matching in an event reads only the accepted references active members added to that event
(D-141). The caller picks those rows; these functions compare whatever they are given.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from uuid import UUID, uuid4

import numpy as np

# arch §6, Match, used by face_process, reprocess and blur_region. Provisional (D-182).
MATCH_THRESHOLD: float | None = 0.35
# arch §6, Unknown clustering, used by face_process and reprocess. Provisional (D-182).
CLUSTER_THRESHOLD: float | None = 0.50


@dataclass(frozen=True)
class Reference:
    """One accepted face_reference: its subject and its embedding."""

    subject_id: UUID
    embedding: np.ndarray


@dataclass(frozen=True)
class Match:
    subject_id: UUID
    # Cosine similarity to that subject's closest reference.
    similarity: float


@dataclass(frozen=True)
class ClusterFace:
    """An unmatched face already in an Unknown cluster: its cluster_id and its embedding."""

    cluster_id: UUID
    embedding: np.ndarray


def match(
    faces: Sequence[np.ndarray], references: Sequence[Reference], threshold: float | None
) -> list[Match | None]:
    """For each face, the subject whose closest reference is most similar, when that similarity
    is at least `threshold`. None for every face while there is no threshold (D-104)."""
    if threshold is None or not references or not faces:
        return [None] * len(faces)
    similarity = _unit(faces) @ _unit([r.embedding for r in references]).T
    results: list[Match | None] = []
    for row in similarity:
        best = int(np.argmax(row))
        # Rounding can put a face compared with its own photo a hair above 1, and
        # face_similarity_check refuses that, so the photo would never publish.
        score = min(1.0, float(row[best]))
        results.append(Match(references[best].subject_id, score) if score >= threshold else None)
    return results


def match_all(
    faces: Sequence[np.ndarray], references: Sequence[Reference], threshold: float | None
) -> list[list[Match]]:
    """For each face, every distinct subject with at least one reference at or above `threshold`,
    carrying that subject's highest similarity. Ordered by descending similarity then by subject id
    string so equal scores break deterministically across reference orderings (D-212)."""
    if threshold is None or not references or not faces:
        return [[] for _ in faces]
    similarity = _unit(faces) @ _unit([r.embedding for r in references]).T
    results: list[list[Match]] = []
    for row in similarity:
        best_by_subject: dict[UUID, float] = {}
        for ref, raw in zip(references, row, strict=True):
            score = min(1.0, float(raw))
            if score >= threshold:
                prev = best_by_subject.get(ref.subject_id)
                if prev is None or score > prev:
                    best_by_subject[ref.subject_id] = score
        ordered = sorted(best_by_subject.items(), key=lambda item: (-item[1], str(item[0])))
        results.append([Match(subject_id, score) for subject_id, score in ordered])
    return results


def cluster(
    faces: Sequence[np.ndarray], existing: Sequence[ClusterFace], threshold: float | None
) -> list[UUID | None]:
    """A cluster_id for each unmatched face: the cluster of the most similar face already
    clustered, when that is at least `threshold`, otherwise a new one. Faces earlier in `faces`
    count as clustered for later ones. None for every face while there is no threshold (D-104,
    D-172)."""
    if threshold is None:
        return [None] * len(faces)
    if not faces:
        return []
    # One matrix for the clusters already stored and one product for every new face. Building the
    # matrix again for each face made a photo cost faces x stored faces.
    vectors = _unit(faces)
    stored = vectors @ _unit([m.embedding for m in existing]).T if existing else None
    results: list[UUID | None] = []
    for i, vector in enumerate(vectors):
        chosen: UUID | None = None
        score = -np.inf
        if stored is not None:
            best = int(np.argmax(stored[i]))
            score, chosen = float(stored[i, best]), existing[best].cluster_id
        if i:
            # The photo's earlier faces come after every stored one, so an equal score keeps the
            # stored cluster.
            row = vectors[:i] @ vector
            best = int(np.argmax(row))
            if float(row[best]) > score:
                score, chosen = float(row[best]), results[best]
        results.append(chosen if score >= threshold else uuid4())
    return results


def _unit(vectors: Sequence[np.ndarray]) -> np.ndarray:
    matrix = np.asarray(vectors, np.float32).reshape(len(vectors), -1)
    return matrix / np.linalg.norm(matrix, axis=1, keepdims=True)
