-- pg_net sends HTTP requests from inside Postgres, and nothing here uses it. Supabase's webhooks.sql
-- makes it as supabase_admin and lets service_role call it, which is what the API runs as. Only
-- supabase_admin can take that back, so the migration, which runs as postgres, cannot (D-213).
-- setup.sh runs this as supabase_admin on every run, and so does scripts/localdb.mjs.
do $$
declare
  who text;
begin
  if not exists (select from pg_catalog.pg_namespace where nspname = 'net') then
    return;
  end if;
  revoke usage on schema net from public, anon, authenticated, service_role, momentlens_api;
  revoke execute on all functions in schema net
    from public, anon, authenticated, service_role, momentlens_api;
  foreach who in array array['anon', 'authenticated', 'service_role', 'momentlens_api'] loop
    if pg_catalog.has_schema_privilege(who, 'net', 'usage') then
      raise exception '% can still use schema net', who;
    end if;
  end loop;
end
$$;
