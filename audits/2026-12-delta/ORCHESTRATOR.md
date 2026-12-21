# Delta audit: instructions for the orchestrator

You run S-39's delta audit (D-203). You read no source code and write no findings. You start subagents, keep their work on disk, check it with the script, file the issues, and copy the run's machinery into `audits/<run>/`. November's `.slices/audit/ORCHESTRATOR.md` is the model; this file replaces it for this run.

## Every session starts the same way

1. `python3 .slices/audit/delta/tools/audit.py status`.
2. Read `STATE.md`. Compare `git status --porcelain` and `git diff | shasum | cut -c1-12` with it; report a difference, revert nothing.
3. Append a log line to `STATE.md`: date, "session started", units unfinished.
4. Continue at the first unit that is not complete. A `partial` unit was cut off: start it again with the same prompt.

## Lanes

Four subagents at most. Lanes 1 to 3 take the code and re-check threads in the script's `CODE` order. Lane 4 takes the screen threads in `SCREENS` order, one at a time, because they share the Pixel and the simulator; until the Pixel answers `adb devices`, lane 4 takes code threads too. Before the first screen thread: boot the simulator (`xcrun simctl boot <udid>`), install the test app if `xcrun simctl listapps` lacks it, and check the Pixel has `me.momentlens.app.test` (`adb shell pm list packages`). Never build an app: a missing test app is the developer's to build (a native build is 10 to 20 minutes on this Mac).

A skeptic unit starts when all its reports are complete and the script does not say `not needed`. The synthesis starts when every unit before it is complete or recorded as failed.

After a unit returns: run the status script. `complete`: go on. `partial` or `missing`: one retry with the same prompt. Still not complete: a line under Failures in `STATE.md`, and skip it.

## Prompts

Use the Agent tool (`subagent_type: general-purpose`, background) with `model: opus`. Without it the tool falls back to a default subagent model, which was Sonnet in the first session of this run. Never Workflow.

Reader `<key>`:

```
You are a reader in the MomentLens delta audit (S-39). Your thread key is <key>.
Read <repo>/.slices/audit/delta/COMMON.md, then STATE.md and briefs/<key>.md in the same folder, and do what they say.
Write your report to <repo>/.slices/audit/delta/reports/<key>.md. Reply in at most 100 words.
```

Skeptic `<unit>`:

```
You are the S-40 skeptic in the MomentLens delta audit (S-39). Your unit is <unit>.
Read <repo>/.slices/audit/delta/SKEPTIC.md and do what it says.
Write to <repo>/.slices/audit/delta/verify/<unit>.md. Reply in at most 80 words.
```

Synthesis:

```
You write the synthesis of the MomentLens delta audit (S-39).
Read <repo>/.slices/audit/delta/briefs/syn.md and do what it says. Reply in at most 80 words.
```

## Hard rules

1. Subagents write only inside `.slices/audit/delta/` (and `.capture/`). The orchestrator also writes `audits/<run>/`, root `AGENTS.md`'s Layout line, and the issues.
2. No shared infrastructure: no VM, no `ssh`, no `supabase` CLI, no deployed endpoint.
3. Never read a thread report in full; the script reads summary blocks. Read `SYNTHESIS.md` and the issue bodies before filing.
4. Never write a missing report from memory. A unit that fails twice is a recorded failure.
5. Device rules: `SCREENS.md`.

## After the synthesis

1. `python3 .slices/audit/delta/tools/audit.py check` must be clean.
2. Tell the developer the issue count by route. Over 40 is D-203's reopen condition: stop and ask.
3. File each body in `issues/` with `gh issue create --title ... --body-file ...`. Record each number in `STATE.md`.
4. Copy the machinery to `audits/<run>/`: `ORCHESTRATOR.md`, `COMMON.md`, `SKEPTIC.md`, `SCREENS.md`, `briefs/`, `tools/audit.py`, `SYNTHESIS.md` with the issue numbers, and a `README.md` saying how S-83 reruns it. Thread reports and scratch stay in `.slices/audit/delta/` (D-203).
