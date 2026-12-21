# How screen threads use the devices

Screen threads run one at a time, so a thread has both devices to itself. Never start a second capture while one runs.

## Devices

- **Pixel 7 Pro** over adb (serial in `STATE.md`). Test app `me.momentlens.app.test` only (D-198). The real `me.momentlens.app` install is a person's own: never open it, never touch a password sheet, never sign in.
- **iOS 27.2 simulator**, iPhone 18 Pro, with the test app installed (`STATE.md` names the device and app path).
- **Redmi Note 10 Pro**: only to confirm an Android fail, when the orchestrator says it is connected (hb §15: confirm on another phone before reporting a fail).

## Opening screens

The catalog opens any route in any state, role and theme, with fixtures, a frozen clock and no network (D-198): `momentlens-test://catalog/<screen>?state=<s>&role=<r>&theme=<t>`. Read `apps/mobile/src/features/catalog/entries.ts` for each screen's states and roles, and `navigation.ts` for the query format.

`node e2e/capture.mjs --platform android --serial <serial> --screen <a> --screen <b> --out <key>-android` and the same with `--platform ios --udid <udid> --out <key>-ios` save every state, role and theme of the screens you name and flag tap targets under 48dp or 44pt. Read the header comment of `e2e/capture.mjs` first. S-38's AUTO-02 result (#297, `tests/passes/2026-12-19-*.md`) already lists target-size failures: cite it rather than re-find a failure it lists. If a capture of the iOS `events-new` route crashes the app, that is #296: record it and check that screen by reading its code and its Android capture.

`--out` takes a run name, not a path: the run is saved as `.capture/<name>/` (a path there lost sc-album a 20-minute run). Screenshots are evidence. Cite them by path, under `.capture/` or your work folder.

**Check the foreground app before every adb input and every screenshot on the Pixel.** The test app can close without a sign, and the next tap then lands in the owner's own apps. This happened in sc-create-manage on 2026-12-22. Put the check in the command, so a miss sends nothing:

```bash
S=<serial>; fg() { adb -s $S shell dumpsys window | grep -m1 mCurrentFocus | grep -q 'me\.momentlens\.app\.test/'; }
fg && adb -s $S shell input tap 540 1200 || echo "STOP: the test app is not in front"
```

Never chain several taps after one check. A share sheet or permission dialog also fails the check; look at `mCurrentFocus` and decide. If another app shows, take no screenshot, go Home and reopen the test app by its deep link.

## Settings you may change

Record each value in your report before you change it, and restore it before you finish. Check that it was restored.

| Setting | iOS simulator | Pixel, through adb only |
|---|---|---|
| Text size | `xcrun simctl ui <udid> content_size accessibility-extra-extra-extra-large` (AX5), restore to `large` | `adb shell settings get system font_scale` first, then `put system font_scale 2.0`, then restore |
| Reduce motion | Settings app on the simulator, or note UNVERIFIED | `settings get/put global transition_animation_scale`, `window_animation_scale`, `animator_duration_scale` (0), then restore |
| Dark mode | `xcrun simctl ui <udid> appearance dark` / `light` | the catalog's `theme=` parameter, never the system setting |
| Screen reader | Accessibility Inspector, if you can drive it, else read `accessibilityLabel` and `accessibilityRole` in code | read the uiautomator dump (`adb shell uiautomator dump`) for `content-desc`; do not turn TalkBack on |

Change nothing else on the Pixel. Do not install, uninstall or clear any app. Remove any `adb reverse` rule you add.

## Checking a rule

Run `node scripts/doc.mjs hb §15.1 hb §15.2 hb §15.3 hb §15.4 hb §15.5 hb §15.6` once and number the rules as the section does. For every screen in your brief and every rule that applies to it, write one `RULE` line per platform: `pass`, `fail` or `n/a`. A fail is also a `FINDING` routed `S-54` (or `S-41:mobile` if it is a bug, not a rule miss), unless a Phase 10 slice already rewrites that screen: then route it to that slice and say so. A rule you could not check (a gesture you could not perform, a setting you could not change) is `n/a` with the reason in the evidence field, never `pass`.

Type size is S-43's (D-202): no rule line for it. Realtime and the "running late" state are not visible in the catalog: leave them to the code threads.
