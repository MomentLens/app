# Brief: p5-render (code thread)

Line kinds: `FINDING`, `INVARIANT`, `SURFACE`, `QUESTION`.

## Slices

S-21, S-19a, S-25, S-22a: the N+1 files, versioned keys, regeneration, delete.

Find each slice's code with `git log 3669b8c..<baseline> --grep '<id>' --name-only --format='%h %s'` and its spec with `node scripts/doc.mjs slice <id>` (read the card's ids, not the whole brief, when it is large). Its GitHub issue holds the card and readiness record: `gh issue list --state all --search '<id> in:title'`, then `gh issue view <n>` (reading is allowed).

## Invariants and surfaces you must report on

Invariants 1, 2, 6, 10, 11, 12, 13.

For each, write one `INVARIANT` or `SURFACE` line: the file and line that enforces it, and the negative test that would fail if it broke, or `none`. Read the enforcing code from the angle that breaks it: for invariant 4, as the subject; for invariant 3, as a non-member and as a removed member; for invariant 1, as a job that fails halfway.

## What to check

`processed_at` written last after every R2 write, on every job kind and every retry; `variant_version` bumped before each regeneration including the first, and in every key the worker writes including blurred thumbnails; a late or retried job overwriting a newer file (November sys-worker-02 and -03); stored blur regions applied on `face_process`, `reprocess` and `blur_region`; old variants deleted only after the new row is visible; photo delete removes every variant; one key builder per family (API upload keys, worker derived keys).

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
