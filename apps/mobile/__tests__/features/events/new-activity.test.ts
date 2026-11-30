import { describe, expect, it } from '@jest/globals';

import { hasNewActivity, withViewedAt } from '@/features/events/new-activity';

const EARLY = '2026-11-30T10:00:00.000Z';
const LATE = '2026-11-30T11:00:00.000Z';

describe('hasNewActivity', () => {
  it('shows the dot for activity after the last visit', () => {
    expect(hasNewActivity({ lastViewedAt: EARLY, latestActivityAt: LATE })).toBe(true);
  });

  it('shows the dot for activity in an event never opened', () => {
    expect(hasNewActivity({ lastViewedAt: null, latestActivityAt: EARLY })).toBe(true);
  });

  it('shows no dot for activity at or before the last visit', () => {
    expect(hasNewActivity({ lastViewedAt: LATE, latestActivityAt: EARLY })).toBe(false);
    expect(hasNewActivity({ lastViewedAt: LATE, latestActivityAt: LATE })).toBe(false);
  });

  it('shows no dot without activity, opened or not', () => {
    expect(hasNewActivity({ lastViewedAt: null, latestActivityAt: null })).toBe(false);
    expect(hasNewActivity({ lastViewedAt: EARLY, latestActivityAt: null })).toBe(false);
  });

  // A timestamp with an offset is the same instant written another way. Comparing the strings
  // would call 12:00+01:00 later than 11:30Z.
  it('compares instants, not strings', () => {
    expect(
      hasNewActivity({
        lastViewedAt: '2026-11-30T12:00:00+01:00',
        latestActivityAt: '2026-11-30T11:30:00Z',
      }),
    ).toBe(true);
  });
});

describe('withViewedAt', () => {
  it('never moves a visit back', () => {
    expect(withViewedAt({ lastViewedAt: LATE }, EARLY)).toEqual({ lastViewedAt: LATE });
  });

  it('moves a visit forward, or sets the first one', () => {
    expect(withViewedAt({ lastViewedAt: EARLY }, LATE)).toEqual({ lastViewedAt: LATE });
    expect(withViewedAt({ lastViewedAt: null }, EARLY)).toEqual({ lastViewedAt: EARLY });
  });
});
