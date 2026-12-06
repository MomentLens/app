#!/usr/bin/env node
// The app metrics on an Android phone (D-188, D-196), against the release bench build
// me.momentlens.app.bench, signed in as bench-guest (setup.mjs). The real install is never touched.
//
//   SUPABASE_PUBLISHABLE_KEY=... node bench/app-android.mjs --device "Pixel 7 Pro" [--runs 10]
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

const PKG = 'me.momentlens.app.bench';
const FLOWS = join(ROOT, 'bench', 'flows');
const RUNS_DIR = join(ROOT, 'bench', '.runs');

const { values: args } = parseArgs({
  options: {
    device: { type: 'string' },
    serial: { type: 'string' },
    runs: { type: 'string', default: '10' },
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    'skip-capture': { type: 'boolean', default: false },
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

// One flow, one tap. --no-reinstall-driver keeps Maestro's driver on the phone between flows:
// reinstalling it took 16 to 41 s a flow on the Pixel 7 Pro, against 7.5 s without.
function maestro(flow, env = {}) {
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const device = args.serial ? ['--device', args.serial] : [];
  const r = spawnSync(
    'maestro',
    [...device, 'test', '--no-reinstall-driver', ...envArgs, join(FLOWS, flow)],
    { encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`Maestro flow ${flow} failed:\n${r.stdout.slice(-2000)}`);
}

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

// Logcat lines since `since` (phone epoch seconds, as logcat -T takes them), main and events buffers.
function logcat(since) {
  return adb('logcat', '-d', '-v', 'epoch', '-b', 'main', '-b', 'events', '-T', since)
    .split('\n')
    .map((line) => {
      const m = line.match(/^\s*(\d+\.\d+)\s+\d+\s+\d+\s+\w\s+([^:]+?)\s*:\s(.*)$/);
      return m && { t: Math.round(Number(m[1]) * 1000), tag: m[2], msg: m[3] };
    })
    .filter(Boolean);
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

async function waitForMark(since, test, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = appMarks(logcat(since)).filter(test);
    if (found.length) return found;
    if (Date.now() > deadline) throw new Error(`No ${what} within ${timeoutMs / 1000} s`);
    await sleep(500);
  }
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
  return agent?.match(/ni\{(\w+\[[^\]]*\])/)?.[1] ?? 'unknown';
}

async function coldStart(i) {
  sh(`am force-stop ${PKG}`);
  sh(`cmd package compile -f -m verify ${PKG}`);
  await sleep(1000);
  const since = phoneNow();
  hostMark('go', 'launch', i);
  sh(`am start -n ${PKG}/.MainActivity`);
  const [usable] = await waitForMark(
    since,
    (m) => m.mark === 'first-usable',
    30000,
    'first-usable mark',
  );
  await sleep(1500);
  hostMark('end', 'launch', i);
  const created = logcat(since).find(
    (l) => l.tag === 'wm_create_activity' && l.msg.includes(`${PKG}/.MainActivity`),
  );
  if (!created) throw new Error('No wm_create_activity line for the launch');
  return usable.t - created.t;
}

// The four tapped transitions, as Maestro flows, each followed by its way back.
const TRANSITIONS = [
  { name: 'events_to_home', flow: 'open-event.yaml', screen: 'home', back: null },
  { name: 'tile_to_viewer', flow: 'open-photo.yaml', screen: 'viewer', back: 'back.yaml' },
  { name: 'home_to_my_media', flow: 'open-my-media.yaml', screen: 'my-media', back: null },
  {
    name: 'my_media_to_capture',
    flow: 'open-camera.yaml',
    screen: 'capture',
    back: 'close-camera.yaml',
  },
];

async function transitions(i, env) {
  for (const t of TRANSITIONS) {
    hostMark('go', t.name, i);
    maestro(t.flow, env);
    await sleep(1000);
    hostMark('end', t.name, i);
    if (t.back) maestro(t.back, env);
  }
  maestro('open-home.yaml', env);
  maestro('back.yaml', env);
}

// Shoots `shots` photos in the capture event and times each to its tile on Home.
async function shutterToAlbum(state, api, shots, runDir) {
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
  const env = { EVENT: state.capture.name };
  // Streamed, not dumped: the Maestro flows take seconds each, long enough for the phone's full
  // ring buffer to drop the shutter marks before a dump could read them.
  const log = streamMarks(adbArgs, phoneNow());
  try {
    maestro('open-event.yaml', env);
    maestro('open-my-media.yaml', env);
    maestro('open-camera.yaml', env);
    for (let s = 0; s < shots; s += 1) maestro('shutter.yaml', env);
    maestro('close-camera.yaml', env);
    maestro('open-home.yaml', env);
    const shutters = appMarks(log.lines).filter((m) => m.mark === 'shutter');
    if (shutters.length !== shots)
      throw new Error(`${shots} presses gave ${shutters.length} admitted shots`);
    // The first tile-shown mark of each new photo, by id.
    const newTiles = () => {
      const byId = new Map();
      for (const m of appMarks(log.lines))
        if (m.mark === 'tile-shown' && !known.has(m.id) && m.t > shutters[0].t && !byId.has(m.id))
          byId.set(m.id, m.t);
      return [...byId.values()];
    };
    const deadline = Date.now() + 10 * 60 * 1000;
    let tiles = newTiles();
    while (tiles.length < shots && Date.now() < deadline) {
      await sleep(1000);
      tiles = newTiles();
    }
    if (tiles.length < shots)
      throw new Error(`${tiles.length} of ${shots} new tiles shown after 10 minutes`);
    maestro('back.yaml', env);
    // Tiles appear newest first and shots are not tied to ids, so a burst is timed as a whole:
    // the first shutter to the last tile.
    return Math.max(...tiles) - shutters[0].t;
  } finally {
    saveMarks(join(runDir, `capture-${shots}.marks.txt`), await log.stop());
  }
}

async function main() {
  if (!args.device)
    throw new Error(
      'Name the phone: --device "Pixel 7 Pro". Results compare only within one device.',
    );
  const runs = Number(args.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number above 0');
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) throw new Error('Set SUPABASE_PUBLISHABLE_KEY, from apps/mobile/.env.');
  const tools = {
    maestro: toolVersion('maestro'),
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
    },
    measure: async () => {
      const cold = [];
      const steps = Object.fromEntries([
        ['launch_to_events', []],
        ...TRANSITIONS.map((t) => [t.name, []]),
      ]);
      const env = { EVENT: state.album.name };
      for (let i = 0; i < runs; i += 1) {
        const log = streamMarks(adbArgs, phoneNow());
        const traceFile = join(runDir, `run-${i}.pftrace`);
        let lines;
        try {
          const pid = await startTrace(adbArgs, PKG);
          try {
            cold.push(await coldStart(i));
            await transitions(i, env);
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
        metrics.shutter_to_album_one_ms = single(await shutterToAlbum(state, api, 1, runDir), {
          unit: 'ms',
        });
        metrics.shutter_to_album_burst5_ms = single(await shutterToAlbum(state, api, 5, runDir), {
          unit: 'ms',
        });
      }
      return { metrics, device: { art_compile: art } };
    },
  });
  console.log(`Recorded ${path}. Traces are in ${runDir}, which git ignores.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
