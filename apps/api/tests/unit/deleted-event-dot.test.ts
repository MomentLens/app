import { expect, it } from '@jest/globals';

import { createEventStore } from '../../src/services/events';
import { fakeSql } from '../support/fake-sql';

const row = {
  id: '2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11',
  name: 'Mehndi Night',
  type: 'wedding',
  role: 'guest',
  cover_key: null,
  starts_at: '2026-12-10T14:00:00+00:00',
  ends_at: '2026-12-10T18:00:00+00:00',
  archived_at: null,
  album_open: true,
  deleted_at: null,
  last_viewed_at: null,
  latest_activity_at: '2026-12-10T15:00:00.123456+00:00',
};

// POST /events/{eventId}/viewed refuses a deleted event, so its dot could never be cleared in the 14
// days Events still lists it (p6-lifecycle-02).
it('gives a deleted event no new activity, and leaves a live one its own', async () => {
  const data = [row, { ...row, deleted_at: '2026-12-11T09:00:00+00:00' }];
  const store = createEventStore(fakeSql(() => Promise.resolve({ data, error: null })));
  const [live, deleted] = await store.listForMember('a');
  expect(live?.latestActivityAt).toBe('2026-12-10T15:00:00.123Z');
  expect(deleted?.latestActivityAt).toBeNull();
});
