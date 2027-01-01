import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import type { LiveMessage } from '@momentlens/shared-types';
import { onlineManager } from '@tanstack/react-query';
import { createElement } from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import { useLiveUpdates } from '@/features/event-shell/use-live-updates';
import { renderer, type TestTree } from '../../../test-support/renderer';

let mockUser: string | null = 'A';
const mockRefresh = jest.fn(async (..._args: unknown[]) => undefined);
const mockSettle = jest.fn(async (..._args: unknown[]) => undefined);
const mockInvalidate = jest.fn(async (_filters: unknown) => undefined);
const mockRecheck = jest.fn();
const mockWake = jest.fn();
const mockCatchUp = jest.fn();
const mockCloseFeed = jest.fn();
let mockEventError: unknown = null;
let mockAnswer: (answer: unknown) => void;

// The socket's own rules are in live-socket.test.ts. Here it only says what it heard.
interface MockDeps {
  onOpen(again: boolean): void;
  onLost(): void;
  onMessage(message: LiveMessage): void;
  stillMember(): Promise<boolean>;
  useful(): boolean;
  connection(spent?: string): unknown;
}
interface MockSocket {
  deps: MockDeps;
  start: jest.Mock;
  resume: jest.Mock;
  replace: jest.Mock;
  stop: jest.Mock;
}
const mockSockets: MockSocket[] = [];
jest.mock('@/features/event-shell/live-socket', () => ({
  LiveSocket: class {
    start = jest.fn();
    resume = jest.fn();
    replace = jest.fn();
    stop = jest.fn();
    deps: MockDeps;
    constructor(deps: MockDeps) {
      this.deps = deps;
      mockSockets.push(this);
    }
  },
}));
jest.mock('@/features/album/use-album-switch', () => ({
  albumStatusQueryKey: (id: string) => ['album-status', id],
}));
jest.mock('@/features/event-shell/use-event', () => ({
  eventQueryKey: (id: string) => ['event', id],
  recheckEvent: (id: string) => mockRecheck(id),
  lostAccess: (error: { status?: number } | null) =>
    error?.status === 403 ? 'not_member' : error?.status === 404 ? 'not_found' : null,
}));
jest.mock('@/features/event-shell/change-feed', () => ({
  wake: (...args: unknown[]) => mockWake(...args),
  catchUp: (id: string) => mockCatchUp(id),
  openChangeFeed: (_id: string, listener: (answer: unknown) => void) => {
    mockAnswer = listener;
    return mockCloseFeed;
  },
}));
jest.mock('@/features/my-media/status', () => ({
  settleFromFeed: (...args: unknown[]) => mockSettle(...args),
  refreshMediaStatus: (...args: unknown[]) => mockRefresh(...args),
}));
const mockConnection = jest.fn();
jest.mock('@/lib/api', () => ({
  getMediaStatus: async () => ({ statuses: [] }),
  liveConnection: (...args: unknown[]) => mockConnection(...args),
}));
jest.mock('@/features/upload-queue/queue', () => ({ getQueue: async () => ({}) }));
jest.mock('@/lib/query-client', () => ({
  queryClient: {
    invalidateQueries: (filters: unknown) => mockInvalidate(filters),
    getQueryState: () => ({ error: mockEventError }),
  },
}));
jest.mock('@/stores/auth', () => ({
  useAuthStore: Object.assign(() => mockUser, { getState: () => ({ userId: mockUser }) }),
}));

let tree: TestTree;
let appState: (state: AppStateStatus) => void;
const mount = async () => {
  let mounted!: TestTree;
  await renderer.act(async () => {
    mounted = renderer.create(createElement(Probe));
  });
  return mounted;
};
function Probe() {
  useLiveUpdates('event');
  return null;
}
const socket = () => mockSockets.at(-1)!;
const act = (run: () => void) => renderer.act(async () => run());

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  jest.spyOn(Math, 'random').mockReturnValue(0);
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    appState = listener as typeof appState;
    return { remove: () => undefined } as ReturnType<typeof AppState.addEventListener>;
  });
  mockUser = 'A';
  mockEventError = null;
  mockSockets.length = 0;
  tree = await mount();
});
afterEach(async () => {
  await act(() => tree.unmount());
  onlineManager.setOnline(true);
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('wakes the feed with the number and the longest wait, and loads no album itself (D-216)', () => {
  socket().deps.onMessage({ type: 'changes', changeNumber: 41, longestWaitMs: 3000 });
  expect(mockWake.mock.calls).toEqual([['event', 41, 3000]]);
  expect(mockInvalidate).not.toHaveBeenCalled();
  expect(mockRecheck).not.toHaveBeenCalled();
});

it('only refetches when the event changed (D-161)', () => {
  socket().deps.onMessage({ type: 'event' });
  expect(mockRecheck).toHaveBeenCalledWith('event');
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['album-status', 'event'], exact: true });
  expect(mockCatchUp).not.toHaveBeenCalled();
});

it('does both when the API may have missed changes', () => {
  socket().deps.onMessage({ type: 'catch_up' });
  expect(mockRecheck).toHaveBeenCalledTimes(1);
  expect(mockCatchUp.mock.calls).toEqual([['event']]);
});

it('asks the feed on the first connection too, and reads everything again on a later one', async () => {
  await act(() => socket().deps.onOpen(false));
  expect(mockCatchUp).toHaveBeenCalledTimes(1);
  expect(mockRecheck).not.toHaveBeenCalled();
  expect(mockRefresh).not.toHaveBeenCalled();
  await act(() => socket().deps.onOpen(true));
  expect(mockCatchUp).toHaveBeenCalledTimes(2);
  expect(mockRecheck).toHaveBeenCalledTimes(1);
  expect(mockRefresh.mock.calls[0]!.slice(1, 4)).toEqual(['A', 'event', true]);
});

it('drops a queue read when a later one starts or the account changes', async () => {
  await act(() => socket().deps.onOpen(true));
  await act(() => socket().deps.onOpen(true));
  const current = (call: number) => (mockRefresh.mock.calls[call]![5] as () => boolean)();
  expect(current(0)).toBe(false);
  expect(current(1)).toBe(true);
  mockUser = 'B';
  expect(current(1)).toBe(false);
});

it('settles this phone’s queue from an answer, and reads every status after a reset', async () => {
  const answer = { reset: false, changed: [], removed: ['gone'] };
  await act(() => mockAnswer(answer));
  expect(mockSettle.mock.calls[0]!.slice(1, 4)).toEqual(['A', 'event', answer]);
  expect(mockRefresh).not.toHaveBeenCalled();
  await act(() => mockAnswer({ reset: true, changed: [], removed: [] }));
  expect(mockSettle).toHaveBeenCalledTimes(1);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
});

it('asks the feed and the event on a timer while there is no connection, and stops on unmount', async () => {
  await act(() => socket().deps.onOpen(false));
  mockCatchUp.mockClear();
  socket().deps.onLost();
  await act(() => void jest.advanceTimersByTime(12_999));
  expect(mockCatchUp).not.toHaveBeenCalled();
  expect(mockRecheck).not.toHaveBeenCalled();
  await act(() => void jest.advanceTimersByTime(1));
  expect(mockCatchUp).toHaveBeenCalledTimes(1);
  // An event deleted meanwhile refuses the connection, and its feed still answers (D-185).
  expect(mockRecheck.mock.calls).toEqual([['event']]);
  await act(() => tree.unmount());
  await act(() => void jest.advanceTimersByTime(600_000));
  expect(mockCatchUp).toHaveBeenCalledTimes(1);
  expect(mockRecheck).toHaveBeenCalledTimes(1);
  expect(socket().stop).toHaveBeenCalledTimes(1);
  expect(mockCloseFeed).toHaveBeenCalledTimes(1);
});

it('reads from the event whether a member whose access changed is still one', async () => {
  await expect(socket().deps.stillMember()).resolves.toBe(true);
  expect(mockInvalidate).toHaveBeenCalledWith({ queryKey: ['event', 'event'], exact: true });
  mockEventError = { status: 403 };
  await expect(socket().deps.stillMember()).resolves.toBe(false);
  // No answer says nothing about the member.
  mockEventError = { status: undefined };
  await expect(socket().deps.stillMember()).resolves.toBe(true);
});

it('keeps the connection over a short absence and replaces it after a long one', () => {
  appState('background');
  jest.advanceTimersByTime(29_999);
  appState('active');
  expect(socket().resume).toHaveBeenCalledTimes(1);
  expect(socket().replace).not.toHaveBeenCalled();
  appState('background');
  jest.advanceTimersByTime(30_000);
  appState('active');
  expect(socket().replace).toHaveBeenCalledTimes(1);
  // iOS passes through inactive for a notification or the app switcher.
  appState('inactive');
  jest.advanceTimersByTime(60_000);
  appState('active');
  expect(socket().replace).toHaveBeenCalledTimes(1);
});

it('replaces the connection when the network comes back', () => {
  onlineManager.setOnline(false);
  expect(socket().deps.useful()).toBe(false);
  expect(socket().replace).not.toHaveBeenCalled();
  onlineManager.setOnline(true);
  expect(socket().replace).toHaveBeenCalledTimes(1);
});

it('shares one connection between two shells for the same event', async () => {
  const second = await mount();
  expect(mockSockets).toHaveLength(1);
  await act(() => tree.unmount());
  expect(socket().stop).not.toHaveBeenCalled();
  await act(() => second.unmount());
  expect(socket().stop).toHaveBeenCalledTimes(1);
});

it('gives the next account a connection of its own, and nobody one when signed out', async () => {
  const first = socket();
  mockUser = 'B';
  await act(() => tree.update(createElement(Probe)));
  expect(first.stop).toHaveBeenCalledTimes(1);
  expect(mockSockets).toHaveLength(2);
  socket().deps.connection('spent');
  expect(mockConnection).toHaveBeenCalledWith('event', 'B', 'spent');
  mockUser = null;
  await act(() => tree.update(createElement(Probe)));
  expect(socket().stop).toHaveBeenCalledTimes(1);
  expect(mockSockets).toHaveLength(2);
});
