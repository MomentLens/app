#!/usr/bin/env node
// The API and live-update metrics at D-196's fixed load: one event of 150 Guests on
// loadtest/guests.js, a 5-minute hold, the CPU credits read before and after.
//
//   AZURE_VM_ID=... SUPABASE_PUBLISHABLE_KEY=... node bench/server.mjs
//
// This loads the shared dev server for about 7 minutes. Ask Ukasha before every run and tell B and
// C (hb §13.4, loadtest/README.md); an agent asks every time. The script asks nothing itself.
// Seed once first: node loadtest/seed.mjs --guests 150 --photos-per-event 200
//
// From k6's summary it records, for each endpoint in the hold, p50 and p95; requests a second per
// core over the hold; and Realtime's p95 delivery time, messages received, server closes and
// channel errors. Messages lost is not recorded: guests.js counts the messages a phone received,
// not the ones it should have, and a photo can change more than once after it is published.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { cpuCredits, vmId, vmSize } from './lib/azure.mjs';
import { recordRun, ROOT } from './lib/result.mjs';

const GUESTS = 150;
const HOLD_SECONDS = 300;
// The endpoints guests.js judges in the hold. Its own list, repeated so a renamed one fails here.
const ENDPOINTS = ['event', 'sub_events', 'album_page', 'images', 'changes'];
// Judged only when uploads are on, which they are at D-196's fixed load.
const UPLOAD_ENDPOINTS = ['preflight', 'complete'];

const { values: args } = parseArgs({
  options: {
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    // Standard_B4als_v2 has 4 vCPUs (D-165). The VM size from Azure goes into the result beside it.
    cores: { type: 'string', default: '4' },
  },
});
const cores = Number(args.cores);

function k6Version() {
  const r = spawnSync('k6', ['version'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('k6 is not installed (loadtest/README.md, "Setup").');
  return r.stdout.trim().split(' ')[1];
}

const values = (data, name) => {
  const m = data.metrics[name];
  if (!m) throw new Error(`k6's summary has no ${name}. Did guests.js change its thresholds?`);
  return m.values;
};

export function serverMetrics(data, { holdSeconds, cores: n }) {
  const metrics = {};
  for (const ep of [...ENDPOINTS, ...UPLOAD_ENDPOINTS]) {
    const name = `http_req_duration{ep:${ep},phase:hold}`;
    if (UPLOAD_ENDPOINTS.includes(ep) && !data.metrics[name]) continue;
    const v = values(data, name);
    if (!v.count) continue;
    metrics[`api_${ep}_p50_ms`] = {
      value: v.med,
      stat: 'p50',
      unit: 'ms',
      better: 'lower',
      samples: v.count,
    };
    metrics[`api_${ep}_p95_ms`] = {
      value: v['p(95)'],
      stat: 'p95',
      unit: 'ms',
      better: 'lower',
      samples: v.count,
    };
  }
  const requests = values(data, 'http_reqs{phase:hold}').count;
  metrics.api_requests_per_s_per_core = {
    value: requests / holdSeconds / n,
    stat: 'single',
    unit: 'requests/s/core',
    better: 'higher',
    samples: requests,
  };
  const lag = values(data, 'realtime_delivery_lag{phase:hold}');
  if (lag.count)
    metrics.realtime_delivery_p95_ms = {
      value: lag['p(95)'],
      stat: 'p95',
      unit: 'ms',
      better: 'lower',
      samples: lag.count,
    };
  const count = (name) => data.metrics[name]?.values.count ?? 0;
  const received = count('realtime_media_messages{phase:hold}');
  metrics.realtime_messages_received = {
    value: received,
    stat: 'single',
    unit: 'messages',
    better: 'higher',
    samples: 1,
  };
  metrics.realtime_server_closes = {
    value: count('realtime_server_closes'),
    stat: 'single',
    unit: 'closes',
    better: 'lower',
    samples: 1,
  };
  metrics.realtime_channel_errors = {
    value: count('realtime_channel_errors'),
    stat: 'single',
    unit: 'errors',
    better: 'lower',
    samples: 1,
  };
  return metrics;
}

async function main() {
  if (!process.env.SUPABASE_PUBLISHABLE_KEY)
    throw new Error('Set SUPABASE_PUBLISHABLE_KEY (loadtest/README.md, "Setup").');
  const id = vmId();
  const k6 = k6Version();
  const size = vmSize(id);
  const before = cpuCredits(id);
  console.error(`CPU credits before: ${before.credits} at ${before.at}`);
  const runId = `bench-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const loadtest = join(ROOT, 'loadtest');
  const { path } = await recordRun({
    kind: 'server',
    device: { name: 'dev server', vm_size: size, cores },
    tools: { k6 },
    conditions: {
      guests: GUESTS,
      hold_s: HOLD_SECONDS,
      host: new URL(args['base-url']).host,
      cpu_credits_before: before.credits,
      cpu_credits_before_at: before.at,
    },
    measure: async () => {
      const r = spawnSync(
        'k6',
        [
          'run',
          '-e',
          `GUESTS=${GUESTS}`,
          '-e',
          `HOLD=${HOLD_SECONDS}`,
          '-e',
          `RUN_ID=${runId}`,
          '-e',
          `BASE_URL=${args['base-url']}`,
          // Set here so a FEED=0 left in the shell cannot leave the feed out of the result.
          '-e',
          'FEED=1',
          'guests.js',
        ],
        { cwd: loadtest, stdio: 'inherit' },
      );
      // k6 exits non-zero when a threshold fails. That is a result worth keeping; a run that never
      // wrote its summary is not.
      let data;
      try {
        data = JSON.parse(readFileSync(join(loadtest, 'results', `${runId}-k6.json`), 'utf8'));
      } catch {
        throw new Error(`k6 exited ${r.status} and wrote no summary, so no result is recorded.`);
      }
      const after = cpuCredits(id);
      console.error(`CPU credits after: ${after.credits} at ${after.at}`);
      return {
        metrics: serverMetrics(data, { holdSeconds: HOLD_SECONDS, cores }),
        conditions: {
          cpu_credits_after: after.credits,
          cpu_credits_after_at: after.at,
          k6_thresholds_passed: r.status === 0,
          k6_summary: `loadtest/results/${runId}-k6.json`,
        },
      };
    },
  });
  console.log(`Recorded ${path}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
