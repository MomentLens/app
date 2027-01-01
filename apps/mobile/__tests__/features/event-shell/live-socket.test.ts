import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { LIVE_CLOSE } from '@momentlens/shared-types';

import { LiveSocket } from '@/features/event-shell/live-socket';

type Listener = (event: { data?: unknown; code?: number }) => void;

// React Native's WebSocket as the app uses it. `close` reports nothing by itself, because the real
// one says so later, after the server has answered.
class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  closed: number[] = [];
  private listeners = new Map<string, Listener>();
  constructor(
    readonly url: string,
    readonly protocols: unknown,
    readonly options: { headers: Record<string, string> },
  ) {
    FakeWebSocket.all.push(this);
  }
  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, listener);
  }
  close(code: number) {
    this.closed.push(code);
  }
  emit(type: string, event: { data?: unknown; code?: number } = {}) {
    this.listeners.get(type)?.(event);
  }
}

const realWebSocket = globalThis.WebSocket;
const opened: boolean[] = [];
const messages: unknown[] = [];
const spent: (string | undefined)[] = [];
let lost = 0;
let useful = true;
let member = true;
let token: () => Promise<string>;
let live: LiveSocket;

const sockets = () => FakeWebSocket.all;
const last = () => FakeWebSocket.all.at(-1)!;
const settle = () => jest.advanceTimersByTimeAsync(0);
const start = async () => {
  live.start();
  await settle();
};
const drop = async (code: number) => {
  last().emit('close', { code });
  await settle();
};

beforeEach(async () => {
  jest.useFakeTimers();
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  FakeWebSocket.all = [];
  opened.length = 0;
  messages.length = 0;
  spent.length = 0;
  lost = 0;
  useful = true;
  member = true;
  token = async () => 'token';
  live = new LiveSocket({
    connection: async (spentToken) => {
      spent.push(spentToken);
      return { url: 'wss://api/events/event/live', token: await token() };
    },
    useful: () => useful,
    random: () => 0,
    onOpen: (again) => opened.push(again),
    onLost: () => (lost += 1),
    onMessage: (message) => messages.push(message),
    stillMember: async () => member,
  });
});
afterEach(() => {
  live.stop();
  globalThis.WebSocket = realWebSocket;
  jest.useRealTimers();
});

it('connects with the token in a header and never in the address', async () => {
  await start();
  expect(last().url).toBe('wss://api/events/event/live');
  expect(last().options.headers).toEqual({ Authorization: 'Bearer token' });
});

it('reads a message, and takes one it does not know as catch_up', async () => {
  await start();
  last().emit('open');
  last().emit('message', { data: '{"type":"changes","changeNumber":7,"longestWaitMs":0}' });
  // An API from before the wait (D-227).
  last().emit('message', { data: '{"type":"changes","changeNumber":8}' });
  last().emit('message', { data: '{"type":"event"}' });
  last().emit('message', { data: '{"type":"from_a_newer_api"}' });
  last().emit('message', { data: 'not json' });
  last().emit('message', { data: new ArrayBuffer(1) });
  expect(messages).toEqual([
    { type: 'changes', changeNumber: 7, longestWaitMs: 0 },
    { type: 'catch_up' },
    { type: 'event' },
    { type: 'catch_up' },
    { type: 'catch_up' },
    { type: 'catch_up' },
  ]);
});

it('tries again after 1, 2, 5 and then 10 s, and from 1 s once it has opened', async () => {
  await start();
  for (const wait of [1000, 2000, 5000, 10_000, 10_000]) {
    const before = sockets().length;
    await drop(1006);
    await jest.advanceTimersByTimeAsync(wait - 1);
    expect(sockets()).toHaveLength(before);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets()).toHaveLength(before + 1);
  }
  last().emit('open');
  const before = sockets().length;
  await drop(1006);
  await jest.advanceTimersByTimeAsync(1000);
  expect(sockets()).toHaveLength(before + 1);
});

it('says whether changes may have gone by before it opened', async () => {
  await start();
  last().emit('open');
  await drop(1006);
  await jest.advanceTimersByTimeAsync(1000);
  last().emit('open');
  expect(opened).toEqual([false, true]);
  expect(lost).toBe(1);
});

it('counts a first connection that took a second try as one that missed something', async () => {
  await start();
  await drop(1006);
  await jest.advanceTimersByTimeAsync(1000);
  last().emit('open');
  expect(opened).toEqual([true]);
});

it('gives up on a handshake that gets no answer, and closes it if it opens late', async () => {
  await start();
  const first = last();
  await jest.advanceTimersByTimeAsync(15_000);
  expect(lost).toBe(1);
  await jest.advanceTimersByTimeAsync(1000);
  expect(sockets()).toHaveLength(2);
  // Android cannot close a connection that is still opening, so it opens all the same.
  first.closed = [];
  first.emit('open');
  expect(first.closed).toEqual([1000]);
  expect(opened).toEqual([]);
  first.emit('message', { data: '{"type":"event"}' });
  first.emit('close', { code: 1006 });
  expect(messages).toEqual([]);
  expect(lost).toBe(1);
});

it('tries again when there is no token yet, as offline with an expired one', async () => {
  token = () => Promise.reject(new Error('Auth cannot be reached'));
  await start();
  expect(sockets()).toHaveLength(0);
  expect(lost).toBe(1);
  token = async () => 'token';
  await jest.advanceTimersByTimeAsync(1000);
  expect(sockets()).toHaveLength(1);
});

describe('what each close code does', () => {
  beforeEach(async () => {
    await start();
    last().emit('open');
  });

  it('hands back the token that ran out, so a clock that is behind cannot send it again', async () => {
    await drop(LIVE_CLOSE.tokenExpired);
    await jest.advanceTimersByTimeAsync(1000);
    expect(spent).toEqual([undefined, 'token']);
    last().emit('open');
    await drop(1006);
    await jest.advanceTimersByTimeAsync(1000);
    expect(spent.at(-1)).toBeUndefined();
  });

  it('connects again after a role change', async () => {
    await drop(LIVE_CLOSE.accessChanged);
    await jest.advanceTimersByTimeAsync(1000);
    expect(sockets()).toHaveLength(2);
  });

  it('stays away once the member was removed or blocked', async () => {
    member = false;
    await drop(LIVE_CLOSE.accessChanged);
    await jest.advanceTimersByTimeAsync(600_000);
    live.resume();
    await settle();
    expect(sockets()).toHaveLength(1);
  });

  it('never returns to a deleted event', async () => {
    await drop(LIVE_CLOSE.eventDeleted);
    await jest.advanceTimersByTimeAsync(600_000);
    live.resume();
    live.replace();
    await settle();
    expect(sockets()).toHaveLength(1);
  });

  it('waits for the next return to the app when the account holds too many', async () => {
    await drop(LIVE_CLOSE.tooManySockets);
    await jest.advanceTimersByTimeAsync(600_000);
    expect(sockets()).toHaveLength(1);
    live.resume();
    await settle();
    expect(sockets()).toHaveLength(2);
  });

  it('spreads its return over 10 s when the API restarts', async () => {
    live.stop();
    FakeWebSocket.all = [];
    live = new LiveSocket({
      connection: async () => ({ url: 'wss://api', token: 'token' }),
      useful: () => true,
      random: () => 0.5,
      onOpen: () => undefined,
      onLost: () => undefined,
      onMessage: () => undefined,
      stillMember: async () => true,
    });
    await start();
    await drop(LIVE_CLOSE.restarting);
    await jest.advanceTimersByTimeAsync(4999);
    expect(sockets()).toHaveLength(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(sockets()).toHaveLength(2);
  });
});

it('makes no connection while hidden or offline, and one on the return', async () => {
  useful = false;
  await start();
  await jest.advanceTimersByTimeAsync(600_000);
  expect(sockets()).toHaveLength(0);
  expect(lost).toBe(1);
  useful = true;
  live.resume();
  live.resume();
  await settle();
  expect(sockets()).toHaveLength(1);
});

it('replaces a connection that may be dead without anyone having said so', async () => {
  await start();
  const first = last();
  first.emit('open');
  live.resume();
  await settle();
  expect(sockets()).toHaveLength(1);
  live.replace();
  await settle();
  expect(first.closed).toEqual([1000]);
  expect(sockets()).toHaveLength(2);
  // The old one's close, which arrives later, is not the new one's.
  first.emit('close', { code: 1000 });
  await jest.advanceTimersByTimeAsync(10_000);
  expect(sockets()).toHaveLength(2);
  last().emit('open');
  expect(opened).toEqual([false, true]);
});

it('stops for good, also while it waits for a token', async () => {
  let give: (value: string) => void = () => undefined;
  token = () => new Promise((resolve) => (give = resolve));
  live.start();
  await settle();
  live.stop();
  give('token');
  await jest.advanceTimersByTimeAsync(600_000);
  expect(sockets()).toHaveLength(0);
});

it('closes its connection when it stops, and says nothing more', async () => {
  await start();
  last().emit('open');
  live.stop();
  expect(last().closed).toEqual([1000]);
  last().emit('message', { data: '{"type":"event"}' });
  await drop(1000);
  await jest.advanceTimersByTimeAsync(600_000);
  expect(messages).toEqual([]);
  expect(lost).toBe(0);
  expect(sockets()).toHaveLength(1);
});
