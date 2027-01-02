# MomentLens work slices
> The assignable unit of work. One slice = one GitHub issue = one PR, or one stack of PRs when its stages have more than one owner (D-195).

## What this file is and is not

This file names units of work and points at the spec sections that define them. **It never describes what a feature does.** If you want to know what Pending Approvals should look like, read spec §2.5, not this. That rule is what stops this file going stale: nothing in here can contradict the spec, because nothing in here repeats the spec.

Create one GitHub issue per slice from the **Work slice** issue template, titled with the slice ID and name, body containing only the spec references and the dependency list. The board (Backlog / In Progress / Review / Done) is per Handbook §12.

Each phase's table reads top to bottom in build order. A slice sits below every slice it depends on, and `pnpm docs:check` fails a row placed above one of its dependencies or naming a slice that does not exist.

## Why a slice is not a screen

A Figma frame of "Pending Approvals" gives you a list, rows and two buttons. It does not give you the zod schema, the route, the rule deciding who can approve, the query hook and what it invalidates, the empty and error states, or what happens when the Admin approves the same person from two phones at once. An agent handed only the image invents all of that, differently for each of the three of you.

**A slice is all six layers of one feature:** schema, endpoint, the authorization rule, query hook, screen, and the unglamorous states. Whoever owns the slice owns all six.

## The rule that makes parallel work possible

**The first code PR of any slice is the zod schema alone, and every handler and screen is built on a branch above it** (D-116).

**The slice that first writes to a table owns its migration**, and its row cites that table's `arch:` heading. The two RLS policies S-13 and S-31 wrote for Realtime are gone: S-67 dropped them, and no table in `public` has a policy now (root invariant 14, D-225). A slice that adds one still gets a human read (D-68).

Once the schema branch is pushed, each package is built on a branch cut from the one below it in the card's order: the first package's branch on the schema branch, the next on the first's, never beside it (hb §12). The endpoint and the screen compile against the same types, and no agent can invent a field name the compiler does not know. **An endpoint does not exist until its schema is in `shared-types`.**

## Definition of done

A slice is not done when the screen renders. It is done when all of these are true, in two steps (D-149). The done stage checks the first list and writes each item into the readiness record in the slice's issue, one row per item under its bold label: its result (met, not met, not applicable with the reason, or an exception), the head commit it applies to, where the evidence is and who or what supplied it. Cleanup fills the second list's rows and refuses to merge while a row is missing, not met or stale, meaning the head moved to different changes since. An exception needs Ukasha's decision, recorded in the issue. `scripts/readiness.mjs` reads these labels from here, and the issue template carries the same rows.

**Ready for review**, the done stage:

- [ ] **Schema.** zod schema in `packages/shared-types`, in its own PR at the bottom of the slice's code stack, unless the card says the slice has no schema stage (D-116, D-146)
- [ ] **RLS.** Normally not applicable: since S-67 no table in `public` has a policy and none may be added, so every rule is enforced in the service layer (root invariant 14, D-73, D-225). A slice that adds one states why, and it gets a human read
- [ ] **Negative tests.** A negative test for each human-read surface the slice touches (an RLS policy, the image-serving endpoint's authorization check, the upload queue's state machine, auth and invite-token handling, the live socket's subscribe check), and a negative authorization test for every new endpoint: another user, another event, the wrong role (D-68, D-73)
- [ ] **States.** Loading, empty, and error states exist beside the happy path (Handbook §15)
- [ ] **Device.** Works on a physical device, not only a simulator, if it touches camera, GPS, or the queue (Handbook §10)
- [ ] **Opens.** The slice's head, run on the Pixel or the iOS simulator against the dev server, opens to its first screen and signs in with a test account, so nobody is left without a working app until a later slice lands. `n/a` only for a slice that changes nothing under `apps/mobile`, `apps/api`, `packages/shared-types` or `supabase/migrations` (D-201)
- [ ] **Unit tests.** Unit test for any pure logic in it (Handbook §11.2)
- [ ] **Dark mode.** Dark mode uses tokens, no hardcoded hex
- [ ] **Architecture.** `docs/ARCHITECTURE.md` updated in the same PR if the slice added a table, a column, an R2 key, or a job type, written by the done stage as its own commit and named in that PR for Ukasha's review (D-75, D-107)
- [ ] **PR descriptions.** Every PR in the stack names the human-read surfaces it touches, or says none, and links to the slice's issue
- [ ] **Verification.** `scripts/verify.mjs` passes across the whole stack after the last edit, and CI is green on that head, which covers `rls` and `worker sql`. Where the stack touches R2, `r2-bucket.test.ts` ran through the SSH tunnel and passed, because CI does not run it (D-149, D-197)

**Ready to merge**, cleanup:

- [ ] **Human read.** Read by a human before merging if the slice touches a human-read surface (D-68)
- [ ] **Review.** Every PR in the stack approved by a code owner, or for a code owner's own slice, `/code-review` run on each PR that touches a human-read surface, with a comment naming the reviewed head and base; `n/a` for a code owner's slice that touches none (Handbook §12, D-117, D-149, D-200)

## Ownership

**U** is Ukasha, **B** and **C** are the two teammates. Change the letters, keep the shape.

Two constraints drive this. Ukasha is on the M1, the fastest machine the team has measured for face processing (D-78), so the Python worker is his by default. And he did the planning, owns the docs, and will otherwise become the person everyone waits on, so the album and capture surfaces deliberately go elsewhere.

Owner means *builds it*. Review ownership is separate. Every PR needs a code owner's approval, per Handbook §12 (D-117).

---

# Phase 0 — all three together, not divided

Nobody works alone here. The point is that all three machines and the deployed stack are proven before anyone owns anything.

| ID | Slice | Reference |
|---|---|---|
| P0-1 | Repo scaffold, pnpm workspace, TS strict, ESLint rules, Prettier, Husky | HB §3, HB §11.1 |
| P0-2 | Server provisioned by `scripts/provision.sh`, nginx, TLS, both systemd units running something trivial | HB §13.3.2, HB §13.3.3, HB §13.3.4, D-39 |
| P0-3 | Supabase dev + stable projects, keep-alive for both as a GitHub Actions scheduled workflow, R2 buckets `momentlens-dev` and `momentlens-stable` | HB §13.3.5, D-67 |
| P0-4 | `GET /health` through to one Expo screen, on a phone, against the deployed API | HB §14.0 Phase 0 |
| P0-5 | **InsightFace spike on the server.** Blocking. If this fails the worker plan changes. Passed on ARM64 on 2026-09-15; rerun it and D-78's benchmark on the x86-64 server, with burst credits and without, at two and four threads | HB §14.0 Phase 0, D-165, D-166 |
| P0-6 | Figma tokens into `apps/mobile/tailwind.config.js` | HB §15 |
| P0-7 | Moved out of Phase 0, then dropped. No stable stack goes up, and the demo runs on the dev stack (D-201) | D-76, D-78, D-201 |
| P0-8 | Sentry on the app and the API, on the Education plan | HB §11.5 |
| P0-9 | **Development build replaces Expo Go.** App name, URL scheme, bundle ID and Android package in `app.json`, `expo-dev-client`, first `expo run:android` on every machine and `expo run:ios` on the Mac, `eas init` | HB §10, HB §13.1 |

---

# Phase 1 — walking skeleton

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-01 | Auth: signup, login, password reset, session, forced logout | §4.1, §2.1.1, D-63, arch §1, D-73, arch:subject, arch:profile, HB §5.3, D-109 | C | P0-4, P0-6, P0-9 |
| S-02 | Event create wizard and Events list (Active/Upcoming/Past) | §4.3, §2.1.2 Phase B, spec §4.17, D-88, arch:event, arch:venue, arch:sub_event, arch:membership, arch §3, D-110, D-111 | B | S-01 |
| S-03 | Join through the Guest or Photographer Link: both invite rows added to S-02's `create_event`, the `momentlens://invite` link, token resolve, Join Confirmation, Join Blocked, approval modes | §2.3.1 Phase A, §2.4, §4.4, spec §2.5.8, spec §5.1, arch §1, spec §4.17, arch:invite, arch:membership, D-101, D-102, D-115 | U | S-02 |

**S-01 writes the first feature migration, and D-63 says what has to be in it.** The `subject` table with its nullable foreign key to the auth user is created there, not later. It is a column definition today and a migration against live rows once anyone has signed up. The row itself is created lazily, when the user adds a first reference or profile photo (arch:subject), so onboarding never needs one. S-01 also writes the one function that presigns `profile.avatar_key`, which returns no URL to anyone but the user once the user's subject has Do Not Publish active (D-35); every later endpoint that returns a person calls it. It builds neither the profile photo step nor the consent screen from spec §2.1.1. S-20 builds the first and S-31 the second, and S-31's gate also catches the accounts made before it (D-109). Its dependencies are P0-4, which closed only once P0-1 to P0-3 worked end to end, the tokens (P0-6) and the development build (P0-9). P0-5's rerun (issue #7) blocks S-18, not this.

**S-02 writes the `event`, `venue`, `sub_event` and `membership` migrations and creates the creator's `admin` row**, because the wizard creates all of them and the Events list reads memberships (spec §2.1.2, D-102). One SQL function, `create_event`, does every insert in one transaction (D-110). The event has no dates of its own. Its span comes from its sub-events (D-88). S-04 adds editing, status and Delay on top.

**S-03 adds its two invite inserts to S-02's `create_event`**, so an event has both invites from the moment it exists (D-110). D-115 holds its read-back's rulings: the preview is the same with or without a session, a blocked person gets Join Blocked, and `GET /events` carries pending requests. Nothing shows an Admin the links until S-05, so S-03 is tested with tokens read from the dev project.

---

# Phase 2 — event structure

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-08 | Two-tier navigation shell, role-based tab sets, persistent header, and `GET /events/{eventId}` | §2.5.1, §2.2, §4.10, HB §16.5, HB §4, D-118 | C | S-03 |
| S-04 | Sub-events CRUD, Schedule screen, **status computation**, the Admin's Delay action | §4.3, §4.6, §2.5.5, §4.10, spec §4.17, arch:sub_event, D-121 | U | S-02, S-08 |
| S-07a | Manage hub screen and the Event Settings edit form, without its Danger Zone | §2.5.7 Manage, §4.3, spec §4.17, arch:event, arch §3, D-110, D-114, D-142 | B | S-02, S-04, S-08 |
| S-05 | Admin Invite cards for both roles, copy and share, atomic revoke and regenerate | §4.4, §2.1.3 Phase C, spec §2.5.7, spec §5.1, spec §4.17, arch:who-may-see-what, arch:invite, arch:membership, hb §5.3, D-101, D-115, D-152 | C | S-03, S-07a |
| S-06 | Attendees: search, filter by role, role change, block, remove | §4.4, §2.5.7 Manage, spec §4.17, arch:membership, hb §5.3, D-35, D-102, D-114, D-143 | B | S-07a |
| S-07 | Pending Approvals queue, per-row and bulk actions | §4.4, §2.5.7 Manage, D-35, spec §4.17, arch:membership, hb §5.3, D-139, D-142, D-143, D-144 | B | S-06 |

**S-08 is infrastructure everyone builds on.** Do it early and do not let it drift.

**S-07a is the hub the other Manage screens hang off.** Invite (S-05), Attendees (S-06), Pending Approvals (S-07), the Review Queue (S-24) and the live status card (S-31) are rows on it (spec §2.5.7), so every one of those slices comes after it. Until each ships, S-07a shows its row disabled, and the slice enables its own row. The status card has no placeholder and arrives with S-31 (D-142).

**S-05 builds links and codes only.** S-03 already issued both role invites with the event. S-05 needs a schema stage for the management contracts and SQL functions, then API and mobile builds. The replacement shares `join_event`'s event lock and checks `expectedInviteId`, so a stale request cannot revoke a newer credential. Copy and Share require a fresh online read; managed credentials are not persisted. Archived events allow replacement with sharing disabled. S-16 adds the Venue QR section to this screen. S-05's OpenAPI-generation exception adds no dependency (D-152).

**S-06 filters by role only.** Nothing writes a verification row until Phase 4, so S-17 adds the filter by check-in status and Check In Manually. It lists active attendees only, with initials until S-29 supplies event-scoped avatar privacy, and adds the Admin update guard and access-version precondition for every action (D-143).

**S-04 carries a trap.** A sub-event is In Progress from its start to its end (D-88), but two can overlap, when capture tags to the most recently started, and there can be gaps inside the event when none is In Progress and the FAB hides. The event's own span is computed from its sub-events, so it needs at least one. This is the slice most worth unit-testing. Deleting and editing follow D-100: delete only a sub-event with no photos and never the last one, and an edit moves nothing. Other phones see a Delay on their next fetch of the schedule, so there is no Realtime to build. The status functions live in `packages/shared-types`, `subEventStatus` and `currentSubEvent`, which the capture button and the API's scan-time check both call, with their unit tests in `apps/api`'s Jest suite (D-121). Editing a sub-event also covers its venue and its verification radius, since the event carries neither (D-111).

**The Photographer role is six restrictions spread across six slices, not a slice of its own.** §4.10, which lists all six, is cited on every row that carries one; §2.2, the narrative, is on S-08 only: S-08 (which tabs the role gets), S-13 (they see only their own uploads), S-04 (Schedule read-only, no Delay), S-15 (exempt from the verification gate), S-23 (Recognized Faces strip suppressed on their own photos), S-28 (no download button). Read §4.10 before building any of them. Every rule in it is something the role must *not* see, and an omission throws nothing and fails no test written from the Admin's or a Guest's perspective.

---

# Phase 3 — capture and upload

Build the initial release of this phase **with no verification check** in the pre-flight endpoint (hb §14.3). S-15 writes the check in Phase 4 (D-122). A slice built after S-15 preserves the merged GPS, QR and manual check-in gate (hb §14.3).

The one worker slice in this phase is S-18a. Only the worker sets `processed_at`, so S-18a is what lets S-13 show any photo without someone setting it in Express (D-72).

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-12 | Pre-flight endpoint with the resume path and every check but verification, dedup lookup, upload key function, presigned R2 URLs for photo and thumbnail, idempotent completion, pgmq enqueue | §4.8.2 and §4.8.3, D-70, D-82, spec §4.11.1, arch §3, arch §4.1, spec §4.17, spec §5.4, D-73, arch:media, D-95, D-96, D-98, D-122, HB §5.3 | U | S-03, S-04 |
| S-10 | My Media: sectioned by sub-event, SQLite queue, status badges, "+ Add Media", the queue banner, and the publish status endpoint | §2.5.3, HB §4, spec §5.2, spec §5.4, arch §4.2, arch §4.3, arch:media, D-145 | C | S-04, S-08, S-12 |
| S-11 | Client upload pipeline: EXIF strip, HEIC, 4096px guard, thumbnail, SHA-256, and the **upload loop**: pre-flight, both PUTs, completion, and the queue state each answer leads to | §4.8.1 Stage 1, §4.8.2, §4.8.3, D-58, D-69, D-32, D-53, D-97, D-122, arch §4.1, arch §4.2, arch §4.3, HB §5.3, spec §5.4, D-146, D-147 | C | S-10, S-12 |
| S-18a | Worker skeleton: pgmq consumer loop under one advisory lock, `/health`, `thumbnail_dims` job, Sentry for archived messages, and the worker CI job (Ruff, pytest). No ML | HB §6, D-72, D-103, D-108, D-123, arch §5 | U | S-12 |
| S-09 | Viewfinder: native aspect, Public/Local Only toggle, durable capture persistence and backup exclusion, Public gallery saves and recovery, session stack, FAB visibility rule and the line that replaces the hidden FAB | §4.7, §2.5.4, §4.12, §4.19, spec §5.3, spec §4.14, arch §4.2, D-21, D-20, D-90, D-136, D-134, D-135, D-153 | B | S-04, S-08, S-10 |
| S-13 | Home/Album: grid, sub-event chips, the filter sheet with its Uploader half, Realtime, and the **image-serving endpoint** with the public file only | §4.9, §2.5.2, §4.10, §4.13, D-22, D-35, D-55, D-57, D-60, D-86, D-93, HB §4, HB §16, HB §5.2, HB §11.3, arch §1, arch §3, D-137, D-138, D-147, D-148 | B | S-12, S-18a |
| S-14 | Background upload behavior: iOS background task, Android foreground service | §4.8.3 Stage 3, D-158, D-146, arch §4.3, hb §10, spec §5.4 | C | S-11 |

**S-12 builds upload keys and nothing else.** Derived keys belong to the worker (D-70). It writes the `media` migration, which also enables `pgmq` and creates the `jobs` queue, and the `start_upload` and `complete_upload` SQL functions (D-95, D-122). It presigns with `@aws-sdk/s3-request-presigner`, which S-01 installed (D-109). It writes no query on `venue_verification`, which S-15 creates along with the verification check (D-122). It depends on S-03 for joined members and S-04 for sub-events, not on S-11, which calls it. It gives `media.sub_event_id` no `ON DELETE` action and replaces S-04's `delete_sub_event` with one that refuses a sub-event with any `media` row (D-121). Its album-open check ships switched off behind one constant, because nothing can open an album until S-31, and the resume path is the one to test hardest: a photo killed between pre-flight and completion must upload on relaunch, not vanish as its own duplicate (D-82).

**S-10's queue belongs to an account.** Each queued item uploads only under the session of the account that queued it, and My Media shows each account only its own (apps/mobile/AGENTS.md). The team hands phones around at the demo.

**S-10 builds the SQLite table that S-11's loop moves photos through**, with a state for every answer in arch §4.3, so S-11 writes no local migration. A photo stays in the table after it uploads, and `POST /events/{eventId}/media/status` tells the phone when it is published or deleted. That endpoint reads only the caller's own rows, so its API PR carries a negative test for another member, another event and each membership that is not active. S-10 builds the queue banner with its waiting and uploading counts. S-15 supplies the check-in notice, S-16 adds Scan Venue QR to it, and S-17 supplies manual check-in and separates queued, waiting-album, waiting-check-in and uploading counts. S-09 writes the line that replaces the hidden camera button (D-136, D-145, D-156, D-157).

**S-09 persists both camera modes before S-30 exists** (D-153). Local Only inserts directly as `local_only`, never through a temporary queued state. A durable Public draft retains the original until the gallery save succeeds; a stable capture id makes its later queue handoff idempotent. S-09 adds the local SQLite migration and backup exclusions for files and metadata, using a local iOS native helper and Android config-plugin rules with no new external dependency. Native rebuilds and physical iOS and Android checks are required. S-30 owns the full viewer, local deletion and queued-Public conversion. S-09 has no shared-schema stage and builds only mobile against the existing event, schedule and queue contracts.

**S-11 is one pipeline with no role branch** (D-58, HB §7). It PUTs the thumbnail S-10 made when the photo entered the queue, which shows the unblurred photo, so it goes to R2 by presigned PUT and never into the pre-flight JSON (D-69, D-146). It always sends a capture time (D-147). S-11 also owns the loop that calls S-12's endpoints and moves each queued item by the table in arch §4.3 (D-97). That loop is the upload queue's state machine, so a human reads it before it merges.

**S-14 uploads in the background only under the account that queued the item**, the same rule as S-10's queue. It calls S-11's runner and never starts a second loop, which would send two pre-flights for one photo (D-146, D-158). It has one mobile build and no schema stage because the upload contracts already exist. The local Expo module adds no external dependency and requires both native builds. S-14 also fixes request cancellation during token lookup or refresh, while preserving the installed verification gate. Physical iOS and Android checks cover backgrounding, screen lock, expiry, notification refusal, offline/reconnect, account changes and kill/relaunch.

**S-13 writes the `media` SELECT policy** that Realtime needs, the first one after `health_check`. It checks membership through a `security definer` function (arch §1, D-73). A human reads it before it merges.

**S-13 also builds the image-serving endpoint, without the subject's file** (D-93). It is `POST /events/{eventId}/media/images` (D-148). It takes a batch of media ids, leaves out any the requester may not see under arch §1's media rule, presigns the public file or public thumbnail from its column, and returns the cache key (D-86). Write its negative test first (HB §11.3), and get it a human read, because it is the serving check. S-21 adds the subject's own file and the own-variant flag to this endpoint; nothing else serves an image.

**S-13's album follows the schedule's sections, oldest sub-event first, and sorts each section by `captured_at`, newest first, then by `id`** (D-137, D-147), under every chip and filter and in its keyset pages. A photo Realtime delivers late takes its place by capture time, not the top. S-13's migration adds the index on `media (event_id, sub_event_id, captured_at desc, id desc)` that those pages read, and adds `media` to the `supabase_realtime` publication (D-148).

**S-13 owns Home's pre-event cover state and its empty state** (D-138, D-148). S-31 draws the Album Closed banner and S-28 the download button. S-13's Realtime also feeds My Media's status badges (D-145).

---

# Phase 4 — location verification

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-15 | On-device GPS check, server re-validation, queue gate, `venue_verification`, and writing pre-flight's verification check | §4.5, §4.14, §4.10, D-14, D-36, D-89, D-122, arch:sub_event, arch:venue_verification, D-146, D-155 | U | S-11, S-12 |
| S-16 | Venue QR: one per **venue**, Admin preview, PNG print export and conditional regeneration, the Sub-event Detail entry, Scan Venue QR on My Media's existing check-in notice, a full-screen scanner (no tab), and **durable offline scans** with their times | spec §4.5, spec §4.14, spec §2.5.3, spec §2.5.7, spec §5.2, hb §5.3, D-17, D-85, D-127, D-131, D-133, D-145, D-152, D-155, D-156, arch:venue, arch:venue_verification | C | S-15, S-05 |
| S-17 | Conditional manual check-in, labelled "Check In Manually", selected-sub-event attendee filtering, and separate queued, waiting-album, waiting-check-in and uploading counts | spec §4.5, spec §4.4, spec §2.5.3, spec §2.5.7, spec §5.2, hb §5.3, D-133, D-143, D-145, D-157, arch:membership, arch:venue_verification | B | S-15, S-06 |

**S-15 is the security-sensitive one.** The client gates optimistically, the server is the authority, and nobody trusts a client-supplied `verified: true` (D-16). Photos carry no location. The device keeps one reading per sub-event when its check passes and sends it with the next pre-flight (D-89). The event response also carries the user's server-side verification state, so a Force Verify or a verification on another device unlocks this device's queue (spec §4.5). The gate is the `unverified` row of S-11's queue table (arch §4.3), and the reading rides on S-11's pre-flight call, so S-15 changes the upload queue's state machine and a human reads that change before it merges. S-15 moves `waiting_verification` photos back to queued through the release S-11 exports, for the sub-events that passed only (D-146, D-155). The Admin is exempt from the gate, as a Photographer is, and the API judges every reading with the same `readingMatches` the phone runs (D-155).

**S-16 extends two merged screens.** S-05 supplies Invite and S-15 supplies My Media's check-in notice, including the ended-sub-event message. S-16 adds the venue QR controls and scanner, and enables D-127's Admin-only Sub-event Detail row. Its schema stage adds QR contracts, the `qr` verification method and service-role-only management functions; API and mobile builds follow. QR acceptance and regeneration share the event lock, so a rotated secret cannot gain a new check-in. One request holds at most 15 GPS and 15 QR records, with snapshot consumption and startup recovery. `react-native-qrcode-svg` is the approved direct dependency for PNG printing, and the OpenAPI-generation exception also covers S-16. S-17 retains manual check-in, the attendee filter and queue counts. Deleted-photo dedup remains S-22's work (D-156).

**S-17 extends the inherited attendee and verification contracts.** Its schema stage extracts VerificationState and adds active-attendee coverage, check-in query fields and Force Verify request/response schemas without changing Pending Approvals. API adds one service-role-only manual RPC and extends list_attendees; mobile adds the selected-sub-event filter, confirmation and count projection. Manual repeats preserve their first server timestamp and access counter, while removal/rejoin invalidate an older action. The ended-sub-event notice already exists, and the OpenAPI exception also covers S-17 (D-157).

---

# Phase 5 — the AI worker and face blur

The heaviest phase. Ukasha owns most of it because the worker is his, so hand him nothing from Phase 6 until this lands.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-18 | InsightFace model resident at startup, warmed up before `/health` answers 200, read by the jobs S-20, S-21 and S-25 add. S-18a built job dispatch, so S-18 registers no job. The model files come from deploy, never a download at startup (D-169) | HB §6, HB §14.5 Phase 5, D-40, arch §5 | U | S-18a, P0-5 |
| S-19 | **Blur regions**: drawing a rectangle on a photo (Guests and the Admin), the endpoints and `manual_blur_region`, removal by the drawer or the Admin. Build this before S-20 | §4.11.4.4, D-83, HB §14.5, arch:manual_blur_region | B | S-13 |
| S-19a | `blur_region` job: regenerate a photo's files and thumbnails with every stored blur region, at new versioned keys | §4.11.4.4, D-83, D-60, D-69, arch §5, arch:manual_blur_region | U | S-18a, S-19 |
| S-20 | Face detection, embeddings, matches stored on `face` rows, reference photo upload per event from Event Preferences (up to 5 per event, one face each, rejected otherwise), the `face_reference` migration with `event_id`, `reference_process` job | §4.11.2, §4.11.3, §4.2, D-74, D-29, D-91, arch §5, arch §6, arch:face_reference, arch:face, D-141 | U | S-18 |
| S-86 | **Faster face models**: SCRFD-500M run at 640 and then 1600 pixels in place of SCRFD-10G, EdgeFace-Base in place of the ResNet-50, both files fetched and checked by hash as `buffalo_l` is, `buffalo_l` removed, and the dev project's photos and references processed again | D-210, D-92, D-169, arch §5, arch §6, HB §6 | U | S-20 |
| S-26 | **Threshold calibration.** Measure on about 30 real photos; record in ARCHITECTURE.md §6 and set the two constants in `worker/app/ai/matching.py` in the same PR | HB §11.4, arch §6, D-173 | U | S-20, S-86 |
| S-21 | Blur pipeline: public file and one variant per DNP subject (N+1), their blurred thumbnails, every stored blur region applied, S-19a's `blur_region` extended to every subject's file and thumbnail, versioned keys on the rows, the subject's file and own-variant flag added to S-13's **image-serving endpoint**, retire `thumbnail_dims` | §4.11.4.1, §4.11.4.2, §4.11.4.3, §4.13, D-57, D-60, D-69, D-72, D-83, D-86, D-27, D-30, arch §1, arch §3, arch §5, arch §6, arch:subject, arch:dnp_subject, D-93 | U | S-13, S-19a, S-20 |
| S-22a | `media_delete` job: delete every object under a deleted photo's `{media_id}/` prefix and its `face`, `dnp_subject` and `manual_blur_region` rows, and skip a deleted photo in every other job | §4.21, D-130, D-96, arch §5, arch:media | U | S-21 |
| S-22 | Single photo view: pager, metadata overlay, **self-visible marker**, pinch-zoom, the action bar with Flag, Blur a region (opening S-19's screen) and Delete for the uploader and the Admin, permanent, with its confirm, `DELETE /media/{mediaId}` and `delete_media`, `photo_flag` and `POST /media/{mediaId}/flags`, `GET /media/{mediaId}`, and the migration that lets a deleted photo upload again | §2.5.6, §4.11.4.2, §4.21, D-77, D-60, D-130, D-160, D-179, HB §4, arch:media, arch:photo_flag | B | S-21, S-22a |
| S-23 | Find My Photos inside one event, against that event's references, the People half of the filter sheet, and the Recognized Faces strip, from stored matches, **viewer-scoped filter** | §4.11.3, §4.11.4.2, §2.5.2, §2.5.6, §4.10, D-74, D-29, D-35, D-141, D-176 | C | S-20, S-13, S-21, S-22 |
| S-25 | `reprocess` job: retroactive DNP for the one event it was turned on in, reference changes, late joiners, blur regions kept, **thumbnails included** | §4.11.4.5, D-69, D-27, D-66, D-83, D-84, D-129, arch §3, arch §5, D-142 | U | S-03, S-07, S-07a, S-20, S-21 |
| S-24 | Review Queue: blur regions (Keep / Remove) and flagged photos (Keep / Delete, permanent). No removed photos and no Restore | §2.5.7, §4.11.4.4, §4.21, D-83, D-24, D-130, D-181, arch:manual_blur_region, arch:photo_flag | U | S-19a, S-22, S-07a |

**S-19 first, before the ML work.** No ML, and it is the escape hatch when automatic matching misses something live (HB §14.5). S-19 is the screen, the endpoints and the table; S-19a, Ukasha's, is the worker job, so worker code stays with the worker owner. Before S-21 there are no subject files, so S-19a regenerates the public file and thumbnail only; S-21 and S-25 then apply every stored region to the files they write (root invariant 6). The rectangle is stored as fractions of the upright stored image, the frame the worker's face boxes use (D-99). Its real entry point is S-22's action bar; until S-22 lands, reach the drawing screen through a development-only long-press entry on Home, and S-22 deletes that entry.

**S-19 merges on the same day as S-19a**, once S-19a's PR is ready (D-170). A worker without `blur_region` archives the message and clears the photo's `processed_at`, so every region drawn before S-19a lands takes its photo out of the album.

**S-20 also builds setting a profile photo**, for the signup step in spec §2.1.1 and for S-29's Settings row. It writes `avatar_key` and nothing else, because the profile photo is never a reference (D-141). S-01 left it out. Its reference photos screen opens from Event Preferences, which S-29 builds; until S-29 lands, reach it through a development-only route. S-20 writes the `face` table and the detect, match and cluster functions and registers no `face_process`, which S-21 does. It enqueues no `reprocess`, and its reference delete has no last-reference guard; S-25 and S-29 add those (D-172).

**S-26 comes straight after S-86**, so the thresholds are measured once, on the models that stay (D-210). Until arch §6 had thresholds the worker matched nobody (D-104), so S-21, S-23 and S-25 could not be tested on a real match. Its worker PR merged with provisional values and its issue stays open until the team's photos are measured (D-182). Wipe the dev project's photos both times arch §6's match threshold changes: one written before it blurs every face and `reprocess` never rebuilds it (D-180).

**S-86 was added on 2026-12-23, after the rest of this phase merged** (D-210). It changes `worker/app/ai/model.py` and `faces.py`, `worker/app/ai/fetch_model.py` with `worker/models.sha256`, and `scripts/provision.sh` and `deploy.sh`, which fetch the files. The second pass adds only a face that overlaps every face of the first pass by less than 0.4. A working version is the `TEAM` part of `.slices/perf-audit/server/e2e.py`, with the two files in `.slices/perf-audit/models/`. Git ignores `.slices/`, so they exist only in Ukasha's own clone.

**S-86 starts by finding who publishes the EdgeFace-Base file**, because the audit did not write its source down. Compare the publisher's hash with `b56942f072c67385f44734b9458b0ccc4a2226888a113f77e0c802ad0c77b4c3`, or export the file from the authors' own release and measure again. SCRFD-500M is `det_500m.onnx`, `5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a`; check it against InsightFace's own pack. Then decide where the server and CI fetch both from.

**S-86 is done when** the 17 photos in `worker/bench/photos.sha256` give at least the audit's 84.4% of faces on the server, the same Do Not Publish people are hidden as before, and the dev project's photos and references have been processed again, because old and new vectors do not compare. Both thresholds stay provisional until S-26.

**S-21 is the riskiest slice in the project.** It adds the subject branch to S-13's image-serving endpoint, the most sensitive authorization check in the system (HB §5.2, D-93). Write its negative test before the endpoint (HB §11.3). The same PR removes the `thumbnail_dims` enqueue, because left in place it publishes unblurred photos (D-72). When it merges, wipe the dev project's photos and reseed them through the real pipeline: photos `thumbnail_dims` processed have no `face` rows, so `reprocess` can never blur them (root invariant 10). Until S-26 set provisional thresholds, the worker blurred every face and matched nobody (D-104, D-182).

**S-21's schema stage creates `dnp_subject` and adds `membership.dnp_activated_at`**, the column only, because `face_process` reads it and S-29 comes after S-25 (D-174). S-29 keeps the activation function and the drop of the column on `subject`. S-21's tests set the column directly. The `complete_upload` change that sends `face_process` is a migration of its own, pushed to the dev project only in the sitting that deploys the worker with `face_process` to the dev server, because an older worker archives `face_process` as a job it does not have and the photo never publishes (arch §5, hb §13.4). That migration rides on S-21's worker branch, so S-21's schema could merge to `main` before the worker build, because S-23's migration reads its column. The first `supabase db push` from the worker branch sends it, so that push happens in the sitting that deploys that branch's worker, and the dev server then runs an S-21 branch until the stack merges (Ukasha, 2026-11-25). **S-21 also adds the unsigned-GET check of hb §11.3 against the dev bucket**, because S-13's test signs with a fake presigner and never reaches R2. **S-21 and S-26 each wipe and reseed the dev photos if they merge second:** a photo `face_process` handled with no threshold has every face blurred and no match, `reprocess` skips it because its subjects did not change, and its next `blur_region` would then unblur its faces (arch §5, arch §6).

**S-23 fails silently if built wrong.** A global exclusion passes every test written from another viewer's perspective and returns nothing for the subject (D-46). Write the positive test: a DNP user runs Find My Photos and gets their photos.

**S-23 reads `membership.dnp_activated_at`, which S-21's migration adds** (D-176). One SQL function decides which faces a viewer may see, and the person filter, the People list and the strip all call it. S-23 mounts the strip on S-22's single photo view and deletes the development-only route it used before S-22 landed. Its tests write `face` rows as fixtures, and its device check waits for S-21 and S-26 on `main`.

**S-22's marker is a correctness requirement, not polish** (D-26). Without it a missed match is undetectable by the only person who could report it.

**S-25 looks skippable and is not.** Three things break at once without it (HB §14.5 Phase 5). It regenerates thumbnails as well as full files; forgetting them throws nothing and shows the face in the grid only (D-69). It adds the enqueue to S-03's and S-07's join paths, so a Do Not Publish user who joins late is blurred in the photos already there (D-84). And it applies every stored blur region to what it regenerates, or a region someone drew disappears on the next run (root invariant 6). It also adds the `reprocess` enqueue to S-20's `reference_process` and reference delete (D-172).

**S-24's Remove on a blur region** deletes the row and enqueues `blur_region`, which rebuilds the photo without it. Delete on a flagged photo calls S-22's `delete_media`, and nothing restores it (D-130).

**S-22a before S-22.** S-22's `delete_media` sends `media_delete`, and a worker without the job archives the message on its first try, leaving the deleted photo's files in R2 (arch §5). S-22a tests the job with messages it sends itself.

**S-22's delete must be safe to repeat.** S-30 calls `DELETE /media/{mediaId}` from My Media and retries after a lost answer, so a repeat by the same caller on a photo it already deleted answers as the first call did (D-160).

---

# Phase 6 — the rest

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-28 | Download and Share: multi-select, save to gallery, the share sheet, through the image-serving endpoint with no separate path (D-57) | §4.15, §4.13, §4.10, §2.5.6, D-184 | C | S-21, S-22 |
| S-29 | Account Settings with its groups, theme, Event Preferences from the avatar, the **per-event Do Not Publish activation flow**, and the migration that drops `subject.dnp_activated_at` now that S-21 has put the column on `membership`. Reference photo management is S-20's | §4.19, §2.5.9, §2.5.11, D-35, D-56, D-87, D-129, D-132, D-140, arch:membership, arch:subject, D-141, D-143, D-144, D-146, D-183 | B | S-01, S-06, S-20, S-25 |
| S-30 | My Media viewer for every photo, Delete for every photo of the account, and Move to Local Only for queued, draft and published photos, reusing S-09's storage and backup exclusions and S-22's `DELETE /media/{mediaId}` | §4.12, §2.5.3, D-34, D-130, D-145, D-153, D-160 | C | S-09, S-22, S-22a |
| S-31 | The §2.5.8 screens no earlier slice builds (Access Removed, Consent re-gate, Supabase unavailable), consent screens, the Manage live status card, the album open/close **toggle** with its confirm dialog and the Realtime event that flips the banner, and switching on pre-flight's album-open check | §2.5.8, §4.18, §4.9, §2.5.2, §2.1.4 Phase D, arch §1, D-82, arch:event, arch:consent, arch §4.1, arch §4.3, D-146, D-161 | B | S-08, S-13, S-12, S-07a, S-11 |
| S-31a | Delete and archive event from Event Settings' Danger Zone, and the 14-day read-only window after a delete | §4.3, §4.21, §2.5.7, §5.6, D-184, D-185, D-118, D-148 | C | S-07a |
| S-27 | Push notifications, two channels only, deep links, including the Album Lifecycle push for an event archived or deleted | §4.16, §2.5.10, arch:push_token, arch:profile, D-142, D-185, D-186 | C | S-07, S-31, S-31a |

**S-31 writes the `event` SELECT policy** for the Realtime event that flips the album banner, the same way S-13 wrote the one on `media` (arch §1). A human reads it before it merges.

**S-31 also writes the `consent` migration**, as the first slice to write that table. S-01's signup ends at Home with no consent screen, so the gate blocks every account with no row for the current policy version, the ones made before S-31 included (arch:consent).

**S-29's DNP flow is the most sensitive UX in the app** (D-31, HB §15). Not a toggle, and set per event (D-129). Get it right in this slice rather than polishing it later. Its migration drops `subject.dnp_activated_at`; S-21's added `membership.dnp_activated_at` (D-174). The activation is one SQL function that sets the column and enqueues `reprocess` for that event (arch:membership). "Upload over Mobile Data" and the default Viewfinder mode live on the phone in MMKV; the push toggles are `profile.notify_approval` and `profile.notify_album`, which S-27's sender checks.

**S-29 also puts the avatar in the Event shell header**, in the slot S-08 leaves for it, and it opens that event's Event Preferences, whose account row opens Account Settings (spec §2.5.11, D-132).

**S-29 upgrades the shared avatar presigner and the Attendees, Pending Approvals, Uploaders, and People mappings** to read the event's membership flag (`D-183`). S-06, S-07, S-13, and S-23 return initials until that upgrade rather than use the old account-wide flag (D-143, D-144). S-29 also makes Cancel Request retain the row with status set to `removed` instead of deleting it, as reject already does, or the flag that D-129 never clears goes with the row (D-144). S-29 also adds the last-reference guard to S-20's reference delete, reading the membership column S-21's migration adds (root invariant 8, D-172, D-174).

**S-29's Upload over Mobile Data toggle writes the MMKV key S-11's runner reads** (arch §4.3, D-146).

**S-29's Camera Starts In control writes S-09's device preference** (spec §4.19, D-153). MMKV store `device-preferences` holds `cameraStartsIn`, whose values are `public` and `local_only`, with Public as the default. Changing the running camera's mode never writes that preference.

**S-31's Access Removed replaces the interim state S-08 shows on a `not_member`** inside the Event shell (D-118).

**S-30 moves a published photo off the server.** It downloads the file the image-serving endpoint gives the account, stores it, then calls S-22's delete (D-160). A published row that holds a full file is a move in progress: a `deleted` status completes the move instead of removing the photo, and a launch resumes the delete. Two paths delete a queue row on `deleted` today, `QueueStore.reconcileMedia` for the status read and `applyMediaChange` for Realtime, and both need that exception.

**S-31 adds the album state to the event response** when it switches the album check on, and moves `waiting_album` photos back to queued through the release S-11 exports once it shows the album open (D-146). It also draws the Album Closed banner on Home, which S-13 leaves out (D-148), and the album-closed row in My Media's status banner, because a Photographer never sees Home (D-161).

**S-28 builds download for events that are not deleted.** Multi-select saves at most 50 photos, and Share sends one (D-184).

**S-31a keeps a deleted event readable for 14 days.** Its active Guests and Admin still get the event, the Events list entry, the album, the image-serving endpoint and every other read Home and the single photo view make, with the event marked deleted, so they can save photos. A Photographer, every write and every other event endpoint get 404, and from day 15 so does everything (D-184, D-185). The serving endpoint's change and the upload queue's release rule are human-read surfaces.

**S-27 builds the push sender**, and S-31a's delete and archive endpoints call it for the Album Lifecycle push (D-185, D-186).

**S-27 writes `membership.last_viewed_at`** when someone opens an event, because the "new since last visit" dot reads it (arch:membership) and no earlier slice writes it (D-118).

---

# Phase 7: baseline

Every later phase waits on this one. It runs from 2026-12-04 to about 16 December 2026 (tentative). Phases 7 to 17 follow D-188 (priority, gates, the metric set and the rules that changed), D-215 (the order from Phase 10 on), D-189 (testing and devices) and D-201 (every slice leaves the app working, and the gate's `preview` APK). Ukasha set the owners below on 2026-12-05 and can move any slice. B and C work on Windows, so a step that needs the iOS simulator goes to Ukasha, whoever owns the slice. S-86, the faster face models, and then S-26, the threshold calibration, also run in this phase, and B and C each owe S-26 10 photos. Ukasha dropped the stable stack's slice on 2026-12-10 (D-201).

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-32 | **Metric harness and the v1 baseline**: scripts that measure D-188's metric set on the Redmi Note 10 Pro, the Pixel 7 Pro and the iOS simulator, results as JSON in `bench/results/` with the commit and device, a script that draws the tables and charts, the cheap metrics in CI, and the first run on `main`, tagged v1 | D-188, D-190, D-196, HB §16, HB §11.5 | U | |
| S-32a | **Workflow for slices one developer owns**: one PR per slice with a commit per stage in the slice skill (both copies), hb §12 and `AGENTS.md`; the CI job running the RLS and worker SQL suites against a throwaway Postgres with an `auth.uid()` shim on the runner; the `build repo` stage; and a committed Claude Code hook that asks before starting the VM and before any force push | D-195, D-197, D-167, D-116, HB §12 | C | |
| S-33 | **Test app id, `testID`s and screen capture**: the test app, `me.momentlens.app.test`, a development build added to S-32's `APP_VARIANT` setting, so no run touches the real install on the Pixel; `testID`s on every screen's controls, required by a lint rule; one Maestro smoke flow through sign-in, join, capture and the album on the Pixel, and through sign-in, join and the album on the iOS simulator; a screen catalog in development builds and the bench build, never under the real app id, that opens each screen in a fixed state (loading, empty, loaded, Do Not Publish on, error, light and dark); and a capture script that saves screenshots and tap-target sizes from the Pixel and the iOS simulator and frame times from the bench build on the Pixel, so an agent sees what it built | D-189, D-196, D-198, HB §11.2, HB §13.1 | C | S-32 |
| S-34 | **Stack upgrade**: every tool and library moved to the newest version out for two weeks where it builds faster, runs faster, lasts longer in support or a later slice needs it, including Expo SDK 58 with every library it moves, macOS 27 and Xcode 27 on the Mac, a native rebuild on every machine, `docs/StackDocs.md` with each dependency's docs at its pinned version, and the metric set run before and after | D-188, D-196, D-199, HB §10, HB §18.4 | C | S-32, S-33 |

---

# Phase 8: test pass and delta audit

From about 16 December to 29 December 2026 (tentative). Ukasha runs the manual pass while agents audit. The audit runs on Opus, with Sonnet only for inventory and measurement runs, at most four agents at once, each writing its findings to disk so a later session resumes the run (D-188).

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-36 | **Platform guideline research**: read Apple's Human Interface Guidelines as they stand for iOS 27, Android 17's behaviour changes for apps targeting API 37 on developer.android.com, and the current Material 3 pages for sizes, targets, accessibility and motion without the Expressive styling D-191 rejected, and write the rules the redesign follows into new numbered parts of hb §15, each with its source link and the date it was read | D-191, D-202, HB §15, HB §16.5 | B | S-34 |
| S-37 | **Test checklists**: one per device (Pixel, Redmi, iOS simulator), built from spec §5's error paths, every slice's definition of done, the common edge cases and the three flows D-198 moved from Maestro (sign-up, a Do Not Publish face for a second viewer, the queue while location is denied), with the privacy checks marked for a recording | §5, D-189, D-198, HB §11.2 | B | S-33 |
| S-38 | **Manual test pass 1**: Ukasha runs the checklists on `main` on the dev server, agents drive a device for some checks, and the results go to `tests/passes/` with the recordings. Each failure becomes an issue | D-189, §5 | U | S-37 |
| S-39 | **Delta audit**: about 17 threads: re-check every open November finding against today's code (6), audit the code merged since the November audit's baseline, Phases 5 to 7 and S-38's tool fixes (6), and audit every screen against S-36's rules (5), then one synthesis that files an issue for each finding S-40 fixes, one per S-41 area and one listing S-54's screens. The run's briefs, rules, script and synthesis are committed under `audits/2026-12-delta/` so S-83 can run it again on any machine | D-188, D-203, HB §18.8, §5 | C | S-36, S-38 |

**S-38 starts by removing the 151 `loadtest-NNN@momentlens.test` accounts** and the load-test event the November audit left on the dev server, if they are still there. Each deletion needs Ukasha's yes at the time, because it cannot be undone.

---

# Phase 9: fixes

From about 30 December 2026 to 8 January 2027 (tentative), followed by the Phase II document week, which holds no slice work. These rows are buckets. S-38's issues and S-39's synthesis fill them, and a finding that the redesign would rewrite anyway moves into Phase 15.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-40 | **Privacy and correctness fixes**: every finding that could publish an unblurred face, show a file to the wrong person or lose a photo, each with a negative test that failed before the fix (issues 305, 307, 303, 304 and stronger 4-cell blur; #306 moves to S-86 per D-210) | §4.11.4, §4.13, §5.4, §5.5, D-57, D-73, D-212 | U | S-38, S-39 |
| S-41 | **Remaining fixes by area**, one PR stack per area, highest severity first, until the phase gate | §5, D-188, D-213 | C | S-40 |

**S-40 covers issues 305, 307, 303, 304 and backlog item 11 (`CELLS = 4`)**, finalized at the read-back on 2026-12-26 (D-212). The migration needs a timestamp after `20261224190000`. Together they amend D-69, D-103, D-122, D-171, D-176, D-178, D-179, spec §4.11.4, spec §4.13, arch §3 to §5, root invariants 2 and 13, and the package `AGENTS.md` files. Issue 306 (crowd-detection miss at 640 px) moves to S-86 (D-210), and upload byte caps stay in S-41.

**S-40, issue 305: a face that matches two Do Not Publish subjects is blurred for both.** The worker marks such a face in a new column, `face.dnp_shared`, set by `face_process`, `blur_region` and `reprocess`. A subject's own file (`dnp_subject`) is written only when that subject has at least one unshared face in the photo, and a shared face stays blurred in every file. `list_album` (person filter), `list_people` and `list_photo_faces` hide `dnp_shared` faces while keeping `matched_subject_id` set so they never enter Unknown clusters, and `GET /media/{mediaId}` counts `dnp_shared` toward `hasPrivacyBlur` (D-212). `reprocess` rebuilds a photo when `(dnp_subject_id, dnp_shared)` changes. After the deploy, each event with two or more subjects needs one `reprocess` sent by hand. The cost: a person whose face is shared sees their own face blurred and cannot find that photo in Find My Photos.

**S-40, issue 307: every key the worker writes also carries a 12-hex attempt token**, `public_v{n}_{attempt}.jpg`, so two workers never write one key (D-212). Three checks on `dnp_subject` (`dnp_subject_variant_key_check`, `dnp_subject_variant_thumb_key_check`, `dnp_subject_variant_version_check`) fix the key's format and change `NOT VALID` in the same migration so pre-S-40 dev rows stay valid until rebuilt. An attempt that loses the version check deletes only the files it wrote, and deletes nothing after a lost connection, because its commit may have succeeded.

**S-40, issue 303: an upload link works once.** The API signs `If-None-Match: *` on every PUT (photo, thumbnail, cover, avatar and reference), and the phone treats 412 as already stored across queue, cover, avatar and reference uploads (D-212). The worker compares the upload file's SHA-256 with `media.content_hash` before decoding in `face_process`, `blur_region` (first-try archive + unpublish) and `reprocess` (per-photo unpublish + carry on). Completion checks object size and deletes any 0-byte object before answering `upload_missing` across media, cover, avatar and reference endpoints, returning 500 if that delete fails so retries never loop on 412. The API and the app ship together, because an installed build without the header cannot upload. The load test and bench tools send the header too. R2 does this, tested on the dev bucket on 2026-12-25: of two uploads sent at the same moment one was stored and the other got 412, and a request without the header got 403.

**S-40, issue 304 and stronger blur: the worker makes the 300px WebP thumbnail for every photo**, the phone's own thumbnail is never published (enforced by a check on `media`, validated after a backfill of the older rows, and a guard in the serving endpoint, keeping `PreflightUploadResponse` unchanged), and `worker/app/blur.py` changes `CELLS` from 8 to 4 (D-212). Existing blurred dev photos pick up the 4-cell blur on S-26's wipe (D-180) or manual rebuild.

**S-41 also takes every item marked S-41 in the backlog** near the end of this file. PRs 334 to 337, merged on 2026-12-25, already took part of issues 308 and 312. Finalized at the read-back on 2026-12-26 (D-213, "Fix all. Not some."): S-41 ships all remaining findings from #297, #298, #300, #301, #308 to #314, and every S-41 backlog item across a 6-PR stack (`docs/s-41-rulings`, `feat/s-41-schema`, `feat/s-41-api`, `feat/s-41-worker`, `feat/s-41-mobile`, `feat/s-41-repo`), including cover blur, 14-day startup retention and R2 orphan sweeps, 600 px thumbnails and 2048 px display files, `expo-secure-store`, rate limits, byte caps, JPEG decode hardening, stdlib `/health`, list pagination and join summary, server isolation, PR mutation gate, and doc cleanup.

---

# Phase 10: core slices for the server work

Two slices that later phases build on, taken out of the redesign so that the server work does not wait for it (D-215). Both change the API, the worker or the app's data code, and both run on today's screens, so neither needs the redesign or the performance phase first. The only slice they wait on, S-41, closed on 2026-12-28, so either can start now. S-66 needs S-57, and S-78 needs S-55. There is no Phase 11: its slices are in Phase 16.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-55 | **Thumbhash placeholders**: one thumbhash for each version of a photo, the public one and each Do Not Publish subject's, computed by the worker from the pixels of that version's files (from the verified upload for a photo with nothing to blur), returned by the image-serving endpoint with each URL, and drawn until the image loads | §4.13, D-191, D-57, arch:media, arch §5 | U | S-41 |
| S-57 | **Change feed and the refetch storm**: a change number per event and `GET /events/{id}/changes?since=` on Express, under the album's viewer rules with a Photographer seeing only their own uploads, Realtime only waking the app, and the app patching its cache from the feed instead of refetching, so a live update costs a phone one small feed request in place of every loaded album page (245 album and uploaders calls per published photo in November) | §4.9, §4.10, HB §16, D-192, D-216 | U | S-41 |

**S-55 returns a viewer's thumbhash from the image-serving endpoint**, the one place that picks each viewer's file, so it changes a human-read surface (D-68). A blurred file gets its own hash, never the original's, or the placeholder shows the shape of a face that Do Not Publish hides (root invariants 3 and 13). Event covers, profile photos and reference photos are not served by that endpoint and get no thumbhash.

**S-57's feed is what S-66's sockets will wake**, so the app's live-update code changes once, whether the rewrite merges or stops (D-192). It gets a negative test for a Photographer, a removed member and a Do Not Publish subject (root invariant 4).

---

# Phase 12: backend

From about 16 January 2027 (tentative), with the fall finals (25 January to 7 February) and Eid (8 to 14 March) inside it. Only S-66 waits on Phase 10 (D-215). D-192 holds the target, the A/B order, the parity gate and the stop date, two weeks before the Phase III submission and 1 April on today's dates. S-65 and S-66 each merge when their own checks pass (D-222). No slice here rents a server: S-62 and S-66 measure on the dev server, and S-61 and S-82 repeat the comparison on rented machines from 5 May 2027 (D-218).

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-60 | **Data-layer fixes**: photos uploaded to the server's own disk first and sent on to R2 by a copier, with uploads going straight to R2 when the disk fills or the copier falls behind or stops, the worker's photos a second under load (0.54 in November), and the slowest queries S-32 measures | D-209, D-192, arch §3, arch §5, arch §7, HB §7, HB §16 | U | S-41 |
| S-62 | **A/B benchmark**: the k6 scenarios for six calls (D-192's five and the change feed), then six versions of the API on the dev server, one change at a time, each checked against today's answers, broken on purpose and timed alone and with Postgres, with the numbers in `bench/results/` and a scorecard that names the winner | D-192, D-218, D-219, D-220 | C | S-32 |
| S-87 | **Stored photo counts**: a table that keeps the number of album-visible photos in each sub-event, kept right by triggers on `media`, and `list_album` and `list_changes` reading it in place of counting the event's photos on every first album page and every feed answer that carries changes | D-220, D-216, D-73, §4.9, arch §1 | U | S-57, S-62 |
| S-65 | **The API on Bun**: Express, postgres.js and every route as they are, the runtime moved from Node to Bun 1.5.0 in `provision.sh`, `deploy.sh`, `verify.mjs`, `doctor.mjs` and CI, with every API test file, the RLS suite and every GET route giving the same answers on both | D-221, D-222, D-192, D-164, D-73, arch §1, HB §13 | U | S-62 |
| S-66 | **Live sockets**: WebSocket pub/sub with an album topic per event and an own-uploads topic per Photographer, the membership and role check on subscribe, the socket closed on removal, block, role change and event deletion, LISTEN/NOTIFY carrying ids and change numbers only, the app woken to S-57's feed and catching up from its last number after a reconnect, and A/B step 4 against Supabase Realtime | D-224, D-223, D-192, D-222, D-73, §4.9, §4.10, arch §1 | U | S-65, S-57 |
| S-67 | **Cutover from Realtime**: every API test file, the RLS suite and the negative tests with the live sockets in place, and the migration that drops the two SELECT policies and the `photo_unpublished` broadcast with the Realtime container, its two nginx routes, the function `active_event_role` and the two tables' publication entries | D-225, D-223, D-192, D-222, D-73, arch §1, arch §7, HB §13.3.1, HB §13.3.4, HB §13.4 | U | S-66 |
| S-88 | **Larger events**: a load test that fills one event with 1,000 and then 1,500 Guests on the dev server, and the Guest cap of 1,500 in the API, the app, the spec and the load test once both runs pass | D-227, D-226, D-225, D-33, D-224, D-102, §4.17 | U | S-67 |

**S-60's part 1 shipped early** (D-207, measured on 2026-12-23): uploads fetched ahead and derived files sent side by side, stored faces read in binary, the album and uploader queries, the API's own link signer and remembered tokens. On the server, 10 photos in an event already holding 2,000 went from 34.9 to 11.0 s, and one API process from 49 to 264 album opens a second. Still to do: the disk store below, and whichever query S-32's measurements still name as slow.

**S-60's part 2 is the disk store of D-209, one PR.** The app does not change, because pre-flight already names the address to upload to. It adds no dependency and no migration. Ukasha approved the plan on 2026-12-23. The full text is `.slices/near-store/plan.md` and the test version is `lab.patch`, `lab.sh` and `store.mjs` in `.slices/perf-audit/server/`; git ignores `.slices/`, so both exist only in Ukasha's own clone, and these notes carry what the build needs.

**S-60, the path of a file.** nginx takes and serves the bytes itself under `https://api.momentlens.me/files/`, with its WebDAV `PUT` and its `auth_request`, which asks the API whether the link is valid before a byte moves, so nothing passes through Express (root invariant 5). An upload goes to a temporary file and is renamed into `incoming/`. Completion claims it with a hard link into `waiting/`, which fails when a file is there already, because nginx's `PUT` replaces an existing file and ignores `If-None-Match` (D-212). A late second upload lands in `incoming/`, which nothing reads and a sweep empties after an hour. The worker reads the photo in `waiting/`, or from R2 when it is not there, writes derived files into `waiting/`, and flushes them to the disk before it sets `processed_at`. The copier, a systemd service of its own in `worker/`, sends waiting files to R2 oldest first, by when each entered `waiting/`, four at a time, with a Content-MD5 that R2 checks, and moves each into `kept/`. The folder is the only record of where a file is. Confirm first, with `nginx -V` on the server, that its build has both features.

**S-60, the copier's order.** Write a note naming the key, PUT to R2, check that the file is still in `waiting/` and unchanged, link it into `kept/`, remove it from `waiting/`, remove the note. A file gone from `waiting/` was deleted meanwhile, so delete the R2 object just written. A note found at start is handled the same way. Whoever deletes a file removes it from `waiting/`, then `kept/`, then R2, so a face hidden during a copy never comes back.

**S-60, when uploads go to R2 instead.** The copier writes a status file every second. The API and the worker use R2 when that file is 10 s old, when 2 GB wait, when the oldest file has waited 60 s, or when under 2 GB is free. The last three were starting guesses, and the server run of 2026-12-30 kept them (`docs/Benchmarks.md` section 4.4). The files get a space of their own, so they can never use up the space Postgres needs. The build picks its size for speed from the free space on the 64 GiB disk (D-217). Copied files are removed oldest first when the space is over 70% full. One setting in the server's `.env` turns the disk store off.

**S-60, which link a viewer gets.** After the serving endpoint's unchanged check: a thumbnail on the disk comes from the server, a full photo or a 2048 px display file comes from the server only until it is copied, and everything else comes from R2. Full photos leave the server because 150 Guests opening them could pass Azure's free 100 GB a month; whether the student subscription has that allowance is not confirmed. A server link whose file has left the disk goes to a second internal address of the API, which redirects to R2, because `auth_request` can only allow or refuse.

**S-60 changes the image-serving endpoint**, a human-read surface (D-68). A server link carries an HMAC-SHA256 over the method, the key, the expiry and, for an upload, the content type, with a secret of its own. A photo is capped at 40 MB and a client thumbnail at 1 MB, as D-213 has them, and signed links stay out of nginx's log. Its negative tests run against a real nginx in CI: no signature, an expired link, a link for another key, an upload link used to view, a view link used to upload, a changed content type, a path with `..`, and the API's internal address called from outside.

**S-60 updates the scripts that assume every photo is in R2.** `server.mjs status` shows what waits. `server.mjs down`, and a swap to the standby (HB §13.3), first wait until nothing does. `server.mjs worker stop` switches uploads to R2 and waits too, because a worker on a laptop cannot see the server's disk. `loadtest/lib/upload.js` accepts nginx's 201 and 204.

**S-60 rewrites root invariant 1** in `AGENTS.md` in the same PR, to "after every variant is safely stored, on the server's disk or in R2".

**S-60 keeps the disk store only if all three hold** on the server, in one run of about 40 minutes: one photo is at least 1 s faster than through R2, on the same phone in the same hour with the copier running; no finished photo is lost or damaged; and the API's p95 stays under 300 ms. The run is the Pixel comparison, then 10 minutes at 2 photos a second of 1 MB with faces, then 300 photos as fast as one machine sends them, then the copier stopped for 2 minutes, a VM restart during uploads and a full disk space, then every finished photo's hash in R2 compared with what was sent. A failure drops the work (D-209).

**S-62 keeps every version it measures**, each as a tag on GitHub, `ab/<version>`, that S-61's machines can check out in May, with the command that starts it (D-218, D-219). A merge here rewrites commit hashes and deletes the branch, so a commit alone can be lost. The Express version to compare with is `ab/express-node`: `2e61ebb`, `main` on 2026-12-31, with the 1 s cap on the wait before reconnecting to Postgres (PR 352).

**S-62's versions.** Express on Node, Express on Bun, Hono on Bun, Elysia on Bun, Express on Bun with Bun's Postgres client, and Express on Node with kept photo counts (D-219, D-220). Today's API, Express on Node, runs twice, and the gap between the two is the noise. Hono and Elysia carry every check Express makes and a route table of the same size. There is no S3 step, because the API signs its own links (D-207) and Bun's types for its S3 client, at 1.5.0, have no option to sign `If-None-Match`, which every upload link needs (D-212). They run on the dev server beside the live API, on ports of their own, against a throwaway database, with k6 on the server too.

**S-62's gates.** A version that fails one is out, whatever its speed. It gives today's status, body and headers on every checked request, refusals and bad input included; the wording of an error's `message` is not compared, because nobody but the logs reads it. It passes the negative tests on the album, the image links and pre-flight. It cuts off a slow client, refuses a malformed request, finishes running requests when told to stop, keeps Sentry's reports apart with no body in them, and answers again within 5 s, 10 times out of 10, after Postgres freezes and drops its connections, which today's API must be measured on as well.

**S-62's two runs.** The API alone: a fake Postgres replays answers recorded from the real one, so the API does all its own work and the database costs almost nothing. It gives the API's CPU for a request and its top speed, and it ranks the stacks. Then the whole server, with real Postgres, at one fixed rate that keeps the server under 3 of its 4 cores. It shows what a gain is worth. In both, all versions stay up and each round gives every version one short turn in random order, for 24 rounds, on the six calls in the shares the app makes them. A run that ends with under 20 CPU credits is dropped (D-220).

**S-62's scorecard.** Work done: requests for each core-second of the whole server, the API and Postgres together. Time taken: P50, P95 and P99 at the fixed rate, judged on P95. Memory: the API's, idle and loaded, judged on loaded. Scaling: P95 with 800 connections open; 1 process against more moves to the 8-core machines in May (S-61). Then the API alone, room to improve (the share of the API's CPU that is the framework, the client and our own code, from a profile) and cost (files changed, tests that no longer run unchanged, packages added), which are reported and not scored.

**S-62's rule for a winner.** Each version is compared with the simpler one round by round. It takes a heading when its average gain is at least 10% and the whole 95% range of that gain is past the noise, and it loses one the same way. It replaces the simpler version when it takes two or more of work done, time taken, memory and scaling, loses none of them, and passes every gate. A framework or client built on Bun also has to beat today's API when Express on Bun did not, so none wins on Bun's gain; one that beats today's API and not Express on Bun is Ukasha's to decide. Otherwise the simpler version stays. Fewer than 24 rounds, or 12 with 800 connections open, name no winner. The API alone, room to improve and cost settle a close call, which is Ukasha's to make. Kept photo counts are not a stack: they are judged on work done, and a win gives them a slice of their own, S-87.

**S-87 was added on 2026-12-31, because stored counts won S-62's work-done heading** (D-220). On the dev server they cut the API's and Postgres's CPU for a request by 19%, and Postgres's part from about 2.0 to 1.4 ms (`docs/Benchmarks.md` section 3.7). It does not wait on S-65 and S-65 does not wait on it, because the change is in SQL and works on Node and on Bun.

**S-87 starts from `bench/ab/kept.sql`**, the version S-62 measured. Its migration replaces `list_album` and `list_changes` under their own names, so the API's code does not change. The new table has RLS on and no policy (root invariant 14). The migration locks `media` against writes while it counts the photos already there, or a photo published in that moment is never counted. An album filtered by uploader, person or Unknown face still counts, because the stored number is the whole sub-event's.

**S-87's risk is a number that drifts**, which throws no error. Its tests compare the stored counts with a real count after a publish, a delete, a move to another sub-event, a sub-event's deletion, the worker's retention sweep, and two connections changing one sub-event at once, which must not deadlock with the lock on the event's change number (D-216). The done stage runs the same comparison on the dev database after the migration.

**S-87, what deletes and what moves.** The sweep is the only thing that removes an event's photos from the database: when an Admin deletes an event, its photos and its counts stay for 14 days (D-185). `delete_sub_event` refuses a sub-event with any photo, a deleted one included. No code moves a photo to another sub-event today. The count follows a move, but the change feed gives a move no number, so a slice that adds moves has to number them (D-216).

**S-66's subscribe check is a human-read surface**, as the RLS policies it replaces were (D-68, D-192). It gets a negative test for another user, another event, a removed member whose socket was open, and a Photographer, who must hear nothing about anyone else's photo. The API picks the topic, so no phone can ask for one (D-223).

**S-66's pass marks for A/B step 4** (D-223, D-224). On the dev server, 1,000 phones on the sockets alone: no update is lost, delivery has a P95 of 508 ms or less, and the API's P95 is under 300 ms. 508 ms is Realtime's P95 in the 1,000-phone run of 2026-12-23 (`docs/Benchmarks.md` section 4.1), when it held 201 connections. A miss stops the merge.

**S-66 then runs 3,000, 6,000, 10,000 and 14,000 phones** on the sockets (D-224). Each result is recorded and is not a pass mark. It says how many connections stayed open, whether an update was lost, the P95 of delivery and of the API, and what broke first: the server, the Mac or the home router. macOS lets one program open 10,240 files, which stops the Mac at about 3,000 phones (`docs/Benchmarks.md` section 4.3). So just before the runs Ukasha raises three limits with one `sudo` command: `kern.maxfiles` from 30,720 to 120,000, `kern.maxfilesperproc` from 10,240 to 60,000 and `net.inet.ip.portrange.first` from 49152 to 10000. A restart of the Mac undoes them.

**S-67 rewrites root invariant 14** in `AGENTS.md` to "RLS denies everything" in the same PR as the migration, and updates the stack list and `docs/ARCHITECTURE.md` §1 and §7.

**S-67 stops on the stop date.** If its gate is not green by then, Express ships, the branch stays unmerged, and S-67's issue closes with the reason, which lets Phase 13 start (D-192).

**S-67 takes Realtime off the dev server before it merges**, in one session from `feat/s-67`: the migration, the deploy, then `provision.sh`. Ukasha chose this on 2027-01-01, so that the gate is proved on the real server. Bringing Realtime back after that needs a new migration (D-116).

**S-88's rule** (D-225, D-226). Every phone is in one event. 1,000 runs first, then 1,500. Each run uses S-66's three marks: no update is lost, delivery has a P95 of 508 ms or less, and the API's P95 is under 300 ms. Both pass: the cap becomes 1,500. Only 1,000 passes: it becomes 1,000. 1,000 fails: it becomes 500, and a run at 500 has to meet the marks before that ships. Nothing waits on S-88, Phase 13 included.

**S-88's load test needs two changes first.** `loadtest/lib/plan.mjs` never puts more than 150 Guests in an event, and the API refuses the 151st, so the branch raises both for the test and runs on the dev server alone. The home network stopped new connections at about 1,850 phones in S-66 (`docs/Benchmarks.md` section 4.5), so the 1,500 run connects directly and needs no SSH connections, which the 8,400 run did.

**S-88 spreads the phones out before it runs** (D-227). The API, the app and the load test's phones get the wait, and `scripts/provision.sh` and Auth's settings get the new sign-in limit, before the 1,000 run.

**S-88 also looks at what else grows with an event's Guests**: the attendee and join-request lists, and the push notices that go to every member. The cap of 2,000 photos an event stays (spec §4.17).

---

# Phase 13: video

From about 1 April 2027 (tentative), with the Phase III document week (8 to 15 April) and the spring mids (26 April to 2 May) inside it. D-193 holds the product rules and D-194 the GPU rules. Video keeps every root invariant the photo pipeline keeps: `processed_at` written last (1), versioned keys (2), one serving endpoint (3), no media bytes through the API (5), every stored blur region applied (6), the hash over the uploaded bytes (7), stored embeddings on reprocess (10), N+1 files (11), and an unblurred client poster served only for a clip with no Do Not Publish face and no blur region (13). The clip itself is always served from a worker-written MP4 with its metadata stripped, never from the upload (D-193). The video controls and the player go into today's screens with today's components, and Phase 15 restyles them with the rest of each screen (D-215).

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-68 | **Video spike**: Modal's L4 and Colab through `colab --auth=adc`, each timed end to end (cold start, a warm run, a burst of 5 clips) to pick the cloud GPU, whether Colab's login holds on a headless server, HEVC encode times on the GPU and with `libx265` on the VM, detection on every frame and tracking on a 60 s clip, SAM 2's speed, and whether a 60 s clip uploads in one PUT over a venue's network, with results in `bench/results/` | D-193, D-194 | C | S-32 |
| S-69 | **Video in the spec**: amendments to the sections that say the app has no video, plus the limits, the error paths and a demo beat | §1, §4.7, §4.8, §4.13, §5.4, §6.2, §9, D-193 | C | S-68 |
| S-70 | **Video schema and upload**: the media row's kind, duration and codec, pre-flight's video limits and size cap, one presigned PUT straight to R2 (multipart only if S-68 finds that failing), the hash over the exact bytes, and the client poster thumbnail | D-193, §4.8, arch:media, arch §3, arch §4 | U | S-69, S-67 |
| S-71 | **Video in the Viewfinder**: a Photo and Video switch, recording within 60 s, 1080p and 30 fps, and Local Only for video | D-193, §4.7, §2.5.4 | C | S-70 |
| S-72 | **Gallery video**: "+ Add Media" accepts a clip within the limits and rejects one outside them with a message naming the limit | D-193, §4.12, §2.5.3 | B | S-70 |
| S-77 | **Leases and parallel workers**: workers in parallel on the server with jobs on one media row in queue order, a running job extending its own hidden time, no unhiding at startup, a key per attempt, a version change sent again as a fresh message, tries counted only on failure and handovers under their own limit, video on its own loop, and a heartbeat per worker saying whether it has a GPU, with a test that two workers never process one file | D-194, D-123, D-103, arch §3, arch §5 | U | S-60 |
| S-73 | **Worker video pipeline**: decoding, detection on every frame on the GPU and on every Kth frame and every scene cut on the CPU, each new face followed backward to where it entered, split tracks joined, one match per track, every track's box on every frame stored with its embedding, N+1 HEVC encodes tagged `hvc1` with HDR converted to SDR and the metadata stripped from every clip, and blurred posters, on the GPU and on the CPU | D-193, §4.11.2, §4.11.4, arch §5 | U | S-70, S-68, S-77 |
| S-74 | **Blur regions on video**: a box drawn on one frame, tracked through the clip, drawn again where it slips, its box on every frame stored, and the stored boxes applied on every regeneration | D-193, D-83, §4.11.4.4, arch:manual_blur_region | U | S-73 |
| S-75 | **Video playback and serving**: the serving endpoint returning the right version's MP4, the player in the photo viewer, the grid tile, download and share, and flags in the Review Queue | D-193, D-57, §4.13, §4.15, §2.5.6 | U | S-73 |
| S-76 | **`reprocess` and `media_delete` for video**: retroactive Do Not Publish from stored track embeddings and boxes, never a new detection, and deleting every object a clip has | D-193, §4.11.4.5, arch §5 | U | S-73 |

**S-70 depends on S-67 whether the rewrite merges or stops.** Merged, video's endpoints are written once, on the new stack. Stopped, they go into Express (D-192).

**S-75 changes the image-serving endpoint's authorization check**, a human-read surface (D-68).

**S-70 changes the upload queue's state machine**, a human-read surface (D-68).

**S-77 keeps S-40's per-attempt key format** (D-212) and updates arch §3 only if video adds a new key shape. `variant_version` stays in every key (root invariant 2).

**S-68's Modal run needs a payment card on Ukasha's own account**, with the spend limit set to $0 before the first run (D-194). Ukasha creates the account; an agent never does.

**S-68 picks the cloud GPU on the whole job** (D-228). It times from the server's request to the last blurred file in R2, three ways: one clip with no GPU running, one clip on a warm GPU, and five clips together with no GPU running. The provider with the lowest total of the three medians wins. Within 10% of each other, the lower cost per clip wins. A provider is out if a GPU takes over 5 minutes to start, its login does not last on the server, or it costs money beyond Modal's monthly credit or Colab's units.

**S-68 tests Colab's login on the dev server**, in a file only one user can read, deleted when the test ends (D-228). It keeps nothing in a Modal Volume.

---

# Phase 14: distributed compute

From the end of April to the 16 May freeze (tentative). D-194 holds the rules. Remote machines only compute: Postgres stays on the server's loopback, and S-78's task endpoint gets a human read like the five surfaces in `AGENTS.md`.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-78 | **Remote tasks**: the task a remote machine computes (presigned R2 URLs, references and regions in; tracks and thumbhashes out, with anything large written to R2), the HTTPS task endpoint with a token per machine, rate limits, a 2 s heartbeat and a 6 s lease, and the server's worker holding a job while its task is out | D-194, arch §5, arch §7, HB §13.3 | U | S-77, S-55 |
| S-79 | **Job routing**: the 5 s heartbeat wait for video, starting the cloud GPU S-68 picked, the CPU takeover after 5 minutes, the schedule start for live sub-events, the photo spillover at 10 s and the backlog start at 30 s, both tuned on the dev server | D-194, D-218, §4.6, arch §5 | U | S-78 |
| S-80 | **Cloud GPU worker**: the container image or install script for the provider S-68 picked, holding no database or R2 credentials, sending heartbeats, and stopping after 10 idle minutes | D-194, D-193 | C | S-79, S-68 |
| S-81 | **The demo laptop as a worker**: taking tasks from S-78's endpoint, and a lid close that hands its task back within 6 s and leaves the server running | D-194 | C | S-79 |
| S-81a | **Projector view**: a read-only page for the defense room, behind a token: queue depth, each worker and remote machine with its GPU flag, the time per stage from upload to live update, and live connections | D-194, §9 | B | S-79 |

---

# Phase 15: frontend

After Phase 14 (D-215). It has no dates yet: on today's dates Phase 14 ends at the 16 May 2027 freeze, so Ukasha still has to set when this phase starts. D-191 holds the direction, the component set, the motion tools, the launch, the onboarding and what "responds within 200 ms" means. Video is already in the app by then, so each redesigned screen includes its video parts, and each is recorded on the iOS 27 simulator as well as checked on the Pixel. Every screen slice meets the 200 ms rule when it lands, on top of S-55 and S-57 from Phase 10: cached data, a skeleton or an optimistic row first, never a spinner, where the November audit counted 39.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-42 | **Direction pass**: three direction boards drawn from the current releases of Family, Partiful, Luma, Apple Photos on iOS 27 and Airbnb, with the gold accent kept and the November candidates left out (D-215), covering colour, type, layout and motion. Ukasha picks one | D-191, HB §15 | B | S-41 |
| S-43 | **Tokens and theme** from the picked direction: colour, type, spacing, radii, elevation and spring presets for light and dark, and the fix for Tailwind sizes that render 12.5% small on Android | D-191, D-124, D-202, HB §15 | C | S-42 |
| S-44 | **Motion and asset toolchain**: Rive and Skia added, the Blender render script with its one lighting setup, the credits file for downloaded assets, the Rive Markup scripts moved from `.slices/designs/splash/tools` into the repo, and a check that their files export without Rive's watermark on a free account | D-191, D-168 | B | S-43 |
| S-45 | **Custom component set**: menus, popovers, sheets, dialogs, toasts and the tab bar, each growing out of its trigger, glass on iOS and a blur with a tint on Android, each platform's own gestures, TalkBack and VoiceOver support, replacing every stock popup the OS does not own | D-191, D-124, D-202, §2.5.1, HB §15, HB §16.5 | C | S-44 |
| S-46 | **Transitions and touch feedback**: screens that open from the element that was tapped and close back into it, icon morphs, and a press state or haptic within one frame on every control | D-191, D-202, HB §15, HB §16, HB §16.5 | C | S-45 |
| S-47 | **Launch**: the shutter flash on the current icon, drawn in Skia, under 1.2 s, with the reduce-motion version, replacing the Iris | D-191, D-168 | B | S-44 |
| S-48 | **Empty states and small moments**: every empty state animated, the squiggly arrow to Create on an empty Events screen among them, the paper plane on Forgot Password, success moments, and 3D renders where the direction uses them | D-191, §2.5, §4.1 | B | S-45, S-46 |
| S-49 | **First-run onboarding**: at most 3 screens, ending on Create or Join | D-191, §4.1, §2.5 | B | S-48 |
| S-50 | **Home redesign**: the event's Home and album grid, the sub-event chips, the filter sheet, the single photo view and their subscreens, with video tiles and the player | §2.5.2, §2.5.6, §4.9, §4.13, D-191 | C | S-45, S-46, S-55, S-57 |
| S-51 | **Schedule redesign** with its subscreens | §2.5.5, §4.6, D-191 | B | S-45, S-46, S-55, S-57 |
| S-52 | **My Media redesign**: the sections, the queue banner, the viewer and their subscreens, with video clips | §2.5.3, §4.12, D-191 | C | S-45, S-46, S-55, S-57 |
| S-53 | **Manage redesign**: the hub and every screen under it, the Review Queue and Venue QR included | §2.5.7, §4.11.4.4, D-191 | C | S-45, S-46, S-55, S-57 |
| S-54 | **The other screens S-39 listed**: Events, sign-in, the Viewfinder, Account Settings, Event Preferences and any other screen that misses S-36's rules | §2.5.1, §2.5.4, §2.5.9, §2.5.11, §4.7, D-191 | C | S-45, S-46, S-55, S-57 |

**S-42 starts from Ukasha's reading of the app on 2026-12-29** (D-215): the app works, and most of what looks bad is on Android, where touch targets are too small, padding and margins are off, and the system's confirmation menus look older than Android 12. Only 2 or 3 screens need a redesign on both platforms. S-42 names those screens and asks Ukasha whether the other screen slices shrink to fixes.

**S-44's two libraries are approved by name in D-191.** Any other library a Phase 15 slice wants needs its own yes (D-188).

**S-49 adds onboarding to the spec**, which has no such screen today. The amendment is the slice's first PR (D-188).

---

# Phase 16: app performance

After Phase 15, with no dates yet (D-215). The gate is D-191's 200 ms rule at p90 on the Redmi Note 10 Pro, measured with S-32's harness.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-58 | **Cold start, lists, images and uploads**: cold start to the first usable screen, FlashList and image-cache tuning, prefetching the next screen's data, and uploads in parallel, so a 5-shot burst stops taking 15.1 s to reach the album | HB §16, §4.13, §4.8 | U | S-50, S-51, S-52, S-53, S-54 |
| S-59 | **The 200 ms gate**: the metric set on all three devices, every regression over 10% fixed or explained, and the gate's `preview` APK | D-188, D-191 | C | S-55, S-57, S-58 |

**S-58 changes the upload queue's state machine**, a human-read surface (D-68).

**S-58's part 1 shipped early** (D-208, measured on 2026-12-23): two uploads at a time, a lone photo shown as soon as it is published, and the uploader list loaded only while its filter is on. On a Pixel 7 Pro over home Wi-Fi a burst of five went from 17.6 to 13.1 s, medians. Still to do: cold start, the lists, the image cache, prefetching, and the upload times on an iPhone, on the Redmi and on mobile data, none of which has been measured with two uploads at a time. Watch memory on the Redmi, because two photos can now be decoded at the same moment.

---

# Phase 17: audit 2, freeze and demo

This is the buffer hb §14.7 describes, which older entries call Phase 7. The freeze is 16 May 2027 and the demo 5 June (tentative). Rehearse on real devices in the actual room. The standby rehearsal (D-79), the judge devices (D-61), the offline recording (D-62), the demo script (spec §9) and reading the codebase (D-68) all happen here.

| ID | Slice | Spec | Owner | Depends on |
|---|---|---|---|---|
| S-61 | **Benchmark rig**: a script that rents and tears down the 8-core API server, the Postgres machine and 2 to 4 load generators, the k6 scenario for D-192's 25,000-user mix, a spend log against the cap, and S-62's comparison run again on these machines from the commits it kept | D-192, D-194, D-218 | C | S-62, S-66 |
| S-82 | **The 25,000-user load test**: D-192's mix on rented servers with Colab workers paid from Colab's units, 50,000 as the stretch, S-79's thresholds checked against it, and the charts | D-192, D-194, D-218 | C | S-61, S-67, S-80, S-81, S-81a |
| S-83 | **Audit 2**: S-39's run over everything since v1 | D-188, HB §18.8 | C | S-59 |
| S-84 | **Final fixes and test pass 2**: S-83's findings, then every checklist run again on all three devices, then the freeze, after which the dev server takes only these fixes (D-201) | D-189, §5 | U | S-83 |
| S-85 | **Demo dataset and rehearsal**: the dataset loaded through the real upload path with video in it, the amended script rehearsed, the standby rehearsal, judge devices a week ahead, the offline recording, and the checklist for installing on the borrowed iPhone | §9, D-44, D-61, D-62, D-79, D-189, HB §14.7 | B | S-84 |

**S-61 and S-82 rent servers, so neither starts before 5 May 2027**, one month before the demo's tentative date (D-218). If the demo moves, that date moves with it. No other slice waits on them: S-83, S-84 and the freeze go ahead without their numbers.

**S-61 starts from the database S-62 measured.** The rig is on `main` and not in the `ab/<version>` tags, so S-87 makes it stop at S-57's migration. Without that, `ab/express-node` would read S-87's stored counts and today's API would look faster than it was. S-61 chooses which migrations the new API's version gets.

**S-85's dataset goes through the real upload path** so that `face_process` blurs it. A script that inserts rows with `processed_at` already set publishes unblurred photos (root invariant 1).

---

# Spec coverage

Every numbered section of `docs/Idea.md` is either cited by a slice above, listed below, or listed under "Not in any slice yet". `pnpm docs:check` fails when one is none of those, so a spec section cannot exist without someone having decided who builds it. A section nothing points at is behaviour nobody is assigned, and an agent asked to build near it invents it.

**Read, not built.** Narrative and reference. Real, but not units of work.

| Section | Why no slice owns it |
|---|---|
| spec §0 | What changed in v11. A changelog. |
| spec §1 | User roles overview. Context for every slice, built by none. |
| spec §3 | Event lifecycle end to end. The narrative the phases implement. |
| spec §2.1.5 | Admin journey, post-event. Narrative over slices that already exist. |
| spec §2.3.2 | Guest journey, pre-event. Same. |
| spec §2.3.3 | Guest journey, event day. Same. |
| spec §2.3.4 | Guest journey, post-event. Same. |
| spec §8 | Known limitations. For the report, not the build. |

**Deferred on purpose.** spec §6.1 is permanently out of scope, spec §6.2 is post-FYP, and spec §7 is stretch goals. The spec changes only through an amendment a slice owns, and a feature with no slice goes to spec §6.2 (D-44, D-188).

**Built from the handbook instead.** spec §4.20 is deployment and hosting, now a summary. The P0 rows build it from HB §13 and `docs/ARCHITECTURE.md` §7, which carry the detail.

**Decisions and `docs/ARCHITECTURE.md`** get the same audit by hand when a phase starts, not in the gate, because the log is appended to constantly and a gate there would fire on every new entry. A decision or an architecture section no slice reaches is a rule nobody will be shown. The ones that reach no brief on purpose are cut scope, deferred work, superseded entries, and the four Photographer rules, whose content spec §4.10 restates for the six slices that cite it.

**The one to watch.** spec §5, edge cases and exception handling, belongs to a dozen slices, so it is not one unit of work. It is split by area, spec §5.1 to §5.6, so a slice cites the part it builds: S-10 cites §5.2 and §5.4, and S-12 cites §5.4. S-04 does not cite §5.3: its two rows, a sub-event running late and two overlapping, are in spec §4.3, which it cites. That is not full coverage. **Read the spec §5 subsections for your area before building any error path, whatever your slice cites, and treat a row in them as a requirement.** Root `AGENTS.md` routes to it.

---

# Not in any slice yet

The spec describes these and no slice above owns them. Fold each into a slice or give it its own before its phase starts.

- The retention job that permanently deletes media from R2 and rows from Postgres, and the visibility-window warning that depends on it (§4.21, §4.16). No demo beat uses either (D-44). If it gets built, `pg_cron` enqueues a daily pgmq message and the worker deletes (`docs/ARCHITECTURE.md` §5). Backlog item 4 below says why to build it, and why a daily `pg_cron` job would not run

---

# Backlog: the audit of 24 and 25 December 2026

Ranked by impact, highest first. Nobody had started any of these on 2026-12-25. Each item ends with the slice that should take it. A second pass that day, after PRs 334 to 337 merged, checked the live server, tested harder and changed some advice. Times come from the M1 Mac unless the item names the server. The scripts are in `.slices/audit-2026-12-24/probe/`, which only Ukasha's clone has.

## Do these first

1. **Do Not Publish and stored photo files.** Issues 305, 307, 303 and 304. The design is under Phase 9. (S-40)
2. **Answer the 43 open questions** in `audits/2026-12-delta/SYNTHESIS.md` §5. Each has a recommended answer, and they hold up the fixes behind them. Read 7, 8, 16, 19 and 32 before accepting them. (Ukasha)
3. **Renew the HTTPS certificate before 2 February 2027.** The app stops working for everybody on that day if nothing does. Renewal opens on 3 January. The timer that does it waits up to 12 hours after the server starts, and the server is up for an hour or two, so it has run once in 42 starts. A trial renewal passed on 2026-12-25. Fix: `server.mjs up` runs `certbot renew`. (S-41)
4. **Delete what the app says it deletes.** Settings says a deleted event's photos "are deleted for good" after 14 days, and nothing deletes them: the photos, faces and embeddings stay. Build the daily job arch §5 describes, or change the two sentences in `apps/mobile/src/features/manage/` today. (new slice)
   - A job set for a fixed hour will not run, because the server is off for most of the day. Run it when the server starts.
   - It should also delete files no row names. A worker stopped at the wrong moment leaves some, and a photo's delete that fails three times leaves all of its files.
   - R2 is free up to 10 GB, about 5,000 photos at the 2 MB our test photos take. One large wedding fills it.
5. **Back up the database and the signing keys.** Dropped: Ukasha ruled that nothing backs the server up (D-214). Issue 311, question 32.
6. **Limit what one person can ask for.** Count failed code lookups and failed sign-ins for each address, and everything else for each account. A plain limit for each address would lock out a wedding, because all the guests on the venue's Wi-Fi share one. (S-41)
   - Invite lookup has no limit. At 300 guesses a second, one of 1,000 live codes is found in about 50 minutes.
   - Sign-up has no limit and confirms every email by itself.
   - Adding or deleting an accepted reference photo queues a `reprocess` of the whole event on the one shared queue. Rejected ones do not count towards the limit of 5.
   - One account made 60 events in a row, and one Guest got 60 reference upload links.
   - Sign-in has no limit either. The live server took 60 wrong passwords in about 2 seconds and refused none for being too many. Auth's own limits stay off until `GOTRUE_RATE_LIMIT_HEADER` is set. Raise its 150 sign-ins in 5 minutes in the same change, for the same shared Wi-Fi.
   - Auth sends 2 emails an hour for everybody together (`GOTRUE_RATE_LIMIT_EMAIL_SENT`), so the third person who forgets a password in an hour gets no link. Raise it.

## High

7. **Close the path from the API to root.** `server.mjs deploy` runs `/srv/momentlens/scripts/deploy.sh` as root, and the API's own user can edit that file. The API's process also gets the worker's `DATABASE_URL` from the shared `.env`, which undoes its limited login. The worker logs in to Postgres as `postgres`, which can read and change every table. Fix: a deploy script owned by root, one user, one env file and one database login for each service, and systemd limits (`NoNewPrivileges`, `ProtectSystem`, `MemoryMax`). (S-41)
8. **Stop one image from blocking the queue.** A valid JPEG of 1 MB, built to be slow, took 30 s to open, and the time grows with the file's size. A job has no time limit, and there is one worker. The worker also opens 10 other formats sent as `.jpg`. Fix: accept only JPEG by its first bytes, refuse one with too many scans, and open it in a process with a time limit. (S-41)
9. **Keep the login out of Android's backup.** The rules exclude the upload queue and the databases but not `files/mmkv/`, which holds the unencrypted session, a pending invite and the saved lists. A backup or a phone transfer would copy them. Read from the config, not tried on a phone. Fix: exclude `mmkv/` in `apps/mobile/plugins/with-media-backup.js`. No new dependency. (S-41)
10. **Photos that stay "Queued" until the app restarts.** Issue 298. A simulator ran the app's real upload code and reproduced two causes. Neither has been seen on a phone. (S-41)
    - Preparing a photo has no time limit. One native call that never answers holds that photo and one of the two upload lanes until the app restarts. Two such calls stopped every upload, and neither leaving the app nor losing and regaining signal helped. Issue 298 looks like this one.
    - After one failed read of the queue's database, nothing tries again while the app stays open. The photos wait until the person leaves and comes back, or adds another. Fix: the 15-second recheck a closed network already gets.
11. **Use a stronger blur.** Change D-171's 8 cells to 4, and rebuild the photos already blurred. The numbers and the reason are in `.slices/audit-2026-12-24/report-2.md` and stay out of this file until the fix has merged. (S-40)
12. **Build S-60's part 2 and S-86, and S-86 before S-26.** Ukasha put S-60 first on 2026-12-30, so its 10-minute load step may need a repeat after S-86. The largest speed gains measured: eight crowd photos went from 23.2 s to 9.8 s, faces found on 17 wedding photos from 65.3% to 84.4%, and one photo from shutter to album from 7.3 s to 3.2 s. S-86 also closes issue 306. After S-26, the thresholds would be calibrated twice. (S-86, S-60)
13. **Decide whether to keep the API rewrite.** Answered on 2026-12-31: Ukasha keeps it, with every other slice planned for speed (D-218).
14. **Start the lists nobody has started**: issues 309 (database), 310 (docs), 311 (server), 313 (tooling) and 314 (worker), highest severity first. PRs 334 to 336 also leave these, each with its reason in the PR: (S-41)
    - Issues 300 and 301 are fixed and still open on GitHub. Close each after its phone check.
    - The slow shutter. Android still encodes each shot twice until `skipProcessing` is checked on both phones.
    - Three npm packages with no import, and Android's GIF and WebP decoders, for the next native build.
    - A navigation error after a font size change, which needs a release build to reproduce.
    - 30 s waits for join requests and the repeated access checks go to S-53, Schedule rows VoiceOver cannot reach to S-51, venue search to S-54, and private NativeWind imports to S-43.
    - From issue 308: lists that do not page, and joining, which costs the app a fourth call.
15. **Make bug planting a gate.** 82 bugs planted by hand found 11 the tests missed, 6 of them serious. `scripts/mutate.mjs` now plants them, and those 6 have tests. What is left: run it on the lines a PR changes, and hold the PR until the tests catch them. (S-41)

## Medium

16. **Recognise faces 16 at a time.** The worker sends every face in a photo as one batch. A photo with 225 faces took 24.6 s, and memory went from 870 MB to 1,490 MB. In batches of 16, 96 faces took 8.4 s and 731 MB, against 9.1 s and 1,242 MB. (S-86)
17. **Keep the event's Unknown faces in memory between photos.** `face_process` reads all of them again for each photo: 125 ms at 4,528 faces, and it grows with the event. Comparing them takes 5 ms. (S-77)
18. **Refuse a blur region too small to hide anything.** The API accepts a width of 0.000000001. It is stored as a real region and covers nothing. Fix: a smallest size in `AddBlurRegionRequest`. (S-41)
19. **Make a deploy check itself.** (S-41)
    - It should refuse, or at least say so, when the branch holds a migration the database lacks. `server.mjs` compares the two only in `migrate`, so the blur-job migration was forgotten after PR 334 merged. On 29 November, the day of the avatar migration, 52 profile requests failed with a database column error.
    - When `/health` does not answer, `deploy.sh` stops and leaves the broken version running. It should go back to the previous commit and restart.
20. **Compress the API's answers.** nginx compresses HTML only. With JSON added, an album page goes from 15.2 to 2.6 KB and 50 image links from 30.8 to 4.0 KB, for under 0.1 ms, measured on 2026-12-23. HTTP/2 is off too, and nobody has measured what it would save. `provision.sh` never changes an nginx file that exists, so the live one needs the same edit by hand. (S-41)
21. **Close Realtime to people who are not signed in.** The app's public key is enough to open a channel, send messages on it and take connections, and the server allows 200 in all. One laptop could stop every phone's live updates. It cannot read a photo or an event. Members' phones also receive `content_hash`, `upload_key` and `public_key` with each `media` change. S-67 removes both. (S-67)
22. **Turn on GitHub's free protections**: secret scanning, push protection and Dependabot, all off on a public repo. Pin actions by commit, as `setup-uv` is. (S-41)
23. **Keep unfixed security holes out of public files.** Issues 303 to 307 and `audits/2026-12-delta/` describe some. Use GitHub's private advisories for new ones. (Ukasha)

## How we work

24. **Approve tests, not diffs. Try it on one slice.** Ukasha approves one page: the behaviour, the rulings and the tests that must fail first. One agent writes the tests, and a second writes the code and may not edit them. Item 15's gate runs next, then a reviewer on another model that reports only what a failing test shows. A person reads code only on the four human-read surfaces. Questions collect in one file, answered twice a week. The cost is about one slower slice while the steps settle.
25. **Copy what exists only on Ukasha's Mac.** `.slices/` holds 118 findings that no issue names, S-60's plan, S-86's model file, whose source nobody recorded, and the raw benchmarks. Time Machine has no destination. Post each finding on its slice's issue, except those that describe an open hole, and copy the rest to a drive.
26. **Make agent sessions cheaper.**
    - Hand off at 200,000 tokens, not 300,000. 63% of rereading happened above 200,000.
    - Run stages that need no phone or browser in a terminal: 37,800 tokens before the first reply, against 77,600 in the desktop app.
    - Tell agents in `AGENTS.md` to send independent calls together. 78% of 9,997 steps made one call.
    - Split `rls.test.ts`, 9,548 lines, by table (issue 313).
27. **Start no new audit while the last one has open findings in its top severity.** This was the sixth since November.
28. **Correct the handoff template below.** It tells agents to use Expo SDK 57 and RN 0.86. The app runs 58 and 0.88. (S-41)

## Low

29. **Answer 400, not 500, to bad text.** A NUL character in an event, venue or sub-event name, a description or the Attendees search gives a 500, as do half an emoji in a new event, `%ff` in a path and a capture time in year 0. Each one is also reported to Sentry. Fix: one shared text rule in `packages/shared-types`, and a 400 for a path that does not decode. (S-41)
30. **Refuse names nobody can read, and impossible capture times.** An event name of one invisible character is accepted, and so is a photo taken in the year 9999. (S-41)
31. **Take write rights from phones on two tables.** `manual_blur_region` and `health_check` still allow insert, update, delete and truncate to `anon` and `authenticated`, on the live server too. No route reaches them today. The cause is a database default that gives those two roles every right on each new table. Change the default, so a forgotten `revoke` stays harmless. The API's login can also send web requests from inside Postgres (`net.http_post`) and never needs to. (S-41)
32. **Index three foreign keys**: `media.uploader_user_id`, `manual_blur_region.drawn_by_user_id` and `photo_flag.flagged_by_user_id`. (S-41, issue 309)
33. **Listen on loopback only.** The API accepts connections on every address, and only the firewall keeps port 3000 private. (S-41)
34. **Limit the server's logs.** Auth's container log has no size limit, stands at 112 MB and holds email addresses. Auth's own history table has 71,725 rows since 4 November and nothing trims it. No session ever ends by itself: 739 are open. (S-41)
35. **Drop two Android permissions.** The manifest asks to draw over other apps (`SYSTEM_ALERT_WINDOW`) and to read all photos (`READ_MEDIA_IMAGES`). The picker and saving to the gallery should need neither. Check on a phone, with the next native build. (S-41)
36. **Take the 59 npm advisories with the next upgrade slice.** They are traced now. Two packages reach the server, `body-parser` and `qs`. PR 334 closed the first, and the API never calls the function at fault in the second. The rest, both critical ones included, come in with the app's packages, nearly all as build tools. The worker's one advisory, in Pillow, is in a function it never calls. (an upgrade slice, D-188)
37. **Use fake timers in two test files.** `use-attendees.test.ts` and `use-join-requests.test.ts` wait 19 s of real time between them. (S-41)
38. **Share one photo viewer.** `photo-viewer-screen.tsx` and `flagged-photo-viewer.tsx` hold one large copied block. (S-50)

## Checked and sound

- **The server's setup.** Today's 2 face-model threads were the fastest of six layouts, tried on the server. Pinning them to CPUs gained nothing, and 4 threads were 12% slower and made the API's median answer 3.5 times slower. An idle server uses under 2% of its CPU and 1.5 of its 7.9 GB, and no process is worth removing. Postgres finds 99.98% of what it reads in memory.
- **The server from outside.** Only ports 22, 80 and 443 answer. Old TLS versions are refused, SSH takes keys only, and Auth's and Realtime's admin pages are closed. Its logs hold no password or session token.
- **The upload queue.** 11,715 random runs of lost signal, app switches, kills, closed albums and server errors, with 102,739 photos. In the half with no database error, no photo was stuck, lost or sent twice.
- **A worker stopped at any step.** 942 stops and failures, at every outside call of five kinds of job. No hidden face or drawn area showed at the end, and no row pointed at a missing file.
- **The blur-job migration.** 41,185 changes against a racing worker, and no drawn area was missed. One job now covers about 8 changes.
- **Access.** 50 API calls, each made with no session and as six kinds of user, then again by another event's Admin where the call takes an id. No call answered someone it should have refused.
- **Do Not Publish, by reading.** 13 answers read as another Guest and as the Admin. None named the subject as being in the photo.
- **Two actions at once.** 15 kinds of collision, in both orders, 30 rounds each, all correct. With two locks removed, 4 kinds broke, so the test does notice. `pairs.py` can become the test issue 309 asks for. 16 people acting at random on one event, 12,981 calls, broke no rule either.
- **Wrong matches.** At today's 0.35, 6 of 182 faces in the wedding photos matched another person in the same photo. That blurs somebody who did not ask, the safe direction.
- **Album speed.** With 300 members, 2,000 photos and 12,000 faces, the slowest query took 11.9 ms.
- **The documented schema.** `docs/ARCHITECTURE.md` names every table and function the migrations build, and every column but ids and creation times.
- **Secrets.** Git history holds none.
- **Test speed.** The API's 1,598 tests take 5 s and CI's median is 99 s. Leave them.
- **An upload link that works once.** R2 kept the first file and refused every later upload through the same link. Issue 303's design can go ahead.

## Not checked

- Any phone or simulator.
- Do Not Publish with two real photos of the same person. S-26's photos can show both how often a match is missed and how well item 11 works.

---

# The handoff template

In Claude Code, type `/slice S-XX` instead, and in Codex `$slice S-XX`, started at the repository root. Use the template below with an agent tool that cannot run skills; it points at the same skill file, so every developer's agent runs the same steps. Fill the blanks from `node scripts/doc.mjs slice S-XX`, which lists the sections to read. Nothing else.

```
Building slice S-XX: <name>, from MomentLens.

Run `node scripts/doc.mjs slice S-XX` and read what it prints, phase paragraph
first. If you cannot run commands, read only these sections, in this order:
What to build:    docs/Idea.md, sections <§X, §Y>
How to build it:  docs/EngineeringHandbook.md, sections <§X>
Rules:            AGENTS.md, plus the AGENTS.md of each package this touches
Contracts:        packages/shared-types. Do not duplicate a type.

Stack constraints that override your training data:
Expo SDK 58 (docs: https://docs.expo.dev/versions/v58.0.0/), RN 0.88, New
Architecture only. FlashList v2 (no estimatedItemSize, no MasonryFlashList).
TanStack Query for server state, Zustand for UI state only, expo-sqlite for
the upload queue. NativeWind v4 tokens, no hardcoded hex. No localStorage or
AsyncStorage anywhere. No Node APIs in the app.

Order of work: follow .claude/skills/slice/SKILL.md and, for each stage,
its file in .claude/skills/slice/stages/, exactly, the same stages the
/slice command runs, each in a fresh session that starts from the slice
card in the issue (Handbook §18.8). The slice ships as one PR, or as a
stack when the card's Shape says so; follow "The PR, or the stack" in
SKILL.md. Keep
its "Decision ledger" in every stage and post the stage's entry to the
issue before the stage ends.
0. Check that the issue of every slice in "Depends on" is closed, and read
   its readiness record. If one is open, stop and say which.
1. Read the slice back: the seven items in stages/readback.md, every one
   required. Stop. I will either say go or fix the docs first. Then write
   the explanation and the card into the issue.
2. Unless the card says the slice has no schema stage, write the zod
   schema alone and open it as the first code PR of the stack. Do not
   wait for a merge.
3. Build one package per session in the order the card sets out, each
   negative test first, each on its own branch and PR. For screens, ask me
   once for designs, and improvise any screen I have none for.
4. Make the last edits, verify the whole stack, answer the explanation
   in the issue again with evidence, write the readiness record, and
   list the stack for review.
5. After the review: `node scripts/slice.mjs cleanup S-XX`, which merges
   only while the readiness record is current, as stages/cleanup.md
   describes.

The docs are a draft, not a contract. If two sections disagree or one cannot
work, say so instead of picking one. The numbered invariants in AGENTS.md and
the decision log are decisions rather than descriptions: raise those, do not
route around them.

Done means: the readiness record in the issue gives every Definition of done
item in docs/WorkSlices.md its result, the head commit and the evidence.

[paste screen designs here, if you have any]
```

**Why the stop after the read-back.** You catch a wrong approach in twenty seconds of reading instead of after reviewing 300 lines, and you learn the reasoning, which is what you need in June 2027 when an examiner points at a function (HB §18).

**Why the Figma frame goes last.** An image at the top of a session dominates everything after it, and the agent designs from the picture and backfills the logic. Constraints first, picture last.

---

# How to load a slice, and what it costs

**Use `node scripts/doc.mjs slice <id>`.** `doc toc slices` lists every slice with what its brief costs, so you can see the price before you pay it.

Measured on 2026-09-21 over the 41 slices there were then, with `cl100k_base`, counting the tool-call framing as well as the text: a Bash call costs 90 to 112 tokens of envelope before any output (D-80). The briefs have changed since, and no brief holds a menu now; `doc toc slices` prints what each one costs today, in the current models' tokens, which come out 1.6 times higher than `cl100k_base` (D-206).

| Loading all 41 slices | Tokens | Tool calls |
|---|---|---|
| `doc slice`, plus a second command for the 2 slices that get a menu | 91,000 | 43 |
| By hand, knowing every section number, one batched command per document | 89,000 | 105 |
| By hand, also fetching the phase paragraph and the dependency rows the brief carries | 118,000 | 146 |
| By hand, listing headings first, then reading each section | 180,000 | 313 |

**On tokens the command and expert hand retrieval are level, and slice by slice the command costs more on 35 of the 41.** Every brief carries a phase paragraph, a provenance line per section and the rows of the slices it depends on, and on a small slice that scaffolding is a large fraction. The command earns its place on three other things:

1. **Two and a half times fewer tool calls**, which is latency and failure surface.
2. **What hand retrieval drops without telling you**: the phase paragraph above the table, which overrides the spec sections below it on purpose; the warning paragraph under the table; and the refusal to expand a superseded decision.
3. **The hand baseline assumes you already know every section number.** The recipe someone actually falls back to costs 180,000 tokens and 313 calls, twice the command.

**The menu rule.** When `doc toc slices` marks a slice `+`, a section it cites is too large to print, so the brief lists the parts with their sizes and you read one. That is cheaper than printing the parent unless you need nearly all of it. If you find yourself fetching most of the parts, the citation in the table is too wide; narrow it there instead. That is what S-16 and S-17 got wrong and now get right.

---

# Things that will go wrong with this routine

**Three people will build the same component three times.** Date formatting, upload progress, avatar, empty state, section header. Agree in week one that shared components live in `apps/mobile/src/components/ui/` and that adding one is a five-line PR anyone can review in a minute. Cheaper than deduplicating in month six.

**Someone will be blocked and not say so.** The dependency column exists so this is visible. If a slice's dependency issue is still open, pick a different slice, do not build against an imagined interface.

**An agent will add something nobody asked for.** Small PRs are the defense. D-68 dropped the rule that someone must be able to explain every line, so PR size is what keeps a review meaningful. A slice that produces a 900-line PR was scoped too big; split it along feature boundaries and re-review (HB §18).

**Ukasha will become the bottleneck.** Ukasha owns the worker, the docs and most of Phase 5, including S-19a's `blur_region` job, S-22a's `media_delete` job and S-25's `reprocess` job, and S-18a adds one more slice in Phase 3. Watch the board. S-28 was already moved to C to keep worker jobs on U; if two slices are waiting on him for more than a few days, reassign a non-worker slice, because a team moving at one person's speed is the failure mode this whole file exists to prevent.
