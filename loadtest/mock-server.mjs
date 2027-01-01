#!/usr/bin/env node
// A stand-in for the dev server that answers every call the load test makes, so its scripts can be
// checked with the VM off. It proves the scripts and measures the load machine, never MomentLens.
//
// Usage: node loadtest/mock-server.mjs [--port 8787] [--max-sockets 200] [--slow-above 500]
//   --max-sockets   refuse live connections above this many
//   --lose          leave out every Nth live message, to see that the result counts it as lost
//   --restart-at    after this many seconds, close every live connection as a restarting API does
//   --slow-above    answer in 700 ms while more than this many requests arrive a second

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    'max-sockets': { type: 'string', default: '1000000' },
    'slow-above': { type: 'string', default: '1000000' },
    lose: { type: 'string', default: '0' },
    'restart-at': { type: 'string', default: '0' },
  },
});
const maxSockets = Number(args['max-sockets']);
const slowAbove = Number(args['slow-above']);
const lose = Number(args.lose);
const restartAt = Number(args['restart-at']);
const base = `http://127.0.0.1:${args.port}`;

const live = new Map(); // event id -> Set of its live connections
const mediaEvent = new Map(); // media id -> event id
const users = new Map(); // email -> user id
let sockets = 0;
let second = 0;
let inSecond = 0;

// Every event starts with the same 50 photos and gains the ones the run uploads.
const photo = (id, capturedAt) => ({
  id,
  variantVersion: 1,
  subEventId: null,
  capturedAt,
  width: 1024,
  height: 768,
});
const firstPhotos = Array.from({ length: 50 }, () =>
  photo(randomUUID(), new Date(Date.now() - 3_600_000).toISOString()),
);
// Event id -> the photos published in this run, oldest first. The nth one is change number n, as
// the server counts them (D-216).
const published = new Map();
const publishedAt = []; // what run-stress.mjs reads from the real server's database
let messages = 0;
const photosOf = (eventId) => published.get(eventId) ?? [];
const MAX_CHANGES = 200;

function albumPage(eventId) {
  const added = photosOf(eventId);
  const media = [...added.toReversed(), ...firstPhotos].slice(0, 50);
  return { media, sectionCounts: [], nextCursor: null, changeNumber: added.length };
}

function changes(eventId, since) {
  const added = photosOf(eventId);
  const reset = since > added.length || added.length - since > MAX_CHANGES;
  return {
    changeNumber: added.length,
    reset,
    changed: reset ? [] : added.slice(since),
    removed: [],
    sectionCounts: reset || since === added.length ? null : [],
  };
}

const session = (email) => {
  if (!users.has(email)) users.set(email, randomUUID());
  return { access_token: `mock-${email}`, refresh_token: 'mock', user: { id: users.get(email) } };
};
const newEvent = () => ({ event: { id: randomUUID() } });

const routes = [
  ['POST', /^\/auth\/v1\/(signup|token)/, (_, body) => session(JSON.parse(body).email)],
  ['GET', /^\/health$/, () => ({ ok: true })],
  ['GET', /^\/mock\/published$/, () => publishedAt],
  ['POST', /^\/events$/, newEvent],
  ['GET', /^\/events\/[^/]+$/, () => ({ event: {} })],
  ['GET', /\/sub-events$/, () => ({ subEvents: [1, 2, 3].map(() => ({ id: randomUUID() })) })],
  ['GET', /\/invites$/, () => ({ invites: [{ role: 'guest', token: 'mock' }] })],
  ['POST', /^\/profiles\/me\/consent$/, () => ({})],
  ['POST', /^\/invites\/join$/, () => ({ membership: { status: 'active' } })],
  ['GET', /\/album$/, () => ({ uploadCount: 0 })],
  ['PUT', /\/album$/, () => ({})],
  [
    'GET',
    /\/attendees/,
    () => ({
      attendees: [...users.values()].map((userId) => ({ userId, accessVersion: 1 })),
      nextCursor: null,
    }),
  ],
  ['POST', /\/force-verify$/, () => ({})],
  [
    'GET',
    /^\/events\/([^/]+)\/changes\?since=(\d+)$/,
    ([, eventId, since]) => changes(eventId, Number(since)),
  ],
  ['POST', /\/media\/images$/, () => ({ images: [] })],
  [
    'POST',
    /^\/events\/([^/]+)\/media\/preflight$/,
    ([, eventId]) => {
      const mediaId = randomUUID();
      mediaEvent.set(mediaId, eventId);
      return {
        mediaId,
        photoUploadUrl: `${base}/r2/photo`,
        thumbnailUploadUrl: `${base}/r2/thumb`,
      };
    },
  ],
  ['GET', /^\/events\/([^/]+)\/media(\?|$)/, ([, eventId]) => albumPage(eventId)],
  ['PUT', /^\/r2\//, () => ({})],
  [
    'POST',
    /^\/media\/([^/]+)\/complete$/,
    ([, mediaId]) => {
      publish(mediaEvent.get(mediaId), mediaId);
      return {};
    },
  ],
  ['DELETE', /^\/media\/([^/]+)$/, ([, id]) => (mediaEvent.delete(id) ? {} : null)],
  ['POST', /^\/events\/[^/]+\/delete$/, () => ({})],
];

const server = createServer((req, res) => {
  const now = Math.floor(Date.now() / 1000);
  if (now !== second) [second, inSecond] = [now, 0];
  inSecond += 1;
  const wait = inSecond > slowAbove ? 700 : 20;
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    setTimeout(() => {
      for (const [method, path, answer] of routes) {
        const match = method === req.method && path.exec(req.url);
        if (!match) continue;
        const body = answer(match, req.method === 'PUT' ? '' : Buffer.concat(chunks).toString());
        res.statusCode =
          body === null ? 404 : /preflight$/.test(req.url) || req.url === '/events' ? 201 : 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(body ?? {}));
        return;
      }
      res.statusCode = 501;
      res.end();
    }, wait);
  });
});

// The WebSocket protocol, as far as the test needs it: short text frames, pings and closes. The API's
// live connection sends nothing longer (LiveMessage in packages/shared-types).
const frame = (opcode, body) => Buffer.concat([Buffer.from([0x80 | opcode, body.length]), body]);
const PING_MS = 30_000;

function closeWith(socket, code) {
  const body = Buffer.alloc(2);
  body.writeUInt16BE(code);
  socket.end(frame(8, body));
}

server.on('upgrade', (req, socket) => {
  const eventId = /^\/events\/([^/]+)\/live$/.exec(req.url)?.[1];
  const status =
    eventId === undefined
      ? '404 Not Found'
      : !req.headers.authorization?.startsWith('Bearer ')
        ? '401 Unauthorized'
        : sockets >= maxSockets && '503 Service Unavailable';
  if (status) {
    socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
    return;
  }
  sockets += 1;
  const accept = createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  if (!live.has(eventId)) live.set(eventId, new Set());
  live.get(eventId).add(socket);
  let answered = true;
  const ping = setInterval(() => {
    if (!answered) return socket.destroy();
    answered = false;
    socket.write(frame(9, Buffer.alloc(0)));
  }, PING_MS);
  // A phone sends pongs and one close. Both fit in one frame of a few bytes.
  socket.on('data', (data) => {
    const opcode = data[0] & 0x0f;
    if (opcode === 10) answered = true;
    else if (opcode === 8) closeWith(socket, 1000);
    else socket.destroy();
  });
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    clearInterval(ping);
    sockets -= 1;
    live.get(eventId).delete(socket);
  });
});

// The worker's part and the API's: the photo joins the album and takes the event's next number, and
// every open phone of the event hears the number.
function publish(eventId, mediaId) {
  const now = new Date();
  if (!published.has(eventId)) published.set(eventId, []);
  const changeNumber = published.get(eventId).push(photo(mediaId, now.toISOString()));
  publishedAt.push({ eventId, number: changeNumber, at: now.getTime() });
  // apps/api/src/live/hub.ts: 2 ms for each phone open in the event, and 3,000 ms at most (D-227).
  const longestWaitMs = Math.min(3000, 2 * (live.get(eventId)?.size ?? 0));
  const message = { type: 'changes', changeNumber, longestWaitMs };
  const text = frame(1, Buffer.from(JSON.stringify(message)));
  for (const socket of live.get(eventId) ?? []) {
    messages += 1;
    if (!lose || messages % lose) socket.write(text);
  }
}

if (restartAt) {
  setTimeout(() => {
    for (const open of live.values()) for (const socket of open) closeWith(socket, 4503);
  }, restartAt * 1000);
}

server.listen(Number(args.port), '127.0.0.1', 4096, () => console.log(`Mock server on ${base}`));
