# Benchmarks

Every number the project has measured, in one place, with its date, its device and where it came from. Collected on 2026-12-23.

- **This file holds results. It decides nothing.** What a number led to is in the `D-nn` entry beside it.
- **The raw app, API and bundle results are `bench/results/*.json`**, and `node bench/report.mjs` compares each with the one before it. When a file there and this page disagree, the file is right.
- **Clean** means the run was made on a committed tree. **Dirty** means it had uncommitted changes, so it is never a baseline (D-196).
- P50 is the median. P95 is the time that 95% of the requests stayed under.
- **Adding a run:** add a column or a row with its date and commit, and keep the old ones. Section 9 lists what has no number yet.

## 1. Where the project stands

| What | Latest result | Target | Met |
|---|---|---|---|
| Touch to destination, P90, Redmi Note 10 Pro | 301 ms (2026-12-21) | 200 ms (D-191) | No. Each Phase 15 screen slice has to reach it |
| Touch acknowledgement, P90, Redmi Note 10 Pro | 53.5 ms (2026-12-21) | One frame (D-191) | No |
| API P95 with 150 guests | 51 to 141 ms on the reads (2026-12-30, section 3.4) | Under 300 ms at 25,000 users (D-192) | Not measured at 25,000. The uploaders list was not in this run, and was at 426 ms on 2026-12-08 |
| Phones with live updates at once | 8,400 with every mark met, 14,000 connected but slow (2027-01-01, section 4.5) | 25,000 (D-192) | No. The dev server runs out of CPU |
| Guests with one event open at once | 1,500 with every mark met (2027-01-01, section 4.6) | 1,500 (D-226) | Yes |
| Phones the API answered, only 200 of them with live updates | 3,000 (2026-12-23) | 25,000 (D-192) | No. One laptop cannot open more |
| Median photo through the face models, on the server | 0.552 s (2026-11-18) | 0.86 s or less (D-78) | Yes, with CPU credits |
| 40-face photo through the face models, on the server | 3.2 s (2026-11-18) | 4.0 s or less (D-78) | Yes, with CPU credits |
| Android JS bundle | 10.27 MB (2026-12-23) | At most 10% over the newest committed result (D-196) | Yes |

## 2. The app

`bench/app-android.mjs` and `bench/app-ios-sim.mjs` against the dev server. Ten cold starts, and ten rounds of the five transitions. Photo upload times are one shot and one burst of 5 each, so they vary a lot between runs.

### 2.1 Android phones

| Metric | Pixel 7 Pro `54370c3` | Pixel `b7844f2` (v1) | Pixel `2dbc3e9` | Pixel `2dbc3e9`, again | Pixel `93f23f8` | Redmi Note 10 Pro `e4f5bf7` |
|---|---:|---:|---:|---:|---:|---:|
| Date | 2026-12-07 | 2026-12-07 | 2026-12-08 | 2026-12-08 | 2026-12-19 | 2026-12-21 |
| Tree | clean | clean | dirty | dirty | dirty | clean |
| Cold start P50, ms | 1,778 | 1,821 | 1,615 | 1,801 | 1,701 | 2,315 |
| Cold start P90, ms | 1,789 | 1,850 | 1,649 | 1,818 | 1,786 | 2,594 |
| Touch acknowledgement P50, ms | 15.6 | 16.1 | 17.1 | 14.9 | 16.6 | 30.3 |
| Touch acknowledgement P90, ms | 23.8 | 24.8 | 23.3 | 22.1 | 22.0 | 53.5 |
| Touch to destination P50, ms | 128.6 | 132.4 | 151.5 | 143.4 | 175.2 | 165.2 |
| Touch to destination P90, ms | 176.6 | 182.1 | 220.4 | 219.3 | 224.7 | 301.0 |
| Shutter to album, one photo, s | 18.4 | 7.9 | 11.7 | 18.5 | 9.3 | 11.8 |
| Shutter to album, burst of 5, s | 20.7 | 16.6 | 25.7 | 19.9 | 18.5 | 26.1 |
| Memory (PSS), MB | 412 | 411 | 405 | 405 | 401 | 305 |
| APK, MB | 66.5 | 67.5 | 71.0 | 71.0 | 71.0 | 71.0 |

The two `2dbc3e9` runs are the app after the move to Expo SDK 58 (S-34). Touch to destination has been about 40 ms slower on the Pixel since then.

### 2.2 Dropped frames

Dropped frames, then frames drawn, summed over ten rounds.

| Transition | Pixel `54370c3` | Pixel `b7844f2` | Pixel `2dbc3e9` | Pixel `2dbc3e9`, again | Pixel `93f23f8` | Redmi `e4f5bf7` |
|---|---:|---:|---:|---:|---:|---:|
| Launch to Events | 16 of 1,514 | 18 of 1,536 | 19 of 1,382 | 23 of 1,570 | 41 of 1,503 | 38 of 699 |
| Events to Home | 126 of 1,138 | 98 of 1,128 | 100 of 1,197 | 108 of 1,210 | 122 of 1,195 | 147 of 711 |
| Album tile to viewer | 13 of 608 | 16 of 593 | 8 of 590 | 13 of 593 | 11 of 593 | 42 of 321 |
| Home to My Media | 22 of 1,448 | 19 of 1,452 | 23 of 1,462 | 17 of 1,471 | 21 of 1,471 | 13 of 729 |
| My Media to Capture | 144 of 1,731 | 151 of 1,713 | 181 of 1,650 | 164 of 1,634 | 183 of 1,711 | 95 of 552 |

### 2.3 iOS simulator

Indicative only. It never gates a phase (D-196).

| Date | Commit | Simulator | Cold start P50 | P90 |
|---|---|---|---:|---:|
| 2026-12-07 | `54370c3`, dirty | iPhone 17, iOS 26.5 | 4,530 ms | 4,787 ms |
| 2026-12-08 | `2dbc3e9`, dirty | iPhone 17, iOS 27.2 | 4,102 ms | 4,208 ms |

### 2.4 Pixel 7 Pro before the bench existed

From the November audit, 2026-11-13: a development build with its JavaScript served by Metro, against the real server. Do not compare these with section 2.1, which measures a release build.

| What | Result | Runs |
|---|---|---:|
| Cold launch to Home with data | 4.66 s median | 6 |
| Launch with the app in the background | 37 to 41 ms | 3 |
| Home to album, nothing cached | first tile 1.01 s, all nine 2.11 s | 1 |
| Home to album, from memory | 0.15 to 0.32 s | 2 |
| Shutter locked after a tap | 0.80 s median | 5 |
| Shutter to album, one photo | 10.2 s | 1 |
| Shutter to album, burst of 5 | 10.2 to 15.1 s | 5 |
| API's "complete" to the worker's publish | 0.84 to 1.89 s | 5 |
| One 4 to 6 KB thumbnail from R2 | 719 ms mean | 5 |

### 2.5 The filter sheet with a full event's people, 2027-01-02 (S-88, D-226)

Pixel 7 Pro, the test app with production-mode JavaScript, made-up rows that share one profile picture, and no network. From the tap on Uploaders until the rows are drawn, three openings of each size. Before, the sheet drew every row at once. After `5d400ea` FlashList draws only the rows near the screen.

| Rows | Before | After |
|---:|---:|---:|
| 75 | 545 to 560 ms | 265 to 326 ms |
| 300 | 1,602 to 1,807 ms | 277 to 300 ms |
| 1,500 | 7,998 to 8,116 ms | 253 to 306 ms |

- With 1,500 rows, two typed letters took 128 and 175 ms to show their results, and 26 of 192 frames were late in three fast scrolls.
- Not measured: iOS, a slower Android phone, and rows that each load their own picture.

## 3. The API

### 3.1 On the dev server, 150 guests

`bench/server.mjs`: one event of 150 guests, held for 5 minutes from this Mac, about ten uploads a minute. Both runs are from 2026-12-08.

| Call | `b7844f2`, clean: P50 / P95 | `7575568`, dirty: P50 / P95 |
|---|---:|---:|
| Event | 49 / 290 ms | 49 / 207 ms |
| Sub-events | 50 / 273 ms | 49 / 196 ms |
| Album page | 189 / 458 ms | 180 / 458 ms |
| Image links | 107 / 249 ms | 86 / 249 ms |
| Uploaders | 232 / 428 ms | 233 / 426 ms |
| Upload pre-flight | 155 / 338 ms | 120 / 342 ms |
| Upload complete | 318 / 331 ms | 317 / 339 ms |
| Requests a second, per core | 32.6 | 36.6 |
| Requests measured | 39,169 | 43,970 |
| Live update delivery, P95 | 467 ms | 506 ms |
| Live updates received | 7,550 | 7,550 |
| Connections closed or failed | 0 | 0 |
| CPU credits, before and after | 122, 125 | 126, 130 |

### 3.2 On one Mac, no network

`node bench/ci.mjs --record` on the M1 Air. GitHub's runners give other numbers, so CI reports these and never fails on them (D-196).

| Metric | `54370c3` 2026-12-07 | `b7844f2` 2026-12-07 | `7575568` 2026-12-08, dirty |
|---|---:|---:|---:|
| Health, P50 / P95 | 1.6 / 3.2 ms | 2.1 / 9.3 ms | 1.5 / 3.6 ms |
| Health, requests a second | 8,493 | 5,128 | 8,725 |
| Album page, P50 / P95 | 3.8 / 5.7 ms | 4.0 / 6.4 ms | 3.7 / 5.1 ms |
| Album page, requests a second | 4,136 | 3,731 | 4,244 |
| Image links, P50 / P95 | 101 / 136 ms | 101 / 130 ms | 86 / 122 ms |
| Image links, requests a second | 150 | 154 | 180 |

Image links are the slowest because the AWS SDK signs each link in JavaScript. One link took 0.20 ms on the M1 and 0.34 ms on the server on 2026-11-12. A signer written by hand took 0.02 ms on both.

### 3.3 The app's JavaScript bundle

| Date | Commit | Android bundle | Assets |
|---|---|---:|---:|
| 2026-12-07 | `54370c3` | 9,534,810 bytes | 1,062,176 bytes |
| 2026-12-07 | `b7844f2` (v1) | 9,551,136 bytes | 1,062,176 bytes |
| 2026-12-08 | `7575568`, dirty | 10,268,608 bytes | 1,062,176 bytes |
| 2026-12-23 | `10f8dff`, from CI's log | 10,269,392 bytes | not noted |

### 3.4 The change feed, before and after, 2026-12-30

`loadtest/guests.js` against the dev server running `4633629`, from one M1 Air: one event, 150 guests, a 5-minute hold, 10 uploads a minute. `FEED=0` reloads the album after a live update, as the app did before S-57. `FEED=1` asks the change feed (D-216). One run each, 20 minutes apart. The event held 200 photos at the start of the first run and 251 at the start of the second.

| | `FEED=0` | `FEED=1` |
|---|---:|---:|
| Album reloads caused by a live update, whole run | 7,340 | 0 |
| Album page requests | 24,398 | 3,133 |
| Change feed requests | none | 7,820 |
| Requests a second, all calls | 102.1 | 59.1 |
| Album page, P50 / P95 | 126 / 256 ms | 60 / 101 ms |
| Change feed, P50 / P95 | none | 87 / 141 ms |
| Image links, P50 / P95 | 67 / 145 ms | 97 / 117 ms |
| Upload complete, P95 / P99 | 349 / 1,058 ms | 376 / 831 ms |
| Live update delivery, P95 | 535 ms | 545 ms |
| Live updates received | 7,389 | 7,550 |
| Connections the server closed | 2 | 0 |
| Failed album page requests | 24 | 0 |
| API, average CPU | 12% of a core | 6% of a core |
| Postgres, average CPU | 18% of a core | 9% of a core |
| Result | Fail: upload complete P99, closed connections | Pass |

The request counts and times are from the hold unless the row says otherwise. The CPU averages leave out the first third of the samples. The album pages left with `FEED=1` are guests who open the album, scroll or pull to refresh. The cause of the two closed connections is not known.

### 3.5 Seven versions of the API on one Mac, 2026-12-31

**Do not quote this ranking (D-220).** Postgres held every version to about the same speed on album pages, the order was fixed, each warm-up took 0.7 s, and the Hono and Elysia copies skipped checks Express makes. When the same version was timed twice in a fairer run, one round differed by up to 14%. Hono's lead fell from 20% to about 10%, and Express with the same checks removed got about 7% of it.

A pilot for S-62, a hint and not its result. One process of each version on the M1 Air, against a throwaway Postgres in Docker on the same Mac, at 24 connections. Three rounds in turn, each call sent as fast as the version answered for 1.2 s. Medians. The API's code is `efe06a1`. The Hono and Elysia versions are small copies of these six calls. The last row is Express on Bun with Bun's own Postgres client.

| Version | API CPU a request, median and range | Album pages a second | Image links a second | Feed a second | Album P99 | Memory, idle and loaded |
|---|---:|---:|---:|---:|---:|---:|
| Express on Node (today) | 439 µs, 405 to 477 | 1,257 | 1,340 | 3,242 | 36 ms | 139, 241 MB |
| Express on Bun | 408 µs, 388 to 425 | 1,143 | 1,744 | 2,544 | 44 ms | 82, 180 MB |
| Hono on Node | 441 µs, 397 to 452 | 1,263 | 1,366 | 2,656 | 35 ms | 149, 237 MB |
| Hono on Bun | 328 µs, 322 to 339 | 1,315 | 1,675 | 3,848 | 36 ms | 84, 153 MB |
| Elysia on Node | 477 µs, 452 to 491 | 1,236 | 1,249 | 3,157 | 34 ms | 150, 254 MB |
| Elysia on Bun | 366 µs, 321 to 397 | 1,290 | 1,713 | 2,971 | 38 ms | 86, 154 MB |
| Express on Bun, Bun's client | 358 µs, 352 to 384 | 1,330 | 1,968 | 2,856 | 31 ms | 81, 179 MB |

- The CPU column weights the six calls: change feed 44%, album 19%, image links 19%, Events list 10%, pre-flight 5%, health 3%. The first three follow the run in section 3.4, and the rest are estimates.
- Postgres used 1,567 to 2,076 µs a request, 3.7 to 5.1 times the API's CPU. No version changes that, so album pages a second hardly move.
- The Hono and Elysia copies leave out some checks the API makes, such as its body limit, so their lead can shrink.
- Express on Bun gave the same status, body and headers as Node on all 41 requests checked, refusals and bad input included. Bun's Postgres client failed 5 of the 41 until timestamps were turned back into text.
- Postgres frozen for 5 s with one connection open, then its connections cut: Express with postgres.js answered 500 for about 8 s more on Node and for the whole 14 s watched on Bun. With Bun's client the next request worked. One run.

### 3.6 Six versions of the API by D-220's method, a trial on one Mac, 2026-12-31

`bench/ab.mjs` on the M1 Air, to test the method. 12 rounds of the API alone at 600 requests a second, 8 rounds of the whole server at 400. Fewer than the 24 the rule asks for, so it names no winner. In brackets is the change from the version each differs from in one thing, with its 95% range.

| Version | API CPU a request, database faked | API and Postgres CPU a request |
|---|---:|---:|
| Express on Node, today's API | 721 µs | 2,323 µs |
| The same again, the noise | 704 µs | 2,309 µs |
| Express on Bun, against Node | 566 µs (-20%, -24 to -17) | 2,044 µs (-14%, -21 to -6) |
| Hono on Bun, against Express on Bun | 491 µs (-13%, -18 to -9) | 1,921 µs (-4%, -9 to +2) |
| Elysia on Bun, against Express on Bun | 483 µs (-14%, -18 to -10) | 1,949 µs (-4%, -8 to 0) |
| Express on Bun with Bun's Postgres client, against Express on Bun | 558 µs (-2%, -5 to +2) | 2,038 µs (+5%, -7 to +18) |
| Express on Node with kept photo counts, against today's API | 699 µs (-2%, -6 to +3) | 1,957 µs (-17%, -21 to -13) |

- All six passed the gates: the same status, body and headers as today's API on 69 requests, slow and malformed requests, three failures at once, 10 freezes of the database, and a stop with 40 requests running. Each holds the 1 s cap on the wait before reconnecting. Without it, the five on postgres.js took 11.3 to 13.8 s in one of 2 freezes.
- The API at 600 requests a second uses more CPU for each one than when busy, so compare versions here and not these numbers with section 3.5's.
- macOS compresses a waiting process, so this run has no memory result.

### 3.7 Six versions of the API on the dev server, 2026-12-31 (S-62)

**Express on Bun wins by D-220's rule.** It took work done and memory from today's API and lost nothing. This is the run to quote; sections 3.5 and 3.6 are the Mac's. `bench/results/2026-12-31-d9e33fa-ab-dev-server.json` holds the medians, the changes and the gates. Top speed, P50, P99 and Postgres's own share were worked out from the run's separate turns, which are not in git. 24 rounds of 4 s turns at 400 requests a second, and 12 rounds with 800 connections. The API, k6 and Postgres kept to their own vCPUs. The change is from the version each differs from in one thing, with its 95% range.

| Version | API and Postgres CPU a request | P95 | Memory, loaded | P95, 800 connections | API CPU a request, database faked | Top speed alone, a second |
|---|---:|---:|---:|---:|---:|---:|
| Express on Node, today's API | 3,106 µs | 13.8 ms | 176 MB | 14.7 ms | 912 µs | 1,171 |
| The same again, the noise | 3,058 µs | 14.2 ms | 175 MB | 11.6 ms | 887 µs | 1,172 |
| **Express on Bun**, against Node | 2,697 µs (-12%, -14 to -10) | 6.2 ms (-44%, -60 to -22) | 148 MB (-21%, -25 to -17) | 7.0 ms (-51%, -65 to -32) | 653 µs (-26%, -32 to -20) | 1,498 |
| Hono on Bun, against Express on Bun | 2,751 µs (0%, -3 to +3) | 6.5 ms (+2%, -30 to +47) | 135 MB (-8%, -9 to -7) | 7.2 ms (-1%, -11 to +9) | 675 µs (0%, -8 to +8) | 1,493 |
| Elysia on Bun, against Express on Bun | 2,715 µs (0%, -2 to +3) | 6.3 ms (-1%, -24 to +28) | 139 MB (-6%, -7 to -5) | 7.6 ms (+5%, -5 to +16) | 678 µs (+1%, -7 to +9) | 1,527 |
| Express on Bun with Bun's Postgres client, against Express on Bun | 2,620 µs (-4%, -6 to -1) | 5.9 ms (-19%, -39 to +8) | 140 MB (-4%, -5 to -3) | 6.5 ms (-7%, -17 to +4) | 593 µs (-11%, -15 to -6) | 1,753 |
| Express on Node with kept photo counts, against today's API | 2,472 µs (-19%, -22 to -16) | 10.2 ms (-7%, -41 to +46) | 176 MB (+1%, -3 to +5) | 8.6 ms (-41%, -57 to -20) | 984 µs (+7%, +4 to +11) | 1,122 |

- **The frameworks gain nothing here.** On the Mac, Hono and Elysia used 13 to 14% less API CPU than Express on Bun. On the server they use the same. Nobody has found out why. The server's numbers count, because the API runs there.
- **Bun's gain in P95 is not counted as won.** It is large, but the noise between today's API and its twin was larger still on some rounds.
- **Kept photo counts save the most CPU,** in Postgres: 1,402 µs a request against 2,005, medians. They are not a stack, so they ship in a slice of their own (D-220).
- All six passed the gates on the server: 69 requests with the same answers, 10 freezes of the database with the slowest answer back in 961 ms, and a clean stop.
- The VM had 111 to 124 CPU credits at every minute, so it never slowed down. Most versions used more CPU in the first 8 rounds than after. Without those rounds the changes in work done, memory and API CPU have the same verdicts.
- The API and k6 ran on two threads of one physical core, so these times are higher than the API has alone. k6 sent every version the same requests.
- P50 and P99 on the whole server: 3.1 and 52.5 ms for today's API, 2.4 and 10.3 ms for Express on Bun, 2.7 and 10.5 ms for Hono, 2.7 and 10.8 ms for Elysia, 2.4 and 9.8 ms for Bun's Postgres client.
- **Cost, for the six measured calls only.** Express on Bun changes no API code. Leaving out the lock file, Hono adds 436 lines across 6 files and one package, Elysia 472 lines across 6 files and one package, and Bun's client 56 lines across 2 files and no package. Nobody counted the API tests that would need changes.
- **Room to improve was not measured.** The scorecard asks for a profile that splits the API's CPU between the framework, the client and our own code, and no run took one. It is not scored, and it only settles a close call, which this was not.

## 4. Stress runs

In every run below, and in section 3.1, the phones loaded every album page and the uploaders list again after a live update. Since S-57 they ask the change feed instead and never call the uploaders list (D-216). Compare a later run with these only if it used `FEED=0`, and leave the uploaders calls out.

**From S-66 on, the phones hold the API's own live connections** in place of Realtime (D-223), and the result counts lost updates. `loadtest/README.md`, "How live updates are judged", says how, and how its delivery time differs from the ones below. Section 4.5 has the first runs.

### 4.1 1,000 and 3,000 phones, 2026-12-23

`loadtest/run-stress.mjs` (D-204) against the dev server, from one M1 Air on home Wi-Fi. 5% of the phones uploaded photos with faces. Each run took 360 s and ran once. The output does not record which commit the server ran.

**Live updates broke first in both runs, at 300 phones.** Realtime holds 200 connections by default (D-163) and refused the rest.

| | 1,000 phones | 3,000 phones |
|---|---:|---:|
| Live connections open | 201 | 200 |
| Requests a second at the end | 136 | 292 |
| HTTP requests in all | 42,316 | 73,164 |
| Photos uploaded / failed | 198 / 0 | 491 / 10 |
| Refused live connections, counted by the phones | 14,156 | 34,654 |
| Album loads caused by a live update | 6,606 | 3,555 |
| Live update delivery, P95 | 508 ms | 497 ms |
| Busiest program at the end | worker, 173% of a core | worker, 139% of a core |
| CPU credits, before and after | 122, 119 | 119, 115 |

P95 in the last step, or where the part broke. The limit is 500 ms.

| Call | 1,000 phones | 3,000 phones |
|---|---:|---:|
| Event | 178 ms | 124 ms |
| Sub-events | 158 ms | 123 ms |
| Album page | 419 ms | 238 ms |
| Image links | 423 ms | 307 ms |
| Uploaders | 500 ms | 409 ms |
| Upload pre-flight | 286 ms | 164 ms |
| Upload complete | **broke at 700 phones**, 733 ms | 348 ms |
| Photo to R2 | 1,465 ms | **broke at 2,700 phones**, 2.2% errors |

The steps:

| Phones | Requests a second | Photos uploaded | Busiest program |
|---:|---:|---:|---|
| **1,000 run** | | | |
| 100 | 47 | 4 | worker, 20% of a core |
| 200 | 64 | 5 | Postgres, 29% |
| 300 | 122 | 10 | worker, 122% |
| 400 | 88 | 9 | worker, 81% |
| 500 | 116 | 16 | worker, 140% |
| 600 | 143 | 14 | worker, 103% |
| 700 | 133 | 20 | worker, 145% |
| 800 | 149 | 20 | worker, 121% |
| 900 | 142 | 26 | worker, 123% |
| 1,000 | 136 | 74 | worker, 173% |
| **3,000 run** | | | |
| 300 | 52 | 7 | Postgres, 27% |
| 600 | 73 | 14 | API, 16% |
| 900 | 98 | 22 | Postgres, 24% |
| 1,200 | 115 | 23 | Postgres, 29% |
| 1,500 | 199 | 37 | worker, 94% |
| 1,800 | 222 | 38 | worker, 126% |
| 2,100 | 262 | 46 | worker, 125% |
| 2,400 | 250 | 47 | worker, 119% |
| 2,700 | 292 | 66 | worker, 126% |
| 3,000 | 292 | 191 | worker, 139% |

What these runs do not show:

- **The API's 3,000 is an easy version of the test.** A phone that gets a live update loads the album again, and only 200 phones got any. The number to trust comes from S-82, after S-66 and S-67 replace Realtime.
- **The 1,000 run was slower than the 3,000 run on every API call.** The server had started one minute before it. One run each is too few to say why.
- 23 album and uploaders calls timed out after 10 s, in one burst at 1,800 phones. The server logged no error. Cause not found.
- The 10 failed photos failed between the Mac and R2. Cause not found.
- nginx has room for 768 connections in each of 4 processes, and never ran out.

### 4.2 150 watchers and 105 uploaders, 2026-11-13

From the November audit, with k6 on the server itself, so these times leave the home network out. The worker then made only thumbnails and found no faces. The run uploaded 206 photos and no request failed.

| Call | Requests | P50 | P95 |
|---|---:|---:|---:|
| Album page, first open | 332 | 12 ms | 105 ms |
| Album page, after a live update | 25,211 | 380 ms | 766 ms |
| Uploaders, after a live update | 25,211 | 364 ms | 656 ms |
| Image links, 50 photos | 332 | 23 ms | 66 ms |
| Upload pre-flight | 206 | 6 ms | 522 ms |
| Upload complete | 206 | 275 ms | 755 ms |
| 4.1 MB photo to R2 | 206 | 1,160 ms | 4,249 ms |

- The worker published 0.54 photos a second. A photo waited 199 s at the median and 324 s at worst.
- Each published photo caused 245 album and uploaders calls.
- Realtime dropped 1,583 of 31,106 changes with no error. It allows 100 messages a second by default. Its Broadcast channel closed all 150 phones' channels after 41 s above that limit.
- nginx and the API's `/health` alone answered 2,495 requests a second at 150 connections, P95 63.5 ms from the home network, with the server's CPU 52 to 55% busy (2026-11-12).

### 4.3 What the load machine can hold

On the 8 GB M1 Air, 2026-12-22, against `loadtest/mock-server.mjs`.

| What | Result |
|---|---|
| k6 memory a phone, 50 phones to a k6 user | 0.33 MB |
| k6 memory a phone, one phone to a user | 1.2 MB |
| Phones with macOS's default limits | about 3,000 |
| Phones with the limits raised | 14,000, with their live connections inside 64 SSH connections (2027-01-01, section 4.5) |

### 4.4 The disk store against R2, 2026-12-30 (D-209)

The dev server on `f0c992d`, with 1 MB photos of 4000 px that hold faces. S-60 kept the disk store only if three limits held. All three did.

| Limit | Result |
|---|---|
| One photo at least 1 s faster than through R2 | 4.3 s faster |
| No finished photo lost or damaged | All 1,987 were in R2, and each original matched the hash of what was sent |
| API P95 under 300 ms | 212 ms over the run, 288 ms in the slowest test |

**From shutter to album**, on a Pixel 7 Pro on home Wi-Fi with a clean bench build of `f0c992d`. Five rounds through each store, in turn, within 8 minutes, with the copier running and no other load.

| | Disk: median, range | R2: median, range |
|---|---:|---:|
| One photo | 3.4 s, 3.2 to 4.5 | 7.7 s, 7.5 to 8.1 |
| Burst of 5, to the last tile | 8.5 s, 7.5 to 9.7 | 18.2 s, 15.3 to 23.9 |

**Load and failures**, sent from the M1 Air. The API's times are its own log's, without the health and link checks.

| Test | Photos finished | Through R2 | API P95 | Upload complete P95 |
|---|---:|---:|---:|---:|
| 10 minutes at 2 photos a second | 1,200 of 1,200 | 136 | 144 ms | 284 ms |
| 300 as fast as possible, 16 at a time | 300 of 300 | 0 | 101 ms | 150 ms |
| Copier stopped for 2 minutes | 280 of 280 | 253 | 288 ms | 297 ms |
| VM restarted during uploads | 100 of 100 | 0 | 170 ms | 218 ms |
| Photo space filled to the last byte | 100 of 100 | 55 | 286 ms | 295 ms |

- Completing an upload is the slowest call, and slower through R2, because the API then asks R2 for the files' sizes.
- In the 10 minutes the server received nothing for 43 s, while its worker went on. The cause is not known. The uploads that followed made the oldest file wait over 60 s, and new ones went to R2 for 67 s.
- The full space failed two uploads. The sender tried again and both finished.
- The worker published 1,981 photos in 59 minutes, 0.56 a second with the face models running, and no job failed. At 2 photos a second it falls behind.

### 4.5 Live connections on the API, 2027-01-01 (S-66, D-224)

`loadtest/run-stress.mjs` against the dev server on `feat/s-66`, from one M1 Air on home Wi-Fi with its connection limits raised. Each count ran once. 5% of the phones uploaded photos with faces. Only the 1,000 run has pass marks: every phone connected, no update lost, delivery P95 at most 508 ms and API P95 under 300 ms.

| Phones | How the phones reached the server | Open at the end | Updates lost | Delivery P95 | API P95 | API memory | Result |
|---:|---|---:|---:|---:|---:|---:|---|
| 1,000 | directly | 1,000 | 0 of 31,488 | 58 ms | 172 ms | 170 MB | every mark met |
| 6,000 | directly | 1,821 | 45 of 32,308 | 58 ms | 166 ms | 168 MB | the home network broke first |
| 8,400 | live connections over SSH | 8,400 | 0 of 29,970 | 97 ms | 131 ms | 457 MB | every mark met |
| 14,000 | everything over SSH | 13,999 | 0 of 17,813 | 793 ms | 5,297 ms | 530 MB | the server ran out of CPU |
| 14,000 | live connections over SSH | 14,000 | 0 of 23,823 | 1,295 ms | 2,447 ms | 623 MB | held to 8,400, slow from 9,800 |

- **The home network stopped new connections at about 1,850.** Uploads to R2 and name lookups failed with them, and the server had refused none. So the larger runs sent the phones' connections inside 64 SSH connections. That is a change from D-224's plain run, and the script for it is not in git.
- **The server runs out of CPU**, which the worker, Postgres, nginx and the API share. SSH itself took up to 69% of a core at 8,400 phones and up to 190% in the first 14,000 run. Real phones do not add that.
- nginx's queue for new connections holds 511. It overflowed 136,813 times in the first 14,000 run and 10,919 in the second, and never at 8,400. Nothing was changed.
- 3,000 and 10,000 had no run of their own. Ukasha skipped them, and the 14,000 run climbs past both.
- **Not explained:** the 45 updates lost in the 6,000 run.
- Delivery is measured from `processed_at`, which is earlier than the start of section 4.1's 508 ms, so these times are the stricter ones.

### 4.6 One full event, 2027-01-01 (S-88, D-226, D-227)

`loadtest/run-stress.mjs` with `--guests-per-event` equal to `--phones`, against the dev server on `feat/s-88`, from one M1 Air on home Wi-Fi. Every phone had the same event open, so each published photo woke all of them, and each waited a random part of the longest wait before it asked (D-227). 5% of the phones uploaded photos with faces. Each count ran once, for 360 s. The 1,000 run was on commit `1e81a07`. The 1,500 run was on `4f928a4`, which changed only how the worker deletes photos.

| Phones | Open at the end | Updates lost | Delivery P95 | API P95 | Requests a second, all phones on | API memory | Result |
|---:|---:|---:|---:|---:|---:|---:|---|
| 1,000 | 1,000 | 0 of 129,867 | 75 ms | 79 ms | 492 | 183 MB | every mark met |
| 1,500 | 1,500 | 0 of 180,465 | 88 ms | 86 ms | 653 | 194 MB | every mark met |

- **The cap is 1,500**, by D-226's rule. After the 1,500 run the server refused one more Guest with `event_full`, and the event still had 1,500.
- **Completing an upload was slow in the middle of both runs**, and the 1,500 result names it as the first part to break, with a P95 of 1,012 ms. From about 2 minutes in, the oldest file on the server's disk had waited 60 s for the copier, so new uploads went to R2 until it caught up (D-209), and completion then asks R2 about the file. Its median went from about 70 to about 300 ms in both runs, at 400 phones in one and 600 in the other, and back with all phones on. It follows the upload rate of 5 photos a second, not the number of phones.
- One upload's PUT failed in each run, of 1,948 and 1,937 photos. Not explained.
- **On a Pixel 7 Pro**, signed in as one of the 1,500 Guests, new photos appeared with nobody touching the screen. With every phone on, its count was at most 2 photos behind the database in five looks.
- The worker used the most CPU throughout, 118 to 179% of a core.

**Deleting the photos afterwards.** One at a time the worker cleared 1.2 photos a second, about 27 minutes for a run, and used 0.8% of a core while it waited for R2. With up to 100 emptied together, 1,937 photos took under 2 minutes, about 17 a second.

## 5. The worker

### 5.1 Face models on the server

`Standard_B4als_v2` in Dubai: AMD EPYC 7763, 2 cores with 2 threads each, 8 GB. InsightFace `buffalo_l` on 17 wedding and group photos of at most 4096px, 2026-11-18 (D-165). The worker runs on 2 threads because of this table.

| | 2 threads | 4 threads | 2 threads, no credits | 4 threads, no credits |
|---|---:|---:|---:|---:|
| All 17 photos | 27.83 s | 27.79 s | 124.08 s | 141.21 s |
| Median photo | 0.552 s | 0.577 s | 2.009 s | 2.470 s |
| 40-face photo, from the fitted line | 3.213 s | 3.182 s | 13.884 s | 15.615 s |
| One real photo of 45 faces | 3.613 s | 3.485 s | not noted | not noted |
| Cost of a photo, then of each face | 178 ms + 75.9 ms | 202 ms + 74.5 ms | not noted | not noted |

On 2 threads, the server without CPU credits is 3.6 to 4.5 times slower on these photos.

### 5.2 Other machines

| Machine | Result | Date | Source |
|---|---|---|---|
| M1 Air, 1 thread | 71.9 s for the set | 2026-09-16 | D-78 |
| Oracle A1, 1 thread | 170.7 s for the set | 2026-09-16 | D-78 |
| Oracle A1, 2 threads | 0.40 s a photo + 201 ms a face | 2026-09-16 | D-78 |
| Oracle A1, 2 and 4 threads against 1 | 1.84 and 3.11 times as fast | 2026-09-16 | D-78 |
| Recognising faces in batches | 1 to 2% faster, same embeddings | 2026-09-16 | D-78 |
| OpenCV 4.14 against 5.0 on the M1 | 2.4 s on both, same 327 faces | 2026-11-18 | D-169 |

### 5.3 One step at a time

Milliseconds on 2026-11-12, from the November audit. The photo is 12 megapixels.

| Step | Server | M1 Air |
|---|---:|---:|
| Find faces at 640px, 1 / 2 / 4 threads | 299 / 154 / 154 | 335 / 172 / 103 |
| Embed one face, 1 / 2 / 4 threads | 147 / 77 / 71 | 155 / 88 / 60 |
| Decode the JPEG | 90 | 63 |
| Shrink to a 300px thumbnail | 40 | 64 |
| Blur one large face (1400 x 1800) | 35 | 37 |
| Encode as JPEG, quality 90 | 42 | 33 |
| Encode as WebP, quality 85 | 1,217 | 1,007 |
| Encode as AVIF, quality 70 | 4,260 | 2,746 |
| Encode a WebP thumbnail | 7.5 | 6.4 |
| SHA-256 of 5.4 MB | 3.4 | 2.4 |

With Core ML and a fixed input size, the M1 found faces in 12 to 21 ms and embedded one in 3 to 14 ms (2026-11-11). Nobody has checked that those embeddings match the CPU's.

### 5.4 Faces found, by detector size

Local run on 17 wedding photos, 2026-11-13. The 474 faces are every face that any tested size found, not a count by a person.

| Detector size | Faces found | Share | M1 Air, 4 threads |
|---|---:|---:|---:|
| 640 | 326 | 68.8% | 148 ms |
| 960 | 423 | 89.2% | 321 ms |
| 1280 | 452 | 95.4% | 589 ms |
| 1600 | 470 | 99.2% | 901 ms |
| 640 and 1600 | 472 | 99.6% | 1,049 ms |

At 640 the detector found 0 of 27 faces in a wide shot and 135 of 206 in a crowd. A face it misses is not blurred.

### 5.5 R2 from the server and from home

Median for one request, 2026-11-12, bucket `momentlens-dev-apac`.

| Object | Server: upload / download | Home Wi-Fi in Pakistan: upload / download |
|---|---:|---:|
| 4.75 MB | 1,060 / 1,684 ms | 1,957 / 1,931 ms |
| 1.14 MB | 1,037 / 1,624 ms | 1,150 / 1,126 ms |
| 15 KB | 882 / 420 ms | 1,141 / 702 ms |

Requests that Cloudflare answered in Dubai were 1.6 to 5.8 times slower than those it answered in Mumbai.

### 5.6 One 60 s video, on each machine at its best, 2027-01-03 (S-68, D-228)

One clip of 60 s, 1080p, 30 frames a second, 129 MB: find the faces on every frame, join them into people, blur, and encode N+1 HEVC files. Each machine has its own settings (section 5.7), because the question is what each can do and not how they compare on equal terms. The doorway clip is a 7 s Pixel clip repeated, with at most 2 faces in a frame. The crowd clip is a wedding dance from Pexels with 14 to 19. S-86's face models.

| | Modal A10 | M1 Air, 8 GB | Colab T4, 2 CPU cores | Dev server, 4 CPU cores |
|---|---:|---:|---:|---:|
| Doorway, 1 subject | 20.4 s | 35.5 s | 66 s | not run |
| Doorway, 2 subjects | 22.8 s | 41.4 s | not run | 326.6 s |
| Crowd, 2 subjects | 30.2 s | 141.9 s | not run | 432.6 s |

Modal and Colab are timed from the request on a Mac in Pakistan to the last file in R2, with the GPU already running. The server's time has R2 in it too. The Mac works from a file to files, so a home connection's speed is not in its time.

**Modal's A10 is the cloud GPU.** D-228 scores three medians:

| | Modal A10 | Colab T4 |
|---|---:|---:|
| Cold, no GPU running | 29.6 s (29.0 to 29.7, 5 runs) | 101.0 and 106.1 s |
| The part of it before work starts | 9.1 s | 34.0 and 36.5 s |
| Warm | 20.4 s (19.3 to 20.6, 5 runs) | 62.8 and 70.0 s |
| 5 clips at once, no GPU running | 29.3 s (28.7 to 68.4, 3 runs) | not run |
| Total | 79.3 s | over 79.3 s with the cold run alone |
| Cost of a clip | $0.022, idle time included | about $0.004, at $0.10 a unit |

- **One cold clip takes Colab longer than all three of the A10's scores added up**, so no later Colab run could change the winner. For that reason its burst was not run, and its login was not tested on the server. Colab is cheaper, but D-228 looks at cost only within 10%.
- **The slow burst** is the one where Modal started 2 GPUs for the 5 clips, and 3 clips waited for a second turn.
- **Starting a GPU is not certain.** Modal held a request for an L4 for about 26 minutes that night and never started it, and one for an A10 in Asia for about 4 minutes, until it was stopped. An A10 in any region started each time, once after 75 s. The server's CPU has to stay ready to take a clip.
- **Cost.** The $0.022 is the bill for the hour of these runs divided by its 39 clips. All of S-68 cost $4.03 of Modal's $30 a month.
- **The server meets D-193's limit.** A clip with two subjects takes 5.4 minutes, and 7.2 in the crowd, against the 10 that would reopen the decision.

**An M1 Pro with 10 cores, estimated and not measured:** about 34 s for the doorway with 1 subject, and about 100 s for the crowd with 2. It has the same Neural Engine and one video encoder, as the M1 has, and those set 33 of the Air's 35.5 s. Only recognizing faces gains from its 8 fast cores. A run on the machine itself has to confirm it.

### 5.7 Where a video's seconds go, and what made each machine faster, 2027-01-03 (S-68, for S-73)

Doorway clip. 1 subject on the A10 and the Air, 2 on the server.

| Stage | A10 cold, first version | A10 cold, tuned | M1 Air | Server |
|---|---:|---:|---:|---:|
| Waiting for the GPU, the container, the models | 7.9 s | 9.1 s | 0.8 s | 0.8 s |
| Download from R2 | 1.7 s | 2.0 s | none | 1.7 s |
| Find faces, 1,800 frames | 21.5 s | 9.8 s | 20.2 s | 101.5 s |
| Recognize and join | 0.5 s | 0.5 s | 1.9 s | 2.1 s |
| Blur and encode | 11.8 s (2 files) | 6.2 s (2 files) | 12.4 s (2 files) | 215.4 s (3 files) |
| Upload to R2 | 2.1 s | 2.1 s | none | 5.0 s |
| Whole clip | 45.9 s | 29.6 s | 35.5 s | 326.6 s |

What changed. Each new way to find faces was checked against the first version on frames from both clips:

- **Every machine: the detector no longer looks at black bars.** InsightFace pads a frame to a square, and 44% of a 16:9 frame's square is padding. Using the frame's own shape found the same 552 of 552 faces on the 60 frames compared, in 40% less time. The worker pads photos the same way.
- **A10 and T4: the frame goes to the GPU as it was decoded**, and the GPU resizes it. That is 3 MB a frame in place of 23 MB. It also takes the work off Colab's 2 cores, where finding faces fell from 124 s to 37 s. The same 552 faces.
- **A10 and T4: half precision**, 25% faster, with the same 466 of 466 faces.
- **A10: `hevc_nvenc` preset p1 at quality 30, in place of p4 at 28.** The encoder chip is the limit, at about 3 s a file, and p1 is twice as fast.
- **M1: the Neural Engine, in CoreML's older NeuralNetwork format.** It finds faces at 95 frames a second. The CPU reaches 29 and the GPU 21. It found 2,766 of 2,769 faces. The encoder's `-prio_speed` takes one file from 133 to 215 frames a second. Recognizing a crowd takes the CPU 95 s, and the Neural Engine did it about 1.7 times as fast in a short test, which is not in the pipeline yet.
- **Server: four frames at once on one core each**, 21 frames a second against 10 for two frames on two cores each with the padding. That is fast enough to look at every frame.
- **Server: `libx265` ultrafast at CRF 24.** Encoding is two thirds of the server's time, and six other sets of x265 options were between 2% faster and 10% slower.

What did not help:

- **Asking Modal for a region near R2 or the server.** R2 takes about 4 s of a cold clip wherever the GPU is. An A10 in `ap` had not started after about 4 minutes, and Modal charges 1.15 times as much for it.
- **Sending requests through Modal's Mumbai entry point** in place of Virginia: 1.8 to 2.3 s on top of the work from a Mac in Pakistan, either way.
- **Larger batches on the GPU**: 5.3 ms a frame at 8 together, 6.1 at 1.

TensorRT should be faster on NVIDIA GPUs, and was not tried because it is a new package. Before the last run the script opened its connection to Modal and read the GPU's memory inside the time it measured. That added about 1 s, and it is out of the tuned numbers only.

**One model at a time on the GPU.** Running ONNX Runtime from several threads stopped with a cuDNN error on Colab's T4. Modal never showed it. S-73 has to hold a lock around the model.

Encoder settings. SSIM compares the picture with the source, and 1 is identical.

| Encoder | Setting | Frames a second | Mbit/s | SSIM |
|---|---|---:|---:|---:|
| `hevc_nvenc`, A10 | p1, quality 24 | 429 | 10.1 | 0.982 |
| | p1, quality 28 | 434 | 9.0 | 0.980 |
| | p1, quality 32 | 446 | 5.6 | 0.971 |
| | p4, quality 28 | 255 | 6.9 | 0.978 |
| | p6, quality 28 | 130 | 6.8 | 0.978 |
| `libx265`, server | ultrafast, CRF 24 | 27.7 | 6.4 | 0.972 |
| | ultrafast, CRF 28 | 32.5 | 3.7 | 0.962 |
| | superfast, CRF 24 | 17.3 | 6.8 | 0.975 |
| | veryfast, CRF 24 | 13.1 | 7.0 | 0.977 |
| | veryfast, CRF 28 | 15.9 | 3.9 | 0.969 |
| | fast, CRF 24 | 11.3 | 7.0 | 0.978 |

`buffalo_l` at 640 finds the doorway's faces in 6.0 s on the A10 against 9.8 s, and misses more of them (section 5.4).

The profiles, the batches, the region trials and the face checks are not in `bench/results/`. The runs in both tables of section 5.6 are.

### 5.8 Looking at every Kth frame, and following a box, 2027-01-03 (S-68, for S-73 and S-74)

Of the faces found when looking at every frame, how many were inside the blur when looking at every Kth frame. Mac, 5 s of each clip, 152 and 2,617 faces. CSRT follows each new face back to the frame where it entered. The other way moves the face in a straight line, which costs nothing. Not in `bench/results/`.

| K | Doorway, CSRT | Doorway, straight line | Crowd, CSRT | Crowd, straight line |
|---:|---:|---:|---:|---:|
| 1 | 100% | 100% | 100% | 100% |
| 2 | 100% | 100% | 98.4% | 97.7% |
| 3 | 97.4% | 97.4% | 96.0% | 94.3% |
| 5 | 97.4% | 97.4% | 92.9% | 85.8% |
| 10 | 95.4% | 88.2% | 89.4% | 73.3% |

**The server should look at every frame, K = 1.** It leaves no gap for a face to show in, and it is faster in a crowd: 108 s. K = 5 took 255 s before the detector was tuned, and 241 s of that was following new faces back. D-193 has the CPU look at every Kth frame, so S-73 has that to settle.

Following one box for S-74:

| Tracker | Machine | Frames a second | Whole clip | Memory |
|---|---|---:|---:|---|
| SAM 2.1 tiny | Modal A10 | 28.3 | 133 s for 60 s | 1.9 GB on the GPU, 23 GB in main memory |
| SAM 2.1 small | Modal A10 | 25.9 | 140 s for 60 s | 1.9 GB on the GPU, 23 GB in main memory |
| CSRT at half size | Dev server | 54.2 | 36.7 s for 60 s | not measured |
| CSRT at half size | M1 Air | 71.0 | 2.4 s for 5 s | not measured |

Half of SAM 2's time, 66 s, is loading the frames before it starts. All 1,800 frames fit in main memory, so the clip was not split.

### 5.9 A 60 s clip over mobile data, 2027-01-03 (S-68, for S-70)

No upload finished. A Redmi Note 10 Pro on Jazz LTE sent a 3 MB file at 1.5 Mbit/s. The full 128 MB clip had sent about 55 MB after 8 min 20 s, its speed was falling, and Ukasha stopped it. So nobody knows how often one PUT fails. At those speeds the clip needs 11 to 20 minutes in one request, and a drop at the end starts it again from zero. **Multipart is the recommendation for S-70**, as a judgement and not as a measurement.

## 6. The server's CPU credits

The VM may use 1.2 of its 4 vCPUs all the time. Anything above that spends credits.

| What | Result | Date | Source |
|---|---|---|---|
| Credits after a start | about 117 to 122 | 2026-11-13, 2026-11-18 | D-165, D-196 |
| Credits before that restart | 171.89, so stopping the VM loses the saved ones | 2026-11-18 | D-165 |
| All 4 vCPUs busy, from a fresh start | 43 minutes until it slows down | 2026-11-13 | November audit |
| A busy thread once the credits are gone | 3.1 to 3.6 times slower | 2026-11-13 | November audit |
| Steal time while slowed down | 0 in all 387 samples, so it never shows the problem | 2026-11-13 | November audit |
| A client that goes silent | held its database lock for 480 s, through the SSH tunnel | 2026-11-12 | D-194 |

## 7. Builds, CI and tools

### 7.1 Builds on the 8 GB M1 Air, 2026-12-22 and 23 (D-204)

| Build | Before | After |
|---|---:|---:|
| Android test build, new checkout, empty compiler cache | 10 to 20 min | 4 min 33 s |
| Android test build, new checkout, full compiler cache | 10 to 20 min | 35 s |
| Android test build that was saved earlier | 10 to 20 min | 1.3 s |
| Installing the test app on the Pixel, nothing native changed | 10 to 20 min | 6.8 s |
| iOS test build, new checkout, empty compiler cache | 7 to 10 min | 7 min 18 s |
| iOS test build, same checkout with its build files deleted, full compiler cache | 7 to 10 min | 2 min 6 s |

Installing the pods took 2 min 5 s of the first iOS build and 42 s of the second. Xcode took 5 min 2 s and 1 min 16 s, and the second took all 726 C, C++ and Objective-C files from the cache. Neither time includes installing the app on the simulator. An iOS build in another worktree gets nothing from the compiler cache, because Xcode names its output folder after the checkout's path and that path is in every compile command.

### 7.2 Screen capture (D-204)

| Platform | Before | After, 2026-12-22 |
|---|---:|---:|
| iOS simulator | 318 screens in about 8 min, 73 of them copies | 294 in 6 min 10 s |
| Pixel 7 Pro | 318 screens in 48 min 37 s | 294 in 7 min 37 s |

### 7.3 CI

A whole run took 116 to 180 s before D-204, and 107 to 115 s after it with empty caches. These are the jobs of the run on `main` for `10f8dff`, 2026-12-23:

| Job | Time | Tests passed |
|---|---:|---:|
| Release bundle | 80 s | - |
| RLS and worker SQL | 77 s | 206 and 54 |
| Docs, lint, typecheck, API tests | 54 s | 1,590 API, 94 script, 46 capture |
| App tests, part 1 | 50 s | 668 |
| App tests, part 2 | 45 s | 716 |
| Bench and load test scripts | 35 s | 66 |
| Worker | 25 s | 282 |

### 7.4 Bench tools on the Pixel

Reading the screen with `uiautomator dump` takes about 2.3 s, so no measured step does it. A tap through Maestro takes about 7.5 s, so the bench taps with `adb shell input`.

## 8. Agents and the docs tool

| What | Result | Date | Source |
|---|---|---|---|
| Fetching the docs for all 41 slices with `doc slice` | 91,000 tokens, 43 calls | 2026-09-21 | D-80 |
| The same, fetching only the cited sections by hand | 89,000 tokens, 105 calls | 2026-09-21 | D-80 |
| The same, by listing headings first | 180,000 tokens, 313 calls | 2026-09-21 | D-80 |
| Runs of `doc.mjs` by agents | 542 | 20 November to 22 December 2026 | D-204 |
| Longest open slice briefs, before and after trimming | 31,000 to 39,000, then 18,000 to 28,000 characters | 2026-12-22 | D-204 |
| Median length of an agent's reply | 481 words | December 2026 | D-200 |

The token counts for the slice auditor and verifier, two agents D-205 removed, are in git history: `git show 4768579:docs/EngineeringHandbook.md`, §18.8.

## 9. Not measured yet

| What | Who measures it |
|---|---|
| Match and Unknown thresholds. The values in arch §6 are provisional and must not be quoted as measured (D-182) | S-26, on the team's photos |
| 25,000 phones | S-82, on the machines S-61 rents from 5 May 2027 (D-218) |
| Faces found on photos a person has labelled | No slice owns it |
| Cold start and frames on a real iPhone | The team has no iPhone |
| How often a 60 s clip's upload fails over mobile data, a real 60 s Pixel clip's size, and video on Modal's L4 and on an M1 Pro | No slice owns it. S-70 picks the upload method |

**The November audit** is `report-2026-11.md` with one report per topic. It is on Ukasha's Mac and not in git, so this page holds the only copy the team can read of its numbers.
