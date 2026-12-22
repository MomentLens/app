// The CI bundle gate (D-196, D-198). Run with `node --test`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';

import { bundleVerdict, catalogIn } from './ci.mjs';
import { ROOT } from './lib/result.mjs';

const baseline = (bytes) => ({
  commit: 'c'.repeat(40),
  metrics: {
    js_bundle_android_bytes: { value: bytes, unit: 'bytes', better: 'lower', samples: 1 },
  },
});

it('fails a bundle 10.1% larger than the baseline, and passes one 9.9% larger', () => {
  assert.equal(bundleVerdict(baseline(1_000_000), 1_101_000).failed, true);
  assert.equal(bundleVerdict(baseline(1_000_000), 1_099_000).failed, false);
});

it('passes exactly 10%', () => {
  assert.equal(bundleVerdict(baseline(1_000_000), 1_100_000).failed, false);
});

it('passes and says so when nothing is committed yet', () => {
  const verdict = bundleVerdict(null, 9_537_759);
  assert.equal(verdict.failed, false);
  assert.match(verdict.line, /No committed `ci` result yet/);
});

it('names what an export holds of the screen catalog, code and pictures alike', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'bench-ci-test-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const js = join(out, 'index.hbc');
  writeFileSync(js, 'the app');
  assert.deepEqual(catalogIn([js], [join(out, '0'.repeat(32))]), []);

  writeFileSync(js, 'the app momentlens-screen-catalog-v1 and more');
  assert.deepEqual(catalogIn([js], []), ['momentlens-screen-catalog-v1']);

  writeFileSync(js, 'the app');
  const picture = join(ROOT, 'apps/mobile/assets/catalog/photo-1.jpg');
  const hash = createHash('md5').update(readFileSync(picture)).digest('hex');
  assert.deepEqual(catalogIn([js], [join(out, hash)]), ['photo-1.jpg']);
});
