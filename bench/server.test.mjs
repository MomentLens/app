// server.mjs reads k6's summary. Run with `node --test`.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { serverMetrics } from './server.mjs';

const trend = (med, p95, count) => ({ values: { med, 'p(95)': p95, count } });
const summary = (extra = {}) => ({
  metrics: {
    ...Object.fromEntries(
      ['event', 'sub_events', 'album_page', 'images', 'uploaders'].map((ep) => [
        `http_req_duration{ep:${ep},phase:hold}`,
        trend(40, 120, 1000),
      ]),
    ),
    'http_reqs{phase:hold}': { values: { count: 36000 } },
    'realtime_delivery_lag{phase:hold}': trend(300, 900, 7500),
    'realtime_media_messages{phase:hold}': { values: { count: 7500 } },
    ...extra,
  },
});

it('reads p50 and p95 per endpoint and requests a second per core', () => {
  const m = serverMetrics(summary(), { holdSeconds: 300, cores: 4 });
  assert.equal(m.api_album_page_p95_ms.value, 120);
  assert.equal(m.api_album_page_p50_ms.samples, 1000);
  assert.equal(m.api_requests_per_s_per_core.value, 30);
  assert.equal(m.realtime_delivery_p95_ms.value, 900);
  assert.equal(m.realtime_server_closes.value, 0);
  assert.equal(m.api_preflight_p50_ms, undefined);
});

it('stops when a hold endpoint is missing from the summary', () => {
  const data = summary();
  delete data.metrics['http_req_duration{ep:images,phase:hold}'];
  assert.throws(
    () => serverMetrics(data, { holdSeconds: 300, cores: 4 }),
    /no http_req_duration\{ep:images/,
  );
});
