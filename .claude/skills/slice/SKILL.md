---
name: slice
description: Run a MomentLens work slice (S-XX or P0-X) from docs/WorkSlices.md in stages, reading only the doc sections that slice cites and shipping it as one PR or a stack of PRs.
argument-hint: S-XX [schema|build <package>|done|cleanup]
disable-model-invocation: true
---

The words after the skill name are the slice id, then the stage: `/slice S-12 build api` in Claude Code, `$slice S-12 build api` in Codex. With no stage, the stage is the read-back. The build stage takes a third word, the package: `api`, `mobile`, `worker`, or `repo` for CI, scripts, infra and docs outside those three (D-197). If it is missing, ask which package; never pick one.

| Stage | Command | Ends at |
|---|---|---|
| Read-back | `/slice S-12` | the explanation and the card in the issue, and the doc fixes committed if there are any |
| Schema | `/slice S-12 schema` | the schema pushed, for a slice whose card gives it a schema stage |
| Build | `/slice S-12 build api`, then `build mobile` | that package pushed |
| Done | `/slice S-12 done` | the last edits verified, the readiness record written |
| Cleanup | `/slice S-12 cleanup` | everything merged, the issue closed, `main` up to date |

**Every stage runs in this order:**

1. Run `node scripts/slice.mjs start <id> <stage> [<package>]`, for every stage but cleanup. It finds the issue, says whether the developer is a code owner, gets the checkout onto the right branch, and prints the card and the check command.
2. Read `.claude/skills/slice/stages/<stage>.md`, and no other stage's file. It holds the steps that need judgement. **After a compaction, read it again** before the next step.
3. Write the stage's files in `.slices/<id>/` (gitignored) as you work, commit the work, and run `node scripts/slice.mjs post <id> <stage> [<package>]`. It pushes, opens or updates the PR, and posts the ledger to the issue.
4. Reply in the shape below.

`scripts/slice.mjs` does the git and GitHub steps, for every developer and every agent tool (D-205). When it stops, it says what it waits on: do that and run it again. Never do its step by hand to get past a stop.

**Each stage starts in a fresh session** (`/clear`). Two things cross from one stage to the next: the slice card, which a person approved, and the slice's branches on GitHub (Handbook §18.8).

**No stage before cleanup merges anything or asks anyone to.** Nobody merges the slice until the done stage has finished, it has been reviewed and its readiness record is current (D-149). The developer's cleanup command is the yes to merge.

**Do the work in this session.** The slice has no subagents of its own (D-205).

## The files a stage writes

| File in `.slices/<id>/` | Holds |
|---|---|
| `explanation.md`, `card.md`, `readiness.md` | the three sections of the issue body. `start` fills them; edit one, then send it with `node scripts/slice.mjs section <id> <name> --put`, which replaces that section alone and stops if someone else changed it |
| `pr.md`, or `pr-<stage>.md` in a stack, such as `pr-api.md` | the PR description, from `## Where to look` down, with every section of `.github/pull_request_template.md`. Each stage adds its part. Leave out the two opening lines and the check table, which `post` writes. Review evidence only, never the explanation or the ledger |
| `ledger-<stage>.md`, such as `ledger-build-api.md` | the stage's decisions. `post` writes the heading |

## The PR, or the stack

The card's **Shape** line, set at the read-back, says which (D-195). The developer who runs a slice's stages owns them, whatever the slice's Owner letter in `docs/WorkSlices.md` says (D-197).

- **One PR, when one developer runs every stage**: the branch `feat/<id>`, with one commit per stage in order: the read-back's doc fixes, the schema, then one per package. A fix asked for in review is one more commit on top.
- **A stack, when the stages have more than one owner** (D-116): one branch and one PR for each stage that writes, each cut from the one below. `docs/<id>-rulings` when the read-back fixed docs, then `feat/<id>-schema`, then `feat/<id>-<package>` in the card's build order. A fix asked for in review is a rerun of the stage that wrote that code.
- **A fix that belongs lower in a stack goes lower.** If the api build finds the schema missing a field, stop and ask. The fix is a commit on the lowest branch it belongs to, and every branch above it is rebased onto it (`git rebase origin/<branch below>`, then `git push --force-with-lease`). Each force push needs the developer's yes.

Work in the checkout the session starts in. When Metro is serving another branch from it, `start` stops, and `node scripts/slice.mjs worktree <id>` makes a second checkout with the `.env` files and packages in place.

Review and merging follow Handbook §12: a code owner approves each PR, or for a code owner's own, green CI, and `/code-review` on each PR that touches a human-read surface (D-200).

## Replies in chat

The developer decides from the first screen of a reply and reads no further (D-200). Every stage ends its reply in this shape, and leaves out a heading that would be empty:

```
**S-12 build api: done**   (or: blocked, or: needs you)

## Needs you
- <decision>: I recommend <option>, because <one clause>. Reply "go" to take every recommendation.

## Done
- three to five bullets, one line each, with links to the PR, the issue section or the file that holds the detail

## Next
- the next command, such as `/slice S-12 build mobile` in a fresh session
```

- **150 words at most**, or 250 for the read-back, and **three questions at most**. Ask the three that change the build most and write the rest, each with its recommendation, into `.slices/<id>/readback.md` or the ledger; "go" takes them all.
- **Never repeat** what an earlier reply, the issue or the card already says. Link to it once.
- **When a stage stops early**, from an interrupt, a failure or a usage limit, the reply is three lines: Issue, How we got here, Fix.

## Decision ledger

The team reads how a slice was decided in its issue (D-149), and a session's conversation is gone after `/clear`, so write the entry while the session runs. Every slice keeps one, a code owner's own included (D-120). One line per decision:

- <the decision>. Why: <the reason>. Decided by: <the developer, Ukasha, or you as a routine call>. Ids: <the D-nn, spec and arch ids it touches>.

Under the decisions, add what you tried and dropped and why, where the work departed from the card and who agreed, what the developer reported from the phone or the dev server, and anything you pushed back on and how it ended. Quote the developer word for word only for an instruction that changed the work's direction, the answer to a decision question, and anything a permission depends on, such as a yes to a force push. Leave out secrets, routine prompts, tool output, logs and code.
