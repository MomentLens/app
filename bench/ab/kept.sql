-- Kept photo counts, S-62's sixth version (D-220). Run on the throwaway database only, by ab.mjs.
-- If it wins, its slice writes the migration.
--
-- Today list_album's first page and every list_changes count the event's photos again. Here a trigger
-- keeps one number for each sub-event, and the two copies below read it. They have names of their own
-- so every version can share one database. An album filtered by uploader, person or face still counts.

create table public.media_count (
  event_id uuid not null,
  sub_event_id uuid primary key references public.sub_event (id) on delete cascade,
  shown integer not null
);
create index media_count_event_idx on public.media_count (event_id);
grant select on public.media_count to service_role;

insert into public.media_count
select event_id, sub_event_id, count(*)
from public.media
where processed_at is not null and deleted_at is null
group by event_id, sub_event_id;

-- Changes the sub-events in id order, so two photos moving opposite ways cannot lock each other out.
create function public.keep_media_count()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.media_count as mc (event_id, sub_event_id, shown)
  select c.event_id, c.sub_event_id, sum(c.step)
  from (
    select old.event_id, old.sub_event_id, -1 as step
    where tg_op <> 'INSERT' and old.processed_at is not null and old.deleted_at is null
    union all
    select new.event_id, new.sub_event_id, 1
    where tg_op <> 'DELETE' and new.processed_at is not null and new.deleted_at is null
  ) c
  -- Gone already when the whole event is being deleted.
  join public.sub_event se on se.id = c.sub_event_id
  group by c.event_id, c.sub_event_id
  having sum(c.step) <> 0
  order by c.sub_event_id
  on conflict (sub_event_id) do update set shown = mc.shown + excluded.shown;
  return null;
end;
$$;

create trigger keep_media_count_on_insert
after insert on public.media
for each row
when (new.processed_at is not null and new.deleted_at is null)
execute function public.keep_media_count();

create trigger keep_media_count_on_update
after update of processed_at, deleted_at, sub_event_id on public.media
for each row
execute function public.keep_media_count();

create trigger keep_media_count_on_delete
after delete on public.media
for each row
execute function public.keep_media_count();

create function public.list_album_kept(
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
      select k.sub_event_id, se.starts_at, k.shown as c
      from public.media_count k
      join public.sub_event se on se.id = k.sub_event_id
      where k.event_id = p_event_id and k.shown > 0
        and p_uploader_id is null and v_subject_id is null and p_cluster_id is null
        and (p_sub_event_id is null or k.sub_event_id = p_sub_event_id)
      union all
      select m.sub_event_id, se.starts_at, count(*)::int as c
      from public.media m
      join public.sub_event se on se.id = m.sub_event_id and se.event_id = m.event_id
      where (p_uploader_id is not null or v_subject_id is not null or p_cluster_id is not null)
        and m.event_id = p_event_id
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

create function public.list_changes_kept(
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
        select k.sub_event_id, se.starts_at, k.shown as c
      from public.media_count k
      join public.sub_event se on se.id = k.sub_event_id
      where k.event_id = p_event_id and k.shown > 0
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

grant execute on function public.list_album_kept, public.list_changes_kept to service_role;
