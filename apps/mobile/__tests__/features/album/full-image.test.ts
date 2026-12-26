import { describe, expect, it, jest } from '@jest/globals';
import { QueryClient } from '@tanstack/react-query';

import { fullImageQuery, fullImageQueryKey } from '@/features/album/full-image';

jest.mock('@/lib/api', () => ({ ApiError: class extends Error {}, getMediaImages: jest.fn() }));
jest.mock('@/features/event-shell/use-event', () => ({
  recheckEvent: jest.fn(),
  retryUnlessRefused: false,
}));

describe('the full image query', () => {
  // Retry in both viewers invalidates this key. When it was written out by hand it kept an old name
  // after the query's own key changed, and Retry did nothing.
  it('is what a Retry invalidates, whichever version the photo is on', async () => {
    const client = new QueryClient();
    const shown = fullImageQuery('event', 'photo', 3).queryKey;
    const unversioned = fullImageQuery('event', 'photo', undefined).queryKey;
    const other = fullImageQuery('event', 'other', 3).queryKey;
    for (const key of [shown, unversioned, other]) client.setQueryData(key, null);

    await client.invalidateQueries({ queryKey: fullImageQueryKey('event', 'photo') });

    expect(client.getQueryState(shown)?.isInvalidated).toBe(true);
    expect(client.getQueryState(unversioned)?.isInvalidated).toBe(true);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
    client.clear();
  });
});
