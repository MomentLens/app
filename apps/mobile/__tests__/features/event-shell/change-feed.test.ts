import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type {
  AlbumMediaItem,
  ListAlbumResponse,
  ListChangesResponse,
  ListSubEventsResponse,
} from '@momentlens/shared-types';
import { onlineManager, QueryClientProvider, type InfiniteData } from '@tanstack/react-query';
import { createElement, useEffect } from 'react';
import { AppState } from 'react-native';

import type { AlbumPage } from '@/features/album/changes';
import {
  albumQueryKey,
  loadNextPage,
  useAlbum,
  type AlbumFilters,
} from '@/features/album/use-album';
import { catchUp, openChangeFeed, wake } from '@/features/event-shell/change-feed';
import { eventQueryKey } from '@/features/event-shell/use-event';
import { subEventsQueryKey, useSubEvents } from '@/features/schedule/use-sub-events';
import { ApiError, listAlbum, listChanges, listSubEvents } from '@/lib/api';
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
  listAlbum: jest.fn(),
  listChanges: jest.fn(),
  listSubEvents: jest.fn(),
  getEvent: jest.fn(async () => {
    throw new Error('no network');
  }),
}));

const album = jest.mocked(listAlbum);
const changes = jest.mocked(listChanges);
const schedule = jest.mocked(listSubEvents);

const MEHNDI = '11111111-1111-4111-8111-111111111111';
const NIKAH = '22222222-2222-4222-8222-222222222222';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const photo = (n: number, subEventId = MEHNDI, variantVersion = 1): AlbumMediaItem => ({
  id: uuid(n),
  subEventId,
  capturedAt: `2026-12-01T13:${String(n).padStart(2, '0')}:00.000Z`,
  uploaderUserId: uuid(900),
  uploaderName: 'Sana',
  uploaderRole: 'guest',
  width: 10,
  height: 10,
  variantVersion,
});
const listed = (over: Partial<ListAlbumResponse>): ListAlbumResponse => ({
  media: [],
  sectionCounts: [],
  nextCursor: null,
  changeNumber: 40,
  ...over,
});
const answer = (over: Partial<ListChangesResponse>): ListChangesResponse => ({
  changeNumber: 41,
  reset: false,
  changed: [],
  removed: [],
  sectionCounts: null,
  ...over,
});

// The feeds outlive a test, so each test has its own event.
let eventId: string;
let events = 0;
let trees: TestTree[];
let closers: (() => void)[];
let appStateListeners: Set<(state: string) => void>;

const setRole = (role: string) =>
  queryClient.setQueryData(eventQueryKey(eventId), { event: { role } });
const setSchedule = (mehndi: string, nikah: string) =>
  queryClient.setQueryData(subEventsQueryKey(eventId), {
    subEvents: [
      { id: MEHNDI, startsAt: `2026-12-01T${mehndi}:00.000Z` },
      { id: NIKAH, startsAt: `2026-12-01T${nikah}:00.000Z` },
    ],
  });
const pass = (ms = 0) =>
  renderer.act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
const shown = (filters: AlbumFilters = {}) =>
  queryClient
    .getQueryData<InfiniteData<AlbumPage>>(albumQueryKey(eventId, filters))
    ?.pages.map((page) => page.media.map((item) => Number(item.id.slice(-12))));
const sinces = () => changes.mock.calls.map(([, since]) => since);

let current: ReturnType<typeof useAlbum>;
function Probe({ filters }: { filters: AlbumFilters }) {
  const album = useAlbum(eventId, filters);
  useSubEvents(eventId);
  useEffect(() => {
    current = album;
  }, [album]);
  return null;
}
async function show(filters: AlbumFilters = {}) {
  let tree!: TestTree;
  await renderer.act(async () => {
    tree = renderer.create(
      createElement(
        QueryClientProvider,
        { client: queryClient },
        createElement(Probe, { filters }),
      ),
    );
  });
  trees.push(tree);
  await pass(1);
  return tree;
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z') });
  jest.spyOn(Math, 'random').mockReturnValue(0);
  appStateListeners = new Set();
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _: string,
    listener: (state: string) => void,
  ) => {
    appStateListeners.add(listener);
    return { remove: () => appStateListeners.delete(listener) };
  }) as unknown as typeof AppState.addEventListener);
  events += 1;
  eventId = `event-${events}`;
  trees = [];
  closers = [];
  useAuthStore.setState({ status: 'signedIn', userId: 'A' });
  setRole('guest');
  setSchedule('10:00', '12:00');
  album.mockResolvedValue(listed({ media: [photo(2), photo(1)] }));
  changes.mockResolvedValue(answer({}));
  schedule.mockImplementation(async (id) => queryClient.getQueryData(subEventsQueryKey(id))!);
});
afterEach(async () => {
  await renderer.act(async () => {
    for (const tree of trees) tree.unmount();
  });
  for (const close of closers) close();
  queryClient.clear();
  onlineManager.setOnline(true);
  AppState.currentState = 'active';
  album.mockReset();
  changes.mockReset();
  schedule.mockReset();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('a live update', () => {
  it('costs one feed request and no album page', async () => {
    await show();
    changes.mockResolvedValue(answer({ changed: [photo(3)] }));
    wake(eventId, 41);
    await pass();
    expect(shown()).toEqual([[3, 2, 1]]);
    expect(sinces()).toStrictEqual([40]);
    expect(album).toHaveBeenCalledTimes(1);
  });

  it('gathers a burst, then asks once more 30 seconds after the last wake', async () => {
    await show();
    changes.mockImplementation(async (_id, since) => answer({ changeNumber: since! + 1 }));
    wake(eventId);
    await pass();
    for (let i = 0; i < 3; i += 1) {
      await pass(300);
      wake(eventId);
    }
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(1000);
    expect(changes).toHaveBeenCalledTimes(2);
    await pass(28_999);
    expect(changes).toHaveBeenCalledTimes(2);
    await pass(1);
    expect(changes).toHaveBeenCalledTimes(3);
    await pass(600_000);
    expect(changes).toHaveBeenCalledTimes(3);
    expect(album).toHaveBeenCalledTimes(1);
  });

  it('asks at least every four seconds while wakes keep coming', async () => {
    await show();
    for (let i = 0; i < 17; i += 1) {
      wake(eventId);
      await pass(500);
    }
    expect(changes.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(changes.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('refreshes the lists the feed does not carry when only the last ask found a change', async () => {
    await show();
    changes.mockResolvedValue(answer({ changeNumber: 40 }));
    wake(eventId);
    await pass(5_000);
    const lists = jest.spyOn(queryClient, 'invalidateQueries');
    changes.mockResolvedValue(answer({ removed: [uuid(1)] }));
    await pass(25_000);
    expect(shown()).toEqual([[2]]);
    expect(lists).toHaveBeenCalledWith({ queryKey: ['review-queue', eventId] });
  });

  it('asks nothing for a number it already has', async () => {
    await show();
    wake(eventId, 40);
    await pass(5_000);
    expect(changes).not.toHaveBeenCalled();
  });

  it('makes one request at a time, and takes up a wake that came during it', async () => {
    await show();
    let finish!: (value: ListChangesResponse) => void;
    changes.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    wake(eventId, 41);
    await pass();
    wake(eventId, 42);
    await pass(5_000);
    expect(changes).toHaveBeenCalledTimes(1);
    changes.mockResolvedValue(answer({ changeNumber: 42 }));
    finish(answer({ changeNumber: 41 }));
    await pass(1_000);
    expect(sinces()).toStrictEqual([40, 41]);
  });

  it('shares one feed between two screens on the same event', async () => {
    await show();
    await show();
    wake(eventId, 41);
    await pass(5_000);
    expect(changes).toHaveBeenCalledTimes(1);
  });
});

describe('the wait before asking, in a large event (D-227)', () => {
  const half = () => jest.spyOn(Math, 'random').mockReturnValue(0.5);

  it('asks after its random part of the longest wait', async () => {
    await show();
    half();
    wake(eventId, 41, 3_000);
    await pass(1_499);
    expect(changes).not.toHaveBeenCalled();
    await pass(1);
    expect(sinces()).toStrictEqual([40]);
  });

  it('holds back the lists and an unloaded album too, not only the feed', async () => {
    await show();
    half();
    const lists = jest.spyOn(queryClient, 'invalidateQueries');
    const albums = jest.spyOn(queryClient, 'refetchQueries');
    wake(eventId, 41, 3_000);
    await pass(1_499);
    expect(lists).not.toHaveBeenCalled();
    expect(albums).not.toHaveBeenCalled();
    await pass(1);
    expect(lists).toHaveBeenCalled();
    expect(albums).toHaveBeenCalled();
  });

  it('takes more photos into the same wait, and draws it once', async () => {
    await show();
    const random = half();
    wake(eventId, 41, 3_000);
    await pass(1_000);
    random.mockReturnValue(0.99);
    changes.mockResolvedValue(answer({ changeNumber: 42 }));
    wake(eventId, 42, 3_000);
    await pass(500);
    expect(sinces()).toStrictEqual([40]);
    await pass(5_000);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('adds the wait to the pause that gathers a burst', async () => {
    await show();
    wake(eventId, 41);
    await pass();
    half();
    changes.mockResolvedValue(answer({ changeNumber: 42 }));
    wake(eventId, 42, 3_000);
    await pass(2_499);
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('still asks while photos keep coming faster than the wait', async () => {
    await show();
    wake(eventId, 41);
    await pass();
    half();
    for (let number = 42; number < 54; number += 1) {
      wake(eventId, number, 3_000);
      await pass(500);
    }
    // Four seconds of gathering and half of three: 5.5 s after the first of them.
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('spreads the last ask as well, or every phone would ask together 30 seconds later', async () => {
    await show();
    half();
    wake(eventId, 41, 3_000);
    await pass(31_499);
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(changes).toHaveBeenCalledTimes(2);
  });

  it('asks at once for what this person did, even during a wait', async () => {
    await show();
    half();
    wake(eventId, 41, 3_000);
    await pass(100);
    wake(eventId);
    await pass();
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(5_000);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('keeps the wait when an earlier request ends during it', async () => {
    await show();
    let finish!: (value: ListChangesResponse) => void;
    changes.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    wake(eventId, 41);
    await pass(5_000);
    half();
    wake(eventId, 42, 3_000);
    await pass(100);
    changes.mockResolvedValue(answer({ changeNumber: 42 }));
    finish(answer({ changeNumber: 41 }));
    await pass(1_399);
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(sinces()).toStrictEqual([40, 41]);
  });

  it('asks nothing after the screen closes during the wait', async () => {
    const tree = await show();
    half();
    wake(eventId, 41, 3_000);
    await renderer.act(async () => tree.unmount());
    trees = [];
    await pass(60_000);
    expect(changes).not.toHaveBeenCalled();
  });
});

describe('pages and answers that cross', () => {
  it('asks again from the lowest number after a page lands with an older one', async () => {
    album.mockResolvedValueOnce(listed({ media: [photo(9)], nextCursor: 'next' }));
    await show();
    let land!: (value: ListAlbumResponse) => void;
    album.mockReturnValueOnce(new Promise((resolve) => (land = resolve)));
    await renderer.act(async () => void current.fetchNextPage());
    changes.mockResolvedValue(answer({ removed: [uuid(9), uuid(1)] }));
    wake(eventId, 41);
    await pass();
    expect(shown()).toEqual([[]]);
    // TanStack Query puts back the first page as it was when this request started.
    land(listed({ media: [photo(2), photo(1)], sectionCounts: null }));
    await pass(5_000);
    expect(shown()).toEqual([[], [2]]);
    expect(sinces()).toStrictEqual([40, 40]);
  });

  it('asks when a page arrives already past the ones before it', async () => {
    await show();
    album.mockResolvedValueOnce(listed({ media: [photo(5)], changeNumber: 43 }));
    changes.mockResolvedValue(answer({ changeNumber: 43 }));
    await show({ subEventId: MEHNDI });
    await pass(5_000);
    expect(sinces()).toStrictEqual([40]);
    expect(album).toHaveBeenCalledTimes(2);
  });
});

describe('when the album has to load again', () => {
  it('does so on a reset, and does not repeat it', async () => {
    await show();
    changes.mockResolvedValue(answer({ changeNumber: 300, reset: true }));
    album.mockResolvedValue(listed({ media: [photo(7)], changeNumber: 300 }));
    wake(eventId, 300);
    await pass(5_000);
    expect(shown()).toEqual([[7]]);
    expect(album).toHaveBeenCalledTimes(2);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('leaves a page alone on a reset when the page is newer than what the phone asked from', async () => {
    const tree = await show();
    await renderer.act(async () => tree.unmount());
    trees = [];
    queryClient.removeQueries({ queryKey: ['album', eventId] });
    let finish!: (value: ListChangesResponse) => void;
    changes.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    album.mockResolvedValue(listed({ media: [photo(7)], changeNumber: 300 }));
    await show();
    expect(shown()).toEqual([[7]]);
    finish(answer({ changeNumber: 300, reset: true }));
    await pass(5_000);
    expect(sinces()).toStrictEqual([40]);
    expect(album).toHaveBeenCalledTimes(2);
  });

  it('never edits an album still waiting to load again, so it does when it is shown', async () => {
    const chip = { subEventId: MEHNDI };
    const tree = await show(chip);
    await show();
    await renderer.act(async () => tree.unmount());
    trees = trees.filter((other) => other !== tree);
    await renderer.act(async () => void setSchedule('13:00', '12:00'));
    await pass(5_000);
    expect(album).toHaveBeenCalledTimes(3);
    changes.mockResolvedValue(answer({ changed: [photo(3)] }));
    wake(eventId, 41);
    await pass(5_000);
    expect(shown()).toEqual([[3, 2, 1]]);
    expect(shown(chip)).toEqual([[2, 1]]);
    album.mockResolvedValue(listed({ media: [photo(3)], changeNumber: 41 }));
    await show(chip);
    expect(shown(chip)).toEqual([[3]]);
  });

  it('recovers when the server’s number went back', async () => {
    await show();
    changes.mockResolvedValue(answer({ changeNumber: 3, reset: true }));
    album.mockResolvedValue(listed({ media: [photo(7)], changeNumber: 3 }));
    catchUp(eventId);
    await pass(20_000);
    expect(shown()).toEqual([[7]]);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('reloads an uploader’s album on screen, and only when something changed', async () => {
    await show({ uploaderId: 'someone' });
    changes.mockResolvedValue(answer({ changeNumber: 40 }));
    wake(eventId);
    await pass(5_000);
    expect(album).toHaveBeenCalledTimes(1);
    changes.mockResolvedValue(answer({ changed: [photo(3)] }));
    album.mockResolvedValue(listed({ changeNumber: 41 }));
    wake(eventId, 41);
    await pass(5_000);
    expect(album).toHaveBeenCalledTimes(2);
  });

  // A new match moves no change number, so the feed cannot say that this album is out of date.
  it('loads a person’s album again each time it is shown', async () => {
    changes.mockResolvedValue(answer({ changeNumber: 40 }));
    const filters = { personId: 'someone' };
    const tree = await show(filters);
    await renderer.act(async () => tree.unmount());
    trees = [];
    await show(filters);
    expect(album).toHaveBeenCalledTimes(2);
  });

  it('marks a filtered album off screen, and loads it when it is shown again', async () => {
    const filters = { personId: 'someone' };
    const tree = await show(filters);
    await show();
    await renderer.act(async () => tree.unmount());
    trees = trees.filter((other) => other !== tree);
    wake(eventId, 41);
    await pass(5_000);
    expect(album).toHaveBeenCalledTimes(2);
    expect(queryClient.getQueryState(albumQueryKey(eventId, filters))?.isInvalidated).toBe(true);
    album.mockResolvedValue(listed({ changeNumber: 41 }));
    await show(filters);
    expect(album).toHaveBeenCalledTimes(3);
  });

  it('does so when a Delay changes the order of the sections (D-148)', async () => {
    await show();
    await renderer.act(async () => void setSchedule('10:00', '12:00'));
    await pass(1);
    expect(album).toHaveBeenCalledTimes(1);
    // No more pages to come, so a start that moves alone changes nothing.
    await renderer.act(async () => void setSchedule('11:00', '12:00'));
    await pass(1);
    expect(album).toHaveBeenCalledTimes(1);
    await renderer.act(async () => void setSchedule('13:00', '12:00'));
    await pass(1);
    expect(album).toHaveBeenCalledTimes(2);
  });

  it('is not cut short by a scroll to the end of the old pages', async () => {
    album.mockResolvedValue(listed({ media: [photo(2)], nextCursor: 'next' }));
    await show();
    let finish!: (page: ListAlbumResponse) => void;
    album.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await renderer.act(async () => void setSchedule('13:00', '12:00'));
    await pass(1);
    await renderer.act(async () => loadNextPage(eventId, {}, current));
    await pass(1);
    expect(album).toHaveBeenCalledTimes(2);
    await renderer.act(async () => finish(listed({ media: [photo(5)] })));
    await pass(1);
    expect(shown()).toEqual([[5]]);
  });

  it('comes before the next page when the reload failed', async () => {
    album.mockResolvedValue(listed({ media: [photo(2)], nextCursor: 'next' }));
    await show();
    album.mockRejectedValue(new ApiError('refused', 400));
    await renderer.act(async () => void setSchedule('13:00', '12:00'));
    await pass(1);
    album.mockResolvedValue(listed({ media: [photo(5)] }));
    await renderer.act(async () => loadNextPage(eventId, {}, current));
    await pass(1);
    expect(shown()).toEqual([[5]]);
  });

  it('does so when a start moves and the next page’s cursor carries the old one', async () => {
    album.mockResolvedValue(listed({ media: [photo(2)], nextCursor: 'next' }));
    await show();
    await renderer.act(async () => void setSchedule('11:00', '12:00'));
    await pass(1);
    expect(album).toHaveBeenCalledTimes(2);
  });

  const WALIMA = '33333333-3333-4333-8333-333333333333';
  const scheduleAnswers = (...ids: string[]) =>
    schedule.mockResolvedValue({
      subEvents: ids.map((id, hour) => ({ id, startsAt: `2026-12-01T1${hour}:00:00.000Z` })),
    } as ListSubEventsResponse);

  it('fetches the schedule, and no page, for a photo in a sub-event somebody just added', async () => {
    await show();
    scheduleAnswers(WALIMA, MEHNDI, NIKAH);
    changes.mockResolvedValue(answer({ changed: [photo(3, WALIMA)] }));
    wake(eventId, 41);
    await pass(5_000);
    expect(shown()).toEqual([[3, 2, 1]]);
    expect(album).toHaveBeenCalledTimes(1);
  });

  it('does so when the schedule does not have that sub-event either', async () => {
    await show();
    scheduleAnswers(MEHNDI, NIKAH);
    changes.mockResolvedValue(answer({ changed: [photo(3, WALIMA)] }));
    album.mockResolvedValue(listed({ media: [photo(3, WALIMA)], changeNumber: 41 }));
    wake(eventId, 41);
    await pass(5_000);
    expect(shown()).toEqual([[3]]);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('drops the album and its number when the role changes', async () => {
    await show();
    changes.mockResolvedValue(answer({ changeNumber: 50 }));
    await renderer.act(async () => {
      for (const tree of trees) tree.unmount();
    });
    trees = [];
    closers.push(openChangeFeed(eventId));
    await pass(5_000);
    changes.mockClear();
    await renderer.act(async () => void setRole('photographer'));
    await pass(5_000);
    expect(shown()).toBeUndefined();
    expect(sinces()).toStrictEqual([undefined]);
  });
});

describe('without its screen, its network or its account', () => {
  it('asks for what changed when the app comes back, and loads no page', async () => {
    await show();
    AppState.currentState = 'background';
    wake(eventId, 41);
    await pass(60_000);
    expect(changes).not.toHaveBeenCalled();
    AppState.currentState = 'active';
    for (const listener of appStateListeners) listener('active');
    await pass(5_000);
    expect(sinces()).toStrictEqual([40]);
    expect(album).toHaveBeenCalledTimes(1);
  });

  it('asks once when an album left in the cache is opened again', async () => {
    const tree = await show();
    await renderer.act(async () => tree.unmount());
    trees = [];
    wake(eventId, 41);
    await pass(60_000);
    expect(changes).not.toHaveBeenCalled();
    await show();
    await pass(5_000);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(album).toHaveBeenCalledTimes(1);
  });

  it('keeps its number after a failure and tries again on growing waits', async () => {
    await show();
    changes.mockRejectedValue(new ApiError('down', 500));
    wake(eventId, 41);
    await pass();
    await pass(9_999);
    expect(changes).toHaveBeenCalledTimes(1);
    await pass(1);
    expect(changes).toHaveBeenCalledTimes(2);
    changes.mockResolvedValue(answer({ changed: [photo(3)] }));
    await pass(20_000);
    expect(sinces()).toStrictEqual([40, 40, 40]);
    expect(shown()).toEqual([[3, 2, 1]]);
  });

  it('stops after a refusal and rechecks the event', async () => {
    await show();
    changes.mockRejectedValue(new ApiError('no', 403, 'not_member'));
    catchUp(eventId);
    await pass(120_000);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryState(eventQueryKey(eventId))?.isInvalidated).toBe(true);
  });

  it('drops an answer that lands after sign-out', async () => {
    await show();
    let finish!: (value: ListChangesResponse) => void;
    changes.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    wake(eventId, 41);
    await pass();
    await renderer.act(async () => useAuthStore.setState({ status: 'signedOut', userId: null }));
    finish(answer({ changed: [photo(3)] }));
    await pass(60_000);
    expect(shown()).toEqual([[2, 1]]);
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('drops a late answer even while a screen still holds the feed', async () => {
    setRole('photographer');
    const heard = jest.fn();
    let finish!: (value: ListChangesResponse) => void;
    changes.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    closers.push(openChangeFeed(eventId, heard));
    await pass();
    useAuthStore.setState({ status: 'signedIn', userId: 'B' });
    finish(answer({ removed: [uuid(1)] }));
    await pass(60_000);
    expect(heard).not.toHaveBeenCalled();
    expect(changes).toHaveBeenCalledTimes(1);
  });

  it('gives the next account on this phone none of the last one’s number', async () => {
    setRole('photographer');
    const close = openChangeFeed(eventId);
    await pass();
    close();
    useAuthStore.setState({ status: 'signedIn', userId: 'B' });
    closers.push(openChangeFeed(eventId));
    await pass(5_000);
    expect(sinces()).toStrictEqual([undefined, undefined]);
  });

  it('starts a Photographer whose role arrives after the feed opens', async () => {
    queryClient.removeQueries({ queryKey: eventQueryKey(eventId) });
    closers.push(openChangeFeed(eventId));
    await pass(5_000);
    expect(changes).not.toHaveBeenCalled();
    await renderer.act(async () => void setRole('photographer'));
    await pass();
    expect(sinces()).toStrictEqual([undefined]);
  });

  it('starts a Photographer from the current number, and tells the listener what moved', async () => {
    setRole('photographer');
    const heard = jest.fn();
    closers.push(openChangeFeed(eventId, heard));
    await pass();
    expect(sinces()).toStrictEqual([undefined]);
    expect(heard).not.toHaveBeenCalled();
    const moved = answer({ changeNumber: 42, removed: [uuid(1)] });
    changes.mockResolvedValue(moved);
    wake(eventId, 42);
    await pass(5_000);
    expect(sinces()).toStrictEqual([undefined, 41]);
    expect(heard.mock.calls).toEqual([[moved]]);
    expect(album).not.toHaveBeenCalled();
  });
});
