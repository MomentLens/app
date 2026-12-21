# Brief: p5-detect (code thread)

Line kinds: `FINDING`, `INVARIANT`, `SURFACE`, `QUESTION`.

## Slices

S-18, S-20, S-26 (open, #135): `face_process`, `reference_process`, references per event.

Find each slice's code with `git log 3669b8c..<baseline> --grep '<id>' --name-only --format='%h %s'` and its spec with `node scripts/doc.mjs slice <id>` (read the card's ids, not the whole brief, when it is large). Its GitHub issue holds the card and readiness record: `gh issue list --state all --search '<id> in:title'`, then `gh issue view <n>` (reading is allowed).

## Invariants and surfaces you must report on

Invariants 8, 10. Report S-26's state and the thresholds' provenance without values.

For each, write one `INVARIANT` or `SURFACE` line: the file and line that enforces it, and the negative test that would fail if it broke, or `none`. Read the enforcing code from the angle that breaks it: for invariant 4, as the subject; for invariant 3, as a non-member and as a removed member; for invariant 1, as a job that fails halfway.

## What to check

Detection scale and the crowd-detection miss already routed to S-40 by its row (do not re-find it; cite it). One face per accepted reference; up to 5 references per event (S-20); what happens to Do Not Publish when a reference is deleted or rejected; matching against references of the right event only (`face_reference.event_id`, D-129, D-141); embeddings stored once and never recomputed on reprocess.

Then, for every endpoint, job or flow in these slices, the seven edge-case categories:

1. Roles: Admin, Guest, Photographer, pending, blocked, removed, non-member (spec §4.2, D-73).
2. A Do Not Publish subject against every other viewer.
3. Offline, retry, the app killed mid-action, a job retried after a crash (D-123).
4. Two devices or two people on one row at once.
5. Zero, one, the cap, the cap plus one.
6. Time: windows, expiry, clocks, ordering.
7. Realtime arriving mid-action.

And spec §5.1 to §5.6 for every error path (`node scripts/doc.mjs spec §5.4 §5.5` first).

A negative test that exists but tests from the wrong angle (another viewer, a happy path with a mocked guard) does not count as coverage. Say so.
