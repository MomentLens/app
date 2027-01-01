import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type { Person, Uploader } from '@momentlens/shared-types';
import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';

import {
  peopleQueryKey,
  uploadersQueryKey,
  usePeople,
  useUploaders,
} from '@/features/album/use-album';
import { openChangeFeed, wake } from '@/features/event-shell/change-feed';
import { listPeople, listUploaders } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';
import { renderer, type TestTree } from '../../../test-support/renderer';

jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({ getString: () => undefined, set: () => undefined, remove: () => true }),
}));
jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));
jest.mock('expo-network', () => ({
  addNetworkStateListener: () => ({ remove: () => undefined }),
  getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true }),
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => 'uuid' }));
jest.mock('@/lib/api', () => ({
  ...jest.requireActual<object>('@/lib/api'),
  listPeople: jest.fn(),
  listUploaders: jest.fn(),
}));

const uploaders = jest.mocked(listUploaders);
const people = jest.mocked(listPeople);

const PAGE = 50;
// Page `n` of `total` rows. The cursor is the next page's number.
function page(total: number, cursor: string | undefined) {
  const first = Number(cursor ?? 0) * PAGE;
  const count = Math.min(PAGE, total - first);
  return {
    rows: Array.from({ length: count }, (_, i) => ({ userId: `user-${first + i}` })),
    nextCursor: first + count < total ? String(Number(cursor ?? 0) + 1) : null,
  };
}

let tree: TestTree;
async function show(useList: (eventId: string) => unknown) {
  function Probe() {
    useList('event');
    return null;
  }
  await renderer.act(async () => {
    tree = renderer.create(
      createElement(QueryClientProvider, { client: queryClient }, createElement(Probe)),
    );
  });
  await renderer.act(async () => {
    await jest.advanceTimersByTimeAsync(100);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
});
afterEach(async () => {
  await renderer.act(async () => tree.unmount());
  queryClient.clear();
  jest.useRealTimers();
});

// An event holds 2,000 photos, so it can have 2,000 uploaders (spec §4.17).
it('lists every uploader of a full event (D-226)', async () => {
  uploaders.mockImplementation(async (_event, _signal, cursor) => {
    const { rows, nextCursor } = page(2_000, cursor);
    return { uploaders: rows as Uploader[], nextCursor };
  });
  await show(useUploaders);
  expect(queryClient.getQueryData(uploadersQueryKey('event'))).toMatchObject({
    uploaders: { length: 2_000 },
    nextCursor: null,
  });
});

it('lists everyone a full event’s photos can match (D-226)', async () => {
  people.mockImplementation(async (_event, _signal, cursor) => {
    const { rows, nextCursor } = page(1_501, cursor);
    return { people: rows as Person[], nextCursor };
  });
  await show(usePeople);
  expect(queryClient.getQueryData(peopleQueryKey('event'))).toMatchObject({
    people: { length: 1_501 },
    nextCursor: null,
  });
});

// Home holds the list for one avatar while an uploader filter is on, so new photos never load it.
it('marks the uploaders when a photo arrives, and loads them when the list opens again', async () => {
  uploaders.mockReset();
  uploaders.mockResolvedValue({ uploaders: [], nextCursor: null });
  useAuthStore.setState({ userId: 'me' });
  const close = openChangeFeed('event');
  await show(useUploaders);
  expect(uploaders).toHaveBeenCalledTimes(1);

  await renderer.act(async () => {
    wake('event', 1);
    await jest.advanceTimersByTimeAsync(5_000);
  });
  expect(queryClient.getQueryState(uploadersQueryKey('event'))?.isInvalidated).toBe(true);
  expect(uploaders).toHaveBeenCalledTimes(1);

  const home = tree;
  await show(useUploaders);
  expect(uploaders).toHaveBeenCalledTimes(2);
  await renderer.act(async () => home.unmount());
  close();
});
