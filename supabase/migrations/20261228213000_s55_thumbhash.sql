-- S-55: one thumbhash for each version of a photo, drawn by the app until the image loads (D-191).
--
-- A thumbhash is a base64 code of about 25 bytes that the phone turns into a small blurry picture. The
-- worker makes it from the pixels of the version it describes and writes it in the statement that
-- writes that version's keys (root invariants 2, 6 and 13).
--
-- media.public_thumbhash describes the public version. Realtime sends it with the row, to the people
-- who may see that version anyway. A subject's own version shows their face, so its hash is on
-- dnp_subject, which no phone can read (root invariants 4 and 14, D-57). Null means there is none, and
-- a subject's null is never answered with the public hash.
--
-- An opaque picture gives 17 to 24 bytes, which is 24 to 32 base64 characters, padding included.
alter table public.media
  add column public_thumbhash text,
  add constraint media_public_thumbhash_check check (
    public_thumbhash is null
    or (
      public_thumbhash ~ '^[A-Za-z0-9+/]+={0,2}$'
      and length(public_thumbhash) between 24 and 32
      and length(public_thumbhash) % 4 = 0
    )
  );

comment on column public.media.public_thumbhash is
  'Thumbhash of the public version, base64, written by the worker with public_key. Null when there is none, and once the photo is deleted (S-55, D-130, D-191).';

alter table public.dnp_subject
  add column variant_thumbhash text,
  add constraint dnp_subject_variant_thumbhash_check check (
    variant_thumbhash is null
    or (
      variant_thumbhash ~ '^[A-Za-z0-9+/]+={0,2}$'
      and length(variant_thumbhash) between 24 and 32
      and length(variant_thumbhash) % 4 = 0
    )
  );

comment on column public.dnp_subject.variant_thumbhash is
  'Thumbhash of this subject''s own version, base64, written by the worker with variant_key. Null when there is none; the API never answers it with the public hash (S-55, D-57, D-191).';

-- delete_media, as 20261126213004_delete_media_and_photo_flag.sql wrote it, with one change: it empties
-- public_thumbhash with deleted_at. The row stays for good (D-130), so a small picture of the deleted
-- photo would stay with it, and Realtime would send it with the deletion. A job already running can
-- write the hash back, so the worker's media_delete empties it again. Same signature, so the owner and
-- grants stay.
create or replace function public.delete_media(p_media_id uuid, p_user_id uuid)
returns table (outcome text, deleted_at timestamptz, message_id bigint)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_event_id uuid;
  v_event_deleted_at timestamptz;
  v_role text;
  v_status text;
  v_uploader_user_id uuid;
  v_uploaded_at timestamptz;
  v_deleted_at timestamptz;
begin
  -- A photo's event never changes, so it is safe to read before the lock.
  select m.event_id into v_event_id
  from public.media m
  where m.id = p_media_id;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  -- Lock the event row FOR NO KEY UPDATE, as start_upload, complete_upload and membership writes
  -- do (arch:media). This serializes deletion with membership removal, upload completion and dedup.
  select e.deleted_at into v_event_deleted_at
  from public.event e
  where e.id = v_event_id
  for no key update;
  if not found or v_event_deleted_at is not null then
    outcome := 'not_found';
    return next;
    return;
  end if;

  -- Re-read under the lock and lock the row FOR UPDATE. A duplicate completion may have deleted
  -- the row while this call waited.
  select m.uploader_user_id, m.uploaded_at, m.deleted_at
  into v_uploader_user_id, v_uploaded_at, v_deleted_at
  from public.media m
  where m.id = p_media_id
  for update;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  select mb.role, mb.status into v_role, v_status
  from public.membership mb
  where mb.event_id = v_event_id and mb.user_id = p_user_id;
  if v_status is distinct from 'active' then
    outcome := 'not_member';
    return next;
    return;
  end if;

  if v_uploader_user_id <> p_user_id then
    if v_role = 'admin' then
      if v_uploaded_at is null then
        outcome := 'not_found';
        return next;
        return;
      end if;
    else
      outcome := 'not_uploader';
      return next;
      return;
    end if;
  end if;

  if v_deleted_at is not null then
    outcome := 'deleted';
    deleted_at := v_deleted_at;
    return next;
    return;
  end if;

  update public.media m
  set deleted_at = now(), public_thumbhash = null
  where m.id = p_media_id
  returning m.deleted_at into deleted_at;

  -- The integer delay picks one of pgmq's three-argument overloads, as in complete_upload.
  select pgmq.send('jobs', jsonb_build_object('job', 'media_delete', 'media_id', p_media_id), 0)
  into message_id;

  outcome := 'deleted';
  return next;
end;
$$;
