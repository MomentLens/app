-- S-41 (p5-regions-02, arch:manual_blur_region): a photo has at most one blur_region message that no
-- worker has read. Each region added or removed sent its own, and each one rebuilds every file of the
-- photo, so one member drawing many regions held up everybody's uploads on the one queue.
--
-- No table, policy or signature changes.

-- Sends a blur_region message for the photo unless one is already waiting, and returns its id, or
-- null when the waiting one will do. The job reads the photo's regions when it runs, so a waiting
-- message covers a region written before the worker reads it.
--
-- The lock makes that certain (root invariant 6). pgmq.read takes a message FOR UPDATE SKIP LOCKED, so
-- while this transaction holds the waiting message no worker can read it, and one that reads it
-- afterwards sees this transaction's region. Without the lock a worker could read the message and the
-- regions between this check and the commit, and the new region would never be blurred. A message a
-- worker is reading now is skipped here, and one it has read has read_ct above 0. Both may already
-- have missed the region, so a new message goes out.
create function public.enqueue_blur_region(p_media_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_message_id bigint;
begin
  perform 1 from pgmq.q_jobs q
  where q.read_ct = 0
    and q.message->>'job' = 'blur_region'
    and q.message->>'media_id' = p_media_id::text
  limit 1
  for update skip locked;
  if found then
    return null;
  end if;

  -- The integer delay picks one of pgmq's three-argument overloads, as in complete_upload.
  select pgmq.send('jobs', jsonb_build_object('job', 'blur_region', 'media_id', p_media_id), 0)
  into v_message_id;
  return v_message_id;
end;
$$;

-- Only the two functions below call it, as their owner.
revoke execute on function public.enqueue_blur_region(uuid)
  from public, anon, authenticated, service_role;

-- add_blur_region as 20261127211924_review_queue.sql wrote it, and remove_blur_region as
-- 20261119204755_manual_blur_region.sql did, each sending through enqueue_blur_region. message_id is
-- null when a waiting message covers the change. Grants are kept by create or replace.
create or replace function public.add_blur_region(
  p_region_id uuid,
  p_media_id uuid,
  p_user_id uuid,
  p_x double precision,
  p_y double precision,
  p_width double precision,
  p_height double precision
)
returns table (outcome text, role text, message_id bigint)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_event_id uuid;
  v_status text;
  v_existing_media uuid;
  v_existing_drawer uuid;
begin
  -- A photo's event never changes, so it is safe to read before the lock.
  select m.event_id into v_event_id from public.media m where m.id = p_media_id;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  perform 1 from public.event e
  where e.id = v_event_id and e.deleted_at is null
  for share;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  perform 1 from public.media m
  where m.id = p_media_id and m.processed_at is not null and m.deleted_at is null
  for share;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  select mb.role, mb.status into role, v_status
  from public.membership mb
  where mb.event_id = v_event_id and mb.user_id = p_user_id;
  if v_status is distinct from 'active' then
    role := null;
    outcome := 'not_member';
    return next;
    return;
  end if;

  if role = 'photographer' then
    outcome := 'wrong_role';
    return next;
    return;
  end if;

  insert into public.manual_blur_region as r (
    id, media_id, drawn_by_user_id, x, y, width, height, state
  )
  values (
    p_region_id,
    p_media_id,
    p_user_id,
    p_x,
    p_y,
    p_width,
    p_height,
    case when role = 'admin' then 'kept' else 'open' end
  )
  on conflict (id) do nothing;

  if not found then
    select r.media_id, r.drawn_by_user_id into v_existing_media, v_existing_drawer
    from public.manual_blur_region r
    where r.id = p_region_id;
    -- A region deleted between the insert and this read reads as taken, which the phone shows as
    -- a failed save.
    if v_existing_media = p_media_id and v_existing_drawer = p_user_id then
      outcome := 'repeat';
    else
      outcome := 'duplicate';
    end if;
    return next;
    return;
  end if;

  message_id := public.enqueue_blur_region(p_media_id);

  outcome := 'added';
  return next;
end;
$$;

create or replace function public.remove_blur_region(p_region_id uuid, p_user_id uuid)
returns table (outcome text, role text, media_id uuid, message_id bigint)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_event_id uuid;
  v_drawer uuid;
  v_status text;
begin
  -- A region's photo and a photo's event never change, so both are safe to read before the lock.
  select r.media_id, m.event_id into media_id, v_event_id
  from public.manual_blur_region r
  join public.media m on m.id = r.media_id
  where r.id = p_region_id;
  if not found then
    media_id := null;
    outcome := 'not_found';
    return next;
    return;
  end if;

  perform 1 from public.event e
  where e.id = v_event_id and e.deleted_at is null
  for share;
  if not found then
    media_id := null;
    outcome := 'not_found';
    return next;
    return;
  end if;

  perform 1 from public.media m
  where m.id = media_id and m.processed_at is not null and m.deleted_at is null
  for share;
  if not found then
    media_id := null;
    outcome := 'not_found';
    return next;
    return;
  end if;

  select mb.role, mb.status into role, v_status
  from public.membership mb
  where mb.event_id = v_event_id and mb.user_id = p_user_id;
  if v_status is distinct from 'active' then
    role := null;
    media_id := null;
    outcome := 'not_member';
    return next;
    return;
  end if;

  if role = 'photographer' then
    media_id := null;
    outcome := 'wrong_role';
    return next;
    return;
  end if;

  -- Read the drawer and delete in one statement under the row's lock, so two removes of one
  -- region send one message between them.
  delete from public.manual_blur_region r
  where r.id = p_region_id and (role = 'admin' or r.drawn_by_user_id = p_user_id)
  returning r.drawn_by_user_id into v_drawer;
  if not found then
    if exists (select 1 from public.manual_blur_region r where r.id = p_region_id) then
      outcome := 'not_drawer';
    else
      outcome := 'not_found';
    end if;
    media_id := null;
    return next;
    return;
  end if;

  message_id := public.enqueue_blur_region(media_id);

  outcome := 'removed';
  return next;
end;
$$;
