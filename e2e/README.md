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

On Android the script never waits a fixed time. It checks Metro answers at `http://localhost:8081` (and stops at once if not), stops the app, forwards port 8081 to the phone with `adb reverse`, and loads the app from Metro through Expo's dev-client link, because after a stop a development build opens Expo's launcher, which ignores catalog links. Then for each screen opens the catalog index, waits until the phone shows it, opens the screen, and saves the screenshot taken between two identical reads of the accessibility tree that show neither the index nor the catalog's `catalog-pending` view. One link is in flight at a time, so nothing is left queued on the phone when the script exits. A screen still on the waiting view after 20 s, or covered by React Native's red error screen, gets one retry after a restart (the same Metro check, stop and reload); if it fails again, `summary.md` lists it under "Screens that did not open", its tap targets are not audited, and the script exits 1. The tap-target audit counts clickable views and views with an app testID, and skips native views such as the parts inside a bottom-nav item. `--settle-ms` applies to iOS only.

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
