-- S-31a: the 14-day window after an event is deleted (spec §4.21, spec §5.6, D-184, D-185,
-- arch:event).
--
-- Adds:
-- 1. deleted_event_readable(p_deleted_at, p_role), the window's one definition in SQL.
-- 2. list_my_events, create_event and get_my_event replaced to return deleted_at, and
--    list_my_events and get_my_event to answer a deleted event inside the window.
-- 3. sub_event_schedule replaced to read a deleted event's schedule, for GET
--    /events/{eventId}/sub-events inside the window (D-185).
--
-- POST /events/{eventId}/delete and POST /events/{eventId}/archive write with one update each
-- from the API, filtered on deleted_at is null, and need no function. join_event, start_upload,
-- complete_upload and mutate_attendee are unchanged: each reads deleted_at in the statement that
-- takes the event row's lock, so a delete that commits while one waits is seen once it has the
-- lock. apps/api/tests/integration/rls.test.ts checks the window's edges and the roles.

-- 1. The window (D-185).
-- True for an event that is not deleted, whoever asks. For a deleted event, true only for its
-- Admin and its Guests, and only while now() < deleted_at + 14 days, DELETED_EVENT_WINDOW_DAYS in
-- packages/shared-types. A Photographer gets nothing from the moment of deletion. From day 15 no
-- role does, and the rows stay, because no slice builds the hard delete (D-44).
-- The caller checks that the membership is active; this function sees only its role. The API's
-- readable-member check calls it too, so every windowed read uses this one comparison.
create function public.deleted_event_readable(p_deleted_at timestamptz, p_role text)
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select p_deleted_at is null
    or (p_role in ('admin', 'guest') and now() < p_deleted_at + interval '14 days')
$$;
revoke execute on function public.deleted_event_readable(timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.deleted_event_readable(timestamptz, text) to service_role;

-- 2. list_my_events, create_event and get_my_event, each with deleted_at (D-185).
-- A change of return type needs a new function, so each is dropped and created again. create_event
-- returns list_my_events(...).* under its own column list, so it goes first and comes back after.

drop function public.create_event(uuid, uuid, text, text, text, text, jsonb, jsonb);
drop function public.list_my_events(uuid);

-- list_my_events as 20261013181055_album_toggle_consent.sql wrote it, with deleted_at last. An
-- active membership lists its event while deleted_event_readable holds, so a Guest or the Admin
-- finds a deleted event under Past for 14 days and a Photographer stops seeing it at deletion.
create function public.list_my_events(p_user_id uuid)
returns table (
  id uuid,
  name text,
  type text,
  role text,
  cover_key text,
  starts_at timestamptz,
  ends_at timestamptz,
  archived_at timestamptz,
  album_open boolean,
  deleted_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    e.id, e.name, e.type, m.role, e.cover_key, span.starts_at, span.ends_at, e.archived_at,
    e.album_open, e.deleted_at
  from public.membership m
  join public.event e on e.id = m.event_id
  cross join lateral (
    select min(se.starts_at) as starts_at, max(se.ends_at) as ends_at
    from public.sub_event se
    where se.event_id = e.id
  ) span
  where m.user_id = p_user_id
    and m.status = 'active'
    and public.deleted_event_readable(e.deleted_at, m.role)
$$;
revoke execute on function public.list_my_events(uuid) from public, anon, authenticated;
grant execute on function public.list_my_events(uuid) to service_role;

-- create_event as 20261013181055_album_toggle_consent.sql wrote it, with deleted_at last in its
-- result, which a create always answers null. One other change: the repeat path skips a deleted
-- event. list_my_events now lists a deleted event to its Admin inside the window, and without the
-- filter a repeated create_request_id would answer 'repeated' for an event deleted since, where
-- arch:event answers 404 (D-110, D-114). Its arguments, the rest of its result and every refusal
-- are unchanged.
create function public.create_event(
  p_user_id uuid,
  p_request_id uuid,
  p_name text,
  p_type text,
  p_description text,
  p_approval_mode text,
  p_venues jsonb,
  p_sub_events jsonb
)
returns table (
  outcome text,
  id uuid,
  name text,
  type text,
  role text,
  cover_key text,
  starts_at timestamptz,
  ends_at timestamptz,
  archived_at timestamptz,
  album_open boolean,
  deleted_at timestamptz
)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_event_id uuid := gen_random_uuid();
  v_venue_count integer;
  v_sub_event_count integer;
  v_venue_ids uuid[];
  v_span interval;
  v_existing uuid;
begin
  if jsonb_typeof(p_venues) is distinct from 'array'
    or jsonb_typeof(p_sub_events) is distinct from 'array' then
    raise exception 'p_venues and p_sub_events must be JSON arrays'
      using errcode = 'check_violation';
  end if;
  v_venue_count := jsonb_array_length(p_venues);
  v_sub_event_count := jsonb_array_length(p_sub_events);

  -- MAX_SUB_EVENTS in packages/shared-types (spec §4.17, D-88).
  if v_sub_event_count not between 1 and 15 then
    raise exception 'An event has 1 to 15 sub-events, got %', v_sub_event_count
      using errcode = 'check_violation';
  end if;
  -- Every venue is used by a sub-event, so there are at most as many venues as sub-events.
  if v_venue_count not between 1 and v_sub_event_count then
    raise exception 'An event has 1 to % venues, got %', v_sub_event_count, v_venue_count
      using errcode = 'check_violation';
  end if;
  if exists (
    select 1
    from jsonb_array_elements(p_sub_events) as s (value)
    where ((s.value ->> 'venue_index')::integer between 0 and v_venue_count - 1) is not true
  ) then
    raise exception 'A sub-event names a venue index outside p_venues'
      using errcode = 'check_violation';
  end if;
  -- An unused venue would get a QR that verifies nothing.
  if exists (
    select 1
    from generate_series(0, v_venue_count - 1) as i
    where not exists (
      select 1
      from jsonb_array_elements(p_sub_events) as s (value)
      where (s.value ->> 'venue_index')::integer = i
    )
  ) then
    raise exception 'Every venue must be used by a sub-event'
      using errcode = 'check_violation';
  end if;
  -- MAX_EVENT_SPAN_MS in packages/shared-types: 336 hours, first start to last end (D-110).
  select max((s.value ->> 'ends_at')::timestamptz) - min((s.value ->> 'starts_at')::timestamptz)
  into v_span
  from jsonb_array_elements(p_sub_events) as s (value);
  if v_span > interval '336 hours' then
    raise exception 'An event runs at most 336 hours, got %', v_span
      using errcode = 'check_violation';
  end if;

  v_venue_ids := array(select gen_random_uuid() from generate_series(1, v_venue_count));

  insert into public.event (id, name, type, description, approval_mode, create_request_id)
  values (
    v_event_id,
    p_name,
    p_type,
    nullif(p_description, ''),
    p_approval_mode,
    p_request_id
  )
  on conflict (create_request_id) do nothing;

  if not found then
    select e.id into v_existing from public.event e where e.create_request_id = p_request_id;
    -- The Admin is the creator (D-102), so the Admin row names who made the first request.
    if not exists (
      select 1
      from public.membership m
      where m.event_id = v_existing and m.user_id = p_user_id and m.role = 'admin'
    ) then
      outcome := 'taken';
      return next;
      return;
    end if;
    return query
      select 'repeated'::text, s.*
      from public.list_my_events(p_user_id) as s
      where s.id = v_existing and s.deleted_at is null;
    if not found then
      outcome := 'gone';
      return next;
    end if;
    return;
  end if;

  insert into public.venue (id, event_id, name, lat, lng)
  select
    v_venue_ids[v.ord::integer],
    v_event_id,
    v.value ->> 'name',
    (v.value ->> 'lat')::double precision,
    (v.value ->> 'lng')::double precision
  from jsonb_array_elements(p_venues) with ordinality as v (value, ord);

  insert into public.sub_event
    (event_id, name, description, starts_at, ends_at, venue_id, verification_radius_m)
  select
    v_event_id,
    s.value ->> 'name',
    nullif(s.value ->> 'description', ''),
    (s.value ->> 'starts_at')::timestamptz,
    (s.value ->> 'ends_at')::timestamptz,
    v_venue_ids[(s.value ->> 'venue_index')::integer + 1],
    (s.value ->> 'verification_radius_m')::integer
  from jsonb_array_elements(p_sub_events) as s (value);

  insert into public.membership (event_id, user_id, role, status)
  values (v_event_id, p_user_id, 'admin', 'active');

  -- One live invite per role, made with the event, so no event exists that nobody can join. The
  -- repeat path above returns before this, so a retry issues none (D-115).
  perform public.issue_invite(v_event_id, 'guest');
  perform public.issue_invite(v_event_id, 'photographer');

  return query
    select 'created'::text, s.*
    from public.list_my_events(p_user_id) as s
    where s.id = v_event_id;
end;
$$;

revoke execute on function public.create_event(uuid, uuid, text, text, text, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_event(uuid, uuid, text, text, text, text, jsonb, jsonb)
  to service_role;

-- get_my_event as 20261129111119_dnp_activation_and_avatars.sql wrote it, with deleted_at last.
-- The event's columns, deleted_at among them, are filled when the membership is active and
-- deleted_event_readable holds, and null otherwise, so the API never holds the name or cover key
-- of an event it would refuse. `deleted` is unchanged: the event has deleted_at set, whoever asks.
-- The API answers 200 when the columns are filled, 404 when they are not and `deleted` is true,
-- and 403 for any other caller who is not active (D-118, D-185).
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
  dnp_activated_at timestamptz,
  deleted_at timestamptz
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
    shown.dnp_activated_at,
    shown.deleted_at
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
      m.dnp_activated_at,
      e.deleted_at
    from (
      select min(se.starts_at) as starts_at, max(se.ends_at) as ends_at
      from public.sub_event se
      where se.event_id = e.id
    ) span
    where m.status = 'active' and public.deleted_event_readable(e.deleted_at, m.role)
  ) shown on true
  where e.id = p_event_id
$$;
revoke execute on function public.get_my_event(uuid, uuid) from public, anon, authenticated;
grant execute on function public.get_my_event(uuid, uuid) to service_role;

-- 3. sub_event_schedule as 20261001203656_sub_event_writes.sql wrote it, without the deleted_at
-- filter (D-185). GET /events/{eventId}/sub-events is one of the reads the window opens, and the
-- old filter answered it null, so a Guest inside the window got 404 after the API had let them in.
-- Null now means only that no event has this id. Every caller checks first: GET runs the API's
-- readable-member check, pre-flight runs the active-member check that refuses a deleted event, and
-- add_sub_event, update_sub_event and delete_sub_event refuse a deleted event under the event lock
-- before they read the schedule. `create or replace` keeps the signature, so the grants stand.
create or replace function public.sub_event_schedule(p_event_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select coalesce(
    (
      select jsonb_agg(
        jsonb_build_object(
          'id', se.id,
          'name', se.name,
          'description', se.description,
          'starts_at', se.starts_at,
          'ends_at', se.ends_at,
          'verification_radius_m', se.verification_radius_m,
          'venue', jsonb_build_object('id', v.id, 'name', v.name, 'lat', v.lat, 'lng', v.lng)
        )
        order by se.starts_at, se.ends_at, se.id
      )
      from public.sub_event se
      join public.venue v on v.id = se.venue_id
      where se.event_id = e.id
    ),
    '[]'::jsonb
  )
  from public.event e
  where e.id = p_event_id
$$;
