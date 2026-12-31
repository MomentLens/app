// What S-62's gates and runs share: the versions, the throwaway database, a stand-in for Auth's
// public keys, one process of a version, and how much CPU and memory it used (D-219, D-220).
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { ROOT } from '../lib/result.mjs';

export const HERE = join(ROOT, 'bench', 'ab');
export const WORK = join(ROOT, 'bench', '.runs', 'ab');
export const VERSIONS_DIR = join(WORK, 'versions');
export const { today: TODAY, versions: VERSIONS } = JSON.parse(
  readFileSync(join(HERE, 'cells.json'), 'utf8'),
);
export const versionOf = (id) => {
  const found = VERSIONS.find((v) => v.id === id);
  if (!found) throw new Error(`No version ${id} in bench/ab/cells.json`);
  return found;
};

const DB_NAME = 's62-db';
export const DB_CONTAINER = `momentlens-${DB_NAME}`;
export const DB_PORT = 54529;
const AUTH_PORT = 54599;
// The schema S-62 measured, which S-61 compares with (docs/WorkSlices.md). S-87's migration, the
// next one, stores the counts in list_album itself, so today's API would no longer be the baseline,
// and it makes the table kept.sql makes.
const LAST_MIGRATION = '20261229082704_s57_change_feed.sql';
const LINUX = process.platform === 'linux';
export const BUN = process.env.BUN ?? 'bun';

// On the server each part keeps to its own cores, so one version's API is never slowed by another
// part being busy. The dev server has 4. macOS has no way to do this.
export const CORES = LINUX ? { api: '0', load: '1', db: '2,3' } : null;
export const pinned = (cores, command) =>
  CORES ? ['taskset', '-c', CORES[cores], ...command] : command;

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' });

export function sql(text) {
  const r = spawnSync(
    'docker',
    // prettier-ignore
    ['exec', '-i', '-e', 'PGPASSWORD=postgres', DB_CONTAINER, 'psql', '-h', '127.0.0.1', '-U',
      'supabase_admin', '-d', 'postgres', '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
    { input: text, encoding: 'utf8', maxBuffer: 64e6 },
  );
  if (r.status !== 0) throw new Error(`psql failed:\n${r.stderr}`);
  return r.stdout.trim();
}

const localdb = (command) => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'localdb.mjs'), command], {
    stdio: 'inherit',
    env: {
      ...process.env,
      LOCALDB_NAME: DB_NAME,
      LOCALDB_PG_PORT: String(DB_PORT),
      LOCALDB_AUTH_PORT: '54521',
      LOCALDB_LAST_MIGRATION: LAST_MIGRATION,
    },
  });
  if (r.status !== 0) throw new Error(`localdb ${command} failed`);
};

// Locks the photo table for some seconds, so every query on it waits. Resolves once it is
// held, to an object whose `ended` settles when it is let go.
export async function holdPhotos(seconds) {
  const child = spawn(
    'docker',
    // prettier-ignore
    ['exec', '-i', '-e', 'PGPASSWORD=postgres', DB_CONTAINER, 'psql', '-h', '127.0.0.1', '-U',
      'supabase_admin', '-d', 'postgres', '-X', '-q', '-tA', '-v', 'ON_ERROR_STOP=1'],
    { stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const ended = new Promise((resolve) => child.once('exit', resolve));
  const locked = new Promise((resolve) => child.stdout.once('data', resolve));
  child.stdin.end(
    `begin; lock table public.media in access exclusive mode; select 'locked'; select pg_sleep(${seconds}); commit;`,
  );
  await locked;
  return { ended };
}

// Makes the database, its made-up data and the kept counts, and writes what the runs ask for.
export function databaseUp() {
  mkdirSync(WORK, { recursive: true });
  localdb('up');
  const line = sql(readFileSync(join(HERE, 'seed.sql'), 'utf8'))
    .split('\n')
    .find((l) => l.startsWith('SEED '));
  sql(readFileSync(join(HERE, 'kept.sql'), 'utf8'));
  sql('vacuum analyze');
  writeFileSync(join(WORK, 'seed.json'), line.slice(5));
  if (CORES) docker('update', '--cpuset-cpus', CORES.db, DB_CONTAINER);
}
export const databaseDown = () => localdb('down');

export function readSeed() {
  const file = join(WORK, 'seed.json');
  if (!existsSync(file)) throw new Error('No database yet. Run: node bench/ab.mjs up');
  return JSON.parse(readFileSync(file, 'utf8'));
}

// Every pre-flight leaves an unfinished row, and the 51st of one person is refused (D-122).
export const clearUnfinished = () => sql('delete from public.media where uploaded_at is null;');

export const freezeDatabase = () => docker('pause', DB_CONTAINER);
export const thawDatabase = () => docker('unpause', DB_CONTAINER);
export const cutConnections = () =>
  sql(
    "select count(pg_terminate_backend(pid)) from pg_stat_activity where usename = 'momentlens_api'",
  );

// Answers for Auth's public keys, and signs a session for anyone in the seed.
export async function startAuth(seed) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const kid = randomUUID();
  const key = {
    ...publicKey.export({ format: 'jwk' }),
    kid,
    alg: 'ES256',
    use: 'sig',
    key_ops: ['verify'],
  };
  const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const session = (sub, { role = 'authenticated', exp = now + 86_400 } = {}) => {
    const text = `${part({ alg: 'ES256', typ: 'JWT', kid })}.${part({
      iss: `http://127.0.0.1:${AUTH_PORT}/auth/v1`,
      sub,
      aud: role,
      role,
      iat: now - 9000,
      exp,
      session_id: randomUUID(),
    })}`;
    const signature = sign('sha256', Buffer.from(text), {
      key: privateKey,
      dsaEncoding: 'ieee-p1363',
    });
    return `${text}.${signature.toString('base64url')}`;
  };
  const server = createServer((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ keys: [key] }));
  });
  await new Promise((resolve) => server.listen(AUTH_PORT, '127.0.0.1', resolve));
  return {
    anon: session(randomUUID(), { role: 'anon' }),
    users: seed.users.map((id) => session(id)),
    outsider: session(seed.outsider),
    expired: session(seed.users[9], { exp: now - 60 }),
    close: () => server.close(),
  };
}

const running = new Set();
let nextPort = 4700;

// Starts one process of a version. `databasePort` is the real Postgres or the fake one.
export async function startVersion(id, { auth, databasePort = DB_PORT, env = {}, name = id }) {
  const version = versionOf(id);
  const dir = join(VERSIONS_DIR, id, 'apps', 'api');
  if (!existsSync(join(dir, 'dist', 'index.js')))
    throw new Error(`${id} is not built. Run: node bench/ab.mjs build`);
  const port = (nextPort += 1);
  const log = join(WORK, `api-${name}.log`);
  const out = openSync(log, 'w');
  const [bin, flag] =
    version.runtime === 'bun' ? [BUN, '--preload'] : [process.execPath, '--import'];
  const [command, ...args] = pinned('api', [bin, flag, './dist/instrument.js', 'dist/index.js']);
  const child = spawn(command, args, {
    cwd: dir,
    stdio: ['ignore', out, out],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      SUPABASE_URL: `http://127.0.0.1:${AUTH_PORT}`,
      SUPABASE_PUBLISHABLE_KEY: auth.anon,
      API_DATABASE_URL: `postgresql://momentlens_api:postgres@127.0.0.1:${databasePort}/postgres`,
      // Made up: links are signed and never opened.
      R2_ACCOUNT_ID: '0'.repeat(32),
      R2_ACCESS_KEY_ID: 'bench',
      R2_SECRET_ACCESS_KEY: 'bench',
      R2_BUCKET: 'bench',
      // Sentry is on, as in production, and has nothing to send while every answer is good.
      SENTRY_DSN: 'http://bench@127.0.0.1:9/1',
      ...env,
    },
  });
  running.add(child);
  child.once('exit', () => running.delete(child));
  const url = `http://127.0.0.1:${port}`;
  const started = performance.now();
  for (;;) {
    const ok = await fetch(`${url}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (child.exitCode !== null || performance.now() - started > 15_000)
      throw new Error(`${name} did not start:\n${readFileSync(log, 'utf8').slice(-1500)}`);
    await sleep(25);
  }
  return { id, name, url, port, child, pid: child.pid, log, startMs: performance.now() - started };
}

export async function startReplay(name) {
  const port = (nextPort += 1);
  const control = (nextPort += 1);
  const [command, ...args] = pinned('db', [
    process.execPath,
    join(HERE, 'replay.mjs'),
    '--port',
    String(port),
    '--upstream',
    String(DB_PORT),
    '--control',
    String(control),
  ]);
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'] });
  running.add(child);
  child.once('exit', () => running.delete(child));
  await new Promise((resolve, reject) => {
    child.stdout.once('data', resolve);
    child.once('exit', () => reject(new Error(`the fake Postgres for ${name} stopped`)));
  });
  return {
    port,
    counts: () => fetch(`http://127.0.0.1:${control}/`).then((r) => r.json()),
  };
}

export function stopAll() {
  for (const child of running) child.kill('SIGKILL');
}

// CPU a process has used since it started, in microseconds.
export function processCpu(pid) {
  if (LINUX) {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [, , , , , , , , , , , user, system] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    // 100 ticks a second on every Linux this runs on.
    return (Number(user) + Number(system)) * 10_000;
  }
  const time = execFileSync('ps', ['-o', 'time=', '-p', String(pid)], { encoding: 'utf8' });
  return (
    time
      .trim()
      .split(':')
      .map(Number)
      .reduce((all, x) => all * 60 + x, 0) * 1e6
  );
}

export function databaseCpu() {
  const stat = docker('exec', DB_CONTAINER, 'cat', '/sys/fs/cgroup/cpu.stat');
  return Number(/usage_usec (\d+)/.exec(stat)[1]);
}

// Megabytes held. macOS compresses an idle process, so its number there says little.
export function processMemory(pid) {
  if (LINUX)
    return Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))[1]) / 1024;
  return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8' })) / 1024;
}

// How often the app makes each call, out of 100. The first three follow the run of 2026-12-30
// (docs/Benchmarks.md section 3.4); the rest are estimates.
export const SHARES = { changes: 44, album: 19, images: 19, events: 10, preflight: 5, health: 3 };

// A small repeatable random number, so two runs send the same list.
export function dice(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function shuffle(list, random) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

// The requests k6 sends, in order. `size` is a multiple of 100, so the shares are exact.
export function makePlan(seed, auth, size) {
  const random = dice(62);
  // Active Guests with no Do Not Publish, who are members of every event in the seed.
  const guests = auth.users.slice(6, 54);
  const event = `/events/${seed.event}`;
  const kinds = Object.entries(SHARES).flatMap(([call, share]) => Array(share).fill(call));
  const plan = [];
  for (let block = 0; block < size / 100; block += 1)
    for (const call of shuffle(kinds, random)) {
      const headers = {
        Authorization: `Bearer ${guests[Math.floor(random() * guests.length)]}`,
        'Content-Type': 'application/json',
      };
      const other = seed.others[Math.floor(random() * seed.others.length)];
      plan.push(
        {
          health: { call, method: 'GET', path: '/health', body: null, headers: {} },
          events: { call, method: 'GET', path: '/events', body: null, headers },
          album: { call, method: 'GET', path: `${event}/media`, body: null, headers },
          // Five photos newer than the phone's last number, as after one short burst.
          changes: {
            call,
            method: 'GET',
            path: `${event}/changes?since=1795`,
            body: null,
            headers,
          },
          images: {
            call,
            method: 'POST',
            path: `${event}/media/images`,
            body: JSON.stringify({ mediaIds: seed.firstPage, size: 'thumbnail' }),
            headers,
          },
          preflight: {
            call,
            method: 'POST',
            path: `/events/${other.event}/media/preflight`,
            body: JSON.stringify({
              contentHash: randomBytes(32).toString('hex'),
              subEventId: other.subEvent,
            }),
            headers,
          },
        }[call],
      );
    }
  return plan;
}

// One turn of k6 against one version.
export async function load(url, planFile, { mode, rate, seconds, connections }) {
  const out = join(WORK, 'k6.json');
  const [command, ...args] = pinned('load', [
    'k6',
    'run',
    '--quiet',
    '--no-usage-report',
    ...Object.entries({
      BASE_URL: url,
      PLAN: planFile,
      OUT: out,
      MODE: mode,
      RATE: rate ?? 1,
      SECONDS: seconds ?? 1,
      CONNECTIONS: connections ?? 25,
    }).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    join(ROOT, 'loadtest', 'endpoints.js'),
  ]);
  writeFileSync(out, '');
  const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let errors = '';
  child.stderr.on('data', (d) => (errors += d));
  const code = await new Promise((resolve) => child.once('exit', resolve));
  const text = readFileSync(out, 'utf8');
  if (!text) throw new Error(`k6 exited ${code} with no result:\n${errors.slice(-1500)}`);
  return JSON.parse(text);
}
