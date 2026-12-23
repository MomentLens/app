-- The album page reads only the photos it returns (hb §16).
--
-- list_album read, joined and sorted every published photo of the event for each page of 50, so a
-- 2,000-photo event paid for 2,000 rows a page. Now each sub-event's newest photos come off an
-- index in the page's own order, and reading stops at the page's size. The signature, the rows, the
-- order and the cursor are the same as before.
--
-- The index holds only the photos the album shows. media_album_idx held every photo in the same
-- order, and no other query needs it.
create index media_album_shown_idx
on public.media (event_id, sub_event_id, captured_at desc, id desc)
where processed_at is not null and deleted_at is null;

drop index public.media_album_idx;

-- A left join on profile, so a missing profile fails the API's contract parsing with a 500 rather
-- than silently dropping a photo from the page and desyncing section_counts.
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
          where f.media_id = m.id and f.matched_subject_id = v_subject_id
        ))
        and (p_cluster_id is null or exists (
          select 1 from public.face f
          where f.media_id = m.id and f.cluster_id = p_cluster_id and f.matched_subject_id is null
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
            where f.media_id = m.id and f.matched_subject_id = v_subject_id
          ))
          and (p_cluster_id is null or exists (
            select 1 from public.face f
            where f.media_id = m.id and f.cluster_id = p_cluster_id and f.matched_subject_id is null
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

-- `create or replace` keeps the grants, but repeat them so the function stays service_role only on a
-- database where this statement created it.
revoke execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) from public, anon, authenticated;
grant execute on function public.list_album(
  uuid, uuid, uuid, timestamptz, uuid, timestamptz, uuid, integer, uuid, uuid, uuid
) to service_role;

-- The uploader list counted each photo after joining it to its uploader's membership and profile.
-- It now counts first, off an index of the photos the album shows, and joins one row a person.
create index media_uploader_shown_idx
on public.media (event_id, uploader_user_id)
where processed_at is not null and deleted_at is null;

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
    'user_id', m.user_id,
    'full_name', p.full_name,
    'role', m.role,
    'photo_count', c.photo_count,
    'avatar_key', p.avatar_key,
    'dnp_active', m.dnp_activated_at is not null
  ) order by c.photo_count desc, p.full_name asc), '[]'::jsonb)
  into v_uploaders
  from (
    select med.uploader_user_id, count(*)::int as photo_count
    from public.media med
    where med.event_id = p_event_id
      and med.processed_at is not null
      and med.deleted_at is null
    group by med.uploader_user_id
  ) c
  join public.membership m on m.event_id = p_event_id and m.user_id = c.uploader_user_id
  join public.profile p on p.user_id = m.user_id
  where m.status = 'active';

  return jsonb_build_object('uploaders', v_uploaders);
end;
$$;

revoke execute on function public.list_uploaders(uuid) from public, anon, authenticated;
grant execute on function public.list_uploaders(uuid) to service_role;
