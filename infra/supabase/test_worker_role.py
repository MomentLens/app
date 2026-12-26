"""What the worker's Postgres login may not do (D-213). worker_role_plugin.py checks what it may.

scripts/verify.mjs runs this with the worker's SQL tests, against scripts/localdb.mjs's database.
"""

import os

import psycopg
import pytest

REFUSED = [
    # Accounts, names and invites belong to the API.
    "select email from auth.users",
    "select full_name from public.profile",
    "select token from public.invite",
    "update public.membership set role = 'admin'",
    "update public.membership set dnp_activated_at = null",
    # Upload keys and the hash are the API's to write (root invariants 7 and 12).
    "update public.media set upload_key = 'x'",
    "update public.media set content_hash = 'x'",
    "update public.media set deleted_at = null",
    "insert into public.media (id) values (gen_random_uuid())",
    "delete from public.media",
    "truncate public.face",
    "insert into public.manual_blur_region (media_id) values (gen_random_uuid())",
    "update public.manual_blur_region set width = 0",
    "delete from public.face_reference",
    "update public.event set cover_key = 'x'",
    "select public.list_my_events(gen_random_uuid())",
    "create table public.x (id int)",
    "create role x",
    "set role service_role",
    "set role postgres",
]


@pytest.fixture(scope="module")
def worker():
    # Its own login, so this also shows that the password and LOGIN work.
    with psycopg.connect(os.environ["WORKER_DATABASE_URL"], autocommit=True) as conn:
        yield conn


@pytest.mark.parametrize("query", REFUSED)
def test_the_worker_is_refused(worker, query):
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        worker.execute(query)


def test_rls_hides_no_row_from_the_worker(worker):
    """Without BYPASSRLS every table reads as empty, and the worker would do nothing, silently."""
    row = worker.execute(
        "select rolbypassrls from pg_roles where rolname = current_user"
    ).fetchone()
    assert row == (True,)


def test_the_worker_is_no_administrator(worker):
    row = worker.execute(
        "select rolsuper, rolcreaterole, rolcreatedb from pg_roles where rolname = current_user"
    ).fetchone()
    assert row == (False, False, False)
