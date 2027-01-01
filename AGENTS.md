# AGENTS.md

MomentLens: event photography and media management for South Asian weddings. React Native client, Express API, Python AI worker, Supabase, Cloudflare R2. Final-year project, three students, demo June 2027. Ukasha owns the docs, `docs/ARCHITECTURE.md` and the worker, and works on an M1 Mac. The two teammates, B and C in `docs/WorkSlices.md`, work on native Windows, with WSL2 optional (hb §9, D-162).

**This is the only instruction file, for every agent tool.** Before working in `apps/mobile/`, `apps/api/` or `worker/`, read the `AGENTS.md` there yourself: Claude Code loads it only when Read opens a file in that folder, and Codex only when it started there. **Never create a `CLAUDE.md` or `CLAUDE.local.md` in this repo or in any folder above it.** Claude Code would read that in place of this file, and every rule here would be off without a warning (D-116).

---

## Where the answers are

| Question | Read |
|---|---|
| What should this feature do? | `docs/Idea.md`, the spec |
| How do I build it here? | `docs/EngineeringHandbook.md`, "hb" |
| Why is it this way, and what was rejected? | `docs/DecisionLog.md`, entry `D-nn` |
| Current schema, data access, R2 keys, jobs, thresholds, deploy layout | `docs/ARCHITECTURE.md`, "arch", the living source of truth, owned by Ukasha (D-75) |
| Which unit of work, who owns it, what it waits on | `docs/WorkSlices.md` |
| How fast is it, and what has been measured? | `docs/Benchmarks.md`. Read the file itself: `doc.mjs` does not serve it |

Follow the pointer before you write code in that area.

| Working on | Read first |
|---|---|
| Upload pipeline | spec §4.8, hb §7, arch §4 |
| Blur, face detection, Do Not Publish | spec §4.11, hb §6, arch §5 |
| Serving or downloading an image or thumbnail | spec §4.13, hb §5.2, D-69, D-86, arch §1 and §3 |
| Album, grid, filters | spec §4.9, hb §16 |
| RLS or any permission check | arch §1, D-73, hb §5.1 |
| Navigation or screens | spec §2.5, hb §16.5, D-112, D-118 |
| Any error path: failed upload, lost connectivity, revoked access, a missed face match | spec §5 |
| Deployment | hb §13, arch §7 |
| A migration, the dev server, its logs | hb §13.4 |
| A PR or a stack: shape, review, merging | hb §12 |
| Anything in `docs/`, or any text for this repo | hb §18.7 |
| A slice | `.claude/skills/slice/SKILL.md`, hb §18.8 |

**Read sections by id, never whole docs and never by hand.** The spec alone is 46,000 tokens. The command also carries what hand reading drops: a phase's instructions, warnings, and which entries are superseded.

| Want | `node scripts/doc.mjs ...` |
|---|---|
| Sections, decisions, a table | `spec §4.11.4 D-57 arch §3 arch:venue` |
| Everything a slice needs | `slice S-21` |
| Some bullets and rows of a long section | `arch §5 --only reprocess` |
| Which rules, sections and decisions govern a file | `for apps/api/src/app.ts` |
| What breaks if a decision is reopened | `why D-57` |
| Which sections mention a term | `grep variant_version` |
| What is in a doc | `toc spec` (or `hb`, `dlog`, `arch`, `slices`) |
| To add a decision, or change a section by its id | `decide`, `amend`, `set` (hb §18.7) |

A long answer prints in parts, each ending with the command for the next. Run it, and never pipe the output through `head` or `sed`. A slice brief opens with its phase's instructions, which override the spec sections below them. If the script fails, `.claude/skills/slice/stages/readback.md` gives the grep fallback. Cite sections by id (`spec §4.11`) and never paste a doc into this file.

---

## Invariants

These fail **silently**. Wrong code here looks correct, throws nothing, and passes tests written from the wrong angle. Do not violate them, and say so if asked to.

1. **`processed_at` is written last**, after every variant is safely stored, on the server's disk or in R2. It is what makes a media row album-visible, and the album query filters on it. Write it early and an unblurred photo is published. (D-55, D-209)
2. **Every object key the worker writes carries `variant_version` and a 12-hex attempt token**, with `variant_version` bumped on every regeneration including the first. That includes every worker thumbnail. A media file's cache key must include it. The app caches under the key the serving endpoint returns, the signed object key plus `variant_version`. A stable key means clients keep serving the pre-blur image from disk cache after a retroactive blur, and without an attempt token a stale worker can overwrite a live versioned file. A cover or an avatar has no version, and its key carries its upload's id instead (arch §3). (D-60, D-86, D-118, D-212)
3. **The server decides which image file a requester gets.** Never derive "is this the subject" from client input. Never hand out a bucket URL. Media files have one endpoint: authorization check, then a presigned URL. A cover or an avatar is presigned by the endpoint that returns its event or profile, after that endpoint's check (arch §3). (D-57, D-110)
4. **The Do Not Publish filter is a read-time predicate parameterized by the viewer**, never a write-time exclusion. The wrong version passes every test written from another viewer's perspective and returns nothing for the subject, who is the one person who needs it. (D-29, D-46)
5. **Media bytes never pass through Express.** No compositing, resizing, or format inspection in a route handler, under any deadline. That includes the thumbnail. (Handbook §7)
6. **Every file the worker writes for a photo applies that photo's stored blur regions**, on every regeneration: `face_process`, `reprocess` and `blur_region` alike. A regeneration from the bare upload silently brings back a face somebody hid. (D-83)
7. **The dedup hash is SHA-256 over the exact bytes being uploaded**, after EXIF strip and HEIC conversion. Not the thumbnail; WebP encoders differ across platforms so that hash is not reproducible. (D-53)
8. **Do Not Publish activation is blocked without at least one accepted reference**, a reference photo for that event in which the worker found exactly one face, and the last one there cannot be deleted while Do Not Publish is on there. Both are per event: the flag on the membership, the references on `face_reference.event_id` (D-129, D-141). No reference embedding means the flag protects nobody while the UI reads "Active." (D-56, D-87, D-91)
9. **No client-side resize**, except a guard for anything over 4096px on the longest edge. One pipeline for all roles, no role branch. (D-58)
10. **Reprocessing compares stored embeddings and never re-runs detection.** Every face already has one. (D-66)
11. **N Do Not Publish subjects means N+1 files and N+1 thumbnails, never 2^N.** No viewer needs two subjects unblurred at once. (D-57)
12. **Each family of R2 keys has exactly one builder.** The API builds upload keys (the original and the client thumbnail) in one function and writes them onto the media row at pre-flight. The worker builds every derived key and writes those. Neither builds the other's, and whatever serves a file reads the column. (D-70)
13. **The client thumbnail is unblurred and never published.** The worker cuts and writes a versioned+attempted thumbnail from the verified photo for every photo (face-free photos included), and `reprocess` and `blur_region` regenerate thumbnails along with full files. Nothing is overwritten in place. (D-69, D-212)
14. **RLS denies everything: no table in `public` has a policy, and the app may call no function there.** The API logs in to Postgres as `momentlens_api`, which runs as `service_role`, and enforces every rule in its service layer, with a negative test per endpoint. Never add a policy to make a client query work; add an endpoint. The app has no other path to a table: the stack runs no PostgREST, and live updates come from the API's own WebSocket, which checks the membership itself (D-223). The two `SELECT` policies on `media` and `event` were Realtime's, and S-67 dropped them with it (D-225). (D-73, D-164, D-225)

---

## Surfaces that get a human read before merging

These five fail silently when they are wrong, so a person reads them and each has a negative test. Who reads them, and when `/code-review` is needed, is hb §12 (D-68, D-117, D-200).

- Any RLS policy
- The image-serving endpoint's authorization check
- The upload queue's state machine
- Auth and invite-token handling
- The live socket's subscribe check, `apps/api/src/live/` (D-192, D-223)

---

## Stack

**Never add a dependency without naming it in the plan and getting a yes**, native or not, in any package. Never upgrade to fix a problem: an upgrade is its own slice (D-188). Every pin, and its docs for that version, is in `docs/StackDocs.md`.

- **Mobile**: Expo SDK 58, RN 0.88, TypeScript, Expo Router, Zustand, TanStack Query, NativeWind v4, FlashList v2, Reanimated v4, `expo-sqlite`
- **API**: Bun 1.5 (D-221), Express 5, TypeScript, zod, `postgres` (postgres.js) for every query, `@supabase/supabase-js` for `getClaims` only, `@aws-sdk/client-s3`
- **Worker**: Python 3.14, a pgmq consumer with a standard-library `/health` and no web framework (D-213), InsightFace via ONNX Runtime, OpenCV
- **Tooling**: pnpm 12 workspaces, which download Node 26 and Bun (no `.nvmrc`), TypeScript 7 for `typecheck` and 6 for ESLint 9, Prettier, Jest (`jest-expo` in mobile only), Bun's runner for the API's tests as well (D-222), pytest, Ruff, Maestro, Supabase CLI 3 (D-199)

**Training data is older than this stack.** Before using an API from an Expo package, FlashList, NativeWind or Reanimated, read its page for the pinned version: `node scripts/stackdocs.mjs <name>` saves it into `.stackdocs/`. If you cannot reach the docs, say so; never write that API from memory.

**Never invent a similarity threshold.** arch §6 has the only ones, and they are provisional and unmeasured (D-182): never quote them as calibrated.

---

## Layout and commands

```
apps/mobile/  apps/api/  worker/   the three packages; worker/ sits outside pnpm's globs
packages/shared-types/             zod schemas, the app↔API contract, and the sub-event status function
supabase/migrations/   e2e/   loadtest/   bench/   infra/   audits/
.claude/skills/slice/              /slice; .agents/skills/slice is Codex's copy of its SKILL.md
.env.example                       every variable, no values
```

```bash
pnpm install                          # also installs the git hook that runs the docs gate
pnpm check:machine                    # toolchain pins, git hook, .env keys, worker venv, Claude Code version
pnpm --filter mobile android          # build and install the development build; `ios` on the Mac
pnpm --filter mobile start            # Metro, which serves the JS to that build
pnpm --filter api dev
node scripts/verify.mjs --file <path>  # one file's lint, types and tests, while you write it
node scripts/verify.mjs api mobile    # what CI runs, for those packages; also docs format packages worker rls worker-sql all
node scripts/mutate.mjs --inv 6       # plants bugs in a copy and shows which ones the tests miss
node scripts/slice.mjs                # a slice's branch, issue, PR, ledger and merge steps
node scripts/server.mjs status        # the dev server: up, down, deploy, logs, worker, migrate, sql, tunnel
node scripts/phone.mjs see            # a phone's screen as text; open, tap, type, scroll, shot, log
node scripts/localdb.mjs up           # the throwaway Postgres for rls and worker-sql; needs Docker
cd worker && uv venv --python 3.14 && uv pip install --no-deps -r requirements-dev.txt   # once, and after either requirements file changes
```

Use the script for a step it has, before writing the `git`, `gh`, `ssh`, `az` or `adb` commands yourself. On Windows these run in PowerShell 7, and the venv's programs are in `worker\.venv\Scripts\` (hb §9).

## What needs a yes

- **Starting the dev server's VM, every time.** It spends credits every hour. If the server does not answer, ask; never retry or start it yourself. Finish every native build first. Deallocate it in the reply that reports the last result that needed it, and when the next need is over 10 minutes away.
- **Any force push, every time**, even inside a task already approved. A hook asks for both in Claude Code, and Codex has none (D-197).
- Nothing else on a running server needs one: a deploy, logs, `server.mjs migrate --push`. Neither does merging a stack that passed its checks.

A migration that has reached the dev project is never edited again; a fix is a new migration (D-116). A command you expect to take over 10 minutes on the developer's machine is theirs to run: write `HANDOFF.md`, give each command in its own block, and end the session (hb §13.4, D-200).

---

## Working with the developer

The developer may be new to this codebase, to React Native and to git, and may write short or vague requests. Keep the build correct anyway, and leave them understanding what changed.

- **Plan before code**, then wait for a yes, whenever a change touches more than one file, a schema or migration, a dependency, a numbered invariant or a human-read surface. That is almost everything; a typo fix is not. Inside `/slice`, an approved slice card is the plan for the stages that follow the read-back, so a build stage does not ask twice.
- **Restate a vague request before acting on it**: two sentences on what you think they want and which files you would touch, then wait. Never build the larger reading of a small request.
- **Recommend, don't survey.** Ask only what the developer has to decide, a few at a time, each with the option you recommend and its cost. Make routine calls yourself and list them at the end so one can be vetoed.
- **Lead with the answer**, in plain words, and explain a React Native, Expo, Supabase or git idea in a sentence when it comes up. To explain how something works, answer hb §18.7's five questions instead of listing files.
- **Correctness and efficiency come first.** Never drop error handling or an edge case to shorten a diff, and never offer a "simpler version" that is not also correct. Explain complex code in the response instead of flattening it (D-68).
- **Between two correct designs, the bolder one wins** (D-188). Say what it costs to build. The invariants above are never the price of either option.
- **Never answer your own question.** When the docs are silent, or two readings both look right, ask. If the developer says "you pick", pick, say what and why, and put it in the slice's ledger.
- **Push back**, with the id, when a request is a bad idea, contradicts a decision, or adds a feature no slice owns. If the developer still wants it, stop and tell them to take it to Ukasha.
- **Report only what you checked.** "Tests pass" means you ran them in this session and read the output. When something fails, quote the failure.
- **When work stops early**, say it in three lines: the issue, how it got there, the fix.

---

## How the team works

- **The docs are a draft; the invariants and the decision log are decisions.** When two sections disagree, or one cannot work, say so and propose the wording. Never bend the build to match a document, and never invent a reading that hides a contradiction. When a decision looks wrong, say which `D-nn` to reopen and why, and let the team rule.
- **The spec changes only through amendments a slice owns** (D-188). A feature with no slice goes to spec §6.2, not into the build.
- **`docs/ARCHITECTURE.md` belongs to Ukasha.** Change it only to record a decision Ukasha made or what merged code does, in the same PR. If code and that file disagree, stop and ask (D-75).
- **Project facts go in `docs/`, never only in an agent's memory**, which the other two developers' agents cannot see.
- **Slice work starts with `/slice S-XX`** (`$slice S-XX` in Codex; the template at the end of `docs/WorkSlices.md` in any other tool). Its first product is a read-back, and nothing is written until that is answered. The skill holds the stages, the decision ledger and the reply format. A dependency is done when its issue is closed.
- Small conventional commits (`feat:`, `fix:`, `chore:`) on short-lived branches. A slice's PR titles start with its id. Every PR description names which of the five human-read surfaces it touches, or says none. Never put anyone's name in a collaboration list, a co-author trailer (`Co-authored-by:`) in a commit, or a tool's attribution line in a PR.
