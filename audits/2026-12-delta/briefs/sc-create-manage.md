# Brief: sc-create-manage (screen thread)

Line kinds: `RULE`, `FINDING`, `QUESTION`.

Read `.slices/audit/delta/SCREENS.md` before you touch a device.

## Screens

create, events-new, events-new-sub-events, events-new-review, manage, manage-approvals, manage-attendees, manage-invite, manage-settings, attendee, sub-event, sub-event-delay, venue-qr

`events-new` on iOS is #296. Date pickers are the OS's (hb §15.6, D-191).

Beyond the rules, report a screen that crashes, shows wrong data for its state, or leaves an unglamorous state (empty, loading, offline, error) blank or broken (hb §15). Cite spec §2.5 for what the screen should hold (`node scripts/doc.mjs grep <screen name>`).
