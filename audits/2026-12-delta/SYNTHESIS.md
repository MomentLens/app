# Synthesis of the delta audit (S-39)

## 1. Run facts

- Baseline `1fb9874`, against November's `3669b8c`. Run on 2026-12-21 and 22.
- Threads: 17 of 17 complete, 0 failed. Two skeptic units complete; `s40-sc` was not needed.
- Five reports ran on Sonnet and Ukasha kept them: p5-render, p5-serve, p6-account, rc-api-db, rc-worker. Only their S-40 lines had an Opus check, so their "holds" lines had no second read.
- New findings: 117. S-40 6, S-41 51 (two depend on a Realtime test), S-54 29, S-45 3, S-46 1, S-50 10, S-51 6, S-52 2, S-53 6, questions 3. Severity: 6 high, 46 medium, 65 low.
- November: 395 re-checked. Open 195 (23 need nothing), owned 120, fixed 43, unreproducible 19, overtaken 18.
- Skeptic verdicts: 23. Confirmed 10, partly 10, unverifiable 3, wrong 0.

## 2. What changed since November

1. The blur pipeline exists and seven invariants hold in its rendering code; five privacy holes remain (section 4).
2. The PUT overwrite now reaches published photos (dlog-3-02, now p5-serve-02).
3. The 640 px detection miss now publishes clear faces (sys-worker-06, now rc-worker-02).
4. Failed jobs hide photos (sys-dataflow-01 fixed), but nothing brings them back (p5-render-01, p6-account-02).
5. CI runs the RLS and worker SQL tests on a throwaway Postgres (ax-verify-loop-01, fu-8-01).

## 3. Invariants and surfaces

| Rule | State | Enforcing line | Negative test |
|---|---|---|---|
| 1 | holds; p5-serve-02 defeats its purpose | `worker/app/db.py:277` | `worker/tests/test_face_process.py:377` |
| 2 | holds; see p5-render-02 | `worker/app/storage.py:39` | `worker/tests/test_storage.py:202` |
| 3 | holds | `apps/api/src/services/media-images.ts:109` | `apps/api/tests/integration/media-images.test.ts:503` |
| 4 | disagree: p5-serve holds, rc-api-db unclear (Realtime) | `supabase/migrations/20261125082442_face_visibility_people.sql:25` | `apps/api/tests/integration/rls.test.ts:7410` |
| 5 | holds; synthesis read it, no thread did | `apps/api/src/middleware/body.ts:10` | `apps/api/tests/integration/events.test.ts:1500` |
| 6 | holds | `worker/app/variants.py:126` | `worker/tests/test_reprocess.py:184` |
| 7 | disagree: rc-ui holds (phone), rc-api-db breaks (server never checks) | `apps/mobile/src/features/upload-queue/prepare.ts:38` | none on the server |
| 8 | holds | `supabase/migrations/20261129111119_dnp_activation_and_avatars.sql:67` | `apps/api/tests/integration/rls.test.ts:9308`, not concurrent |
| 9 | holds; synthesis read it, no thread did | `apps/mobile/src/lib/upload-jpeg.ts:9` | `apps/mobile/__tests__/features/upload-queue/prepare.test.ts:112` |
| 10 | holds | `worker/app/jobs/reprocess.py:78` | `worker/tests/test_reprocess.py:201` |
| 11 | holds; p5-detect-01 leaves a wrong face clear | `worker/app/variants.py:73` | `worker/tests/test_face_process.py:119` |
| 12 | holds | `worker/app/storage.py:39` | `apps/api/tests/unit/keys.test.ts` |
| 13 | disagree: p5-render and p5-regions hold, p5-serve unclear | `worker/app/variants.py:120` | `worker/tests/test_blur_region.py:268` |
| 14 | holds | `supabase/migrations/20261005195558_album_serving_realtime.sql:39` | `apps/api/tests/integration/rls.test.ts:495`; none counts policies |
| RLS policies | holds | same as 14 | same as 14 |
| Image serving | holds | `apps/api/src/services/media-images.ts:109` | `apps/api/tests/integration/media-images.test.ts:220` |
| Upload queue | holds for S-30's part only | `apps/mobile/src/features/upload-queue/store.ts:341` | `apps/mobile/__tests__/features/upload-queue/local-only-move.test.ts:123` |
| Auth, invites | holds; no guess limit (D-115) | `apps/api/src/middleware/auth.ts:45` | `apps/api/tests/integration/auth.test.ts:99` |

## 4. Routing

13 issues. S-40 had 6 findings before grouping; p5-serve-02 and rc-api-db-01 share one.

- **S-40, 5:** a presigned upload URL can overwrite a published photo ([#303](https://github.com/MomentLens/app/issues/303)); uploaded thumbnail never checked ([#304](https://github.com/MomentLens/app/issues/304)); a face matching two subjects ([#305](https://github.com/MomentLens/app/issues/305)); small faces missed at 640 px ([#306](https://github.com/MomentLens/app/issues/306)); a stale worker overwrites a published file ([#307](https://github.com/MomentLens/app/issues/307)).
- **S-41, 7:** lines per area: mobile 51 ([#312](https://github.com/MomentLens/app/issues/312)), api 21 ([#308](https://github.com/MomentLens/app/issues/308)), worker 12 ([#314](https://github.com/MomentLens/app/issues/314)), docs 24 ([#310](https://github.com/MomentLens/app/issues/310)), infra 13 ([#311](https://github.com/MomentLens/app/issues/311)), tooling 23 ([#313](https://github.com/MomentLens/app/issues/313)), db 4 ([#309](https://github.com/MomentLens/app/issues/309)).
- **S-54, 1:** screens that miss hb §15 ([#315](https://github.com/MomentLens/app/issues/315)).
- **Consider for S-40:** #301 (Capture loses a photo) and p5-regions-01 (a blur dropped without warning).
- **#296** did not reproduce.

Later slices, no issue:

- S-43: UF-06.
- S-45: sc-create-manage-09, sc-create-manage-11, sc-create-manage-19.
- S-46: sc-entry-07.
- S-50: sc-album-01, sc-album-02, sc-album-03, sc-album-04, sc-album-06, sc-album-07, sc-album-10, sc-album-11, sc-album-14, sc-album-15, ux-unbuilt-02, ux-event-core-10.
- S-51: sc-create-manage-04, sc-capture-02, sc-capture-04, sc-capture-09, sc-capture-10, sc-capture-14.
- S-52: sc-capture-07, sc-capture-16.
- S-53: sc-album-05, sc-create-manage-08, sc-create-manage-10, sc-create-manage-14, sc-create-manage-15, sc-create-manage-17, ux-unbuilt-12.
- S-60: sys-worker-08, sys-worker-09, sys-worker-10, sys-db-07, m1-bench-05, fu-5-03, fu-5-04.
- S-81: m1-bench-03.
- S-85: UXD-02, UXD-03, UXD-11, UXD-13, fu-7-06, fu-5-06.

## 5. Questions for Ukasha

Each line ends with the recommended answer.

**Before S-40**

1. Worker writes every thumbnail (amends D-69)? Yes.
2. What does a face matching two subjects record (D-178)? Best match plus a flag.
3. Second detection pass, and one re-detection of old photos despite D-66? Yes to both.
4. Second pass for references too? No.
5. A key per attempt in arch §3? Yes.
6. Byte caps? Backlog's 40 MB photo, 1 MB thumbnail.
7. Event covers show unblurred faces to invite holders (D-110, D-115; p5-serve-03, rc-api-db-04, spec-product-01, dlog-2-02)? Reopen: a blur job with its own cover columns.
8. Invite guessing (D-115 says no rate limit; rc-api-db-03, fu-4-01)? Reopen before the demo: per-account join limit, loose nginx limit. Backlog's 5 a minute, 50 a day. D-115's reopen condition is not shown met.

**Privacy**

9. Hide photos with faces while activation's `reprocess` runs? Yes, after p5-render-01.
10. May `reprocess` republish after a failure? Yes.
11. Deleting a non-last reference: block or warn? Warn.
12. References ahead of photos in the queue? Yes.
13. Skip superseded `blur_region` messages? Yes.
14. Unpublish signal before S-57? Test Realtime first, then broadcast.
15. Server consent on join, references, activation (D-161)? Yes; never at pre-flight.
16. "Unknown" filter? Admin only.
17. Offer Do Not Publish at join? Yes, S-49, with a calm consent animation.
18. Blur and activation in a deleted event's 14 days (D-185)? Allow.
19. Hard delete after day 15? Give it a slice.
20. Tell the Admin a region hides what they judge? Yes.
21. Marker on grids? Home yes; My Media viewer only.

**Product and screens**

22. Venue QR: refuse future times only, no GPS, no past cutoff? Yes.
23. Larger thumbnails (D-105)? Yes, with 1. The 2048 px file? S-55.
24. Event preview before signup? Yes.
25. First sub-event starts now? Yes.
26. Shaped QR and invite card? Yes, S-53.
27. Google Maps key for Android? Yes, before S-54.
28. Web album, "see what others see"? Spec §6.2.
29. hb §15: the four rule rulings in the S-54 issue? As recommended there.
30. Predictive back on; missing-reference line first? Yes.
31. Demo event: album open, Approval Mode on? Open; approval only for its beat.

**Operations and tools**

32. Nightly encrypted backup, despite D-201? Yes.
33. Start the server 30 hours early? Yes.
34. Never `sudo shutdown`, never ARM64: add to hb §13? Yes.
35. Refresh-token rotation off in demo week? Yes, S-85.
36. DNS to Cloudflare; URLs in the album page (invariant 3)? No, unless S-59 misses 200 ms.
37. `expo-updates`? No. `expo-secure-store`? Yes.
38. Is the production Sentry DSN set? Check in S-85.
39. One queue consumer until S-77? Yes; no laptop worker.
40. Slice verifier on Opus? Yes.
41. Catalog in the test variant only? Yes.
42. OpenAPI rule? Drop it.
43. Backlog's remaining rules (motion, no engagement traps, scaling, `MLProgram`, 2 GB cache, parked motifs and tints)? Give each to its slice's read-back; none is a decision yet.

Closed: p5-serve asked about the privacy icon with no threshold, but matching is live at a provisional value. The Pixel and capture-path questions ended with the run.

## 6. What this run could not establish

- Whether R2 accepts a second PUT, and whether Realtime announces an unpublish.
- Any Android fail on a second phone: the Redmi Note 10 Pro was never connected.
- Settings screens on Android: read from code and #297, because the Pixel locked.
- VoiceOver, TalkBack, iOS reduce motion, 3-button navigation, the smallest iPhone.
- "Holds" lines in the five Sonnet reports, and all S-41 findings, had no second read.
- The upload queue beyond S-30's part has no surface line.
- November's measurements, detection recall included, were not repeated. Thresholds stay provisional (D-182).
<!-- complete -->
