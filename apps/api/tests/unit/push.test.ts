// The push sender (arch:push_token, D-186). The store is an in-memory fake and Expo's push service
// is a fake fetch, so these tests check who gets a push, what it says and carries, how the sends are
// batched, and what a failure does. database.test.ts runs the real store's SQL.
import { randomUUID } from 'node:crypto';

import { beforeEach, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { PushData } from '@momentlens/shared-types';
import type { InviteLookup } from '@momentlens/shared-types';

import { createNotifier, EXPO_BATCH_SIZE, EXPO_PUSH_URL } from '../../src/services/push';
import type { PushEvent, PushRecipient, PushStore } from '../../src/services/push';

const ADMIN = randomUUID();
const GUEST = randomUUID();
const PHOTOGRAPHER = randomUUID();
const QUIET = randomUUID();
const EVENT = randomUUID();

const token = (name: string) => `ExponentPushToken[${name}]`;

interface Member extends PushRecipient {
  role: 'admin' | 'guest' | 'photographer';
}

class FakePushStore implements PushStore {
  event_: PushEvent | null = { name: 'Mehndi Night', deleted: false };
  invites = new Map<string, string>([['invite-token', EVENT]]);
  names = new Map<string, string>([[GUEST, 'Sana Khan']]);
  members: Member[] = [];
  deleted: string[][] = [];
  failWith: Error | null = null;

  event(eventId: string): Promise<PushEvent | null> {
    if (this.failWith) return Promise.reject(this.failWith);
    return Promise.resolve(eventId === EVENT ? this.event_ : null);
  }

  eventForInvite(lookup: InviteLookup): Promise<string | null> {
    const key = 'token' in lookup ? lookup.token : lookup.code;
    return Promise.resolve(this.invites.get(key) ?? null);
  }

  fullName(userId: string): Promise<string | null> {
    return Promise.resolve(this.names.get(userId) ?? null);
  }

  recipients(userIds: string[]): Promise<PushRecipient[]> {
    return Promise.resolve(this.members.filter((m) => userIds.includes(m.userId)).map(strip));
  }

  admins(eventId: string): Promise<PushRecipient[]> {
    return Promise.resolve(
      eventId === EVENT ? this.members.filter((m) => m.role === 'admin').map(strip) : [],
    );
  }

  activeMembers(
    eventId: string,
    { photographers = true }: { photographers?: boolean } = {},
  ): Promise<PushRecipient[]> {
    return Promise.resolve(
      eventId === EVENT
        ? this.members.filter((m) => photographers || m.role !== 'photographer').map(strip)
        : [],
    );
  }

  deleteTokens(tokens: string[]): Promise<void> {
    this.deleted.push(tokens);
    return Promise.resolve();
  }
}

function strip(m: Member): PushRecipient {
  return {
    userId: m.userId,
    token: m.token,
    notifyApproval: m.notifyApproval,
    notifyAlbum: m.notifyAlbum,
  };
}

function member(
  userId: string,
  role: Member['role'],
  name: string,
  flags: { notifyApproval?: boolean; notifyAlbum?: boolean } = {},
): Member {
  return {
    userId,
    role,
    token: token(name),
    notifyApproval: flags.notifyApproval ?? true,
    notifyAlbum: flags.notifyAlbum ?? true,
  };
}

interface ExpoMessage {
  to: string;
  title: string;
  body: string;
  data: unknown;
  channelId: string;
}

// Expo's push service. Each request's tickets answer in the order of its messages. `ticket` picks
// each one, and `fail` makes the whole request fail.
let requests: ExpoMessage[][];
let ticket: (message: ExpoMessage) => unknown;
let fail: (() => Promise<Response>) | null;
let store: FakePushStore;

const fakeFetch: typeof fetch = (input, init) => {
  expect(input).toBe(EXPO_PUSH_URL);
  expect(init?.method).toBe('POST');
  const messages = JSON.parse(init?.body as string) as ExpoMessage[];
  requests.push(messages);
  if (fail) return fail();
  return Promise.resolve(
    new Response(JSON.stringify({ data: messages.map((m) => ticket(m)) }), { status: 200 }),
  );
};

function notifier() {
  return createNotifier({ store, logger: pino({ level: 'silent' }), fetch: fakeFetch });
}

const sent = () => requests.flat();
const sentTo = () =>
  sent()
    .map((m) => m.to)
    .sort();

beforeEach(() => {
  requests = [];
  ticket = () => ({ status: 'ok', id: randomUUID() });
  fail = null;
  store = new FakePushStore();
  store.members = [
    member(ADMIN, 'admin', 'admin'),
    member(GUEST, 'guest', 'guest'),
    member(PHOTOGRAPHER, 'photographer', 'photographer'),
    member(QUIET, 'guest', 'quiet', { notifyApproval: false, notifyAlbum: false }),
  ];
});

describe('album lifecycle', () => {
  it('sends every active member but the Admin who acted, on the album channel', async () => {
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(sentTo()).toEqual([token('guest'), token('photographer')].sort());
    for (const message of sent()) {
      expect(message.channelId).toBe('album_lifecycle');
      expect(message.title).toBe('Album open');
      expect(message.body).toBe('Mehndi Night');
    }
  });

  it('carries the kind, the event and each recipient as the data, never another account', async () => {
    await notifier().albumChanged(EVENT, ADMIN, false);
    const byToken = new Map(sent().map((m) => [m.to, PushData.parse(m.data)]));
    expect(byToken.get(token('guest'))).toEqual({
      kind: 'album_closed',
      eventId: EVENT,
      userId: GUEST,
    });
    expect(byToken.get(token('photographer'))?.userId).toBe(PHOTOGRAPHER);
    expect(sent()[0]?.title).toBe('Album closed');
  });

  it('sends nothing to a member with Album Lifecycle off, though Approval Alerts are on', async () => {
    store.members = [
      member(ADMIN, 'admin', 'admin'),
      member(GUEST, 'guest', 'guest', { notifyAlbum: false }),
    ];
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(requests).toEqual([]);
  });

  it('sends nothing for a deleted event', async () => {
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(requests).toEqual([]);
  });

  it('sends nothing for an event that does not exist', async () => {
    await notifier().albumChanged(randomUUID(), ADMIN, true);
    expect(requests).toEqual([]);
  });

  it('sends to every phone a member holds', async () => {
    store.members.push({ ...member(GUEST, 'guest', 'guest-tablet') });
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(sentTo()).toEqual([token('guest'), token('guest-tablet'), token('photographer')].sort());
  });

  it('tells every active member but the Admin that the event was archived', async () => {
    await notifier().eventArchived(EVENT, ADMIN);
    expect(sentTo()).toEqual([token('guest'), token('photographer')].sort());
    expect(sent()[0]).toMatchObject({
      title: 'Event archived',
      body: 'Mehndi Night',
      channelId: 'album_lifecycle',
    });
    expect(PushData.parse(sent()[0]?.data).kind).toBe('event_archived');
  });

  it('sends no archive push for a deleted event', async () => {
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().eventArchived(EVENT, ADMIN);
    expect(requests).toEqual([]);
  });

  // The delete's send site runs after deleted_at is set, so the event it reads is always deleted.
  // The delete push is the one kind that check lets through (D-185).
  it('tells every active Guest that the deleted event was deleted, and no Photographer', async () => {
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().eventDeleted(EVENT, ADMIN);
    expect(sent()).toEqual([
      {
        to: token('guest'),
        title: 'Event deleted',
        body: 'Mehndi Night. You have 14 days to save its photos.',
        data: { kind: 'event_deleted', eventId: EVENT, userId: GUEST },
        channelId: 'album_lifecycle',
        sound: 'default',
        priority: 'high',
      },
    ]);
  });

  it('lets only the delete push past the deleted-event check', async () => {
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().albumChanged(EVENT, ADMIN, false);
    await notifier().eventArchived(EVENT, ADMIN);
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', [GUEST]);
    expect(requests).toEqual([]);
  });

  it('sends no delete push to a Guest who switched Album Lifecycle off', async () => {
    store.event_ = { name: 'Mehndi Night', deleted: true };
    store.members = store.members.map((m) =>
      m.userId === GUEST ? { ...m, notifyAlbum: false } : m,
    );
    await notifier().eventDeleted(EVENT, ADMIN);
    expect(requests).toEqual([]);
  });
});

describe('approval alerts', () => {
  it("alerts the event's Admin to a new request, naming the requester and the event", async () => {
    await notifier().joinRequested({ token: 'invite-token' }, GUEST);
    expect(sent()).toEqual([
      {
        to: token('admin'),
        title: 'New join request',
        body: 'Sana Khan asked to join Mehndi Night',
        data: { kind: 'join_requested', eventId: EVENT, userId: ADMIN },
        channelId: 'approval_alerts',
        sound: 'default',
        priority: 'high',
      },
    ]);
  });

  it('sends the Admin nothing for a request when their Approval Alerts are off', async () => {
    store.members = [member(ADMIN, 'admin', 'admin', { notifyApproval: false })];
    await notifier().joinRequested({ token: 'invite-token' }, GUEST);
    expect(requests).toEqual([]);
  });

  it('sends nothing for a request through an invite it cannot find, or to a deleted event', async () => {
    await notifier().joinRequested({ code: 'ZZZZZZ' }, GUEST);
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().joinRequested({ token: 'invite-token' }, GUEST);
    expect(requests).toEqual([]);
  });

  it('tells each approved person, and only them, that they are in', async () => {
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', [GUEST, PHOTOGRAPHER]);
    expect(sentTo()).toEqual([token('guest'), token('photographer')].sort());
    for (const message of sent()) {
      expect(message.title).toBe("You're in");
      expect(message.body).toBe('Mehndi Night approved your request');
      expect(message.channelId).toBe('approval_alerts');
      expect(PushData.parse(message.data).kind).toBe('request_approved');
    }
  });

  it('tells a rejected person, with the rejected kind', async () => {
    await notifier().requestsDecided(EVENT, ADMIN, 'rejected', [GUEST]);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]?.title).toBe('Request declined');
    expect(PushData.parse(sent()[0]?.data)).toEqual({
      kind: 'request_rejected',
      eventId: EVENT,
      userId: GUEST,
    });
  });

  it('never sends the person who acted, even when the list names them', async () => {
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', [ADMIN, GUEST]);
    expect(sentTo()).toEqual([token('guest')]);
  });

  it('sends nothing to an approved person with Approval Alerts off, though Album Lifecycle is on', async () => {
    store.members = [member(GUEST, 'guest', 'guest', { notifyApproval: false })];
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', [GUEST]);
    expect(requests).toEqual([]);
  });

  it('makes no request at all for an empty list or a deleted event', async () => {
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', []);
    store.event_ = { name: 'Mehndi Night', deleted: true };
    await notifier().requestsDecided(EVENT, ADMIN, 'approved', [GUEST]);
    expect(requests).toEqual([]);
  });
});

describe('delivery', () => {
  it(`sends at most ${EXPO_BATCH_SIZE} messages a request`, async () => {
    store.members = [
      member(ADMIN, 'admin', 'admin'),
      ...Array.from({ length: 2 * EXPO_BATCH_SIZE + 1 }, (_, i) =>
        member(randomUUID(), 'guest', `guest-${i}`),
      ),
    ];
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(requests.map((r) => r.length)).toEqual([EXPO_BATCH_SIZE, EXPO_BATCH_SIZE, 1]);
    expect(new Set(sentTo()).size).toBe(2 * EXPO_BATCH_SIZE + 1);
  });

  it('deletes a token Expo answers DeviceNotRegistered for, even beside a ticket with null error fields', async () => {
    ticket = (m) =>
      m.to === token('guest')
        ? {
            status: 'error',
            message: 'not a registered push notification recipient',
            details: { error: 'DeviceNotRegistered', expoPushToken: m.to },
          }
        : m.to === token('photographer')
          ? { status: 'error', message: null, details: null }
          : { status: 'ok', id: randomUUID() };
    await notifier().albumChanged(EVENT, ADMIN, true);
    expect(store.deleted).toEqual([[token('guest')]]);
  });

  it('never throws when Expo fails, answers garbage or the store fails', async () => {
    fail = () => Promise.reject(new Error('network down'));
    await expect(notifier().albumChanged(EVENT, ADMIN, true)).resolves.toBeUndefined();
    fail = () => Promise.resolve(new Response('Bad gateway', { status: 502 }));
    await expect(notifier().albumChanged(EVENT, ADMIN, true)).resolves.toBeUndefined();
    fail = () => Promise.resolve(new Response('{"data":"nope"}', { status: 200 }));
    await expect(notifier().albumChanged(EVENT, ADMIN, true)).resolves.toBeUndefined();
    expect(store.deleted).toEqual([]);
    store.failWith = new Error('database down');
    await expect(notifier().albumChanged(EVENT, ADMIN, true)).resolves.toBeUndefined();
    await expect(
      notifier().requestsDecided(EVENT, ADMIN, 'approved', [GUEST]),
    ).resolves.toBeUndefined();
  });
});
