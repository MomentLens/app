-- S-41: database privilege hardening, FK indexes, media/dnp/blur/cover integrity checks, cover
-- blur columns and enqueue function, Admin-only Unknown cluster filter, Venue QR 5-minute future
-- cap, deleted-event activity dot fix, and startup reprocess/retention helpers
-- (D-110, D-115, D-170, D-184, D-185, D-212, D-213, arch §1 to §5, root invariants 1, 2, 4, 6,
-- 12, 13 and 14).
--
-- No RLS policy changes: pg_policies in public still holds only event_select_realtime and
-- media_select_realtime, and active_event_role remains the only function anon/authenticated may
-- execute (root invariant 14).

-- 1. Table revokes, default privileges, and pg_net lockdown (backlog #31, root invariant 14).
-- manual_blur_region and health_check missed the explicit write revoke that every other table
-- carries, and Supabase's default privileges for postgres granted anon and authenticated every
-- privilege on newly created public tables.
revoke all on table public.manual_blur_region from anon, authenticated;
grant select on table public.manual_blur_region to anon, authenticated;
grant select, insert, update, delete on table public.manual_blur_region to service_role;

revoke all on table public.health_check from anon, authenticated;
grant select on table public.health_check to anon, authenticated;
grant select, insert, update, delete on table public.health_check to service_role;

alter default privileges in schema public revoke all on tables from anon, authenticated;
alter default privileges in schema public revoke all on sequences from anon, authenticated;
alter default privileges in schema public revoke all on functions from anon, authenticated;
-- Without a schema. Postgres itself gives PUBLIC the right to run a new function, and a default
-- set for one schema can only add rights to that, so `in schema public` here would do nothing.
alter default privileges revoke execute on functions from public;

-- Revoke pg_net outbound HTTP access from the API's role when the net schema is installed. This
-- reaches only what postgres may take back. On the server supabase_admin owns pg_net and granted
-- the rights, so infra/supabase/setup.sh takes them back as supabase_admin and checks.
do $$
begin
  if exists (select 1 from pg_catalog.pg_namespace where nspname = 'net') then
    execute 'revoke usage on schema net from public, anon, authenticated, service_role';
    execute 'revoke execute on all functions in schema net from public, anon, authenticated, service_role';
    if exists (select 1 from pg_catalog.pg_roles where rolname = 'momentlens_api') then
      execute 'revoke usage on schema net from momentlens_api';
      execute 'revoke execute on all functions in schema net from momentlens_api';
    end if;
  end if;
end
$$;

-- 2. Foreign-key and retention indexes (backlog #32, #309 sys-db-11, D-213).
create index if not exists media_uploader_user_id_idx
  on public.media (uploader_user_id);
create index if not exists manual_blur_region_drawn_by_user_id_idx
  on public.manual_blur_region (drawn_by_user_id);
create index if not exists photo_flag_flagged_by_user_id_idx
  on public.photo_flag (flagged_by_user_id);
create index if not exists event_deleted_at_idx
  on public.event (deleted_at) where deleted_at is not null;

-- 3. 2048 px display file keys and worker key / publish CHECK constraints on media and dnp_subject
-- (#309 sys-db-03, Q23, D-213, root invariants 1, 2, 12 and 13).
-- Triggers hold public_key, public_thumb_key and the publish rule, and not CHECK constraints: Postgres
-- checks a constraint on every later update of a row, NOT VALID or not. A photo from before S-40 has
-- keys with no attempt token, so a CHECK would refuse to delete it (delete_media, D-130) or to take it
-- out of the album (D-108), as 20261226083000_s40_clear_client_thumbnails.sql had to repair. The
-- triggers look only at what an update changes. public_display_key is new, so it has no older rows.
alter table public.media
  add column public_display_key text;

comment on column public.media.public_display_key is
  '2048 px public viewer file built by the worker when the photo exceeds 2048 px on its longest edge; null means serve public_key (D-213).';

alter table public.media
  add constraint media_public_display_key_check check (
    public_display_key is null
    or public_display_key ~ ('^' || id::text || '/public_display_v[1-9][0-9]*_[0-9a-f]{12}\.jpg$')
  );

create function public.check_media_worker_keys()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_insert constant boolean := tg_op = 'INSERT';
begin
  if (v_insert or new.public_key is distinct from old.public_key)
    and new.public_key is not null
    and new.public_key <> new.upload_key
    and new.public_key !~ ('^' || new.id::text || '/public_v[1-9][0-9]*_[0-9a-f]{12}\.jpg$')
  then
    raise exception 'media %: public_key % is not a versioned worker key', new.id, new.public_key
      using errcode = 'check_violation', constraint = 'media_public_key_check';
  end if;

  if (v_insert or new.public_thumb_key is distinct from old.public_thumb_key)
    and new.public_thumb_key is not null
    and new.public_thumb_key !~ (
      '^' || new.id::text || '/public_thumb_v[1-9][0-9]*_[0-9a-f]{12}\.webp$'
    )
  then
    raise exception 'media %: public_thumb_key % is not a versioned worker key',
      new.id, new.public_thumb_key
      using errcode = 'check_violation', constraint = 'media_public_thumb_key_check';
  end if;

  -- A photo in the album has both files (root invariant 1). Checked when it enters the album and
  -- when a published photo's files change.
  if new.processed_at is not null
    and (
      v_insert
      or old.processed_at is null
      or new.public_key is distinct from old.public_key
      or new.public_thumb_key is distinct from old.public_thumb_key
      or new.variant_version is distinct from old.variant_version
    )
    and (new.public_key is null or new.public_thumb_key is null or new.variant_version < 1)
  then
    raise exception 'media %: published without its files or a version', new.id
      using errcode = 'check_violation', constraint = 'media_published_keys_check';
  end if;
  return new;
end;
$$;

revoke execute on function public.check_media_worker_keys() from public, anon, authenticated;

create trigger check_media_worker_keys
before insert or update on public.media
for each row execute function public.check_media_worker_keys();

alter table public.dnp_subject
  add column variant_display_key text;

comment on column public.dnp_subject.variant_display_key is
  '2048 px subject viewer file built by the worker when the photo exceeds 2048 px on its longest edge; null means serve variant_key (D-213).';

alter table public.dnp_subject
  add constraint dnp_subject_variant_display_key_check check (
    variant_display_key is null
    or variant_display_key ~ (
      '^' || media_id::text || '/' || subject_id::text || '_display_v[1-9][0-9]*_[0-9a-f]{12}\.jpg$'
    )
  ) not valid,
  add constraint dnp_subject_variant_display_version_check check (
    variant_display_key is null
    or substring(variant_display_key from '_display_v([1-9][0-9]*_[0-9a-f]{12})\.jpg$')
      = substring(variant_key from '_v([1-9][0-9]*_[0-9a-f]{12})\.jpg$')
  ) not valid;

-- 4. Minimum blur region size (backlog #18, D-213 amending D-170).
-- Matches MIN_BLUR_FRACTION = 0.01 in packages/shared-types/src/blur-region.ts. Added NOT VALID so
-- any pre-S-41 dev row stays valid while every new write is refused below 1% on either axis.
alter table public.manual_blur_region
  add constraint manual_blur_region_min_size_check check (
    width >= 0.01 and height >= 0.01
  ) not valid;

-- 5. Event cover blur columns, set_event_cover, and cover-serving reads (Q7, D-213 reopening
-- D-110 and D-115).
-- event.cover_key stays the Admin's uploaded original. cover_process detects faces on it and
-- writes cover_public_key (either cover_key when zero faces are found, or a blurred versioned
-- object at events/{id}/cover_public_v{n}_{attempt}.jpg) and cover_processed_at last.
-- resolve_invite, list_my_events, get_my_event and event_settings return cover_public_key only
-- once cover_processed_at is set, so invite previews never show an unblurred face.
alter table public.event
  add column cover_public_key text,
  add column cover_version integer not null default 0,
  add column cover_processed_at timestamptz;

comment on column public.event.cover_public_key is
  'Blurred cover written by cover_process, or cover_key when no face was detected. Only served once cover_processed_at is set (D-213).';
comment on column public.event.cover_version is
  'Bumped on every cover replacement so a stale cover_process job never overwrites a newer cover (D-213).';
comment on column public.event.cover_processed_at is
  'Written last by cover_process after cover_public_key is in R2 (root invariant 1, D-213).';

alter table public.event
  add constraint event_cover_version_check check (cover_version >= 0),
  add constraint event_cover_public_key_check check (
    cover_public_key is null
    or cover_public_key = cover_key
    or cover_public_key ~ ('^events/' || id::text || '/cover_public_v[1-9][0-9]*_[0-9a-f]{12}\.jpg$')
  ),
  add constraint event_cover_processed_at_check check (
    cover_processed_at is null
    or (cover_key is not null and cover_public_key is not null and cover_version >= 1)
  );

-- Atomically stores a newly uploaded cover key, clears any previous cover_public_key, bumps
-- cover_version, and enqueues cover_process in one transaction (D-95, D-213). An idempotent
-- repeat with the same key leaves cover_version and cover_processed_at alone and enqueues nothing.
-- security definer because pgmq.send writes to the pgmq schema; service_role only.
create function public.set_event_cover(p_event_id uuid, p_cover_key text)
returns table (
  outcome text,
  cover_version integer,
  cover_processed_at timestamptz,
  message_id bigint
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_existing_key text;
  v_existing_version integer;
  v_existing_processed_at timestamptz;
  v_next_version integer;
begin
  if p_cover_key is null or p_cover_key !~ (
    '^events/' || p_event_id::text
    || '/cover_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$'
  ) then
    raise exception 'set_event_cover: cover key % is not this event''s cover key', p_cover_key
      using errcode = '22023';
  end if;

  select e.cover_key, e.cover_version, e.cover_processed_at
  into v_existing_key, v_existing_version, v_existing_processed_at
  from public.event e
  where e.id = p_event_id
    and e.deleted_at is null
  for no key update;
  if not found then
    outcome := 'not_found';
    return next;
    return;
  end if;

  if v_existing_key = p_cover_key then
    outcome := 'unchanged';
    cover_version := v_existing_version;
    cover_processed_at := v_existing_processed_at;
    message_id := null;
    return next;
    return;
  end if;

  update public.event e
  set
    cover_key = p_cover_key,
    cover_public_key = null,
    cover_processed_at = null,
    cover_version = e.cover_version + 1
  where e.id = p_event_id
  returning e.cover_version into v_next_version;

  select pgmq.send(
    'jobs',
    jsonb_build_object(
      'job', 'cover_process',
      'event_id', p_event_id,
      'cover_version', v_next_version
    ),
    0
  )
  into message_id;

  outcome := 'updated';
  cover_version := v_next_version;
  cover_processed_at := null;
  return next;
end;
$$;

revoke execute on function public.set_event_cover(uuid, text) from public, anon, authenticated;
grant execute on function public.set_event_cover(uuid, text) to service_role;

-- resolve_invite, list_my_events, get_my_event and event_settings now return cover_public_key
-- (under the existing cover_key output column) only once cover_processed_at is set (D-213).
-- list_my_events also returns latest_activity_at null for a deleted event (#308 p6-lifecycle-02).

create or replace function public.resolve_invite(p_token text, p_shortcode text, p_user_id uuid)
returns table (
  role text,
  event_id uuid,
  name text,
  cover_key text,
  starts_at timestamptz,
  ends_at timestamptz,
  venue_names text[],
  member_role text,
  member_status text
)
language plpgsql
stable
set search_path = ''
as $$
#variable_conflict use_column
begin
  if num_nonnulls(p_token, p_shortcode) <> 1 then
    raise exception 'Pass exactly one of p_token and p_shortcode'
      using errcode = 'invalid_parameter_value';
  end if;

  return query
    select
      i.role,
      e.id,
      e.name,
      case when e.cover_processed_at is not null then e.cover_public_key end,
      span.starts_at,
      span.ends_at,
      venues.names,
      m.role,
      m.status
    from public.invite i
    join public.event e on e.id = i.event_id
    cross join lateral (
      select min(se.starts_at) as starts_at, max(se.ends_at) as ends_at
      from public.sub_event se
      where se.event_id = e.id
    ) span
    cross join lateral (
      select array_agg(v.name order by v.first_start, v.name, v.id) as names
      from (
        select ve.id, ve.name, min(se.starts_at) as first_start
        from public.venue ve
        join public.sub_event se on se.venue_id = ve.id
        where ve.event_id = e.id
        group by ve.id, ve.name
      ) v
    ) venues
    left join public.membership m on m.event_id = e.id and m.user_id = p_user_id
    where (i.token = p_token or i.shortcode = p_shortcode)
      and i.revoked_at is null
      and e.deleted_at is null
      and e.archived_at is null;
end;
$$;

revoke execute on function public.resolve_invite(text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.resolve_invite(text, text, uuid) to service_role;

create or replace function public.list_my_events(p_user_id uuid)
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
    e.id,
    e.name,
    e.type,
    m.role,
    case when e.cover_processed_at is not null then e.cover_public_key end,
    span.starts_at,
    span.ends_at,
    e.archived_at,
    e.album_open,
    e.deleted_at,
    m.last_viewed_at,
    case when e.deleted_at is null then greatest(photo.latest, request.latest) end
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

create or replace function public.get_my_event(p_event_id uuid, p_user_id uuid)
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
      e.id,
      e.name,
      e.type,
      case when e.cover_processed_at is not null then e.cover_public_key end as cover_key,
      span.starts_at,
      span.ends_at,
      e.archived_at,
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

create or replace function public.event_settings(p_event_id uuid)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select jsonb_build_object(
    'name', e.name,
    'description', e.description,
    'approval_mode', e.approval_mode,
    'cover_key', case when e.cover_processed_at is not null then e.cover_public_key end,
    'pending_count', (
      select count(*)
      from public.membership m
      where m.event_id = e.id and m.status = 'pending'
    ),
    'pending_photographers', coalesce(
      (
        select jsonb_agg(p.full_name order by m.requested_at, m.id)
        from public.membership m
        left join public.profile p on p.user_id = m.user_id
        where m.event_id = e.id and m.status = 'pending' and m.role = 'photographer'
      ),
      '[]'::jsonb
    )
  )
  from public.event e
  where e.id = p_event_id
    and e.deleted_at is null
$$;

revoke execute on function public.event_settings(uuid) from public, anon, authenticated;
grant execute on function public.event_settings(uuid) to service_role;

-- 6. Admin-only Unknown cluster filter in list_album and list_photo_faces (#308 spec-product-02,
-- Q16, D-213, root invariant 4).
create or replace function public.list_album(
  p_event_id uuid,
  p_sub_event_id uuid default null,
  p_uploader_id uuid default null,
  p_after_starts_at timestamptz default null,
  p_after_sub_event_id uuid default null,
  p_after_captured_at timestamptz default null,
  p_after_media_id uuid default null,
  p_limit integer default 50,
  p_viewer_id uuid default null,
  p_person_id uuid default null,
  p_cluster_id uuid default null
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_subject_id uuid;
  v_media jsonb;
  v_section_counts jsonb := null;
begin
  if p_person_id is not null and p_cluster_id is not null then
    raise exception 'list_album takes a person or a cluster, not both'
      using errcode = '22023';
  end if;

  if p_cluster_id is not null then
    if p_viewer_id is null or not exists (
      select 1
      from public.membership m
      where m.event_id = p_event_id
        and m.user_id = p_viewer_id
        and m.status = 'active'
        and m.role = 'admin'
    ) then
      return jsonb_build_object(
        'media', '[]'::jsonb,
        'section_counts', case when p_after_media_id is null then '[]'::jsonb end
      );
    end if;
  end if;

  if p_person_id is not null then
    if p_viewer_id is null then
      raise exception 'list_album needs the viewer to filter by a person'
        using errcode = '22004';
    end if;

    select s.id
    into v_subject_id
    from public.subject s
    where s.user_id = p_person_id
      and not public.face_hidden(s.id, p_event_id, p_viewer_id);

    -- The page a stranger's id gets: no media, and on the first page no sections.
    if v_subject_id is null then
      return jsonb_build_object(
        'media', '[]'::jsonb,
        'section_counts', case when p_after_media_id is null then '[]'::jsonb end
      );
    end if;
  end if;

  -- Section counts only when no cursor was passed (first page)
  if p_after_media_id is null then
    select coalesce(jsonb_agg(jsonb_build_object(
      'sub_event_id', sc.sub_event_id,
      'count', sc.c
    ) order by sc.starts_at asc, sc.sub_event_id asc), '[]'::jsonb)
    into v_section_counts
    from (
      select m.sub_event_id, se.starts_at, count(*)::int as c
      from public.media m
      join public.sub_event se on se.id = m.sub_event_id and se.event_id = m.event_id
      where m.event_id = p_event_id
        and m.processed_at is not null
        and m.deleted_at is null
        and (p_sub_event_id is null or m.sub_event_id = p_sub_event_id)
        and (p_uploader_id is null or m.uploader_user_id = p_uploader_id)
        and (v_subject_id is null or exists (
          select 1 from public.face f
          where f.media_id = m.id
            and f.matched_subject_id = v_subject_id
            and not f.dnp_shared
        ))
        and (p_cluster_id is null or exists (
          select 1 from public.face f
          where f.media_id = m.id
            and f.cluster_id = p_cluster_id
            and f.matched_subject_id is null
            and not f.dnp_shared
        ))
      group by m.sub_event_id, se.starts_at
    ) sc;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'sub_event_id', r.sub_event_id,
    'captured_at', r.captured_at,
    'uploader_user_id', r.uploader_user_id,
    'uploader_name', r.uploader_name,
    'uploader_role', r.uploader_role_at_upload,
    'width', r.width,
    'height', r.height,
    'variant_version', r.variant_version,
    'starts_at', r.starts_at
  ) order by r.starts_at asc, r.sub_event_id asc, r.captured_at desc, r.id desc), '[]'::jsonb)
  into v_media
  from (
    select x.*, p.full_name as uploader_name
    from (
      select m.*, se.starts_at
      from public.sub_event se
      cross join lateral (
        select
          m.id,
          m.sub_event_id,
          m.captured_at,
          m.uploader_user_id,
          m.uploader_role_at_upload,
          m.width,
          m.height,
          m.variant_version
        from public.media m
        where m.event_id = p_event_id
          and m.sub_event_id = se.id
          and m.processed_at is not null
          and m.deleted_at is null
          and (p_uploader_id is null or m.uploader_user_id = p_uploader_id)
          and (v_subject_id is null or exists (
            select 1 from public.face f
            where f.media_id = m.id
              and f.matched_subject_id = v_subject_id
              and not f.dnp_shared
          ))
          and (p_cluster_id is null or exists (
            select 1 from public.face f
            where f.media_id = m.id
              and f.cluster_id = p_cluster_id
              and f.matched_subject_id is null
              and not f.dnp_shared
          ))
          and (
            p_after_media_id is null
            or (se.starts_at, se.id) > (p_after_starts_at, p_after_sub_event_id)
            or (m.captured_at, m.id) < (p_after_captured_at, p_after_media_id)
          )
        order by m.captured_at desc, m.id desc
        limit (p_limit + 1)
      ) m
      where se.event_id = p_event_id
        and (p_sub_event_id is null or se.id = p_sub_event_id)
        and (
          p_after_media_id is null
          or (se.starts_at, se.id) > (p_after_starts_at, p_after_sub_event_id)
          or se.id = p_after_sub_event_id
        )
      order by se.starts_at asc, se.id asc, m.captured_at desc, m.id desc
      limit (p_limit + 1)
    ) x
    left join public.profile p on p.user_id = x.uploader_user_id
  ) r;

  return jsonb_build_object(
    'media', v_media,
    'section_counts', v_section_counts
  );
end;
$$;

revoke execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) to service_role;

create or replace function public.list_photo_faces(p_event_id uuid, p_media_id uuid, p_viewer_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_is_admin boolean;
  v_faces jsonb;
begin
  if p_viewer_id is null then
    raise exception 'list_photo_faces needs the viewer' using errcode = '22004';
  end if;

  if not exists (
    select 1
    from public.media m
    where m.id = p_media_id
      and m.event_id = p_event_id
      and m.processed_at is not null
      and m.deleted_at is null
  ) then
    return null;
  end if;

  v_is_admin := exists (
    select 1
    from public.membership mb
    where mb.event_id = p_event_id
      and mb.user_id = p_viewer_id
      and mb.status = 'active'
      and mb.role = 'admin'
  );

  select coalesce(jsonb_agg(e.entry order by e.first_x asc, e.sort_id asc), '[]'::jsonb)
  into v_faces
  from (
    select
      jsonb_build_object('kind', 'person', 'user_id', s.user_id, 'full_name', p.full_name) as entry,
      min(f.x) as first_x,
      s.user_id as sort_id
    from public.face f
    join public.subject s on s.id = f.matched_subject_id
    join public.membership mb
      on mb.user_id = s.user_id and mb.event_id = p_event_id and mb.status = 'active'
    join public.profile p on p.user_id = s.user_id
    where f.media_id = p_media_id
      and not f.dnp_shared
      and not public.face_hidden(s.id, p_event_id, p_viewer_id)
    group by s.user_id, p.full_name
    union all
    select
      jsonb_build_object('kind', 'unknown', 'cluster_id', f.cluster_id),
      min(f.x),
      f.cluster_id
    from public.face f
    where v_is_admin
      and f.media_id = p_media_id
      and f.matched_subject_id is null
      and f.cluster_id is not null
      and not f.dnp_shared
    group by f.cluster_id
  ) e;

  return jsonb_build_object('faces', v_faces);
end;
$$;

revoke execute on function public.list_photo_faces(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_photo_faces(uuid, uuid, uuid) to service_role;

-- 7. Venue QR 5-minute future cap in start_upload (#308 fu-4-03, Q22, D-213, spec §5.2).
-- Refuses QR scans stamped more than 5 minutes ahead of server time while keeping no past cutoff
-- so an offline guest can still submit a scan days later.
create or replace function public.start_upload(
  p_media_id uuid,
  p_event_id uuid,
  p_sub_event_id uuid,
  p_user_id uuid,
  p_role text,
  p_content_hash text,
  p_captured_at timestamptz,
  p_upload_key text,
  p_upload_thumb_key text,
  p_max_media integer,
  p_max_unfinished integer,
  p_verified_sub_event_ids uuid[] default '{}',
  p_qr_scans jsonb default '[]'::jsonb
)
returns table (outcome text, media_id uuid, upload_key text, upload_thumb_key text)
language plpgsql
set search_path = ''
as $$
#variable_conflict use_column
declare
  v_deleted_at timestamptz;
  v_role text;
  v_admin_verified_at timestamptz;
begin
  select e.deleted_at into v_deleted_at
  from public.event e
  where e.id = p_event_id
  for no key update;
  if not found or v_deleted_at is not null then
    outcome := 'not_found';
    return next;
    return;
  end if;

  select m.role, m.admin_verified_at into v_role, v_admin_verified_at
  from public.membership m
  where m.event_id = p_event_id and m.user_id = p_user_id and m.status = 'active';
  if not found then
    outcome := 'not_member';
    return next;
    return;
  end if;

  insert into public.venue_verification (user_id, sub_event_id, method)
  select p_user_id, se.id, 'gps'
  from public.sub_event se
  where se.event_id = p_event_id and se.id = any(p_verified_sub_event_ids)
  on conflict (user_id, sub_event_id) do nothing;

  insert into public.venue_verification (user_id, sub_event_id, method)
  select p_user_id, selected.id, 'qr'
  from jsonb_to_recordset(p_qr_scans) as scan (
    sub_event_id uuid, venue_id uuid, secret text, recorded_at timestamptz
  )
  join public.venue v
    on v.id = scan.venue_id and v.event_id = p_event_id
    and encode(v.qr_secret, 'hex') = scan.secret
  cross join lateral (
    select se.id
    from public.sub_event se
    where se.event_id = p_event_id and se.venue_id = v.id
      and se.starts_at <= scan.recorded_at and scan.recorded_at < se.ends_at
    order by se.starts_at desc, se.ends_at, se.id
    limit 1
  ) selected
  where selected.id = scan.sub_event_id
    and scan.recorded_at <= now() + interval '5 minutes'
  on conflict (user_id, sub_event_id) do nothing;

  if not exists (
    select 1 from public.sub_event se where se.id = p_sub_event_id and se.event_id = p_event_id
  ) then
    outcome := 'sub_event_missing';
    return next;
    return;
  end if;

  select m.id, m.upload_key, m.upload_thumb_key into media_id, upload_key, upload_thumb_key
  from public.media m
  where m.event_id = p_event_id
    and m.uploader_user_id = p_user_id
    and m.content_hash = p_content_hash
    and m.uploaded_at is null
    and m.deleted_at is null;
  if found then
    outcome := 'resumed';
    return next;
    return;
  end if;

  if exists (
    select 1 from public.media m
    where m.event_id = p_event_id
      and m.content_hash = p_content_hash
      and m.uploaded_at is not null
      and m.deleted_at is null
  ) then
    outcome := 'duplicate';
    return next;
    return;
  end if;

  if v_role not in ('admin', 'photographer') and v_admin_verified_at is null and not exists (
    select 1 from public.venue_verification vv
    where vv.user_id = p_user_id and vv.sub_event_id = p_sub_event_id
  ) then
    outcome := 'unverified';
    return next;
    return;
  end if;

  if (
    select count(*) from public.media m where m.event_id = p_event_id and m.deleted_at is null
  ) >= p_max_media then
    outcome := 'full';
    return next;
    return;
  end if;

  if (
    select count(*) from public.media m
    where m.event_id = p_event_id
      and m.uploader_user_id = p_user_id
      and m.uploaded_at is null
      and m.deleted_at is null
  ) >= p_max_unfinished then
    outcome := 'too_many';
    return next;
    return;
  end if;

  insert into public.media (
    id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at,
    content_hash, upload_key, upload_thumb_key
  )
  values (
    p_media_id, p_event_id, p_sub_event_id, p_user_id, v_role, coalesce(p_captured_at, now()),
    p_content_hash, p_upload_key, p_upload_thumb_key
  );

  outcome := 'created';
  media_id := p_media_id;
  upload_key := p_upload_key;
  upload_thumb_key := p_upload_thumb_key;
  return next;
end;
$$;

revoke execute on function public.start_upload(
  uuid, uuid, uuid, uuid, text, text, timestamptz, text, text, integer, integer, uuid[], jsonb
) from public, anon, authenticated;
grant execute on function public.start_upload(
  uuid, uuid, uuid, uuid, text, text, timestamptz, text, text, integer, integer, uuid[], jsonb
) to service_role;

-- 8. Startup reprocess sweep (p6-account-02) and 14-day deleted-event retention helpers (Q19,
-- D-184, D-185, D-213).

-- Enqueues one reprocess job per live event holding at least one unpublished versioned photo
-- (variant_version > 0 and processed_at is null and deleted_at is null), skipping any event that
-- already has a waiting (read_ct = 0) reprocess message in pgmq.q_jobs. Uses the nil UUID as
-- subject_id so worker logs identify startup sweep messages cleanly.
create function public.enqueue_unpublished_reprocesses()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event_id uuid;
  v_enqueued integer := 0;
begin
  for v_event_id in
    select distinct m.event_id
    from public.media m
    join public.event e on e.id = m.event_id
    where e.deleted_at is null
      and m.deleted_at is null
      and m.processed_at is null
      and m.variant_version > 0
      and not exists (
        select 1
        from pgmq.q_jobs q
        where q.read_ct = 0
          and q.message->>'job' = 'reprocess'
          and q.message->>'event_id' = m.event_id::text
      )
    order by m.event_id
  loop
    perform pgmq.send(
      'jobs',
      jsonb_build_object(
        'job', 'reprocess',
        'subject_id', '00000000-0000-0000-0000-000000000000',
        'event_id', v_event_id
      ),
      0
    );
    v_enqueued := v_enqueued + 1;
  end loop;
  return v_enqueued;
end;
$$;

revoke execute on function public.enqueue_unpublished_reprocesses()
  from public, anon, authenticated;
grant execute on function public.enqueue_unpublished_reprocesses() to service_role;

-- Covers from before this migration were never sent to cover_process, and no reader returns a cover
-- until that job has run. Version 1, so the sweep below picks them up when S-41's worker starts. No
-- job is sent here: an older worker still running would archive it as unknown.
update public.event set cover_version = 1 where cover_key is not null and cover_version = 0;

-- Enqueues cover_process for each live event whose cover has not been through it, skipping one that
-- already has a waiting message for the same version. The worker calls this at startup, so it also
-- retries a cover whose job failed for good.
create function public.enqueue_unprocessed_covers()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_event record;
  v_enqueued integer := 0;
begin
  for v_event in
    select e.id, e.cover_version
    from public.event e
    where e.deleted_at is null
      and e.cover_key is not null
      and e.cover_processed_at is null
      and e.cover_version >= 1
      and not exists (
        select 1
        from pgmq.q_jobs q
        where q.read_ct = 0
          and q.message->>'job' = 'cover_process'
          and q.message->>'event_id' = e.id::text
          and q.message->>'cover_version' = e.cover_version::text
      )
    order by e.id
  loop
    perform pgmq.send(
      'jobs',
      jsonb_build_object(
        'job', 'cover_process',
        'event_id', v_event.id,
        'cover_version', v_event.cover_version
      ),
      0
    );
    v_enqueued := v_enqueued + 1;
  end loop;
  return v_enqueued;
end;
$$;

revoke execute on function public.enqueue_unprocessed_covers() from public, anon, authenticated;
grant execute on function public.enqueue_unprocessed_covers() to service_role;

-- Lists soft-deleted events past D-184's 14-day window (the exact inverse of
-- deleted_event_readable). The worker's startup retention sweep deletes each event's R2 objects
-- first, then calls delete_expired_event(id).
create function public.expired_deleted_events()
returns table (
  id uuid,
  cover_key text,
  cover_public_key text,
  deleted_at timestamptz
)
language sql
stable
security invoker
set search_path = ''
as $$
  select e.id, e.cover_key, e.cover_public_key, e.deleted_at
  from public.event e
  where e.deleted_at is not null
    and now() >= e.deleted_at + interval '14 days'
  order by e.deleted_at asc, e.id asc
$$;

revoke execute on function public.expired_deleted_events() from public, anon, authenticated;
grant execute on function public.expired_deleted_events() to service_role;

-- Hard-deletes one soft-deleted event only when it is past the 14-day window. Active events and
-- deleted events still inside the 14-day window are untouched and answer false. ON DELETE CASCADE
-- removes the event's venues, sub-events, memberships, invites, media, faces, dnp_subject,
-- manual_blur_region, photo_flag, and face_reference rows in the same statement.
create function public.delete_expired_event(p_event_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  delete from public.event e
  where e.id = p_event_id
    and e.deleted_at is not null
    and now() >= e.deleted_at + interval '14 days';
  return found;
end;
$$;

revoke execute on function public.delete_expired_event(uuid) from public, anon, authenticated;
grant execute on function public.delete_expired_event(uuid) to service_role;

-- 9. A new account's name, held to FullName in packages/shared-types (D-109, D-213). The app calls
-- Auth directly to sign up, so this trigger is the only check the server makes. It refuses control
-- characters, and a name with nothing visible in it: the list is isInvisibleCodePoint's in text.ts.
-- Not a CHECK on profile, which would refuse every later update of an older row, a push toggle's too.
create or replace function public.create_profile_for_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  signup_name jsonb := new.raw_user_meta_data -> 'full_name';
  v_name text;
begin
  if signup_name is null or pg_catalog.jsonb_typeof(signup_name) <> 'string' then
    raise exception 'signup metadata needs full_name as a string'
      using errcode = 'check_violation';
  end if;
  v_name := public.trim_whitespace(signup_name #>> '{}');
  if v_name ~ '[\u0001-\u001F\u007F-\u009F]'
    or v_name !~ (
      '[^\u0001-\u0020\u007F-\u00A0\u00AD\u034F\u061C\u115F\u1160\u1680\u17B4\u17B5'
      || '\u180B-\u180E\u2000-\u200F\u2028-\u202F\u205F-\u206F\u3000\u3164\uFE00-\uFE0F'
      || '\uFEFF\uFFA0\uFFF0-\uFFFF\U000E0000-\U000E01EF]'
    )
  then
    raise exception 'signup full_name has control characters or nothing visible'
      using errcode = 'check_violation';
  end if;
  insert into public.profile (user_id, full_name) values (new.id, v_name);
  return new;
end;
$$;
