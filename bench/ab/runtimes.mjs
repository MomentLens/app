// Asks the API on Node and on Bun the same questions and fails on any difference (D-222): every GET
// route, as every kind of caller, on one build, one database and the made-up data in runtimes.sql.
//
//   node scripts/localdb.mjs up
//   node --env-file=.slices/localdb/env scripts/verify.mjs rls:runtimes --force
//
// A new GET route needs a line in ROUTES below. bench/runtimes.test.mjs fails without one.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ROOT } from '../lib/result.mjs';
import { ask } from './parity.mjs';
import { startAuth } from './rig.mjs';

const API = join(ROOT, 'apps', 'api');
const CONTAINER = 'momentlens-localdb';

const EVERYONE = [
  'admin',
  'photographer',
  'guest',
  'subject',
  'pending',
  'blocked',
  'removed',
  'outsider',
];
const MEMBERS = ['admin', 'photographer', 'guest', 'subject'];
const ALBUM = ['admin', 'guest', 'subject'];
const ADMIN = ['admin'];
const NOBODY = ['nobody', 'expired', 'not a token'];

// Each GET route in apps/api/src/routes: who gets an answer, whether the seed gives it a second page,
// and its other questions. `{e}` is an event and `{m}` a photo.
export const ROUTES = {
  '/health': { allowed: [...EVERYONE, ...NOBODY] },
  '/internal/files/check': { allowed: [...EVERYONE, ...NOBODY] },
  '/internal/files/moved': { allowed: [...EVERYONE, ...NOBODY] },
  '/profiles/me': { allowed: EVERYONE },
  '/events': { allowed: EVERYONE, pages: true, more: () => ['?cursor=zzz', '?x=1'] },
  '/events/:eventId': { allowed: MEMBERS },
  '/events/:eventId/settings': { allowed: ADMIN },
  '/events/:eventId/album': { allowed: ADMIN },
  '/events/:eventId/attendees': {
    allowed: ADMIN,
    pages: true,
    more: (s) => [
      '?search=ali',
      `?search=${encodeURIComponent('عا')}`,
      '?search=%25',
      '?role=photographer',
      '?role=nobody',
      `?subEventId=${s.subEvent}&checkIn=checked_in`,
      `?subEventId=${s.subEvent}&checkIn=not_checked_in`,
      '?checkIn=checked_in',
      '?cursor=zzz',
    ],
  },
  '/events/:eventId/join-requests': { allowed: ADMIN, pages: true, more: () => ['?cursor=zzz'] },
  '/events/:eventId/invites': { allowed: ADMIN },
  '/events/:eventId/venue-qrs': { allowed: ADMIN },
  '/events/:eventId/sub-events': { allowed: MEMBERS },
  '/events/:eventId/references': { allowed: MEMBERS },
  '/events/:eventId/review-queue/flags': {
    allowed: ADMIN,
    pages: true,
    more: () => ['?cursor=zzz'],
  },
  '/events/:eventId/review-queue/blur-regions': {
    allowed: ADMIN,
    pages: true,
    more: () => ['?cursor=zzz'],
  },
  '/events/:eventId/media': {
    allowed: ALBUM,
    pages: true,
    more: (s) => [
      `?subEventId=${s.subEvent}`,
      `?uploaderId=${s.users[1]}`,
      `?personId=${s.users[2]}`,
      `?personId=${s.users[3]}`,
      `?clusterId=${s.cluster}`,
      `?personId=${s.users[2]}&clusterId=${s.cluster}`,
      '?subEventId=a&subEventId=b',
      '?cursor=zzz',
      '/',
    ],
  },
  '/events/:eventId/media/uploaders': { allowed: ALBUM, pages: true, more: () => ['?cursor=zzz'] },
  '/events/:eventId/media/people': { allowed: ALBUM, pages: true, more: () => ['?cursor=zzz'] },
  '/events/:eventId/media/:mediaId/faces': { allowed: ALBUM },
  '/events/:eventId/changes': {
    allowed: MEMBERS,
    more: (s) => [
      `?since=${s.number - 60}`,
      `?since=${s.number}`,
      `?since=${s.number + 1}`,
      '?since=1',
      '?since=9007199254740993',
      '?since=-1',
    ],
  },
  '/media/:mediaId': { allowed: ALBUM },
  '/media/:mediaId/blur-regions': { allowed: ALBUM, pages: true, more: () => ['?cursor=zzz'] },
};

// The GET routes the API has, read from its source.
export function sourceRoutes(dir = join(API, 'src', 'routes')) {
  const found = [];
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), 'utf8');
    const named = [...text.matchAll(/\.get\(\s*'([^']+)'/g)].map((m) => m[1]);
    const calls = text.match(/\.get\(/g)?.length ?? 0;
    if (named.length !== calls)
      throw new Error(
        `${file} has ${calls} .get( calls and ${named.length} have a path this can read`,
      );
    found.push(...named);
  }
  return found.sort();
}

// Headers a server adds about the connection, which nginx does not pass on.
const PER_CONNECTION = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);

// The serving endpoint adds each photo to its map once that photo's link is signed, so the order is
// chance on any runtime, and the app looks each one up by its id.
function inOrder(body) {
  if (!body.startsWith('{"images":{')) return body;
  const { images, ...rest } = JSON.parse(body);
  return JSON.stringify({ images: Object.fromEntries(Object.entries(images).sort()), ...rest });
}

// An answer without what moves between two good ones: the clock in /health, and a link's time and
// signature.
export function steady({ status, headers, body }) {
  const links = (text) =>
    text
      .replace(/X-Amz-(Date|Signature)=[^&"]+/g, 'X-Amz-$1')
      .replace(/\?e=\d+&s=[0-9a-f]{64}/g, '?signed');
  const text = links(inOrder(body)).replace(/"checkedAt":"[^"]+"/, '"checkedAt"');
  const kept = {};
  for (const name of Object.keys(headers).sort()) {
    if (PER_CONNECTION.has(name)) continue;
    // A redirect's link lives as long as the one it replaces, so its seconds move too.
    if (name === 'location') kept[name] = links(headers[name]).replace(/Expires=\d+/, 'Expires');
    // The tag is a digest of the body, so it moves with it. The length does not.
    else kept[name] = name === 'etag' && text !== body ? 'present' : headers[name];
  }
  return { status, headers: kept, body: text };
}

// What differs between two answers, in one line, or null.
export function difference(node, bun) {
  const [a, b] = [steady(node), steady(bun)];
  if (a.status !== b.status) return `status ${a.status} on Node, ${b.status} on Bun`;
  for (const name of new Set([...Object.keys(a.headers), ...Object.keys(b.headers)]))
    if (String(a.headers[name]) !== String(b.headers[name]))
      return `header ${name}: ${a.headers[name]} on Node, ${b.headers[name]} on Bun`;
  if (a.body === b.body) return null;
  let at = 0;
  while (a.body[at] === b.body[at]) at += 1;
  const near = (text) => text.slice(Math.max(0, at - 40), at + 60);
  return `body at ${at}: ${near(a.body)} on Node, ${near(b.body)} on Bun`;
}

const SECRET = randomBytes(32).toString('hex');
// What nginx tells the API about a link to a file on the disk (scripts/provision.sh).
function fileLink(method, key, { seconds = 3600, type = '' } = {}) {
  const expires = String(Math.floor(Date.now() / 1000) + seconds);
  const signature = createHmac('sha256', SECRET)
    .update([method, key, expires, type].join('\n'))
    .digest('hex');
  return {
    'X-File-Method': method,
    'X-File-Key': key,
    'X-File-Expires': expires,
    'X-File-Signature': signature,
    ...(type ? { 'Content-Type': type } : {}),
  };
}

// Every question, each with the callers who ask it. `plain` marks the one whose status is checked.
function questions(seed) {
  const list = [];
  const everyone = [...EVERYONE, ...NOBODY];
  const add = (route, path, more = {}) =>
    list.push({ route, path, callers: everyone, method: 'GET', ...more });
  const events = [...Object.values(seed.events), randomUUID(), 'xyz', '%ff'];
  const photo = seed.media[0];
  // Not published, deleted, in a deleted event, in an event these callers are not in, and unknown.
  const photos = [
    seed.media[3],
    seed.media[252],
    seed.media[257],
    seed.deletedMedia,
    seed.otherMedia,
    randomUUID(),
    'xyz',
  ];
  for (const [route, { more }] of Object.entries(ROUTES)) {
    const path = (e, m) => route.replace(':eventId', e).replace(':mediaId', m);
    if (route.startsWith('/internal/')) {
      const key = `${photo}/public_v1_0123456789ab.jpg`;
      const good = fileLink('GET', key);
      add(route, route, { headers: good, plain: true });
      for (const headers of [
        {},
        { ...good, 'X-File-Key': `${seed.media[1]}/public_v1_0123456789ab.jpg` },
        fileLink('GET', key, { seconds: -5 }),
        fileLink('GET', `${photo}/upload_thumb.webp`),
        fileLink('GET', `../${key}`),
        fileLink('PUT', `${photo}/upload.jpg`, { type: 'image/jpeg' }),
        {
          ...fileLink('PUT', `${photo}/upload.jpg`, { type: 'image/jpeg' }),
          'Content-Type': 'a/b',
        },
      ])
        add(route, route, { headers, callers: ['nobody'] });
      continue;
    }
    const main = path(seed.events.live, photo);
    add(route, main, { plain: true });
    for (const extra of more?.(seed) ?? []) add(route, main + extra);
    if (route.includes(':eventId'))
      for (const e of events.slice(1))
        add(route, path(e, e === seed.events.deleted ? seed.deletedMedia : photo));
    if (route.includes(':mediaId')) for (const m of photos) add(route, path(seed.events.live, m));
  }
  // The two reads the app makes with a POST. The first decides which file a viewer gets (D-57).
  const post = (name, body) =>
    add(`POST ${name}`, `/events/${seed.events.live}/media/${name}`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  const mediaIds = seed.media.slice(0, 50);
  for (const size of ['thumbnail', 'display', 'full', 'huge']) post('images', { mediaIds, size });
  post('images', { mediaIds: seed.media.slice(248, 260), size: 'full' });
  post('status', { mediaIds });
  return list;
}

function seedDatabase() {
  const r = spawnSync(
    'docker',
    // prettier-ignore
    ['exec', '-i', '-e', 'PGPASSWORD=postgres', CONTAINER, 'psql', '-h', '127.0.0.1', '-U',
      'supabase_admin', '-d', 'postgres', '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: readFileSync(join(ROOT, 'bench', 'ab', 'runtimes.sql'), 'utf8'), encoding: 'utf8' },
  );
  if (r.status !== 0) throw new Error(`runtimes.sql failed:\n${r.stderr}`);
  return JSON.parse(
    r.stdout
      .split('\n')
      .find((l) => l.startsWith('SEED '))
      .slice(5),
  );
}

async function freePort() {
  const server = createServer();
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

// The arguments the server's unit gives Bun, so a change to that line is what runs here.
export function unitArgs(text = readFileSync(join(ROOT, 'scripts', 'provision.sh'), 'utf8')) {
  const line = text.match(/^ExecStart=\/usr\/local\/bin\/bun (.*)$/m);
  if (!line) throw new Error('scripts/provision.sh has no ExecStart line that starts Bun');
  return line[1].split(' ');
}

async function startApi(name, bin, args, { auth, files, dir }) {
  const port = await freePort();
  const log = join(dir, `${name}.log`);
  const out = openSync(log, 'w');
  const child = spawn(bin, args, {
    cwd: API,
    stdio: ['ignore', out, out],
    // Its own settings and nothing of this shell's, as systemd gives it.
    env: {
      PATH: process.env.PATH,
      HOME: '/nonexistent',
      NODE_ENV: 'production',
      PORT: String(port),
      SUPABASE_URL: auth.url,
      SUPABASE_PUBLISHABLE_KEY: auth.anon,
      API_DATABASE_URL: process.env.API_DATABASE_URL,
      // Made up: links are signed and never opened.
      R2_ACCOUNT_ID: '0'.repeat(32),
      R2_ACCESS_KEY_ID: 'bench',
      R2_SECRET_ACCESS_KEY: 'bench',
      R2_BUCKET: 'bench',
      SENTRY_DSN: 'http://bench@127.0.0.1:9/1',
      FILES_DIR: files,
      FILES_URL: 'https://api.example.com/files',
      FILES_SECRET: SECRET,
    },
  });
  const exited = new Promise((done) => child.once('exit', (code) => done(code)));
  const base = `http://127.0.0.1:${port}`;
  for (
    let i = 0;
    !(await fetch(`${base}/health`).then(
      (r) => r.ok,
      () => false,
    ));
    i += 1
  ) {
    if (i === 300 || child.exitCode !== null)
      throw new Error(
        `the API on ${name} did not start:\n${readFileSync(log, 'utf8').slice(-1500)}`,
      );
    await sleep(50);
  }
  const said = JSON.parse(
    readFileSync(log, 'utf8')
      .split('\n')
      .find((l) => l.includes('API listening')),
  );
  return { name, base, child, exited, runtime: said.runtime };
}

async function main() {
  // The seed goes into a container by name, and the API reads through the address below. Both have to
  // be the throwaway database, never the dev server's.
  if (
    process.env.RLS_LOCAL_DB !== '1' ||
    !/@127\.0\.0\.1:/.test(process.env.API_DATABASE_URL ?? '')
  )
    throw new Error('Run scripts/localdb.mjs up, and load .slices/localdb/env');
  // The versions pnpm pins, whatever else is on this machine.
  const pinned = (name) =>
    execFileSync('pnpm', ['exec', name, '-p', 'process.execPath'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  execFileSync('pnpm', ['--filter', 'api', 'build'], { cwd: ROOT, stdio: 'ignore' });
  const seed = seedDatabase();
  const auth = await startAuth(seed);
  auth.url = JSON.parse(Buffer.from(auth.anon.split('.')[1], 'base64url')).iss.replace(
    '/auth/v1',
    '',
  );
  const dir = mkdtempSync(join(tmpdir(), 'runtimes-'));
  const files = join(dir, 'files');
  // One photo's thumbnail is still on the server's disk, so its link is the other kind (D-209).
  const onDisk = join(files, 'waiting', seed.media[0], 'public_thumb_v1_0123456789ab.webp');
  mkdirSync(dirname(onDisk), { recursive: true });
  writeFileSync(onDisk, '');

  const wrong = [];
  const running = [];
  try {
    const settings = { auth, files, dir };
    running.push(
      ...(await Promise.all([
        startApi(
          'node',
          pinned('node'),
          ['--import', './dist/instrument.js', 'dist/index.js'],
          settings,
        ),
        startApi('bun', pinned('bun'), unitArgs(), settings),
      ])),
    );
    const [node, bun] = running;
    if (!node.runtime.startsWith('node ') || !bun.runtime.startsWith('bun '))
      throw new Error(`both must run, and these did: ${node.runtime}, ${bun.runtime}`);

    const tokens = {
      ...Object.fromEntries(EVERYONE.map((who, i) => [who, auth.users[i]])),
      nobody: null,
      expired: auth.expired,
      'not a token': 'abc',
    };
    let asked = 0;
    const both = async (q, who, path) => {
      const request = { ...q, path, token: tokens[who] };
      const [a, b] = await Promise.all([ask(node.base, request), ask(bun.base, request)]);
      asked += 1;
      const name = `${q.method} ${path} as ${who}`;
      const found = difference(a, b);
      if (found) wrong.push(`${name}: ${found}`);
      // Two that fail alike would pass for two that agree.
      if (!(a.status >= 200 && a.status < 500)) wrong.push(`${name}: answered ${a.status}`);
      return a;
    };
    // The lists each route answered with, and whether anyone's held something.
    const filled = new Map();
    const paged = new Set();
    const one = async ({ q, who }) => {
      let answer = await both(q, who, q.path);
      const rule = ROUTES[q.route];
      if (q.plain && answer.status < 400 !== rule.allowed.includes(who))
        wrong.push(`${q.route} as ${who}: answered ${answer.status}`);
      for (let page = 1; ; page += 1) {
        if (answer.status !== 200 || !answer.body.startsWith('{')) return;
        const body = JSON.parse(answer.body);
        for (const [key, value] of Object.entries(body))
          if (Array.isArray(value)) {
            const list = `${q.route} ${key}`;
            filled.set(list, filled.get(list) || value.length > 0);
          }
        if (typeof body.nextCursor !== 'string') return;
        if (page === 20) return void wrong.push(`${q.path} as ${who}: more than 20 pages`);
        paged.add(q.route);
        const join = q.path.includes('?') ? '&' : '?';
        answer = await both(
          q,
          who,
          `${q.path}${join}cursor=${encodeURIComponent(body.nextCursor)}`,
        );
      }
    };
    const queue = questions(seed).flatMap((q) => q.callers.map((who) => ({ q, who })));
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        for (let next = queue.shift(); next; next = queue.shift()) await one(next);
      }),
    );
    // An empty list is the same on any runtime, so each one has to hold something for somebody.
    for (const [list, some] of filled) if (!some) wrong.push(`${list}: empty for every caller`);
    for (const [route, { pages }] of Object.entries(ROUTES))
      if (pages && !paged.has(route)) wrong.push(`${route}: no second page`);

    for (const api of running) api.child.kill('SIGTERM');
    const codes = await Promise.all(running.map((api) => api.exited));
    if (codes.some((code) => code !== 0)) wrong.push(`stopped with ${codes.join(' and ')}, not 0`);
    console.log(
      `${asked} requests to ${Object.keys(ROUTES).length} GET routes and 2 reads by POST, on ${node.runtime} and ${bun.runtime}: ${wrong.length} wrong`,
    );
  } finally {
    for (const api of running) api.child.kill('SIGKILL');
    auth.close();
    rmSync(dir, { recursive: true, force: true });
  }
  for (const line of wrong.slice(0, 30)) console.log(`  ${line}`);
  if (wrong.length > 30) console.log(`  and ${wrong.length - 30} more`);
  process.exitCode = wrong.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
