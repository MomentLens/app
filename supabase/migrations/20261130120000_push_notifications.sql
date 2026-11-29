-- S-27: push tokens, the admitted ids update_event_settings returns for Approval Alerts, and the
-- two timestamps the Events list's "new since last visit" dot compares (spec §4.16, spec §2.5.10,
-- D-142, D-185, D-186, arch:push_token, arch:membership).
--
-- The API sends every push itself, after the write that caused it commits, from
-- apps/api/src/services/push.ts (D-186). Nothing here sends one. PUT and DELETE
-- /profiles/me/push-token and POST /events/{eventId}/viewed each write with one statement from the
-- API and need no function.

-- 1. push_token (arch:push_token, D-186).
-- Keyed on the token, so a phone's token belongs to one account at a time: a registration upserts
-- on the key and moves the token to the caller. A delete names the caller's user_id as well as the
-- token, so it never deletes another account's row.
-- Expo's documented form is ExponentPushToken[...] or ExpoPushToken[...]. ExpoPushToken in
-- packages/shared-types checks the same pattern and length, and the two have to agree, because a
-- stored token that schema rejects would fail every send to that account.
create table public.push_token (
  expo_push_token text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  updated_at timestamptz not null default now(),
  constraint push_token_pkey primary key (expo_push_token),
  constraint push_token_expo_push_token_check check (
    char_length(expo_push_token) <= 255
    and expo_push_token ~ '^Expo(nent)?PushToken\[[^]]+\]$'
  )
);

-- A send reads every token of each recipient, and deleting an account cascades through this.
create index push_token_user_id_idx on public.push_token (user_id);

comment on table public.push_token is
  'The Expo push token of each signed-in phone, one account per token (D-186). RLS on, no policy: the API reads and writes it with the secret key.';

alter table public.push_token enable row level security;

-- As for consent: anon and authenticated keep SELECT, so a stray query from the app reads empty
-- rows rather than an error (invariant 14), and hold no write privilege.
revoke all on table public.push_token from anon, authenticated;
grant select on table public.push_token to anon, authenticated;

-- 2. update_event_settings, as 20261126204929_reprocess_enqueue.sql wrote it, with
-- admitted_user_ids added after admitted (D-142, D-186). A switch to auto sends an Approval Alert
-- to each person it made active, so the API needs who, and a count cannot say. The array holds
-- the admitted Photographers, then the admitted Guests, and is empty when the call admitted nobody.
-- admitted stays, so the API reads it unchanged, and equals cardinality(admitted_user_ids).
-- A change of return type needs a new function, so it is dropped and created again. Its grants
-- go with the drop and come back below. Its other comments there still hold.
drop function public.update_event_settings(uuid, text, text, text, integer);

create function public.update_event_settings(
  p_event_id uuid,
  p_name text,
  p_description text,
  p_approval_mode text,
  p_max_guests integer
)
returns table (outcome text, admitted integer, admitted_user_ids uuid[], settings jsonb)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_deleted_at timestamptz;
  v_approval_mode text;
  v_photographers uuid[] := '{}';
  v_guests uuid[] := '{}';
  v_active_guests integer;
begin
  if num_nonnulls(p_name, p_description, p_approval_mode) = 0 then
    raise exception 'Pass at least one of p_name, p_description and p_approval_mode'
      using errcode = 'invalid_parameter_value';
  end if;
  if p_max_guests is null or p_max_guests < 0 then
    raise exception 'p_max_guests must be 0 or more, got %', p_max_guests
      using errcode = 'invalid_parameter_value';
  end if;

  -- The lock join_event takes, so the mode read here and the counts below hold until commit.
  select e.deleted_at, e.approval_mode into v_deleted_at, v_approval_mode
  from public.event e
  where e.id = p_event_id
  for no key update;
  if not found or v_deleted_at is not null then
    outcome := 'not_found';
    admitted := 0;
    admitted_user_ids := '{}';
    return next;
    return;
  end if;

  update public.event e
  set
    name = coalesce(p_name, e.name),
    description = case
      when p_description is null then e.description
      else nullif(p_description, '')
    end,
    approval_mode = coalesce(p_approval_mode, e.approval_mode)
  where e.id = p_event_id;

  if p_approval_mode = 'auto' and v_approval_mode = 'manual' then
    with admitted_rows as (
      update public.membership m
      set status = 'active'
      where m.event_id = p_event_id and m.role = 'photographer' and m.status = 'pending'
      returning m.user_id
    )
    select coalesce(array_agg(a.user_id), '{}') into v_photographers from admitted_rows a;

    select count(*) into v_active_guests
    from public.membership m
    where m.event_id = p_event_id and m.role = 'guest' and m.status = 'active';

    -- greatest, because an event can already hold more active Guests than p_max_guests, and a
    -- negative limit is an error.
    with admitted_rows as (
      update public.membership m
      set status = 'active'
      where m.id in (
        select q.id
        from public.membership q
        where q.event_id = p_event_id and q.role = 'guest' and q.status = 'pending'
        order by q.requested_at, q.id
        limit greatest(p_max_guests - v_active_guests, 0)
      )
      returning m.user_id
    )
    select coalesce(array_agg(a.user_id), '{}') into v_guests from admitted_rows a;

    -- A rejoin that waited for approval is matched now, as when the Admin approves it (D-84).
    perform public.enqueue_reprocess(s.id, p_event_id)
    from public.subject s
    where s.user_id = any(v_photographers || v_guests)
      and exists (
        select 1 from public.face_reference fr
        where fr.subject_id = s.id and fr.event_id = p_event_id and fr.status = 'accepted'
      );
  end if;

  outcome := 'updated';
  admitted := cardinality(v_photographers) + cardinality(v_guests);
  admitted_user_ids := v_photographers || v_guests;
  settings := public.event_settings(p_event_id);
  return next;
end;
$$;

revoke execute on function public.update_event_settings(uuid, text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.update_event_settings(uuid, text, text, text, integer)
  to service_role;

-- 3. The dot's two timestamps on list_my_events (spec §2.5.10, D-185, D-186).
-- latest_activity_at is the newest processed_at among the event's photos that are not deleted,
-- counting only the caller's own uploads when the caller is a Photographer, because spec §4.10
-- shows a Photographer nothing else. For the Admin it is the later of that and the newest pending
-- request's requested_at. greatest ignores a null, so an event with no photo and no request
-- answers null. A photo hidden by a flag or by Do Not Publish still counts (D-186's cost).
-- The app lights the dot when latest_activity_at is later than last_viewed_at, or when
-- last_viewed_at is null and latest_activity_at is not.

-- Serves the newest photo per event as one index read, for the Events list's every event.
create index media_event_latest_processed_idx on public.media (event_id, processed_at desc)
  where deleted_at is null and processed_at is not null;

-- create_event returned list_my_events(...).* under its own column list, so widening
-- list_my_events would break it. It is replaced below with the ten columns named, keeping
-- deleted_at and the repeat path's deleted_at is null filter from 20261129204455, so its result
-- is unchanged. A plpgsql body records no dependency, so list_my_events can be dropped first.
drop function public.list_my_events(uuid);

-- list_my_events as 20261129204455_deleted_event_window.sql wrote it, keeping deleted_at and
-- deleted_event_readable, with last_viewed_at and latest_activity_at last. Its comments there
-- still hold.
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
  deleted_at timestamptz,
  last_viewed_at timestamptz,
  latest_activity_at timestamptz
)
language sql
stable
set search_path = ''
as $$
  select
    e.id, e.name, e.type, m.role, e.cover_key, span.starts_at, span.ends_at, e.archived_at,
    e.album_open, e.deleted_at, m.last_viewed_at, greatest(photo.latest, request.latest)
  from public.membership m
  join public.event e on e.id = m.event_id
  cross join lateral (
    select min(se.starts_at) as starts_at, max(se.ends_at) as ends_at
    from public.sub_event se
    where se.event_id = e.id
  ) span
  cross join lateral (
    select max(md.processed_at) as latest
    from public.media md
    where md.event_id = e.id
      and md.deleted_at is null
      and md.processed_at is not null
      and (m.role <> 'photographer' or md.uploader_user_id = p_user_id)
  ) photo
  cross join lateral (
    select max(p.requested_at) as latest
    from public.membership p
    where m.role = 'admin' and p.event_id = e.id and p.status = 'pending'
  ) request
  where m.user_id = p_user_id
    and m.status = 'active'
    and public.deleted_event_readable(e.deleted_at, m.role)
$$;

revoke execute on function public.list_my_events(uuid) from public, anon, authenticated;
grant execute on function public.list_my_events(uuid) to service_role;

-- create_event as 20261129204455_deleted_event_window.sql wrote it, with both return query
-- statements naming list_my_events' first ten columns instead of s.*. Its arguments, result and
-- refusals are unchanged, and its comments there still hold.
create or replace function public.create_event(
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
      select
        'repeated'::text, s.id, s.name, s.type, s.role, s.cover_key, s.starts_at, s.ends_at,
        s.archived_at, s.album_open, s.deleted_at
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
    select
      'created'::text, s.id, s.name, s.type, s.role, s.cover_key, s.starts_at, s.ends_at,
      s.archived_at, s.album_open, s.deleted_at
    from public.list_my_events(p_user_id) as s
    where s.id = v_event_id;
end;
$$;

revoke execute on function public.create_event(uuid, uuid, text, text, text, text, jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.create_event(uuid, uuid, text, text, text, text, jsonb, jsonb)
  to service_role;
