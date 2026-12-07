#!/usr/bin/env node
// Cold start on the iOS simulator of the Xcode that scripts/doctor.mjs pins (D-196). Indicative
// only: a simulator runs on the Mac's CPU, so its numbers never gate a phase. The camera, upload
// and frame timing need a real device and are not measured here.
//
//   node bench/app-ios-sim.mjs [--runs 10]
//
// Build and install the bench variant on the booted simulator first (bench/README.md), and sign it
// in as bench-guest once. The simulator shares the Mac's clock, so cold start is the Mac's time just
// before `simctl launch` to the app's first-usable mark, which the simulator's log carries.
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { recordRun } from './lib/result.mjs';
import { metric } from './lib/stats.mjs';

const BUNDLE = 'me.momentlens.app.bench';
const { values: args } = parseArgs({ options: { runs: { type: 'string', default: '10' } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, a) {
  const r = spawnSync(cmd, a, { encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`${cmd} ${a.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

function bootedDevice() {
  const list = JSON.parse(run('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']));
  const [runtime, devices] = Object.entries(list.devices).find(([, d]) => d.length) ?? [];
  if (!devices) throw new Error('No simulator is booted. Boot one from the pinned Xcode first.');
  return { ...devices[0], runtime: runtime.split('.').at(-1) };
}

// Streams the simulator's log and resolves with the first first-usable mark at or after `after`.
// React Native writes console.log to os_log at the info level, and `log stream` hides info
// messages unless --level asks for them, so without it no mark ever arrives.
function firstUsable(udid, after, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn('xcrun', [
      'simctl',
      'spawn',
      udid,
      'log',
      'stream',
      '--level',
      'info',
      '--style',
      'compact',
      '--predicate',
      'eventMessage CONTAINS "MLBENCH"',
    ]);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`No first-usable mark within ${timeoutMs / 1000} s`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      for (const json of chunk.match(/MLBENCH (\{[^\n]*?\})/g) ?? []) {
        const mark = JSON.parse(json.slice(8));
        if (mark.mark === 'first-usable' && mark.t >= after) {
          clearTimeout(timer);
          child.kill();
          resolve(mark);
        }
      }
    });
  });
}

async function main() {
  const runs = Number(args.runs);
  if (!Number.isInteger(runs) || runs < 1) throw new Error('--runs must be a whole number above 0');
  const device = bootedDevice();
  run('xcrun', ['simctl', 'get_app_container', device.udid, BUNDLE]);
  const xcode = run('xcodebuild', ['-version']).split('\n').join(' ');
  const { path } = await recordRun({
    kind: 'app-ios-sim',
    device: { name: `${device.name} simulator`, os: device.runtime, indicative: true },
    tools: { xcode },
    conditions: { runs, app_id: BUNDLE },
    measure: async () => {
      const cold = [];
      for (let i = 0; i < runs; i += 1) {
        spawnSync('xcrun', ['simctl', 'terminate', device.udid, BUNDLE]);
        await sleep(1500);
        const before = Date.now();
        const waiting = firstUsable(device.udid, before, 30000);
        await sleep(300); // log stream needs a moment to attach before the launch
        const launchedAt = Date.now();
        run('xcrun', ['simctl', 'launch', device.udid, BUNDLE]);
        const mark = await waiting;
        cold.push(mark.t - launchedAt);
        console.error(`run ${i + 1} of ${runs}: cold start ${cold.at(-1)} ms`);
      }
      return { metrics: { cold_start_ms: metric(cold, { unit: 'ms', stat: 'p50' }) } };
    },
  });
  console.log(`Recorded ${path}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
