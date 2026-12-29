import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { createElement } from 'react';
import { useMediaRealtime } from '@/features/event-shell/use-media-realtime';
import { renderer, type TestTree } from '../../../test-support/renderer';

let mockStatus: (status: string) => void;
let mockUser = 'A';
const mockRefresh = jest.fn(async (..._args: unknown[]) => undefined);
const mockStatusRead = jest.fn(async () => ({ statuses: [] }));
const mockListeners = new Map<string, (payload?: unknown) => void>();
const mockInvalidate = jest.fn();
const mockRecheck = jest.fn();
const mockRemove = jest.fn((_channel: unknown): Promise<string> => Promise.resolve('ok'));
const mockTopics: string[] = [];
// realtime-js hands back the channel already on a topic, and refuses it another listener.
let mockJoined = false;
const mockChannel = {
  on: (
    _kind: string,
    filter: { table?: string; event: string },
    callback: (payload?: unknown) => void,
  ) => {
    if (mockJoined) throw new Error('cannot add callbacks after subscribe()');
    mockListeners.set(filter.table ?? filter.event, callback);
    return mockChannel;
  },
  subscribe: (callback: (status: string) => void) => {
    mockStatus = callback;
    mockJoined = true;
    return mockChannel;
  },
};
jest.mock('@/features/album/use-album-switch', () => ({
  albumStatusQueryKey: (id: string) => ['album-status', id],
}));
jest.mock('@/features/event-shell/use-event', () => ({
  recheckEvent: (id: string) => mockRecheck(id),
}));
const mockWake = jest.fn();
const mockCatchUp = jest.fn();
const mockCloseFeed = jest.fn();
let mockAnswer: (answer: unknown) => void;
jest.mock('@/features/event-shell/change-feed', () => ({
  wake: (...args: unknown[]) => mockWake(...args),
  catchUp: (id: string) => mockCatchUp(id),
  openChangeFeed: (_id: string, listener: (answer: unknown) => void) => {
    mockAnswer = listener;
    return mockCloseFeed;
  },
}));
const mockSettle = jest.fn(async (..._args: unknown[]) => undefined);
jest.mock('@/features/my-media/status', () => ({
  settleFromFeed: (...args: unknown[]) => mockSettle(...args),
  applyMediaChange: async () => undefined,
  refreshMediaStatus: (...args: unknown[]) => mockRefresh(...args),
}));
jest.mock('@/lib/api', () => ({ getMediaStatus: () => mockStatusRead() }));
jest.mock('@/features/upload-queue/queue', () => ({ getQueue: async () => ({}) }));
jest.mock('@/lib/query-client', () => ({
  queryClient: {
    invalidateQueries: (arg: unknown) => mockInvalidate(arg),
  },
}));
jest.mock('@/lib/supabase', () => ({
  supabase: {
    channel: (topic: string) => {
      mockTopics.push(topic);
      return mockChannel;
    },
    removeChannel: async (channel: unknown) => {
      const status = await mockRemove(channel);
      mockJoined = false;
      return status;
    },
  },
}));
jest.mock('@/stores/auth', () => ({
  useAuthStore: Object.assign(() => mockUser, { getState: () => ({ userId: mockUser }) }),
}));
let tree: TestTree;
function Probe() {
  useMediaRealtime('event');
  return null;
}
beforeEach(async () => {
  jest.useFakeTimers();
  mockUser = 'A';
  mockListeners.clear();
  mockTopics.length = 0;
  jest.clearAllMocks();
  await renderer.act(async () => {
    tree = renderer.create(createElement(Probe));
  });
});
afterEach(async () => {
  await renderer.act(async () => tree.unmount());
  jest.useRealTimers();
});

it('uses one channel for media and event, and an event change only refetches', () => {
  expect([...mockListeners.keys()]).toEqual(['media', 'photo_unpublished', 'event']);
  mockListeners.get('event')?.({ new: { album_open: true } });
  expect(mockRecheck).toHaveBeenCalledWith('event');
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['album-status', 'event'], exact: true });
});

const change = (row: object) =>
  mockListeners.get('media')?.({
    eventType: 'UPDATE',
    new: { id: 'media', uploader_user_id: 'A', deleted_at: null, ...row },
  });

it('wakes the feed with the number on the row, and loads no album itself (D-216)', () => {
  change({ processed_at: 'now', variant_version: 1, change_number: 41 });
  expect(mockWake.mock.calls).toEqual([['event', 41]]);
  expect(mockInvalidate).not.toHaveBeenCalled();
});

it('leaves the feed alone for a photo the worker has not published, and not for one taken down', () => {
  change({ processed_at: null, variant_version: 0, change_number: 0 });
  expect(mockWake).not.toHaveBeenCalled();
  // The Admin's upload count takes it in all the same.
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['album-status', 'event'], exact: true });
  change({ processed_at: null, variant_version: 2, change_number: 42 });
  expect(mockWake.mock.calls).toEqual([['event', 42]]);
});

it('settles this phone’s queue from an answer, and reads every status after a reset', async () => {
  const answer = { reset: false, changed: [], removed: ['gone'] };
  await renderer.act(async () => mockAnswer(answer));
  expect(mockSettle.mock.calls[0]!.slice(1, 4)).toEqual(['A', 'event', answer]);
  const current = mockSettle.mock.calls[0]![5] as () => boolean;
  expect(current()).toBe(true);
  mockUser = 'B';
  expect(current()).toBe(false);
  mockUser = 'A';
  expect(mockRefresh).not.toHaveBeenCalled();
  await renderer.act(async () => mockAnswer({ reset: true, changed: [], removed: [] }));
  expect(mockSettle).toHaveBeenCalledTimes(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it('reconciles missed publication, unpublication and deletion on rejoin with a session guard', async () => {
  mockStatus('SUBSCRIBED');
  expect(mockRefresh).not.toHaveBeenCalled();
  await renderer.act(async () => {
    mockStatus('SUBSCRIBED');
  });
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  const args = mockRefresh.mock.calls[0]!;
  expect(args.slice(1, 4)).toEqual(['A', 'event', true]);
  const current = args[5] as () => boolean;
  expect(current()).toBe(true);
  mockUser = 'B';
  expect(current()).toBe(false);
});
it('invalidates the prior reconciliation when another rejoin starts', async () => {
  await renderer.act(async () => {
    mockStatus('SUBSCRIBED');
    mockStatus('SUBSCRIBED');
  });
  const previous = mockRefresh.mock.calls[0]![5] as () => boolean;
  await renderer.act(async () => {
    mockStatus('SUBSCRIBED');
  });
  expect(previous()).toBe(false);
  expect((mockRefresh.mock.calls[1]![5] as () => boolean)()).toBe(true);
});

it('asks the feed on a timer while the channel is down, and stops on unmount', async () => {
  jest.spyOn(Math, 'random').mockReturnValue(0);
  mockStatus('SUBSCRIBED');
  mockStatus('CHANNEL_ERROR');
  await renderer.act(async () => void jest.advanceTimersByTime(12_999));
  expect(mockCatchUp.mock.calls.length).toBe(0);
  await renderer.act(async () => void jest.advanceTimersByTime(1));
  expect(mockCatchUp.mock.calls.length).toBe(1);
  await renderer.act(async () => tree.unmount());
  // removeChannel reports CLOSED for a channel this screen no longer owns.
  mockStatus('CLOSED');
  await renderer.act(async () => void jest.advanceTimersByTime(600_000));
  expect(mockCatchUp.mock.calls.length).toBe(1);
  jest.mocked(Math.random).mockRestore();
});

it('wakes the feed with no number when the database says a photo was taken down', () => {
  // The name the trigger in 20261227013000_s41_unpublish_signal.sql sends to.
  expect(mockTopics).toEqual(['media:event:event']);
  mockListeners.get('photo_unpublished')?.({ payload: {} });
  expect(mockWake.mock.calls).toEqual([['event']]);
});

it('lets go of the feed on unmount', async () => {
  await renderer.act(async () => tree.unmount());
  expect(mockCloseFeed).toHaveBeenCalledTimes(1);
});

it('waits for the last channel on the topic to leave before it opens the next one', async () => {
  let leave: (status: string) => void = () => undefined;
  mockRemove.mockReturnValueOnce(new Promise((resolve) => (leave = resolve)));
  await renderer.act(async () => tree.unmount());
  await renderer.act(async () => {
    tree = renderer.create(createElement(Probe));
  });
  expect(mockTopics).toHaveLength(1);
  await renderer.act(async () => leave('ok'));
  expect(mockTopics).toHaveLength(2);
  // A photo may have come down while nothing listened.
  const before = mockCatchUp.mock.calls.length;
  await renderer.act(async () => mockStatus('SUBSCRIBED'));
  expect(mockCatchUp.mock.calls.length).toBe(before + 1);
});

it('lets a second shell for the same event wait, and hands it the topic when the first closes', async () => {
  let second!: TestTree;
  let third!: TestTree;
  await renderer.act(async () => {
    second = renderer.create(createElement(Probe));
    third = renderer.create(createElement(Probe));
  });
  expect(mockTopics).toHaveLength(1);
  await renderer.act(async () => tree.unmount());
  expect(mockTopics).toHaveLength(2);
  await renderer.act(async () => second.unmount());
  expect(mockTopics).toHaveLength(3);
  await renderer.act(async () => third.unmount());
  expect(mockRemove).toHaveBeenCalledTimes(3);
});

it('opens no channel for a screen that closed while it waited', async () => {
  let leave: (status: string) => void = () => undefined;
  mockRemove.mockReturnValueOnce(new Promise((resolve) => (leave = resolve)));
  await renderer.act(async () => tree.unmount());
  await renderer.act(async () => {
    tree = renderer.create(createElement(Probe));
  });
  await renderer.act(async () => tree.unmount());
  await renderer.act(async () => leave('ok'));
  expect(mockTopics).toHaveLength(1);
});
