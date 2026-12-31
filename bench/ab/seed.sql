-- Made-up accounts, events and photos for S-62, on the throwaway database only (D-219). No real
-- name, photo or key is in here. Prints one line, SEED and a JSON object that names what it made.
--
-- Event 0 is the one that is measured: 150 members, 1,800 shown photos in 4 sub-events and two
-- people with Do Not Publish on. Its member 149 is blocked and 150 is pending. Events 1 to 20 hold
-- 200 photos each and take the pre-flights, so no event nears its cap of 2,000 (D-122).
set session_replication_role = replica;
create temp table u as select i, gen_random_uuid() id from generate_series(1, 1150) i;
insert into auth.users (id, email) select id, id || '@bench.test' from u;
insert into public.profile (user_id, full_name) select id, 'Guest ' || i from u;
insert into public.consent (user_id, policy_version) select id, 1 from u;

create temp table e as select i, gen_random_uuid() id from generate_series(0, 20) i;
insert into public.event (id, name, type, approval_mode, album_open, create_request_id)
select id, 'Event ' || i, 'wedding', 'auto', true, gen_random_uuid() from e;
create temp table v as select e.i, e.id eid, gen_random_uuid() id from e;
insert into public.venue (id, event_id, name, lat, lng) select id, eid, 'Hall', 31.5, 74.3 from v;
create temp table s as
select v.i, v.eid, n, gen_random_uuid() id, v.id vid from v, generate_series(0, 3) n;
insert into public.sub_event (id, event_id, name, starts_at, ends_at, venue_id)
select id, eid, 'Part ' || n, now() - interval '1 day' + n * interval '1 hour', now() + interval '13 days', vid
from s;

insert into public.membership (event_id, user_id, role, status)
select e.id, u.id,
  case u.i when 1 then 'admin' when 2 then 'photographer' else 'guest' end,
  case u.i when 149 then 'blocked' when 150 then 'pending' else 'active' end
from e join u on u.i <= 150
where e.i = 0;
insert into public.membership (event_id, user_id, role, status)
select e.id, u.id, case when u.i = 1 then 'admin' else 'guest' end, 'active'
from e join u on (u.i <= 60 or u.i between 150 + e.i * 40 and 189 + e.i * 40)
where e.i > 0;
insert into public.venue_verification (user_id, sub_event_id, method)
select u.id, s.id, 'gps' from u join s on u.i <= case when s.i = 0 then 148 else 60 end;

create temp table m as
select e.i ei, n, gen_random_uuid() id, e.id eid
from e, lateral generate_series(1, case when e.i = 0 then 1800 else 200 end) n;
insert into public.media (
  id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at, content_hash,
  size_bytes, upload_key, upload_thumb_key, uploaded_at, public_key, public_thumb_key,
  variant_version, width, height, processed_at, change_number
)
select
  m.id, m.eid, s.id, u.id,
  case u.i when 1 then 'admin' when 2 then 'photographer' else 'guest' end,
  -- Three photos in each millisecond-sized step, so paging has to keep the microseconds (D-164).
  date_trunc('second', now()) - interval '20 hours' + (m.n / 3) * interval '7 seconds'
    + (m.n % 3) * interval '101 microseconds',
  encode(sha256(m.id::text::bytea), 'hex'), 4000000,
  m.id || '/upload.jpg', m.id || '/upload_thumb.webp', now(),
  m.id || '/public_v1_0123456789ab.jpg', m.id || '/public_thumb_v1_0123456789ab.webp',
  1, 4000, 3000, now(), m.n
from m join s on s.i = m.ei and s.n = (m.n / 3) % 4 join u on u.i = 1 + m.n % 40;

create temp table sb as select u.i, u.id uid, gen_random_uuid() id from u where u.i in (5, 6);
insert into public.subject (id, user_id) select id, uid from sb;
insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
select m.id, sb.id, m.id || '/' || sb.id || '_v1_0123456789ab.jpg',
  m.id || '/' || sb.id || '_thumb_v1_0123456789ab.webp'
from m, sb
where m.ei = 0 and m.n % 4 = 0;
insert into public.event_change (event_id, last_number)
select e.id, (select max(n) from m where m.ei = e.i) from e;
set session_replication_role = default;

select 'SEED ' || json_build_object(
  'event', (select id from e where i = 0),
  'users', (select json_agg(id order by i) from u where i <= 150),
  'outsider', (select id from u where i = 1149),
  'subEvent', (select id from s where i = 0 and n = 0),
  'others', (
    select json_agg(json_build_object('event', eid, 'subEvent', id) order by i)
    from s where i > 0 and n = 0
  ),
  'dnpMedia', (select json_agg(id) from (select id from m where ei = 0 and n % 4 = 0 order by n desc limit 5) q),
  'firstPage', (
    select json_agg(id) from (
      select m.id from m join public.media x on x.id = m.id
      where m.ei = 0 order by x.captured_at desc, x.id desc limit 50
    ) q
  )
);
