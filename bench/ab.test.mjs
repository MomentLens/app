import assert from 'node:assert/strict';
import { test } from 'node:test';

import { scorecard } from './ab.mjs';
import { comparable, difference, mustHold } from './ab/parity.mjs';
import { answerKey, message, readBind, Splitter } from './ab/replay.mjs';
import { dice, makePlan, SHARES, shuffle, VERSIONS } from './ab/rig.mjs';
import { decide, gain, median, NOISE_ID, t95, verdict } from './ab/score.mjs';
import { buildResult } from './lib/result.mjs';

const TODAY = 'express-node';
const passed = Object.fromEntries(VERSIONS.map((v) => [v.id, []]));

// Turns in which each version costs `scale[id]` times today's API, heading by heading, with 2% of
// wobble that is not shared between versions.
function turnsFor(scale, { rounds = 24, wobble = 0.02 } = {}) {
  const random = dice(7);
  const near = (value) => value * (1 + wobble * (2 * random() - 1));
  const out = [];
  for (let round = 1; round <= rounds; round += 1)
    for (const id of [...VERSIONS.map((v) => v.id), NOISE_ID]) {
      const s = { work: 1, time: 1, memory: 1, scaling: 1, ...scale[id] };
      out.push({
        id,
        round,
        server: {
          apiUs: near(400 * s.work),
          dbUs: near(1600 * s.work),
          p95: near(20 * s.time),
          mb: near(200 * s.memory),
        },
        open: { p95: near(40 * s.scaling) },
        api: { apiUs: near(300 * s.work) },
      });
    }
  return out;
}
const judge = (scale, { failed = passed, ...options } = {}) =>
  decide({ turns: turnsFor(scale, options), versions: VERSIONS, today: TODAY, failed });

test('equal versions leave today’s API in place', () => {
  const r = judge({});
  assert.equal(r.winner, TODAY);
  assert.equal(r.oneChange['express-bun'].work.verdict, 'same');
});

test('two headings won and none lost take the place of the simpler version', () => {
  assert.equal(judge({ 'hono-bun': { work: 0.8, time: 0.8 } }).winner, 'hono-bun');
});

test('one heading won is not enough', () => {
  assert.equal(judge({ 'hono-bun': { work: 0.7 } }).winner, TODAY);
});

test('a heading lost keeps the simpler version, whatever was won', () => {
  const r = judge({ 'hono-bun': { work: 0.7, time: 0.7, memory: 0.7, scaling: 1.3 } });
  assert.equal(r.oneChange['hono-bun'].scaling.verdict, 'loses');
  assert.equal(r.winner, TODAY);
});

test('a version that failed a gate, or never met one, cannot win', () => {
  const scale = { 'hono-bun': { work: 0.6, time: 0.6 } };
  const out = { ...passed, 'hono-bun': ['album, blocked: status 403, got 200'] };
  assert.equal(judge(scale, { failed: out }).winner, TODAY);
  assert.equal(judge(scale, { failed: {} }).winner, TODAY);
});

test('a framework is judged against Bun once Bun has replaced Node', () => {
  const bun = { work: 0.8, time: 0.8 };
  const same = judge({
    'express-bun': bun,
    'hono-bun': bun,
    'elysia-bun': bun,
    'express-bunsql': bun,
  });
  assert.equal(same.standing, 'express-bun');
  assert.equal(same.winner, 'express-bun');
});

test('two versions that both win are left to Ukasha', () => {
  const fast = { work: 0.7, time: 0.7 };
  const r = judge({ 'hono-bun': fast, 'elysia-bun': fast });
  assert.equal(r.winner, null);
  assert.match(r.why, /hono-bun and elysia-bun .* Ukasha/);
});

test('a framework does not win on what Bun gained', () => {
  // Bun just misses 10%, and Hono adds a little that is not 10% either (seen on 2026-12-31).
  const r = judge({
    'express-bun': { work: 0.92, time: 0.92 },
    'hono-bun': { work: 0.87, time: 0.87 },
  });
  assert.equal(r.oneChange['hono-bun'].work.verdict, 'same');
  assert.equal(r.winner, null);
  assert.match(r.why, /hono-bun beat express-node but not express-bun/);
});

test('a short run names no winner', () => {
  const r = judge({ 'hono-bun': { work: 0.5, time: 0.5 } }, { rounds: 23 });
  assert.equal(r.winner, null);
  assert.match(r.why, /not measured in full/);
});

test('kept counts are reported and never win as a stack', () => {
  const r = judge({ 'express-kept': { work: 0.5, time: 0.5 } });
  assert.equal(r.oneChange['express-kept'].work.verdict, 'wins');
  assert.equal(r.winner, TODAY);
});

test('a missing run names no winner', () => {
  const turns = turnsFor({ 'hono-bun': { work: 0.5, time: 0.5 } }).map(
    ({ open: _open, ...t }) => t,
  );
  const r = decide({ turns, versions: VERSIONS, today: TODAY, failed: passed });
  assert.equal(r.winner, null);
  assert.match(r.why, /not measured in full/);
});

test('a gain inside the noise does not count, however large its average', () => {
  const g = { mean: 0.2, low: 0.05, high: 0.33 };
  assert.equal(verdict(g, { low: -0.02, high: 0.03 }), 'wins');
  assert.equal(verdict(g, { low: -0.06, high: 0.03 }), 'same');
  assert.equal(verdict({ mean: 0.099, low: 0.09, high: 0.11 }, { low: 0, high: 0 }), 'same');
  assert.equal(verdict({ mean: 0.1, low: 0.09, high: 0.11 }, { low: 0, high: 0 }), 'wins');
  assert.equal(verdict(null, { low: 0, high: 0 }), 'not measured');
});

test('a gain pairs the same rounds and needs six of them', () => {
  const base = new Map([1, 2, 3, 4, 5, 6].map((r) => [r, r * 100]));
  const g = gain(base, new Map([...base].map(([r, v]) => [r, v * 0.8])));
  assert.ok(Math.abs(g.mean - 0.2) < 1e-9 && Math.abs(g.low - 0.2) < 1e-9);
  assert.equal(gain(base, new Map([...base].slice(1))), null);
});

test('the t value and the median are the textbook ones', () => {
  assert.ok(Math.abs(t95(23) - 2.0687) < 0.001);
  assert.ok(Math.abs(t95(5) - 2.5706) < 0.02);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test('the scorecard says who won, or that nobody did', () => {
  const show = (r, failed = passed) => scorecard({ ...r, failed, turns: [] });
  assert.match(show(judge({ 'hono-bun': { work: 0.8, time: 0.8 } })), /\*\*Winner: hono-bun\*\*/);
  const none = judge({
    'hono-bun': { work: 0.7, time: 0.7 },
    'elysia-bun': { work: 0.7, time: 0.7 },
  });
  assert.match(show(none), /\*\*No winner named\*\*/);
  assert.match(show(judge({}), { ...passed, 'hono-bun': ['a', 'b'] }), /failed 2/);
});

const answer = (extra) => ({ status: 200, headers: { etag: 'a' }, body: '{"x":1}', ...extra });

test('two answers differ by status, body or a header', () => {
  const want = comparable(answer());
  assert.equal(difference(want, comparable(answer())), null);
  assert.match(difference(want, comparable(answer({ status: 403 }))), /status 200, got 403/);
  assert.match(difference(want, comparable(answer({ body: '{"x":2}' }))), /body/);
  assert.match(difference(want, comparable(answer({ headers: {} }))), /etag: a, got undefined/);
});

test('a link’s signature may differ and the file it names may not', () => {
  const link = (key, signature) =>
    answer({ body: `{"url":"https://r2/${key}?X-Amz-Signature=${signature}&x=1"}` });
  assert.equal(difference(comparable(link('a', '1')), comparable(link('a', '2'))), null);
  assert.match(difference(comparable(link('a', '1')), comparable(link('b', '1'))), /body/);
});

// Every answer the way it must be, for a seed of two Do Not Publish photos.
function goodAnswers() {
  const out = {};
  for (const call of ['album', 'feed', 'images', 'pre-flight']) {
    for (const who of ['no token', 'not a token', 'expired token'])
      out[`${call}, ${who}`] = { status: 401 };
    for (const who of ['not a member', 'blocked', 'pending'])
      out[`${call}, ${who}`] = { status: 403 };
  }
  out['album, Photographer'] = { status: 403 };
  out['pre-flight, another event’s part'] = { status: 409 };
  const images = (isOwnVariant, key) => ({
    status: 200,
    body: JSON.stringify({
      images: { a: { isOwnVariant, cacheKey: key }, b: { isOwnVariant, cacheKey: key } },
    }),
  });
  out['images, Do Not Publish seen by the subject'] = images(true, 'a/s_v1.jpg#v1');
  out['images, Do Not Publish seen by a Guest'] = images(false, 'a/public_v1.jpg#v1');
  return out;
}

test('a version that lets the wrong person in fails, even if today’s API did too', () => {
  const seed = { dnpMedia: ['a', 'b'] };
  assert.deepEqual(mustHold(seed, goodAnswers()), []);
  const open = { ...goodAnswers(), 'images, blocked': { status: 200 } };
  assert.match(mustHold(seed, open)[0], /images, blocked: expected 403, got 200/);
  const swapped = goodAnswers();
  swapped['images, Do Not Publish seen by a Guest'] =
    swapped['images, Do Not Publish seen by the subject'];
  assert.match(mustHold(seed, swapped)[0], /a Guest got a file that is not the public one/);
  const hidden = goodAnswers();
  hidden['images, Do Not Publish seen by the subject'] =
    hidden['images, Do Not Publish seen by a Guest'];
  assert.match(mustHold(seed, hidden)[0], /did not get their own file/);
});

test('protocol messages come out whole however the bytes arrive', () => {
  const bytes = Buffer.concat([message('Q', Buffer.from('select 1\0')), message('S')]);
  const split = new Splitter();
  const got = [];
  for (const byte of bytes) got.push(...split.push(Buffer.from([byte])));
  assert.deepEqual(
    got.map((m) => m.type),
    ['Q', 'S'],
  );
  assert.equal(got[0].body.toString(), 'select 1\0');
});

test('an answer is remembered for its parameters, and a pre-flight for its text', () => {
  const bind = (value) => readBind(Buffer.from(`portal\0statement\0${value}`));
  assert.equal(bind('x').portal, 'portal');
  assert.equal(bind('x').statement, 'statement');
  const key = (sql, value) => answerKey(sql, bind(value).values);
  const album = 'select public.list_album(p_viewer_id => $1)';
  assert.notEqual(key(album, 'one person'), key(album, 'another'));
  const start = 'select * from public.start_upload(p_media_id => $1)';
  assert.equal(key(start, 'new id'), key(start, 'other id'));
});

test('the request list holds the app’s shares, from Guests of every event', () => {
  const ids = Array.from({ length: 150 }, (_, i) => `user-${i}`);
  const seed = {
    event: 'big',
    firstPage: ['p'],
    others: [
      { event: 'e1', subEvent: 's1' },
      { event: 'e2', subEvent: 's2' },
    ],
  };
  const plan = makePlan(seed, { users: ids }, 400);
  const count = {};
  for (const r of plan) count[r.call] = (count[r.call] ?? 0) + 1;
  assert.deepEqual(count, Object.fromEntries(Object.entries(SHARES).map(([c, n]) => [c, n * 4])));
  assert.equal(
    Object.values(SHARES).reduce((a, n) => a + n, 0),
    100,
  );
  // Admin, Photographer, the two subjects, the blocked and the pending member are never timed.
  const callers = new Set(plan.map((r) => r.headers.Authorization).filter(Boolean));
  for (const i of [0, 1, 4, 5, 148, 149]) assert.ok(!callers.has(`Bearer user-${i}`));
});

test('a shuffle keeps every version once', () => {
  const list = ['a', 'b', 'c', 'd'];
  assert.deepEqual([...shuffle(list, dice(3))].sort(), list);
});

test('an ab result with a link or a token in it is refused', () => {
  const build = (conditions) =>
    buildResult({
      kind: 'ab',
      git: { commit: 'abc1234', dirty: false, dirtyFiles: [] },
      device: { name: 'dev server' },
      conditions,
      metrics: { 'express_node.work': { value: 1, unit: 'us', samples: 24, better: 'lower' } },
      startedAt: new Date(),
      finishedAt: new Date(),
    });
  assert.equal(build({ winner: 'express-bun' }).kind, 'ab');
  assert.throws(() => build({ note: 'https://r2.example/x' }), /holds a URL/);
  assert.throws(() => build({ note: 'eyJhbGciOi.eyJzdWIi.c2ln' }), /holds a JWT/);
});
