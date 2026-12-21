# Brief: rc-ax-docs (re-check thread)

Line kinds: `RECHECK` for every November finding below, `FINDING` for anything new you meet while checking, `QUESTION`.

## November threads to re-check

ax-instructions, ax-doc-tooling, ax-telemetry, ax-verify-loop, ax-codebase-shape, dlog-1, dlog-2, dlog-3, dlog-4, dlog-5, spec-product

For each thread, read its table in `.slices/audit/INDEX.md` (`awk '/^## <thread>$/{p=1;next} /^## /{p=0} p' .slices/audit/INDEX.md`). Skip rows whose verdict is `wrong`. Open the November report (`.slices/audit/reports/<thread>.md`) at a finding only when its row does not tell you what to check, and the skeptic's file (`.slices/audit/verify/<thread>.md`) when the row's verdict is `partly`: check the part that held.

Many findings cite files that were rewritten since `3669b8c`. Find where the code moved (`git log --follow`, `node scripts/doc.mjs grep <term>`) before calling a finding fixed or unreproducible. A design proposal that no slice adopted and no decision rejected is `open`; route it to the slice that would build it, or `S-41:<area>` if it fixes code that exists.

## Leads from backlog.md

None; backlog.md is about the product.

## Also in scope

The tooling Phase 7 merged: S-32 and S-32a (`bench/`), S-33 (the test app variant, the screen catalog in `apps/mobile/src/features/catalog/`, testIDs, `e2e/capture.mjs`) and S-38's tool fixes (`git log --grep S-38`). Check that the catalog cannot reach a real network call or a real session in the production app (D-198), that `bench/` and `e2e/` run on Windows as hb §9 requires, and that `node scripts/verify.mjs` covers them. This thread has the most findings (about 120): one line each for plain ones.

## Where to spend time

Give every finding a status, but spend your depth on high-impact findings whose code changed in Phases 5 to 7, and on anything that now reaches S-40's harms. A one-line `RECHECK` is enough for a finding whose status is plain.
