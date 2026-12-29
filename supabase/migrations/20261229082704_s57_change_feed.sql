-- S-57: the change feed's numbers (D-192, D-216, arch §1, root invariants 1, 2, 4 and 14).
--
-- 1. event_change, one row per event: the last number given to a change of its album.
-- 2. media.change_number, the number of that photo's latest change. 0 means the photo has not
--    entered, left or changed in the album since this migration.
-- 3. Two triggers on media that take the next number.
-- 4. list_album replaced to return the event's number with each page.
-- 5. list_changes, which answers what changed since a number.
--
-- No RLS policy changes. delete_media is not touched: the trigger numbers a deletion too.

-- 1. The counter. Its own table and not a column on `event`: `event` is in the Realtime publication,
-- so every photo would wake every phone's `event` listener, and the worker would lock a photo before
-- the event while delete_media locks the event before the photo (D-216).
-- An event has no row until its first change, and every read takes a missing row as 0.
create table public.event_change (
  event_id uuid primary key references public.event (id) on delete cascade,
  last_number bigint not null check (last_number > 0)
);

comment on table public.event_change is
  'The last number given to a change of the event''s album. Only number_media_change writes it (D-216).';

-- Phones may ask and get no rows, as on every table but media and event (arch §1). The API only
-- reads it, and the triggers write it as the table's owner.
alter table public.event_change enable row level security;
revoke all on table public.event_change from public, anon, authenticated, service_role;
grant select on table public.event_change to anon, authenticated, service_role;

-- 2. The photo's own number. The feed keeps only a photo's latest change, so it never holds more
-- rows than the event has photos.
alter table public.media
  add column change_number bigint not null default 0
  constraint media_change_number_check check (change_number >= 0);

comment on column public.media.change_number is
  'The event''s number for this photo''s latest change: it entered the album, left it, or got a new variant_version in it. 0 before the first (D-216).';

create index media_event_change_idx on public.media (event_id, change_number);

-- 3. The number. The update locks the event's row until this transaction commits, so changes to one
-- event commit in the order of their numbers, and no reader sees a number while a lower one is
-- uncommitted. A sequence would not hold that order.
-- security definer, because neither the API's role nor the worker's login may write event_change.
create function public.number_media_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.event_change as ec (event_id, last_number)
  values (new.event_id, 1)
  on conflict (event_id) do update set last_number = ec.last_number + 1
  returning ec.last_number into new.change_number;
  return new;
end;
$$;

revoke execute on function public.number_media_change()
  from public, anon, authenticated, service_role;

-- A photo is in the album while processed_at is set and deleted_at is not.
-- start_upload inserts a photo unprocessed, so only seed data takes a number here.
create trigger number_media_change_on_insert
before insert on public.media
for each row
when (new.processed_at is not null and new.deleted_at is null)
execute function public.number_media_change();

create trigger number_media_change_on_update
before update on public.media
for each row
when (
  (old.processed_at is not null and old.deleted_at is null)
    is distinct from (new.processed_at is not null and new.deleted_at is null)
  or (
    new.processed_at is not null
    and new.deleted_at is null
    and new.variant_version is distinct from old.variant_version
  )
)
execute function public.number_media_change();

-- 4. list_album as 20261226160000_s41_db_hardening.sql wrote it, with change_number on every answer.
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
  v_change_number bigint;
begin
  -- The function is stable, so this read and the page below see one snapshot: the page holds every
  -- change up to this number and none after it.
  select ec.last_number into v_change_number
  from public.event_change ec
  where ec.event_id = p_event_id;
  v_change_number := coalesce(v_change_number, 0);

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
        'section_counts', case when p_after_media_id is null then '[]'::jsonb end,
        'change_number', v_change_number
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
        'section_counts', case when p_after_media_id is null then '[]'::jsonb end,
        'change_number', v_change_number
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
    'section_counts', v_section_counts,
    'change_number', v_change_number
  );
end;
$$;

revoke execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) to service_role;

-- 5. What changed in the album since p_since, for one viewer.
--
-- The caller checks that the viewer is an active member who may still read the event, as listAlbum
-- does. The function applies the album's own rule: a published photo that is not deleted, and for a
-- Photographer their own photos only, in both lists (D-08).
--
--   change_number   the event's number in this answer's snapshot
--   reset           the caller must load the album again: p_since is above the event's number, or
--                   more than p_limit photos changed
--   changed         photos in the album that entered it or got a new version, as list_album
--                   returns them, without starts_at
--   removed         ids of photos that left it, with no reason
--   section_counts  the whole album's counts when it moved past p_since, otherwise null, and always
--                   null for a Photographer
--
-- A photo that was never published has change_number 0, so it is in neither list, its uploader's
-- included (root invariant 1). Nothing here depends on faces or on Do Not Publish, so every Guest
-- and the Admin get one answer (root invariant 4).
create function public.list_changes(
  p_event_id uuid,
  p_viewer_id uuid,
  p_role text,
  p_since bigint default null,
  p_limit integer default 200
)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  v_own_only boolean;
  v_change_number bigint;
  v_reset boolean := false;
  v_count integer;
  v_changed jsonb := '[]'::jsonb;
  v_removed jsonb := '[]'::jsonb;
  v_section_counts jsonb := null;
begin
  if p_viewer_id is null or p_role is null or p_role not in ('admin', 'guest', 'photographer') then
    raise exception 'list_changes needs the viewer and their role'
      using errcode = '22023';
  end if;
  v_own_only := p_role = 'photographer';

  -- The function is stable, so every read below sees the snapshot this one does.
  select ec.last_number into v_change_number
  from public.event_change ec
  where ec.event_id = p_event_id;
  v_change_number := coalesce(v_change_number, 0);

  if p_since > v_change_number then
    v_reset := true;
  elsif p_since < v_change_number then
    select
      count(*)::int,
      coalesce(jsonb_agg(jsonb_build_object(
        'id', c.id,
        'sub_event_id', c.sub_event_id,
        'captured_at', c.captured_at,
        'uploader_user_id', c.uploader_user_id,
        'uploader_name', p.full_name,
        'uploader_role', c.uploader_role_at_upload,
        'width', c.width,
        'height', c.height,
        'variant_version', c.variant_version
      ) order by c.change_number) filter (where c.shown), '[]'::jsonb),
      coalesce(jsonb_agg(c.id order by c.change_number) filter (where not c.shown), '[]'::jsonb)
    into v_count, v_changed, v_removed
    from (
      select
        m.id,
        m.sub_event_id,
        m.captured_at,
        m.uploader_user_id,
        m.uploader_role_at_upload,
        m.width,
        m.height,
        m.variant_version,
        m.change_number,
        m.processed_at is not null and m.deleted_at is null as shown
      from public.media m
      where m.event_id = p_event_id
        and m.change_number > p_since
        and (not v_own_only or m.uploader_user_id = p_viewer_id)
      order by m.change_number
      limit (p_limit + 1)
    ) c
    -- A left join, as in list_album: a missing profile fails the API's parsing and is not hidden.
    left join public.profile p on p.user_id = c.uploader_user_id;

    if v_count > p_limit then
      v_reset := true;
      v_changed := '[]'::jsonb;
      v_removed := '[]'::jsonb;
    elsif not v_own_only then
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
        group by m.sub_event_id, se.starts_at
      ) sc;
    end if;
  end if;

  return jsonb_build_object(
    'change_number', v_change_number,
    'reset', v_reset,
    'changed', v_changed,
    'removed', v_removed,
    'section_counts', v_section_counts
  );
end;
$$;

revoke execute on function public.list_changes(uuid, uuid, text, bigint, integer)
  from public, anon, authenticated;
grant execute on function public.list_changes(uuid, uuid, text, bigint, integer) to service_role;
