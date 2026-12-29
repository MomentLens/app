// API microbenchmarks for CI (D-188, D-196): the real Express app, routes, auth middleware, zod
// parsing and R2 presigning, with the database and Supabase Auth replaced by the fakes the API's
// own tests use (apps/api/tests/support/app.ts). It measures the API's own code per request, so a
// slowdown in a handler shows up here before it reaches the dev server. GitHub's runners vary too
// much to gate on time, so ci.mjs reports these numbers and never fails on them.
//
// Run through ci.mjs, which starts it with the API's tsx:
//   pnpm --filter api exec tsx ../../bench/api-micro.mts
// It prints one JSON line: { endpoint: { p50_ms, p95_ms, requests_per_s, requests } }.
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import type { AlbumMediaRow, AlbumStore } from '../apps/api/src/services/album';
import type { EventStore } from '../apps/api/src/services/events';
import type { MediaImagesRecord } from '../apps/api/src/services/media-images';
import { startApp, testDeps } from '../apps/api/tests/support/app';

const USER = randomUUID();
const EVENT = randomUUID();
const SUB_EVENT = randomUUID();
const TOKEN = 'bench-token';
const PAGE = 50;
const WARMUP = 200;
const REQUESTS = 2000;
// Presigning 50 URLs is pure CPU in the API process, about 100 ms a request, so fewer requests
// keep the CI job short with the same number of samples per percentile that matters.
const IMAGE_REQUESTS = 500;
const CONCURRENCY = 16;

// One album page of 50 published photos, as list_album returns it.
const rows: AlbumMediaRow[] = Array.from({ length: PAGE }, (_, i) => ({
  id: randomUUID(),
  subEventId: SUB_EVENT,
  capturedAt: new Date(Date.UTC(2026, 11, 6, 12, 0, PAGE - i)).toISOString(),
  uploaderUserId: USER,
  uploaderName: 'Bench Guest',
  uploaderRole: 'guest',
  width: 4000,
  height: 3000,
  variantVersion: 1,
  startsAt: '2026-12-06T11:00:00.000Z',
}));

const images: MediaImagesRecord[] = rows.map((row) => ({
  id: row.id,
  eventId: EVENT,
  uploaderUserId: USER,
  uploadKey: `events/${EVENT}/uploads/${row.id}/photo.jpg`,
  uploadThumbKey: `events/${EVENT}/uploads/${row.id}/thumb.webp`,
  publicKey: `events/${EVENT}/public/${row.id}/v1.jpg`,
  publicThumbKey: `events/${EVENT}/public/${row.id}/v1-thumb.webp`,
  variantVersion: 1,
  processedAt: '2026-12-06T12:01:00.000Z',
  deletedAt: null,
  variantKey: null,
  variantThumbKey: null,
}));

const base = testDeps();
const events: EventStore = {
  ...base.events,
  findAccess: () =>
    Promise.resolve({
      deleted: false,
      readable: true,
      albumOpen: true,
      membership: { role: 'guest', status: 'active' },
    }),
};
const album: AlbumStore = {
  query: () =>
    Promise.resolve({
      media: rows,
      sectionCounts: [{ subEventId: SUB_EVENT, count: PAGE }],
      changeNumber: 1,
    }),
  uploaders: () => Promise.resolve([]),
};

const app = await startApp(
  testDeps({
    verifyToken: (token) => Promise.resolve(token === TOKEN ? { id: USER } : null),
    events,
    album,
    mediaImages: { findForServing: () => Promise.resolve(images) },
  }),
);

interface Case {
  name: string;
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  requests?: number;
}

const cases: Case[] = [
  { name: 'health', method: 'GET', path: '/health' },
  { name: 'album_page', method: 'GET', path: `/events/${EVENT}/media` },
  {
    name: 'images',
    method: 'POST',
    path: `/events/${EVENT}/media/images`,
    body: { mediaIds: rows.map((r) => r.id), size: 'thumbnail' },
    requests: IMAGE_REQUESTS,
  },
];

async function once(c: Case): Promise<number> {
  const start = performance.now();
  const res = await fetch(`${app.baseUrl}${c.path}`, {
    method: c.method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      ...(c.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: c.body === undefined ? undefined : JSON.stringify(c.body),
  });
  await res.arrayBuffer();
  if (res.status !== 200) throw new Error(`${c.name} answered ${res.status}`);
  return performance.now() - start;
}

async function run(c: Case, count: number): Promise<number[]> {
  const times: number[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < count) {
        next += 1;
        times.push(await once(c));
      }
    }),
  );
  return times;
}

const rank = (sorted: number[], p: number) =>
  sorted[Math.max(1, Math.ceil((p / 100) * sorted.length)) - 1];

const out: Record<
  string,
  { p50_ms: number; p95_ms: number; requests_per_s: number; requests: number }
> = {};
try {
  for (const c of cases) {
    await run(c, WARMUP);
    const started = performance.now();
    const times = await run(c, c.requests ?? REQUESTS);
    const seconds = (performance.now() - started) / 1000;
    const sorted = [...times].sort((a, b) => a - b);
    out[c.name] = {
      p50_ms: Number(rank(sorted, 50).toFixed(3)),
      p95_ms: Number(rank(sorted, 95).toFixed(3)),
      requests_per_s: Math.round(times.length / seconds),
      requests: times.length,
    };
  }
} finally {
  await app.close();
}
console.log(JSON.stringify(out));
