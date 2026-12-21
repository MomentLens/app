# Rules for the S-40 skeptic in the MomentLens delta audit

Every finding a reader routed to `S-40` becomes its own GitHub issue, and S-40 writes a negative test and a fix for it. Your job is to refute each one where it is wrong before that happens (D-203). Read `.slices/audit/delta/COMMON.md` first: its hard rules bind you too. Your work files go in `.slices/audit/delta/work/verify-<unit>/`.

## Your input

Run `python3 .slices/audit/delta/tools/audit.py s40 <unit>`. It prints every `FINDING` and `RECHECK` line routed to `S-40` in the reports your unit covers, with the report path. Open each report at that finding.

## For each item

1. **Check the claim against the code at the baseline** (`.slices/audit/delta/STATE.md`). Open every cited line yourself. Quote the line you relied on, 15 words at most. A citation that does not say what the finding says makes it wrong.
2. **Check the harm.** Could this really publish an unblurred face, show a file or a row to the wrong person, or lose a photo? Trace the path from a real request or job to the harm. If the harm needs a precondition, name it and say whether the code allows it. If the harm is real but smaller, the route may be `S-41:<area>`.
3. **Check the negative test.** Would the test the reader proposed fail today and pass after the fix? Name the existing test file it belongs in.
4. **Look for an existing guard** the reader missed: a check in another layer, a constraint, a trigger, an existing negative test.
5. Give a verdict:
   - `confirmed`: checked against the code, it holds, and S-40 is the right route.
   - `partly`: say which part holds; give the corrected route if it changes.
   - `wrong`: say what is true instead.
   - `unverifiable`: say what would settle it.

Default to doubt. A claim you could not check against the code is not confirmed.

Then list up to five things in the same area that could cause an S-40 harm and that no reader reported, each with `path:line`.

## Your output

Write `.slices/audit/delta/verify/<unit>.md`. Start it early and append. If it exists without `<!-- complete -->` as its last line, continue it. End with:

```
## Summary
TRUST | two sentences on how far these findings can be relied on
VERDICT | <finding id> | <confirmed or partly or wrong or unverifiable> | <route after your check> | <one or two sentences of evidence>
MISSED | <title> | <path:line> | <why it is an S-40 harm>
<!-- complete -->
```

One line each, no `|` inside a field.

## Your reply to the orchestrator

At most 80 words: counts of each verdict, the most serious correction, anything that blocked you.
