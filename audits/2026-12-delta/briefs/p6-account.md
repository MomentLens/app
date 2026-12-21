# Brief: p6-account (code thread)

Line kinds: `FINDING`, `INVARIANT`, `SURFACE`, `QUESTION`.

## Slices

S-29 (Do Not Publish activation and references), S-30 (My Media delete and Move to Local Only).

Find each slice's code with `git log 3669b8c..<baseline> --grep '<id>' --name-only --format='%h %s'` and its spec with `node scripts/doc.mjs slice <id>` (read the card's ids, not the whole brief, when it is large). Its GitHub issue holds the card and readiness record: `gh issue list --state all --search '<id> in:title'`, then `gh issue view <n>` (reading is allowed).

## Invariants and surfaces you must report on

Invariants 8, 10. Surface: the upload queue state machine where S-30 touches it.

For each, write one `INVARIANT` or `SURFACE` line: the file and line that enforces it, and the negative test that would fail if it broke, or `none`. Read the enforcing code from the angle that breaks it: for invariant 4, as the subject; for invariant 3, as a non-member and as a removed member; for invariant 1, as a job that fails halfway.

## What to check

Activation blocked with zero accepted references, per event; the last reference undeletable while the flag is on; turning the flag off and on; reprocess after activation compares stored embeddings; My Media delete removes every variant and the row; Move to Local Only with an upload in flight, offline, and with the app killed; a delete racing with a `face_process` job.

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
