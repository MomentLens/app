"""pgmq calls on the worker's one queue, `jobs` (arch §5).

Each function runs one statement on the cursor it is given, so the caller decides whether it
commits alone or inside a transaction (app/db.py). Queue names reach SQL as parameters, except
in `unhide` and `peek`, which name pgmq's table for the queue and check the name first.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from psycopg import Cursor, sql

QUEUE = "jobs"

_QUEUE_NAME = re.compile(r"^[a-z0-9_]{1,47}$")


@dataclass(frozen=True)
class Message:
    msg_id: int
    # pgmq's count of reads, this one included. A try is a read, so a crash counts (D-123).
    read_ct: int
    # The jsonb as psycopg decodes it, not yet checked against any job's message model.
    body: Any


PRIORITY_JOB = "reference_process"


def read(cur: Cursor[Any], queue: str, visibility_timeout_s: int) -> Message | None:
    """Reads the oldest visible `reference_process` message when one exists, otherwise the oldest
    visible message of any job, and hides it for `visibility_timeout_s` (D-213, p5-detect-02)."""
    table = _table(queue)
    cur.execute(
        sql.SQL(
            "with next_priority as ("
            " select msg_id from {table}"
            " where vt <= clock_timestamp() and message->>'job' = %s"
            " order by msg_id asc limit 1 for update skip locked"
            ")"
            " update {table} q"
            " set vt = clock_timestamp() + make_interval(secs => %s),"
            " read_ct = q.read_ct + 1"
            " from next_priority"
            " where q.msg_id = next_priority.msg_id"
            " returning q.msg_id, q.read_ct, q.message"
        ).format(table=table),
        (PRIORITY_JOB, visibility_timeout_s),
    )
    row = cur.fetchone()
    if row is not None:
        return Message(msg_id=row[0], read_ct=row[1], body=row[2])

    cur.execute(
        "select msg_id, read_ct, message from pgmq.read(%s::text, %s::integer, 1::integer)",
        (queue, visibility_timeout_s),
    )
    row = cur.fetchone()
    return None if row is None else Message(msg_id=row[0], read_ct=row[1], body=row[2])


def peek(cur: Cursor[Any], queue: str, after: int, limit: int) -> list[Any]:
    """The bodies of the next messages after `after`, oldest first, without reading them: read_ct
    and vt stay as they are, so a peek never counts as a try (D-123)."""
    cur.execute(
        sql.SQL(
            "select message from {} where msg_id > %s and vt <= clock_timestamp()"
            " order by msg_id limit %s"
        ).format(_table(queue)),
        (after, limit),
    )
    return [row[0] for row in cur.fetchall()]


def delete(cur: Cursor[Any], queue: str, msg_id: int) -> bool:
    cur.execute("select pgmq.delete(%s::text, %s::bigint)", (queue, msg_id))
    row = cur.fetchone()
    return bool(row and row[0])


def archive(cur: Cursor[Any], queue: str, msg_id: int) -> bool:
    cur.execute("select pgmq.archive(%s::text, %s::bigint)", (queue, msg_id))
    row = cur.fetchone()
    return bool(row and row[0])


def make_visible(cur: Cursor[Any], queue: str, msg_id: int) -> None:
    """Makes a message readable now. It is then the oldest visible message again."""
    cur.execute("select msg_id from pgmq.set_vt(%s::text, %s::bigint, 0::integer)", (queue, msg_id))


def unhide(cur: Cursor[Any], queue: str) -> list[int]:
    """Makes every message a stopped worker left hidden readable again, and returns their ids.

    A message with read_ct 0 has never been read, so a future vt there is a delay its sender
    asked for, and it stays.
    """
    cur.execute(
        sql.SQL(
            "update {} set vt = clock_timestamp()"
            " where vt > clock_timestamp() and read_ct > 0"
            " returning msg_id"
        ).format(_table(queue))
    )
    return sorted(row[0] for row in cur.fetchall())


def _table(queue: str) -> sql.Identifier:
    if not _QUEUE_NAME.match(queue):
        raise ValueError(f"not a pgmq queue name: {queue!r}")
    return sql.Identifier("pgmq", f"q_{queue}")
