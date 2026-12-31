# apps/mobile

Expo app, iOS and Android. Root `AGENTS.md` has the invariants; they apply here too.

Routes live in `src/app/` (Expo Router) and everything else under `src/`. Screens map to spec §2.5. Read it before adding a route.

**Expo SDK 58 docs are at https://docs.expo.dev/versions/v58.0.0/.** Read the page for an Expo package before writing code against it. Training data describes older SDKs.

More traps from training data. **RN 0.88 runs the New Architecture only**; there is no legacy bridge. **RN's strict TypeScript API is on** (D-199): a ref to a core component is typed with its instance type from `react-native` (`useRef<ViewInstance>`, `TextInputInstance`, `ScrollViewInstance`), never `useRef<View>`, and nothing imports from `react-native/Libraries/...`. **NativeWind v4** is configured through `tailwind.config.js`; v5 is a release candidate with a different config model, so ignore its docs. **`expo-file-system` changed its API in SDK 54, and SDK 58 made `File.write()` and `writeBytes()` async**, so read its SDK 58 page before using it and await every write. **expo-router 58 has no `beforeRemove` event**: listen for `removed`, and continue an action `usePreventRemove` blocked by turning its condition off and calling `repeat()`, never by dispatching it. **gesture-handler 3 marks the `Gesture` builder deprecated** in favour of hooks such as `usePanGesture`; the pager, viewfinder and blur editor still use the builder, which 3.3 runs unchanged. Moving them is JavaScript only and needs no rebuild. **The Android build runs on JDK 25 only**: RN's Gradle plugin asks for a JDK 17 toolchain in five places, and `patches/@react-native__gradle-plugin@0.88.1.patch` takes the request out (hb §9). After an RN upgrade, port the patch before the first Android build; if a build hangs at "Configuration on demand", Gradle is downloading a JDK 17 because the patch no longer applies.

---

## State goes in exactly one place

| Kind | Tool | Examples |
|---|---|---|
| Server state | TanStack Query | event, album, attendees, schedule |
| Client/UI state | Zustand | active sub-event chip, Public/Local Only toggle, filter sheet state, theme |
| Upload queue | `expo-sqlite` | queued photos, status, retry count |
| Device preferences | `react-native-mmkv` | Upload over Mobile Data, default Viewfinder mode (D-105) |
| Auth | Supabase Auth owns the token and keeps its session in MMKV (D-109); a thin `useAuthStore` mirrors "is someone logged in" | |

**Never copy server data into Zustand "just in case."** That reintroduces exactly the sync bugs TanStack Query exists to prevent.

**The upload queue is neither Zustand nor TanStack Query.** It must survive a force-kill and needs real queries. A thin hook reads it for the My Media banner counts.

**Every queued item and every Local Only file belongs to the account that created it** (spec §4.1). A queued item uploads only under that account's session, and My Media shows each account only its own. The team hands phones around at the demo, so this is not hypothetical.

**Supabase in the app means Auth, nothing else** (root invariant 14, D-223). Every read and write goes through the API, and so do live updates. A direct table query returns empty rows without an error, which looks exactly like an empty event.

**Live updates come over one WebSocket for each open event**, `GET /events/{eventId}/live` (D-223). `features/event-shell/live-socket.ts` holds the connection and `use-live-updates.ts` decides what each message does.

- A message only starts a fetch: `changes` and `catch_up` wake the change feed, `event` and `catch_up` refetch the event. Never write the query cache from a message.
- What the app does for each close code is the table in `packages/shared-types/src/live.ts`.
- Never send anything on the connection, and never call React Native's `ping()`. On Android it sends an empty message, and the API cuts off a phone that sends one.
- The waits before a new try are also in `loadtest/lib/config.js`. Change both, or the load test measures an app that does not exist.
- Android ignores `close()` while a connection is still opening, so check in `open` that the socket is still wanted.

---

## Album and lists

- **FlashList v2, never FlatList.** An album can hit the 2,000-photo cap (spec §4.17). Paginate the TanStack Query behind it too.
- v2 breaking changes: no `estimatedItemSize`, no `MasonryFlashList` (a `masonry` prop now), `FlashListRef<T>` for refs, New Architecture only.
- **Sections are flattened into one array**, not `SectionList`. Mark headers with a `type` field, use `getItemType` to keep recycling pools clean, pass `stickyHeaderIndices`.
- **With sticky headers, put the list's own header in `data` as its first row**, never in `ListHeaderComponent`, and jump to a section with `scrollToOffset`, never `scrollToIndex`. FlashList 2.3 measures sticky positions from its first row and assumes that row starts at the top until a scroll event says otherwise, and `scrollToIndex` records its target even when the list is too short to reach it. Either way a section header sticks while it is still on screen, and shows twice (`features/my-media/sections.ts`).
- Grid renders 600px thumbnails **center-cropped to square** on purpose: uniform heights mean the list computes content height without measuring.
- **The album query filters on `processed_at IS NOT NULL`** (root invariant 1). An unprocessed photo appears only in the uploader's My Media, with a spinner.

---

## Images

- **Never build an R2 URL.** Ask the API for the photo's image or thumbnail. It decides which file you get and returns a presigned URL (root invariant 3).
- **`expo-image` caches under the key the serving endpoint returns** with each URL, the signed object key plus `variant_version` (root invariant 2, D-86), for thumbnails as much as full images. A media-ID key leaves the pre-blur image in disk cache after a retroactive blur, and on a shared phone it hands the next account the previous one's unblurred variant. Clear the image cache on logout.
- Presigned URLs live one hour. Do not treat the URL itself as a stable identity.

---

## Client-side upload pipeline (spec §4.8)

One pipeline for every role. There is no role branch; do not reintroduce one.

1. Rotate the pixels to match the EXIF orientation tag, then strip every EXIF field, the timestamp included (D-99, D-146). `expo-image-manipulator` writes no EXIF when it saves. A blur region the app draws is stored as fractions of that upright image
2. Every photo re-encoded as JPEG at quality 0.9, a JPEG as much as a HEIC. Rotating the pixels and stripping EXIF write new bytes anyway (D-146)
3. Resize **only** if the longest edge exceeds 4096px
4. WebP thumbnail, 300px on its long edge, made when the photo enters the queue for My Media's local preview. It is unblurred and never published to the album: the worker writes every published thumbnail from the verified photo (root invariant 13, D-212)
5. SHA-256 over the exact bytes about to be uploaded, **not the thumbnail** (root invariant 7). Use `File.digest('SHA-256')` from `expo-file-system`, which hashes the file in native code; Node's `crypto` does not exist here
6. Pre-flight (JSON, no image bytes, with the photo's capture time, its EXIF time or else the time it entered the queue, D-147) → presigned URLs for the photo and the thumbnail → direct PUT of both to R2 with `If-None-Match: *` (treating HTTP 412 as already stored, D-212; covers, avatars and references send `If-None-Match: *` and treat 412 the same way) → notify the API. What every answer does to the queued item is the table in `docs/ARCHITECTURE.md` §4; that loop is the upload queue's state machine, and a human reads it before it merges (D-97). A retry after a crash sends the same pre-flight and gets the same row back (D-82). A closed album moves the photo to `waiting_album`, and failed verification to `waiting_verification`. Only `release` in `features/upload-queue/queue.ts` moves either back to queued: an album photo once the event response shows the album open, and a verification photo once the local GPS or QR check passes or the event response shows the person verified, for those sub-events only. The phone also holds a photo in `waiting_verification` before pre-flight when it knows the person is not checked in for its sub-event (spec §4.5, D-146, D-155)

All Stage 1 image work goes through `expo-image-manipulator`, never hand-rolled JS.

Two photos upload at a time (`UPLOAD_LANES` in `features/upload-queue/queue.ts`), so all but two of a session stay cancelable (D-208).

---

## Native modules

`expo-camera` (viewfinder + QR), `expo-image-picker` (+ Add Media only, never in the viewfinder), `expo-image`, `expo-image-manipulator`, `expo-crypto` (random ids), `expo-location` (foreground reads only, no background APIs), `expo-file-system` (Local Only storage, upload hash), `expo-sqlite`, `expo-notifications`, `expo-haptics`, `expo-media-library` (saving downloads and Public captures to the gallery, write-only, D-90), `expo-clipboard`, `expo-sharing`, `expo-network` (the queue needs to know it is offline), `react-native-maps` (the venue pin), `react-native-svg` (draws the Venue QR), `react-native-mmkv` + `react-native-nitro-modules`.

**S-14's background helper keeps uploads going in the background** (D-158). It is a local Expo module at `modules/background-upload/`, using the installed Expo and React Native runtimes, with no new external dependency. iOS uses finite `beginBackgroundTask` protection; Android starts a `dataSync` foreground service while the app is visible and holds one Headless JS task against the existing runner. Background entry preserves backoff. Expiry, native refusal or service shutdown pauses network attempts without losing durable queue progress. The Android notification follows the person's permission and dismissal controls; permission denial does not block uploads. `features/upload-queue/background.ts` decides when protection starts and ends. Read spec §4.8.3, arch §4.3 and D-158 before changing it. Adding or editing its Swift/Kotlin requires both development builds (hb §10).

**Android tries IPv4 before IPv6.** OkHttp 4, which React Native ships, tries a host's addresses one at a time and waits out each connect timeout, and Android lists IPv6 first. On a Wi-Fi that hands out IPv6 addresses but drops IPv6 packets, every new connection to R2 waited 60 s or more, and uploads stalled for up to 125 s. The local module `modules/ipv4-first/` (Android only, no new external dependency) sets React Native's HTTP client factory at app start with a lookup that lists IPv4 first, which covers `fetch` and `expo-image`. `patches/expo-file-system@58.0.14.patch` points `expo-file-system`'s upload client at the same factory. Expo ships `expo-file-system` as a prebuilt Android library that never reads the patched source, so `package.json` lists it under `expo.autolinking.android.buildFromSource` and the build compiles it from source. When `expo-file-system` moves to a new version, move the patch with it, or uploads lose the fix. iOS needs neither, because it tries IPv4 and IPv6 at the same time.

**Every native package the build needs is already installed, ahead of the slice that uses it.** Two of the three machines take a long time to rebuild, so a package landing mid-phase costs the whole team an hour. Adding one is a decision, not a detail: say so in the PR, because everyone reinstalls the dev build after it merges.

**Venue QR rendering uses `react-native-qrcode-svg`** with the existing `react-native-svg`. It adds no native module and needs no development-build reinstall. Managed venue credentials stay in account-scoped Query memory with persistence disabled. Only a scanned Guest payload enters SQLite, and a print export refreshes online before writing its temporary PNG (D-156).

**Do not reach for these.** `@react-native-community/datetimepicker` and `react-native-pager-view` both duplicate something already in the build, and each costs a rebuild. Dates and times use `@expo/ui`'s `DatePicker`, SwiftUI's on iOS and Compose's in a dialog on Android (D-128); the S-22 pager is built from gesture-handler and Reanimated, which D-77 needs anyway so that panning a zoomed photo and swiping to the next one can be coordinated. A full-height form is `@expo/ui`'s `BottomSheet`, with React Native content inside its `RNHostView`. A sheet sized to its content is a route presented as a native sheet instead, `presentation: 'formSheet'` with `sheetAllowedDetents: 'fitToContents'`, as Sub-event Detail and Delay are, because `@expo/ui`'s sheet gives such content its own width on iOS, so the content never fills the sheet. Present it from the `(app)` Stack, never from a tab's Stack, because on Android a `formSheet` draws inside the navigator that presents it. Android draws its own 32×4dp handle and sets `sheetCornerRadius` to 28 (D-125). Give that route's root view `collapsable={false}` when it holds a scroll view, and add the bottom inset on Android with `useSheetBottomPadding` (`features/schedule/sheet-inset.ts`); iOS adds it already.

**Builds are `arm64-v8a` only.** `expo-build-properties` sets `buildArchs`, so every build, local or EAS, compiles one copy of each native library instead of four. That is most of the native build time, and it is why no build here needs an architecture flag on the command line. One ABI covers every phone the team owns and an emulator on an Apple Silicon Mac, which is arm64 as well.

Two things stop working, both on purpose. A 32-bit-only Android device cannot install the APK, and an emulator on an x86 machine cannot either, because those images are x86_64. The Windows PCs are x86, so on Windows the app runs on a phone over USB, never an emulator (Handbook §9). If somebody needs one of those, add the ABI here and tell the team, rather than passing a flag locally, or the build works for whoever remembered the flag and for nobody else. Maestro runs on the Pixel 7 Pro or the iOS simulator, never an emulator (D-198).

**The app runs in the development build, not Expo Go.** MMKV, the `momentlens` URL scheme for invite links, remote push and the background upload module all need native code that Expo Go does not ship. `pnpm --filter mobile android` (or `ios` on the Mac) builds it and installs it on the connected phone or emulator, and `pnpm --filter mobile start` then serves JavaScript to it. On Windows it builds with the command-line Android SDK that Handbook §9 sets up, with no Android Studio or emulator, and installs on a phone over USB. Whether Windows builds move to EAS is still open there; say so rather than guessing. Rebuild only after adding a package with native code or changing native config in `app.json` (Handbook §10). When a native module fails to load, check whether the installed build predates the package before debugging the code.

---

## Local rules

- **Sentry never sees the screen.** `Sentry.init` in `src/app/_layout.tsx` keeps `sendDefaultPii`, `attachScreenshot` and `attachViewHierarchy` off, and the app has no replay integration. A screenshot, a view hierarchy or a replay sends what is on screen to a third party, and on this app that is photos of faces, including people who turned on Do Not Publish. Never turn one on, not even to debug a crash.
- **Source maps upload only from release builds.** A local debug build uploads nothing and needs no Sentry token. An EAS build uploads them with `SENTRY_AUTH_TOKEN` from its EAS environment. A local release build needs `SENTRY_DISABLE_AUTO_UPLOAD=true` unless that token is set.
- **Styling is NativeWind v4 with tokens from `tailwind.config.js` and `global.css` in this folder**, the only two files allowed a hex value. Never a hardcoded hex in a component; dark mode depends on it. Native config is the exception, because no stylesheet reaches it before the app starts: the splash and icon colours in `app.json` and the dialog accent in `plugins/with-android-theme.js` copy values from `global.css`, so a change to the cream or the gold changes them too, and takes a rebuild. The launch animation starts on the native splash's exact picture, so a change to `splash-icon.png` or its `imageWidth` changes `SPLASH_IMAGE_WIDTH` in `features/launch/iris-timeline.ts` too (D-168).
- **`className` works on React Native core components only.** NativeWind maps it on `View`, `Text`, `Pressable` and the rest of `react-native`, and a third-party component such as `SafeAreaView` ignores it. Pass that component `style`, or put the classes on a `View` inside it.
- **`react-native-css-interop` and `@sentry/cli` are direct dependencies on purpose.** pnpm's isolated installs hide a package's dependencies from the app. NativeWind's Babel step imports css-interop from the app's own files, and Sentry's Gradle upload step looks for `@sentry/cli` from `android/`, so a release build fails without it. Pin each to the exact version its parent (`nativewind`, `@sentry/react-native`) depends on, and bump them together.
- **Fonts load in `src/app/_layout.tsx` with `useFonts`**, keyed by the family names `tailwind.config.js` uses. A weight added to the type scale goes in both files. Styling, tokens and fonts are JavaScript and assets, so none of them needs a native rebuild.
- **A design image sets layout and direction, never sizes or behavior.** Sizes, targets, gestures and accessibility follow hb §15's platform rules, and type and spacing are one scale for both platforms (D-202). The spec decides behavior. A screen with no image is built in the style of the screens already in `src/features/`, from the same `components/ui/` pieces. The slice skill's mobile build asks for images once and never insists.
- **Gestures and animation use Reanimated worklets**, not the JS-driven `Animated` API.
- **Never add or drop `border-dashed` on a view that holds an image.** On Android the image inside stopped drawing once the dashed border was removed. Draw a dashed outline as its own absolutely placed view that comes and goes, as `features/events/cover-field.tsx` does.
- **No `AsyncStorage` patterns.** `react-native-mmkv` for key-value, SQLite for the queue.
- Simulators fake camera and GPS badly. Develop the viewfinder and the verification gate on a real phone, not at the end.
- Types crossing the API boundary come from `packages/shared-types`. Do not redeclare a shape locally.
- Tests go in `__tests__/`, on jest-expo 58 and Jest 30. Render components and hooks with `test-support/renderer.ts`, which runs `test-renderer` from jest-expo's own dependencies; react-test-renderer is deprecated and jest-expo no longer brings it. Import from `@jest/globals`, and load a module under test with `jest.requireActual` inside `jest.isolateModules`, never a dynamic `import()`. babel-preset-expo leaves `import()` untransformed, and Jest's CommonJS runtime refuses it.

---

## Three pieces of UI that carry real weight

- **The self-visible marker** (spec §4.11): a static lock badge on the photo plus a metadata line, shown when a Do Not Publish user views a photo of themselves. It is the only way they can distinguish "blur is working" from "the match failed and everyone can see me." Static badge, not a positioned box. Draw it from the serving endpoint's own-variant flag; the app never knows who the subjects are (D-86). The fix for a face it missed is a blur region, which Guests and the Admin can draw and a Photographer never sees (D-83).
- **Do Not Publish is not a toggle, and it is per event** (spec §2.5.11, D-129): the row in that event's Event Preferences → explanation screen → checkbox → confirm → permanent static "Active" badge for that event. Activation is blocked without an accepted reference in that event, and the last one there cannot be deleted while it is on there (root invariant 8). Reference photos are per event too, in Event Preferences (D-141).
- **Deleting a photo is permanent** (D-130). Only the uploader and the Admin see Delete. It confirms in a destructive action sheet on iOS and a dialog on Android, and offers no Undo.
