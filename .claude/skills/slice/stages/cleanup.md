## 6. Cleanup

In a fresh session, once the slice is reviewed. There is no `start` for this stage.

1. Run `node scripts/slice.mjs cleanup <id>`, in the background, because it waits for CI. It checks the readiness record, fills the two ready-to-merge rows, merges with Rebase and merge (a stack from the top down), confirms the issue closed, posts the evidence, brings `main` up to date and deletes what reached it. `--plan` shows all of that without doing it.
2. When it stops, it names the row, PR or check it waits on. Never edit the readiness record to get past it, and never merge by hand.
   - **A readiness row is missing, not met or stale**: the slice goes back to the done stage, or needs an exception only Ukasha can record in the issue.
   - **A code owner's PR names a human-read surface and has no `/code-review ran` comment for its current changes**: run `/code-review` on it now and post the comment as `stages/done.md` words it. Stop and say what it found only if it found a problem (D-200).
   - **It asks who read a human-read surface**: ask the developer, and pass the answer with `--read-by <login>`. Never answer for them.
   - **GitHub cannot rebase a PR**: follow Handbook §12's conflict steps.
3. If it ends with a deploy command, the merged code is not on the dev server yet. Run it if the server is up. If it is down, say so and leave it: the next session that starts the server deploys first (Handbook §13.4).
4. If something came up that the team should read, write it in `ledger-cleanup.md` before the run that merges. Reply with what was kept and why, and what the developer still has to do.
