# Manual test checklist: Redmi Note 10 Pro

Performance-gate Android device for every app metric in D-188, D-189, and D-196. Copy this file to `tests/passes/<YYYY-MM-DD>-redmi-note-10-pro.md` before running a pass. Keep every row; a check with no row did not run. Save screen recordings for every failure and for every `[RECORD]` privacy check (pass or fail) in `tests/passes/<YYYY-MM-DD>-redmi-note-10-pro/`.

## Pass metadata

- **Device:** Redmi Note 10 Pro
- **Android version / build fingerprint:** `Redmi/sweet_global/sweet:13/TKQ1.221013.002/V14.0.2.0.TKFMIXM:user/release-keys`
- **Network:** `<WIFI or MOBILE[LTE]>`
- **Tested commit (`main`):** `d1f4ed4`
- **App builds tested:** `bench` (`me.momentlens.app.bench`), `test` (`me.momentlens.app.test`), `real` (`me.momentlens.app`)
- **Dev server `/health`:** `200 (2026-12-19T18:03:32Z)`
- **Tester:** `ukasha167`
- **Pass date:** `2026-12-19`
- **Recordings folder:** `tests/passes/2026-12-19-redmi-note-10-pro/`

## A. Automated smoke, catalog, and metrics

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| AUTO-01 | Run `SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform android` (`e2e/smoke.yaml`), or record `n/a (Maestro smoke gated on Pixel 7 Pro per D-198)` if run manually on Redmi via `FLOW-01`..`FLOW-03` and `UPL-*` (`D-198`, invariant 1). | `test` | | | | | on fail |
| AUTO-02 | Run `node e2e/capture.mjs --platform android` against Metro, or record `n/a (catalog capture gated on Pixel 7 Pro and iOS simulator per D-198)` if not run on Redmi (`D-198`, `hb §15`). | `test` | | | | | on fail |
| AUTO-03 | **Gate:** run `node bench/app-android.mjs --device "Redmi Note 10 Pro"` against the dev server: all 10 rounds complete, ART `-m verify` compile succeeds, and JSON writes cleanly to `bench/results/` with no URL, JWT, or R2 signature (`D-188`, `D-189`, `D-196`). | `bench` | | | | | on fail |

## B. Flows moved from Maestro (D-198, hb §11.2)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| FLOW-01 | Sign-up flow: from Login tap `login.create-account`, fill `signup.full-name`, `signup.email`, `signup.password`, optionally set `signup.photo`, tap `signup.create-account`, accept consent (`consent.agree-and-continue`), land on Events (`events.create-event`). Confirm the new account sees no other users' events (`D-198`). | `test` or `real` | | | | | on fail |
| FLOW-02 | `[RECORD]` Do Not Publish blurred for a second viewer: Account A adds a solo reference photo (`event.preferences`, `event-preferences.reference-photos`, `reference-photos.add`), waits for `reference-photos.ready`, turns on Do Not Publish (`event-preferences.do-not-publish`, `dnp.understand`, `dnp.turn-on-do-not`). Upload a photo with Account A and another person. Verify Account A sees their unblurred face with the static lock badge and "Your face here is visible only to you." in photo viewer; Account B sees Account A blurred in both the album thumbnail (`album.photo-*`) and full viewer, and sees Account A's name-initial placeholder instead of profile photo; URLs are presigned only (`D-189`, `D-198`, invariants 1, 2, 3, 4, 8, 13). | `test` or `real` | | | | | required |
| FLOW-03 | Queue held while location permission is denied until Venue QR scan: deny location permission for the Guest account, open an In Progress sub-event, capture a Public photo (`my-media.camera`, `capture.shutter`). Confirm it stays in `waiting_verification` with a clock badge, stays off Home, and My Media shows `queue-banner.location.turn-on-location` and `queue-banner.scan.scan-venue-qr`. Tap `queue-banner.scan.scan-venue-qr`, scan the event's live Venue QR (`scan-result.done`), and confirm the queued photo releases, uploads, and publishes to Home (`spec §5.2`, `D-131`, `D-156`, `D-198`). | `test` or `real` | | | | | on fail |

## C. Joining and access (spec §5.1)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| JOIN-01 | Open an invite link or code that was revoked (`invite.revoke-regenerate`) or belongs to a deleted or archived event: clean error screen (`join-error.back`, `join-error.join-with-a-code`) shows "This link has expired or been revoked. Contact the event organizer." (`spec §5.1`). | `test` or `real` | | | | | on fail |
| JOIN-02 | Remove an active member (`attendee-sheet.remove-from-event`), then have them open a live invite link or code: they join again, landing active under auto approval or on `join-pending` (`join-pending.cancel-request`) under manual approval (`spec §5.1`, `D-102`). | `test` or `real` | | | | | on fail |
| JOIN-03 | Block a member (`attendee-sheet.block`), then have them open a live invite link or code: they land on Join Blocked (`join-blocked.back`) stating they were blocked (`spec §5.1`, `D-102`, `D-115`). | `test` or `real` | | | | | on fail |
| JOIN-04 | Negative access checks (beyond `spec §5.1`; observe current behavior): submit an invalid 6-character code (`join-code.input`, `join-code.continue`), open a live invite while already active in the event, and open an event deep link as a non-member or pending user (`no-access.back-to-events`). Record exact behavior. | `test` or `real` | | | | | on fail |
| JOIN-05 | Negative capacity check (beyond `spec §5.1`; `spec §4.17`): at 150 active Guests (Admin and Photographers excluded), admitting a 151st Guest or converting a Photographer to Guest (`attendee-sheet.role`) is refused with 422 `event_full` and leaves role unchanged (`D-102`, `D-143`). | `test` or `real` | Redmi / API (`d1f4ed4`) | `d1f4ed4` | 2026-12-19 | pass (verified via seeded 150-Guest fixture per read-back: 151st Guest -> 422 `event_full`, Photographer->Guest -> 422 `event_full`, role stayed `photographer`) | n/a |

## D. Location verification (spec §5.2)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| LOC-01 | Unverified Guest captures a photo during an In Progress sub-event, then waits until the sub-event ends: upload does not proceed; My Media banner shows `queue-banner.scan.scan-venue-qr` while In Progress and switches to "Ask the organizer to check you in." once ended (`spec §5.2`, `D-131`, `D-133`). | `test` or `real` | | | | | on fail |
| LOC-02 | Guest scans the event's Venue QR while offline: scan saves locally ("Check-in saved"), survives force-kill and reopen before network return, sends the saved snapshot on the next pre-flight once online, stays local if no photo is queued, and server decides check-in (`spec §5.2`, `D-156`). | `test` or `real` | | | | | on fail |
| LOC-03 | Guest scans a Venue QR from another event: scanner states the code belongs to another event and records nothing (`spec §5.2`, `D-131`). | `test` or `real` | | | | | on fail |
| LOC-04 | Admin regenerates the Venue QR (`venue-qr.replace-venue-code`) before a Guest submits a previously saved offline scan: old secret grants no new check-in, already-verified Guests keep their check-in, and the Guest must scan the new QR or receive manual check-in (`spec §5.2`, `D-156`). | `test` or `real` | | | | | on fail |
| LOC-05 | Retry finishes while a newer Venue QR scan is stored locally: only the submitted snapshot is consumed after a server answer reaching upload pre-flight; the newer stored scan stays intact (`spec §5.2`, `D-156`). | `test` or `real` | | | | | on fail |
| LOC-06 | Deny camera permission on Venue QR scanner (`scan-venue.camera-permission`) or trigger scan storage failure: no scan success is reported, queued photos remain intact, and retry or Settings access is offered (`spec §5.2`, `D-156`). | `test` or `real` | | | | | on fail |
| LOC-07 | Admin taps Force Verify (`attendees.person-<userId>`, `attendee-sheet.check-in-manually`) or Guest verifies on a second device: Guest's phone learns of verification on foreground, reconnect, or pull-to-refresh and releases every covered queued photo (`spec §5.2`, `D-157`). | `test` or `real` | | | | | on fail |
| LOC-08 | Manual check-in with stale membership version or uncertain network response: stale version returns 409 `membership_changed` (prompting `attendee-sheet.refresh-attendees`); uncertain response refetches Attendees instead of blind retry; valid repeat preserves first server timestamp (`spec §5.2`, `D-143`, `D-157`). | `test` or `real` | | | | | on fail |
| LOC-09 | Guest never verifies: queued photos remain indefinitely in My Media with clock badge, are never lost or uploaded, and can be deleted locally (`my-media.menu`) (`spec §5.2`). | `test` or `real` | | | | | on fail |

## E. Sub-event timing (spec §5.3)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| SUB-01 | Sub-event runs past its scheduled end: it completes on schedule and hides `my-media.camera` unless Admin delays it (`live-card.delay` or `sub-event-detail.delay` -> `delay-sheet.delay`); gallery import via `my-media.add-media` still adds photos to it (`spec §5.3`). | `test` or `real` | | | | | on fail |
| SUB-02 | Gap between sub-events inside the event's span (none In Progress): `my-media.camera` is hidden, My Media states when capture opens next, and `my-media.add-media` into any sub-event section still works (`spec §5.3`, `D-136`). | `test` or `real` | | | | | on fail |
| SUB-03 | Two sub-events overlap: taking a photo (`capture.shutter`) tags it to the most recently started sub-event (`spec §5.3`). | `test` or `real` | | | | | on fail |
| SUB-04 | Schedule limits and live boundary (beyond `spec §5.3`; `spec §4.17`, `D-88`): adding a 16th sub-event (`schedule.add-sub-event`) or pushing total duration past 14 days (336 hours) via add, edit, or delay is refused; observe and record behavior if an active sub-event ends while Capture is open. | `test` or `real` | | | | | on fail |

## F. Uploads and the queue (spec §5.4)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| UPL-01 | Exact duplicate photo (identical SHA-256 of post-Stage-1 bytes) imported again: silently rejected before any file transfer, with no prompt (`spec §5.4`, invariant 7). | `test` or `real` | | | | | on fail |
| UPL-02 | Uploader or Admin deletes a published photo (`photo-viewer.delete`): Android confirm dialog warns it cannot be restored, offers no Undo, photo leaves every album at once, and worker removes its files (`spec §5.4`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-03 | Negative role check: another Guest or a Photographer opens someone else's photo (or calls delete directly): app shows no `photo-viewer.delete`, and API returns 403 (`spec §5.4`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-04 | `[RECORD]` Upload completed while worker has not finished processing (`processed_at` null): photo appears only to its uploader in My Media with a spinner badge, never in the shared Home album until processing completes (`spec §5.4`, invariant 1). | `test` or `real` | | | | | required |
| UPL-05 | Photographer uploads away from the venue and outside sub-event hours: upload proceeds with no location gate through the same single client pipeline as Guests (`spec §5.4`, invariant 9). | `test` or `real` | | | | | on fail |
| UPL-06 | Import a photo larger than 4096px on its longest edge via `my-media.add-media` (Redmi 108MP/high-res sensor photo) and one at or under 4096px: the >4096px photo resizes to 4096px client-side without OOM; the <=4096px photo is not downscaled; both strip EXIF and encode as JPEG 0.9 (`spec §5.4`, invariant 9, `D-58`, `D-146`). | `test` or `real` | | | | | on fail |
| UPL-07 | Photographer uploads after their sub-event has ended while the event album is still open: upload succeeds normally (`spec §5.4`). | `test` or `real` | | | | | on fail |
| UPL-08 | Admin closes the album (`status-card.album-open`): confirm dialog names any Photographer with zero uploads; after closing, `my-media.add-media` adds nothing for Photographer, Guest, and Admin alike; Home (`album-banner.album-open`) and My Media show closed-album banners; Public camera shots wait in `waiting_album`; direct pre-flight rejects (`spec §5.4`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-09 | Album closes while photos sit in the local queue: items move to `waiting_album`, stay on the phone, and upload once the Admin reopens the album (`spec §5.4`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-10 | Album closes after a photo passes pre-flight: its PUT completes and it publishes, unless a PUT fails, which sends it back to pre-flight where it waits for album reopen (`spec §5.4`, `D-146`, `D-161`). | `test` or `real` | | | | | on fail |
| UPL-11 | Photo taken earlier reaches the server hours later: it sorts in Home by capture time, below photos captured after it (`spec §5.4`, `D-147`). | `test` or `real` | | | | | on fail |
| UPL-12 | Re-upload a photo that was previously deleted from the album: uploads as a new photo with new files, a fresh face pass, and none of the old blur regions or flags (`spec §5.4`, `D-96`, `D-130`). | `test` or `real` | | | | | on fail |
| UPL-13 | Two Guest accounts on this same phone upload the exact same photo and one crashes mid-upload: the other is not blocked, whoever completes first wins, and the second is treated as a duplicate (`spec §5.4`, `D-96`, `D-146`, invariant 7). | `test` or `real` | | | | | on fail |
| UPL-14 | Event reaches 2,000-photo cap (counting non-deleted unfinished rows, excluding soft-deleted rows) with photos queued: queued items stay in My Media with "This event is full", never upload, and can be deleted locally (`spec §5.4`, `spec §4.17`, `arch §4.1`, `D-97`). Also check the 50-unfinished-upload per-user cap (`arch §4.1`, `D-122`, beyond `spec §5`). | `test` or `real` | Redmi / API (`d1f4ed4`) | `d1f4ed4` | 2026-12-19 | pass (seeded API fixture per read-back: 51st unfinished -> 422 `too_many_unfinished`, soft-delete 1 -> 201; 2,001st media -> 422 `event_full`, soft-delete 1 -> 201) | n/a |
| UPL-15 | Remove or block a user who has queued photos (`attendee-sheet.remove-from-event` or `attendee-sheet.block`): app shows Access Removed (`no-access.back-to-events`), and queued photos stay stopped on the phone until membership is active again (`spec §5.4`, `D-102`). | `test` or `real` | | | | | on fail |
| UPL-16 | Force-kill the app mid-upload (or test MIUI/Android aggressive background kill): on relaunch, the SQLite queue resumes remaining items, and an item that already passed pre-flight resumes on its existing row instead of failing as its own duplicate (`spec §5.4`, `D-82`). | `test` or `real` | | | | | on fail |
| UPL-17 | Background upload protection and Local Only isolation (`D-158`, `apps/mobile/AGENTS.md`): start a multi-photo upload and background the app on MIUI/Android (`dataSync` foreground service keeps uploads moving, or displays `Keep MomentLens open to finish uploading` if refused); verify `capture.mode-local_only` stays on-device and scoped to its account; verify `account-settings.upload-over-mobile-data` pauses on cellular when off. | `test` or `real` | | | | | on fail |
| UPL-18 | Direct-to-R2 transfer and Android IPv4-first (`modules/ipv4-first/`, invariant 5): confirm media PUTs go directly to presigned R2 URLs (zero media bytes through Express) and do not stall on IPv6-broken Wi-Fi. | `test` or `real` | | | | | on fail |

## G. Do Not Publish and blur (spec §5.5, all `[RECORD]`)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| DNP-01 | `[RECORD]` User with no accepted reference in an event (zero uploaded, still `reference-photos.checking`, or rejected) opens `event-preferences.do-not-publish`: `dnp.turn-on-do-not` stays disabled and the screen links to `dnp.add-reference-photo` (`spec §5.5`, invariant 8). | `test` or `real` | | | | | required |
| DNP-02 | `[RECORD]` User with Do Not Publish active in an event tries to delete their last accepted reference (`reference-photos.photo-<id>`): deletion is refused with the reason (`spec §5.5`, invariant 8, `D-129`, `D-141`). | `test` or `real` | | | | | required |
| DNP-03 | `[RECORD]` Cross-event reference isolation: references added in Event A do not match faces or allow Do Not Publish activation in Event B (`spec §5.5`, `D-141`). | `test` or `real` | | | | | required |
| DNP-04 | `[RECORD]` Per-event Do Not Publish isolation: user has Do Not Publish on in Event A and off in Event B; Event A blurs their face and hides their profile photo for other viewers while Event B shows both normally (`spec §5.5`, `D-129`, invariant 4). | `test` or `real` | | | | | required |
| DNP-05 | `[RECORD]` Upload a reference photo with zero faces and one with multiple faces (`reference-photos.add`): both are rejected within seconds with reasons, including "Multiple faces detected. Please upload a solo photo where only your face is visible." (`spec §5.5`). Also verify uploading a 6th reference in one event is refused at the 5-reference cap (`spec §4.17`). | `test` or `real` | | | | | required |
| DNP-06 | `[RECORD]` Borderline Do Not Publish face match at upload (angled or partially occluded face): at or above threshold blurs automatically; below threshold stays unblurred with no human review queue entry, and a Guest or Admin can draw a manual blur region (`spec §5.5`). | `test` or `real` | | | | | required |
| DNP-07 | `[RECORD]` Missed Do Not Publish face gets a manual blur region: Guest or Admin taps `photo-viewer.blur`, drags a rectangle, taps `blur.blur`; blurs for everyone (including album thumbnail) once the worker finishes, and only its drawer or Admin can remove it; Photographer sees no `photo-viewer.blur` and gets 403 on direct API call (`spec §5.5`, `D-83`, `D-170`, invariant 13). | `test` or `real` | | | | | required |
| DNP-08 | `[RECORD]` Retroactive Do Not Publish on an event with published photos: activating Do Not Publish reprocesses existing event photos from stored embeddings (no re-detection), regenerates public file + each subject's file + all thumbnails (N+1 variants), and bumps `variant_version` so cached phones reload the blurred file (`spec §5.5`, invariants 2, 10, 11, 13). | `test` or `real` | | | | | required |
| DNP-09 | `[RECORD]` Guest draws a blur region over another person: blur applies after worker regeneration; Admin sees the entry in Review Queue (`manage-hub.review-queue`, `review-queue.entry-<mediaId>`) naming who drew it, and can remove (`blur-region-card.remove-blur`) or keep (`blur-region-card.keep`) it (`spec §5.5`). | `test` or `real` | | | | | required |
| DNP-10 | `[RECORD]` Reprocess a photo that already has a manual blur region (for example, another Guest activates Do Not Publish in that event): the manual blur region stays applied after regeneration (`spec §5.5`, invariant 6). | `test` or `real` | | | | | required |
| DNP-11 | `[RECORD]` Photo uploaded before a user activates Do Not Publish: asynchronous reprocess blurs their face for every other viewer while the subject sees the self-visible marker (`spec §5.5`, invariant 4). | `test` or `real` | | | | | required |
| DNP-12 | `[RECORD]` Reprocess or re-blur job keeps failing on a published photo: photo leaves the shared album until the job succeeds, and its uploader sees it as processing in My Media; stale unblurred files never stay published (`spec §5.5`, `D-108`, invariant 1). | `test` or `real` | | | | | required |
| DNP-13 | `[RECORD]` User with Do Not Publish active in Event A joins new Event B: Do Not Publish starts off in Event B with zero references; their face shows until they add a reference and turn it on in Event B, then earlier Event B photos reprocess (`spec §5.5`, `D-129`, `D-141`). | `test` or `real` | | | | | required |
| DNP-14 | `[RECORD]` Shared-phone logout clears image cache (beyond `spec §5.5`; `apps/mobile/AGENTS.md`, invariant 2): Do Not Publish subject views their own unblurred photo, taps `account-settings.log-out`, and a second account signs in on this same phone and opens that photo; confirm disk cache was cleared and the second account sees only the blurred variant. | `test` or `real` | | | | | required |
| DNP-15 | `[RECORD]` Realtime `variant_version` update while a second viewer holds a photo open in full screen (beyond `spec §5.5`; observe current behavior): trigger retroactive Do Not Publish or a manual blur region while Account B has `photo-viewer` open, record what the viewer does, and confirm the pre-blur image does not persist. | `test` or `real` | | | | | required |

## H. Event lifecycle, push, and service errors (spec §5.6)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| EVT-01 | Admin deletes an event mid-event (`manage-hub.event-settings`, `settings.delete-event`): Admin and active Guests receive `event_deleted` push (`real` variant) and keep a 14-day read-only window (listed under Past with end date, Home-only shell, downloads work via `photo-viewer.save` and `selection-bar.save`); Photographer receives no `event_deleted` push, gets 404 on every endpoint, and the event disappears from their Events list. A repeat delete from a second Admin phone sends no second push (`spec §5.6`, `D-185`, `D-187`). | `real` (push) / `test` | | | | | on fail |
| EVT-02 | Admin archives an event (`settings.archive-event`): confirm dialog names the event and warns archive is final; event moves to Past, invite links stop working, active members except acting Admin receive `event_archived` push (`real` variant), and `album_open` stays as it was so uploads still work if open (`D-185`, `D-187`). | `real` (push) / `test` | | | | | on fail |
| EVT-03 | Supabase containers stopped on dev server while API responds: after an API 500 or Auth 5xx, app checks `GET /health` and opens the "temporarily unavailable" screen (`unavailable.try-again`), and retry recovers once Supabase returns (`spec §5.6`, `D-161`, `D-163`). | `test` or `real` | | | | | on fail |
| EVT-04 | Android push notifications (`real` variant with Firebase on MIUI/Android): test `approval_alerts` (join request and approval) and `album_lifecycle` (`event_archived`, `event_deleted`), confirm tapping opens Home, and verify toggles `account-settings.approval-alerts` and `account-settings.album-opens-and-closes` (`D-187`, `D-198`). | `real` | | | | | on fail |
| EVT-05 | Service outage observations (beyond `spec §5.6`; observe current behavior): verify app behavior when the worker is stopped (uploads stay processing in My Media, never publish unblurred to Home, invariant 1), when R2 is unreachable, and when the API is unreachable during login or browsing. | `test` or `real` | | | | | on fail |

## I. Performance gate and low-end stress (D-188, D-189, D-196)

Redmi Note 10 Pro is the gating phone for every app metric in D-188. Any regression over 10% against the prior committed Redmi baseline requires a fix or a written reason before the phase gate signs.

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| PERF-01 | **Gate:** cold start (`wm_create_activity` to `first-usable` on Events) from `bench/app-android.mjs --device "Redmi Note 10 Pro"` (`D-188`, `D-189`, `D-196`). | `bench` | | | | | on fail |
| PERF-02 | **Gate:** touch acknowledgement p90 and touch to destination p90 across all 5 transitions (launch -> Events, Events -> Home, tile -> Photo Viewer, Home -> My Media, My Media -> Capture) from `bench/app-android.mjs` (`D-188`, `D-196`). | `bench` | | | | | on fail |
| PERF-03 | **Gate:** dropped frames (`Self Jank`, `Other Jank`, `Dropped Frame`, plus `self_jank`) across the 5 transitions, plus manual fast-scroll of the 200-photo bench album (FlashList v2 recycling, no blank stalls or duplicate sticky headers on low-end hardware) (`D-188`, `D-196`, `apps/mobile/AGENTS.md`). | `bench` | | | | | on fail |
| PERF-04 | **Gate:** shutter to album for 1 shot and a 5-shot burst (`bench/app-android.mjs`) plus manual 5-shot burst capture and upload without camera crash, OOM kill, or lost queue rows (`D-188`, `D-196`). | `bench` | | | | | on fail |
| PERF-05 | **Gate:** memory usage (peak RSS / PSS during album scroll and photo viewer paging) and APK download size from `bench/app-android.mjs`, plus `node bench/ci.mjs` JS bundle growth <=10% over baseline (`D-188`, `D-196`). | `bench` | | | | | on fail |
| PERF-06 | **Gate:** run `node bench/report.mjs` and compare every metric against the previous committed Redmi Note 10 Pro result: no regression >10% without a fix or written reason (or record as the initial Redmi baseline if no prior Redmi JSON exists in `bench/results/`) (`D-188`, `D-189`, `D-196`). | `bench` | | | | | on fail |

## J. Shared Definition of done and gate checks (slices:definition-of-done)

| ID | Check | App variant | Device | Build | Date | Result | Recording |
|---|---|---|---|---|---|---|---|
| DOD-01 | **Opens (`D-201`)**: installed build opens to the first screen, signs in with a test account (`login.email`, `login.password`, `login.log-in`), and loads Events with no crash. | `bench`, `test`, `real` | | | | | on fail |
| DOD-02 | **States (`hb §15`)**: loading, empty, and error states render cleanly beside the happy path across Events, Home, My Media, Schedule, Manage, Photo Viewer, and Event Preferences. | `test` | | | | | on fail |
| DOD-03 | **Dark mode (`apps/mobile/AGENTS.md`)**: switch `account-settings.appearance` between Light and Dark and spot-check core screens for hardcoded hex or unreadable contrast. | `test` or `real` | | | | | on fail |
| DOD-04 | **Device (`hb §10`)**: physical-phone check of camera viewfinder (`capture.shutter`, `capture.flip`, `capture.mode-public`, `capture.mode-local_only`), foreground GPS check-in, Venue QR scan, haptics, and upload queue. | `test` or `real` | | | | | on fail |
| DOD-05 | **Schema and contract**: `node scripts/verify.mjs all` passes on the tested `main` commit (schema, typecheck, lint, build, docs, format). | n/a (CI) | CI (`d1f4ed4`) | n/a | 2026-12-19 | pass (CI run 50394359687 green for docs, format, packages, worker, bench; rls/worker-sql run in DOD-06) | n/a |
| DOD-06 | **RLS and negative tests (invariant 14, `D-73`)**: CI is green on the tested `main` commit including `rls` (`pnpm --filter api test:rls`) and `worker-sql`; `apps/mobile` makes zero direct Supabase table queries. | n/a (CI) | dev server (`d1f4ed4`) | n/a | 2026-12-19 | pass (worker-sql 54/54 passed, rls+r2 208/208 tests passed with 1 transient `afterAll` deleteUser `fetch failed`; mobile has 0 direct Supabase table queries) | n/a |
| DOD-07 | **Unit tests (`hb §11.2`)**: mobile (`jest-expo`), API (`jest`), and worker (`pytest`) test suites pass on the tested `main` commit. | n/a (CI) | CI (`d1f4ed4`) | n/a | 2026-12-19 | pass (CI run 50394359687: mobile, api, shared-types, worker all green) | n/a |
| DOD-08 | `[RECORD]` **Privacy and Sentry hygiene (`apps/mobile/AGENTS.md`, invariants 3, 12)**: confirm `Sentry.init` keeps `sendDefaultPii`, `attachScreenshot`, and `attachViewHierarchy` off with no replay integration; confirm `bench/results/` and logs hold no presigned URL, JWT, or raw bucket URL. | `test` or `real` | | | | | required |
| DOD-09 | **Architecture and docs match code (`D-75`, `D-188`)**: `pnpm docs:check` passes and `docs/ARCHITECTURE.md` matches live tables, columns, R2 keys, and worker job types. | n/a (repo) | repo (`d1f4ed4`) | n/a | 2026-12-19 | pass (`node scripts/doc.mjs check`: 520 sections, 3732 citations, 0 errors; no schema/code changes since S-36) | n/a |
| DOD-10 | **Phase-gate preview APK (`D-201`)**: for a phase gate, `eas build --profile preview --platform android` built from the gate commit sideloads cleanly on Redmi Note 10 Pro (arm64-v8a), opens without Metro against the dev server, and its install link is posted in the phase issue. | `real` (`preview`) | Redmi Note 10 Pro | n/a | 2026-12-19 | n/a (deferred to Phase 8 gate after S-39 per S-38 read-back and D-201) | n/a |
| DOD-11 | **Performance-gate sign-off (`D-188`, `D-189`, `D-196`)**: Redmi Note 10 Pro bench JSON committed, every applicable row on this sheet has a result, every failure has an issue and recording, and every privacy-recording row has a linked recording. | all | | | | | on fail |
