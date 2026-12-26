"""A pytest plugin that runs the worker's own queries as momentlens_worker.

    python -m pytest tests/test_dev_sql.py --dev-sql -p worker_role_plugin

The tests log in as an administrator, because they make events and accounts the worker never could.
This switches to momentlens_worker for each statement `app.db.Store` sends and back again after it,
so a query that infra/supabase/worker-role.sql grants no right for fails here and not on the server.
scripts/verify.mjs adds it to the worker-sql check when scripts/localdb.mjs runs the database.
"""

from contextlib import contextmanager

import app.images  # noqa: F401  # Before cv2, as worker/tests/conftest.py does.
import psycopg
from app.db import Store
from psycopg import sql

ROLE = "momentlens_worker"

_statement = Store._statement
_transaction = Store.transaction


def _grant_test_queue(conn, name):
    """Each test makes a queue of its own, so that queue gets the rights `jobs` has."""
    for table, rights in (("q", "select, update, delete"), ("a", "select, insert")):
        conn.execute(
            sql.SQL("grant {} on {} to {}").format(
                sql.SQL(rights), sql.Identifier("pgmq", f"{table}_{name}"), sql.Identifier(ROLE)
            )
        )


@contextmanager
def _as_worker(store):
    conn = store._live()
    if store.queue != "jobs" and not getattr(store, "_worker_rights", False):
        _grant_test_queue(conn, store.queue)
        store._worker_rights = True
    before = conn.execute("select current_user").fetchone()[0]
    conn.execute(sql.SQL("set role {}").format(sql.Identifier(ROLE)))
    try:
        yield
    finally:
        try:
            conn.execute(sql.SQL("set role {}").format(sql.Identifier(before)))
        except psycopg.errors.InFailedSqlTransaction:
            # The rollback that follows a failed statement puts the role back.
            pass


@contextmanager
def statement(self, **options):
    with _as_worker(self), _statement(self, **options) as cur:
        yield cur


@contextmanager
def transaction(self):
    with _as_worker(self), _transaction(self) as tx:
        yield tx


Store._statement = statement
Store.transaction = transaction


def pytest_report_header(config):
    return f"app.db.Store runs as {ROLE}"
