#!/usr/bin/env node
// Photos a second the worker publishes, and how long each photo waits after its upload completes
// (D-188). A burst of photos goes up through the real path, as the bench Admin, into the "Bench
// worker" event, and the script reads each row's created_at (pre-flight), uploaded_at (completion)
// and processed_at (published, written last, invariant 1) from Postgres.
//
//   AZURE_VM_ID=... SUPABASE_PUBLISHABLE_KEY=... node bench/worker.mjs [--burst 50] [--photos <dir>]
//
// Postgres listens on the server's loopback only, so open the SSH tunnel first (hb §13.4) and keep
// DATABASE_URL in the root .env pointed at it. The run spends the VM's CPU, so ask Ukasha first,
// every time; the script asks nothing. With --during-server-run, start it during server.mjs's hold
// to measure the worker under load, and the result says so.
//
// Shutter to album, for one photo and for a burst of 5, is measured on the phone by app-android.mjs,
// from the app's own marks.
//
// The default photo is loadtest/fixtures/photo.jpg, which has no faces, so the worker does less
// than it would for a wedding photo. --photos takes a folder of the worker's benchmark JPEGs, each
// checked against worker/bench/photos.sha256, so every run with it uploads the same pictures.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { cpuCredits, vmId } from './lib/azure.mjs';
import { createApi, jpegSize, pool, uniqueJpeg } from './lib/api.mjs';
import { recordRun, ROOT } from './lib/result.mjs';
import { assertLive, readState } from './lib/state.mjs';
import { metric } from './lib/stats.mjs';

const UPLOADS_PER_EVENT = 2000;
// Root invariant 9: the app sends nothing over 4096 px on its long edge. This script cannot resize,
// so it refuses such a photo instead of uploading one the app never would.
const MAX_EDGE = 4096;

const { values: args } = parseArgs({
  options: {
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    burst: { type: 'string', default: '50' },
    concurrency: { type: 'string', default: '8' },
    photos: { type: 'string' },
    'during-server-run': { type: 'boolean', default: false },
    'timeout-min': { type: 'string', default: '20' },
  },
});

// The photos to upload, in the same order every run: the fixture, or every manifest-listed JPEG.
export function photoSet(dir) {
  if (!dir) {
    const file = join(ROOT, 'loadtest', 'fixtures', 'photo.jpg');
    return { name: 'loadtest fixture (no faces)', photos: [readFileSync(file)] };
  }
  const manifest = new Map(
    readFileSync(join(ROOT, 'worker', 'bench', 'photos.sha256'), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('#'))
      .map((l) => {
        const [digest, name] = l.split(/\s+/, 2);
        return [name.replace(/^\*/, ''), digest.toLowerCase()];
      }),
  );
  const photos = [];
  for (const [name, digest] of [...manifest].sort(([a], [b]) => a.localeCompare(b))) {
    const path = join(dir, name);
    if (!existsSync(path)) throw new Error(`${name} from photos.sha256 is not in ${dir}`);
    const bytes = readFileSync(path);
    if (createHash('sha256').update(bytes).digest('hex') !== digest)
      throw new Error(`${name} does not match photos.sha256`);
    const size = jpegSize(bytes);
    if (!size) throw new Error(`${name} has no JPEG frame header`);
    if (Math.max(size.width, size.height) > MAX_EDGE)
      throw new Error(
        `${name} is ${size.width}x${size.height}, over the ${MAX_EDGE}px the app ever uploads`,
      );
    photos.push(bytes);
  }
  return { name: `worker/bench set (${photos.length} photos)`, photos };
}

export function workerMetrics(rows) {
  const ms = (a, b) => new Date(b).getTime() - new Date(a).getTime();
  const firstUploaded = Math.min(...rows.map((r) => new Date(r.uploaded_at).getTime()));
  const lastProcessed = Math.max(...rows.map((r) => new Date(r.processed_at).getTime()));
  const waits = rows.map((r) => ms(r.uploaded_at, r.processed_at));
  const transfers = rows.map((r) => ms(r.created_at, r.uploaded_at));
  return {
    worker_photos_per_s: {
      value: rows.length / ((lastProcessed - firstUploaded) / 1000),
      stat: 'single',
      unit: 'photos/s',
      better: 'higher',
      samples: rows.length,
    },
    worker_uploaded_to_published_p50_ms: metric(waits, { unit: 'ms', stat: 'p50' }),
    worker_uploaded_to_published_p95_ms: metric(waits, { unit: 'ms', stat: 'p95' }),
    upload_preflight_to_completed_p50_ms: metric(transfers, { unit: 'ms', stat: 'p50' }),
  };
}

function database() {
  if (!process.env.DATABASE_URL && existsSync(join(ROOT, '.env')))
    process.loadEnvFile(join(ROOT, '.env'));
  if (!process.env.DATABASE_URL) throw new Error('Set DATABASE_URL to the tunnel (hb §13.4).');
  // The API's own pinned postgres.js, so the bench adds no dependency.
  const postgres = createRequire(join(ROOT, 'apps', 'api', 'package.json'))('postgres');
  return postgres(process.env.DATABASE_URL, { max: 1, idle_timeout: 5 });
}

async function main() {
  const burst = Number(args.burst);
  const concurrency = Number(args.concurrency);
  if (!Number.isInteger(burst) || burst < 2)
    throw new Error('--burst must be a whole number of 2 or more');
  if (!Number.isInteger(concurrency) || concurrency < 1)
    throw new Error('--concurrency must be a whole number above 0');
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) throw new Error('Set SUPABASE_PUBLISHABLE_KEY, from apps/mobile/.env.');
  const id = vmId();
  const set = photoSet(args.photos && resolve(args.photos));
  const state = readState(args['base-url']);
  assertLive(state.worker);
  const api = createApi({ baseUrl: args['base-url'], publishableKey });
  const admin = await api.signIn(state.admin.email, state.password);
  const used = api.expect(
    await api.call('GET', `/events/${state.worker.id}/album`, { token: admin.token }),
    [200],
    'GET album',
  ).uploadCount;
  if (used + burst > UPLOADS_PER_EVENT)
    throw new Error(
      `${state.worker.name} has room for ${UPLOADS_PER_EVENT - used} uploads. Run node bench/setup.mjs for a new one.`,
    );
  const sql = database();
  const before = cpuCredits(id);
  const thumbnail = readFileSync(join(ROOT, 'loadtest', 'fixtures', 'thumb.webp'));
  try {
    const { path } = await recordRun({
      kind: 'worker',
      device: { name: 'dev server worker' },
      conditions: {
        burst,
        concurrency,
        photo_set: set.name,
        during_server_run: args['during-server-run'],
        cpu_credits_before: before.credits,
        cpu_credits_before_at: before.at,
      },
      measure: async () => {
        const ids = [];
        await pool(
          Array.from({ length: burst }, (_, i) => i),
          concurrency,
          async (i) => {
            const bytes = uniqueJpeg(set.photos[i % set.photos.length]);
            ids.push(
              await api.upload(
                admin.token,
                state.worker.id,
                state.worker.subEventId,
                bytes,
                thumbnail,
              ),
            );
          },
        );
        const deadline = Date.now() + Number(args['timeout-min']) * 60 * 1000;
        let rows;
        for (;;) {
          rows = await sql`
            select id, created_at, uploaded_at, processed_at
            from public.media where id = any(${ids}::uuid[])`;
          const done = rows.filter((r) => r.processed_at).length;
          if (done === burst) break;
          if (Date.now() > deadline)
            throw new Error(
              `${done} of ${burst} photos published before the timeout. Is the worker running?`,
            );
          console.error(`  ${done} of ${burst} published`);
          await new Promise((r) => setTimeout(r, 2000));
        }
        const after = cpuCredits(id);
        return {
          metrics: workerMetrics(rows),
          conditions: { cpu_credits_after: after.credits, cpu_credits_after_at: after.at },
        };
      },
    });
    console.log(`Recorded ${path}`);
  } finally {
    await sql.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
