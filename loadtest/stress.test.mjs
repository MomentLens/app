import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

import { loggedMedia, savedToken } from './cleanup.mjs';
import { findBreak, readRun, stressMarkdown } from './lib/breaks.mjs';
import { connectionLine, judgeLive, p95, readLog } from './lib/live.mjs';
import { arrivalMs, photosAtMost, seating, stepAt, totalSeconds } from './lib/plan.mjs';
import { busiestBySteps, clockAhead, peakMemoryMb, shortages } from './run-stress.mjs';

// lib/phone.js runs inside k6. Here its k6 modules are empty, which is enough to test when it asks.
registerHooks({
  resolve: (name, context, next) =>
    name.startsWith('k6') ? { url: `stub:${name}`, shortCircuit: true } : next(name, context),
  load: (url, context, next) =>
    url.startsWith('stub:')
      ? {
          format: 'module',
          shortCircuit: true,
          source: `class Metric { add() {} }
            export { Metric as Counter, Metric as Rate, Metric as Trend, Metric as WebSocket };
            export default {};`,
        }
      : next(url, context),
});
globalThis.__ENV = {};
const { Phone } = await import('./lib/phone.js');

const plan = { steps: 4, stepSeconds: 30, holdSeconds: 60 };
// 150 Guests an event, which every result before S-88 used (D-196).
const { accountCount, eventCount, guestsIn, isUploader, machineRange, phoneAt, uploadPaceMs } =
  seating();

test('25,000 phones need 167 events of at most 150 and 5,100 accounts', () => {
  assert.equal(eventCount(25_000), 167);
  assert.equal(accountCount(25_000), 5100);
  const inEvent = new Map();
  const seen = new Set();
  const byAccount = new Map();
  let highest = 0;
  for (let p = 0; p < 25_000; p += 1) {
    const { event, account } = phoneAt(p);
    byAccount.set(account, (byAccount.get(account) ?? 0) + 1);
    inEvent.set(event, (inEvent.get(event) ?? 0) + 1);
    seen.add(`${event} ${account}`);
    highest = Math.max(highest, account);
  }
  assert.equal(Math.max(...inEvent.values()), 150);
  assert.equal(guestsIn(166, 25_000), inEvent.get(166));
  // No account is twice in one event, where the API would count one Guest.
  assert.equal(seen.size, 25_000);
  assert.equal(highest + 1, accountCount(25_000));
  // The API closes an account's oldest live connection past ten. Every phone can hold one that has
  // died and open another.
  assert.ok(Math.max(...byAccount.values()) * 2 <= 10);
});

test('accountCount covers the highest account of any phone count', () => {
  for (const phones of [1, 149, 150, 151, 1500, 1501, 1650, 3000, 4321]) {
    let highest = 0;
    for (let p = 0; p < phones; p += 1) highest = Math.max(highest, phoneAt(p).account);
    assert.equal(accountCount(phones), highest + 1, `${phones} phones`);
  }
});

test('one event can hold every phone of a run, each on its own account (S-88)', () => {
  for (const phones of [1000, 1500]) {
    const full = seating(phones);
    assert.equal(full.eventCount(phones), 1);
    assert.equal(full.accountCount(phones), phones);
    assert.equal(full.guestsIn(0, phones), phones);
    assert.deepEqual(full.phoneAt(phones - 1), { event: 0, slot: phones - 1, account: phones - 1 });
    assert.equal(full.uploadersIn(0, 0.05), phones * 0.05);
    assert.deepEqual(full.machineRange(phones, '1/1'), [0, phones]);
  }
  // Two machines never drive one event, so the second has nothing to do.
  assert.deepEqual(seating(1500).machineRange(1500, '1/2'), [0, 1500]);
  assert.deepEqual(seating(1500).machineRange(1500, '2/2'), [1500, 1500]);
  // Above one event the accounts are shared as they are at 150.
  const two = seating(1000);
  assert.deepEqual(two.phoneAt(1000), { event: 1, slot: 0, account: 0 });
  assert.equal(two.accountCount(1500), 1000);
});

test('a run sends no more photos than its events may hold', () => {
  const room = { phones: 1000, guestsPerEvent: 1000 };
  // 2,000 photos an event (spec §4.17), less the 50 that a run may send over its number.
  assert.equal(photosAtMost(2000, { ...room, photosPerEvent: 0 }), 1950);
  assert.equal(photosAtMost(2000, { ...room, photosPerEvent: 200 }), 1750);
  assert.equal(photosAtMost(300, { ...room, photosPerEvent: 0 }), 300);
  assert.equal(photosAtMost(2000, { phones: 1000, guestsPerEvent: 150, photosPerEvent: 0 }), 2000);
  // 0 is "back to back, with no limit", and stays so. Full albums must not turn into it.
  assert.equal(photosAtMost(0, { ...room, photosPerEvent: 0 }), 0);
  assert.throws(() => photosAtMost(2000, { ...room, photosPerEvent: 1950 }), /no room/);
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
  // S-66's largest run, on the 8 GB Mac with the limits RAISE prints (D-224).
  const agreed = { files: 60_000, ports: 55_536, memoryMb: 4915 };
  assert.deepEqual(shortages({ phones: 14_000, uploaders: 700 }, agreed), []);
});

// A phone with its album loaded at change 0, and the times it asked the feed, in ms from the start.
// Math.random is 0.5, so this phone's part of a longest wait of 3,000 ms is 1,500 ms.
function listening(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.mock.method(Math, 'random', () => 0.5);
  const phone = new Phone({
    phaseNow: () => '1',
    endAt: Infinity,
    session: { accessToken: 'x', userId: 'phone 0' },
    event: { id: 'e', subEventIds: [] },
  });
  const asked = [];
  phone.applied = 0;
  phone.connection = { eventId: 'e', openedAt: Date.now(), heard: [] };
  phone.recheckEvent = () => undefined;
  // An answer that brings the phone up to date at once.
  phone.ask = () => {
    asked.push(Date.now() - 1_000_000);
    phone.blind = false;
    phone.applied = phone.heard;
  };
  return {
    ...{ phone, asked },
    // One at a time, because a long tick shows every timer inside it the time at its end.
    tick: (ms) => {
      for (let i = 0; i < ms; i += 1) t.mock.timers.tick(1);
    },
    hear: (changeNumber, longestWaitMs) =>
      phone.onMessage(JSON.stringify({ type: 'changes', changeNumber, longestWaitMs })),
  };
}

test('a phone waits its part before it asks, and later photos join that wait (D-227)', (t) => {
  const { asked, tick, hear } = listening(t);
  hear(1, 3000);
  tick(1000);
  hear(2, 3000);
  tick(499);
  assert.deepEqual(asked, []);
  tick(1);
  assert.deepEqual(asked, [1500]);
});

test('in a burst the wait comes on top of the pause, and a steady stream is still asked about', (t) => {
  const { asked, tick, hear } = listening(t);
  hear(1, 3000);
  tick(1500);
  for (let n = 2; n < 22; n += 1) {
    hear(n, 3000);
    tick(500);
  }
  // First heard again at 1,500, so 4,000 ms and this phone's 1,500 ms later.
  assert.deepEqual(asked.slice(0, 2), [1500, 7000]);
});

test("the phone's own return to the app does not wait, and takes a waiting photo with it", (t) => {
  const { phone, asked, tick, hear } = listening(t);
  hear(1, 3000);
  tick(200);
  phone.catchUp();
  assert.deepEqual(asked, [200]);
  tick(5000);
  assert.deepEqual(asked, [200]);
});

test('the ask 30 s after the last message is spread too', (t) => {
  const { asked, tick, hear } = listening(t);
  hear(1, 3000);
  tick(31_499);
  assert.deepEqual(asked, [1500]);
  tick(1);
  assert.deepEqual(asked, [1500, 31_500]);
});

test('a message without a wait is one this phone does not know, as in the app', (t) => {
  const { phone, asked, hear } = listening(t);
  hear(1, undefined);
  assert.deepEqual(asked, [0]);
  assert.deepEqual(phone.connection.heard, [[null, 0]]);
});

const EVENT = '99999999-8888-7777-6666-555555555555';
const logged = (lines) =>
  readLog(
    lines
      .map((msg) => `time="2027-01-01T19:00:00+05:00" level=info msg="${msg}" source=console`)
      .join('\n'),
  );
const connected = (heard, more = {}) =>
  connectionLine({
    eventId: EVENT,
    openedAt: 10_000,
    closedAt: 60_000,
    code: 1000,
    heard,
    ...more,
  });
const photosAt = (...times) => times.map((at, i) => ({ eventId: EVENT, number: i + 1, at }));

test('a live connection survives the log, with what it heard and why others were refused', () => {
  const { startedAt, connections, refusals } = logged([
    'start 5000',
    connected([
      [1, 500],
      [null, 700],
      [2, 900],
    ]),
    connected([], { code: 4503 }),
    'refused websocket: bad handshake',
    'refused websocket: bad handshake',
    'media 11111111-2222-3333-4444-555555555555 99999999-8888-7777-6666-555555555555 42',
  ]);
  assert.equal(startedAt, 5000);
  assert.deepEqual(
    [...connections[0].heard],
    [
      [1, 10_500],
      [2, 10_900],
    ],
  );
  assert.deepEqual(connections[0].catchUps, [10_700]);
  assert.deepEqual([connections[1].code, connections[1].heard.size], [4503, 0]);
  assert.deepEqual(refusals, { 'websocket: bad handshake': 2 });
  // cleanup.mjs reads the same log, and must take no connection for a photo.
  assert.deepEqual(loggedMedia(connected([[1, 500]])), []);
});

test('an update nobody told an open phone about is lost, and one before or after is not', () => {
  const published = photosAt(9000, 12_000, 30_000, 58_000);
  const judge = (...lines) => judgeLive(logged(['start 0', ...lines]), published, { plan });
  // Number 1 came before the connection and 4 in its last 5 s.
  assert.deepEqual(
    (({ expected, lost, caughtUp }) => [expected, lost, caughtUp])(judge(connected([[2, 2100]]))),
    [2, 1, 0],
  );
  // The API said it may have missed something, and the phone then asked the feed.
  const caught = judge(
    connected([
      [2, 2100],
      [null, 25_000],
    ]),
  );
  assert.deepEqual([caught.lost, caught.caughtUp], [0, 1]);
  // A catch_up from before the photo says nothing about it.
  assert.equal(
    judge(
      connected([
        [2, 2100],
        [null, 5000],
      ]),
    ).lost,
    1,
  );
  // Two phones are judged apart.
  const two = judge(
    connected([
      [2, 2100],
      [3, 20_100],
    ]),
    connected([]),
  );
  assert.deepEqual([two.expected, two.lost, two.heard], [4, 2, 2]);
});

test('delivery is timed on one clock, and by the step it arrived in', () => {
  const run = logged([
    'start 0',
    connected([
      [1, 2300],
      [2, 25_400],
    ]),
  ]);
  // The server's clock runs 200 ms ahead, so it says 12,200 for this machine's 12,000.
  const live = judgeLive(run, photosAt(12_200, 35_200), { plan, clockAheadMs: 200 });
  assert.equal(live.lost, 0);
  assert.equal(live.lagP95, 400);
  assert.deepEqual(live.byStep, { 1: { count: 1, p95: 300 }, 2: { count: 1, p95: 400 } });
  assert.equal(p95(Array.from({ length: 100 }, (_, i) => 100 - i)), 95);
  assert.equal(p95([]), null);
});

test('a change that a later one replaced is still judged, and one nobody can place is named', () => {
  // No photo holds 2 any more, but the first phone heard it. Nobody heard 3, and no photo holds it.
  const published = [
    { eventId: EVENT, number: 1, at: 12_000 },
    { eventId: EVENT, number: 4, at: 40_000 },
  ];
  const all = connected([
    [1, 2100],
    [2, 10_000],
    [4, 30_100],
  ]);
  const live = judgeLive(
    logged([
      'start 0',
      all,
      connected([
        [1, 2100],
        [4, 30_100],
      ]),
    ]),
    published,
    {
      plan,
    },
  );
  assert.deepEqual([live.lost, live.unknown, live.heard], [1, 1, 4]);
});

test("the result holds a run against the live updates' marks", () => {
  const values = {
    'http_req_duration{server:api}': { 'p(95)': 210 },
    'realtime_sockets_opened{phase:1}': { count: 100 },
  };
  const small = { steps: 1, stepSeconds: 60, holdSeconds: 0 };
  const result = (phones, heard) => {
    const live = judgeLive(logged(['start 0', connected(heard)]), photosAt(12_000), {
      plan: small,
    });
    return stressMarkdown(readRun(runData(values), { phones, plan: small, routes: {}, live }), {
      ...{ title: 'Run', refusals: { 'bad handshake': 3 }, apiMemoryMb: 312 },
    });
  };
  const good = result(100, [[1, 2508]]);
  assert.match(good, /open at the end \| 100 of 100 \| every phone, met/);
  assert.match(good, /lost \| 0 of 1 \| none, met/);
  assert.match(good, /508 ms \| 508 ms or less, met/);
  assert.match(good, /210 ms \| under 300 ms, met/);
  assert.match(good, /bad handshake: 3/);
  assert.match(good, /312 MB/);
  // The marks hold for S-88's 1,500 phones too (D-225), so the heading names no count.
  assert.match(good, /\| Live updates \| Result \| Mark \|/);
  assert.match(result(101, [[1, 2509]]), /100 of 101 \| every phone, \*\*missed\*\*/);
  assert.match(result(100, [[1, 2509]]), /509 ms \| 508 ms or less, \*\*missed\*\*/);
  assert.match(result(100, []), /1 of 1 \| none, \*\*missed\*\*/);
});

test('a seeded event is used again only by a run with its own seats', () => {
  const event = { guestStart: 0, joined: 1000 };
  assert.equal(seating(1000).fits(event, 0), true);
  // The 1,500 run adds 500 Guests to the 1,000 run's event.
  assert.equal(seating(1500).fits(event, 0), true);
  // A run of 150 an event would find 850 Guests too many.
  assert.equal(seating().fits(event, 0), false);
  // Event 6 at 150 an event starts from account 150, and at 1,000 from account 1,000.
  assert.equal(seating().fits({ guestStart: 150, joined: 150 }, 5), true);
  assert.equal(seating(1000).fits({ guestStart: 150, joined: 150 }, 5), false);
});

test("the server's clock is read from the quickest answer", () => {
  assert.equal(
    clockAhead([
      { sent: 1000, back: 1400, server: 1900 },
      { sent: 2000, back: 2040, server: 2070 },
    ]),
    50,
  );
});

test("the API's highest memory is read from the samples", () => {
  const csv = [
    '00:00:05,unit_cpu_pct,momentlens-api,40.0,mem_bytes=104857600',
    '00:00:10,unit_cpu_pct,momentlens-api,41.0,mem_bytes=209715200',
    '00:00:10,unit_cpu_pct,momentlens-worker,90.0,mem_bytes=999999999',
  ].join('\n');
  assert.equal(peakMemoryMb(csv, 'momentlens-api'), 200);
  assert.equal(peakMemoryMb('', 'momentlens-api'), null);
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

test('cleanup uses a saved token only while it has a minute left', () => {
  const now = Date.parse('2027-01-01T00:00:00Z');
  const token = (seconds) => {
    const claims = JSON.stringify({ exp: now / 1000 + seconds });
    return `a.${Buffer.from(claims).toString('base64url')}.c`;
  };
  assert.equal(savedToken(token(60), now), token(60));
  assert.equal(savedToken(token(59), now), null);
  assert.equal(savedToken(undefined, now), null);
  assert.equal(savedToken('not a token', now), null);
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
