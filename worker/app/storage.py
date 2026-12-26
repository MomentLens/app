"""R2 for the worker: read, write, list and delete objects, build the worker's keys, and tell a
missing file apart from an outage.

The loop treats the two differently. A missing upload is archived on its first try, because a
retry cannot bring it back (D-123). An outage costs the try in flight, and the loop then waits
for R2 to answer before it reads the next message, so an outage costs one try, not three. R2
refusing the worker's key or bucket counts as an outage, so a wrong R2_* value holds the queue
instead of archiving every message it reaches (D-123).
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import secrets
from collections.abc import Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime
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

log = logging.getLogger("momentlens.worker.storage")

# How many of the next photos' uploads are fetched while one photo is worked on.
READ_AHEAD = 2

# Never written. A GET of it answers NoSuchKey while R2 is up and accepts the worker's key and
# bucket, which is all the probe asks. A HEAD would not do: its 404 has no body, so it cannot tell
# NoSuchKey from NoSuchBucket.
PROBE_KEY = "momentlens-worker-probe"

# What R2 answers when the worker's key is wrong or lacks access to the bucket.
_REFUSED = (401, 403)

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


@dataclass(frozen=True)
class StoredObject:
    key: str
    last_modified: datetime | None = None


class Storage:
    def __init__(self, client: Any, bucket: str) -> None:
        self._client = client
        self._bucket = bucket
        # Uploads being fetched ahead of their job, by key.
        self._ahead: dict[str, Future[bytes]] = {}
        self._ahead_pool = ThreadPoolExecutor(READ_AHEAD + 1, thread_name_prefix="r2-ahead")

    @classmethod
    def from_settings(cls, settings: Settings) -> Storage:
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
        return cls(client, settings.r2_bucket)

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

    def _fetch(self, key: str, *, max_bytes: int | None = None) -> bytes:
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

    def put(self, key: str, data: bytes, content_type: str) -> None:
        """Writes the object. Raises StorageUnavailable, or boto's error."""
        try:
            self._client.put_object(
                Bucket=self._bucket, Key=key, Body=data, ContentType=content_type
            )
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, key) from error

    def delete(self, key: str) -> None:
        """Deletes the object. R2 answers a missing key as deleted. Raises StorageUnavailable, or
        boto's error."""
        try:
            self._client.delete_object(Bucket=self._bucket, Key=key)
        except (ClientError, BotoCoreError) as error:
            raise _classify(error, key) from error

    def list_objects(self, prefix: str) -> list[StoredObject]:
        """Every object under `prefix` with its LastModified timestamp, following every page R2
        returns (at most 1,000 per page). Raises StorageUnavailable, or boto's error. A truncated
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
        """Every key under `prefix`, following each page R2 returns."""
        return [obj.key for obj in self.list_objects(prefix)]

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
