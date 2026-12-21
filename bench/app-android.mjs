#!/usr/bin/env node
// The app metrics on an Android phone (D-188, D-196), against the release bench build
// me.momentlens.app.bench, signed in as bench-guest (setup.mjs). The real install is never touched.
//
//   SUPABASE_PUBLISHABLE_KEY=... node bench/app-android.mjs --device "Pixel 7 Pro" [--runs 10]
//     [--input uhid]
//
// The phone is driven with adb alone. One untimed pass reads each screen's accessibility tree for
// where to tap (lib/ui.mjs). The measured rounds then tap those points with `adb shell input`, under
// 0.1 s a tap, and learn that a tap landed from the app's own marks, streamed from logcat as they
// print. A Maestro flow took about 7.5 s a tap and polled the screen to see where it was.
// `--input uhid` taps through a virtual touchscreen instead (lib/uhid.mjs), for a Xiaomi phone,
// which refuses `adb shell input`. The timings start at the app's own input event either way.
//
// Before every cold start the app is force-stopped and compiled the same way, `-m verify`, which is
// where a fresh install sits, as a Guest's phone is on the wedding day (D-196). Nothing may be in
// the upload queue when the app is force-stopped (spec §5.4), so capture runs last and the script
// waits for every shot to reach the album.
//
// From logcat, on the phone's own clock:
//   cold start      wm_create_activity (system_server takes the launch) to the first-usable mark
//   shutter to album  a shutter mark to the tile-shown mark of the photo it took; one shot, and a
//                     burst of 5 from the first shutter to the last tile
// From a Perfetto trace (lib/trace.mjs): touch acknowledgement and touch to destination at p90, and
// dropped frames in each of the five transitions.
// From dumpsys: memory (total PSS after the transitions) and the APK's size.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createApi } from './lib/api.mjs';
import { recordRun, ROOT } from './lib/result.mjs';
import { assertLive, readState } from './lib/state.mjs';
import { metric, single } from './lib/stats.mjs';
import {
  alignLogs,
  framesBetween,
  marks,
  readTrace,
  startTrace,
  stopTrace,
  streamMarks,
  timeStep,
  traceProcessorVersion,
} from './lib/trace.mjs';
import { center, findNode, parseUiDump } from './lib/ui.mjs';
import { panelSize, startUhid } from './lib/uhid.mjs';

const PKG = 'me.momentlens.app.bench';
const RUNS_DIR = join(ROOT, 'bench', '.runs');
// My Media's camera button, labelled with the live sub-event's name.
const OPEN_CAMERA = /^Open camera for /;

const { values: args } = parseArgs({
  options: {
    device: { type: 'string' },
    serial: { type: 'string' },
    runs: { type: 'string', default: '10' },
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    'skip-capture': { type: 'boolean', default: false },
    input: { type: 'string', default: 'adb' },
  },
});

const adbArgs = args.serial ? ['-s', args.serial] : [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function adb(...a) {
  const r = spawnSync('adb', [...adbArgs, ...a], { encoding: 'utf8', maxBuffer: 64e6 });
  if (r.status !== 0)
    throw new Error(`adb ${a.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout;
}
const sh = (cmd) => adb('shell', cmd).trim();
const hostMark = (kind, name, i) => sh(`log -t MLBENCH_HOST "${kind} ${name} ${i}"`);
// The virtual touchscreen and keys, when --input uhid started them.
let uhid = null;
const tap = ([x, y]) => (uhid ? uhid.tap(x, y) : sh(`input tap ${x} ${y}`));
const key = (name) => (uhid ? uhid[name]() : sh(`input keyevent KEYCODE_${name.toUpperCase()}`));
const swipe = (x1, y1, x2, y2, ms) =>
  uhid ? uhid.swipe(x1, y1, x2, y2, ms) : sh(`input swipe ${x1} ${y1} ${x2} ${y2} ${ms}`);

// A round's marks, kept beside its trace so a failed round can be read afterwards: the phone's
// ring buffer has dropped them within minutes.
function saveMarks(path, lines) {
  writeFileSync(path, lines.map((l) => `${l.ns} ${l.tag}: ${l.msg}\n`).join(''));
}

function toolVersion(cmd, flag = '--version') {
  const r = spawnSync(cmd, [flag], { encoding: 'utf8' });
  if (r.error || r.status !== 0)
    throw new Error(`${cmd} is not installed (bench/README.md, "Setup").`);
  return (r.stdout || r.stderr).trim().split('\n')[0];
}

const appMarks = (lines) =>
  lines
    .filter((l) => l.tag === 'ReactNativeJS' && l.msg.startsWith('MLBENCH '))
    .flatMap((l) => {
      try {
        return [JSON.parse(l.msg.slice(8))];
      } catch {
        return [];
      }
    });
const phoneNow = () => sh('date +%s.%N').slice(0, 14);
const screen = (name) => (m) => m.mark === `screen-${name}`;
const isMark = (name) => (m) => m.mark === name;

// The first app mark from line `from` of a stream on that passes `test`. Node is already reading
// the stream, so a mark is seen within about 25 ms of logcat printing it.
async function waitMark(log, from, test, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = appMarks(log.lines.slice(from)).find(test);
    if (hit) return hit;
    if (Date.now() > deadline) throw new Error(`No ${what} within ${timeoutMs / 1000} s`);
    await sleep(25);
  }
}

// Taps a point and waits for the destination's screen mark.
async function go(log, point, name) {
  const from = log.lines.length;
  tap(point);
  return waitMark(log, from, screen(name), 15000, `screen-${name} mark after the tap at ${point}`);
}

async function back(log, name) {
  const from = log.lines.length;
  key('back');
  return waitMark(log, from, screen(name), 15000, `screen-${name} mark after Back`);
}

// The screen's accessibility tree, read again each second until `want` finds what it needs. A dump
// takes about 2.3 s and loads the phone, so none runs inside a measured step.
async function screenNodes(want, what, tries = 8) {
  let nodes = [];
  for (let k = 0; k < tries; k += 1) {
    const r = spawnSync('adb', [...adbArgs, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], {
      encoding: 'utf8',
      maxBuffer: 16e6,
      timeout: 30000,
    });
    nodes = parseUiDump(r.stdout ?? '');
    if (want(nodes)) return nodes;
    await sleep(1000);
  }
  const seen = nodes
    .map((n) => n.desc || n.text)
    .filter(Boolean)
    .slice(0, 12)
    .join(' | ');
  throw new Error(`${what} never appeared. On screen: ${seen || 'nothing; the dump failed'}`);
}
async function locate(label, what) {
  return center(findNode(await screenNodes((ns) => findNode(ns, label), what), label));
}
let panel;
async function scrollDown() {
  panel ??= panelSize(adbArgs);
  const [w, h] = panel;
  // Held still at the end, so the list stops where the finger lifts and every round scrolls the
  // same distance.
  await swipe(w / 2, h * 0.7, w / 2, h * 0.35, 600);
  await sleep(800);
}
// As locate, scrolling down up to three times for a row below the fold: a phone whose earlier
// bench events are still live lists them first. Returns the point and how many scrolls it took.
async function scrollTo(label, what) {
  for (let s = 0; ; s += 1) {
    try {
      const nodes = await screenNodes((ns) => findNode(ns, label), what, s === 0 ? 4 : 2);
      return { point: center(findNode(nodes, label)), scrolls: s };
    } catch (e) {
      if (s === 3) throw e;
      await scrollDown();
    }
  }
}

// The launch's wm_create_activity line in logcat's events buffer, in phone epoch ms.
function launchedAt(since) {
  const line = adb('logcat', '-d', '-v', 'epoch', '-b', 'events', '-T', since)
    .split('\n')
    .find((l) => l.includes('wm_create_activity') && l.includes(`${PKG}/.MainActivity`));
  const t = line?.match(/^\s*(\d+\.\d+)\s/)?.[1];
  if (!t) throw new Error('No wm_create_activity line for the launch');
  return Math.round(Number(t) * 1000);
}

function compileState() {
  const line = adb('shell', 'dumpsys', 'package', PKG)
    .split('\n')
    .find((l) => l.includes('[status='));
  return (
    line
      ?.match(/\[status=([^\]]+)\] \[reason=([^\]]+)\]/)
      ?.slice(1)
      .join(', ') ?? 'unknown'
  );
}

// The phone's default network as ConnectivityService names it, such as "MOBILE[LTE]" or "WIFI[]".
// Album loads and shutter to album travel over it, so a result names it beside the numbers.
function defaultNetwork() {
  const dump = adb('shell', 'dumpsys', 'connectivity');
  const id = dump.match(/Active default network: (\d+)/)?.[1];
  if (!id) return 'none';
  const agent = dump.split('\n').find((l) => l.includes(`NetworkAgentInfo{network{${id}}`));
  // Mobile data prints a subtype, ni{MOBILE[LTE] ...}; Wi-Fi on Android 17 prints none, ni{WIFI ...}.
  return agent?.match(/ni\{(\w+(?:\[[^\]]*\])?)/)?.[1] ?? 'unknown';
}

async function launch(log) {
  sh(`am force-stop ${PKG}`);
  const from = log.lines.length;
  sh(`am start -n ${PKG}/.MainActivity`);
  return waitMark(log, from, isMark('first-usable'), 30000, 'first-usable mark');
}

// Where each tap of a round lands, read from the screens once, untimed. Every round taps the same
// points, and each step checks its destination's mark, so a point that moved fails the round by
// name instead of timing the wrong screen.
async function discover(eventName) {
  const log = streamMarks(adbArgs, phoneNow());
  try {
    await launch(log);
    const row = await scrollTo(eventName, `The "${eventName}" row on Events`);
    const at = { event: row.point, eventName, eventScrolls: row.scrolls };
    await go(log, at.event, 'home');
    const home = await screenNodes(
      (ns) => findNode(ns, 'Event photo') && findNode(ns, 'My Media'),
      'A photo tile on Home',
    );
    at.tile = center(findNode(home, 'Event photo'));
    at.home = center(findNode(home, 'Home'));
    at.myMedia = center(findNode(home, 'My Media'));
    await go(log, at.myMedia, 'my-media');
    at.camera = await locate(OPEN_CAMERA, 'The camera button on My Media');
    return at;
  } finally {
    await log.stop();
  }
}

async function coldStart(log, i) {
  sh(`am force-stop ${PKG}`);
  sh(`cmd package compile -f -m verify ${PKG}`);
  await sleep(1000);
  const since = phoneNow();
  hostMark('go', 'launch', i);
  const usable = await launch(log);
  await sleep(1500);
  hostMark('end', 'launch', i);
  return usable.t - launchedAt(since);
}

// The four tapped transitions. Each step is its start mark and its tap in one adb call, the
// destination's mark, a second for the transition's frames, then its end mark.
const TRANSITIONS = [
  { name: 'events_to_home', at: 'event', screen: 'home' },
  { name: 'tile_to_viewer', at: 'tile', screen: 'viewer' },
  { name: 'home_to_my_media', at: 'myMedia', screen: 'my-media' },
  { name: 'my_media_to_capture', at: 'camera', screen: 'capture' },
];

async function transitions(log, i, at) {
  for (const t of TRANSITIONS) {
    // The grid must hold a tile before one is tapped.
    if (t.name === 'tile_to_viewer')
      await waitMark(log, 0, isMark('tile-shown'), 15000, 'tile-shown mark on Home');
    // A row below the fold is scrolled to and read again before the step's mark, so neither the
    // scroll nor the dump is timed.
    if (t.name === 'events_to_home' && at.eventScrolls > 0) {
      for (let k = 0; k < at.eventScrolls; k += 1) await scrollDown();
      at.event = await locate(at.eventName, `The "${at.eventName}" row on Events`);
    }
    const [x, y] = at[t.at];
    const from = log.lines.length;
    if (uhid) {
      hostMark('go', t.name, i);
      tap([x, y]);
    } else sh(`log -t MLBENCH_HOST "go ${t.name} ${i}"; input tap ${x} ${y}`);
    await waitMark(
      log,
      from,
      screen(t.screen),
      15000,
      `screen-${t.screen} mark after the ${t.name} tap at ${x},${y}`,
    );
    await sleep(1000);
    hostMark('end', t.name, i);
    // Out of the viewer, and a second for the way back to finish before the next step starts.
    if (t.name === 'tile_to_viewer') {
      await back(log, 'home');
      await sleep(1000);
    }
  }
  // The round ends on Capture: the next round's force-stop closes the camera.
}

async function knownMedia(api, state) {
  const guest = await api.signIn(state.guest.email, state.password);
  const known = new Set();
  let cursor;
  do {
    const page = api.expect(
      await api.call(
        'GET',
        `/events/${state.capture.id}/media${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`,
        { token: guest.token },
      ),
      [200],
      'GET album',
    );
    page.media.forEach((m) => known.add(m.id));
    cursor = page.nextCursor;
  } while (cursor);
  return known;
}

// From Home: opens the camera, presses until it has taken `shots`, returns to Home and waits for
// each new photo's tile. The shutter is pressed every 250 ms: a press while the last shot is still
// being saved finds the button disabled and does nothing, so each shot is taken within 250 ms of
// the camera being ready for it.
async function shoot(log, at, known, shots) {
  // A second on Home first, as the timed rounds wait between steps. On SDK 58 the screen-home mark
  // can arrive before the native tab bar takes taps, and a tap that early is dropped (S-34).
  await sleep(1000);
  await go(log, at.myMedia, 'my-media');
  await go(log, await locate(OPEN_CAMERA, 'The camera button on My Media'), 'capture');
  const shutter = center(
    findNode(
      await screenNodes((ns) => findNode(ns, 'Take photo')?.enabled, 'An enabled "Take photo"'),
      'Take photo',
    ),
  );
  const from = log.lines.length;
  const taken = () => appMarks(log.lines.slice(from)).filter(isMark('shutter'));
  // A shot that failed to save, or saved without joining the queue, never reaches the album, so
  // the round stops on it rather than waiting 10 minutes for its tile.
  const checkVoid = () => {
    if (appMarks(log.lines.slice(from)).some(isMark('shutter-void')))
      throw new Error('A shot failed to save or did not join the upload queue (shutter-void mark)');
  };
  const deadline = Date.now() + 30000;
  // The shutter mark prints at the press the camera admits, and the camera then stays busy for the
  // whole capture, so the last mark reaches this loop long before the camera could take a sixth.
  while (taken().length < shots) {
    if (Date.now() > deadline) throw new Error(`The camera took ${taken().length} of ${shots}`);
    checkVoid();
    tap(shutter);
    await sleep(250);
  }
  // Back while the camera is still saving the last shot aborts it, and the photo is lost (#301).
  // `adb shell input` took long enough to start that its Back always came after the save; a uhid
  // key arrives at once. The viewfinder enables its shutter again once the shot is saved.
  await screenNodes(
    (ns) => findNode(ns, 'Take photo')?.enabled,
    'An enabled "Take photo" after the last shot',
  );
  checkVoid();
  await back(log, 'my-media');
  // As above: the tab bar drops a tap that comes right after the screen mark.
  await sleep(1000);
  await go(log, at.home, 'home');
  const shutters = taken();
  if (shutters.length !== shots)
    throw new Error(`Asked for ${shots} shots, the camera took ${shutters.length}`);

  // The first tile-shown mark of each new photo, by id.
  const newTiles = () => {
    const byId = new Map();
    for (const m of appMarks(log.lines.slice(from)))
      if (m.mark === 'tile-shown' && !known.has(m.id) && !byId.has(m.id)) byId.set(m.id, m.t);
    return byId;
  };
  const end = Date.now() + 10 * 60 * 1000;
  let tiles = newTiles();
  for (let k = 1; tiles.size < shots && Date.now() < end; k += 1) {
    checkVoid();
    await sleep(500);
    // The screen goes off after 5 minutes without a touch, and an app in the background shows
    // no tiles. A wake key resets that timer and never reaches the app.
    if (k % 120 === 0) key('wake');
    tiles = newTiles();
  }
  if (tiles.size < shots)
    throw new Error(`${tiles.size} of ${shots} new tiles shown after 10 minutes`);
  for (const id of tiles.keys()) known.add(id);
  // Tiles appear newest first and shots are not tied to ids, so a burst is timed as a whole:
  // the first shutter to the last tile.
  return Math.max(...tiles.values()) - shutters[0].t;
}

async function capture(api, state, at, runDir) {
  const known = await knownMedia(api, state);
  const log = streamMarks(adbArgs, phoneNow());
  try {
    await launch(log);
    await go(
      log,
      (await scrollTo(state.capture.name, `The "${state.capture.name}" row`)).point,
      'home',
    );
    const one = await shoot(log, at, known, 1);
    const burst = await shoot(log, at, known, 5);
    return { one, burst };
  } finally {
    saveMarks(join(runDir, 'capture.marks.txt'), await log.stop());
  }
}

async function main() {
  if (!args.device)
    throw new Error(
      'Name the phone: --device "Pixel 7 Pro". Results compare only within one device.',
    );
  const runs = Number(args.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number above 0');
  if (!['adb', 'uhid'].includes(args.input)) throw new Error('--input is adb or uhid');
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) throw new Error('Set SUPABASE_PUBLISHABLE_KEY, from apps/mobile/.env.');
  const tools = {
    trace_processor: traceProcessorVersion(),
    adb: toolVersion('adb', 'version'),
  };
  if (!sh(`pm list packages ${PKG}`).includes(PKG))
    throw new Error(`${PKG} is not installed. Build the bench variant (bench/README.md).`);
  const state = readState(args['base-url']);
  assertLive(state.album);
  if (!args['skip-capture']) assertLive(state.capture);
  const api = createApi({ baseUrl: args['base-url'], publishableKey });
  const apk = sh(`pm path ${PKG}`)
    .replace(/^package:/, '')
    .split('\n')[0];
  const runDir = join(RUNS_DIR, new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(runDir, { recursive: true });
  // A Maestro driver left running by the e2e flows holds the phone's one UI automation connection,
  // and `uiautomator dump` is killed while it does. Stopping a package that is not installed is a
  // no-op.
  sh('am force-stop dev.mobile.maestro');
  if (args.input === 'uhid') uhid = await startUhid(adbArgs);
  try {
    await record({ runs, tools, state, api, apk, runDir });
  } finally {
    await uhid?.stop();
  }
}

async function record({ runs, tools, state, api, apk, runDir }) {
  const { path } = await recordRun({
    kind: 'app-android',
    device: {
      name: args.device,
      model: sh('getprop ro.product.model'),
      os: `Android ${sh('getprop ro.build.version.release')} (API ${sh('getprop ro.build.version.sdk')})`,
      fingerprint: sh('getprop ro.build.fingerprint'),
    },
    tools,
    conditions: {
      runs,
      app_id: PKG,
      album_event: state.album.name,
      capture_event: state.capture.name,
      network: defaultNetwork(),
      input: args.input === 'uhid' ? 'uhid' : 'adb input',
    },
    measure: async () => {
      const at = await discover(state.album.name);
      console.error(`Tap points: ${JSON.stringify(at)}`);
      const cold = [];
      const steps = Object.fromEntries([
        ['launch_to_events', []],
        ...TRANSITIONS.map((t) => [t.name, []]),
      ]);
      for (let i = 0; i < runs; i += 1) {
        const log = streamMarks(adbArgs, phoneNow());
        const traceFile = join(runDir, `run-${i}.pftrace`);
        let lines;
        try {
          const pid = await startTrace(adbArgs, PKG);
          try {
            cold.push(await coldStart(log, i));
            await transitions(log, i, at);
          } finally {
            await stopTrace(adbArgs, pid, traceFile);
          }
        } finally {
          lines = await log.stop();
          saveMarks(join(runDir, `run-${i}.marks.txt`), lines);
        }
        const trace = readTrace(traceFile, PKG);
        const all = marks(alignLogs(trace.clock, lines));
        const launchGo = all.find((m) => m.host === 'go' && m.name === 'launch');
        const launchEnd = all.find((m) => m.host === 'end' && m.name === 'launch');
        if (!launchGo || !launchEnd) throw new Error('Logcat has no launch markers for this round');
        steps.launch_to_events.push(framesBetween(trace, launchGo.ts, launchEnd.ts));
        for (const t of TRANSITIONS) steps[t.name].push(timeStep(trace, all, t.name, i, t.screen));
        console.error(`run ${i + 1} of ${runs}: cold start ${cold.at(-1)} ms`);
      }
      const art = compileState();
      const pss = Number(adb('shell', 'dumpsys', 'meminfo', PKG).match(/TOTAL PSS:\s+(\d+)/)?.[1]);

      const metrics = {
        cold_start_ms: metric(cold, { unit: 'ms', stat: 'p50' }),
        apk_bytes: single(Number(sh(`stat -c %s ${apk}`)), { unit: 'bytes' }),
      };
      if (Number.isFinite(pss)) metrics.memory_pss_kb = single(pss, { unit: 'KB' });
      const tapped = TRANSITIONS.flatMap((t) => steps[t.name]);
      metrics.touch_ack_p90_ms = metric(
        tapped.map((s) => s.ackMs).filter((v) => v !== null),
        { unit: 'ms', stat: 'p90' },
      );
      metrics.touch_to_destination_p90_ms = metric(
        tapped.map((s) => s.destinationMs).filter((v) => v !== null),
        { unit: 'ms', stat: 'p90' },
      );
      for (const [name, list] of Object.entries(steps)) {
        metrics[`dropped_frames_${name}`] = {
          value: list.reduce((sum, s) => sum + s.dropped, 0),
          stat: 'single',
          unit: 'frames',
          better: 'lower',
          samples: list.length,
          frames_drawn: list.reduce((sum, s) => sum + s.frames, 0),
          self_jank: list.reduce((sum, s) => sum + s.selfJank, 0),
        };
      }
      if (!args['skip-capture']) {
        const shot = await capture(api, state, at, runDir);
        metrics.shutter_to_album_one_ms = single(shot.one, { unit: 'ms' });
        metrics.shutter_to_album_burst5_ms = single(shot.burst, { unit: 'ms' });
      }
      return { metrics, device: { art_compile: art } };
    },
  });
  console.log(`Recorded ${path}. Traces are in ${runDir}, which git ignores.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
