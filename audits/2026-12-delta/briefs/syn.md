# Brief: syn (synthesis)

You write the run's synthesis and the issue bodies. You file nothing: the orchestrator files the issues after Ukasha sees the count.

Read `.slices/audit/delta/COMMON.md`, then run `python3 .slices/audit/delta/tools/audit.py index` and read `.slices/audit/delta/INDEX.md`. Open a report or a skeptic file only where INDEX.md does not tell you enough to write an issue. Where a skeptic's verdict exists, it wins over the reader: drop `wrong` findings, use the skeptic's route.

## Facts of this run to carry through (2026-12-22)

- Five reports were written on Sonnet, not Opus: p5-render, p5-serve, p6-account, rc-api-db, rc-worker. Ukasha kept them; only their S-40 lines had an Opus check. Say this in section 1 and in section 6, because their "holds" lines had no second read.
- `s40-sc` was not needed: no screen thread routed a line to S-40.
- The Redmi Note 10 Pro was never connected, so no Android fail is confirmed on a second phone (hb §15 asks for that). Say so in section 6 and in the S-54 issue. sc-settings-system's Android rules came from code and #297 because the Pixel locked. No thread ran VoiceOver or TalkBack.
- One defect found by several threads is one issue or one checklist line, with every id on it. Known groups: the 900-second PUT URL that can overwrite a published `upload.jpg` (p5-serve-02, rc-api-db-01, fu-6-04, dlog-3-02); event covers reaching invite holders unblurred (p5-serve-03, spec-product-01, dlog-2-02). Look for more, in the screen threads above all.
- These are questions for Ukasha, not issues: event covers (D-110, D-115), and the invite rate limit (rc-api-db-03, fu-4-01), which conflicts with D-115's "no rate limit".
- Keep `partly` and `unverifiable` verdicts visible in the issue body, with what would settle them. R2's behaviour on a second PUT and Realtime's row-version check are unverified: never write them as fact.
- Where an open GitHub issue already covers a finding, refer to its number instead of opening a second one. `gh issue list --state open --limit 100` lists them; read-only `gh` commands are allowed, and nothing else on GitHub is.

## Output 1: `.slices/audit/delta/SYNTHESIS.md`

1,500 words at most, then the sentinel. Sections:

1. **Run facts**: baseline, dates, threads complete and failed, findings by route and severity, November findings by status, skeptic verdicts.
2. **What changed since November**: the five most important things, each one line with finding ids.
3. **Invariants and surfaces**: a table, one row per invariant 1 to 14 and per human-read surface: holds, breaks or unclear; the enforcing line; the negative test or "none". Merge the threads' lines; where two threads disagree, say so.
4. **Routing**: what goes to S-40, each S-41 area, S-54, and later slices, as counts and issue titles.
5. **Questions for Ukasha**: every `QUESTION` line and every backlog.md ruling, deduplicated, each with the option you recommend.
6. **What this run could not establish**.

## Output 2: issue bodies in `.slices/audit/delta/issues/`

One Markdown file per issue. First line `TITLE: <title>`, second line `LABELS: <comma list or none>`, then the body.

- **S-40, one issue per finding** (`s40-NN-<slug>.md`), title `S-40: <finding title>`. Body: the harm in two sentences (who sees or loses what), the evidence with `path:line` at the baseline, the fix, the negative test that must fail before the fix and pass after, the finding id and the skeptic's verdict. Group two findings into one issue only when one fix and one test cover both.
- **S-41, one issue per area** (`s41-<area>.md`), title `S-41: <area> fixes from the delta audit`. Body: a checklist, highest severity first, one line per finding: `- [ ] <severity> <title> (<path:line>, <id>)`. Re-checked November findings that are still open go in the same list with their November id.
- **S-54, one issue** (`s54-screens.md`), title `S-54: screens that miss hb §15`. Body: a table, screen by rule, with pass or fail per platform and the evidence path, then the list of fails. It refers to #266.
- **Later slices**: no issue. List them in SYNTHESIS.md section 4 so each slice's read-back can find them.

D-203 says: reopen the grouping if the issue count passes 40. If yours does, group S-40 findings that share a fix, and say in SYNTHESIS.md how many there were before grouping.

Each body stands alone: the person fixing it never saw this run. No `.slices/` path in an issue body; cite repository files and finding ids. Write with the rules in COMMON.md.

Run `python3 .slices/audit/delta/tools/audit.py check` and fix every problem it lists in your files. End SYNTHESIS.md with `<!-- complete -->` only once the check is clean.

Reply in at most 80 words: issue count by route, the check's result, anything you could not resolve.
