# Brief: sc-capture (screen thread)

Line kinds: `RULE`, `FINDING`, `QUESTION`.

Read `.slices/audit/delta/SCREENS.md` before you touch a device.

## Screens

capture, my-media-item, event-schedule, scan-venue, scan-result

The camera itself cannot run in the catalog on the simulator; check its chrome, targets and safe areas, and the queue states the catalog offers. The schedule's "running late" state is not visible in the catalog.

Beyond the rules, report a screen that crashes, shows wrong data for its state, or leaves an unglamorous state (empty, loading, offline, error) blank or broken (hb §15). Cite spec §2.5 for what the screen should hold (`node scripts/doc.mjs grep <screen name>`).
