# Device test checklists

Reusable manual test checklists for MomentLens, produced by S-37 and run in S-38 (`Manual test pass 1`) and S-84 (`Final fixes and test pass 2`). One checklist exists for each test device:

- [pixel-7-pro.md](pixel-7-pro.md): primary functional Android phone. Runs every functional check, Maestro smoke, screen catalog capture, and Android baseline metrics.
- [redmi-note-10-pro.md](redmi-note-10-pro.md): slowest Android phone on the team and the performance gate for every app metric in D-188 and D-196. Runs the Android functional checks plus gated performance and low-end stress checks.
- [ios-simulator.md](ios-simulator.md): iOS 27 simulator in Xcode. Runs browsing, auth, joining, album, viewer, Do Not Publish viewer checks, dark mode, screen catalog capture, Maestro smoke without capture, and indicative cold start. Camera, live GPS, background upload, haptics, and iOS push are marked `n/a` per D-189.

Every checklist uses the same check IDs in the same order (`AUTO`, `FLOW`, `JOIN`, `LOC`, `SUB`, `UPL`, `DNP`, `EVT`, `PERF`, `DOD`) so a reviewer can compare Pixel 7 Pro, Redmi Note 10 Pro, and iOS 27 simulator results side by side.

## How to run a pass

1. Copy the template for your device into `tests/passes/<YYYY-MM-DD>-<device>.md` (for example `tests/passes/2026-12-20-pixel-7-pro.md`). Never write pass results into `tests/checklists/`.
2. Create a matching folder `tests/passes/<YYYY-MM-DD>-<device>/` for local screen recordings if your pass captures any. Raw `.mp4` and `.mov` files under `tests/passes/` are gitignored to avoid repository bloat; attach each recording to the slice issue or failure issue on GitHub and link the attachment URL in the `Recording` column. Keep recordings small and never upload real bystanders' photos to public issues without consent.
3. Ask the developer before starting the Azure dev VM (hb §13.4). Once started, wait until `GET https://api.momentlens.me/health` returns `200` (check every 15 seconds for up to 3 minutes) before running any network check. Deallocate the VM when the pass finishes.
4. Fill the pass header (device, OS or runtime, tested `main` commit hash, app variant and build fingerprint, tester login, date).
5. Work through every row and record `Device`, `Build`, `Date`, `Result` (`pass`, `fail`, or `n/a` with a short reason), and `Recording`.
6. Open one GitHub issue per failed check, citing the check ID, device, commit, app variant, and recording path.

## Recording and completion rules (D-189)

- **A check with no row did not run.** Do not delete rows or leave `Result` blank. If a check cannot run on a device, keep the row and write `n/a` with the reason.
- **Every failed check gets a screen recording**, saved locally under `tests/passes/<YYYY-MM-DD>-<device>/<CHECK-ID>.mp4` (or `.mov`), attached to the failure issue on GitHub, and linked in the `Recording` column.
- **Every `[RECORD]` privacy check gets a screen recording, pass or fail.** This covers Do Not Publish, reference photos, blur regions, the self-visible marker, unprocessed-photo visibility, logout cache clearing, and who sees which image variant.
- Rows marked `(beyond spec §5)` test rules from other docs (`spec §4.17`, `arch §4.1`, `apps/mobile/AGENTS.md`) or ask the tester to observe and record current behavior where `spec §5` is silent.

## App variant matrix (hb §13.1, D-196, D-198, D-201)

Switch variants cleanly: `android/` and `ios/` hold one generated variant at a time, so changing `APP_VARIANT` requires `expo prebuild --clean` with the new variables (hb §13.1). The `android:test` and `ios:test` scripts run it for you.

| Variant | App ID / scheme | How to build | Firebase | Use for |
|---|---|---|---|---|
| `test` | `me.momentlens.app.test` / `momentlens-test` | `pnpm --filter mobile android:test` or `pnpm --filter mobile ios:test` (serves JS from Metro) | Off | `e2e/setup.mjs` Maestro smoke, `e2e/capture.mjs` screen catalog (54 entries in `apps/mobile/src/features/catalog/entries.ts`), and manual live flows that do not need Android push |
| `bench` | `me.momentlens.app.bench` | `cd apps/mobile && APP_VARIANT=bench EXPO_PUBLIC_BENCH=1 SENTRY_DISABLE_AUTO_UPLOAD=true pnpm exec expo run:android --variant release` | Off | `bench/app-android.mjs` Perfetto runs on Pixel 7 Pro and Redmi Note 10 Pro (D-196) |
| `real` | `me.momentlens.app` / `momentlens` | `pnpm --filter mobile android` or `pnpm --filter mobile ios` (dev build), or `eas build --profile preview --platform android` (phase-gate APK, D-201) | On (Android) | Android push notification checks (`EVT-01`, `EVT-02`, `EVT-04`), phase-gate preview APK install (`DOD-10`), and any live check requiring Firebase |

Notes on prerequisites:

- `e2e/capture.mjs` reads in-memory fixtures from the screen catalog (`apps/mobile/src/features/catalog/entries.ts`, 54 entries). It needs Metro running and needs no dev server.
- `e2e/setup.mjs` (`e2e/smoke.yaml`), `bench/app-android.mjs`, `bench/app-ios-sim.mjs`, and all manual live rows need the dev server and worker running.
- Stop Maestro (`dev.mobile.maestro`) before running `bench/app-android.mjs`, because Maestro holds Android's single UI automation connection and breaks `uiautomator dump` (`bench/README.md`). `bench/app-android.mjs` stops it automatically.

## Automated smoke vs manual flows (hb §11.2, D-198)

`e2e/smoke.yaml` runs one end-to-end path on `me.momentlens.app.test`: clear app state, sign in as the platform's e2e Guest, join a fresh `E2E Smoke` event by 6-character code, capture one photo on Android, and wait up to 60 seconds for the tile to appear on Home (skipping capture on the iOS simulator).

Three flows moved out of Maestro under D-198 live in every device checklist under `FLOW-01` to `FLOW-03`:

- `FLOW-01`: Account sign-up and consent.
- `FLOW-02` (`[RECORD]`): Do Not Publish face blurred for a second viewer while remaining visible with the self-visible marker to the subject.
- `FLOW-03`: Photos held in the local queue while location permission is denied, released after a live Venue QR scan (Android physical phones; `n/a` on iOS simulator).

## Check groups

| Prefix | Area | Rows | `[RECORD]` rows | Primary sources |
|---|---|---|---|---|
| `AUTO` | Smoke flow, screen catalog, metric runner | 3 | 0 | `D-188`, `D-196`, `D-198`, `hb §11.2` |
| `FLOW` | Flows moved from Maestro | 3 | 1 | `D-189`, `D-198`, `hb §11.2` |
| `JOIN` | Joining, invites, removal, blocks, guest cap | 5 | 0 | `spec §5.1`, `spec §4.17` |
| `LOC` | Location verification, Venue QR, Force Verify | 9 | 0 | `spec §5.2`, `D-156`, `D-157` |
| `SUB` | Sub-event timing, gaps, overlaps, caps | 4 | 0 | `spec §5.3`, `spec §4.17`, `D-136` |
| `UPL` | Upload pipeline, queue, deletion, album state, caps | 18 | 1 | `spec §5.4`, `spec §4.17`, `arch §4.1`, `D-158` |
| `DNP` | Do Not Publish, references, blur regions, cache | 15 | 15 | `spec §5.5`, `D-129`, `D-141`, `apps/mobile/AGENTS.md` |
| `EVT` | Event delete, archive, push, service outage | 5 | 0 | `spec §5.6`, `D-185`, `D-187`, `D-161` |
| `PERF` | Cold start, touch latency, jank, burst, memory, report | 6 | 0 | `D-188`, `D-189`, `D-196` |
| `DOD` | Shared Definition of done and gate checks | 11 | 1 | `slices:definition-of-done`, `D-201` |

Total: 79 checks per device, 18 marked `[RECORD]`.

## Root invariants coverage map

Every root invariant from `AGENTS.md` maps to explicit checks in the checklists so S-38 and S-84 verify all 14:

| Invariant | Summary | Covered by |
|---|---|---|
| 1 | `processed_at` written last; unprocessed photo stays only in My Media | `AUTO-01`, `FLOW-02`, `UPL-04`, `DNP-12`, `EVT-05` |
| 2 | Worker writes carry `variant_version`; cache key includes it; logout clears cache | `FLOW-02`, `DNP-08`, `DNP-14`, `DNP-15` |
| 3 | Server chooses image variant; presigned URLs only, no raw bucket URL | `FLOW-02`, `DOD-08` |
| 4 | Do Not Publish is a read-time predicate keyed to the viewer | `FLOW-02`, `DNP-04`, `DNP-11` |
| 5 | Media bytes never pass through Express; direct PUT/GET to R2 | `UPL-18` |
| 6 | Stored manual blur regions persist across every regeneration | `DNP-10` |
| 7 | Dedup hash is SHA-256 over uploaded bytes after EXIF strip and JPEG encode | `UPL-01`, `UPL-13` |
| 8 | Do Not Publish activation needs an accepted reference; last reference delete blocked | `FLOW-02`, `DNP-01`, `DNP-02` |
| 9 | No client resize under 4096px; one uniform upload pipeline across roles | `UPL-05`, `UPL-06` |
| 10 | Reprocessing compares stored embeddings and never re-runs detection | `DNP-08` |
| 11 | N Do Not Publish subjects produce N+1 files and thumbnails, not 2^N | `DNP-08` |
| 12 | Single R2 key builder per family | `DOD-08`, `DOD-09` |
| 13 | Client thumbnail is unblurred and never served once Do Not Publish or blur applies | `FLOW-02`, `DNP-07`, `DNP-08` |
| 14 | RLS denies all except `SELECT` on `media` and `event`; mobile uses API, not direct table reads | `DOD-06` |
