## 4. Build

One package per session, in the card's build order: `/slice S-12 build api`, `/clear`, then `/slice S-12 build mobile`. Read that package's `AGENTS.md`, the schema files the card names, by path, and the files you will change. Fetch a doc section only if the card lists its id.

**`repo` is the package for everything outside `apps/api`, `apps/mobile` and `worker`**: CI, `scripts/`, `infra/`, the slice skill and the docs the card lists (D-197). Its card names every file it may change, and the build stays inside that list. It reads root `AGENTS.md`, which it already has, in place of a package's.

**In the mobile build, ask for the screens once.** Before writing any screen, list the screens the card names and ask one question: do they have designs for these, as screenshots or Figma exports, or should you improvise? Never insist, and never ask twice. With no images, build every screen in the style of the screens already in `apps/mobile/src/features/`. With images for some screens, follow those and improvise the rest to match them. An image sets layout and direction; D-112 sets sizes and the spec sets behavior. The ledger records which screens had an image and which were improvised, and the PR's "On a device" section repeats it, so the reviewer knows what to look at.

**The api build owns the card's migration**, if it has one. Create it with `pnpm exec supabase migration new <name>` and push it to the dev project when the tests or the phone need it, following Handbook §13.4. Once pushed it is frozen: a change is a new migration.

1. Write each negative test the card lists for this package before the code it tests, run it, and watch it fail. Then write the code and watch it pass. While you write, `node scripts/verify.mjs --file <path>...` runs only those files' lint, types and tests, in seconds, and `--name "<title>"` runs one test.
2. Verify with the command `start` printed. It runs what CI runs, saves full logs in `.slices/<id>/` and prints a table. Then do the checks in `.claude/skills/slice/stages/checks.md`.
3. Fix verification failures and rerun the affected checks. After two failed rounds on the same failure, stop, name the cause (missing information, a wrong assumption, the environment, or a flaky test) and ask the user; a third attempt means context is missing (Handbook §18.2).
4. When verification is clean and every required check has evidence, commit this package's work in small conventional commits.

Stay inside the package. Never edit `packages/shared-types`, `docs/` (the done stage writes any `ARCHITECTURE.md` change) or another package; if the work needs one of those, stop and ask. A `repo` build edits the docs its card names, and never `docs/ARCHITECTURE.md`. Add a dependency only when the card names it: the read-back asked and the developer approved it there, so add it at the version the card gives without asking again. Ask only when a dependency, its version or its scope differs from the card. When the card is silent, wrong, or conflicts with a numbered invariant, ask the user rather than choosing a reading, and fix the card in the issue, raising its revision, before building on the answer.

If the card says the slice touches the camera, GPS or the upload queue, ask the user to run it on a physical phone and report back, and record what they report in the ledger. To try an API change on the phone before the stack merges, deploy this branch to the dev server (Handbook §13.4) and put `main` back afterwards. Only starting the server needs the developer's yes.

Commit this package's work as one commit, or a few small ones, and post. The PR description names the human-read surfaces the checks found and where each changes in the diff, the negative tests, the device check and any shared infrastructure.
