// The report's 10% rule (S-32 card, negative test). Run with `node --test`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { baselineFor, change, chart, compare, markdown } from './report.mjs';

const result = (value, extra = {}) => ({
  kind: 'app-android',
  device: { name: 'Pixel 7 Pro' },
  commit: 'b'.repeat(40),
  dirty: false,
  finished_at: '2026-12-06T10:00:00.000Z',
  metrics: { cold_start_ms: { value, unit: 'ms', better: 'lower', samples: 10 } },
  ...extra,
});

describe('the report flags a regression over 10%', () => {
  it('flags 10.1% and not 9.9%', () => {
    assert.equal(change(1000, 1101, 'lower').flagged, true);
    assert.equal(change(1000, 1099, 'lower').flagged, false);
  });

  it('does not flag exactly 10%, floating point included', () => {
    assert.equal(change(1000, 1100, 'lower').flagged, false);
    assert.equal(change(0.3, 0.33, 'lower').flagged, false);
    assert.equal(change(812.4, 893.64, 'lower').flagged, false);
  });

  it('flags a drop of 10.1% when higher is better, and not a rise', () => {
    assert.equal(change(1000, 899, 'higher').flagged, true);
    assert.equal(change(1000, 901, 'higher').flagged, false);
    assert.equal(change(1000, 2000, 'higher').flagged, false);
  });

  it('does not flag an improvement', () => {
    assert.equal(change(1000, 500, 'lower').flagged, false);
  });

  it('marks the row in a comparison', () => {
    const rows = compare(result(1000), result(1101));
    assert.equal(rows[0].status, 'flagged');
    assert.equal(compare(result(1000), result(1099))[0].status, 'ok');
  });
});

describe('the report baseline', () => {
  const at = (t, extra) =>
    result(1, { finished_at: `2026-12-0${t}T10:00:00.000Z`, path: `r${t}`, ...extra });

  it('is the newest earlier clean result on the same device', () => {
    const results = [
      at(1),
      at(2),
      at(3, { dirty: true }),
      at(4, { device: { name: 'Redmi Note 10 Pro' } }),
      at(5),
    ];
    assert.equal(baselineFor(results[4], results).path, 'r2');
  });

  it('is none for the first result', () => {
    assert.equal(baselineFor(at(1), [at(1)]), null);
  });
});

it('draws a chart with one bar per run', () => {
  const svg = chart('cold_start_ms', 'ms', [result(800), result(900, { dirty: true })]);
  assert.equal(svg.match(/<rect x=/g).length, 2);
});

it('an ab result shows each version against the one it differs from', () => {
  const head = {
    kind: 'ab',
    commit: 'abc1234',
    device: { name: 'dev server' },
    metrics: {},
    conditions: {
      winner: null,
      why: 'the runs were short',
      compared: {
        'express-bun': {
          base: 'express-node',
          work: { mean: 0.14, low: 0.06, high: 0.21, verdict: 'same' },
          memory: { verdict: 'not measured' },
        },
      },
    },
  };
  const text = markdown(null, head, []);
  assert.match(
    text,
    /\| express-bun \| express-node \| work \| 14\.0% \| 6\.0 to 21\.0% \| same \|/,
  );
  assert.doesNotMatch(text, /memory/);
  assert.match(text, /Winner: none\. the runs were short\./);
});
