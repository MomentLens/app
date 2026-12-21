# Brief: rc-infra-deps (re-check thread)

Line kinds: `RECHECK` for every November finding below, `FINDING` for anything new you meet while checking, `QUESTION`.

## November threads to re-check

sys-infra, sys-deps-mobile, sys-deps-backend, fu-6-live-services, fu-9-vm-credits, fu-10-load-real

For each thread, read its table in `.slices/audit/INDEX.md` (`awk '/^## <thread>$/{p=1;next} /^## /{p=0} p' .slices/audit/INDEX.md`). Skip rows whose verdict is `wrong`. Open the November report (`.slices/audit/reports/<thread>.md`) at a finding only when its row does not tell you what to check, and the skeptic's file (`.slices/audit/verify/<thread>.md`) when the row's verdict is `partly`: check the part that held.

Many findings cite files that were rewritten since `3669b8c`. Find where the code moved (`git log --follow`, `node scripts/doc.mjs grep <term>`) before calling a finding fixed or unreproducible. A design proposal that no slice adopted and no decision rejected is `open`; route it to the slice that would build it, or `S-41:<area>` if it fixes code that exists.

## Leads from backlog.md

`.slices/audit/backlog.md` items about the VM, deploy, credits, dependencies and the load test.

## Also in scope

S-34 upgraded the whole stack (D-199); `git log --grep S-34`. Check what it changed against `docs/StackDocs.md`: every pin has its row, the lockfile matches the pins, nothing was left at an old major, and `scripts/doctor.mjs` checks the new pins. Findings there are `FINDING` lines routed `S-41:infra` or `S-41:tooling`. Do not touch the VM.

## Where to spend time

Give every finding a status, but spend your depth on high-impact findings whose code changed in Phases 5 to 7, and on anything that now reaches S-40's harms. A one-line `RECHECK` is enough for a finding whose status is plain.
