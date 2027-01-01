#!/usr/bin/env node
// One command for a stress run: checks that the server answers and that this machine can hold the
// phones, gets the photos, prepares accounts and events, runs stress.js with the server sampled
// beside it, and writes the result. README.md, "Stress mode". It never starts the server.
//
// Usage: node loadtest/run-stress.mjs --phones 25000 [options]     --check only prints the plan

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import { readRun, stressMarkdown } from './lib/breaks.mjs';
import { judgeLive, readLog } from './lib/live.mjs';
import {
  GUESTS_PER_EVENT,
  photosAtMost,
  seating,
  SPARE_UPLOADS,
  stepAt,
  totalSeconds,
} from './lib/plan.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const DEV_SERVER = 'https://api.momentlens.me';
// Measured on the M1 against mock-server.mjs with 50 phones to a k6 user (README, "Stress mode").
const MB_PER_PHONE = 0.33;

// What this machine needs for `phones` phones, against what it has. Each phone holds a WebSocket
// and, over HTTP/1.1, about two of the four HTTP connections it opens an event with. Measured on the
// M1: 3,000 phones fit in macOS's 10,240 open files, and 4,500 do not.
export function shortages({ phones, uploaders }, { files, ports, memoryMb }) {
  const connections = phones * 3 + uploaders;
  const short = [];
  if (files < connections + 500)
    short.push({ what: 'open files', have: files, need: connections + 500 });
  if (ports < connections) short.push({ what: 'local ports', have: ports, need: connections });
  const need = Math.round(phones * MB_PER_PHONE);
  if (memoryMb < need) short.push({ what: 'MB of memory', have: memoryMb, need });
  return short;
}

function machineLimits() {
  const sh = (command) => execFileSync('sh', ['-c', command], { encoding: 'utf8' }).trim();
  const memoryMb = Math.round((totalmem() / 1024 / 1024) * 0.6);
  const shell = sh('ulimit -n');
  let files = shell === 'unlimited' ? Infinity : Number(shell);
  let range;
  if (process.platform === 'darwin') {
    files = Math.min(files, Number(sh('sysctl -n kern.maxfilesperproc')));
    range = sh('sysctl -n net.inet.ip.portrange.first net.inet.ip.portrange.last');
  } else {
    range = readFileSync('/proc/sys/net/ipv4/ip_local_port_range', 'utf8');
  }
  const [first, last] = range.trim().split(/\s+/).map(Number);
  return { files, ports: last - first + 1, memoryMb };
}

const RAISE =
  process.platform === 'darwin'
    ? [
        // The numbers Ukasha agreed to for S-66's runs (D-224). They hold 14,000 phones.
        'sudo sysctl -w kern.maxfiles=120000 kern.maxfilesperproc=60000 net.inet.ip.portrange.first=10000',
        'ulimit -n 60000',
      ]
    : ['sudo sysctl -w net.ipv4.ip_local_port_range="10000 65535"', 'ulimit -n 200000'];

// The busiest process of each step, from server-stats.sh's CSV. Its times are UTC, to the second.
export function busiestBySteps(csv, startMs, plan) {
  const best = {};
  const day = new Date(startMs).toISOString().slice(0, 11);
  for (const line of csv.split('\n')) {
    const [time, source, name, value] = line.split(',');
    if (!/_cpu_pct$/.test(source ?? '')) continue;
    let at = Date.parse(`${day}${time}Z`) - startMs;
    if (at < -12 * 3600 * 1000) at += 24 * 3600 * 1000;
    if (at < 0 || at > totalSeconds(plan) * 1000) continue;
    const step = stepAt(at, plan);
    const pct = Number(value);
    if (!best[step] || pct > best[step].pct) best[step] = { name, pct };
  }
  return Object.fromEntries(
    Object.entries(best).map(([step, { name, pct }]) => [
      step,
      `${name} ${Math.round(pct)}% of a core`,
    ]),
  );
}

// The most memory one unit held, in MB, or null without a sample.
export function peakMemoryMb(csv, unit) {
  const samples = [
    ...csv.matchAll(new RegExp(`,unit_cpu_pct,${unit},[^,]*,mem_bytes=(\\d+)`, 'g')),
  ];
  if (!samples.length) return null;
  return Math.round(Math.max(...samples.map(([, bytes]) => Number(bytes))) / 1024 / 1024);
}

// How far the server's clock runs ahead of this machine's, in ms. The answer that came back soonest
// has the least delay to be wrong about, so it is the one that counts.
export function clockAhead(samples) {
  const best = samples.reduce((a, b) => (b.back - b.sent < a.back - a.sent ? b : a));
  return best.server - (best.sent + best.back) / 2;
}

async function askServerClock() {
  const child = spawn(
    'ssh',
    ['-o', 'BatchMode=yes', 'momentlens', 'while read -r _; do date +%s%3N; done'],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const answers = child.stdout.setEncoding('utf8')[Symbol.asyncIterator]();
  const samples = [];
  try {
    for (let i = 0; i < 10; i += 1) {
      const sent = Date.now();
      child.stdin.write('\n');
      const { value, done } = await answers.next();
      if (done)
        throw new Error('ssh momentlens gave no time. pnpm check:machine checks the alias.');
      samples.push({ sent, back: Date.now(), server: Number(value) });
    }
  } finally {
    child.kill();
  }
  return clockAhead(samples);
}

// Every photo these events published since `sinceMs`, on the server's clock. mock-server.mjs has an
// address for it, and the dev server's come from its database, read-only.
async function publishedSince(baseUrl, eventIds, sinceMs) {
  if (baseUrl !== DEV_SERVER) return (await fetch(`${baseUrl}/mock/published`)).json();
  const ids = eventIds.map((id) => `'${id}'`).join(',');
  const query = `select coalesce(jsonb_agg(jsonb_build_object('eventId', event_id, 'number', change_number,
    'at', (extract(epoch from processed_at) * 1000)::bigint)), '[]') from public.media
    where event_id in (${ids}) and change_number > 0
    and processed_at >= to_timestamp(${Math.floor(sinceMs / 1000)})`;
  const out = execFileSync(
    process.execPath,
    [join(here, '..', 'scripts', 'server.mjs'), 'sql', query.replace(/\s+/g, ' ')],
    { encoding: 'utf8', maxBuffer: 64e6 },
  );
  const line = out.split('\n').find((text) => /^\s*\[/.test(text));
  if (!line)
    throw new Error(`The database did not list the published photos: ${out.slice(0, 300)}`);
  return JSON.parse(line);
}

// Signs the test accounts in past nginx, which lets one outside address sign in 300 times a minute
// (D-227). 14,000 phones have 2,850 accounts. It needs the `momentlens` SSH alias and changes nothing.
const AUTH_PORT = 15431;
async function withAuthTunnel(work) {
  const child = spawn(
    'ssh',
    [
      ...['-N', '-L', `${AUTH_PORT}:127.0.0.1:54321`, '-o', 'BatchMode=yes'],
      ...['-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', 'momentlens'],
    ],
    { stdio: ['ignore', 'ignore', 'inherit'] },
  );
  const open = () =>
    new Promise((done) => {
      const socket = connect(AUTH_PORT, '127.0.0.1');
      const end = (yes) => (socket.destroy(), done(yes));
      socket.once('connect', () => end(true)).once('error', () => end(false));
    });
  try {
    for (let i = 0; !(await open()); i += 1) {
      if (child.exitCode !== null || i === 60)
        throw new Error('The SSH tunnel to Auth did not open');
      await sleep(250);
    }
    work(`http://127.0.0.1:${AUTH_PORT}`);
  } finally {
    child.kill();
  }
}

function publishableKey() {
  if (process.env.SUPABASE_PUBLISHABLE_KEY) return process.env.SUPABASE_PUBLISHABLE_KEY;
  const env = readFileSync(join(here, '..', 'apps', 'mobile', '.env'), 'utf8');
  const line = env.match(/^EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY=(.+)$/m);
  if (!line) throw new Error('Set SUPABASE_PUBLISHABLE_KEY (README, "Setup").');
  return line[1].trim().replace(/^["']|["']$/g, '');
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      phones: { type: 'string' },
      'guests-per-event': { type: 'string', default: String(GUESTS_PER_EVENT) },
      'upload-share': { type: 'string', default: '0.05' },
      'max-uploads': { type: 'string', default: '2000' },
      steps: { type: 'string', default: '10' },
      'step-seconds': { type: 'string', default: '30' },
      hold: { type: 'string', default: '60' },
      machine: { type: 'string', default: '1/1' },
      'phones-per-user': { type: 'string', default: '50' },
      'photos-per-event': { type: 'string', default: '0' },
      'base-url': { type: 'string', default: DEV_SERVER },
      'no-live': { type: 'boolean', default: false },
      'skip-seed': { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
    },
  });
  const number = (name, min) => {
    const value = Number(args[name]);
    if (!Number.isFinite(value) || value < min)
      throw new Error(`--${name} must be at least ${min}`);
    return value;
  };
  if (args.phones === undefined) throw new Error('Say how many phones: --phones 25000');
  const phones = number('phones', 1);
  const guestsPerEvent = number('guests-per-event', 1);
  if (!Number.isInteger(guestsPerEvent)) throw new Error('--guests-per-event is a whole number');
  const { accountCount, eventCount, isUploader, machineRange, phoneAt } = seating(guestsPerEvent);
  const share = number('upload-share', 0);
  const photosPerEvent = number('photos-per-event', 0);
  const asked = number('max-uploads', 0);
  const maxUploads = photosAtMost(asked, { phones, guestsPerEvent, photosPerEvent });
  const perUser = number('phones-per-user', 1);
  const plan = {
    steps: number('steps', 1),
    stepSeconds: number('step-seconds', 5),
    holdSeconds: number('hold', 0),
  };
  const [from, to] = machineRange(phones, args.machine);
  let uploaders = 0;
  for (let p = from; p < to; p += 1) if (isUploader(p, share)) uploaders += 1;
  const users = Math.ceil((to - from) / perUser);
  console.log(
    [
      `${phones} phones in ${eventCount(phones)} events of at most ${guestsPerEvent}, on ${accountCount(phones)} accounts`,
      `This machine (${args.machine}): ${to - from} phones, ${uploaders} of them uploading, ${users} k6 users`,
      `${plan.steps} steps of ${plan.stepSeconds} s and a hold of ${plan.holdSeconds} s: ${totalSeconds(plan)} s`,
      maxUploads
        ? `At most about ${maxUploads} photos in all${maxUploads < asked ? ', which is what the events have room for' : ''}`
        : 'Photos back to back, with no limit',
    ].join('\n'),
  );

  const short = shortages({ phones: to - from, uploaders }, machineLimits());
  for (const { what, have, need } of short) console.log(`Too few ${what}: ${have}, needs ${need}`);
  if (short.length) {
    console.log(`Raise the first two until the next restart, in the terminal that runs this:`);
    for (const line of RAISE) console.log(`  ${line}`);
    console.log('or split the run with --machine 1/2 and 2/2 on two machines.');
  }
  if (args.check) return;
  if (short.length && !args.force) throw new Error('Stopped. --force runs it anyway.');

  const baseUrl = args['base-url'].replace(/\/+$/, '');
  const health = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(10_000) }).catch(
    () => null,
  );
  if (!health?.ok) {
    throw new Error(
      `${baseUrl} does not answer. Ukasha starts the server (hb §13.4), not this script.`,
    );
  }
  const env = { ...process.env, SUPABASE_PUBLISHABLE_KEY: publishableKey() };
  const node = (script, ...rest) => {
    const { status } = spawnSync(process.execPath, [join(here, script), ...rest], {
      env,
      stdio: 'inherit',
    });
    if (status !== 0) throw new Error(`${script} failed`);
  };
  node('photos.mjs');
  if (!args['skip-seed']) {
    const budget = maxUploads
      ? Math.min(2000, Math.ceil(maxUploads / eventCount(phones)) + SPARE_UPLOADS)
      : 1000;
    const seed = (authUrl) =>
      node(
        'seed.mjs',
        ...['--phones', String(phones), '--guests-per-event', String(guestsPerEvent)],
        ...['--upload-share', String(share), '--base-url', baseUrl],
        ...['--photos-per-event', String(photosPerEvent), '--upload-budget', String(budget)],
        ...['--auth-url', authUrl],
      );
    if (baseUrl === DEV_SERVER) await withAuthTunnel(seed);
    else seed(baseUrl);
  }

  const runId = `stress-${phones}-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-')}`;
  const host = new URL(baseUrl).host.replace(':', '_');
  const mediaLogs = join(here, '.seed', `${host}-phones-media`);
  mkdirSync(mediaLogs, { recursive: true });
  const csvFile = join(here, 'results', `${runId}-server.csv`);
  const clockAheadMs = baseUrl === DEV_SERVER && !args['no-live'] ? await askServerClock() : 0;
  let sampler = null;
  if (baseUrl === DEV_SERVER) {
    const input = openSync(join(here, 'server-stats.sh'), 'r');
    const output = openSync(csvFile, 'w');
    sampler = spawn('ssh', ['momentlens', `sudo bash -s -- ${totalSeconds(plan) + 30}`], {
      stdio: [input, output, 'inherit'],
    });
    closeSync(input);
    closeSync(output);
  }
  const settings = {
    PHONES: phones,
    GUESTS_PER_EVENT: guestsPerEvent,
    UPLOAD_SHARE: share,
    MAX_UPLOADS: maxUploads,
    STEPS: plan.steps,
    STEP_SECONDS: plan.stepSeconds,
    HOLD: plan.holdSeconds,
    MACHINE: args.machine,
    PHONES_PER_USER: perUser,
    LIVE: args['no-live'] ? 0 : 1,
    BASE_URL: baseUrl,
    RUN_ID: runId,
  };
  const startMs = Date.now();
  const { status } = spawnSync(
    'k6',
    [
      'run',
      ...['--console-output', join(mediaLogs, `${runId}.log`)],
      ...Object.entries(settings).flatMap(([name, value]) => ['-e', `${name}=${value}`]),
      'stress.js',
    ],
    { cwd: here, env, stdio: 'inherit' },
  );
  sampler?.kill();
  if (status !== 0) throw new Error(`k6 stopped with code ${status}, so there is no result`);

  const { data, settings: used } = JSON.parse(
    readFileSync(join(here, 'results', `${runId}-k6.json`), 'utf8'),
  );
  const log = readLog(readFileSync(join(mediaLogs, `${runId}.log`), 'utf8'));
  let live = null;
  if (!args['no-live']) {
    const { events } = JSON.parse(readFileSync(join(here, '.seed', `${host}-phones.json`), 'utf8'));
    const mine = events.slice(phoneAt(from).event, phoneAt(to - 1).event + 1).map(({ id }) => id);
    const published = await publishedSince(baseUrl, mine, startMs + clockAheadMs);
    // Kept, so a result can be worked out again after cleanup.mjs has deleted the photos.
    writeFileSync(join(here, 'results', `${runId}-published.json`), JSON.stringify(published));
    live = judgeLive(log, published, { plan, clockAheadMs });
  }
  const run = readRun(data, { phones, plan, routes: used.routes, live });
  const csv = sampler ? readFileSync(csvFile, 'utf8') : '';
  const markdown = stressMarkdown(run, {
    title: `Stress run, ${phones} phones, ${guestsPerEvent} to an event, machine ${args.machine}`,
    busiest: busiestBySteps(csv, startMs, plan),
    refusals: log.refusals,
    clockAheadMs,
    apiMemoryMb: peakMemoryMb(csv, 'momentlens-api'),
  });
  const resultFile = join(here, 'results', `${runId}-stress.md`);
  writeFileSync(resultFile, markdown);
  console.log(`\n${markdown}\nSaved in ${resultFile}`);
  console.log('Delete the photos this run uploaded: node loadtest/cleanup.mjs --yes');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
