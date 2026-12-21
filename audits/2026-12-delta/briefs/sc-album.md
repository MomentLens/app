# Brief: sc-album (screen thread)

Line kinds: `RULE`, `FINDING`, `QUESTION`.

Read `.slices/audit/delta/SCREENS.md` before you touch a device.

## Screens

event-home, event-media, photo, blur, review-flag, manage-review-queue, references

The `photo` route's Do Not Publish states (the subject's view and another viewer's, D-198) must show the self-visible lock badge to the subject only (spec §4.11.4.2): check both views. Download and share open the OS share sheet (hb §15.6).

Beyond the rules, report a screen that crashes, shows wrong data for its state, or leaves an unglamorous state (empty, loading, offline, error) blank or broken (hb §15). Cite spec §2.5 for what the screen should hold (`node scripts/doc.mjs grep <screen name>`).
