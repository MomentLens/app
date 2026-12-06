-- CI's throwaway database (scripts/localdb.mjs, D-197). Runs as supabase_admin on a fresh
-- supabase/postgres:17.6.1.136, the image the dev server runs (infra/supabase/setup.sh), before
-- the migrations. It makes the database look the way GoTrue and setup.sh leave the server's, for
-- the parts the migrations and the tests read. Never run it against the dev or stable project.
--
-- The passwords are for a container that lives for one CI run on loopback. They are not secrets.

-- The logins localdb.mjs and the tests use. The image creates these roles without a usable
-- password; docker/volumes/db/roles.sql sets them on the server.
alter role postgres with login password 'postgres';
alter role supabase_auth_admin with login password 'postgres';

-- The API's login, created by postgres as setup.sh does, so postgres holds ADMIN OPTION on it and
-- the migration ..._api_database_role.sql can grant it service_role.
set role postgres;
create role momentlens_api login noinherit password 'postgres';
reset role;

-- Columns GoTrue's own migrations add to the image's auth.users, which the backfill migration
-- (20260928202314_backfill_profiles.sql) and the stand-in Auth read.
alter table auth.users
  add column if not exists email_confirmed_at timestamptz,
  add column if not exists deleted_at timestamptz,
  add column if not exists is_anonymous boolean not null default false;

-- The image's auth.uid() reads only request.jwt.claim.sub. GoTrue replaces it on its first start
-- with the definitions below, which fall back to the sub inside request.jwt.claims, the setting
-- the tests' SQL client writes (apps/api/tests/support/sql-client.ts). Copied from
-- supabase/auth at v2.197.0 (4eee58f), migrations/20220224000811_update_auth_functions.up.sql and
-- 20220531120530_add_auth_jwt_function.up.sql. A wrong uid() returns null for every signed-in
-- caller and lets every negative test pass (fu-8-02), so supabase/test/shim.test.mjs checks it
-- before the suites run.
create or replace function auth.uid()
returns uuid
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.sub', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')
  )::uuid
$$;

create or replace function auth.role()
returns text
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.role', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')
  )::text
$$;

create or replace function auth.email()
returns text
language sql stable
as $$
  select
  coalesce(
    nullif(current_setting('request.jwt.claim.email', true), ''),
    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email')
  )::text
$$;

create or replace function auth.jwt()
returns jsonb
language sql stable
as $$
  select
    coalesce(
        nullif(current_setting('request.jwt.claim', true), ''),
        nullif(current_setting('request.jwt.claims', true), '')
    )::jsonb
$$;

grant execute on function auth.uid(), auth.role(), auth.email(), auth.jwt()
  to anon, authenticated, service_role;
