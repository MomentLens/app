// The CI bundle gate (D-196). Run with `node --test`.
import assert from 'node:assert/strict';
import { it } from 'node:test';

import { bundleVerdict } from './ci.mjs';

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
