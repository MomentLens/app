-- S-67: Supabase Realtime is gone, and so is everything in `public` that existed for it (D-225).
--
-- S-66 moved live updates onto the API's own WebSocket, GET /events/{eventId}/live, which reads
-- Postgres notices on `momentlens_live` and answers with the change feed (D-223). Nothing reads
-- Realtime any more, so the two SELECT policies, the function they called and the publication
-- entries come out, and `public` is left with no policy at all (root invariant 14).
--
-- The order matters: the trigger and its function first, because the function calls realtime.send;
-- then the policies, because they call active_event_role; then the publication entries; then the
-- function. The `supabase_realtime` publication itself and the `realtime` schema stay: the pinned
-- image owns both, and dropping them would break a container rebuild.
--
-- The `SELECT` grants to `anon` and `authenticated` stay too. RLS with no policy already denies
-- every row, and the grants are what make a direct read answer an empty table rather than a
-- permission error, which is what the negative tests in tests/integration/rls/ read back.

-- 1. The unpublish broadcast (S-41, D-213). S-57's change feed carries an unpublished photo now:
-- the API notifies momentlens_live, the phone asks GET /events/{eventId}/changes, and the photo
-- leaves its loaded pages. This trigger broadcast on a public channel instead, because the `media`
-- policy hid a row whose processed_at had gone back to null.
drop trigger if exists signal_photo_unpublished on public.media;
drop function if exists public.signal_photo_unpublished();

-- 2. The two SELECT policies (D-148, D-161). They were the only policies in `public`, and they
-- existed for Realtime alone: the app has always read `media` and `event` through the API.
drop policy if exists media_select_realtime on public.media;
drop policy if exists event_select_realtime on public.event;

-- 3. The publication entries (D-148, D-161). Without Realtime nothing replicates them, and a table
-- left in the publication keeps a replication slot busy. The publication stays, empty of our tables.
alter publication supabase_realtime drop table public.media;
alter publication supabase_realtime drop table public.event;

-- 4. active_event_role (D-73, D-148). The policies were its only callers, and it was the one
-- function `anon` or `authenticated` could execute. With it gone the app may call nothing in
-- `public`, which tests/integration/rls/core.ts reads from the catalog.
drop function if exists public.active_event_role(uuid);

-- 5. The comment on `event` named the policy (D-161).
comment on table public.event is
  'One event. Its span is computed from its sub-events and never stored (D-88). RLS on with no policy: every read goes through the API (root invariant 14, D-225).';
