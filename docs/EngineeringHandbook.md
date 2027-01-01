# MomentLens engineering handbook — v4
> How to actually build it: stack, architecture, environment, workflow, and sequencing.
> Companion to `Idea.md` (the spec), `DecisionLog.md` and `WorkSlices.md`.

## 0. How to use this document

Read §1 (stack), §2 (architecture), §8 or §9 (environment setup), and **§18 (AI tools)** once. Get your machines working. Then go straight to §14 and pull other sections as reference when you actually touch that subsystem.

§18 is not optional reading and it is not last for a reason of importance. It is last because it makes more sense once you know the shape of the system. Read it before you write code, not after, because retrofitting a team policy on AI-generated code three weeks in is much harder than agreeing on one now.

One framing before anything else. Everything here assumes v11's scope. If building this starts taking meaningfully longer than planned, the answer is almost never "work faster." It is "cut more," and spec §6 and spec §7 already list what is cuttable. Revisit that list before you panic, and revisit it early rather than in April.

---

## 1. Tech stack at a glance

| Layer | Choice | Why |
|---|---|---|
| Mobile client | React Native (Expo SDK 58, RN 0.88), TypeScript | The team knows JS/TS/React, and React skills transfer to the Pakistani job market better than Flutter. Expo Custom Dev Client gives full native module access without leaving the managed workflow. |
| Navigation | Expo Router | File-based, matches how the spec already organizes screens as routes. |
| Client UI state | Zustand | Tiny, no boilerplate. |
| Server state | TanStack Query | Owns everything that comes from the API: fetching, caching, retries, pagination, background refetch. Do not duplicate this in Zustand. |
| Styling | NativeWind | Utility classes, and a shared token system so three people don't produce three shades of the same blue. |
| Local structured storage | `expo-sqlite` | The upload queue and offline QR scans need real querying (status, retry count), not key-value. |
| Local key-value | `react-native-mmkv` | Fast and synchronous, for settings and the auth token cache. Not for the queue. |
| Forms & validation | `react-hook-form` + `zod` | Zod schemas shared conceptually with backend validation, one mental model for "what does valid data look like." |
| Lists | `@shopify/flash-list` v2 | Not `FlatList`. See §16. Note that v2 is New-Architecture-only, removed all size estimates, and replaced `MasonryFlashList` with a `masonry` prop. |
| Animation & gestures | `react-native-reanimated` v4 + `react-native-gesture-handler` | Worklets run on the UI thread. See §16. |
| Backend API | Express 5, TypeScript, on Bun 1.5 | The team knows Express. On Bun it used 12% less CPU a request across the API and Postgres, and 21% less memory, than on Node (D-221). |
| Backend validation | `zod` | Same mental model as the frontend. |
| Object storage client | `@aws-sdk/client-s3` against R2 | Presigned upload URLs. |
| Auth / DB / Queue | Self-hosted Supabase Lite (Postgres with pgvector & pgmq, and Auth) | Bundled via Docker Compose (`infra/supabase`) on VM loopback, with zero external service costs. S-67 removed Realtime; live updates are the API's own WebSocket (D-223). See §13. |
| Object storage | Cloudflare R2 | Zero egress fees, 10 GB permanently free. |
| AI worker | Python 3.14, `pgmq` consumer | Face detection, embedding, and generation of the public and per-subject blur variants. The same jobs write each version's 600px thumbnail and 2048px display file (D-213). |
| Face detection & embeddings | InsightFace via ONNX Runtime, not PyTorch | ONNX runs meaningfully faster on CPU-only hosting and has a much smaller dependency footprint. |
| Compute hosting | One Azure VM in UAE North (Dubai) (`Standard_B4als_v2`, 4 burstable vCPUs, 8 GB RAM) for development and the demo | Lowest measured latency to the team, running ~2 hrs/day on rotated student credits. See §13, D-78 and D-165. |
| Process management | `systemd` (API and worker) + `docker compose` (Supabase Lite) + `nginx` + `certbot` | Docker runs the Supabase vendor stack; app processes run under systemd. See §13. |
| CI | GitHub Actions | Free, you already have GitHub. |
| E2E testing | Maestro | Local runs are free; cloud runs are metered. |
| Package manager | `pnpm` 12 | Fast, disk-efficient, first-class workspaces for the monorepo. It also downloads the Node and Bun versions in `package.json`'s `devEngines.runtime`, so nobody installs either by hand (D-199, D-222). Node runs every package script, and the scripts that need Bun call `bun`. |

**Pin your versions and do not chase upgrades.** The project is pinned to Expo SDK 58 and RN 0.88 (root `AGENTS.md`). Expo ships a major SDK roughly every four months, so at least two more land before June 2027. Do not upgrade unless something is actually broken; an SDK bump in month eight costs a week and buys nothing you need. The one planned exception is S-34, which upgrades the whole stack once at the start of Phase 7 and pins it again until the freeze (D-188, D-199). `docs/StackDocs.md` lists every pin with the docs for that version, and `pnpm docs:check` fails when a pin and its row disagree.

---

## 2. Software architecture overview

Three runtimes, one shared source of truth.

```text
┌─────────────────────┐         ┌──────────────────────┐
│   Expo / React       │  REST   │   Express API          │
│   Native App          │◄───────►│   (Bun/TS)             │
│  (iOS + Android)      │  JSON   │                        │
└──────────┬───────────┘         └──────────┬────────────┘
           │                                 │
           │ direct, presigned              │ reads/writes
           │ upload (see §7)                 │
           ▼                                 ▼
┌─────────────────────┐         ┌──────────────────────┐
│  Cloudflare R2        │         │   Supabase             │
│  (media files)         │◄───────►│   Postgres / Auth /    │
└─────────────────────┘  read    │   pgmq                  │
           ▲              media  └──────────┬────────────┘
           │                                 │ pgmq job
           │ read/write                      ▼
           │                     ┌──────────────────────┐
           └─────────────────────│  Python AI Worker      │
                                  │  (Python): detect,     │
                                  │  face embed, blur      │
                                  └──────────────────────┘
```

Four decisions embedded in that diagram, none of them obvious the first time you draw one:

- **The app never talks to R2 or the worker directly for anything that needs a permission check.** It talks to Express, which is the only thing issuing presigned URLs. Express is the single source of truth for "is this request allowed."
- **Media bytes bypass Express on upload.** The app uploads directly to R2 with a presigned URL. §7 explains why this is deliberate.
- **The worker never serves live user requests.** It consumes `pgmq` jobs only. Its HTTP surface is a `/health` endpoint, from Python's standard library (D-213), and nothing else. This is what keeps Python's GIL out of your user-facing latency.
- **Every image request is authorized before it becomes a URL, and there is no exception to that.** The client never constructs a bucket URL. It asks Express for a photo's image; Express checks whether the requester is a Do Not Publish subject in that photo and mints a short-lived presigned R2 URL for the correct pre-generated file (spec §4.11, spec §4.13). Viewing and downloading use the same endpoint. **Media bytes still never pass through Express**, because the variants already exist in R2 and Express only signs a URL (D-57).

---

## 3. Repository structure

One monorepo, three packages. For three people, a single repo beats three repos: no version-mismatch coordination, one PR can touch app and API together, and anyone can `grep` the whole system.

```text
momentlens/
├── AGENTS.md                 # every agent's instructions: invariants + routing. Root file.
├── apps/
│   ├── mobile/              # Expo app
│   │   ├── AGENTS.md
│   │   ├── src/
│   │   │   ├── app/          # Expo Router screens
│   │   │   ├── components/
│   │   │   ├── stores/       # Zustand
│   │   │   ├── hooks/        # TanStack Query hooks
│   │   │   ├── lib/          # API client, SQLite queue, storage helpers
│   │   │   └── constants/    # hard-coded limits (spec §4.17)
│   │   ├── __tests__/
│   │   ├── tailwind.config.js, global.css   # the only two files with hex colors (§15)
│   │   └── app.json / eas.json
│   │
│   └── api/                  # Express API
│       ├── AGENTS.md
│       ├── src/
│       │   ├── routes/
│       │   ├── controllers/
│       │   ├── services/
│       │   ├── middleware/    # JWT verification, error handling
│       │   └── db/            # typed Supabase client + query helpers
│       ├── tests/
│       │   ├── unit/
│       │   └── integration/   # the RLS + serving-endpoint negative tests (§11.3)
│       └── package.json
│
├── worker/                   # Python AI worker. Outside apps/ on purpose: see below.
│   ├── AGENTS.md
│   ├── app/
│   │   ├── jobs/                 # one file per job in docs/ARCHITECTURE.md §5
│   │   │   ├── thumbnail_dims.py # Phase 3 warm-up (D-72), retired by S-21
│   │   │   ├── face_process.py   # detect, embed, match, write public + subject variants
│   │   │   ├── reference_process.py
│   │   │   ├── reprocess.py      # match only, never re-detect
│   │   │   └── blur_region.py    # regenerate a photo's files with its blur regions
│   │   ├── ai/
│   │   │   ├── face.py        # InsightFace / ONNX wrapper
│   │   │   └── image.py       # OpenCV helpers: elliptical mask, blur, encode
│   │   └── main.py
│   ├── tests/
│   └── requirements.txt       # exactly pinned, not ranges
│
├── packages/
│   └── shared-types/          # zod schemas. TypeScript only; the worker cannot import this.
│
├── supabase/
│   └── migrations/
│
├── e2e/                       # Maestro flows (§11)
├── .github/workflows/
│   └── ci.yml                 # lint, typecheck, unit + integration tests
├── scripts/
│   ├── deploy.sh              # the §13 update sequence, written down once
│   └── provision.sh           # the §13 setup sequence, run once on any new server
├── docs/
│   ├── ARCHITECTURE.md        # see §18. This file is load-bearing
│   ├── Idea.md                # the spec
│   ├── EngineeringHandbook.md
│   ├── DecisionLog.md
│   └── WorkSlices.md
├── .env.example               # every variable, no values. Committed.
├── pnpm-workspace.yaml
└── package.json
```

**Why `worker/` sits outside `apps/`.** `pnpm-workspace.yaml` globs `apps/*` and `packages/*`, and every entry it finds is expected to have a `package.json`. A Python directory in there confuses the workspace tooling for no benefit. It is a peer application that pnpm does not manage.

**`.env.example` is committed and every variable appears in it, with no values.** Without it, day one for the other two people is a series of messages asking which variables exist. Add a variable there in the same commit that introduces it.

**Tests live next to what they test, with one exception.** Jest specs for the app go in `apps/mobile/__tests__/`, the API's in `apps/api/tests/`, the worker's in `worker/tests/`. Maestro flows go in a top-level `e2e/` because they exercise the whole system rather than one package.

**R2 keys have one builder per family** (D-70, root invariant 12). The API builds the upload keys, the original and the client thumbnail, in one function. The worker builds every derived key. Each writes its keys onto the row, and whatever serves a file reads the column. Two languages formatting the same versioned key would drift, and a drift there serves a 404 at best and the wrong file at worst.

There is no `dedup.py` and no `variant.py`. Deduplication is a SHA-256 lookup in Express (§7), and `app/variants.py` writes every version's files, the 2048px display file included (D-213).

`packages/shared-types` is worth having even though it starts small. Anything crossing the app-to-API boundary lives here once and is imported by both sides. The alternative is spending an hour debugging a bug that turns out to be "the app expected `guestCount`, the API sends `guest_count`."

---

## 4. Frontend architecture

**Navigation.** Expo Router, file-based. `src/app/(app)/event/[id]/home.tsx` is the route `/event/:id/home`. This makes "spec section to actual file" mechanical rather than a design exercise.

**State: two tools for two kinds of state, and do not blur them.**
- *Server state* (the event, the album, attendees) goes to **TanStack Query**. Loading and error states, caching, retries, background refetch, all free. Do not copy server data into Zustand "just in case." That is the classic mistake that reintroduces exactly the synchronization bugs TanStack Query exists to prevent.
- *Client and UI state* (the active sub-event chip, the Viewfinder's Public/Local Only toggle, the current theme) goes to **Zustand**. This state has no server counterpart.
- Auth sits between. Supabase Auth owns the token lifecycle; a thin `useAuthStore` mirrors "is there a logged-in user" so the rest of the app reads it synchronously without every component knowing about Supabase's session API.
- **The upload queue is neither.** It lives in `expo-sqlite` because it must survive a force-kill and needs real queries (status, retry count, which sub-event). Do not put it in Zustand, and do not put it in TanStack Query. A thin hook reads it and exposes the counts the My Media banner needs.

**Styling.** NativeWind, tokens defined once in `tailwind.config.js` (§15), utility classes everywhere, never a hardcoded hex in a component.

**Type safety across the boundary.** Define request and response shapes as zod schemas in `packages/shared-types` and build one thin typed API client the mobile app imports. This is the single highest-leverage thing you can do to prevent the "works on my machine, breaks in the app" class of bug that eats disproportionate time on inexperienced teams.

**Image dimensions.** The worker writes `width` and `height` onto every media row. Nothing about privacy depends on them. A future masonry grid does, because FlashList v2 no longer estimates sizes and masonry without known heights reflows on every image load (D-22).

**Two rules the album query must follow, and both fail silently if you get them wrong.**
- Filter on `processed_at IS NOT NULL` (D-55). A row that exists but has not been processed has no blur variants yet, so showing it in the shared album shows an unblurred photo. The uploader sees their own unprocessed photo in My Media with a spinner; nobody else sees it anywhere.
- Never cache a photo by media ID alone, and never by URL. `expo-image` caches under the key the serving endpoint returns, which is built from the signed object key plus `variant_version` (D-60, D-86). A media-ID key keeps the pre-blur image in every client's disk cache after a retroactive blur, and on a shared phone it hands the next account the previous one's unblurred variant. Logging out clears the image cache.

**Native modules.** `apps/mobile/AGENTS.md` lists every native package in the build and what each one is for, and §17 is the full library list. Two rules worth repeating here: Stage 1 image work goes through `expo-image-manipulator`, native and off the JS thread, and hashing uses `expo-crypto`'s `digest()`, because Node's `crypto` does not exist in React Native.

---

## 5. Backend architecture (Express API)

**Layering: route → controller → service.** Routes define the HTTP surface, controllers parse and validate with zod, services hold business logic and talk to Supabase. This is not ceremony. It means "is this event's guest limit reached" is testable without an HTTP server, and it is the difference between three people working on different features and three people colliding in one giant `routes.ts`.

**Auth middleware.** Every authenticated route verifies the Supabase JWT from the `Authorization` header using Supabase's server SDK. Do not hand-roll JWT verification. The middleware attaches the verified user to `req.user`; nothing downstream re-checks identity.

**API contract.** The zod schemas in `packages/shared-types` are the contract, and the API and the app both import them. There is no OpenAPI generator, and a slice does not add one.

### 5.1 Authorization and RLS

**Authorization lives in the service layer (D-73).** The API queries Postgres as `momentlens_api`, a login that runs as `service_role` (D-164), so RLS never applies to it, and every rule below is a service-layer check with a negative authorization test: another user, another event, the wrong role. A missing check throws nothing and returns someone else's data, and that test is the only thing that catches it. `docs/ARCHITECTURE.md` §1 is the full table.

**RLS denies everything (root invariant 14).** It is on for every table and no table in `public` has a policy, so anyone holding the anon key reads nothing. The `SELECT` policies on `media` and `event` were Realtime's, and S-67 dropped them, their `security definer` helper `active_event_role` and the publication entries with it (D-225). The app reads `media` and `event` through the API like everything else, because the API applies soft deletes, pagination and the viewer-scoped face rules that a policy cannot, and live updates come from the API's own WebSocket, which checks the membership itself (D-223). Adding a policy to make a client query work is the mistake root `AGENTS.md` names; add an endpoint.

The rules easiest to get wrong:

- **`media`**: an **active** member of the event, only **once `processed_at` is set**, or at any time the uploader (D-55). A Photographer sees only their own uploads (spec §4.10). A row without `uploaded_at` is shown to nobody (D-82). Update and delete by the uploader and the event's Admin. `uploader_role_at_upload` is display metadata on the photo and nothing else, never in an authorization check or a routing branch (D-13). The Uploader filter matches `uploader_user_id` (D-148).
- **`event`**: **active** members only.
- **`membership`**: a user reads their own rows; the Admin reads every row for their events.
- **`face_reference`**: the owner sees their own reference photos. Embeddings never leave the database and the worker.
- **`face` and `dnp_subject`**: only through the viewer-scoped rule, root invariant 4. A Do Not Publish subject learns they are in a photo; no other viewer learns who is. An endpoint that returns faces for a photo omits the subject identity of a Do Not Publish face unless the requester is that subject, and the People filter leaves those subjects out the same way (spec §4.11.3). Implement it as a predicate parameterized by the requesting user, never by omitting the row at write time. The wrong version throws nothing and returns nothing to Find My Photos for exactly the users the feature exists for (D-46).
- **`subject`**: the person a blur applies to, with a **nullable** foreign key to the auth user, from the first migration (D-63).

There is no `PlanTier` table. The hard-coded constants in spec §4.17 are plain conditionals in the relevant service functions, not a database lookup.

### 5.2 The image-serving endpoint

**The image-serving endpoint is the most sensitive authorization check in the system**, and it is application logic. It first drops every media id the requester may not see under the media rule in `docs/ARCHITECTURE.md` §1. For the rest it answers "which file does this requester get for this photo": the subject's own variant if a `dnp_subject` row on that media points at the requester's subject, the public file otherwise, each read from its column. A Photographer who is a subject in their own upload gets their variant and the flag like anyone else, because the guarantee is about other people's faces and a Photographer sees only their own uploads. It is `POST /events/{eventId}/media/images`, takes up to 50 media ids and a size, and returns with each URL the cache key and the own-variant flag that `docs/ARCHITECTURE.md` §3 describes (D-86). It signs nothing for a row whose `processed_at` is null, the uploader's own included (D-148). Get it wrong and a subject's unblurred variant reaches somebody else, which is the one thing the app promises not to do. Write the negative test before the endpoint (§11.3). It is built in two steps: S-13 in Phase 3 with the visibility check and the public file only, then S-21 in Phase 5 adds the subject's file and the own-variant flag (D-93).

### 5.3 API conventions

Every endpoint follows these, so the app has one way to read an answer. They exist before S-01 writes its first schema (D-94).

- **Paths** are plural nouns under the resource that owns them: `GET /events/{eventId}/media`, `POST /events/{eventId}/media/preflight`, `POST /media/{mediaId}/complete`. Ids that name the resource are uuids in the path. A batch action names its targets in the body (D-144). A list GET may carry filter values and its cursor in the query string, uuids included, as `GET /events/{eventId}/media?subEventId=...` does (D-148).
- **Bodies** are JSON, with camelCase fields named as the zod schema in `packages/shared-types` names them, as `HealthResponse` has `checkedAt`. A schema is named for its endpoint and ends in `Request` or `Response`.
- **Errors** have one body, `{ "error": { "code": "album_closed", "message": "..." } }`. Its schema is `ErrorResponse` in `packages/shared-types`, written in S-01's schema PR. The app switches on `code`, which is snake_case. `message` is for logs and is never shown to a user as it stands.
- **A 403 `not_member` on an event** is how the app learns its user was removed or blocked, and it shows Access Removed (spec §4.1). A 403 `wrong_role` means the role changed (D-102), so the app refetches the event and the Event shell redraws its tabs (D-118). `not_uploader` and `not_drawer` fail only the action that drew them. A join answers a blocked person 403 `blocked` instead, and the app shows Join Blocked, never Access Removed (D-115).
- **A 409 `membership_changed`** on an attendee or a join-request action means a target is no longer in the state the action needs, `active` on Attendees and `pending` on Pending Approvals, or its loaded access version is stale. One such target refuses a whole batch. The app refetches that list before another action. It also refetches after an uncertain mutation result. It never queues one of these mutations or retries one whose result is uncertain; the one resend after a 401 and an Auth refresh still applies, because the API refused before the handler ran (D-143, D-144).
- **Manual attendee check-in (D-157)** uses the attendee expectedVersion and refusal rules above. A valid repeat preserves the first admin_verified_at and access counter, and the response returns the server timestamp. The client still refetches after an uncertain result before another explicit action. The check-in list filter carries an explicit same-event sub-event, and its cursor binds that id and check-in status as well as search and role.
- **A 409 `invite_changed`** means `expectedInviteId` no longer names the current invite for the event and role, and the rotation wrote nothing. The app refetches before another explicit action and after an uncertain rotation result, never queues it and never retries an uncertain result. The existing resend after a 401 and Auth refresh still applies (D-152).
- A 409 `venue_qr_changed` on S-16's QR regeneration means `expectedSecret` no longer matches that venue's current secret. The transaction writes nothing. Refetch before another explicit action and after an uncertain result; never queue or retry an uncertain rotation. The single resend after a 401 and Auth refresh remains (D-156).

- A failure no other row covers is a 500 with `internal_error`, which Sentry reports. Its `message` names no cause, because the cause goes to Sentry and the logs.
- **A 500 cannot say that Supabase is down**, so after any 500, and after a Supabase Auth call that answers 5xx, the app asks `GET /health`. A 503 with `database: error` shows Supabase Unavailable (spec §2.5.8). Any other answer leaves the failure to the screen that drew it (D-161).

| Status | Means | `code` values so far |
|---|---|---|
| 200, 201 | Done; 201 when a row was created | |
| 400 | The body or path failed validation, or an attendee action targets the event's Admin (D-143) | `invalid_request` |
| 401 | No session, or it expired | `no_session` |
| 403 | Not an active member of this event, blocked from joining it, missing privacy consent, or the wrong role | `not_member`, `wrong_role`, `not_uploader`, `not_drawer`, `blocked`, `consent_required` |
| 404 | Not found, or soft-deleted | `not_found` |
| 409 | A state conflict | `duplicate`, `album_closed`, `unverified`, `upload_missing`, `last_sub_event`, `sub_event_has_media`, `sub_event_missing`, `membership_changed`, `invite_changed`, `venue_qr_changed` (S-16), `no_accepted_reference`, `last_accepted_reference` |
| 422 | A limit reached | `event_full`, `too_many_unfinished`, `too_many_references`, `too_many_sub_events`, `event_too_long`, `file_too_large` |
| 429 | Rate limit exceeded; carries `Retry-After` (D-213) | `rate_limited` |
| 500 | Anything else, including a dependency the API could not reach | `internal_error` |
| 503 | A dependency is down | `GET /health` only, with its own body |

---

## 6. AI worker architecture

This is a **queue consumer**, not a web server. The distinction shapes how you build it. The main loop polls `pgmq`, dispatches to a job handler, writes results to Postgres and R2, and moves on. The HTTP surface is `/health` so nginx and you can ping it.

**Why this shape protects you.** Python's GIL means one process cannot truly run two CPU-bound tasks in parallel on threads; you need multiple processes. If the worker served live HTTP, a face-detection job would stall every other request that process was handling. As a queue consumer it is off the user-facing path entirely: the upload succeeds and returns the moment the file lands in R2, processing happens after, and the user finds out over the API's live connection (D-223). Run **one** worker process (`docs/ARCHITECTURE.md` §5) and leave headroom for Express, Postgres connections and nginx. A second worker anywhere, a laptop pointed at the dev project included, waits on a Postgres advisory lock until the first one stops (D-123). ONNX Runtime already spreads one inference across threads, and D-78 measured that scaling; set the thread count from a measurement on the server, not from this paragraph.

**Load the model once, at startup.** Cold-loading InsightFace per job costs several seconds; a warm model takes well under a second for a photo with a few faces and several seconds for a large group, because every face gets its own recognition pass (D-78 has the measured numbers). Lazy-loading is the single most likely reason your demo feels slow, and it is entirely avoidable. Note that input resolution barely moves this number, because InsightFace resizes internally to `det_size` for detection and crops to 112x112 for recognition; what full-size input actually costs you is JPEG decode time, roughly 100 to 200ms.

**Job types.** Five jobs, all on one pgmq queue, `jobs`, which the worker reads one message at a time (D-103): `face_process`, `reference_process`, `reprocess`, `blur_region` and `media_delete` (D-130). Their triggers and work are in `docs/ARCHITECTURE.md` §5 and nowhere else, so this section does not repeat them. `face_process` matches every face against every subject with references in this event who is an active member of it, Do Not Publish or not, because Find My Photos reads the same matches (D-74). References belong to one event, so no other event's are read (D-141). It blurs a match only when that subject's membership in this event has Do Not Publish on (D-129).

**Three rules inside `face_process` that are easy to get subtly wrong:**

- **`processed_at` is written last, after every variant is in R2.** It is what makes the row album-visible (D-55). Write it early and you publish an unblurred photo for the length of the rest of the job.
- **Bump `variant_version` on every write, including the first** (D-60). The object key carries it. A stable key means clients serve the pre-blur image from their own cache after a retroactive blur.
- **N Do Not Publish subjects means N+1 files and N+1 thumbnails, never 2^N.** No viewer ever needs two subjects unblurred at once, so there is no combination to enumerate. A face matching two or more Do Not Publish subjects blurs in every file, and a photo with no Do Not Publish face and no blur region still gets a versioned thumbnail written by the worker from the verified upload (D-69, D-212).

**Blur implementation** is specified in spec §4.11.4.3 (D-65): the box expanded 30 to 40 percent with an elliptical mask, then downsample, upsample and a box blur. Thumbnails are cut from the blurred output.

**Use ONNX-exported models**, which InsightFace ships, rather than the full PyTorch runtime. Meaningfully faster CPU inference and a much smaller install, both of which matter on a CPU-only server.

**Model.** `buffalo_l`, with the detection and recognition modules only (D-92). Rerun D-78's benchmark on the server the day it is provisioned.

---

## 7. The upload pipeline, architecturally

Worth its own section because getting this wrong is the easiest way to make a small server the bottleneck for the entire app.

**Do not route media bytes through Express.** If every photo flows through Node, you pay for that bandwidth and CPU twice, once receiving and once forwarding, on a box you are specifically keeping light. Instead:

1. **Pre-flight** (small JSON, this *does* go through Express): content hash, sub-event ID, the capture time (D-98, D-147), and any GPS reading or Venue QR scan the device holds for verification, each with its time; the photo carries no location (D-89). No image bytes, the thumbnail included (D-69). The checks and their order are `docs/ARCHITECTURE.md` §4.1: membership and album state; then the sub-event; then the hash, where the caller's own unfinished row resumes, a finished row is silently rejected and another user's unfinished row is ignored; then, for a new row, verification and the cap (D-122). Express checks membership and album state. When the request carries verification records, Express reads the event's schedule once, judges GPS with shared `readingMatches`, and passes accepted sub-event ids to `start_upload` (D-155). From S-16, it uses `currentSubEvent` to select a QR target at that venue and scan time; `start_upload` checks the secret and selected venue/sub-event under the event lock before recording it (D-156). The `start_upload` SQL function writes those rows and makes the rest of the checks with the event row locked, and Express makes no lookup of its own for them, so no check runs twice (D-95, D-122). Every one is an indexed lookup, so none risks blocking the event loop.
2. **Presigned URLs.** Before calling `start_upload`, Express builds the upload keys for the photo and its thumbnail in its one key function. `start_upload` writes them onto the new media row (D-70), or returns a resumed row's own keys, and Express signs a link for each, living 15 minutes. The link goes to the server's own disk while the copier's status file says the disk takes photos (§13.3.3), and otherwise to R2, as a single-use PUT URL (`If-None-Match: *`) from `createPresigner` in `apps/api/src/lib/presign.ts` (D-105, D-207, D-209, D-212).
3. **Direct upload.** The client PUTs the photo and its thumbnail to the two links with `If-None-Match: *`, treating HTTP 412 as already stored. On the server nginx takes the bytes, after it has asked Express whether the link is valid, and sends Express no body. So no photo byte is in Express either way (D-209, D-212).
4. **Completion.** The client tells Express "done." Express looks for both files on the disk first, and links each one from `incoming/` into `waiting/`, which fails when a file is there already, so a late second upload changes nothing (D-209, D-212). For a file that is not on the disk it checks R2 with a HEAD, deletes any 0-byte object before answering `upload_missing` (returning 500 if that delete fails, D-212), then calls the `complete_upload` SQL function, which sets `uploaded_at` where it is null and enqueues the `pgmq` job in the same transaction, so a retried completion enqueues nothing (D-82, D-95). Postgres runs the transaction inside that SQL function, never across two statements (D-164).

**The same rule covers every other image.** Event covers, profile photos and reference photos also go to R2 by presigned PUT, with a key the API builds (`docs/ARCHITECTURE.md` §3). No route handler ever receives image bytes.

**One client pipeline for every role.** v3 had two, split on the resize. D-58 removed the resize, so the only thing left that differs by role is the location gate, and that is a server-side check in pre-flight rather than a client behaviour.

| Step | Every role |
|---|---|
| EXIF strip | Yes. The orientation is applied to the pixels first, then every EXIF field is stripped, the tag, GPS and the timestamp included (D-99, D-146). |
| JPEG re-encode | Every photo, a JPEG as much as a HEIC or any other format, at quality 0.9 (D-105, D-146) |
| Client resize | **None**, unless the longest edge exceeds 4096px, in which case resize to 4096px. Fires on most photos from a phone that shoots 24MP or more by default (D-146). |
| Thumbnail | WebP, 300px on the long edge, made when the photo enters the queue for My Media's local preview. It is never published to the album: the worker writes a versioned thumbnail from the verified photo for every photo (D-69, D-83, D-212) |
| Hash | SHA-256 over the **exact byte stream about to be uploaded**, after EXIF strip and HEIC conversion |
| Location gate | Server-side in pre-flight. Photographers pass automatically. |

**Do not hash the thumbnail.** v3 did, and it does not work: WebP encoders differ across iOS, Android and library versions, so the same source photo hashes differently on two devices and after any dependency bump. Hash the bytes you are actually PUTting (D-53).

There is no role branch left to unit-test here. The pre-flight checks are worth a test each, and the resume branch most of all: kill the app between pre-flight and completion, relaunch, and assert the photo uploads rather than disappearing as its own duplicate.

**Why the client-side check is not a security hole.** Spec §4.5 has the client compare GPS against cached coordinates on-device so the queue can unlock without connectivity, which matters at venues with bad WiFi. The client is optimistic; the server is the authority. The pre-flight submits the reading, the server re-validates it against the sub-event's stored coordinates, and only the server writes the `venue_verification` row. Do not let anyone "simplify" this by trusting a client-supplied `verified: true` boolean.

---

## 8. Development environment — macOS (Ukasha, M1)

1. **Homebrew**, if not already installed.
2. **Node and Bun come from pnpm.** Install neither yourself. `pnpm install` downloads the versions in `package.json`'s `devEngines.runtime` into the clone, and every `pnpm` script and `pnpm exec` runs them (D-199, D-222). A `node` you type yourself runs whatever Node your `PATH` finds, so run `pnpm check:machine` through pnpm, which checks the pinned one.
3. **pnpm**: `curl -fsSL https://get.pnpm.io/install.sh | sh -`, then open a new terminal. pnpm 12 is a native program and needs no Node to run. Inside the clone it switches itself to the exact version in `package.json`'s `packageManager`, so a machine with an older pnpm needs no reinstall either.
4. **Skip Watchman.** Expo SDK 56 replaced it with a Node file watcher for Metro, and `apps/api` turns it off for Jest. A broken Homebrew install only prints dyld errors, so `brew uninstall watchman` rather than repairing it.
5. **Xcode** from the App Store, for the iOS Simulator and local iOS builds. Unavoidably macOS-only.
6. **Xcode Command Line Tools**: `xcode-select --install`.
7. **CocoaPods**, usually handled by Expo's prebuild, but `sudo gem install cocoapods` if needed directly.
8. **Android Studio** for the SDK and an emulator.
9. **Python 3.14 through uv**, the version in `worker/.python-version`: `brew install uv`, `uv python install 3.14`, then from `worker/` run `uv venv --python 3.14 && uv pip install --no-deps -r requirements-dev.txt`. `pnpm check:machine` looks for Python through uv, so a Python installed any other way reads as missing.
10. **EAS CLI**: `npm install -g eas-cli`, then `eas login`.
11. **VS Code** with ESLint, Prettier, Tailwind CSS IntelliSense, Python, and Expo Tools.
12. **Claude Code 2.1.295 or later**. From 2.1.277 it reads `AGENTS.md` (D-116), and from 2.1.295 it blocks a command when the hook that guards shared infrastructure cannot start (D-205). `claude --version` shows it and `claude update` updates it. The desktop app updates its own copy. Then the one-time access steps in §13.4: the Supabase link and the `momentlens` SSH alias.
13. **Check the machine** with `pnpm check:machine` (not `pnpm doctor`, which is pnpm's own command). It compares Node, Bun, pnpm, Python, Java, the Android SDK, Xcode 27 and Claude Code against the repo pins, and checks for a stray `CLAUDE.md`, the git hook, the worker's venv, the Supabase link, the SSH alias and both env files: `apps/mobile/.env` must set `EXPO_PUBLIC_API_URL` on every machine, while the root `.env` keys matter only if you run the API or worker locally. `.env.example` says which key goes in which file. Get the `.env` values from a teammate over a private channel or from the Supabase and R2 dashboards; never paste them into a commit, an issue or an agent chat that is shared.

**One thing that changed.** Your M1 is ARM64 and the server is x86-64 (D-78), so local and production no longer share an architecture. InsightFace 2.0 installs as pure Python and its dependencies ship wheels for both, which keeps that gap small. If a wheel behaves differently on the server, debug it there, not on your Mac. The M1 is still the fastest machine the team has measured for face processing, which is one reason the worker is yours.

**What the M1 is not.** Since D-78 it is not the demo runtime. The API and worker run on the server for the demo, so anything the demo needs has to work there, not only on your Mac.

---

## 9. Development environment — Windows (x86, no GPU)

Native Windows is the default since D-162, and WSL2 is optional. Every step below is a command-line install that an agent can run from PowerShell 7. None needs Android Studio, an emulator or VS Code, which saves the disk space they take.

1. **PowerShell 7, Git for Windows and the GitHub CLI**: `winget install Microsoft.PowerShell Git.Git GitHub.cli`. Root `AGENTS.md`'s commands chain steps with `&&`, which PowerShell 7 runs and Windows PowerShell 5.1 refuses. Git for Windows also installs Git Bash, which runs the pre-commit hook and which Claude Code needs on Windows. Run `git config --global core.autocrlf false`, because `.gitattributes` already checks files out with LF and `pnpm check:machine` fails on `true`. Then `gh auth login` and `gh auth refresh -s read:org`, so `/slice` can read the slice's issue and the code owners team.
2. **Clone into a short path outside OneDrive**, such as `C:\dev\MomentLens`. OneDrive locks files in `node_modules` and `worker\.venv` while it uploads them, which breaks `pnpm install`, and the native Android build fails when a path under the clone passes Windows' 260-character limit.
3. **pnpm, which brings Node and Bun**: `Invoke-WebRequest https://get.pnpm.io/install.ps1 -UseBasicParsing | Invoke-Expression`, open a new window, then run `pnpm install` from the clone. pnpm switches itself to the version in `package.json`'s `packageManager` and downloads the Node and the Bun in `devEngines.runtime`, which every `pnpm` script runs (D-199, D-222). Install neither yourself, and fnm is no longer needed. The API runs on Bun, and pnpm's download of it has not been tried on Windows as of 2027-01-01. If Windows Defender blocks the pnpm program, pnpm's own docs recommend `npm install -g pnpm` from any Node instead.
4. **Python and the worker's venv**: `winget install astral-sh.uv`, `uv python install 3.14`, then from `worker\` run `uv venv --python 3.14` and `uv pip install --no-deps -r requirements-dev.txt`. The venv keeps its programs in `worker\.venv\Scripts\`, where macOS and Linux use `.venv/bin/`. Run Ruff and pytest with `node scripts/verify.mjs worker`, which finds the venv on every platform, and the worker itself with `.venv\Scripts\python -m app.main` from `worker\`.
5. **JDK 25 and the Android SDK, without Android Studio.** `winget install Microsoft.OpenJDK.25`, then set `JAVA_HOME` to the folder it installed. JDK 25 is the only JDK the build uses. React Native 0.88's Gradle plugin asks for a JDK 17 toolchain, and `patches/@react-native__gradle-plugin@0.88.1.patch` removes that request while keeping the output at Java 17 bytecode. Without the patch, Gradle downloads a JDK 17 on its own in the middle of a build; on a slow connection the build sits at "Configuration on demand" with no error. An RN upgrade carries the patch to the new version. Download the "Command line tools only" zip from developer.android.com/studio and unzip it so `sdkmanager.bat` sits in `%LOCALAPPDATA%\Android\Sdk\cmdline-tools\latest\bin`. Set `ANDROID_HOME` to `%LOCALAPPDATA%\Android\Sdk` and add `%ANDROID_HOME%\platform-tools` and `%ANDROID_HOME%\cmdline-tools\latest\bin` to `PATH`. Then run `sdkmanager --licenses` and `sdkmanager "platform-tools" "platforms;android-37" "build-tools;37.0.0" "ndk;27.1.12297006" "cmake;3.22.1"`. Those are the versions React Native 0.88 pins in `node_modules/react-native/gradle/libs.versions.toml` on 2026-12-08; after an upgrade, read the new ones from that file. Install no system image, because nobody here runs an emulator.
6. **The phone**: turn on Developer options and USB debugging, connect it over USB and accept the prompt on the phone. `adb devices` then lists it. If it lists nothing, install the phone maker's USB driver; for a Pixel that is `sdkmanager "extras;google;usb_driver"`.
7. **An agent**: Claude Code 2.1.295 or later, installed with `irm https://claude.ai/install.ps1 | iex`, or Codex (below).
8. **The env files and shared access**: `apps/mobile/.env` as §8 step 13 describes, and the root `.env` only to run the API or worker locally. Then the once-per-machine steps in §13.4, the Supabase link and the `momentlens` SSH alias; Windows ships the OpenSSH client.
9. **Check the machine** with `pnpm check:machine` and fix every FAIL.

Skip these: Android Studio, an emulator, VS Code (any editor works, or none, when the agent edits), and the EAS CLI until someone needs a cloud build (`npm install -g eas-cli`, then `eas login`).

- **CI runs on Ubuntu only.** A PR that changes `worker/` gets `node scripts/verify.mjs worker` run on B's or C's Windows machine before it merges, and its Tests section says who ran it and the result (D-162).
- **WSL2 still works** for anyone who prefers it. Use Ubuntu 24.04, clone into `~/` rather than `/mnt/c`, where file watching and installs are slow (`pnpm check:machine` warns when it sees `/mnt/`), and install pnpm, uv and Python inside WSL2, with pnpm from `curl -fsSL https://get.pnpm.io/install.sh | sh -` and uv from `curl -LsSf https://astral.sh/uv/install.sh | sh`. pnpm brings Node, as on Windows.
- **Android runs on a physical phone over USB**, in the development build. Builds are arm64-v8a only (`apps/mobile/AGENTS.md`), and the Android emulator on an x86 Windows machine runs x86_64 images, so it cannot install them. A phone is also what §10 recommends for the camera and GPS. Never Expo Go: since P0-9 the app needs native modules Expo Go does not ship, among them MMKV, the invite-link URL scheme and background upload. B and C run it on their own 64-bit Android phones, the arm64-v8a devices the build targets. **Open, to settle later:** whether the build is compiled on the Windows machine or by EAS in the cloud.
- **The iOS Simulator does not exist on Windows.** Apple ships it only with Xcode. This is not workaround-able. Practically:
  - You can write and test 100% of the Android side locally, on a physical phone.
  - For iOS, **EAS Build compiles iOS binaries in the cloud with no local Mac**. You cannot run the Simulator, but you can build a real iOS app and install it on a physical iPhone via the Custom Dev Client, entirely from Windows. EAS Build's free tier covers a limited number of builds per month, which is enough if you are not rebuilding natively every day (§10 explains why you won't be).
  - For the rare Simulator-only moment, borrow Ukasha's machine.
- **Codex, if you use it**: start it at the repository root, so it loads root `AGENTS.md`, and trust the project when it asks: Codex loads `.codex/config.toml` only for a trusted project. `pnpm check:machine` checks the trust. Start a slice with `$slice S-12` (§18.8).
- **The Python worker on Windows.** The server is x86-64 like your machine (D-78), but it runs Linux, so pip installs a Linux wheel there and a Windows wheel for you. A worker change that passes on Windows can still fail on the server; CI's Ubuntu run is the closer check, and a failure that shows only on the server gets debugged there over SSH.

---

## 10. The fast iteration loop

This trips up almost every team new to React Native, so be explicit about the mental model: **most of your daily changes need no native rebuild at all.**

**Two tiers:**
1. **The Dev Client**, a native shell built once via `eas build --profile development` (or locally with `expo run:ios` / `expo run:android`) and installed like any app. It contains all your native modules compiled in.
2. **Your JS/TS**, served live by Metro (`npx expo start`) to that installed Dev Client over WiFi or USB. Every save pushes through **Fast Refresh** in under a second, preserving most component state.

**You only rebuild natively when:**
- You add or upgrade a package containing native code.
- You add or change Swift or Kotlin in a local Expo module, including S-14's background upload helper (D-158).
- You change native configuration in `app.json` / `app.config.js` (permissions, icons, splash).
- You switch build profiles.

Everything else (screens, components, styling, business logic, API calls, state) is Fast Refresh, dozens of times an hour.

**Simulator versus physical device.** Simulators are fine for layout, navigation, and most logic, which is genuinely most of your UI work. They are **bad for this app specifically**: they fake the camera and GPS unreliably or not at all. Given how central the Viewfinder and the verification gate are, plan to do a meaningful share of daily development on a real phone, not just testing at the end. Bugs in those areas will not appear in a simulator.

**Looking at the running app** (D-205). `node scripts/phone.mjs open` starts the test build on the connected phone, `see` prints its screen as text, and `tap`, `type`, `scroll` and `back` each print the screen that follows. `log` prints the app's own log lines and any crash, and `shot` takes a picture for what text cannot show, such as colour. `--ios` opens, photographs and reads the log of the booted simulator. A whole journey is a Maestro flow, and every screen at once is `e2e/capture.mjs` (`e2e/README.md`).

**EAS Update** (OTA JS updates) matters for one week of your life: the week before your defense, when you need a last-minute fix on installed test devices without rebuilding. Set it up in Phase 6, not Phase 0.

---

## 11. Coding, building, and testing strategy

Linting, tests, the threshold calibration and CI, each in its own subsection so a slice cites only the one it needs.

### 11.1 Linting, formatting and hooks

**Linting and formatting:** ESLint and Prettier for TypeScript, Ruff for Python. Ruff replaces flake8, black, and isort with one much faster tool.

**Pre-commit hooks:** Husky and `lint-staged`, so issues are caught before a commit lands rather than in CI ten minutes later. `lint-staged` runs Prettier on the staged code files, `.tsx` included. When a markdown file or a doc script is staged, `.husky/pre-commit` copies the staged docs into `.slices/precommit/` and runs the docs gate there, so it checks what the commit holds rather than the working tree.

### 11.2 Unit and end-to-end tests

Testing proportionate to your timeline.

- **Unit tests, most of your test effort.** Pure logic, no UI, no network: Haversine distance for GPS verification, hard-coded limit checks, the pre-flight verification branch (§7), sub-event status computation from timestamps (spec §4.3: overlaps, the gaps between sub-events, and the event's span computed from its sub-events, D-88). Jest with the `jest-expo` preset for the app and plain Jest for the API, since `jest-expo` is an Expo preset with no place on an Express server; `pytest` for the worker.
  - There is no pHash Hamming distance test any more. Deduplication is a hash equality check.
  - There is no client-pipeline role branch to test any more either (D-58).
- **E2E tests, few, and only for flows that would be genuinely bad to break.** One Maestro smoke flow, `e2e/smoke.yaml`, signs in, joins a fresh event, takes a photo and waits for it in the album, on the test app (D-198). It runs in full on the Pixel 7 Pro; the iOS simulator has no camera and skips the photo. Sign-up, a Do Not Publish face blurred for a second viewer, and photos held in the local queue while location permission is denied until a QR scan are rows in S-37's checklists instead, the privacy ones recorded (D-189). Do not try to E2E everything.

### 11.3 Integration tests, and the one to write first

Some integration tests, and one of them is the most valuable test in the project.

**Write this one first, before the endpoint it tests exists.** Authenticate as user A. Request the image for a photo where user B is a Do Not Publish subject. Assert that what comes back is the public file and not B's variant, that no response to A contains B's variant key, and that an unsigned GET of that key on the bucket's S3 endpoint is refused. R2 answers it with 400 `InvalidArgument`, not 403, so the test asserts that; whether the bucket is public at all is its r2.dev and custom-domain setting, checked in the Cloudflare dashboard (S-21). Roughly twenty lines. If this project has exactly one test, that is the one, because a too-permissive authorization check throws no error and looks identical to a correct one; it just returns the wrong file (§18).

**S-13 writes the public-file half, because nothing writes a `dnp_subject` row before S-21** (D-93, D-148). Seed a processed row whose `public_key` differs from its `upload_key`. Assert that the URL A gets signs `public_key`, that no response contains either upload key, and that an unsigned GET of the signed key is refused with 400, as above. S-21 adds B's variant to the same test. S-13's version signs with a fake presigner, so S-21 adds the unsigned GET as a test against the dev bucket, `momentlens-dev`, beside the dev-project tests of hb §13.4.

Then the negative API tests (D-73): a Photographer cannot read another user's media, one user cannot read another's `face_reference` rows, and no endpoint returns a Do Not Publish subject's identity to anyone else. Since S-67 there is no RLS policy left to test, so the catalog test in `apps/api/tests/integration/rls/core.ts` asserts the opposite: `public` has no policy, RLS is on for every table, no function there is callable by `anon` or `authenticated`, and no table of ours is in a replication publication (root invariant 14, D-225). What the old Realtime test covered is now the live socket's, in `rls/live.ts`: a phone reads no table at all, and hears nothing for a photo until the worker publishes it.

Also worth an integration test, because it fails silently in the other direction: does the album query exclude rows with `processed_at` null (D-55), and does a Do Not Publish user's Find My Photos return their own photos (spec §4.11, the viewer-scoped filter).

### 11.4 Calibrating the similarity thresholds

**One calibration task that is not a test but belongs here.** The spec gives no similarity thresholds, and `docs/ARCHITECTURE.md` §6 records them as not measured. Before Phase 5 ends, take roughly 30 photos of the three of you in varied lighting and angles, and compute, for matching, each face's cosine similarity to the closest of each person's references, and for clustering, face-to-face similarities, for the same person and for different people. Add the faces in `worker/bench/photos.sha256`'s wedding photos as different people, since three people give only three different-person pairs (D-173). Pick your production match and clustering thresholds from **your own data**, and write the numbers and the date into `docs/ARCHITECTURE.md`. Until then §6 holds provisional values so the later slices can test a real match (D-182), and S-26's issue stays open. Nothing ships on them: shipping thresholds someone wrote down as an example is how the blur silently fails in the demo.

One honesty note that belongs with the numbers rather than in the viva prep, because this is where it will be forgotten. Thirty photos of three people is a small and unrepresentative sample, so the thresholds are overfitted to your demo set; say that yourself rather than being asked.

### 11.5 CI and error reporting

**CI (GitHub Actions):** on every PR, lint, typecheck, and unit tests for the app and the API, plus the authorization test above. The worker gets its job, Ruff and pytest with Postgres and R2 faked, with S-18a. Its real-SQL test runs inside a transaction it rolls back, needed when a pull request touches `worker/` or `supabase/` (D-123). The RLS negative test is needed when a pull request touches `supabase/` or `apps/api/` (D-106). The server runs the API on Bun, so CI runs the API's tests and the RLS suite twice, with Jest on Node and with `bun test`, and a test has to pass on both (D-222). `bench/ab/runtimes.mjs` then asks every GET route on both runtimes, as each role, and fails when two answers differ. A new GET route needs a line in its `ROUTES`, and `bench/runtimes.test.mjs` fails without one. The job `RLS and worker SQL, dev project` runs all of these but the API's own tests against a throwaway Postgres on the runner, which `scripts/localdb.mjs` builds from the server's image, every migration, an `auth.uid()` shim and a stand-in for Auth's endpoints; a pull request that touches none of those paths passes without starting it (D-197). `main` requires the job (D-149). CI does not run `r2-bucket.test.ts`; where a slice touches R2, the developer runs it through the SSH tunnel (§13.4) before the stack merges, and the readiness record's Verification row names the run (D-197). Every CI check goes through `scripts/verify.mjs`, which a developer runs the same way.

**What runs when (D-204).** The checks run as parallel jobs: docs, format, lint, typecheck and the API's tests in one, the app's tests split over two, the release bundle in one, `bench/`'s and `loadtest/`'s checks in one, and the worker in one. `Lint, typecheck, test, build`, the check `main` requires, passes only when all of them passed. A pull request skips a check that none of its changed files can affect; the list is `AFFECTS` in `scripts/verify.mjs`, and a path it does not name runs everything. Every push to `main` runs everything. A test that starts reading a file outside its own package needs that file in `AFFECTS`, or a pull request changing it can merge without the test.

Keep a run under two minutes. A CI pipeline nobody waits for is a CI pipeline that gets ignored. **Sentry** (the Education plan, `docs/ARCHITECTURE.md` §7) goes in during Phase 0 as well; when something breaks in demo week you want a stack trace rather than a guess.

---

## 12. Git & team collaboration

**Trunk-based, not GitFlow.** For three people, develop/release/hotfix branches are pure overhead.

```text
main ← always deployable
  ├── fix/upload-queue-cancel
  └── docs/s-05-rulings          only when the read-back fixed docs
        └── feat/s-05-schema
              └── feat/s-05-api
                    └── feat/s-05-mobile
```

**A slice one developer runs is one PR** (D-195). Each stage of `/slice` adds one commit to the branch `feat/<id>`, in order: the read-back's doc fixes, the schema, then one per package. The developer who runs the stages owns them, whatever the slice's Owner letter (D-197). **A slice whose stages have more than one owner is a stack of PRs**, as the tree above shows: each stage pushes one branch, cut from the branch below it, and opens one PR against that branch (D-116). Nobody waits for a merge in the middle of a slice either way. "The PR, or the stack" in `.claude/skills/slice/SKILL.md` has the names and commands.

**PRs, even at this size.** The value is not process for its own sake. It is insurance against the bus-factor problem: if only the author has ever read a piece of code, that is a real risk when they are unavailable during exam week and their area breaks. A quick review spreads enough context that the team is not hostage to one person's availability.

**Ownership.** One primary owner per surface (mobile, API, worker), matching comfort.

**Code owners review every PR** (D-117). `.github/CODEOWNERS` names the `maintainers` team for every path, so GitHub requests its review on every PR, and `main` takes changes only through pull requests. Two rulesets on `main` hold the line. "main: CI" requires two jobs in `.github/workflows/ci.yml` by their exact names: `Lint, typecheck, test, build`, and `RLS and worker SQL, dev project`, which runs the RLS suite and the worker's SQL test against a throwaway Postgres on the runner, from the image the server runs, with a stand-in for Auth's endpoints (`scripts/localdb.mjs`, D-149, D-195, D-197). `r2-bucket.test.ts` needs the real services, so the developer runs it through the tunnel (§13.4) before a slice that touches R2 merges. Nobody can bypass it; rename a job and the ruleset has to change with it. "main: review" requires a code-owner approval, allows Rebase and merge only, and drops an approval when new commits arrive; repository admins can bypass it. A code owner's own PRs need a green CI run, and `/code-review` as well when the PR touches a human-read surface, and merge with `gh pr merge --rebase --admin` (D-200). A slice's PR or stack, anyone's, also needs a current readiness record in its issue (D-149). The code owners' review covers the human-read surfaces (§18.1) and `docs/ARCHITECTURE.md` (D-68, D-75). On a code owner's own PR the code owner is the person who reads a human-read surface, with `/code-review` and the negative test as the second check. Another developer's review is welcome and never required. A slice asks for review once, when its done stage has finished.

**Merging a slice's one PR** is a single Rebase and merge once it is approved, or for a code owner reviewed by `/code-review` where it touches a human-read surface, green, and its readiness record is current. Its `Closes #n` closes the issue.

**Merging a stack, from the top down.** Once every PR in the stack is approved and green, and the readiness record in the slice's issue is current:

1. Merge the top PR into the branch below it with **Rebase and merge**, never Squash. GitHub replays its commits onto that branch and deletes the merged one.
2. Wait for the checks on the next PR down, which now carries those commits too, and merge it the same way.
3. The bottom PR reaches `main` last. Folding the stack into it drops its approval, because new commits arrived, so it needs approving once more; a code owner's own bottom PR merges with `--admin` instead. Its `Closes #n` closes the slice's issue, and CI runs on the whole slice one final time before it lands.

Rebase and merge keeps every commit, so `main` shows each slice's commits in order (D-116). No step needs a force push. `/slice <id> cleanup` runs these merges for the developer, one at a time. The command is the yes.

**When GitHub cannot rebase the bottom PR**, `main` moved under it and a commit conflicts. Rebase that branch yourself and force-push it, the only force push a stack needs:

```bash
git fetch origin
git switch feat/s-05-schema
git rebase origin/main          # fix each conflict, git add it, git rebase --continue
git push --force-with-lease
```

The force push drops the PR's approval, so wait for its checks and get it approved once more, then merge it. A code owner's own bottom PR merges with `--admin` instead.

**Planted bugs show whether a test would notice.** `node scripts/mutate.mjs` plants one bug at a time from `scripts/mutations.mjs` in a temporary copy, runs that package's tests and prints which bugs they missed, for each root invariant and human-read surface. A pull request that changes a line named in that list updates the list too, because CI fails until every planted bug matches the code again. CI does not run the bugs themselves. Run them by hand with `--inv`, `--surface` or `--suite` after changing code an invariant covers.

**Conventional commits** (`feat:`, `fix:`, `chore:`). Makes `git log` useful when you are trying to remember why something changed three weeks ago. Never put anyone's name in a collaboration list or include co-author trailers (`Co-authored-by:`) in commits. PR titles and descriptions carry no tool attribution either, such as a "Generated with Claude Code" line.

**Issue tracking:** GitHub Projects, a simple Kanban board mapped to the phases in §14. Do not reach for Jira.

**This section also governs AI-generated code. See §18 for the specific rules.**

---

## 13. Deployment

### 13.1 Mobile app

**EAS Build profiles** in `eas.json`:
- `development`: includes the dev client, for §10's iteration loop.
- `preview`: internal distribution, with the JavaScript bundled in, so it opens without Metro. Each phase gate builds one from the gate's commit for anyone who wants to see the app (D-201).
- `production`: what you demo from at your defense, against the dev server like the other two (D-201). It builds an APK with internal distribution, because the demo phones get the app by sideload (D-61) and Android's store format, an app bundle, cannot be sideloaded.

**App variants.** `APP_VARIANT` in `apps/mobile/app.config.ts` builds the same app under another id, so a run never touches the real install. `bench` is the release build S-32's harness measures, `me.momentlens.app.bench` (D-196). `test` is a development build for Maestro, the screen catalog and agents, `me.momentlens.app.test` (D-198). `android/` and `ios/` are generated for one variant at a time.

**Building one.** `scripts/build-app.mjs` builds and installs every variant (D-204): `pnpm --filter mobile android` and `ios` run it for the real app, with `:test` or `:bench` added for the other two. It hashes everything native a build depends on. When the hash matches a saved build of `real` or `test`, it installs that build instead of compiling, and `--rebuild` forces a build. It generates `android/` or `ios/` again only when the variant or the hash changed. `bench` holds its JavaScript inside, so it always builds. Saved builds are in `~/Library/Caches/momentlens/builds` on the Mac and `%LOCALAPPDATA%\momentlens\builds` on Windows, two for each platform and variant, shared by every worktree. On a Mac, `brew install ccache` makes the builds it cannot skip faster: ccache keeps compiled C++ files and gives them back when their input is the same.

### 13.2 Backend: one server for development and the demo

**Development and the demo run on an Azure VM in UAE North (Dubai) from 15 October 2026.** D-78 explains why. In short, what the team develops and tunes against is what the panel sees, demo morning no longer depends on a laptop booting and a tunnel connecting, and Dubai provides the lowest measured network latency to the team. Until the switch, development ran on an interim server that `docs/ARCHITECTURE.md` §7 names.

**One stack, for development and the demo.** The server runs the dev database and the dev bucket, and nothing else. From the freeze on 16 May 2027 it takes only S-84's fixes, and the demo runs on it (D-201).

**What the server does not buy you.** It removes the laptop, not the network dependency. Supabase, R2, and the phones are all still on the network. If campus WiFi dies, the demo dies with it, which is why the fallback in §14's Phase 7 is a recorded walkthrough on local storage rather than a seeded dataset that lives in Supabase (D-62).

**Bus factor.** All three developers reach the same server over HTTPS, so nobody tunnels into anybody's laptop, and demo morning has no single machine in the room that has to boot.

### 13.3 The server: Azure VM in Dubai with self-hosted Supabase Lite

#### 13.3.1 Why Docker for Supabase Lite only

**Why Docker for Supabase Lite** (D-39, D-78). Docker is used strictly as the deployment harness for the upstream Supabase Lite stack (`infra/supabase`), running Postgres (with `pgvector` and `pgmq`) and GoTrue (Auth), each on a loopback port. nginx routes Auth on `127.0.0.1:54321`, and the stack runs no PostgREST, no Envoy (D-164) and, since S-67, no Realtime. On Linux, containers are namespaces and cgroups, so runtime overhead is near zero. Compiling and configuring upstream services written in C and Go by hand would break on every upgrade. The API and the Python worker run as native `systemd` units on the host, keeping application debugging and logging direct. Repeatability comes from pinned dependencies, `infra/supabase/setup.sh`, and `scripts/provision.sh`.

#### 13.3.2 Sizing, schedule and provisioning

**Shape and schedule.** Azure's `Standard_B4als_v2` (4 vCPUs on 2 AMD EPYC 7763 cores with 2 threads each, 8 GB RAM) in `uae-north` (Dubai), running Ubuntu 24.04 LTS on a 64 GiB Premium SSD (P6), on trial since 2026-12-30 (D-217). Azure's cost report on 2026-12-31 bills that disk as "P6 LRS Disk - Free", at US$0. Microsoft gives a new account such free amounts for 12 months from sign-up, and this subscription's first resource dates from 2026-10-28, so expect US$11.14 a month from about October 2027. D-165 chose the Intel `Standard_B4ls_v2`, and Azure provisioned the AMD size instead, as D-165's measurement on 2026-11-18 records. D-78 explains the location, and D-165 the size: Azure for Students gives UAE North no quota for the sizes D-78 named. The VM is burstable. Once its CPU credits are spent it runs at 30%, 1.2 vCPUs, until it idles and banks more, so start it at least 30 hours before the demo and leave it running (D-165, D-213). Never run `sudo shutdown` inside the VM (that stops the OS while Azure keeps billing; always use `node scripts/server.mjs down` to deallocate), and never pick an ARM64 size (`Standard_B4pls_v2` was 3.5x slower on face inference, D-165). To fit comfortably within Azure for Students credits ($100 per member), the server runs ~2 hours/day during active development with a static public IP, deallocated when idle. As credits deplete, the subscription rotates to the next team member's account.

**Set it up with `scripts/provision.sh`.** The script is this section in runnable form: system packages, the photo space (§13.3.3), the Node, Bun, pnpm and Python versions the repo pins, the three users (§13.3.3), Docker installation, the `infra/supabase/setup.sh` execution, the repo checkout and API build, the systemd units, nginx, the firewall and TLS. Every step checks before it acts, so running it again is safe. Copy it to the new server and run it as root:

```bash
scp scripts/provision.sh root@SERVER_IP:/root/
ssh root@SERVER_IP 'bash /root/provision.sh --domain api.yourdomain.com --email you@example.com'
```

On the dev server, run it again for a new pin or a change to the script. It keeps the mail address it was first given and the branch the server is on, unless `--branch` names another. It stops before it changes the checkout when the database lacks one of that branch's migrations (D-213):

```bash
scp scripts/provision.sh momentlens:
ssh -t momentlens 'sudo bash provision.sh --domain api.momentlens.me'
```

Leave out `--email` to skip TLS until DNS points at the server, then run the script again with it. Passing `--email` accepts Let's Encrypt's terms. With `--mail-from`, `infra/supabase/setup.sh` writes `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` (the anon JWT) and `API_DATABASE_URL` into `/etc/momentlens/api.env`, and `DATABASE_URL` into `/etc/momentlens/worker.env`. The script fills in the `FILES_` variables itself, `FILES_SECRET` once. Fill in the R2 and Sentry variables yourself afterwards. The API refuses to start until every variable it needs holds a real value, and `journalctl -u momentlens-api` names the one that is wrong. `API_DATABASE_URL` logs in as `momentlens_api`, which can do nothing until `supabase/migrations/20261103140000_api_database_role.sql` has reached the database, so push the migrations (§13.4) before the API's first start (D-164). The worker's login, `momentlens_worker`, gets its rights from `infra/supabase/worker-role.sql` on the first deploy after them (D-213).

**Three choices in the script worth knowing.**
- **The install is filtered to `api...`**, the API and the workspace packages it depends on, so the server never installs Expo or React Native. `apps/mobile` is built by EAS, not here. Add a workspace package the API depends on and the filter picks it up on its own.
- **Node and Bun come from their official releases** at the exact versions in `package.json`'s `devEngines.runtime`, checked against the published SHA-256 sums and installed under `/usr/local`. Bun runs the API, and Node runs pnpm and the build. Never install Node with fnm on the server. fnm puts binaries under the login user's home, which the service account cannot reach, and systemd fails with `status=203/EXEC`.
- **The `momentlens` user's home is `/var/lib/momentlens`, and the checkout is `/srv/momentlens`.** Keeping them apart stops pnpm's store and pip's cache from landing inside the git working tree.

#### 13.3.3 The systemd units and the photo space

**Two systemd units**, `momentlens-api.service` and `momentlens-worker.service`, run from `/srv/momentlens` as two users, `momentlens-api` and `momentlens-worker`, each with its own `EnvironmentFile`: `/etc/momentlens/api.env` and `worker.env`, which only root can read. A third user, `momentlens`, owns the checkout, builds it and runs no service, so neither service can edit code (D-213). Both units see the disk read-only and have a memory limit, and the API gets the CPU before the worker. `scripts/provision.sh` writes them to `/etc/systemd/system/` and is the only copy of their text, so change them there.

**The API unit starts Bun** (D-221): `/usr/local/bin/bun --no-env-file --no-install --preload ./dist/instrument.js dist/index.js`. `--preload` starts Sentry before `dist/index.js` imports express, because an ESM module's imports run before its own code (`apps/api/src/instrument.ts`). Without the two `--no-` flags, Bun reads any `.env` in its folder and downloads a package it cannot find. The log line `API listening` names the runtime. To go back to Node, revert S-65's change and run `provision.sh`.

**Two lines in the unit fail without a sign when they are missing**, `--preload` and the next one. `Environment=NODE_ENV=production` keeps stack traces out of responses. Without it, Express answers an unhandled error with a 500 page that holds the full stack trace and file paths. `deploy.sh` never rewrites units, so a server whose unit predates either line keeps running without it and says nothing. It checks only that the unit starts Bun, and refuses to deploy when it does not. Run `provision.sh` once there. It pulls and builds before it writes the unit, so `dist/instrument.js` exists by the time systemd restarts the API.

`Restart=always` is the whole reason to use systemd rather than `nohup` and hope. If the worker crashes on a malformed image at 3am, it comes back.

**The photo space** (D-209). `/var/lib/momentlens-files` is a file system of its own, held in one file beside it, `momentlens-files.img`. Photos can never use up the space Postgres needs. `provision.sh` makes it once and gives it all the free space but 16 GB: 36 GB on the 64 GiB disk, which had 52 GB free on 2026-12-30. `momentlens-files.service` mounts it at boot. A comment in `provision.sh` describes its folders, the status file and how to change its size. A server with under 24 GB free gets no photo space, and everything goes to R2. When the space is there and not mounted, new photos go to R2, a deploy leaves the copier alone, and a job that needs a file on the disk holds the worker's queue until it is mounted.

**A third unit, `momentlens-copier.service`**, sends each file in `waiting/` to R2 (`worker/app/copier.py`). It runs as `momentlens-worker` and apart from the worker, so a worker that restarts does not stop the copies. It writes a status file every second, and photos go to R2 when that file is 10 seconds old. `FILES_TO_R2=1` in `worker.env`, then `sudo systemctl restart momentlens-copier`, turns the photo space off.

The worker answers `/health` on `127.0.0.1:8000`, and nginx does not proxy it. From S-18a it answers 200 while its queue loop runs, and 503 before the loop starts and after it stops. When the loop stops the process exits, and systemd restarts it (D-123). Ping it from the box with `curl http://127.0.0.1:8000/health`.

#### 13.3.4 nginx and TLS

**nginx as reverse proxy**, in `/etc/nginx/sites-available/momentlens`, written whole by `provision.sh` on every run, so change it there. It proxies to the API on `127.0.0.1` at the `PORT` in `api.env`, 3000 by default, with `client_max_body_size 1m`. Photos go to `/files/` or to R2, so the small limit is on purpose: it is a guardrail against anyone adding a route that proxies files (root invariant 5). The same site forwards `/auth/v1/` to a second server, `/etc/nginx/sites-available/momentlens-supabase`, which listens on `127.0.0.1:54321`, routes to Auth and answers 404 to anything else. S-67 took the `/realtime/v1/` route out of both sites, so that address now reaches the API like any unknown one and gets a 404. `provision.sh` rewrites that one on every run too (D-164).

**Live connections.** `/events/{eventId}/live` is the one address nginx forwards to the API as a WebSocket (D-223). Without that rule the API answers 404 and an open album stops updating by itself. nginx closes a connection that is quiet for 60 s, and the API pings every phone each 30 s. A phone takes two of nginx's connections, so `provision.sh` raises nginx from 768 to 32,768 for each of its processes, and lets each of them and the API have 65,536 files and connections open. nginx's two limits are in `/etc/nginx/nginx.conf`, the only file of nginx's own that the script edits.

**`/files/` is the photo space.** nginx takes and gives those bytes itself. Before the first byte it asks the API, at `/internal/files/check`, whether the link's signature is valid. A photo may be 40 MB and a client thumbnail 1 MB. When a link is valid and its file has left the disk, nginx asks `/internal/files/moved`, which redirects to R2. Nobody outside reaches `/internal/`. `provision.sh` states the link's format above the rules, and `scripts/provision.test.mjs` runs them in a real nginx. nginx logs nothing under `/files/`, because a link opens a photo until it expires (D-209).

The site compresses JSON, speaks HTTP/2, and sends the API and Auth the caller's real address, which their limits count by. Sign-ins and sign-ups are held to 300 a minute from one address, with 30 at once (D-227). Token refreshes are never limited, because the app signs a guest out when one is refused and a venue's guests share one address (D-213).

**TLS**: `provision.sh --email` gets the certificate. `node scripts/server.mjs up` renews it, because certbot's own timer waits up to 12 hours and the server is rarely up that long. It warns when a renewal fails. The domain is `api.momentlens.me` (`docs/ARCHITECTURE.md` §7). HTTPS is not optional, because iOS App Transport Security refuses plaintext.

#### 13.3.5 Deploying an update

**Deploying an update** is `node scripts/server.mjs deploy`, through the alias §13.4 sets up. It runs `/usr/local/sbin/momentlens-deploy`, root's own copy of `scripts/deploy.sh`, which fetches the branch's version from GitHub and runs that. It stops before changing anything when the branch holds a migration the database lacks, pins a Node, Bun or Python the server does not have, or meets an API unit that does not start Bun. The script then pulls, installs the API's dependencies, builds and restarts the API. It reinstalls and restarts the worker whenever the worker files and service unit exist. This also repairs a retry after an earlier deploy advanced Git but failed before restarting the worker. It then restarts the copier and waits for its status file. `--skip-worker` leaves the worker and the copier alone for that invocation. It never rewrites the units, so a unit change needs `provision.sh`. When a build fails or `/health` does not answer, it goes back to the last commit that worked and exits 1 (D-213).

**Before a deploy, `server.mjs` empties the photo space's `waiting/` folder**, because an older version reads R2 alone. It sends new photos to R2, waits up to 5 minutes, and stops without deploying when files still wait. `down` and `worker stop` wait the same way, and `status` shows what waits. `deploy --force` and `down --force` skip the wait. The files stay on the disk until the copier runs again (D-209).

**Logs**: `journalctl -u momentlens-worker -f`. Learn this command in week one. It is where every mysterious failure will be explained.

**Secrets**: EAS environment variables, which replaced EAS Secrets, one set per build profile. Only `EXPO_PUBLIC_` values reach the app and anyone holding the APK can read them, so no secret belongs in a mobile build at all. On the server, `api.env` and `worker.env` in `/etc/momentlens`, owned by root with `chmod 600` (§13.3.3). Never commit any of them.

**Supabase environment**: one database, self-hosted on the server (§13.3.1), and the demo runs on it (D-201). It is fine to break until the 16 May 2027 freeze, and after it only S-84's fixes touch it. S-85 puts the demo dataset in its own event. The stack never pauses, so nothing keeps it awake (D-163).

**Fallback.** The team's Azure for Students, AWS and GCP credits, used in that order, with a standby VM created only for the Phase 17 rehearsal and for demo week (D-79).

A credit sitting unused is not a standby. To make it one, three things must exist before Phase 17:
1. `scripts/provision.sh`, the §13 setup sequence above as a runnable script rather than a list you follow by hand.
2. A written record of the DNS change: which registrar, which A record, and the TTL (set it low, 300s, at least a week before your defense so a swap propagates in minutes rather than hours). That record is in `docs/ARCHITECTURE.md` §7.
3. **One rehearsal.** Spin the standby VM up once on whichever credit is current, run `provision.sh`, point a staging subdomain at it, confirm the app works, then tear it down. An untested fallback is a story you tell yourself. Budget half a day in Phase 15.

R2 is external, so a compute swap moves no photos once `server.mjs status` says R2 has every file. The old server's `server.mjs down` waits for that (D-209). The database is not: it lives on the server's disk with the self-hosted stack, so the standby has to carry it. How it moves is open (D-163), and the rehearsal has to move it too.

### 13.4 Migrations, deploys and server logs

The dev Supabase project and the dev server are shared, so every command here changes what every developer sees. The server's VM stays deallocated while nobody needs it, to save credits. An agent asks before starting the VM, every time; a command on a running server, `supabase db push` included, needs no ask (root `AGENTS.md`). Run them from the repo root, in PowerShell 7 on Windows.

**The VM's hours** (D-200). A native build takes 10 to 20 minutes on the 8 GB Mac, and the VM bills for every one of them if it is already up. So the order is fixed:

1. Run each native build to the end, one at a time, and check that it installed: `node scripts/phone.mjs list` names the builds on each phone and simulator.
2. Only then ask to start the VM. On a yes, `node scripts/server.mjs up` starts it, calls `/health` every 15 seconds for up to 3 minutes, and says what the server runs. It refuses while a native build runs. If the API never answers, say so and stop; never start the VM again.
3. Deallocate it, `node scripts/server.mjs down`, in the reply that reports the last result that needed it, and whenever the next step that needs it is more than 10 minutes away. Deallocating needs no ask.

A command an agent expects to take longer than 10 minutes on the developer's machine, such as a native Release build or a Maestro bench round, is the developer's to run. The agent writes `HANDOFF.md`, gives each command in its own block and ends the session. A command of 2 to 10 minutes runs in the background, and the agent waits for its one completion notice without polling.

**`scripts/server.mjs` runs all of it** (D-205): `status`, `up`, `down`, `deploy`, `logs`, `worker`, `migrate`, `sql` and `tunnel`. Run it with no command for the list. It finds the VM through the Azure CLI, so `up` and `down` need an `az login` that can see it. No command but `up` starts the server; the others stop and say it is down.

**There are no backups** (D-214). `down` only deallocates the VM. If its disk is lost, so are the database and the signing keys.

**Once per machine.**

1. **Supabase.** Ask Ukasha for the dev database's `postgres` password over a private channel. Postgres listens on the server's loopback only, so a migration reaches it through an SSH tunnel over the alias in step 2 (D-163). If a checkout was linked to a hosted project with `supabase link`, run `pnpm exec supabase unlink` in it, because a linked checkout's `db push --remote` with no address goes to the hosted project and never reaches the server. `pnpm check:machine` warns while a checkout is linked.
2. **SSH.** Make a key if you have none, `ssh-keygen -t ed25519`, and send Ukasha the public half, `cat ~/.ssh/id_ed25519.pub`. He adds it with `echo '<key>' | ssh momentlens 'cat >> ~/.ssh/authorized_keys'` and tells you the server's login user. Then add this to `~/.ssh/config`:

   ```text
   Host momentlens
     HostName api.momentlens.me
     User <the login user Ukasha names>
     IdentityFile ~/.ssh/id_ed25519
   ```

   `ssh momentlens 'echo ok'` confirms it, and `pnpm check:machine` warns while the alias is missing. The server moved from Oracle to Azure Dubai (arch §7). The alias follows `api.momentlens.me`, with `User azureuser`, after Ukasha adds every key on the new server and you run `ssh-keygen -R api.momentlens.me`. The old Oracle server stays at `oracle.momentlens.me` (alias `momentlens-oracle`), frozen on `legacy/oracle`; never deploy `main` there.

**A new migration.** The slice that first writes to a table owns its migration (docs/WorkSlices.md), and its api build writes it:

```bash
pnpm exec supabase migration new invite_regenerate   # creates supabase/migrations/<timestamp>_invite_regenerate.sql
```

**Pushing a migration to the dev project.** The slice owner pushes during the api build, once tests or the phone need the new schema, and tells the team. **A migration that has reached the dev project is frozen.** Never edit or rename it, and never edit one another slice wrote. A change is a new migration (D-116).

```bash
node scripts/server.mjs migrate          # what is there, and what is about to go up
node scripts/server.mjs migrate --push   # pushes them, then lists again
```

Both open the SSH tunnel themselves and take the address from `DATABASE_URL` in the root `.env`: `postgresql://postgres:<password>@127.0.0.1:15432/postgres`, with the password percent-encoded if it holds anything but letters and digits. Port 15432 stays clear of a Postgres of your own on 5432 and a local Supabase stack on 54322. The Supabase CLI also reads that `.env`, and stops with "failed to parse environment file" when a line there is neither `KEY=value` nor a `#` comment. A push sends every migration in your checkout that the dev project lacks, so push from the slice's own branch. If the list names a migration that is there and not in this checkout, someone pushed from a branch you do not have; the CLI refuses to push until you have it, so `git fetch` and ask the team which branch it came from. Nobody pushes to the stable database before Phase 7 (D-76).

**Deploying the dev server.** After a stack that touched `apps/api/`, `worker/` or `supabase/migrations/` merges, whoever merged it deploys `main`:

```bash
node scripts/server.mjs deploy
```

It runs the deploy script on the server, which pulls `main`, builds and restarts the API, and reinstalls and restarts the worker unless `--skip-worker` is passed (§13.3.5).

**Trying an unmerged API change on a phone.** Every phone talks to `api.momentlens.me`, the dev server, through `EXPO_PUBLIC_API_URL`. To test a slice's API before its stack merges, push its migration first if it has one, then deploy its branch, and put `main` back when you are done. Tell the team both times, because the server runs one branch at a time for all three phones.

```bash
node scripts/server.mjs deploy feat/s-05-api
node scripts/server.mjs deploy main
```

The server fast-forwards its copy of a branch, so one that was force-pushed since its last deploy stops, and the script prints how to clear it.

**Running the worker on your machine against the dev project.** One worker reads the dev project's `jobs` queue at a time (D-123). A local worker started while the server's runs logs that the queue is taken and waits. To run yours, stop the server's and tell the team, then start it again when you are done. While yours runs, it processes every developer's uploads. Your root `.env` needs the four `R2_*` variables for the `momentlens-dev-apac` bucket and `DATABASE_URL` set to the tunnel above, `postgresql://postgres:<password>@127.0.0.1:15432/postgres`, or the worker refuses to start and names what is missing. `server.mjs tunnel` holds the tunnel open for as long as the command after it runs.

```bash
node scripts/server.mjs worker stop
cd worker && node ../scripts/server.mjs tunnel -- .venv/bin/python -m app.main
node scripts/server.mjs worker start
```

**Running the API or `test:rls` on your machine against the dev project.** Both reach Postgres through the same tunnel (D-164): `node scripts/server.mjs tunnel -- pnpm --filter api test:rls`. Ask Ukasha for the `momentlens_api` password and the two JWTs, `ANON_KEY_ASYMMETRIC` and `SERVICE_ROLE_KEY_ASYMMETRIC` from the server's `/opt/supabase/docker/.env`, over a private channel. Your root `.env` then needs `SUPABASE_URL=https://api.momentlens.me`, `SUPABASE_PUBLISHABLE_KEY` set to the anon JWT, and `API_DATABASE_URL=postgresql://momentlens_api:<password>@127.0.0.1:15432/postgres`. `pnpm --filter api test:rls` also needs `SUPABASE_SERVICE_ROLE_KEY` set to the service-role JWT and `DATABASE_URL` as the worker has it above. The service-role JWT passes every check Auth makes, so it stays in your root `.env` and nowhere else.

**Reading the server.**

```bash
node scripts/server.mjs status                              # healthy or not, and which branch and commit it runs
node scripts/server.mjs logs api --since 10m --grep error
node scripts/server.mjs sql "select count(*) from media"    # read-only
```

**Development builds.** `pnpm --filter mobile android` builds and installs one on a phone over USB (§10 says when to rebuild). EAS builds one in the cloud: from `apps/mobile`, `eas build --profile development --platform android`, then install the APK from the link it prints. EAS needs `eas login` with an account Ukasha has added to the `momentlens` organization on expo.dev. Which of the two works on Windows is still open (§9).

**One more that touches shared services.** `pnpm --filter api test:rls` runs the RLS negative tests against the dev project with the root `.env`'s keys, so the server has to be running.

---

## 14. Things to build first

The single most important idea here: **build one thin slice through the entire system before building any one piece deeply.** The biggest risk for a team that has never shipped past three screens is not "is the UI polished." It is discovering late that the pieces do not connect the way you assumed. Auth tokens not reaching the API, environment variables differing between local and deployed, CORS, a field name mismatch. These surface only when things are wired together, so wire them together first, ugly.

### 14.0 Phase 0 — plumbing (days, not weeks)
Environment on all three machines (§8/§9). Repo scaffolded (§3). Server provisioned with `scripts/provision.sh`, nginx and TLS up, both systemd units running something trivial. Supabase projects created, keep-alive cron running. Express has one route, `GET /health`, that queries one table. The Expo app has one screen that calls it and displays the result, from a phone, over the internet, against the real deployed API. Nothing here is a feature. The entire goal is proving the wiring.

Also in Phase 0: **Sentry** and the **GitHub Actions keep-alive** for both Supabase projects (D-67), which D-163 retired on 2026-11-03 once Supabase ran self-hosted. There is no tunnel, because the server has a public hostname with TLS (D-78). `docs/ARCHITECTURE.md` exists and Ukasha owns it (D-75); updating it is part of the PR that changes what it describes.

Also in Phase 0, and it is not optional: **spike InsightFace on the server.** Prove that InsightFace, `onnxruntime` and OpenCV import and run one detection on one photo. If this fails, it changes your worker plan, and you want to know in week one rather than month seven. The spike passed on an ARM64 server and on the M1 on 2026-09-15; run it again on the x86-64 server the day it is provisioned.

### 14.1 Phase 1 — walking skeleton
Auth (sign up, log in via Supabase Auth), create an event through spec §2.1.2's wizard, join via a Guest Link, see it in a list. No QR, no camera, no AI, no offline handling, no polish. This proves the full stack end to end on the real feature set rather than a toy.

### 14.2 Phase 2 — event structure
The informational schedule with the §4.3 status computation, both role-specific invite links, attendee management. Force Verify waits for Phase 4, where the gate it overrides arrives (S-17). Still mostly CRUD, and that is the point: this is where the service-layer authorization checks and their negative tests become routine before the hard parts arrive (D-73).

### 14.3 Phase 3 — capture & upload
The Viewfinder (native aspect, 1x fixed, no gallery picker), My Media with its SQLite queue, the single upload pipeline (D-58), SHA-256 pre-flight, presigned direct-to-R2 upload, and the bounded background behavior. **The initial Phase 3 release has no verification check in pre-flight**, so uploads can be tested before S-15 adds the Phase 4 gate (D-122). A Phase 3 slice built after S-15 preserves the merged verification gate and its GPS, QR and manual check-in behavior (D-155, D-156, D-157, D-158). S-14 adds execution protection around the same runner and introduces no second pipeline.

**The image-serving endpoint starts here** (D-93, S-13): the visibility check, the public file and the cache key, with its negative test written first. The album needs it to show anything, and a second serving path is exactly what root invariant 3 forbids.

**The worker skeleton and the `thumbnail_dims` job land in this phase too** (D-72, slice S-18a), right after the upload endpoints. The album filters on `processed_at` and only the worker sets it. Without them the album built here shows nothing until Phase 5, and the tempting stopgap is setting `processed_at` in Express.

### 14.4 Phase 4 — location verification gating
Add the on-device GPS check, the server-side re-validation, the queue gate, the Venue QR (one per venue, D-85) with offline scan recording, and the Force Verify override. Because the gate is on the person and not the photo, you avoid complex per-photo retry logic. If the user is not verified, the queue simply waits.

### 14.5 Phase 5 — the AI worker and face blur

<!-- abstract: Build order for the worker: thumbnail_dims is already running from Phase 3 and is retired in the same PR that turns on face_process; then detection, embedding, the blur pipeline and the serving endpoint, whose negative test is written first, reprocess, and the fallback ladder. -->

**The warm-up job already exists.** `thumbnail_dims` shipped in Phase 3 (D-72, S-18a). It proves the `pgmq` round trip and the two rules everything else depends on: `processed_at` written last (D-55) and the version bumped on every write (D-60). If those two are right there, they will be right in the job that matters.

**Retire it in the same PR that turns on `face_process`** (D-72). Once Do Not Publish users exist, `thumbnail_dims` is a publishing bug. It sets `processed_at` without blurring anything, and if it runs on the same upload as `face_process` it can publish the photo first or point the public keys back at the unblurred upload afterwards.

Then face detection and embedding. Then the blur pipeline: the public blurred file, one variant per Do Not Publish subject, a blurred thumbnail for each (D-69), the subject's branch of the serving endpoint Phase 3 built (D-93), and its own-variant flag, which S-22's self-visible badge reads. Every file it writes applies the blur regions S-19 already stores (root invariant 6).

**Write the serving endpoint's negative test before the endpoint** (§11.3). It is the most valuable test in the project and it is twenty lines.

**Do not skip the `reprocess` job.** It is easy to leave for later because nothing visibly depends on it during a happy-path test, and then three things break at once. It is what makes Do Not Publish retroactive over already-published photos (spec §4.11), what carries a change in someone's reference photos to every photo, and what matches a user who joins an event late against the photos already there (D-84). It also has to apply every stored blur region, or a region disappears on its next run (root invariant 6). Build it straight after the blur pipeline, as S-25 in Phase 5, not in Phase 6.

**Verify the viewer-scoped filter with an actual test, not by inspection.** Spec §4.11 hides Do Not Publish faces from every viewer except the subject. The wrong implementation, a global exclusion, passes every test written from the other viewers' perspective and fails only for the subject, where it returns nothing. Write the positive case explicitly: a Do Not Publish user runs Find My Photos and gets their photos back.

Then run the calibration exercise in §11.4.

**Face blur has a real fallback ladder, and you should build the bottom rung early.** This is what makes it not a single point of demo-day risk:

1. **Full feature.** Automatic recognition against reference embeddings, personalized per-subject blur.
2. **If recognition is too slow or too inaccurate:** drop to *blur every detected face in this photo*, triggered manually per photo. This needs detection only, no reference embeddings, no matching, no thresholds. Detection is far more reliable than recognition, so this rung is much sturdier than the one above it.
3. **If detection itself is unusable on the server:** a manual blur box the user drags over a face. Pure image manipulation, no ML at all, cannot fail.

Build rung 3 first, in roughly half a day, before rungs 1 and 2. It is a useful feature in its own right, it is the escape hatch when automatic matching misses something in the demo, and building it after you need it is building it under pressure. Spec §4.11.4.4 specifies it (D-83): any Guest or the Admin draws a rectangle, it blurs every file of the photo, and it is stored so no regeneration drops it.

### 14.6 Phase 6 — the rest
Notifications (Approval Alerts and Album Lifecycle only). Multi-select download, which routes through the same serving endpoint Phase 3 built and Phase 5 extended, because there is no separate download path and no compositing step (D-57). Theme and settings. The rest of the formalized screens in spec §2.5.8: Access Removed, Consent re-gate and Supabase Unavailable. Join Confirmation, Pending Approval, Join Error and Join Blocked arrive with the join flow in Phase 1 (S-03), and Forced Logout with auth (S-01). The album toggle with its Close Album confirm dialog (spec §4.9), which is small and prevents the most likely real failure of the Photographer role, and which switches on the album-open check pre-flight has carried since Phase 3 (D-82). The hard-coded limits are not here: each is enforced by the slice where it can be crossed (spec §4.17).

### 14.7 Phase 17, the buffer. Reserve it and defend it
D-188 and D-215 renumbered this phase. Older entries call it Phase 7 or Phase 15. Phases 7 to 16 are the program in `docs/WorkSlices.md`, and this buffer runs from the 16 May 2027 freeze to the 5 June demo (tentative).

Audit 2, the last fixes, test pass 2, and demo rehearsal on real devices in the actual room (S-83 to S-85). Reserve the weeks between the freeze and your defense date and defend that reservation. It always gets tempting to fill with one more feature, and it is always a mistake. Build the final demo dataset here (spec §9, S-85), and load it through the real pre-flight, upload and completion path so `face_process` blurs it; a seed script that inserts media rows with `processed_at` already set publishes unblurred photos (root invariant 1). Rehearse the nine-beat script, and only then, if the core is genuinely solid, consider a stretch goal from spec §7.

**This is also where the team reads the codebase** (D-68). Walk the subsystems in the order §14 built them, using `docs/ARCHITECTURE.md` and the decision log as the map. Ask an agent to explain anything unfamiliar; that is a good use of it and costs nothing.

**Four Phase 17 items that are not polish and will be skipped if they are not named:**
- **Judge devices** (D-61). The build installed on team-owned Android phones, accounts signed in, at least a week ahead. This is not testable on demo morning.
- **The offline fallback** (D-62). A recorded walkthrough of the full script on a USB stick and on a laptop in the room. The seeded dataset lives in Supabase, so a network failure takes it too.
- **The standby rehearsal** (D-79), with the three things §13.3.5 says must exist before it.
- **The freeze** (D-201). The demo runs on the dev server, so from 16 May 2027 it takes only S-84's fixes, and every rehearsal runs against it.

Phases 0 through 6 closed by 2026-12-04, and D-188 and D-215 schedule Phases 7 to 17 against the FYP deadlines.

**On building fast with AI and hardening afterwards.** The buffer is real only because D-188 dates it: the freeze is 16 May 2027. Two corrections worth internalising before you rely on it.

Generation speed helps most with the parts that were never the bottleneck: Express routes, Postgres schemas, RN screens, worker job handlers. It helps very little with the parts that actually consume months here, which are the viewfinder, background upload with `beginBackgroundTask` and an Android foreground service, the SQLite queue's retry and cancel semantics, deep links, push certificates, and RLS. Those fail at device and configuration boundaries rather than in code, and the debug loop is manual, on real hardware, one device at a time.

And "harden later" is false for anything with a shape. `variant_version` (D-60), the subject-versus-account split (D-63), the blur-region table (D-83), and the `processed_at` predicate (D-55) are not hardening; they are schema. Get them wrong and the fix is a migration against live rows.

D-68 settled the review question that used to sit here: code comprehension is not a merge gate, and reading the codebase happens in this phase rather than continuously. What that does not change is where the surplus goes. Spend it on seed tooling, the tests in §11, reading the codebase, and rehearsal, not on more features. A feature generated in an afternoon still costs a rehearsal slot, a bug surface, and a question you have to answer.

---

## 15. UI design direction

The photos are the product. The chrome around them should recede, not compete.

**Typography.** Fraunces, a warm editorial serif that suits a celebration without being twee, sets event names, sub-event names and large screen titles, where the brand shows. Everything else, buttons, rows, fields, labels and body text, uses the system font, SF Pro on iOS and Roboto on Android, so the controls read as each platform's own. Uppercase is kept for one label, "Live now" (D-124).

**Color.** A quiet warm neutral base, off-white in light mode and warm near-black in dark, so photos stay the visual focus. One or two accents used sparingly, for buttons, active states, and the Do Not Publish indicator, never as dominant chrome. A warm gold or marigold accent nods at the South Asian wedding context and reads as intentional rather than kitsch, as long as it stays an accent and never becomes a background competing with photos.

**Motion.** Purposeful, not decorative. Use Reanimated worklets (§16) and standard OS pull-to-refresh, never a custom pull-to-refresh. Screen transitions, element-origin openings, spring presets, and reduce-motion rules follow D-191 and D-202 (with shutter feedback via `expo-haptics` and staggered grid arrival for live photos).

**Platform rules.** The Figma frames set layout and direction, not measurements. Sizes, touch targets, safe areas, gestures, text scaling and accessibility follow the numbered platform rules in hb §15.1 to §15.6, written from each platform's guidelines. Type and spacing are one scale for both platforms, set so the same screen looks the same size on the Pixel 7 Pro and the iOS simulator (D-202). From Phase 10 the app draws its own menus, popovers, sheets, dialogs, toasts and tab bar on both platforms, and the OS keeps the keyboard, the share sheet, the photo picker, permission prompts and date pickers (D-191). Until a screen's Phase 10 slice lands, it keeps the native controls D-124 set, and the camera button on My Media floats on both platforms (D-112).

**Do not neglect the unglamorous states.** A disproportionate amount of perceived polish comes from empty albums, loading states, offline banners, and errors. It is easy for a first-time team to skip because it is less fun than the main screens, and it is exactly the gap a demo audience notices.

**Dark mode, done once.** Define color tokens once and reference them everywhere. Never hardcode a hex in a component. Retrofitting dark mode onto scattered hardcoded colors is real, avoidable pain.

**Two pieces of UI carry real weight, and both are specified in the spec rather than here.** The Do Not Publish activation flow (spec §2.5.11) is the most sensitive UX in the app: set per event in Event Preferences, not a toggle, blocked without an accepted reference, and a permanent "Active" badge for that event once confirmed (D-31, D-56, D-129). The self-visible marker (spec §4.11.4.2) is a static lock badge, drawn from the serving endpoint's own-variant flag, and it is the only way a subject can tell working blur from a missed match (D-26, D-86). Design both properly and early; neither is polish.

The six parts below are the platform rules the paragraph above points to (D-202). Each rule is checked on one screen, on the platform it names, by a number, a setting or a gesture. S-39 and S-54 cite them as `hb §15.3 rule 2`. They govern outcomes, never looks: no rule asks a custom component to resemble UIKit or Material (D-191).

**Sources, read on 2026-12-10.** Apple's Human Interface Guidelines as they stand for iOS 27; their latest change-log entry was 28 October 2026, and the Layout page last changed on 9 September 2026. developer.android.com for Android 17's behaviour with API 37 as the target. m3.material.io for sizes, targets, accessibility and motion only, never Material 3 Expressive styling. Each rule links the page it came from. The research notes, with every page read and what each said, are in `.slices/S-36/research/` in Ukasha's clone. A rule that names a setting path names it as the Pixel 7 Pro and the iOS 27.2 simulator show it; confirm on another phone before reporting a fail.

**What these rules do not change.** Type and spacing are one scale for both platforms, judged by eye on the two phones side by side (D-202), so no rule here sets a font size. Bar heights stay as D-125 set them, 44pt on iOS and 64dp on Android. The app targets phones in portrait.

## 15.1 Touch targets and sizes

1. **iOS: every tappable element has a hit area of at least 44 by 44pt, whatever it draws.** A smaller glyph gets padding or `hitSlop`. Apple's 28pt minimum is not our floor. Check: the Accessibility Inspector on the simulator, or the element inspector's size plus `hitSlop`; a screenshot shows only the drawn size. ([Layout](https://developer.apple.com/design/human-interface-guidelines/layout), [Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility))
2. **Android: every tappable element has a touch area of at least 48 by 48dp.** Check: Developer options > Show layout bounds, then Accessibility Scanner. ([accessibility principles](https://developer.android.com/guide/topics/ui/accessibility/principles), [M3 structure](https://m3.material.io/foundations/designing/structure))
3. **Neighbouring targets keep a gap and never overlap.** On Android, 8dp or more between 48dp areas. On iOS, about 12pt between bordered controls and 24pt between bare icons. Check: layout bounds on the photo viewer's action row and on each top bar. ([M3 structure](https://m3.material.io/foundations/designing/structure), [HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility))
4. **A resizable sheet takes its drag across its whole top 48dp, full width, on both platforms.** The 32 by 4dp handle is only the drawing (D-125). Check: start a drag 20dp beside the handle; the sheet follows. ([M3 bottom sheets specs](https://m3.material.io/components/bottom-sheets/specs))
5. **A centred dialog is at least 280dp wide and keeps 24dp inner padding on Android.** Check: screenshot a confirmation dialog on the narrowest test phone and measure. ([M3 dialogs specs](https://m3.material.io/components/dialogs/specs))
6. **The smallest supported iPhone offers the same actions as the largest.** An action may move into an overflow menu, never disappear. Check: open the screen on the smallest and the largest simulator and list the reachable actions. ([Layout](https://developer.apple.com/design/human-interface-guidelines/layout))

## 15.2 Safe areas, edge-to-edge and bars

1. **Android draws edge to edge, with no opt-out.** API 35 made it the default; API 36 disabled the opt-out on Android 16, and Android 17 adds nothing that restores it. Every screen pads tappable content by the status bar and cutout inset at the top and the navigation bar inset at the bottom. Check: switch between gesture and 3-button navigation and open each screen. ([Android 15 changes](https://developer.android.com/about/versions/15/behavior-changes-15), [Android 16 changes](https://developer.android.com/about/versions/16/behavior-changes-16), [edge-to-edge](https://developer.android.com/develop/ui/views/layout/edge-to-edge))
2. **iOS: no control or required text sits under the status bar, the Dynamic Island or the home indicator.** Photos and backgrounds may run under them. Check: the screen on an iPhone with a Dynamic Island, scrolled to the top and to the bottom. ([Layout](https://developer.apple.com/design/human-interface-guidelines/layout))
3. **Content scrolls under the app's own top bar and tab bar, and the last row scrolls fully clear of them and of the home indicator or navigation bar.** Check: scroll each list to its end on both platforms, and on Android in both navigation modes. ([Layout](https://developer.apple.com/design/human-interface-guidelines/layout), [Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars), [edge-to-edge](https://developer.android.com/develop/ui/views/layout/edge-to-edge))
4. **The Android gesture bar gets no background. Behind the 3-button bar the tab bar fills the space; elsewhere the system scrim stays.** Status bar icons stay readable over every screen, photos included. Check: both navigation modes, on the album and the viewer. ([system bars](https://developer.android.com/design/ui/mobile/guides/foundations/system-bars), [edge-to-edge](https://developer.android.com/develop/ui/views/layout/edge-to-edge))
5. **A text field and its submit button sit above the keyboard.** On Android the bottom padding is the larger of the keyboard inset and the navigation bar inset, never their sum. Check: focus the last field of each form on both phones. ([keyboard insets](https://developer.android.com/develop/ui/views/layout/sw-keyboard))
6. **The app's tab bar holds five items at most, only switches tabs, and stays visible on every tab screen except under a modal.** On Android its content row sits above the navigation inset, never inside it. Check: the largest text size on the smallest phone; every item and label fits. ([Tab bars](https://developer.apple.com/design/human-interface-guidelines/tab-bars), [M3 navigation bar specs](https://m3.material.io/components/navigation-bar/specs))
7. **A toast sits above the tab bar and any floating button, never over them, and is at most two lines.** Check: raise a toast on My Media; the tab bar and the camera button stay tappable. ([M3 snackbar guidelines](https://m3.material.io/components/snackbar/guidelines))
8. **On a phone, anything larger than a short menu is a sheet, not a popover. The photo viewer and the camera open full screen.** ([Popovers](https://developer.apple.com/design/human-interface-guidelines/popovers), [Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets))
9. **Android 17 ignores the portrait lock on screens 600dp wide or more.** API 36 began ignoring `screenOrientation`, resizability and aspect-ratio limits there; API 37 removes the opt-out. On a tablet or an unfolded foldable the app fills the window in either orientation and can run in split screen; on a folded phone's outer screen the lock holds. The Pixel 7 Pro and the Redmi Note 10 Pro are under 600dp, so nothing here is checked, and no tablet layout is built (D-202). ([Android 17 changes](https://developer.android.com/about/versions/17/behavior-changes-17), [orientation and resizability](https://developer.android.com/develop/ui/compose/layouts/adaptive/app-orientation-aspect-ratio-resizability))

## 15.3 Gestures, back and dismiss

1. **iOS: every pushed screen goes back by a chevron button with no label and by a swipe from the left edge, which the user can cancel halfway.** No app gesture claims the left edge. Check: swipe halfway and release; the screen stays. ([Toolbars](https://developer.apple.com/design/human-interface-guidelines/toolbars), [Gestures](https://developer.apple.com/design/human-interface-guidelines/gestures))
2. **iOS: a sheet closes by a swipe down that follows the finger and by a visible Close or Cancel button. With unsaved input, the swipe asks before discarding it.** Only one sheet shows at a time. Check: type in a sheet's field, then swipe it down. ([Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets))
3. **Android: system back closes the top layer the app drew, one layer per press.** Each sheet, menu, dialog and toast enables its back handler only while it is open. Check: open a menu from a sheet, press back twice; the menu closes, then the sheet. ([predictive back](https://developer.android.com/guide/navigation/custom-back/predictive-back-gesture))
4. **Android: at a tab root with nothing open, the app has no back handler enabled, so the system's back-to-home preview plays.** No handler exists only to log. Check: swipe back slowly from a tab root; the home preview shows. ([predictive back](https://developer.android.com/guide/navigation/custom-back/predictive-back-gesture), [Android 16 changes](https://developer.android.com/about/versions/16/behavior-changes-16))
5. **Android: a back swipe the user cancels leaves the screen or sheet as it was.** An app-drawn sheet follows the swipe's progress. Check: start a back swipe on an open sheet and return the finger. ([back animations](https://developer.android.com/guide/navigation/custom-back/support-animations))
6. **Android: a modal sheet closes by a scrim tap, a swipe down, system back and, at full height, a close button. It first opens at half the screen height or less.** ([M3 bottom sheets guidelines](https://m3.material.io/components/bottom-sheets/guidelines))
7. **No app gesture sits in the system's edge or bottom gesture areas.** An edge swipe in the photo viewer is always the system's back, and one swipe up always leaves the app on iOS. Check: swipe from each edge in the viewer. ([gesture navigation](https://developer.android.com/develop/ui/views/touch-and-input/gestures/gesturenav), [Going full screen](https://developer.apple.com/design/human-interface-guidelines/going-full-screen))
8. **Every drag, swipe or long press has a tap or screen-reader alternative.** A sheet's handle is a labelled control that VoiceOver and TalkBack can activate to change the height. Check: resize a sheet with the screen reader on. ([M3 gestures](https://m3.material.io/foundations/interaction/gestures), [Sheets](https://developer.apple.com/design/human-interface-guidelines/sheets))

## 15.4 Text scaling and screen readers

1. **Body text and buttons scale to iOS's largest accessibility size, AX5, where Body is 53pt, and to Android's 200% font scale (D-202).** Check: iOS Settings > Accessibility > Display & Text Size > Larger Text, Larger Accessibility Sizes on and the slider at its far right; Android Settings > Accessibility > Display size and text > Font size at its maximum. ([Typography](https://developer.apple.com/design/human-interface-guidelines/typography), [Android 14 features](https://developer.android.com/about/versions/14/features))
2. **At the largest size, no text that showed at the default size is cut short, clipped or overlapping, and side-by-side items stack.** Text wraps rather than truncates (D-202). Check: screenshot at the largest standard size and at the largest size; every word in the first is in the second. ([HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [Layout](https://developer.apple.com/design/human-interface-guidelines/layout))
3. **Bar titles and tab labels stop growing where the system's own bars stop; nothing else in the app has a cap.** On iOS a capped tab or bar button shows the Large Content Viewer on touch and hold. On Android, tab labels at 200% still show in full. Check: at the largest size, compare the app's tab bar with the Settings app's; touch and hold a tab on iOS. ([HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [M3 navigation bar accessibility](https://m3.material.io/components/navigation-bar/accessibility))
4. **Android sizes text and line height in font-scaled units and padding and heights in dp.** Font scaling is nonlinear from Android 14, so scaled sizes do not add up and must never size a box. Check: at 200%, every screen still scrolls to its last control. ([Android 14 features](https://developer.android.com/about/versions/14/features))
5. **Text contrast is at least 4.5:1, or 3:1 for text 18pt or larger or bold, in light and dark mode.** Meaningful icons reach 3:1. Disabled controls are exempt. Check: Accessibility Inspector on iOS, Accessibility Scanner on Android. ([HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [M3 color contrast](https://m3.material.io/foundations/designing/color-contrast))
6. **No state is shown by colour alone.** Check: iOS Grayscale filter, Android Color correction > Grayscale; every state still reads. ([Color](https://developer.apple.com/design/human-interface-guidelines/color), [accessibility principles](https://developer.android.com/guide/topics/ui/accessibility/principles))
7. **The Do Not Publish lock badge on a photo sits on its own opaque or dimmed plate, and its glyph reaches 3:1 against that plate, so the photo never decides whether it is visible.** The badge stays static (spec §4.11.4.2, D-86). Check: the badge on a pure white photo and on a pure black photo. ([Materials](https://developer.apple.com/design/human-interface-guidelines/materials), [M3 badges accessibility](https://m3.material.io/components/badges/accessibility))
8. **A photo cell is one screen-reader stop, and its label carries the lock badge's meaning.** VoiceOver and TalkBack read the cell as one item that says the photo shows the user's face unblurred to them alone, in the words spec §4.11.4.2 gives the overlay; the badge is not a stop of its own. Labels name meaning, never "button" or "icon". Check: VoiceOver and TalkBack on, swipe through My Media's grid with the reader on. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover), [Compose semantics](https://developer.android.com/develop/ui/compose/accessibility/semantics))
9. **The Do Not Publish "Active" badge is read as that row's value, "Do Not Publish, Active", and the row is not announced as a button** (spec §2.5.11). Check: VoiceOver and TalkBack on Event Preferences with the flag on. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover), [accessibility apps](https://developer.android.com/guide/topics/ui/accessibility/apps))
10. **The offline banner is announced once when it appears and once when the connection returns, without taking focus.** On Android it is a polite live region; `announceForAccessibility` is deprecated in API 36 and may be ignored. Check: screen reader on, airplane mode on and then off. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover), [accessibility apps](https://developer.android.com/guide/topics/ui/accessibility/apps))
11. **When a sub-event goes "Live now" or ends, the status element's label changes and the app announces the change once, queued behind what the reader is saying.** Anything that updates often, such as a timer or an upload count, is never announced per change. Check: screen reader on while a sub-event starts. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover), [accessibility apps](https://developer.android.com/guide/topics/ui/accessibility/apps))
12. **Photos arriving in the grid are announced as one batch, "12 new photos", never one per photo.** ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover))
13. **The screen title is the reader's first element, and section headers are headings.** Check: open the screen with the reader on; the first swipe lands on the title. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover))
14. **Every sheet, menu and dialog the app draws moves the reader's focus inside when it opens, keeps it there, and returns it to the control that opened it on close.** Check: open and close each with the reader on. ([M3 dialogs accessibility](https://m3.material.io/components/dialogs/accessibility), [HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility))
15. **A toast with an action stays until it is used or dismissed; one without stays 4 to 10 seconds.** One toast at a time, read politely without moving focus. ([M3 snackbar accessibility](https://m3.material.io/components/snackbar/accessibility))
16. **At 200% on Android, a dialog's headline fits in four lines.** ([M3 dialogs accessibility](https://m3.material.io/components/dialogs/accessibility))

## 15.5 Motion and materials

1. **With the system's reduce-motion setting on, every transition is a crossfade of 150 ms or less, and a Rive animation shows its end state (D-202).** Nothing slides, scales, zooms or blurs in. iOS: Reduce Motion. Android: Remove animations. The pages read do not say which value that switch sets, so the reduced path also runs whenever the animator duration scale is 0, and Battery Saver turns animators off too. Check: turn the setting on and open, push and dismiss each surface. ([HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility), [Motion](https://developer.apple.com/design/human-interface-guidelines/motion), [ValueAnimator](https://developer.android.com/reference/android/animation/ValueAnimator))
2. **No content waits on an animation's end callback.** With the duration scale at 0 an animation ends at once, so a screen that waits for it must still show its content. Check: Remove animations on, walk the join flow. ([ValueAnimator](https://developer.android.com/reference/android/animation/ValueAnimator))
3. **With reduce motion on, photos arriving in the grid fade in within 150 ms or appear at once.** Check: reduce motion on, upload from a second phone while the grid is open. ([HIG Accessibility](https://developer.apple.com/design/human-interface-guidelines/accessibility))
4. **Motion is never the only sign that something happened.** A count, a label or a tile marks the change too. ([Motion](https://developer.apple.com/design/human-interface-guidelines/motion))
5. **With Reduce Transparency or Increase Contrast on, every glass or blur surface is an opaque surface from the tokens (D-202).** Check: turn each setting on and open a sheet, a menu and the tab bar. ([Materials](https://developer.apple.com/design/human-interface-guidelines/materials))
6. **Glass and blur appear only on floating chrome. Text-heavy surfaces, such as dialogs, menus and sheets with forms, never use clear glass.** ([Materials](https://developer.apple.com/design/human-interface-guidelines/materials))
7. **Controls floating over a photo stay readable on a white and on a black photo.** Over bright photos they sit on a dimming layer of at least 35% black, or on regular glass. Check: open the brightest photo in the viewer. ([Materials](https://developer.apple.com/design/human-interface-guidelines/materials))
8. **Exits are never longer than entrances, and no transition the user starts lasts more than 600 ms.** ([M3 easing and duration](https://m3.material.io/styles/motion/easing-and-duration/applying-easing-duration))

## 15.6 What the OS keeps

1. **The OS draws the keyboard, the share sheet, the photo picker, permission prompts and date pickers (D-191).** The app never imitates one.
2. **Every overlay the app draws closes on VoiceOver's two-finger scrub, the escape gesture, and a pushed screen goes back on it.** Check: VoiceOver on, scrub left, right, left on each sheet, menu, dialog and the viewer. ([VoiceOver](https://developer.apple.com/design/human-interface-guidelines/voiceover))
3. **The app never defers the system's home gesture or claims its edges, the viewer and the camera included.** ([Going full screen](https://developer.apple.com/design/human-interface-guidelines/going-full-screen), [gesture navigation](https://developer.android.com/develop/ui/views/touch-and-input/gestures/gesturenav))
4. **Status bar icons are the system's; the app sets only their light or dark style, per screen, so they read over the content under them.** ([system bars](https://developer.android.com/design/ui/mobile/guides/foundations/system-bars), [Layout](https://developer.apple.com/design/human-interface-guidelines/layout))

---

## 16. Performance: keeping the UI thread unblocked

**The current model, accurately.** React Native's New Architecture (JSI, Fabric, TurboModules) is mandatory as of RN 0.85; there is no legacy bridge to opt out of. This removes the old async, JSON-serializing bridge and allows direct synchronous calls, which meaningfully reduces cross-thread jank without eliminating it. Your app still has a separate JS thread from the native UI thread, and heavy synchronous JS work can still stall it.

**Mapped to this app:**

- **The album grid must use FlashList v2, never FlatList.** An album can reach the 2,000-photo cap in spec §4.17, and FlatList's virtualization is not close at that scale. Paginate the underlying TanStack Query too; do not fetch metadata for a 2,000-photo album in one request. Note that v2 is a breaking release: JS-only, New Architecture only, all size estimates removed, `MasonryFlashList` replaced by a `masonry` prop, and `FlashList<T>` refs renamed to `FlashListRef<T>`.
- **Sections in FlashList, not SectionList.** Flatten your sub-event sections into one array, mark headers with a `type` field, use `getItemType` to keep recycling pools clean, and pass `stickyHeaderIndices` for the sticky effect.
- **The grid renders square-cropped thumbnails on purpose.** Uniform heights mean the list computes total content height without measuring, so scroll position never needs correcting. If you ever switch to masonry, the packing math is trivial but the measurement is not, and you will need the `width`/`height` columns from spec §4.11 to avoid a collapse-then-expand reflow on every image load.
- **Gestures and animations use Reanimated worklets**, not the JS-driven `Animated` API. Worklets run on the UI thread and keep animating even when the JS thread is briefly busy handling an incoming live update. This is a real difference for how a burst of arriving photos feels.
- **Keep Stage 1 image work in native modules** (`expo-image-manipulator`), never hand-rolled JS. HEIC conversion, EXIF handling, the 300px thumbnail, and the 4096px guard resize all run off the JS thread there.
- **SHA-256 over the uploaded bytes costs a few milliseconds** with `expo-crypto`'s native `digest()` (D-53). Never hash the thumbnail to save time; that hash is not reproducible across platforms.
- **Cache images under the key the serving endpoint returns** (§4, D-86), or a retroactive blur leaves the pre-blur image in every client's disk cache. This is a correctness requirement wearing a performance costume.
- **`InteractionManager.runAfterInteractions`** for anything non-critical that would otherwise run during a screen transition.
- **Hermes v1** is Expo's default engine as of SDK 56 and precompiles to bytecode ahead of time. Faster startup, lower memory, nothing to configure.

**The same concern exists on the backend and is easy to violate accidentally.** Node's event loop is single-threaded for JS execution: any synchronous CPU-heavy work in an Express handler blocks *every other request that process is serving*, not just the one that triggered it. This is exactly why image and face processing lives in the Python worker behind `pgmq` and never inline in a route.

The way this gets violated on a real team: someone adds "just a quick" resize or format check directly in a route handler because the worker is not wired up for that case yet, it works fine in testing with one user, and it becomes a real problem the moment three people upload at once during a demo. Keep that boundary intact under deadline pressure. It is cheap to maintain and expensive to retrofit.

**The one place this rule is most concretely testable now:** pre-flight runs its lookups on every single upload (§7). Every one is an indexed lookup, every one must stay that way, and none should ever quietly become something heavier as the codebase grows.

**No endpoint touches media bytes.** The worker pre-generates every variant, so the serving endpoint checks authorization and signs a URL (D-57). A proposal to composite anything in a route handler is this rule being broken under a new name.

---

## 16.5 Implementing the navigation architecture (spec §2.5)

The two-tier navigation model is the most architecturally significant UI piece in the app.

**Global shell versus Event shell.** Two sibling layouts in Expo Router. `src/app/(app)/(tabs)/_layout.tsx` defines the Global shell tabs, Events and Profile. There is no Scan tab; S-16's scanner is a full-screen route in the `(app)` Stack, opened from My Media (D-131). `src/app/(app)/_layout.tsx` is a Stack holding `(tabs)` and `event/[id]`, so opening an event covers the Global tab bar with `event/[id]/_layout.tsx` and its own tab set, rather than nesting a second bar inside the first. Both are Expo Router's native tabs (D-112, D-118). The Event shell's tabs differ by role (Guest: Home, My Media, Schedule; Admin adds Manage; Photographer gets My Media and Schedule only), and one function in `features/event-shell/` maps a role to its tabs and its landing tab. The role is server state, so it comes from `GET /events/{eventId}` through one TanStack Query, `useEvent(id)`, that every tab reads (§4, D-118). Not three separate layout files, and not a copy of the role in Zustand.

**Native tabs cannot add or remove a tab once mounted, and cannot measure their own bar.** The Event layout keys its tab bar on the role, so a role change (D-102) remounts it with the new set. A route the role lacks, such as `home` reached by a Photographer through a link, redirects to the role's landing tab. iOS draws the bar over a tab's content, so a button floating there, as My Media's camera button does, clears it with `BottomTabInset` from `lib/platform.ts`. Android lays the content out above its bar, so a FAB there sits 16dp above the content's bottom edge, as on Schedule.

**The event query and the Events list survive a restart.** TanStack Query's persister, `@tanstack/query-async-storage-persister`, keeps the queries marked to persist in MMKV, and a logout or an ended session clears them, so a guest who reopens the app with no signal can still open the event from the Events list and reach My Media and the camera (spec §4.14, D-118, D-119).

**Persistent Event header.** Each Event shell tab holds a Stack, and its first screen's header carries the platform's back button to Events, the event's name and the user's avatar, which S-29 adds and which opens that event's Event Preferences (spec §2.5.11, D-132). No cover (D-119). On iOS it is the native stack header with `headerLargeTitleEnabled`, so the name opens as a large title and collapses into the bar. On Android it is a Material 3 top app bar the app draws, collapsing from large to 64dp on a Reanimated scroll handler (D-125). Collapsed, it stays above the tabs the whole time. Sheets the Event shell opens, such as Sub-event Detail and Delay, are routes in the `(app)` Stack, so on Android the scrim covers the header and the tab bar.

**Camera FAB.** Not a tab. A positioned `Pressable` inside the My Media screen that launches a full-screen modal route. Its visibility is a derived boolean from the schedule data: is any sub-event currently In Progress, per spec §4.3's rule. A sub-event is In Progress from its start to its end (D-88), so between sub-events the FAB is hidden; overlapping ones tag a capture to the most recently started.

**Merged Home and Album with two-tier filtering.** Home is one screen, not a folder per sub-event. The sub-event chip row is local UI state in Zustand. The People/Uploader filter opens a bottom sheet; keep its active state in Zustand too and render it as a dismissible pill above the grid. The grid query takes `{ subEventId?, personId?, uploaderId? }` and is just an AND of whatever is active.

---

## 17. Quick reference: full library list

```text
Mobile (apps/mobile)
  expo, expo-router, expo-camera, expo-image, expo-image-picker,
  expo-image-manipulator, expo-location, expo-sqlite, expo-file-system,
  expo-notifications, expo-haptics, expo-crypto, expo-dev-client
  zustand, @tanstack/react-query
  nativewind (v4), tailwindcss (v3)
  react-native-mmkv
  react-hook-form, zod
  @shopify/flash-list          # v2
  react-native-reanimated, react-native-gesture-handler

API (apps/api)
  bun                          # the runtime, pinned in the root package.json (D-221)
  express, typescript
  postgres                     # postgres.js, every query (D-164)
  @supabase/supabase-js        # getClaims only
  @aws-sdk/client-s3           # presigned R2 upload URLs
  zod
  pino, helmet
  esbuild                      # the dist/index.js bundle (§13)
  tsx                          # runs bench/api-micro.mts

Worker (worker/)
  fastapi, uvicorn
  insightface, onnxruntime     # Phase 0 spike, rerun on the x86-64 server
  opencv-python-headless
  numpy                        # pinned with OpenCV, which installs it (D-123)
  boto3
  psycopg[binary]              # version 3, used synchronously (D-123)
  pydantic
  sentry-sdk                   # archived messages only (D-123)

Tooling (root)
  pnpm, eslint, prettier, husky, lint-staged
  jest, @swc/jest, jest-expo, pytest, ruff
  maestro
  eas-cli, supabase (CLI)
```

No `imagehash`, no `Pillow`-based perceptual hashing. Deduplication is `expo-crypto`'s `digest()` over the upload bytes on the client, because Node's `crypto.createHash` does not exist in React Native, and an indexed lookup on the server.

---

## 18. Using AI coding tools without wrecking the project

Three people are building with agents something that would take a small experienced team several months. That works, and it fails in specific, predictable ways, some of them worse here than in a normal codebase.

**Ask for correct code, not for code that is easy to skim.**

Never instruct an agent to simplify for its own sake, and do not accept a rewrite that trades correctness or efficiency for a smaller diff. A model asked for "the simple version" will drop error handling, edge cases and the awkward branch that existed for a reason, and the result looks cleaner while being wrong. Ask for the correct implementation, then ask for an explanation of it if you want one (D-68).

Reading the codebase is a separate activity on its own schedule. Phase 17 reserves the weeks before the demo, and that is where it happens (D-188).

### 18.1 The two rules

**Rule 1: the dangerous surfaces get read before they merge.**

The list: any RLS policy, the image-serving endpoint's authorization check, the upload queue's state machine, auth or invite-token handling, and the live socket's subscribe check. Nothing outside that list requires it (D-68, D-223).

Agents write plausible SQL. Plausible RLS is the worst possible failure mode, because a policy that is subtly too permissive looks identical to a correct one and does not throw an error. It just quietly returns rows it should not. The same is true of an authorization check that derives identity from the wrong place.

The places where this matters most: the **image-serving endpoint's authorization check** (which file does this requester get for this photo), `media` (Photographers see only their own uploads), and `face_reference` (the owner's photos only; embeddings never leave the database and the worker). Write an integration test for each that asserts the *negative* case. Serving the wrong file means a Do Not Publish user's face reaches someone it was specifically hidden from, which is the exact thing your app promises not to do.

Note that the serving check is application logic rather than SQL now that `dnp_crop` is gone (D-57). That makes it easier to test and no less dangerous to get wrong. An agent will happily write `if (isSubject) return subjectKey; return publicKey;` with `isSubject` derived from a client-supplied parameter, and it will look completely reasonable. The negative test is what catches that; nothing about how the code reads will.

**Rule 2: one architecture document with a named owner is the source of truth, not the agent's memory of the last session.**

`docs/ARCHITECTURE.md` holds the data access rules, every table, the R2 key families (D-70), the upload pipeline, the worker jobs, the calibrated similarity thresholds with the date they were measured, and the deployment layout. Ukasha owns it and decides every change; agents write the text (D-75). Load the sections a task needs with `node scripts/doc.mjs arch §3`, not the whole file (D-80).

Without this, each agent session re-derives your design from whatever files it happened to read, and the derivations drift. Three weeks in you have two slightly different mental models of the same system living in two people's chat histories, and nobody notices until the field names stop matching.

### 18.2 Managing context, practically

Context is the scarcest resource in an agent session and most people waste it on the wrong things.

**Give it the interface, not the implementation.** When asking for a screen that calls three endpoints, point it at the zod schemas in `packages/shared-types` by path and exported name, not at the Express handlers, and never paste them (schemas pass by path, §18.8). The schemas are the contract; the handlers are noise. This is a large part of why `shared-types` exists.

**Start a fresh session per task, not per day.** A session that has been running for four hours contains three abandoned approaches, two files you no longer care about, and a bug you already fixed. All of it is competing for attention with your actual question. Finish a task, commit, start clean.

**Front-load the constraints.** "Expo SDK 58, RN 0.88, FlashList v2 with no size estimates, NativeWind, TanStack Query for server state, Zustand for UI state, no localStorage" at the top of a session prevents an entire category of wrong output. Models were trained on a lot of FlashList v1 and legacy-architecture React Native, and they will reach for `estimatedItemSize` and `MasonryFlashList` unless told not to.

**Ask for a plan before code on anything non-trivial.** "Before writing anything, describe how you would structure this and what you would touch." You catch a wrong approach in twenty seconds of reading instead of after reviewing 300 lines. This is also how you learn the reasoning, which is what you will need in the viva.

**Give it the real error, not your summary of it.** Save the full output to a file, the stack trace, the failing test output and the `journalctl` lines included, and give the session the failing lines and the file's path. Summarizing an error strips the detail that identifies it, and pasting a whole log fills the session with lines that passed. Agents read raw output well and guess badly at what you paraphrased away.

**When it goes in circles, stop.** Two failed attempts at the same bug means the model is missing context you have not given it. Do not try a third prompt. Name the cause first: missing information, a wrong assumption, the environment, or a flaky test. Then give it what it cannot see (a config file, the actual database schema, the real error), or debug it yourself.

### 18.3 What to delegate, and what not to

**Good delegation.** Boilerplate CRUD screens and endpoints. Zod schemas from a described shape. Test scaffolding. Converting a design description into NativeWind components. Explaining an unfamiliar API. Reviewing your code for bugs, which is one of the highest-value uses and the most underused. Writing the systemd units and nginx config in §13. Migration SQL, which you then read.

**Delegate carefully, and pair it with the negative test from §11.3.** Anything with RLS. The blur pipeline's box expansion and elliptical mask math, where an off-by-a-few-pixels error means a face is partly visible. The upload queue's state machine, where a wrong transition means photos silently vanish. Anything touching money or identity, which here means auth and invite tokens.

**Do not delegate.** The similarity thresholds; measure those (§11.4). The architecture decisions, which are the ones you defend. The demo script. This document.

### 18.4 The version-drift problem, specifically

The stack moves faster than model training data. Root `AGENTS.md` names the libraries to look up first, under "Stack", and `apps/mobile/AGENTS.md` lists the mobile traps. The habit that fixes them: when an agent gives you an API you have not personally used, check the real docs before building on it. A hallucinated prop that silently does nothing is much harder to debug than one that throws.

### 18.5 Commit hygiene for agent-generated code

Commit in small pieces even when the agent produced 400 lines at once. The reason is `git bisect` and revert granularity, not review: a 400-line commit that broke the album gives you nothing to bisect against.

Write commit messages yourself. An agent-written message describes the diff; you want the message to describe the intent, and only you have that. Attribution rules are in §12.

If a PR is large because an agent generated a lot at once, split it along feature boundaries before requesting review.

### 18.6 One thing that is easy to miss

One use of these tools is badly underrated here: **adversarial review of code that already works**. Paste your RLS policy and ask what could leak. Paste your queue state machine and ask what happens on a force-kill between two specific states. Ask what breaks if two clients bump `variant_version` concurrently.

That finds the class of bug this project is most exposed to, which is the kind that throws no error and passes every test written from the wrong angle. Generating one more feature does not.

### 18.7 Writing the docs so an agent can use them

Agents read `docs/` through `scripts/doc.mjs`, which addresses every heading by id and resolves every citation. These conventions keep that working and keep agents from citing something that is not there. `pnpm docs:check` enforces the ones marked gated.

- **One paragraph per line.** No hard wraps in prose, so `grep` and `doc grep` find a whole sentence. Tables and code blocks keep their own line structure.
- **Write every heading as `#` at the start of its line.** A heading indented by spaces, a line underlined with `===` or `---`, and a heading inside an HTML comment all render as headings or hide one, and the parser sees none of them (gated).
- **A numbered heading's depth is its number's depth plus one**: `## 5`, `### 5.2`, `#### 5.2.1`. A section a slice might cite gets a number. The one exception is Handbook `## 16.5`, a sibling of §16 rather than its child. `docs/ARCHITECTURE.md`'s per-table headings are unnumbered by design and cited as `arch:<table>`.
- **Every cross-document citation carries its prefix**: `spec §4.11`, `hb §7`, `arch §3`, or `arch:3`, which reads the same. A bare `§7` inherits a prefix written within the previous 60 characters of the same paragraph, and otherwise resolves to its own document, then the spec, which can land in the wrong document without an error.
- **A rule's text has one home**: the spec for what the app does, `docs/ARCHITECTURE.md` for the schema, keys, jobs and thresholds, and this handbook for how the team builds and runs it. A decision's entry says what was chosen in one or two sentences, why, what was rejected, and in its **Rule** line which section holds the rule (D-206). Change the section and add the entry in the same commit. Entries before D-206 keep the text they have. Root `AGENTS.md` loads in every session, so a rule goes there only when every session needs it, and otherwise it gets a pointer.
- **Three commands write**, each with its text on stdin. `doc.mjs decide "<title>"` adds a decision: it takes the next number, refuses an entry with no **Decision**, **Why**, **Rejected**, **Rule** or **Reopen if** line or a Decision over 600 characters, retires what the Decision line supersedes or voids, adds the amendment line to each older entry from an `**In D-nn.** <what changed>` line, and prints every place that cites those entries, so you can read whether each still holds. It writes nothing when the docs would not pass the gate. `doc.mjs amend D-57 D-206 "<what changed>"` adds one amendment line. `doc.mjs set hb §13.4` replaces a section's own text and leaves its subsections, and `--old "<text>"` replaces one piece of a section or a slice's row.
- **Decisions are `### D-nn: Title`.** Older entries use an em dash where the colon goes; both parse, and neither gets rewritten. Never renumber one. Retire one only by adding `~~(SUPERSEDED by D-nn)~~` or `~~(VOID, see D-nn)~~` to its heading; those are the two forms `doc` masks, so any other wording leaves the entry expandable into a brief. A retired entry keeps its heading and its Decision line, and the rest moves to git history behind a `**Removed.**` line naming the commit that still holds it, as the log's "How to use this file" says (D-149). Change an entry only by an "Amended (see D-nn)" line, and when a new entry's Decision line says it amends `D-x`, give `D-x` that line in the same commit (gated: a `D-nn` heading the parser cannot read fails, and so does an amendment the older entry does not record). `doc` prints an entry's amendment lines first, under a label, because they override the text above them.
- **Slice rows are machine-read.** A Phase 0 row has three cells and every other row five. Never put a `|` inside a cell. The "Depends on" cell holds slice ids and nothing else, because the brief prints exactly those rows. Each id names a row above it, so every table reads in build order. A warning note is its own paragraph, opening with the slice id in bold. A paragraph under a phase that opens with a slice id not in bold prints in every brief of the phase, so reword its opening (gated: a note naming no slice fails, and so do an unbolded opening id, a slice that depends on itself, and a dependency with no row or one listed below its slice). A row inside a code fence is an example, not a slice.
- **Every bullet and table row in `docs/ARCHITECTURE.md` names the slice or decision it comes from.** A brief trims a long section there to the ones that name the slice or a decision it cites, and lists the rest by their opening words (D-204), so a bullet that names neither never reaches a brief in full.
- **Cite a section id, never a line number.** `EngineeringHandbook.md:542` went stale in one PR. Ids survive edits and the gate checks them (gated: a dangling citation fails).
- **Renaming a heading changes its id.** Before renaming one, `doc why` it, or grep for `arch:<slug>` if it is a table heading, and update what cites it.
- **Say the date on anything that will stop being true**, such as a server that goes away on 2026-10-15, so the next reader can tell a stale line from a current one.
- **Write plainly.** These apply to `docs/`, the `AGENTS.md` files, `.claude/`, `.agents/`, `.codex/`, commit messages, PR descriptions and the slice issue's body and comments, whoever's agent writes them (D-107). Fix an older line when you touch it; do not rewrite a file just to comply.
  - No em dashes. End the sentence or use a comma. Older decision headings keep theirs.
  - None of these words: delve, crucial, pivotal, showcase, tapestry, testament, underscore, landscape used abstractly, leverage, utilize, robust, seamless.
  - No "not just X, but Y". State the point.
  - A colon may introduce a list, an example or an explanation, never a setup phrase such as "Here's the thing:" (D-149).
  - Active voice, with the actor named.
  - No adverb propping up a weak verb. Use the number or a stronger verb.
  - Say what a thing does. A sentence that could sit unchanged in another project's docs says nothing, so cut it.
  - Sentence-case headings, straight quotes, no decorative emoji.
  - Write for a reader who reads English literally, often as a second language. Every concrete detail must be true and must matter: "a browser with 40 tabs open" becomes "40 tabs", and a time or a place stays only if it is true and changes something. Write the literal meaning instead of an idiom. No memes or in-jokes.
- **Explain the system to the person reading.** In the slice issue's Explanation section, answer five questions in plain words; a chat reply links to that section instead of repeating it (D-200). What enters the system, and what can a person see when it works? Which component decides each step, where is progress stored, and what passes work on? What happens on a refusal, an interruption, a retry and two people acting at once? Which safety rules apply, and which checks show they hold? What needs a person's decision, and what does the recommended option cost? At the read-back these describe the plan; the done stage answers them again with the evidence. Name a file, function, column or variable only when the reader needs it to act or to check a claim, and give its path when you do.

### 18.8 Running a slice

The procedure is `.claude/skills/slice/SKILL.md`, a router with one file per stage in `.claude/skills/slice/stages/`. Codex reads its own copy of the router in `.agents/skills/slice/` and the same stage files. A tool without skills follows the handoff template in `docs/WorkSlices.md`.

**`scripts/slice.mjs` does the routine, and the agent does the judgement** (D-205). `start` finds the issue, checks out the branch and prints the card. `section` replaces one section of the issue and stops if someone else changed it. `post` pushes, opens or updates the PR and posts the ledger. `cleanup` checks the readiness record, merges, and deletes only what reached `main`. When one stops, it names what it waits on. Doing its step by hand skips the check that stopped it.

**One session does a stage's work.** The slice has no subagents of its own (D-205). `scripts/verify.mjs` already keeps full logs out of the conversation, and the checks it cannot make are a list in `stages/checks.md`.

**Keep the handoff small.** The explanation, the approved card and the readiness record live in the issue body. Every stage after the read-back loads the card alone, under about 900 tokens; schemas pass by path and exported name, and invariants by number. Each stage posts its decision ledger to the issue, with exact quotes for approvals and changed decisions, and copies it nowhere else (D-120, D-149). PRs hold review evidence and link to the issue.

**Keep the stage boundaries.** Start fresh at each stage and between packages. After compaction, reread the router and the current stage before the next step. After two failed fixes of the same problem, name the cause and ask (hb §18.2). `.slices/<id>/` holds scratch, check logs and drafts, and cleanup posts the needed evidence before deleting it. A person supplies physical-phone evidence for camera, GPS and queue work.

#### Cheat-sheet, for every slice

1. **Pick** a slice whose "Depends on" issues are all closed. If it has no issue, create one from the Work slice template, titled `S-12: <name>`.
2. **`/slice S-12`** in a fresh session (`$slice S-12` in Codex). Read the read-back, starting with what the docs get wrong and the decisions list. **You decide:** answer every decision, then say go, and say whether anyone else will run one of its stages. The agent writes the explanation and the card into the issue, with the Shape that answer sets: one PR, or a stack (D-195). It posts the read-back's ledger entry, and commits the doc fixes if the docs needed some. `/clear`.
3. **`/slice S-12 schema`**, when the card gives the slice a schema stage. The agent pushes the schema commit, opens or updates the PR, and lists the schemas. Say if one looks wrong. `/clear`.
4. **`/slice S-12 build api`**, `/clear`, then **`/slice S-12 build mobile`**, in the card's order. Work outside the three packages, such as CI, scripts or the docs a slice owns, is **`/slice S-12 build repo`** (D-197). Answer every question yourself; never tell the agent to guess. Attach screen designs when the mobile build asks, or let it improvise. **You decide:** run the phone check if the card says one is needed, and start the VM when the agent asks; it pushes migrations and deploys to a running server on its own. Each package adds its commit to the slice's PR, or opens its own PR on a stack. `/clear`.
5. **`/slice S-12 done`.** The agent makes its last edits, runs the final verification, answers the explanation again with evidence and writes the readiness record into the issue. GitHub has already requested the code owners' review. **You decide:** whether to ask another developer too, and whether to record an exception for an item that is not met. For a code owner's own slice there is no review to wait for. The agent runs `/code-review` on each PR that touches a human-read surface and notes it there with the reviewed head and base (D-200). `/clear`.
6. **`/slice S-12 cleanup`** once the reviews are in. It reads the readiness record and refuses to merge while an item is missing, not met or stale. It merges the PR, or the stack from the top down, asking you to get a stack's bottom PR approved again once the stack has folded into it, then closes the issue, posts the evidence summary, removes the slice's worktrees and branches, updates `main`, and offers to put the dev server back on `main`.

Never carry a stage's session into the next, never paste a log into a session, and never let an agent answer its own question.
