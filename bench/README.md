# Bench

Scripts that measure D-188's metric set, as D-196 defines it, into `results/` as JSON, and a report that compares each result with the one before it on the same device. A phase gate reads the report: every metric more than 10% worse gets a fix or a written reason.

| Script | Measures | Runs against |
|---|---|---|
| `ci.mjs` | JS bundle size, and that the bundle holds no screen catalog (D-198); API microbenchmarks | nothing shared; CI runs it on every PR that can change them |
| `app-android.mjs` | cold start, touch acknowledgement p90, touch to destination p90, dropped frames in the five transitions, memory, APK size, shutter to album (one shot and a burst of 5) | the phone and the dev server |
| `app-ios-sim.mjs` | cold start, indicative only | the pinned Xcode's simulator and the dev server |
| `server.mjs` | p50 and p95 per endpoint, requests a second per core, Realtime p95 delivery, closes and errors | the dev server, at 150 Guests for 5 minutes |
| `worker.mjs` | photos a second, upload-to-published p50 and p95 | the dev server's worker |
| `ab.mjs` | S-62's six versions of the API against each other: same answers, failures, CPU, P95 and memory (D-220) | a throwaway database, on this machine or beside the dev server's API |
| `video.mjs` | S-68's video work: one clip blurred on Modal, on Colab and on the dev server's CPU, the two face trackers, and a clip's upload from a phone (D-193, D-228) | Modal, Colab, the dev server or a phone, and the dev bucket |
| `report.mjs` | tables and SVG charts from `results/` | nothing |
| `setup.mjs` | makes the bench accounts and events | the dev server |

## The shared server comes first

`setup.mjs`, `server.mjs`, `worker.mjs` and the app runs all use the dev server, which stays deallocated while nobody needs it. An agent asks before starting the VM, every time, and asks again rather than retrying when the server does not answer (hb §13.4). Once it is up, the runs, the SSH tunnel and the bench events need no ask. The scripts never start the VM.

The VM is a burstable B-series machine. When its CPU credits run out it slows down without any sign in the VM itself, so `server.mjs` and `worker.mjs` read "CPU Credits Remaining" from Azure before and after, and refuse to record without it. When the credits are low, deallocating and starting the VM refills them to about 117. That takes the dev server down for a few minutes and needs Ukasha's yes each time (D-196).

## Setup

1. **Tools on the Mac**, none of them in a `package.json`:
   - adb, from Android's platform-tools. It drives the phone and reads its logcat. Each result records its version.
   - Perfetto `trace_processor_shell` v58.3, the Perfetto the Pixel 7 Pro runs. GitHub has no v58.3 release (it jumps from v58.2 to v59.1), so take the binary from Perfetto's build bucket, the one its own `tools/trace_processor` launcher downloads from:

     ```bash
     curl -fL -o ~/.local/bin/trace_processor_shell https://commondatastorage.googleapis.com/perfetto-luci-artifacts/v58.3/mac-arm64/trace_processor_shell
     chmod +x ~/.local/bin/trace_processor_shell
     shasum -a 256 ~/.local/bin/trace_processor_shell
     trace_processor_shell --version
     ```

     Perfetto's launcher lists no checksum for v58.3. The copy measured here was `99c75cf71711af7206fac27ae96017d91255a19f6a1afbd635dcf653821eda5d`, and `--version` printed `Perfetto v58.3-11fbaed83`. Any folder on `PATH` works. `app-android.mjs` refuses any other version.
   - k6 2.3.0, as `loadtest/README.md` says.
   - The Azure CLI, signed in (`az login`), for the CPU credits.

2. **Settings in the shell**, never in a committed file:

   ```bash
   export SUPABASE_PUBLISHABLE_KEY=<from apps/mobile/.env>
   export AZURE_VM_ID=<the dev VM's resource id, from the Azure portal or az vm show>
   ```

   `worker.mjs` also needs `DATABASE_URL` in the root `.env` pointed at the SSH tunnel (hb §13.4).

3. **The bench events**, once per server, and again whenever a run script asks for it:

   ```bash
   node bench/setup.mjs
   ```

   It writes `bench/.state/<host>.json`, which holds the bench accounts' password. Git ignores the folder; keep the file out of chat.

   Each bench event has one sub-event, live for 14 days from an hour before setup made it, the most spec §4.17 allows. Setup replaces any event with less than 2 days left by the next numbered one ("Bench album 2", "Bench capture 2"), and a capture or worker event also when 200 more uploads would pass its cap of 2,000. A new album means 200 fresh uploads to the dev server, so a week of runs costs one setup at most. The run scripts refuse an event that ends within 3 hours.

4. **The bench app**, a release build with its own app id, `me.momentlens.app.bench`, so a run never touches the real install (D-189).

   ```bash
   pnpm --filter mobile android:bench
   ```

   It always builds, because the app's JavaScript is inside it (hb §13.1). Open the bench app once, sign in as `bench-guest@momentlens.me` with the password from the state file, and allow the camera.

## Running

```bash
node bench/app-android.mjs --device "Pixel 7 Pro"
node bench/app-ios-sim.mjs
node bench/server.mjs
node bench/worker.mjs
node bench/report.mjs --charts bench/.runs/charts
```

On a Xiaomi phone such as the Redmi Note 10 Pro, add `--input uhid`. MIUI refuses `adb shell input` until "USB debugging (Security settings)" is on, and that toggle needs a SIM with credit and a Mi account. With `--input uhid` the script holds a virtual touchscreen and a Back and Wake key pad open on the phone's `/dev/uhid` for the run, and taps through them (`lib/uhid.mjs`). The phone's kernel reports them as hardware, so MIUI checks nothing. Touch acknowledgement starts at the app's own input event either way, and the result records which input ran under `conditions.input`. The camera permission cannot be granted over adb there either: allow it in the bench app by hand.

`--device` names the phone in the result, and the report compares only results with the same name and kind. Use the same name every time: "Pixel 7 Pro", "Redmi Note 10 Pro". Keep the phone on the same network too: the result records it under `conditions.network` ("MOBILE[LTE]", "WIFI"), and album loads and shutter to album change with it.

`app-android.mjs` first makes one untimed pass through the app: it reads each screen's accessibility tree with `uiautomator dump` and keeps the point to tap for the event row, a photo tile, My Media, Home and the camera button (`lib/ui.mjs`). A dump takes about 2.3 s and loads the phone, so none runs in a measured step. Then it runs `--runs` rounds (10 by default). Each round force-stops the app, compiles it with `-m verify` (the state of a fresh install), cold-starts it under a Perfetto trace, then taps through the five transitions with `adb shell input tap` at the points it kept, under 0.1 s a tap. Each step waits for its destination's `screen-<name>` mark, so a tap that lands on the wrong screen fails the round by name instead of timing it. The trace gives the taps and frames. The marks (the script's step lines and the app's `MLBENCH` lines) come from logcat, streamed for the whole round and placed on trace time through the clock snapshots Perfetto writes into every trace, because Perfetto's own logcat source records nothing on a user build like the Pixel's. Last, it shoots one photo and then a burst of 5 in the current "Bench capture" event and waits for each tile on Home. It waits for every shot to be published before it finishes, because force-stopping the app with photos in its queue would lose them (spec §5.4). Traces go to `bench/.runs/`, which git ignores.

Maestro is not used. A flow took about 7.5 s a tap on the Pixel 7 Pro, most of it spent polling the screen. A Maestro driver left on the phone by an e2e run holds Android's one UI automation connection and kills `uiautomator dump`, so the script stops it (`dev.mobile.maestro`) before it starts.

To measure the worker under load, start `worker.mjs --during-server-run` about a minute into `server.mjs`'s hold.

## Comparing versions of the API (S-62)

`ab.mjs` runs versions of the API side by side on one machine. Each is a tag, `ab/<version>`, listed in `ab/cells.json`. The rules for the gates, the scorecard and the winner are in `docs/WorkSlices.md`, S-62's notes. It needs Docker, k6, Node, pnpm and Bun 1.5.0 (`bun` on `PATH`, or its path in `BUN`).

```bash
git fetch --tags
pnpm install --frozen-lockfile --ignore-scripts --filter api...
node bench/ab.mjs build
node bench/ab.mjs up
node bench/ab.mjs gates
node bench/ab.mjs run api
node bench/ab.mjs run server
node bench/ab.mjs down
node bench/ab.mjs record --device "dev server"
```

- **`gates`** asks every version the same 69 requests and compares status, body and headers with today's API. Then it freezes the database 10 times, sends slow and malformed requests, makes three calls fail at once, and stops each version with 40 requests running. A version that fails anything cannot win.
- **`run api`** times the API alone. Each version talks to `ab/replay.mjs`, a fake Postgres that learned its answers from the real one, so the API does all its work and the database costs almost nothing. Before timing, the run checks that the fake gives the real answers. It throws the run away if a timed request reached the real database.
- **`run server`** times the API with real Postgres, at a fixed rate, and again with 800 connections open.
- **Turns.** Every version stays up. Each round gives each one a short turn, in a new random order. Today's API is in twice, and the gap between the two is the noise. On Linux the API, the database and k6 each keep to cores of their own.
- **`record`** writes one result to `results/`. It refuses when a gate or a run is missing, when they measured different commits, when a version differs from its tag, or when the VM ended with under 20 CPU credits. Run it where `az` is signed in: copy `bench/.runs/ab/*.json` there from the server first.
- **A Mac's numbers are a hint.** macOS cannot keep a program to one core, and it compresses the memory of a process that waits, so its memory column means nothing.

## Video (S-68)

`video.mjs` cuts a clip to what the app will send (upright, 1080p, 30 frames a second, 60 s), then times the work S-73 will do with it: find the faces, join them into people, blur, encode N+1 HEVC files, and store them in R2.

```bash
S68_GPU=A10 modal deploy bench/video/modal_app.py
S68_GPU=A10 node bench/video.mjs modal --clip <file>
S68_GPU=A10 modal deploy bench/video/sam2_speed.py
S68_GPU=A10 node bench/video.mjs track --clip <file>
node bench/video.mjs colab --clip <file>
node bench/video.mjs server --clip <file>
node bench/video.mjs mac --clip <file>
node bench/video.mjs put --clip <file> --serial <from adb devices>
node bench/video.mjs clean
```

- **Clips.** Only a file listed in `video/clips.sha256` runs. The clips show real people, so they stay out of git.
- **Tools.** `modal` 1.7.1 and `google-colab-cli` 0.8.1, both from `uv tool install`, and ffmpeg on the Mac. The face models go in `bench/.runs/video/models/`: `det_10g.onnx` and `w600k_r50.onnx` from buffalo_l, `det_500m.onnx` and `edgeface_base.onnx` from S-86.
- **Modal** runs only with its spend limit at $0 (D-194). A deployed app costs nothing while idle. Remove it with `modal app stop`.
- **`server`** needs the VM up, which needs a yes each time, and `AZURE_VM_ID`. It builds a Docker image there and deletes it after. `--plan k1,k5` looks for faces on every frame, then on every 5th.
- **`mac`** uses the Neural Engine and the Mac's own encoder, from a file to files, with no network in the time.
- **Each machine has its own settings**, in `ENCODERS` and `load_models` in `video/pipeline.py`. The steps measure each at its best, so their times do not compare the machines on equal terms.
- **`S68_REGION` and `S68_ROUTE`** pin Modal's GPU to a region and its requests to an entry point, each as an app of its own. Neither helped (`docs/Benchmarks.md`, section 5.7).
- **Colab** is asked for the GPU in `S68_GPU`, as Modal is. The step stops only the sessions it started, and ends only once Colab lists none of them.
- **`put`** sends each byte through the phone's own connection: curl on the Mac opens each connection through `adb shell nc`. Turn the phone's Wi-Fi off first. The script refuses a phone that is not on mobile data.
- **A GPU run that used the CPU fails.** The script checks the encoder and ONNX Runtime's provider in every result.
- **Objects** go under `spike/s-68/` in the dev bucket. A step deletes its own when it ends. `clean` deletes what stopped steps left, so run it when no step is running.
- **`--plan cold,warm`** runs part of a step, and `--repeat 3` sets how often. Every clip's numbers also go to `bench/.runs/video/raw.jsonl` as it finishes, so a step that stops late loses nothing.
- **Times.** `video_cold_s`, `video_warm_s` and `video_burst_s` run from the request to the answer, which comes after the last file is in R2. `video_cold_ready_s` is the part before the clip's own work: waiting for a GPU, the container and the models.

## What each number means

- **Cold start**: from `wm_create_activity`, when Android's system server takes the launch, to the app's `first-usable` mark, when the launch animation is gone and Events shows its list. Both are logcat times on the phone's clock.
- **Touch acknowledgement**: from the app receiving a tap to the end of its next frame.
- **Touch to destination**: from the tap to the end of the first frame after the destination's `screen-<name>` mark, content or placeholder. A frame's end in Perfetto's frame timeline is when it was ready for the display, not when the display showed it, so both touch numbers stop at "frame ready".
- **Dropped frames**: frames in the step that Perfetto's `jank_tag` marks as Self Jank, Other Jank or Dropped Frame, the three a person can see. Buffer Stuffing (late but smooth) and Non-perceivable Jank (nothing was animating) are not counted. `self_jank` beside each count is the part Perfetto blames on the app; the rest is SurfaceFlinger or the display, so a rise in the count without a rise in `self_jank` points at the phone, not the code.
- **The five transitions**: launch to Events, Events to an event's Home, an album tile to the viewer, Home to My Media, and My Media to Capture. The camera opens only from My Media (D-196).
- **Shutter to album**: from the press the camera took (the `shutter` mark) to the new photo's tile on Home (`tile-shown`), on the phone's clock. A burst is 5 shots, timed from the first shutter mark to the last new tile. The script presses the shutter every 250 ms until the camera has taken 5; a press while the last shot is still saving finds the button disabled and does nothing, so each shot is taken within 250 ms of the camera being ready for it.
- **Messages lost** is not measured yet. `loadtest/guests.js` counts the messages a phone received, not the ones it should have.

## Results

`docs/Benchmarks.md` collects these results with the stress runs, the worker, the builds and CI. A PR that commits a result here adds it there too.

One JSON file per run, named `<date>-<commit>-<kind>-<device>.json`. Each holds the commit, whether the tree was dirty and which files differed, the device and its OS fingerprint, the app's ART compile state, the CPU credits, the tool versions, and every metric with its unit, sample count and which direction is better. `video` holds each clip's stages and settings in a result of kind `video`, and is `null` in the others.

`lib/result.mjs` refuses to write a result holding a URL, a JWT or an R2 signature, anywhere in it (invariant 3), and writes nothing for a run that fails or is stopped. A run on a tree with uncommitted changes is recorded and flagged dirty, and the report never uses it as a baseline.

The v1 baseline is the run made on the commit `main` holds after S-32 merges. A follow-up PR, `S-32: v1 baseline results`, commits those results, including one from `node bench/ci.mjs --record`, and that commit is tagged `v1` (D-196). CI compares the bundle with the newest committed `ci` result, so until then it reports and passes.

## Files

| File | What it does |
|---|---|
| `lib/result.mjs` | The result format, its two guards, and the dirty-tree flag |
| `lib/stats.mjs` | Nearest-rank percentiles |
| `lib/trace.mjs` | Starts and stops Perfetto on the phone, reads taps and frames from a trace, and streams logcat's marks onto trace time |
| `lib/api.mjs` | The Auth and API calls `setup.mjs` and `worker.mjs` make, and the upload path |
| `lib/azure.mjs` | The VM's CPU credits and size |
| `lib/state.mjs` | Where `setup.mjs` keeps the bench accounts and events |
| `api-micro.mts` | The API microbenchmarks, on the API's own test fakes |
| `ab/cells.json`, `ab/rig.mjs` | S-62's versions, and what its gates and runs share: the database, sessions, processes, CPU and memory |
| `ab/parity.mjs`, `ab/faults.mjs` | The two gates |
| `ab/replay.mjs` | The fake Postgres |
| `ab/score.mjs` | The rule for a winner |
| `ab/seed.sql`, `ab/kept.sql` | Made-up data, and the kept photo counts, for the throwaway database |
| `video/pipeline.py` | One clip in, N+1 blurred files out, on any machine. Also the encoder settings, CSRT, and what detecting less often misses |
| `video/modal_app.py`, `video/colab_job.py` | The same pipeline on Modal and on Colab |
| `video/sam2_speed.py` | SAM 2.1 tiny and small following one box |
| `video/put.mjs` | Uploads through the phone's connection |
| `lib/ui.mjs` | Reads a `uiautomator dump` and finds where to tap by exact label |
