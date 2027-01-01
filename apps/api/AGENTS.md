# apps/api

Express 5 + TypeScript. The only thing that decides "is this request allowed." Root `AGENTS.md` has the invariants; they apply here too.

Detail in Handbook §5 and §7. Tables and who may see what: `docs/ARCHITECTURE.md` §1 and §2.

---

## Layering

`route → controller → service`. Routes define the HTTP surface, controllers parse and validate with zod, services hold business logic and talk to Postgres.

This is not ceremony. It means "is this event's guest limit reached" is testable without an HTTP server, and it is what keeps three people out of one giant `routes.ts`.

Auth middleware verifies the Supabase JWT with supabase-js `getClaims`, which checks it against the project's cached signing keys, and attaches the user to `req.user` (D-109). A token that passed is remembered under its SHA-256 until it expires, so its next request skips that check (D-207). A token that names a key Auth does not publish, or another algorithm, is refused before `getClaims`, so a forged one never makes the API call Auth (`src/lib/signing-keys.ts`). Do not hand-roll JWT verification. Nothing downstream re-checks identity.

Request and response shapes are zod schemas in `packages/shared-types`, imported by both sides. Paths, the one error body and the status codes are Handbook §5.3; follow it for every endpoint. The repo has no OpenAPI generator, and adding one is separate project work, so a slice does not add it (D-152, D-156, D-157).

---

## Supabase access (D-73)

The API logs in to Postgres as `momentlens_api`, which runs as `service_role`, so RLS never applies to it (D-164). Every authorization decision lives in the service layer: is the caller an active member of this event, what is their role, do they own this row. A missing check throws nothing and returns someone else's data.

A store takes the `Sql` pool from `src/db/sql.ts` and queries with postgres.js tagged templates. Rules that hold for every store:

- Call a SQL function in one statement with named arguments, `select public.fn(p_name => ${value}) as result` for one that returns a value, `select * from public.fn(...)` for one that returns rows. There is no `rpc`; the function holds the transaction (D-95).
- Cast an array parameter, `${ids}::uuid[]`, and pass JSON with `sql.json(value)`. postgres.js sends strings with no type, so an uncast array does not match a `uuid[]` argument.
- Never pass `undefined`; postgres.js throws on it. Use `?? null`.
- Timestamps come back as strings, `2026-12-10T14:00:00.123456+00:00`, with every microsecond, so a keyset cursor built from one finds its row again. `bigint` comes back as a number.
- A statement still running after 3 seconds is cancelled with code `57014`.
- A unit test fakes the SQL with `tests/support/fake-sql.ts`. `tests/integration/database.test.ts` runs the stores against a real Postgres with Supabase's roles.

Every endpoint ships with a negative authorization test: another user, another event, the wrong role. Those tests do the job RLS would otherwise do. `tests/integration/routes.test.ts` fails for a route that names none.

The app cannot read or write tables directly (root invariant 14). When a screen needs data, add an endpoint. Never add an RLS policy to make a client query work.

---

## The image-serving endpoint

The most sensitive authorization check in the system. A human reads it before it merges, and it ships with a negative test (D-68).

```
GET image or thumbnail for media X, requested by user U
  → may U see X? (the media row of docs/ARCHITECTURE.md §1)
      no  → leave X out of the response
  → is there a dnp_subject row for X whose subject's user_id is U?
      yes → presign U's variant key (or variant thumbnail key), read from the row
      no  → presign the public key (or public thumbnail key), read from the row
  → return, per media id: the URL, a cache key (the signed object key plus
    variant_version) and whether the file is U's own variant (D-86)
```

It takes a batch of media ids, so a grid page costs one request. The own-variant flag is what draws the self-visible marker; the app never learns who the subjects are.

Six ways to get this wrong, all of which look reasonable:

- Skipping the first step. The subject check says which file, not whether U may have one: a non-member, or a Photographer asking for someone else's photo, must get nothing.
- Comparing `dnp_subject.subject_id` with the user's id. It points at `subject`, whose `user_id` is its own column (D-63). That compare never matches, so a subject never gets their own variant or the self-visible marker, and no test written from another viewer's side notices.
- Deriving "is this the subject" from anything the client sent. It comes from the database row and the authenticated `req.user`, nothing else.
- Returning a bucket URL instead of a presigned one.
- **Constructing a derived key here.** The worker writes the variant and blurred-thumbnail keys onto the rows. Read the column. The API builds only upload keys, in its one key function (root invariant 12).
- Serving the upload thumbnail key for a processed photo. Read the public thumbnail column, which the worker always points at a versioned+attempted worker thumbnail, and refuse `upload_thumb_key` (root invariant 13, D-212).

The link goes to the server's own disk or to R2 (D-209), and `createPhotoStore` in `src/lib/files.ts` picks which, after the check above. A file waiting to be copied comes from the disk, a copied thumbnail too while it is still there, and everything else from R2. Media files go through that store alone. Covers, profile photos and references use the R2 functions directly.

nginx asks `GET /internal/files/check` before it takes or gives a file on the disk, and `GET /internal/files/moved` when a good link's file has left it. Neither has a session: the signature is the permission, and both check it. nginx refuses both paths from outside. `tests/integration/files-nginx.test.ts` runs `scripts/provision.sh`'s nginx rules in front of this API.

Thumbnails and downloads use this same endpoint and the same check. There is no separate download path and no compositing step; D-57 removed it. Covers and profile photos are not media: the endpoint that returns the event or the profile presigns them after its own check (`docs/ARCHITECTURE.md` §3).

---

## Who may see what

`docs/ARCHITECTURE.md` §1 has the full table. The rules easiest to get wrong:

- **`media`**: active members, once `processed_at` is set or if they uploaded it. A Photographer sees only their own uploads (spec §4.10). A row without `uploaded_at` is shown to nobody (D-82). Update and delete by the uploader and the event's Admin.
- **`face`, `dnp_subject`**: only through the viewer-scoped rule (root invariant 4). The subject learns they are in a photo; nobody else learns who is.
- **`face_reference`**: the owner, and only their photos, with or without Do Not Publish (D-109). Embeddings never leave the database and the worker.
- **`venue.qr_secret`**: the event's Admin only (D-17).
- **`profile.avatar_key`**: never presigned in an event's context for a user whose membership in that event has Do Not Publish on, for anyone but that user, the Admin included (D-109, D-129). Another event's context presigns it as usual, so the avatar function takes the event. The app shows a name-initial placeholder instead (D-35). One function presigns avatars, and every endpoint that returns a person calls it.
- **`profile.full_name`**: members of a shared event, Do Not Publish or not (D-35). A Photographer sees no other member's name, because the name list is the guest list (D-08).

`uploader_role_at_upload` is display metadata on the photo and nothing else. Never in an authorization check, never in a routing branch. The Uploader filter matches `uploader_user_id` (D-148).

Spec §4.17's limits are plain constants in the relevant service, with no plan or tier table.

**There is no RLS policy in `public`.** Two existed, `SELECT` on `media` and `event`, and they were Realtime's alone; S-67 dropped them with Realtime and with `active_event_role`, the one function the app could call (D-225). RLS is on for every table with no policy, so a direct read answers an empty table and a direct write is refused. `tests/integration/rls/core.ts` reads the catalog back: no policy, RLS on everywhere, no function `anon` or `authenticated` may execute, and no table of ours in a publication. A policy is a human-read surface, so adding one needs a human read before it merges (D-68), and root invariant 14 says not to add one: add an endpoint instead.

---

## Live sockets (D-192, D-223)

`GET /events/{eventId}/live` is a WebSocket on the API's own port, in `src/live/`. Express never sees an upgrade, so `upgrade.ts` makes the checks middleware makes for every other route. The subscribe check is a human-read surface.

- **Join the hub, then read the membership, then open.** Read first, a removal that commits in between finds no connection to close, and the removed member stays connected. A notice during the check makes the API read the membership again.
- **The role read from the membership decides what a phone hears**, and nothing the phone sends does. A Photographer hears about their own photos only (D-08). Ids from a notice choose connections and never go into a message.
- **A phone that connects must ask the feed at once**, the first time too. The hub sends nothing about a change from before the phone joined.
- **When LISTEN returns, every membership is checked again**, and nobody hears anything until their own check is back, because Postgres keeps no notice for a listener that was away. A check that fails closes the connection. `createFindStandings` repeats `requireActiveMember`'s rule in SQL, so change both together.
- The connection closes when its token expires, when the account opens an eleventh one in the same process (the oldest goes), when over 64 KB waits unsent, when a ping goes unanswered for 30 s, and when the phone sends anything.
- The LISTEN connection never opens a transaction. A listener that stays in one fills Postgres's notice queue, and then every write that notifies fails.
- On Bun, `import 'ws'` loads Bun's own copy, so run `tests/integration/live.test.ts` on both runtimes.

---

## Pre-flight and upload (Handbook §7)

**Media bytes never pass through Express** (root invariant 5). Not for compositing, resizing, or a format check, not the thumbnail, not even temporarily because the worker is not wired up yet. nginx's `client_max_body_size` is set to 1m as a guardrail against exactly that.

Pre-flight is small JSON and indexed lookups, in this order (`docs/ARCHITECTURE.md` §4.1, D-82). The service makes check 1. `start_upload` makes checks 2 to 5 under the event lock, and the service makes no lookup of its own for them, so no check runs twice (D-122). Every one must stay indexed:

1. The caller is an `active` member, the event is not deleted, and `album_open` is true. This holds on every pre-flight, every role and a resume included, with no switch to bypass it. Completion does not check the album (D-122, D-146, D-161).
2. The sub-event belongs to the event in the path. If it does not, or it was deleted, answer 409 `sub_event_missing` (D-122).
3. SHA-256 match against existing media for this event. The caller's own row with no `uploaded_at` is a crashed upload. Re-sign its existing keys and stop, even when another user's finished row has the hash, since completion answers that one. Otherwise a row with this hash, `uploaded_at` set and no `deleted_at` is a duplicate. Reject it silently, with no file transfer and no prompt. A deleted row and another user's unfinished row are not duplicates, so a deleted photo can be uploaded again (D-96, D-122, D-130).
4. For a new row only: verification, meaning a `venue_verification` row for this user and sub-event OR `membership.admin_verified_at IS NOT NULL` OR `role IN ('admin', 'photographer')`, read from the membership row under the lock (D-122, D-155). Then the cap, inside `start_upload` (below).
5. For a new row only: the caller holds fewer than `MAX_UNFINISHED_UPLOADS`, 50, unfinished rows in the event that are not soft-deleted. Past it, answer 422 `too_many_unfinished`, so one member cannot fill the event with pre-flights that never upload (D-122). A soft-deleted unfinished row never resumes.

Then build the upload keys for the photo and its thumbnail in the one key function and call the `start_upload` SQL function in one statement. It locks the event row `FOR NO KEY UPDATE`, makes checks 2 to 5 in order, returns the caller's own unfinished row rather than inserting a second, refuses the 2,001st media row that is not soft-deleted, finished or not, and inserts the row with its keys (D-95). Sign an upload link for each key it returns, which on a resume are the row's own, living 15 minutes: to the server's disk while the copier takes files there (D-209), and otherwise a single-use PUT URL to R2 (`If-None-Match: *`) from `createPresigner` in `src/lib/presign.ts` (D-70, D-105, D-207, D-212). Covers, avatars and references sign `If-None-Match: *` too. Pre-flight takes the photo's capture time, and uses the pre-flight time when the photo has none (D-98).

On the client's completion call, look up the row first. A row that no longer exists answers 409 `duplicate`, because only a duplicate completion deletes one, and so does a soft-deleted row (D-122). Then refuse anyone but the uploader with 403 `not_uploader`, then a deleted event with 404, then an uploader who is no longer active with 403 `not_member` (D-122). A row already finished answers `completed` there, with no HEAD. Claim both files on the server's disk with a hard link from `incoming/` into `waiting/`, which never replaces a file that is there, so a late second upload changes nothing, and flush them (D-209, D-212). Send R2 a HEAD for one that is not on the disk. If either is empty (0 bytes), delete the empty object(s) first (propagating 500 if that delete fails so the phone does not loop on 412) and answer 409 `upload_missing` if either is absent or was empty (D-212). Cover, avatar and reference completion endpoints check `objectSize` and delete 0-byte objects the same way. Then call `complete_upload` in one statement. It locks the event row as `start_upload` does, checks the caller uploaded the row, sets `uploaded_at` where it is null, stores the photo's size as `size_bytes`, and sends exactly one message to the `jobs` queue, all in one transaction. Two statements in a row, outside one transaction, look the same and lose the job on a crash between them. The message is `face_process` (D-72). A repeated call changes nothing and answers `completed`. When another finished row already has the hash, it deletes this row and answers `duplicate`. Then delete the row's two files from the disk and then from R2, logging a failed delete without changing the answer. Status codes and error bodies are Handbook §5.3, and `docs/ARCHITECTURE.md` §4.3 has what each answer does to the phone's queue.

**The client's verification is optimistic; this server is the authority.** Photos carry no location (D-89). The device sends one GPS reading per sub-event, or a Venue QR scan, each with its time. Read the event's schedule once when the request carries any, judge each GPS reading with `readingMatches` from `packages/shared-types`, the function the phone runs, or the QR's secret, and verify the sub-event that was In Progress at that time (D-85, D-155). `start_upload` writes the `venue_verification` rows under the event lock, before its checks. Never trust a client-supplied `verified: true`. The event response carries the caller's verification state, so a device learns of a Force Verify or of a verification made on another device (spec §4.5).

---

## Local rules

- Node's event loop is single-threaded: any synchronous CPU work in a handler blocks every other request that process is serving. That is why image and face work lives in the Python worker behind `pgmq`.
- The API never compares face embeddings. Matches are stored on `face` rows by the worker (D-74); the API reads them.
- **Both join paths enqueue `reprocess`** for a subject with references who becomes an active member, auto-approve and the Admin's approval alike. Without it Find My Photos misses every earlier photo, and a removed member who rejoins with Do Not Publish still on stays unblurred in the photos taken while they were out (D-84, D-129).
- **Only the uploader or the event's Admin deletes a photo, and the delete is permanent** (D-130). `DELETE /media/{mediaId}` answers anyone else 403 and calls `delete_media`, which sets `deleted_at` and enqueues `media_delete`. No endpoint clears `deleted_at`.
- **Refuse to delete the last accepted reference in an event while Do Not Publish is on in that event** (root invariant 8, D-87, D-129, D-141). References belong to one event: matching, Find My Photos and the activation check read only that event's rows, and the profile photo is never one. A new reference photo is inserted `pending`; the worker accepts or rejects it, and the app polls its status (D-91).
- **Blur regions** (D-83): any Guest or the Admin creates one on a photo they can see; only its drawer or the Admin deletes one; each change enqueues `blur_region`. A Photographer never draws one.
- `pino` for logging, `helmet` for headers. Every request logs one line with its route pattern, status and milliseconds, and never an id, a query string or a user (`src/middleware/request-log.ts`).
- **Sentry starts in `src/instrument.ts`, preloaded with `bun --preload`** by `pnpm dev` and the systemd unit. Never import it from `index.ts` or call `Sentry.init` anywhere else. ESM runs a module's imports before its code, so Sentry would start after express had loaded and events would lose their request. It reports errors only. Sentry 11 collects request bodies, cookies, the caller's IP and SQL parameters unless `dataCollection` turns each off, so `instrument.ts` sets every category and `tests/unit/verification.test.ts` checks that no body, cookie, auth header or IP reaches an event (D-89). Keep `setupExpressErrorHandler` after the last route and before any other error middleware; Sentry 11 deprecates it and Sentry 12 removes it.
- One Supabase database, self-hosted on the server, serves development and the demo (D-163, D-201).
- **The phone talks to the dev server**, `api.momentlens.me`, not to your machine. To try an API change on a phone before it merges, push the slice's migration if it has one, then deploy the branch to the dev server and put `main` back afterwards, telling the team both times (Handbook §13.4, D-116).
- Tests in `tests/unit/` and `tests/integration/`, plain Jest without the `jest-expo` preset. Run them with `pnpm test`, never a bare `pnpm exec jest`: postgres.js 4 is an ES module only, and Jest loads one from the CommonJS test build only under `node --experimental-vm-modules`, which the `test` and `test:rls` scripts pass. Without it most test files fail with "Must use import to load ES Module". `pnpm --filter api test:bun` runs the same files with Bun's own runner, because the server runs Bun (D-221, D-222). A test must pass on both, and Jest itself does not run on Bun. Import `describe`, `it`, `expect` and `jest` from `@jest/globals`, which Bun's runner answers itself. The serving-endpoint negative test is the highest-value test in the repo; write it before the endpoint.
- `pnpm --filter api test:rls` runs the RLS negative tests against the dev project, reading five settings from the root `.env`: `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (the anon JWT), `SUPABASE_SERVICE_ROLE_KEY`, `API_DATABASE_URL` and `DATABASE_URL`, the last two through the SSH tunnel in hb §13.4. The stores run on the API's login. A check of what a client could do without the API runs as `anon`, or as `authenticated` with a signed-in user's claims, through `tests/support/sql-client.ts`, which takes the supabase-js query calls the file was written with (D-164). Plain `pnpm test` skips them. The tests of one `describe` block run side by side, so a new test makes its own accounts and events, never reads rows another test made, and never relies on running before or after another. A test that reads a whole table, as the backfill checks do, must allow for rows other tests write or delete meanwhile. CI's `RLS and worker SQL, dev project` job runs `rls.test.ts` on every pull request that touches `supabase/` or `apps/api/`, against the throwaway Postgres `scripts/localdb.mjs` builds, with a stand-in for Auth's endpoints in `supabase/test/stand-in-auth.mjs`; `main` requires that job (D-106, D-149, D-197). There `r2-bucket.test.ts` does not run, so run it through the tunnel when a slice touches R2. A test that calls an Auth endpoint the stand-in does not serve fails in CI until the stand-in serves it.
