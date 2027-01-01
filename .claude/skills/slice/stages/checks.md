# What verify.mjs cannot check

The build and done stages both do this after `scripts/verify.mjs`, on the diff as it stands: committed, uncommitted and new files.

1. **Negative tests.** Every negative test the card names exists and ran. A passing suite does not show that a named test ran, and a skipped test did not run. A check reported unavailable did not pass.
2. **The diff.** Read every changed file against the base: `git diff <base>...HEAD`, `git diff HEAD` and `git ls-files --others --exclude-standard`. For each invariant number on the card, look for its violation. Read the invariant's wording in root `AGENTS.md` when something looks wrong.
   - 1: `processed_at` set outside `worker/`, or before the job's last write to R2
   - 2: a key the worker writes without `variant_version`; an app image cache key that is not the one the serving endpoint returned
   - 3: a URL built from the bucket name or the R2 host; a request field that names the subject or the file to serve
   - 4: a `face` or `dnp_subject` filter applied when writing, or a read not keyed to `req.user`
   - 5: `express.raw`, `multer`, `busboy`, `sharp`, `jimp`, `req.pipe`, or a body limit over 1 MB in `apps/api`. `express.json()` for pre-flight's small JSON is fine
   - 6: a worker path that writes a file without loading the photo's `manual_blur_region` rows
   - 7: a digest over the thumbnail, or over bytes before Stage 1 finished
   - 8: Do Not Publish activation, or deleting a reference, without the accepted-reference check
   - 9: a resize at any size but the 4096px guard, or a branch on role in the upload pipeline
   - 10: a detector call reachable from `reprocess`
   - 11: a loop over pairs or subsets of subjects
   - 12: an upload key built outside the API's one key function, or a derived key built in `apps/api`
   - 13: serving `upload_thumb_key` without reading the public thumbnail column, or a write to a key that already exists
   - 14: any `create policy` in `public`, a function there granted to `anon` or `authenticated`, a table of ours added to a publication, or `supabase.from(` in `apps/mobile`
3. **Human-read surfaces.** List which of the five the diff touches, with file and line, for the PR description: an RLS policy, the image-serving authorization check, the upload queue's state machine, auth or invite-token handling, the live socket's subscribe check. Never write "none" before every changed file has been read.
