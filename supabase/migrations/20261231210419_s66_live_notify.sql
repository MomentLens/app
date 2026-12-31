-- S-66: tells the API what changed, so it can wake open phones over its own sockets (D-192, D-223).
--
-- Three triggers call pg_notify on one channel, momentlens_live, which every API process listens to.
-- Postgres delivers a notice only after the transaction commits, in commit order, and never for one
-- that rolls back, so whoever hears a notice can already read the change.
--
--   {"kind": "media", "eventId", "uploaderId", "changeNumber"}   a photo took a number (D-216)
--   {"kind": "event", "eventId", "deleted"}                      the event's row changed
--   {"kind": "membership", "eventId", "userId"}                  a role or status changed, or the row went
--
-- The ids stay inside the server, which uses them to choose sockets. A phone gets LiveMessage from
-- packages/shared-types, which has none of them.
--
-- No table, column or policy changes (root invariant 14). Realtime's publication, its two policies
-- and signal_photo_unpublished stay until S-67 (D-223).
--
-- The functions are not security definer: any login may call pg_notify, the worker's included. As in
-- signal_photo_unpublished, a notice that fails never undoes the write. That covers pg_notify's own
-- errors. Postgres checks for a full notice queue at commit, where no function can catch it, and the
-- queue fills only when a listener stays in one open transaction for millions of notices.

-- A photo that entered the album, left it or got a new version. number_media_change decides that,
-- before the row is written, and only a new number fires this. So a photo with no processed_at that
-- was never in the album sends nothing (root invariant 1), and a regenerated one does, which is how
-- a new blur reaches open phones (root invariant 2).
create function public.notify_live_media()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  begin
    perform pg_catalog.pg_notify('momentlens_live', jsonb_build_object(
      'kind', 'media',
      'eventId', new.event_id,
      'uploaderId', new.uploader_user_id,
      'changeNumber', new.change_number
    )::text);
  exception when others then
    raise warning 'momentlens_live was not notified of media %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

-- Seed data only: start_upload inserts a photo unprocessed.
create trigger notify_live_media_on_insert
after insert on public.media
for each row
when (new.change_number > 0)
execute function public.notify_live_media();

-- Not `after update of change_number`: that looks at the columns the UPDATE names, and the number is
-- written by a trigger, so it would never fire.
create trigger notify_live_media_on_update
after update on public.media
for each row
when (new.change_number is distinct from old.change_number)
execute function public.notify_live_media();

-- The event's row: its name, cover, album state, archive or deletion. `deleted` is true only for the
-- update that deletes it, which closes the event's sockets (D-185, D-192).
create function public.notify_live_event()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  begin
    perform pg_catalog.pg_notify('momentlens_live', jsonb_build_object(
      'kind', 'event',
      'eventId', new.id,
      'deleted', old.deleted_at is null and new.deleted_at is not null
    )::text);
  exception when others then
    raise warning 'momentlens_live was not notified of event %: %', new.id, sqlerrm;
  end;
  return null;
end;
$$;

create trigger notify_live_event
after update on public.event
for each row
when (old.* is distinct from new.*)
execute function public.notify_live_event();

-- A member removed, blocked, approved or given another role. The API closes the sockets that account
-- holds on that event. An insert sends nothing, because nobody without a row holds a socket.
create function public.notify_live_membership()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  begin
    perform pg_catalog.pg_notify('momentlens_live', jsonb_build_object(
      'kind', 'membership',
      'eventId', old.event_id,
      'userId', old.user_id
    )::text);
  exception when others then
    raise warning 'momentlens_live was not notified of membership %: %', old.id, sqlerrm;
  end;
  return null;
end;
$$;

create trigger notify_live_membership_on_update
after update on public.membership
for each row
when ((old.role, old.status) is distinct from (new.role, new.status))
execute function public.notify_live_membership();

create trigger notify_live_membership_on_delete
after delete on public.membership
for each row
execute function public.notify_live_membership();

revoke execute on function public.notify_live_media()
  from public, anon, authenticated, service_role;
revoke execute on function public.notify_live_event()
  from public, anon, authenticated, service_role;
revoke execute on function public.notify_live_membership()
  from public, anon, authenticated, service_role;
