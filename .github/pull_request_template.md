<!-- Review evidence for one PR. The explanation, the card and the ledger are in the slice's issue: link it and repeat none of them (D-149). Fill every section. Write "none" rather than deleting one. A slice's PR titles start with its id: "S-12: <slice name>" for one PR, "S-12: schema", "S-12: api" in a stack. -->

**Slice:** S-XX, issue #
**Shape:** one PR, Closes #<issue> (D-195). Or, for a stack: <position, such as 2 of 4>, based on `<the branch below, or main>`. The bottom PR of a stack also says: Closes #<issue>. A read-back doc-fix PR says Part of #<issue> instead, and the lowest code PR holds Closes.

## Where to look
<!-- Two or three lines on what in this diff needs a reviewer's eyes first. Not a list of every file. -->

## Human-read surfaces
<!-- Any RLS policy, the image-serving authorization check, the upload queue state machine, auth or invite-token handling (D-68), the live socket's subscribe check (D-223), each with the file and lines where it changes. The code owners read each one. Or "none". -->

## Tests
<!-- The negative tests added, and the scripts/verify.mjs table for this branch. -->

## On a device
<!-- The phone and what was checked on it, or why it was not needed. For screens, which were built from a design image and which were improvised. -->

## Shared infrastructure
<!-- Migrations pushed to the dev project, and branches deployed to the dev server, with whether main is back on it (Handbook §13.4). Or "none". -->
