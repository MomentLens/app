#!/usr/bin/env node
// One command for a stress run: checks that the server answers and that this machine can hold the
// phones, gets the photos, prepares accounts and events, runs stress.js with the server sampled
// beside it, and writes the result. README.md, "Stress mode". It never starts the server.
//
// Usage: node loadtest/run-stress.mjs --phones 25000 [options]     --check only prints the plan

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { readRun, stressMarkdown } from './lib/breaks.mjs';
import {
  accountCount,
  eventCount,
  isUploader,
  machineRange,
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
        'sudo sysctl -w kern.maxfiles=400000 kern.maxfilesperproc=200000 net.inet.ip.portrange.first=10000',
        'ulimit -n 200000',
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
      'upload-share': { type: 'string', default: '0.05' },
      'max-uploads': { type: 'string', default: '2000' },
      steps: { type: 'string', default: '10' },
      'step-seconds': { type: 'string', default: '30' },
      hold: { type: 'string', default: '60' },
      machine: { type: 'string', default: '1/1' },
      'phones-per-user': { type: 'string', default: '50' },
      'photos-per-event': { type: 'string', default: '0' },
      'base-url': { type: 'string', default: DEV_SERVER },
      'no-realtime': { type: 'boolean', default: false },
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
  const share = number('upload-share', 0);
  const maxUploads = number('max-uploads', 0);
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
      `${phones} phones in ${eventCount(phones)} events, on ${accountCount(phones)} accounts`,
      `This machine (${args.machine}): ${to - from} phones, ${uploaders} of them uploading, ${users} k6 users`,
      `${plan.steps} steps of ${plan.stepSeconds} s and a hold of ${plan.holdSeconds} s: ${totalSeconds(plan)} s`,
      maxUploads
        ? `At most about ${maxUploads} photos in all`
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
      ? Math.min(2000, Math.ceil(maxUploads / eventCount(phones)) + 50)
      : 1000;
    node(
      'seed.mjs',
      ...['--phones', String(phones), '--upload-share', String(share), '--base-url', baseUrl],
      ...['--photos-per-event', args['photos-per-event'], '--upload-budget', String(budget)],
    );
  }

  const runId = `stress-${phones}-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-')}`;
  const host = new URL(baseUrl).host.replace(':', '_');
  const mediaLogs = join(here, '.seed', `${host}-phones-media`);
  mkdirSync(mediaLogs, { recursive: true });
  const csvFile = join(here, 'results', `${runId}-server.csv`);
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
    UPLOAD_SHARE: share,
    MAX_UPLOADS: maxUploads,
    STEPS: plan.steps,
    STEP_SECONDS: plan.stepSeconds,
    HOLD: plan.holdSeconds,
    MACHINE: args.machine,
    PHONES_PER_USER: perUser,
    REALTIME: args['no-realtime'] ? 0 : 1,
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
  const run = readRun(data, { phones, plan, routes: used.routes });
  const markdown = stressMarkdown(run, {
    title: `Stress run, ${phones} phones, machine ${args.machine}`,
    busiest: sampler ? busiestBySteps(readFileSync(csvFile, 'utf8'), startMs, plan) : {},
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
