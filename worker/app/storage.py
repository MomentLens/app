"""Storage for the worker: read, write, list and delete objects, build the worker's keys, and tell a
missing file apart from an outage.

On the server a photo's files go to the server's own disk first (app/files.py), and app/copier.py
sends them on to R2. `Storage` hides which of the two holds a file, so no job asks. Without a photo
space, on a laptop, everything is in R2 (D-209).

The loop treats a missing file and an outage differently. A missing upload is archived on its first
try, because a retry cannot bring it back (D-123). An outage costs the try in flight, and the loop
then waits for R2 to answer before it reads the next message, so an outage costs one try, not
three. R2 refusing the worker's key or bucket counts as an outage, so a wrong R2_* value holds the
queue instead of archiving every message it reaches (D-123).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import secrets
from collections.abc import Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from uuid import UUID

import boto3
from botocore.config import Config
from botocore.exceptions import (
    BotoCoreError,
    ClientError,
    HTTPClientError,
    IncompleteReadError,
)
from botocore.exceptions import (
    ConnectionError as BotoConnectionError,
)

from app.config import Settings
from app.files import PhotoSpace

log = logging.getLogger("momentlens.worker.storage")

# How many of the next photos' uploads are fetched while one photo is worked on.
READ_AHEAD = 2
# How many waiting deletions have their files deleted together, this one included. Each photo's
# folder is listed by a call of its own, LISTS_AT_ONCE at a time, which is boto's own limit on
# connections.
DELETE_AHEAD = 100
LISTS_AT_ONCE = 10
# R2's limit on the keys one delete call may name.
KEYS_PER_DELETE = 1000

# Never written. A GET of it answers NoSuchKey while R2 is up and accepts the worker's key and
# bucket, which is all the probe asks. A HEAD would not do: its 404 has no body, so it cannot tell
# NoSuchKey from NoSuchBucket.
PROBE_KEY = "momentlens-worker-probe"

# What R2 answers when the worker's key is wrong or lacks access to the bucket.
_REFUSED = (401, 403)
# A delete call that R2 answers with 200 can still name keys it did not delete, each with a code and
# no status. These are the codes a later try can clear. Any other is the key's own.
_KEY_STATUS = {
    "InternalError": 500,
    "ServiceUnavailable": 503,
    "SlowDown": 503,
    "AccessDenied": 403,
}

# Upload size caps matching packages/shared-types/src/media.ts (D-213).
MAX_PHOTO_BYTES = 40 * 1024 * 1024
MAX_AUX_UPLOAD_BYTES = 10 * 1024 * 1024
_READ_CHUNK_BYTES = 256 * 1024


def new_attempt() -> str:
    """A 12-character lowercase hex attempt token for one worker write pass (arch §3, D-212)."""
    return secrets.token_hex(6)


def public_key(media_id: UUID, version: int, attempt: str) -> str:
    """The public file's key at a variant_version and attempt (arch §3, D-60, D-212).

    The worker's one builder for this key family (root invariant 12). Built as a string with `/`,
    never with os.path or Path, which write `\\` on Windows (D-162).
    """
    return f"{media_id}/public_v{version}_{attempt}.jpg"


def public_thumb_key(media_id: UUID, version: int, attempt: str) -> str:
    """The public thumbnail's key at a variant_version and attempt (arch §3, D-69, D-212)."""
    return f"{media_id}/public_thumb_v{version}_{attempt}.webp"


def public_display_key(media_id: UUID, version: int, attempt: str) -> str:
    """The 2048 px public viewer file's key at a variant_version and attempt (arch §3, D-213)."""
    return f"{media_id}/public_display_v{version}_{attempt}.jpg"


def subject_key(media_id: UUID, subject_id: UUID, version: int, attempt: str) -> str:
    """A Do Not Publish subject's own file at a variant_version and attempt (arch §3, D-57,
    D-60, D-212)."""
    return f"{media_id}/{subject_id}_v{version}_{attempt}.jpg"


def subject_thumb_key(media_id: UUID, subject_id: UUID, version: int, attempt: str) -> str:
    """That subject's own thumbnail at a variant_version and attempt (arch §3, D-69, D-212)."""
    return f"{media_id}/{subject_id}_thumb_v{version}_{attempt}.webp"


def subject_display_key(media_id: UUID, subject_id: UUID, version: int, attempt: str) -> str:
    """That subject's own 2048 px viewer file at a variant_version and attempt (arch §3, D-213)."""
    return f"{media_id}/{subject_id}_display_v{version}_{attempt}.jpg"


def cover_public_key(event_id: UUID, version: int, attempt: str) -> str:
    """A blurred event cover's key at a cover_version and attempt (arch §3, D-213)."""
    return f"events/{event_id}/cover_public_v{version}_{attempt}.jpg"


def event_prefix(event_id: UUID) -> str:
    """Every cover object under one event's folder, for retention and cleanup (arch §3, D-213)."""
    return f"events/{event_id}/"


class HashMismatch(Exception):
    """The uploaded bytes do not match media.content_hash (root invariant 7, D-212)."""


def verify_hash(data: bytes, expected_hash: str, key: str) -> None:
    """Raises HashMismatch when SHA-256 of `data` differs from `expected_hash` (D-212)."""
    actual = hashlib.sha256(data).hexdigest()
    if not hmac.compare_digest(actual, expected_hash):
        raise HashMismatch(
            f"SHA-256 of {key} ({actual[:12]}...) does not match media.content_hash"
            f" ({expected_hash[:12]}...)"
        )


def media_prefix(media_id: UUID) -> str:
    """Every key under one photo, the upload keys included, for media_delete (arch §3, D-130).

    The trailing slash stops at the photo's own folder, so no other photo's keys match, and no
    `users/` or `events/` key does either.
    """
    return f"{media_id}/"


class ObjectMissing(Exception):
    """The key is not in the bucket."""


class ObjectTooLarge(Exception):
    """The object exceeds the worker's byte cap (D-213). Archived on try 1."""


class StorageUnavailable(Exception):
    """R2 did not answer, answered with a 5xx after boto's own retries, or refused the worker's
    key or bucket."""


class PhotoSpaceGone(StorageUnavailable):
    """This server has a photo space and it is not mounted, so a photo's files may be on it, out of
    reach. The loop waits for the disk before it reads again (D-209)."""

    def __init__(self, what: str) -> None:
        super().__init__(f"{what}, and the photo space is not mounted (hb §13.3.3)")


@dataclass(frozen=True)
class StoredObject:
    key: str
    last_modified: datetime | None = None


class Storage:
    def __init__(self, client: Any, bucket: str, space: PhotoSpace | None = None) -> None:
        self._client = client
        self._bucket = bucket
        self._space = space
        # Uploads being fetched ahead of their job, by key.
        self._ahead: dict[str, Future[bytes]] = {}
        self._ahead_pool = ThreadPoolExecutor(READ_AHEAD + 1, thread_name_prefix="r2-ahead")
        # Folders emptied ahead of their job, with how many files each held.
        self._emptied: dict[str, int] = {}
        self._list_pool = ThreadPoolExecutor(LISTS_AT_ONCE, thread_name_prefix="r2-list")

    @classmethod
    def from_settings(cls, settings: Settings) -> Storage:
        """The worker's: the server's disk, when it has a photo space, and R2."""
        space = PhotoSpace(settings.files_dir) if settings.files_dir else None
        return cls._connect(settings, space)

    @classmethod
    def for_r2(cls, settings: Settings) -> Storage:
        """R2 alone, for the copier."""
        return cls._connect(settings, None)

    @classmethod
    def _connect(cls, settings: Settings, space: PhotoSpace | None) -> Storage:
        client = boto3.client(
            "s3",
            endpoint_url=f"https://{settings.r2_account_id}.r2.cloudflarestorage.com",
            aws_access_key_id=settings.r2_access_key_id,
            aws_secret_access_key=settings.r2_secret_access_key,
            config=Config(
                # As apps/api/src/lib/r2.ts: R2 takes region auto, and checksums only where the
                # S3 API requires them.
                region_name="auto",
                signature_version="s3v4",
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                retries={"mode": "standard", "max_attempts": 3},
                connect_timeout=5,
                # The longest R2 may go silent before boto gives up on the try and retries. From
                # the Dubai server on 2026-11-04 the first byte took 0.3 to 1.5 s, and one read
                # that stalled held a photo's job for 32 s at the old 30 s. The limit is between
                # bytes, not for the whole download, so a large photo still has time to arrive.
                read_timeout=10,
            ),
        )
        return cls(client, settings.r2_bucket, space)

    def read_ahead(self, keys: Sequence[str], *, max_bytes: int | None = MAX_PHOTO_BYTES) -> None:
        """Starts fetching this photo's upload and the next ones', and forgets any fetched earlier
        that is no longer wanted, so at most READ_AHEAD photos wait in memory beside this one."""
        wanted = list(keys)[: READ_AHEAD + 1]
        for key in [k for k in self._ahead if k not in wanted]:
            self._ahead.pop(key).cancel()
        for key in wanted:
            if key not in self._ahead:
                self._ahead[key] = self._ahead_pool.submit(self._fetch, key, max_bytes=max_bytes)

    def read(self, key: str, *, max_bytes: int | None = None) -> bytes:
        """The object's bytes. Raises ObjectMissing, ObjectTooLarge, StorageUnavailable, or boto's
        error."""
        ahead = self._ahead.pop(key, None)
        if ahead is not None:
            try:
                data = ahead.result()
                if max_bytes is not None and len(data) > max_bytes:
                    raise ObjectTooLarge(
                        f"{key} is {len(data)} bytes, over the {max_bytes}-byte cap"
                    )
                return data
            except ObjectTooLarge:
                raise
            except Exception:
                # A fetch made ahead costs no try. The one below decides what the failure was.
                log.debug("fetching %s ahead failed, reading it again", key, exc_info=True)
        return self._fetch(key, max_bytes=max_bytes)

    def _on_disk(self, key: str) -> PhotoSpace | None:
        """The photo space, for a key whose file belongs there."""
        return self._space if self._space is not None and self._space.holds(key) else None

    def _fetch(self, key: str, *, max_bytes: int | None = None) -> bytes:
        space = self._on_disk(key)
        if space is None:
            return self._fetch_r2(key, max_bytes=max_bytes)
        data = space.read(key, max_bytes=max_bytes)
        if data is not None:
            if max_bytes is not None and len(data) > max_bytes:
                raise ObjectTooLarge(f"{key} is over the {max_bytes}-byte cap")
            return data
        try:
            return self._fetch_r2(key, max_bytes=max_bytes)
        except ObjectMissing:
            if space.mounted():
                raise
            # It may be waiting on the disk that is not there, so nobody can say it is missing.
            raise PhotoSpaceGone(f"R2 has no {key}") from None

    def _fetch_r2(self, key: str, *, max_bytes: int | None = None) -> bytes:
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=key)
            content_length = response.get("ContentLength")
            with response["Body"] as body:
                if (
                    max_bytes is not None
                    and content_length is not None
                    and int(content_length) > max_bytes
                ):
                    raise ObjectTooLarge(
                        f"{key} is {content_length} bytes, over the {max_bytes}-byte cap"
                    )
                if max_bytes is None:
                    return body.read()
                chunks: list[bytes] = []
                total = 0
                while True:
                    to_read = min(_READ_CHUNK_BYTES, max_bytes - total + 1)
                    chunk = body.read(to_read)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise ObjectTooLarge(
                            f"{key} exceeded the {max_bytes}-byte cap while streaming"
                        )
                    chunks.append(chunk)
                return b"".join(chunks)
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, key) from error

    def put(self, key: str, data: bytes, content_type: str, *, checked: bool = False) -> None:
        """Writes the object, to the server's disk while the copier accepts files there, and to R2
        otherwise. It is stored safely when this returns. `checked` makes R2 compare the bytes it
        got with their MD5. Raises StorageUnavailable, or boto's error."""
        space = self._on_disk(key)
        if space is not None and space.accepting():
            try:
                return space.write(key, data)
            except OSError:
                log.warning("could not write %s to the disk, sending it to R2", key, exc_info=True)
        extra: dict[str, str] = {}
        if checked:
            digest = hashlib.md5(data, usedforsecurity=False).digest()
            extra["ContentMD5"] = base64.b64encode(digest).decode()
        try:
            self._client.put_object(
                Bucket=self._bucket, Key=key, Body=data, ContentType=content_type, **extra
            )
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, key) from error

    def delete(self, key: str) -> None:
        """Deletes the object everywhere. R2 answers a missing key as deleted. Raises
        StorageUnavailable, or boto's error.

        The disk goes first. The copier, when it finds the file gone, deletes what it just sent, so
        a file deleted during its copy comes back on neither store (D-209). With the disk not
        mounted it deletes R2's copy and raises, because the copier would send the disk's later."""
        space = self._on_disk(key)
        gone = space is not None and not space.mounted()
        if space is not None:
            space.delete(key)
        try:
            self._client.delete_object(Bucket=self._bucket, Key=key)
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, key) from error
        if gone:
            raise PhotoSpaceGone(f"{key} left R2 alone")

    def empty(self, prefix: str) -> int:
        """Deletes every object under `prefix`, on the disk and in R2, and returns how many there
        were. Raises StorageUnavailable, or boto's error, when any of them may be left."""
        emptied = self._emptied.pop(prefix, None)
        if emptied is not None:
            return emptied
        keys = self.list(prefix)
        for error in self._delete_all(keys).values():
            raise error
        return len(keys)

    def empty_ahead(self, prefixes: Sequence[str]) -> None:
        """Empties these folders together, for the deletions waiting one behind the other. One photo
        at a time took 0.8 s, nearly all of it waiting for R2 (S-88).

        It forgets every folder emptied earlier that is no longer wanted, so the caller names none
        once another job has run, which may have written a file. A folder that fails costs no try:
        its own job empties it again, and decides what the failure was."""
        wanted = list(dict.fromkeys(prefixes))
        self._emptied = {p: n for p, n in self._emptied.items() if p in wanted}
        # One folder alone is its job's own work, and one emptied already needs none.
        if len(wanted) < 2 or wanted[0] in self._emptied:
            return
        todo = [p for p in wanted if p not in self._emptied]
        listing = {p: self._list_pool.submit(self.list, p) for p in todo}
        found: dict[str, list[str]] = {}
        for prefix, keys in listing.items():
            try:
                found[prefix] = keys.result()
            except Exception:
                log.debug("listing %s ahead failed", prefix, exc_info=True)
        try:
            failed = self._delete_all([key for keys in found.values() for key in keys])
        except Exception:
            log.debug("deleting %d photos' files ahead failed", len(found), exc_info=True)
            return
        for prefix, keys in found.items():
            if not any(key in failed for key in keys):
                self._emptied[prefix] = len(keys)

    def _delete_all(self, keys: Sequence[str]) -> dict[str, Exception]:
        """Deletes the objects everywhere, the disk first, as `delete` does. Returns the error of
        each key that R2 would not delete. Raises when a whole call failed."""
        gone = False
        for key in keys:
            space = self._on_disk(key)
            if space is not None:
                gone = gone or not space.mounted()
                space.delete(key)
        failed: dict[str, Exception] = {}
        for start in range(0, len(keys), KEYS_PER_DELETE):
            batch = keys[start : start + KEYS_PER_DELETE]
            try:
                answer = self._client.delete_objects(
                    Bucket=self._bucket,
                    Delete={"Objects": [{"Key": key} for key in batch], "Quiet": True},
                )
            except (ClientError, BotoCoreError) as error:
                raise _classify(error, f"{len(batch)} keys from {batch[0]}") from error
            for item in answer.get("Errors", []):
                status = _KEY_STATUS.get(item.get("Code", ""), 400)
                error = ClientError(
                    {"Error": item, "ResponseMetadata": {"HTTPStatusCode": status}},
                    "DeleteObjects",
                )
                failed[item["Key"]] = _classify(error, item["Key"])
        if gone:
            raise PhotoSpaceGone(f"{len(keys)} files left R2 alone")
        return failed

    def list_objects(self, prefix: str) -> list[StoredObject]:
        """Every object under `prefix`, once each, on the disk or in R2, with the time its newest
        copy was stored. The disk is read first, so a file the copier moves meanwhile is not missed.
        Raises StorageUnavailable, or boto's error. A list without the disk would be a partial one,
        so it raises when the photo space is not mounted, but for a prefix that is never on it."""
        elsewhere = prefix.startswith(("events/", "users/"))
        if self._space is not None and not elsewhere and not self._space.mounted():
            raise PhotoSpaceGone(f"could not list {prefix or 'every file'}")
        on_disk = self._space.objects(prefix) if self._space is not None else []
        found = {
            f.key: StoredObject(f.key, datetime.fromtimestamp(f.entered, UTC)) for f in on_disk
        }
        for obj in self._list_r2(prefix):
            here = found.get(obj.key)
            if here is None or (obj.last_modified and obj.last_modified > here.last_modified):
                found[obj.key] = obj
        return list(found.values())

    def _list_r2(self, prefix: str) -> list[StoredObject]:
        """Every object under `prefix` in R2, following every page it returns (at most 1,000 per
        page). Raises StorageUnavailable, or boto's error. A truncated
        page with no token raises RuntimeError so callers never act on a partial listing."""
        objects: list[StoredObject] = []
        request: dict[str, str] = {"Bucket": self._bucket, "Prefix": prefix}
        try:
            while True:
                page = self._client.list_objects_v2(**request)
                objects.extend(
                    StoredObject(key=item["Key"], last_modified=item.get("LastModified"))
                    for item in page.get("Contents", [])
                )
                if not page.get("IsTruncated"):
                    return objects
                token = page.get("NextContinuationToken")
                if not token:
                    raise RuntimeError(f"R2 cut the list of {prefix} short with no next page")
                request["ContinuationToken"] = token
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, prefix) from error

    def list(self, prefix: str) -> list[str]:
        """Every key under `prefix`, on the disk or in R2."""
        return [obj.key for obj in self.list_objects(prefix)]

    def disk_ready(self) -> bool:
        """False while this server's photo space is not mounted."""
        return self._space is None or self._space.mounted()

    def reachable(self) -> bool:
        """True when R2 answers the probe with NoSuchKey or the object, so it is up and accepts
        the worker's key and bucket."""
        try:
            response = self._client.get_object(Bucket=self._bucket, Key=PROBE_KEY)
            response["Body"].close()
        except ClientError as error:
            return _code(error) == "NoSuchKey"
        except BotoCoreError:
            return False
        return True


def _status(error: ClientError) -> int:
    return int(error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") or 0)


def _code(error: ClientError) -> str:
    return str(error.response.get("Error", {}).get("Code") or "")


def _classify(error: ClientError | BotoCoreError, key: str) -> Exception:
    if isinstance(error, ClientError):
        status, code = _status(error), _code(error)
        # NoSuchBucket is a 404 too. Only NoSuchKey says the file is missing.
        if code == "NoSuchKey":
            return ObjectMissing(f"no object at {key}")
        if code == "NoSuchBucket" or status in _REFUSED:
            return StorageUnavailable(
                f"R2 refused {key} with {status} {code}. Check the worker's R2_* settings (D-123)"
            )
        if status >= 500:
            return StorageUnavailable(f"R2 answered {status} for {key}")
        return error
    if isinstance(error, BotoConnectionError | HTTPClientError | IncompleteReadError):
        return StorageUnavailable(f"R2 did not answer for {key}: {error}")
    return error
