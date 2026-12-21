# Brief: rc-ui (re-check thread)

Line kinds: `RECHECK` for every November finding below, `FINDING` for anything new you meet while checking, `QUESTION`.

## November threads to re-check

ui-foundations, ui-motion, ui-perf-client, fu-3-android-pixels

For each thread, read its table in `.slices/audit/INDEX.md` (`awk '/^## <thread>$/{p=1;next} /^## /{p=0} p' .slices/audit/INDEX.md`). Skip rows whose verdict is `wrong`. Open the November report (`.slices/audit/reports/<thread>.md`) at a finding only when its row does not tell you what to check, and the skeptic's file (`.slices/audit/verify/<thread>.md`) when the row's verdict is `partly`: check the part that held.

Many findings cite files that were rewritten since `3669b8c`. Find where the code moved (`git log --follow`, `node scripts/doc.mjs grep <term>`) before calling a finding fixed or unreproducible. A design proposal that no slice adopted and no decision rejected is `open`; route it to the slice that would build it, or `S-41:<area>` if it fixes code that exists.

## Leads from backlog.md

Read the sections of `.slices/audit/backlog.md` about design tokens, motion, lists, images and the client's performance, if any.

## Also in scope

Nothing beyond the threads.

## Where to spend time

Give every finding a status, but spend your depth on high-impact findings whose code changed in Phases 5 to 7, and on anything that now reaches S-40's harms. A one-line `RECHECK` is enough for a finding whose status is plain.
