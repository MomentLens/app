// GET /events/{eventId}/changes, the album's change feed (D-216). The event store is in memory, and
// the change store is the real one over a fake SQL call, so these tests read what the API passes to
// list_changes. rls/changes.ts tests the function itself, which decides whose photos an answer holds.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import { ErrorResponse, ListChangesResponse, MAX_CHANGES } from '@momentlens/shared-types';
import type { MembershipRole, MembershipStatus } from '@momentlens/shared-types';

import { createChangeStore } from '../../src/services/changes';
import type { EventStore } from '../../src/services/events';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';
import { fakeReadable } from '../support/deleted-window';
import { fakeSql } from '../support/fake-sql';

const WHO = [
  'admin',
  'guest',
  'photographer',
  'pending',
  'blocked',
  'removed',
  'outsider',
] as const;
type Who = (typeof WHO)[number];
const ids = Object.fromEntries(WHO.map((who) => [who, randomUUID()])) as Record<Who, string>;

const EVENT = randomUUID();
// Every caller but the outsider is a member of EVENT. The outsider is this one's Admin.
const OTHER_EVENT = randomUUID();
const SUB_EVENT = randomUUID();
const PHOTO = randomUUID();
const GONE = randomUUID();

interface FakeEvent {
  deleted: boolean;
  // Deleted, and inside the 14-day window (D-185).
  windowOpen: boolean;
  members: Map<string, { role: MembershipRole; status: MembershipStatus }>;
}

let fakeEvents: Map<string, FakeEvent>;
let calls: { name: string; params: Record<string, unknown> }[];
let answer: Record<string, unknown>;
let app: RunningApp;

const events: EventStore = {
  ...testDeps().events,
  findAccess: (eventId, userId) => {
    const event = fakeEvents.get(eventId);
    if (event === undefined) return Promise.resolve(null);
    const membership = event.members.get(userId) ?? null;
    return Promise.resolve({
      deleted: event.deleted,
      readable: fakeReadable(event, membership?.role),
      albumOpen: true,
      membership,
    });
  },
};

beforeAll(async () => {
  app = await startApp(
    testDeps({
      verifyToken: (token) => Promise.resolve(token in ids ? { id: ids[token as Who] } : null),
      events,
      changes: createChangeStore(
        fakeSql((name, params) => {
          calls.push({ name, params });
          return Promise.resolve({ data: answer, error: null });
        }),
      ),
    }),
  );
});

afterAll(async () => {
  await app.close();
});

const row = {
  id: PHOTO,
  sub_event_id: SUB_EVENT,
  captured_at: '2026-12-10T14:00:00.123456+00:00',
  uploader_user_id: ids.guest,
  uploader_name: 'Guest Uploader',
  uploader_role: 'guest',
  width: 4000,
  height: 3000,
  variant_version: 2,
};

beforeEach(() => {
  calls = [];
  answer = {
    change_number: 9,
    reset: false,
    changed: [row],
    removed: [GONE],
    section_counts: [{ sub_event_id: SUB_EVENT, count: 3 }],
  };
  fakeEvents = new Map([
    [
      EVENT,
      {
        deleted: false,
        windowOpen: false,
        members: new Map([
          [ids.admin, { role: 'admin', status: 'active' }],
          [ids.guest, { role: 'guest', status: 'active' }],
          [ids.photographer, { role: 'photographer', status: 'active' }],
          [ids.pending, { role: 'guest', status: 'pending' }],
          [ids.blocked, { role: 'guest', status: 'blocked' }],
          [ids.removed, { role: 'guest', status: 'removed' }],
        ]),
      },
    ],
    [
      OTHER_EVENT,
      {
        deleted: false,
        windowOpen: false,
        members: new Map([[ids.outsider, { role: 'admin', status: 'active' }]]),
      },
    ],
  ]);
});

function get(who: Who | null, query = '?since=4', eventId: string = EVENT): Promise<Response> {
  return fetch(`${app.baseUrl}/events/${eventId}/changes${query}`, {
    headers: who === null ? {} : { Authorization: `Bearer ${who}` },
  });
}

async function expectRefusal(response: Response, status: number, code: string): Promise<void> {
  expect(response.status).toBe(status);
  expect(ErrorResponse.parse(await response.json()).error.code).toBe(code);
  // A refused caller's request never reaches list_changes.
  expect(calls).toEqual([]);
}

describe('who GET /events/:eventId/changes refuses', () => {
  it('refuses a caller with no session with 401 no_session', async () => {
    await expectRefusal(await get(null), 401, 'no_session');
  });

  it.each(['pending', 'blocked', 'removed', 'outsider'] as const)(
    'refuses the %s caller with 403 not_member',
    async (who) => {
      await expectRefusal(await get(who), 403, 'not_member');
    },
  );

  it('refuses an Admin asking for another event with 403 not_member', async () => {
    await expectRefusal(await get('admin', '?since=0', OTHER_EVENT), 403, 'not_member');
  });

  it('refuses an unknown event with 404 not_found', async () => {
    await expectRefusal(await get('guest', '?since=0', randomUUID()), 404, 'not_found');
  });

  it('refuses a Photographer of a deleted event with 404, its window open included', async () => {
    Object.assign(fakeEvents.get(EVENT)!, { deleted: true, windowOpen: true });
    await expectRefusal(await get('photographer'), 404, 'not_found');
  });

  it.each(['guest', 'admin', 'removed'] as const)(
    'refuses the %s caller of a deleted event on day 15 with 404',
    async (who) => {
      Object.assign(fakeEvents.get(EVENT)!, { deleted: true, windowOpen: false });
      await expectRefusal(await get(who), 404, 'not_found');
    },
  );

  it.each([
    '?since=-1',
    '?since=1.5',
    '?since=abc',
    '?since=',
    '?since=1e3',
    '?since=1&since=2',
    // Above the largest whole number JavaScript holds exactly.
    '?since=9007199254740993',
    '?since=99999999999999999999',
    '?since=1&viewerId=x',
    '?role=admin',
  ])('refuses %s with 400 invalid_request', async (query) => {
    await expectRefusal(await get('guest', query), 400, 'invalid_request');
  });

  it('refuses an event id that is not a uuid with 400', async () => {
    await expectRefusal(await get('guest', '', 'not-a-uuid'), 400, 'invalid_request');
  });
});

describe('what GET /events/:eventId/changes answers', () => {
  // list_changes gives a Photographer only their own photos because of these two arguments (D-08).
  it.each(['admin', 'guest', 'photographer'] as const)(
    "passes the session's user and their stored role for the %s",
    async (who) => {
      const response = await get(who);
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(calls).toEqual([
        {
          name: 'list_changes',
          params: {
            p_event_id: EVENT,
            p_viewer_id: ids[who],
            p_role: who,
            p_since: 4,
            p_limit: MAX_CHANGES,
          },
        },
      ]);
    },
  );

  it.each(['admin', 'guest'] as const)(
    'answers the %s of a deleted event inside its window',
    async (who) => {
      Object.assign(fakeEvents.get(EVENT)!, { deleted: true, windowOpen: true });
      expect((await get(who)).status).toBe(200);
    },
  );

  it('answers whole album items, removed ids and counts, and nothing else a row holds', async () => {
    // Fields the feed must never pass on, whatever the function returns (root invariants 3 and 4).
    answer.changed = [
      { ...row, thumbhash: 'abc', own_variant: true, public_key: 'k', matched_subject_id: GONE },
    ];
    // toEqual on the raw body, because parsing with the contract would drop an extra key.
    expect(await (await get('guest')).json()).toEqual({
      changeNumber: 9,
      reset: false,
      changed: [
        {
          id: PHOTO,
          subEventId: SUB_EVENT,
          capturedAt: '2026-12-10T14:00:00.123Z',
          uploaderUserId: ids.guest,
          uploaderName: 'Guest Uploader',
          uploaderRole: 'guest',
          width: 4000,
          height: 3000,
          variantVersion: 2,
        },
      ],
      removed: [GONE],
      sectionCounts: [{ subEventId: SUB_EVENT, count: 3 }],
    });
  });

  it('asks with a null since when it is left out, and keeps 0 as a number', async () => {
    answer = { change_number: 9, reset: false, changed: [], removed: [], section_counts: null };
    const body = ListChangesResponse.parse(await (await get('photographer', '')).json());
    expect(body).toEqual({
      changeNumber: 9,
      reset: false,
      changed: [],
      removed: [],
      sectionCounts: null,
    });
    await get('guest', '?since=0');
    expect(calls.map((call) => call.params.p_since)).toEqual([null, 0]);
  });

  it('passes a reset on', async () => {
    answer = { change_number: 2, reset: true, changed: [], removed: [], section_counts: null };
    const body = ListChangesResponse.parse(await (await get('guest')).json());
    expect(body).toMatchObject({ changeNumber: 2, reset: true, changed: [], removed: [] });
  });

  it('answers 500, not a bad body, when the function returns a row the contract rejects', async () => {
    answer.changed = [{ ...row, uploader_name: null }];
    const response = await get('guest');
    expect(response.status).toBe(500);
    expect(ErrorResponse.parse(await response.json()).error.code).toBe('internal_error');
  });
});
