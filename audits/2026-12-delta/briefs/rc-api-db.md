# Brief: rc-api-db (re-check thread)

Line kinds: `RECHECK` for every November finding below, `FINDING` for anything new you meet while checking, `QUESTION`.

## November threads to re-check

sys-api, sys-db, sys-dataflow, fu-1-live-updates, fu-4-uncited-surfaces

For each thread, read its table in `.slices/audit/INDEX.md` (`awk '/^## <thread>$/{p=1;next} /^## /{p=0} p' .slices/audit/INDEX.md`). Skip rows whose verdict is `wrong`. Open the November report (`.slices/audit/reports/<thread>.md`) at a finding only when its row does not tell you what to check, and the skeptic's file (`.slices/audit/verify/<thread>.md`) when the row's verdict is `partly`: check the part that held.

Many findings cite files that were rewritten since `3669b8c`. Find where the code moved (`git log --follow`, `node scripts/doc.mjs grep <term>`) before calling a finding fixed or unreproducible. A design proposal that no slice adopted and no decision rejected is `open`; route it to the slice that would build it, or `S-41:<area>` if it fixes code that exists.

## Leads from backlog.md

`.slices/audit/backlog.md` section 1 (1.1 to 1.7 at least): covers, presigned PUT overwrite, invite brute force and rate limits, consent on pre-flight, the past cutoff, the fail-closed unpublish that sends no removal over Realtime. Each is a lead; each ruling in it is a QUESTION.

## Also in scope

Invariant 14 and the human-read surfaces RLS and auth and invite tokens: for each, write a `SURFACE` or `INVARIANT` line with the enforcing line and its negative test, as COMMON.md shows. Realtime: `supabase/migrations/` policies and `apps/mobile/src/features/event-shell/use-media-realtime.ts`.

## Where to spend time

Give every finding a status, but spend your depth on high-impact findings whose code changed in Phases 5 to 7, and on anything that now reaches S-40's harms. A one-line `RECHECK` is enough for a finding whose status is plain.
