-- S-40: privacy and storage integrity constraints and shared-face visibility (D-69, D-103, D-176,
-- D-178, D-212, arch:media, arch:face, arch:dnp_subject, root invariants 2, 4 and 13).
--
-- Adds / updates:
-- 1. public.face.dnp_shared: marks faces matched to two or more Do Not Publish subjects so every
--    file blurs them and matched-subject reads hide them while keeping matched_subject_id set
--    (so shared faces never enter Unknown clusters).
-- 2. public.dnp_subject key and version checks (NOT VALID): require a 12-hex attempt token
--    (_v{n}_{attempt}) on both variant_key and variant_thumb_key and matching version + attempt
--    across the pair, leaving pre-S-40 dev rows valid until rebuilt.
-- 3. public.media.media_public_thumb_not_upload_check (NOT VALID): refuses setting
--    public_thumb_key to upload_thumb_key so client thumbnails are never published.
-- 4. list_album, list_people and list_photo_faces: exclude face.dnp_shared = true rows.
--
-- No RLS policy changes. All three functions stay security invoker and service_role only
-- (root invariant 14).

-- 1. Shared Do Not Publish faces (#305, D-212).
-- No check ties dnp_shared to dnp_subject_id: deleting a subject sets dnp_subject_id to null via
-- ON DELETE SET NULL, and the face stays shared/hidden until reprocessed.
alter table public.face
  add column dnp_shared boolean not null default false;

comment on column public.face.dnp_shared is
  'True when two or more Do Not Publish subjects matched this face at or above the threshold, so it stays blurred in every file and hidden from matched-subject reads (D-212).';

-- 2. Attempt-token checks on dnp_subject (#307, D-212, root invariant 2).
-- Replaced NOT VALID so pre-S-40 dev rows stay valid until rebuilt, while every new write carries
-- a 12 lowercase hex attempt token matching across the full file and its thumbnail.
alter table public.dnp_subject
  drop constraint dnp_subject_variant_key_check,
  drop constraint dnp_subject_variant_thumb_key_check,
  drop constraint dnp_subject_variant_version_check,
  add constraint dnp_subject_variant_key_check check (
    variant_key ~ (
      '^' || media_id::text || '/' || subject_id::text || '_v[1-9][0-9]*_[0-9a-f]{12}\.jpg$'
    )
  ) not valid,
  add constraint dnp_subject_variant_thumb_key_check check (
    variant_thumb_key ~ (
      '^' || media_id::text || '/' || subject_id::text || '_thumb_v[1-9][0-9]*_[0-9a-f]{12}\.webp$'
    )
  ) not valid,
  add constraint dnp_subject_variant_version_check check (
    substring(variant_key from '_v([1-9][0-9]*_[0-9a-f]{12})\.jpg$')
      = substring(variant_thumb_key from '_thumb_v([1-9][0-9]*_[0-9a-f]{12})\.webp$')
  ) not valid;

-- 3. Never publish the client's upload_thumb_key (#304, D-69, D-212, root invariant 13).
-- Added NOT VALID so pre-S-40 dev rows stay valid until rebuilt or wiped.
alter table public.media
  add constraint media_public_thumb_not_upload_check check (
    public_thumb_key is null or public_thumb_key <> upload_thumb_key
  ) not valid;

-- 4. Shared-face read exclusion in list_album, list_people and list_photo_faces (#305, D-176,
-- D-212, root invariant 4).

-- list_album as 20261223050000_album_page_by_section.sql wrote it, excluding dnp_shared faces.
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

-- list_people as 20261129111119_dnp_activation_and_avatars.sql wrote it, excluding dnp_shared.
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
      and not f.dnp_shared
      and mb.status = 'active'
    group by s.id, s.user_id, p.full_name, p.avatar_key, mb.dnp_activated_at
  ) r
  where not public.face_hidden(r.subject_id, p_event_id, p_viewer_id);

  return jsonb_build_object('people', v_people);
end;
$$;

revoke execute on function public.list_people(uuid, uuid) from public, anon, authenticated;
grant execute on function public.list_people(uuid, uuid) to service_role;

-- list_photo_faces as 20261125082442_face_visibility_people.sql wrote it, excluding dnp_shared.
create or replace function public.list_photo_faces(p_event_id uuid, p_media_id uuid, p_viewer_id uuid)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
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
    where f.media_id = p_media_id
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
