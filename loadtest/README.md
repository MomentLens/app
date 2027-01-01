# Load test

Two k6 tests of the dev server (`api.momentlens.me`), over HTTP and over the API's live connections (D-223).

| Test | Question it answers | Run it with |
|---|---|---|
| Ladder, `guests.js` | Does the server hold N guests inside its limits for 5 minutes? Pass or fail | `k6 run -e GUESTS=150 guests.js` |
| Stress, `stress.js` | With up to N phones, what breaks first, and at how many phones? | `node loadtest/run-stress.mjs --phones 25000` |

Everything down to "Stress mode" is about the ladder. Each step of a ladder is one run: guests join, everyone stays connected for 5 minutes, and the run passes only if every endpoint stays inside its limits for all 5 minutes.

Nothing here has a ceiling on load. `GUESTS` sets the number of guests, the seeder makes as many accounts and events as that needs, and a run larger than one machine can drive splits across several machines (see "Above one machine"). The ladder puts 150 Guests in an event, so more guests means more events, never fuller ones. A stress run takes another number ("One full event").

## The shared server comes first

The dev server runs about 2 hours a day on student credits, and its VM stays deallocated the rest of the time. Before a run against it:

- The VM must be running. An agent asks before starting it, every time, as root `AGENTS.md` requires; a run on a server that is already up needs no ask.
- Anyone using the server during a run sees it slow down.
- The server has to run S-88 or later, with S-66's migration pushed and `provision.sh` run since. Without the last two no live connection opens. An older API sends no longest wait, and the phones then take each message as a `catch_up`, as the app does.

The scripts change nothing on the server: no setting, no limit, no deploy. Raising a limit after a run is a separate decision (see "The ladder").

## What one simulated guest does

One k6 virtual user is one phone with one account and one event open. `lib/phone.js` follows the app (`apps/mobile`):

- **Opens the event**, as the event layout and the Home tab do: `GET /events/{eventId}`, `GET /events/{eventId}/sub-events`, `GET /events/{eventId}/media` (the first 50 photos), then `POST /events/{eventId}/media/images` for the thumbnails of the loaded photos, 50 ids a call.
- **Holds one live connection**, `GET /events/{eventId}/live`, a WebSocket on the API's own port with the access token in its header (D-223). The phone sends nothing on it and answers the API's pings.
- **Browses** every 10 to 30 s (`THINK_MIN`, `THINK_MAX`). It scrolls to the next page and signs its thumbnails. At the end of the album it switches a sub-event filter or pulls to refresh. 15% of these actions (`FOREGROUND_SHARE`) are a return to the app after the phone was locked: the event and sub-events load again, and the phone asks the change feed what it missed.
- **Asks the change feed on a live message**, `GET /events/{eventId}/changes?since=`, as `change-feed.ts` does (D-216): at once for a lone change, and in a burst once changes pause for 1 s and at least every 4 s. It adds a random part of the longest wait that the message names, up to 3 s in a full event, so the phones do not all ask together (D-227). It asks once more 30 s after the last change, spread the same way, and each time its live connection opens. It edits its loaded pages from the answer and signs thumbnails for the new photos. One published photo makes every phone in its event do this, so a test without it reports too little. No album page loads, unless the feed answers `reset`.
- **Reconnects** when its live connection ends, after 1, 2, 5, then 10 s, each up to half as long again, then asks the feed and loads the event. After the API says it is restarting, it waits a random time up to 10 s. When the API closes it because the account holds too many, it waits for the next return to the app. While it has no connection it asks the feed and the event on a timer, as `connection-watch.ts` does.
- **Refreshes** its access token after 50 minutes and its thumbnail URLs after 45, which matters only in runs longer than that.

**Uploads** run as a separate scenario at a fixed rate, `UPLOADS_PER_MIN` photos a minute in each event (default 10), during the hold only. A random guest of the event runs pre-flight, PUTs `fixtures/photo.jpg` and `fixtures/thumb.webp` straight to R2 with the presigned URLs, then calls completion. Each photo gets its own JPEG comment segment, so its SHA-256 differs and pre-flight never answers `duplicate` (root invariant 7). The server's worker processes the photo, sets `processed_at`, and the API tells every phone in the event. A live message carries no time, so only a stress run measures how long it took (see "How live updates are judged").

What the model leaves out:

- Admin and Photographer phones. There is one Admin per 150 Guests, and the Admin's status card call (`GET /events/{eventId}/album`) is not simulated.
- Full-size photo views. The app asks for thumbnails only so far.
- The uploaders list. Home loads it only while an uploader filter is on.
- An album kept in memory after a sub-event filter changes. The app shows it again with no request, and this model loads its first page.
- GPS and QR check-ins. The seeder checks every guest in as the Admin (D-157), so pre-flight accepts their uploads.
- The ladder's fixture photo has no faces, so the worker spends less time on it than on a real wedding photo. The ladder measures the API, Auth and the live connections. The stress mode uploads photos with faces, and `bench/worker.mjs` measures the worker alone.
- Every guest signs in at the start of each run. Real phones keep a session for weeks, so sign-ins here are more frequent than at a wedding. They are judged over the whole run, apart from the other endpoints.

## Setup

1. Install k6 2.3.0. It is a standalone program, not an npm package, and nothing in the repo depends on it.

   ```bash
   brew install k6
   k6 version
   ```

   On Windows, install it inside WSL2 from the release on GitHub (`k6-v2.3.0-linux-amd64.tar.gz`). The scripts were checked with 2.3.0. Another version may parse them differently.

2. Set the publishable key. It is public by design. Copy `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` from `apps/mobile/.env`:

   ```bash
   export SUPABASE_PUBLISHABLE_KEY=<the key>
   ```

3. Raise the open-file limit in the shell that runs k6. Each guest holds a WebSocket and at least one HTTP connection, and macOS shells may start at 256.

   ```bash
   ulimit -n 65536
   ```

## Seeding

`seed.mjs` makes the accounts and events through the same Auth and API endpoints the app uses, and writes them to `.seed/<host>.json`. Git ignores that folder. The file holds the shared password of every test account, so keep it off chat and out of commits.

```bash
node loadtest/seed.mjs --guests 300 --photos-per-event 200
```

It is safe to run again. It keeps everything the file already lists and adds only what is missing:

- Guest accounts `lt-guest-000001@momentlens.me` onwards, and one Admin account per event, `lt-admin-0001@momentlens.me` onwards. Email autoconfirm is on (arch §7), so no mail goes out.
- One event per 150 guests, each created by its Admin with 3 sub-events and an open album. Guest `i` joins event `floor(i / 150)` with the Guest invite, and the Admin checks each one in.
- With `--photos-per-event`, the Admin uploads photos until each event has that many, so guests have an album to scroll. The worker publishes them over the next minutes. 200 photos is 4 pages.

An event can hold 2,000 uploads (spec §4.17), and every run adds some. Before reusing an event, the seeder asks the API how many uploads it has. If fewer than `--upload-budget` (default 1,000) uploads are left after the prefill, it makes a new event for those guests. `--new-events` makes new events for every slot.

Everything it makes stays in the dev database and the `momentlens-dev` bucket; `DELETE /events/:id` soft-deletes an event for 14 days (D-185) and does not remove seeded accounts. B and C never see these events, since an event list shows only the events an account belongs to.

| Flag | Default | Meaning |
|---|---|---|
| `--guests` | required | Guest accounts to have, and guests to put in events |
| `--base-url` | `https://api.momentlens.me` | Server to seed |
| `--concurrency` | 16 | Calls in flight at once |
| `--photos-per-event` | 0 | Photos each event should hold before a run |
| `--upload-budget` | 1000 | Uploads each reused event must still have room for |
| `--new-events` | off | Make new events instead of reusing them |

## Running a step

Run from `loadtest/`, so the summary lands in `results/`. Start the server sampler in a second terminal just before k6, for longer than the run lasts:

```bash
ssh momentlens 'sudo bash -s -- 900' < server-stats.sh > results/150-guests-server.csv
```

```bash
k6 run -e GUESTS=150 -e RUN_ID=150-guests guests.js
```

At the end k6 prints a summary table and writes two files: `results/<RUN_ID>-summary.md`, laid out like `report-template.md`, and `results/<RUN_ID>-k6.json` with every number. k6 exits with a non-zero code when a threshold fails.

A run lasts the ramp (`GUESTS / RAMP_PER_SEC` seconds), then `SETTLE`, then `HOLD`, then up to 30 s while phones hang up. At the defaults, 150 guests take 150 + 30 + 300 seconds, about 8 minutes.

| Setting | Default | Meaning |
|---|---|---|
| `GUESTS` | required | Guests this machine drives |
| `ACCOUNT_OFFSET` | 0 | First account this machine uses. A multiple of 150 |
| `BASE_URL` | `https://api.momentlens.me` | Server under test |
| `SUPABASE_PUBLISHABLE_KEY` | required | From `apps/mobile/.env` |
| `SEED` | `.seed/<host>.json` | Seed file |
| `RAMP_PER_SEC` | 1 | Guests that arrive each second. nginx refuses more than 300 sign-ins a minute from one address, after a burst of 30 (D-227), so a faster ramp needs machines on different addresses |
| `SETTLE` | 30 | Seconds after the ramp before measuring starts |
| `HOLD` | 300 | Seconds measured |
| `UPLOADS_PER_MIN` | 10 | Photos a minute in each event |
| `UPLOADS` | 1 | 0 turns uploads off |
| `LIVE` | 1 | 0 turns the live connections off, for an HTTP-only run |
| `THINK_MIN`, `THINK_MAX` | 10, 30 | Seconds between a guest's actions |
| `FEED` | 1 | 0 makes the phones load every album page again on each change, as the app did before S-57 |
| `FOREGROUND_SHARE` | 0.15 | Share of actions that are a return to the app |
| `RUN_ID` | the start time | Names the result files |

## Pass criteria

All of these must hold. Numbers marked "hold" count only requests made during the 5-minute hold, so the ramp cannot move them.

- Each endpoint on its own, in the hold: P95 under 500 ms, P99 under 1 s, under 1% errors. That covers the event, sub-events, album page, images and change feed calls, plus pre-flight and completion when uploads are on. A slow rare write cannot hide inside a fast total.
- Sign-in, over the whole run: the same three limits.
- Uploads: at least half of the photos the rate asks for complete in the hold, and none fails at any step.
- Live connections, over the whole run: at least 99% open, with P95 under 1 s, and none ends before the phone hangs up.
- With the feed on, no live update loads the album again (`herd_refetches`). Before S-57, every one did.
- No error in the script itself (`script_errors`). Such an error is a bug in this test, never a result.

A run that fails more than 5% of all requests stops itself, checked from its first minute on, so a broken step wastes less server time.

P95 includes the network between the load machine and Dubai. Run a 1-guest step first (`GUESTS=1 UPLOADS=0 HOLD=60`) and record its P95 as the floor.

## Before and after the change feed

`FEED=0` runs the app's behaviour from before S-57 against the same server, so two runs in one VM session show what the feed saves (D-216):

```bash
k6 run -e GUESTS=150 -e FEED=0 -e RUN_ID=150-before-feed guests.js
```

```bash
k6 run -e GUESTS=150 -e RUN_ID=150-after-feed guests.js
```

Compare the requests to `GET /events/{eventId}/media` and `GET /events/{eventId}/changes`, their P95, and `herd_refetches` in the two `-k6.json` files. Neither run calls the uploaders list, so the feed is not credited with a change Home made on 2026-12-23. D-216 is reopened if the feed's P95 passes 300 ms, which is stricter than the 500 ms limit above.

## The ladder

The goal is the largest guest count that passes, the component that fails above it, and the same again after raising that limit.

1. A 1-guest run for the network floor.
2. 50, 100, 150 (one full event), 200, 300 guests, then doubling: 600, 1,200, 2,400.
3. When a step fails, bisect between the last pass and the fail until the gap is 25 guests, or 10% above 1,000 guests. That gap is this configuration's limit.
4. Name the component from the evidence: the failed threshold, the API's log lines, the process at 100% of one core in `server-stats.sh`'s output, an error code.
5. Raising the limit changes the shared server, so Ukasha decides it and a decision log entry records it before the next run.

Walls expected on the current server, in the order they should appear:

1. **The API**, one process on one core. It answers every call and sends every live message.
2. **Postgres** behind the API.
3. **nginx**, at 32,768 connections for each of its processes (`scripts/provision.sh`). A live connection uses two, one to the phone and one to the API.
4. **The load machine** itself (see below).

## Above one machine

On a 1,000-guest run against a local mock server, k6 peaked at 929 MB of memory, so plan about 1 MB per guest. One machine also runs out of local ports to one server address: macOS has 16,384 (49152 to 65535) and Linux 28,232 by default, and each guest holds a WebSocket and at least one HTTP connection. So one laptop drives a few thousand guests at most, and tens of thousands need several machines.

To split a run, give each machine its own block of accounts with `ACCOUNT_OFFSET`, a multiple of 150 so that each event belongs to one machine and its upload rate is not doubled. Seed once for the total, copy the seed file to every machine, and start them within a few seconds of each other:

```bash
# machine 1
k6 run -e GUESTS=3000 -e ACCOUNT_OFFSET=0 -e RUN_ID=6000-a guests.js
# machine 2
k6 run -e GUESTS=3000 -e ACCOUNT_OFFSET=3000 -e RUN_ID=6000-b guests.js
```

Each machine judges its own thresholds. The step passes only if every machine passes. Add each machine's requests a second for the total.

`RAMP_PER_SEC` is per machine, and the sign-in limit is per address, so machines behind one router share it.

## Stress mode

The results so far, 1,000 and 3,000 phones on 2026-12-23, are in `docs/Benchmarks.md` §4. Add each new run there, because `results/` is not in git.

```bash
node loadtest/run-stress.mjs --phones 25000
```

`--phones` is the one number to change. 25,000 phones stay connected and use the app as the ladder's guests do, and 5% of them, 1,250, also upload photos with faces. The run never stops at a failure. It brings the phones in ten steps of 30 s, holds them all for 60 s, and writes a table of how many phones each part held and where it broke. "Broke" means the ladder's limits (P95 of 500 ms, 1% errors, live updates within 2 s) failed in two steps in a row.

The command does everything but start the server, which needs Ukasha's yes (hb §13.4):

1. Checks that this machine has enough open files, local ports and memory, and prints the commands that raise them.
2. Downloads 40 photos of 1 to 39 faces each into `.photos/` (5 MB, once).
3. Creates the accounts and events that are missing and signs every account in. The sign-ins go through an SSH tunnel to Auth, because nginx lets one address sign in 300 times a minute (D-227), and 14,000 phones have 2,850 accounts.
4. Samples the server's CPU over SSH while k6 runs, reads the photos' publish times from the database, then writes `results/<run>-stress.md`.

`--check` does the first step alone and changes nothing.

| Flag | Default | Meaning |
|---|---|---|
| `--phones` | required | Phones connected at the end, over all machines |
| `--guests-per-event` | 150 | Guests in each event, up to 1,500 (D-226). Results with different numbers do not compare |
| `--upload-share` | 0.05 | Share of the phones that upload |
| `--max-uploads` | 2000 | Photos in the whole run, spread evenly over it. 0 means every uploading phone sends its next photo the moment the last one finishes. An event takes 2,000 photos, so a run in few events sends fewer, and the plan says how many |
| `--steps`, `--step-seconds`, `--hold` | 10, 30, 60 | Number of steps, seconds in each, and seconds at full load |
| `--machine` | `1/1` | This machine's part of a split run, such as `2/4` |
| `--photos-per-event` | 0 | Photos in each album before the run |
| `--no-live` | off | Leaves the live connections out |
| `--phones-per-user` | 50 | Phones in one k6 user. 1 gives each phone its own HTTP connection and needs almost four times the memory |
| `--skip-seed` | off | Skips step 3 when the last run was under half an hour ago |
| `--force` | off | Runs on a machine step 1 calls too small |

How it differs from the ladder:

- **One account is five phones**, one in each of five events, so 25,000 phones need 5,100 accounts and 167 events. The API keeps 10 live connections an account, so five phones can all connect again before it notices that their old connections are gone.
- **Nobody signs in during the run.** Real phones keep a session for weeks, and thousands of password checks at once would stop Auth before anything else was measured. The ladder measures sign-in.
- **50 phones share a k6 user** and a few HTTP connections. Each phone keeps its own WebSocket, so 25,000 phones are 25,000 live connections.
- **A photo counts against R2 and the worker.** 1,250 phones sending a 120 KB photo every second is 1.2 Gbit/s, more than a home connection carries. `--max-uploads` keeps the default run to about 6 photos a second. At 0.54 photos a second, measured in November before the worker found faces (`docs/Benchmarks.md` §4.2), 2,000 photos take it about an hour, so run the cleanup below as soon as the result is in.

**How live updates are judged** (D-224). Each phone logs every change number it heard and when. After the run the script reads from the database when each photo was published, measures how far the server's clock is from this machine's, and compares:

- **Delivery** is the time from the photo's `processed_at` to the phone hearing its number. The Realtime runs of 2026-12-23 started from Postgres's commit time, which comes after it, and did not correct for the clocks.
- **Lost** is an update that a phone never heard, though its connection was open when the photo was published and for 5 s after, and the API sent no `catch_up` later on that connection. The phone may still have got the photo from the feed.
- **The API's P95** covers every call the API answers, seen from this machine, so it includes the network.

The result says whether each of D-224's marks was met. They had to hold for S-66's 1,000 phones over seven events, and they have to hold for S-88's 1,000 and 1,500 phones in one event (D-225). Larger runs are recorded against the same marks.

**One full event** (S-88, D-226). `--guests-per-event` equal to `--phones` puts every phone in one event, so one published photo wakes all of them:

```bash
node loadtest/run-stress.mjs --phones 1000 --guests-per-event 1000
```

Delete the events before a run with another number of Guests in each. The seeder stops and says so when they do not fit, because it would otherwise lose track of them:

```bash
node loadtest/cleanup.mjs --events --yes
```

**Machines.** On the 8 GB M1, k6 used 0.33 MB a phone at 50 phones to a user, against 1.2 MB at one. A phone also opens about three connections in all. macOS lets one program open 10,240 files, which stops this Mac at about 3,000 phones. With the limits raised as the command prints, its memory is enough for about 14,000. A run also goes through the router of whatever network it is on, and a home router can run out of its own connection table long before 25,000. The result says when the load machine ran out of room or fell behind, so its limits are never read as the server's. For 25,000 use rented machines near the server (S-61, D-194) with `--machine 1/4` to `4/4`, a copy of `.seed/` and `.photos/` on each, and `--skip-seed` on all but the first. Each machine reports its own part, and the phone counts in every table are the whole run's.

**Clean up after every run.** This prints what it would delete. With `--yes` it deletes the run's photos through the app's delete endpoint, which also takes waiting photos off the worker's queue, and that cannot be undone. `--events` deletes the events as well.

```bash
node loadtest/cleanup.mjs
```

**The photos** are from WIDER FACE's validation set (`CUHK-CSE/wider_face` on Hugging Face), which is for research use. They show real people, so they stay out of git, go only to the dev bucket, and are deleted after the run. `face-photos.json` lists each one with its face count and SHA-256.

**Checking the scripts with the VM off.** `mock-server.mjs` answers every call both tests make, numbers each uploaded photo for the change feed, and can refuse live connections or slow down above a number you choose. `--lose 40` leaves out every 40th live message and `--restart-at 25` closes every live connection after 25 s, to see that the result says so:

```bash
node loadtest/mock-server.mjs --max-sockets 200 --slow-above 300
```

```bash
SUPABASE_PUBLISHABLE_KEY=mock node loadtest/run-stress.mjs --phones 900 --base-url http://127.0.0.1:8787 --steps 6 --step-seconds 6 --hold 2
```

## Files

| File | What it does |
|---|---|
| `guests.js` | The ladder's k6 script: scenarios, thresholds, sign-in, the summary |
| `stress.js` | The stress run's k6 script |
| `run-stress.mjs` | Prepares, runs and reports a stress run |
| `cleanup.mjs` | Deletes a stress run's photos and events |
| `photos.mjs`, `face-photos.json` | The face photos: the download, and the list of them |
| `mock-server.mjs` | Stands in for the server, to check the scripts |
| `stress.test.mjs` | Tests of the plan, the phone's waits, the break points and the cleanup, run by `verify.mjs bench` |
| `lib/config.js` | Settings both tests share, and the app's timings in one place |
| `lib/ladder.js` | The ladder's own settings |
| `lib/plan.mjs` | The stress run's phones, accounts, events and steps |
| `lib/breaks.mjs` | Reads where each part broke, and writes the result |
| `lib/api.js` | Every call, tagged with the endpoint's name |
| `lib/phone.js` | One guest's phone: browsing, the live connection, the change feed |
| `lib/live.mjs` | Works out which live updates were late or lost |
| `lib/upload.js` | One upload, and the unique JPEG |
| `lib/summary.js` | The Markdown summary |
| `seed.mjs` | Accounts, events, check-ins and photos, in plain Node |
| `server-stats.sh` | CPU, memory and connections on the server, every 5 s |
| `report-template.md` | The report for a ladder session |
| `fixtures/` | A 1600 × 1200 JPEG with no faces (316 KB) and a 400 × 300 WebP thumbnail, made with OpenCV |
