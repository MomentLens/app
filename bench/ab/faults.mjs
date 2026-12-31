// S-62's second gate: what each version does when a client is slow or hostile, when Postgres stops
// answering, and when it is told to stop (D-219, D-220). All versions run at once, so each freeze of
// the database hits them together.
import { createServer } from 'node:http';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

import { ask } from './parity.mjs';
import { cutConnections, freezeDatabase, holdPhotos, startVersion, thawDatabase } from './rig.mjs';

// server.ts allows 15 s for a request and looks every 5 s.
const SLOW_LIMIT_MS = 21_000;
const RECOVER_LIMIT_MS = 5000;

// Sends bytes on a bare connection and says what came back and when it closed.
function raw(port, bytes, { drip = null, waitMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let answer = '';
    const socket = net.connect(port, '127.0.0.1', () => socket.write(bytes));
    const dripping = drip && setInterval(() => socket.writable && socket.write(drip), 1000);
    const done = (closed) => {
      clearInterval(dripping);
      clearTimeout(timer);
      socket.destroy();
      resolve({ closed, ms: Date.now() - started, answer });
    };
    const timer = setTimeout(() => done(false), waitMs);
    socket.on('data', (d) => (answer += d));
    socket.on('error', () => undefined);
    socket.on('close', () => done(true));
  });
}

const good = (answer) => /^HTTP\/1\.1 2/m.test(answer);

async function slowClients(version, seed, auth) {
  const { port } = version;
  const head = 'GET /health HTTP/1.1\r\nHost: a\r\nX-Slow: ';
  const body = `POST /events/${seed.event}/media/images HTTP/1.1\r\nHost: a\r\nAuthorization: Bearer ${auth.users[10]}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"a"`;
  const waitMs = SLOW_LIMIT_MS;
  const [silentHead, silentBody, dripHead, dripBody] = await Promise.all([
    raw(port, head, { waitMs }),
    raw(port, body, { waitMs }),
    raw(port, head, { waitMs, drip: 'a' }),
    raw(port, body, { waitMs, drip: ' ' }),
  ]);
  const cut = (r) => r.closed || r.answer !== '';
  return {
    'silent in the headers': cut(silentHead),
    'silent in the body': cut(silentBody),
    'one byte a second, headers': cut(dripHead),
    'one byte a second, body': cut(dripBody),
  };
}

async function badRequests({ port }) {
  const send = (bytes) => raw(port, bytes, { waitMs: 1500 });
  const post = 'POST /health HTTP/1.1\r\nHost: a\r\n';
  const tests = {
    'length and chunked together': `${post}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`,
    'two lengths': `${post}Content-Length: 4\r\nContent-Length: 9\r\n\r\nabcd`,
    '40 kB header': `GET /health HTTP/1.1\r\nHost: a\r\nX-Big: ${'a'.repeat(40_000)}\r\n\r\n`,
    'not HTTP': '\x16\x03\x01 nonsense\r\n\r\n',
  };
  const out = {};
  for (const [name, bytes] of Object.entries(tests)) {
    const { answer, closed } = await send(bytes);
    out[name] = !good(answer) && (closed || answer !== '') && (await health(port));
  }
  return out;
}

const health = async (port) =>
  (await ask(`http://127.0.0.1:${port}`, { path: '/health' })).status === 200;

// Stands in for Sentry and keeps the error reports it is sent.
export async function startSink(port) {
  const events = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let bytes = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') bytes = gunzipSync(bytes);
      for (const line of bytes.toString().split('\n')) {
        try {
          const event = JSON.parse(line);
          if (event.exception) events.push({ event, text: line });
        } catch {
          // An envelope's other lines are not events.
        }
      }
      res.end('{}');
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return { events, close: () => server.close() };
}

// Freezes Postgres for 5 s with requests waiting, lets it go and cuts every connection the API
// held. Resolves to how long each version took to answer five requests in a row, or null.
async function freezeAndCut(versions, seed, auth) {
  const path = `/events/${seed.event}/media`;
  const get = async (v) =>
    (await ask(v.url, { path, token: auth.users[10] }).catch(() => ({ status: 0 }))).status;
  await Promise.all(versions.map(get));
  freezeDatabase();
  let waiting;
  try {
    waiting = versions.map((v) => Promise.all(Array.from({ length: 20 }, () => get(v))));
    await sleep(5000);
  } finally {
    thawDatabase();
  }
  const thawed = Date.now();
  await Promise.all(waiting);
  cutConnections();
  return Promise.all(
    versions.map(async (v) => {
      while (Date.now() - thawed < 20_000) {
        const at = Date.now() - thawed;
        const answers = await Promise.all(Array.from({ length: 5 }, () => get(v)));
        if (answers.every((s) => s === 200)) return at;
        await sleep(100);
      }
      return null;
    }),
  );
}

// Fails three different calls at once by locking the photo table past the API's 3 s deadline. Every
// report has to name its own request, and none may hold a body or a token. Three different ones,
// because Sentry drops an error that repeats the one before it.
async function errorReports(versions, seed, auth) {
  const token = auth.users[10];
  const [a, b, c] = seed.others.map((o) => `/events/${o.event}`);
  const requests = [
    {
      method: 'POST',
      path: `${a}/media/images`,
      token,
      body: JSON.stringify({ mediaIds: seed.firstPage, size: 'full' }),
    },
    { path: `${b}/media`, token },
    { path: `${c}/changes?since=1`, token },
  ];
  for (const v of versions) await health(v.port);
  for (const v of versions) v.sink.events.length = 0;
  const lock = await holdPhotos(4);
  const answers = await Promise.all(
    versions.map((v) => Promise.all(requests.map((r) => ask(v.url, r)))),
  );
  await lock.ended;
  await sleep(1500);
  return versions.map((v, i) => {
    const reports = v.sink.events;
    const named = reports.map(({ event }) => new URL(event.request?.url ?? 'none:').pathname);
    const wanted = requests.map((r) => r.path.split('?')[0]);
    return {
      'a query past its deadline answers 500': answers[i].every((r) => r.status === 500),
      'each error report names its own request':
        named.length === wanted.length && wanted.every((path) => named.includes(path)),
      'no body and no token in a report': reports.every(
        // The first photo's id is in the body and nowhere else.
        ({ text }) => !text.includes(seed.firstPage[0]) && !text.includes(token),
      ),
    };
  });
}

// Tells every version to stop with 40 requests running, held there by a lock on the photo table.
async function cleanStop(versions, seed, auth) {
  const path = `/events/${seed.event}/media`;
  for (const v of versions) await health(v.port);
  const lock = await holdPhotos(2);
  const waiting = versions.map((v) =>
    Promise.all(Array.from({ length: 40 }, () => ask(v.url, { path, token: auth.users[10] }))),
  );
  await sleep(500);
  const exits = versions.map((v) => new Promise((resolve) => v.child.once('exit', resolve)));
  for (const v of versions) v.child.kill('SIGTERM');
  await lock.ended;
  return Promise.all(
    versions.map(async (v, i) => {
      const answers = await waiting[i];
      const code = await Promise.race([exits[i], sleep(16_000).then(() => 'still running')]);
      return {
        'running requests finish when stopped': answers.every((a) => a.status === 200),
        'stops by itself': code === 0,
      };
    }),
  );
}

// Runs every check on every version. `rounds` freezes, 10 by default.
export async function runFaults(ids, { seed, auth, rounds = 10, log = () => undefined }) {
  const versions = [];
  for (const [i, id] of ids.entries()) {
    const sink = await startSink(4600 + i);
    const env = { SENTRY_DSN: `http://bench@127.0.0.1:${4600 + i}/1` };
    versions.push({ ...(await startVersion(id, { auth, env, name: `${id}-faults` })), sink });
  }
  const results = Object.fromEntries(ids.map((id) => [id, {}]));
  const add = (i, checks) => Object.assign(results[ids[i]], checks);

  log('slow clients and bad requests');
  const [slow, bad] = await Promise.all([
    Promise.all(versions.map((v) => slowClients(v, seed, auth))),
    Promise.all(versions.map((v) => badRequests(v))),
  ]);
  slow.forEach((checks, i) => add(i, checks));
  bad.forEach((checks, i) => add(i, checks));

  log('error reports');
  (await errorReports(versions, seed, auth)).forEach((checks, i) => add(i, checks));

  const times = ids.map(() => []);
  for (let round = 1; round <= rounds; round += 1) {
    const took = await freezeAndCut(versions, seed, auth);
    took.forEach((ms, i) => times[i].push(ms));
    log(`freeze ${round} of ${rounds}: ${took.map((ms) => ms ?? 'never').join(', ')} ms`);
  }
  times.forEach((list, i) => {
    add(i, {
      'answers within 5 s of a freeze': list.every((ms) => ms !== null && ms <= RECOVER_LIMIT_MS),
    });
    results[ids[i]].recoverMs = list;
  });

  log('stopping');
  (await cleanStop(versions, seed, auth)).forEach((checks, i) => add(i, checks));
  for (const v of versions) {
    v.child.kill('SIGKILL');
    v.sink.close();
  }
  return results;
}

export const failedChecks = (checks) =>
  Object.entries(checks)
    .filter(([, value]) => value === false)
    .map(([name]) => name);
