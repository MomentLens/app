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
jest.mock('@/features/my-media/status', () => ({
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

it('refreshes the Manage upload count after a media change', async () => {
  mockListeners.get('media')?.({
    eventType: 'UPDATE',
    new: { id: 'media', uploader_user_id: 'A', processed_at: null, deleted_at: null },
  });
  await renderer.act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['album-status', 'event'], exact: true });
});

const albumRefetches = () =>
  mockInvalidate.mock.calls.filter(
    ([arg]) => JSON.stringify(arg) === JSON.stringify({ queryKey: ['album', 'event'] }),
  ).length;
const published = (id: string) =>
  mockListeners.get('media')?.({
    eventType: 'UPDATE',
    new: {
      id,
      uploader_user_id: 'B',
      processed_at: 'now',
      deleted_at: null,
      variant_version: 1,
    },
  });

it('asks for a lone photo at once, and gathers the ones that follow', async () => {
  published('one');
  expect(albumRefetches()).toBe(1);
  // A burst: one more refetch once it pauses, not one a photo.
  for (const id of ['two', 'three', 'four']) {
    await renderer.act(async () => void jest.advanceTimersByTime(300));
    published(id);
  }
  expect(albumRefetches()).toBe(1);
  await renderer.act(async () => void jest.advanceTimersByTime(1000));
  expect(albumRefetches()).toBe(2);
});

it('refetches at least every four seconds while photos keep coming', async () => {
  published('first');
  for (let i = 0; i < 16; i += 1) {
    await renderer.act(async () => void jest.advanceTimersByTime(500));
    published(`more-${i}`);
  }
  expect(albumRefetches()).toBeGreaterThanOrEqual(2);
  expect(albumRefetches()).toBeLessThanOrEqual(3);
});

it('leaves the album alone for a photo the worker has not published, and not for one taken down', () => {
  const change = (variant_version: number) =>
    mockListeners.get('media')?.({
      eventType: 'UPDATE',
      new: {
        id: 'media',
        uploader_user_id: 'A',
        processed_at: null,
        deleted_at: null,
        variant_version,
      },
    });
  change(0);
  expect(albumRefetches()).toBe(0);
  // The Admin's upload count takes it in all the same.
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['album-status', 'event'], exact: true });
  change(2);
  expect(albumRefetches()).toBe(1);
});

it('refreshes the Admin’s Review Queue after a media change, so a new version is signed again', async () => {
  mockListeners.get('media')?.({
    eventType: 'UPDATE',
    new: { id: 'media', uploader_user_id: 'B', processed_at: 'now', deleted_at: null },
  });
  await renderer.act(async () => {
    jest.advanceTimersByTime(1000);
  });
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['review-queue', 'event'] });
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

it('asks for the album on a timer while the channel is down, and stops on unmount', async () => {
  jest.spyOn(Math, 'random').mockReturnValue(0);
  mockStatus('SUBSCRIBED');
  mockStatus('CHANNEL_ERROR');
  await renderer.act(async () => void jest.advanceTimersByTime(12_999));
  expect(albumRefetches()).toBe(0);
  await renderer.act(async () => void jest.advanceTimersByTime(1));
  expect(albumRefetches()).toBe(1);
  await renderer.act(async () => tree.unmount());
  // removeChannel reports CLOSED for a channel this screen no longer owns.
  mockStatus('CLOSED');
  await renderer.act(async () => void jest.advanceTimersByTime(600_000));
  expect(albumRefetches()).toBe(1);
  jest.mocked(Math.random).mockRestore();
});

it('refetches the album when the database says a photo was taken down, and gathers a burst', async () => {
  // The name the trigger in 20261227013000_s41_unpublish_signal.sql sends to.
  expect(mockTopics).toEqual(['media:event:event']);
  mockListeners.get('photo_unpublished')?.({ payload: {} });
  expect(albumRefetches()).toBe(1);
  for (let i = 0; i < 5; i += 1) mockListeners.get('photo_unpublished')?.({ payload: {} });
  expect(albumRefetches()).toBe(1);
  await renderer.act(async () => void jest.advanceTimersByTime(1000));
  expect(albumRefetches()).toBe(2);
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
  const before = albumRefetches();
  await renderer.act(async () => mockStatus('SUBSCRIBED'));
  expect(albumRefetches()).toBe(before + 1);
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
