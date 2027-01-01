-- Made-up accounts, events and photos for runtimes.mjs, on the throwaway database only (D-222). No
-- real name, photo or key is in here. It makes at least one row for every list a GET route answers,
-- and more than a page of each list that has pages. Prints one line, SEED and a JSON object that
-- names what it made. Every id is new, so it can run twice, and beside the RLS suite.
--
-- Users: 1 the Admin, 2 the Photographer, 3 a Guest, 4 a Guest with Do Not Publish on, 5 pending,
-- 6 blocked, 7 removed, 8 the Admin of another event only, 9 to 70 Guests, 71 to 130 pending, 131 a
-- Photographer who sent no photo. 500 more Guests come at the end.
begin;
create temp table u as
select i, gen_random_uuid() id,
  -- The API sorts names itself with localeCompare, which each runtime brings its own tables for.
  coalesce((array[
    'Ayesha Khan', 'ayesha khan', 'Áyesha Khan', 'عائشہ خان', 'علی', 'Zoë', 'zoe', 'O’Brien',
    'O''Brien', 'Ali 2', 'Ali 10', 'Ali-2', '李', '🎉 Ali', 'Ünal', 'ı', 'İ', 'I', 'ß', 'ss', 'ñ',
    'ی', 'ي', '"quoted" \ back', '<b>&amp;', '_x'])[i - 8], 'Guest ' || i) as name
from generate_series(1, 131) i;
insert into auth.users (id, email, raw_user_meta_data, email_confirmed_at)
select id, id || '@runtimes.test', jsonb_build_object('full_name', name), now() from u;
insert into public.consent (user_id, policy_version) select id, 1 from u where i <> 9;
update public.profile p set avatar_key = 'users/' || u.id || '/avatar_' || gen_random_uuid() || '.jpg'
from u where u.id = p.user_id and u.i % 3 <> 0;

create temp table e as
select n, gen_random_uuid() id,
  (array['live', 'archived', 'deleted', 'gone', 'other'])[n] as kind
from generate_series(1, 60) n;
insert into public.event (
  id, name, type, description, approval_mode, album_open, create_request_id, archived_at, deleted_at
)
select id, case n when 1 then 'شادی 🎉 "Ali" & Zoë' else 'Event ' || n end, 'wedding',
  case n when 1 then E'Line one\nline two \\ <tag> \u2028 end' end, 'manual', true, gen_random_uuid(),
  case kind when 'archived' then now() end,
  case kind when 'deleted' then now() - interval '3 days' when 'gone' then now() - interval '20 days' end
from e;
update public.event set cover_key = c.key, cover_public_key = c.key, cover_version = 1,
  cover_processed_at = now()
from (select id eid, 'events/' || id || '/cover_' || gen_random_uuid() || '.jpg' as key from e where n = 1) c
where id = c.eid;
create temp table v as select n, id eid, gen_random_uuid() id from e;
insert into public.venue (id, event_id, name, lat, lng)
select id, eid, 'Hall ' || n, 31.520369600000002, 74.35874729999999 from v;
create temp table s as
select v.n, v.eid, p, gen_random_uuid() id, v.id vid from v, generate_series(1, 3) p where v.n <= 5 or p = 1;
-- One part over, one on and one to come. The times carry microseconds.
insert into public.sub_event (id, event_id, name, description, starts_at, ends_at, venue_id, verification_radius_m)
select id, eid, 'Part ' || p, case p when 1 then 'مہندی' end,
  now() + (p - 2) * interval '2 days' - interval '1 hour' - n * interval '1.000001 seconds',
  now() + (p - 2) * interval '2 days' + interval '5 hours', vid, 200
from s;

insert into public.membership (event_id, user_id, role, status, last_viewed_at, dnp_activated_at, admin_verified_at)
select e.id, u.id,
  case u.i when 1 then 'admin' when 2 then 'photographer' when 131 then 'photographer' else 'guest' end,
  case when u.i = 5 or u.i between 71 and 130 then 'pending' when u.i = 6 then 'blocked' when u.i = 7 then 'removed'
    else 'active' end,
  case when u.i % 2 = 1 then now() - interval '1 hour' end,
  case u.i when 4 then now() end, case u.i when 10 then now() end
from e join u on u.i <> 8 where e.n = 1 or (e.n in (2, 3, 4) and u.i <= 10);
insert into public.membership (event_id, user_id, role, status)
select e.id, u.id, 'admin', 'active' from e join u on u.i = case e.n when 5 then 8 else 1 end where e.n >= 5;
insert into public.venue_verification (user_id, sub_event_id, method)
select u.id, s.id, case when u.i % 2 = 0 then 'gps' else 'qr' end
from u join s on s.n = 1 and s.p = 2 where u.i in (2, 3) or u.i between 11 and 40;
insert into public.invite (event_id, role, token, shortcode)
select e.id, r, translate(encode(sha256(gen_random_uuid()::text::bytea), 'base64'), '+/=', '-_'),
  (select string_agg(substr('ABCDEFGHJKMNPQRSTUVWXYZ23456789', 1 + floor(random() * 31)::int, 1), '')
   from generate_series(1, 6) where e.n > 0 and r <> '')
from e, unnest(array['guest', 'photographer']) r;

-- Photo n of the live event, 260 of them, and 5 each for the next four. 251 to 255 are not
-- published yet and 256 to 260 are deleted below.
create temp table m as
select e.n en, e.id eid, k, gen_random_uuid() id from e, lateral generate_series(1, case e.n when 1 then 260 else 5 end) k
where e.n <= 5;
insert into public.media (
  id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at, content_hash,
  size_bytes, upload_key, upload_thumb_key, uploaded_at, public_key, public_thumb_key,
  public_display_key, public_thumbhash, variant_version, width, height, processed_at
)
select m.id, m.eid, s.id, u.id,
  case u.i when 1 then 'admin' when 2 then 'photographer' else 'guest' end,
  -- Three photos in each step, 101 microseconds apart, so paging has to keep the microseconds.
  now() - interval '20 hours' + (m.k / 3) * interval '7 seconds' + (m.k % 3) * interval '101 microseconds',
  encode(sha256(m.id::text::bytea), 'hex'), 4000000,
  m.id || '/upload.jpg', m.id || '/upload_thumb.webp', now(),
  case when m.k <= 250 or m.k > 255 then m.id || '/public_v1_0123456789ab.jpg' end,
  case when m.k <= 250 or m.k > 255 then m.id || '/public_thumb_v1_0123456789ab.webp' end,
  case when m.k <= 100 then m.id || '/public_display_v1_0123456789ab.jpg' end,
  case when m.k <= 100 then encode(substr(sha256(m.id::text::bytea), 1, 18), 'base64') end,
  case when m.k <= 250 or m.k > 255 then 1 else 0 end, 4000, 3000,
  case when m.k <= 250 or m.k > 255 then now() end
from m join s on s.n = m.en and s.p = 1 + m.k % 2
  -- Everyone from 9 to 70 uploads in the live event, and the first three upload everywhere.
  join u on u.i = case when m.k % 5 < 3 or m.en > 1 then 1 + m.k % 3 else 9 + m.k % 62 end
order by m.k;
update public.media set deleted_at = now() from m where media.id = m.id and m.en = 1 and m.k > 255;

create temp table sb as select u.i, u.id uid, gen_random_uuid() id from u where u.i in (3, 4) or u.i between 9 and 70;
insert into public.subject (id, user_id) select id, uid from sb;
insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
select m.id, sb.id, m.id || '/' || sb.id || '_v1_0123456789ab.jpg',
  m.id || '/' || sb.id || '_thumb_v1_0123456789ab.webp'
from m join sb on sb.i = 4 where m.en = 1 and m.k % 4 = 0 and m.k <= 250;
-- Everyone's face is somewhere, and photos 1 to 8 hold a face nobody is matched to.
insert into public.face (media_id, x, y, width, height, embedding, matched_subject_id, similarity)
select m.id, 0.1 + sb.i / 1000.0, 0.2, 0.1, 0.1, array_fill(0.01::real, array[512])::extensions.vector, sb.id, 0.7
from m join sb on m.k % 64 = sb.i % 64 or (sb.i = 4 and m.k % 4 = 0) or (sb.i = 3 and m.k <= 20)
where m.en = 1 and m.k <= 250;
insert into public.face (media_id, x, y, width, height, embedding, cluster_id)
select m.id, 0.6, 0.2, 0.1, 0.1, array_fill(0.01::real, array[512])::extensions.vector, c.id
from m, (select gen_random_uuid() id) c where m.en = 1 and m.k <= 8;
insert into public.face_reference (id, subject_id, event_id, photo_key, status, reject_reason, embedding)
select r.id, sb.id, e.id, 'users/' || sb.uid || '/events/' || e.id || '/reference_' || r.id || '.jpg',
  r.status, case r.status when 'rejected' then 'no_face' end,
  case r.status when 'accepted' then array_fill(0.01::real, array[512])::extensions.vector end
from sb join e on e.n = 1 join lateral (
  select gen_random_uuid() id, status from unnest(array['accepted', 'rejected', 'pending']) status where sb.i > 0
) r on true
where sb.i in (3, 4);

-- 55 regions on photo 1 and one on each of the next 55, so both lists have a second page.
insert into public.manual_blur_region (id, media_id, drawn_by_user_id, x, y, width, height, created_at)
select gen_random_uuid(), m.id, u.id, 0.1 + 0.2 * random(), 0.30000000000000004, 0.1, 1.0 / 3,
  now() - (m.k * 60 + r) * interval '1.000001 seconds'
from m join u on u.i = 3, lateral generate_series(1, case m.k when 1 then 55 else 1 end) r
where m.en = 1 and m.k <= 56;
insert into public.photo_flag (media_id, flagged_by_user_id, created_at)
select m.id, u.id, now() - m.k * interval '1.000001 seconds'
from m join u on u.i between 9 and 9 + m.k % 3 where m.en = 1 and m.k <= 60;
-- 500 more Guests of the live event, each with one photo and their own face in it. The Uploaders and
-- People lists hold 500 rows a page, and the API sorts them itself, so a second page needs this many
-- (D-226). Their photos are older than the ones above.
create temp table x as
select i, gen_random_uuid() id, gen_random_uuid() media, gen_random_uuid() subject,
  (array['Ayesha Khan', 'ayesha khan', 'Áyesha', 'عائشہ', 'Zoë', 'O’Brien', 'Ali-', '李', '🎉 Ali', 'İ', 'ß'])[1 + i % 11]
    || ' ' || i as name
from generate_series(1, 500) i;
insert into auth.users (id, email, raw_user_meta_data, email_confirmed_at)
select id, id || '@runtimes.test', jsonb_build_object('full_name', name), now() from x;
insert into public.consent (user_id, policy_version) select id, 1 from x;
insert into public.membership (event_id, user_id, role, status)
select e.id, x.id, 'guest', 'active' from x join e on e.n = 1;
insert into public.media (
  id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at, content_hash,
  size_bytes, upload_key, upload_thumb_key, uploaded_at, public_key, public_thumb_key,
  variant_version, width, height, processed_at
)
select x.media, s.eid, s.id, x.id, 'guest', now() - interval '40 hours' - x.i * interval '1 second',
  encode(sha256(x.media::text::bytea), 'hex'), 4000000,
  x.media || '/upload.jpg', x.media || '/upload_thumb.webp', now(),
  x.media || '/public_v1_0123456789ab.jpg', x.media || '/public_thumb_v1_0123456789ab.webp',
  1, 4000, 3000, now()
from x join s on s.n = 1 and s.p = 1;
insert into public.subject (id, user_id) select subject, id from x;
insert into public.face (media_id, x, y, width, height, embedding, matched_subject_id, similarity)
select x.media, 0.1, 0.2, 0.1, 0.1, array_fill(0.01::real, array[512])::extensions.vector, x.subject, 0.7
from x;
commit;

select 'SEED ' || json_build_object(
  'users', (select json_agg(id order by i) from u where i <= 10),
  'outsider', (select id from u where i = 8),
  'events', (select json_object_agg(kind, id) from e where kind is not null),
  'subEvent', (select id from s where n = 1 and p = 2),
  'cluster', (select cluster_id from public.face where media_id = (select id from m where en = 1 and k = 1) and cluster_id is not null),
  'media', (select json_agg(id order by k) from m where en = 1),
  'deletedMedia', (select id from m where en = 3 and k = 1),
  'otherMedia', (select id from m where en = 5 and k = 1),
  'number', (select last_number from public.event_change where event_id = (select id from e where n = 1))
);
