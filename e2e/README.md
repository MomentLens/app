# End-to-end smoke flow and screen catalog capture

Both scripts talk only to the `test` app variant (`me.momentlens.app.test`, scheme `momentlens-test`, built with `pnpm --filter mobile android:test` or `ios:test`). They never touch the real install or `.bench`.

## 1. Screen catalog capture (`e2e/capture.mjs`)

Opens every route from `apps/mobile/src/features/catalog/entries.ts` in each state, role, and light/dark theme via `momentlens-test://catalog/<screen>?...`, saves a screenshot, and flags tap targets smaller than `48dp` on Android or `44pt` on the iOS simulator. Because the catalog serves fixtures in memory, no API server is needed; Metro must be running (`pnpm --filter mobile start`).

```bash
# Android (Pixel 7 Pro connected over USB)
node e2e/capture.mjs --platform android

# iOS simulator (booted in Xcode, Maestro installed for hierarchy dump)
node e2e/capture.mjs --platform ios

# Filter to specific screens, states, roles, or one theme
node e2e/capture.mjs --platform android --screen events --screen photo --theme light
```

The app says when a screen has drawn: one line in the phone's log that names the screen, the state, the role, the theme and the route in focus (`apps/mobile/src/features/catalog/drawn.ts`). The script opens one link, waits for that line, and saves the screen once its picture has stopped changing. Nothing waits a fixed time. All light screens come first, then all dark ones, because a change of theme reaches the app late. A run exits 1, and `summary.md` says why, when:

- **A screen did not open.** Its line did not come within 10 s, or named another route, on two tries. Its tap targets are not audited.
- **Two states of a screen look the same.** One is missing its fixture, was saved too early, or the app itself is wrong: an error state that shows the loading spinner forever. A spinner that stopped at another angle does not hide this. A pair that should look alike is listed in its entry's `sameLook` in `entries.ts`.
- **A screen's buttons are not in the same places in light and dark.** A theme changes only colours, so one of the two was saved before its header or keyboard had arrived. A row hidden behind the tab bar does not count.

A screen that looks wrong in one of the last two ways, or never held still, is captured a second time at the end of the run, and only the second picture counts. A slow moment on the Mac or the phone can leave one blank picture.

`summary.md` also lists screens that opened but never held still, to check by eye. A spinner or a text cursor does not count as moving.

**Android.** The script stops at once if the phone is locked. It checks that Metro answers at `http://localhost:8081`, stops the app, forwards the port with `adb reverse` and loads the app through Expo's dev-client link, because a stopped development build opens Expo's launcher, which ignores catalog links. It reads the screen through a small program it compiles from `e2e/reader/Reader.java` and runs on the phone as the `shell` user, with nothing installed. That needs the Android SDK and a JDK. Without them, or on a phone that refuses it, the script says so and uses `uiautomator dump` and `screencap`, which take seconds a screen. It turns the phone's three animation settings off for the run and puts them back at the end; if a run is killed, the next one puts them back.

**iOS.** On a simulator that has just booted, the app's first start can take half a minute, and the script waits for it before the first screen, for 90 s or a little more. Maestro reads the buttons, which takes about 25 s to start, once a run. The status bar shows 9:41 with full signal during the run, so that two runs give the same picture.

The tap-target audit counts clickable views and views with an app testID. It skips the parts inside an Android bottom-nav item, the iOS status bar and Apple's own symbols. It measures what is drawn and does not see a `hitSlop`.

`--out <name>` names the folder inside `.capture/`.

Output is staged in a hidden temp directory inside `.capture/` and moved to `.capture/<platform>-<timestamp>/` only once every screen succeeds. An interrupted run or `Ctrl-C` deletes the staging directory and leaves nothing behind. `.capture/` is gitignored.

## 2. Maestro smoke flow (`e2e/setup.mjs` + `e2e/smoke.yaml`)

Runs the single end-to-end smoke path (`e2e/smoke.yaml`): clear the test app's state, sign in as the platform's e2e Guest, join a fresh `E2E Smoke` event by short code, take one photo on Android, and wait up to 60 s for the worker to publish its tile. On the iOS simulator, camera capture is skipped because the simulator has no camera.

Prerequisites:

- Dev server (`https://api.momentlens.me` or `--base-url`) and worker running; `e2e/setup.mjs` stops at once if `/health` answers anything but `200`.
- `SUPABASE_PUBLISHABLE_KEY` exported from `apps/mobile/.env`.
- `me.momentlens.app.test` installed on the phone or simulator, with Metro serving it.
- `maestro` installed on `PATH`.

```bash
SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform android
SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform ios
```

`e2e/setup.mjs` keeps the test accounts' generated password in `e2e/.state/<host>.json` (gitignored, mode `0600`), deletes any leftover `E2E Smoke` events before starting, polls to check the Guest in via `POST /events/:id/attendees/:userId/force-verify`, and deletes the fresh event when Maestro finishes or is interrupted.

On Android it turns the phone's autofill service off while Maestro runs, because Google's saved password can replace the one Maestro typed, and turns it back on afterwards. It keeps the phone's own setting in `e2e/.state/autofill-<serial>.json` until then, so after a killed run the next one restores it.
