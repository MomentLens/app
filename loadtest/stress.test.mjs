import assert from 'node:assert/strict';
import test from 'node:test';

import { loggedMedia } from './cleanup.mjs';
import { findBreak, readRun, stressMarkdown } from './lib/breaks.mjs';
import {
  accountCount,
  arrivalMs,
  eventCount,
  guestsIn,
  isUploader,
  machineRange,
  phoneAt,
  stepAt,
  totalSeconds,
  uploadPaceMs,
} from './lib/plan.mjs';
import { busiestBySteps, shortages } from './run-stress.mjs';

const plan = { steps: 4, stepSeconds: 30, holdSeconds: 60 };

test('25,000 phones need 167 events of at most 150 and 2,550 accounts', () => {
  assert.equal(eventCount(25_000), 167);
  assert.equal(accountCount(25_000), 2550);
  const inEvent = new Map();
  const seen = new Set();
  let highest = 0;
  for (let p = 0; p < 25_000; p += 1) {
    const { event, account } = phoneAt(p);
    inEvent.set(event, (inEvent.get(event) ?? 0) + 1);
    seen.add(`${event} ${account}`);
    highest = Math.max(highest, account);
  }
  assert.equal(Math.max(...inEvent.values()), 150);
  assert.equal(guestsIn(166, 25_000), inEvent.get(166));
  // No account is twice in one event, where the API would count one Guest.
  assert.equal(seen.size, 25_000);
  assert.equal(highest + 1, accountCount(25_000));
});

test('accountCount covers the highest account of any phone count', () => {
  for (const phones of [1, 149, 150, 151, 1500, 1501, 1650, 3000, 4321]) {
    let highest = 0;
    for (let p = 0; p < phones; p += 1) highest = Math.max(highest, phoneAt(p).account);
    assert.equal(accountCount(phones), highest + 1, `${phones} phones`);
  }
});

test('the upload share holds over the whole run', () => {
  for (const share of [0, 0.05, 0.07, 0.5, 1]) {
    let uploaders = 0;
    for (let p = 0; p < 15_000; p += 1) if (isUploader(p, share)) uploaders += 1;
    assert.equal(uploaders, Math.round(15_000 * share), `share ${share}`);
  }
});

test('machines split the phones into whole events with none left out', () => {
  let next = 0;
  for (const machine of ['1/4', '2/4', '3/4', '4/4']) {
    const [from, to] = machineRange(25_000, machine);
    assert.equal(from, next);
    assert.equal(from % 150, 0);
    next = to;
  }
  assert.equal(next, 25_000);
  assert.throws(() => machineRange(100, '5/4'), /MACHINE/);
});

test('phones arrive in the first third of their step, and the hold is the last step', () => {
  assert.equal(arrivalMs(0, 1000, plan), 0);
  assert.ok(arrivalMs(249, 1000, plan) < 10_000);
  assert.equal(arrivalMs(250, 1000, plan), 30_000);
  assert.equal(stepAt(29_999, plan), 1);
  assert.equal(stepAt(30_000, plan), 2);
  assert.equal(stepAt(totalSeconds(plan) * 1000, plan), 4);
});

test('the pace spreads MAX_UPLOADS over the uploading phones', () => {
  const pace = uploadPaceMs({ from: 0, to: 3000, share: 0.05, maxUploads: 300, plan });
  let photos = 0;
  for (let p = 0; p < 3000; p += 1) {
    if (isUploader(p, 0.05)) photos += (180_000 - arrivalMs(p, 3000, plan)) / pace;
  }
  assert.ok(Math.abs(photos - 300) < 1);
  assert.equal(uploadPaceMs({ from: 0, to: 3000, share: 0.05, maxUploads: 0, plan }), 0);
});

const step = (n, bad) => ({ step: n, phones: n * 100, result: bad === null ? null : { bad } });

test('a part breaks at the first of two failing steps, not at one slow step', () => {
  assert.equal(findBreak([step(1, false), step(2, true), step(3, false)]).broke, null);
  const broke = findBreak([step(1, false), step(2, true), step(3, true), step(4, false)]);
  assert.equal(broke.broke.step, 2);
  assert.equal(broke.held.step, 1);
  // A step with too few requests to judge neither breaks a part nor saves it.
  assert.equal(
    findBreak([step(1, false), step(2, true), step(3, null), step(4, true)]).broke.step,
    2,
  );
  assert.equal(findBreak([step(1, false), step(2, true)]).broke.step, 2);
  assert.equal(findBreak([step(1, true), step(2, true)]).held, null);
  assert.equal(findBreak([step(1, null)]).judged, false);
});

function runData(values) {
  const metrics = {};
  for (const [name, stats] of Object.entries(values)) metrics[name] = { values: stats };
  return { metrics };
}

test('the result names the first part to break and counts open connections', () => {
  const values = {};
  for (const n of [1, 2, 3, 4]) {
    values[`http_req_duration{ep:event,phase:${n}}`] = { count: 500, 'p(95)': n >= 3 ? 900 : 90 };
    values[`http_req_failed{ep:event,phase:${n}}`] = { rate: 0 };
    values[`realtime_sockets_opened{phase:${n}}`] = { count: n === 1 ? 100 : 60 };
    values[`realtime_sockets_refused{phase:${n}}`] = { count: n === 1 ? 0 : 400 };
    values[`realtime_server_closes{phase:${n}}`] = { count: n === 1 ? 0 : 410 };
  }
  const run = readRun(runData(values), { phones: 400, plan, routes: { event: 'GET /events' } });
  assert.deepEqual(
    run.parts.map((part) => [part.name, part.held.phones, part.broke.phones]),
    [
      ['Live updates: connecting', 100, 200],
      ['GET /events', 200, 300],
    ],
  );
  // 100 open, then 60 more open and 10 of the open ones drop in each later step.
  assert.deepEqual(
    run.rows.map((row) => row.sockets),
    [100, 150, 200, 250],
  );
  const text = stressMarkdown(run, { title: 'Run', busiest: { 2: 'api 99% of a core' } });
  assert.match(text, /First to break: \*\*Live updates: connecting\*\*, at 200 phones/);
  assert.match(text, /400 connections refused, 10 dropped/);
  assert.match(text, /api 99% of a core/);
  assert.doesNotMatch(text, /load machine/);
});

test('the result says when the load machine was the limit', () => {
  const values = {
    load_machine_errors: { count: 12 },
    'load_loop_delay{phase:4}': { 'p(95)': 900 },
  };
  const run = readRun(runData(values), { phones: 400, plan, routes: {} });
  const text = stressMarkdown(run, { title: 'Run' });
  assert.match(text, /ran out of ports, files or buffers 12 times/);
  assert.match(text, /fell behind at 400 phones/);
});

test('a machine too small for the run is named before it starts', () => {
  const run = { phones: 25_000, uploaders: 1250 };
  const mac = { files: 10_240, ports: 16_384, memoryMb: 100_000 };
  assert.deepEqual(
    shortages(run, mac).map((s) => s.what),
    ['open files', 'local ports'],
  );
  const raised = { files: 200_000, ports: 55_536, memoryMb: 100_000 };
  assert.deepEqual(
    shortages(run, raised).map((s) => s.what),
    ['local ports'],
  );
  assert.deepEqual(shortages({ phones: 12_500, uploaders: 625 }, raised), []);
  assert.deepEqual(shortages({ phones: 3000, uploaders: 150 }, mac), []);
});

test('server samples go to their step, across midnight too', () => {
  const csv = [
    'time,source,name,value,detail',
    '23:59:50,unit_cpu_pct,momentlens-api,40.0,',
    '00:00:20,unit_cpu_pct,momentlens-api,99.6,',
    '00:00:20,container_cpu_pct,supabase-db,31.0,',
    '00:00:20,host,load1,250,',
    '00:30:00,unit_cpu_pct,nginx,400,',
  ].join('\n');
  assert.deepEqual(busiestBySteps(csv, Date.parse('2026-12-22T23:59:45Z'), plan), {
    1: 'momentlens-api 40% of a core',
    2: 'momentlens-api 100% of a core',
  });
});

test('cleanup reads only photo lines from the log', () => {
  const id = '11111111-2222-3333-4444-555555555555';
  const event = '99999999-8888-7777-6666-555555555555';
  const log = [
    `time="2026-12-22T19:00:00+05:00" level=info msg="media ${id} ${event} 42" source=console`,
    'time="2026-12-22T19:00:01+05:00" level=warning msg="join refused: {}" source=console',
    `time="2026-12-22T19:00:02+05:00" level=info msg="media ${id}" source=console`,
  ].join('\n');
  assert.deepEqual(loggedMedia(log), [{ id, eventId: event, account: 42 }]);
});
