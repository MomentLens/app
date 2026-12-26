-- S-41: tells open albums that a photo was taken down (rc-api-db-02, D-108, D-213).
--
-- Realtime checks the `media` policy against the changed row's new values, and the policy hides a row
-- whose processed_at is null. So when a job's final failure unpublishes a photo, nobody but its
-- uploader hears of it, and an open album keeps showing it. Measured on the dev server on 2026-12-27.
--
-- This broadcasts to the event's channel instead. The channel is public, so the message says only that
-- something changed: no photo id, no uploader, no key. The app answers it by asking the API for the
-- album again, at most once every four seconds. No policy is added (root invariant 14). S-57's change
-- feed replaces it.
--
-- It is not an update of the event's row, which `event`'s policy would deliver. The worker holds the
-- media row's lock here, and delete_media takes the event's lock before the media row's, so the two
-- could deadlock.
create function public.signal_photo_unpublished()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Taking the photo down matters more than telling anybody, so a failed signal never undoes it.
  begin
    perform realtime.send(
      '{}'::jsonb, 'photo_unpublished', 'media:event:' || new.event_id::text, false
    );
  exception when others then
    raise warning 'photo_unpublished was not sent for event %: %', new.event_id, sqlerrm;
  end;
  return null;
end;
$$;

revoke execute on function public.signal_photo_unpublished() from public, anon, authenticated;

create trigger signal_photo_unpublished
after update of processed_at on public.media
for each row
when (old.processed_at is not null and new.processed_at is null and new.deleted_at is null)
execute function public.signal_photo_unpublished();
