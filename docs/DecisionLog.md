# MomentLens decision log
> Why the system is the way it is.

## How to use this file

Every entry records a decision, the reasoning behind it, and **what was rejected and why**. That last part is the point. A decision without its rejected alternatives gets re-argued every few months by whoever forgot, and it cannot be defended in a viva, because examiners ask why you did not do the other thing.

Each entry has a **Reopen if** line. That is not permission to reopen casually. It is the specific condition that would make revisiting rational. If that condition has not occurred, the decision stands and the discussion is over.

**Rules for this file.** Append, do not rewrite. `node scripts/doc.mjs decide "<title>"` writes an entry from the text on stdin: it takes the next number, puts the entry last, and marks the older entries it amends or retires (D-206). The rule itself goes in the section the entry's **Rule** line names. If a decision is reversed, add a new entry that supersedes the old one and mark the old one, never rewriting what it decided. When you make a decision that is not here, add it the same day, while you still remember the alternative you rejected. New entries are headed `### D-nn: Title`. Mark a retired one by adding `~~(SUPERSEDED by D-nn)~~` or `~~(VOID, see D-nn)~~` to its heading, the only two forms `doc` masks (Handbook §18.7). When a new entry's Decision line says it amends `D-x`, add an "Amended (see D-nn)" line to `D-x` in the same commit, saying what changed there.

**A superseded or void entry keeps only its heading and its Decision line** (D-149). The heading says which entry replaced it, and `doc` never expands one into a brief; a brief prints a three-line stub built from the Decision line. The rest of the entry, amendment lines included, moves to git history, and a `**Removed.**` line names the commit to read it from: `git show <commit>:docs/DecisionLog.md`. `doc.mjs decide` does this for an entry its Decision line supersedes or voids. By hand, cut it in the same commit, naming the last commit on `main` that touched this file (`git log -1 --format=%h main -- docs/DecisionLog.md`).

Entries marked ⚠ are ones where the team knowingly accepted a risk. Know these cold before your defense; they are the most likely questions.

---

# A. Scope and product

### D-01 — Personalized face blur is core scope, not a stretch goal
**Decision.** The Do Not Publish subject sees their own face unblurred while everyone else sees it blurred, and this extends to downloads via server-side compositing.
**Why.** It is the project's technical centerpiece and the single feature that distinguishes it from a shared Google Photos album. Everything else in the app is competent CRUD.
**Rejected.** The v9.1 baseline, where the subject also saw themselves blurred. Simpler to build, but it produces a demo where the interesting thing is invisible: every phone in the room shows the same image, so there is nothing to hold up and compare.
**Cost.** The most technically involved feature in the app.
**Amended (see D-57).** The original cost line read "retained originals, per-face access-controlled crops, a client overlay, and an authenticated download path." Three of those four are gone. Pre-generated per-subject variants replaced the crop-and-overlay design, so the cost is now one extra file per subject per photo and one authorization check on the serving endpoint.
**Reopen if.** Phase 5 runs long enough to threaten the Phase 7 buffer. The fallback ladder in Handbook §14 is the graceful way down.

### D-02 — Sub-event visibility groups are cut ⚠
**Decision.** No per-sub-event restricted albums in v1. Deferred to Future Work with the schema noted as cheap to retrofit.
**Why.** There is no reliable way to auto-populate a group. The obvious use case, restricting mehndi photos to women who were in the room, requires either asking gender at signup, which is not acceptable, or having the Admin hand-build a group of 80 people, which is its own feature.
**Rejected.** Building it anyway. It was argued for on the grounds that it is roughly a column plus an RLS clause, that it matches what South Asian wedding guests actually want, and that it cannot fail live the way an ML pipeline can. That argument was heard and declined on the grounds that manual group construction is a rabbit hole and the schedule cannot absorb both this and D-01.
**Cost.** The app's privacy story only protects people who install it and opt in (see D-30). The thing many guests actually want, room-level rather than face-level control, is absent.
**Reopen if.** Personalized blur ships early and the Phase 7 buffer is genuinely intact. This is the highest-value item on the stretch list if that happens.

### D-03 — Burst grouping and best-shot selection stay a stretch goal
**Decision.** Not core scope.
**Why.** It was briefly promoted, then cut, when it became clear the additions in one planning pass exceeded the removals. The algorithm is nearly free, since InsightFace already returns the landmarks needed for an eye-aspect-ratio check and Laplacian variance is trivial. The cost is entirely in the album UI: a stack cell, an expand interaction, and a re-crown control.
**Rejected.** Shipping it in core. Rejected because it is the only feature that would justify keeping perceptual hashing (D-20), and because it competes directly with D-01 for the same weeks.
**Reopen if.** Phase 7 has real slack after the blur pipeline is tested. It is the most demo-friendly item remaining on the stretch list.

### D-04 — Full-album ZIP export is out; multi-select download is the primary export
**Decision.** Users select photos and save them to the device gallery. No ZIP in v1.
**Why.** ZIP was the one feature in v9.1 with no architecture behind it. Generating an archive of a full album means streaming every byte through the compute instance, which violates the rule in Handbook §7 that media never routes through Express, on the one box the whole system depends on.
**Rejected.** Building it on the VM (would time out or exhaust memory) and building it client-side (worse on mobile). If it returns, the correct shape is a Cloudflare Worker streaming a ZIP directly from R2, which is free at this scale and keeps media off the compute box entirely.
**Cost.** Nothing meaningful. Multi-select save to camera roll is what people actually do.

### D-05 — Sharing links and a web viewer are stretch, not core
**Decision.** In v1, anyone who wants to see the album joins the event as a Guest.
**Why.** A web viewer is a second frontend. It is the correct long-term answer for relatives who will not install an app, and for photographer delivery, but it is a whole application.
**Cost.** ⚠ The most common real-world way wedding photos circulate is unsupported. Combined with D-04, note the tension: the app refuses share links partly on privacy grounds while giving every guest a download button. Be ready to say that the download restriction was never the security boundary; see D-31.

### D-06 — Pinch-zoom and pan in the photo viewer are deferred ~~(SUPERSEDED by D-59)~~
**Decision.** The full-screen viewer supports swipe between photos and tap to toggle metadata. No pinch-zoom.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

---

# B. Roles and permissions

### D-07 — Photographer media goes straight into the shared album
**Decision.** Photographer uploads are visible to every event member by default, immediately, with no staging or approval.
**Why.** The v9.1 isolated pool gave the photographer nothing. They could not see the album, could not download, and their photos reached nobody. The role existed to make the permission matrix interesting rather than because anyone wanted it.
**Rejected.** Two alternatives. **A staging pool** where Admin publishes into the album, which was argued for as giving the couple control and giving the Review Queue real content. Declined because the Admin should not be working a media queue around an important event. **Cutting the role entirely**, declined because photographer delivery is a real workflow worth demonstrating.
**What this deleted for free.** The role-change visibility rule, the `uploader_role_at_upload` access-control clause in RLS, the "live role-based visibility" stretch goal, and the isolated-pool language in the album spec. One decision removed a stretch goal, a permission rule, and an RLS predicate.

### D-08 — The Photographer is write-only and cannot read the album ⚠
**Decision.** They see only their own uploads in My Media. No album access, no attendee list, no Admin settings. The Recognized Faces strip is suppressed on their own photos, because it names attendees and would otherwise leak the guest list.
**Why.** The isolation is of the *person* from the *event*, not of their *media* from the album.
**Rejected.** Giving them read access to Home, argued on the grounds that "I cannot see what I contributed" is the kind of thing a judge notices. Declined: the photographer is a hired outsider who should not be browsing guests' personal photos.
**Cost.** They contribute to something they cannot see. Defensible answer: they already hold every frame at higher quality on their own cards, so what they lose is the ability to browse other people's photos, which is precisely what the restriction exists for.

### D-09 — The Photographer keeps read-only access to the Schedule tab
**Decision.** They can see sub-event names, times, and venues. No Delay action, no editing.
**Why.** The upload flow requires choosing which sub-event section to upload into, so they need to know what the sub-events are. This is the one piece of event information the role is given, and it is given because a workflow depends on it.

### D-10 — Photographers are exempt from the location verification gate
**Decision.** The pre-flight verification check passes automatically for `role = 'photographer'`.
**Why.** Their actual workflow is shooting on gear all day and uploading from home at 2am. Under the gate they would never be able to upload at all, which would break the role's entire purpose.
**Rejected.** Requiring the Admin to Force Verify them. Declined because it makes receiving your own wedding photos depend on the groom remembering a step in the middle of the night.
**Cost.** ⚠ The Photographer Link is now a broad grant: anyone holding it can upload to the shared album from anywhere, at full quality, unverified. Mitigation is that the link is revocable and regenerable, and the spec labels it as sensitive.

### D-11 — Photographers upload at full quality; the worker generates the display variant ~~(SUPERSEDED by D-58)~~
**Decision.** No client-side 2048px resize for that role. The original is retained in R2, the worker produces a 2048px display variant, the album serves the variant, and download serves the original.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-12 — Album-closed applies to Photographers too
**Decision.** No role bypasses album state, including Admin and Photographer.
**Why.** Closing the album is how the Admin declares "I have everything I expect to receive," which by design means waiting for the photographer's delivery.
**Rejected.** Exempting photographers the way D-10 exempts them from the location gate. Declined because it would make the close action meaningless.
**Mitigation.** The Close Album confirm dialog names any Photographer who has uploaded nothing yet. One query, and it prevents the most likely real failure of this role.

### D-13 — There is no role-based media visibility rule at all
**Decision.** All uploaded photos are visible to all event members regardless of the uploader's role. `uploader_role_at_upload` survives as display metadata only, never in an RLS predicate.
**Amended (see D-58).** This originally said "display and routing metadata." The routing half is gone: with one pipeline and one file per photo, there is no quality tier for the column to select on the download path. It now drives the Uploader filter chip and nothing else.
**Amended (see D-152).** The rule concerns the uploader's role. The viewer's role still restricts a Photographer to their own media under D-08 and spec §4.10.
**Why.** Follows directly from D-07. With one shared album there is nothing for the rule to decide.
**Consequence worth remembering.** A role change has no retroactive effect on any photo, so none of the snapshot-versus-live-role machinery from earlier drafts is needed.

---

# C. Location verification

### D-14 — Verification is a blocking gate, not a visible flag ⚠
**Decision.** Unverified photos do not upload. They wait in the local queue.
**Why.** The rejected alternative was the `unverified_location` flag, where photos always upload and unverified ones carry a badge the Admin can filter. That was declined specifically because it leaves the Admin sorting through unverified media after an exhausting event. Force Verify lets him resolve a person in one tap instead.
**Rejected reasoning worth recording, because it was argued at length.** The flag model removes the worst demo failure, which is GPS failing indoors and nothing uploading at all. The counter-argument that won: the demo is in a known classroom on campus with a rehearsal a week prior and a generous verification radius, so the risk is controlled.
**Cost.** If GPS and QR both fail and the Admin is unavailable, a guest's photos are stuck indefinitely. The spec makes this an explicit, non-lossy state rather than an error.
**Reopen if.** The rehearsal shows GPS is unreliable in the demo room and widening the radius does not fix it.
**Confirmed (2026-09-23).** Ukasha confirmed GPS is reliable in the demo room, so the reopen condition has not occurred.

### D-15 — Verification granularity is per sub-event, with a blunt admin override
**Decision.** A `VenueVerification` row is scoped to one user and one sub-event. Force Verify sets `admin_verified_at` on the membership row, and the pre-flight check is `(per-sub-event row) OR (admin_verified_at IS NOT NULL) OR (role = 'photographer')`.
**Why.** v9.1 said three different things in three places, which is why this is written down once and referenced everywhere. Per sub-event is the honest reading of "were you actually there for this part." The override is deliberately blunt because the Admin should be able to say "this person is fine, stop asking" once, not per session.
**Rejected.** Per-event verification, which would let someone verify at the mehndi and upload from home during the nikkah. Also rejected: writing N verification rows on Force Verify, which does the same job with more state.
**Amended (see D-155).** The Admin is exempt too, as a Photographer is. The check passes for a row, for `admin_verified_at IS NOT NULL`, or for `role IN ('admin', 'photographer')`, and `start_upload` reads the role and `admin_verified_at` from the membership row under the event lock.

### D-16 — GPS verification runs on-device; the server re-validates
**Decision.** The client compares GPS against cached sub-event coordinates locally and optimistically unlocks the queue. Each queued photo carries its capture-time GPS reading, the pre-flight submits it, and only the server writes the `VenueVerification` row.
**Why.** Venue connectivity at weddings is bad enough that requiring a round-trip before a guest can even queue photos would fail most of the time.
**Rejected.** A pure server-side check (fails offline) and a pure client-side check with a client-supplied `verified: true` boolean (trivially forged).
**Cost.** ⚠ A modified client with a spoofed GPS reading can still get a real verification row. This is a UX gate, not a security boundary, and it is listed as such in the spec's Known Limitations.
**Amended (see D-89).** Photos carry no GPS reading. The device sends one reading per sub-event when its check passes, and the server writes the row from that.

### D-17 — The Venue QR works offline without pre-caching any secret
**Decision.** A scan is written to local SQLite and travels with the next pre-flight request when connectivity returns.
**Why.** v9.1 said the QR's signed secret was cached on first load so offline verification would work. That is both a contradiction (you cannot send it to the server offline) and a security hole (a client holding the venue secret can self-verify from anywhere, without ever scanning).
**Rejected.** Pre-caching the secret. You cannot cache the secret of a QR you have not scanned; that is the entire point of the QR.

### D-18 — Retroactive per-sub-event verification requests are deferred
**Decision.** No flow where a user asks the Admin to verify them for a sub-event that already passed.
**Why.** It was proposed and then withdrawn, because it needs a new screen, a request table, a notification channel, and an Admin queue. That is strictly more Admin work than the flag model D-14 rejected for creating Admin work.
**Replacement.** The stuck-queue banner reads "Ask the organizer to verify you," and the Admin taps Force Verify once from the existing Attendees screen. Zero new screens.
**Amended (see D-155).** The banner uses D-133's copy, "Ask the organizer to check you in."

---

# D. Capture

### D-19 — A sub-event stays In Progress until the next one starts ~~(SUPERSEDED by D-88)~~
**Decision.** Status ignores the sub-event's own scheduled end time. It ends when the next sub-event begins, or when the parent event ends.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-20 — The capture FAB stays hidden when no sub-event is In Progress
**Decision.** Capture is available only during a live sub-event.
**Why.** It guarantees no photo can ever have an ambiguous sub-event tag, which removes an entire class of data problem and makes "Move to..." reassignment optional rather than required.
**Rejected.** Making the sub-event a default tag with an "Unsorted" bucket and always-available capture. Argued for on the grounds that a gate is riskier than a tag. Declined, and D-19 removes most of the risk that argument rested on. The gate is on *time*, not on verification: an unverified user can still capture freely.
**Amended (see D-88).** Sub-events end at their scheduled time, so the FAB is also hidden in the gaps between them, and D-19 no longer covers a sub-event that runs late.
**Amended (see D-153).** Each shutter press checks the live sub-event again. A shot already admitted retains its context, and the Viewfinder returns to My Media when none remains live.

### D-21 — Capture keeps the camera's native aspect ratio
**Decision.** No forced 4:3 or any other crop.
**Why.** A fixed ratio can only bind in-app capture anyway. Gallery imports are whatever the phone shot, and photographer files are almost always 3:2. Cropping a professional's framing to fit a grid is destroying the work.
**Related.** Album grid thumbnails are center-cropped to square for grid uniformity across mixed-aspect sources; full-screen view always renders native aspect. This is a display decision, not a storage one; the stored file is never cropped.
**Amended (see D-153).** The full-screen Viewfinder fits its preview to the camera output's native bounds without cropping to fill the screen.
**Amended (see D-154).** On Android, in-app capture uses the largest 4:3 output the camera lists, because Expo Camera binds no other shape with a matching preview. The app still crops nothing, and imported files keep their own shape.

### D-22 — FlashList grid, not masonry, but store dimensions anyway
**Decision.** Square-cropped uniform grid. The worker writes `width` and `height` onto every media row regardless.
**Why.** Masonry's packing math is free, but FlashList v2 removed size estimates and measures items as they render, so a masonry layout without known heights produces a collapse-then-expand reflow on every image load. Worse for this app specifically: the album has sticky sub-event section headers, and sticky headers over independently-packed variable-height columns is a day or two of layout debugging on a screen nobody is grading.
**Why store dimensions anyway.** The personalized-blur crop overlay needs to position an absolute box inside a known frame, and the worker is already opening every file, so it is free. Backfilling these columns against R2 once the table has real rows is a real job.
**Amended (see D-57).** The overlay is gone, so that half of the reason no longer applies. The other half holds: masonry without known heights reflows on every image load, and the worker already opens every file (Handbook §4).
**Reopen if.** Someone wants masonry later. It becomes a one-prop change because the data is already there.

---

# E. Face processing and blur

### D-23 — Manual self-blur is gated by an embedding check, not by Admin approval ~~(SUPERSEDED by D-83)~~
**Decision.** When a user taps their own face to blur it, compare that face to the requester's own reference set. Above a loose threshold, apply with no review. Below it, apply **and** queue the request to the Admin.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-24 — The blur applies immediately and the Admin reverts, rather than approving first
**Decision.** A queued blur request is already applied while it waits. The Admin's actions are Confirm and Revert, not Approve and Reject.
**Why.** Pending review means the face stays unblurred for as long as the Admin is busy, which at a wedding is the whole night. That is exactly the exposure the feature exists to prevent. The privacy-preserving state should be the default and the Admin's job should be undoing abuse.
**Enabler.** The retained original (D-27) makes revert mechanically free.
**Amended (see D-83).** The principle now governs blur regions: a region applies at once, and the person who drew it or the Admin removes it.
**Amended (see D-181).** A region applies when `blur_region` finishes (D-170). In the Review Queue, Keep sets `manual_blur_region.state` to `kept` so the region leaves the queue while staying active on the photo, and Admin-drawn regions start `kept`.

### D-25 — A confirmed face crop becomes a new reference embedding ~~(SUPERSEDED by D-83)~~
**Decision.** When a user taps their own face, that crop is added to their reference set automatically.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-26 — The self-visible marker is mandatory, not decoration
**Decision.** When a Do Not Publish user views their own unblurred crop, a lock icon renders on it and the metadata overlay reads "visible only to you."
**Why.** Without it, a subject seeing their own clear face cannot tell whether personalized blur is working or whether the match failed and everyone can see them. **The two states are pixel-identical to the only person who can report the problem.** The marker is the entire discoverability mechanism for D-23; without it, every miss becomes a permanent, unreportable privacy failure.
**Treat this as a correctness requirement, not a polish item.**
**Amended (see D-57).** There is no crop now. The subject views their own personalized variant, and the marker is a static badge on the photo.
**Amended (see D-83).** A subject who finds a missed face fixes it by drawing a blur region, since tap-to-blur is gone.

### D-27 — Retained originals are load-bearing, not speculative
**Decision.** The pre-blur uploaded file stays in R2 and is the source every blur variant is generated from.
**Amended (see D-57 and D-58).** Two clauses stopped being true. There is no compositing, because variants are pre-generated. And "never served to anyone including the subject" is false for a photo with exactly one Do Not Publish subject, whose variant is byte-identical to the uploaded file. The surviving guarantee, and the one to state in a viva, is that no viewer ever receives a file in which a Do Not Publish face other than their own is unblurred.
**Why.** In v9.1 this was storage held for a stretch goal that might never ship, which was worth questioning. Now that D-01 made personalized blur core and D-24 requires revert, the original is required rather than optional.
**Amended (see D-83).** A lone subject's variant is byte-identical to the upload only when the photo also has no blur region; a region is applied to every file (root invariant 6).

### D-28 — Downloads are personalized, so DNP photos leave the public CDN path ~~(SUPERSEDED by D-57)~~
**Decision.** A Do Not Publish subject downloading their own photo gets a server-composited version with their face unblurred. Any photo containing a DNP face is served on the download path through an authenticated endpoint, never a public R2 URL.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-29 — One detection pass, with an explicit filter
**Decision.** Detect faces once, on the original. Build the Recognized Faces list from that pass and filter out faces matched to a Do Not Publish user.
**Why.** v9.1 claimed a blurred face has no detectable features left, so DNP users were "structurally" absent from the list rather than filtered. That claim does not survive testing, since detectors routinely find heavily blurred head-shaped regions. It also ran detection twice per photo to avoid what should be a filter, doubling inference cost on a 2-core box in the name of elegance.
**Amended (see D-46).** The v10 first draft wrote the filter as a *global* exclusion, which broke Find My Photos for Do Not Publish users. The filter is viewer-scoped.

### D-30 — The blur pipeline runs on every upload regardless of role
**Decision.** Detection and blur run on Photographer uploads too, and blur boxes are stored.
**Why.** Follows from D-07. If photographer media reaches the shared album, skipping the pipeline would let unblurred faces in through a side door.

### D-31 — Do Not Publish is permanently irreversible; a single manual blur is not
**Decision.** Two different objects. Enabling DNP cannot be undone by anyone, ever. A single per-photo manual blur correction can be reverted by the Admin if judged fraudulent (D-24).
**Why.** Conflating them in the UI copy is the easiest way to make the irreversibility warning look like a lie.
**Amended (see D-83).** The single manual blur here is now a blur region. Any Guest or the Admin draws one, and its drawer or the Admin removes it; "reverted by the Admin if judged fraudulent" no longer describes it.
**Amended (see D-129).** Do Not Publish is set per event. Within its event it stays permanent for anyone; another event is not affected.

---

# F. Data and storage

### D-32 — SHA-256 content hash replaces pHash
**Decision.** Hash with SHA-256. Exact match is rejected at pre-flight via one indexed lookup. There is no near-duplicate detection of any kind.
**Amended (see D-53).** This originally hashed the 300px WebP thumbnail. WebP encoders differ across iOS, Android and library versions, so that hash is not reproducible and the dedup would have caught almost nothing. The hash is now computed over the exact byte stream being uploaded.
**Why.** Perceptual hashing exists to find near-duplicates, and near-duplicate detection was cut. At distance zero, pHash catches exactly one case, the same file added twice, which a content hash catches better with no image-processing library.
**Consequence.** Deduplication moved out of the worker and into Express. That removed the Phase 5 warm-up task, which is now the `variant` job instead.
**Amended (see D-58, D-72).** The `variant` job was deleted as well. The warm-up is now `thumbnail_dims`, and D-72 moved it into Phase 3.
**Reopen if.** Burst grouping (D-03) comes back. It needs perceptual distance, and it is the only thing that does.

### D-33 — Guest cap 150, upload cap 2,000
**Decision.** Down from 500 and 10,000.
**Why.** The old numbers were chosen without reference to any free tier. Supabase's free plan allows 200 peak concurrent Realtime connections and 2 million Realtime messages per month; a 500-guest event broadcasting every upload exceeds both from a single wedding.
**Cost.** None practically. Both numbers are far above anything a demo will produce.
**Amended (see D-102).** The 150 counts active Guests. The Admin and Photographers do not count.
**Amended (see D-163).** Supabase runs self-hosted on the server now, so the free plan's numbers no longer apply. The pinned Realtime image defaults to 200 concurrent connections and 100 messages a second, and every message delivered to a phone counts toward the second. A full event's 150 Guests stay under the first. One photo published to all of them is 150 messages, over the second, and what happens then is Open.
**Amended (see D-225).** The 150 no longer rests on Realtime's 200 connections, which S-67 removes. S-88 picks the new cap.
**Amended (see D-226).** The cap is 1,500 active Guests, once S-88's runs pass.

---

# G. Privacy posture

### D-34 — "Private mode" is renamed Local Only and writes to the app sandbox
**Decision.** Local Only files go to `FileSystem.documentDirectory`, not the camera roll, with the do-not-backup flag set on iOS.
**Why.** The old design saved to `DCIM/MomentLens_Private`, which is Android-only path thinking and, worse, the most publicly synced location on the phone. Files there reach iCloud and Google Photos. Calling that "Private" is a naming lie.
**Cost.** These files do not appear in the device gallery and are deleted on uninstall. That is the honest price of actually being local, and the UI states it at first use.
**Amended (see D-90).** A Public capture is also saved to the phone's gallery. Only Local Only stays out of it.
**Amended (see D-153).** S-09 persists Local Only captures and excludes local media files and their databases from cloud backup and device transfer on both platforms. S-30 reuses that storage for its full viewer, local deletion and queued-Public conversion.

### D-35 — Do Not Publish hides the profile photo, not the name
**Decision.** The image is replaced by a name-initial placeholder everywhere, including for the Admin. The name still appears where a workflow requires it, such as Pending Approvals and the Attendees list.
**Why.** v9.1 said DNP hides the profile photo "everywhere with no exception, including the Admin," while other sections rendered requester photos and names in the approval queue. An Admin cannot approve a join request from an anonymous row.
**Amended (see D-109).** "Everywhere" means every other viewer. The user still sees their own profile photo.
**Amended (see D-129).** The placeholder applies wherever an event shows the person, in each event where their membership has Do Not Publish on. Another event shows the photo.
**Amended (see D-143).** Attendees returns initials for everyone until S-29 supplies the event-scoped flag and upgrades the shared avatar presigner.

### D-36 — GPS is transmitted for verification and not persisted
**Decision.** Stripped from the image file. A separate reading rides with the pre-flight request, is validated against the sub-event's coordinates, and is not written to the media record.
**Why.** v9.1's onboarding promised GPS never reaches the network while the pipeline sent a per-photo GPS reading with every upload and stored one per queued item. The promise was misleading as written, which matters more in a consent screen than anywhere else.
**Amended (see D-89).** The device keeps one GPS reading per sub-event with its time and sends it with the next pre-flight, instead of one per photo. The server still stores no coordinates, only the `venue_verification` row.

### D-37 — Known Limitations are written down rather than hidden
**Decision.** The spec carries a section stating plainly that DNP only protects people who install the app and opt in, that face-processing consent is obtained from the uploader rather than the subject, that downloads defeat every in-app control, that false-positive blurs will happen, that the verification gate is bypassable in principle, and that the Photographer link is a broad grant.
**Why.** Every one of these will be asked. A written answer beats improvising, and volunteering a limitation reads as competence while being caught hiding one does not.

---

# H. Infrastructure

### D-38 — One Oracle Always Free ARM instance, no provider rotation ~~(SUPERSEDED by D-78)~~
**Decision.** A single `VM.Standard.A1.Flex` in Singapore, permanently. One team member's Azure student credit held completely untouched as a standby for demo week.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-39 — No Docker; systemd, nginx, and certbot instead
**Decision.** Express and the worker run as systemd units behind nginx, with TLS from certbot.
**Why, stated correctly.** The reason is *not* that Docker is slow on limited hardware. On Linux, containers are namespaces and cgroups, not virtualization, and the runtime overhead is near zero. Saying otherwise in a viva will get you corrected. The real reason is that Docker buys portability between environments and there is exactly one environment. For a team that has never deployed anything, the container layer is one more thing to learn and one more layer between a failure and its stack trace.
**Replacement for what Docker would have given.** Pinned dependencies (`pnpm-lock.yaml`, an exactly-pinned `requirements.txt`) and a written `scripts/deploy.sh`.

### D-40 — The InsightFace model loads once at worker startup
**Decision.** Resident in memory, never lazy-loaded per job.
**Why.** This matters more than which cloud provider was chosen. Inference on a 2048px photo is roughly one to two seconds; a cold model load is several seconds. Lazy loading is the single most likely reason the demo would feel slow, and it is entirely avoidable.
**Related.** Run one worker process on a 2-core box, not two. The second core belongs to Express, Postgres connections, and nginx.
**Amended (see D-78).** The server has four cores. One worker process still holds (`docs/ARCHITECTURE.md` §5). How many ONNX Runtime threads it runs is measured on the server, not carried over from the 2-core reasoning.

### D-41 — React Native over Flutter
**Decision.** React Native with Expo.
**Why.** All three team members know React through prior MERN work, and there are more React jobs in the Pakistani market than Flutter jobs. The second reason is not a technical argument and does not need to be.
**Recorded here specifically because** an earlier iteration of this project had settled on Flutter and Riverpod, and the switch happened without a written rationale. That is exactly the kind of drift that gets re-litigated in month five when something is painful and nobody remembers why.

---

# I. Process

### D-42 — Retention windows live in one table
**Decision.** Photo soft delete 30 days, event soft delete 14 days, album visibility 30 days after close, expiry warning 7 days ahead, recoverable grace period 7 days.
**Why.** v9.1 had four windows scattered across four sections, one of them written as a range ("7 to 14 days") rather than a decision. Three people will implement three of them inconsistently if the numbers are not in one place.
**Amended (see D-130).** A deleted photo has no window. Deletion is permanent, nobody can restore it, and the worker deletes its files at once. The event, album and expiry windows stand.

### D-43 — Two notification channels, not four
**Decision.** Approval Alerts and Album Lifecycle only. Settings shows exactly two toggles.
**Why.** v9.1's Settings screen listed four toggles for two features, because Schedule Changes and Upload Activity had been deferred without updating Settings.

### D-44 — The demo script is the scope boundary
**Decision.** An eight-beat script lives in the spec, and anything not in it is not core scope.
**Why.** Scope discussions without an anchor drift forever. With one, "is this core?" becomes "does it appear in a beat?", which is answerable in five seconds.
**Corollary.** A seeded dataset that loads in ten seconds must exist before the defense, so that a WiFi failure does not become a live debugging session.
**Amended (see D-62).** The v11 script in spec §9 has nine beats. D-62 replaced this corollary's fallback with a recording.
**Amended (see D-77).** Pinch-zoom is core without appearing in any beat, the one named exception to this rule.
**Amended (see D-188).** Features of the program after Phase 6 enter scope through slices in `docs/WorkSlices.md`, and S-85 amends the spec §9 script to show them. A feature with no slice is still out of scope.

### D-45 — Every AI-generated line must be explainable by a human on the team ~~(SUPERSEDED by D-68)~~
**Decision.** Nothing merges if none of the three can explain it line by line. RLS policies and blur-pipeline code get a human read regardless. One hand-maintained `docs/ARCHITECTURE.md` is the source of truth rather than any agent session's memory.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-46 — The Do Not Publish recognition filter is viewer-scoped, not global
**Decision.** A face matched to a Do Not Publish user is hidden from the Recognized Faces strip for every viewer except that user, who sees their own face listed normally. Find My Photos works for them as it does for anyone.
**Why.** The first draft of v10 excluded those faces globally, which meant **Find My Photos returned nothing for a Do Not Publish user**. The one person who most needs to audit which photos contain them would have been the only person unable to search for them. It also broke the correction path in D-23, which assumes the subject can navigate to photos of themselves.
**Rejected.** The global exclusion, which is simpler and reads as a stronger guarantee. It is not stronger; it is the same guarantee for other viewers plus a broken feature for the subject.
**Implementation note that matters.** Write it as a read predicate parameterized by the requesting user, never as omitting the row at write time. The wrong version throws no error and passes every test written from another viewer's perspective, failing only for the subject.

### D-47 — The Admin's inability to verify a blur requester's identity is accepted, not solved ⚠ ~~(SUPERSEDED by D-83)~~
**Decision.** When a low-confidence manual blur request reaches the Review Queue, the Admin judges it from personal knowledge. There is no in-app reference image, because Do Not Publish hides the requester's profile photo from everyone including the Admin and the disputed face is already blurred. A legitimate requester whose score came back near zero contacts the Admin out of band.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-48 — Full-quality download of photographer originals is deferred ~~(VOID, see D-58)~~
**Decision.** Every download in v1 serves the 2048px version regardless of who uploaded the photo. The photographer's original stays in R2.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

---

# J. Applied from the resolution log (spec v11)

Two constraints settled a third of these before any of them were argued individually, and they are recorded here as a decision because everything below depends on them.

### D-49 — No real event is ever covered; the dataset is ~100 seeded photos
**Decision.** Development and the demo run on roughly 100 photos at 1 to 3MB each, under 500MB against a 10GB R2 budget.
**Why.** This is a project to defend, not a product to operate. Stating it plainly stops the team from paying design cost for scale it will never see.
**What this killed outright.** R2 storage pressure. The retention-of-photographer-originals problem. The worker-backlog argument against generating extra variants. Rate limiting as a build item (D-64).
**Cost.** ⚠ Anything justified by scale is now unjustified, which cuts both ways: several v10 decisions that read as prudent were prudent about a constraint that does not exist. Do not reintroduce one by reflex.
**Reopen if.** Someone decides to cover a real wedding. Nobody has.

### D-50 — The demo backend runs on the M1; the Oracle instance is provisioned anyway ~~(SUPERSEDED by D-78)~~
**Decision.** Express and the FastAPI worker run on the team's M1 behind a Cloudflare Tunnel named hostname for the demo. Supabase and R2 are unchanged. The Oracle ARM instance is still provisioned in week one, still runs production, and is still reachable during the defense.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-51 — ngrok is not the tunnel ~~(SUPERSEDED by D-78)~~
**Decision.** Cloudflare Tunnel with a named hostname.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-52 — Tap-to-blur is available only to users with Do Not Publish active ~~(SUPERSEDED by D-83)~~
**Decision.** The manual correction affordance renders only for users who have Do Not Publish enabled. Everyone else never sees it.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-53 — Hash the bytes being uploaded, not a re-encoded thumbnail
**Decision.** SHA-256 over the exact byte stream the client is about to PUT, after EXIF stripping and HEIC conversion.
**Why.** D-32 hashed the 300px WebP thumbnail. WebP encoders differ across iOS, Android and library versions, so the same source photo hashes differently on two devices and after any dependency bump. The dedup would have caught close to nothing while looking like it worked.
**Rejected.** Hashing the source file before processing, which is also deterministic but misses the case where the same photo arrives as HEIC on one device and JPEG on another.
**Amended (see D-96).** The hash is unique per event among finished rows, deleted ones included. Another user's unfinished row with the same hash is not a duplicate.
**Amended (see D-146).** Stage 1 re-encodes every photo (D-99), so the same photo hashes differently on two phones or after a library update. The case in Rejected, one photo arriving as HEIC on one phone and JPEG on another, does not match either. The dedup catches the same photo added twice on one phone and build, the case D-32 named, and no exact check catches more for less.

### D-54 — Curated and auto-added references are tracked separately ~~(SUPERSEDED by D-83)~~
**Decision.** One boolean column. Matching and Find My Photos use curated plus auto-added. The D-23 abuse check uses curated only.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-55 — A media row is not album-visible until processing completes
**Decision.** The album query filters on `processed_at IS NOT NULL`. Before that the photo is visible only to its uploader in My Media, with a spinner badge.
**Why.** The spec §3 lifecycle diagram had this right and spec §4.9 did not say it, and spec §4.9 is what the album gets built from. If visibility keys off upload completion, an unblurred photo is in the shared album for the length of the worker backlog. On an M1 with 100 photos that window is about a second, which makes the rule cheap rather than optional.
**Cost.** "A photo appears within seconds" is true when the queue is empty and degrades under a burst. Say that rather than claiming otherwise.

### D-56 — Do Not Publish cannot be activated without a reference image
**Decision.** Activation is blocked unless the user has at least one reference photo or a profile photo.
**Why.** Spec v10 made both optional and gated activation on a checkbox, so a user could complete a permanent, irreversible privacy action, see a static "Active" badge, and be protected against nobody, because the pipeline had no vector to match on. This is the same class of bug as D-34, where "Private mode" wrote to the camera roll: a name that promises something the mechanism does not do.
**Rejected.** Activating anyway and prompting for references afterwards, which leaves a window where the badge lies.
**Amended (see D-87 and D-91).** "A reference" means an accepted `face_reference` row: the worker found exactly one face in it. The last one cannot be deleted while Do Not Publish is active.
**Amended (see D-129 and D-141).** Activation is per event and needs an accepted reference in that event. The last one there cannot be deleted while Do Not Publish is on there. A profile photo is never a reference.

### D-57 — Personalized variants replace the crop-and-overlay design ⚠
**Decision.** For a photo with N Do Not Publish subjects the worker writes N+1 files: one public with every subject blurred, and one per subject with only that subject clear. One serving endpoint checks whether the requester is a subject and mints a presigned R2 URL for the correct file. Viewing and downloading use the same mechanism.
**Why.** The crop-and-overlay design in v10 cost four separate things: the `dnp_crop` table with the row-level policy D-45 names as the most dangerous SQL in the project, a client-side image-over-image overlay, a hard dependency of blur correctness on the stored width and height, and an authenticated compositing endpoint that would have routed media bytes through Express against Handbook §7's own rule. Pre-generated variants delete all four and replace them with one authorization check.
**Rejected.** Keeping the crops, which win decisively on storage at 5 to 20KB against a full file, and lose on everything else. D-49 made storage irrelevant, which is what let this trade flip.
**Also rejected.** Compositing on the client with `react-native-view-shot`, which is the cheapest possible fix for downloads alone and does nothing about the overlay or the `dnp_crop` policy.
**Cost.** ⚠ The subject's own views lose CDN caching, which affects one to three people per event. Mitigated with a one-hour presigned URL lifetime and an explicit `expo-image` cache key.
**Amended (see D-86).** The cache key is the signed object key plus `variant_version`, returned by the endpoint, so two accounts on one phone never share a cached file.
**Enables.** D-59.
**Amended (see D-209).** From S-60 the serving endpoint may sign a link to the server's own disk instead of R2. The check before it does not change.

### D-58 — No client-side resize, with a 4096px guard
**Decision.** Phone JPEGs upload as they are. If the longest edge exceeds 4096px, resize to 4096px. One pipeline for every role.
**Why.** Phone JPEGs are already 1 to 3MB, so the resize was solving a storage and bandwidth problem D-49 removed. Inference cost barely moves either, because InsightFace resizes internally to `det_size` for detection and crops to 112x112 for recognition; input resolution mostly costs JPEG decode time.
**Rejected.** Removing the resize entirely with no guard. The guard never fires on a phone photo and exists so a DSLR file dragged in during a rehearsal does not surprise anyone.
**What this deleted for free.** D-11's two client pipelines and the role branch. D-48 entirely. The download routing that `uploader_role_at_upload` used to drive (D-13). The `variant` worker job, which was also Phase 5's warm-up task, so Handbook §14 needed a new one.
**Amended (see D-99, D-146).** Stage 1 re-encodes every photo, so no JPEG uploads as it is. The guard fires on most photos from a phone that shoots 24MP or more by default, the iPhone 15 and later among them. A 12MP shot from the same phone, such as one from its ultra wide camera, passes under it.

### D-59 — Pinch-zoom and pan are restored
**Decision.** The full-screen viewer supports pinch-zoom and pan. Supersedes D-06.
**Why.** D-06 deferred them for exactly one reason: keeping an unblurred crop welded to the correct pixels through a gesture-driven transform. D-57 removed the crop, so the subject is looking at an ordinary image like everyone else and the self-visible marker is a static badge that cannot drift.
**Cost.** None to the privacy design. It is now a normal feature with normal cost, built if there is time.
**Amended (see D-77).** Core scope, not "if there is time."

### D-60 — Blur variant object keys carry a version ⚠
**Decision.** `{media_id}/public_v{n}.jpg` and `{media_id}/{subject_id}_v{n}.jpg`, with `variant_version` as an integer column on the media row, bumped on every regeneration and carried in the Realtime row update.
**Why.** The public file is a mutable derived artifact. Retroactive Do Not Publish regenerates it and so does a confirmed manual blur, while spec §4.13 also says it is cached client-side by `expo-image` and cacheable by any CDN in front of R2. With a stable key, every client that already loaded that photo keeps serving the pre-blur image out of its own disk cache. That is precisely the failure the feature exists to prevent, and it is invisible to any test written against a fresh client.
**Rejected.** Cache-busting query strings, which some CDNs ignore, and short cache lifetimes, which trade the bug for a bandwidth cost and still leave a window.
**Treat this as a correctness requirement, not an optimisation.** It is one integer column and it must exist before the first table does.
**Amended (see D-83).** "A confirmed manual blur" above is now a blur region, which regenerates the files the same way.

### D-61 — Judges use team-owned Android devices; there is no deferred deep link ⚠
**Decision.** Demo beat 2 runs on team-owned Android devices handed around, with the build installed and accounts signed in a week ahead. The deferred deep link claim is removed from spec §4.1.
**Why.** Firebase Dynamic Links shut down in 2025 and the replacements are third-party services. More to the point, this app will not be on either store in June 2027: it is an APK or a TestFlight build. TestFlight needs an Apple review pass and invited testers; ad-hoc provisioning needs UDIDs collected in advance. A judge arriving with an iPhone and no prior setup breaks the beat outright.
**Rejected.** Integrating a third-party deferred-linking service for a path that would never be exercised, and claiming the feature without testing it.
**Related.** Beat 3 already assumed an Android phone for the location-denial step, so the project was halfway to this decision.
**Amended (see D-189).** A borrowed iPhone joins on demo day for browsing only, installed from Xcode under a free account. Beat 2 and every live flow stay on team-owned Android phones.

### D-62 — The offline fallback is a recording, not a seeded dataset
**Decision.** A recorded walkthrough of the full script on local storage, on a USB stick and on a laptop in the room.
**Why.** D-44's corollary says a seeded dataset must load in ten seconds if WiFi fails. That dataset lives in Supabase, so a total network failure takes it too. D-50 does not help: the laptop moves compute, not the network dependency.
**Cost.** An afternoon, and it will probably never be used.

### D-63 — Proxy Blur is designed and deferred; the schema split happens now
**Decision.** Not built. Written into spec §6.2 in full. The `subject` row with a nullable foreign key to the auth user is created in the first migration regardless.
**Why.** The critique that produced this was correct and mattered: the team's own draft answer to the bystander question was "ask the Admin to enable Do Not Publish on her behalf," which is not implementable. Do Not Publish is a reference embedding plus a flag, so with no embedding an Admin flipping a switch blurs nobody. Proxy Blur is the real answer and it reuses a pipeline that already exists.
**Rejected.** Building it, because it is new scope on a locked spec and competes with nothing currently at risk. Also rejected: deferring the schema split with it, because retrofitting subject-versus-account against live rows is a real migration and adding it now is a column definition.
**⚠ The contradiction to prepare for.** The headline privacy answer is that the Admin owns the event and does not own anybody's face. Proxy Blur hands the Admin power over somebody else's face. The reconciliation: every Admin power points toward privacy. He can make a person less visible, never more. The subject-controlled guarantee is about the direction of harm, and stating that before being asked is worth more than the feature.

### D-64 — Manual blur rate limiting is designed and deferred
**Decision.** Not built in v1. Written into spec §6.2: cap at 10 requests per user per event, mark the requester on each Admin revert, disable after two reverts.
**Why.** The hole is real. Each tap applies immediately, so the similarity check catches requests individually and stops none of them in aggregate. It is also unreachable with 100 seeded photos and three people who know each other.
**Rejected.** Building it now. It is a counter column and one conditional, so if it ever looks like more than twenty minutes of work, something has gone wrong with the design.
**Amended (see D-83).** The cap applies to blur regions per user per event, since tap-to-blur is gone.

### D-65 — Blur geometry and blur strength are specified, not left to the implementer
**Decision.** Expand the detection box by 30 to 40 percent, apply an elliptical mask, and blur by downsampling then upsampling with a box blur on top.
**Why.** A tight InsightFace bounding box leaves hair, ears, jawline and clothing visible, and at a wedding where the guest list is known that is still identifying. A single light Gaussian pass is also partially invertible. Both are one line in the worker and both are answerable viva questions that nobody had an answer to.
**Amended (see D-171).** The strength has numbers: shrink the blurred area until its shorter side is 8 pixels, scale it back up, then a box blur one cell wide. A blur region uses the same rule.

### D-66 — Retroactive reprocessing never re-runs detection
**Decision.** The reprocess job compares stored embeddings against the newly-active reference set, then regenerates variants for matched photos only.
**Why.** Every face in every photo already has an embedding from its original processing pass. Re-running the model is the expensive version of a job that is milliseconds of cosine comparison. The naive reading of "asynchronous reprocessing" is the expensive one, which is why it is stated as a rule.

### D-67 — The Supabase keep-alive runs from GitHub Actions ~~(SUPERSEDED by D-163)~~
**Decision.** A scheduled workflow, not a cron on the compute box.
**Removed.** The rest of this entry is in git history: `git show 4a3f737:docs/DecisionLog.md`.

### D-68 — Code comprehension is not a merge gate, and simplicity is not an instruction to the agent
**Decision.** Supersedes D-45.

1. **Never ask an agent to simplify for its own sake, and never accept a simpler rewrite that costs correctness or efficiency.** Ask for the correct implementation. Correctness and efficiency come first; readability is a distant third and is not worth a bug.
2. **Understanding the codebase is not a merge gate and is not continuous.** It happens in the Phase 7 month reserved for rehearsal, to whatever depth the defense requires.
3. **The dangerous surfaces are still read before merging**, because that is a correctness practice rather than a comprehension one. The list: any RLS policy, the image-serving endpoint's authorization check, the upload queue's state machine, and auth or invite-token handling. Each is also paired with a negative integration test (Handbook §11), which is the mechanism that actually catches the failure.

**Why.** Two separate reasons, and they point the same way.

Instructing a model to write simple code is instructing it to write different code, not clearer versions of the same code. It drops error handling, collapses edge cases, and removes the awkward branch that existed for a reason. The output reads better and is wrong more often, which is the opposite of what the rule was trying to buy.

And the comprehension gate was solving a problem the team does not have. TypeScript and Python syntax is not the obstacle; the abstract logic of the application is already shared across all three of them; a panel asks about architecture and the demo rather than a specific function. The rule also grew with generated line count while gaining nothing from generation speed, which is the shape of a rule that quietly stops being followed and then provides false assurance.

**Rejected.** Keeping a softened version of the comprehension gate. A rule that is partly followed is worse than an explicit schedule, and Phase 7 is the schedule.

**Cost being accepted, stated plainly.** Generated code nobody has read will exist in this repo outside the named list, for months. If something breaks in an unfamiliar area during demo week, the debugging starts from zero. That is judged acceptable against a month of reserved reading time and a panel that does not examine code line by line.
**Amended (see D-188).** The month this entry reserves for reading the codebase is Phase 15, the buffer it calls Phase 7.
**Amended (see D-215).** The month this entry reserves for reading the codebase is Phase 17, the same buffer under a new number.

---

# K. Found while scaffolding the repo (2026-09-13)

Four gaps found by reading the spec, handbook and this log against each other before the first migration. Three would have failed silently. The fourth invited a stopgap that would have.

### D-69: The client thumbnail is served only for photos with no Do Not Publish face ⚠
**Decision.** The client keeps generating the 300px WebP thumbnail (spec §4.8.1 Stage 1) and PUTs it straight to R2 with its own presigned URL. It no longer travels in the pre-flight JSON. When `face_process` matches one or more Do Not Publish subjects, the worker also writes a blurred thumbnail for every file it writes, N+1 in total, at versioned keys, and points the rows at them. `reprocess` regenerates thumbnails along with the full files. A photo with no Do Not Publish face serves the client's thumbnail.
**Why.** v11 blurred every full-size file and no thumbnail. The client builds the thumbnail from the unblurred photo and the album grid shows it to every member, so a Do Not Publish face would have been clear in the grid and blurred one tap later. The pre-flight JSON also carried the thumbnail through Express, against Handbook §7.
**Rejected.** The worker writing every thumbnail, with the client never uploading one. One code path instead of two, and one fewer Stage 1 step. The reason it lost is not recorded yet (see Open items).
**What keeps it safe.** A replacement thumbnail always gets a new versioned key; nothing is overwritten in place (D-60). The row stays invisible until `processed_at`, so before the worker decides, the unblurred thumbnail reaches only its uploader (D-55).
**Cost.** ⚠ Two writers for one kind of file. The likely failure is `reprocess` regenerating the full files and forgetting the thumbnails, which throws nothing and exposes the face in the grid only. The S-25 negative test asserts on both.
**Amended (see D-83).** The client thumbnail is served only for a photo with no Do Not Publish face and no blur region (root invariant 13).
**Amended (see D-212).** The worker writes a versioned thumbnail from the verified photo for every photo, and the client's `upload_thumb_key` is never published (root invariant 13).

### D-70: R2 keys have one builder per key family
**Decision.** Replaces the "one place" rule in Handbook §3 and root invariant 12. The API builds upload keys, the original photo and the client thumbnail, in one function, and writes them onto the media row at pre-flight before presigning the PUT URLs. The worker builds every derived key, blurred files and blurred thumbnails, and writes those onto the rows. Neither side builds the other's keys. Whatever serves a file reads the column.
**Why.** Invariant 12 said only the worker builds keys, but the API has to presign an upload URL for a file the worker has never seen. The rule could not have been followed on the first upload, and an agent told to follow it would have invented a workaround.
**Rejected.** A Postgres function returning every key format, called by both sides. One place in the literal sense, at the cost of a round trip per key and the version-bump logic living in SQL.
**What still holds.** The drift the original rule prevented, two languages formatting the same key, still cannot happen, because each family has one builder in one language.

### D-71: Express queries Supabase as the caller ~~(SUPERSEDED by D-73)~~
**Decision.** The auth middleware builds a Supabase client from the caller's JWT for each request, so RLS applies to every API query. The secret key, which bypasses RLS, is used by the worker and by one clearly named module in `apps/api/src/db/` for operations that run before the caller has a membership row, such as resolving an invite token.
**Removed.** The rest of this entry is in git history: `git show 68b8257:docs/DecisionLog.md`.

### D-72: The `thumbnail_dims` warm-up job ships in Phase 3
**Decision.** Slice S-18a builds the worker skeleton (pgmq consumer loop, `/health`) and the `thumbnail_dims` job directly after S-12, with no ML dependency. Model loading and all face work stay in Phase 5. S-21 replaces `thumbnail_dims` with `face_process` on upload completion, and the two never run on the same upload.
**Why.** The album shows a row only once `processed_at` is set (D-55), and only the worker sets it. With the worker in Phase 5, the album built in Phase 3 would show nothing for two phases, and the obvious stopgap, setting `processed_at` in the completion endpoint, is root invariant 1 broken under a "temporary" label.
**Rejected.** Keeping the worker in Phase 5 and testing the album against seeded rows. It works, and it leaves the stopgap within reach for two phases.
**Watch for.** Once Do Not Publish users exist, `thumbnail_dims` is a publishing bug. It sets `processed_at` without blurring and points the public keys at the unblurred upload. On the same upload as `face_process`, it can publish the photo first or overwrite the blurred keys afterwards. S-21 deletes its enqueue, and the S-21 PR confirms nothing else enqueues it.
**Amended (see D-123).** `thumbnail_dims` acts only on a row whose `variant_version` is 0, so a message re-sent from the archive never points a row another job wrote back at the upload.

---

# L. Decided while completing ARCHITECTURE.md (2026-09-13)

The rule the team set for these: MomentLens is built for a demo, not a public deployment, so the more robust option wins only when it costs about the same to build.

### D-73: Express uses the secret key, and RLS denies direct access ⚠
**Decision.** Supersedes D-71. The API queries Supabase with the secret key and makes every authorization decision in its service layer. RLS is on for every table with no policies except `SELECT` on `media` and `event`, which Realtime needs. The app uses Supabase directly only for Auth and those two Realtime subscriptions.
**Why.** D-71 ran API queries as the caller so RLS would cover them. That holds for reads only. Writing as the caller needs RLS write policies, and the app can use those same policies directly with its own login, skipping pre-flight, for example by inserting a media row with `processed_at` already set. Face and subject data also needs per-viewer column filtering, which RLS cannot express. Fixing both meant server-only writes plus Postgres functions for every sensitive read. That costs clearly more than this option, and the risk it covers belongs to a public deployment.
**Rejected.** D-71 corrected as described above: more policies, SQL functions and two test paths. Per-table write policies with column revokes: more work than either, and a modified app could still make those writes.
**Cost.** ⚠ Handbook §5's reason for RLS no longer covers the API. A service function with a missing check returns another user's data and the database does not stop it. Every endpoint ships with a negative authorization test (another user, another event, the wrong role), and the image-serving check stays on the human-read list (D-68).
**Amended (see D-164).** The API logs in to Postgres as `momentlens_api`, which runs as `service_role`, the role the secret key stood for. RLS still never applies to the API, and the rest of this entry holds. PostgREST is gone, so no HTTP path reaches a table at all.
**Amended (see D-192).** If the API rewrite passes its parity gate, the API owns live updates, the two SELECT policies go with the Realtime container, and RLS denies everything.

### D-74: The worker does all face matching and stores the results
**Decision.** Embeddings are stored in pgvector `vector(512)` columns. The worker runs every comparison: when a photo is processed, when a subject's references change, and on a tap-to-blur. It writes the result onto the `face` row (matched subject, similarity, Unknown cluster). The API never compares vectors; Find My Photos and the face filters are indexed lookups.
**Why.** The worker never serves live requests (Handbook §2), so request-time matching would have put the similarity logic and thresholds in SQL functions as well as in the worker. Stored results keep every threshold in one codebase.
**Rejected.** pgvector similarity queries run by the API on each request. No re-match job, and two places to keep in sync.
**Cost.** New reference photos show up in Find My Photos only after a `reprocess` run. At this scale that is milliseconds of work (D-66).
**Amended (see D-83).** There is no tap-to-blur comparison any more. The worker compares on processing and on reference changes only.

### D-75: Ukasha owns ARCHITECTURE.md, and agents write it
**Decision.** Settles the ownership open item and replaces "you maintain it by hand" in Handbook §18.1 Rule 2. Ukasha owns `docs/ARCHITECTURE.md` and decides what it says. Agents write the text. An agent changes the file only to record a decision Ukasha made or what merged code actually does, in the same PR. It never edits the file to match code that disagrees with it, and it asks instead of filling in anything undecided.
**Why.** Rule 2 exists so the source of truth does not drift with each agent session. An owner deciding every change keeps that property. Typing the text by hand adds nothing to it.
**Rejected.** Writing the file by hand, which costs the owner's time and protects nothing that the owner's review does not.
**Cost.** Ukasha reviews every PR that touches the file, which adds to the bottleneck WorkSlices already warns about.
**Amended (see D-107).** The done stage writes a slice's `docs/ARCHITECTURE.md` change before the stack merges, as its own commit on the top branch, and Ukasha approves it in that PR. "In the same PR" means that commit, made before the merge.

### D-76: Development runs on the Oracle instance; the M1 demo stack goes up a month before the demo
**Decision.** Amends D-50 and Handbook §13 and Handbook §14.0 Phase 0. All three developers build against the Oracle instance on the dev Supabase project and the dev R2 bucket. The M1 demo stack (API, worker, Cloudflare named tunnel, stable project and bucket) goes up one month before the demo, at the start of Phase 7. The tunnel leaves Phase 0.
**Why.** Handbook §13 put the tunnel in Phase 0 for everyday remote testing, and the Oracle instance already gives the team a public HTTPS backend from Phase 0. The M1's advantage, faster inference (D-50), matters on demo day.
**Rejected.** The tunnel in Phase 0 as the everyday remote-testing setup.
**Cost.** The demo stack runs for the first time a month out. The M1 and Oracle share an architecture, so the remaining risk is configuration, which the Phase 7 rehearsal covers. If the M1 fails in demo week, Oracle only works as the fallback after its `.env` switches to the stable project, because the demo build logs in against stable.
**Amended (see D-78).** From 2026-10-15 development runs on an Azure Dubai VM instead of the Oracle instance, and the demo stack goes up on that same server rather than on the M1. The one-month timing stands.
**Amended (see D-190).** The stable stack goes up in Phase 7 and runs only during reviews, switched with `scripts/stage.sh`, instead of going up a month before the demo.
**Amended (see D-201).** No separate demo stack goes up. The demo runs on the dev stack, which takes only S-84's fixes after the 16 May 2027 freeze.

### D-77: Pinch-zoom is core, as a named exception to D-44
**Decision.** Amends D-59 and D-44. The single photo viewer ships with pinch-zoom and pan (spec §2.5) in S-22, although no demo beat shows it. It is the one named exception to D-44's rule that scope is what the demo script shows.
**Why.** Spec §0 and Spec §2.5 already called it core while D-59 said "built if there is time." The team judged it small: an agent has already built it in another project.
**Rejected.** Adding a zoom moment to beat 5, which would have changed the demo script.
**Watch for.** Pan and the pager's swipe compete for the same gesture while zoomed in, and zoom has to reset when the pager moves to another photo.

---

# M. Decided after benchmarking the worker (2026-09-16)

### D-78: One Azure VM in Dubai runs development and the demo from 2026-10-15 ⚠
**Decision.** Supersedes D-50 and D-51 and amends D-38 and D-76. From 15 October 2026 the API, worker, and self-hosted Supabase Lite stack run on an Azure VM in UAE North (Dubai) (`Standard_D4als_v7` or `Standard_F4als_v7`: 4 vCPUs, 8 GB RAM, x86-64), set up by `scripts/provision.sh` and `infra/supabase/setup.sh`. The team develops against it and the demo runs on it. The M1 is a development machine only, and there is no tunnel.
**Why.** UAE North (Dubai) yields the lowest measured round-trip latency to the team. Running the server ~2 hours/day during development with a static public IP and standard storage keeps costs within Azure for Students credits ($100 per member), rotated across team members' accounts when depleted. What the team develops and tunes against is what the panel sees, so an optimization measured during development holds on demo day. Demo morning stops depending on one laptop booting and a tunnel connecting. The free tier promises nothing, and Oracle halved the Always Free A1 allowance on 15 June 2026 without announcing it.
**Measured, 2026-09-15 and 2026-09-16.** InsightFace `buffalo_l` with detection and recognition only, on 17 openly licensed wedding and group photos resized to at most 4096px (D-166; corrected from 23 in P0-5).
- Time is a cost per photo plus a cost per face, because every face gets its own recognition pass. At two threads a 2-OCPU Oracle A1 instance took 0.40s per photo plus 201ms per face.
- With default threads over the whole set, that instance took 3.5 times as long as the M1.
- On one ONNX Runtime thread the M1 took 71.9s and the A1 took 170.7s, so an M1 core is 2.38 times an A1 core. Geekbench 6 single-core predicted 1.98 times, underselling the M1 by 20%.
- Threads scale on A1. Two threads ran 1.84 times as fast as one, and four ran 3.11 times as fast.
- Batching recognition gave identical embeddings and a 1 to 2% gain, so batching is not worth adding.
- The Azure v7 AMD cores are estimated to score comparably to or higher than an A1 core at four threads, providing headroom for InsightFace, Express, and local Supabase Lite.
**Rejected.** Staying on Oracle Always Free, which from 15 October is 2 OCPUs, where a median photo took 1.8s and a 40-face photo 8.4s, with no uptime guarantee. The M1 demo (D-50), which measured fastest but is a single laptop, a tunnel, and a different environment from the one the team develops against. Hetzner CPX32, at €35.49 a month after Hetzner's June 2026 price rise. A Netcup RS 1000 G12 root server was considered for its dedicated cores, but was ruled out because Azure in UAE North (Dubai) provides significantly lower measured network latency, can be funded across the team's Azure for Students subscriptions, and avoids international ID verification delays.
**Cost.** ⚠ Managed via student credit rotation. The server is x86-64 and the M1 is ARM64, so local and production no longer share the architecture D-38 and D-76 relied on, although InsightFace 2.0 installs as pure Python and its dependencies ship wheels for both. The network dependency on Supabase, R2 and the room's WiFi is unchanged (D-62).
**Reopen if.** The benchmark on the Azure Dubai server at four threads is slower than the pessimistic end of the estimate, meaning a median photo over 0.86s or a 40-face photo over 4.0s.
**Open.** How the stable database sits beside development on one server by Phase 7 (`docs/ARCHITECTURE.md` §7). The location is UAE North (Dubai), and the demo-week fallback by D-79.
**Amended (see D-107).** This entry supersedes D-38, as D-38's heading says. "Amends D-38" above understates it.
**Amended (see D-165).** The VM is a `Standard_B4ls_v2`: 4 burstable vCPUs on 2 hyperthreaded Intel cores, and 8 GB. The Azure for Students subscription has no quota in UAE North for the two sizes named above. The estimate for v7 AMD cores no longer applies, and the benchmark runs with burst credits and again without.
**Amended (see D-166).** The bar below applies to the run with burst credits, at the faster of two and four ONNX Runtime threads, not at four threads.
**Amended (see D-190).** The open item is settled: the stable stack and the dev stack share the server, and only one runs at a time.
**Amended (see D-201).** The server runs one stack. The switch between a dev and a stable stack that D-190 planned is dropped, and the demo runs on the dev stack.

### D-79: The standby is a rotation across three student credits, and it runs only twice ⚠
**Decision.** Amends D-38. The demo-week standby is not one untouched Azure credit. It is the team's Azure for Students, AWS and GCP credits, held across the three members and used in that order, moving to the next when one runs out. The standby VM is created for the Phase 7 rehearsal, deleted, and created again for demo week. It never runs between those two windows.
**Why.** D-38 rejected rotation for two reasons and one of them is gone: D-67 moved the Supabase keep-alive to GitHub Actions, so it no longer lives on the box that would be moving. The other, that each migration costs days, stands and is accepted knowingly. What it buys is a standby that outlives any one credit, because a VM existing for two short windows spends almost nothing, while a single credit expires on the calendar whether or not anything runs on it.
**Rejected.** A warm standby running continuously, which spends a credit to guard against something that has not happened. One provider with no successor, which is D-38's plan and ends the day that credit expires.
**Cost.** ⚠ The rehearsal proves one provider. Switching later makes it stale, and a different image or firewall model is exactly where `scripts/provision.sh` would break. Ubuntu 24.04 everywhere keeps that small, and the script refuses anything else.
**What makes it real.** Handbook §13's three criteria. The script exists. The DNS record is written down in `docs/ARCHITECTURE.md` §7, with the registrar, the A record and its 300s TTL. The rehearsal is still owed, half a day in Phase 7.
**Amended (see D-163).** The database now lives on the server's disk, so a swap to the standby has to carry it, which R2 never needed. How it moves is Open, and the rehearsal has to move it too. D-67, which the Why line cites, is superseded, and no keep-alive runs anywhere now.
**Amended (see D-188).** The rehearsal this entry places in Phase 7 now happens in Phase 15, the buffer before the demo.
**Amended (see D-215).** The rehearsal happens in Phase 17, the same buffer under a new number.

---

# N. Decided while making the docs addressable (2026-09-19)

### D-80: The docs are retrieved by id through one command, not by grepping headings
**Decision.** Every heading in `docs/` is an addressable chunk whose id is its GitHub anchor slug, scoped by file. Section numbers (`spec §4.11.4`, `hb §13.3`) are aliases computed from the heading, not the key. `scripts/docindex.mjs` parses the five docs, derives an abstract per chunk, resolves all 783 cross-references and builds the backlinks; `scripts/doc.mjs` is the only retrieval command (`doc`, `slice`, `why`, `grep`, `toc`, `check`). `pnpm docs:check` fails on a dangling citation, a code fence that is unbalanced or indented out of use, a `D-nn` heading the parser cannot read, a duplicate slug, a duplicate section number or a duplicate id, and nothing else. It reads the five docs plus every source file under `apps/`, `worker/`, `scripts/`, `supabase/`, `.github/` and `.claude/` for backlinks, so `doc why` reaches the code that enforces a decision, but only the docs and the files that route to them can fail the gate. The index is derived on every run, in about 40ms, and never written to disk, so there is no generated file to commit, to conflict on, or to go stale.
**Why.** The five docs are a relational database in heap files: 80 decisions, ~70 spec sections, 41 slices, 783 resolved cross-references, no index. The recipe this replaces made every lookup a full scan plus line arithmetic, and it was wrong: `grep -n '^#'` reports the `#` comments inside fenced blocks as headings, so agents have been seeing a phantom section in the handbook. Loading slice S-21 cost about 12 commands and 9,800 tokens of documents following the recipe the old slice skill prescribed, or about 7,000 if you already knew which lines to cut. It now costs two commands, because §4.11.4 is too large to print, and about 4,600. Decomposed over all 41 slices from the old recipe to the new command, holding one variable at a time: retrieving by line range instead of listing headings is 63% of the saving, numbering the sub-sections and narrowing the citations is 30%, and the scripts themselves are 7%. The scripts are the smallest lever and still worth keeping, because they deliver the other two by default to someone who does not know the corpus, and because they carry the warning paragraph, the phase paragraph and the superseded flags that no retrieval technique finds on its own.
**Rejected.** A precomputed transitive closure of the citation graph, which is what the first draft specified. Measured on S-21's four seed decisions, the closure saturates at **23 of 80 entries and about 7,100 tokens**, more than the retrieval it was meant to replace, and it drags in four superseded entries, D-06, D-45, D-50 and D-51. Depth 1 with one-line stubs replaced it, and the walk refuses to expand a superseded decision.
**Also rejected.** An inline `<!-- @id -->` marker above all 259 headings: an agent rewriting a paragraph reflows the region and drops a comment line that is not part of any sentence, while a heading survives because it is load-bearing text. A hand-maintained tag taxonomy and alias map, on the grounds that nobody wants a standing authoring job; the sub-part citations (`§2.1 Phase B`, `hb §14 Phase 5`) were normalized into real section numbers once instead. A committed index file, which `lint-staged`'s prettier pass rewrites after the generator writes it, failing `format:check` on the first commit. Blocking CI on abstract drift, which fires on typo fixes. The read-path staleness warning that replaced it was dropped too, after three attempts failed to make it fire on a real edit without also firing on reformats. One file per decision (`docs/decisions/D-57.md`, the adr-tools and MADR convention), which would dissolve the parser, the append conflicts and the inverted index by construction, and was rejected because the log reads as one document, the team reads it that way, and 79 files is worse for a human skimming.
**Measured.** Over all 41 slices, with `cl100k_base` and the tool-call framing counted as well as the text: 91,000 tokens and 43 calls through `doc slice`, against 89,000 and 105 calls fetching only the cited sections by hand from someone who already knows every section number, 118,000 and 146 calls fetching everything the brief carries, and 180,000 and 313 calls following the heading-listing recipe this replaced. On tokens the command and expert hand retrieval are level, and slice by slice the command is the more expensive one on 35 of 41, because every brief carries a phase paragraph, a provenance line per section and the rows of its dependencies. It earns its place on the call count and on the three things hand retrieval drops silently, not on the token count. The printed `~N tok` figures are an estimate with no dependency, fitted to this corpus against `cl100k_base`: 85% of chunks land within 10%, the corpus total within 0.1%.

**Cost.** Two scripts to keep working on three machines, one of them Windows. Every part is built to degrade to the current state rather than to a wrong answer: ids derive from headings, retrieval never throws and never exits non-zero, every section carries a number that `grep` finds without the tooling, and the grep fallback stays documented in root `CLAUDE.md` on purpose. If both scripts are deleted the corpus is still better addressed than it was before this entry. `docs/ARCHITECTURE.md` gained two `<!-- abstract: -->` comments, which record neither a decision nor merged code, so D-75 takes an explicit exception for them in this PR.
**Amended (see D-206).** A section becomes a menu over 1,300 tokens, not 800, and briefs come out the same. The counts were fitted to another model's tokenizer and read 38% low for the models that run here, so the weights went up 1.6 times and the limit with them.
**Reopen if.** The corpus outgrows a linear scan, which at 300 chunks and roughly 45ms it is nowhere near, or the team stops running `doc` and goes back to grep, which would mean the command is not earning its place.
**Amended (see D-107).** The gate also fails on a slice row with the wrong number of cells, a Depends-on cell that holds anything but ids, a dangling citation in `AGENTS.md` or an agent file, and an unowned spec section whose children are all unnumbered.

### D-81 — Every slice opens with a read-back, and the docs are a draft rather than a contract
**Decision.** `/slice` produces a read-back before anything is written: what the slice is in one paragraph, how it would be built and which files that touches, what interface it inherits from the slices it depends on and what later slices will read from it, every edge case with "the docs do not say" where that is the honest answer, everything the docs get wrong about it with section ids, and the invariants and human-read surfaces it touches. Work stops there until the owner says go or fixes the docs for that slice and its dependencies. Alongside it: the docs are a draft. An agent that finds two sections disagreeing says so and proposes the wording instead of picking one or inventing a reading that reconciles them. The numbered invariants in root `CLAUDE.md` and the entries in this file are decisions rather than descriptions, so those get raised and ruled on rather than routed around, and `docs/ARCHITECTURE.md` still wins over the spec and the handbook when they disagree (D-75).
**Why.** Eight reviews of the corpus found something real every time, and the last three were still finding contradictions that would have produced wrong code: a handbook paragraph that told you to drop the two RLS policies the project needs, two spec sections disagreeing about a cap, a job with two different trigger lists. Fixing the documents ahead of time is unbounded, because the next review finds the next thing. Fixing them one slice deep, at the moment someone is about to build that slice, is bounded and happens when the reader has the most context they will ever have about it. It also stops the failure this corpus makes easy: an agent reading a contradiction, choosing the reading that lets it proceed, and building from it silently.
**Cost.** One more stop before every slice, and the owner has to read it. That is the trade: one round of reading against a class of silent bug that has appeared in every audit so far. The read-back is also where the docs stop being a thing to be defended, which is a real change in posture for a corpus this heavily cross-referenced.
**Reopen if.** Three consecutive read-backs turn up nothing worth fixing, which would mean the corpus has converged and the stop is pure overhead.

---

# O. Found in the whole-corpus audit (2026-09-23)

Written by the audit and ruled on by Ukasha the same day. D-82 and D-84 to D-87 were accepted. The audit's draft of D-83, a refusal rule for tap-to-blur, was rejected, and D-83 records Ukasha's ruling instead.

### D-82: Pre-flight resumes a crashed upload and enforces every upload rule the API owns
**Decision.** Pre-flight checks, in order: the caller is an active member, the event is not deleted and the album is open; then the hash; then, for a new row, the 2,000-photo cap and verification. A row with the same hash that the same caller created and never completed is not a duplicate: pre-flight re-signs PUT URLs for its existing keys, and a resumed upload skips the cap and verification it already passed. `media.uploaded_at` marks completion. The completion call sets it only while it is null and enqueues the job in the same transaction, so a retried completion enqueues nothing.
**Why.** Pre-flight inserts the media row, hash included, before any byte reaches R2. An app killed between pre-flight and completion retries on the next launch, the dedup lookup finds its own unfinished row, and the photo is rejected as a duplicate with no prompt. The queue marks it done and the row never gets processed. That is the upload queue's state machine losing a photo with no error (D-68). Separately, album state (D-12), membership and the upload cap were enforced only in the app, and D-73 puts every rule in the API.
**Rejected.** Inserting the row at completion, which breaks D-70, because the upload keys go onto the row before the PUT URLs are signed. Asking R2 whether the object exists, which puts a network call inside the endpoint that must stay cheap.
**Cost.** The album-open check blocks every upload until an Admin opens the album, and the toggle only arrives in S-31. S-12 builds the check switched off and S-31 turns it on, as Phase 3 does with the verification gate.
**Amended (see D-95 and D-96).** Pre-flight's insert and completion run in SQL functions, completion checks both objects in R2, and another user's unfinished row with the same hash is not a duplicate.
**Amended (see D-122).** Verification comes before the cap, which `start_upload` counts. When the caller's own unfinished row and another user's finished row share the hash, pre-flight resumes and completion answers `duplicate`.

### D-83: Tap-to-blur is removed; a missed face is fixed with a blur region anyone can draw ⚠
**Decision.** Supersedes D-23, D-25, D-47, D-52 and D-54; amends D-24, D-26, D-64 and D-74. Automatic matching blurs a face that matches a Do Not Publish subject at or above the match threshold, and nothing else is blurred automatically. There is no tap-to-blur and no Admin queue for loose matches. Any Guest or the Admin can draw a rectangular blur region on a photo in the album. It applies at once to the public file, every subject's file and all their thumbnails, is stored in `manual_blur_region`, and every later regeneration applies it (root invariant 6). The person who drew it and the Admin can remove it. With no tap-to-blur there are no auto-added references, so every reference is one the user uploaded.
**Why.** Tap-to-blur needs a detected face to tap, and the miss that matters most is a face the detector never found, which a region covers and a tap cannot. A queue for loose matches would flood: at a wedding of relatives a loose match is usually a cousin, so it would flag almost everyone against someone. The Admin is busy all night and guests care about their privacy, so a blur that applies at once with a restore as the fallback beats a face left visible while it waits for anyone.
**Rejected.** The audit's first draft of this entry: keep tap-to-blur and refuse a tap on a face already matched to another subject. A loose-match band sent to the Admin, blurred or visible while it waits.
**Cost.** ⚠ Any Guest can blur any part of any photo until its drawer or the Admin removes it. D-23's similarity check no longer stands between a guest and the bride's face, so abuse is caught only by the Admin looking at the Review Queue. A face below the match threshold stays visible until someone draws a region over it. D-64's rate limit is the designed answer if abuse ever appears.

**Amended (see D-170).** A region applies when the `blur_region` job finishes, not at the moment it is drawn. Until then every viewer sees the previous file. The drawer lists their own regions on a photo, and only the Admin lists everyone's.
### D-84: Joining an event re-matches the new member's references
**Decision.** When a subject with references becomes an active member of an event, by auto-approve or by an Admin's approval, the API enqueues `reprocess` for that subject in that event.
**Why.** `face_process` matches against the subjects who are active members at the moment a photo is processed (D-74). A Do Not Publish user who joins after photos were uploaded stays unblurred in all of them, and nothing reruns the match. The same gap leaves Find My Photos missing every photo taken before the user joined.
**Rejected.** Matching against every subject in the system, which D-74 and spec §4.11.4.5 scope to event members on purpose.
**Cost.** One enqueue on each join path. The job is milliseconds of cosine comparison (D-66).
**Amended (see D-129 and D-141).** References belong to one event, so a new member has none there and the join enqueues nothing. The job runs for a removed member who rejoins, whose references in the event survived the removal.

### D-85: A Venue QR verifies the sub-event running at its venue when it was scanned
**Decision.** The QR payload carries the venue and its `qr_secret`, never a sub-event. The device stores the scan time with the payload. At pre-flight the API checks the secret and writes a `venue_verification` row for the sub-event at that venue that was In Progress at the scan time, by spec §4.3's rule. A scan while nothing at that venue was In Progress verifies nothing.
**Why.** `docs/ARCHITECTURE.md` §2 prints one QR per venue, shared by every sub-event there. Spec §2.5.1 said the payload names a sub-event, and D-15 makes verification per sub-event. With one QR per venue and no time rule, a scan at the mehndi would verify the nikkah held in the same hall, which is the case D-15 rejected.
**Rejected.** One QR per sub-event, which puts near-identical posters on one wall and leaves the Guest to pick the right one. Verifying every sub-event at the venue, which is simpler and breaks D-15.
**Cost.** The scan time comes from the device clock, so a modified client can choose it. The gate was never a security boundary (D-16).

### D-86: The image cache key is the signed object key plus `variant_version`
**Decision.** Amends D-57's cache-key mitigation. The serving endpoint returns, with each presigned URL, a cache key built from the object key it signed and the row's `variant_version`, and a flag saying whether the file is the requester's own variant. `expo-image` caches under that key, and the flag drives the self-visible marker. Logging out clears the image disk cache. The endpoint takes a batch of media ids, so a grid page costs one request.
**Why.** A key of media id plus version is the same for the public file and a subject's variant. On a shared phone, and the demo hands team phones around (D-61), the next account to log in would get the subject's unblurred variant from the disk cache. An object key names one file whose bytes never change (D-60), so it cannot hand one viewer another's file. The app also had no way to know when to draw the marker, since it never learns who the subjects are.
**Rejected.** Caching by URL, which rotates every hour and defeats the cache. Deriving the marker on the client, which needs subject identity the client must not have (root invariant 4).

### D-87: Do Not Publish always keeps a reference to match on
**Decision.** Amends D-56. Activation counts accepted `face_reference` rows, those in which the worker found exactly one face (D-91), so a photo still being processed, or one the worker rejected, does not unlock activation. While Do Not Publish is active, the API refuses to delete the last accepted reference.
**Why.** D-56 blocked activation without a reference, and nothing stopped the user deleting every reference afterwards, which puts the badge back to reading "Active" while it protects nobody. "Has a reference photo", the spec's wording, was also true before `reference_process` ran and when the photo held no usable face.
**Rejected.** Allowing the deletion behind a warning, which is the failure D-56 exists to prevent.
**Amended (see D-83).** The audit's draft also made `is_curated` a generated column. With no auto-added references that column has nothing to distinguish, and it is dropped.
**Amended (see D-91).** A reference counts only once `reference_process` has accepted it with exactly one face. A pending or rejected one does not.
**Amended (see D-129 and D-141).** References and the flag are both per event. Activation in an event counts accepted references in that event, and the API refuses to delete the last one there while that event has Do Not Publish on.

---

# P. Ukasha's rulings on the audit (2026-09-23)

### D-88: A sub-event ends at its scheduled end, and the event spans its sub-events
**Decision.** Supersedes D-19; amends D-20. A sub-event is In Progress from its start to its end. The event runs from its first sub-event's start to its last sub-event's end, computed on read and never stored, so an event needs at least one sub-event and the 14-day cap applies to that span. There can be stretches inside the event when no sub-event is In Progress, and the capture FAB is hidden then (D-20). When a sub-event runs late, the Admin delays it.
**Why.** Sub-events are planned across several days, and the host knows ahead of time when one will run late or move. Adjusting one with Delay takes under a minute. D-19's rule kept a sub-event open until the next one started, which across a multi-day event holds capture open overnight.
**Rejected.** D-19's rule, In Progress until the next sub-event starts.
**Cost.** A sub-event that overruns closes capture at its scheduled end until the Admin delays it, which is the failure D-19 was written for: a late baraat with no in-app camera. "+ Add Media" is not time-gated, so photos taken with the phone's own camera can still be added to that sub-event afterwards.

### D-89: Verification belongs to the person, and photos carry no location
**Decision.** Amends D-16 and D-36. A `venue_verification` row is for one person and one sub-event. When the device's local GPS check passes, it stores that one reading with its time, as it stores a Venue QR scan (D-85), and sends it with the next pre-flight. The server checks the reading against the venue and the sub-event In Progress at that time, then writes the row. Photos carry no location, so a photo taken with location off, or imported from the gallery, uploads once the person is verified for its sub-event.
**Why.** Some guests keep location off, and a gallery import was never captured by the app, so neither has a capture-time reading. Verification was always about the person being there. The photo's own location added nothing but a way to fail.
**Rejected.** A reading attached to every photo, the previous design, which blocks gallery imports and location-off photos. Reading the GPS out of a gallery photo's EXIF.
**Cost.** The person has to be at the venue with GPS on at least once during the sub-event, scan its QR, or be Force Verified. Less location data leaves the phone than before: one reading per sub-event instead of one per photo.

### D-90: A Public capture is also saved to the phone's gallery
**Decision.** Amends D-34. A photo captured in Public mode is saved to the phone's gallery as the camera took it. A Local Only capture is not. The copy that uploads is the stripped one (spec §4.8.1).
**Why.** Guests expect photos from a camera to appear in their camera roll.
**Rejected.** Keeping Public captures out of the gallery.
**Cost.** The gallery copy keeps its EXIF, location included, and syncs wherever the phone syncs its gallery, like any camera app's photo. The app needs write access to the gallery, which `expo-media-library` already provides for downloads.
**Amended (see D-153).** Public capture requires gallery write access, and a durable draft waits for gallery success before upload. An interrupted gallery write with an unknown result requires an explicit retry warning about a possible extra copy.

### D-91: A reference photo must show exactly one face
**Decision.** Amends D-56 and D-87. The API records a new reference photo as `pending`. `reference_process` accepts it with its embedding when it finds exactly one face, and otherwise rejects it as `no_face` or `multiple_faces`. The app waits for that status and shows the reason, for several faces: "Multiple faces detected. Please upload a solo photo where only your face is visible." A profile photo with no face or several is still the avatar, but it is not used as a reference. Only accepted references count toward activation and the last-reference rule.
**Why.** An embedding from a group photo may be someone else's face, which would blur the wrong person and miss the subject.
**Rejected.** Rejecting with a 400 at upload, which needs face detection in Express, against root invariant 5 and the rule that the worker never serves live requests (Handbook §2). Taking the largest face, which is a guess.
**Cost.** The rejection arrives a few seconds after the upload rather than with it, so the app polls the reference until the worker has decided.

**Amended (see D-141).** A profile photo is never a reference, so it gets no check. Each reference photo belongs to one event, and the one-face rule applies to each.
**Amended (see D-172).** A reference whose job fails for good is rejected as `failed`, so the app stops polling.
### D-92: The worker runs `buffalo_l`
**Decision.** The worker uses InsightFace's `buffalo_l` model pack, with the detection and recognition modules only, the configuration D-78 benchmarked. `buffalo_s` is not a fallback.
**Why.** Blur and Find My Photos both rest on recognition accuracy, and a missed match is the costly failure (spec §4.11.4.5). `buffalo_l` is the more accurate pack, and D-78's timings were measured on it, so the latency the team knows is the latency of the model it ships.
**Rejected.** `buffalo_s`, faster with lower accuracy, which trades away the one property a missed blur costs.
**Cost.** A larger model and slower recognition on large group photos: D-78 measured about 200ms per face at two threads on the free-tier instance.
**Amended (see D-210).** From S-86 the worker runs SCRFD-500M at two sizes and EdgeFace-Base, and `buffalo_l` goes.
**Reopen if.** The benchmark on the Azure Dubai server misses D-78's bar.

### D-93: The image-serving endpoint is built in two steps, S-13 then S-21
**Decision.** Changes the slice plan, not D-57. S-13 builds the one image-serving endpoint: a batch of media ids, the check that the requester may see each one (`docs/ARCHITECTURE.md` §1), the public file and public thumbnail only, and the cache key (D-86), with its negative test written first. S-21 adds the subject's own file and the own-variant flag to that same endpoint. There is still one endpoint and one check.
**Why.** The album grid in Phase 3 has to show photos, and the endpoint used to arrive in Phase 5. Whoever built S-13 would have written a second serving path, against root invariant 3, or waited two phases.
**Rejected.** A stopgap path in S-13 that S-21 replaces, which is the second path under another name. Moving S-13 after S-21, which leaves Phase 3 unable to show its own uploads.
**Cost.** The serving check, a human-read surface, moves into Phase 3 and into B's slice, so Ukasha reads S-13's PR. S-13's brief grows by about 2,800 tokens, to about 8,900, the largest in the plan (estimated).

### D-94: One set of API conventions for paths, errors and status codes
**Decision.** Handbook §5.3 holds them. Paths are plural nouns under the resource that owns them. Bodies are JSON with camelCase fields, named as the zod schemas name them. Every error has one body, `{ "error": { "code", "message" } }`, whose schema is `ErrorResponse` in `packages/shared-types`, and `code` is a snake_case string the app switches on. Status codes: 400 invalid input, 401 no session, 403 not an active member or the wrong role, 404 not found or deleted, 409 a state conflict such as a duplicate, a closed album or an unverified uploader, 422 a limit reached.
**Why.** No doc named a path, an error body or a status code beyond `GET /health`, so every slice's schema stage would have invented its own and the app would need an error parser per screen.
**Rejected.** Leaving it to each slice.
**Cost.** One schema and one handbook section, written before S-01.
**Amended (see D-109).** The handbook section came before S-01. The `ErrorResponse` schema did not, and S-01's schema PR writes it, as Handbook §5.3 says.

### D-95: Pre-flight's insert and completion run in SQL functions
**Decision.** Amends D-82. The API calls both with `rpc`, because supabase-js holds no transaction and pgmq is not on the Data API.
- `start_upload` locks the event row, counts the event's media rows that are not soft-deleted, finished or not, refuses at 2,000, and inserts the new row with its upload keys.
- Before completion the API sends R2 a HEAD for both objects. If either is missing it answers `upload_missing` and the phone uploads again. It does not check the album a second time.
- `complete_upload` checks that the caller uploaded the row, sets `uploaded_at` while it is null, stores the photo's size from the HEAD, and sends exactly one message to pgmq, all in one transaction. A repeated call changes nothing and answers `completed`. It answers `duplicate` when another finished row in the event has the same hash (D-96).
**Why.** Updating the row and enqueueing in two calls looks right, throws nothing, and loses the job on a crash between them. An unlocked count lets two pre-flights at 1,999 both insert. A completion with nothing behind it in R2 leaves a row the worker can never process, which never gets `processed_at` and fails in silence.
**Rejected.** Two supabase-js calls. The HEAD in pre-flight, which D-82 rejected for cost; completion runs once per photo.
**Cost.** Two migrations in S-12, two R2 requests per completion, and a row lock on every new-row pre-flight.
**Amended (see D-164).** The API calls both functions with one SQL statement on its own Postgres connection, since there is no `rpc` and no Data API. They stay SQL functions, because each holds its lock and its queue send in one transaction whoever calls it.
**Amended (see D-122).** Both functions lock the event row `FOR NO KEY UPDATE` and decide the hash outcome under the lock. Completion looks up the row and checks the uploader, the membership and the event before the HEAD, and a row that no longer exists answers `duplicate`.

### D-96: A duplicate is a finished photo with the same bytes, deleted or not
**Decision.** Amends D-53 and D-82. `media.content_hash` is unique per event among rows with `uploaded_at` set, soft-deleted rows included. Pre-flight treats a finished row with the hash as a duplicate even when it was deleted. The caller's own unfinished row is a resume (D-82). Another user's unfinished row is not a duplicate: both upload, the first to complete wins, and the second completion deletes its own row and objects and answers `duplicate`.
**Why.** One guest's crashed upload blocked every other guest's copy of the same photo, often the same forwarded image, until that guest reopened the app, which might be never. Treating a deleted photo as new would let a restored photo collide with its re-upload.
**Rejected.** An index that skips deleted rows, which makes Restore fail once the photo was uploaded again.
**Cost.** A photo someone deleted can never be uploaded to that event again. Two guests can both spend the upload on the same photo before one of them loses.
**Amended (see D-122).** Two completions of one hash take turns on the event lock, so the second answers `duplicate` instead of failing on the unique index.
**Amended (see D-130).** A deleted photo is no longer a duplicate. The hash is unique among finished rows that are not deleted, so the same bytes upload again as a new photo. Nothing restores the old row, so the collision this entry guarded against cannot happen. A finished photo that is not deleted still blocks its copies.

### D-97: S-11 owns the phone's upload loop and its queue states
**Decision.** S-11 builds the loop that sends pre-flight, PUTs both files, calls completion and moves each queue item to the state its answer leads to. `docs/ARCHITECTURE.md` §4 holds the table from each answer to a state. S-10 builds the queue's storage and its badges. S-11 is a human-read slice (D-68). It depends on S-12, and S-12 now depends on S-03 and S-04 for its tables instead of on S-11.
**Why.** No slice claimed the transitions, which are the upload queue's state machine, and nothing said what each pre-flight answer does to an item.
**Rejected.** Splitting the loop between S-10 and S-12.
**Cost.** S-11 grows and needs a human read.

### D-98: Pre-flight carries the capture time
**Decision.** The phone sends the photo's EXIF capture time with pre-flight. When the photo has none, the API uses the time of the pre-flight. `media.captured_at` holds it.
**Why.** `captured_at` was a column nothing wrote. The API cannot read the file (root invariant 5), and no worker job set it.
**Rejected.** The worker reading EXIF, which adds a write after publishing and leaves the order unknown until it runs.
**Cost.** One field in the pre-flight schema. The phone's clock and EXIF are trusted, which only affects sort order.
**Amended (see D-147).** The phone sends the time the photo entered its queue when the photo has no EXIF time, so the pre-flight time stands in only for a request that carries none.

### D-99: Stage 1 rotates the pixels, and every box and region is a fraction of the stored image
**Decision.** Stage 1 applies the EXIF orientation tag to the pixels, then strips the tag with everything else but the timestamp, so the uploaded file is upright and carries no orientation. Every face box and every blur region is stored as fractions of that file's width and height, so one set of numbers fits every file and thumbnail of the photo.
**Why.** The phone kept the orientation tag. An app drawing on the rotated image and a worker reading raw pixels disagree about where a rectangle is, and the wrong area gets blurred with no error.
**Rejected.** Keeping the tag and trusting every reader to honour it, which is one missed flag away from a silent leak.
**Cost.** It replaces "keep timestamp and orientation" in spec §4.8.1. Stage 1 already re-encodes the file.
**Amended (see D-146).** Stage 1 strips the timestamp too. No installed library writes EXIF, and nothing reads the timestamp, since pre-flight carries the capture time (D-98).

### D-100: A sub-event with photos cannot be deleted, and editing one moves nothing
**Decision.** The Admin can delete a sub-event only while it has no photos, and never the event's last one (D-88). Editing a sub-event's name, venue or times moves no photo and no `venue_verification` row. Other phones learn of an edit or a Delay when they next fetch the event, on foreground and on reconnect. `sub_event` has no Realtime.
**Why.** Nothing said what deleting or moving a sub-event does to the photos in it, and a guess either deletes photos or leaves them with no section.
**Rejected.** Moving a deleted sub-event's photos into another one, which mislabels them without telling anyone. Realtime on `sub_event`, which needs a third RLS policy (D-73).
**Cost.** A sub-event that already has photos can only be renamed or moved, not removed.
**Amended (see D-121).** Other phones learn of an edit or a Delay from `GET /events/{eventId}/sub-events`, which the app refetches on foreground and on reconnect. The photo check on delete arrives with S-12's `media` table.

### D-101: The invite link is the `momentlens://` scheme, for now
**Decision.** An invite link is `momentlens://invite/{token}`. It opens the app when the app is installed and the chat app hands the link to the system. Where it does not, the person types the 6-character shortcode (spec §4.1). https App Links and Universal Links wait.
**Why.** The scheme needs nothing on the server, and the shortcode already covers every chat app that will not open it.
**Rejected.** https links on the demo domain now, which need `.well-known` files on nginx and matching app configuration.
**Cost.** Some chat apps show the link as plain text, so a guest there joins by code.
**Reopen if.** Joining by code is where the demo stumbles.

### D-102: One Admin per event, the 150 cap counts Guests, and removal is a state
**Decision.** Amends D-33. An event has exactly one Admin, its creator. A role change moves someone between Guest and Photographer only. The 150 cap counts `active` Guest rows; the Admin and Photographers do not count. Remove from Event sets the membership to `removed`: the person sees Access Removed, their uploads stay in the album, and they may join again through a live invite. Block sets `blocked`, and a blocked person cannot rejoin.
**Why.** Spec §1 has one Admin while a flow still offered promote and demote. `docs/ARCHITECTURE.md` counted every active row toward a cap the spec calls a guest count. Remove from Event had no state to land in.
**Rejected.** Co-Admins, which the spec never designed. Deleting the row on removal, which makes a removed person look like a stranger to the app.
**Cost.** An Admin who loses their phone cannot hand the event to someone else.
**Amended (see D-226).** The cap it calls 150 is 1,500. Who counts toward it is unchanged.

### D-103: The worker reads one queue, one message at a time, and removes what it replaced
**Decision.** Every job is a message on one pgmq queue, `jobs`, carrying the job's name and the ids it needs (`docs/ARCHITECTURE.md` §5). The worker handles one message at a time, oldest first. A message that fails three times is archived and logged, and reported to Sentry once the worker has it; a failed `face_process` leaves its photo unpublished rather than out unblurred. After a regeneration commits, the worker deletes the objects the rows no longer point at, never `upload_key` or `upload_thumb_key`. A retry may rewrite a versioned key that no row points at yet.
**Why.** D-84's join path and every `variant_version` bump assumed two jobs never write one photo at once, and no doc said so. A URL presigned before a retroactive blur kept serving the unblurred file for up to an hour, because the old object was never deleted.
**Rejected.** One queue per job, which loses the order between two jobs on the same photo. Retrying forever, which hides a broken job.
**Cost.** One slow photo delays every job behind it. A viewer looking at a replaced file gets one failed load and re-resolves. A `reprocess` or `blur_region` that fails three times leaves a published photo with its previous files, which can still show a face that should now be blurred; that is an open item below.
**Amended (see D-108).** A message about a photo that fails three times now also clears that photo's `processed_at`, so a failed `reprocess` or `blur_region` never leaves it up with its previous files.
**Amended (see D-123).** A try is a read, counted by pgmq's `read_ct`, and a failed message is read again before any newer one. One worker reads `jobs` at a time, through a Postgres advisory lock. A job's writes commit with its message's delete.
**Amended (see D-194).** From S-77 workers run in parallel on the server. Jobs on one photo still run in the order they were queued, through that photo's lock.
**Amended (see D-209).** From S-60 a replaced or deleted file goes from the server's disk as well as from R2.
**Amended (see D-212).** Every key the worker writes carries a 12-hex attempt token (`_v{n}_{attempt}`), so retries never reuse a key; a lost version check deletes only that attempt's files, and a lost database connection deletes nothing.

### D-104: Until S-26 measures, matching fails closed
**Decision.** The worker reads its thresholds from configuration that mirrors `docs/ARCHITECTURE.md` §6. While §6 says "not measured", it blurs every detected face in every file it writes, subjects' own files included, and records no match on `face` rows. Tests set a threshold in their own fixtures, never in configuration.
**Why.** S-20 and S-21 come before S-26, which needs them in order to measure. Without a rule the stopgap is an example number, which is how the blur silently fails in a demo (Handbook §11.4).
**Rejected.** A provisional number, however low, which nobody remembers to replace.
**Cost.** Until S-26, Find My Photos returns nothing and no subject sees their own face clear, so the self-visible marker cannot be shown on real data before then.
**Amended (see D-172).** Fail-closed covers Unknown clustering too: `cluster_id` stays null until `docs/ARCHITECTURE.md` §6 records a clustering threshold.
**Amended (see D-173).** One match threshold serves Do Not Publish blurring and recognition, thresholds live as constants in `worker/app/ai/matching.py` checked against `docs/ARCHITECTURE.md` §6 by a test (never environment variables), and S-26's calibration rules apply.
**Amended (see D-182).** Until S-26 measures, arch §6 and `worker/app/ai/matching.py` hold provisional values (match 0.35, clustering 0.50) instead of failing closed. The fail-closed path stays for a `None` threshold.

### D-105: Smaller build rulings from the pre-feature audit
**Decision.** Each of these was a fact an agent would otherwise have guessed.
- The sub-event status function lives in `packages/shared-types` as one pure function, so the capture button and the API's scan-time check agree. Its unit tests run in `apps/api`'s Jest suite, since the package has no test runner.
- "Upload over Mobile Data" and the default Viewfinder mode live on the phone in MMKV. The push toggles stay on the server as `profile.notify_approval` and `profile.notify_album`, because the server decides whether to send.
- S-12 adds `@aws-sdk/s3-request-presigner` to `apps/api`, approved here.
- Presigned PUT URLs live 15 minutes.
- "300px" is the thumbnail's long edge. The grid crops it to a square when it draws.
- Stage 1 converts every file that is not JPEG to JPEG, HEIC included, so `upload.jpg` is always true.
- When S-21 merges, the dev project's photos are wiped and reseeded through the real pipeline, because photos processed by `thumbnail_dims` have no `face` rows for `reprocess` to match (root invariant 10).
- Demo beat 5 shows the activation screen on a second team account with no accepted reference, then switches to the prepared account.
- A subject finds a missed face by browsing the album for photos of themselves without the marker. Find My Photos lists only faces the system matched, so it cannot show a miss.
**Why.** The audit found each one unstated.
**Cost.** `packages/shared-types` holds one function besides its schemas.
**Amended (see D-109).** S-01 adds `@aws-sdk/s3-request-presigner`, with `@aws-sdk/client-s3`, for the avatar function, so S-12 finds both installed.
**Amended (see D-110).** `packages/shared-types` holds a second function, the one that sorts an event into Active, Upcoming or Past.
**Amended (see D-121).** The status function is two, `subEventStatus(subEvent, at)` and `currentSubEvent(subEvents, at)`. Both take an instant, so the API can ask at a reading's time.
**Amended (see D-140).** Account Settings shows Upload over Mobile Data and Camera Starts In under "On This Phone", with Appearance and Storage, and a footer there says these settings stay on this phone.
**Amended (see D-153).** S-09 reads `cameraStartsIn` from MMKV store `device-preferences`, values `public` and `local_only`, default Public. S-29 writes it; switching a running camera session's mode does not.
**Amended (see D-207).** The API signs with its own code, and `@aws-sdk/s3-request-presigner` is a development dependency that the signing test uses.
**Amended (see D-213).** Worker thumbnails grow from 300 px to 600 px WebP with a 2048 px display file for full-screen viewing, and `expo-secure-store` encrypts session tokens on device instead of plain MMKV.

### D-106: The RLS negative test runs in CI against the dev project
**Decision.** Keeps D-73's access model and changes where its test runs. A workflow runs `apps/api`'s `test:rls` against the dev project on every pull request that touches `supabase/` or `apps/api/`, with the dev project's URL, publishable key and secret key as repository secrets. The stable project's secret key never reaches GitHub.
**Why.** The only RLS negative test had run on no machine. `pnpm test` skips it without the keys, and CI had none. An RLS mistake fails silently (root invariant 14).
**Rejected.** A Definition-of-done line saying someone ran it by hand, which was the rule before and never happened.
**Cost.** GitHub holds a key that bypasses RLS on the dev project's data. A pull request from a fork gets no secrets, so the job skips there.
**Amended (see D-164).** `test:rls` reads five settings in place of the secret key: Auth's URL, the anon JWT, the service-role JWT, `API_DATABASE_URL` and `DATABASE_URL`. GitHub's runners cannot reach Postgres on the server, so where the job runs is Open (D-163).
**Amended (see D-149).** The test runs in one CI job on every pull request. The job runs `test:rls` when `supabase/`, `apps/api/`, CI's workflow or `scripts/verify.mjs` changed and passes at once otherwise, and it is a required check on `main`, so a failing RLS negative test blocks the merge. A fork's pull request still gets no secrets, and the job skips there.

### D-107: Process rulings from the pre-feature audit
**Decision.** Amends D-80.
- A slice's `docs/ARCHITECTURE.md` change is written by its done stage, as its own commit on the slice branch, and Ukasha approves it there (D-75). The build stage still never edits `docs/`.
- `slice-verifier` is pinned to `claude-sonnet-5`. `slice-auditor` inherits each developer's session model.
- Both agents are read-only by instruction, not by enforcement: they keep Bash, which can write.
- The writing rules live in Handbook §18.7, so every developer's agent follows them.
- `main` takes changes only through pull requests, with one review and a passing CI run.
- The docs gate also fails on a slice row with the wrong number of cells, a Depends-on cell that holds anything but ids, a dangling citation in `AGENTS.md` or an agent file, and a spec section whose children are all unnumbered when nothing owns it. The pre-commit hook runs it on the staged snapshot.
- D-78 supersedes D-38, as D-38's heading says. "Amends" in D-78 understates it.
**Why.** The audit found each one missing, wrong, or held on one machine only.
**Rejected.** A hook enforcing read-only agents, about 40 lines of script for a risk the prompts already name.
**Cost.** A pinned model id needs a bump when models change. A docs PR waits for a teammate's review.
**Amended (see D-113).** While the other two are away, Ukasha merges after `/code-review` and CI, with no teammate's review.
**Amended (see D-116).** D-113's exception has ended. A slice's stack gets its one review after the done stage, and merges from the top down with Rebase and merge.
**Amended (see D-117).** The review is a code owner's, and a code owner's own PRs need CI and `/code-review` instead.
**Amended (see D-150).** `slice-verifier` names the alias `sonnet` instead of a pinned model id.
**Amended (see D-151).** Delegation requires a conservative 30% saving in total raw tokens. Codex's verifier uses Luna medium; the same audit and verification checks run inline when delegation does not qualify.
**Amended (see D-205).** Both agents are gone, so the lines about their models and their read-only rule no longer apply. The session does the audit and the checks itself.

### D-108: A job that keeps failing on a photo unpublishes it
**Decision.** Amends D-103. When a message about a photo fails its third try, the worker archives it and clears that photo's `processed_at` if it was set. The photo leaves the album, and its uploader sees it as processing in My Media. The serving endpoint stops signing it at once, because its visibility check needs `processed_at` (`docs/ARCHITECTURE.md` §1), and other phones drop it on their next fetch of the event. To run the job again, send the archived message back to `jobs`; on success the job sets `processed_at` last, as always.
**Why.** A failed `reprocess` or `blur_region` left a published photo with its previous files, which can still show a face that was just made Do Not Publish or just blurred. This fails closed, like D-104: a missing photo is visible and fixable, and a leaked face is neither.
**Rejected.** Keeping the previous files, D-103's first answer. Letting the `media` policy pass the unpublished row so Realtime removes it live, which would also hand members rows that were never processed, against the Realtime test in Handbook §11.3.
**Cost.** The photo is gone from the album until someone re-queues the job, and only the log says so, and Sentry once the worker has it. A URL already signed stays valid for up to an hour, and a phone that already shows the photo keeps it until its next fetch.
**Amended (see D-123).** The archive and the clearing of `processed_at` commit in one transaction, and the worker reports each archived message to Sentry.
**Amended (see D-148).** Other phones drop the photo on their next fetch of the album, which a Realtime reconnect and a return to the foreground both start. The event fetch carries no photos.
**Amended (see D-171).** A re-sent `blur_region` sets `processed_at` when it is null and `variant_version` is above 0. `thumbnail_dims` never does, because it acts only at version 0 (D-123).
**Amended (see D-178).** A `reprocess` message names no photo, so its archive clears `processed_at` on every photo it found to change and has not rebuilt.

### D-109: Auth rulings from S-01's read-back
**Decision.** Amends D-35, D-94 and D-105. Ukasha ruled on each of these on 2026-09-24.
- A `security definer` trigger on `auth.users` creates the `profile` row from the `full_name` the app sends as signup metadata. It trims the name and refuses one outside 1 to 80 characters, so that signup fails and no account exists without a profile.
- Email confirmation is off in both Supabase projects, because the invite path (spec §4.1) and D-61's pre-signed phones need a session straight after signup. Passwords need at least 8 characters.
- The recovery email links to `momentlens://reset-password`, allow-listed in both projects, through supabase-js's PKCE flow. The link works on the phone that asked for it, and the reset screen says so when it fails anywhere else. If the app dies on the new-password screen, the recovery session stays signed in and the old password still works.
- Reset mail goes through Supabase's built-in sender, which delivers only to the project team's addresses, 2 messages an hour (checked 2026-09-24). A demo beat that shows a reset needs custom SMTP first.
- The API verifies a JWT with supabase-js `getClaims`. Both projects sign with an asymmetric key, so the check runs against the cached JWKS with no call to Auth.
- The app signs out with `local` scope, so the account's other device stays signed in (spec §4.1). On a 401 it refreshes the session once and retries the request once. It shows Forced Logout only when Supabase rejects the refresh token. A network error never logs anyone out.
- A Do Not Publish user's avatar is shown to the user and nobody else, the Admin included (D-35). Otherwise it reaches the same people as `profile.full_name`, so a Photographer sees no other member's (D-08).
- Reference photos, the `profile` one included, are presigned for their owner and nobody else, with or without Do Not Publish (arch §3).
- S-01 builds no profile photo upload. S-20 builds it, for signup (spec §2.1.1) and for Settings, because setting one can create the subject and the `profile` reference with its `reference_process` message (arch:face_reference).
- Signup ends at Home. S-31's consent gate blocks any account with no `consent` row for the current policy version, so it also catches the accounts made before it lands.
- `ErrorResponse` is written in S-01's schema PR, as Handbook §5.3 says. D-94 placed it before S-01.
- The app keeps the Supabase session in MMKV. S-01 adds `@supabase/supabase-js` 2.116.0 to `apps/mobile`, the version `apps/api` already runs, and `@aws-sdk/client-s3` with `@aws-sdk/s3-request-presigner` to `apps/api`.
- S-01's one endpoint is `GET /profiles/me`. It returns the caller's profile, with the avatar from the one avatar function.
- `profile` and `subject` reference `auth.users` with `ON DELETE CASCADE`. `SET NULL` would turn a deleted account's subject into a Proxy Blur subject (D-63). `subject.user_id` is unique where it is not null. `notify_approval` and `notify_album` default to true.
**Why.** S-01's read-back found each one unstated or contradicted.
**Rejected.** Creating the profile with an API call after `signUp`, which leaves an account with no profile when the app dies in between. `getUser` on every request, a round trip to Auth each time. supabase-js's default global sign-out, which logs out the other device. Hiding a Do Not Publish user's avatar and reference photos from the user too, which protects them from nobody and leaves them managing references they cannot see. `expo-secure-store` for the session, a native package and a rebuild on every machine.
**Cost.** A mistyped email can never reset its password. An access token stays valid until it expires, up to an hour after sign-out, because Supabase cannot revoke one. The session tokens sit unencrypted in the app's sandbox. Until S-20 lands nothing sets `avatar_key`, so only unit tests exercise the avatar function.
**Amended (see D-129).** The avatar is hidden from everyone but the user only where an event in which their membership has Do Not Publish on shows them.
**Amended (see D-141).** The profile photo is never a reference, so S-20 sets one with no `profile` reference and no `reference_process` message. A reference photo belongs to one event, its key carries that event, and only its owner gets it presigned.
**Amended (see D-163).** Auth runs self-hosted on the server. `infra/supabase/setup.sh` sets the settings above in place of the two dashboards. Recovery mail goes through Resend over SMTP once its key is set, and Auth sends at most 2 emails an hour. Neither `setup.sh` nor either compose file sets a session time-box or an inactivity timeout, so a session still ends at sign-out, a password change or a rejected refresh token.
**Amended (see D-207).** A token that passed `getClaims` is remembered until it expires, so its later requests skip the check. `@aws-sdk/s3-request-presigner` is a development dependency now.

### D-110: Event rulings from S-02's read-back
Changed since. These lines override the entry below:
**Amended (see D-185).** `GET /events` lists a soft-deleted event for 14 days after its deletion, marked deleted.
**Decision.** Amends D-105. Ukasha ruled on each of these on 2026-09-25.
- S-02 writes the `membership` migration along with `event`, `venue` and `sub_event`, and creates the creator's `admin` row with the event (D-102). S-03 adds join requests to a table that already exists.
- One SQL function, `create_event`, called with `rpc`, inserts the event, its venues, its sub-events and the Admin's membership in one transaction, as D-95 does for uploads. S-03 adds the two invite inserts to it.
- The app sends a uuid `requestId` with every create, stored in `event.create_request_id`. A repeat from the same caller returns the first event and creates nothing. Another caller's `requestId` never returns that event.
- `approval_mode` defaults to `auto`. The approval queue arrives with S-07 in Phase 2, so a `manual` event made before it could let nobody in.
- The Events tab sorts an event by its span (D-88). Upcoming is before its first sub-event starts, Active runs from then until its last sub-event ends, gaps included, and Past is after that. An archived event is Past whatever its span. The list shows events where the caller's membership is `active` and hides soft-deleted ones. One pure function in `packages/shared-types` does the sorting, beside D-105's sub-event status function.
- A sub-event's venue is the event's venue, one already added in the wizard, or a new one. Two sub-events at the same hall share one `venue` row and one QR (spec §4.3).
- One verification radius, `event.verification_radius_m`, applies to all of an event's venues.
- The cover is optional and is uploaded after the event exists, because its key carries the event's id (arch §3). The Admin gets a presigned PUT from `POST /events/{eventId}/cover-upload`, uploads, then sends the key to `PUT /events/{eventId}/cover`, which HEADs the object and sets `cover_key`. If the upload fails the event has no cover. S-07a replaces a cover through the same two endpoints.
- The cover never passes through the worker, so a Do Not Publish guest in it shows unblurred to every member. Spec §6.2 defers the fix.
- Root invariant 3's one endpoint serves media files. A cover or an avatar is presigned by the endpoint that returns its event or profile, after that endpoint's own check (arch §3), as S-01's avatar function already does.
- The Android venue map uses Google Maps through the `react-native-maps` config plugin, with a key from a Google Cloud project Ukasha owns. The key is restricted to the app's package and signing certificate and never committed. iOS uses Apple Maps and needs no key.
- Start and end times use `@quidone/react-native-wheel-picker` 1.7.1, which S-02 adds to `apps/mobile`. It is JavaScript only, so no machine rebuilds for it.
- Times are `timestamptz`, shown in the phone's time zone. The 14-day cap is 336 hours from the first start to the last end. A sub-event may start in the past.
- `event.type` is `wedding`, `engagement` or `other`. Names of events, venues and sub-events are trimmed, then 1 to 80 characters, and a description is at most 500.
- `POST /events` checks every limit in its body, so a breach answers 400 `invalid_request`. S-02 adds no error code.
- `venue.qr_secret` is 32 random bytes. No S-02 endpoint returns it.
- The wizard's draft lives in memory, so killing the app loses it. S-02 builds no `GET /events/{eventId}`, and creating an event lands on a placeholder until S-08 and S-13 build the event's Home.
**Why.** S-02's read-back found each one unstated or contradicted.
**Rejected.** S-03 writing `membership`, which leaves S-02 no way to record its Admin or list anyone's events. Four separate supabase-js inserts, which leave an event with no Admin when the API dies between them. `manual` as the default. A new `venue` row for every sub-event with a custom venue, which prints two QRs for one hall. Address search with no map on Android, which can put the venue 100 m off the hall inside a 200 m radius. `@expo/ui`'s DatePicker, which needs separate iOS and Android code.
**Cost.** A Google Cloud project with billing turned on, and one native rebuild on all three machines for the map plugin. One column, `event.create_request_id`. A Do Not Publish face in a cover shows to every member until spec §6.2's fix.
**Amended (see D-111).** The event's venue and the one radius are gone. Each sub-event carries its own radius, a sub-event's venue is one an earlier sub-event added or a new one, and the wizard sets Approval Mode. The default is still `auto`.
**Amended (see D-115).** `GET /events` also returns the caller's pending join requests. A Do Not Publish face in a cover now reaches anyone holding a live invite, not only members.
**Amended (see D-118).** S-08 builds `GET /events/{eventId}`, and creating an event lands on the Admin's Home tab.
**Amended (see D-128).** Start and end times use `@expo/ui`'s `DatePicker` on each platform, and `@quidone/react-native-wheel-picker` leaves `apps/mobile`. The map providers stand.
**Amended (see D-142).** The app sends the `uploadId` to `PUT /events/{eventId}/cover`, never a key, and the API builds the key. S-07a reads and changes the event's name, description and Approval Mode through `GET` and `PATCH /events/{eventId}/settings`.
**Amended (see D-213).** Event covers run through a worker `cover_process` job to blur faces before invite previews serve them, and `PUT /events/{eventId}/cover` enforces a 10 MB upload cap.

### D-111: Each sub-event has its own radius, and the wizard has three steps
**Decision.** Amends D-110. Ukasha ruled on each of these on 2026-09-25, after S-02's API build, from the Figma draft of the wizard.
- Each sub-event has its own verification radius, `sub_event.verification_radius_m`, 50 to 2000 m, default 200. The event has none. The GPS check compares a reading against the active sub-event's radius (spec §4.5), and verification is per sub-event (D-15), so two sub-events at one venue may use different radii. The Venue QR reads no radius (D-85).
- The wizard has three steps: basic info, sub-events, review (spec §2.1.2). Each sub-event's venue and radius are set in the Add Sub-Event sheet on step 2.
- An event has no venue of its own, so `event.venue_id` is dropped. A sub-event's venue is one an earlier sub-event added in the wizard, or a new one. Every venue is used by at least one sub-event, so an event has at most 15.
- The sheet lists the venues earlier sub-events added, beside "Search or pin on map" for a new one, so two sub-events at one hall share one `venue` row and one QR (D-110).
- Step 1 carries the Approval Mode toggle, off for `auto`. `POST /events` stores `auto` when the app leaves the mode out.
- Event Settings (spec §2.5.7) loses venue and radius. S-04's sub-event edit changes both.
- Step 2's Next stays disabled until the event has a sub-event, and the draft's Skip is dropped (D-88).
- The "+" that opens the wizard floats at the bottom right of the Events tab (spec §2.5.1).
**Why.** The Figma draft sets venue and radius per sub-event in a sheet, with no venue step. One radius for the whole event gives a small nikkah hall and a large walima lawn the same 200 m.
**Rejected.** The radius on `venue`, which makes the sheet's slider change it for every sub-event at that venue. Keeping `event.venue_id` as the first sub-event's venue, which nothing reads. Approval Mode in the sub-event sheet, where the draft puts it, since the mode applies to the whole event.
**Cost.** A `manual` event created before S-07 lands leaves its joiners pending with no Approve button. That hits dev builds only. The S-02 migration had already run on the dev project, so its four tables and two functions are dropped there and the edited migration pushed again. An event has no single place to show on a map.
**Amended (see D-112).** From iOS 26 the "+" is the round button at the tab bar's trailing end. Android keeps it bottom right, as Material 3's FAB.
**Amended (see D-155).** The GPS check compares a reading against every sub-event In Progress at the reading's time, each with its own venue and radius, and a reading counts only when its reported accuracy is no worse than that radius.

### D-112: Platform conventions set sizes, and Create Event joins the iOS tab bar
**Decision.** Amends D-111. Ukasha ruled on each of these on 2026-09-29, after S-02's build.
- The Figma frames set layout and direction. Sizes and placement follow Apple's Human Interface Guidelines on iOS and Material 3 on Android (hb §15).
- The type tokens in `apps/mobile/tailwind.config.js` resolve per platform. iOS takes Apple's default Dynamic Type sizes, body 17. Android takes the Material 3 type scale, body 16.
- Headers take each platform's bar: 44pt with 44pt buttons on iOS, 64dp with 48dp buttons on Android.
- The Global shell's tab bar draws SF Symbols on iOS, keeping Liquid Glass from iOS 26, and Material Symbols on Android, in the token colors.
- From iOS 26, Create Event is the round button iOS sets apart at the trailing end of the tab bar. It is a search-role item that opens the wizard instead of selecting a tab, and it shows on every Global shell tab. On Android it is Material 3's FAB on the Events tab, a 56dp square with 16dp corners, 16dp in from the edge. iOS before 26 keeps a floating circle.
- The Event shell's camera button stays a floating button on My Media on both platforms (spec §2.5.4). It belongs to that one screen, and iOS 26's tab bar slot is Apple's Search slot, borrowed once already for Create Event.
**Why.** The team copied the Figma frames closely and the result looked small and flat on both phones: an 11-point wordmark, a flat round "+", and 15-point body text on both platforms. None of the three is a designer, so each platform's own guidelines decide size.
**Rejected.** One set of sizes for both platforms, which reads as foreign on at least one of them. A custom floating "+" on iOS 26, beside a tab bar that has a native slot for it.
**Cost.** The iOS slot is the one Apple's own apps use for Search, so the "+" borrows it. Every existing screen changed size, so each needs a look on both platforms.
**Amended (see D-125).** A tab's first screen opens with a large title that collapses into the bar on scroll, 34pt Fraunces into the 44pt bar on iOS and Material 3's large top app bar into the 64dp bar on Android.
**Amended (see D-202).** From S-43 the type and spacing tokens are one scale for both platforms, set by eye with the same screen on the Pixel 7 Pro and the iOS simulator side by side. The 44pt and 48dp touch targets and each platform's safe areas stay.

### D-113: Ukasha merges alone while the other two are away
**Decision.** Amends D-107. Ukasha ruled on 2026-09-29. While the other two developers are unavailable, Ukasha merges a pull request without a teammate's review once `/code-review` has run on it and CI passes. The four human-read surfaces still get Ukasha's own read (D-68). The exception ends when either teammate is available again.
**Why.** Nobody else can review for now, and waiting would stall every slice. S-02's five pull requests, #39 to #43, had already merged with no review.
**Rejected.** Holding every pull request until a teammate is free.
**Cost.** A mistake that only a second person would catch can reach `main`. `/code-review` knows the code but not the team's intent. The branch protection on `main` requires no approvals and no status checks, so both halves of this rule, the review and the green CI run, are kept by habit, not by GitHub.
**Amended (see D-116).** The exception ended on 2026-09-30, when B and C came back. D-116's own change was the last one Ukasha merged alone.

### D-114: S-02's build rulings, and deleting an Admin's account
**Decision.** Ukasha ruled on the first seven on 2026-09-25, during S-02's API build, and they sat on S-02's slice card in #37 until now. The last is from 2026-09-29.
- An `event.create_request_id` belongs to the account that made the event. Another account sending the same `requestId` gets 409 `duplicate`, and nothing about that event.
- A repeated create whose event was soft-deleted since answers 404.
- A valid token for an account deleted since it was issued answers 401 `no_session` on `POST /events`, as `GET /profiles/me` does, so the app shows Forced Logout.
- An empty event or sub-event description is stored as null.
- `PUT /events/{eventId}/cover` replaces `cover_key` and deletes nothing. The old cover's object stays in R2 until a slice decides to clean it up.
- A cover has no size limit.
- The database does not yet stop an update that changes the Admin's role. The slice that builds role changes adds that guard.
- Deleting an account deletes its memberships, the Admin's row included, so every event it ran is left with no Admin (D-102). Accounts are deleted by the team on request (spec §4.19). Until a slice builds a handover, the team first deletes each event the account runs, or hands it to another member by hand, and only then deletes the account.
**Why.** S-02's build found each one unstated, and `docs/ARCHITECTURE.md` recorded the first seven against an issue number that `doc why` cannot follow.
**Rejected.** Leaving them on the slice card, where only S-02's issue records them. A database rule that refuses to delete an account that is still an event's Admin, which costs a trigger to guard a step the team takes by hand a few times before the demo.
**Cost.** A replaced cover leaves an orphaned object in R2, and a large cover costs upload time and storage. An account deleted without the manual step leaves Admin-less events that only a hand-written query can repair.
**Amended (see D-143).** S-06's `guard_membership_admin` trigger now refuses an update that changes the Admin row's identity, role or status, or that makes another member the Admin.

### D-115: Join rulings from S-03's read-back
**Decision.** Amends D-110. Ukasha ruled on the first six on 2026-09-29 and let the routine calls stand.
- An invite lookup answers with or without a session and shows everyone the same preview: the role, the event's name, its span, its venue names in sub-event order, and its cover, presigned. It carries no member, no venue position and no `qr_secret`. A signed-in caller also gets their own membership in that event, and the app routes on it: `active` to Event Home, `pending` to Pending Approval, `blocked` to Join Blocked, none or `removed` to Join Confirmation.
- The cover shows on the preview because the Admin picks it for the people they invite, and would leave out anyone who should not be in it. D-110's unblurred Do Not Publish face in a cover now reaches anyone holding a live invite, until spec §6.2's fix.
- Invite lookups have no rate limit. Only the team calls the API while it is built, so a limit protects nothing yet, and shipping the MVP comes first.
- `GET /events` also returns the caller's `pending` join requests, with the event's name and the role. The Events tab shows each as a card that opens Pending Approval. Pending Approval refetches on foreground and every 30 seconds, opens Event Home once the row is `active`, and returns to the Events list once the row is gone. The Approval Alerts push arrives in Phase 6 (hb §14.6).
- S-03 joins through either link, with the role the invite row carries (spec §2.2, §4.4).
- A blocked person is told. A lookup routes them to a Join Blocked screen, and a join answers 403 `blocked`, which the app shows as Join Blocked, never as Join Error or Access Removed. S-03's schema PR adds the code to hb §5.3.
- Until S-05 builds the share screen, testers read tokens and codes from the dev project's table editor and open a link with `adb shell am start -d` or `xcrun simctl openurl`.
- Routine calls:
  - A join into a full event answers 422 `event_full`, and Join Confirmation says so inline.
  - arch:invite holds the token and shortcode formats, their uniqueness and one live invite per role. arch:membership holds `join_event`, rejoins, `requested_at` and Cancel Request.
  - The app sends a token or code in the request body.
  - The app keeps an opened invite in MMKV until the join, a dismissal or a logout, so killing it during signup loses nothing.
  - Join Confirmation names the signed-in account, because the demo hands phones around (spec §9).
  - A "Join with code" action on the Events tab opens Manual Join Entry for a user who already has events.
  - S-03's migration replaces `create_event` to add both invite inserts on its create path only, after the repeat check, and backfills both invites for every existing event.
**Why.** S-03's read-back found each one unstated or contradicted. The signup banner and Manual Join Entry need the event before a session exists (spec §2.3.1, §2.4), while arch §1 showed an `event` to active members only. Spec §5.1 sent a blocked person to a screen reserved for dead tokens, and hb §5.3 turns a plain 403 into Access Removed. D-110 listed no pending membership, so a pending user who closed the app had no way back to Cancel Request. An event has no venue of its own (D-111). Nothing named the transaction that holds the 150 cap when two people join at once.
**Rejected.** A signed-out preview with only the name and role. Answering a blocked person 404 with Join Error's "expired or revoked" copy, which tells them something false. nginx `limit_req` on lookups. Keeping the pending request on the phone only, which a second device or a reinstall loses.
**Cost.** Anyone holding or guessing a live code learns an event's name, dates, venue names and cover without an account, and nothing slows a guesser. A blocked person learns they were blocked. One error code, one screen, one column and a field on `ListEventsResponse`.
**Amended (see D-213).** Failed invite lookups are rate-limited per IP and invite joins per account (rather than no rate limit), and invite previews serve the blurred cover once processed.
**Reopen if.** The API's logs show invite lookups the team did not make. Then add the rate limit.
**Amended (see D-118).** `active` routes to the role's landing tab, which is My Media for a Photographer and Home for everyone else.
**Amended (see D-126).** A pending request shows as a row at the top of the Events list, and Join with code is an action in the Events bar.

### D-116: One AGENTS.md, a stack of PRs per slice, and shared infrastructure for all three
**Decision.** Amends D-107 and D-113. Ukasha ruled on 2026-09-30, when B and C came back.
- `AGENTS.md` is the only instruction file for every agent tool, at the root and in `apps/mobile/`, `apps/api/` and `worker/`. Every `CLAUDE.md` is deleted. Claude Code reads `AGENTS.md` from 2.1.277 on, and only where no `CLAUDE.md` or `CLAUDE.local.md` sits in the project or a folder above it, so the docs gate fails on either file and `pnpm check:machine` fails on either file or an older Claude Code. `.agents/skills/slice/SKILL.md` is a copy of the Claude skill, and the gate keeps the two identical.
- A slice ships as a stack of PRs: read-back doc fixes if there are any, then the schema, then one PR per package, each branch cut from the one below. No stage waits for a merge. The done stage asks for one teammate's review of the whole stack, and Ukasha reads the human-read surfaces and any `docs/ARCHITECTURE.md` change.
- A reviewed stack merges from the top down with Rebase and merge, never Squash, so `main` keeps every commit.
- Every stage keeps a discussion log and posts it to the slice's issue, and the done stage copies all of them into the top PR.
- A sixth stage, `/slice <id> cleanup`, merges an approved stack on the developer's yes, closes the issue, removes the slice's worktrees and local branches, and brings `main` and the dev server up to date.
- The mobile build asks once for screen designs, never insists, and builds any screen without one in the style of the existing screens.
- The slice owner pushes the slice's migration to the dev project during the api build. A migration that has reached the dev project is never edited; a change is a new migration.
- Every developer gets SSH to the dev server through the `momentlens` alias (hb §13.4). Whoever merges a stack that touched the API, the worker or a migration deploys `main`. A developer may deploy an unmerged branch to try it on a phone, telling the team first, and puts `main` back after.
- D-113's exception ends with this change, the last one Ukasha merges alone. From here every PR gets one teammate's review and a green CI run before it merges (D-107).
**Why.** B and C are starting with little context on the project, and their agents with none. The rules sat in `CLAUDE.md` files that other agent tools skip, and Ukasha wants smaller agents from other tools able to find and explain things from the same file. The migration and deploy steps lived only in Ukasha's agent memory. Each slice stopped halfway for its schema PR to merge, and nothing recorded how a slice was decided, so Ukasha could not see what a teammate's agent had been told. Ukasha wants every commit kept on `main`.
**Rejected.** A one-line `CLAUDE.md` in each folder importing `AGENTS.md`, which also works on Claude Code before 2.1.277. Squash merges. Merging the stack from the bottom up, which needs a rebase and a force push before each PR. Only Ukasha pushing migrations. No SSH for B and C, with unmerged API changes tried against an API on their own machine.
**Cost.** A Claude Code older than 2.1.277, or one stray `CLAUDE.md`, leaves an agent with no project rules and no error, and the checks catch it only when someone runs them. The dev server runs one branch at a time for all three phones. A migration pushed from an unmerged branch is on the shared database before anyone has reviewed it. Top-down merging reruns CI once per PR in the stack.
**Reopen if.** An agent is found working without the rules, or two developers need the dev server on different branches in the same week.
**Amended (see D-117).** The done stage no longer asks for a teammate's review. GitHub requests the code owners', and a code owner's own slice keeps no discussion log.
**Amended (see D-120).** A code owner's own slice keeps a discussion log after all, and the done stage copies it into the top PR like any other.
**Amended (see D-149).** Each stage posts one decision-ledger entry to the slice's issue in place of a discussion log, and the done stage copies nothing into the top PR. The issue body holds the explanation, the card and the readiness record, and cleanup merges a stack only while that record is current.
**Amended (see D-195).** A slice whose stages one developer owns ships as one PR, with one commit per stage. A slice with more than one owner still ships as a stack.

### D-117: Code owners review every PR into main
**Decision.** Amends D-107 and D-116. Ukasha ruled on 2026-10-01.
- `.github/CODEOWNERS` names the `maintainers` team for every path, so GitHub requests its review on every PR. A PR reaches `main` only with a code-owner approval and a green CI run. Another developer's review is welcome and never required.
- A code owner's own PRs reach `main` after a green CI run and `/code-review`, with no other approval, and merge with `gh pr merge --rebase --admin`. Where one touches a human-read surface, the code owner is the person D-68 asks for, with `/code-review` and the negative test as the second check.
- Two rulesets on `main` enforce this. "main: CI" requires the CI job and has no bypass. "main: review" requires a code-owner approval, allows Rebase and merge only, and drops an approval when new commits arrive; repository admins can bypass it. Squash merging is off for the whole repository (D-116).
- Folding a stack down into its bottom PR drops that PR's approval, so it needs approving once more before it merges.
- Each developer answers the decision questions in their own slice's read-back. The code owners see the answers in review.
- A code owner's own slice keeps no discussion log.
**Why.** The maintainers hold the most context on the design, so their review is where a slice gets checked against it.
**Rejected.** Another developer's review on a code owner's PRs. Keeping an approval after new commits arrive. Code owners answering every read-back question. Keeping the rule by habit, with no ruleset.
**Cost.** Every PR from outside the maintainers waits on their review. Nobody outside the maintainers reads the maintainers' code in review, and their slices leave no discussion log, so the others learn that code from the docs alone. A stack's bottom PR needs a second approval. A read-back answer that the code owners would have ruled differently is found only in review, after the code exists.
**Reopen if.** PRs regularly sit waiting for a code-owner review, or read-back answers keep being rebuilt in review.
**Amended (see D-120).** A code owner's own slice keeps a discussion log like everyone else's.
**Amended (see D-200).** A code owner's own PR needs `/code-review` only when it touches a human-read surface. When that review is stale, cleanup reruns it rather than stopping.
**Amended (see D-149).** A stack also needs a current readiness record in its issue before it merges: every Definition of done item met or not applicable at the head being merged, or an exception Ukasha recorded in the issue. The `/code-review ran` comment names the reviewed head and base. "main: CI" also requires the job that runs the RLS and worker SQL tests.

### D-118: Navigation rulings from S-08's read-back
**Decision.** Amends D-110 and D-115. Ukasha ruled on each of these on 2026-10-01 and let the routine calls stand.
- S-08 builds `GET /events/{eventId}`. It returns the event as `GET /events` lists it, with the caller's role, the span and the cover, presigned after the membership check (arch §3). A caller whose membership is not `active` gets 403 `not_member`, and a soft-deleted or unknown event gets 404 `not_found`. S-15 adds the verification state that spec §4.5 calls the event response.
- The Event shell reads the role from that endpoint through one TanStack Query that every tab shares. One function maps a role to its tabs and its landing tab, so spec §4.10's tab restriction lives in one place.
- The event query survives a restart. TanStack Query's persister keeps the queries marked to persist in MMKV, and a logout or an ended session clears them, so a guest who reopens the app with no signal still reaches My Media and the camera (spec §4.14). S-04 marks the schedule the same way. S-08 adds `@tanstack/react-query-persist-client` and `@tanstack/query-sync-storage-persister` to `apps/mobile`, both JavaScript only.
- A role change or a removal reaches the phone when the app returns to the foreground, or when an event call answers 403 `not_member` or `wrong_role`, which refetches the event. Membership gets no Realtime, because that needs an RLS policy D-73 rules out. The API checks the role on every request, so nothing leaks in between.
- Root invariant 2's cache-key rule covers media files. A cover or an avatar has no `variant_version`, and its key carries its upload's id instead (arch §3).
- Routine calls:
  - A Guest and the Admin land on Home, a Photographer on My Media. D-115's "`active` to Event Home" means the role's landing tab.
  - The Event shell uses Expo Router's native tabs, as the Global shell does (D-112). Native tabs cannot add or remove a tab once mounted, so the bar is keyed on the role and remounts when it changes.
  - A route the role lacks, reached through a link, redirects to the role's landing tab.
  - The header holds the cover, the name and "‹ Events", with a slot S-29 fills with the avatar (spec §2.5.9).
  - Until S-31 builds Access Removed, a `not_member` in the Event shell shows a "no longer have access" state with a way back to Events. A caller whose join request is still pending goes to Pending Approval instead.
  - S-27 writes `membership.last_viewed_at`. Nothing writes it before S-27.
**Why.** S-08's read-back found that hb §16.5 named a membership query no slice built (D-110). The cached `GET /events` list cannot tell a removed member from a pending one or a stranger, and it is empty when a push opens an event before the list loads. Spec §4.14 left the event out of the offline cache, so a cold start with no signal locked a guest out of the camera. Hb §5.3 turned every 403 into Access Removed, including the `wrong_role` a Guest gets after becoming a Photographer. Spec §2.3.1, §2.4 and D-115 sent a Photographer to a Home they never see.
**Rejected.** Reading the role out of the `GET /events` cache. Realtime on `membership`. Leaving the offline cold start to S-04. A hand-written MMKV cache for the one event, which S-04 would then write again for the schedule. JS tabs for the Event shell, which would look different from the Global shell's on both platforms.
**Cost.** One endpoint, one read-only SQL function and their tests. Two JavaScript packages. A persisted cover URL expires an hour after it was signed, so offline the header shows the cover only if `expo-image` cached it. A role change shows on the next foreground or the next 403, not at once.
**Reopen if.** A tester reports stale tabs after a role change.
**Amended (see D-119).** The Event header shows no cover. The persister is `@tanstack/query-async-storage-persister`, and the `GET /events` list survives a restart along with the event.
**Amended (see D-132).** The avatar S-29 adds opens that event's Event Preferences, not Account Settings.
**Amended (see D-184).** For 14 days after an event's deletion, `GET /events/{eventId}` answers its active Guests and Admin with the event marked deleted, instead of 404 `not_found`. S-31a builds it.

### D-119: S-08's mobile build rulings
**Decision.** Amends D-118. Ukasha ruled on these on 2026-10-01, during S-08's mobile build.
- The Event header holds "‹ Events", the event's name and the slot S-29 fills with the avatar (spec §2.5.9). It shows no cover.
- The persister is `@tanstack/query-async-storage-persister`, writing to MMKV. D-118 named `@tanstack/query-sync-storage-persister`, which TanStack Query has deprecated.
- The `GET /events` list survives a restart, as the event does, and a logout or an ended session clears it with the event.
**Why.** The name already says which event is open, and the Figma frames leave the cover out. A cold start with no signal reaches an event only through the Events list, so persisting the event alone left a guest unable to open it.
**Rejected.** The cover in the header. The deprecated sync persister. Persisting the event and not the list.
**Cost.** One more persisted query. Every event the user belongs to stays on the phone for up to 14 days with the app closed, or until a logout. A persisted cover URL on an Events card expires an hour after it was signed, so offline a card shows its cover only if `expo-image` cached it.
**Amended (see D-125).** Back is the platform's own button instead of "‹ Events", and the header is the native stack header on iOS and a Material 3 top app bar on Android. It still shows no cover.
**Amended (see D-132).** The avatar slot opens Event Preferences for the event.

### D-120: Code owners keep a discussion log too
**Decision.** Amends D-117. Ukasha ruled on 2026-10-01. A code owner's own slice keeps a discussion log in every stage, as every other slice does. Each stage posts its log to the slice's issue, and the done stage copies every log into the top PR (D-116). The rest of D-117 stands, and a code owner's stack still merges on a green CI run and `/code-review`. A slice already under way when this landed keeps a log from its next stage on.
**Why.** Ukasha wants the decisions behind a code owner's slice on record in its PRs. Without a log, the questions asked and answered in a code owner's sessions were gone after `/clear`, and B and C learned that code from the docs alone, the cost D-117 accepted.
**Rejected.** Each stage's log in that stage's own PR instead of the issue, for every developer, which leaves no single record in the top PR and rewrites the done stage. Each log in its own PR and the top PR both, which puts every log in two places.
**Cost.** A code owner's session spends a few hundred tokens a stage writing the log, and the code owner's top PR gets longer.
**Reopen if.** Code owners' logs go unread in review, or a top PR's logs pass GitHub's 65,536-character cap on a description.
**Amended (see D-149).** The logs become decision-ledger entries in the slice's issue, and the done stage no longer copies them into the top PR. A code owner's slice keeps its ledger there like everyone else's.

### D-121: Sub-event writes, Delay and the schedule read, from S-04's read-back
**Decision.** Amends D-100 and D-105. Ukasha ruled on each of these on 2026-10-02.
- A Delay is a positive amount. Before a sub-event starts it moves the start and the end together. Once the sub-event has started it moves the end only. The app sends the new times through the edit endpoint, so a retried Delay changes nothing.
- When an edit or a delete leaves a venue with no sub-event, the same transaction deletes the venue, so every venue stays in use (D-111). A venue's name and pin are never edited in place. The Admin moves its sub-events to another venue or a new one.
- The Schedule reads `GET /events/{eventId}/sub-events`, a query of its own that the app persists as it does the event (D-118). It returns each sub-event's radius and its venue's id, name, lat and lng, never `qr_secret`.
- Three SQL functions write sub-events, `add_sub_event`, `update_sub_event` and `delete_sub_event`. Each locks the event row `FOR NO KEY UPDATE` before it counts sub-events or computes the span (D-95). An add carries a `requestId`, as `POST /events` does.
- Four error codes, in hb §5.3: 422 `too_many_sub_events`, 422 `event_too_long`, 409 `last_sub_event`, and 409 `sub_event_has_media`, which the API sends from S-12 on.
- `packages/shared-types` exports `subEventStatus(subEvent, at)` and `currentSubEvent(subEvents, at)`. `currentSubEvent` picks the most recently started of the sub-events In Progress at `at`, and on a tie the one that ends first, then the lower id. The API passes one venue's sub-events for a QR scan (D-85).
- `media` arrives with S-12, after S-04. S-12 gives `media.sub_event_id` no `ON DELETE` action and replaces `delete_sub_event` with one that refuses a sub-event with any `media` row. S-15 gives `venue_verification.sub_event_id` `ON DELETE CASCADE`.
- Routine calls:
  - The Admin's writes need a connection and are never queued.
  - An add or an edit may set a start in the past, as a create may (D-110).
  - Edits are allowed on an archived event.
  - Two of the Admin's phones editing one sub-event resolve as last write wins.
  - The Schedule header holds Add, each row holds Delay, Sub-event Detail holds Edit, and the Edit sheet holds Delete at its foot, as the Edit design draws it. Ukasha moved Delete there from Detail at the mobile build. Delete is disabled while only one sub-event is left.
  - "View photos from this session" passes the sub-event's id to Home, and S-13 reads it.
**Why.** S-04's read-back found no endpoint that returns sub-events, no writer documented besides `create_event`, no error codes for refusals that depend on rows, and a Delay that sent a running sub-event back to Upcoming. Without the lock, two phones deleting an event's last two sub-events leave it with none, and `list_my_events` then returns a null span that breaks `GET /events` for every member.
**Rejected.** A Delay that always moves both times, which hides the capture FAB in the middle of a sub-event and leaves offline readings from its first part matching nothing (D-85). Keeping a venue no sub-event uses, which breaks the cap of 15 venues and leaves S-16 printing a QR for nothing. Sub-events inside `GET /events/{eventId}`, which replaces `get_my_event`. 400 `invalid_request` for the new refusals, which hides a state conflict behind a validation error.
**Cost.** One Delay button does two things, so its confirm shows the new times. Moving a venue's sub-events away and back makes a new QR. Fixing a pin that three sub-events share takes three edits. A write invalidates two queries, and the span and the schedule can disagree for one fetch. A Guest verified for a deleted sub-event loses that row, which unlocked no photo. A photo queued offline for a sub-event deleted since is S-11's and S-12's to handle, and no doc says how yet.
**Reopen if.** An Admin needs to move a running sub-event's start, or a tester reports a printed QR that stopped working.
**Amended (see D-122).** A photo queued for a sub-event deleted since answers 409 `sub_event_missing` at pre-flight and stays stopped in My Media.
**Amended (see D-127).** Add sits in the iOS bar and in a FAB on Android. Delay shows as a button on the sub-event In Progress and the next one, and every row reaches it from its long-press menu and Detail. Edit sits in Detail's toolbar, and Delete stays at the foot of the Edit sheet.

### D-122: Upload pre-flight and completion, from S-12's read-back
**Decision.** Amends D-82, D-95, D-96 and D-121. Ukasha ruled on each of these on 2026-10-02.
- Pre-flight checks, in order: the caller is an active member, the event is not deleted and the album is open; the sub-event; the hash; then, for a new row, verification and the cap, which `start_upload` counts. An archived event takes uploads like any other, and the album check decides.
- The sub-event must belong to the event in the path. One that does not, or that was deleted after the photo was queued, answers 409 `sub_event_missing`, and the phone keeps the photo stopped in My Media, where the person can delete it.
- Pre-flight answers 201 for a new row and 200 for a resume, each with two PUT URLs.
- When the caller's own unfinished row and another user's finished row share the hash, pre-flight resumes the caller's row. Completion then answers `duplicate` and deletes it.
- `start_upload` and `complete_upload` each lock the event row `FOR NO KEY UPDATE`, as D-121's functions do, and decide the hash outcome under the lock. `start_upload` returns the caller's own unfinished row rather than inserting a second, so two devices on one account sending the same photo at once end with one row. Two completions of one hash end as one `completed` and one `duplicate`.
- Completion looks up the row before anything else. A row that no longer exists answers 409 `duplicate`, because a duplicate completion is the only thing that deletes one. Then completion answers 403 `not_uploader` to anyone but the uploader, then 404 `not_found` when the event was deleted, then 403 `not_member` to an uploader who is no longer an active member, all before the HEAD.
- S-12 writes the album check behind one constant, switched off, with a test for each setting, and S-31 switches it on. S-12 writes no verification query. S-15 adds the check along with `venue_verification`.
- S-12's migration enables `pgmq` and creates the `jobs` queue.
- Ruled at S-12's api build:
  - `start_upload` alone decides the sub-event, the resume, the duplicate and the cap, under the event lock. The API checks the membership and the album before the call and makes no other lookup.
  - `media.uploader_user_id` references `auth.users` with no `ON DELETE` action, so an account with photos cannot be deleted until support removes them (spec §4.19).
- Ruled at S-12's done stage:
  - A `jobs` message whose media row no longer exists is deleted as done, with no retry, no archive and no Sentry report. S-18a builds it.
  - One person holds at most 50 unfinished rows in an event that are not soft-deleted. Past that, pre-flight answers 422 `too_many_unfinished`. A resume skips the check. Without it, one member could fill the event's 2,000 places with pre-flights that never upload.
  - A soft-deleted unfinished row never resumes, and completion answers it `duplicate`, so a retry never publishes a photo its uploader deleted.
  - The PUT URLs stay bound to the content type alone, and the risk in Cost stays accepted. The fix, when one is needed, is to sign `ChecksumSHA256` from `content_hash` into the photo's PUT, so R2 refuses any other bytes. That also checks root invariant 7 on the server, and needs the app to send the header and a hash for the thumbnail.
  - arch §4's queue table gains rows for 401, 400 and completion's `not_uploader`. A lost completion answer retries completion, never pre-flight, which would send both files again.
  - Routine call: arch §3 no longer says the worker writes a missing client thumbnail, since completion refuses a photo without one.
- Routine calls:
  - `capturedAt` is optional or null, UTC with milliseconds, and any value is accepted (D-98). The phone converts an EXIF time that carries no zone.
  - A resume keeps the row's own sub-event, capture time and role, whatever the request sends.
  - Pre-flight accepts any sub-event of the event, an Upcoming one included.
  - `size_bytes` is the photo's size and leaves out the thumbnail. `variant_version` is 0 at insert, so the worker's first write makes it 1.
  - On a `duplicate` completion the API deletes the two objects after the row. A failed delete is logged and the answer is still `duplicate`.
**Why.** S-12's read-back found five ways the documented pipeline went wrong without an error. A member of one event could insert a photo into another through the path. A photo queued for a deleted sub-event had nowhere to go. A removed user's in-flight photo published. A retried completion after a lost `duplicate` answer sent the phone to upload to a deleted row's keys. Two completions of one hash ended in a 500 from the unique index. D-82 and Handbook §7 also put the cap before verification, where the spec and `docs/ARCHITECTURE.md` §4 put it after.
**Rejected.** 404 `not_found` for a missing sub-event, which lands on the queue row that waits for the membership and never clears. Answering `duplicate` at pre-flight when the caller also has an unfinished row with the hash, which leaves that row behind for good.
**Cost.** Accepted for the demo:
- An abandoned unfinished row, from an app never relaunched after a crash or a cancel in My Media after pre-flight, holds a cap slot, blocks deleting its sub-event and keeps its R2 objects. Cleaning them up needs a scheduled job, and no slice owns one (`docs/ARCHITECTURE.md` §5).
- A PUT URL keeps working for up to 15 minutes after completion, so a modified app can replace `upload_key` or `upload_thumb_key` after the worker has processed the photo. That breaks D-60 for that photo and can put an unblurred face behind its public keys.
- No size limit applies to an upload. The presigned PUT binds the content type and not the length.
- A resume that loses to another user's finished copy spends one upload for nothing.
- An account with photos cannot be deleted until support removes its photos by hand.
**Amended (see D-212).** Every presigned PUT signs `If-None-Match: *`, clients treat 412 as already stored, completion deletes 0-byte objects before answering `upload_missing` (500 if that delete fails), and every photo job verifies SHA-256 against `media.content_hash`.
**Reopen if.** A tester's event fills with unfinished rows, or the build moves to a public deployment, where the PUT window and the missing size limit stop being acceptable.
**Amended (see D-155).** When a pre-flight carries verification records, the API reads the event's schedule once to judge them and passes the sub-events they check in to `start_upload`. `start_upload` writes those rows right after it takes the event lock, before its checks. S-15's check passes for a row, for `admin_verified_at`, or for `role IN ('admin', 'photographer')`.

### D-123: Worker skeleton, from S-18a's read-back
**Decision.** Amends D-72, D-103 and D-108. Ukasha ruled on each of these on 2026-10-02.
- The worker's libraries are `psycopg[binary]` 3, used synchronously, `boto3`, `opencv-python-headless` 4 and `pydantic`, exactly pinned in `worker/requirements.txt`, plus `numpy`, which OpenCV installs and the worker imports to hand it bytes, so it is pinned too. OpenCV stays on 4.x until S-18 has checked InsightFace against 5.0. Ruff and pytest go in `worker/requirements-dev.txt`, which installs `requirements.txt` too. `thumbnail_dims` reads width and height by decoding the upload with OpenCV, so a JPEG that does not decode fails and never publishes.
- A try is a read. pgmq's `read_ct` counts it, so a crash counts as one. After a failed try the worker waits and reads the same message again before any newer one, so a newer job on the same photo never runs first. The third failure archives it. Each time the worker takes the lock, at startup and after a reconnect, it makes every message a stopped worker left hidden visible again.
- One worker reads `jobs` at a time. It holds a Postgres advisory lock while it reads, and a second worker, such as a laptop pointed at the dev project, logs that the queue is taken and waits. To run a worker locally against the dev project, stop the server's first (Handbook §13.4). `DATABASE_URL` is the Supabase session pooler's connection string on port 5432, because the lock needs a session and the direct host is IPv6 only.
- A job's row writes and its message's delete commit in one transaction. So do a final failure's archive and its clearing of `processed_at`. The worker holds its own transactions, so it needs no SQL function for either (D-95 is about supabase-js).
- `thumbnail_dims` acts only on a row whose `variant_version` is 0, one no job has written, and deletes any other row's message as done.
- Three kinds of message are archived on their first try, because a retry cannot help: one whose upload object is missing from R2, one that does not parse, and one naming a job the worker does not have. If it names a photo, `processed_at` is cleared as for any final failure.
- R2 answering 401 or 403, or with `NoSuchBucket`, counts as an outage, as a 5xx or a lost connection does. The worker reads nothing more until R2 answers, so a wrong `R2_*` value costs only the try in flight.
- The worker processes a soft-deleted row like any other, because the Admin can restore it for 30 days (spec §4.21).
- S-18a adds Sentry to the worker, in the project `momentlens-worker`. It reports archived messages only, and stays off while `WORKER_SENTRY_DSN` is unset. The worker reads its own variable because both systemd units read `/srv/momentlens/.env`, and both read the root `.env` locally, where `SENTRY_DSN` is the API's. It shares `SENTRY_ENVIRONMENT` with the API.
- The worker's CI job runs Ruff and pytest with Postgres and R2 faked. A second test module runs the worker's SQL against the dev project inside a transaction it rolls back. It skips when `DATABASE_URL` is unset, and CI runs it from the `SUPABASE_DEV_DATABASE_URL` secret on pull requests that touch `worker/` or `supabase/`, as `rls.yml` does (D-106).
- Routine calls:
  - The loop runs on the main thread and `/health` on a side thread. The process exits when the loop dies, so `Restart=always` brings it back, and `/health` answers 503 until the loop starts and once it has stopped.
  - The worker retries a lost Postgres or R2 connection itself, with a wait, rather than exiting, because every exit costs the unit's 10-second `RestartSec` and a fresh start, which from S-18 includes loading the model.
  - SIGTERM lets the current job finish before the process exits.
  - A decode is capped at 4096×4096 pixels, from root invariant 9's longest edge, so an image too large to decode fails instead of exhausting the server's memory. The cap limits pixels, not the bytes read (see Cost).
  - Width and height are read as stored, with no EXIF orientation applied (D-99).
  - The worker polls an empty queue once a second, with a 120-second visibility timeout.
**Why.** S-18a's read-back found the docs silent on what counts as a try, where a retried message goes in line, and how many workers may read the queue. A wrong answer to any of them breaks D-103's order without an error, and three developers share the dev project, so a second worker was one command away. S-19a's `blur_region` ships before S-21 retires `thumbnail_dims`. If `blur_region` failed three times and D-108 cleared `processed_at`, a `thumbnail_dims` message re-sent from the archive would point the public keys back at the unblurred upload and publish it. A crash between an archive and its clear left a photo up with no message to retry it. Every doc promised Sentry "once the worker has it", and no slice added it.
**Rejected.** Retrying through pgmq's visibility timeout, which lets a newer job on the same photo run first. Pillow for the dimensions, which reads only the header and is not in Handbook §17. A written rule alone against a second worker, which nothing enforces. Guarding `thumbnail_dims` on `processed_at`, which D-108 clears.
**Cost.** One failing message holds the queue for the length of its retries. The real-SQL test needs a secret in GitHub and runs against the shared dev project. The API's RLS suite completes uploads with no file in R2, so each run leaves a few messages that the dev server's worker archives with an error line and a Sentry report. OpenCV decodes the whole photo to read two numbers, about 150 ms each. A lost database connection or an R2 outage during a job costs that message a try, as a crash does, so a message whose third try meets one is archived and its `processed_at` cleared. Ukasha kept this at S-18a's done stage rather than count those tries apart. The worker reads an upload whole before it decodes it, and D-122 sets no size limit, so one very large file can stop the worker three times before its message is archived. Ukasha deferred a byte cap at the same stage to a client-side guard, which limits the app and not a direct PUT to a presigned URL.
**Amended (see D-209).** From S-60 an upload is missing only when it is neither on the server's disk nor in R2.
**Reopen if.** The worker needs to run jobs in parallel, which the lock and the order both forbid.
**Amended (see D-130).** The worker no longer processes a soft-deleted photo. A message naming one is deleted as done, and `media_delete` removes its files.
**Amended (see D-149).** The SQL test runs in one CI job on every pull request, which runs it when `worker/`, `supabase/`, CI's workflow or `scripts/verify.mjs` changed and passes at once otherwise. That job is a required check on `main`, so a pgmq call or a media update the real database refuses blocks the merge.
**Amended (see D-163).** `DATABASE_URL` is Postgres on the server's loopback, `127.0.0.1:5432`, which `infra/supabase/setup.sh` writes. It is still a session connection, as the lock needs. A laptop's worker reaches it through the SSH tunnel in hb §13.4. GitHub's runners cannot reach it, so where the SQL test's CI job runs is Open.
**Amended (see D-169).** OpenCV stays on 4.x for the demo. S-18 measured 5.0 against it on 2026-11-18 and found no gain.
**Amended (see D-177).** A `media_delete` message whose row is gone deletes the photo's R2 prefix before it is deleted as done. Every other job's message for a gone row is still deleted as done with nothing else.
**Amended (see D-178).** `reprocess` commits each photo on its own and deletes its message with the last one, and a missing upload object unpublishes that photo instead of archiving the message.
**Amended (see D-194).** From S-77 workers run in parallel on the server, and only the server's worker touches Postgres. One lock per media row replaces the lock on the whole queue, a running job extends its own hidden time, nothing is unhidden at startup, and a try counts against the limit only when the job fails.

### D-124: Each platform draws the controls, and the brand stays in the content
**Decision.** Changes hb §15's typography. Ukasha ruled on these on 2026-10-03, after a design critique of the build at `ccfa45c` on the iPhone 17 Pro simulator (iOS 26.5) and the Pixel 7 Pro (Android 16).
- Bars, lists, fields, pickers, switches, menus, sheets and dialogs are each platform's own, iOS 26's on iOS and Material 3's on Android. Where the app draws a control itself, it copies that platform's control, never one look for both.
- The brand lives in the content. Fraunces sets event names, sub-event names and large screen titles. The cream and warm near-black grounds, the gold accent, and covers and photos at the width of the screen carry the rest.
- All other text uses the system font, SF Pro on iOS and Roboto on Android, at the per-platform sizes D-112 set. Manrope goes, and `@expo-google-fonts/manrope` leaves `apps/mobile`.
- Uppercase is kept for one label, "Live now". Otherwise capitalization follows each platform's guidelines, title case for titles, buttons, menu items and row labels on iOS and sentence case on Android, and the app never changes the case of a name a user typed.
- Lists are inset grouped on iOS, with 26pt corners and hairline separators, and Material 3's grouped list on Android, with 20dp outer corners, 4dp inner corners and 2dp gaps. No list draws white cards with a 1px border on cream.
- On iOS a form puts each field in a row of an inset grouped section. On Android it uses outlined text fields with a floating label and a 2dp focus outline. A field never repeats its label as its placeholder. A switch is `@expo/ui`'s `Switch`, which draws SwiftUI's toggle and Material 3's switch.
- Gold marks the brand, the primary action and the selected tab. A role shows as a neutral badge, an error takes `danger`, and a selection uses the platform's own control.
- Token changes, each measured against WCAG AA:
  - `accentText` becomes `#7E5B1E` in light mode, 5.7:1 on `background`, 6.2:1 on `surface` and 4.9:1 on `accentTint`. Dark mode keeps `#D6AC52`.
  - `textMuted` becomes `#6F685C` in light mode, 5.1:1 on `background` and 4.6:1 on `surfaceMuted`, and `#9A917F` in dark mode, 5.9:1 and 4.8:1. Muted text never sits on `accentTint`, where it measures 4.4:1 and 4.2:1.
  - A gold icon takes `accentText`, because `accent` measures 2.4:1 on the light `background`.
  - `surfaceContainer`, `#F1EBE0` in light mode and `#221E17` in dark, colors the Android navigation bar one tone off the page.
  - `hero` and `onHero` color the Live card, `#1E1B17` and `#FAF6EF` in light mode (15.9:1) and `#3A3122` and `#F4EFE5` in dark mode (11.2:1). Swapping `textPrimary` and `background` instead turns the card into a cream slab in dark mode.
- The MomentLens wordmark appears on the launch screen and on Login, and nowhere else.
- The Expo template's brand goes. The app icon is the gold aperture mark on cream, with iOS default, dark and tinted variants and an Android adaptive icon with a monochrome layer. The splash is the mark on `#FAF6EF`, or `#17140F` in dark mode, and the blue overlay in `components/animated-icon.tsx` goes. Android's app theme takes the gold as its accent and drops all-caps dialog buttons, so `Alert` stops showing teal capitals.
**Why.** The critique found that what each platform draws already looked right: the native tabs, iOS sheets and alerts, the Material slider and iOS's Paste button. What the app drew itself looked like a web form kit beside them, with uppercase labels over bordered boxes, a pill segmented control, bordered cards and Manrope next to SF Pro and Roboto in the bars. The seams showed most on Android, the platform the judges hold (D-61). Every small gold label failed AA at 3.9:1 on `background`, muted text measured 3.3:1, and the icon and splash were still Expo's.
**Rejected.** Manrope for UI text, which sat beside the system font in every native bar and sheet. iOS controls drawn on Android, which read as foreign there. Darkening `accent` itself, which dulls the buttons and the tab tint, and both already pass.
**Cost.** Every screen built so far changes: the auth screens, Events, Profile, the wizard, the Schedule and its sheets. A form control with no universal `@expo/ui` component needs one component per platform. The icon, the splash and the Android theme take one native rebuild on all three machines.
**Amended (see D-215).** The app draws its own menus, popovers, sheets, dialogs, toasts and tab bar from Phase 15, not Phase 10.
**Reopen if.** Testers describe the app as plain or generic. Then the content side carries more of the brand, not the controls.
**Amended (see D-168).** The splash still shows the mark on `#FAF6EF`, or `#17140F` in dark mode, now 128 points across, and it hands over to the Iris launch animation, which opens onto the app.
**Amended (see D-191).** From Phase 10 the app draws its own menus, popovers, sheets, dialogs, toasts and tab bar, one set for both platforms, and the brand reaches the controls. The OS keeps the keyboard, the share sheet, the photo picker, permission prompts and date pickers. Phase 10's direction pass may change the type and the tokens set here.

### D-125: Native headers, and the Event header collapses
**Decision.** Amends D-112 and D-119, and replaces hb §16.5's custom Event header. Ukasha ruled on these on 2026-10-03, from the critique in D-124.
- Every screen has a title in its bar. A tab's first screen opens with a large title that collapses into the bar on scroll. On iOS the large title is 34pt Fraunces and collapses to a 17pt inline title in the system font. On Android it is Material 3's large top app bar with its title in Fraunces, collapsing to the 64dp bar. A pushed screen opens with the small bar.
- iOS uses the native stack header with `headerLargeTitleEnabled`, in a Stack inside each tab, so UIKit draws the bar, its glass and the collapse. A large title collapses only when the screen's content is a scroll view with `contentInsetAdjustmentBehavior="automatic"`. Android's native header has no large title, so the app draws a Material 3 top app bar that collapses on a Reanimated scroll handler.
- On iOS 26, back is a round 44pt glass button with a chevron and no label. On Android it is `arrow_back` in a 48dp icon button. The "‹ Events" text button goes.
- The Event header keeps what D-119 put in it, a way back to Events, the event's name and the avatar slot S-29 fills, with no cover. The name is the large title and stays in the bar once collapsed, so the header never leaves the screen (spec §2.5.1). On iOS the Admin's Add (D-127) and the avatar share one glass group at the trailing end.
- In the Global shell, Events and Profile open with large titles. The bell goes, because spec §2.5.10 gives it no screen to open. The avatar on Events goes, because the Profile tab sits one tap away and spec §2.5.9 puts the avatar in the Event header.
- An iOS sheet takes the iOS 26 toolbar, with a glass close button at the leading end, the title in the middle, and a glass checkmark in the accent or a text action such as "Edit" at the trailing end. An Android sheet takes a close icon, the title and a Save button.
- Sub-event Detail and Delay stay `formSheet` routes and move to the `(app)` Stack. On Android a `formSheet` draws inside the navigator that presents it, so from the Schedule tab's Stack its scrim stopped at the Event header and left the tab bar lit. Android sets `sheetCornerRadius` to 28 and draws Material 3's 32×4dp handle in the sheet's content, because `sheetGrabberVisible` draws nothing on Android in react-native-screens 4.26.
- Android's navigation bar sits on `surfaceContainer` (D-124), and the selected tab shows its filled Material Symbol.
**Why.** The critique found the headers furthest from either platform. The wordmark stood where the title belongs, the bell did nothing, iOS showed the iOS 18 text back button under an iOS 26 glass tab bar, and Android showed a chevron with no app bar around it. On the Schedule, two stacked titles took 200pt above the first sub-event. hb §16.5 chose a custom header to keep it above the tabs, and a native header in each tab stays on screen too.
**Rejected.** Restyling the custom header, which still misses the collapse and the glass that UIKit draws. One header component for both platforms. The cover in the header (D-119). `@expo/ui`'s `BottomSheet` for Detail and Delay on Android, which adds a second sheet component when moving the route already fixes the scrim.
**Cost.** Each Event shell tab gets a Stack layout of its own, and the header is two components, one per platform. A screen whose content does not scroll keeps its large title. Detail and Delay change routes, and every link to them changes too.
**Reopen if.** A sheet presented from `(app)` still leaves the Event header or the tab bar uncovered on the Pixel. Then Android takes `@expo/ui`'s `BottomSheet` for both.
**Amended (see D-132).** The avatar in the Event header opens Event Preferences, a sheet over the event.

### D-126: The Events tab is one list in three sections
**Decision.** Amends D-115 and spec §2.5.1. Ukasha ruled on these on 2026-10-03, from the critique in D-124.
- The Active, Upcoming and Past segmented control goes. Events is one list in three sections, "Happening now", "Upcoming" and "Past", and a section shows only when it holds an event. D-110's sorting function still decides the section, and its Active is labeled "Happening now".
- An event in Happening now or Upcoming shows as a cover card the width of the list, with its name in Fraunces over the cover, its dates and its role as a neutral badge. An Upcoming card adds how far off the event is ("in 4 weeks"). Spec §2.5.10's "new since last visit" dot sits on the card once S-27 writes `last_viewed_at`. Past shows compact rows with a small cover.
- A pending join request shows as one row at the top of the list, with the event's name, "Waiting for approval" and the role, and opens Pending Approval. It replaces D-115's card.
- "Join with code" moves into the bar, as a "Join" glass button on iOS and an icon button on Android, and opens Manual Join Entry.
- With no events and no pending request, the list shows the aperture mark, "No events yet", one line on joining or hosting, and a "Join with code" button.
- The "+" stays where D-112 put it.
**Why.** People belong to a handful of events, so three tabs hid most of them, and after a relaunch the control opened on an empty Active tab while an upcoming event sat one tap away. Covers showed at 56pt on the home screen of a photo app. The pending card and the "Join with invite code" button floated mid-screen under a short list.
**Rejected.** Keeping the control and opening it on the first tab that holds an event, which still hides the other two. Rows for every section, which shrink the covers back to thumbnails.
**Cost.** The segmented control and its store go. Every card loads a presigned cover, which `GET /events` already returns (D-118), so a list of many events loads many covers.
**Reopen if.** A tester's account holds enough events that the list needs a filter.

### D-127: Where the Schedule's Add, Delay, Edit and Delete live
**Decision.** Amends D-121 and spec §2.5.5. Ukasha ruled on these on 2026-10-03, from the critique in D-124. D-121's server rules stand. A Delay moves the start and the end before a sub-event starts and only the end after, and Delete is refused for the last sub-event and for one with photos.
- Add is the Admin's "+" in the iOS navigation bar, beside the avatar, and a Material 3 FAB on the Android Schedule tab.
- Delay shows as a button on two sub-events only, the one In Progress, on the Live card, and the next one to start. Every row reaches Delay from its long-press menu on both platforms, from a swipe action on iOS, and from Sub-event Detail.
- The Admin's long-press menu holds Delay, Edit, Get Directions and View Photos. Delete is not in it.
- Sub-event Detail puts Edit in its toolbar for the Admin, as "Edit" on iOS and a pencil icon button on Android. Directions and Photos sit side by side as one button pair, and a Photographer, who has no Home, sees Directions alone. The Admin's Delay and the venue's check-in QR sit below as grouped rows, the QR marked "Coming soon" until S-16.
- Delete stays at the foot of the Edit sheet, as a red row on iOS and a red text button on Android, disabled while the sub-event is the event's only one, with a footer that says why.
- A row reads as a timeline: the start over the end time in a column, the Roman numeral in Fraunces before the name, the venue in sentence case under it, and the status at the trailing end.
- The Live card shows the sub-event In Progress above the list, with "Live now", its times and venue, View Photos and Delay, in `hero` and `onHero` (D-124).
- The Delay sheet offers 15 minutes, 30 minutes, 1 hour and 2 hours in the platform's segmented control, with Custom as the last segment. Custom shows hour and minute wheels on iOS and Material's time input in 24-hour form on Android. The preview strikes through the old times beside the new ones, with D-121's line on whether the start moves, and the button names the amount, "Delay 30 Minutes" on iOS.
**Why.** D-121 put Delay on every row, so each row held a Delay pill and a chevron, two targets in one row, and a sub-event days away looked as urgent as the one running late. Both platforms put a screen's add action in the bar or a FAB, and the Schedule's "+" was a grey circle that read as disabled.
**Rejected.** Delay on every row (D-121). Delay only in Detail, two taps away while a sub-event runs late. Delete in the long-press menu, which puts a destructive action one slip from Edit.
**Cost.** A swipe action and a context menu on iOS, a long-press menu and one more FAB on Android. Delaying a sub-event past the next one takes two steps.
**Reopen if.** Testers miss Delay on a row past the next one.

### D-128: Each platform's own date and time pickers replace the wheel
**Decision.** Amends D-110. Ukasha ruled on these on 2026-10-03, from the critique in D-124.
- Start and end dates and times use `@expo/ui`'s `DatePicker`. On iOS it is SwiftUI's compact style, a date button and a time button that open Apple's calendar and time wheel. On Android, read-only outlined fields open Compose's date and time pickers in a dialog.
- `@quidone/react-native-wheel-picker` leaves `apps/mobile` once nothing imports it.
- D-110's map providers stand, Apple Maps on iOS and Google Maps on Android once its key is in the build. The venue picker's layout changes:
  - The map fills the sheet, with the search field over it and results in a panel under the field.
  - Current location is a button on the map.
  - Once a pin drops, a card at the bottom holds the venue's name field and "Use This Venue".
  - A search with no match shows "No results" in the results panel, not a red error banner.
  - On Android, until the Maps key is in the build, the picker shows search results and "Use my current location" with no map, and never the dashed placeholder box.
**Why.** The wheel looked foreign on both platforms. D-110 chose it to avoid per-platform code, but `@expo/ui` already ships both platforms' pickers in the build, and the Compose pickers are what every Android date field opens. Android users saw a dashed "not in this build yet" box where the map goes.
**Rejected.** The wheel (D-110). `@react-native-community/datetimepicker`, which duplicates `@expo/ui` and costs a rebuild (`apps/mobile/AGENTS.md`).
**Cost.** The date and time field is two components, one per platform. Removing the wheel is JavaScript only, so no machine rebuilds.
**Reopen if.** Compose's picker cannot open from a field inside the Add Sub-Event sheet on the Pixel.

---

# Q. Round 2 of the design critique (2026-10-03)

Ukasha ruled on each entry in this section on 2026-10-03, after the critique of the Figma frames for the album, privacy and Manage screens. The prototypes that draw them are in the critique artifact, and every one keeps these rulings.

### D-129: Do Not Publish is set per event
**Decision.** Amends D-31, D-35, D-56, D-84, D-87 and D-109, and replaces the account-wide scope in spec §2.5.9, §4.2 and §4.19.
- A person turns Do Not Publish on for one event at a time. Hiding their face at one event changes nothing at another, where everyone keeps seeing it.
- It lives in that event's Event Preferences (D-132) and nowhere else. Account Settings has no Do Not Publish row.
- Within its event it stays permanent (D-31). Nobody turns it off there, the Admin included, and spec §6.1 keeps reverting it out of scope.
- The flag moves from `subject.dnp_activated_at` to `membership.dnp_activated_at`, set once and never cleared. A new membership starts with it off. Remove from Event keeps the row, so a removed member who rejoins keeps it (D-102).
- Reference photos are per event too (D-141). Turning Do Not Publish on in an event needs an accepted reference in that event (D-56, D-87), and the last one there cannot be deleted while it is on there.
- The worker blurs a matched face when the subject's membership in the photo's event has Do Not Publish on. Turning it on enqueues `reprocess` for that subject in that event only.
- The avatar shows as initials to everyone else wherever that event shows the person: Attendees, Pending Approvals, the uploader line and the people sheet. In an event where they left it off, the avatar shows.
- The self-visible marker, the viewer-scoped filter and the N+1 files work as before, inside each event (D-26, D-46, D-57).
**Why.** People want different rules at different events. A guest may hide at a colleague's wedding and show at a sibling's. Account-wide meant one permanent switch over every event to come, which pushes a cautious person never to turn it on. The Figma frames designed it per event, with copy that says so.
**Rejected.** Account-wide, spec v11's scope. A per-event setting that can be turned off, which D-31 rejects inside one event for the same reasons. Copying the setting into each new event by default, which brings the account-wide switch back.
**Cost.** A migration adds the column to `membership` and drops it from `subject`; S-29 writes it. The avatar rule reads memberships instead of the subject. Someone who wants privacy everywhere turns it on in each event, and photos uploaded between their join and that tap show their face until `reprocess` finishes. The demo account turns it on in the demo event beforehand.
**Reopen if.** Testers turn it on in every event they join, which says they wanted one switch.
**Amended (see D-143).** Until S-29 supplies event-scoped avatar privacy, S-06 returns no attendee avatar. S-29 replaces that staging rule with this event-scoped rule through the shared presigner.
**Amended (see D-144).** Reject keeps the row as `removed`, so it keeps the flag too. S-29 makes Cancel Request retain the row with status set to `removed` instead of deleting it.
**Amended (see D-141).** The accepted reference that turns Do Not Publish on in an event is one the person added to that event, and matching there uses only that event's references.
**Amended (see D-183).** S-21 added `membership.dnp_activated_at` (D-174), and S-29 drops `subject.dnp_activated_at`. S-29 upgrades the four avatar-bearing event list endpoints (`attendees`, `join-requests`, `uploaders`, `people`); the photo uploader line (`MediaItem`) shows name only.

### D-130: Only the uploader or the Admin deletes a photo, and nobody restores it
**Amended (see D-179).** `DELETE /media/{mediaId}` answers 200 with `{ mediaId, deletedAt }` for either authorized deleter (uploader or Admin) when `deleted_at` is already set without enqueueing a second `media_delete`, treats an unfinished row as 404 for the Admin while letting its uploader soft-delete it, and stays allowed while the album is closed or the event is archived.
**Amended (see D-177).** `media_delete` deletes the prefix even when the `media` row is gone, refuses a row with no `deleted_at`, and leaves `photo_flag` rows.
**Amended (see D-160).** `DELETE /media/{mediaId}` answers a repeat by the same caller on a photo it already deleted as it answered the first call. My Media also calls it, for Delete and for Move to Local Only on this account's uploaded photos. The multi-select delete in My Media is not built.
**Decision.** Amends D-42, D-96 and D-123, and spec §2.5.6, §2.5.7 and §4.21.
- A photo is deleted by the person who uploaded it or by the event's Admin, and by nobody else. The API answers anyone else 403.
- Deletion is permanent. Neither the uploader nor the Admin can restore the photo, and the 30-day window for photos goes. The Review Queue loses its Removed Photos section and every Restore button.
- The Admin's action is called Delete too. "Remove" stays the word for a blur region and for a person.
- Delete asks first, in a destructive alert: "Delete this photo? It's removed from the album for everyone and can't be restored." A multi-select delete in My Media asks once for the batch. No Undo snackbar follows.
- `DELETE /media/{mediaId}` calls one SQL function, `delete_media`, which sets `deleted_at` and sends a `media_delete` message in one transaction. The row stays, so Realtime tells every phone, and the 2,000 cap stops counting it.
- A deleted photo can be uploaded again. Its hash no longer counts as a duplicate, so the same bytes, from its uploader or anyone else, come back as a new photo with a new id, new files and a fresh face pass. This amends D-96. The merged `media_event_id_content_hash_key` index, `start_upload` and `complete_upload` still count deleted rows, so S-22 writes a migration that leaves them out of all three.
- The worker's `media_delete` deletes every object under the photo's `{media_id}/` prefix and the photo's `face`, `dnp_subject` and `manual_blur_region` rows. Every other job skips a deleted photo (arch §5).
- A photo still in the phone's queue is deleted on the phone. A deleted event keeps its 14-day soft delete; this entry covers photos only.
**Why.** Deleting a photo is how a guest takes back one they regret, and how the Admin takes down one that should not be there. A 30-day restore kept the bytes on the server and let the Admin bring back a photo its uploader had deleted.
**Rejected.** D-42's 30-day soft delete with Restore. An Undo snackbar, which is a restore under another name. Refusing a deleted photo's bytes forever (D-96), which stops someone who deleted a photo by mistake from adding it back from their gallery.
**Cost.** A tap past the confirm loses the photo, its blur regions and its flags, and uploading it again starts it from nothing. A photo the Admin deleted can come back the same way, so the Admin deletes it again or blocks the person. A sixth worker job, built in S-22a, and a migration in S-22.
**Reopen if.** Testers delete photos by mistake often enough to ask for them back.

### D-131: Scan leaves the tab bar and opens from My Media
**Amended (see D-159).** The Scan Venue QR button sits in a row of My Media's one status banner, which also holds the queue counts and the keep-open notice. When the button shows, and what it opens, stay as below.
**Decision.** Amends spec §2.5.1, §2.5.3 and §4.5, and S-16's scope.
- The Global shell has two tabs, Events and Profile. There is no Scan tab.
- Scan Venue QR opens full screen from a button in My Media's check-in banner. The banner shows only while a sub-event is In Progress and the person is not checked in for it, whether or not photos are waiting, so a guest can check in before the first photo. A Photographer, exempt from the gate (spec §4.5), never sees it.
- A result closes the scanner back to My Media. A code for a venue that is not one of this event's says so and records nothing; the app checks the payload's venue against the cached schedule. An offline scan is recorded and travels with the next pre-flight, as before (D-85).
- Photos waiting on a sub-event that has ended get "Ask the organizer to check you in." with no scan button, because a scan verifies only the sub-event In Progress at the venue (D-85).
**Why.** A tab is a place people go back to. Scanning happens once per sub-event, only for someone GPS could not check in, and only while photos wait, which My Media shows. Everyone checked in by GPS, by Force Verify or as a Photographer had a tab that did nothing for them.
**Rejected.** The Scan tab, spec v11's layout. A scan button in the Viewfinder, which is for taking photos. Keeping the button after the sub-event ends, when a scan can verify nothing.
**Cost.** S-16 builds a full-screen route instead of a tab. Someone who never opens My Media never sees the button.
**Reopen if.** Guests at the rehearsal look for a way to scan outside My Media.

### D-132: The avatar opens Event Preferences inside an event
**Decision.** Amends D-118, D-119 and D-125, and spec §2.5.1 and §2.5.9. It replaces round 2's proposal to fold the Figma's Event Preferences into Account Settings.
- Inside an event, the avatar in the header opens that event's Event Preferences, a page sheet with its own stack on iOS and a full-screen dialog on Android (spec §2.5.11).
- Event Preferences holds an account row, photo, name and email, that opens Account Settings inside the same sheet, and a "This Event" section with Reference Photos (D-141) and Do Not Publish (D-129), whose footer names the event.
- Account-wide settings stay in Account Settings, reached from the Profile tab and from that row. Event Preferences repeats none of them.
**Why.** Do Not Publish now belongs to one event, so it needs a screen that belongs to one event. The avatar is on every Event shell tab for every role, so every member reaches it in one tap. The Figma frames' notification and upload switches were account-wide settings drawn on an event's screen, where a switch reads as that event's.
**Rejected.** Folding Do Not Publish into Account Settings, round 2's proposal, which puts a per-event control in a global place. A gear on Home only, which a Photographer never sees. Copying the notification and upload switches in.
**Cost.** One screen with two per-event rows today. S-29 builds it, and S-20's reference photos screen opens from it.
**Reopen if.** Another per-event setting arrives. It goes in the same section.

### D-133: The app says "checked in", never "verified"
**Decision.** Amends the user-facing copy in spec §2.5.3, §2.5.7, §4.5 and §5.2.
- Every string a user reads says "checked in" for a verification. Force Verify reads "Check In Manually" on the Attendees sheet. The queue banner says "X waiting to check in" and "Ask the organizer to check you in." The Attendees filter offers "Checked In" and "Not Checked In".
- Code, tables and these docs keep "verification": `venue_verification`, `admin_verified_at`, the `unverified` answer and Force Verify as the action's name.
**Why.** Guests read "verified" as an identity check, like a blue tick. "Checked in" is what a guest does at a venue, and it is what the QR and the GPS check do.
**Rejected.** Renaming the tables and columns, a migration that changes no behavior.
**Cost.** The docs and the app use two words for one thing, and this entry is the bridge between them.
**Reopen if.** Testers read "checked in" as attendance tracking.

### D-134: Public and Local Only switch under the shutter, as each platform's camera does
**Decision.** Amends spec §2.5.4 and §4.7.
- The Viewfinder's Public / Local Only switch sits below the shutter, where the system cameras put Photo and Video. On iOS it is two text labels, the selected one in the accent, switched by a tap or a horizontal swipe on the preview, as in the Camera app since iOS 26. On Android it is a two-segment pill with an icon and a label in each, as Pixel Camera's photo and video switch.
- While Local Only is on, a pill with a lock reading "Local Only" stays at the top of the preview, where the eye is while framing.
- The rest of the screen follows each platform's camera. On iOS: close in a glass circle and the live sub-event's name in a glass capsule at the top, the session stack at the leading end of the shutter row, flip in a glass circle at the trailing end. On Android: close and the sub-event's name at the top, flip at the leading end and the session stack at the trailing end, both rounded squares, and Material 3 Expressive's shutter, a filled circle inside a ring.
- No flash, zoom or settings button (spec §2.5.4, §7).
**Why.** Spec §2.5.4 put the switch at the top, out of the thumb's reach and where neither platform's camera puts a mode. iOS 26 moved Photo and Video under the shutter, and Pixel Camera puts its photo and video switch there, so people already look there for the mode.
**Rejected.** The switch at the top. A segmented control above the shutter, round 2's first draft, which matches neither camera.
**Cost.** The two platforms' Viewfinders differ in layout, so the screen is two components.
**Reopen if.** Testers take Local Only photos by mistake.

### D-135: The session's photos stack in the gallery button's place
**Decision.** Amends spec §2.5.4 and §4.7.
- The running strip of the session's captures becomes a stack of the last three, newest on top, with the count on it, in the slot each system camera gives its gallery button. It is round on iOS and a rounded square on Android. It replaces the separate capture counter.
- Tapping it closes the Viewfinder to My Media at the live sub-event's section, where the new photos are (spec §4.7). It never opens a picker.
- Before the first capture the slot is empty.
**Why.** A strip across the preview covers what is being framed, and the counter was a second element saying the same thing. People already look at that corner for the last photo they took.
**Rejected.** The strip over the preview. A separate counter.
**Cost.** The session's earlier photos show only in My Media.
**Reopen if.** Testers want to check each shot without leaving the camera.

### D-136: My Media says when the camera opens
**Decision.** Amends spec §2.5.3 and §2.5.4.
- Between sub-events the camera button stays hidden (spec §2.5.4). A line in its place says when it comes back: "The camera opens at 7:00 PM, for the Nikah." After the last sub-event it says the event has ended and points to "+ Add Media".
- The line comes from the cached schedule, `currentSubEvent` and the next start, so it works offline.
**Why.** A button that disappears with no word reads as a bug, most of all to a guest who used it an hour earlier.
**Rejected.** A disabled camera button, which invites a tap that does nothing.
**Cost.** One line of state on My Media.
**Reopen if.** Never likely; copy only.

### D-137: My Media puts the newest sub-event first
**Decision.** Amends spec §2.5.3.
- My Media's sections run newest sub-event first, so the live one is on top. Home's album keeps the schedule's order, oldest first, because it reads as the story of the event.
**Why.** My Media is where people check what they just took and what is still waiting. By the third day the live section sat under every earlier one.
**Rejected.** The schedule's order in My Media.
**Cost.** The two tabs share the section pattern but sort it in opposite orders.
**Reopen if.** Testers expect both tabs in the same order.

### D-138: Home shows the cover before the event starts
**Decision.** Amends spec §2.5.2 and keeps D-119's header without a cover.
- Before the first sub-event starts, Home shows the cover the width of the screen as content, with the event's name, dates and a countdown, above the itinerary that stands in for the grid.
- Once photos arrive, Home is the grid with no cover. The cover never goes back in the header (D-119, D-125).
**Why.** Before the day Home has no photos, and the cover is the one picture the event has. It belongs in the content, which scrolls, and not in the bar.
**Rejected.** The cover in the header (D-119). An empty state alone.
**Cost.** One more state on Home.
**Reopen if.** The Admin skips the cover often enough that the state is mostly a placeholder.
**Amended (see D-148).** Once the first sub-event starts, Home shows the grid, with an empty state until the first photo is published. S-13 builds both states.

### D-139: Approve All asks first only when it admits a Photographer
**Decision.** Amends spec §2.5.7.
- On Pending Approvals, Approve All approves at once when every selected request is for Guest.
- When the batch holds a Photographer request, it asks first and names the Photographers, because a Photographer uploads from anywhere with no check-in (spec §4.10).
**Why.** Most batches are guests, and a confirm on every batch teaches the Admin to tap through it. The Photographer link is the sensitive one (spec §2.1.3).
**Rejected.** A confirm on every bulk action. No confirm at all.
**Cost.** The confirm reads the roles in the selection.
**Reopen if.** An Admin approves a stranger as a Guest by bulk action and asks for a confirm there too.
**Amended (see D-144).** "Approve All" means the selection. Any approve whose batch holds a Photographer asks first, a single row included.

### D-140: Account Settings groups what stays on the phone
**Decision.** Amends spec §4.19's grouping and D-105.
- Account Settings, from the Profile tab and from Event Preferences' account row, has these sections, in order: the account row; Notifications, with Approval Alerts and Album Opens and Closes; "On This Phone", with Upload over Mobile Data, Camera Starts In, Appearance and Storage; Account, with Change Password, About and Legal and Delete My Account; and Log Out.
- "On This Phone" has a footer saying these settings stay on this phone and don't follow the account (D-105).
- Nothing about faces is here. Reference photos and Do Not Publish are both per event, in Event Preferences (D-129, D-141).
**Why.** D-105 keeps mobile data and the camera default on the phone, and the theme and the cache live there too. Grouping them tells the person that a second phone needs them set again.
**Rejected.** Spec §4.19's Upload, Appearance and Storage groups, which mix device settings in among account ones by name only.
**Cost.** None beyond the layout.
**Reopen if.** A setting that follows the account joins "On This Phone".
**Amended (see D-183).** Storage under "On This Phone" shows cache vs. Local Only and upload queue files and omits binary app size. Change Password re-verifies the current password first, and About & Legal reuses `CONSENT_SECTIONS`.

### D-141: Reference photos belong to one event, and Find My Photos searches one event
**Decision.** Amends D-56, D-84, D-87, D-91, D-109 and D-129, and spec §4.2, §4.11.2, §4.11.3, §4.17 and §4.19.
- A person adds reference photos to one event at a time, in that event's Event Preferences, up to 5 per event, each with exactly one face (D-91). Nothing carries from one event to another, and Account Settings has no reference photos.
- The profile photo is never a reference. It is the avatar and nothing more, so setting one queues no job.
- `face_reference` gets `event_id` and loses `source`. Matching in an event, for Find My Photos, the Recognized Faces strip and Do Not Publish, uses only the references people added to that event.
- Find My Photos works inside one event, from Home's filter sheet, against that event's references. With none there it asks the person to add some for this event. No screen searches across events.
- Do Not Publish in an event needs an accepted reference in that event, and the last one there cannot be deleted while Do Not Publish is on there (D-87).
- Adding or removing a reference enqueues `reprocess` for that subject in that event only, so every `reprocess` message names its event.
- Remove from Event keeps the person's references with the membership, and a rejoin matches them again (D-84). Deleting the account deletes them.
- A reference photo's key carries its event, `users/{user_id}/events/{event_id}/reference_{upload_id}.jpg`, and only its owner gets it presigned (D-109).
**Why.** People look different at each event. Bridal makeup, a dupatta over the hair or a new beard at one event matches badly against a plain selfie from another, and a weak match fails both ways: Find My Photos misses the person, and Do Not Publish leaves their face unblurred. References taken for the event match the face the camera sees there. Keeping them in one event also means no event's photos are searched with a face someone gave to another.
**Rejected.** One reference set for the account, spec v11's design. An account set with extra photos per event, which brings back the stale look. The profile photo as a reference.
**Cost.** People add references in each event, and Find My Photos and Do Not Publish do nothing for them in an event until they do. More reference photos stored per person. The `face_reference` migration, still unwritten, takes the new columns; S-20 writes it.
**Reopen if.** S-26's measurements show one set of references matching as well across events as per-event ones.
**Amended (see D-175).** For blurring, the references of every member with Do Not Publish on in the event count whatever their status. Recognition and Find My Photos still use active members' only.

### D-142: Event Settings has its own endpoints, and switching to auto admits the pending requests
**Decision.** Amends D-110 and spec §2.5.7. Ukasha ruled on 2026-10-04, at S-07a's read-back.
- `GET` and `PATCH /events/{eventId}/settings` read and change the event's name, description and Approval Mode, for the event's Admin only. `GET /events/{eventId}` carries neither the description nor Approval Mode, for any role. The type is set at create and never changes.
- The cover keeps S-02's two endpoints. The app sends the `uploadId` to `PUT /events/{eventId}/cover`, and the API builds the key in its one key function (root invariant 12). A cover is replaced, never removed, and the old object stays in R2 (D-114).
- Switching Approval Mode from manual to auto admits pending requests in the same transaction: every pending Photographer, then pending Guests oldest `requested_at` first until the event holds 150 active Guests (spec §4.17). The rest stay pending for Pending Approvals. One SQL function, `update_event_settings`, called with `rpc`, makes the whole change and takes the event row's lock before it counts, as `join_event` does (D-95, arch:membership).
- When anyone is pending, the switch asks first. The confirm gives the number pending and names each pending Photographer, as Approve All does (D-139), and the settings GET returns both. Switching from auto to manual changes no membership.
- The Admin's settings writes follow D-121 and D-100. They need a connection and are never queued, two of the Admin's phones resolve as last write wins, an archived event can be edited, and other phones see an edit the next time they fetch the event. A switch to auto on an archived event admits its pending requests as on any other event. No invite opens an archived event, but these people asked before the archive, and the switch is the Admin's own choice to let them in.
- Until S-05, S-06, S-07 and S-24 ship, the Manage hub shows their rows disabled, and each of those slices enables its own row. The live status card has no placeholder and arrives with S-31.
**Why.** Only the settings form shows the description and Approval Mode, so a Guest's or a Photographer's event response has no use for them. Once the mode is auto, a request left pending waits behind a setting that no longer asks for approval, and before S-07 ships nothing could let it in. The guest cap still applies at approval, as arch:membership already says for a manual event. A Photographer uploads with no check-in (spec §4.10), so the switch names each one before admitting them, as Pending Approvals does.
**Rejected.** Adding the description and Approval Mode to `GET /events/{eventId}` for every role. Leaving pending requests pending on the switch. Refusing the switch when the pending Guests do not fit. Admitting pending Guests only. A version check on the PATCH. A placeholder status card.
**Cost.** A migration in S-07a for `update_event_settings`. The switch is a third way a person becomes active, beside `join_event` and Pending Approvals' approve, so S-25 enqueues `reprocess` from it too (D-84), and S-27 sends Approval Alerts for each request it admits (spec §4.16). A request that arrives between the settings GET and the PATCH is admitted without being named in the confirm. The hub shows disabled rows until Phase 2 ends.
**Amended (see D-226).** A switch to auto admits pending Guests until the event holds 1,500 active Guests.
**Reopen if.** An Admin switches to auto and is surprised by who got in.

### D-143: Attendee management rulings from S-06's read-back
**Amended (see D-157).** S-17 adds active-attendee verification coverage, selected-sub-event check-in filtering and repeatable conditional manual check-in. Pending Approvals keeps the base person contract, and the access counter still changes only for role, status or requested-at changes.
**Decision.** Amends D-35's avatar staging and D-129's implementation order for Attendees, and specifies spec §2.5.7, §4.4 and §4.17. Ukasha approved these rulings on 2026-10-04, at S-06's read-back, and the search trim and the 401 resend at its done-stage review the same day.
- Attendees lists only `active` memberships, the creator Admin included. The Admin searches by literal case-insensitive name text, trimmed as a name is and at most 80 code points, and filters by role. The API orders by `profile.full_name`, then `membership.user_id`, and returns pages of 50 with an opaque cursor. Pending requests belong to S-07. Removed and blocked people leave this list. S-06 builds no unblock or membership-history screen. S-17 adds check-in filtering and Check In Manually.
- Four endpoints, for the event's active Admin only: `GET /events/{eventId}/attendees`, `PATCH /events/{eventId}/attendees/{userId}/role`, `POST /events/{eventId}/attendees/{userId}/remove`, and `POST /events/{eventId}/attendees/{userId}/block`. The GET takes optional `search`, `role` and `cursor` query fields. Only the path identifies the event and the target user (hb §5.3).
- Each list row carries `userId`, `fullName`, `role`, `requestedAt`, `accessVersion` and `avatar`. The response carries `attendees` and nullable `nextCursor`. Reuse `FullName`, `MembershipRole`, `Timestamp` and `PresignedImage` from `packages/shared-types`. No verification state, avatar key, face identity or embedding is returned. `requestedAt` reads the current membership's `requested_at`, including a rejoin (arch:membership).
- S-06 changes an active non-Admin target from Guest to Photographer or Photographer to Guest, sets its status to `removed`, or sets it to `blocked`. Actions write only `role` or `status`; the version trigger advances the counter too. They never delete the membership. Uploads stay, and removal permits rejoining while blocking refuses it (D-102). The API and a database update guard protect the creator's Admin role and identity (D-114). The guard also refuses promotion of another membership to Admin. D-114's manual handling of account deletion still applies.
- S-06's API migration adds `membership.access_version`, a positive counter initially 1, and a trigger that advances it when `role`, `status` or `requested_at` changes. Unrelated fields do not advance it. The returned `accessVersion` is an opaque token combining the membership row's `id` and this counter. Including the row identity stops a deleted and recreated membership from matching an old token. Every mutation carries `expectedVersion`; the role PATCH also carries `role`, restricted to `InviteRole`.
- The service checks the actor's Admin permission and event scope. Each mutation calls one SQL function with `rpc`, takes `join_event`'s `FOR NO KEY UPDATE` lock on the event, rechecks the event and actor, then checks the target and version before writing. Role conversion to Guest counts active Guests under that lock and refuses the 151st with 422 `event_full`. The role stays unchanged on refusal. Joins, automatic admission and S-07 approvals share this lock (arch:membership, D-95).
- A deleted or unknown event, or a target with no membership in the path's event, answers 404 `not_found`. A non-active actor answers 403 `not_member`, and an active Guest or Photographer actor answers 403 `wrong_role`. A protected Admin target answers 400 `invalid_request`. A non-active target or a stale token answers 409 `membership_changed`. None of these writes anything. A matching-version same-role request answers 200 without changing the version. Every successful mutation answers 200 with the target's `membership`, carrying `userId`, `role`, `status` and its current `accessVersion`; it returns no target profile. A completed change makes its old token stale, so a repeat answers `membership_changed` and the app refetches.
- Attendees is not persisted across app restarts. Its writes need a connection, are never queued, and are never retried when their result is uncertain. A 401 is not uncertain, because the API refuses it before the handler runs, so the client's one resend after an Auth refresh applies. An uncertain response or `membership_changed` refetches the list before another action. If a detail sheet no longer has a loaded target, it returns to Attendees instead of acting from a stale record. Role/removal refusals recheck the Event shell as hb §5.3 requires. Membership has no Realtime (D-118).
- An archived event permits these reads and writes. A deleted event refuses them. Sub-event timing, overlap and album state do not gate attendee management. All actions preserve verification fields and the membership's future event-scoped Do Not Publish flag (D-129).
- Until S-29 adds `membership.dnp_activated_at` and upgrades the shared avatar presigner, Attendees returns `avatar: null` for everyone and the app draws initials. It reads no avatar key and presigns no attendee avatar. S-29 changes that mapper to use event-scoped privacy through the shared presigner, so the owner sees their photo and other viewers follow D-35, D-109 and D-129. S-06 does not use the account-wide `subject` flag as a substitute.
**Why.** S-06's brief omitted the cap check on role conversion and D-114's Admin guard. A delayed removal could otherwise affect a person who rejoined after the original request. The current avatar helper reads an account-wide flag, while S-29 owns the event-scoped replacement. These rules let S-06 ship without moving that migration or disclosing the wrong avatar.
**Rejected.** Listing inactive people without rules for their actions or profile visibility. Queueing access changes offline. Blind retries and last-write-wins attendee actions. A counter without the membership row identity. Moving S-29's Do Not Publish migration into S-06. Reading the old account-wide flag for attendee avatars. Loading every Photographer in one unbounded list.
**Cost.** S-06 adds a version column, two update guards, SQL functions and a conflict code. Admins need connectivity and must refetch after a stale or uncertain result. Attendee avatars stay hidden until S-29. S-07 uses the same access-version machinery for pending actions, and S-29 upgrades attendee avatars.
**Amended (see D-226).** A conversion to Guest is refused at the 1,501st active Guest.
**Reopen if.** The Admin needs to review removed or blocked people, or testers need attendee management offline.
**Amended (see D-144).** S-07's batch actions name their targets in the body, each with its `accessVersion`. Pending Approvals returns `avatar: null` under the same staging until S-29.
**Amended (see D-183).** S-29 upgrades `GET /events/{eventId}/attendees` (along with `join-requests`, `uploaders`, and `people`) to return event-scoped presigned avatars using `membership.dnp_activated_at` (added in S-21, D-174).

### D-144: Pending Approvals rulings from S-07's read-back
**Decision.** Amends D-129, D-139 and D-143, and specifies spec §2.1.3, §2.5.7 and §4.4. Ukasha ruled on the first three on 2026-10-04, at S-07's read-back, and let the routine calls stand.
- Reject sets the membership to `removed` and keeps the row. The person may ask again through a live invite, as a removed member may (D-102), and the app already routes a `removed` row as it routes no row (D-115). The row keeps the `dnp_activated_at` that S-29 adds, which D-129 says is never cleared. Cancel Request still deletes the caller's own pending row until S-29, which makes a cancel retain the row with status set to `removed` instead.
- The Admin blocks a pending request one row at a time, after a confirm. Block sets `blocked`, and the person sees Join Blocked the next time they open an invite (D-115). There is no bulk block.
- Approve and reject take a batch of 1 to 50 distinct people, and a tap on one row sends a batch of one. The body names each target by `userId` with the `accessVersion` the list returned, so a request cancelled and made again through the other link never matches (D-143). A batch is all or nothing. A target with no row in the event, one that is not `pending`, the Admin's included, or a stale token answers 409 `membership_changed`. Guests that would take the event past 150 active Guests answer 422 `event_full`, and Photographers do not count (D-102). Either refusal writes nothing.
- Four endpoints, for the event's active Admin only: `GET /events/{eventId}/join-requests`, `POST /events/{eventId}/join-requests/approve`, `POST /events/{eventId}/join-requests/reject` and `POST /events/{eventId}/join-requests/{userId}/block`. Each write is one SQL function called with `rpc`. It takes `join_event`'s `FOR NO KEY UPDATE` lock on the event, rechecks the event and the actor, then locks the target rows in `user_id` order before it checks them, so two overlapping batches cannot deadlock (arch:membership, D-95). The event and actor refusals are D-143's.
- Routine calls:
  - The list holds `pending` rows, oldest `requested_at` first, then `user_id`, in pages of 50 with an opaque cursor. Each row carries `userId`, `fullName`, `role`, `requestedAt`, `accessVersion` and `avatar`. The response also carries `guestPlacesLeft`, the active Guest places the cap leaves, because the error body has no room for it and the app says how many fit after a 422.
  - `avatar` is null for everyone until S-29, as D-143 rules for Attendees.
  - Any approve whose batch holds a Photographer asks first and names them, a single row included. Reject asks nothing, since the person can ask again.
  - An archived event permits all three actions, a deleted one answers 404 `not_found`, and sub-event timing gates none of them, as D-142 and D-143 rule.
  - The writes need a connection, are never queued, and are never retried when their result is uncertain. A 409 or an uncertain result refetches the list before another action (D-143).
  - The list refetches on focus, on foreground, on pull, after every action, and every 30 seconds while open, as the requester's screen does (D-115). Membership has no Realtime (D-118).
  - The Manage hub's row has no count badge, and stays enabled on an `auto` event, where the cap can leave requests waiting (D-142).
**Why.** S-07's read-back found four gaps. Reject deleted the row a rejoined member's Do Not Publish flag will live on. Spec §2.1.3 and §4.4 listed Block on a request and §2.5.7 did not, and no function could block a pending row. "Approve All" had no meaning once the list is paged. Nothing said what a batch that crosses the cap or holds a stale row does.
**Rejected.** Deleting the row on reject. Bulk block. A partial batch that admits the oldest Guests that fit, as D-142's switch does, because the Admin picked these people by hand. An endpoint that approves every pending request, which admits rows the Admin never loaded. A confirm on reject.
**Cost.** One migration with four SQL functions. A `removed` row now also means "rejected", so the table cannot tell a rejected requester from a removed member, and nothing reads the difference yet. An Admin whose batch is refused deselects and taps again. S-29 changes Cancel Request.
**Amended (see D-226).** An approve is refused when its Guests would take the event past 1,500 active Guests.
**Reopen if.** An Admin needs to see who was rejected, or testers find a batch refused at the cap confusing.
**Amended (see D-183).** S-29 makes Cancel Request update a `pending` row to `removed` instead of deleting it and return the resulting `membership` (`removed`, `active`, `blocked`, or `null` if no row existed).

### D-145: My Media rulings from S-10's read-back
**Amended (see D-160).** Tapping any My Media tile opens S-30's full-screen viewer. Delete covers every photo of the account, an uploaded one through `DELETE /media/{mediaId}`. Move to Local Only covers every photo local Delete covers, and published ones. A `deleted` status for a photo in the middle of a move completes the move instead of removing the photo.
**Amended (see D-159).** The queue banner and the check-in banner are one status banner, with a short row for each message. S-14's mobile build merges them.
**Amended (see D-157).** S-17 separates queued, waiting-album, waiting-check-in and uploading counts. Only waiting_verification reads as "waiting to check in"; the ended-sub-event message remains S-15/S-16's existing UI.
**Amended (see D-156).** S-15 supplies My Media's check-in notice and ended-sub-event message. S-16 adds the QR scanner; S-17 retains manual check-in, the attendee filter and queue counts.
**Decision.** Amends spec §2.5.3 and §4.8.2, and the scopes of S-09, S-16 and S-17. Ukasha ruled on each of these on 2026-10-05, at S-10's read-back, and let the routine calls stand.
- My Media holds the photos this account took or added on this phone. A photo stays in the SQLite queue after completion answers `completed`, holding its 300px thumbnail and its media id, and the queue deletes the full file. `POST /events/{eventId}/media/status` takes 1 to 50 media ids and answers `processing`, `published` or `deleted` for each one that is the caller's own finished row in the event, leaving out every other id (arch:media). A photo uploaded from another phone shows in Home once published, and not in this phone's My Media.
- A sub-event gets a section once it has started or once it holds one of this account's photos, newest start first. An Upcoming sub-event has no section, so "+ Add Media" cannot file a photo into it, and the live section stays on top (D-137). Photos whose sub-event was deleted wait in a last section, "Removed sub-event", where Delete is the only action, because pre-flight will answer 409 `sub_event_missing` (D-122).
- A photo not yet uploaded can be deleted from the phone after a confirm. Delete removes the local copy only, and a server row it leaves unfinished is D-122's accepted risk of abandoned rows. Moving a queued photo to Local Only instead belongs to S-30, which owns spec §4.12. Deleting a published photo belongs to S-22 (D-130).
- The badges are clock for queued, waiting on check-in or waiting on the album, spinner for uploading or awaiting processing, check for published, and a phone for Local Only, which leaves the lock to the self-visible marker (spec §4.11.4.2). A photo stopped by `event_full`, `too_many_unfinished`, `sub_event_missing`, `invalid_request`, `not_uploader` or a membership that is no longer active shows its reason line in place of a badge.
- S-10 builds the queue banner with its waiting and uploading counts. S-16 builds the check-in banner with its Scan Venue QR button, the button being the banner's purpose (D-131). S-17 turns the waiting count into "waiting to check in" for photos held by verification and adds "Ask the organizer to check you in." S-09 writes the D-136 line, because it is what the hidden FAB leaves in its place.
- "+ Add Media" selects up to 50 photos at a time. A Photographer with more picks again.
- A duplicate is a finished photo with the same hash that has not been deleted. Spec §4.8.2 still said "even one since deleted", which D-130 had overturned.
- Routine calls:
  - The status read is a POST with the ids in its body, because hb §5.3 keeps ids out of a query string and puts a batch's targets in the body.
  - When My Media gains focus and on foreground, the phone asks about the photos it holds that are still processing. Pull to refresh asks about every uploaded photo it holds for the event. Both send batches of 50. S-13's Realtime on `media` makes this live later.
  - A photo the API reports `deleted` leaves My Media, and the phone deletes its thumbnail.
  - The section numeral is the sub-event's position in the schedule, so it matches Home's.
  - The optional All / Queued / Uploaded / Local control is not built.
  - Delete sits behind a long press. Tapping a queued tile opens nothing until S-22 or S-30.
  - The picked file is copied into the app's document directory under the account's id before its row is written, and a sweep at launch deletes any file with no row. A photo deleted from the gallery still uploads, and a kill between the two steps leaves no orphan.
**Why.** S-10's read-back found that S-10 could not draw its own check badge, because nothing in its dependencies told the phone when `processed_at` was set and no endpoint returned the caller's rows. It also found four badges for more than four states, one lock icon with two meanings, a check-in banner that three slices mentioned and none built, a line no slice cited (D-136), and a cancelled photo sent to Local Only in spec §4.12 and deleted in spec §5.2 and §5.4.
**Rejected.** A full list of the caller's rows from every device, which needs S-13's serving endpoint and a ruling on which file the uploader gets before processing. A My Media fed by the local queue alone, which never shows the check. Sections for Upcoming sub-events, which sort above the live one. An unlimited picker. S-17 building the check-in banner, which S-16 sits above in build order and does not depend on.
**Cost.** One endpoint and an API PR in S-10's stack, and S-10 now depends on S-12. A photo uploaded from another phone or before a reinstall is missing from My Media. The phone keeps a 300px thumbnail of every photo it uploaded. That thumbnail is unblurred, so the uploader's My Media still shows a face the worker later blurs, the same pixels the phone's gallery already holds (D-90); it is a local file, never served to anyone (root invariant 13). An Admin's delete of a published photo, and the worker clearing `processed_at` after a job's third failure (D-108), reach My Media only on a pull to refresh until S-13's Realtime, so its check badge can outlast the photo's place in the album.
**Reopen if.** Testers look in My Media for photos from their other phone, or Photographers find 50 per pick too few.

**Amended (see D-153).** S-09 owns Local Only capture persistence and the first-use notice; S-30 keeps the full viewer, local deletion and queued-Public conversion. My Media also retains Public drafts whose gallery save has not succeeded.

### D-146: S-11's upload loop, from its read-back
**Decision.** Amends D-53, D-58, D-99, the queue table in `docs/ARCHITECTURE.md` §4, and the scopes of S-14, S-15, S-29 and S-31. Ukasha ruled on each of these on 2026-10-05, at S-11's read-back, and let the routine calls stand.
- Stage 1 strips every EXIF field, the timestamp included. `expo-image-manipulator` writes none when it saves, and pre-flight carries the capture time (D-98).
- Stage 1 runs once per photo. At step `prepare` the phone writes `upload.jpg`, and one queue mutation points `photoPath` at it and stores its hash. Every later attempt sends those bytes. Running Stage 1 again after a kill could encode different bytes, and the new hash would start a second row and strand the first.
- The thumbnail is the one S-10 writes when the photo enters the queue. S-11 makes no other.
- 409 `upload_missing` sends the photo back through pre-flight, which resumes the row and signs fresh URLs. The queue stores no URLs, and they expire after 15 minutes.
- S-11 maps 409 `album_closed` to `waiting_album` and 409 `unverified` to `waiting_verification`, and exports a release that moves an event's waiting photos back to queued. S-31 calls it once the event response carries the album state, and S-15 once the local check passes or the event response shows the person verified. Neither answer can arrive before then, because the album check is off and the verification check does not exist (D-122).
- A fresh `GET /events/{eventId}` answering 200 releases photos stopped by `not_member` or `not_found`. A photo stopped after both files were sent retries completion, and any other goes back through pre-flight.
- Every pre-flight and completion carries the queue item's account, and the phone refuses to send it under another session. An answer that arrives after the account changes leaves the item as it was. Without this, completion under the next account answers 403 `not_uploader`, which stops the photo for good.
- A photo past pre-flight when the album closes finishes its upload and publishes. Completion does not check the album.
- One runner moves photos, one at a time, for the signed-in account. S-14's background task calls the same runner.
- The runner reads "Upload over Mobile Data" from MMKV store `device-preferences`, key `uploadOverMobileData`, default on, and waits for Wi-Fi while it is off. S-29's toggle writes the key.
- S-11's stack has no schema stage. S-12's schemas cover every call it makes.
- Routine calls:
  - Stage 1 encodes the JPEG at quality 0.9, as event covers do.
  - A network failure, a timeout or a 5xx retries after 5 seconds, doubling to 5 minutes, with no cap. Foreground and reconnect retry at once.
  - Each PUT is cancelled after 2 minutes with no progress, and when the account changes. A slow link that keeps sending finishes.
  - A photo whose Stage 1 fails or is interrupted 3 times stops as `invalid_request`, so a photo that crashes the app cannot crash it on every launch.
  - After any failed or interrupted PUT, the photo goes back through pre-flight and sends both files.
  - The oldest photo goes first, across every event. A photo whose hash matches an older one still in flight in the same event waits for it. Once that one uploads, its own pre-flight answers `duplicate` and it leaves the queue.
  - A release after a `not_member` or `not_found` stop keeps the photo's backoff, so a server whose pre-flight and event read disagree gets one request per backoff instead of a loop.
  - While Upload over Mobile Data is off, the runner sends only on Wi-Fi or Ethernet. Cellular behind a VPN, and a network the phone cannot name, wait.
  - My Media's Delete refuses an uploading photo in the same SQL statement that deletes, so it cannot race the runner's claim.
**Why.** S-11's read-back found D-99 asking for an EXIF field that no installed library writes. The `upload_missing` row asked for a PUT with URLs the queue never stored. The wake conditions for the album and verification read fields the event response does not carry. Nothing held the processed bytes across a kill. An account switch mid-upload stopped the first account's photo as an app bug. Spec §4.8.1 said the 4096px guard never fires on a phone photo, and the iPhone 15 and later shoot 24MP by default.
**Rejected.** Writing the timestamp back with a JavaScript EXIF library, a new dependency for a field nothing reads. A completion that checks the album, which needs a new queue state for a photo whose files are already in R2. S-29 adding the Mobile Data check to the loop, which would make S-29 change a human-read surface.
**Cost.** A downloaded photo carries no capture date in its file, though `media.captured_at` keeps it. Dedup catches the same photo added twice on one phone and nothing across phones (D-53). A photo pre-flighted a moment before the album closes still publishes. S-15 and S-31 each make one call into the queue.
**Amended (see D-208).** The runner moves two photos at a time.
**Reopen if.** Testers' downloaded photos sort under the download date in their gallery and they mind.
**Amended (see D-155).** S-15's release moves the `waiting_verification` photos of the sub-events it names and leaves other photos' backoff alone. The phone also moves a photo to `waiting_verification` before pre-flight, with no request, when its cached event response says the person is not checked in for the photo's sub-event and it holds no reading for it.
**Amended (see D-158).** S-14 keeps the same runner under account-bound native execution protection, preserves backoff on background entry and adds reversible suspension. After that protection ends, a background reconnect or cache/session wake waits for foreground. Cancellation during token lookup or refresh sends no later upload request.
**Amended (see D-161).** S-31's album release runs on a fetched answer from `GET /events/{eventId}` or `GET /events` that shows the album open, never on a restored or seeded copy. After a `waiting_album` write the runner releases the photo again when the cached event was fetched after that pre-flight was sent and shows the album open.

### D-147: The album sorts by capture time
**Decision.** Amends D-98 and spec §4.9. Ukasha ruled on 2026-10-05, at S-11's read-back.
- The album shows the newest capture first, within each group and under every sub-event chip and filter. It sorts on `media.captured_at`, then on `id`, both descending.
- A photo that reaches the server late takes its place by capture time. Realtime inserts it there, not at the top.
- The phone always sends a capture time, the photo's EXIF time or else the time the photo entered the queue. The API keeps the pre-flight time for a request that carries none.
- No new column. `captured_at` already exists (arch:media). S-13's migration adds an index on `media (event_id, captured_at desc, id desc)` for the album's keyset pages.
**Why.** Spec §4.9 grouped the album by sub-event and date and named no order, and D-98 stamped a photo with no EXIF time with its upload time. A photo held for hours by a closed album or a missing check-in would have landed above photos taken after it.
**Rejected.** Ordering by upload or processing time, which puts a Photographer's evening delivery above the guests' photos from the day. Reading the gallery for a picked photo's creation date, which needs read access to the photo library that the app asks for nowhere else.
**Cost.** The phone's clock and EXIF decide the order (D-98). A photo with no EXIF time sorts by when it was added on the phone, not when it was taken. A photo that arrives late can land among photos the viewer has already scrolled past.
**Amended (see D-148).** The album's keyset pages follow D-137's sections, so the cursor runs over the sub-event's start, the sub-event's id, `captured_at` and `id`, and S-13's index is `media (event_id, sub_event_id, captured_at desc, id desc)`.

### D-148: Album rulings from S-13's read-back
**Amended (see D-184).** For 14 days after an event's deletion, `GET /events/{eventId}/media` and the image-serving endpoint answer its active Guests and Admin as for a live event, instead of 404 `not_found`. S-31a builds it.
**Amended (see D-179).** `list_album` joins `profile` so `AlbumMediaItem` also carries `uploaderUserId` and `uploaderName` for S-22's metadata overlay and Delete ownership check.
**Decision.** Amends D-108, D-138, D-147, hb §5.3 and spec §2.5.2. Ukasha ruled on each of these on 2026-10-05, at S-13's read-back, and let the routine calls stand.
- Home's sections follow the schedule, oldest sub-event first (D-137). Within a section, and under every chip and filter, photos sort newest capture first, then by id (D-147). `GET /events/{eventId}/media` pages in that order with an opaque cursor over the sub-event's start, the sub-event's id, `captured_at` and `id`. S-13's index is `media (event_id, sub_event_id, captured_at desc, id desc)`, in place of D-147's.
- A list GET may carry filter values and its cursor in the query string, uuids included. Ids that name the resource stay in the path, and a batch action names its targets in the body (hb §5.3).
- The image-serving endpoint is `POST /events/{eventId}/media/images`. Its body names 1 to 50 distinct media ids and a `size`, `thumbnail` or `full`. It answers 200 with a URL and a cache key for each id the caller may see, and leaves out every other id without saying why. A caller who is not an active member gets 403 `not_member`, and an unknown or deleted event 404 `not_found`. It signs a file only when `processed_at` is set and the public column it reads is filled, for every caller, the uploader included. Arch §1's uploader clause covers the Realtime policy and the status read (D-145), and nothing serves a photo before the worker finishes it.
- S-13 builds D-138's cover state, shown until the first sub-event starts. From then Home shows the grid, with an empty state until the first photo is published. S-31 builds the Album Closed banner along with the album state it reads (D-146). S-28 builds download.
- Routine calls:
  - Album pages and the serving batch both hold 50, as the status read does (D-145). The first page also carries each section's photo count under the active filters, for the header spec §2.5.3 describes.
  - `GET /events/{eventId}/media` and `GET /events/{eventId}/media/uploaders` answer a Photographer 403 `wrong_role`. The serving endpoint signs a Photographer's own published photos and nobody else's (arch §1).
  - `GET /events/{eventId}/media/uploaders` lists the active members with a published photo in the event, each with their name, current role and photo count, and `avatar: null` until S-29 (D-143). A removed or blocked uploader is left off it, and their photos stay under All. The phone searches the list, which holds at most about 150 people.
  - The Uploader filter matches `uploader_user_id`. `uploader_role_at_upload` stays display metadata on the photo.
  - A chip filters on `sub_event_id`, never on the time window, so a photo added to a sub-event through "+ Add Media" stays in that sub-event's section.
  - One section per sub-event. Its header carries the numeral, which is the sub-event's position in the schedule (D-145), the name, the date and venue in the phone's time zone (D-110), and the count. A sub-event with no photos gets no section under All.
  - The chip row holds every chip and scrolls to the sub-event In Progress when Home mounts, gains focus and returns to the foreground. Past 6 sub-events a "More" chip at its end opens a sheet listing them all.
  - The cache key is the signed object key, then `#v`, then `variant_version`.
  - S-13's migration adds `media` to the `supabase_realtime` publication. Without it Realtime delivers nothing and nothing reports an error.
  - The app opens one Realtime channel on `media` per open event, in the Event shell, filtered on `event_id`, and removes it on logout. It feeds Home and My Media's status badges (D-145). A row with `processed_at` set and no `deleted_at` takes its place in the loaded pages, or waits for its page when its place lies past them. A row with `deleted_at` set or `processed_at` cleared, and a DELETE from a cascade, leave the pages. The app refetches the loaded pages when the channel reconnects and on foreground.
  - The app drops a tile when the serving endpoint leaves its id out.
  - The album query is not persisted across a restart. A persisted page holds the `variant_version` it was loaded with, so offline it would show a pre-blur file from the disk cache (root invariant 2).
  - Tapping a tile opens nothing until S-22.
  - The filter sheet ships with its Uploader half alone. S-23 adds People above it.
**Why.** S-13's read-back found D-147's single capture-time order unable to page D-137's sections, hb §5.3 forbidding the uuids the album's own filters need, a serving rule that let the uploader through to a row with no public file to sign, and spec §2.5.2 and D-138 ending the cover state at different moments. Spec §2.5.2 also scrolled a chip row whose overflow it had collapsed into a sheet.
**Rejected.** Newest sub-event first on Home, which reverses D-137. One global capture-time order with a header wherever the sub-event changes, which repeats a section for every photo filed outside its sub-event's hours. A POST search endpoint for the album, which would be the one read in the app with a body. Serving the upload file to its uploader before processing, which adds an unblurred path no screen needs, since My Media shows its local thumbnails (D-145). An Album Closed banner in S-13, which needs the album state D-146 gives S-31.
**Cost.** A Delay between two page loads can skip or repeat a section until the next refetch. Reading down Home, time runs forward at each header and backward inside a section. The album is empty offline. Nobody can filter to a removed member's photos by name.
**Amended (see D-216).** On reconnect and on return to the foreground the app asks the change feed instead of loading the album pages again. A fetched schedule whose order changed loads the album again.
**Amended (see D-226).** The uploaders list can hold about 1,500 people, not about 150.
**Reopen if.** Testers read the grid's direction as a bug, or ask to filter to a former member's photos.
**Amended (see D-192).** The app reads what changed from `GET /events/{id}/changes?since=`, which S-57 builds, and Realtime only wakes it. If the API rewrite merges, its WebSockets replace the Realtime channel.

### D-149: Rulings from the agent-system audit
**Decision.** Amends D-106, D-116, D-117, D-120 and D-123, the colon bullet of hb §18.7 and this file's rule on retired entries. Ukasha ruled on 2026-10-07, from the audit of commit `cf139da`.
- The slice issue is where a person reads a slice. Its body holds the explanation, written as the plan at the read-back and answered again with evidence at the done stage, then the card, then the readiness record. Each stage posts one decision-ledger entry to it. PRs carry review evidence and link to the issue. No PR repeats the explanation or the logs, and the done stage no longer copies logs into the top PR.
- A ledger entry holds the decision, the reason, who made it, the date, the ids it touches and the card revision. Exact quotes stay for instructions that changed direction, answers to decision questions and anything a permission depends on.
- The readiness record gives each Definition of done item its result, the head commit it applies to, where the evidence is and who supplied it. The done stage writes it after its last edit and a final verification, and a `/code-review ran` comment names the reviewed head and base. Cleanup refuses to merge while an item is missing, not met or stale. An exception needs Ukasha's decision recorded in the issue. The Definition of done splits into ready for review and ready to merge.
- One script, `scripts/verify.mjs`, runs the checks for local verification and for CI. The RLS and worker SQL tests run in a job on every pull request, which passes at once when their paths did not change, and that job is a required check on `main`.
- A brief prints what its phase paragraph cites, as it prints the row's own citations.
- A superseded or void entry keeps its heading and its Decision line. The rest moves to git history, and a line under it names the commit to read it from.
- hb §18.7 allows a colon before a list, an example or an explanation, never before a setup phrase. It also holds the literal-reader rule and the rule to explain the system in five questions rather than list files.
- `.claude/settings.json` no longer enables the `expo` plugin. `ARCHITECTURE.md` §4 splits into three numbered parts, and slice rows cite the part they need.
**Why.** The audit found every log stored twice, with the done stage loading all of them to copy them, and the system narrative written as file lists in the PRs. S-11 merged with its phone checks unmet, because cleanup checked only CI, approval and a review comment that named no commit. A failing RLS negative test, the check behind a human-read surface and root invariant 14, could not block a merge. A phase paragraph's citations reached none of its briefs, S-09's and S-14's among them. Three wordings of the writing rules disagreed on colons. The `expo` plugin entry did nothing on Ukasha's Mac, where the plugin is not installed, and no doc mentioned it. Retired entries held 4,362 tokens of this file that no brief prints, and Ukasha keeps their reasoning without needing it in the working tree.
**Rejected.** The explanation in the top PR, which made the PR a third copy of the narrative. Word-for-word logs of every exchange. Copying the logs into the top PR as well. Merging on CI and review alone. Leaving the RLS tests optional, and making them required while they run only on some paths, which leaves GitHub waiting on a check that never reports. Listing phase-cited ids one hop out, which hides what the phase paragraph overrides. Keeping retired entries whole, the audit's recommendation. Moving them to a second file, which saves nothing per session and needs a parser change. Deleting retired headings too, which leaves 43 citations pointing at nothing. The colon wordings in hb §18.7 and in Ukasha's Codex file.
**Cost.** A reviewer follows one link to the issue. The done stage writes the readiness record and cleanup reads it, and a merge can stop until an item has evidence or Ukasha records an exception. Every pull request runs the shared-service job, and those touching `supabase/`, `apps/api/`, `worker/`, CI's workflow or `scripts/verify.mjs` load the shared dev project. Phase 3 briefs grow by about 250 tokens, S-09's by about 2,000, Phase 2's by about 640. Reading why a retired decision stopped applying takes `git show`.
**Reopen if.** A review misses something because it was one link away, the readiness record blocks a merge for a check that cannot run before the demo, the shared-service job fails on the dev project for reasons unrelated to the change, or a retired decision's reasoning is needed faster than git history gives it.

### D-150: The verifier runs the newest Sonnet ~~(SUPERSEDED by D-205)~~
**Decision.** Amends D-107. Ukasha ruled on 2026-10-08. `slice-verifier` names the model alias `sonnet` instead of the pinned id `claude-sonnet-5`, so it moves to each new Sonnet when a developer's Claude Code updates, with no edit to the agent file. `slice-auditor` still inherits the session's model.
**Removed.** The rest of this entry is in git history: `git show 3fc215b:docs/DecisionLog.md`.

### D-151: Slice delegation must save total tokens ~~(SUPERSEDED by D-205)~~
**Decision.** Amends D-107 and hb §18.8's delegation rule. Ukasha approved on 2026-10-08. Every slice stage keeps work inline unless a conservative estimate shows at least 30% fewer total raw tokens at the same quality bar. The estimate includes child startup, instructions, tools, repeated context, reasoning, retries and the main agent's dispatch and read-back. Brief size alone starts no agent. Routine `scripts/verify.mjs` runs stay inline because the script already filters logs. The same audit, named negative-test, invariant and human-read checks apply either way, and the main agent owns final review and readiness. Schema writing, package implementation and cleanup use no subagents.
**Removed.** The rest of this entry is in git history: `git show 3fc215b:docs/DecisionLog.md`.

### D-152: Invite management rulings from S-05's read-back
**Decision.** Amends D-13, spec §2.5.7 and hb §5. Ukasha approved all six recommendations and the documentation clarifications on 2026-10-09, at S-05's read-back.
- S-05 enables the Admin's Invite row and builds the Guest and Photographer cards. S-16 adds the Venue QR section to the same screen. Neither role invite has a QR image (spec §2.1.3).
- The Admin reads both current invites through `GET /events/{eventId}/invites`. `POST /events/{eventId}/invites/regenerate` takes a `role` and `expectedInviteId`, and replaces that role's token and shortcode together. One confirm explains that old links and codes stop working and existing members keep their access. There is no revoke-only action.
- Both endpoints require the event's active Admin and refuse an unknown or deleted event. S-05 adds `list_event_invites` and `regenerate_event_invite`, called with `rpc`, with execution granted to `service_role` only. The read checks the event and actor in one snapshot. The writer takes `join_event`'s `FOR NO KEY UPDATE` lock on the event row, rechecks the event and actor, checks the expected invite against the event and role, revokes it and calls `issue_invite` in one transaction. Issuance failure rolls back the revocation. Memberships and the other role's invite stay unchanged (D-95, arch:invite).
- A stale or mismatched expected invite answers 409 `invite_changed` and writes nothing. Two devices replacing the same displayed invite allow one replacement; the other must refetch before another explicit action. The app never queues a rotation or retries one whose result is uncertain. A timeout or interruption requires a fresh read before another action. The existing resend after a 401 and Auth refresh still applies, since the API refused before its handler ran (hb §5.3).
- Managed credentials are server state held in memory, without query persistence across a restart. Mount, foreground and reconnect refetch them. Copy code and Copy link are separate actions. Copy and Share first refetch and refuse offline; Share includes the role, event name, `momentlens://invite/{token}` link and shortcode. A pending fetch cannot overwrite a newer mutation result. A missing role or extra current row is inconsistent data, reported as `internal_error`; a GET never repairs it by issuing a credential.
- The Photographer card explains that its holder can join as a Photographer, subject to Approval Mode, and then upload from any location without check-in. Sharing credentials does not change Approval Mode or approve anyone (spec §4.4).
- An archived event permits Admin reads and rotation, with an inactive label and Copy and Share disabled. Its invites still refuse resolution and joining. A deleted event refuses management, and sub-event timing never expires an invite (arch:invite, spec §5.1).
- S-05 has an explicit exception to hb §5 and `apps/api/AGENTS.md`'s OpenAPI-generation requirement. The current API has no generator dependency or artifact. S-05 ships shared zod contracts and their tests without adding that tooling or any dependency. OpenAPI generation remains separate project work.
- D-13 concerns the uploader's role, which does not decide who may see a photo. The viewer's role still restricts a Photographer to their own media, and the existing membership, publication and privacy checks still apply (D-08, spec §4.10, arch §1). A change to an uploader's role does not relabel or change access to their earlier photos.
**Why.** S-05 named no management endpoints, transaction, conflict behavior, offline policy or archived-event behavior. Revoke and insert in separate calls can leave a role with no invite. An unconditional retry can revoke the replacement another device is already sharing. Spec §2.5.7 mixed link management with S-16's Venue QR controls. D-13's blanket all-members wording contradicted the Photographer's viewer restriction. The API instructions required OpenAPI tooling that the current package does not contain.
**Rejected.** Separate revoke and issue calls, a revoke-only state, unconditional regeneration retries, disk persistence or offline sharing of managed credentials, Venue QR work in S-05, and adding the project-wide OpenAPI generator in this slice.
**Cost.** One migration for the management functions, a schema stage, two endpoints, one conflict code and an extra read before Copy or Share. Archived credentials cannot admit anyone until the event becomes joinable. Another device can rotate an invite after the fresh read or after it was shared, so the recipient may still get S-03's dead-invite screen. S-05 publishes no OpenAPI artifact under the recorded exception.
**Reopen if.** Admins need a role invite disabled without a replacement, offline sharing proves necessary, concurrent rotation makes shared codes unreliable, or an API consumer requires OpenAPI before the separate tooling ships.

### D-153: Viewfinder rulings from S-09's read-back
**Amended (see D-160).** S-30's moves to Local Only run the iOS backup-exclusion helper first, and a failure refuses the move.
**Decision.** Amends D-20, D-21, D-34, D-90, D-105 and D-145, spec §2.5.4, §4.7, §4.12 and §4.19, and the scopes of S-09 and S-30. Ukasha answered "approved" to all six recommendations on 2026-10-10, at S-09's read-back.
- S-09 persists Local Only captures directly into `queue_item` as `local_only`, with no temporary queued state, and shows the first-use notice. Originals and thumbnails belong to the account that captured them. Local Only calls no gallery save, upload, hash, deduplication or location-verification operation. S-30 adds the full viewer, local deletion and conversion of queued Public photos, reusing S-09's persistence. A Local Only capture still cannot become Public (spec §4.12).
- S-09 excludes local media files and their databases from cloud backup and device transfer on both platforms. A local iOS native helper applies and checks exclusion; an Android config plugin supplies the backup and transfer rules. A sandbox path alone does not meet the promise. No external dependency is added, but the team must rebuild the native apps. Physical iOS and Android checks must verify the exclusions.
- Each shutter press recomputes `currentSubEvent` from the cached schedule and freezes the account, event, sub-event, mode and capture time before starting the shot. The existing overlap tie-break applies (D-121). A later schedule update, time boundary or mode switch changes the next shot, never one already admitted, and an account change never transfers the shot. When no sub-event remains live, the Viewfinder returns to My Media. The person can still capture offline from the cached schedule (spec §4.14).
- Public capture requires gallery write access. Denied access blocks Public capture while Local Only remains available. S-09 writes a durable Public draft that retains the camera's original while its gallery save is pending or failed, and shows that draft in My Media. Upload waits for gallery success. A stable capture id and one SQLite transaction for the queue handoff prevent a restart from enqueueing that capture twice. No shared schema stage is needed; the local SQLite migration belongs to the mobile stage (arch §4.2).
- An interrupted gallery write whose result is unknown requires an explicit retry warning that another gallery copy may be created. The app never retries an uncertain gallery write automatically. Earlier committed captures survive later file or thumbnail failures; the app reports success only after durable persistence. A kill before durable persistence can lose that shot.
- A new camera session reads MMKV store `device-preferences`, key `cameraStartsIn`, values `public` and `local_only`, default Public. Switching the mode during a session does not rewrite that preference. S-29's Camera Starts In control writes it. The first-use Local Only notice is remembered per account on this phone and explains gallery absence, loss on uninstall and the lack of conversion to Public.
- The Viewfinder is full screen, with the preview fitted to the selected camera output's native bounds. It never crops to fill the screen, so controls or empty space may surround it. Physical front/back and orientation checks on iOS and Android must confirm that the framed bounds match the captured image. D-134's platform layouts and D-135's newest-three session stack remain in force; S-09's slice row says stack rather than strip.
**Why.** S-09 offered Local Only before S-30 supplied its storage. An enqueue followed by a state change could let S-11 upload it first. The open Viewfinder had no rule for a sub-event ending, gallery failure had no durable recovery path, and a queue completion could delete the original before its gallery copy existed. Android's generated manifest enabled backup, while the installed Expo file API exposed no backup-exclusion operation. Filling the preview to the screen could hide part of the uncropped capture. The device preference had no key or default.
**Rejected.** Deferring Local Only persistence until S-30, marking a photo local only after enqueue, treating a sandbox path as backup exclusion, cropping the preview to fill the screen, uploading before gallery success, and automatically replaying an uncertain gallery write.
**Cost.** One local SQLite migration and capture journal, recovery UI in My Media, a local iOS native helper, Android config-plugin rules and native rebuilds. No server migration, endpoint, job, R2 key or external dependency is added. An explicit retry after an interrupted gallery save can create another gallery copy. A camera session uses the phone's clock and cached schedule, so an offline phone can keep an older schedule until reconnect. The full Local Only viewer and deletion remain unavailable until S-30.
**Amended (see D-211).** Back and Close wait up to 3 seconds for a photo the shutter has accepted.
**Reopen if.** Gallery failures block Public capture during rehearsal, backup exclusion fails on a supported phone, testers object to possible extra gallery copies after an interrupted save, or native preview and capture bounds cannot be matched on a supported camera.
**Amended (see D-154).** On Android the selected camera output is the largest 4:3 size the camera lists, so the preview and the shutter check use the size CameraX binds.

### D-154: Android captures the largest 4:3 output
**Decision.** Amends D-21, D-153 and spec §4.7. On Android the Viewfinder requests the largest 4:3 photo size the camera lists, or the largest size of any shape when the camera lists no 4:3 size, and passes Expo Camera's `ratio` as 4:3. The preview fits that size, and the shutter check still refuses a photo whose shape differs from it. iOS keeps the camera's native still size. Ukasha chose this on 2026-10-10 after the S-09 device test.
**Why.** Expo Camera 57.0.5 binds its Android photo and preview streams through a CameraX selector that prefers 4:3 and treats `pictureSize` as an upper limit, although its prop documentation says `pictureSize` overrides `ratio`. A Pixel's front camera lists its full 3440x2448 sensor as a JPEG size, CameraX bound 3264x2448, and every selfie failed the shutter check. That camera's only preview stream with the 3440:2448 shape is 3440x2448 itself, which CameraX does not run beside the photo stream, so a full-sensor photo cannot have a preview that matches it. The back camera's 4080x3072 already counts as 4:3, so it is unchanged.
**Rejected.** A pnpm patch to Expo Camera that captures the full sensor: its preview would still be 4:3, so the photo would hold width the person never saw. A patch that reads the bound size back from CameraX: it produces the same 4:3 photo and adds a patch and a native rebuild on three machines.
**Cost.** A camera whose sensor is wider than 4:3 produces a narrower photo than its sensor allows. The Pixel front camera loses 176 of its 3440 columns, 5% of the width. A phone where CameraX binds a shape other than the requested one still fails the shutter check, and the error names both sizes.
**Reopen if.** A supported Android phone fails the shutter check, or a later Expo Camera version lets the app bind a non-4:3 shape together with a matching preview.

### D-155: Location verification rulings from S-15's read-back
**Amended (see D-156).** S-16 adds durable QR evidence, a mixed-request cap of 30, snapshot consumption and QR acceptance under the event lock. S-15's GPS check and role exemptions stand.
**Decision.** Amends D-15, D-18, D-111, D-122 and D-146, spec §2.3.3, §4.5, §4.8.2 and §4.18, hb §7, `docs/ARCHITECTURE.md` §4.1, §4.3 and `venue_verification`, and the scope of S-15. Ukasha answered "go with your recommendations on all five" on 2026-10-10, at S-15's read-back, and let the routine calls stand.
- The Admin is exempt from the gate, as a Photographer is. The pre-flight check passes for a `venue_verification` row for this user and sub-event, for `admin_verified_at IS NOT NULL`, or for `role IN ('admin', 'photographer')`. `start_upload` reads the role and `admin_verified_at` from the caller's membership row under the event lock, never from the API's argument.
- The phone compares each GPS reading against every sub-event In Progress at the reading's time, each with its own venue and radius. It keeps one reading for each sub-event it matches, and the reading names that sub-event. Two sub-events at two venues can overlap (spec §4.3), and `currentSubEvent` alone would leave a guest at the venue of the one that started first with no way to check in by GPS.
- A reading matches a sub-event when the sub-event is In Progress at the reading's time, the reading is within the sub-event's radius of its venue, and the reading's reported accuracy is no worse than that radius. `distanceM` and `readingMatches` in `packages/shared-types` decide it on the phone and on the server, so the two use one formula. The time is the location fix's own, and the server sets no bound against its own clock (D-85). The phone refuses a reading Android marks as mocked.
- The API judges the readings. When a pre-flight carries any, the API reads the event's schedule once, after the membership and album checks, keeps the readings that match, and passes their sub-events to `start_upload`. `start_upload` writes a `venue_verification` row for each that is still a sub-event of the event, right after it takes the event lock and before its checks, so a pre-flight that answers `duplicate` or `event_full` still records the check-in. A repeat writes nothing. That read is the one lookup the API makes beyond its membership check (D-122). S-16's Venue QR scans take the same path.
- `GET /events/{eventId}` carries `verification.everySubEvent`, true when `admin_verified_at` is set or the role is exempt, and `verification.subEventIds`, the sub-events the caller holds a row for. The server computes both, so the upload queue never branches on role (D-58).
- The phone holds a photo back before pre-flight when its cached event response says the person is not checked in for the photo's sub-event and the phone holds no reading for that sub-event. The photo moves to `waiting_verification` with no request. When the cache has no verification state, from the Events list's seed or a cache older than S-15, the pre-flight decides.
- A held reading travels with the next pre-flight in its event, under its own account only (spec §4.1). The phone deletes it after an answer that shows `start_upload` ran: 201, 200, 409 `unverified`, `duplicate` or `sub_event_missing`, or a 422. It keeps it after no answer, 401, 403, 404 and 409 `album_closed`. After a pre-flight that carried a reading, the event and the schedule refetch.
- S-15's release moves only the `waiting_verification` photos of the sub-events it names, and wakes the runner without clearing other photos' backoff. S-15 releases a sub-event when the phone stores a reading for it, when a fresh event response covers it, and at startup for every sub-event the phone already covers, which catches a kill between storing a reading and releasing. S-31's album release stays per event.
- The app asks for foreground location permission the first time the check needs to run: a member who is not exempt opens an event with an In Progress sub-event they are not checked in for. It shows the system prompt only, and S-15 never asks again. A phone whose event response says `everySubEvent` never asks and never reads GPS for that event.
- The phone reads GPS on foreground, when an event opens, and every 60 seconds while the app is open and an In Progress sub-event is still not checked in. It stops once each is checked in.
- `venue_verification.verified_at` is the time the server wrote the row. The server stores neither the reading's coordinates nor its time. `user_id` cascades on account deletion. A removal and a rejoin keep the person's rows; `join_event` clears only `admin_verified_at`.
- At one venue, GPS checks a person in to every overlapping sub-event the reading matches, while a Venue QR scan checks in only the one `currentSubEvent` picks (D-85).
- D-18's banner uses D-133's copy, "Ask the organizer to check you in."
**Why.** S-15's read-back found that an Admin who adds gallery photos after the event had no way through the gate, since the attendee functions refuse an Admin target (`docs/ARCHITECTURE.md` `membership`). Spec §4.5 compared a reading against one sub-event while spec §4.3 lets two overlap at two venues. D-122 and hb §7 said the API makes no lookup of its own, while the `sub_event` entry in `docs/ARCHITECTURE.md` has the API judge a QR scan with `currentSubEvent`. The event response left out the Photographer exemption, so a phone that holds photos back would have to branch on role. `docs/ARCHITECTURE.md` §4.3 had no row for a photo held back before pre-flight, the release moved every sub-event's photos at once, and no document said when the phone deletes a reading or what accuracy counts.
**Rejected.** Letting S-17 check the Admin in manually, which needs an Admin target the attendee functions refuse. The distance computed in SQL inside `start_upload`, which gives the phone and the server two formulas that can disagree at the edge of the radius. Ignoring a reading's accuracy, which lets a coarse reading pass or fail by chance. A screen of explanation before the system prompt. Reading GPS for as long as the app is open.
**Cost.** An Admin uploads from anywhere, as a Photographer does. A pre-flight that carries a reading costs one more read. A phone on approximate location, Android's approximate or iOS with Precise Location off, never checks in by GPS, and a 50 m radius indoors may fail; both need the Venue QR. A server that keeps refusing a reading the phone accepts costs one pre-flight a minute. A Force Verify reaches a phone that stays in the foreground only on its next event fetch.
**Reopen if.** Testers on approximate location cannot check in, or the rehearsal shows indoor accuracy worse than the demo event's radius.

### D-156: Venue QR rulings from S-16's read-back
**Decision.** Amends D-145 and D-155, spec §2.5.3, §2.5.7, §4.5, §4.8.2, §4.14 and §5.2, hb §5.3 and §7, and S-16's scope and dependencies. Ukasha answered "approved all six recommendations" on 2026-10-11. These are S-16's approved contracts; its schema, API and mobile stages implement them.
- S-16 depends on S-15 and S-05. It extends S-05's Invite screen and S-15's existing check-in notice, adds the full-screen Scan Venue QR route opened only from My Media, and enables D-127's Admin-only Sub-event Detail row. S-17 retains manual check-in, the attendee filter and queue counts. The ended-sub-event message already exists and keeps D-133's copy.
- The printed QR is JSON with `kind: "venue_check_in"`, `version: 1`, `venueId` and `secret`. The secret encodes the existing 32 bytes as exactly 64 lower-case hex characters. The payload has no sub-event, account or scan time. The device parses the versioned payload, checks the venue against the current event's cached schedule, and records its own scan time. It rejects malformed or unsupported payloads, another event's venue and a venue with no sub-event In Progress at that time, recording nothing. The submitted verification record uses `kind: "qr"` and carries `version`, `venueId`, `secret` and `recordedAt`; the server chooses its sub-event.
- `GET /events/{eventId}/venue-qrs` returns one item per venue under `venueQrs`, with `venueId`, `venueName` and the payload. `POST /events/{eventId}/venue-qrs/{venueId}/regenerate` takes `expectedSecret` and returns the replacement under `venueQr`. Both require the event's active Admin and refuse an unknown or deleted event. A venue outside that event answers 404 `not_found`. Archived events permit QR management and print export because they still accept uploads (arch §4.1).
- `list_venue_qrs` reads the event, actor and credentials in one snapshot. `regenerate_venue_qr` takes the event's `FOR NO KEY UPDATE` lock, rechecks the event, active Admin and venue, compares the current secret with `expectedSecret`, and replaces it with 32 random bytes in the same transaction. A stale secret answers 409 `venue_qr_changed` and writes nothing. Both functions execute only for `service_role` (D-73, D-95). A rotation affects no role invite, membership or recorded check-in.
- Managed QR credentials stay in account-scoped memory with query persistence disabled. Mount, foreground and reconnect refetch them; print export first obtains a fresh online read. An earlier fetch cannot overwrite a newer rotation. Regeneration confirms that old posters and unsubmitted scans stop working, while recorded check-ins remain. An uncertain result or a conflict requires a fresh read before another explicit action. The app never queues a rotation or retries an uncertain one; hb §5.3's single resend after a 401 and Auth refresh remains.
- A pre-flight reads the event's schedule once after access and album checks. `readingMatches` judges GPS; `currentSubEvent` selects one sub-event at the scanned venue and scan time for QR. `start_upload` rechecks the QR secret and the selected same-event venue/sub-event under the event lock, including whether that target still wins the scan-time selection, before inserting `method = 'qr'`. Regeneration and schedule writes use that lock too. Invalid QR evidence grants no row. An old secret submitted after rotation fails even if the scan preceded the rotation. The photo's ordinary pre-flight result still applies, so another valid proof or an existing check-in can permit it (D-85, D-155).
- The device stores a QR scan in the queue's existing SQLite database, scoped by account, event and locally selected sub-event, before releasing only that sub-event's waiting photos. It retains at most one scan per sub-event. Startup recovers a kill between storage and release. The scanner admits one operation at a time and reports success only after durable storage. Permission or storage failure records no success and leaves photos available. A result returns to My Media; direct scanner entry still checks role and event access.
- The device retains up to `MAX_SUB_EVENTS` GPS records and up to `MAX_SUB_EVENTS` QR records. A mixed pre-flight accepts at most twice that constant, 30. Each record keeps its own time. Consumption deletes only the exact sent snapshots after 201, 200, 409 `unverified`, `duplicate` or `sub_event_missing`, or 422. No answer, 401, 403, 404 and 409 `album_closed` retain them. Newer evidence stored while a request runs survives consumption. After a pre-flight carrying evidence, the event and schedule refetch. The gate, notice, GPS checker and startup release account for both methods, and no old account's result changes the current account (D-155, spec §4.1).
- A retry preserves the first stored method and server write time. If GPS and QR first cover the same sub-event in one transaction, GPS takes precedence. The server verification row stores neither the QR secret nor scan time, and neither evidence payload enters logs or Sentry. A scan made before any photo remains local until the next real media pre-flight. My Media distinguishes local recording from server confirmation; S-16 adds no standalone check-in endpoint (D-17).
- `react-native-qrcode-svg` is the approved direct dependency. It uses the installed `react-native-svg`; the app exports a high-contrast PNG with its quiet zone through installed file and sharing modules. Print colors use tokens and stay readable in both themes. Physical iOS and Android checks cover printed and displayed codes, permission refusal, offline restart/reconnect, account switching, rotation and export. The scan-time clock limitation in D-85 stands.
- S-16 has the same explicit OpenAPI-generation exception as S-05. It ships tested shared zod contracts without adding the absent generator dependency or artifact. Generator setup remains separate project work. S-16 also preserves current deleted-photo dedup; D-130 assigns the index, `start_upload` and `complete_upload` corrections to S-22.
**Why.** S-16 omitted its Invite-screen dependency and the Admin's Sub-event Detail entry. S-15 had already built the notice S-16 was assigned. The docs promised regeneration without a payload, management endpoints, conflict rule or effect on stored scans; a secret checked before the upload lock could rotate before acceptance. The GPS-only request cap and consumption path could not carry both methods. The print format and the OpenAPI requirement also needed a ruling.
**Rejected.** Pre-caching unscanned Guest secrets, unconditional regeneration retries, secret history that keeps old posters valid, a standalone check-in endpoint, QR image generation in Express, adding a native print package, project-wide OpenAPI setup and moving S-22's dedup migration into S-16.
**Cost.** A schema stage, two management endpoints, a new conflict code, a local SQLite upgrade, a mixed-request cap of 30 and one direct JavaScript dependency. Printing needs connectivity for a fresh credential. A Guest whose unsubmitted scan uses a rotated secret needs a new scan or manual check-in if the session has ended. A recorded scan with no photo has no server row yet. Native scan and export evidence remains required.
**Reopen if.** Print export fails on a supported phone, Guests cannot recover obsolete offline scans at rehearsal, or a consumer needs generated OpenAPI before the separate tooling ships.

### D-157: Manual check-in rulings from S-17's read-back
**Decision.** Amends D-143 and D-145, spec §2.5.3, §2.5.7, §4.4, §4.5 and §5.2, hb §5 and §5.3, arch:membership and arch §4.3, and S-17's scope. Ukasha answered "approved" to all four recommendations on 2026-10-12. S-17 has a shared-schema stage, then API and mobile builds, with no new dependency, table, worker job or R2 key.
- Attendees filters upload-gate coverage for one selected sub-event. On entry choose the session that shared `currentSubEvent` picks, otherwise the most recently completed session, otherwise the next upcoming one. Keep a valid selection until the Admin changes it. If the selected session disappears, fetch the schedule and choose again before another filtered read. The filter does not claim physical attendance.
- Checked In means a server `venue_verification` row for that sub-event, `admin_verified_at` on the membership, or an exempt Admin or Photographer role. Not Checked In is the inverse. Exempt roles read "Check-in not required". Unsubmitted GPS or QR evidence on another phone does not count; D-156's recorded-on-phone notice remains.
- `GET /events/{eventId}/attendees` adds optional `subEventId` and `checkIn` query fields, the latter `checked_in` or `not_checked_in`. A check-in filter without a sub-event id answers 400 `invalid_request`. An unknown, deleted or other-event sub-event answers 404 `not_found`. Search and role combine with the predicate. The opaque cursor binds event, search, role, sub-event and check-in filter; changing one refuses the old cursor with 400 `invalid_request`. Pages keep 50 active rows ordered by full name and user id, with a 51st-row probe.
- Extract `VerificationState` from the existing `GetEventResponse.verification` shape in `packages/shared-types/src/event.ts`, preserving that response's optional field. In `packages/shared-types/src/attendee.ts`, add `AttendeeWithVerification` extending the base `Attendee` with required server coverage for that listed user in this event. Pending Approvals keeps `PendingRequest` built from the base `Attendee`. Avatars remain null until S-29, with no avatar lookup, face identity, embedding, GPS reading or QR secret.
- `list_attendees` extends its active-Admin snapshot with the selected same-event sub-event check, coverage and filter. The API makes no separate per-person profile or verification calls. The function stays service-role-only; membership and verification gain no policy or Realtime subscription.
- `POST /events/{eventId}/attendees/{userId}/force-verify` takes exactly `{ expectedVersion }`, using `AccessVersion`. Its schemas are `ForceVerifyAttendeeRequest` and `ForceVerifyAttendeeResponse`. A 200 carries `membership`, reusing `AttendeeMembership` restricted to an active non-Admin target, and `adminVerifiedAt`, a server-written `Timestamp`. The path identifies event and target; authentication identifies the actor. The client sends no grant boolean, role or timestamp.
- `force_verify_attendee` runs in one service-role-only RPC. It takes the event's `FOR NO KEY UPDATE` lock, checks the event and active Admin, locks the target membership `FOR UPDATE`, and compares its identity and access counter before writing. An unknown or deleted event or absent target answers 404 `not_found`, an Admin target 400 `invalid_request`, and an inactive target or stale version 409 `membership_changed`. Actor refusals remain 403 `not_member` or `wrong_role`; missing authentication stops at 401 `no_session`. Every refusal writes nothing.
- A valid action sets `admin_verified_at` only if null and preserves its first server timestamp on a repeat. It leaves the access counter, role, status, join time, venue verification rows, uploads and privacy fields unchanged. Two matching requests from the Admin's phones return the same grant. A role change, removal, block or rejoin invalidates an older token through D-143's trigger. D-155's rejoin clears only manual coverage and keeps venue verification rows.
- The endpoint accepts an active Guest or Photographer target. The sheet shows Check In Manually only for a Guest without manual coverage, confirming that it permits uploads to every past and future sub-event. A manually covered Guest reads "Checked in manually"; exempt roles read "Check-in not required". No revocation or per-session manual grant is added. Archived events permit the action; album state and session timing do not gate it.
- Manual writes follow D-143's connectivity, uncertain-result and single-401-resend rules. After success or an uncertain result, cancel older attendee reads and invalidate loaded filter queries before another action. The Guest learns the grant through their own event fetch on foreground, reconnect or pull-to-refresh. Never copy the Admin's response into the Guest's cache. A Guest who stays in the foreground waits for their next event fetch, as D-155 already accepts.
- The queue banner projects the account/event's stored states into "queued", "waiting for album", "waiting to check in" and "uploading". Each photo counts once. Omit zero segments, hide when all four counts are zero, and exclude uploaded, published, stopped and Local Only rows. This projection changes no transition or release. S-15's coverage release still handles `waiting_verification`, preserving other accounts, events and backoff.
- The existing "Ask the organizer to check you in." message remains. S-15 supplied it and S-16 extended the notice. S-17 adds attendee management and queue counts without rebuilding the notice or scanner.
- S-17 has the same explicit OpenAPI-generation exception as S-05 and S-16. It ships tested shared zod contracts without adding the absent generator dependency or artifact. This covers hb §5 and `apps/api/AGENTS.md`; generator setup remains separate project work.
- Named negative coverage includes both endpoints' cross-user/event/role refusals, inactive and stale targets, service-role-only execution, cross-event sub-events and cursor/filter mismatches, repeat preservation, manual-versus-remove/rejoin/upload races, avatar and evidence omission, and account/event-scoped counts and release. Physical iOS and Android checks cover Admin/Guest flow, filters, confirmation, themes, offline refusal, event refresh and restart. API or CI results do not replace those reports.
**Why.** The filters had no sub-event context and S-17 claimed an existing ended-session notice. The queue's waiting count combines three states, so relabelling it would tell some checked-in people to check in again. The manual grant lacked an endpoint, repeat rule and conditional contract, while the OpenAPI exceptions covered only earlier slices.
**Rejected.** A filter based on any session in the event, another phone's unsent evidence, manual check-in for the Admin, N verification rows for an event-wide grant, unconditional or offline writes, changing the access-version trigger for a grant, treating every queued photo as waiting for check-in, and generator setup inside S-17.
**Cost.** One endpoint and RPC, an extended list snapshot and shared contracts, a sub-event selector, confirmation and count projection. The Admin needs connectivity and a fresh list after a stale or uncertain result. The Guest learns the grant on the next event fetch. Generated OpenAPI waits for separate tooling.
**Reopen if.** Testers interpret the filter as physical attendance, or the accepted next-fetch delay prevents Guests from recovering queued photos at rehearsal.

### D-158: Background upload rulings from S-14's read-back
**Decision.** Amends D-146, spec §4.8.3, hb §10 and §14.3, arch §4.3, the mobile native-module guidance and S-14's scope. Ukasha answered "approved" to all six recommendations on 2026-10-13. These are the approved contracts; S-14's mobile build implements them.
- Use one local Expo module at `apps/mobile/modules/background-upload/`, with the installed Expo and React Native runtimes. Add no external dependency. Its Swift/Kotlin and native declarations require both development builds. S-14 is mobile-only and has no schema stage because the existing upload and verification contracts cover it. It adds no server table, column, endpoint, worker job or R2 key.
- The native task belongs to the signed-in account and a task identifier. Its JavaScript callback calls the same runner as foreground work. Repeated native, foreground, reconnect and queue-change callbacks cannot create a second loop. An older task or account's callback cannot pause or release the current task. Account changes end the old task and cancel its attempts before the new account can run under its own execution eligibility.
- iOS requests finite execution time with `beginBackgroundTask`; the system decides how much and may refuse it. End each task when protection is no longer needed or when it expires. Expiry cleanup ends native protection without waiting for JavaScript cleanup, then requests suspension. Do not promise a fixed number of minutes or completion after a force-kill.
- Android starts a non-exported `dataSync` foreground service while the app is visible. It registers one Headless JS task against the existing runner, allowed to share foreground execution, so retry and PUT-stall timers remain active after backgrounding. Keep that task active across scheduled backoff while upload work remains eligible. Handle the system timeout by stopping the service and suspending background attempts; Android 15 and later apply a shared six-hour background budget to this service type. Use `START_NOT_STICKY`, stop with task removal and add no boot receiver or restart after a force-kill.
- End Android protection when the runner is empty, offline, waiting for Wi-Fi, blocked on the session or left only with waiting, stopped, finished or Local Only photos. A wake received after protection has ended cannot restart it in the background. Foreground resumes the existing queue. Native start refusal falls back to foreground uploads and My Media advises keeping MomentLens open, only for the current account/event's uploadable work.
- Add reversible suspension to the runner. Abort network attempts and cancel retry timers while suspended, retaining the stored step, prepared file, hash and retry counters. A stored prepared upload is never encoded again. After an interrupted pre-flight or PUT, the existing recovery returns through pre-flight; after both PUTs and the durable completion checkpoint, it retries completion only. The permanent `shutdown()` remains for teardown. Background entry preserves backoff; foreground and reconnect retry at once only while execution is eligible.
- Reject an already-aborted upload request before it sends, including an abort while token lookup or refresh was pending. Cancellation also prevents a later 401 resend. Reuse the existing owner-bound Auth path and ignore late answers. Background execution introduces no second session, persisted token or alternate upload endpoint.
- Request Android notification permission once on this device when Public upload work first starts in the foreground, using the installed notification module and device preferences. Never prompt from Headless JS or repeat after denial. Denial does not block uploads. Use an ongoing generic service notification with no photo, event name, file path, presigned URL, token, GPS or QR evidence. Android 13 may show only its Task Manager notice after denial; Android 14 permits dismissal of ongoing notifications. Permission, channel and dismissal controls decide visibility. Dismissing the notification alone does not delete or cancel queued photos.
- Preserve the installed GPS, QR and manual check-in behavior (D-155, D-156, D-157). The Phase 3 gate-disabled instruction applies to its initial release before S-15. A later Phase 3 slice neither removes the gate nor collects background GPS. Verification releases keep their sub-event scope and other photos' backoff; S-31's album release and S-29's Mobile Data preference keep their interfaces.
- Negative coverage includes no protection/session/wrong account, competing callbacks, stale task identifiers, background backoff, Headless JS retry lifetime, excluded queue states, native-start refusal, expiry at each checkpoint, completion-only recovery, cancellation during token lookup and refresh, notification denial and evidence omission, and account/event-scoped fallback advice. Physical iOS and Android reports cover Home, screen lock, expiry/system timeout, notification refusal and dismissal, offline/reconnect, account changes and kill/relaunch. Unit tests or CI cannot replace those reports. The upload queue state machine and account-bound request cancellation require a human read.
**Why.** The brief promised roughly three iOS minutes and an always-visible sticky Android notification, omitted Android's startup and JavaScript lifetime rules, and had no native-expiry contract. The runner only offered permanent teardown. The API helper forwarded future aborts but missed cancellation before token lookup returned. Phase 3 still instructed later work to disable an already-merged gate, and hb §10 omitted local native source from its rebuild list.
**Rejected.** A second upload loop, a new external background library, disabling verification, a periodic background scheduler, automatic cold-start uploads, waiting for JavaScript before ending native protection, clearing backoff on background entry, and blocking uploads after notification denial.
**Cost.** One local Swift/Kotlin module, a registered Android task, reversible runner suspension, a cancellation guard, foreground fallback advice and both native rebuilds. After protection ends offline or on another block, background reconnect waits for the app to return to foreground. iOS may grant little or no background time. Android notification visibility remains under the person's and system's controls. S-11's issue has no readiness record, so its readiness is unknown; this read-back verified its merged interfaces and grants no device exception.
**Platform basis.** Checked on 2026-10-13 against [Apple's background-task API](https://developer.apple.com/documentation/uikit/uiapplication/beginbackgroundtask%28expirationhandler%3A%29), [Android service-start restrictions](https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start), [service timeouts](https://developer.android.com/develop/background-work/services/fgs/timeout), [notification permission](https://developer.android.com/develop/ui/compose/notifications/notification-permission), [Android 14 dismissal behavior](https://developer.android.com/about/versions/14/behavior-changes-all), [RN 0.86 Headless JS](https://reactnative.dev/docs/0.86/headless-js-android), [Expo local modules](https://docs.expo.dev/modules/get-started/), [Expo Router custom entry](https://docs.expo.dev/router/installation/) and [Expo SDK 57 notifications](https://docs.expo.dev/versions/v57.0.0/sdk/notifications/).
**Amended (see D-211).** On Android, protection that is already running lasts 90 seconds after the phone goes offline.
**Reopen if.** Physical checks show that foreground fallback strands photos, the native module cannot retain the existing runner, or Android startup and notification controls prevent the rehearsal's upload flow.

### D-159: My Media shows one status banner
**Decision.** Amends spec §2.5.3, D-131 and D-145. Ukasha ruled on 2026-10-13, during S-14's mobile build, that My Media shows one banner instead of one banner per message.
- One collapsible banner at the top of My Media replaces the upload queue banner and the check-in banner. It holds the queue counts, the check-in rows and S-14's keep-open notice (D-158) as rows, each shown only while it applies. The banner hides when no row applies.
- Each row states what is true or what to do in a short phrase, without explaining the system. The counts keep D-157's four labels and rules. "Ask the organizer to check you in." keeps its wording (D-157). The Scan Venue QR and Turn On Location buttons keep their behavior, and the Scan Venue QR button stays the only way to the scanner (D-131).
- iOS draws the banner as an inset grouped card on the surface colour, and Android as a Material 3 filled card on `surfaceContainer` (D-112).
- No queue transition, release, count rule, check-in rule or verification behavior changes.
**Why.** Ukasha found each My Media message in a banner of its own, with full-sentence explanations, and asked for one banner with only the useful rows. S-14 adds a third message, the keep-open notice.
**Rejected.** A third banner for the keep-open notice. A separate slice for the merge, which would build the notice as a banner and then rebuild it.
**Cost.** S-14's mobile build also changes `queue-banner.tsx` and `check-in-banner.tsx`, which S-10, S-16 and S-17 built. Their device reports describe the old banners, so S-14's physical check covers the merged one.
**Reopen if.** Testers at the rehearsal miss the Scan Venue QR button inside the merged banner.

### D-160: My Media viewer, Delete and Local Only rulings from S-30's read-back
**Amended (see D-184).** A long-press on a tile in Home's grid starts a multi-select save for a Guest or the Admin. It opens no menu and offers no Delete.
**Amended (see D-179).** `DELETE /media/{mediaId}` answers 200 with `{ mediaId, deletedAt }` for either authorized deleter (the uploader or the Admin) when `deleted_at` is already set, without enqueueing a second `media_delete`.
**Decision.** Amends D-130, D-145 and D-153, spec §2.5.3 and §4.12, arch §4.2, and the scopes of S-22 and S-30. Ukasha ruled on each of these on 2026-10-13, at S-30's read-back.
- My Media offers Move to Local Only wherever it offers local Delete, outside "Removed sub-event": a queued photo, one waiting for the album or for check-in, a stopped one, and a Public draft whose gallery save is not running. The move is one guarded write on the queue's mutation chain, so the runner's next state write finds no match and the photo is never PUT. A draft moves in one SQLite transaction that inserts its `local_only` row and deletes its journal row.
- A photo moved after its pre-flight keeps its unfinished server row, D-122's accepted cost. The phone sends none of its bytes after the move. The move clears the row's media id, hash, retry count, backoff and stopped reason.
- A published photo of this account can move to Local Only too. The phone downloads the file the image-serving endpoint gives this account, stores it in the photo's queue folder, then calls `DELETE /media/{mediaId}`, which removes the photo from the album, the database and R2 (D-130). The row becomes `local_only` once the delete succeeds. A photo still processing cannot move.
- S-22's `DELETE /media/{mediaId}` answers a repeat by the same caller on a photo it already deleted as it answered the first call, so the phone can retry after a lost answer.
- A moved photo keeps any copy already in the gallery: a Public capture was saved there (D-90), and a "+ Add Media" photo came from there. The move's confirm says so. The copy taken from a published photo is the processed file, with its EXIF removed and other Do Not Publish subjects' faces blurred.
- On iOS a move runs S-09's backup-exclusion helper first, and a failure refuses the move. The helper otherwise runs only before a shot, so a phone that never took one has never marked the folders.
- Tapping any tile in My Media opens a full-screen viewer for that one photo, fitted to the screen, with no swipe and no pinch-zoom. A queued photo, a draft and a Local Only photo open from their file on the phone. A published photo opens through `POST /events/{eventId}/media/images`, cached under the key that endpoint returns (root invariants 2 and 3). A photo still processing shows its 300px thumbnail with "Processing" until it is published. A photo in "Removed sub-event" opens too.
- My Media offers Delete for every photo of the account: Local Only, queued, draft, processing and published. A Local Only, queued or draft photo is deleted on the phone, and a processing or published one through `DELETE /media/{mediaId}` with D-130's confirm. In Home the uploader's Delete stays in S-22's single photo view, and Home's grid gets no long press. A photo of the account means one this account uploaded, from the camera or "+ Add Media" (D-130).
- S-30 depends on S-22 and S-22a and calls S-22's endpoint. It adds no endpoint, migration or job, and stays a mobile-only slice.
- Local Only photos of an event the person can no longer open, after a removal, a block or the event's deletion, stay on the phone out of reach until the person is re-admitted or uninstalls the app.
- Routine calls:
  - The menu label is "Move to Local Only", beside Delete in the long-press menu. A move shows no first-use notice; its confirm states the tradeoff.
  - The Local Only delete warning reads "This removes it from MomentLens on this phone and cannot be undone. A photo taken in Local Only has no other copy."
  - A published row that holds a full file is a move in progress. A `deleted` answer from the status read or from Realtime completes the move to Local Only instead of removing the photo, and the next launch resumes the delete. A definite refusal of the delete deletes the downloaded file and leaves the photo published.
  - My Media deletes one photo at a time. D-130's multi-select delete is not built.
**Why.** S-30's read-back found three descriptions of which photos can move (spec §2.5.3, spec §4.12, arch §4.2), a rule that Local Only never touches the network which a photo moved after pre-flight breaks, a first-use notice that calls a moved photo absent from the gallery when it is there, a backup exclusion that only a shot sets, and D-145 leaving a tapped tile to "S-22 or S-30". Ukasha then asked for a viewer for every photo, Delete for every photo of one's own in My Media and Home, and a way to take an uploaded photo off the server into Local Only.
**Rejected.** Moving only queued and waiting photos, which leaves a draft whose gallery save failed with a retry or the deletion of its only copy. Refusing a move once a server row exists, which leaves stopped photos with Delete alone. Keeping every uploaded file on the phone so an uploaded photo moves with its original, which holds about 2 GB for a Photographer's 500 photos. S-30 building the delete endpoint, function, migration and job itself, which triples S-30 and splits S-22. A long press on Home's grid.
**Cost.** S-30 waits for S-22 and S-22a. A photo moved from the album is the processed copy, not the original. A move after pre-flight leaves an unfinished server row holding a cap slot (D-122). A processing photo shows a 300px preview. Local Only photos of an event the person can no longer open cannot be reached. Spec §4.12 was locked and gains a feature it did not have.
**Reopen if.** Testers want the original back after moving a published photo, or ask to see the Local Only photos of an event they left.

### D-161: Album toggle, consent and service rulings from S-31's read-back
**Decision.** Amends D-146, spec §2.5.2, §2.5.3, §2.5.7, §2.5.8, §4.9, §4.18, §5.4 and §5.6, hb §5.3, and arch §1, arch:event, arch:consent and arch §4.3. Ukasha answered "approved" to the five recommendations and the routine calls on 2026-10-13, at S-31's read-back.
- While the album is closed, "+ Add Media" adds nothing for any role. A Guest's and a Photographer's button is disabled, and the Admin's asks to open the album first. The camera still opens, and a Public photo taken then queues as `waiting_album`. My Media's status banner (D-159) gets an album-closed row for every role, because a Photographer never sees Home (D-118). On Home a Guest sees the banner only while the album is closed, and the Admin sees the state and the toggle in both states.
- The consent gate is the app's alone. `PRIVACY_POLICY_VERSION` in `packages/shared-types` is the current version, and one version covers the Terms and the Privacy Policy. `GET /profiles/me` carries `consentRequired`, and `POST /profiles/me/consent` records an acceptance of the current version and refuses any other with 400. The `consent` table's key is `(user_id, policy_version)`. S-31's mobile build drafts the screen's text from spec §4.18, and Ukasha reviews it on that PR. S-29's About & Legal shows the same text.
- The phone keeps each account's last consent answer, so an offline launch that accepted the current version opens (spec §4.14). With no answer kept, the consent screen shows and accepting needs a connection. On the invite path consent comes after registration and before Join Confirmation.
- Supabase Unavailable is a full-screen state over the signed-in app with Try Again. The app asks `GET /health` after an API 500 or a Supabase Auth 5xx, and a 503 with `database: error` shows it. The upload queue keeps its own backoff underneath.
- `event`'s `SELECT` policy is `active_event_role(id) is not null`, with no `deleted_at` clause, so a soft-deleted event still reaches its active members' open phones, which refetch into the 404 state. S-31's migration adds `event` to the `supabase_realtime` publication, and its RLS test subscribes through Realtime once besides reading per role.
- Routine calls:
  - `GET /events/{eventId}/album` serves the status card and the Close Album dialog, for the Admin only, from one SQL function, `album_status`. `PUT /events/{eventId}/album` with `{ open }` sets the state, for the Admin only. It is safe to repeat, needs a connection, is never queued, takes an archived event and answers a deleted one 404 (D-142). S-27 sends the Album Lifecycle push from it.
  - The status card's upload count is the event's media rows with `uploaded_at` set and no `deleted_at`. Between sub-events the card shows the next one as Upcoming, and after the last it says the event has ended.
  - The Close Album dialog names each `active` Photographer with no such row, every one of them, and fetches the list again when it opens.
  - `albumOpen` goes on `EventSummary`, so `GET /events` and `GET /events/{eventId}` both carry it, and S-31's migration replaces `list_my_events` and `get_my_event` to return it.
  - Only a fetched answer releases `waiting_album` photos. Realtime on `event` starts that fetch and never writes the cache itself. One Realtime channel per open event carries both the `media` and `event` listeners.
  - After a `waiting_album` write the runner releases the photo again when the cached event was fetched after that pre-flight was sent and shows the album open, as `recheckVerification` does for a check-in.
  - Access Removed is one screen for a removed and a blocked member, since both answer 403 `not_member`. It says the photos queued on this phone stay there and upload if the person is let back in. A pending caller still goes to Pending Approval (D-118).
**Why.** S-31's read-back found the closed-album state only on Home, where a Photographer never goes, and no signal that tells the app the Supabase project is down, since hb §5.3 makes a lost dependency a 500 like any bug. arch:consent held three columns and no key, endpoint or version, and the consent gate met the offline cold start and the invite path with no rule. The status card's count, the dialog's "uploaded nothing" and the endpoint serving them were undefined. The album release could run before the `waiting_album` write it had to cover, the race S-15 already closed for check-ins. arch §1 never said whether a soft-deleted event passes the policy, and S-13's test never showed that `media` is in the publication.
**Rejected.** Forcing the camera to Local Only while the album is closed, which changes S-09's viewfinder. Pre-flight refusing a caller with no consent row, which costs a lookup per call and a new queue state. Showing Supabase Unavailable only on screens that failed to load, which puts the check in every screen's error state. Hiding soft-deleted events from the policy, which leaves a deletion unseen until the next request. Patching the event cache from the Realtime row, which would release photos from data the API never sent.
**Cost.** A reopened album can release a burst of guest photos taken while it was closed. A modified app can use the API without consent. The camera cannot be reached while Supabase Unavailable shows. A member's Realtime connection receives a deleted event's row, which `get_my_event` withholds. A Realtime change costs each open phone one `GET /events/{eventId}`. No separate Terms document exists for the viva.
**Amended (see D-213).** The API enforces `profile.privacy_accepted_at IS NOT NULL` (403 `consent_required`) on join, reference upload, and Do Not Publish activation, keeping pre-flight exempt.
**Reopen if.** Testers lose photos they took while the album was closed, or the consent text needs a second version before the demo.
**Amended (see D-192).** If the API rewrite merges, the Realtime listener on `event` becomes a message on the event's WebSocket topic, and the RLS policy on `event` goes.

### D-162: Windows developers work natively, and WSL2 is optional
**Decision.** Amends hb §9. B and C may run the whole toolchain in native Windows, with PowerShell 7 and Git for Windows, instead of inside WSL2. Ukasha decided this on 2026-10-30.
- The worker reads the root `.env` as UTF-8 and accepts a byte-order mark.
- pnpm runs package scripts through its own shell (`shellEmulator: true` in `pnpm-workspace.yaml`), so a script written as `VAR=1 cmd`, such as the API's `test:rls`, runs on Windows.
- CI stays on Ubuntu. A PR that changes `worker/` is checked on B's or C's Windows machine with `node scripts/verify.mjs worker` before it merges, and its Tests section says who ran it and the result.
**Why.** B and C want to work on the AI pipeline and will not run Linux. hb §9 chose WSL2 to avoid path and native-build problems, but `scripts/doctor.mjs` and `scripts/verify.mjs` already handle Windows, the worker's current dependencies publish Windows wheels, and the worker builds R2 keys as strings. The gaps left were the `.env` encoding, one POSIX-only package script and the docs.
**Rejected.** Keeping WSL2 mandatory, which B and C would not use. A Windows job in CI, which spends runner minutes on every push when the same check can be run by hand on the PRs that touch the worker.
**Cost.** The Windows check is manual, so a worker PR merged without it can break B's and C's machines while CI is green. Windows and the server no longer share an operating system, so a pass on Windows says nothing about Linux. InsightFace is not in `requirements.txt` yet; the PR that adds it (P0-5) has to show it installs on Windows without a C compiler.
**Reopen if.** A Windows-only failure reaches `main` twice, or InsightFace needs a C compiler to install on Windows.

### D-163: Procedures for the self-hosted Supabase stack
**Decision.** Supersedes D-67 and amends D-33, D-79, D-109 and D-123. Ukasha decided this on 2026-11-03, after D-78 moved Supabase onto the server. In the docs, "the dev project" now means the dev database in that stack.
- The keep-alive is retired and `.github/workflows/keepalive.yml` is deleted. A self-hosted stack never pauses, and the server is deallocated about 22 hours a day, so a daily run would fail on most days. `pnpm --filter api test:rls` checks the same RLS rule on `health_check`.
- Migrations reach the dev database through an SSH tunnel to the server's loopback, where Postgres listens and nowhere else (`infra/supabase/docker-compose.override.yml`), and `supabase db push --db-url` sends them (hb §13.4). A checkout linked to a hosted project with `supabase link` would push there and miss the server with no error, so `pnpm check:machine` warns on any link.
- The worker's `DATABASE_URL` is Postgres on the server's loopback, which `infra/supabase/setup.sh` writes. A laptop's worker reaches it through the same tunnel.
- Auth's settings come from `infra/supabase/setup.sh`, not from a dashboard.
- Realtime runs with the pinned image's defaults: 200 concurrent connections and 100 messages a second, where every message delivered to a phone counts. One photo published to a full 150-Guest event is 150 messages. What Realtime does then is Open until a load test measures it, and no limit changes before that.
**Why.** D-78 moved Supabase onto the server and left the procedures written for hosted projects. A migration pushed with the old steps goes to the hosted project and never reaches the server, and nothing reports it.
**Rejected.** Keeping the keep-alive as a manual check, which repeats `test:rls` and runs only when someone remembers. Leaving the workflow as it was, failing on most days or keeping unused hosted projects awake. Rewriting the migration steps later, which leaves a teammate able to push to the wrong database until then. Raising Realtime's message limit now, with a number chosen before any measurement.
**Cost.** Everyone who pushes a migration holds the dev database's `postgres` password, and a push needs the server running. Nobody has run the tunnel commands against the server yet. Two things D-78 changed are still Open: how the standby carries the database, and where CI's RLS and worker SQL job runs, since GitHub's runners cannot reach Postgres on the server's loopback and reach the API only while the server runs.
**Reopen if.** A push through the tunnel fails on the server, or the tunnel will not stay open from a Windows machine.
**Amended (see D-164).** `setup.sh` runs Postgres, Auth and Realtime only, and nginx answers on `127.0.0.1:54321`, where Envoy did.
**Amended (see D-167).** Where CI's RLS and worker SQL job runs is settled: the job only names the tests a PR needs, and the developer runs them through the tunnel.
**Amended (see D-192).** If the API rewrite merges, the Realtime container goes. Postgres stays on the server's loopback: remote machines only compute (D-194).

### D-164: The API queries Postgres directly, and nginx replaces PostgREST and Envoy
**Decision.** Amends D-73, D-95, D-106 and D-163. Ukasha decided this on 2026-11-03. The self-hosted stack runs Postgres, Auth and Realtime, and nothing else of Supabase's.
- `infra/supabase/setup.sh` starts `db`, `auth` and `realtime` only, and stops and removes PostgREST (`rest`) and the Envoy gateway (`api-gw`) where an earlier run started them.
- The API reads and writes Postgres with postgres.js 3.4.9 (`apps/api/src/db/sql.ts`), logged in as `momentlens_api`. That login switches to `service_role` as it connects (`supabase/migrations/20261103140000_api_database_role.sql`), the role PostgREST gave the secret key, so the API's access is unchanged. `setup.sh` generates its password and writes `API_DATABASE_URL` into `/srv/momentlens/.env`. The API holds no Supabase secret key. A statement still running after 3 seconds is cancelled, the deadline supabase-js had.
- Where an entry says the API calls a SQL function with `rpc`, the API now runs one statement, `select public.fn(p_name => value, ...)`, on its own connection. Every function keeps its lock and its transaction.
- supabase-js stays in the API for `getClaims` only (D-109), which reads Auth's public keys through `SUPABASE_URL`.
- nginx takes Envoy's port, `127.0.0.1:54321`. It sends `/auth/v1/` to Auth on `127.0.0.1:9999` with the prefix removed, sends `/realtime/v1/websocket` to Realtime on `127.0.0.1:4000` with the tenant's name in `Host`, and answers 404 to anything else. No HTTP path reaches a table any more, and Realtime's tenant API stays closed. `scripts/provision.sh` writes this server on every run, and the public site forwards to it.
- The app and the API send the anon JWT, `ANON_KEY_ASYMMETRIC` in the stack's `.env`, as their Supabase key. Auth ignores the key and Realtime verifies it. The `sb_publishable_` and `sb_secret_` keys worked only through Envoy, which swapped them for JWTs. `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY` keeps its name and takes the anon JWT in every `apps/mobile/.env` and EAS environment, and so does the API's `SUPABASE_PUBLISHABLE_KEY`.
- `apps/api/tests/integration/rls.test.ts` keeps every test. The stores run on `API_DATABASE_URL`, as in the API. A client that skips the API runs on `DATABASE_URL` as `anon`, or as `authenticated` with the claims of a token Auth signed, which is how PostgREST ran it (`apps/api/tests/support/sql-client.ts`). Accounts come from Auth's admin API with the service-role JWT, `SUPABASE_SERVICE_ROLE_KEY`, which only the test reads. `apps/api/tests/integration/database.test.ts` runs the stores against any Postgres with Supabase's roles.
**Why.** Ukasha asked that each part of the stack be necessary. Auth holds the accounts, the passwords, recovery email and token signing, and Realtime carries the album's live status (S-31), so both stay. PostgREST had one client, the API, on the same machine as Postgres, and its public `/rest/v1/` left RLS as the only thing between the internet and every table. Envoy existed to check keys and swap them for JWTs, which nothing needs once the app sends the JWT itself. A store written in SQL can also hold a transaction, which supabase-js could not (D-95).
**Rejected.** Keeping PostgREST on loopback only: a container and a key whose one client could reach Postgres directly. Logging the API in as `postgres`, which can create roles and owns every table the migrations create, where the secret key could do neither. postgres.js 4.0.0, a new major version published on 2026-10-29, five days before this decision. Dropping Realtime as well, which leaves the album's live status with nothing to carry it.
**Cost.**
- `test:rls` now needs Postgres, which listens on the server's loopback only. Before this, GitHub's runners reached the dev project's PostgREST whenever the server ran. Now they cannot reach the test at all, so where CI runs it stays Open (D-163), and until then a developer runs it through the SSH tunnel in hb §13.4.
- The anon JWT expires 5 years after the stack's first run, as `utils/add-new-auth-keys.sh` signs it. New keys change it in every build of the app.
- The API's database password is one more secret, on the server and on any laptop that runs the API through the tunnel.
- The migration has to reach a database before an API with `API_DATABASE_URL` restarts against it. Until then `momentlens_api` logs in with no role to switch to, and every query is refused.
- A public nginx site written before this still has a `/rest/v1/` block, which now gets the loopback server's 404.
- B and C write a store as SQL with postgres.js from now on. A unit test fakes the SQL with `apps/api/tests/support/fake-sql.ts`.
**Amended (see D-219).** If the rewrite passes its parity gate, the API runs on the runtime, framework and Postgres client S-62 picks. Bun is not settled.
**Amended (see D-221).** Bun is settled: the API moves to Bun 1.5.0 in S-65 and keeps Express and postgres.js.
**Reopen if.** A Windows machine cannot hold the tunnel open, which leaves B and C no way to run the API or `test:rls` on their own machines.
**Amended (see D-167).** CI no longer runs `test:rls`. The developer runs it through the tunnel before a stack that touches `apps/api/` or `supabase/` merges, and the readiness record names the run.
**Amended (see D-192).** If the rewrite passes its parity gate, the API runs on Bun with the framework and drivers the A/B picks, and Bun's own Postgres client may replace postgres.js.

### D-165: The Dubai VM is a Standard_B4ls_v2, because UAE North gives D-78's sizes no quota
**Decision.** Amends D-78. Ukasha decided this on 2026-11-04. The server is a `Standard_B4ls_v2` in UAE North: 4 vCPUs, 8 GB RAM, x86-64 Intel, burstable, on a 32 GiB Standard SSD.
- On 2026-11-04 the Azure for Students subscription had a quota of 0 vCPUs in UAE North for the families of `Standard_D4als_v7` and `Standard_F4als_v7`, and Azure rejected the self-service increase for both. Only two families there had quota, 10 vCPUs each: Bsv2 (Intel) and Bpsv2 (ARM64, Ampere Altra).
- Bsv2 runs on Intel Xeon Platinum 8573C, 8473C or 8370C "in a hyper threaded configuration", Microsoft's Bsv2 page says, so the 4 vCPUs are 2 physical cores with 2 threads each. ONNX Runtime's default is one thread per physical core. The benchmark runs at 2 threads and at 4, and the worker sets the faster count when the face pipeline is built.
- The credit rules, from the same page: base CPU performance is 30% of the VM, which is 1.2 vCPUs. The VM gets 120 credits when deployed, banks 72 credits in an idle hour and holds at most 1,728. One credit is one vCPU at 100% for one minute. With no credits left, Azure throttles the VM to its base.
- Microsoft's pages do not say whether a stop (deallocate) keeps the banked credits or grants the 120 again. Check it once on the "CPU Credits Remaining" metric after a stop and a start.
- For the demo, the VM starts at least 24 hours early and stays running, so it holds all 1,728 credits, about 7 hours of all 4 vCPUs at 100%.
- The benchmark runs twice. With credits, against D-78's bar, because that is the speed the panel sees. With none, because that is the speed development gets after a long batch of uploads.
- The server moves to `Standard_D4als_v7` only if the benchmark with credits misses D-78's bar and a support ticket gets that family a quota.
**Why.** UAE North keeps the latency D-78 chose it for. Bsv2 is x86-64, as D-78 planned, and 8 GB is what D-78 sized. `Standard_B4s_v2` is in the same family, so a move to it is a stop, a resize and a start.
**Rejected.** `Standard_B4pls_v2`: Ampere Altra has the Neoverse-N1 core of the Oracle A1 instance D-78 measured, which took 3.5 times as long as the M1. `Standard_B4s_v2` (16 GB, 40% base) at a third more per hour, US$0.193 against US$0.145 on 2026-11-04, for memory D-78's sizing does not need. AWS in `me-central-1` now: its new-account credits expire 6 months after the account opens, before the June 2027 demo, so AWS stays with the standby (D-79). DigitalOcean, which left the GitHub Student Pack in August 2026 and charges while a droplet is off. Hetzner, which is paid only and has no region in the UAE or India. GCP, which rejects the team's cards. A 64 GiB disk: the server holds about 10 GB, because media lives in R2.
**Cost.** The worker's speed depends on credits, so a long batch of uploads slows it to 1.2 vCPUs until the VM idles again. Two physical cores do less than four. Nobody has measured InsightFace on these CPUs, and D-78's estimate for AMD v7 cores does not carry over.
**Amended (see D-213).** Full credit balance (1,728 credits at 2.8 vCPU over base) lasts about 10.3 hours rather than 7, and demo warmup starts 30 hours early (hb §13.3.2).
**Amended (see D-217).** The disk is a 64 GiB Premium SSD (P6) since 2026-12-30, on trial. The 64 GiB size this entry rejected is in use.
**Reopen if.** The benchmark with credits misses D-78's bar (a median photo over 0.86s or a 40-face photo over 4.0s), the credits run out during an ordinary development session, or 8 GB runs out.
**Amended (see D-166).** The run with credits is judged at the faster of two and four threads, and the run without starts once CPU Credits Remaining reads 0, reached with `stress-ng --cpu 4`.
**Measured, 2026-11-18.** Azure provisioned `Standard_B4als_v2` (AMD EPYC 7763, 2 physical cores with 2 threads each, 8 GB RAM) rather than Intel `Standard_B4ls_v2`. InsightFace `buffalo_l` detection and recognition on the 17 photos resized to at most 4096px (D-166):
- Deallocating and starting the VM reset `CPU Credits Remaining` to 120 rather than preserving banked credits (`171.89` before deallocate, `122.13` right after restart), answering the bullet above.
- Burst credits, 2 threads (`170.4` -> `171.43` credits): median `0.552s`, 40-face linear fit `3.213s` (`0.178s/photo + 75.9ms/face`), named 45-face photo (`38b72919ef56`) `3.613s`, total `27.83s`. Passes D-78's bar (`<= 0.86s` median, `<= 4.0s` 40-face).
- Burst credits, 4 threads (`171.43` -> `169.71` credits): median `0.577s`, 40-face linear fit `3.182s` (`0.202s/photo + 74.5ms/face`), named 45-face photo `3.485s`, total `27.79s`. Passes D-78's bar.
- Throttled at zero credits (`stress-ng --cpu 4` to spend credits; ~16-30% CPU, 1.2 vCPUs base): 2 threads took `124.08s` total, median `2.009s`, 40-face linear fit `13.884s`; 4 threads took `141.21s` total, median `2.470s`, 40-face linear fit `15.615s`.
- 2 threads beat 4 threads on burst-credit median latency and across every throttled metric while leaving 2 vCPUs for Express, Postgres and nginx. The worker runs on 2 threads (`docs/ARCHITECTURE.md` §5).

### D-166: D-78's bar is measured at the faster thread count, with burst credits
**Decision.** Amends D-78 and D-165. Ukasha decided this on 2026-11-18, at P0-5's read-back. D-78's reopen bar (a median photo over 0.86s or a 40-face photo over 4.0s) is checked on the run with burst credits, at whichever of two and four ONNX Runtime threads is faster. That count is the one the worker uses (D-165), and `docs/ARCHITECTURE.md` §5 records it.
- The run without credits starts once the VM's "CPU Credits Remaining" metric reads 0, reached by holding all four vCPUs busy (`stress-ng --cpu 4`). Credits are read before and after every run, and a run that crosses zero is discarded.
- The benchmark runs in a throwaway venv on the server with the pins from `worker/requirements.txt`, with the API and Postgres up, nothing uploading, and `momentlens-worker` stopped so it does not hold a second copy of the model.
- The scripts live in `worker/bench/`. The 17 photos stay off the repo, which is public, and `worker/bench/photos.sha256` holds their hashes, checked before any run is timed.
**Why.** D-78 said four threads and D-165 said run both and use the faster, so the two entries named different bars. Measuring the count the worker will run is the measurement the panel sees.
**Rejected.** Four threads only, which can judge the server on a count the worker will not use, because the four vCPUs are two hyperthreaded cores.
**Cost.** Four runs instead of one, and about 45 minutes of `stress-ng` to spend the credits.
**Reopen if.** The worker's thread count is ever set by something other than this benchmark.

### D-167: CI names the RLS and worker SQL tests, and the developer runs them through the tunnel
**Decision.** Amends D-163 and D-164. Ukasha decided this on 2026-11-18, at P0-5's cleanup. The CI job `RLS and worker SQL, dev project` keeps its name, because the "main: CI" ruleset requires it (D-149), and stops running the tests.
- It runs `scripts/verify.mjs --plan` against the PR's base and posts a notice naming the tests the PR needs: `pnpm --filter api test:rls` when `supabase/` or `apps/api/` changed, the worker SQL test when `worker/` or `supabase/` changed. It passes either way.
- The developer runs those tests through the SSH tunnel to the server (hb §13.4), with the server running, before the stack merges. The readiness record's Verification row names the run and its result.
- CI holds no secret for the dev database. The job's old secrets reached the hosted project, which the app stopped using on 2026-11-03 (D-163).
**Why.** Postgres listens on the server's loopback only (D-163), and since D-164 the RLS test needs Postgres itself, so GitHub's runners cannot run either test. A required job that cannot pass blocks every PR that touches `apps/api/` or `supabase/`, and `--admin` cannot bypass the CI ruleset. The P0-5 stack hit this on 2026-11-18: run by hand through the tunnel that day, `test:rls` passed 169 of 169 and the worker SQL test passed.
**Rejected.** A self-hosted GitHub runner on the VM, which runs only while the VM is up, about 2 hours a day, spends its burst credits on CI, and needs its own hardening. Adding the secrets and opening Postgres to GitHub's address ranges, which puts the database on the internet. Dropping the job, which needs the ruleset changed and leaves no reminder on the PR.
**Cost.** CI no longer catches an RLS regression by itself. A PR whose developer skips the tunnel run merges untested, and only the readiness record shows it. A PR outside a slice has no readiness record, so its description carries the run.
**Reopen if.** The server runs all day, which makes a self-hosted runner cheap, or an RLS regression reaches `main` because a run was skipped.
**Amended (see D-195).** The job runs both suites again, against a throwaway Postgres on the runner, and still holds no secret for the dev database.

### D-168: The launch plays the Iris, and the app loads under it
**Decision.** Amends D-124's splash. Ukasha chose this on 2026-11-17, from thirty directions in `designs/splash` (direction 21).
- The native splash shows the aperture mark 128 points across (`imageWidth` 147 in `app.json`). On the first frame JavaScript draws, `features/launch/launch-iris.tsx` puts up the same picture and the native splash goes, with no fade.
- The shutter closes and opens fully into the ring while the lens turns, and the lens zooms until its opening clears the screen, showing the first screen underneath. It takes about 1.0 s and blocks touches while it plays.
- The fonts load while it plays, and the app renders under it once they settle. The shutter waits shut if the app has not drawn by then. The root layout no longer holds the native splash for the fonts.
- It is plain views moved by transforms on the UI thread with Reanimated: no new package, nothing on the JavaScript thread per frame. Colours come from the `accent` and `background` tokens, so dark mode matches the dark native splash.
- With reduce motion on, the mark fades out over 250 ms instead.
**Why.** The native splash already shows the still mark while JavaScript starts, so an animation that begins on that exact frame hides the handover, and the time it plays is time the app spends loading anyway.
**Rejected.** Rive's runtime, which needs a native package, a Rive account to export the file and a paid plan to export without Rive's own splash. react-native-svg, which Android draws into a bitmap, so a 15 times zoom blurs and a full-screen redraw every frame allocates a new bitmap each time.
**Cost.** One native rebuild on all three machines for the larger splash image. The overlay's first frame depends on `splash-icon.png` and `imageWidth`, so a change to either changes `SPLASH_IMAGE_WIDTH` in `features/launch/iris-timeline.ts`.
**Reopen if.** The animation drops frames on the judges' Android phones (D-61), or testers find the extra second at launch slow.
**Amended (see D-191).** The launch ends in a shutter flash drawn in Skia, and the live app no longer shows through the lens opening.

### D-169: S-18 loads a model that deploy fetched, and OpenCV stays on 4.x
**Decision.** Amends D-123. Ukasha ruled on these on 2026-11-18, at S-18's read-back.
- `scripts/provision.sh` and `scripts/deploy.sh` fetch `buffalo_l.zip` from InsightFace's GitHub release (`deepinsight/insightface`, tag `model-zoo`), check it against the SHA-256 committed in `worker/`, and unpack it into `.insightface/models/buffalo_l` under the home of the user that runs the worker. A file already there with the right hash is not fetched again. A developer runs the same fetch once on their own machine.
- The worker loads `det_10g.onnx` and `w600k_r50.onnx` from that folder and never downloads. If either file is missing, it logs which and exits before the loop starts, and `/health` never answers 200.
- The worker loads the model and runs one inference on a blank image before `/health` answers 200, so the first real job pays no warm-up.
- S-18 registers no job. S-18a built dispatch, and a job with no handler is archived on its first try (D-123), which is correct until S-20, S-21 and S-25 add theirs.
- OpenCV stays on `opencv-python-headless` 4.14. On the M1, on the 17 photos in `worker/bench/photos.sha256`, 4.14.0.94 and 5.0.0.93 were run twice each with InsightFace on 2 threads. OpenCV's own work (decode, blur, JPEG and WebP encode) took 2.4 s on both versions, about 6% of the total. Detection and recognition took 32.7 to 38.6 s, and the two runs of one version differed more than the two versions did. Both found the same 327 faces with identical boxes, and the lowest cosine similarity between one face's two embeddings was 0.99938.
**Why.** InsightFace downloads a missing model at startup on its own, about 280 MB from GitHub. On the server that download would race the 60 s that `deploy.sh` waits for `/health`, and after a failure systemd would restart the worker and download again every 10 s. OpenCV 5 gives the worker no speed it can measure, and a version three machines share is a change with a cost.
**Rejected.** InsightFace's own download at first start. OpenCV 5.1.0.95, released on 2026-11-17 and too new to pin.
**Cost.** A Python module of about 130 lines, `python -m app.ai.fetch_model`, so the fetch runs on Windows too, a few lines in each script and a hash file. A developer whose machine has no model gets a clear error on starting the worker, until they run the fetch. Embeddings from 5.0 differ from 4.14's in the fourth decimal place, so a move to 5 after S-26 calibrates the thresholds needs a recheck of them.
**Reopen if.** InsightFace moves `buffalo_l` off that release, or a profile on the server shows OpenCV taking more than 10% of a job.

### D-170: A blur region applies when its job finishes, and its drawer lists their own
**Decision.** Amends D-83. Ukasha ruled on these on 2026-11-20, at S-19's read-back.
- A region applies when the worker's `blur_region` job finishes, usually seconds after it is drawn. Until then every viewer sees the previous file. The drawing screen draws the new rectangle solid at once, so the person who drew it sees it covered.
- A Guest lists only their own regions on a photo, so they can remove one from the photo (spec §4.11.4.4). The Admin lists every region, with who drew each.
- No cap per photo and no minimum size on the server. The drawing screen ignores a drag shorter than about 24 points, so a tap does not save a region.
- Drawing and removing are allowed while the album is closed. Closing the album blocks uploads only (spec §4.9).
- A drawer's regions stay after they leave the event. `drawn_by_user_id` references `auth.users` with no cascade, as `media.uploader_user_id` does, and only the Admin can then remove them.
- S-19's stack merges on the same day as S-19a's, after S-19a's PR is ready. A worker without `blur_region` archives the message on its first try and clears the photo's `processed_at` (arch §5, D-108), so every region drawn before S-19a lands takes its photo out of the album.
**Why.** The `blur_region` message waits behind every earlier message on `jobs` (D-103), so "at once" was never true. The spec let the drawer remove a region from the photo while arch §1 let only the Admin list regions.
**Rejected.** Clearing `processed_at` on every draw until the job finishes, which takes the photo out of every viewer's album and shows it as processing in its uploader's My Media for each region. A feature flag around the enqueue, so S-19 could merge first, which is more code for a gap of about half a day.
**Cost.** A missed face stays visible for the seconds the job takes, longer when the queue is busy. It was already visible until someone noticed it. S-19's merge waits for S-19a.
**Amended (see D-213).** `AddBlurRegionRequest` and `manual_blur_region` enforce a minimum blur region size of 0.01 per edge instead of allowing arbitrarily small rectangles.

### D-171: A blur's strength is set by the area's shorter side, and a re-sent `blur_region` republishes its photo
**Decision.** Amends D-65 and D-108. Ukasha ruled on these on 2026-11-20, at S-19a's read-back.
- Every blurred area, a face box or a blur region, is shrunk until its shorter side is 8 pixels, scaled back up, then box-blurred with a kernel one cell wide, where a cell is the area's shorter side divided by 8. A blur region covers exactly the rectangle drawn, rounded outward to whole pixels.
- `blur_region` sets `processed_at` in its row update when it is null and `variant_version` is above 0. Every file it writes applies every stored region, so the photo is safe to publish once the update commits.
- With no region left and no Do Not Publish file, `blur_region` points the public keys back at the upload keys, bumps `variant_version` and writes no object (`docs/ARCHITECTURE.md` §3, root invariant 13).
**Why.** D-65 named the method and no number, so two developers would write two strengths and a viva question would have no answer. A `blur_region` that fails three times clears `processed_at` (D-108), and `add_blur_region` and `remove_blur_region` then refuse the photo as unprocessed, so re-sending the archived message is the only way back. Without this rule the re-sent job would rebuild the files and leave the photo out of the album.
**Rejected.** A fixed downsample factor for the whole image, which blurs a small face less than a large one. Republishing through `thumbnail_dims`, which acts only at version 0 and ignores regions.
**Cost.** A large region turns into 8 soft cells across its shorter side, so the area becomes a smear rather than recognisable shapes. A re-sent message republishes a photo whose earlier failure nobody investigated; the archive and Sentry still record it.
**Amended (see D-212).** Blur shrinks the shorter side of every face box or blur region to 4 pixels instead of 8, with a box blur one cell wide (shorter side divided by 4).

### D-172: S-20 ships references and face detection without the jobs that come after it
**Decision.** Amends D-91 and D-104. Ukasha ruled on these on 2026-11-20, at S-20's read-back.
- S-20 writes the `face` table and the worker's detect, embed, match and cluster functions. S-21 registers `face_process` and removes the `thumbnail_dims` enqueue in one PR (D-72).
- S-20's `reference_process` and reference delete enqueue no `reprocess`. S-25 adds both enqueues.
- The last-reference guard (root invariant 8) lands in S-29, which adds the membership column it reads.
- `face_reference.reject_reason` gains `failed`. When `reference_process` fails three times, the worker sets the row `rejected` with `failed` in the archive's transaction, and the app says the photo could not be checked.
- A reference photo and a profile photo go through `docs/ARCHITECTURE.md` §4.1's Stage 1 before their PUT: orientation applied, every EXIF field stripped, JPEG at quality 0.9, resize only past 4096px.
- `reference_process` counts faces at SCRFD's default detection score, 0.5, with no minimum face size. `docs/ARCHITECTURE.md` §6 records it and S-26 checks it.
- `cluster_id` stays null until `docs/ARCHITECTURE.md` §6 records a clustering threshold.
- A `reference_process` message whose `face_reference` row is gone is deleted as done, as for a media row (D-122).
**Why.** S-20 comes before the jobs it would hand work to. The worker archives a message naming a job it does not have and reports it to Sentry, and without S-21's blur pipeline `face_process` could not publish a photo. Until S-26 nothing matches, so `reprocess` would change nothing, and nobody can turn Do Not Publish on before S-29. A reference left `pending` after a final failure keeps the app polling forever. The worker reads pixels as stored (D-99), so a reference with an orientation tag would be detected sideways.
**Rejected.** Registering a `reprocess` that does nothing, which hides a missing job behind a passing one. A minimum face size, which is a number nobody has measured. Leaving a failed reference `pending` with a client-side timeout.
**Cost.** S-20 can test detection only through `reference_process` and unit tests. A selfie with a stranger in the background is rejected as `multiple_faces`. The Unknown strip is empty until S-26.
**Amended (see D-174).** S-21's migration adds the membership column the guard reads. The guard itself still lands in S-29.

### D-173: One match threshold, measured by S-26's rules
**Decision.** Amends D-104. Ukasha ruled on these on 2026-11-23, at S-26's read-back.
- One match threshold serves Do Not Publish blurring, Find My Photos, and the Recognized Faces strip.
- Both the match threshold and the Unknown clustering threshold are constants in `worker/app/ai/matching.py`, never environment variables, and a test in `worker/tests/test_matching.py` parses `docs/ARCHITECTURE.md` §6 to keep the constants equal to the table.
- The match threshold is the highest two-decimal value at which every team face in the event-style photos still matches its own person with only 1 reference. `worker/bench/calibrate.py` reports the false-match rate against the bench faces and team cross pairs at that value, and Ukasha picks if that rate looks too high.
- S-26 measures the Unknown clustering threshold now, as the lowest two-decimal value above every different-person face-to-face pair.
- The 17 wedding photos in `worker/bench/photos.sha256` serve as impostors, and any two faces in the same photo always count as different people.
- `worker/bench/calibrate.py` and `worker/bench/calibration.sha256` are committed to the repo. The team calibration photos stay out of git, on Ukasha's machine, with B and C's OK.
- Keep `reference_process`'s detection score at 0.5 unless a team face scores under 0.5 or a non-face scores at or over 0.5; any change amends D-172.
- `docs/ARCHITECTURE.md` §6 records the OpenCV, onnxruntime, and model versions alongside `worker/bench/calibration.sha256` so D-169's upgrade recheck can run against the same baseline.
**Why.** A `face` row holds one `matched_subject_id`, and D-74 keeps every comparison in the worker, so a second threshold has nowhere to store its result. A missed match is the costly failure (spec §5.5). Three team members give only 3 different-person identity pairs, which cannot test stranger separation. Production compares each face against a subject's closest reference, not all pairs.
**Rejected.** A lower match threshold solely for Do Not Publish, which would need a second column on `face` and rework in S-21, S-23, and S-25. Leaving Unknown clustering unmeasured for the demo. Using a one-off script that cannot be rerun for D-169's OpenCV recheck.
**Cost.** A relative above the low threshold is named as the subject in the Recognized Faces strip and appears in their Find My Photos. One unregistered person may split into several Unknown clusters. The calibration photos of B and C live on Ukasha's machine.
**Reopen if.** The measurements show genuine and impostor scores overlapping at 1 reference, so that no value meets the zero-miss rule.
**Amended (see D-182).** Until these rules run on the team's photos, arch §6 holds provisional values and this slice's issue stays open.

### D-174: S-21 adds the Do Not Publish column on `membership`
**Decision.** Amends D-172, and changes the slice plan for S-21 and S-29. Ukasha ruled on it on 2026-11-25, at S-21's read-back. S-21's migration creates `dnp_subject` and adds `membership.dnp_activated_at`, the column only. S-29 keeps the activation function that sets it and enqueues `reprocess`, the drop of `subject.dnp_activated_at`, the Cancel Request change and the last-reference guard. Until S-29, S-21's tests set the column directly and nothing in the app sets it.
**Why.** `face_process` writes a subject's file only when that subject's membership in the event has Do Not Publish on (D-129). S-29 depended on S-25, which depends on S-21, so the worker had no column to read, and no slice created `dnp_subject`.
**Rejected.** Reading `subject.dnp_activated_at`, the account-wide flag D-129 replaced. Building the N+1 path with an empty subject set and letting S-29 wire it, which leaves the most sensitive path untested until a later slice by another developer.
**Cost.** S-21's schema stage grows by one column. The column exists for some weeks with nothing in the app able to set it.

### D-175: A Do Not Publish subject stays blurred after leaving the event
**Decision.** Amends D-141 and spec §4.11.4.5. Ukasha ruled on it on 2026-11-25, at S-21's read-back. For blurring, the worker matches the accepted references of every member whose Do Not Publish is on in the photo's event, whatever their membership's `status`. Recognition, Find My Photos and Unknown clusters still match only active members' references (D-141). One worker function decides which faces each file blurs, and `face_process`, `blur_region` and `reprocess` all call it (`docs/ARCHITECTURE.md` §5).
**Why.** D-129 makes Do Not Publish permanent within its event. Matching only active members kept a removed or blocked subject blurred in the photos taken before they left and showed their face in every photo after.
**Rejected.** Matching only active members for both, which is what D-141 said and costs nothing to build, and accepts that leaving an event turns the protection off for new photos.
**Cost.** One more clause in the query that picks the event's references, which S-25's `reprocess` must use too.

### D-176: S-23 reads S-21's Do Not Publish flag and mounts its strip on S-22's photo view
**Decision.** Specifies spec §4.11.3, spec §2.5.2 and spec §2.5.6 for S-23. Ukasha ruled on these on 2026-11-25, at S-23's read-back.
- S-23 depends on S-21. S-21's migration adds `membership.dnp_activated_at`, which `face_process` reads, so S-23's viewer-scoped rule reads the same column from its first build. Nothing in the app sets it before S-29, so S-23's tests set it directly.
- One SQL function decides whether a `face` row is hidden from a viewer: it is hidden when the matched subject's membership in the photo's event has Do Not Publish on and the subject's `user_id` is not the viewer's. The album's person filter, the People list and the Recognized Faces strip all call it (root invariant 4, D-46).
- The viewer comes from the session, never from the request. A person filter naming a hidden subject, or anyone with no match in the event, returns the same empty page, so the answer never tells a viewer who turned Do Not Publish on.
- A removed or blocked member is left off the People list and the strip, as the Uploader list leaves them off (D-148).
- The strip lists each identity in the photo once, as a name or "Unknown", with no face crop and no face box. A face with neither a match nor an Unknown cluster is left off, so the strip is empty until `docs/ARCHITECTURE.md` §6 records thresholds (D-172).
- Find My Photos with no accepted reference in the event says "still checking" while one is `pending` and otherwise opens S-20's reference photos screen. S-29 keeps that screen reachable from Event Preferences.
- S-23 builds the strip and its endpoint, mounts the strip on S-22's single photo view, and deletes the development-only route it used before S-22 landed. Ukasha first gave the mounting to S-22. S-22 reached `main` on 2026-11-27 without the strip, so Ukasha moved it to S-23 on 2026-11-28.
- S-23's integration tests write `face` rows as fixtures. Its device check waits until S-21 and S-26 are on `main`, because only `face_process` writes `face` rows for album photos and nothing matches before S-26 (D-104).
**Why.** The read-back found S-23 reading three things no slice it depended on built: `face` rows for album photos, the event's Do Not Publish flag, and the screen the strip sits on. One predicate keeps the three reads from disagreeing about who is hidden.
**Rejected.** Hiding every matched face from everyone but its subject until S-29, which S-21's column makes unnecessary. Treating nobody as a Do Not Publish subject until S-29, which shows a subject's name to every viewer if the upgrade is forgotten. Seeding fake `face` rows into the shared dev project for the device check. Making S-23 wait for S-22.
**Cost.** S-23's stack cannot merge before S-21's, and its device check waits for S-26 as well. A match that changes without a `variant_version` bump reaches the app only when the sheet or the photo is opened again. S-23 edits S-22's photo viewer to mount the strip, so S-23 depends on S-22.
**Amended (see D-212).** `list_album` (person filter), `list_people` and `list_photo_faces` leave out faces with `dnp_shared` true while keeping `matched_subject_id` set so they never enter Unknown clusters.

### D-177: `media_delete` on a gone row, a live row, a late upload and flags
**Decision.** Amends D-123 and D-130. Ukasha ruled on each of these on 2026-11-26, at S-22a's read-back.
- A `media_delete` message whose `media` row is gone deletes every object under `{media_id}/`, then is deleted as done, with no archive and no Sentry report. The other jobs keep D-123's rule for a gone row.
- A `media_delete` message whose row has no `deleted_at` deletes nothing. The worker archives it on its first try and reports it to Sentry.
- A message for a deleted photo that reaches its third read, for any job but `media_delete`, is deleted as done, with no archive and no Sentry report, as `docs/ARCHITECTURE.md` §5 already says for its first read.
- An upload whose presigned PUT lands after `media_delete` has run leaves up to two objects under the prefix. Nothing serves them and nothing deletes them in demo scope.
- `media_delete` leaves a deleted photo's `photo_flag` rows. The Review Queue leaves out a flag whose photo is deleted (S-24).
**Why.** An event's hard delete removes the `media` rows before any job reads their messages, and the files under the prefix belong to nobody else, so a gone row is no reason to keep them. Only a bug or a hand-sent message names a live photo, and deleting its files breaks it in the album for every viewer. A flag holds no image and no face.
**Rejected.** Deleting a gone row's message with nothing else, which leaves the files in R2 forever. Deleting a live photo's files as told, or deleting the message as done, which hides the bug. A cleanup job for late uploads, which no demo beat needs.
**Cost.** One more archive kind in the worker. A late upload costs at most two objects of storage. S-24 filters flags on `deleted_at`.
**Reopen if.** Retention deletion (spec §4.21) gets built, which can sweep orphaned prefixes too.

### D-178: How `reprocess` finds a changed photo, commits, and fails
**Decision.** Amends D-108, D-123 and spec §4.11.4.5. Ukasha ruled on these on 2026-11-27, at S-25's read-back.
- A photo changes when the faces any of its files blur change, which the spec's "set of Do Not Publish subjects changed" missed. A new column, `face.dnp_subject_id`, records the subject each face is blurred for. `face_process`, `blur_region` and `reprocess` write it from `variants.plan`, and `reprocess` rebuilds only the photos where its new plan differs.
- `reprocess` rewrites each face's `matched_subject_id`, `similarity` and `cluster_id` in the event against the active members' references, so Find My Photos finds the photos taken before a reference was added or a member rejoined.
- `reprocess` commits each photo on its own and deletes the message with the last one. A rerun skips the photos already rebuilt.
- When `reprocess` fails for good, its archive clears `processed_at` on every photo it found to change and has not rebuilt.
- A photo whose upload object is missing is unpublished and reported to Sentry, and `reprocess` carries on with the event's other photos.
- Deleting a reference that is not the last can unblur a face only that reference matched.
**Why.** A subject already in a photo through a wrong match keeps their real face clear in the public file when a new reference matches it, because the subject set stays the same. Without a stored plan, the job could tell nothing apart and would rebuild every one of the subject's photos on each rejoin or extra reference. One message covers a whole event, so a single transaction loses every finished photo on a crash, and D-108's unpublish knew only a message naming one photo. Archiving on a missing object, as for the other jobs, would leave every other photo in the event unblurred. `blur_region` already plans from the current references, so a deleted reference would unblur on the next region drawn anyway.
**Rejected.** Rebuilding every photo with a face of the subject on each run, which needs no column. One transaction for the whole event. Archiving the message when one upload object is missing. Keeping a face blurred after the reference that matched it is gone.
**Cost.** One nullable column on `face` and a write of it in `face_process` and `blur_region`. A failed `reprocess` takes some of the subject's photos out of the album until it runs again. A wrong match that only a deleted reference caused goes away with that reference.
**Amended (see D-180).** Photos written before arch §6 has a match threshold are not rebuilt; the dev project's photos are wiped when S-26 records it.
**Amended (see D-212).** `face.dnp_shared` is stored and compared beside `face.dnp_subject_id`; `dnp_subject` is written only when a subject has at least one unshared face; `reprocess` unpublishes a single photo on `hash_mismatch`, reports to Sentry and carries on.

### D-179: Single photo view metadata, blur info, flagging and delete rulings from S-22's read-back
**Decision.** Amends D-130, D-148 and D-160, spec §2.5.6, and arch §1, arch:media and arch:photo_flag. Ukasha approved these recommendations and routine calls on 2026-11-27, at S-22's read-back.
- `list_album` joins `profile` so `AlbumMediaItem` carries `uploaderUserId` and `uploaderName`, giving the single photo view uploader metadata and Delete ownership without an extra request per swipe.
- `GET /media/{mediaId}` returns viewer-scoped `{ hasPrivacyBlur, hasManualBlur, flaggedByMe }` for active Guests and the Admin (403 `wrong_role` for a Photographer, 404 `not_found` for an unknown, unprocessed or deleted photo or a deleted event). `hasPrivacyBlur` is true only when another Do Not Publish subject's face is blurred in the file this viewer receives, so it never reveals subject identity and is false when the viewer is the photo's sole Do Not Publish subject. The image-serving endpoint (`POST /events/{eventId}/media/images`) is unchanged.
- The blur info icon (`ⓘ`) is a static icon in the photo overlay when `hasPrivacyBlur || hasManualBlur` is true, opening a short notice with `"This person has requested privacy."` and/or `"Someone at this event blurred this area."` It is not positioned over face or blur-region boxes, so it never leaks boxes or another Guest's regions (D-170) and never shifts under pinch-zoom.
- S-22's migration creates `photo_flag` (`id`, `media_id` `ON DELETE CASCADE`, `flagged_by_user_id` referencing `auth.users` with no cascade, `state` in `('open', 'kept')`, `created_at`) with a unique constraint on `(media_id, flagged_by_user_id)` and RLS enabled with no policy. `POST /media/{mediaId}/flags` (no body) is for active Guests only (Admin and Photographer get 403 `wrong_role`), stays allowed while the album is closed or the event is archived, and answers 201 `{ flagged: true }` on first flag and 200 `{ flagged: true }` on repeat without reopening a `kept` flag. Tapping Flag confirms in an alert (`"Flag this photo for the organizer to review?"`), takes no reason text, has no unflag, and shows `"Flagged"` (disabled) once flagged.
- `DELETE /media/{mediaId}` answers 200 with `{ mediaId, deletedAt }`. When `deleted_at` is already set, either authorized deleter (the uploader or the Admin) gets 200 with the existing `deletedAt` and no second `media_delete` message; any other active member gets 403 `not_uploader`. On an unfinished row (`uploaded_at` null), the Admin gets 404 `not_found` while the uploader may soft-delete it (D-122). Delete stays allowed while the album is closed or the event is archived, and answers 404 when the event is soft-deleted.
- Routine calls: pinch-zoom runs 1x to 4x (rubber-band below 1x) with double-tap toggling 1x and 2.5x and zoom resetting on page settle (D-77); the pager mounts and signs a 3-photo window anchored by `mediaId` and prefetches the next page within 5 photos of the end; S-22's action bar holds Flag, Blur a region and Delete only, with no disabled stubs for S-28's Download and Share, and a Guest's own photo shows Delete where another person's shows Flag (Ukasha, at S-22's mobile build); S-22 removes S-19's `__DEV__` long-press entry on Home while keeping `/blur/[eventId]/[mediaId]` as the target of Blur a region.
**Why.** S-22's read-back found `AlbumMediaItem` missing uploader identity, positioned `ⓘ` icons conflicting with D-170 and zoom stability, `photo_flag` lacking an access rule, endpoint, uniqueness constraint and updated `state` values after D-130 removed Restore, and `delete_media` unspecified for concurrent authorized deleters and unfinished rows.
**Rejected.** Positioning `ⓘ` over face and region coordinates, which exposes boxes and drifts under zoom. Adding blur-info booleans to `POST /events/{eventId}/media/images`, which touches a human-read surface unnecessarily. Adding a `deleted_by_user_id` column to distinguish uploader vs Admin on a concurrent delete, which turns a concurrent delete into a 404 for the second authorized caller. Allowing Guests to re-flag a `kept` photo or enter free-text flag reasons.
**Cost.** One `profile` join in `list_album` and one lightweight `GET /media/{mediaId}` per viewed photo. Blur info explains why parts of a photo are blurred without pointing to specific boxes. Guests cannot unflag or give a reason, and Admin cannot flag a photo. Concurrent delete by the other authorized deleter returns 200 rather than telling the caller who deleted it first.
**Amended (see D-212).** `GET /media/{mediaId}` sets `hasPrivacyBlur` true when another subject has a `dnp_subject` row or when any face in the photo has `dnp_shared` true.
**Reopen if.** Testers ask to point to which blurred area is a privacy request vs a manual region, or Admins ask for flag reasons in the Review Queue.

### D-180: The dev project's photos are wiped when S-26 records the match threshold
**Decision.** Amends D-178. Ukasha ruled on this on 2026-11-27, at S-25's done stage. When S-26 writes the match threshold into arch §6, the dev project's photos are wiped, as they were when S-21 merged. `reprocess` gets no code for photos written before the threshold.
**Why.** A photo written with no threshold blurs every face and stores `dnp_subject_id` null on each, the same value a face nobody blurs has. Once the threshold lands, `reprocess` plans null for every face that matches no Do Not Publish subject, reads the photo as unchanged, and leaves every face blurred. `blur_region` plans from scratch, so the next region drawn on such a photo would clear every other face at once. Every photo at the demo is uploaded after S-26, so only the dev project's photos are written this way.
**Rejected.** Marking each photo written with no threshold and rebuilding it on the next `reprocess`, which costs a column, its tests and a schema change for photos the demo never shows.
**Cost.** The dev project loses its photos once more. A photo uploaded to the dev project before S-26 and kept would stay fully blurred until a region is drawn on it.
**Reopen if.** Photos written before the threshold have to survive, for example if S-26 slips past the first real event.

### D-181: Review Queue state, flag grouping, moderation viewer and endpoints from S-24's read-back
**Decision.** Amends D-24, spec §2.5.7, arch §1, arch:manual_blur_region and arch:photo_flag. Ukasha approved these recommendations and routine calls on 2026-11-28, at S-24's read-back.
- S-24's migration adds `state` (`'open'`, `'kept'`, default `'open'`) to `manual_blur_region`, matching `photo_flag.state`. `add_blur_region` inserts Guest-drawn regions as `open` (they enter the Review Queue) and Admin-drawn regions as `kept` (they stay active on the photo and removable from S-19's screen without queuing the Admin's own draws). Keep sets `state = 'kept'` so the region leaves the Review Queue while staying active on the photo and applied on every regeneration (root invariant 6).
- Open flags on the same photo collapse into one Flagged Photos card showing sub-event, uploader, the most recent open flag time and a count when more than one Guest flagged it, without naming who flagged it. Keep marks every currently open `photo_flag` row for that photo `kept` in one transaction (`keep_photo_flags`); a different Guest flagging the photo later inserts a new `open` flag and brings it back to the queue, while a Guest whose flag is `kept` stays blocked from re-flagging it.
- S-24 adds four Admin-only endpoints, all allowed while the album is closed or the event is archived and refused with 404 when the event is soft-deleted: `GET /events/{eventId}/review-queue/flags` and `GET /events/{eventId}/review-queue/blur-regions` (keyset-paginated, 50 per page, newest first, filtering `media.processed_at IS NOT NULL AND media.deleted_at IS NULL`), `POST /media/{mediaId}/flags/keep` (`keep_photo_flags`), and `POST /blur-regions/{regionId}/keep` (`keep_blur_region`). Both Keep endpoints return 200 idempotently when already `kept` on a live published photo or region, and 404 when the photo or region is gone, deleted or unpublished. Delete on a flagged photo calls S-22's `DELETE /media/{mediaId}`, Remove on a blur region calls S-19's `DELETE /blur-regions/{regionId}`, and all thumbnails and full images come from `POST /events/{eventId}/media/images` (root invariants 2 and 3).
- Tapping a flagged photo card opens a dedicated full-screen moderation viewer (`/review-flag/[eventId]/[mediaId]`) reusing S-22's pager, full-image query, self-visible marker and blur notice, paging across loaded flagged photos, with a Keep and Delete bar (Keep acts immediately; Delete uses D-130's confirm). Remove on a blur-region card confirms before calling `DELETE /blur-regions/{regionId}` ("Remove this blur region?" / "The area it covered will become visible to everyone again."); Keep acts immediately.
- Routine calls: one Review Queue screen with a two-segment switcher (`Flagged photos` and `Blur regions`, with open counts) so the 2-column thumbnail grid and full-width region cards paginate independently; blur-region cards fit the 300px thumbnail to its natural aspect ratio with S-19's geometry helpers so the outline never clips or drifts, and tapping the image opens a full-size preview with the region outlined; Review Queue actions require connectivity and are never queued; 404 on Keep, Remove or Delete drops the item from the local list and refetches; `media` Realtime updates invalidate `['review-queue', eventId]`.
**Why.** S-24's read-back found `manual_blur_region` missing a review-state column for Keep, `arch:manual_blur_region` and `arch:photo_flag` listing no Review Queue endpoints, `arch:photo_flag` omitting the `processed_at IS NOT NULL` filter needed when a failed job unpublishes a photo (D-108), `D-24` still saying regions apply at once after D-170, and multi-Guest flags on one photo unspecified.
**Rejected.** Leaving `manual_blur_region` without a state column, which leaves Keep unable to dismiss a region without deleting it. Queuing the Admin's own blur regions for self-review. Listing one card per flag row or requiring per-flag version tokens for Keep. Overloading Home's photo viewer route with a moderation mode instead of a dedicated route. Center-cropping blur-region thumbnails to square, which misaligns or clips fractional rectangles.
**Cost.** One migration in S-24 adding `manual_blur_region.state`, two partial indexes, an update to `add_blur_region`, and two `security invoker` SQL functions (`keep_photo_flags`, `keep_blur_region`). A flag submitted by another Guest milliseconds before the Admin taps Keep is marked `kept` in that same call. One extra confirmation tap on Remove guards against accidentally exposing a hidden face.
**Reopen if.** Admins ask to see who flagged a photo, or ask to review regions they drew themselves.

### D-182: Provisional thresholds until S-26 measures
**Decision.** Amends D-104 and D-173. Ukasha ruled on this on 2026-11-28. Until S-26 measures, `MATCH_THRESHOLD` is 0.35 and `CLUSTER_THRESHOLD` is 0.50 in `worker/app/ai/matching.py`, and arch §6 records both as provisional and not measured. S-26's worker PR merges with them, and S-26's issue (#135) stays open until `python -m bench.calibrate` runs on the team's photos and replaces them under D-173's rules. The detection score stays 0.5, unchecked. Tests keep setting their own thresholds (D-104). This merge skips S-26's done stage and its readiness record (D-149); the done and cleanup stages run after the calibration, and cleanup closes the issue.
**Why.** S-21, S-23, S-25 and the slices after them need a real match to test, and the team's photos are not taken yet. Failing closed until then blocks every slice that waits on S-26.
**Rejected.** Keeping the worker fail-closed until the photos exist, which blocks those slices. D-104 rejected a provisional number because nobody remembers to replace it; here the open issue, the word "provisional" in arch §6 and this entry are the reminder.
**Cost.** The values come from typical `buffalo_l` scores, not this project's photos. 0.35 may still miss a subject in low light or profile, leaving that face unblurred with nothing to report it, and may blur and name a relative. 0.50 may split one guest into several Unknowns. No demo or real event runs on them. When calibration changes the match threshold, the dev project's photos are wiped again (D-180), because `reprocess` does not run on a threshold change.
**Reopen if.** S-26's calibration has not run by the first real event; then that event waits for it.

### D-183: Settings, Event Preferences, and Do Not Publish rulings from S-29's read-back
**Decision.** Amends D-129, D-140, D-143, D-144, spec §4.19, hb §5.3, and arch:membership. Ukasha approved these recommendations on 2026-11-29, at S-29's read-back.
- S-29 upgrades all four avatar-bearing event list endpoints (`GET /events/{eventId}/attendees`, `GET /events/{eventId}/join-requests`, `GET /events/{eventId}/uploaders`, `GET /events/{eventId}/people`) to return event-scoped presigned avatars via `presignAvatar` and renders them on mobile. `MediaItem` (the photo uploader line) and `PhotoFace` (the Recognized Faces strip) remain name-only.
- `GET /profiles/me` adds `notifyApproval` and `notifyAlbum`, and `PATCH /profiles/me` updates either or both (rejecting an empty patch).
- `GET /events/{eventId}` adds `dnpActivatedAt` (nullable timestamp). `POST /events/{eventId}/do-not-publish` calls `activate_dnp` in one transaction (`200 { dnpActivatedAt }`): idempotent on repeat without enqueuing a second `reprocess`, permitted on archived events, `404 not_found` on soft-deleted events, `403 not_member` for non-active members.
- Two 409 error codes join hb §5.3 and `packages/shared-types/src/errors.ts`: `no_accepted_reference` (activating Do Not Publish without an accepted reference in that event) and `last_accepted_reference` (deleting the last accepted reference in an event where Do Not Publish is active). Both `activate_dnp` and `delete_face_reference` lock `event FOR SHARE` and then the caller's `membership` row `FOR UPDATE` so concurrent calls cannot leave Do Not Publish active with zero accepted references (root invariant 8).
- Cancel Request (`DELETE /events/{eventId}/join-request`) updates a `pending` row to `removed` instead of deleting it, preserving `dnp_activated_at` and advancing `access_version`, and returns the resulting `membership` (`removed`, `active`, `blocked`, or `null` if no row existed).
- Storage in Account Settings (`spec §4.19`) shows Image Cache (`Paths.cache`) and Local Only & Upload Queue files (`Paths.document/upload-queue`) plus Clear Image Cache, omitting installed binary App Size (which would require a new native module and rebuild).
- Change Password verifies the current password with `supabase.auth.signInWithPassword` before calling `supabase.auth.updateUser({ password })` (minimum 8 characters, D-109). Delete My Account is a static screen explaining manual deletion (including events the user administers, arch:membership) with a copyable and `mailto:` contact (`support@momentlens.me`).
- Account Settings uses D-140's "Album Opens and Closes" label in place of "Album Lifecycle" (`spec §4.19`). About & Legal reuses `CONSENT_SECTIONS` from `apps/mobile/src/features/consent/text.ts`, displays app version and build number from `expo-constants`, and includes a concise static Open Source Licenses screen.
**Why.** S-29's read-back found `subject.dnp_activated_at` ownership stale after D-174, Cancel Request's contract still describing deletion, four `until S-29` avatar endpoints rather than two, missing 409 error codes in hb §5.3, a label mismatch on the album notification channel, and binary app size requiring an unapproved native dependency.
**Rejected.** Leaving `uploaders` and `people` returning `avatar: null` after S-29. Adding a native module solely to read app binary size. Letting `activate_dnp` and `delete_face_reference` run without a shared `membership` lock. Allowing password change on an unlocked shared phone without re-verifying the current password.
**Cost.** One small SQL migration (dropping `subject.dnp_activated_at`, adding `activate_dnp`, adding the guard to `delete_face_reference`, and updating `get_my_event` and the four list RPCs), two new API endpoints, and two new 409 codes. App binary size is omitted from Storage breakdown.
**Reopen if.** Testers expect binary app size in Storage, or `MediaItem` adds an uploader avatar later.

### D-184: Download rulings from S-28's read-back
Changed since. These lines override the entry below:
**Amended (see D-185).** Every read Home and the single photo view make takes the same 14-day window, and S-27 sends the deletion push.
**Decision.** Amends D-118, D-148, D-160, spec §2.5.2 and spec §4.21. Ukasha ruled on these on 2026-11-30, at S-28's read-back, and let the routine calls stand.
- A deleted event keeps the 14-day download window that spec §4.21 and spec §5.6 promise. For 14 days after `event.deleted_at`, `GET /events/{eventId}`, `GET /events/{eventId}/media` and `POST /events/{eventId}/media/images` answer the event's active Guests and its Admin as they answer for a live event, with the event marked deleted. A Photographer keeps getting 404 `not_found`, and so does every other event endpoint, every write included. From day 15 all of them answer 404. S-31a builds this with the delete it depends on, and the serving endpoint's change gets the human read that check always gets (D-68). S-28 builds download for events that are not deleted.
- A multi-select save holds at most 50 photos, the serving endpoint's batch (D-148). At 50 the app says "You can save up to 50 at a time."
- Routine calls:
  - Select sits in Home's header for a Guest and the Admin whenever the grid shows, and a long-press on a tile also starts selection. Spec §2.5.2's "post-event" header download is this button.
  - D-160 refused a long-press in Home's grid when the long-press there meant a menu with Delete. This one opens no menu and deletes nothing: it starts a selection. Ukasha kept it on 2026-11-30, during S-28's mobile build.
  - Share sends one photo, from the single photo view, because `expo-sharing` shares one file.
  - S-30's My Media viewer gets no Download.
  - A save signs its photos when it starts and never reuses a URL a screen cached, because a regeneration deletes the object an older URL names (arch §3). A file R2 refuses is signed again once.
  - Nothing is queued. Offline, the buttons say there is no connection. A partial save reports how many it saved, with Try Again for the rest. A killed app keeps what it saved and resumes nothing.
  - The downloaded file goes to the cache folder and is deleted after the gallery save or the share.
**Why.** S-28's read-back found spec §4.21 and spec §5.6 keeping download open after deletion, while D-118 and D-148 answer a deleted event 404 on every endpoint a download needs, and the delete itself is S-31a's, which comes after S-28. Spec §2.5.2 named a "post-event" header without saying when post-event begins. No doc capped a selection.
**Rejected.** Ending attendees' access at deletion and keeping the rows 14 days for recovery by hand, which costs less and breaks spec §4.21's promise. Building the window in S-28, which has no delete to test it against. No selection cap, signing in chunks of 50.
**Cost.** S-31a changes `get_my_event`, `list_album` and the serving endpoint's lookup in `apps/api/src/services/media-images.ts`, the most sensitive authorization check, with negative tests for day 15, for a Photographer and for each write. The Event shell needs a deleted-event state. Saving more than 50 photos takes more than one pass.
**Reopen if.** S-31a finds the window costs more than the slice can carry. Then the cheaper rule under Rejected comes back.

### D-185: Deleted and archived event rulings from S-31a's read-back
Changed since. These lines override the entry below:
**Amended (see D-186).** S-27 builds the push sender (`apps/api/src/services/push.ts`), and S-31a calls it for the archive and delete pushes.
**Amended (see D-187).** The delete and archive endpoints send `event_deleted` and `event_archived`, only when the call set the timestamp. A Photographer gets no `event_deleted`.
**Decision.** Amends D-110, D-184, spec §2.5.1 and arch §4.3. Ukasha ruled on these on 2026-11-30, at S-31a's read-back, and let the routine calls stand.
- S-27 sends the Album Lifecycle push for an event archived or deleted, from S-31a's two endpoints. S-31a sends no push and no longer waits on S-27, and S-27 waits on S-31a.
- For the 14 days of D-184's window, every read that Home and the single photo view make answers the event's active Guests and its Admin as it does for a live event: `GET /events/{eventId}/sub-events`, `GET /media/{mediaId}`, `GET /events/{eventId}/media/uploaders`, `GET /events/{eventId}/media/people` and `GET /events/{eventId}/media/{mediaId}/faces`, besides D-184's three. A Photographer, every write and every other endpoint still get 404 `not_found`, and from day 15 so do all of them. The window is `now() < deleted_at + interval '14 days'`, tested in SQL.
- `GET /events` lists a deleted event for the same 14 days, under Past, marked deleted with the date saving ends, so a Guest who missed the push still finds it.
- Archive is final. No endpoint clears `archived_at`, and the confirm dialog says so.
- The upload queue releases a stopped photo only when a fresh `GET /events/{eventId}` answers 200 for an event that is not deleted (arch §4.3). A photo queued for a deleted event stays stopped.
- Routine calls:
  - `POST /events/{eventId}/delete` and `POST /events/{eventId}/archive`, for the event's Admin only, each one update filtered on `deleted_at is null`, answering the timestamp set. A repeat answers the timestamp already set and changes nothing. Both need a connection and are never queued.
  - Archive on a deleted event answers 404 `not_found`. Delete on an archived event is allowed.
  - Archive leaves `album_open` as it is. An archived event takes uploads while its album is open (D-122).
  - The confirm dialog names the event. Nobody types the name.
  - In a deleted event the shell shows Home alone, with a banner saying when saving ends, for the Admin as for a Guest.
  - D-184's change to `list_album` is the check in `listAlbum`, `apps/api/src/services/album.ts`. The SQL function stays as it is.
**Why.** S-31a's read-back found Home's chips and sections and the photo view reading endpoints D-184 left at 404, a deleted event missing from the Events tab (D-110) with nothing left to lead a Guest back to it once the push moved to S-27, an upload queue that would retry a deleted event's photos for 14 days because `GET /events/{eventId}` now answers 200, and no doc saying whether an archive could be undone. S-27 had not started, and the push is the least risky part of S-31a.
**Rejected.** A plain grid with no sections, chips or filters in a deleted event, which costs a second Home layout. An Unarchive action. Waiting for S-27 before starting S-31a.
**Cost.** Eight endpoints take the window's check, each with a Photographer test and a day-15 test. `list_my_events` and `EventSummary` gain the deletion time. Nothing hard-deletes on day 15, because no slice builds the retention job (D-44), so the rows and R2 objects stay. An Admin who archives by mistake cannot undo it.
**Amended (see D-216).** The change feed is a ninth read that stays open to a deleted event's Admin and active Guests for the 14 days.
**Reopen if.** An Admin needs to unarchive an event during testing.

### D-186: Push notification rulings from S-27's read-back
Changed since. These lines override the entry below:
**Amended (see D-187).** `PushKind` gains `event_archived` and `event_deleted`, and `event_deleted` is the one kind the sender sends for a deleted event.
**Decision.** Amends D-185, spec §2.5.10, spec §4.16, arch:push_token and arch:event. Ukasha ruled on these on 2026-11-30, at S-27's read-back, and let the routine calls stand.
- The API sends every push from `apps/api/src/services/push.ts` through Expo's push service with Node's `fetch`, after the write that caused it commits. A send is best effort: a failure is logged and never retried. S-31a calls the same function for the archive and delete pushes.
- The demo delivers pushes on Android only. No APNs key is set up, so iOS registers no token, and S-27 checks iOS tap routing in the simulator with `xcrun simctl push`. Ukasha uploads the FCM V1 key to the EAS project before S-27's mobile build is tried on a phone.
- `push_token` is keyed on the token, so registering moves a token to the caller. The app deletes its token before signing out. A sign-out with no connection leaves the token on the old account until another sign-in on that phone moves it.
- S-27's schema stage replaces `update_event_settings` with a migration that also returns the user ids it admitted, so each admitted person gets an Approval Alert (D-142). `PUT /events/{eventId}/album` sends Album Lifecycle only when the update changed `album_open`.
- The "new since last visit" dot compares `membership.last_viewed_at` with the newest published photo in the event (`max(processed_at)`, not deleted), and for the Admin also the newest pending request's `requested_at`. A Photographer's dot counts only their own uploads, because spec §4.10 shows a Photographer nothing else. `list_my_events` returns `last_viewed_at` and that latest activity as one timestamp. `POST /events/{eventId}/viewed` sets `last_viewed_at` to the later of its stored value and `now()`, for an active member, when the Event shell opens, when the app returns to the foreground inside it, and when the person leaves the Event shell so photos seen inside do not light the dot.
- An approved person's push opens the event's landing tab, a rejected person's opens Events. Blocking a pending request sends no push; the person learns of it at Join Blocked (D-102).
- A push names the event, and the Admin's new-request alert also names the requester. It carries the recipient's user id, and the app ignores a tap meant for another account.
- The app asks for notification permission once, the first time someone reaches Pending Approval or opens an event, sharing the flag the upload queue sets when it asks.
- Routine calls: the app registers its token on every launch, and every new join request sends its own push.
**Why.** S-27's read-back found `update_event_settings` returning only a count, an album PUT whose repeat would push twice, no definition of the dot's latest activity, a `push_token` table with no key or lifecycle, no place named for the sending code, and no APNs key set up.
**Rejected.** An outbox table read by the worker, which costs a table, a job and Python work to save a push lost in a crash. An unauthenticated unregister endpoint for a sign-out with no connection. Info-only Approval Alerts with no tap target.
**Cost.** A crash between a commit and its send loses that push. A photo hidden by a flag can still light the dot. Expo and FCM see event names and requesters' names. iOS gets no pushes in the demo.
**Reopen if.** The team gets an Apple Developer account, or a tester misses a push that mattered.

### D-187: The archive and delete pushes
**Decision.** Amends D-185, D-186 and arch:event. Ukasha ruled on this on 2026-12-02, after S-27 and S-31a had both closed.
- `PushKind` gains `event_archived` and `event_deleted`, both on the `album_lifecycle` channel, and a tap on either opens Home.
- `POST /events/{eventId}/archive` sends `event_archived` to every active member but the Admin who acted. `POST /events/{eventId}/delete` sends `event_deleted` to every active Guest and any Admin who did not act, and to no Photographer, because every endpoint answers a Photographer 404 once the event is deleted (D-185). Each sends only when its call set the timestamp, so a repeat or a second Admin phone's delete sends nothing.
- The sender refuses a deleted event for every kind but `event_deleted`. The delete's push is built after `deleted_at` commits, so the event it reads is always deleted.
- Routine calls: the titles "Event archived" and "Event deleted", each with the event's name as the body.
**Why.** D-185 gave the push to S-27, and D-186 gave the call to S-31a. Each slice left it to the other, so both closed with no archive or delete push. The sender's deleted-event check would also have dropped the delete push without a log line once it was wired.
**Rejected.** Sending `event_deleted` to a Photographer, whose tap would open a 404.
**Cost.** A Photographer learns of a deletion only when the event drops off their Events list.
**Reopen if.** A Photographer needs to know an event was deleted before their next visit.

# R. The program after Phase 6 (2026-12-04)

### D-188: The program after Phase 6: priority, phases, gates, and the rules it changes
**Decision.** Amends D-44 and D-68. Ukasha decided this on 2026-12-04, after Phase 6 closed, in a session that questioned each part before the plan was written.
- Phases 7 to 15 in `docs/WorkSlices.md` are one program that runs until the demo. Phase 15 is the buffer hb §14.7 describes, which older entries call Phase 7.
- If time runs short, work is protected in this order: a tested app with no known privacy bug, the frontend rework with the 200 ms bar (D-191), video (D-193), distributed compute (D-194), the API rewrite (D-192).
- Two tracks run from the end of Phase 9. The mobile track runs Phase 10, then Phase 11. The server track runs Phase 12 in a parallel session. When the two compete for Ukasha's time, the mobile track wins.
- Dates follow the FYP deadlines, all tentative on 2026-12-04: the Phase II document on 15 January 2027, Phase III on 15 April, the freeze on 16 May, Phase IV and the demo on 5 June. The week before each document deadline holds no slice work.
- A phase closes on a gate that Ukasha signs in the phase's GitHub issue: CI is green; the phase's device checklist is filled in (D-189); the metric set is recorded and compared with the last gate, and a regression over 10% gets a fix or a written reason; a stable release is cut, and switching to it and back is tested (D-190); the docs match the code. Phases merge in order within a track. A research or spike slice from the next phase may start early.
- The metric set runs at every gate on the Redmi Note 10 Pro, the Pixel 7 Pro and the iOS simulator where it applies. App: cold start to the first usable screen, touch acknowledgement at p90, dropped frames in the five main transitions, download size, memory. API: p50 and p95 per endpoint at a fixed load, requests a second per core. Live updates: p95 delivery time, messages lost. Worker: shutter to album for one photo and for a 5-shot burst, photos a second under load, seconds of video processed a minute on the GPU and on the CPU. Cost: Colab units and test-day dollars. Results go to `bench/results/` as JSON with the commit and the device, and a script draws the tables and charts. The cheap metrics (bundle size, API microbenchmarks) run on every PR in CI.
- Three rules in `AGENTS.md` change. The spec changes through amendments, each owned by a slice in `docs/WorkSlices.md`, and a feature with no slice still goes to spec §6.2. The stack unpins phase by phase: an upgrade is its own slice, and every new dependency is named in a plan and approved. Between two correct designs, the bolder one wins. All 14 root invariants stay.
- Ukasha builds alone for now. Every slice carries owner U and a brief complete enough that B or C can take it over by changing the letter.
- Agents in this program run on Opus. Sonnet takes only the lowest-risk work: inventory, running measurement scripts, formatting checklists. At most four agents run at once, and each writes its output to disk so a later session can resume the run.
**Why.** Phase 6 closed with six months left before the demo. Ukasha wants that time spent on a product that stands out to the jury and on proof that an undergraduate project can scale, with a working version to show at every point. The November audit measured where the app is slow and where it fails, so the program starts from measurements, and its gates keep measuring.
**Rejected.** Optimizing Express before rewriting it, and redesigning the album before video, which each do the work twice. All phases in one sequence, which left the backend phase no weeks before its stop date. Dropping the rewrite. Moving the rewrite after Phase III, where the submitted design would describe a system that no longer runs.
**Cost.** Two sessions use Ukasha's usage limit at once, and he reviews two streams of PRs. The spec and the stack now change during the build, so every read-back checks that the sections its slice cites are current.
**Amended (see D-215).** The program is Phases 7 to 17 and runs as one sequence, with no separate mobile and server tracks: 10 (S-55 and S-57), 12 backend, 13 video, 14 distributed compute, 15 redesign, 16 app performance, 17 the buffer. Its rejection of redesigning the album before video still holds. The redesign's start date is open.
**Reopen if.** The department moves a deadline by more than two weeks, or Phase 10 runs past the start of April.
**Amended (see D-196).** The five transitions, the fixed load, the bench album and touch to destination at p90 are defined there. The iOS simulator never gates, and v1 is the commit on `main` that S-32's PR becomes.
**Amended (see D-199).** S-34 upgrades the whole stack in one slice, not one slice per upgrade.
**Amended (see D-201).** A gate builds a `preview` APK from the gate's commit, installs it on a phone and puts its install link in the phase's issue. It no longer cuts a stable release or tests a switch.
**Amended (see D-203).** S-39's audit covers Phases 5 to 7, files its findings as GitHub issues and commits its run under `audits/2026-12-delta/`. An Opus skeptic checks each finding routed to S-40.

### D-189: Every manual check leaves a row, and iOS is checked on the simulator
**Decision.** Amends D-61. Ukasha decided this on 2026-12-04.
- Ukasha runs each manual test pass himself, and an agent drives a device for some checks. Each pass is a checklist file in `tests/passes/`, with one row per check: device, build, date, pass or fail. A failed check gets a screen recording, and so does every privacy check (Do Not Publish, blur, who sees which file), pass or fail. A check with no row did not run.
- Device runs use a separate test app id, so a run never touches the real install on the Pixel. Screens carry `testID`s for Maestro.
- The Pixel 7 Pro is the main phone. The Redmi Note 10 Pro, the slowest phone the team has, is the performance gate for every metric in D-188.
- There is no real iPhone until demo day and no paid Apple Developer account. iOS is checked on the iOS 27 simulator only, with recordings. Push on iOS cannot be tested anywhere, because Apple issues push keys only to paid accounts, and it is not demonstrated.
- On demo day the app goes onto a borrowed iPhone from Xcode under a free account: Developer Mode switched on, an install that lasts 7 days, `momentlens://` links only. The demo iPhone shows browsing (Events, album, viewer, menus). Every live flow (camera, upload, Do Not Publish, push) runs on Android.
**Why.** Earlier phases closed with manual checks skipped or reported as done. A row per check makes a skipped one visible, and a recording is kept wherever a wrong pass would hide a privacy failure.
**Rejected.** A recording for every check, which takes longer than the pass. A paid Apple account for TestFlight and push keys.
**Cost.** The camera, background upload, haptics and push meet a real iPhone first on demo day.
**Reopen if.** A real iPhone is available before the freeze.
**Amended (see D-196).** iOS runs on the simulator of the Xcode that `scripts/doctor.mjs` pins until S-34 moves to Xcode 27. Benchmark runs use their own app id, `me.momentlens.app.bench`.
**Amended (see D-198).** The test app id is `me.momentlens.app.test`, a development build. `testID`s are named `<screen>.<control>` and a lint rule requires them. One Maestro smoke flow runs on the Pixel and, without capture, on the iOS simulator; hb §11.2's other flows are S-37's checklist rows.

### D-190: The stable stack runs only during reviews ~~(SUPERSEDED by D-201)~~
**Decision.** Amends D-76 and D-78. Ukasha decided this on 2026-12-04.
**Removed.** The rest of this entry is in git history: `git show 97e599a:docs/DecisionLog.md`.

### D-191: The frontend direction for Phase 10
**Decision.** Amends D-124 and D-168. Ukasha decided this on 2026-12-04.
- A fresh direction pass, anchored on five apps: Family (button-to-tray morphs), Partiful (playful event empty states), Luma (event polish), Apple Photos (grid and viewer) and Airbnb (3D icons, transitions), each in its current release, which for Apple Photos is iOS 27. The newest November candidates, in `.slices/designs/redesign` in Ukasha's own clone, are input, not the answer. The gold accent stays. Colour, type and layout are open. The current app icon stays.
- One custom component set on both platforms: menus, popovers, sheets, dialogs, toasts and the tab bar. Each grows out of the control that opened it and returns there. iOS draws real glass with `expo-glass-effect`, and Android draws a blur with a tint. Each platform keeps its own gestures, back on Android and swipe to dismiss on iOS, and each component supports TalkBack and VoiceOver focus and dismissal. The OS keeps what it owns: the keyboard, the share sheet, the photo picker, permission prompts and date pickers.
- Motion: Rive for illustrated animation with states (empty states, the paper plane on Forgot Password, success moments), Skia (`@shopify/react-native-skia`) for shader work (glass on Android, sheen, squiggly arrows that draw themselves, morphs), and Reanimated for every screen transition. 3D assets are Blender renders made by script under one lighting setup, moved in 2D: float, tilt, parallax. A downloaded asset must be CC0, MIT, OFL or Apache, listed in a credits file. Nothing renders 3D live in the app.
- Every transition, wait and empty state gets motion. Screens full of photos stay calm.
- The launch keeps the aperture and its shutter and ends in a shutter flash: the blades close across the whole screen, a short white flash plays, and the first screen settles from scale 1.04 to 1. Skia draws it in under 1.2 s. The live app no longer shows through the lens opening.
- A first-run onboarding of at most 3 screens ends on Create or Join, and the empty Events screen's animated arrow takes over after it.
- Phase 10 redesigns Home, Schedule, My Media and Manage with their subscreens, and every other screen the delta audit lists. Each leaves an empty slot where video will go.
- "Responds within 200 ms" means three things. Every touch shows a press state or a haptic within one frame. Every navigation or action shows its destination, or a placeholder for it, within 200 ms: cached data, a skeleton or an optimistic row. Real data arrives when the network allows, and a spinner is never the first thing on screen. Images get a thumbhash placeholder. The gate is p90 on the Redmi Note 10 Pro. Each screen slice meets this when it lands, on top of S-55's placeholders and S-57's change feed, so no screen is rebuilt for speed afterwards.
**Why.** Ukasha judged the built app safe and average next to what a jury compares it with, and found Android's stock menus out of date next to the app's look. A custom set can grow out of its trigger on both platforms, gives one look, and gives one place to fix a bug.
**Rejected.** Native Liquid Glass on iOS with custom components on Android only, which builds every component twice. Material 3 Expressive on Android. Lottie, for which the team has no authoring pipeline, while `.slices/designs/splash/tools` already writes Rive files from scripts. 3D rendered live, which drops frames on the Redmi. A launch that shows the live app through the lens, which Ukasha found looked wrong.
**Cost.** Two native libraries, Rive and Skia, each adding several MB to the app and a rebuild on every machine. Screen-reader support that native controls give for free has to be built and tested. D-168 found that exporting from Rive without its watermark needs a paid plan; S-44 checks whether the script pipeline avoids that, and if it does not, Ukasha decides between the plan and Skia alone.
**Amended (see D-215).** Phase 10 in this entry means Phase 15, and Phase 11 means Phase 16. Video is built first, so each redesigned screen includes its video parts instead of leaving an empty slot. The November candidates are no longer an input.
**Reopen if.** A custom component fails a TalkBack or VoiceOver check that its native one passes, or the Redmi drops frames in a transition after Phase 11.
**Amended (see D-202).** With the system's reduce-motion setting on, every transition becomes a crossfade of 150 ms or less and a Rive animation shows its end state. With Reduce Transparency or Increase Contrast on, glass and blur become an opaque surface from the tokens.

### D-192: The API rewrite, and the API owns live updates
**Decision.** Amends D-73 and D-164. Ukasha decided this on 2026-12-04.
- The rewrite exists to show that an undergraduate project can scale, and its measure is speed. The target is a k6 mix of 25,000 concurrent users across 500 events on one 8-core server, where everyone holds one live connection and browses and 5% upload. It passes when the API's p95 stays under 300 ms, no live update is lost, and the worker queue keeps up. 50,000 is the stretch target. This replaces the 100,000-connection target Ukasha set on 2026-11-13, which was never recorded here.
- The API stays TypeScript, and the zod schemas in `packages/shared-types` stay the app's contract.
- An A/B benchmark picks the stack, one change at a time, in one slice (S-62) that records each step's numbers: the runtime first (Express on Node against Express on Bun, same code), then the framework on each runtime (Express, Hono and Elysia, with Elysia on Node through its adapter), then the drivers on the winning pair (postgres.js against Bun's Postgres client, the AWS SDK against Bun's S3 client), then live connections (Supabase Realtime against the winner's WebSockets). Every cell serves the same five endpoints (Events list, album page, image-serving presign, upload pre-flight, health) on a rented 8-core server with Postgres on its own machine: three runs a cell, median and p95, CPU and memory.
- The rewrite ships all at once from one branch. The new server keeps `startApp(deps)`, through which 22 of the 40 API test files start a server (the other 18 test services directly), so every test file runs against it unchanged. It merges only when those tests, the RLS suite and the negative tests pass, and a week of dev GET requests, replayed against both servers by a script that ignores signatures and timestamps, shows no other difference in their responses. nginx's `mirror` cannot do this, because it discards the copy's response.
- The new API owns live updates over WebSockets. A phone subscribes to its event's album topic, or, as a Photographer, to a topic for its own uploads only (arch §1, D-08). The API checks membership and role on subscribe, and closes the socket when the member is removed or blocked, their role changes, or the event is deleted. A message carries ids and the event's change number, never row data, because NOTIFY refuses payloads over 8000 bytes. The app then reads what changed from `GET /events/{id}/changes?since=`, which S-57 builds on Express first under the album's own viewer rules (root invariant 4), so this works whether the rewrite merges or stops. After a dropped connection the app asks for the changes since its last number instead of refetching the album. Each of the 8 processes passes messages to the others through Postgres LISTEN/NOTIFY. When the rewrite merges, the Realtime container and the two RLS SELECT policies go, and root invariant 14 becomes "RLS denies everything". The subscribe check becomes a human-read surface.
- The stop date is two weeks before the Phase III submission, 1 April 2027 on today's tentative date. If the gate is not green by then, Express ships, the branch stays unmerged, and the Phase III document describes Express with the benchmark data.
**Why.** The November load run found three limits: R2 requests from the VM, 245 album refetches per published photo, and Realtime dropping changes above 100 deliveries a second. Phase 12's data-layer fixes and S-57 address the first two on any runtime. The rewrite's own claim is speed, and changing one thing at a time gives each change a number the viva can check.
**Rejected.** Go and Rust, which would move the contract to generated types and put a second language in the backend. Moving routes one by one behind nginx, which Ukasha declined in favour of one switch. Supabase Realtime Broadcast, which keeps the connections in a container the rewrite does not measure.
**Cost.** Nothing ships until everything passes, so a rewrite that misses its stop date leaves no partial gain. The rewrite's branch is rebased onto every fix that merges meanwhile. The app needs its own reconnect logic, which Supabase's client gave for free.
**Amended (see D-216).** The 245 calls per published photo were album and uploaders calls together. S-57's feed covers photos only, so an event change stays its own message.
**Amended (see D-218).** S-62 and A/B step 4 run on the dev server, and the 8-core comparison and the 25,000-user target are measured from 5 May 2027. A winner less than 20% faster no longer reopens the rewrite. The 1 April stop date and the parity gate stay.
**Amended (see D-219).** The A/B has five versions and no S3 step, the frameworks run on the faster runtime only, the change feed is a sixth call, and a scorecard names the winner. The parity gate covers every API test file, 51 on 2026-12-31.
**Amended (see D-222).** S-65 and S-66 merge by themselves, a script comparing every GET route on both runtimes replaces the week of replayed requests, and the 1 April stop date now covers S-66 and S-67.
**Amended (see D-223).** A message to a phone carries the change number and no id, the API picks the topic, and A/B step 4 has the pass marks in S-66's notes.
**Reopen if.** The A/B's winner is less than 20% faster than Express on Node on the five endpoints, or fewer than 70% of the API test files pass on the new server at the start of March 2027.

### D-193: Video, with the same privacy treatment as photos
**Decision.** Ukasha decided this on 2026-12-04. It applies D-53, D-57, D-58, D-60, D-69 and D-83 to video, and S-69 rewrites the spec sections that say the app has no video.
- Video gets full Do Not Publish parity. On the GPU the worker detects faces on every frame. On the CPU it detects on every Kth frame and at every scene cut, and follows each new face backward to the frame where it entered, so no face shows before its first detection. Tracks split by an occlusion are joined before matching. It matches each track against the event's references and encodes N+1 versions, as root invariant 11 sets for photos.
- Each track's box on every frame is stored with its embedding, so `reprocess` and `blur_region` blur from stored boxes and never detect again (root invariants 6 and 10). The stored boxes go to R2 as a file the worker writes, not into a JSON response.
- Every clip gets a worker-written MP4, a clip with nothing to blur included, with its metadata stripped, so the location a phone writes into the container never reaches a viewer. The upload itself is never served. A clip reaches R2 in one presigned PUT, unless S-68 finds a 60 s clip's upload failing too often over a venue's network.
- The limits are product rules: 60 s, 1080p, 30 fps. The in-app camera records within them. A gallery clip that fits is accepted, and one that does not is rejected with a message naming the limit it crossed. The phone never re-encodes or trims a clip, as D-58 keeps it from resizing photos.
- Each served version is one HEVC MP4 (Main profile, 8-bit) tagged `hvc1`, with its index at the front so playback starts while it downloads, at the source's size up to 1080p. HDR clips are converted to SDR. The worker encodes on the GPU, or with `libx265` when the CPU takes the job. The poster frame is a WebP thumbnail, blurred like any photo thumbnail.
- A blur region on a video is a box drawn on one frame that the worker tracks through the clip, with SAM 2 on the GPU and OpenCV's CSRT tracker on the CPU, padded by 20%. Drawing again where it slips adds a keyframe. The tracked box on every frame is stored, and every regeneration applies those stored boxes for every region rather than tracking again (root invariant 6).
- A video keeps its audio. Do Not Publish covers faces, as it does for photos.
**Why.** A video published without the photo treatment shows the face Do Not Publish exists to hide. HEVC is about a third smaller than H.264 at the same quality and decodes in hardware on about 96% of phones (2024 data), every iPhone since the A9 chip among them. AV1 decodes in hardware only on recent phones, on iPhone from the 15 Pro.
**Rejected.** Video only in events with no Do Not Publish subject. Video visible only to its uploader and the Admin. H.264, which plays everywhere but costs a third more data. AV1. HLS, which needs a signed playlist per viewer per version and adds nothing for clips of 60 s. Re-encoding or trimming on the phone.
**Cost.** N+1 HEVC encodes per clip, and about 1,800 detections for a 60 s clip on the GPU, which S-68 times. On the CPU, an unmeasured estimate is 1 to 2 minutes per 1080p version on the VM. Apple's players reject an HEVC MP4 tagged `hev1`, which is ffmpeg's default, and no real iPhone checks this before demo day, so the simulator is the only guard. A phone set to record 4K has every clip rejected until its owner switches to 1080p.
**Amended (see D-228).** CSRT is not in the worker's `opencv-python-headless` 5.1.0.95. `opencv-contrib-python-headless` at the same version has it, and S-74 asks for that change.
**Reopen if.** S-68 measures the CPU path at over 10 minutes for a clip with two subjects, or a phone the team tests fails to play HEVC.

### D-194: Workers share the load, and remote machines only compute
**Decision.** Amends D-103 and D-123. Ukasha decided this on 2026-12-04 and changed how remote machines connect on 2026-12-05, after a second review.
- Workers run in parallel on the server, and only the server's worker touches Postgres or holds R2 keys. It claims a job, holds the lock on the job's media row, and commits. Postgres stays on the server's loopback (D-163).
- A remote machine, a cloud GPU or the demo laptop, only computes. The server's worker sends it a task: presigned R2 URLs to read the upload and write each version, the event's references and the stored regions. It returns tracks and thumbhashes as JSON, and anything large, such as stored boxes, goes to R2 through a presigned PUT. It holds no database or R2 credentials.
- The laptop takes tasks from an HTTPS task endpoint on the server, with a token per machine, rate limits, a heartbeat every 2 s and a 6 s lease, so a closed lid hands its task back within 6 s. S-81 tunes both numbers. The endpoint gets a human read.
- The cloud GPU is Modal or Colab, picked from S-68's numbers: cold start, a warm run and a burst of 5 clips, each timed end to end. Modal needs a payment card on Ukasha's account and runs only with its spend limit set to $0, which stops any charge beyond the $30 monthly credit. Colab starts through its CLI with `--auth=adc`. Colab's units, 600 on 2026-12-04 plus 200 a month, each lasting 90 days, pay for S-26's and S-40's calibration sweeps, S-68's experiments and S-82's load-test workers whichever provider wins.
- The queue rules change for parallel work. A running job extends its own hidden time while it works, so a long encode is never read twice. No worker unhides another's messages at startup. Jobs on one media row run in the order they were queued. Every attempt writes under its own key, so a late attempt never overwrites a file a row points at. A job that finds its row's version changed is sent again as a fresh message, never deleted.
- A try counts against the limit of 3 only when the job fails. A handover, a lease that ran out because its machine vanished, counts toward a separate limit, so a clip that brings down every machine that takes it still ends. That case is why D-123 counted reads.
- Video jobs run on their own loop, so photos and references never wait behind a clip a remote GPU is encoding.
- Every worker and remote machine sends a heartbeat that says whether it has a GPU.
- A video job waits 5 s for a GPU heartbeat. With none, the server starts the cloud GPU. If no GPU heartbeat arrives within 5 minutes, the server's CPU takes the job. A busy GPU keeps its queue, and a job is never taken back while its lease is alive.
- The server also starts the cloud GPU when a sub-event begins in an event that allows video, and stops it after 10 idle minutes once no such sub-event is live.
- Remote machines take photo jobs only when the oldest waiting photo job is more than 10 s old. If the photo backlog stays over 30 s for a minute, the server starts the cloud GPU. The load test tunes both numbers.
- A read-only projector view shows the queue, each worker and remote machine with its GPU flag, the time per stage and the live connections, for the defense room (S-81a).
- Load tests and the A/B benchmark run on servers rented by the hour, at most $30 a month.
**Why.** Video needs a GPU, which the VM does not have. A remote worker holding its own database connection keeps its row locks until Postgres notices the connection is dead, which took 480 s through the SSH tunnel after a lid close in November, and it needs Postgres on the internet. A machine that only computes can vanish at any moment and costs one lease. Modal starts faster and needs a card; Colab's units are already paid for. S-68's measurement decides between them.
**Rejected.** Remote workers connecting to Postgres directly over TLS with their own roles, which this entry chose on 2026-12-04: it opened the database holding face embeddings to the internet. A lease API inside the Express API, which moves every commit into the API. Every worker taking every job at all times, which spends GPU time on load the VM handles.
**Cost.** The server's worker must run while any task is out. The task endpoint is a new surface to harden. A remote GPU sees each clip and the event's reference embeddings for the length of a task. Modal needs a payment card. Whether `colab --auth=adc` stays signed in on a headless server is unknown until S-68.
**Amended (see D-218).** Servers are rented from 5 May 2027 at the earliest, still at most $30 a month. S-79 tunes its thresholds on the dev server, and S-82 checks them. The cloud GPU is not a rented server here: S-68 still tries Modal inside its free $30 monthly credit, and Colab is used if Modal turns out to cost money.
**Amended (see D-228).** S-68 scores the whole job. Colab's login file carries Google's `cloud-platform` scope, so while it is on the server, whoever reads it can act on Ukasha's Google Cloud account. Modal's $0 spend limit does not stop storage charges, so nothing is kept in a Modal Volume.
**Reopen if.** S-68 finds that neither provider reliably starts a GPU within 5 minutes, or a task's round trip costs more than its encode.

### D-195: A slice one developer owns ships as one PR, and CI runs the RLS and worker SQL suites
**Decision.** Amends D-116 and D-167. Ukasha decided this on 2026-12-05.
- A slice whose stages one developer owns ships as one PR, with one commit per stage in the stack's order: read-back doc fixes, the schema, then one commit per package. Rebase and merge keeps every commit. A slice whose stages have more than one owner still ships as a stack (D-116).
- The CI job `RLS and worker SQL, dev project` keeps its name and runs both suites again, against a throwaway Postgres that the job starts on the runner from the image the server runs, with every migration applied. It never reaches the dev database and holds no secret for it.
- A Claude Code hook committed in `.claude/settings.json` asks before each of the four shared-infrastructure commands in `AGENTS.md`. A prefix rule would miss `git push origin main --force`. Codex has no such hook, so the rule in `AGENTS.md` still binds every tool.
- S-32a builds these and updates the slice skill in both copies, hb §12 and `AGENTS.md`.
**Why.** Phases 7 to 15 hold 53 slices, all Ukasha's for now. At 3 to 5 PRs each that is about 190 PRs, each with its own CI run, for one reviewer. The API rewrite's parity gate leans on the RLS suite, which the November audit ran locally against a stand-in Auth in 1.4 s, 168 of 169 passing.
**Rejected.** A stack for every slice. A self-hosted runner, for D-167's reasons. Running the suites only by hand through the tunnel.
**Cost.** One PR is a bigger read than a stack's smallest PR. The throwaway Postgres adds start-up time to every CI run that needs it, not yet measured. A teammate's Codex session gets no hook.
**Reopen if.** A one-PR slice proves too large to review, or the throwaway Postgres cannot reproduce the server's roles.
**Amended (see D-197).** The developer who runs a slice's stages owns them for this entry, whatever the slice's Owner letter. The CI job runs the suites against Postgres with a committed `auth.uid()` shim and a stand-in for Auth's endpoints, and the tests that need Realtime or R2 still run through the tunnel. The hook asks before starting the VM and before any force push.

### D-196: How S-32 measures the metric set, and the v1 baseline
**Decision.** Amends D-188 and D-189. Ukasha decided this on 2026-12-06, at S-32's read-back.
- The five main transitions in D-188 are launch to Events, Events to an event's Home, an album tile to the viewer, Home to My Media, and My Media to Capture. The camera opens only from My Media, so Home to Capture does not exist (corrected 2026-12-06 at S-32's build).
- D-188's app metrics gain touch to destination at p90: from a tap to the first frame that shows the destination or its placeholder. D-191's 200 ms gate needs this number, and D-188's list did not have it.
- The fixed load for the API and live-update metrics is one event of 150 Guests on `loadtest/guests.js`, held for 5 minutes. Each server result records the VM's "CPU Credits Remaining" from Azure, because throttling on this VM shows as lost clock ticks and never as steal (measured 2026-11-13). When the credits run low, Ukasha may deallocate and start the VM, which gave about 117 of the 120 initial credits Microsoft documents. Since 2026-12-06 the VM stays deallocated between uses, and an agent asks before starting it; a run on a server that is already up needs no ask (hb §13.4).
- App runs use a bench event of 200 published photos, uploaded through the real path, with one sub-event that starts an hour before `bench/setup.mjs` makes the event and runs 14 days, the most spec §4.17 allows (D-88). Home shows the album and the camera opens only while a sub-event is live, so a future sub-event would show neither. One live sub-event keeps Home in the same state on every run, and no Realtime change arrives during a measured transition. Once less than 2 days are left, `setup.mjs` makes the next numbered bench event with 200 fresh uploads, and the run scripts refuse an event that ends within 3 hours, so no run sees the status change (corrected 2026-12-06 at S-32's build; the read-back's "every sub-event in the future" showed the pre-event view).
- The bench build is a release build with app id `me.momentlens.app.bench`, chosen by an `APP_VARIANT` setting in `apps/mobile/app.config.ts`. S-33 adds its test id to the same setting.
- Each Android result records the phone's build fingerprint and the app's ART compile state, and the harness compiles the app the same way before each cold start. A monthly Pixel update or background compilation otherwise changes cold start with no change to the app.
- iOS runs on the simulator of the Xcode that `scripts/doctor.mjs` pins, 26.x with the iOS 26.5 runtime on 2026-12-06. Its numbers are recorded as indicative and never gate. macOS 27, Xcode 27 and SDK 58 move together in S-34, after v1.
- Messages lost, in D-188's live-update metrics, is not measured. `loadtest/guests.js` counts the messages a phone received, and a photo can change after it publishes, so the expected count needs per-photo tracking in `loadtest/lib/phone.js`. No slice owns that yet (2026-12-06).
- CI fails only when the JS bundle grows more than 10% over the newest committed result. API microbenchmarks report in the job summary and never fail.
- v1 is the commit on `main` that S-32's PR becomes. A follow-up PR, `S-32: v1 baseline results`, commits the run made on that commit, and that commit is tagged `v1`. The Redmi Note 10 Pro was unavailable on 2026-12-06, so the Pixel 7 Pro and the simulator run first. The Redmi's results for the v1 commit are added when it returns, and the Phase 7 gate does not sign until they exist.
**Why.** D-188 named the transitions and the fixed load nowhere, and its 10% rule compares noise unless every run holds the same conditions. Rebase and merge rewrites commit hashes, so a run made before the merge records a commit that `main` never holds.
**Rejected.** Steal time as the throttling signal, which never shows on this VM. Updating the Mac to macOS 27 before the baseline: Apple supports Xcode 26.6 on macOS 26 only, so it forces Xcode 27 and the iOS 27 SDK, which changes the app's native code before v1 and leaves S-34 no run from before its upgrade. Failing CI on microbenchmark times, which vary between GitHub's runners. Waiting for the Redmi before building.
**Cost.** The Phase 7 gate waits for the Redmi. Each server run spends VM credits and dev uptime, and a restart takes the dev server down for a few minutes. An API slowdown shows in CI as a report, not a failed check. iOS has no gating number until S-34.
**Reopen if.** A start after deallocation stops granting initial credits, or GitHub's runners prove steady enough to gate on microbenchmark times.
**Amended (see D-199).** The Mac moved to macOS 27.2.1 and Xcode 27.2 on 2026-12-07. S-34 compares iOS with the v1 result, and `scripts/doctor.mjs` pins Xcode 27 from S-34 on.

### D-197: Who owns a slice for D-195, what CI's database runs, and what the hook asks before
**Decision.** Amends D-195. Ukasha decided this on 2026-12-06, at S-32a's read-back.
- The developer who runs a slice's stages owns them for D-195, whatever the Owner letter in `docs/WorkSlices.md` says. The letter stays as it is: it names who takes the slice over later (D-188).
- CI's job `RLS and worker SQL, dev project` starts a throwaway Postgres on the runner from the image the server runs, applies every migration, and adds a committed `auth.uid()` shim that reads the claims the way Supabase Auth's own function does. A test of the shim itself runs first, because a wrong `auth.uid()` lets every negative test pass. The job starts no Auth container and no Realtime. A committed Node stand-in serves the Auth endpoints the tests call, admin users, password sign-in and the JWKS, and writes `auth.users` as Auth's own login, so every RLS test runs but the Realtime delivery test. Ukasha chose the stand-in on 2026-12-07, at S-32a's build, because about 140 of the 180 tests make their accounts through Auth.
- The tests that need real Realtime or R2, `r2-bucket.test.ts` among them, stay out of CI. The developer runs them through the tunnel (hb §13.4) before a slice that touches them merges, and the readiness record's Verification row names the run.
- The hook in `.claude/settings.json` asks before starting the VM and before any force push, the two commands root `AGENTS.md` has required a yes for since 2026-12-06. A command on a running server, `supabase db push` and `gh pr merge` need no ask.
- The slice skill's build stage takes a fourth package, `repo`, for CI, scripts, infra and docs outside `apps/api`, `apps/mobile` and `worker`.
**Why.** D-195 named four commands for the hook a day before root `AGENTS.md` dropped the ask for three of them. A Postgres-only container cannot run the tests that create users through Auth or listen on Realtime, and Ukasha chose its faster start over running the server's Auth and Realtime containers. Owner letters were set on 2026-12-05 for later handover while Ukasha builds alone.
**Rejected.** The server's db, auth and realtime containers in CI, which run every test but add image pulls to each run. A read-only R2 token as a CI secret. Changing a slice's Owner letter when Ukasha runs it.
**Cost.** CI checks the database and the API's token check against a stand-in, not GoTrue. A regression in GoTrue's own behaviour, Realtime delivery or bucket privacy shows up only in the tunnel run, and only when the developer runs it. The stand-in serves only what auth-js calls from the tests, so a test that calls a new Auth endpoint fails in CI until the stand-in serves it.
**Reopen if.** A regression in an Auth or Realtime test reaches `main`, the shim and the server's `auth.uid()` disagree, or the stand-in and GoTrue answer a test differently.

### D-198: The test app, the screen catalog and what the smoke flow covers
**Decision.** Amends D-189. Ukasha decided this on 2026-12-07, at S-33's read-back.
- `APP_VARIANT=test` in `apps/mobile/app.config.ts` builds a development build with app id `me.momentlens.app.test`, scheme `momentlens-test` and no Firebase, as the bench variant has none. Metro serves it as it serves the real development build. The `android:test` and `ios:test` scripts in `apps/mobile/package.json` run `expo prebuild --clean` with the variant first, because a native folder left from another variant builds under that variant's id.
- Every control carries a `testID` named `<screen>.<control>`, such as `login.submit`. An ESLint rule fails a `Pressable`, `TextInput` or `Switch` without one, and the pieces in `components/ui/` pass it through. `bench/lib/ui.mjs` finds its tap points by `testID`. The names are an interface from S-33 on: S-37's checklists and the bench tap by them.
- The screen catalog opens any route in a fixed state from a link, `momentlens-test://catalog/<screen>?state=<state>&theme=<light or dark>`. Every route under `apps/mobile/src/app` has an entry, and a test fails on a route without one. The states are loading, empty, loaded, error and Do Not Publish on, each where the screen has it, once per role where the screen differs by role. Do Not Publish on shows the subject's view with the self-visible marker and another viewer's blurred view.
- Catalog data are fixtures served at the request layer of `apps/mobile/src/lib/api.ts` and parsed by the same `packages/shared-types` schemas as a real answer. Their timestamps come from a frozen clock, Realtime is off, any real network call throws, and images are bundled synthetic pictures with no real face and no URL. Each photo has a distinct image cache key in each state, so a cached picture from one state never shows in another (root invariant 2).
- The catalog compiles into development builds and the bench build, never into a build under the real app id. A test reads the exported real-id release bundle and fails if catalog code is in it.
- `e2e/capture.mjs` saves a screenshot and the tap-target sizes of each catalog entry from the Pixel and the iOS simulator, and flags a target under 48dp on Android or 44pt on iOS (hb §15). Frame times come only from the bench release build on the Pixel. Output goes to `.capture/`, which git ignores, and never to Sentry.
- One Maestro smoke flow, `e2e/smoke.yaml`, signs in, joins, takes a photo and waits for it in the album. `e2e/setup.mjs` makes a fresh event for each run, checks the Guest in as the Admin through the API (D-157) and deletes the event after the run, and deletes any event an earlier run left. Each platform has its own e2e Guest. The flow runs in full on the Pixel; the iOS simulator has no camera and skips capture (D-189). It runs on a developer's machine against the dev server, not in CI.
- hb §11.2's other flows, sign-up, a Do Not Publish face blurred for a second viewer, and photos held in the queue while location is denied, become rows in S-37's checklists, the privacy ones recorded (D-189).
**Why.** D-189 asked for a test app id and `testID`s without naming either. An agent building the Phase 10 redesign needs to see each screen in each state, and fixed data keep a screenshot the same from one day to the next. Frame times from a development build or the simulator measure nothing about a phone (D-196). "Development-only" as the S-33 row first worded it kept the catalog out of every release build, where frame times are taken.
**Rejected.** A release build for the test app, which needs a rebuild for each change an agent wants to see. Seeding TanStack Query's cache directly, which skips the schema parse and lets fixtures drift from the contract without a failure. A catalog for the five D-196 screens only. Building the second-viewer Do Not Publish flow in Maestro, which needs a real face and an accepted reference on every run.
**Cost.** A third install on the Pixel and the simulator. Fixtures for about 55 routes, the largest part of S-33. The bench build carries catalog code that the production app does not; CI's bundle metric measures the production bundle. Each smoke run needs the dev server and the worker running.
**Reopen if.** The catalog's fixtures fall out of step with the screens faster than slices update them, or Maestro runs prove too slow for S-34's before-and-after check.
**Amended (see D-204).** `android:test` and `ios:test` run `scripts/build-app.mjs`, which runs `expo prebuild --clean` only when the variant or the native code changed, and installs a saved build when neither did. `bench/ci.mjs` checks the exported bundle for catalog code, not a Jest test.

### D-200: Rulings from the review of 238 agent sessions
**Decision.** Amends D-117. Ukasha ruled on 2026-12-08, after four agents read every Claude Code session on the project from 2026-09-13 to 2026-12-08 and listed each correction, interrupt and mistake.
- **Review on a code owner's own PR.** It needs `/code-review` only when its description names one of the four human-read surfaces in root `AGENTS.md`. A code owner's PR that names none merges on green CI and a current readiness record, and its Review row reads `n/a: code owner's PR touches no human-read surface`. When a PR that needs the review carries a `/code-review ran` comment for a head with different changes, cleanup runs `/code-review` on the current head itself and posts the comment, instead of sending the slice back to the done stage. It stops only when the review finds a problem. A PR from anyone else still needs a code owner's approval.
- **Builds before the VM.** An agent runs native builds one at a time and checks that each one installed on its device before it asks to start the VM. Once the VM is started, it calls the API's `/health` every 15 seconds, for up to 3 minutes, and starts the tests when it answers.
- **The VM off in the gaps.** The agent deallocates the VM in the same reply that reports the last result that needed it, and whenever the next step that needs it is more than 10 minutes away. Deallocating needs no yes; starting still does.
- **Long commands go to the developer.** A command the agent expects to run longer than 10 minutes on the developer's machine, such as a native Release build or a Maestro bench round, stops the session: the agent writes `HANDOFF.md`, gives each command in its own block and ends. A command of 2 to 10 minutes runs in the background, and the agent waits for its one completion notice without polling.
- **Short stage replies.** Every slice stage ends its chat reply with the template in the slice skill: at most 150 words, or 250 for a read-back, with at most three questions. The read-back's full findings go to `.slices/<id>/readback.md`, and the teaching paragraph goes to the issue's Explanation section. The reply links to both instead of repeating them.
**Why.** The review found the cleanup stage stopped on a missing or stale `/code-review` 14 times, and Ukasha said to skip it every time; a review that is always skipped checks nothing. The VM billed with nothing using it in 13 cases, 8 of them only ending when Ukasha added "deallocate after". Native builds take 10 to 20 minutes on the 8 GB fanless Mac, and 54 commands held a session for 2 minutes or more. Agent replies ran to a median of 481 words, read-backs to 12,000 characters, and Ukasha had not read one slice's replies in full. The four human-read surfaces are where a mistake fails silently, so the review stays there.
**Rejected.** Dropping `/code-review` from every code owner's PR, which removes the second check from the surfaces D-68 names. A fixed wait of 2 to 3 minutes after the VM starts, which waits too long when it is up sooner. Keeping the VM up through a build in case a test needs it. Polling a long build from the session, where each check re-reads the whole conversation. Moving the teaching paragraph out of the slice altogether, which the viva still needs.
**Cost.** A code owner's PR that names no human-read surface reaches `main` with CI and the negative tests as its only checks, and a PR description that leaves out a surface skips a review it needed. Each VM restart costs a yes and about 3 minutes. A handoff ends the session, and the next one starts by re-reading `HANDOFF.md` and the card. The chat no longer carries the full read-back, so a developer who wants it opens the file.
**Reopen if.** A bug that `/code-review` would have caught reaches `main` through a code owner's PR that named no surface. Builds move off the developer's machine, or the VM gets an idle shutdown of its own.
### D-199: S-34 upgrades the whole stack, and agents read each dependency's docs at its pinned version
**Decision.** Amends D-188 and D-196. Ukasha decided this on 2026-12-07, at S-34's read-back.
- S-34 upgrades every tool and library in the repo to the newest version that has been out for two weeks, where the new version builds faster, runs faster, lasts longer in support, or is one a later slice needs. A version with none of these stays. It ships as one PR with a commit each for docs, repo, mobile, api and worker (D-195).
- The versions it moves to, as found on 2026-12-07: Expo SDK 58 with React Native 0.88 and every library SDK 58 pins, Node 26 LTS, pnpm 12, Python 3.14, postgres.js 4, OpenCV 5 and the newer minor and patch releases. OpenCV 5 stays only if `worker/bench/benchmark.py` shows no slowdown against 4.14.
- pnpm 12 pins Node through `devEngines.runtime` in the root `package.json` and installs that Node on every machine, so no developer installs Node by hand and `.nvmrc` goes.
- TypeScript 7, the native compiler, runs the typecheck under the package name `typescript-native`. ESLint, Jest and Expo keep TypeScript 6, because typescript-eslint accepts nothing above 6.0 on 2026-12-07. TypeScript 7 stays only if it typechecks faster.
- The app moves to React Native's strict TypeScript API in this slice, rather than setting the `react-native-legacy-deep-imports` opt-out that React Native removes after 0.89.
- Worker library upgrades land before S-26 calibrates, because the calibration records the OpenCV and onnxruntime versions it ran on (D-169).
- The metric set's "before" run for Android and CI is current `main` on the Pixel 7 Pro. For iOS it is the v1 result, because the Mac moved to Xcode 27.2 on 2026-12-07 and an SDK 57 build on the iOS 27 SDK lacks the scene life cycle iOS 27 requires.
- `docs/StackDocs.md` lists every direct dependency with its pinned version, the docs for that version, its migration guide and its `llms.txt` where one exists. `scripts/stackdocs.mjs` downloads those pages to `.stackdocs/`, which git ignores, so an agent that meets an error reads the docs for the version in use. `pnpm docs:check` fails when a dependency has no row or the row's major version differs from the pin.
- NativeWind 5 with Tailwind 4, the self-hosted Supabase images with Postgres 18, and Expo SDK 59 wait: the first two had only release candidates or no measured gain on 2026-12-07, and the Postgres move is a data migration on the VM.
**Why.** Ukasha asked for every dependency to move where a newer version helps, planned or not, before the program builds on the stack for six months. Doing it in one slice gives one before-and-after measurement, and doing it before S-26 keeps the calibration valid.
**Rejected.** One slice per upgrade, as D-188 first said, which repeats the native rebuild on three machines for each one. TypeScript 7 for every tool, which breaks typed linting. Staying on Node 24, which still has support until 2028 but leaves pnpm's runtime pin unused.
**Cost.** One large PR across five stages. B and C reinstall pnpm, and the VM runs `scripts/provision.sh` again. Two TypeScript compilers can disagree on a type. Every later upgrade updates its row in `docs/StackDocs.md`. S-26 waits for the worker stage.
**Reopen if.** TypeScript 7 or OpenCV 5 measures slower, or an upgraded library breaks a flow the smoke run and the tests cannot reach.

### D-201: No stable stack, and every slice leaves the app working
**Decision.** Supersedes D-190 and amends D-76, D-78 and D-188. Ukasha decided this on 2026-12-10, before the stable stack's slice started.
- The stable stack's slice, which Phase 7 listed after S-34, is dropped. The server runs one stack, the dev stack. Nothing builds `scripts/stage.sh`, release folders, `stable.momentlens.me`, a stable database, a stable app id or the encrypted switch backups.
- Every slice leaves the app working when it finishes. The done stage runs the slice's head on the Pixel or the iOS simulator and checks that the app opens and signs in, and the Definition of done records it as **Opens.** A slice that would leave the app unable to open until a later slice lands is split or reordered at its read-back.
- Each phase gate builds a `preview` APK from the gate's commit with `eas build --profile preview --platform android`. Its JavaScript is bundled in, so it opens without Metro, and it talks to the dev server. Its install link goes in the phase's issue, for anyone who wants to see the app.
- The demo runs on the dev stack. From the freeze on 16 May 2027 the server takes only S-84's fixes. S-85 loads the demo dataset into its own event through the real upload path (root invariant 1) and sets the `production` EAS environment to the dev server's values before it builds the demo APK.
**Why.** D-188 asked for a working version to show at every point. Ukasha meant that no slice leaves the team without a build that opens, not a second copy of the app kept apart from development. A teammate's development build opens only while a Metro server runs, so the gate's `preview` APK is what they install. The stable stack also needed a second set of Docker volumes and two release folders on a 32 GiB disk Ukasha does not want to grow.
**Rejected.** Keeping that slice for the demo alone, which builds the switch, the backups and a second database for one day of use. Git tags as the version to show, which still leave a teammate's phone with nothing that opens without Metro. A larger disk, which Azure bills every month whether the VM runs or not.
**Cost.** Nothing separates experiments from the version a reviewer sees: a broken `main` is what they get, which is what the **Opens.** row guards. Every done stage of a slice that changes the app, the API, the shared types or the schema needs a device run and the VM up for it. The server takes no experiments in the last three weeks before the demo.
**Amended (see D-213).** `scripts/server.mjs down` writes an encrypted Postgres and env/signing-key dump to R2 before deallocating the VM, and a worker startup sweep hard-deletes expired 14-day deleted events and unreferenced R2 objects.
**Reopen if.** A reviewer needs a frozen version while development changes under them, or the server gets the disk and RAM for two stacks.

### D-202: Platform rules from S-36's read-back
**Decision.** Amends D-112 and D-191. Ukasha decided this on 2026-12-10, answering S-36's read-back, and added: "i just want it to be look good. Not coded good."
- The platform rules S-36 writes into hb §15 govern outcomes: sizes, touch targets, safe areas, edge-to-edge drawing, back and dismiss gestures, text scaling, screen readers, contrast, reduced motion and transparency, and what the OS keeps. They do not make the custom components of D-191 copy UIKit or Material.
- Android rules come from developer.android.com for Android 17's behaviour with API 37 as the target, and from m3.material.io only for sizes, targets, accessibility and motion. Material 3 Expressive styling stays out, as D-191 rejected it.
- Type and spacing are one scale for both platforms. S-43 sets it by eye, with the same screen on the Pixel 7 Pro and the iOS simulator side by side at the same logical width, and fixes the Tailwind sizes that render 12.5% small on Android. A screen passes when the two look the same size to a person, not when the numbers match a guideline. Touch targets keep their floors, 44pt on iOS and 48dp on Android.
- With the system's reduce-motion setting on (Reduce Motion on iOS, Remove animations on Android), every transition becomes a crossfade of 150 ms or less and a Rive animation shows its end state. With Reduce Transparency or Increase Contrast on, glass and blur become an opaque surface from the tokens.
- Body text and buttons scale up to Android's 200% font scale and iOS's largest accessibility size. Bar titles and tab labels stop at the size the platform's own bars stop at. Text wraps rather than truncates.
- The app targets phones. hb §15 records what Android 17 does on a screen 600dp wide or more, where it ignores the portrait lock, and no tablet layout is built.
**Why.** D-191 made the controls one custom set for both platforms, so "follow each platform's guideline" no longer said what to check. Ukasha wants the app judged by how it looks on the two phones. D-112 set iOS body text to 17 and Android's to 16, and with the 12.5% Tailwind fault Android text and controls render smaller than iOS. The reduced-motion and reduced-transparency settings are ones both platforms ask apps to honour, and D-191 gave no path for them.
**Rejected.** D-112's per-platform type scale, kept for Android's Material numbers, which leaves Android looking smaller beside iOS. Copying the Material 3 Expressive pages, which D-191 rejected. A tablet layout, which no slice owns and no demo device needs.
**Cost.** D-112 rejected one set of sizes as "foreign on at least one" platform. That risk returns, and the side-by-side check is the guard. Every S-45 component and S-46 transition needs a reduced path and a test for it. Dense screens such as Manage need layout work at the largest text size.
**Reopen if.** A screen at one scale reads wrong on one platform in the side-by-side check, or a teammate's Android phone shows text noticeably smaller or larger than the Pixel at the same settings.

### D-203: What the delta audit covers, where its output goes, and who checks it
**Decision.** Amends D-188 for S-39. Ukasha decided this on 2026-12-21, answering S-39's read-back with "go".
- The audit covers the code merged since the November audit's baseline, `3669b8c` of 2026-11-04: Phases 5 to 7 and S-38's tool fixes, not Phases 5 and 6 alone. S-34's stack upgrade and S-33's screen catalog are part of it.
- Its output is GitHub issues: one for each finding S-40 fixes, one with a checklist for each S-41 area, and one listing the screens S-54 fixes by hb §15 rule. The run's briefs, rules, bookkeeping script and synthesis are committed under `audits/2026-12-delta/`. Thread reports and scratch stay in `.slices/audit/`.
- Every finding routed to S-40 gets a second check by an Opus skeptic before its issue is filed. Other findings get none.
- A November finding is open unless its skeptic marked it wrong. Each re-check gives it one status: fixed (with the commit), still open, owned by a later slice, overtaken by a decision, or not reproducible.
**Why.** `.slices/` is ignored by git and exists only in Ukasha's clone, but S-40, S-41 and S-54 read this audit's output, and S-83 runs it again with Owner C. S-33 and S-34 merged after S-32 set v1, so without this they would wait for S-83 in May 2027. D-188 allows Sonnet only for inventory and measurement, so November's Sonnet skeptics cannot be reused.
**Rejected.** Issues only, with the run's files left in one clone. A skeptic for every thread, which about doubles the Opus runs. No skeptic, which sends privacy findings to S-40 unchecked.
**Cost.** A new top-level folder, `audits/`, and its line in root `AGENTS.md`. About 15 to 30 issues. About three extra Opus runs.
**Reopen if.** The issue count passes 40, which says findings should be grouped further before filing.

### D-204: Builds, captures, CI and the load test get faster, and `scripts/` keeps every script
**Decision.** Amends D-198 on how the test app is built. Ukasha approved this on 2026-12-22.
- `scripts/build-app.mjs` builds all three app variants. It installs a saved build of `real` or `test` when nothing native changed, and generates `android/` or `ios/` again only when the variant or the native code changed (hb §13.1).
- ccache is an optional tool on a Mac. `pnpm check:machine` warns when it is missing and never fails on it.
- CI runs its checks as parallel jobs, and a pull request skips a check none of its files can affect (hb §11.5). A push to `main` runs everything. The required check `Lint, typecheck, test, build` waits for every job but the RLS one, so it now covers the worker, the e2e scripts' tests and the bundle as well.
- The release bundle is exported once in CI, by `bench/ci.mjs`, which checks both its size and that it holds no catalog code. `bundle.test.ts` is gone.
- CI installs the worker's packages with `uv`, through `astral-sh/setup-uv` pinned by commit.
- `scripts/doc.mjs` stays, because agents ran it 542 times between 20 November and 22 December. It prints a long answer in parts under the size an agent's shell tool cuts at, and a brief trims a long `docs/ARCHITECTURE.md` section to the bullets and rows that name the slice or a decision it cites, listing the rest by name. `doc for <file>` says which rules govern a file.
- `loadtest/` gains a stress mode beside the ladder: `node loadtest/run-stress.mjs --phones 25000`, with 5% of the phones uploading photos of faces. It climbs past failures and reports how many phones each part held. S-61 rents the machines for it and S-82 runs it at 25,000 (D-192), because one laptop holds about 3,000 phones.
- One test account stands for ten phones, one in each of ten events, so no event passes 150 Guests. The run uploads at most 2,000 photos unless told otherwise, and `loadtest/cleanup.mjs` deletes them.
- The photos are 40 from WIDER FACE. They show real people, so they stay out of git and go only to the dev bucket.
- The app tells `e2e/capture.mjs` when a catalog screen has drawn, with one log line that names the screen and the route in focus. The script waits for that line and for the picture to stop changing, never a fixed time, and a run fails when a screen opened another route, when two states of a screen look the same without their entry saying so, or when a screen's buttons sit in different places in light and dark. A screen that fails one of the last two checks is captured once more before it is reported. While the catalog is on, the root Stack does not animate and a failed request is retried with no wait.
- On Android a small program run with `app_process` as the `shell` user reads the tree and the picture, in place of `uiautomator dump` and `screencap`. It uses `UiAutomation` constructors that Android hides from apps, so the script keeps the two commands as its fallback.
- My Media has photos in the catalog, one in each state of the upload queue. `use-queue.ts` reads them only while the catalog is on.
**Why.** The old `android:test` and `ios:test` deleted the generated folder and compiled everything on every run, 10 to 20 minutes, even when only JavaScript had changed, which a development build loads from Metro anyway. On the M1 on 2026-12-22, `android:test` in a new worktree took 4 min 33 s with an empty ccache and 35 s with a full one, and 1.3 s when the saved build matched.
**Rejected.** Expo's `buildCacheProvider`, which does the same lookup but runs only after the native folder has been generated, and whose fingerprint does not see a pnpm patch. Reusing a saved `bench` build with new JavaScript put into it, which would measure an app no build made.
**Cost.** Up to 12 saved builds on disk. A native input that the hash does not know about would install an old build; `--rebuild` is the way out.
**Amended (see D-218).** S-61's machines for the 25,000-phone run exist from 5 May 2027 at the earliest.
**Reopen if.** A saved build is installed after a native change.

### D-205: Scripts do a slice's routine steps, and its two agents go
**Decision.** Supersedes D-150 and D-151, and amends D-107. Ukasha approved this on 2026-12-23, from an audit of how agents spend tokens on this project.
- `scripts/slice.mjs` does the git and GitHub steps that every stage of `/slice` repeats: finding the issue, checking out the branch, replacing one section of the issue, opening the PR, posting the ledger, checking the readiness record, merging and tidying up. The skill keeps only what needs judgement.
- The script never answers for a person. It stops when a human read has no named reader, when a PR lacks its approval or its `/code-review` comment, and when a readiness row is missing, not met or stale. It never force-pushes and never deploys.
- `slice-auditor` and `slice-verifier` are deleted, with their Codex copies and the delegation guide. The verifier's list of what each invariant's violation looks like is `stages/checks.md`, which the build and done stages follow.
- `scripts/server.mjs` runs everything on the dev server: its VM, deploys, logs, migrations, read-only SQL and the SSH tunnel (hb §13.4). Only `up` starts the server. The hook asks before it, and the script refuses while a native build runs.
- `scripts/phone.mjs` reads and drives a connected Android phone one step at a time, as text, and opens, photographs and reads the log of a booted simulator. Maestro still runs whole journeys, and `e2e/capture.mjs` every screen.
- The hook in `.claude/settings.json` sets `onFailure` to `block`, so a command does not run when the hook cannot start. `pnpm check:machine` asks for Claude Code 2.1.295, the first version that reads that setting.
**Why.** Over 140 sessions from 18 November to 22 December 2026, 1,426 of 8,824 model calls, and 16% of the cost, went to git, `gh` and issue steps that never vary. The cleanup stage alone averaged 29 calls. Another 465 calls ran `ssh`, `az` and tunnel commands, and 411 ran `adb` and `simctl`, mostly the same few lines each time. The two agents had not run once since October, and in 30 sessions an agent opened the verifier's file only to read its list. On 2026-12-22 the hook failed to start because the app could not find `node`, and Claude Code ran the command without asking.
**Rejected.** A shell script, which the Windows machines cannot run. An MCP server, whose tool definitions load in every session. Keeping the two agents in case a later model makes delegation pay, because nothing had used them in two months and both had to match a Codex copy.
**Cost.** A change to how a slice ships is now a change to a script with tests, not a sentence in a skill. A missing `node` blocks every shell command in Claude Code until PATH is fixed.
**Reopen if.** The script stops a slice that should have gone on more than once, or the average number of model calls per stage has not fallen after the first five slices: 34 for a read-back, 50 for a schema, 95 for a build, 60 for a done stage and 29 for a cleanup before this change.

### D-206: A rule has one home, and the log says why
**Decision.** Amends D-80. A rule's text lives in one place, the spec, `docs/ARCHITECTURE.md` or the handbook. From this entry on, a log entry says in one or two sentences what was chosen, then why, what was rejected, and which section holds the rule. `doc.mjs decide`, `amend` and `set` write to the docs. Ukasha approved this on 2026-12-23, from the audit behind D-205.
**Why.** Decision paragraphs were half of the log's 445,000 characters, and they repeated rules the other docs hold. 109 of 204 entries carried later amendments, so an agent that read the entry read an old rule and then its corrections. Editing the docs by hand took 487 model calls and 6.7% of the cost over 140 sessions: finding the line, taking the next number, adding the line in the older entry, and rerunning the gate.
**Rejected.** Rewriting the 205 older entries, which costs a review of each for text that changes nothing. Moving the docs into a database or YAML: an agent sees the same text through `doc.mjs` either way, and people lose readable diffs. Splitting the files, since no agent opens a whole one. A gate that fails when a section cites an amended decision, because most such citations are still right; `decide` and `amend` print them for the writer to read instead.
**Rule.** hb §18.7.
**Cost.** A new decision changes two files, the log and the section with the rule. The log no longer reads as a full record by itself for entries after this one.
**Reopen if.** An agent follows a rule from the wrong section because the log only pointed to it, twice.

### D-207: The API signs R2 links itself and remembers a checked token
**Decision.** Amends D-105 and D-109. The API builds presigned R2 URLs with `node:crypto` in `apps/api/src/lib/presign.ts`, and a token that passed `getClaims` is remembered under its SHA-256 until its own expiry. The AWS SDK stays for HEAD and DELETE, and its presigner stays as a development dependency that a test compares every link with. Ukasha approved shipping both on 2026-12-23, from the performance audit.
**Why.** An album page signs 50 links. The SDK took 6 ms of the API's one thread for them and this takes 0.3 ms. On the M1 Mac one process answered 487 album opens a second with both changes, 146 without the signer and 433 without the remembered tokens. Checking a token's signature again was over a third of the CPU of a small request.
**Rejected.** Keeping the SDK's presigner in the request path, at the cost above. Remembering refused tokens too: a refusal can come from a passing fault, and nothing would check that token again.
**Rule.** hb §7, and `apps/api/AGENTS.md` for the token.
**Cost.** The team owns 80 lines of signing code. A signing key taken out of Auth's JWKS stops new tokens at once and remembered ones when they expire, within the hour a sign-out already takes (D-109).
**Reopen if.** R2 refuses a link the SDK's presigner would have made, or a session has to end before its token expires.

### D-208: The phone uploads two photos at a time
**Decision.** Amends D-146. The one upload runner moves two photos at a time instead of one, oldest first, for the signed-in account. This is the parallel upload that S-58 owns, shipped ahead of the rest of that slice. Ukasha approved shipping it on 2026-12-23, from the performance audit.
**Why.** Most of an upload is waiting for the network. On a Pixel 7 Pro on home Wi-Fi, a burst of five took 17.5 to 17.8 s from the first shutter to the last tile with one at a time, and 11.6 to 14.2 s with two, against the same server.
**Rejected.** One at a time, which spec §4.8.3 chose so that most of a session stays cancelable. With two, all but two still are.
**Rule.** spec §4.8.3 and arch §4.3.
**Cost.** Two photos can be decoded at the same moment, which was measured on the Pixel 7 Pro only. Two photos are past cancelling instead of one. The runner has to keep two copies of one photo apart itself, before the server knows either.
**Reopen if.** A phone runs out of memory while it prepares two photos, or a venue's network finishes two slower than one after the other.

### D-209: Photos land on the server's disk first, and a copier sends them to R2
**Decision.** Amends D-57, D-103 and D-123, from S-60's build on. The phone uploads a photo's two files to the server in Dubai, the worker reads and writes there, and a separate program, the copier, sends every file on to R2. When the disk fills, or copying falls behind or stops, uploads go straight to R2. `processed_at` may then be set once every file is on the disk or in R2 (root invariant 1). Covers, profile photos, reference photos and video stay on R2. Ukasha approved the plan on 2026-12-23.
**Why.** R2 is far from the server. A Pixel 7 Pro on home Wi-Fi, one app build, two runs within six minutes on 2026-12-23: one photo took 7.3 s from shutter to album through R2 and 3.2 s through the server's disk, and a burst of five took 14.8 s and 9.6 s, medians. That test had no copier, no load and no faces in the photos.
**Rejected.** An Azure storage account in Dubai, which costs credits. Keeping uploads on R2 and only the worker's files near, which leaves the phone's slow upload and the thumbnail's slow first load. Recording each file's place in the database, a second record that can disagree with the disk.
**Rule.** `docs/WorkSlices.md`, S-60's notes, until S-60 is built. Its PR then moves the rule to arch §3, arch §5, arch §7 and hb §7, and rewrites root invariant 1.
**Cost.** Until the copy finishes, one copy of a photo exists, and a dead disk loses it. Thumbnail links to the server fail while the API restarts. Every photo leaves Azure once on its way to R2, which counts toward the 100 GB a month that Azure gives free.
**Reopen if.** S-60's server run fails one of the three limits in its notes. The work is then dropped, and R2 stays the only store.

### D-210: SCRFD-500M at two sizes and EdgeFace-Base replace buffalo_l
**Decision.** Amends D-92, from S-86's build on. The worker finds faces with SCRFD-500M, run once at 640 pixels and once at 1600, and recognises them with EdgeFace-Base. It lands before S-26 calibrates. Ukasha decided this on 2026-12-23, from the performance audit.
**Why.** On the server, against `buffalo_l`: 84.4% of the faces in the 17 wedding photos found instead of 65.3%, 131 ms a photo for detection instead of 167, and 12.2 ms a face for recognition instead of 76.6. EdgeFace-Base scored 99.2% on CFP-FP and 93.8% on CPLFW, where the ResNet-50 scored 99.2% and 94.2%. Ten photos through the whole worker took 8.6 s instead of 11.3, and a set of crowd photos 9.8 s instead of 23.2. Both hid the same Do Not Publish people in the same photos.
**Rejected.** SCRFD-10G at the same two sizes: 95.0% found, at 1,242 ms a photo. YuNet at three sizes: 94.8% found, with 107 false boxes against 19. LVFace-T, which scored lower on both public sets. The new detector alone: more faces with the slow recogniser made crowd photos slower, 30.6 s.
**Rule.** arch §5 and arch §6, which S-86 updates in its own PR.
**Cost.** Old and new face vectors do not compare, so every photo and reference on the dev project is processed again. On the two people the audit could label, the lowest same-person score was 0.392 and the highest score between strangers 0.378, a thin gap that S-26 has to measure. Both models allow non-commercial use only, as `buffalo_l` does.
**Reopen if.** S-26's photos show a missed face or a missed match that `buffalo_l` gets right.

### D-211: Leaving Capture waits for the photo, and Android uploads outlast 90 seconds without signal
**Decision.** Amends D-153 and D-158. Back and Close in the Viewfinder wait up to 3 seconds for a photo the shutter has accepted. On Android, background upload protection that is already running lasts 90 seconds after the phone goes offline instead of ending at once. iOS does not change. Ukasha approved both on 2026-12-24, at S-41's plan.
**Why.** Closing the Viewfinder unbinds the camera, which then drops a photo it has not handed over, and nothing told the person (MomentLens/app#301). One offline report ended protection, so a short loss of signal in the background left the rest of the photos waiting until the app was opened.
**Rejected.** Leaving at once and saying the photo was lost, which still loses it. Keeping protection for as long as the phone is offline, which holds a wake lock and a notification for hours at a venue with no signal. The same 90 seconds on iOS, where the system gives a background task about 30.
**Rule.** spec §4.7, spec §4.8.3 and arch §4.3.
**Cost.** Back can take up to 3 seconds right after the shutter. The upload notification stays up to 90 seconds longer on a phone with no signal.
**Reopen if.** Testers find Back slow on the Redmi, or photos still wait after a longer loss of signal at a rehearsal.

### D-212: S-40 privacy and storage integrity rulings
**Decision.** Amends D-69, D-103, D-122, D-171, D-176, D-178 and D-179. Ukasha approved S-40's privacy and storage rulings on 2026-12-26: a face matching two Do Not Publish subjects blurs in every file, hides from Find My Photos, People and Recognized Faces, and writes no subject variant without an unshared face; worker keys carry a 12-hex attempt token; every presigned PUT signs `If-None-Match: *` and the worker checks SHA-256 against `content_hash`; the worker writes every photo thumbnail; blur shrinks to 4 cells.
**Why.** The December 2026 audit found five privacy holes (#303, #304, #305, #307 and 8-cell blur re-identification): a spoofed or lookalike reference could unblur or locate a Do Not Publish subject, a stale worker could overwrite a live versioned file, a 15-minute PUT URL could swap bytes after publishing, an unchecked client thumbnail was published for face-free photos, and 8-cell blur kept identifying detail.
**Rejected.** Writing a subject variant for a shared-only face (shows a false self-visible badge and wastes two R2 writes), clearing `matched_subject_id` on shared faces (pushes them into Unknown clusters), removing `thumbnailUploadUrl` in a schema stage now (wider cross-package churn for S-40), and keeping #306 in S-40 instead of S-86 (1,242 ms vs 131 ms per photo, D-210).
**Rule.** spec §4.11.4.1, spec §4.11.4.2, spec §4.11.4.5, spec §4.13, arch §3, arch §4.1, arch §4.3, arch §5, arch:media, arch:face and arch:dnp_subject.
**Cost.** A person whose face matches two Do Not Publish subjects sees it blurred and cannot find that photo in Find My Photos. Pre-S-40 app builds cannot upload after the API deploys because R2 refuses PUTs without `If-None-Match: *`. One unused 8 KB client thumbnail upload stays per photo until a later cleanup. Existing blurred dev photos keep 8 cells until S-26's wipe (D-180) or manual rebuild. `main`'s worker cannot publish some photos once the migration is in a database, so S-40's worker stays deployed there until the merge. Ukasha accepted one risk at the done stage: completion deletes a 0-byte object by key, so a delete that stalls until the phone has uploaded again and finished removes the good file.
**Reopen if.** Honest sibling collisions make shared-face hiding disruptive in testing, or removing the unused client thumbnail upload becomes worthwhile alongside S-60 part 2.

### D-213: S-41 hardening, retention, cover blur, and quality rulings
**Decision.** Amends D-105, D-110, D-115, D-161, D-165, D-170 and D-201. Ukasha ruled on 2026-12-26 ("Fix all. Not some.") that S-41 ships every remaining audit and backlog fix: cover blur, 14-day startup retention and R2 orphan sweeps, 600 px thumbnails and 2048 px display files, expo-secure-store, per-IP failed-lookup and per-account write rate limits, 40/1/10 MB upload caps, JPEG decode timeouts, 0.01 min blur size, server consent on join/reference/DNP, Admin-only Unknown filter, 5-min QR future cap, and server.mjs down encrypted backups.
**Why.** The December 2026 audit (#297, #298, #308 to #314) and backlog found open security, reliability, privacy, and polish gaps across every area: unblurred faces on invite covers, missing backups and retention deletion, unthrottled invite/auth endpoints, unbounded image decodes, small Android tap targets, and unencrypted session storage. Ukasha chose to close all of them in S-41 rather than deferring items to later phases.
**Rejected.** Deferring #297 tap targets, cover blur, 14-day retention deletion, 600 px thumbnails and 2048 px display files, `expo-secure-store`, stdlib `/health`, and list pagination to Phase 10 or later slices. Plain per-IP rate limits on every endpoint, which would lock out guests sharing venue Wi-Fi. Nightly cron jobs on a VM that stays deallocated most of the day.
**Rule.** spec §5.1, hb §13.3.2, hb §15, arch §2, arch §5, arch §7, and `docs/WorkSlices.md` Phase 9.
**Cost.** Adding `expo-secure-store` and updating Android permissions and backup rules requires one native dev-build reinstall across all three machines. Larger 600 px thumbnails and 2048 px display files add one R2 object per photo and slightly more worker time per upload. Running S-41 across a 6-PR stack adds review and CI time before the Phase 9 gate.
**Amended (see D-214).** Nothing backs up the server. `server.mjs down` only deallocates the VM.
**Amended (see D-227).** One address may sign in or sign up 300 times a minute, not 60.
**Reopen if.** The 600 px / 2048 px files push worker or storage budgets past Phase 11 targets, or `expo-secure-store` introduces a startup latency regression on Android.

### D-214: No server backups
**Decision.** Amends D-213. Ukasha ruled on 2026-12-28 ("I don't want backups. Never."), at S-41's done stage. Nothing backs up the server's database, job queue, env files or signing keys. The backup script, the `backup-key` command and the `--no-backup` flag are removed, and `server.mjs down` only deallocates the VM.
**Why.** Ukasha does not want them. No backup had run: S-41 wrote the code and never used it on the server, so R2 holds none to delete.
**Rejected.** Encrypted dumps to R2 from `server.mjs down`, which D-213 added. Nightly dumps, which would never run on a VM that is off at night.
**Rule.** hb §13.4 and arch §7.
**Cost.** A lost or damaged VM disk loses every account, event, membership, face reference and signing key, with no way back. Azure holds no snapshot. Photo files stay in R2, but without the database nothing says whose they are. The server would be set up again with `scripts/provision.sh` and an empty database.
**Reopen if.** Ukasha asks for backups.

### D-215: The redesign and app performance run after distributed compute
**Decision.** Amends D-68, D-79, D-124, D-188 and D-191. Ukasha decided this on 2026-12-29. The redesign (was Phase 10) becomes Phase 15 and app performance (was Phase 11) becomes Phase 16, both after distributed compute. The audit and demo buffer (was Phase 15) becomes Phase 17. A new Phase 10 holds the two slices the server work needs, S-55 and S-57. Phases 12 to 14 keep their numbers and no phase is numbered 11. S-71, S-72 and S-75 build on today's screens and no longer wait for the redesign.
**Why.** The app works, and what looks bad is mostly on Android: small touch targets, padding and margins, and system confirmation menus that look older than Android 12. Ukasha counts 2 or 3 screens that need a redesign on both platforms, and wants to do that work once the app has an art direction. The November candidates in `.slices/designs/redesign` did not give one.
**Rejected.** Keeping the redesign first, which holds video behind four screen slices that wait on a direction nobody has. Moving S-55 and S-57 with the redesign, which blocks S-66 and S-78. Renumbering Phases 12 to 14 to close the gap at 11, which changes what their numbers mean in older entries, issues and PRs.
**Rule.** none in the spec or the handbook. The phases, their order and each slice's dependencies are in `docs/WorkSlices.md`.
**Cost.** The video controls and the player are built with today's components and restyled in Phase 15. Screen findings the December audit routed to S-43, S-45, S-46 and S-50 to S-54 wait until then. On today's dates Phase 14 ends at the 16 May 2027 freeze, which leaves Phases 15 and 16 no weeks until Ukasha sets a start date.
**Reopen if.** S-71, S-72 or S-75 cannot be built on today's screens without rewriting one, or Phase 14 closes with too little time left for Phase 15 before the freeze.

### D-216: The change feed counts per event, and Realtime only wakes it
**Decision.** Amends D-148, D-185 and D-192. Every change to an album photo takes the next number from a locked row of its event, and `GET /events/{eventId}/changes?since=` answers under the album's viewer rules. The `media` listener and the `photo_unpublished` broadcast stay until S-66, only to wake the phone. A Photographer may see the event-wide number. Ukasha decided this on 2026-12-29, at S-57's read-back.
**Why.** Realtime sends no row for a photo that was taken down, so a feed without the broadcast would leave it on open phones. A plain sequence can commit 42 before 41, and a phone that read 42 would never hear of 41.
**Rejected.** The number as a column on `event`: every photo would wake the `event` listener on every phone, and the worker would lock the photo before the event while a delete locks them the other way round. One public broadcast for every change: it wakes a Photographer for other people's photos, and Broadcast closed all 150 channels in the November load run. A second counter for each Photographer, to hide how busy the album is.
**Rule.** arch §1 and spec §4.9.
**Cost.** One published photo still costs each open phone up to one small feed request, and one more 30 seconds after a burst, because Realtime can drop the last message. Changes to one event's photos commit one after another. An album filtered by person, Unknown face or uploader still loads again while it is on screen.
**Amended (see D-223).** The `media` listener and the `photo_unpublished` broadcast stay until S-67, for builds from before S-66.
**Reopen if.** The load test shows the feed's P95 over 300 ms with 150 phones in one event, or S-66 ships.

### D-217: The server's disk is a 64 GiB Premium SSD, on trial
**Decision.** Amends D-165. Ukasha changed the VM's disk on 2026-12-30 from a 32 GiB Standard SSD to a 64 GiB Premium SSD, tier P6, and goes back if it uses student credits. S-60's build chooses how much of it photos may use, for speed. No limit set for the 32 GiB disk binds it.
**Why.** S-60 puts every photo on this disk first (D-209), so its speed and size now matter. D-165 sized the disk for a server whose media lived in R2 alone.
**Rejected.** Fixing the size of the photo space now, before anyone has measured the free space on the new disk.
**Rule.** arch §7 and hb §13.3.2.
**Cost.** Azure's public list price in UAE North on 2026-12-30 is US$11.14 a month for a P6 disk against US$2.88 for the old E4, charged while the VM is off too. Whether the student subscription gives it free is not confirmed. Azure cannot shrink a disk, so going back means a 64 GiB Standard SSD (E6, US$5.76 a month) or a new 32 GiB disk with the server set up again or its data moved.
**Reopen if.** The subscription's cost page shows the disk using credits.

### D-218: No rented server until a month before the demo
**Decision.** Amends D-192, D-194 and D-204. Nobody rents a server before 5 May 2027, one month before the demo's tentative date, and no other slice waits on one. The rewrite and every other slice planned for speed stay. S-62 picks the stack on the dev server and keeps each version it measures as a commit. S-61 and S-82 move to Phase 17, where rented machines run those commits and `2e61ebb`, today's Express API, side by side. Ukasha decided this on 2026-12-31, at S-61's read-back.
**Why.** Rented servers cost real money, and the student subscription cannot supply them: it allows 6 cores in a region, and the dev server holds 4 of Dubai's. An old commit runs the same in May as today, so its numbers can wait.
**Rejected.** Dropping S-62, S-65 and S-67 because Bun measured 17%, under D-192's 20%. Ukasha keeps the rewrite. Renting now, inside D-194's $30 a month.
**Rule.** none in the spec or the handbook. The phases and each slice's dependencies are in `docs/WorkSlices.md`.
**Cost.** The dev server has 4 burstable cores shared with Postgres, so S-62 can pick a stack that an 8-core server would rank lower, and nobody learns that until the rewrite has merged. The Phase III document, due on 15 April, has no 8-core or 25,000-user number. S-61 and S-82 have 11 days before the 16 May freeze.
**Amended (see D-219).** Each version is kept as a tag, `ab/<version>`, not as a commit.
**Reopen if.** The demo's date moves, or the May comparison shows the new API slower than `2e61ebb`.

### D-219: S-62 compares five versions on a scorecard
**Decision.** Amends D-164, D-192 and D-218. S-62 compares five versions of the API in place of D-192's full grid, on six calls in place of five. A version is judged on a scorecard, not on one number: work done, time taken, resources, scaling, room to improve and cost, after gates for correct answers and for failures. Ukasha decided this on 2026-12-31, at S-62's read-back.
**Why.** The full grid needs about 82 minutes of runs, and the server's CPU credits last about 65. D-218 removed the 20% line and left no rule for a winner. Every phone asks the change feed after each photo (D-216), and D-192's list is older than it. A pilot on the Mac put Hono on Bun 20% under Express on Bun in the API's CPU, so the frameworks stay in.
**Rejected.** API CPU alone as the measure: Postgres uses about four times as much, and a fast version can still handle a failure badly. The fastest version by any margin, which can mean rewriting every route for a gain inside the noise. The full grid with the VM restarted halfway, because a fresh start is not the same machine state.
**Rule.** none in the spec or the handbook. The gates, the scorecard and the rule for a winner are in `docs/WorkSlices.md`, S-62's notes.
**Cost.** Hono and Elysia on the slower runtime have the Mac's numbers only. A close result needs Ukasha's ruling.
**Amended (see D-220).** Six versions, 24 short rounds in place of three, two runs (API alone and whole server), and new rules for noise and for each heading.
**Reopen if.** May's 8-core run ranks the versions in another order.

### D-220: S-62 measures the API alone and the whole server
**Decision.** Amends D-219. S-62 times each version twice: the API alone, against a fake Postgres that replays recorded answers, and then the whole server with real Postgres. All versions stay up and take short turns in random order for 24 rounds, and today's API runs twice to show the noise. A sixth version keeps the photo counts instead of recounting them. Ukasha decided this on 2026-12-31.
**Why.** Checks on the Mac on 2026-12-31 found three faults in D-219's method. The same version timed twice differed by up to 14% in one round, so three rounds cannot show a 10% gain. One API process at full speed used about 4 cores with Postgres, and the dev server has 4, so its top speed there would be Postgres's. Requests a second from one process and CPU for each request are the same fact, counted under two headings. Keeping the counts saved about 18% of the whole server's CPU for a request, where dropping the framework saved about 3%.
**Rejected.** The API on the Mac with the database on the server: 47 ms a trip and 10 connections cap it near 100 requests a second. Fake data inside the API, which skips the Postgres client and so cannot compare Bun's. The API alone as the only measure: a stack 10% cheaper there is about 2% cheaper for the server.
**Rule.** none in the spec or the handbook. The gates, the two runs, the scorecard and the rule for a winner are in `docs/WorkSlices.md`, S-62's notes.
**Cost.** The team owns a small fake Postgres that speaks its protocol. The kept counts ship in a slice of their own if they win, because they need a migration.
**Amended (see D-221).** Express on Bun won. S-65 moves the runtime and keeps the framework.
**Reopen if.** May's 8-core run ranks the versions in another order.

### D-221: The API stays on Express and moves to Bun
**Decision.** Amends D-220. S-65 keeps Express and postgres.js and moves the API's runtime from Node to Bun 1.5.0. Express on Bun won S-62's comparison on the dev server on 2026-12-31 by the rule Ukasha set in D-220. S-65 rewrites no route for Hono or Elysia.
**Why.** Against today's API, Express on Bun used 12% less CPU for a request across the API and Postgres, and 21% less memory, and it lost no heading. Hono and Elysia on Bun used the same CPU as Express on Bun, and their 6 to 8% less memory is under the 10% a heading needs. All six versions passed every gate.
**Rejected.** Hono or Elysia: a rewrite of every route for no measured gain on the server. Bun's Postgres client: 11% less API CPU, but 4% for the whole server, and its errors carry no stack. The Mac's ranking, which put both frameworks 13 to 14% ahead in API CPU.
**Rule.** none in the spec or the handbook until S-65 changes the runtime. The numbers are in `docs/Benchmarks.md`, section 3.7.
**Cost.** The API's packages and its error reports now have to work on Bun, and provision, deploy and CI have to install it.
**Reopen if.** May's 8-core run ranks the versions in another order (D-218).

### D-222: S-65 merges by itself, and a script compares the two runtimes
**Decision.** Amends D-192. S-65 and S-66 each merge to `main` when their own checks pass, in place of one branch that waits for the parity gate. S-65 runs every API test file and the RLS suite on Bun as well as Node, and a script in it sends every GET route to the same commit on both runtimes, as each role, and fails on any difference. That script replaces the week of replayed requests. S-67 keeps the removal of Realtime and the two SELECT policies. Ukasha decided this on 2027-01-01, at S-65's read-back.
**Why.** One branch made sense for a rewrite of every route, and D-221 left only a change of runtime. S-66 depends on S-65, whose issue closes only on a merge. The replay had no source: the API logs a route's pattern and never the path or the user, and the answer depends on the user. On the Mac on 2027-01-01, all 52 API test files gave the same result on Node and on Bun.
**Rejected.** Holding S-65, S-66 and S-67 on one branch, which leaves S-66 unable to start and rebases onto every fix. Logging paths and users for a week, which the API avoids on purpose. Moving every test to Bun's runner now, which means rewriting `scripts/mutate.mjs` and `scripts/verify-files.mjs`.
**Rule.** none in the spec or the handbook. The slices are in `docs/WorkSlices.md`, and S-65's build updates hb §11.5 and hb §13.3.
**Cost.** `main` runs Bun before the live sockets exist, and going back takes a revert and a run of `scripts/provision.sh`. API tests must pass on two runners, about 11 s more in CI and a second RLS run. The comparison uses seeded data, so it misses odd data from real use.
**Amended (see D-223).** S-66 switches the app to the sockets, and S-67 only removes Realtime.
**Reopen if.** The API on Bun fails on the server in a way the tests and the comparison did not show.

### D-223: Live sockets share the API's port, and the app switches in S-66
**Decision.** Amends D-192, D-216 and D-222. The API's sockets listen on its own port through the `ws` package. S-66 moves the app to them, and Realtime, its two policies and the `photo_unpublished` broadcast run until S-67 removes them. The API picks each socket's topic from the caller's membership, and a message to a phone carries the change number and no id. A/B step 4 has pass marks, in S-66's notes, and also raises the number of phones until each side breaks. Ukasha decided this on 2027-01-01, at S-66's read-back.
**Why.** `ws` worked on Bun and on Node, where Jest runs, so one set of tests covers both. S-66's and S-67's rows both claimed the app's switch. With Realtime still running, going back is one revert. A phone that names no topic cannot ask for the wrong one.
**Rejected.** `Bun.serve` on a second port: 1.4 KB a socket against about 11 KB in one run on the Mac, but Jest on Node cannot run it. Switching the app in S-67, which puts the sockets' first real use and Realtime's removal in one slice. Raising Realtime's limits for the comparison, because the app has only ever had the defaults (D-163).
**Rule.** none in the spec or the handbook until S-66 builds it. The pass marks are in `docs/WorkSlices.md`, S-66's notes.
**Cost.** One new dependency. On Bun, `ws` loads Bun's own copy, so the tests on Node check the package and the tests on Bun check what the server runs. At 25,000 sockets the memory gap is about 240 MB. The dev server runs both kinds of live update until S-67.
**Amended (see D-224).** The runs are 1,000 to 14,000 phones on the sockets alone, with no new Realtime run.
**Amended (see D-227).** A `changes` message also carries the longest time the phone may wait before it asks the feed.
**Reopen if.** The sockets miss a pass mark, or May's 8-core run is short of memory for them.

### D-224: S-66 tests the sockets at 1,000 to 14,000 phones
**Decision.** Amends D-223. A/B step 4 runs the live sockets at 1,000, 3,000, 6,000, 10,000 and 14,000 phones, and runs Realtime no more. The 1,000 run holds the pass marks, in S-66's notes, and the larger four are recorded. The Mac's connection limits are raised just before the runs. Ukasha decided this on 2027-01-01, at S-66's schema stage.
**Why.** Realtime's side is already measured: on 2026-12-23 it stopped at 200 connections and delivered with a P95 of 508 ms and 497 ms (`docs/Benchmarks.md` section 4.1). On its default limits the Mac stops at about 3,000 phones, which would report the Mac's ceiling as the sockets'.
**Rejected.** 150 phones on each side at one photo rate, the closer comparison, which spends a run on Realtime, removed in S-67. Raising phones until something breaks, with no fixed counts, which gives no numbers to compare between runs.
**Rule.** none in the spec or the handbook. The counts, the pass marks and the Mac's limits are in `docs/WorkSlices.md`, S-66's notes.
**Cost.** The sockets are compared with a number from another day and another load. 14,000 phones is an estimate from memory use, about 4.6 GB of the Mac's 8, so the larger runs may measure the Mac or the home router.
**Reopen if.** The 1,000 run misses a pass mark, or the Mac breaks before the server does.

### D-225: 150 Guests stays until larger events are measured
**Decision.** Amends D-33. The cap stays at 150 active Guests while S-67 removes Realtime. S-88 then tests 1,000 and 2,000 Guests in one event. If both runs pass, the cap becomes 2,000. If either fails, it becomes 500. Ukasha decided this on 2027-01-01, at S-67's read-back: "Test it with 1000, and then 2000. If any of them fails then drop to 500."
**Why.** The cap was 500 until D-33 cut it to fit Realtime's connection limit, and that limit goes with Realtime. The live sockets held 8,400 phones on 2027-01-01, but never more than 150 in one event (`docs/Benchmarks.md` section 4.5). One published photo wakes every open phone in its event, and each then asks the API what changed, so the cost of a photo grows with the size of its event.
**Rejected.** Raising the cap inside S-67, which puts a product change in a removal and ships a number nobody measured. Keeping 150 for good, whose reason is gone. Removing the cap, which leaves one event free to take the whole server.
**Rule.** spec §4.17. S-88's pass marks are in `docs/WorkSlices.md`, S-88's notes.
**Cost.** One more session on the dev server, and a load test that can fill one event past 150.
**Amended (see D-226).** The second run is 1,500 Guests, not 2,000, and the cap becomes 1,500 when both runs pass. If only 1,000 passes, it is 1,000. The marks stay.
**Reopen if.** 1,000 passes and 2,000 fails, which this rule answers with 500 although 1,000 was measured.

### D-226: One event holds at most 1,500 Guests
**Decision.** Amends D-33, D-102, D-142, D-143, D-144, D-148 and D-225. The most Guests one event holds becomes 1,500 `active` Guests, in place of 150. S-88 fills one event with 1,000 and then 1,500 Guests, in place of 1,000 and 2,000. D-225's marks stay. If 1,000 passes and 1,500 fails, the cap is 1,000, and if 1,000 fails it is 500. Ukasha set the number on 2027-01-02, as S-88 started: "update the docs to use 1500 as maximum number of guests in one event." The fallback to 1,000 came at the read-back.
**Why.** The 150 came from Realtime's 200 connections, which S-67 removed (D-33, D-225). 1,500 is also under the roughly 1,850 connections at which the home network stopped in S-66 (`docs/Benchmarks.md` section 4.5), so the largest run can connect directly. A count that passed is a better fallback than one below it.
**Rejected.** 2,000, D-225's upper count, whose run has to send its live connections over SSH with a script that was never in git. Falling to 500 after 1,000 has passed.
**Rule.** spec §4.17 and arch:membership. S-88's runs are in `docs/WorkSlices.md`, S-88's notes.
**Cost.** One published photo wakes up to 1,500 phones at once, and nobody has measured that.
**Reopen if.** A run misses a mark.

### D-227: Phones in a large event wait before they ask, and one address gets 300 sign-ins a minute
**Decision.** Amends D-213 and D-223. With each change number the API sends the longest time a phone may wait before it asks the feed. It grows with the phones open in the event, to about 3 s at 1,500 and 0.3 s at 150, and each phone waits a random part of it. One address may sign in or sign up 300 times a minute, in place of 60. Ukasha decided both on 2027-01-02, at S-88's read-back.
**Why.** One photo wakes every phone in the event, and they all ask at once. The API's top speed on the dev server was 1,498 requests a second (`docs/Benchmarks.md` section 3.7), so 1,500 phones would wait about a second. At 60 a minute, 1,500 Guests on one venue's Wi-Fi need about 25 minutes to sign up.
**Rejected.** Running the load test without the wait, which was expected to miss the 300 ms mark. The same wait in every event, which slows small ones for nothing. Spreading the messages on the server, which counts against the delivery mark.
**Rule.** arch §1, arch §7 and hb §13.3.
**Cost.** A photo can show up to about 3 s later in a full event. Someone guessing passwords from one address gets five times as many tries.
**Reopen if.** S-88's runs still miss the API mark, or someone guesses passwords against the live server.

### D-228: The cloud GPU is picked on the whole job, and Colab's login is tested on the server
**Decision.** Amends D-193 and D-194. S-68 picks Modal or Colab by the time and the cost of the whole job, from the server's request to the last blurred file in R2, not by one stage. It tests Colab's login on the dev server. Ukasha decided both on 2027-01-02, at S-68's read-back: "Select the one which is faster and efficient end-to-end. Not just in one thing."
**Why.** A provider can start fast and still finish last, if its links to R2 or its encoder are slow. The server has to start the GPU itself, because no laptop is on during an event, so the login has to last there.
**Rejected.** Modal by default, with Colab only if Modal fails. Testing the login in a container on the Mac, which keeps the credential off the server but does not show that Google accepts it from Azure.
**Rule.** none in the spec or the handbook. The three timings and the tie rule are in `docs/WorkSlices.md`, S-68's notes.
**Cost.** Colab gets the same full set of runs as Modal. A Google credential sits on the server during the test, and for good if Colab wins.
**Reopen if.** Colab wins and its login cannot be limited to an account that holds nothing else.

## Open items that are not decisions yet

These are not settled and should not be treated as though they are.

- **Similarity thresholds.** Not measured; the plan and the table are `docs/ARCHITECTURE.md` §6, which holds provisional values until S-26's calibration (D-182). Shipping an example number is how the blur silently fails in a demo.
- **Whether the standby actually works.** D-79 defines it. It is not real until `scripts/provision.sh` has run against a real VM on one of the three credits. Half a day in Phase 17.
- **The FYP deadlines.** D-188 plans to the Phase II, Phase III and Phase IV dates and the 16 May 2027 freeze, all tentative on 2026-12-04. When the department confirms them, move the plan's dates with them.
- **When the redesign starts.** D-215 runs it after Phase 14, which ends at the 16 May 2027 freeze on today's dates. Ukasha still has to set its latest start date, and whether D-188's order of what to protect when time runs short, which puts the redesign above video, compute and the rewrite, still holds.
- **The judge-device plan in D-61.** Written down as a decision, not yet rehearsed. It is not real until the build is installed on the actual devices and someone has joined an event on them.
- **How the standby carries the database.** The database lives on the server's disk (D-163), so a swap to D-79's standby has to move it. Settle it before the Phase 17 rehearsal, which has to move it too.
- **Which cloud GPU runs video.** S-68 picks Modal or Colab by the time and cost of the whole job (D-228), and Colab needs its CLI login to last on the dev server.
- **How long the CPU takes to encode HEVC.** D-193's estimate of 1 to 2 minutes per 1080p version is unmeasured. S-68 measures it.
