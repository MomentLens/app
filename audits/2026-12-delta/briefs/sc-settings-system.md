# Brief: sc-settings-system (screen thread)

Line kinds: `RULE`, `FINDING`, `QUESTION`.

Read `.slices/audit/delta/SCREENS.md` before you touch a device.

## Screens

profile, profile-about, profile-change-password, profile-delete-account, profile-licenses, profile-storage, event-preferences, event-preferences-account-settings, event-preferences-dnp, event-preferences-references, event-preferences-about, event-preferences-change-password, event-preferences-delete-account, event-preferences-licenses, event-preferences-storage

The Do Not Publish flow (`event-preferences-dnp`, `event-preferences-references`) is the most sensitive UX in the app (hb §15, spec §2.5.11): blocked without an accepted reference, the permanent Active badge. The push permission prompt is the OS's.

Beyond the rules, report a screen that crashes, shows wrong data for its state, or leaves an unglamorous state (empty, loading, offline, error) blank or broken (hb §15). Cite spec §2.5 for what the screen should hold (`node scripts/doc.mjs grep <screen name>`).
