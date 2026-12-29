#!/usr/bin/env node
// A stand-in for the dev server that answers every call the load test makes, so its scripts can be
// checked with the VM off. It proves the scripts and measures the load machine, never MomentLens.
//
// Usage: node loadtest/mock-server.mjs [--port 8787] [--max-sockets 200] [--slow-above 500]
//   --max-sockets   refuse live connections above this many, as Realtime does
//   --slow-above    answer in 700 ms while more than this many requests arrive a second

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { parseArgs } from 'node:util';

const { values: args } = parseArgs({
  options: {
    port: { type: 'string', default: '8787' },
    'max-sockets': { type: 'string', default: '1000000' },
    'slow-above': { type: 'string', default: '1000000' },
  },
});
const maxSockets = Number(args['max-sockets']);
const slowAbove = Number(args['slow-above']);
const base = `http://127.0.0.1:${args.port}`;

const topics = new Map(); // event id -> Set of sockets that joined it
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

// The WebSocket protocol, as far as the test needs it: text frames under 64 KB, close and nothing else.
function frame(text) {
  const body = Buffer.from(text);
  const head =
    body.length < 126
      ? Buffer.from([0x81, body.length])
      : Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([head, body]);
}

server.on('upgrade', (req, socket) => {
  if (sockets >= maxSockets) {
    socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    return;
  }
  sockets += 1;
  const accept = createHash('sha1')
    .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest('base64');
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  let pending = Buffer.alloc(0);
  let joined = null;
  socket.on('data', (data) => {
    pending = Buffer.concat([pending, data]);
    while (pending.length >= 6) {
      const long = (pending[1] & 0x7f) === 126;
      const length = long ? pending.readUInt16BE(2) : pending[1] & 0x7f;
      const start = (long ? 4 : 2) + 4;
      if (pending.length < start + length) return;
      const mask = pending.subarray(start - 4, start);
      const body = Buffer.from(pending.subarray(start, start + length));
      for (let i = 0; i < length; i += 1) body[i] ^= mask[i % 4];
      const opcode = pending[0] & 0x0f;
      pending = pending.subarray(start + length);
      if (opcode === 8) {
        socket.end(Buffer.from([0x88, 0]));
        return;
      }
      if (opcode !== 1) continue;
      const [joinRef, ref, topic, event] = JSON.parse(body.toString());
      if (event === 'phx_join') {
        joined = topic.split(':')[3];
        if (!topics.has(joined)) topics.set(joined, new Set());
        topics.get(joined).add(socket);
      }
      socket.write(
        frame(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: {} }])),
      );
    }
  });
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    sockets -= 1;
    topics.get(joined)?.delete(socket);
  });
});

// The worker's part: the photo joins the album, takes the event's next number, and Realtime sends
// its row to every phone that joined.
function publish(eventId, mediaId) {
  const now = new Date().toISOString();
  if (!published.has(eventId)) published.set(eventId, []);
  const number = published.get(eventId).push(photo(mediaId, now));
  const data = {
    table: 'media',
    type: 'UPDATE',
    commit_timestamp: now,
    record: {
      id: mediaId,
      processed_at: now,
      deleted_at: null,
      variant_version: 1,
      change_number: number,
    },
  };
  const topic = `realtime:media:event:${eventId}:1`;
  const text = frame(JSON.stringify([null, null, topic, 'postgres_changes', { data }]));
  for (const socket of topics.get(eventId) ?? []) socket.write(text);
}

server.listen(Number(args.port), '127.0.0.1', 4096, () => console.log(`Mock server on ${base}`));
