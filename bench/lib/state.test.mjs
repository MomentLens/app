// When a bench event is replaced or refused (card revision 4, negative tests). Run with
// `node --test`.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { assertLive, EVENT_SPAN_MS, replaceReason } from './state.mjs';

const HOUR = 3600 * 1000;
const now = Date.parse('2026-12-06T12:00:00.000Z');
const event = (hoursLeft) => ({
  name: 'Bench album 1',
  endsAt: new Date(now + hoursLeft * HOUR).toISOString(),
});

it('spans exactly the 14 days spec §4.17 allows', () => {
  assert.equal(EVENT_SPAN_MS, 336 * HOUR);
});

describe('setup replaces a bench event', () => {
  it('when there is none', () => {
    assert.match(replaceReason(undefined, { now }), /none yet/);
  });

  it('when less than 2 days are left, and keeps it with more', () => {
    assert.match(replaceReason(event(47), { now }), /less than 2 days/);
    assert.equal(replaceReason(event(49), { now }), null);
  });

  it('when an older state file has no end time', () => {
    assert.match(replaceReason({ name: 'Bench album' }, { now }), /does not record/);
  });

  it('when the next uploads would pass the cap, or the count is unknown', () => {
    const opts = { now, budget: 200, cap: 2000 };
    assert.equal(replaceReason(event(100), { ...opts, used: 1800 }), null);
    assert.match(replaceReason(event(100), { ...opts, used: 1801 }), /cap of 2000/);
    assert.match(replaceReason(event(100), { ...opts, used: null }), /could not be read/);
  });

  it('never for uploads when it takes none (the album)', () => {
    assert.equal(replaceReason(event(100), { now, used: 5000 }), null);
  });
});

describe('a run refuses a bench event', () => {
  it('that ends within 3 hours', () => {
    assert.throws(() => assertLive(event(2.9), now), /less than 3 hours/);
    assert.doesNotThrow(() => assertLive(event(3), now));
  });

  it('that has already ended, or has no end time', () => {
    assert.throws(() => assertLive(event(-1), now), /setup\.mjs/);
    assert.throws(() => assertLive({ name: 'Bench capture' }, now), /unrecorded/);
  });
});
