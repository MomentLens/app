#!/usr/bin/env node
// S-62's A/B benchmark of the API's stacks (D-219, D-220). docs/WorkSlices.md has the rules and
// bench/README.md the steps on the dev server.
//
//   node bench/ab.mjs build              check out, install and build every version in ab/cells.json
//   node bench/ab.mjs up                 make the throwaway database and its made-up data
//   node bench/ab.mjs gates              same answers, then slow clients, frozen database, stopping
//   node bench/ab.mjs run api            the API alone, on the fake Postgres
//   node bench/ab.mjs run server         the whole server, on the real one
//   node bench/ab.mjs score              the scorecard of what has been run so far
//   node bench/ab.mjs record --device "dev server"   writes the result to bench/results/
//   node bench/ab.mjs down               remove the database
//
// Every step keeps what it measured in bench/.runs/ab/, which git ignores, so `run` can happen on
// the server and `record` on the machine with the Azure login.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { failedChecks, runFaults } from './ab/faults.mjs';
import {
  collect,
  comparable,
  difference,
  fixedInputs,
  KEPT_COUNT_CHECK,
  mustHold,
} from './ab/parity.mjs';
import * as rig from './ab/rig.mjs';
import { decide, HEADINGS, API_ALONE, median, NOISE_ID } from './ab/score.mjs';
import { cpuCredits } from './lib/azure.mjs';
import { gitState, recordRun, ROOT } from './lib/result.mjs';

// Under this many credits the VM may slow down in the middle of a turn (docs/Benchmarks.md, 6).
const MIN_CREDITS = 20;
const file = (name) => join(rig.WORK, `${name}.json`);
const read = (name) =>
  existsSync(file(name)) ? JSON.parse(readFileSync(file(name), 'utf8')) : null;
const write = (name, value) => writeFileSync(file(name), JSON.stringify(value, null, 1));
const say = (text) => console.error(text);

function must(command, args, options) {
  const r = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (r.status !== 0)
    throw new Error(`${command} ${args.join(' ')} failed:\n${r.stderr ?? ''}${r.stdout ?? ''}`);
  return r.stdout?.trim();
}

function build(versions) {
  mkdirSync(rig.VERSIONS_DIR, { recursive: true });
  for (const { id, tag } of versions) {
    const dir = join(rig.VERSIONS_DIR, id);
    const commit = must('git', ['rev-parse', `${tag}^{commit}`], { cwd: ROOT });
    if (!existsSync(dir)) must('git', ['worktree', 'add', '--detach', dir, commit], { cwd: ROOT });
    must('git', ['checkout', '--detach', '--quiet', commit], { cwd: dir });
    must('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts', '--filter', 'api...'], {
      cwd: dir,
    });
    must('pnpm', ['--filter', 'api', 'build'], { cwd: dir });
    say(`${id}: built ${commit.slice(0, 7)}`);
  }
}

// The commit each version's checkout is on, and whether it is the tagged one with nothing changed.
function commits(versions) {
  return Object.fromEntries(
    versions.map(({ id, tag }) => {
      const { commit, dirty } = gitState(join(rig.VERSIONS_DIR, id));
      const tagged = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${tag}^{commit}`], {
        cwd: ROOT,
        encoding: 'utf8',
      }).stdout.trim();
      return [id, { commit, tagged: commit === tagged && !dirty }];
    }),
  );
}

async function gates(versions, { freezes }) {
  const seed = rig.readSeed();
  const auth = await rig.startAuth(seed);
  const failed = {};
  const fixed = fixedInputs();
  let today;
  // Today's API first: the others are compared with it.
  for (const { id } of versions) {
    const v = await rig.startVersion(id, { auth });
    rig.clearUnfinished();
    const answers = await collect(v.url, seed, auth, fixed);
    v.child.kill('SIGKILL');
    today ??= answers;
    failed[id] = mustHold(seed, answers);
    for (const name of Object.keys(today)) {
      const found = difference(comparable(today[name], name), comparable(answers[name], name));
      if (found) failed[id].push(`${name}: ${found}`);
    }
    say(`${id}: ${Object.keys(today).length} requests, ${failed[id].length} wrong`);
  }
  rig.clearUnfinished();
  const ids = versions.map((v) => v.id);
  if (failed['express-kept']) {
    const kept = rig.sql(KEPT_COUNT_CHECK);
    const [, writes] = /WRITES (\d+)/.exec(kept);
    if (Number(writes) < 300 || !/WRONG 0$/m.test(kept))
      failed['express-kept'].push(`the kept counts drift from a real count: ${kept}`);
    say(`kept counts after ${writes} random writes: ${/WRONG \d+/.exec(kept)[0]}`);
  }
  const faults = await runFaults(ids, { seed, auth, rounds: freezes, log: say });
  for (const id of ids) failed[id].push(...failedChecks(faults[id]));
  auth.close();
  write('gates', {
    at: new Date().toISOString(),
    freezes,
    commits: commits(versions),
    failed,
    recoverMs: Object.fromEntries(ids.map((id) => [id, faults[id].recoverMs])),
  });
  for (const id of ids) say(`${id}: ${failed[id].length ? failed[id].join('; ') : 'passed'}`);
}

// One turn: k6 against one version, and the CPU it and the database used meanwhile.
async function turn(v, plan, options, mode) {
  const { asked } = v.replay ? await v.replay.counts() : { asked: 0 };
  const api = rig.processCpu(v.pid);
  const db = mode === 'server' ? rig.databaseCpu() : 0;
  const k6 = await rig.load(v.url, plan, options);
  const apiUs = (rig.processCpu(v.pid) - api) / k6.requests;
  const dbUs = mode === 'server' ? (rig.databaseCpu() - db) / k6.requests : 0;
  const mb = rig.processMemory(v.pid);
  if (k6.wrong) throw new Error(`${v.name} gave ${k6.wrong} wrong answers of ${k6.requests}`);
  if (k6.late > k6.requests / 5)
    throw new Error(`${v.name} left ${k6.late} of its requests unsent. Lower --rate.`);
  if (v.replay && (await v.replay.counts()).asked !== asked)
    throw new Error(`${v.name} reached the real Postgres during a turn on the fake one`);
  const { p50, p95, p99 } = k6.all;
  const calls = Object.fromEntries(Object.entries(k6.calls).map(([c, t]) => [c, t?.p95 ?? null]));
  return {
    requests: k6.requests,
    late: k6.late,
    perS: (k6.requests / k6.ms) * 1000,
    apiUs,
    dbUs,
    mb,
    p50,
    p95,
    p99,
    calls,
  };
}

// The fake Postgres is worth timing against only while it gives the real one's answers. Pre-flight is
// left out: it answers every new photo with the first one's row, by design (ab/replay.mjs).
async function checkReplay(live, seed, auth) {
  const fixed = fixedInputs();
  const real = await rig.startVersion(rig.TODAY, { auth, name: 'replay-check' });
  const want = await collect(real.url, seed, auth, fixed);
  real.child.kill('SIGKILL');
  for (const v of live) {
    // Twice, so the second set comes from memory.
    await collect(v.url, seed, auth, fixed);
    const got = await collect(v.url, seed, auth, fixed);
    for (const name of Object.keys(want)) {
      if (name.startsWith('pre-flight')) continue;
      const found = difference(comparable(want[name], name), comparable(got[name], name));
      if (found) throw new Error(`${v.name} on the fake Postgres, ${name}: ${found}`);
    }
  }
  rig.clearUnfinished();
  say('the fake Postgres gives the real answers');
}

async function run(mode, versions, { rounds, extra, rate, seconds }) {
  const seed = rig.readSeed();
  const auth = await rig.startAuth(seed);
  const plan = join(rig.WORK, 'plan.json');
  const requests = rig.makePlan(seed, auth, 4000);
  writeFileSync(plan, JSON.stringify(requests));
  const started = new Date();
  // Today's API a second time, under another name: the gap between the two is the noise.
  const starts = [...versions.map((v) => [v.id, v.id]), [NOISE_ID, rig.TODAY]];
  const live = [];
  for (const [name, id] of starts) {
    const replay = mode === 'api' ? await rig.startReplay(name) : null;
    const v = await rig.startVersion(id, { auth, databasePort: replay?.port, name });
    live.push({ ...v, replay, idleMb: rig.processMemory(v.pid) });
  }
  say(`${live.length} processes up. Warming up.`);
  // The whole list twice: the fake Postgres learns every answer, and each runtime compiles what it
  // runs most. The database is cleared so no pre-flight meets the limit on unfinished ones.
  for (let pass = 0; pass < 2; pass += 1)
    for (const v of live) {
      const warm = await rig.load(v.url, plan, { mode: 'all' });
      if (warm.wrong) throw new Error(`${v.name} gave ${warm.wrong} wrong answers warming up`);
      rig.clearUnfinished();
    }

  if (mode === 'api') await checkReplay(live, seed, auth);

  const seedOfOrder = Date.now() % 1e6;
  const random = rig.dice(seedOfOrder);
  const turns = [];
  // The second kind of turn: 800 open connections on the whole server, top speed on the API alone.
  const other =
    mode === 'server'
      ? { key: 'open', options: { mode: 'rate', rate, seconds, connections: 800 } }
      : { key: 'flat', options: { mode: 'flat', seconds: 2 } };
  for (let round = 1; round <= Math.max(rounds, extra); round += 1) {
    for (const v of rig.shuffle(live, random)) {
      const row = { id: v.name, round };
      if (round <= rounds) row[mode] = await turn(v, plan, { mode: 'rate', rate, seconds }, mode);
      if (round <= extra) row[other.key] = await turn(v, plan, other.options, mode);
      if (mode === 'server') rig.clearUnfinished();
      turns.push(row);
    }
    say(`round ${round} of ${Math.max(rounds, extra)}`);
  }
  auth.close();
  write(`turns-${mode}`, {
    started_at: started.toISOString(),
    finished_at: new Date().toISOString(),
    commits: commits(versions),
    conditions: {
      rounds,
      extra_rounds: extra,
      rate,
      seconds,
      order_seed: seedOfOrder,
      cores: rig.CORES,
      cpu: `${cpus().length} x ${cpus()[0].model}`,
    },
    idleMb: Object.fromEntries(live.map((v) => [v.name, v.idleMb])),
    startMs: Object.fromEntries(live.map((v) => [v.name, v.startMs])),
    turns,
  });
}

function scored() {
  const api = read('turns-api');
  const server = read('turns-server');
  const failed = read('gates')?.failed ?? {};
  const byKey = new Map();
  for (const t of [...(server?.turns ?? []), ...(api?.turns ?? [])]) {
    const key = `${t.id} ${t.round}`;
    byKey.set(key, { ...byKey.get(key), ...t });
  }
  const turns = [...byKey.values()];
  return {
    api,
    server,
    failed,
    turns,
    ...decide({ turns, versions: rig.VERSIONS, today: rig.TODAY, failed }),
  };
}

const whole = (n) =>
  n === null || n === undefined ? '' : n >= 100 ? String(Math.round(n)) : n.toFixed(1);
const percent = (f) => `${f > 0 ? '-' : '+'}${Math.abs(f * 100).toFixed(0)}%`;

export function scorecard({ values, oneChange, failed, turns, winner, why }) {
  const all = { ...HEADINGS, api: API_ALONE };
  const lines = [
    `| Version | ${Object.values(all)
      .map((h) => `${h.what}, ${h.unit}`)
      .join(' | ')} | Top speed alone, a second | Gates |`,
    `|---|${'---:|'.repeat(Object.keys(all).length + 1)}---|`,
  ];
  for (const id of Object.keys(values)) {
    const flat = turns.filter((t) => t.id === id && t.flat).map((t) => t.flat.perS);
    const change = oneChange[id];
    const cells = Object.keys(all).map((h) => {
      const c = change?.[h];
      return `${whole(values[id][h])}${c?.rounds ? ` (${percent(c.mean)}, ${percent(c.high)} to ${percent(c.low)}, ${c.verdict})` : ''}`;
    });
    const gate =
      id === NOISE_ID
        ? ''
        : !failed[id]
          ? 'not run'
          : failed[id].length
            ? `failed ${failed[id].length}`
            : 'passed';
    lines.push(
      `| ${id === NOISE_ID ? `${rig.TODAY} again` : id} | ${cells.join(' | ')} | ${flat.length ? whole(median(flat)) : ''} | ${gate} |`,
    );
  }
  lines.push(
    '',
    'In brackets: the change from the version it differs from in one thing, its 95% range, and what the rule calls it.',
    '',
    winner ? `**Winner: ${winner}**, because ${why}.` : `**No winner named**: ${why}.`,
  );
  return lines.join('\n');
}

async function record({ device }) {
  const s = scored();
  const runs = [read('gates'), s.api, s.server];
  if (runs.some((r) => r === null)) throw new Error('Run gates, run api and run server first.');
  const [first, ...rest] = runs.map((r) => JSON.stringify(r.commits));
  if (rest.some((c) => c !== first))
    throw new Error('The gates and the two runs measured different commits. Run them all again.');
  if (Object.values(runs[0].commits).some((c) => !c.tagged))
    throw new Error('A version ran with code its tag does not hold, so nobody could run it again.');
  // Only the VM has credits, and only its result can be spoiled by running out of them.
  const credits = device.includes('server') ? cpuCredits() : null;
  if (credits && credits.credits < MIN_CREDITS)
    throw new Error(`The run ended with ${credits.credits} CPU credits, under ${MIN_CREDITS}.`);
  const metrics = {};
  const all = { ...HEADINGS, api: API_ALONE };
  for (const [id, row] of Object.entries(s.values))
    for (const [heading, value] of Object.entries(row))
      metrics[`${id.replaceAll('-', '_')}.${heading}`] = {
        value,
        stat: 'median of rounds',
        unit: all[heading].unit,
        better: 'lower',
        samples: s.turns.filter((t) => t.id === id && Number.isFinite(all[heading].of(t))).length,
      };
  const { path } = await recordRun({
    kind: 'ab',
    device: { name: device },
    conditions: {
      ...s.server.conditions,
      api_alone: s.api.conditions,
      versions: Object.fromEntries(
        Object.entries(runs[0].commits).map(([id, c]) => [id, c.commit]),
      ),
      gates_failed: s.failed,
      recover_ms: runs[0].recoverMs,
      idle_mb: s.server.idleMb,
      compared: s.oneChange,
      winner: s.winner,
      why: s.why,
      run_at: s.server.started_at,
      ...(credits ? { cpu_credits_after: credits.credits, cpu_credits_after_at: credits.at } : {}),
    },
    measure: async () => ({ metrics }),
  });
  console.log(`${scorecard(s)}\n\nRecorded ${path}`);
}

async function main() {
  const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      device: { type: 'string', default: 'dev server' },
      rounds: { type: 'string', default: '24' },
      extra: { type: 'string', default: '12' },
      rate: { type: 'string', default: '400' },
      seconds: { type: 'string', default: '3' },
      freezes: { type: 'string', default: '10' },
      only: { type: 'string' },
    },
  });
  const [command, mode] = positionals;
  const only = args.only?.split(',');
  // Today's API always runs: everything is compared with it.
  const versions = rig.VERSIONS.filter((v) => !only || v.id === rig.TODAY || only.includes(v.id));
  const number = (name) => {
    const n = Number(args[name]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} takes a whole number`);
    return n;
  };
  if (command === 'score') return console.log(scorecard(scored()));
  if (command === 'record') return record(args);

  // Two at once would slow each other down, and neither would say so.
  mkdirSync(rig.WORK, { recursive: true });
  const lock = join(rig.WORK, 'lock');
  try {
    writeFileSync(openSync(lock, 'wx'), String(process.pid));
  } catch {
    throw new Error(
      `Another run holds ${lock} (process ${readFileSync(lock, 'utf8')}). Delete it if that one is gone.`,
    );
  }
  const leave = () => {
    rig.stopAll();
    rmSync(lock, { force: true });
  };
  process.once('SIGINT', () => {
    leave();
    process.exit(130);
  });
  try {
    if (command === 'build') build(versions);
    else if (command === 'up') rig.databaseUp();
    else if (command === 'down') rig.databaseDown();
    else if (command === 'gates') await gates(versions, { freezes: number('freezes') });
    else if (command === 'run' && (mode === 'api' || mode === 'server'))
      await run(mode, versions, {
        rounds: number('rounds'),
        extra: number('extra'),
        rate: number('rate'),
        seconds: number('seconds'),
      });
    else throw new Error('Use: build, up, gates, run api, run server, score, record or down.');
  } finally {
    leave();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  await main().then(
    () => process.exit(0),
    (error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
