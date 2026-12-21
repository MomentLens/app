# Brief: sc-entry (screen thread)

Line kinds: `RULE`, `FINDING`, `QUESTION`.

Read `.slices/audit/delta/SCREENS.md` before you touch a device.

## Screens

login, signup, forgot-password, reset-password, session-ended, consent, join-code, join-error, join-blocked, invite, join-confirm, join-pending, events, unavailable

Keyboard and fields (hb §15.6, §15.2 for the keyboard inset); back and dismiss on each auth step (hb §15.3).

Beyond the rules, report a screen that crashes, shows wrong data for its state, or leaves an unglamorous state (empty, loading, offline, error) blank or broken (hb §15). Cite spec §2.5 for what the screen should hold (`node scripts/doc.mjs grep <screen name>`).
