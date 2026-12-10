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
