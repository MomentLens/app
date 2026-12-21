# Delta audit, December 2026

S-39's audit of commit `1fb9874` against November's baseline `3669b8c`, run on 2026-12-21 and 22 under D-203. `SYNTHESIS.md` has the result and links the issues it filed. The other files are what ran it, kept so that S-83 can run it again.

| File | Holds |
|---|---|
| `SYNTHESIS.md` | results: invariants, routing, questions, what was not checked |
| `ORCHESTRATOR.md` | how the main session starts agents, resumes and files issues |
| `COMMON.md` | rules, routes, statuses and report format for every reader |
| `SKEPTIC.md` | how findings bound for S-40 get a second check |
| `SCREENS.md` | how a screen thread drives the phone and the simulator |
| `briefs/` | one per thread, and `syn.md` for the synthesis |
| `tools/audit.py` | progress, the skeptic's list, the index and the citation check |

The thread reports are not in the repository (D-203). They stay in `.slices/audit/delta/` on the machine that ran the audit. An issue or the synthesis cites their finding ids, such as `p5-detect-01`.

## Running it again (S-83)

1. Copy this folder to a new one under `.slices/audit/`, which git ignores. Leave `SYNTHESIS.md` behind: `audit.py status` would read it as a finished run. Replace `.slices/audit/delta/` and `<repo>` in the copied files with the new paths.
2. Write `STATE.md` there. It needs the line `` Baseline: `<commit>` ``, which the script reads, and sections for the devices, the settings, failures and a dated log.
3. Rewrite the briefs for what has merged since `1fb9874`, and change the thread names in `tools/audit.py` to match. The re-check threads then take this audit's issues instead of November's findings. Remove this run's facts from `briefs/syn.md`.
4. Follow `ORCHESTRATOR.md`.

## What to do differently

- Pass `model: opus` on every agent. The first five readers ran on Sonnet because it was left out.
- Connect the Redmi before the screen threads. No Android fail in this run was confirmed on a second phone.
- Keep the Pixel unlocked. It locked during the settings thread, whose Android rules then came from code.
- Check that the test app is in front before every tap (`SCREENS.md`). One thread's taps reached another app.
