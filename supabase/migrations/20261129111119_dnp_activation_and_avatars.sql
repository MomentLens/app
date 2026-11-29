-- S-29: per-event Do Not Publish activation, last-reference delete guard, event-scoped avatar
-- metadata in the four list RPCs, and dropping the stale subject.dnp_activated_at column
-- (D-31, D-56, D-87, D-129, D-143, D-144, D-172, D-174, D-183, root invariant 8).
--
-- Adds / updates:
-- 1. Drop subject.dnp_activated_at now that S-21 put the column on membership.
-- 2. activate_dnp(p_event_id, p_user_id): locks event FOR SHARE then membership FOR UPDATE,
--    verifies an accepted reference in this event, sets membership.dnp_activated_at, and enqueues
--    one reprocess job. Idempotent on repeat without a second job.
-- 3. delete_face_reference: locks event FOR SHARE then membership FOR UPDATE (matching
--    activate_dnp's lock order) and refuses to delete the last accepted reference while Do Not
--    Publish is active in that event.
-- 4. get_my_event: returns membership.dnp_activated_at for the caller's active membership.
-- 5. list_attendees, list_pending_requests, list_uploaders, list_people: return avatar_key and
--    dnp_active (from membership.dnp_activated_at) so the API's presignAvatar hides DNP avatars
--    from everyone except the owner in that event.

-- 1. Drop the account-wide column superseded by membership.dnp_activated_at (D-129, D-174, D-183).
alter table public.subject drop column dnp_activated_at;

-- 2. Per-event Do Not Publish activation (spec §4.11, D-56, D-87, D-129, D-183).
-- security invoker and callable by service_role only (root invariant 14); enqueue_reprocess is
-- security definer so it writes to pgmq.jobs on behalf of service_role.
create function public.activate_dnp(p_event_id uuid, p_user_id uuid)
returns table (outcome text, dnp_activated_at timestamptz)
language plpgsql
security invoker
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_member_id uuid;
  v_status text;
  v_dnp_activated_at timestamptz;
  v_subject_id uuid;
begin
  -- Archived events allow activation; soft-deleted events do not (D-183).
  perform 1 from public.event e
  where e.id = p_event_id and e.deleted_at is null
  for share;
  if not found then
    outcome := 'not_found';
    dnp_activated_at := null;
    return next;
    return;
  end if;

  -- Same lock order as delete_face_reference (event FOR SHARE -> membership FOR UPDATE) so
  -- concurrent activation and last-reference deletion serialize cleanly without deadlocking.
  select mb.id, mb.status, mb.dnp_activated_at
  into v_member_id, v_status, v_dnp_activated_at
  from public.membership mb
  where mb.event_id = p_event_id and mb.user_id = p_user_id
  for update;
  if not found or v_status is distinct from 'active' then
    outcome := 'not_member';
    dnp_activated_at := null;
    return next;
    return;
  end if;

  if v_dnp_activated_at is not null then
    outcome := 'already_active';
    dnp_activated_at := v_dnp_activated_at;
    return next;
    return;
  end if;

  -- Root invariant 8: block activation unless the caller has an accepted reference in this event.
  select s.id into v_subject_id
  from public.subject s
  where s.user_id = p_user_id
    and exists (
      select 1
      from public.face_reference fr
      where fr.subject_id = s.id
        and fr.event_id = p_event_id
        and fr.status = 'accepted'
    );
  if not found then
    outcome := 'no_accepted_reference';
    dnp_activated_at := null;
    return next;
    return;
  end if;

  update public.membership mb
  set dnp_activated_at = now()
  where mb.id = v_member_id
  returning mb.dnp_activated_at into dnp_activated_at;

  perform public.enqueue_reprocess(v_subject_id, p_event_id);

  outcome := 'activated';
  return next;
end;
$$;

revoke execute on function public.activate_dnp(uuid, uuid) from public, anon, authenticated;
grant execute on function public.activate_dnp(uuid, uuid) to service_role;

-- 3. delete_face_reference with last-accepted-reference protection (root invariant 8, D-172, D-183).
create or replace function public.delete_face_reference(
  p_reference_id uuid,
  p_event_id uuid,
  p_user_id uuid
)
returns table (outcome text, photo_key text)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_status text;
  v_dnp_activated_at timestamptz;
  v_subject_id uuid;
  v_reference_status text;
begin
  perform 1 from public.event e
  where e.id = p_event_id and e.deleted_at is null
  for share;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  select mb.status, mb.dnp_activated_at
  into v_status, v_dnp_activated_at
  from public.membership mb
  where mb.event_id = p_event_id and mb.user_id = p_user_id
  for update;
  if not found or v_status is distinct from 'active' then
    outcome := 'not_member';
    return next;
    return;
  end if;

  select fr.subject_id, fr.status
  into v_subject_id, v_reference_status
  from public.face_reference fr
  join public.subject s on s.id = fr.subject_id
  where fr.id = p_reference_id
    and fr.event_id = p_event_id
    and s.user_id = p_user_id
  for update of fr;
  if not found then
    photo_key := null;
    outcome := 'not_found';
    return next;
    return;
  end if;

  -- Refuse deleting the last accepted reference while Do Not Publish is active in this event.
  if v_dnp_activated_at is not null
    and v_reference_status = 'accepted'
    and not exists (
      select 1
      from public.face_reference other
      where other.subject_id = v_subject_id
        and other.event_id = p_event_id
        and other.status = 'accepted'
        and other.id <> p_reference_id
    )
  then
    photo_key := null;
    outcome := 'last_accepted_reference';
    return next;
    return;
  end if;

  delete from public.face_reference fr
  where fr.id = p_reference_id
  returning fr.photo_key into photo_key;

  -- The faces only this reference matched lose their match, and their blur with it (D-178).
  if v_reference_status = 'accepted' then
    perform public.enqueue_reprocess(v_subject_id, p_event_id);
  end if;

  outcome := 'removed';
  return next;
end;
$$;

revoke execute on function public.delete_face_reference(uuid, uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.delete_face_reference(uuid, uuid, uuid) to service_role;

-- 4. get_my_event with dnp_activated_at (D-129, D-174, D-183).
drop function public.get_my_event(uuid, uuid);

create function public.get_my_event(p_event_id uuid, p_user_id uuid)
returns table (
  deleted boolean,
  role text,
  status text,
  id uuid,
  name text,
  type text,
  cover_key text,
  starts_at timestamptz,
  ends_at timestamptz,
  archived_at timestamptz,
  every_sub_event boolean,
  verified_sub_event_ids uuid[],
  album_open boolean,
  dnp_activated_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    e.deleted_at is not null,
    m.role,
    m.status,
    shown.id,
    shown.name,
    shown.type,
    shown.cover_key,
    shown.starts_at,
    shown.ends_at,
    shown.archived_at,
    shown.every_sub_event,
    shown.verified_sub_event_ids,
    shown.album_open,
    shown.dnp_activated_at
  from public.event e
  left join public.membership m on m.event_id = e.id and m.user_id = p_user_id
  left join lateral (
    select
      e.id, e.name, e.type, e.cover_key, span.starts_at, span.ends_at, e.archived_at,
      m.admin_verified_at is not null or m.role in ('admin', 'photographer') as every_sub_event,
      array (
        select vv.sub_event_id
        from public.venue_verification vv
        join public.sub_event se on se.id = vv.sub_event_id
        where vv.user_id = p_user_id and se.event_id = e.id
        order by vv.sub_event_id
      ) as verified_sub_event_ids,
      e.album_open,
      m.dnp_activated_at
    from (
      select min(se.starts_at) as starts_at, max(se.ends_at) as ends_at
      from public.sub_event se
      where se.event_id = e.id
    ) span
    where m.status = 'active' and e.deleted_at is null
  ) shown on true
  where e.id = p_event_id
$$;

revoke execute on function public.get_my_event(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_my_event(uuid, uuid) to service_role;

-- 5. Upgrade the four avatar-bearing event list RPCs with avatar_key and dnp_active (D-183).
create or replace function public.list_attendees(
  p_event_id uuid, p_actor_id uuid, p_search text, p_role text,
  p_after_name text, p_after_user_id uuid,
  p_sub_event_id uuid default null, p_check_in text default null
)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_actor public.membership%rowtype;
  v_attendees jsonb;
begin
  if not exists (select 1 from public.event e where e.id = p_event_id and e.deleted_at is null) then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  select * into v_actor from public.membership m
  where m.event_id = p_event_id and m.user_id = p_actor_id;
  if not found or v_actor.status <> 'active' then
    return jsonb_build_object('outcome', 'not_member');
  end if;
  if v_actor.role <> 'admin' then
    return jsonb_build_object('outcome', 'wrong_role');
  end if;
  if p_search is null or (p_role is not null and p_role not in ('admin', 'guest', 'photographer'))
    or num_nonnulls(p_after_name, p_after_user_id) = 1
    or (p_check_in is not null and (p_check_in not in ('checked_in', 'not_checked_in')
      or p_sub_event_id is null)) then
    return jsonb_build_object('outcome', 'invalid_request');
  end if;
  if p_sub_event_id is not null and not exists (
    select 1 from public.sub_event se where se.id = p_sub_event_id and se.event_id = p_event_id
  ) then
    return jsonb_build_object('outcome', 'not_found');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'user_id', r.user_id, 'full_name', r.full_name, 'role', r.role,
    'requested_at', r.requested_at, 'access_version', r.access_version::text,
    'avatar_key', r.avatar_key, 'dnp_active', r.dnp_active,
    'every_sub_event', r.every_sub_event,
    'verified_sub_event_ids', array(
      select vv.sub_event_id
      from public.venue_verification vv
      join public.sub_event se on se.id = vv.sub_event_id
      where vv.user_id = r.user_id and se.event_id = p_event_id
      order by vv.sub_event_id
    )
  ) order by r.full_name, r.user_id), '[]'::jsonb) into v_attendees
  from (
    select m.id, m.user_id, p.full_name, m.role, m.requested_at, m.access_version,
      p.avatar_key, (m.dnp_activated_at is not null) as dnp_active,
      m.admin_verified_at is not null or m.role in ('admin', 'photographer') as every_sub_event
    from public.membership m
    join public.profile p on p.user_id = m.user_id
    where m.event_id = p_event_id and m.status = 'active'
      and (p_role is null or m.role = p_role)
      and strpos(lower(p.full_name), lower(p_search)) > 0
      and (p_after_name is null or (p.full_name, m.user_id) > (p_after_name, p_after_user_id))
      and (p_check_in is null or (
        m.admin_verified_at is not null or m.role in ('admin', 'photographer') or exists (
          select 1 from public.venue_verification vv
          where vv.user_id = m.user_id and vv.sub_event_id = p_sub_event_id
        )
      ) = (p_check_in = 'checked_in'))
    order by p.full_name, m.user_id
    limit 51
  ) r;
  return jsonb_build_object('outcome', 'listed', 'attendees', v_attendees);
end;
$$;

revoke execute on function public.list_attendees(uuid, uuid, text, text, text, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.list_attendees(uuid, uuid, text, text, text, uuid, uuid, text)
  to service_role;

create or replace function public.list_pending_requests(
  p_event_id uuid, p_actor_id uuid, p_after_requested_at timestamptz, p_after_user_id uuid
)
returns jsonb language plpgsql stable set search_path = '' as $$
declare
  v_actor public.membership%rowtype;
  v_requests jsonb;
  v_active_guests bigint;
begin
  if not exists (select 1 from public.event e where e.id = p_event_id and e.deleted_at is null) then
    return jsonb_build_object('outcome', 'not_found');
  end if;
  select * into v_actor from public.membership m where m.event_id = p_event_id and m.user_id = p_actor_id;
  if not found or v_actor.status <> 'active' then
    return jsonb_build_object('outcome', 'not_member');
  end if;
  if v_actor.role <> 'admin' then
    return jsonb_build_object('outcome', 'wrong_role');
  end if;
  if num_nonnulls(p_after_requested_at, p_after_user_id) = 1 then
    return jsonb_build_object('outcome', 'invalid_request');
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'user_id', r.user_id, 'full_name', r.full_name, 'role', r.role,
    'requested_at', to_char(r.requested_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    'access_version', r.access_version::text,
    'avatar_key', r.avatar_key, 'dnp_active', r.dnp_active
  ) order by r.requested_at, r.user_id), '[]'::jsonb) into v_requests
  from (
    select m.id, m.user_id, p.full_name, m.role, m.requested_at, m.access_version,
      p.avatar_key, (m.dnp_activated_at is not null) as dnp_active
    from public.membership m
    join public.profile p on p.user_id = m.user_id
    where m.event_id = p_event_id and m.status = 'pending'
      and (p_after_requested_at is null
        or (m.requested_at, m.user_id) > (p_after_requested_at, p_after_user_id))
    order by m.requested_at, m.user_id
    limit 51
  ) r;
  select count(*) into v_active_guests from public.membership m
  where m.event_id = p_event_id and m.role = 'guest' and m.status = 'active';
  return jsonb_build_object(
    'outcome', 'listed', 'requests', v_requests, 'active_guests', v_active_guests
  );
end;
$$;

revoke execute on function public.list_pending_requests(uuid, uuid, timestamptz, uuid)
  from public, anon, authenticated;
grant execute on function public.list_pending_requests(uuid, uuid, timestamptz, uuid)
  to service_role;

create or replace function public.list_uploaders(p_event_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_uploaders jsonb;
begin
  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', r.user_id,
    'full_name', r.full_name,
    'role', r.role,
    'photo_count', r.photo_count,
    'avatar_key', r.avatar_key,
    'dnp_active', r.dnp_active
  ) order by r.photo_count desc, r.full_name asc), '[]'::jsonb)
  into v_uploaders
  from (
    select
      m.user_id,
      p.full_name,
      m.role,
      count(med.id)::int as photo_count,
      p.avatar_key,
      (m.dnp_activated_at is not null) as dnp_active
    from public.membership m
    join public.profile p on p.user_id = m.user_id
    join public.media med on med.uploader_user_id = m.user_id and med.event_id = m.event_id
    where m.event_id = p_event_id
      and m.status = 'active'
      and med.processed_at is not null
      and med.deleted_at is null
    group by m.user_id, p.full_name, m.role, p.avatar_key, m.dnp_activated_at
  ) r;

  return jsonb_build_object('uploaders', v_uploaders);
end;
$$;

revoke execute on function public.list_uploaders(uuid) from public, anon, authenticated;
grant execute on function public.list_uploaders(uuid) to service_role;

create or replace function public.list_people(p_event_id uuid, p_viewer_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_people jsonb;
begin
  if p_viewer_id is null then
    raise exception 'list_people needs the viewer' using errcode = '22004';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'user_id', r.user_id,
    'full_name', r.full_name,
    'photo_count', r.photo_count,
    'avatar_key', r.avatar_key,
    'dnp_active', r.dnp_active
  ) order by r.photo_count desc, r.full_name asc, r.user_id asc), '[]'::jsonb)
  into v_people
  from (
    select
      s.id as subject_id,
      s.user_id,
      p.full_name,
      count(distinct med.id)::int as photo_count,
      p.avatar_key,
      (mb.dnp_activated_at is not null) as dnp_active
    from public.media med
    join public.face f on f.media_id = med.id
    join public.subject s on s.id = f.matched_subject_id
    join public.membership mb on mb.user_id = s.user_id and mb.event_id = med.event_id
    join public.profile p on p.user_id = s.user_id
    where med.event_id = p_event_id
      and med.processed_at is not null
      and med.deleted_at is null
      and mb.status = 'active'
    group by s.id, s.user_id, p.full_name, p.avatar_key, mb.dnp_activated_at
  ) r
  where not public.face_hidden(r.subject_id, p_event_id, p_viewer_id);

  return jsonb_build_object('people', v_people);
end;
$$;

revoke execute on function public.list_people(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_people(uuid, uuid) to service_role;
