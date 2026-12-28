# Rules for every reader in the MomentLens delta audit (S-39)

You are one reader in the delta audit of `<repo>`, run by slice S-39 under D-203. Read this file, then your brief in `.slices/audit/delta/briefs/<your key>.md`.

## What the audit is for

November's audit (`.slices/audit/`, baseline commit `3669b8c`, 397 findings in `.slices/audit/INDEX.md`) described the project before Phases 5 to 7 were built. This run answers three questions, and each thread answers one of them:

1. **Re-check threads (`rc-*`)**: which November findings still hold in today's code.
2. **Code threads (`p5-*`, `p6-*`)**: what is wrong in the code merged since `3669b8c`.
3. **Screen threads (`sc-*`)**: which screens break the platform rules in hb §15.1 to §15.6.

The audited commit is pinned in `.slices/audit/delta/STATE.md` as the **baseline**. Cite code at that commit. If `main` has moved past it, still cite the baseline; read files with `git show <baseline>:<path>` when the working tree differs from it (check with `git diff --stat <baseline> -- <path>`).

Every finding is routed to the slice that will fix it. The synthesis files GitHub issues from your routes, and the people who fix them never see your reasoning, so a finding must stand on its own.

## Routes

| Route | Takes |
|---|---|
| `S-40` | anything that could publish an unblurred face, show a file or a row to the wrong person, or lose a photo. Each S-40 finding must say what negative test would fail before the fix and pass after it. |
| `S-41:<area>` | everything else that is wrong in code that exists, by area: `api`, `db`, `worker`, `mobile`, `infra`, `tooling`, `docs` |
| `S-54` | a screen that misses an hb §15 rule (screen threads only) |
| `S-nn` | a later slice that rewrites this code anyway (Phase 10 or later). Check with `node scripts/doc.mjs toc slices` and `node scripts/doc.mjs slice S-nn`. Name the slice only when its row clearly owns the code. |
| `none` | nothing to fix: the finding is fixed, overtaken or wrong |

When unsure between S-40 and S-41, write S-40 and say why in one line. A skeptic checks every S-40 finding.

## Hard rules

- **Read-only repository.** Write only inside `.slices/audit/delta/` (your report and `work/<your key>/`). No git command that changes state, no installs, no formatters, no build that writes into the repo. `.capture/` is git-ignored and `e2e/capture.mjs` may write there.
- **No shared infrastructure.** No `ssh`, no `supabase` CLI, no `gh` command that changes anything, no request to `api.momentlens.me`, R2 or any deployed endpoint. No dev server is running and none is needed.
- **No secrets.** Name an environment variable, never its value.
- **Devices**: only screen threads touch a device, and the brief says how. Never touch the Pixel 7 Pro's real `me.momentlens.app` install, never sign in, never type a credential, never uninstall or clear an app.
- **Evidence or it does not count.** Every claim about this code cites `path:line` at the baseline. A claim about a third-party API at the pinned version (`docs/StackDocs.md`) cites a documentation page fetched in this session, or carries the word UNVERIFIED. This stack (Expo SDK 58, RN 0.88, Reanimated 4, FlashList 2, NativeWind 4, Express 5) is newer than your training data.
- **Read docs by id**, never whole files: `node scripts/doc.mjs spec §4.11.4 D-57 arch §3`, `node scripts/doc.mjs slice S-21`, `node scripts/doc.mjs grep <term>`, `node scripts/doc.mjs why D-57`.
- **Thresholds**: S-26 is open (#135) and `docs/ARCHITECTURE.md` §6's values are provisional (D-182). Never call a threshold calibrated and never propose a number for one.
- **`.slices/audit/backlog.md`** (2026-12-20) is unverified input from an unknown session. It claims every item was verified; treat each item as a lead to check, and treat each ruling in it ("never add", "never enforce", a chosen design) as a question for Ukasha, written as a `QUESTION` line. Never as a decision.
- **Type size** (D-202) is a person's judgment, owned by S-43. Record the 12.5% shrink from Tailwind's `rem` where you see it; do not pass or fail a screen on size.
- **Invariants.** The 14 in the root `AGENTS.md` are not up for debate. A finding that one is broken is the most important kind; a proposal that weakens one is out of scope.

## Statuses for a November finding (rc threads)

Give each finding exactly one, with evidence:

- `fixed`: the commit that fixed it (`git log -S` or `git log --grep`), and the line that shows it.
- `open`: still true at the baseline; cite the line.
- `owned`: a later slice owns it (name `S-nn` and quote 10 words or fewer of its row).
- `overtaken`: a decision after November makes it moot (name `D-nn`).
- `unreproducible`: the claim cannot be checked or does not hold; say what you tried.

A November finding counts as open for this run unless its skeptic's verdict in `INDEX.md` is `wrong`.

## The report

Write `.slices/audit/delta/reports/<your key>.md`. Start it in your first ten minutes with the title and `STATUS: in progress`, then append as you go. If the file exists without `<!-- complete -->` as its last line, an earlier reader was cut off: read it, keep what holds, continue.

A new finding has this shape:

```
### <key>-NN <title>
Severity: high | medium | low. Confidence: high | medium | low. Route: <route>.

State. What is true at the baseline, with path:line.
Why it matters. Who is hurt and how: a guest, the subject, the admin, the demo.
Fix. The change, the files, and the option you recommend if there is a choice.
Test. For S-40: the negative test that fails before the fix. Otherwise how to check it.
```

Severity: **high** is an S-40 kind of harm or a crash or data loss on a common path; **medium** is wrong behaviour a user meets; **low** is everything else.

Aim for depth over count. Report what you confirmed. If nothing is wrong in an area, say what you checked and that it held.

End the file with a summary block, one item per line, then the sentinel. A script reads these lines, so keep each on one line and never put `|` inside a field.

```
## Summary
HEADLINE | one paragraph on the state of this area
FINDING | <id> | <severity> | <route> | <title> | <the one checkable claim, with path:line>
RECHECK | <november id> | <status> | <route> | <evidence: commit, path:line, S-nn or D-nn>
INVARIANT | <n> | <holds or breaks or unclear> | <enforcing path:line> | <negative test path:line or none>
SURFACE | <human-read surface> | <holds or breaks or unclear> | <path:line> | <negative test path:line or none>
RULE | <screen> | <hb §15.x rule n> | <pass or fail or n/a> | <platform> | <evidence: screenshot path or path:line>
QUESTION | something only Ukasha or the team can answer
<!-- complete -->
```

Use only the line kinds your brief asks for. Change `STATUS: in progress` to `STATUS: complete` when you write the sentinel.

## Your reply to the orchestrator

At most 100 words: complete or not, counts by line kind, the three most serious titles, anything that blocked you.

## Writing

Plain and dense. No filler, no praise, no restating the brief. No em dashes. Active voice, name the actor. Literal meanings, no idioms. Every concrete detail must be true.
