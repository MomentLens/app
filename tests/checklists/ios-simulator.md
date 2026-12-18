# Manual test checklist: iOS 27 simulator

iOS simulator checklist (D-189, D-196, D-199). No real iPhone or paid Apple Developer account exists before demo day, so iOS is verified on the pinned Xcode 27 / iOS 27 simulator with screen recordings. On demo day, the borrowed iPhone shows browsing (Events, album, viewer, menus) via `momentlens://` links; live camera, GPS, upload, Do Not Publish capture, and push run on Android (D-189). Copy this file to `tests/passes/<YYYY-MM-DD>-ios-simulator.md` before running a pass. Keep every row; rows unsupported by the simulator are pre-marked `n/a` with their D-189 reason. Save screen recordings for every failure and for every `[RECORD]` privacy check (pass or fail) in `tests/passes/<YYYY-MM-DD>-ios-simulator/`.

## Pass metadata

- **Device:** iOS 27 simulator (`<simulator model, for example iPhone 17>`)
- **Xcode / iOS runtime:** `<fill from xcodebuild -version and xcrun simctl list>`
- **Tested commit (`main`):** `<7-char SHA>`
- **App builds tested:** `test` (`me.momentlens.app.test`), `real` (`me.momentlens.app`)
- **Dev server `/health`:** `<200 + timestamp>`
- **Tester:** `<GitHub login>`
- **Pass date:** `<YYYY-MM-DD>`
- **Recordings folder:** `tests/passes/<YYYY-MM-DD>-ios-simulator/`

## A. Automated smoke, catalog, and metrics

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| AUTO-01 | Run `SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform ios` (`e2e/smoke.yaml` with `SKIP_CAPTURE=true`): clears state, signs in (`login.email`, `login.password`, `login.log-in`), joins fresh `E2E Smoke` event (`join-code.input`, `join-confirm.join-event`), and lands on Home; skips camera capture because the simulator has no camera (`D-189`, `D-198`). | `test` | | | | | on fail |
| AUTO-02 | Run `node e2e/capture.mjs --platform ios` against Metro: all 54 entries in `apps/mobile/src/features/catalog/entries.ts` render in light and dark themes across states and roles with zero tap-target failures under 44pt (`D-198`, `hb §15`). | `test` | | | | | on fail |
| AUTO-03 | Run `node bench/app-ios-sim.mjs` against the dev server: records indicative cold start JSON in `bench/results/` with no URL, JWT, or R2 signature (never gates per `D-196`). | `test` or `real` | | | | | on fail |

## B. Flows moved from Maestro (D-198, hb §11.2)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| FLOW-01 | Sign-up flow: from Login tap `login.create-account`, fill `signup.full-name`, `signup.email`, `signup.password`, optionally pick `signup.photo` from simulator library, tap `signup.create-account`, accept consent (`consent.agree-and-continue`), land on Events (`events.create-event`). Confirm the new account sees no other users' events (`D-198`). | `test` or `real` | | | | | on fail |
| FLOW-02 | `[RECORD]` Do Not Publish blurred for a second viewer (gallery upload or pre-uploaded event photo): Account A adds a solo reference photo via gallery (`event.preferences`, `event-preferences.reference-photos`, `reference-photos.add`), waits for `reference-photos.ready`, turns on Do Not Publish (`event-preferences.do-not-publish`, `dnp.understand`, `dnp.turn-on-do-not`). View a photo containing Account A's face (uploaded from Android or simulator gallery). Verify Account A sees their unblurred face with the static lock badge and "Your face here is visible only to you." in photo viewer; Account B sees Account A blurred in both the album thumbnail (`album.photo-*`) and full viewer, and sees Account A's name-initial placeholder instead of profile photo; URLs are presigned only (`D-189`, `D-198`, invariants 1, 2, 3, 4, 8, 13). | `test` or `real` | | | | | required |
| FLOW-03 | Queue held while location permission is denied until Venue QR scan: unsupported on iOS simulator (no camera or live GPS, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera or live GPS per D-189) | n/a |

## C. Joining and access (spec §5.1)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| JOIN-01 | Open a revoked, deleted-event, or archived-event invite via `momentlens-test://` or `momentlens://` (`xcrun simctl openurl booted ...`) or short code: clean error screen (`join-error.back`, `join-error.join-with-a-code`) shows "This link has expired or been revoked. Contact the event organizer." (`spec §5.1`, `D-189`). | `test` or `real` | | | | | on fail |
| JOIN-02 | Remove an active member (`attendee-sheet.remove-from-event`), then open a live invite link or code on simulator: they join again, landing active under auto approval or on `join-pending` (`join-pending.cancel-request`) under manual approval (`spec §5.1`, `D-102`). | `test` or `real` | | | | | on fail |
| JOIN-03 | Block a member (`attendee-sheet.block`), then open a live invite link or code on simulator: they land on Join Blocked (`join-blocked.back`) stating they were blocked (`spec §5.1`, `D-102`, `D-115`). | `test` or `real` | | | | | on fail |
| JOIN-04 | Negative access checks (beyond `spec §5.1`; observe current behavior): submit an invalid 6-character code (`join-code.input`, `join-code.continue`), open a live invite while already active, and open an event deep link as a non-member or pending user (`no-access.back-to-events`). Record exact behavior. | `test` or `real` | | | | | on fail |
| JOIN-05 | Negative capacity check (beyond `spec §5.1`; `spec §4.17`): at 150 active Guests (Admin and Photographers excluded), admitting a 151st Guest or converting a Photographer to Guest (`attendee-sheet.role`) is refused with 422 `event_full` and leaves role unchanged (`D-102`, `D-143`). | `test` or `real` | | | | | on fail |

## D. Location verification (spec §5.2)

Live GPS and camera QR scanning are unsupported on the iOS simulator (`D-189`). Simulator verifies My Media banner rendering, Force Verify release via gallery import, and Admin manual check-in error handling.

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| LOC-01 | Unverified Guest imports a gallery photo (`my-media.add-media`) during an In Progress sub-event, then after it ends: upload stays queued; My Media banner shows `queue-banner.scan.scan-venue-qr` while In Progress and "Ask the organizer to check you in." once ended (`spec §5.2`, `D-131`, `D-133`). | `test` or `real` | | | | | on fail |
| LOC-02 | Offline Venue QR scan: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| LOC-03 | Wrong-event Venue QR scan: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| LOC-04 | Regenerated Venue QR vs offline scan: camera scan unsupported on iOS simulator (`D-189`). Verify Admin can open Venue QR (`venue-qr-section.preview-and-print`) and tap `venue-qr.replace-venue-code` cleanly, then note offline scan portion `n/a`. | `test` or `real` | | | | | on fail |
| LOC-05 | Retry finishes while a newer Venue QR scan is stored: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| LOC-06 | Camera access failure on Venue QR scanner: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| LOC-07 | Admin taps Force Verify (`attendees.person-<userId>`, `attendee-sheet.check-in-manually`) or Guest verifies on an Android phone: simulator learns of verification on foreground, reconnect, or pull-to-refresh and releases covered gallery-queued photos (`spec §5.2`, `D-157`). | `test` or `real` | | | | | on fail |
| LOC-08 | Manual check-in with stale membership version or uncertain network response: stale version returns 409 `membership_changed` (prompting `attendee-sheet.refresh-attendees`); uncertain response refetches Attendees instead of blind retry; valid repeat preserves first server timestamp (`spec §5.2`, `D-143`, `D-157`). | `test` or `real` | | | | | on fail |
| LOC-09 | Guest never verifies: gallery-queued photos remain indefinitely in My Media with clock badge, are never uploaded, and can be deleted locally (`my-media.menu`) (`spec §5.2`). | `test` or `real` | | | | | on fail |

## E. Sub-event timing (spec §5.3)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| SUB-01 | Sub-event runs past its scheduled end: it completes on schedule and hides `my-media.camera` unless Admin delays it (`live-card.delay` or `sub-event-detail.delay` -> `delay-sheet.delay`); gallery import via `my-media.add-media` still adds photos to it (`spec §5.3`). | `test` or `real` | | | | | on fail |
| SUB-02 | Gap between sub-events inside the event's span (none In Progress): `my-media.camera` is hidden, My Media states when capture opens next, and `my-media.add-media` into any sub-event section still works (`spec §5.3`, `D-136`). | `test` or `real` | | | | | on fail |
| SUB-03 | Overlapping sub-events camera capture tag: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| SUB-04 | Schedule limits (beyond `spec §5.3`; `spec §4.17`, `D-88`): adding a 16th sub-event (`schedule.add-sub-event`) or pushing total duration past 14 days (336 hours) via add, edit, or delay is refused. (Live Capture boundary `n/a` on simulator.) | `test` or `real` | | | | | on fail |

## F. Uploads and the queue (spec §5.4)

Where applicable on the iOS simulator, queue rows use gallery imports (`my-media.add-media`) from simulator Photos rather than the camera.

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| UPL-01 | Exact duplicate photo (identical SHA-256 of post-Stage-1 bytes) imported again via `my-media.add-media`: silently rejected before any file transfer, with no prompt (`spec §5.4`, invariant 7). | `test` or `real` | | | | | on fail |
| UPL-02 | Uploader or Admin deletes a published photo (`photo-viewer.delete`): iOS destructive ActionSheet (`Delete Photo` / `Cancel`) confirms with no Undo, photo leaves every album at once, and worker removes its files (`spec §5.4`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-03 | Negative role check: another Guest or a Photographer opens someone else's photo (or calls delete directly): app shows no `photo-viewer.delete`, and API returns 403 (`spec §5.4`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-04 | `[RECORD]` Gallery upload completed while worker has not finished processing (`processed_at` null): photo appears only to its uploader in My Media with a spinner badge, never in the shared Home album until processing completes (`spec §5.4`, invariant 1). | `test` or `real` | | | | | required |
| UPL-05 | Photographer imports via `my-media.add-media` outside sub-event hours: upload proceeds with no location gate through the same single client pipeline as Guests (`spec §5.4`, invariant 9). | `test` or `real` | | | | | on fail |
| UPL-06 | Import a photo larger than 4096px on its longest edge via `my-media.add-media` and one at or under 4096px: the >4096px photo resizes to 4096px client-side; the <=4096px photo is not downscaled; both strip EXIF and encode as JPEG 0.9 (`spec §5.4`, invariant 9, `D-58`, `D-146`). | `test` or `real` | | | | | on fail |
| UPL-07 | Photographer imports after their sub-event has ended while the event album is still open: upload succeeds normally (`spec §5.4`). | `test` or `real` | | | | | on fail |
| UPL-08 | Admin closes the album (`status-card.album-open`): confirm dialog names any Photographer with zero uploads; after closing, `my-media.add-media` adds nothing for Photographer, Guest, and Admin alike; Home (`album-banner.album-open`) and My Media show closed-album banners; direct pre-flight rejects (`spec §5.4`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-09 | Album closes while gallery-imported photos sit in the local queue: items move to `waiting_album`, stay on simulator, and upload once the Admin reopens the album (`spec §5.4`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-10 | Album closes after a gallery upload passes pre-flight: its PUT completes and it publishes, unless a PUT fails, which sends it back to pre-flight where it waits for album reopen (`spec §5.4`, `D-146`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-11 | Photo with older capture time reaches the server later: it sorts in Home by capture time, below newer photos (`spec §5.4`, `D-147`). | `test` or `real` | | | | | on fail |
| UPL-12 | Re-upload a photo that was previously deleted from the album: uploads as a new photo with new files, a fresh face pass, and none of the old blur regions or flags (`spec §5.4`, `D-96`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-13 | Two Guest accounts on this same simulator upload the exact same photo and one terminates mid-upload: the other is not blocked, whoever completes first wins, and the second is treated as a duplicate (`spec §5.4`, `D-96`, `D-146`, invariant 7). | `test` or `real` | | | | | on fail |
| UPL-14 | Event reaches 2,000-photo cap (counting non-deleted unfinished rows, excluding soft-deleted rows) with photos queued: queued items stay in My Media with "This event is full", never upload, and can be deleted locally (`spec §5.4`, `spec §4.17`, `arch §4.1`, `D-97`). Also check 50-unfinished-upload per-user cap (`arch §4.1`, `D-122`, beyond `spec §5`). | `test` or `real` | | | | | on fail |
| UPL-15 | Remove or block a user who has queued photos (`attendee-sheet.remove-from-event` or `attendee-sheet.block`): app shows Access Removed (`no-access.back-to-events`), and queued photos stay stopped until membership is active again (`spec §5.4`, `D-102`). | `test` or `real` | | | | | on fail |
| UPL-16 | Terminate simulator app mid-upload (`xcrun simctl terminate booted ...`): on relaunch, the SQLite queue resumes remaining items, and an item that passed pre-flight resumes on its existing row instead of failing as its own duplicate (`spec §5.4`, `D-82`). | `test` or `real` | | | | | on fail |
| UPL-17 | Background upload protection: unsupported on iOS simulator (`D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (background upload not tested on simulator per D-189) | n/a |
| UPL-18 | Direct-to-R2 transfer check (invariant 5): confirm gallery uploads PUT directly to presigned R2 URLs (zero media bytes through Express). Android IPv4-first module is Android-only (`n/a` on iOS, `apps/mobile/AGENTS.md`). | `test` or `real` | | | | | on fail |

## G. Do Not Publish and blur (spec §5.5, all `[RECORD]`)

All Do Not Publish and blur viewer/editor checks run on the iOS simulator using gallery uploads or photos already published from Android.

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| DNP-01 | `[RECORD]` User with no accepted reference in an event (zero uploaded, still `reference-photos.checking`, or rejected) opens `event-preferences.do-not-publish`: `dnp.turn-on-do-not` stays disabled and the screen links to `dnp.add-reference-photo` (`spec §5.5`, invariant 8). | `test` or `real` | | | | | required |
| DNP-02 | `[RECORD]` User with Do Not Publish active in an event tries to delete their last accepted reference (`reference-photos.photo-<id>`): deletion is refused with the reason (`spec §5.5`, invariant 8, `D-129`, `D-141`). | `test` or `real` | | | | | required |
| DNP-03 | `[RECORD]` Cross-event reference isolation: references added in Event A do not match faces or allow Do Not Publish activation in Event B (`spec §5.5`, `D-141`). | `test` or `real` | | | | | required |
| DNP-04 | `[RECORD]` Per-event Do Not Publish isolation: user has Do Not Publish on in Event A and off in Event B; Event A blurs their face and hides their profile photo for other viewers while Event B shows both normally (`spec §5.5`, `D-129`, invariant 4). | `test` or `real` | | | | | required |
| DNP-05 | `[RECORD]` Upload a reference photo with zero faces and one with multiple faces (`reference-photos.add`): both are rejected within seconds with reasons, including "Multiple faces detected. Please upload a solo photo where only your face is visible." (`spec §5.5`). Also verify uploading a 6th reference in one event is refused at the 5-reference cap (`spec §4.17`). | `test` or `real` | | | | | required |
| DNP-06 | `[RECORD]` Borderline Do Not Publish face match at upload: at or above threshold blurs automatically; below threshold stays unblurred with no human review queue entry, and a Guest or Admin can draw a manual blur region (`spec §5.5`). | `test` or `real` | | | | | required |
| DNP-07 | `[RECORD]` Missed Do Not Publish face gets a manual blur region: Guest or Admin taps `photo-viewer.blur`, drags a rectangle, taps `blur.blur` (close via `blur.leave`); blurs for everyone (including album thumbnail) once the worker finishes, and only its drawer or Admin can remove it; Photographer sees no `photo-viewer.blur` and gets 403 on direct API call (`spec §5.5`, `D-83`, `D-170`, invariant 13). | `test` or `real` | | | | | required |
| DNP-08 | `[RECORD]` Retroactive Do Not Publish on an event with published photos: activating Do Not Publish reprocesses existing event photos from stored embeddings (no re-detection), regenerates public file + each subject's file + all thumbnails (N+1 variants), and bumps `variant_version` so cached clients reload the blurred file (`spec §5.5`, invariants 2, 10, 11, 13). | `test` or `real` | | | | | required |
| DNP-09 | `[RECORD]` Guest draws a blur region over another person: blur applies after worker regeneration; Admin sees the entry in Review Queue (`manage-hub.review-queue`, `review-queue.entry-<mediaId>`) naming who drew it, and can remove (`blur-region-card.remove-blur`) or keep (`blur-region-card.keep`) it (`spec §5.5`). | `test` or `real` | | | | | required |
| DNP-10 | `[RECORD]` Reprocess a photo that already has a manual blur region (for example, another Guest activates Do Not Publish in that event): the manual blur region stays applied after regeneration (`spec §5.5`, invariant 6). | `test` or `real` | | | | | required |
| DNP-11 | `[RECORD]` Photo uploaded before a user activates Do Not Publish: asynchronous reprocess blurs their face for every other viewer while the subject sees the self-visible marker (`spec §5.5`, invariant 4). | `test` or `real` | | | | | required |
| DNP-12 | `[RECORD]` Reprocess or re-blur job keeps failing on a published photo: photo leaves the shared album until the job succeeds, and its uploader sees it as processing in My Media; stale unblurred files never stay published (`spec §5.5`, `D-108`, invariant 1). | `test` or `real` | | | | | required |
| DNP-13 | `[RECORD]` User with Do Not Publish active in Event A joins new Event B: Do Not Publish starts off in Event B with zero references; their face shows until they add a reference and turn it on in Event B, then earlier Event B photos reprocess (`spec §5.5`, `D-129`, `D-141`). | `test` or `real` | | | | | required |
| DNP-14 | `[RECORD]` Shared-device logout clears image cache (beyond `spec §5.5`; `apps/mobile/AGENTS.md`, invariant 2): Do Not Publish subject views their own unblurred photo, taps `account-settings.log-out`, and a second account signs in on the simulator and opens that photo; confirm disk cache was cleared and the second account sees only the blurred variant. | `test` or `real` | | | | | required |
| DNP-15 | `[RECORD]` Realtime `variant_version` update while a second viewer holds a photo open in full screen (beyond `spec §5.5`; observe current behavior): trigger retroactive Do Not Publish or a manual blur region while Account B has `photo-viewer` open, record what the viewer does, and confirm the pre-blur image does not persist. | `test` or `real` | | | | | required |

## H. Event lifecycle, push, and service errors (spec §5.6)

iOS push is unsupported without a paid Apple Developer account and is not demonstrated (`D-189`).

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| EVT-01 | Admin deletes an event mid-event (`manage-hub.event-settings`, `settings.delete-event`): Admin and active Guests keep a 14-day read-only window (listed under Past with end date, Home-only shell, downloads work via `photo-viewer.save` and `selection-bar.save`); Photographer gets 404 on every endpoint and the event disappears from their Events list. Push delivery is `n/a` on iOS (`spec §5.6`, `D-185`, `D-187`, `D-189`). | `test` or `real` | | | | | on fail |
| EVT-02 | Admin archives an event (`settings.archive-event`): iOS ActionSheet confirms archive is final and names the event; event moves to Past, invite links stop working, and `album_open` stays unchanged. Push delivery is `n/a` on iOS (`D-185`, `D-187`, `D-189`). | `test` or `real` | | | | | on fail |
| EVT-03 | Supabase containers stopped on dev server while API responds: after an API 500 or Auth 5xx, app checks `GET /health` and opens the "temporarily unavailable" screen (`unavailable.try-again`), and retry recovers once Supabase returns (`spec §5.6`, `D-161`, `D-163`). | `test` or `real` | | | | | on fail |
| EVT-04 | Remote push notifications on iOS: unsupported without a paid Apple Developer account (`D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no paid Apple Developer account for iOS push keys per D-189) | n/a |
| EVT-05 | Service outage observations (beyond `spec §5.6`; observe current behavior): verify app behavior when the worker is stopped (uploads stay processing in My Media, never publish unblurred to Home, invariant 1), when R2 is unreachable, and when the API is unreachable during login or browsing. | `test` or `real` | | | | | on fail |

## I. Performance metrics (indicative only, D-188, D-189, D-196)

iOS simulator numbers are recorded as indicative only and never gate a phase (`D-196`).

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| PERF-01 | Indicative cold start from `bench/app-ios-sim.mjs` recorded in `bench/results/` (`D-196`). | `test` or `real` | | | | | on fail |
| PERF-02 | Perfetto touch acknowledgement and touch to destination: Android-only harness (`D-196`). | `n/a` | iOS 27 simulator | n/a | | n/a (Perfetto harness is Android-only; iOS simulator never gates per D-196) | n/a |
| PERF-03 | Manual album scroll observation on the 200-photo bench album (FlashList v2 recycling, no duplicate sticky headers, smooth viewer zoom and swipe). Perfetto frame trace is Android-only (`D-196`, `apps/mobile/AGENTS.md`). | `test` or `real` | | | | | on fail |
| PERF-04 | Shutter to album single shot and 5-shot burst: unsupported on iOS simulator (no camera, `D-189`). | `n/a` | iOS 27 simulator | n/a | | n/a (no camera per D-189) | n/a |
| PERF-05 | Android memory and APK size: Android-only (`D-196`). | `n/a` | iOS 27 simulator | n/a | | n/a (Android APK/memory check; JS bundle checked in CI) | n/a |
| PERF-06 | Confirm `node bench/report.mjs` includes the indicative iOS simulator cold start without gating (`D-196`). | `test` or `real` | | | | | on fail |

## J. Shared Definition of done and demo-day browsing checks (slices:definition-of-done, D-189)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| DOD-01 | **Opens (`D-201`)**: installed build opens on the iOS 27 simulator, signs in with a test account (`login.email`, `login.password`, `login.log-in`), and loads Events with no crash. | `test` and `real` | | | | | on fail |
| DOD-02 | **States (`hb §15`)**: loading, empty, and error states render cleanly beside the happy path across Events, Home, My Media, Schedule, Manage, Photo Viewer, and Event Preferences. | `test` | | | | | on fail |
| DOD-03 | **Dark mode (`apps/mobile/AGENTS.md`)**: switch `account-settings.appearance` between Light and Dark and check iOS native bars, grouped sections, form sheets, Photo Viewer, and Event Preferences for hardcoded hex or contrast issues. | `test` or `real` | | | | | on fail |
| DOD-04 | **Device (`hb §10`, `D-189`)**: physical camera, live GPS, background upload, and haptics are not tested on simulator. | `n/a` | iOS 27 simulator | n/a | | n/a (no real iPhone before demo day per D-189) | n/a |
| DOD-05 | **Schema and contract**: `node scripts/verify.mjs all` passes on the tested `main` commit (schema, typecheck, lint, build, docs, format). | n/a (CI) | | | | | on fail |
| DOD-06 | **RLS and negative tests (invariant 14, `D-73`)**: CI is green on the tested `main` commit including `rls` (`pnpm --filter api test:rls`) and `worker-sql`; `apps/mobile` makes zero direct Supabase table queries. | n/a (CI) | | | | | on fail |
| DOD-07 | **Unit tests (`hb §11.2`)**: mobile (`jest-expo`), API (`jest`), and worker (`pytest`) test suites pass on the tested `main` commit. | n/a (CI) | | | | | on fail |
| DOD-08 | `[RECORD]` **Privacy and Sentry hygiene (`apps/mobile/AGENTS.md`, invariants 3, 12)**: confirm `Sentry.init` keeps `sendDefaultPii`, `attachScreenshot`, and `attachViewHierarchy` off with no replay integration; confirm `bench/results/` and logs hold no presigned URL, JWT, or raw bucket URL. | `test` or `real` | | | | | required |
| DOD-09 | **Architecture and docs match code (`D-75`, `D-188`)**: `pnpm docs:check` passes and `docs/ARCHITECTURE.md` matches live tables, columns, R2 keys, and worker job types. | n/a (repo) | | | | | on fail |
| DOD-10 | **Phase-gate preview APK (`D-201`)**: Android-only (`eas build --profile preview --platform android`). | `n/a` | iOS 27 simulator | n/a | | n/a (phase-gate preview build is Android APK only per D-201) | n/a |
| DOD-11 | **iOS demo-day browsing sign-off (`D-189`)**: verify Events list, Home album, sub-event chips (`album.chip-all`, `album.chip-more`), uploader/people filter (`uploader-sheet.filter`), Photo Viewer (`photo-viewer.close`, zoom/pan, blur notice), menus, and `momentlens://` invite link on iOS 27 simulator with screen recordings where required. | `test` and `real` | | | | | on fail |
