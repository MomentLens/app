// GET /events/{eventId}/media and GET /events/{eventId}/media/uploaders (D-147, D-148, spec §2.5.2, §4.9),
// and the person and cluster filters S-23 adds to the album (D-176).
// In-memory fakes for event store and album store.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { ErrorResponse, ListAlbumResponse, ListUploadersResponse } from '@momentlens/shared-types';
import type { MembershipRole, MembershipStatus } from '@momentlens/shared-types';

import type { VerifyToken } from '../../src/middleware/auth';
import type { EventStore, MemberAccess } from '../../src/services/events';
import type {
  AlbumCursor,
  AlbumMediaRow,
  AlbumQueryOptions,
  AlbumQueryResult,
  AlbumStore,
  UploaderRecord,
} from '../../src/services/album';
import { startApp, testDeps } from '../support/app';
import { fakeReadable } from '../support/deleted-window';
import type { RunningApp } from '../support/app';

const ADMIN = randomUUID();
const GUEST = randomUUID();
const PHOTOGRAPHER = randomUUID();
const PENDING = randomUUID();
const BLOCKED = randomUUID();
const REMOVED = randomUUID();
const OUTSIDER = randomUUID();

const tokens = new Map([
  ['token-admin', ADMIN],
  ['token-guest', GUEST],
  ['token-photographer', PHOTOGRAPHER],
  ['token-pending', PENDING],
  ['token-blocked', BLOCKED],
  ['token-removed', REMOVED],
  ['token-outsider', OUTSIDER],
]);

const verifyToken: VerifyToken = (token) => {
  const id = tokens.get(token);
  return Promise.resolve(id === undefined ? null : { id });
};

const NOT_MEMBERS = [
  ['a pending member', 'token-pending'],
  ['a blocked member', 'token-blocked'],
  ['a removed member', 'token-removed'],
  ['someone with no membership', 'token-outsider'],
] as const;

interface FakeEvent {
  deleted: boolean;
  // Deleted, and inside the 14-day window (D-185).
  windowOpen?: boolean;
  albumOpen: boolean;
  members: Map<string, { role: MembershipRole; status: MembershipStatus }>;
}

class FakeEvents implements EventStore {
  readonly events = new Map<string, FakeEvent>();

  create = () => Promise.reject(new Error('not used here'));
  listForMember = () => Promise.reject(new Error('not used here'));
  listJoinRequests = () => Promise.reject(new Error('not used here'));
  findForCaller = () => Promise.reject(new Error('not used here'));
  setCover = () => Promise.reject(new Error('not used here'));
  settings = () => Promise.reject(new Error('not used here'));
  updateSettings = () => Promise.reject(new Error('not used here'));
  albumStatus = () => Promise.reject(new Error('not used here'));
  setAlbum = () => Promise.reject(new Error('not used here'));
  markViewed = () => Promise.reject(new Error('not used here'));
  activateDoNotPublish = () => Promise.reject(new Error('not used here'));
  markDeleted = () => Promise.reject(new Error('not used here'));
  markArchived = () => Promise.reject(new Error('not used here'));

  findAccess(eventId: string, userId: string): Promise<MemberAccess | null> {
    const event = this.events.get(eventId);
    if (event === undefined) return Promise.resolve(null);
    return Promise.resolve({
      deleted: event.deleted,
      readable: fakeReadable(event, event.members.get(userId)?.role),
      albumOpen: event.albumOpen,
      membership: event.members.get(userId) ?? null,
    });
  }
}

class FakeAlbumStore implements AlbumStore {
  rows: (AlbumMediaRow & {
    eventId: string;
    uploadedAt: string | null;
    processedAt: string | null;
    deletedAt: string | null;
  })[] = [];

  uploadersList: UploaderRecord[] = [];

  changeNumber = 41;

  // The cursor each query received, in order, so a test can read what the API decoded.
  cursors: (AlbumCursor | undefined)[] = [];

  // Every query's options, in order, so a test can read the viewer and filters the API passed.
  queries: AlbumQueryOptions[] = [];

  query(eventId: string, options: AlbumQueryOptions): Promise<AlbumQueryResult> {
    this.cursors.push(options.cursor);
    this.queries.push(options);
    // Filter only published, non-deleted rows for this event
    const visible = this.rows.filter(
      (r) =>
        r.eventId === eventId &&
        r.uploadedAt !== null &&
        r.processedAt !== null &&
        r.deletedAt === null &&
        (options.subEventId === undefined || r.subEventId === options.subEventId) &&
        (options.uploaderId === undefined || r.uploaderUserId === options.uploaderId),
    );

    // Section counts only if cursor is not provided
    const sectionCounts =
      options.cursor === undefined
        ? [...new Set(visible.map((r) => r.subEventId))].map((seId) => ({
            subEventId: seId,
            count: visible.filter((r) => r.subEventId === seId).length,
          }))
        : null;

    // Filter by cursor if provided:
    let filtered = visible;
    if (options.cursor) {
      const c = options.cursor;
      filtered = visible.filter((r) => {
        if (r.startsAt > c.startsAt) return true;
        if (r.startsAt === c.startsAt && r.subEventId > c.subEventIdRow) return true;
        if (r.startsAt === c.startsAt && r.subEventId === c.subEventIdRow) {
          if (r.capturedAt < c.capturedAt) return true;
          if (r.capturedAt === c.capturedAt && r.id < c.mediaId) return true;
        }
        return false;
      });
    }

    const page = filtered.slice(0, options.limit + 1);
    return Promise.resolve({
      media: page.map((r) => ({
        id: r.id,
        subEventId: r.subEventId,
        capturedAt: r.capturedAt,
        uploaderUserId: r.uploaderUserId,
        uploaderName: r.uploaderName,
        uploaderRole: r.uploaderRole,
        width: r.width,
        height: r.height,
        variantVersion: r.variantVersion,
        startsAt: r.startsAt,
      })),
      sectionCounts,
      changeNumber: this.changeNumber,
    });
  }

  uploaders(): Promise<UploaderRecord[]> {
    return Promise.resolve(this.uploadersList);
  }
}

const logger = pino({ level: 'silent' });
let events: FakeEvents;
let albumStore: FakeAlbumStore;
let app: RunningApp;
let eventId: string;
let otherEventId: string;
let subEventId1: string;

beforeAll(async () => {
  events = new FakeEvents();
  albumStore = new FakeAlbumStore();
  app = await startApp(
    testDeps({
      logger,
      verifyToken,
      events,
      album: albumStore,
    }),
  );
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  events.events.clear();
  albumStore.rows = [];
  albumStore.uploadersList = [];
  albumStore.cursors = [];
  albumStore.queries = [];

  eventId = randomUUID();
  otherEventId = randomUUID();
  subEventId1 = randomUUID();

  events.events.set(eventId, {
    deleted: false,
    albumOpen: true,
    members: new Map([
      [ADMIN, { role: 'admin', status: 'active' }],
      [GUEST, { role: 'guest', status: 'active' }],
      [PHOTOGRAPHER, { role: 'photographer', status: 'active' }],
      [PENDING, { role: 'guest', status: 'pending' }],
      [BLOCKED, { role: 'guest', status: 'blocked' }],
      [REMOVED, { role: 'guest', status: 'removed' }],
    ]),
  });
});

describe('GET /events/:eventId/media (Album)', () => {
  it('refuses an unauthenticated request with 401 no_session', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media`);
    expect(res.status).toBe(401);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('no_session');
  });

  it('refuses an unknown event with 404 not_found', async () => {
    const unknownId = randomUUID();
    const res = await fetch(`${app.baseUrl}/events/${unknownId}/media`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  it('refuses a deleted event with 404 not_found', async () => {
    events.events.get(eventId)!.deleted = true;
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} with 403 not_member`, async () => {
      const res = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
      const body = ErrorResponse.parse(await res.json());
      expect(body.error.code).toBe('not_member');
    });
  }

  it('refuses a Photographer with 403 wrong_role', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
      headers: { Authorization: 'Bearer token-photographer' },
    });
    expect(res.status).toBe(403);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('wrong_role');
  });

  it('excludes another events row, unprocessed rows, rows with no uploaded_at, and soft-deleted rows', async () => {
    const publishedId = randomUUID();
    const anotherEventId = randomUUID();
    const unprocessedId = randomUUID();
    const ownUnprocessedId = randomUUID();
    const noUploadId = randomUUID();
    const softDeletedId = randomUUID();

    albumStore.rows = [
      // 1. Valid published row
      {
        id: publishedId,
        eventId,
        subEventId: subEventId1,
        uploaderUserId: GUEST,
        uploaderName: 'Guest Uploader',
        uploaderRole: 'guest',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: 1920,
        height: 1080,
        variantVersion: 1,
        uploadedAt: '2026-10-06T10:01:00.000Z',
        processedAt: '2026-10-06T10:02:00.000Z',
        deletedAt: null,
      },
      // 2. Another event's row
      {
        id: anotherEventId,
        eventId: otherEventId,
        subEventId: subEventId1,
        uploaderUserId: GUEST,
        uploaderName: 'Guest Uploader',
        uploaderRole: 'guest',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: 1920,
        height: 1080,
        variantVersion: 1,
        uploadedAt: '2026-10-06T10:01:00.000Z',
        processedAt: '2026-10-06T10:02:00.000Z',
        deletedAt: null,
      },
      // 3. Unprocessed row (another's)
      {
        id: unprocessedId,
        eventId,
        subEventId: subEventId1,
        uploaderUserId: ADMIN,
        uploaderName: 'Admin Uploader',
        uploaderRole: 'admin',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: null,
        height: null,
        variantVersion: 1,
        uploadedAt: '2026-10-06T10:01:00.000Z',
        processedAt: null,
        deletedAt: null,
      },
      // 4. Unprocessed row (caller's own)
      {
        id: ownUnprocessedId,
        eventId,
        subEventId: subEventId1,
        uploaderUserId: GUEST,
        uploaderName: 'Guest Uploader',
        uploaderRole: 'guest',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: null,
        height: null,
        variantVersion: 1,
        uploadedAt: '2026-10-06T10:01:00.000Z',
        processedAt: null,
        deletedAt: null,
      },
      // 5. No uploaded_at
      {
        id: noUploadId,
        eventId,
        subEventId: subEventId1,
        uploaderUserId: GUEST,
        uploaderName: 'Guest Uploader',
        uploaderRole: 'guest',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: null,
        height: null,
        variantVersion: 1,
        uploadedAt: null,
        processedAt: null,
        deletedAt: null,
      },
      // 6. Soft-deleted row
      {
        id: softDeletedId,
        eventId,
        subEventId: subEventId1,
        uploaderUserId: GUEST,
        uploaderName: 'Guest Uploader',
        uploaderRole: 'guest',
        capturedAt: '2026-10-06T10:00:00.000Z',
        startsAt: '2026-10-06T09:00:00.000Z',
        width: 1920,
        height: 1080,
        variantVersion: 1,
        uploadedAt: '2026-10-06T10:01:00.000Z',
        processedAt: '2026-10-06T10:02:00.000Z',
        deletedAt: '2026-10-06T10:05:00.000Z',
      },
    ];

    const res = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(200);
    const body = ListAlbumResponse.parse(await res.json());
    expect(body.media.map((m) => m.id)).toEqual([publishedId]);
    expect(body.media[0]?.uploaderUserId).toBe(GUEST);
    expect(body.media[0]?.uploaderName).toBe('Guest Uploader');
    expect(body.sectionCounts).toEqual([{ subEventId: subEventId1, count: 1 }]);
    expect(body.nextCursor).toBeNull();
    expect(body.changeNumber).toBe(41);
  });

  it('hands the next page the last row exactly as Postgres wrote it, microseconds included', async () => {
    // 51 rows in one section, newest first. The 50th ends page one, and its capture time and its
    // sub-event's start carry microseconds, as now() writes them when pre-flight has no time.
    const startsAt = '2026-10-06T09:00:00.000001+00:00';
    const lastCapturedAt = '2026-10-06T10:00:00.123456+00:00';
    albumStore.rows = Array.from({ length: 51 }, (_, i) => ({
      id: randomUUID(),
      eventId,
      subEventId: subEventId1,
      uploaderUserId: GUEST,
      uploaderName: 'Guest Uploader',
      uploaderRole: 'guest' as const,
      capturedAt:
        i === 49 ? lastCapturedAt : `2026-10-06T11:${String(59 - i).padStart(2, '0')}:00+00:00`,
      startsAt,
      width: 1920,
      height: 1080,
      variantVersion: i === 0 ? 3 : 1,
      uploadedAt: '2026-10-06T12:00:00+00:00',
      processedAt: '2026-10-06T12:01:00+00:00',
      deletedAt: null,
    }));
    const last = albumStore.rows[49]!;

    const first = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(first.status).toBe(200);
    const page = ListAlbumResponse.parse(await first.json());
    expect(page.media).toHaveLength(50);
    expect(page.media[0]?.variantVersion).toBe(3);
    // The response itself keeps the API's millisecond timestamps.
    expect(page.media[49]?.capturedAt).toBe('2026-10-06T10:00:00.123Z');
    expect(page.nextCursor).not.toBeNull();

    const second = await fetch(
      `${app.baseUrl}/events/${eventId}/media?cursor=${encodeURIComponent(page.nextCursor!)}`,
      { headers: { Authorization: 'Bearer token-guest' } },
    );
    expect(second.status).toBe(200);
    expect(albumStore.cursors[1]).toEqual({
      startsAt,
      subEventIdRow: subEventId1,
      capturedAt: lastCapturedAt,
      mediaId: last.id,
    });
  });

  it('rejects a tampered or invalid cursor with 400 invalid_request', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media?cursor=not-a-valid-cursor`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(400);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('invalid_request');
  });
});

describe('GET /events/:eventId/media/uploaders', () => {
  it('refuses an unauthenticated request with 401 no_session', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`);
    expect(res.status).toBe(401);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('no_session');
  });

  it('refuses an unknown event with 404 not_found', async () => {
    const unknownId = randomUUID();
    const res = await fetch(`${app.baseUrl}/events/${unknownId}/media/uploaders`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  it('refuses a deleted event with 404 not_found', async () => {
    events.events.get(eventId)!.deleted = true;
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} with 403 not_member`, async () => {
      const res = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(403);
      const body = ErrorResponse.parse(await res.json());
      expect(body.error.code).toBe('not_member');
    });
  }

  it('refuses a Photographer with 403 wrong_role', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
      headers: { Authorization: 'Bearer token-photographer' },
    });
    expect(res.status).toBe(403);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('wrong_role');
  });

  it('returns active uploaders with photo count and event-scoped presigned avatars', async () => {
    const guestAvatar = `users/${GUEST}/avatar_${randomUUID()}.jpg`;
    const adminAvatar = `users/${ADMIN}/avatar_${randomUUID()}.jpg`;
    const photoAvatar = `users/${PHOTOGRAPHER}/avatar_${randomUUID()}.jpg`;
    albumStore.uploadersList = [
      {
        userId: GUEST,
        fullName: 'Active Guest',
        role: 'guest',
        photoCount: 5,
        avatarKey: guestAvatar,
        dnpActive: true,
      },
      {
        userId: ADMIN,
        fullName: 'Event Admin',
        role: 'admin',
        photoCount: 3,
        avatarKey: adminAvatar,
        dnpActive: false,
      },
      {
        userId: PHOTOGRAPHER,
        fullName: 'Hidden Photographer',
        role: 'photographer',
        photoCount: 2,
        avatarKey: photoAvatar,
        dnpActive: true,
      },
    ];

    const guestRes = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(guestRes.status).toBe(200);
    const guestBody = ListUploadersResponse.parse(await guestRes.json());
    expect(guestBody.uploaders).toEqual([
      {
        userId: GUEST,
        fullName: 'Active Guest',
        role: 'guest',
        photoCount: 5,
        avatar: { url: expect.any(String), cacheKey: guestAvatar },
      },
      {
        userId: ADMIN,
        fullName: 'Event Admin',
        role: 'admin',
        photoCount: 3,
        avatar: { url: expect.any(String), cacheKey: adminAvatar },
      },
      {
        userId: PHOTOGRAPHER,
        fullName: 'Hidden Photographer',
        role: 'photographer',
        photoCount: 2,
        avatar: null,
      },
    ]);

    const adminRes = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
      headers: { Authorization: 'Bearer token-admin' },
    });
    expect(adminRes.status).toBe(200);
    const adminBody = ListUploadersResponse.parse(await adminRes.json());
    expect(adminBody.uploaders[0]?.avatar).toBeNull();
    expect(adminBody.uploaders[1]?.avatar?.cacheKey).toBe(adminAvatar);
    expect(adminBody.uploaders[2]?.avatar).toBeNull();
  });
});

// The person and cluster filters (S-23, D-176). Who is hidden is decided in SQL and tested against
// the dev project in rls.test.ts; these check what the API sends it and what it refuses.
describe('GET /events/:eventId/media with personId or clusterId', () => {
  const PERSON = randomUUID();
  const CLUSTER = randomUUID();

  // 51 published rows, so the first page carries a cursor.
  function fullPage(): void {
    albumStore.rows = Array.from({ length: 51 }, (_, i) => ({
      id: randomUUID(),
      eventId,
      subEventId: subEventId1,
      uploaderUserId: GUEST,
      uploaderName: 'Guest Uploader',
      uploaderRole: 'guest' as const,
      capturedAt: `2026-10-06T11:${String(59 - i).padStart(2, '0')}:00+00:00`,
      startsAt: '2026-10-06T09:00:00+00:00',
      width: 1920,
      height: 1080,
      variantVersion: 1,
      uploadedAt: '2026-10-06T12:00:00+00:00',
      processedAt: '2026-10-06T12:01:00+00:00',
      deletedAt: null,
    }));
  }

  async function get(query: string, token = 'token-guest'): Promise<Response> {
    return fetch(`${app.baseUrl}/events/${eventId}/media${query}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  it('passes the caller from the session as the viewer, with the person filter', async () => {
    const res = await get(`?personId=${PERSON}&subEventId=${subEventId1}&uploaderId=${ADMIN}`);
    expect(res.status).toBe(200);
    expect(albumStore.queries).toEqual([
      expect.objectContaining({
        viewerId: GUEST,
        personId: PERSON,
        clusterId: undefined,
        subEventId: subEventId1,
        uploaderId: ADMIN,
      }),
    ]);
  });

  it('passes the Admin as the viewer, with the cluster filter', async () => {
    const res = await get(`?clusterId=${CLUSTER}`, 'token-admin');
    expect(res.status).toBe(200);
    expect(albumStore.queries).toEqual([
      expect.objectContaining({ viewerId: ADMIN, personId: undefined, clusterId: CLUSTER }),
    ]);
  });

  it('passes the viewer on an unfiltered album too', async () => {
    const res = await get('');
    expect(res.status).toBe(200);
    expect(albumStore.queries).toEqual([expect.objectContaining({ viewerId: GUEST })]);
  });

  it('refuses a viewer named in the query with 400, and queries nothing', async () => {
    const res = await get(`?personId=${PERSON}&viewerId=${ADMIN}`);
    expect(res.status).toBe(400);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe('invalid_request');
    expect(albumStore.queries).toEqual([]);
  });

  it('refuses personId and clusterId together with 400', async () => {
    const res = await get(`?personId=${PERSON}&clusterId=${CLUSTER}`);
    expect(res.status).toBe(400);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe('invalid_request');
    expect(albumStore.queries).toEqual([]);
  });

  it('refuses a Photographer with 403 wrong_role before any filter runs', async () => {
    const res = await get(`?personId=${PHOTOGRAPHER}`, 'token-photographer');
    expect(res.status).toBe(403);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe('wrong_role');
    expect(albumStore.queries).toEqual([]);
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} filtering by a person with 403 not_member`, async () => {
      const res = await get(`?personId=${GUEST}`, token);
      expect(res.status).toBe(403);
      expect(ErrorResponse.parse(await res.json()).error.code).toBe('not_member');
      expect(albumStore.queries).toEqual([]);
    });
  }

  it('binds the cursor to the person filter it was made under', async () => {
    fullPage();
    const first = await get(`?personId=${PERSON}`, 'token-admin');
    const page = ListAlbumResponse.parse(await first.json());
    expect(page.nextCursor).not.toBeNull();
    const cursor = encodeURIComponent(page.nextCursor!);

    expect((await get(`?personId=${PERSON}&cursor=${cursor}`, 'token-admin')).status).toBe(200);
    for (const other of [`?personId=${randomUUID()}&`, '?', `?clusterId=${CLUSTER}&`]) {
      const res = await get(`${other}cursor=${cursor}`, 'token-admin');
      expect(res.status).toBe(400);
      expect(ErrorResponse.parse(await res.json()).error.code).toBe('invalid_request');
    }
  });

  it('binds the cursor to the event it was made in', async () => {
    fullPage();
    const page = ListAlbumResponse.parse(await (await get('')).json());
    const cursor = encodeURIComponent(page.nextCursor!);
    // The same Guest is an active member of the other event too.
    events.events.set(otherEventId, events.events.get(eventId)!);
    const res = await fetch(`${app.baseUrl}/events/${otherEventId}/media?cursor=${cursor}`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(res.status).toBe(400);
    expect(ErrorResponse.parse(await res.json()).error.code).toBe('invalid_request');
  });

  it('binds the cursor to the cluster filter it was made under', async () => {
    fullPage();
    const first = await get(`?clusterId=${CLUSTER}`, 'token-admin');
    const page = ListAlbumResponse.parse(await first.json());
    const cursor = encodeURIComponent(page.nextCursor!);

    expect((await get(`?clusterId=${CLUSTER}&cursor=${cursor}`, 'token-admin')).status).toBe(200);
    for (const other of [`?clusterId=${randomUUID()}&`, '?', `?personId=${PERSON}&`]) {
      const res = await get(`${other}cursor=${cursor}`, 'token-admin');
      expect(res.status).toBe(400);
    }
  });
});

// D-184's 14-day window. The album and its Uploader chips answer a deleted event's Admin and active
// Guests as they answer for a live event. The fake decides the window as deleted_event_readable
// would; rls.test.ts checks the 14 days against the real function.
describe('GET /events/:eventId/media and /media/uploaders, a deleted event inside its window', () => {
  function deleteEvent(windowOpen: boolean) {
    const event = events.events.get(eventId)!;
    event.deleted = true;
    event.windowOpen = windowOpen;
  }

  function seedPhoto() {
    const id = randomUUID();
    albumStore.rows.push({
      id,
      eventId,
      subEventId: subEventId1,
      capturedAt: '2026-12-10T15:00:00.000Z',
      uploaderUserId: GUEST,
      uploaderName: 'Guest',
      uploaderRole: 'guest',
      width: 4000,
      height: 3000,
      variantVersion: 1,
      startsAt: '2026-12-10T14:00:00.000Z',
      uploadedAt: '2026-12-10T15:01:00.000Z',
      processedAt: '2026-12-10T15:02:00.000Z',
      deletedAt: null,
    });
    albumStore.uploadersList = [
      {
        userId: GUEST,
        fullName: 'Guest',
        role: 'guest',
        photoCount: 1,
        avatarKey: null,
        dnpActive: false,
      },
    ];
    return id;
  }

  const paths = (id: string) => [`/events/${id}/media`, `/events/${id}/media/uploaders`];

  it('answers the Admin and an active Guest as for a live event', async () => {
    const photoId = seedPhoto();
    deleteEvent(true);
    for (const token of ['token-admin', 'token-guest']) {
      const album = await fetch(`${app.baseUrl}/events/${eventId}/media`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(album.status).toBe(200);
      expect(ListAlbumResponse.parse(await album.json()).media.map((m) => m.id)).toEqual([photoId]);
      const uploaders = await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(uploaders.status).toBe(200);
      expect(
        ListUploadersResponse.parse(await uploaders.json()).uploaders.map((u) => u.userId),
      ).toEqual([GUEST]);
    }
  });

  it('refuses a Photographer with 404 not_found, never reaching the store', async () => {
    seedPhoto();
    deleteEvent(true);
    for (const path of paths(eventId)) {
      const res = await fetch(`${app.baseUrl}${path}`, {
        headers: { Authorization: 'Bearer token-photographer' },
      });
      expect(res.status).toBe(404);
      expect(ErrorResponse.parse(await res.json()).error.code).toBe('not_found');
    }
    expect(albumStore.queries).toEqual([]);
  });

  it('refuses everyone with 404 not_found from day 15', async () => {
    seedPhoto();
    deleteEvent(false);
    for (const token of ['token-admin', 'token-guest', 'token-photographer']) {
      for (const path of paths(eventId)) {
        const res = await fetch(`${app.baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(404);
      }
    }
    expect(albumStore.queries).toEqual([]);
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} with 404 not_found`, async () => {
      seedPhoto();
      deleteEvent(true);
      for (const path of paths(eventId)) {
        const res = await fetch(`${app.baseUrl}${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        expect(res.status).toBe(404);
        expect(ErrorResponse.parse(await res.json()).error.code).toBe('not_found');
      }
      expect(albumStore.queries).toEqual([]);
    });
  }

  it("refuses another event's Admin with 404 not_found", async () => {
    seedPhoto();
    deleteEvent(true);
    events.events.set(otherEventId, {
      deleted: false,
      albumOpen: true,
      members: new Map([[OUTSIDER, { role: 'admin', status: 'active' }]]),
    });
    for (const path of paths(eventId)) {
      const res = await fetch(`${app.baseUrl}${path}`, {
        headers: { Authorization: 'Bearer token-outsider' },
      });
      expect(res.status).toBe(404);
    }
  });
});
