// The parts of bench/ab/runtimes.mjs that need no database (D-222).
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { difference, ROUTES, sourceRoutes, unitArgs } from './ab/runtimes.mjs';

test('every GET route of the API is asked on both runtimes', () => {
  // A route missing here: add it to ROUTES in bench/ab/runtimes.mjs, and rows for it to runtimes.sql.
  assert.deepEqual(Object.keys(ROUTES).sort(), sourceRoutes());
});

const answer = (more = {}) => ({
  status: 200,
  headers: { 'content-type': 'application/json', etag: 'W/"1"', date: 'now' },
  body: '{"name":"Zoë"}',
  ...more,
});

test('a different status, header or body is found, and the connection is not compared', () => {
  const a = answer();
  assert.equal(difference(a, answer({ headers: { ...a.headers, date: 'later' } })), null);
  assert.match(difference(a, answer({ status: 500 })), /status 200 on Node, 500 on Bun/);
  assert.match(difference(a, answer({ headers: { ...a.headers, etag: 'W/"2"' } })), /header etag/);
  assert.match(difference(a, answer({ headers: { ...a.headers, vary: 'x' } })), /header vary/);
  assert.match(difference(a, answer({ body: '{"name":"Zoe"}' })), /body at 11/);
  assert.match(difference(a, answer({ body: `${a.body} ` })), /body at 14/);
});

test("a link's time and signature may differ, and its file may not", () => {
  const link = (key, at) =>
    answer({
      headers: { etag: at },
      body: `{"url":"https://r2/${key}?X-Amz-Date=${at}&X-Amz-Expires=300&X-Amz-Signature=${at}","disk":"https://x/files/view/${key}?e=${at}&s=${at.padEnd(64, '0')}"}`,
    });
  assert.equal(difference(link('a.jpg', '1'), link('a.jpg', '2')), null);
  assert.match(difference(link('a.jpg', '1'), link('b.jpg', '1')), /body at/);
  const moved = (key, seconds) =>
    answer({ status: 302, headers: { location: `https://r2/${key}?X-Amz-Expires=${seconds}` } });
  assert.equal(difference(moved('a.jpg', 9), moved('a.jpg', 8)), null);
  assert.match(difference(moved('a.jpg', 9), moved('b.jpg', 9)), /header location/);
});

test('the photo map is compared by id, whatever order it came in', () => {
  const map = (...ids) =>
    answer({
      body: JSON.stringify({
        images: Object.fromEntries(ids.map((id) => [id, { url: `${id}?X-Amz-Date=1` }])),
      }),
    });
  assert.match(difference(map('a', 'b'), map('a', 'c')), /body at/);
  assert.match(difference(map('a', 'b'), map('a')), /body at/);
  const [a, b] = [map('a', 'b'), map('b', 'a')];
  b.headers = { ...b.headers, etag: 'W/"2"' };
  assert.equal(difference(a, b), null);
});

test('the comparison starts Bun with the arguments of the systemd unit', () => {
  const args = unitArgs();
  assert.equal(args.at(-1), 'dist/index.js');
  // Sentry has to load before express, and Bun may neither read a .env nor download a package.
  assert.equal(args[args.indexOf('--preload') + 1], './dist/instrument.js');
  for (const flag of ['--no-env-file', '--no-install']) assert.ok(args.includes(flag), flag);
});
