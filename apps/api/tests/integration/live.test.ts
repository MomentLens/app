// The live socket's subscribe check over real sockets, on ws under Node and on Bun's own copy of it
// under Bun (D-222, D-223). A human reads what this tests before it merges: who may connect, what
// each role hears, and what closes a connection (root invariants 3 and 4, D-08, D-192).
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { ErrorResponse, LIVE_CLOSE } from '@momentlens/shared-types';
import type { MembershipRole, MembershipStatus } from '@momentlens/shared-types';

import { createApp } from '../../src/app';
import { createKeyFetcher, createServerClient } from '../../src/db/supabase';
import { WAIT_MS_PER_PHONE } from '../../src/live/hub';
import type { Member, Standing } from '../../src/live/hub';
import type { LiveHandlers } from '../../src/live/listen';
import { attachLive } from '../../src/live/upgrade';
import type { Live } from '../../src/live/upgrade';
import { createTokenVerifier } from '../../src/middleware/auth';
import { createApiServer, stopServer } from '../../src/server';
import { testDeps } from '../support/app';
import { createTestKey, signToken, startFakeAuth, userClaims } from '../support/fake-auth';
import type { FakeAuth, TestKey } from '../support/fake-auth';
import { openPhone, refusal } from '../support/live-client';
import type { Phone } from '../support/live-client';

const logger = pino({ level: 'silent' });
const EVENT = randomUUID();
const OTHER_EVENT = randomUUID();
const admin = randomUUID();
const guest = randomUUID();
const subject = randomUUID();
const photographer = randomUUID();
const stranger = randomUUID();

let key: TestKey;
let auth: FakeAuth;
let server: ReturnType<typeof createApiServer>;
let live: Live;
let port: number;
let handlers: LiveHandlers;
let phones: Phone[];
let members: Map<string, { role: MembershipRole; status: MembershipStatus }>;
let deleted: Set<string>;
// Runs after a membership is read and before the API has the answer.
let duringCheck: () => void;

const at = (eventId: string, userId: string) => `${eventId} ${userId}`;
const standingOf = ({ eventId, userId }: Member): Standing => {
  if (deleted.has(eventId)) return 'event_deleted';
  const found = members.get(at(eventId, userId));
  return found?.status === 'active' ? found.role : 'not_member';
};
const token = (userId: string, claims = {}) => signToken(key, userClaims(userId, claims));
const path = (eventId: string = EVENT) => `/events/${eventId}/live`;

async function open(userId: string, eventId: string = EVENT, claims = {}): Promise<Phone> {
  const phone = await openPhone(port, path(eventId), await token(userId, claims));
  phones.push(phone);
  return phone;
}

async function refused(userId: string, url = path()) {
  const { status, body } = await refusal(port, url, {
    Authorization: `Bearer ${await token(userId)}`,
  });
  return [status, ErrorResponse.parse(JSON.parse(body)).error.code];
}

const photo = (uploaderId: string, changeNumber = 7, eventId = EVENT) =>
  handlers.onNotice({ kind: 'media', eventId, uploaderId, changeNumber });
const moved = (userId: string, eventId = EVENT) =>
  handlers.onNotice({ kind: 'membership', eventId, userId });
// What a phone hears about a photo while `phonesOpen` phones are open in its event.
const changes = (phonesOpen: number, changeNumber = 7) =>
  JSON.stringify({
    type: 'changes',
    changeNumber,
    longestWaitMs: phonesOpen * WAIT_MS_PER_PHONE,
  });

async function start(times?: Parameters<typeof attachLive>[2]) {
  const deps = testDeps();
  server = createApiServer(createApp(deps));
  live = attachLive(
    server,
    {
      logger,
      verifyToken: createTokenVerifier(
        createServerClient(auth.url, 'sb_secret_test'),
        createKeyFetcher(auth.url, 'sb_secret_test'),
      ),
      events: {
        ...deps.events,
        findAccess: (eventId, userId) => {
          if (eventId !== EVENT && eventId !== OTHER_EVENT) return Promise.resolve(null);
          const access = {
            deleted: deleted.has(eventId),
            readable: true,
            albumOpen: true,
            membership: members.get(at(eventId, userId)) ?? null,
          };
          duringCheck();
          return Promise.resolve(access);
        },
      },
      findStandings: (asked) => Promise.resolve(asked.map(standingOf)),
      listen: (given) => {
        handlers = given;
        return () => undefined;
      },
    },
    times,
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = (server.address() as AddressInfo).port;
}

async function stop() {
  for (const phone of phones) phone.socket.terminate();
  await live.close();
  server.closeAllConnections();
  server.close();
}

beforeAll(async () => {
  key = await createTestKey();
  auth = await startFakeAuth([key]);
});
afterAll(() => auth.close());

beforeEach(async () => {
  phones = [];
  deleted = new Set();
  duringCheck = () => undefined;
  members = new Map([
    [at(EVENT, admin), { role: 'admin', status: 'active' }],
    [at(EVENT, guest), { role: 'guest', status: 'active' }],
    [at(EVENT, subject), { role: 'guest', status: 'active' }],
    [at(EVENT, photographer), { role: 'photographer', status: 'active' }],
    [at(OTHER_EVENT, stranger), { role: 'admin', status: 'active' }],
  ]);
  await start();
});
afterEach(stop);

describe('who may connect', () => {
  it.each([
    ['no token', () => Promise.resolve(undefined)],
    ['a token that is not a JWT', () => Promise.resolve('Bearer nonsense')],
    [
      'an expired token',
      async () => `Bearer ${await token(guest, { exp: Math.floor(Date.now() / 1000) - 60 })}`,
    ],
    [
      "another project's token",
      async () => `Bearer ${await signToken(await createTestKey(), userClaims(guest))}`,
    ],
    ['a token in no scheme', async () => await token(guest)],
  ])('refuses a caller with %s with 401 no_session', async (_, header) => {
    const Authorization = await header();
    const answer = await refusal(
      port,
      path(),
      Authorization === undefined ? {} : { Authorization },
    );
    expect(answer.status).toBe(401);
    expect(answer.head).toContain('www-authenticate: bearer');
    expect(ErrorResponse.parse(JSON.parse(answer.body)).error.code).toBe('no_session');
  });

  it('takes no token from the address, which is logged', async () => {
    const answer = await refusal(port, `${path()}?access_token=${await token(guest)}`);
    expect(answer.status).toBe(401);
  });

  it('refuses another user, and a member of another event only', async () => {
    await expect(refused(randomUUID())).resolves.toEqual([403, 'not_member']);
    await expect(refused(stranger)).resolves.toEqual([403, 'not_member']);
  });

  it.each(['pending', 'removed', 'blocked'] as const)('refuses a %s member', async (status) => {
    members.set(at(EVENT, guest), { role: 'guest', status });
    await expect(refused(guest)).resolves.toEqual([403, 'not_member']);
  });

  it('refuses everyone in a deleted event, its Admin included (D-185)', async () => {
    deleted.add(EVENT);
    for (const user of [admin, guest, photographer]) {
      await expect(refused(user)).resolves.toEqual([404, 'not_found']);
    }
  });

  it('answers an unknown event, a bad id and another path', async () => {
    await expect(refused(guest, path(randomUUID()))).resolves.toEqual([404, 'not_found']);
    await expect(refused(guest, path('nonsense'))).resolves.toEqual([400, 'invalid_request']);
    await expect(refused(guest, `/events/${EVENT}/changes`)).resolves.toEqual([404, 'not_found']);
  });

  it('answers 500 and names no cause when the membership cannot be read', async () => {
    duringCheck = () => {
      throw new Error('secret cause');
    };
    const answer = await refusal(port, path(), { Authorization: `Bearer ${await token(guest)}` });
    expect(answer.status).toBe(500);
    expect(answer.body).not.toContain('secret cause');
  });

  it('refuses a member removed while the check was running', async () => {
    duringCheck = () => {
      duringCheck = () => undefined;
      members.set(at(EVENT, guest), { role: 'guest', status: 'removed' });
      moved(guest);
    };
    await expect(refused(guest)).resolves.toEqual([403, 'not_member']);
  });

  it('keeps serving every other route', async () => {
    await open(guest);
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    expect(response.status).toBe(200);
  });
});

describe('what each role hears', () => {
  it('sends the Admin and Guests every photo, and a Photographer only their own (D-08)', async () => {
    const [a, g, p] = [await open(admin), await open(guest), await open(photographer)];
    photo(guest, 1);
    photo(photographer, 2);
    photo(admin, 3);
    await Promise.all([a, g, p].map((phone) => phone.settle()));
    expect(a.heard).toEqual([changes(3, 1), changes(3, 2), changes(3, 3)]);
    expect(g.heard).toEqual(a.heard);
    expect(p.heard).toEqual([changes(3, 2)]);
  });

  it('ignores a role or a topic the phone asks for', async () => {
    const url = `${path()}?role=admin&topic=album`;
    const phone = await openPhone(port, url, await token(photographer));
    phones.push(phone);
    photo(guest);
    await phone.settle();
    expect(phone.heard).toEqual([]);
  });

  it('sends a Do Not Publish subject and another Guest the same bytes (root invariant 4)', async () => {
    const [s, g] = [await open(subject), await open(guest)];
    photo(photographer, 1);
    photo(subject, 2);
    handlers.onNotice({ kind: 'event', eventId: EVENT, deleted: false });
    await Promise.all([s.settle(), g.settle()]);
    expect(s.heard).toHaveLength(3);
    expect(s.heard).toEqual(g.heard);
  });

  it("sends nothing about one event to another event's member", async () => {
    const [g, other] = [await open(guest), await open(stranger, OTHER_EVENT)];
    photo(guest);
    moved(stranger);
    await Promise.all([g.settle(), other.settle()]);
    expect(g.heard).toEqual([changes(1)]);
    expect(other.heard).toEqual([]);
  });

  it('tells every role that the event changed (D-161)', async () => {
    const all = [await open(admin), await open(guest), await open(photographer)];
    handlers.onNotice({ kind: 'event', eventId: EVENT, deleted: false });
    await Promise.all(all.map((phone) => phone.settle()));
    for (const phone of all) expect(phone.heard).toEqual(['{"type":"event"}']);
  });

  it('knows the event whatever the case of its id in the path', async () => {
    const phone = await open(guest, EVENT.toUpperCase());
    photo(guest);
    await phone.settle();
    expect(phone.heard).toEqual([changes(1)]);
    moved(guest);
    await expect(phone.closed).resolves.toBe(LIVE_CLOSE.accessChanged);
  });
});

describe('what closes a connection', () => {
  it.each(['removed', 'blocked'] as const)(
    'closes a %s member, who hears no later photo, and nobody else',
    async (status) => {
      const [g, a] = [await open(guest), await open(admin)];
      members.set(at(EVENT, guest), { role: 'guest', status });
      moved(guest);
      photo(admin);
      await expect(g.closed).resolves.toBe(LIVE_CLOSE.accessChanged);
      expect(g.heard).toEqual([]);
      await a.settle();
      expect(a.heard).toEqual([changes(1)]);
      await expect(refused(guest)).resolves.toEqual([403, 'not_member']);
    },
  );

  it('closes on a role change, and the next connection hears by the new role', async () => {
    const before = await open(guest);
    members.set(at(EVENT, guest), { role: 'photographer', status: 'active' });
    moved(guest);
    await expect(before.closed).resolves.toBe(LIVE_CLOSE.accessChanged);
    const after = await open(guest);
    photo(admin);
    await after.settle();
    expect(after.heard).toEqual([]);
  });

  it('closes everyone when the event is deleted', async () => {
    const all = [await open(admin), await open(guest), await open(photographer)];
    deleted.add(EVENT);
    handlers.onNotice({ kind: 'event', eventId: EVENT, deleted: true });
    for (const phone of all) {
      await expect(phone.closed).resolves.toBe(LIVE_CLOSE.eventDeleted);
      expect(phone.heard).toEqual([]);
    }
  });

  it('closes a member removed while the API was not listening, and has the rest catch up', async () => {
    const [g, a] = [await open(guest), await open(admin)];
    members.set(at(EVENT, guest), { role: 'guest', status: 'removed' });
    handlers.onListening();
    photo(admin);
    await expect(g.closed).resolves.toBe(LIVE_CLOSE.accessChanged);
    expect(g.heard).toEqual([]);
    await a.settle();
    expect(a.heard).toEqual(['{"type":"catch_up"}']);
  });

  it('closes when the token it connected with runs out', async () => {
    const phone = await open(guest, EVENT, { exp: Math.floor(Date.now() / 1000) + 2 });
    await phone.settle();
    await expect(phone.closed).resolves.toBe(LIVE_CLOSE.tokenExpired);
  });

  it('cuts off a caller who sends anything', async () => {
    const phone = await open(guest);
    phone.socket.send('{"subscribe":"album"}');
    await expect(phone.closed).resolves.toBe(1006);
  });
});

it('cuts off a phone that stopped answering, and keeps one that answers', async () => {
  await stop();
  await start({ pingMs: 60 });
  const [gone, here] = [await open(guest), await open(admin)];
  // The phone's network went away: nothing more is read, and no close is sent.
  gone.socket.pause();
  let closes = 0;
  void here.closed.then(() => (closes += 1));
  await new Promise((resolve) => setTimeout(resolve, 400));
  photo(admin);
  await here.settle();
  expect([closes, here.heard]).toEqual([0, [changes(1)]]);
  gone.socket.resume();
  await expect(gone.closed).resolves.toBe(1006);
  expect(gone.heard).toEqual([]);
});

describe('stopping the API', () => {
  it('closes every connection first, so the stop does not wait on them', async () => {
    const phone = await open(guest);
    const stopping = stopServer(server, () => Promise.resolve(), {
      logger,
      closeLive: () => live.close(),
      timeoutMs: 4000,
    });
    await expect(phone.closed).resolves.toBe(LIVE_CLOSE.restarting);
    await expect(stopping).resolves.toBe(true);
  });

  it('cuts off a phone that does not answer the close', async () => {
    await stop();
    await start({ closeWaitMs: 100 });
    const phone = await open(guest);
    phone.socket.pause();
    await expect(
      stopServer(server, () => Promise.resolve(), {
        logger,
        closeLive: () => live.close(),
        timeoutMs: 4000,
      }),
    ).resolves.toBe(true);
  });
});
