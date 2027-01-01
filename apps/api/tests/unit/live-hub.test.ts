// Who hears what on the live connections, and what closes them (D-192, D-223, root invariants 3 and
// 4). live.test.ts checks the same over real sockets; these are the cases a socket cannot time.
import { describe, expect, it, jest } from '@jest/globals';
import { pino } from 'pino';

import { LIVE_CLOSE } from '@momentlens/shared-types';
import type { MembershipRole } from '@momentlens/shared-types';

import {
  createHub,
  MAX_LONGEST_WAIT_MS,
  MAX_SOCKETS_PER_ACCOUNT,
  MAX_UNSENT_BYTES,
} from '../../src/live/hub';
import type { FindStandings, Hub, LiveSocket, Standing } from '../../src/live/hub';
import { createListener } from '../../src/live/listen';
import type { LiveNotice } from '../../src/live/listen';
import type { Sql } from '../../src/db/sql';

const logger = pino({ level: 'silent' });
const EVENT = 'event-1';
const photo = (uploaderId: string, changeNumber = 1): LiveNotice => ({
  kind: 'media',
  eventId: EVENT,
  uploaderId,
  changeNumber,
});
const membership = (userId: string): LiveNotice => ({ kind: 'membership', eventId: EVENT, userId });

class FakeSocket implements LiveSocket {
  bufferedAmount = 0;
  heard: unknown[] = [];
  closedWith: number | 'terminated' | null = null;
  send(message: string) {
    this.heard.push(JSON.parse(message));
  }
  close(code: number) {
    this.closedWith = code;
  }
  terminate() {
    this.closedWith = 'terminated';
  }
}

const noStandings: FindStandings = () => Promise.reject(new Error('no recheck in this test'));
const hubWith = (findStandings = noStandings) => createHub({ logger, findStandings });

async function connect(hub: Hub, userId: string, role: MembershipRole = 'guest') {
  const socket = new FakeSocket();
  const place = hub.join({ eventId: EVENT, userId });
  await place.check(() => Promise.resolve(role));
  place.open(socket);
  return socket;
}

// A promise to answer later, for a check that something happens in the middle of.
function later<T>() {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('connecting', () => {
  it('reads the membership again when it changes during the check', async () => {
    const hub = hubWith();
    const place = hub.join({ eventId: EVENT, userId: 'g' });
    const first = later<MembershipRole>();
    const readRole = jest
      .fn<() => Promise<MembershipRole>>()
      .mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error('removed'));
    const checking = place.check(readRole);
    hub.receive(membership('g'));
    first.resolve('guest');
    await expect(checking).rejects.toThrow('removed');
    expect(readRole).toHaveBeenCalledTimes(2);
  });

  it('closes a connection whose membership changed between the check and the opening', async () => {
    const hub = hubWith();
    const place = hub.join({ eventId: EVENT, userId: 'g' });
    await place.check(() => Promise.resolve('guest'));
    hub.receive(membership('g'));
    const socket = new FakeSocket();
    place.open(socket);
    hub.receive(photo('a'));
    expect(socket).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
  });

  it('sends what arrived during the check, and only what the role may hear (D-08)', async () => {
    const hub = hubWith();
    const place = hub.join({ eventId: EVENT, userId: 'p' });
    const role = later<MembershipRole>();
    const checking = place.check(() => role.promise);
    hub.receive(photo('someone else', 1));
    hub.receive(photo('p', 2));
    role.resolve('photographer');
    await checking;
    const socket = new FakeSocket();
    place.open(socket);
    expect(socket.heard).toEqual([{ type: 'changes', changeNumber: 2, longestWaitMs: 2 }]);
  });
});

// One photo makes every phone in the event ask the API, so each waits a random part of this (D-227).
describe('the longest wait', () => {
  const heardWait = (socket: FakeSocket) =>
    (socket.heard.at(-1) as { longestWaitMs: number }).longestWaitMs;
  async function connectMany(hub: Hub, count: number) {
    const sockets: FakeSocket[] = [];
    for (let i = 0; i < count; i += 1) sockets.push(await connect(hub, `guest-${i}`));
    return sockets;
  }

  it.each([
    [1, 2],
    [150, 300],
    [1000, 2000],
    [1500, 3000],
    [1600, 3000],
  ])('with %i phones open is %i ms, the same for each', async (count, wait) => {
    const hub = hubWith();
    const sockets = await connectMany(hub, count);
    hub.receive(photo('guest-0'));
    expect(new Set(sockets.map(heardWait))).toEqual(new Set([wait]));
    expect(wait).toBeLessThanOrEqual(MAX_LONGEST_WAIT_MS);
  });

  it("counts neither another event's phones, nor one still being checked, nor one that left", async () => {
    const hub = hubWith();
    const [first] = await connectMany(hub, 2);
    const elsewhere = hub.join({ eventId: 'event-2', userId: 'x' });
    await elsewhere.check(() => Promise.resolve('guest'));
    elsewhere.open(new FakeSocket());
    hub.join({ eventId: EVENT, userId: 'checking' });
    hub.receive(photo('a', 1));
    expect(heardWait(first!)).toBe(4);
    hub.receive(membership('guest-1'));
    hub.receive(photo('a', 2));
    expect(heardWait(first!)).toBe(2);
  });

  it('is the same for everyone when a phone is cut off partway through a photo', async () => {
    const hub = hubWith();
    const sockets = await connectMany(hub, 3);
    sockets[0]!.bufferedAmount = MAX_UNSENT_BYTES + 1;
    hub.receive(photo('a'));
    expect(sockets.map(heardWait)).toEqual([6, 6, 6]);
  });
});

describe('limits', () => {
  it("closes an account's oldest connection past the limit, and nobody else's", async () => {
    const hub = hubWith();
    const other = await connect(hub, 'other');
    const own: FakeSocket[] = [];
    for (let i = 0; i < MAX_SOCKETS_PER_ACCOUNT; i += 1) own.push(await connect(hub, 'g'));
    expect(own.map((socket) => socket.closedWith)).toEqual(own.map(() => null));
    const newest = await connect(hub, 'g');
    expect(own.map((socket) => socket.closedWith)).toEqual(
      own.map((_, i) => (i === 0 ? LIVE_CLOSE.tooManySockets : null)),
    );
    expect([newest.closedWith, other.closedWith]).toEqual([null, null]);
  });

  it('cuts off a phone that stopped reading, and keeps one at the limit', async () => {
    const hub = hubWith();
    const [stuck, slow] = [await connect(hub, 'a'), await connect(hub, 'b')];
    stuck.bufferedAmount = MAX_UNSENT_BYTES + 1;
    slow.bufferedAmount = MAX_UNSENT_BYTES;
    hub.receive(photo('c', 1));
    hub.receive(photo('c', 2));
    expect(stuck.closedWith).toBe('terminated');
    expect(stuck.heard).toHaveLength(1);
    expect(slow.closedWith).toBeNull();
    expect(slow.heard).toHaveLength(2);
  });
});

describe('after the link to Postgres returns', () => {
  it('closes whoever lost access, and tells the rest to catch up', async () => {
    const standing: Record<string, Standing> = {
      stays: 'guest',
      removed: 'not_member',
      deleted: 'event_deleted',
      promoted: 'photographer',
    };
    const hub = hubWith((members) =>
      Promise.resolve(members.map(({ userId }) => standing[userId] ?? 'not_member')),
    );
    const [stays, removed, deleted, promoted] = [
      await connect(hub, 'stays'),
      await connect(hub, 'removed'),
      await connect(hub, 'deleted'),
      await connect(hub, 'promoted'),
    ];
    await hub.recheck();
    expect(stays).toMatchObject({ closedWith: null, heard: [{ type: 'catch_up' }] });
    expect(removed).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
    expect(deleted).toMatchObject({ closedWith: LIVE_CLOSE.eventDeleted, heard: [] });
    expect(promoted).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
  });

  it('sends nothing to anyone until their check is back', async () => {
    const answer = later<Standing[]>();
    const hub = hubWith(() => answer.promise);
    const removed = await connect(hub, 'g');
    const checking = hub.recheck();
    hub.receive(photo('a', 5));
    expect(removed.heard).toEqual([]);
    answer.resolve(['not_member']);
    await checking;
    expect(removed).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
  });

  it('checks each of more than one batch', async () => {
    const batches: number[] = [];
    const hub = hubWith((members) => {
      batches.push(members.length);
      return Promise.resolve(
        members.map(({ userId }) => (userId === 'g1100' ? 'not_member' : 'guest')),
      );
    });
    const sockets: FakeSocket[] = [];
    for (let i = 0; i < 1101; i += 1) sockets.push(await connect(hub, `g${i}`));
    await hub.recheck();
    expect(batches).toEqual([1000, 101]);
    expect(sockets.filter((socket) => socket.heard.length === 1)).toHaveLength(1100);
    expect(sockets[1100]).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
  });

  it('reads again for a phone in the middle of connecting, and tells it to catch up', async () => {
    const hub = hubWith(() => Promise.resolve([]));
    const place = hub.join({ eventId: EVENT, userId: 'g' });
    const first = later<MembershipRole>();
    const readRole = jest
      .fn<() => Promise<MembershipRole>>()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue('guest');
    const checking = place.check(readRole);
    await hub.recheck();
    first.resolve('guest');
    await checking;
    const socket = new FakeSocket();
    place.open(socket);
    expect(readRole).toHaveBeenCalledTimes(2);
    expect(socket.heard).toEqual([{ type: 'catch_up' }]);
  });

  it('keeps nobody connected whom it could not check', async () => {
    const hub = hubWith();
    const socket = await connect(hub, 'g');
    await hub.recheck();
    expect(socket).toMatchObject({ closedWith: LIVE_CLOSE.restarting, heard: [] });
  });

  it('takes the answer of the last run when the link drops twice', async () => {
    const answers = [later<Standing[]>(), later<Standing[]>()];
    const queue = [...answers];
    const hub = hubWith(() => queue.shift()!.promise);
    const socket = await connect(hub, 'g');
    const runs = [hub.recheck(), hub.recheck()];
    // The first run read before the removal, and answers last.
    answers[0]!.resolve(['guest']);
    await runs[0];
    expect(socket.heard).toEqual([]);
    answers[1]!.resolve(['not_member']);
    await runs[1];
    expect(socket).toMatchObject({ closedWith: LIVE_CLOSE.accessChanged, heard: [] });
  });
});

describe('createListener', () => {
  type Heard = (payload: string) => void;
  function fakeListen(failures: number) {
    let left = failures;
    let hear: Heard = () => undefined;
    const listen = jest.fn((_channel: string, onNotify: Heard, onListen: () => void) => {
      if (left > 0) {
        left -= 1;
        return Promise.reject(new Error('Postgres is starting'));
      }
      hear = onNotify;
      onListen();
      return Promise.resolve({});
    });
    return { sql: { listen } as unknown as Sql, listen, hear: (payload: string) => hear(payload) };
  }

  it('tries again when the API starts before Postgres', async () => {
    const { sql, listen } = fakeListen(2);
    await new Promise<void>((resolve) => {
      createListener(sql, logger, { retryMs: 1 })({
        onNotice: () => undefined,
        onListening: resolve,
      });
    });
    expect(listen).toHaveBeenCalledTimes(3);
  });

  it('stops trying, and stops passing notices on', async () => {
    const failing = fakeListen(Infinity);
    createListener(failing.sql, logger, { retryMs: 1 })({
      onNotice: () => undefined,
      onListening: () => undefined,
    })();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(failing.listen).toHaveBeenCalledTimes(1);
  });

  it('passes over a notice it does not understand', () => {
    const { sql, hear } = fakeListen(0);
    const onNotice = jest.fn();
    const stop = createListener(sql, logger)({ onNotice, onListening: () => undefined });
    const id = '2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11';
    for (const payload of ['not json', '{"kind":"test"}', '{"kind":"membership","eventId":"x"}']) {
      hear(payload);
    }
    expect(onNotice).not.toHaveBeenCalled();
    const notice = { kind: 'membership', eventId: id, userId: id };
    hear(JSON.stringify(notice));
    expect(onNotice.mock.calls).toEqual([[notice]]);
    stop();
    hear(JSON.stringify(notice));
    expect(onNotice).toHaveBeenCalledTimes(1);
  });
});
