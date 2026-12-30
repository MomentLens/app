// POST /events/{eventId}/media/images (D-57, D-60, D-86, D-148, arch §1, arch §3, hb §5.2, hb §11.3).
// The image-serving authorization check and presigned URL retrieval.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';

import { ErrorResponse, MediaImagesResponse } from '@momentlens/shared-types';
import type { MembershipRole, MembershipStatus } from '@momentlens/shared-types';

import type { VerifyToken } from '../../src/middleware/auth';
import type { EventStore, MemberAccess } from '../../src/services/events';
import type { MediaImagesRecord, MediaImagesStore } from '../../src/services/media-images';
import { startApp, testDeps } from '../support/app';
import { fakeReadable } from '../support/deleted-window';
import type { RunningApp } from '../support/app';
import { describeDisk, TestSpace } from '../support/photo-space';

const ADMIN = randomUUID();
const GUEST = randomUUID();
const OTHER_GUEST = randomUUID();
const PHOTOGRAPHER = randomUUID();
const PENDING = randomUUID();
const BLOCKED = randomUUID();
const REMOVED = randomUUID();
const OUTSIDER = randomUUID();

const tokens = new Map([
  ['token-admin', ADMIN],
  ['token-guest', GUEST],
  ['token-other-guest', OTHER_GUEST],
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

type MediaRow = Omit<MediaImagesRecord, 'variantKey' | 'variantThumbKey' | 'variantThumbhash'>;

// A dnp_subject row, keyed by the subject's user, the way the real store joins it through
// subject.user_id (D-63).
interface SubjectFile {
  mediaId: string;
  userId: string;
  variantKey: string;
  variantThumbKey: string;
  variantThumbhash?: string | null;
}

class FakeMediaImagesStore implements MediaImagesStore {
  records: MediaRow[] = [];
  subjects: SubjectFile[] = [];

  findForServing(
    eventId: string,
    mediaIds: string[],
    userId: string,
  ): Promise<MediaImagesRecord[]> {
    return Promise.resolve(
      this.records
        .filter((r) => r.eventId === eventId && mediaIds.includes(r.id))
        .map((r) => {
          const own = this.subjects.find((s) => s.mediaId === r.id && s.userId === userId);
          return {
            ...r,
            variantKey: own?.variantKey ?? null,
            variantThumbKey: own?.variantThumbKey ?? null,
            variantThumbhash: own?.variantThumbhash ?? null,
          };
        }),
    );
  }
}

const logger = pino({ level: 'silent' });
let events: FakeEvents;
let mediaImagesStore: FakeMediaImagesStore;
let app: RunningApp;
let eventId: string;
let otherEventId: string;

const signedGets: string[] = [];
const mockPresignGet = (key: string): Promise<string> => {
  signedGets.push(key);
  return Promise.resolve(`https://r2.test/${key}?signed=true`);
};

beforeAll(async () => {
  events = new FakeEvents();
  mediaImagesStore = new FakeMediaImagesStore();
  app = await startApp(
    testDeps({
      logger,
      verifyToken,
      events,
      mediaImages: mediaImagesStore,
      presignGet: mockPresignGet,
    }),
  );
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  events.events.clear();
  mediaImagesStore.records = [];
  mediaImagesStore.subjects = [];
  signedGets.length = 0;

  eventId = randomUUID();
  otherEventId = randomUUID();

  events.events.set(eventId, {
    deleted: false,
    albumOpen: true,
    members: new Map([
      [ADMIN, { role: 'admin', status: 'active' }],
      [GUEST, { role: 'guest', status: 'active' }],
      [OTHER_GUEST, { role: 'guest', status: 'active' }],
      [PHOTOGRAPHER, { role: 'photographer', status: 'active' }],
      [PENDING, { role: 'guest', status: 'pending' }],
      [BLOCKED, { role: 'guest', status: 'blocked' }],
      [REMOVED, { role: 'guest', status: 'removed' }],
    ]),
  });
});

describe('POST /events/:eventId/media/images', () => {
  it('refuses an unauthenticated request with 401 no_session', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [randomUUID()], size: 'full' }),
    });
    expect(res.status).toBe(401);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('no_session');
  });

  it('refuses an unknown event with 404 not_found', async () => {
    const unknownId = randomUUID();
    const res = await fetch(`${app.baseUrl}/events/${unknownId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [randomUUID()], size: 'full' }),
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  it('refuses a deleted event with 404 not_found', async () => {
    events.events.get(eventId)!.deleted = true;
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [randomUUID()], size: 'full' }),
    });
    expect(res.status).toBe(404);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('not_found');
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} with 403 not_member`, async () => {
      const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mediaIds: [randomUUID()], size: 'full' }),
      });
      expect(res.status).toBe(403);
      const body = ErrorResponse.parse(await res.json());
      expect(body.error.code).toBe('not_member');
    });
  }

  it('refuses 51 media ids with 400 invalid_request', async () => {
    const mediaIds = Array.from({ length: 51 }, () => randomUUID());
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds, size: 'full' }),
    });
    expect(res.status).toBe(400);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('invalid_request');
  });

  it('refuses empty media ids with 400 invalid_request', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [], size: 'full' }),
    });
    expect(res.status).toBe(400);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('invalid_request');
  });

  it('refuses duplicate media ids with 400 invalid_request', async () => {
    const id = randomUUID();
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [id, id], size: 'full' }),
    });
    expect(res.status).toBe(400);
    const body = ErrorResponse.parse(await res.json());
    expect(body.error.code).toBe('invalid_request');
  });

  it('signs public_key when differing from upload_key, returns versioned cache key, and never returns upload keys', async () => {
    const mediaId = randomUUID();
    const uploadKey = `${mediaId}/upload.jpg`;
    const uploadThumbKey = `${mediaId}/upload_thumb.webp`;
    const publicKey = `${mediaId}/public_v1.jpg`;
    const publicThumbKey = `${mediaId}/public_thumb_v1.webp`;

    mediaImagesStore.records = [
      {
        id: mediaId,
        eventId,
        uploaderUserId: GUEST,
        uploadKey,
        uploadThumbKey,
        publicKey,
        publicThumbKey,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: null,
      },
    ];

    // Request full size
    const resFull = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [mediaId], size: 'full' }),
    });
    expect(resFull.status).toBe(200);
    const bodyFull = MediaImagesResponse.parse(await resFull.json());
    expect(bodyFull.images[mediaId]).toBeDefined();
    expect(bodyFull.images[mediaId]?.url).toBe(`https://r2.test/${publicKey}?signed=true`);
    expect(bodyFull.images[mediaId]?.cacheKey).toBe(`${publicKey}#v1`);

    // Verify neither upload key appears in response
    const rawText = JSON.stringify(bodyFull);
    expect(rawText.includes(uploadKey)).toBe(false);
    expect(rawText.includes(uploadThumbKey)).toBe(false);

    // Request thumbnail size
    const resThumb = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ mediaIds: [mediaId], size: 'thumbnail' }),
    });
    expect(resThumb.status).toBe(200);
    const bodyThumb = MediaImagesResponse.parse(await resThumb.json());
    expect(bodyThumb.images[mediaId]).toBeDefined();
    expect(bodyThumb.images[mediaId]?.url).toBe(`https://r2.test/${publicThumbKey}?signed=true`);
    expect(bodyThumb.images[mediaId]?.cacheKey).toBe(`${publicThumbKey}#v1`);
  });

  it('omits another events row, unprocessed rows, and deleted rows', async () => {
    const publishedId = randomUUID();
    const otherEventRowId = randomUUID();
    const unprocessedId = randomUUID();
    const deletedId = randomUUID();

    mediaImagesStore.records = [
      {
        id: publishedId,
        eventId,
        uploaderUserId: GUEST,
        uploadKey: `${publishedId}/upload.jpg`,
        uploadThumbKey: `${publishedId}/upload_thumb.webp`,
        publicKey: `${publishedId}/public_v1.jpg`,
        publicThumbKey: `${publishedId}/public_thumb_v1.webp`,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: null,
      },
      {
        id: otherEventRowId,
        eventId: otherEventId,
        uploaderUserId: GUEST,
        uploadKey: `${otherEventRowId}/upload.jpg`,
        uploadThumbKey: `${otherEventRowId}/upload_thumb.webp`,
        publicKey: `${otherEventRowId}/public_v1.jpg`,
        publicThumbKey: `${otherEventRowId}/public_thumb_v1.webp`,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: null,
      },
      {
        id: unprocessedId,
        eventId,
        uploaderUserId: GUEST,
        uploadKey: `${unprocessedId}/upload.jpg`,
        uploadThumbKey: `${unprocessedId}/upload_thumb.webp`,
        publicKey: null,
        publicThumbKey: null,
        variantVersion: 0,
        processedAt: null,
        deletedAt: null,
      },
      {
        id: deletedId,
        eventId,
        uploaderUserId: GUEST,
        uploadKey: `${deletedId}/upload.jpg`,
        uploadThumbKey: `${deletedId}/upload_thumb.webp`,
        publicKey: `${deletedId}/public_v1.jpg`,
        publicThumbKey: `${deletedId}/public_thumb_v1.webp`,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: '2026-10-06T10:10:00.000Z',
      },
    ];

    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mediaIds: [publishedId, otherEventRowId, unprocessedId, deletedId],
        size: 'full',
      }),
    });
    expect(res.status).toBe(200);
    const body = MediaImagesResponse.parse(await res.json());
    expect(Object.keys(body.images)).toEqual([publishedId]);
  });

  // A published row with one of its public files missing. Nothing should write one, and if
  // something does, the photo is left out: the upload is the unblurred file (root invariants 3, 13).
  for (const [size, missing] of [
    ['full', { publicKey: null }],
    ['thumbnail', { publicThumbKey: null }],
  ] as const) {
    it(`leaves out a processed photo with no public file for ${size}, never the upload`, async () => {
      const mediaId = randomUUID();
      mediaImagesStore.records = [
        {
          id: mediaId,
          eventId,
          uploaderUserId: GUEST,
          uploadKey: `${mediaId}/upload.jpg`,
          uploadThumbKey: `${mediaId}/upload_thumb.webp`,
          publicKey: `${mediaId}/public_v1.jpg`,
          publicThumbKey: `${mediaId}/public_thumb_v1.webp`,
          variantVersion: 1,
          processedAt: '2026-10-06T10:00:00.000Z',
          deletedAt: null,
          ...missing,
        },
      ];

      // The uploader, another Guest and the Admin alike.
      for (const token of ['token-guest', 'token-other-guest', 'token-admin']) {
        const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ mediaIds: [mediaId], size }),
        });
        expect(res.status).toBe(200);
        expect(MediaImagesResponse.parse(await res.json()).images).toEqual({});
      }
      expect(signedGets).toEqual([]);
    });
  }

  it('allows a Photographer to get only their own published photos signed, omitting others', async () => {
    const ownPhotoId = randomUUID();
    const guestPhotoId = randomUUID();

    mediaImagesStore.records = [
      {
        id: ownPhotoId,
        eventId,
        uploaderUserId: PHOTOGRAPHER,
        uploadKey: `${ownPhotoId}/upload.jpg`,
        uploadThumbKey: `${ownPhotoId}/upload_thumb.webp`,
        publicKey: `${ownPhotoId}/public_v1.jpg`,
        publicThumbKey: `${ownPhotoId}/public_thumb_v1.webp`,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: null,
      },
      {
        id: guestPhotoId,
        eventId,
        uploaderUserId: GUEST,
        uploadKey: `${guestPhotoId}/upload.jpg`,
        uploadThumbKey: `${guestPhotoId}/upload_thumb.webp`,
        publicKey: `${guestPhotoId}/public_v1.jpg`,
        publicThumbKey: `${guestPhotoId}/public_thumb_v1.webp`,
        variantVersion: 1,
        processedAt: '2026-10-06T10:00:00.000Z',
        deletedAt: null,
      },
    ];

    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-photographer',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mediaIds: [ownPhotoId, guestPhotoId],
        size: 'full',
      }),
    });
    expect(res.status).toBe(200);
    const body = MediaImagesResponse.parse(await res.json());
    expect(Object.keys(body.images)).toEqual([ownPhotoId]);
  });
});

// S-21: the subject's own file (D-57, D-86, hb §5.2, hb §11.3). The worker has blurred every
// Do Not Publish face into the public file and written one file per subject.
describe('POST /events/:eventId/media/images, Do Not Publish subjects', () => {
  function photo(uploader: string): MediaRow {
    const id = randomUUID();
    return {
      id,
      eventId,
      uploaderUserId: uploader,
      uploadKey: `${id}/upload.jpg`,
      uploadThumbKey: `${id}/upload_thumb.webp`,
      publicKey: `${id}/public_v1.jpg`,
      publicThumbKey: `${id}/public_thumb_v1.webp`,
      variantVersion: 1,
      processedAt: '2026-11-25T10:00:00.000Z',
      deletedAt: null,
    };
  }

  function subjectIn(row: MediaRow, userId: string): SubjectFile {
    const subjectId = randomUUID();
    const file: SubjectFile = {
      mediaId: row.id,
      userId,
      variantKey: `${row.id}/${subjectId}_v1.jpg`,
      variantThumbKey: `${row.id}/${subjectId}_thumb_v1.webp`,
    };
    mediaImagesStore.subjects.push(file);
    return file;
  }

  async function serve(token: string, mediaIds: string[], size: 'full' | 'display' | 'thumbnail') {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds, size }),
    });
    const text = await res.text();
    return {
      status: res.status,
      text,
      body: res.status === 200 ? MediaImagesResponse.parse(JSON.parse(text)) : null,
    };
  }

  it("gives A the public file of B's photo, and no response to A holds B's key", async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    const b = subjectIn(row, OTHER_GUEST);

    for (const size of ['full', 'thumbnail'] as const) {
      const { status, text, body } = await serve('token-guest', [row.id], size);
      expect(status).toBe(200);
      const key = size === 'full' ? row.publicKey : row.publicThumbKey;
      expect(body?.images[row.id]).toEqual({
        url: `https://r2.test/${key}?signed=true`,
        cacheKey: `${key}#v1`,
        isOwnVariant: false,
        thumbhash: null,
      });
      expect(text).not.toContain(b.variantKey);
      expect(text).not.toContain(b.variantThumbKey);
      expect(text).not.toContain(row.uploadKey);
      expect(text).not.toContain(row.uploadThumbKey);
    }
    expect(signedGets).not.toContain(b.variantKey);
    expect(signedGets).not.toContain(b.variantThumbKey);
  });

  it('gives B their own file and thumbnail, flagged as their own', async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    const b = subjectIn(row, OTHER_GUEST);

    const full = await serve('token-other-guest', [row.id], 'full');
    expect(full.body?.images[row.id]).toEqual({
      url: `https://r2.test/${b.variantKey}?signed=true`,
      cacheKey: `${b.variantKey}#v1`,
      isOwnVariant: true,
      thumbhash: null,
    });
    const thumb = await serve('token-other-guest', [row.id], 'thumbnail');
    expect(thumb.body?.images[row.id]).toEqual({
      url: `https://r2.test/${b.variantThumbKey}?signed=true`,
      cacheKey: `${b.variantThumbKey}#v1`,
      isOwnVariant: true,
      thumbhash: null,
    });
    expect(full.text).not.toContain(row.publicKey);
    expect(full.text).not.toContain(row.uploadKey);
  });

  it('gives each of two subjects only their own file', async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    const b = subjectIn(row, OTHER_GUEST);
    const c = subjectIn(row, GUEST);

    const forB = await serve('token-other-guest', [row.id], 'full');
    expect(forB.body?.images[row.id]?.url).toBe(`https://r2.test/${b.variantKey}?signed=true`);
    expect(forB.text).not.toContain(c.variantKey);

    const forC = await serve('token-guest', [row.id], 'full');
    expect(forC.body?.images[row.id]?.url).toBe(`https://r2.test/${c.variantKey}?signed=true`);
    expect(forC.text).not.toContain(b.variantKey);
  });

  it("gives the Admin, a Guest and a Photographer the public file of someone else's subject photo", async () => {
    const guestPhoto = photo(GUEST);
    const photographerPhoto = photo(PHOTOGRAPHER);
    mediaImagesStore.records = [guestPhoto, photographerPhoto];
    const b1 = subjectIn(guestPhoto, OTHER_GUEST);
    const b2 = subjectIn(photographerPhoto, OTHER_GUEST);

    const cases = [
      ['token-admin', [guestPhoto, photographerPhoto]],
      ['token-guest', [guestPhoto, photographerPhoto]],
      // A Photographer sees only their own uploads (arch §1, D-148).
      ['token-photographer', [photographerPhoto]],
    ] as const;
    for (const [token, visible] of cases) {
      const { body, text } = await serve(token, [guestPhoto.id, photographerPhoto.id], 'full');
      expect(Object.keys(body?.images ?? {}).sort()).toEqual(visible.map((r) => r.id).sort());
      for (const row of visible) {
        expect(body?.images[row.id]).toEqual({
          url: `https://r2.test/${row.publicKey}?signed=true`,
          cacheKey: `${row.publicKey}#v1`,
          isOwnVariant: false,
          thumbhash: null,
        });
      }
      expect(text).not.toContain(b1.variantKey);
      expect(text).not.toContain(b2.variantKey);
    }
  });

  it('gives a Photographer who is a subject in their own upload their file and the flag', async () => {
    const row = photo(PHOTOGRAPHER);
    mediaImagesStore.records = [row];
    const own = subjectIn(row, PHOTOGRAPHER);

    const { body } = await serve('token-photographer', [row.id], 'full');
    expect(body?.images[row.id]).toEqual({
      url: `https://r2.test/${own.variantKey}?signed=true`,
      cacheKey: `${own.variantKey}#v1`,
      isOwnVariant: true,
      thumbhash: null,
    });
  });

  it('signs nothing for a subject who is pending, blocked, removed or not a member', async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    const files = [PENDING, BLOCKED, REMOVED, OUTSIDER].map((user) => subjectIn(row, user));

    for (const [, token] of NOT_MEMBERS) {
      const { status, text } = await serve(token, [row.id], 'full');
      expect(status).toBe(403);
      for (const file of files) expect(text).not.toContain(file.variantKey);
    }
    expect(signedGets).toEqual([]);
  });

  it("signs nothing for B's file in another event's photo", async () => {
    const row = { ...photo(ADMIN), eventId: otherEventId };
    mediaImagesStore.records = [row];
    subjectIn(row, OTHER_GUEST);

    const { status, body } = await serve('token-other-guest', [row.id], 'full');
    expect(status).toBe(200);
    expect(body?.images).toEqual({});
    expect(signedGets).toEqual([]);
  });

  it('serves the blurred public file of a fail-closed photo with faces, never an upload key', async () => {
    // No threshold yet, so the worker blurred every face and matched no subject (arch §5, D-104).
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];

    for (const token of ['token-admin', 'token-guest', 'token-other-guest']) {
      for (const size of ['full', 'thumbnail'] as const) {
        const { body, text } = await serve(token, [row.id], size);
        const key = size === 'full' ? row.publicKey : row.publicThumbKey;
        expect(body?.images[row.id]?.url).toBe(`https://r2.test/${key}?signed=true`);
        expect(text).not.toContain(row.uploadKey);
        expect(text).not.toContain(row.uploadThumbKey);
      }
    }
    expect(signedGets.some((k) => k.includes('upload'))).toBe(false);
  });

  // S-55. A thumbhash is a small picture of the photo, so a wrong one shows a face the file hides
  // (D-57, D-191). Each test looks for the other hashes in the raw response, not only in its field.
  describe('thumbhash', () => {
    const PUBLIC_HASH = 'cHVibGljLXB1YmxpYy1wdWJsaWM=';
    const B_HASH = 'Yi1iLWItYi1iLWItYi1iLWItYi0=';
    const C_HASH = 'Yy1jLWMtYy1jLWMtYy1jLWMtYy0=';
    const HASHES = [PUBLIC_HASH, B_HASH, C_HASH];
    const SIZES = ['full', 'display', 'thumbnail'] as const;

    async function expectOnly(token: string, row: MediaRow, hash: string | null) {
      for (const size of SIZES) {
        const { status, text, body } = await serve(token, [row.id], size);
        expect(status).toBe(200);
        expect(body?.images[row.id]?.thumbhash).toBe(hash);
        for (const other of HASHES.filter((h) => h !== hash)) expect(text).not.toContain(other);
      }
    }

    it('gives each of two subjects their own hash, and every other viewer the public one', async () => {
      const row = { ...photo(ADMIN), publicThumbhash: PUBLIC_HASH };
      mediaImagesStore.records = [row];
      subjectIn(row, OTHER_GUEST).variantThumbhash = B_HASH;
      subjectIn(row, GUEST).variantThumbhash = C_HASH;

      await expectOnly('token-other-guest', row, B_HASH);
      await expectOnly('token-guest', row, C_HASH);
      await expectOnly('token-admin', row, PUBLIC_HASH);
    });

    it('gives a Photographer the public hash of their own upload, and their own hash when they are a subject in it', async () => {
      const row = { ...photo(PHOTOGRAPHER), publicThumbhash: PUBLIC_HASH };
      mediaImagesStore.records = [row];
      subjectIn(row, OTHER_GUEST).variantThumbhash = B_HASH;
      await expectOnly('token-photographer', row, PUBLIC_HASH);

      subjectIn(row, PHOTOGRAPHER).variantThumbhash = C_HASH;
      await expectOnly('token-photographer', row, C_HASH);
    });

    it('gives null when the served version has no hash, never the hash of another version', async () => {
      const noOwnHash = { ...photo(ADMIN), publicThumbhash: PUBLIC_HASH };
      const noPublicHash = { ...photo(ADMIN), publicThumbhash: null };
      mediaImagesStore.records = [noOwnHash, noPublicHash];
      subjectIn(noOwnHash, OTHER_GUEST).variantThumbhash = null;
      subjectIn(noPublicHash, OTHER_GUEST).variantThumbhash = B_HASH;

      await expectOnly('token-other-guest', noOwnHash, null);
      await expectOnly('token-guest', noPublicHash, null);
    });

    it("gives no hash to a non-active member, for another event's photo, or to a Photographer who did not upload it", async () => {
      const row = { ...photo(ADMIN), publicThumbhash: PUBLIC_HASH };
      const elsewhere = { ...photo(ADMIN), eventId: otherEventId, publicThumbhash: PUBLIC_HASH };
      mediaImagesStore.records = [row, elsewhere];
      for (const user of [OTHER_GUEST, PHOTOGRAPHER, PENDING, BLOCKED, REMOVED, OUTSIDER]) {
        subjectIn(row, user).variantThumbhash = B_HASH;
        subjectIn(elsewhere, user).variantThumbhash = B_HASH;
      }

      for (const size of SIZES) {
        const refused = [
          ...(await Promise.all(
            NOT_MEMBERS.map(async ([, token]) => ({
              status: 403,
              got: await serve(token, [row.id], size),
            })),
          )),
          { status: 200, got: await serve('token-other-guest', [elsewhere.id], size) },
          { status: 200, got: await serve('token-photographer', [row.id], size) },
        ];
        for (const { status, got } of refused) {
          expect(got.status).toBe(status);
          if (status === 200) expect(got.body?.images).toEqual({});
          for (const hash of HASHES) expect(got.text).not.toContain(hash);
        }
      }
    });
  });
});

// D-184's 14-day window. A deleted event's photos stay downloadable to its Admin and its active
// Guests, by the same check in the same order as a live event's: visibility first, then which file
// (hb §5.2). The fake decides the window as deleted_event_readable would; rls.test.ts checks the
// 14 days against the real function.
describe('POST /events/:eventId/media/images, a deleted event inside its window', () => {
  function photo(uploader: string, processedAt: string | null = '2026-11-25T10:00:00.000Z') {
    const id = randomUUID();
    const row: MediaRow = {
      id,
      eventId,
      uploaderUserId: uploader,
      uploadKey: `${id}/upload.jpg`,
      uploadThumbKey: `${id}/upload_thumb.webp`,
      publicKey: `${id}/public_v1.jpg`,
      publicThumbKey: `${id}/public_thumb_v1.webp`,
      variantVersion: 2,
      processedAt,
      deletedAt: null,
    };
    return row;
  }

  function deleteEvent(windowOpen: boolean) {
    const event = events.events.get(eventId)!;
    event.deleted = true;
    event.windowOpen = windowOpen;
  }

  async function serve(token: string, mediaIds: string[], size: 'full' | 'thumbnail' = 'full') {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds, size }),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) as unknown };
  }

  it('gives a Do Not Publish subject their own file, and another Guest the public one', async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    const subjectId = randomUUID();
    const own = {
      mediaId: row.id,
      userId: OTHER_GUEST,
      variantKey: `${row.id}/${subjectId}_v2.jpg`,
      variantThumbKey: `${row.id}/${subjectId}_thumb_v2.webp`,
    };
    mediaImagesStore.subjects.push(own);
    deleteEvent(true);

    const forSubject = await serve('token-other-guest', [row.id]);
    expect(forSubject.status).toBe(200);
    expect(MediaImagesResponse.parse(forSubject.json).images[row.id]).toEqual({
      url: `https://r2.test/${own.variantKey}?signed=true`,
      cacheKey: `${own.variantKey}#v2`,
      isOwnVariant: true,
      thumbhash: null,
    });
    expect(forSubject.text).not.toContain(row.publicKey);

    for (const token of ['token-guest', 'token-admin']) {
      const forOther = await serve(token, [row.id]);
      expect(forOther.status).toBe(200);
      expect(MediaImagesResponse.parse(forOther.json).images[row.id]).toEqual({
        url: `https://r2.test/${row.publicKey}?signed=true`,
        cacheKey: `${row.publicKey}#v2`,
        isOwnVariant: false,
        thumbhash: null,
      });
      expect(forOther.text).not.toContain(own.variantKey);
      expect(forOther.text).not.toContain(row.uploadKey);
    }
  });

  it('leaves an unprocessed photo out, the uploader asking included (root invariant 1)', async () => {
    const published = photo(GUEST);
    const unprocessed = photo(GUEST, null);
    mediaImagesStore.records = [published, unprocessed];
    deleteEvent(true);

    for (const size of ['full', 'thumbnail'] as const) {
      const { status, json, text } = await serve(
        'token-guest',
        [published.id, unprocessed.id],
        size,
      );
      expect(status).toBe(200);
      expect(Object.keys(MediaImagesResponse.parse(json).images)).toEqual([published.id]);
      expect(text).not.toContain(unprocessed.uploadKey);
      expect(text).not.toContain(unprocessed.uploadThumbKey);
    }
  });

  it('refuses a Photographer with 404 not_found and signs nothing, their own photo included', async () => {
    const own = photo(PHOTOGRAPHER);
    mediaImagesStore.records = [own];
    deleteEvent(true);

    const { status, json } = await serve('token-photographer', [own.id]);
    expect(status).toBe(404);
    expect(ErrorResponse.parse(json).error.code).toBe('not_found');
    expect(signedGets).toEqual([]);
  });

  it('refuses everyone with 404 not_found from day 15 and signs nothing', async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    deleteEvent(false);

    for (const token of ['token-admin', 'token-guest', 'token-photographer']) {
      const { status, json } = await serve(token, [row.id]);
      expect(status).toBe(404);
      expect(ErrorResponse.parse(json).error.code).toBe('not_found');
    }
    expect(signedGets).toEqual([]);
  });

  for (const [who, token] of NOT_MEMBERS) {
    it(`refuses ${who} with 404 not_found and signs nothing`, async () => {
      const row = photo(ADMIN);
      mediaImagesStore.records = [row];
      deleteEvent(true);

      const { status, json } = await serve(token, [row.id]);
      expect(status).toBe(404);
      expect(ErrorResponse.parse(json).error.code).toBe('not_found');
      expect(signedGets).toEqual([]);
    });
  }

  it("refuses another event's Guest with 404 not_found, and never serves this event's row", async () => {
    const row = photo(ADMIN);
    mediaImagesStore.records = [row];
    deleteEvent(true);
    events.events.set(otherEventId, {
      deleted: false,
      albumOpen: true,
      members: new Map([[OUTSIDER, { role: 'guest', status: 'active' }]]),
    });

    const inDeleted = await serve('token-outsider', [row.id]);
    expect(inDeleted.status).toBe(404);
    // Through the outsider's own event the row is another event's, and left out.
    const res = await fetch(`${app.baseUrl}/events/${otherEventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-outsider', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [row.id], size: 'full' }),
    });
    expect(res.status).toBe(200);
    expect(MediaImagesResponse.parse(await res.json()).images).toEqual({});
    expect(signedGets).toEqual([]);
  });
});

// S-40: worker thumbnails and attempt-token keys (D-69, D-103, D-212, root invariants 2, 3, 13).
describe('POST /events/:eventId/media/images, S-40 thumbnail guard and attempt tokens', () => {
  const ATTEMPT = 'a1b2c3d4e5f6';

  it('never signs upload_thumb_key when a row points public_thumb_key at it, while still serving full', async () => {
    const id = randomUUID();
    const uploadKey = `${id}/upload.jpg`;
    const uploadThumbKey = `${id}/upload_thumb.webp`;
    mediaImagesStore.records = [
      {
        id,
        eventId,
        uploaderUserId: PHOTOGRAPHER,
        uploadKey,
        uploadThumbKey,
        // Face-free full photo validly points at upload_key; pre-S-40 or corrupted public_thumb_key
        // pointing at upload_thumb_key must never be signed (root invariant 13, D-212).
        publicKey: uploadKey,
        publicThumbKey: uploadThumbKey,
        variantVersion: 1,
        processedAt: '2026-12-26T10:00:00.000Z',
        deletedAt: null,
      },
    ];

    for (const token of ['token-photographer', 'token-guest', 'token-other-guest', 'token-admin']) {
      const thumbRes = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
      });
      expect(thumbRes.status).toBe(200);
      const thumbText = await thumbRes.text();
      expect(MediaImagesResponse.parse(JSON.parse(thumbText)).images).toEqual({});
      expect(thumbText).not.toContain(uploadThumbKey);
    }
    expect(signedGets).toEqual([]);

    const fullRes = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'full' }),
    });
    expect(fullRes.status).toBe(200);
    expect(MediaImagesResponse.parse(await fullRes.json()).images[id]).toEqual({
      url: `https://r2.test/${uploadKey}?signed=true`,
      cacheKey: `${uploadKey}#v1`,
      isOwnVariant: false,
      thumbhash: null,
    });
  });

  it('never signs upload_thumb_key even if a corrupted dnp_subject row points variant_thumb_key at it', async () => {
    const id = randomUUID();
    const uploadThumbKey = `${id}/upload_thumb.webp`;
    mediaImagesStore.records = [
      {
        id,
        eventId,
        uploaderUserId: ADMIN,
        uploadKey: `${id}/upload.jpg`,
        uploadThumbKey,
        publicKey: `${id}/public_v1_${ATTEMPT}.jpg`,
        publicThumbKey: `${id}/public_thumb_v1_${ATTEMPT}.webp`,
        variantVersion: 1,
        processedAt: '2026-12-26T10:00:00.000Z',
        deletedAt: null,
      },
    ];
    mediaImagesStore.subjects.push({
      mediaId: id,
      userId: OTHER_GUEST,
      variantKey: `${id}/${randomUUID()}_v1_${ATTEMPT}.jpg`,
      variantThumbKey: uploadThumbKey,
    });

    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-other-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(MediaImagesResponse.parse(JSON.parse(text)).images).toEqual({});
    expect(text).not.toContain(uploadThumbKey);
    expect(signedGets).toEqual([]);
  });

  it('serves attempt-token keys for DNP subject vs other viewer and still blocks non-member, other-event, and Photographer', async () => {
    const id = randomUUID();
    const subjectId = randomUUID();
    const publicKey = `${id}/public_v2_${ATTEMPT}.jpg`;
    const publicThumbKey = `${id}/public_thumb_v2_${ATTEMPT}.webp`;
    const variantKey = `${id}/${subjectId}_v2_${ATTEMPT}.jpg`;
    const variantThumbKey = `${id}/${subjectId}_thumb_v2_${ATTEMPT}.webp`;

    mediaImagesStore.records = [
      {
        id,
        eventId,
        uploaderUserId: ADMIN,
        uploadKey: `${id}/upload.jpg`,
        uploadThumbKey: `${id}/upload_thumb.webp`,
        publicKey,
        publicThumbKey,
        variantVersion: 2,
        processedAt: '2026-12-26T10:00:00.000Z',
        deletedAt: null,
      },
    ];
    mediaImagesStore.subjects.push({
      mediaId: id,
      userId: OTHER_GUEST,
      variantKey,
      variantThumbKey,
    });

    const subjectThumb = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-other-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(subjectThumb.status).toBe(200);
    expect(MediaImagesResponse.parse(await subjectThumb.json()).images[id]).toEqual({
      url: `https://r2.test/${variantThumbKey}?signed=true`,
      cacheKey: `${variantThumbKey}#v2`,
      isOwnVariant: true,
      thumbhash: null,
    });

    const otherGuestThumb = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(otherGuestThumb.status).toBe(200);
    const otherText = await otherGuestThumb.text();
    expect(MediaImagesResponse.parse(JSON.parse(otherText)).images[id]).toEqual({
      url: `https://r2.test/${publicThumbKey}?signed=true`,
      cacheKey: `${publicThumbKey}#v2`,
      isOwnVariant: false,
      thumbhash: null,
    });
    expect(otherText).not.toContain(variantThumbKey);

    const photographerRes = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-photographer', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(photographerRes.status).toBe(200);
    expect(MediaImagesResponse.parse(await photographerRes.json()).images).toEqual({});

    const outsiderRes = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-outsider', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(outsiderRes.status).toBe(403);

    events.events.set(otherEventId, {
      deleted: false,
      albumOpen: true,
      members: new Map([[OTHER_GUEST, { role: 'guest', status: 'active' }]]),
    });
    const otherEventRes = await fetch(`${app.baseUrl}/events/${otherEventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-other-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size: 'thumbnail' }),
    });
    expect(otherEventRes.status).toBe(200);
    expect(MediaImagesResponse.parse(await otherEventRes.json()).images).toEqual({});
  });
});

// The same check with photos on the server's own disk (D-209): it decides who gets which file, and
// only then does the link go to one store or the other.
describeDisk('POST /events/:eventId/media/images, with files on the disk', () => {
  const disk = new TestSpace();
  let onDisk: RunningApp;

  beforeAll(async () => {
    onDisk = await startApp(
      testDeps({
        logger,
        verifyToken,
        events,
        mediaImages: mediaImagesStore,
        presignGet: mockPresignGet,
        photoSpace: disk.space,
      }),
    );
  });
  beforeEach(() => disk.reset());
  afterAll(async () => {
    await onDisk.close();
    disk.remove();
  });

  // A photo by the Admin with OTHER_GUEST as its Do Not Publish subject.
  function photo(changes: Partial<MediaRow> = {}) {
    const id = randomUUID();
    const row: MediaRow = {
      id,
      eventId,
      uploaderUserId: ADMIN,
      uploadKey: `${id}/upload.jpg`,
      uploadThumbKey: `${id}/upload_thumb.webp`,
      publicKey: `${id}/public_v1_0123456789ab.jpg`,
      publicDisplayKey: `${id}/public_display_v1_0123456789ab.jpg`,
      publicThumbKey: `${id}/public_thumb_v1_0123456789ab.webp`,
      variantVersion: 1,
      processedAt: '2026-12-30T10:00:00.000Z',
      deletedAt: null,
      ...changes,
    };
    const own = {
      mediaId: id,
      userId: OTHER_GUEST,
      variantKey: `${id}/${OTHER_GUEST}_v1_0123456789ab.jpg`,
      variantThumbKey: `${id}/${OTHER_GUEST}_thumb_v1_0123456789ab.webp`,
    };
    mediaImagesStore.records.push(row);
    mediaImagesStore.subjects.push(own);
    return { row, own };
  }

  const ask = (token: string, id: string, size: string, event = eventId) =>
    fetch(`${onDisk.baseUrl}/events/${event}/media/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [id], size }),
    });
  const image = async (token: string, id: string, size: string, event?: string) =>
    MediaImagesResponse.parse(await (await ask(token, id, size, event)).json()).images[id];
  const fromDisk = (key: string) => expect.stringContaining(`/files/view/${key}?e=`) as unknown;
  const fromR2 = (key: string) => `https://r2.test/${key}?signed=true`;

  it('gives a subject and another viewer each their own file, whichever store each is on', async () => {
    const { row, own } = photo();
    const publicKey = row.publicKey ?? '';
    for (const waiting of [[], [publicKey], [own.variantKey], [publicKey, own.variantKey]]) {
      disk.reset();
      for (const key of waiting) disk.put('waiting', key, 'x');
      const link = (key: string) => (waiting.includes(key) ? fromDisk(key) : fromR2(key));
      expect(await image('token-other-guest', row.id, 'full')).toEqual({
        url: link(own.variantKey),
        cacheKey: `${own.variantKey}#v1`,
        isOwnVariant: true,
        thumbhash: null,
      });
      expect(await image('token-guest', row.id, 'full')).toEqual({
        url: link(publicKey),
        cacheKey: `${publicKey}#v1`,
        isOwnVariant: false,
        thumbhash: null,
      });
    }
  });

  it('gives a copied thumbnail from the disk, and a copied photo or display file from R2', async () => {
    const { row } = photo();
    const { publicKey, publicDisplayKey, publicThumbKey } = row;
    for (const key of [publicKey, publicDisplayKey, publicThumbKey])
      disk.put('kept', key ?? '', 'x');
    expect((await image('token-guest', row.id, 'thumbnail'))?.url).toEqual(
      fromDisk(publicThumbKey ?? ''),
    );
    expect((await image('token-guest', row.id, 'full'))?.url).toBe(fromR2(publicKey ?? ''));
    expect((await image('token-guest', row.id, 'display'))?.url).toBe(
      fromR2(publicDisplayKey ?? ''),
    );
  });

  it('gives no link to a file on the disk to anyone who may not see the photo', async () => {
    const { row } = photo();
    const unpublished = photo({ processedAt: null }).row;
    for (const { publicKey, publicThumbKey } of [row, unpublished])
      for (const key of [publicKey, publicThumbKey]) disk.put('waiting', key ?? '', 'x');

    for (const [, token] of NOT_MEMBERS)
      expect((await ask(token, row.id, 'thumbnail')).status).toBe(403);
    // Someone else's photo, for a Photographer.
    expect(await image('token-photographer', row.id, 'thumbnail')).toBeUndefined();
    expect(await image('token-guest', unpublished.id, 'thumbnail')).toBeUndefined();
    events.events.set(otherEventId, {
      deleted: false,
      albumOpen: true,
      members: new Map([[GUEST, { role: 'guest', status: 'active' }]]),
    });
    expect(await image('token-guest', row.id, 'thumbnail', otherEventId)).toBeUndefined();
  });

  it('never links to the client thumbnail on the disk (root invariant 13)', async () => {
    const id = randomUUID();
    const { row } = photo({
      id,
      uploadThumbKey: `${id}/upload_thumb.webp`,
      publicThumbKey: `${id}/upload_thumb.webp`,
    });
    disk.put('waiting', row.uploadThumbKey, 'x');
    expect(await image('token-guest', id, 'thumbnail')).toBeUndefined();
  });
});
