// worker.mjs's arithmetic and the JPEG size guard. Run with `node --test`.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import { jpegSize, uniqueJpeg } from './lib/api.mjs';
import { workerMetrics } from './worker.mjs';

const at = (s) => new Date(Date.UTC(2026, 11, 6, 12, 0, s)).toISOString();

it('counts photos a second from the first completion to the last publish', () => {
  const rows = [
    { created_at: at(0), uploaded_at: at(2), processed_at: at(6) },
    { created_at: at(1), uploaded_at: at(4), processed_at: at(12) },
  ];
  const m = workerMetrics(rows);
  assert.equal(m.worker_photos_per_s.value, 0.2);
  assert.equal(m.worker_uploaded_to_published_p95_ms.value, 8000);
  assert.equal(m.upload_preflight_to_completed_p50_ms.value, 2000);
});

it('reads a JPEG size, and a unique copy keeps it', () => {
  const photo = readFileSync(new URL('../loadtest/fixtures/photo.jpg', import.meta.url));
  assert.deepEqual(jpegSize(photo), { width: 1600, height: 1200 });
  const copy = uniqueJpeg(photo, 'x');
  assert.notDeepEqual(copy, photo);
  assert.deepEqual(jpegSize(copy), { width: 1600, height: 1200 });
});
