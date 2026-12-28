-- What the worker's own Postgres login, momentlens_worker, may do (D-213, backlog item 7). It used
-- to log in as postgres, which can read and change every table.
--
-- setup.sh makes the login and its password, then runs this file. deploy.sh runs it again before it
-- restarts the worker, so a query that needs a new right gets it from a line added here, in the
-- pull request that adds the query. It is all in one transaction, run as postgres, and it starts by
-- taking every right away, so a line deleted here is a right removed.
--
-- infra/supabase/worker_role_plugin.py runs the worker's SQL tests with these rights and no others,
-- which is how CI notices a query this file does not cover.
--
-- BYPASSRLS because the worker reads every member's photos and there is no RLS policy for it: RLS
-- denies everything but two SELECTs (root invariant 14). The grants below are what limit it.
alter role momentlens_worker login noinherit nocreatedb nocreaterole bypassrls;

revoke all on all tables in schema public, pgmq from momentlens_worker;
revoke all on all functions in schema public, pgmq from momentlens_worker;

-- extensions holds the vector type.
grant usage on schema public, pgmq, extensions to momentlens_worker;

-- The queue. Reading a message updates it, and archiving moves it to a_jobs.
grant select, update, delete on pgmq.q_jobs to momentlens_worker;
grant select, insert on pgmq.a_jobs to momentlens_worker;
grant execute on all functions in schema pgmq to momentlens_worker;

-- Photos. The worker writes what it derived and never the upload's own columns (root invariant 12).
grant select on public.media to momentlens_worker;
grant update (
  width, height, public_key, public_thumb_key, public_display_key, public_thumbhash,
  variant_version, processed_at
) on public.media to momentlens_worker;
grant select, insert, delete on public.face to momentlens_worker;
grant update (matched_subject_id, similarity, cluster_id, dnp_subject_id, dnp_shared)
  on public.face to momentlens_worker;
grant select, insert, delete on public.dnp_subject to momentlens_worker;
-- Drawn by people. media_delete removes them with the photo.
grant select, delete on public.manual_blur_region to momentlens_worker;

-- Reference photos, and who has Do Not Publish on.
grant select on public.face_reference, public.subject to momentlens_worker;
grant update (status, reject_reason, embedding) on public.face_reference to momentlens_worker;
grant select (event_id, user_id, status, dnp_activated_at) on public.membership
  to momentlens_worker;

-- Event covers, and the deletion of an event 14 days after its Admin deleted it.
grant select, delete on public.event to momentlens_worker;
grant update (cover_public_key, cover_processed_at) on public.event to momentlens_worker;
-- The startup sweep keeps every file a row names, avatars included.
grant select (avatar_key) on public.profile to momentlens_worker;

grant execute on function
  -- event's CHECK on its name calls this one, on every update of the row.
  public.trim_whitespace(text),
  public.enqueue_reprocess(uuid, uuid),
  public.enqueue_unpublished_reprocesses(),
  public.enqueue_unprocessed_covers(),
  public.expired_deleted_events(),
  public.delete_expired_event(uuid)
to momentlens_worker;
