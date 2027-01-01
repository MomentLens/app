// S-41 API hardening, privacy, cover blur, display serving, consent, rate limits, byte caps,
// capture-time bounds, Admin-only Unknown filter, join summary, and pagination (D-213).
import { randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import {
  ErrorResponse,
  JoinEventResponse,
  ListBlurRegionsResponse,
  ListEventsResponse,
  ListPeopleResponse,
  ListPhotoFacesResponse,
  ListUploadersResponse,
  MAX_AUX_UPLOAD_BYTES,
  MAX_BLUR_REGIONS_PAGE,
  MAX_CAPTURED_AT_FUTURE_MS,
  MAX_EVENTS_PAGE,
  MAX_FILTER_LIST_PAGE,
  MAX_PHOTO_BYTES,
  MAX_THUMB_BYTES,
  MediaImagesResponse,
  PRIVACY_POLICY_VERSION,
  SetEventCoverResponse,
  SHORTCODE_ALPHABET,
} from '@momentlens/shared-types';
import type {
  BlurRegion,
  MembershipRole,
  MembershipStatus,
  PhotoFace,
} from '@momentlens/shared-types';

import { createApp } from '../../src/app';
import type { AppDeps } from '../../src/app';
import type { VerifyToken } from '../../src/middleware/auth';
import { createRateLimiter } from '../../src/middleware/rate-limit';
import type { AlbumStore, UploaderRecord } from '../../src/services/album';
import type { BlurRegionStore } from '../../src/services/blur-regions';
import type { EventRecord, EventStore, ListedEventRecord } from '../../src/services/events';
import type { FaceStore, PersonRecord } from '../../src/services/faces';
import type { InviteStore } from '../../src/services/invites';
import type { MediaStore, UploadRecord } from '../../src/services/media';
import type { MediaImagesRecord, MediaImagesStore } from '../../src/services/media-images';
import type { ConsentStore } from '../../src/services/profiles';
import type { ReferenceStore } from '../../src/services/references';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';

const ADMIN = randomUUID();
const GUEST = randomUUID();
const OTHER_GUEST = randomUUID();
const PHOTOGRAPHER = randomUUID();
const OUTSIDER = randomUUID();

const tokens = new Map([
  ['token-admin', ADMIN],
  ['token-guest', GUEST],
  ['token-other-guest', OTHER_GUEST],
  ['token-photographer', PHOTOGRAPHER],
  ['token-outsider', OUTSIDER],
]);

const verifyToken: VerifyToken = (token) => {
  const id = tokens.get(token);
  return Promise.resolve(id === undefined ? null : { id });
};

const NOW_ISO = '2026-12-26T12:00:00.000Z';
const END_ISO = '2026-12-27T12:00:00.000Z';
const HASH = 'a'.repeat(64);
const ATTEMPT = 'a1b2c3d4e5f6';

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

function newCode(): string {
  return Array.from(randomBytes(6), (byte) => SHORTCODE_ALPHABET[byte % 31]).join('');
}

function rawGet(baseUrl: string, rawPath: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const url = new URL(baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: Number(url.port),
        path: rawPath,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function errorCode(response: Response): Promise<string> {
  return ErrorResponse.parse(await response.json()).error.code;
}

describe('S-41 malformed URI, bad text, tiny blur, and capture-time bounds', () => {
  const eventId = randomUUID();
  const subEventId = randomUUID();
  const mediaId = randomUUID();
  let app: RunningApp;
  let preflightCalls = 0;

  beforeAll(async () => {
    const events: EventStore = {
      ...testDeps().events,
      findAccess: (id, userId) => {
        if (id !== eventId) return Promise.resolve(null);
        const role: MembershipRole =
          userId === ADMIN ? 'admin' : userId === PHOTOGRAPHER ? 'photographer' : 'guest';
        const status: MembershipStatus = userId === OUTSIDER ? 'removed' : 'active';
        return Promise.resolve({
          deleted: false,
          albumOpen: true,
          readable: true,
          membership: { role, status },
        });
      },
    };
    const media: MediaStore = {
      ...testDeps().media,
      start: (upload) => {
        preflightCalls += 1;
        return Promise.resolve({
          outcome: 'created',
          mediaId: upload.mediaId,
          uploadKey: upload.uploadKey,
          uploadThumbKey: upload.uploadThumbKey,
        });
      },
    };
    app = await startApp(testDeps({ verifyToken, events, media }));
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    preflightCalls = 0;
  });

  it('answers 400 invalid_request for malformed URI paths like /%ff and /events/%ff', async () => {
    for (const rawPath of ['/%ff', '/events/%ff', '/media/%ff/complete']) {
      const res = await rawGet(app.baseUrl, rawPath, { Authorization: 'Bearer token-admin' });
      expect(res.status).toBe(400);
      expect(ErrorResponse.parse(JSON.parse(res.body)).error.code).toBe('invalid_request');
    }
  });

  it('answers 400 invalid_request for NUL, lone surrogate, and invisible-only names', async () => {
    const loneHigh = String.fromCharCode(0xd83d);
    for (const badName of ['Mehndi\u0000Night', `Half ${loneHigh}`, '\u200B\u200D']) {
      const res = await fetch(`${app.baseUrl}/events`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-admin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          requestId: randomUUID(),
          name: badName,
          type: 'wedding',
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: [
            {
              name: 'Mehndi',
              startsAt: NOW_ISO,
              endsAt: END_ISO,
              venueIndex: 0,
              verificationRadiusM: 200,
            },
          ],
        }),
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('invalid_request');
    }
  });

  it('answers 400 invalid_request for tiny blur region (< 0.01)', async () => {
    const res = await fetch(`${app.baseUrl}/media/${mediaId}/blur-regions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        id: randomUUID(),
        x: 0.1,
        y: 0.1,
        width: 0.0099,
        height: 0.05,
      }),
    });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('invalid_request');
  });

  it('rejects capturedAt > now + 24h and year 0/9999 with 400 invalid_request, while accepting now + 23h', async () => {
    const tooFuture = new Date(Date.now() + MAX_CAPTURED_AT_FUTURE_MS + 60_000).toISOString();
    for (const badTime of ['0000-01-01T00:00:00.000Z', '9999-12-31T23:59:59.999Z', tooFuture]) {
      const res = await fetch(`${app.baseUrl}/events/${eventId}/media/preflight`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-guest',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          contentHash: HASH,
          subEventId,
          capturedAt: badTime,
        }),
      });
      expect(res.status).toBe(400);
      expect(await errorCode(res)).toBe('invalid_request');
    }
    expect(preflightCalls).toBe(0);

    const withinFuture = new Date(Date.now() + MAX_CAPTURED_AT_FUTURE_MS - 60_000).toISOString();
    const ok = await fetch(`${app.baseUrl}/events/${eventId}/media/preflight`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        contentHash: HASH,
        subEventId,
        capturedAt: withinFuture,
      }),
    });
    expect(ok.status).toBe(201);
    expect(preflightCalls).toBe(1);
  });
});

describe('S-41 server consent checks (403 consent_required, pre-flight exempt)', () => {
  const eventId = randomUUID();
  const subEventId = randomUUID();
  const consented = new Set<string>();
  const inviteToken = newToken();
  const inviteCode = newCode();
  const uploaded = new Map<string, number>();
  let joinCalls = 0;
  let refUploadCalls = 0;
  let refAddCalls = 0;
  let dnpCalls = 0;
  let preflightCalls = 0;
  let app: RunningApp;

  beforeAll(async () => {
    const consent: ConsentStore = {
      accepted: (userId, version) =>
        Promise.resolve(version === PRIVACY_POLICY_VERSION && consented.has(userId)),
      accept: () => Promise.resolve('created'),
    };
    const events: EventStore = {
      ...testDeps().events,
      findAccess: (id, userId) => {
        if (id !== eventId) return Promise.resolve(null);
        return Promise.resolve({
          deleted: false,
          albumOpen: true,
          readable: true,
          membership: userId === OUTSIDER ? null : { role: 'guest', status: 'active' },
        });
      },
      activateDoNotPublish: () => {
        dnpCalls += 1;
        return Promise.resolve({ outcome: 'activated', dnpActivatedAt: NOW_ISO });
      },
    };
    const invites: InviteStore = {
      ...testDeps().invites,
      join: () => {
        joinCalls += 1;
        return Promise.resolve({
          outcome: 'created',
          membership: { role: 'guest', status: 'pending' },
        });
      },
    };
    const references: ReferenceStore = {
      ...testDeps().references,
      countKept: () => {
        refUploadCalls += 1;
        return Promise.resolve(0);
      },
      add: () => {
        refAddCalls += 1;
        return Promise.resolve('added');
      },
    };
    const media: MediaStore = {
      ...testDeps().media,
      start: (upload) => {
        preflightCalls += 1;
        return Promise.resolve({
          outcome: 'created',
          mediaId: upload.mediaId,
          uploadKey: upload.uploadKey,
          uploadThumbKey: upload.uploadThumbKey,
        });
      },
    };
    app = await startApp(
      testDeps({
        verifyToken,
        consent,
        events,
        invites,
        references,
        media,
        objectSize: (key) => Promise.resolve(uploaded.get(key) ?? null),
      }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    consented.clear();
    uploaded.clear();
    joinCalls = 0;
    refUploadCalls = 0;
    refAddCalls = 0;
    dnpCalls = 0;
    preflightCalls = 0;
  });

  it('refuses POST /invites/join without consent (403 consent_required), and allows with consent', async () => {
    const refused = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: inviteToken }),
    });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe('consent_required');
    expect(joinCalls).toBe(0);

    consented.add(GUEST);
    const allowed = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: inviteCode }),
    });
    expect(allowed.status).toBe(201);
    expect(joinCalls).toBe(1);
  });

  it('refuses reference upload & completion without consent (403 consent_required), and allows with consent', async () => {
    const refId = randomUUID();
    uploaded.set(`users/${GUEST}/events/${eventId}/reference_${refId}.jpg`, 4096);

    const upRefused = await fetch(`${app.baseUrl}/events/${eventId}/references/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(upRefused.status).toBe(403);
    expect(await errorCode(upRefused)).toBe('consent_required');
    expect(refUploadCalls).toBe(0);

    const addRefused = await fetch(`${app.baseUrl}/events/${eventId}/references/${refId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(addRefused.status).toBe(403);
    expect(await errorCode(addRefused)).toBe('consent_required');
    expect(refAddCalls).toBe(0);

    consented.add(GUEST);
    const upOk = await fetch(`${app.baseUrl}/events/${eventId}/references/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(upOk.status).toBe(200);
    const addOk = await fetch(`${app.baseUrl}/events/${eventId}/references/${refId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(addOk.status).toBe(201);
  });

  it('refuses Do Not Publish activation without consent (403 consent_required), after membership check', async () => {
    const outsider = await fetch(`${app.baseUrl}/events/${eventId}/do-not-publish`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-outsider' },
    });
    expect(outsider.status).toBe(403);
    expect(await errorCode(outsider)).toBe('not_member');

    const refused = await fetch(`${app.baseUrl}/events/${eventId}/do-not-publish`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(refused.status).toBe(403);
    expect(await errorCode(refused)).toBe('consent_required');
    expect(dnpCalls).toBe(0);

    consented.add(GUEST);
    const allowed = await fetch(`${app.baseUrl}/events/${eventId}/do-not-publish`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(allowed.status).toBe(200);
    expect(dnpCalls).toBe(1);
  });

  it('keeps POST /events/:eventId/media/preflight exempt from consent checks', async () => {
    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/preflight`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentHash: HASH, subEventId }),
    });
    expect(res.status).toBe(201);
    expect(preflightCalls).toBe(1);
  });
});

describe('S-41 upload byte caps (422 file_too_large with R2 delete) and cover blur status', () => {
  const eventId = randomUUID();
  const mediaId = randomUUID();
  const objects = new Map<string, number>();
  const deletes: string[] = [];
  let failDelete = false;
  let coverOutcome: 'updated' | 'unchanged' = 'updated';
  let coverProcessedAt: string | null = null;
  let app: RunningApp;

  const uploadRow: UploadRecord = {
    id: mediaId,
    eventId,
    uploaderUserId: GUEST,
    uploadKey: `${mediaId}/upload.jpg`,
    uploadThumbKey: `${mediaId}/upload_thumb.webp`,
    uploaded: false,
  };

  beforeAll(async () => {
    const events: EventStore = {
      ...testDeps().events,
      findAccess: (id, userId) => {
        if (id !== eventId) return Promise.resolve(null);
        return Promise.resolve({
          deleted: false,
          albumOpen: true,
          readable: true,
          membership: {
            role: userId === ADMIN ? 'admin' : 'guest',
            status: userId === OUTSIDER ? 'removed' : 'active',
          },
        });
      },
      setCover: () =>
        Promise.resolve({
          outcome: coverOutcome,
          coverVersion: 1,
          coverProcessedAt,
        }),
    };
    const media: MediaStore = {
      ...testDeps().media,
      findUpload: (id) => Promise.resolve(id === mediaId ? uploadRow : null),
      complete: () => Promise.resolve({ outcome: 'completed', messageId: 1 }),
    };
    const references: ReferenceStore = {
      ...testDeps().references,
      add: () => Promise.resolve('added'),
    };
    app = await startApp(
      testDeps({
        verifyToken,
        events,
        media,
        references,
        setAvatar: () => Promise.resolve(true),
        consent: {
          accepted: () => Promise.resolve(true),
          accept: () => Promise.resolve('created'),
        },
        objectSize: (key) => Promise.resolve(objects.get(key) ?? null),
        deleteObject: (key) => {
          deletes.push(key);
          if (failDelete) return Promise.reject(new Error('R2 delete failed'));
          objects.delete(key);
          return Promise.resolve();
        },
      }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    objects.clear();
    deletes.length = 0;
    failDelete = false;
    coverOutcome = 'updated';
    coverProcessedAt = null;
  });

  it('deletes oversized media photo or thumbnail and answers 422 file_too_large (500 if delete fails)', async () => {
    objects.set(uploadRow.uploadKey, MAX_PHOTO_BYTES + 1);
    objects.set(uploadRow.uploadThumbKey, 50_000);
    const bigPhoto = await fetch(`${app.baseUrl}/media/${mediaId}/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(bigPhoto.status).toBe(422);
    expect(await errorCode(bigPhoto)).toBe('file_too_large');
    expect(deletes).toEqual([uploadRow.uploadKey]);

    deletes.length = 0;
    objects.set(uploadRow.uploadKey, MAX_PHOTO_BYTES);
    objects.set(uploadRow.uploadThumbKey, MAX_THUMB_BYTES + 1);
    const bigThumb = await fetch(`${app.baseUrl}/media/${mediaId}/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(bigThumb.status).toBe(422);
    expect(await errorCode(bigThumb)).toBe('file_too_large');
    expect(deletes).toEqual([uploadRow.uploadThumbKey]);

    deletes.length = 0;
    objects.set(uploadRow.uploadKey, MAX_PHOTO_BYTES + 1);
    objects.set(uploadRow.uploadThumbKey, MAX_THUMB_BYTES);
    failDelete = true;
    const failedDel = await fetch(`${app.baseUrl}/media/${mediaId}/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(failedDel.status).toBe(500);
    expect(await errorCode(failedDel)).toBe('internal_error');

    failDelete = false;
    deletes.length = 0;
    objects.set(uploadRow.uploadKey, MAX_PHOTO_BYTES);
    objects.set(uploadRow.uploadThumbKey, MAX_THUMB_BYTES);
    const exactOk = await fetch(`${app.baseUrl}/media/${mediaId}/complete`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(exactOk.status).toBe(200);
    expect(deletes).toEqual([]);
  });

  it('enforces 10 MB cap on cover, avatar, and reference completion with R2 delete, and reports coverStatus', async () => {
    const coverId = randomUUID();
    const coverKey = `events/${eventId}/cover_${coverId}.jpg`;
    objects.set(coverKey, MAX_AUX_UPLOAD_BYTES + 1);
    const bigCover = await fetch(`${app.baseUrl}/events/${eventId}/cover`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: coverId }),
    });
    expect(bigCover.status).toBe(422);
    expect(await errorCode(bigCover)).toBe('file_too_large');
    expect(deletes).toEqual([coverKey]);

    // Exact 10 MB cover succeeds and reports processing until worker finishes cover_process.
    deletes.length = 0;
    objects.set(coverKey, MAX_AUX_UPLOAD_BYTES);
    const okCover = await fetch(`${app.baseUrl}/events/${eventId}/cover`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: coverId }),
    });
    expect(okCover.status).toBe(200);
    expect(SetEventCoverResponse.parse(await okCover.json()).coverStatus).toBe('processing');

    coverOutcome = 'unchanged';
    coverProcessedAt = NOW_ISO;
    const readyCover = await fetch(`${app.baseUrl}/events/${eventId}/cover`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-admin', 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: coverId }),
    });
    expect(readyCover.status).toBe(200);
    expect(SetEventCoverResponse.parse(await readyCover.json()).coverStatus).toBe('ready');

    // Avatar 10 MB + 1
    deletes.length = 0;
    const avatarId = randomUUID();
    const avatarKey = `users/${GUEST}/avatar_${avatarId}.jpg`;
    objects.set(avatarKey, MAX_AUX_UPLOAD_BYTES + 1);
    const bigAvatar = await fetch(`${app.baseUrl}/profiles/me/avatar`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ uploadId: avatarId }),
    });
    expect(bigAvatar.status).toBe(422);
    expect(await errorCode(bigAvatar)).toBe('file_too_large');
    expect(deletes).toEqual([avatarKey]);

    // Reference 10 MB + 1
    deletes.length = 0;
    const refId = randomUUID();
    const refKey = `users/${GUEST}/events/${eventId}/reference_${refId}.jpg`;
    objects.set(refKey, MAX_AUX_UPLOAD_BYTES + 1);
    const bigRef = await fetch(`${app.baseUrl}/events/${eventId}/references/${refId}`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(bigRef.status).toBe(422);
    expect(await errorCode(bigRef)).toBe('file_too_large');
    expect(deletes).toEqual([refKey]);
  });
});

describe('S-41 display image serving (2048 px), Admin-only Unknown filter, join summary, and pagination', () => {
  const eventId = randomUUID();
  const otherEventId = randomUUID();
  const mediaId = randomUUID();
  const clusterId = randomUUID();
  let app: RunningApp;

  let listedEvents: ListedEventRecord[] = [];
  let uploadersList: UploaderRecord[] = [];
  let peopleList: PersonRecord[] = [];
  let regionsList: BlurRegion[] = [];
  let facesStrip: PhotoFace[] = [];
  let mediaRecords: MediaImagesRecord[] = [];
  let albumQueryCalls = 0;
  let joinStatus: 'active' | 'pending' = 'active';
  const joinedRecord: EventRecord = {
    id: eventId,
    name: 'Zoya Wedding',
    type: 'wedding',
    role: 'guest',
    coverKey: `events/${eventId}/cover_public_v1_${ATTEMPT}.jpg`,
    startsAt: NOW_ISO,
    endsAt: END_ISO,
    archivedAt: null,
    albumOpen: true,
    deletedAt: null,
  };

  beforeAll(async () => {
    const events: EventStore = {
      ...testDeps().events,
      listForMember: () => Promise.resolve(listedEvents),
      listJoinRequests: () =>
        Promise.resolve([
          { eventId: otherEventId, eventName: 'Other', role: 'guest', requestedAt: NOW_ISO },
        ]),
      findAccess: (id, userId) => {
        if (id !== eventId) return Promise.resolve(null);
        const role: MembershipRole =
          userId === ADMIN ? 'admin' : userId === PHOTOGRAPHER ? 'photographer' : 'guest';
        return Promise.resolve({
          deleted: false,
          albumOpen: true,
          readable: true,
          membership: userId === OUTSIDER ? null : { role, status: 'active' },
        });
      },
    };
    const album: AlbumStore = {
      query: () => {
        albumQueryCalls += 1;
        return Promise.resolve({ media: [], sectionCounts: [], changeNumber: 0 });
      },
      uploaders: () => Promise.resolve(uploadersList),
    };
    const faces: FaceStore = {
      people: () => Promise.resolve(peopleList),
      photoFaces: () => Promise.resolve(facesStrip),
    };
    const blurRegions: BlurRegionStore = {
      ...testDeps().blurRegions,
      access: (id, userId) => {
        if (id !== mediaId) return Promise.resolve({ outcome: 'not_found' });
        if (userId === OUTSIDER) return Promise.resolve({ outcome: 'not_member' });
        return Promise.resolve({
          outcome: 'active',
          role: userId === ADMIN ? 'admin' : userId === PHOTOGRAPHER ? 'photographer' : 'guest',
        });
      },
      list: (_id, drawnBy) =>
        Promise.resolve(
          drawnBy === null
            ? regionsList
            : regionsList.filter((region) => region.drawnBy.userId === drawnBy),
        ),
    };
    const mediaImages: MediaImagesStore = {
      findForServing: (id, mediaIds) =>
        Promise.resolve(mediaRecords.filter((r) => r.eventId === id && mediaIds.includes(r.id))),
    };
    const invites: InviteStore = {
      ...testDeps().invites,
      join: () =>
        Promise.resolve({
          outcome: 'created',
          membership: { role: 'guest', status: joinStatus },
        }),
      findEventForInvite: () => Promise.resolve(joinStatus === 'active' ? joinedRecord : null),
    };

    app = await startApp(
      testDeps({
        verifyToken,
        consent: {
          accepted: () => Promise.resolve(true),
          accept: () => Promise.resolve('created'),
        },
        events,
        album,
        faces,
        blurRegions,
        mediaImages,
        invites,
      }),
    );
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    listedEvents = [];
    uploadersList = [];
    peopleList = [];
    regionsList = [];
    facesStrip = [];
    mediaRecords = [];
    albumQueryCalls = 0;
    joinStatus = 'active';
  });

  it('serves display keys (or falls back to full keys) while keeping DNP subject variants isolated', async () => {
    const withDisplay = randomUUID();
    const fallbackOnly = randomUUID();
    const subId = randomUUID();
    mediaRecords = [
      {
        id: withDisplay,
        eventId,
        uploaderUserId: ADMIN,
        uploadKey: `${withDisplay}/upload.jpg`,
        uploadThumbKey: `${withDisplay}/upload_thumb.webp`,
        publicKey: `${withDisplay}/public_v1_${ATTEMPT}.jpg`,
        publicDisplayKey: `${withDisplay}/public_display_v1_${ATTEMPT}.jpg`,
        publicThumbKey: `${withDisplay}/public_thumb_v1_${ATTEMPT}.webp`,
        variantVersion: 1,
        processedAt: NOW_ISO,
        deletedAt: null,
        variantKey: `${withDisplay}/${subId}_v1_${ATTEMPT}.jpg`,
        variantDisplayKey: `${withDisplay}/${subId}_display_v1_${ATTEMPT}.jpg`,
        variantThumbKey: `${withDisplay}/${subId}_thumb_v1_${ATTEMPT}.webp`,
      },
      {
        id: fallbackOnly,
        eventId,
        uploaderUserId: ADMIN,
        uploadKey: `${fallbackOnly}/upload.jpg`,
        uploadThumbKey: `${fallbackOnly}/upload_thumb.webp`,
        publicKey: `${fallbackOnly}/public_v1_${ATTEMPT}.jpg`,
        publicDisplayKey: null,
        publicThumbKey: `${fallbackOnly}/public_thumb_v1_${ATTEMPT}.webp`,
        variantVersion: 1,
        processedAt: NOW_ISO,
        deletedAt: null,
        variantKey: null,
        variantDisplayKey: null,
        variantThumbKey: null,
      },
    ];

    const res = await fetch(`${app.baseUrl}/events/${eventId}/media/images`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ mediaIds: [withDisplay, fallbackOnly], size: 'display' }),
    });
    expect(res.status).toBe(200);
    const body = MediaImagesResponse.parse(await res.json());
    expect(body.images[withDisplay]?.cacheKey).toBe(
      `${withDisplay}/${subId}_display_v1_${ATTEMPT}.jpg#v1`,
    );
    expect(body.images[withDisplay]?.isOwnVariant).toBe(true);
    expect(body.images[fallbackOnly]?.cacheKey).toBe(`${fallbackOnly}/public_v1_${ATTEMPT}.jpg#v1`);
    expect(body.images[fallbackOnly]?.isOwnVariant).toBe(false);
  });

  it('refuses Guests filtering by clusterId (403 wrong_role) and strips Unknown faces for Guests', async () => {
    const guestAlbum = await fetch(
      `${app.baseUrl}/events/${eventId}/media?clusterId=${clusterId}`,
      { headers: { Authorization: 'Bearer token-guest' } },
    );
    expect(guestAlbum.status).toBe(403);
    expect(await errorCode(guestAlbum)).toBe('wrong_role');
    expect(albumQueryCalls).toBe(0);

    const adminAlbum = await fetch(
      `${app.baseUrl}/events/${eventId}/media?clusterId=${clusterId}`,
      { headers: { Authorization: 'Bearer token-admin' } },
    );
    expect(adminAlbum.status).toBe(200);
    expect(albumQueryCalls).toBe(1);

    facesStrip = [
      { kind: 'person', userId: ADMIN, fullName: 'Admin' },
      { kind: 'unknown', clusterId },
    ];
    const guestFaces = ListPhotoFacesResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events/${eventId}/media/${mediaId}/faces`, {
          headers: { Authorization: 'Bearer token-guest' },
        })
      ).json(),
    );
    expect(guestFaces.faces).toEqual([{ kind: 'person', userId: ADMIN, fullName: 'Admin' }]);

    const adminFaces = ListPhotoFacesResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events/${eventId}/media/${mediaId}/faces`, {
          headers: { Authorization: 'Bearer token-admin' },
        })
      ).json(),
    );
    expect(adminFaces.faces).toEqual(facesStrip);
  });

  it('returns joined EventSummary on active join and null on pending join', async () => {
    joinStatus = 'active';
    const activeRes = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: newToken() }),
    });
    expect(activeRes.status).toBe(201);
    const activeBody = JoinEventResponse.parse(await activeRes.json());
    expect(activeBody.event?.id).toBe(eventId);
    expect(activeBody.event?.cover?.cacheKey).toBe(joinedRecord.coverKey);

    joinStatus = 'pending';
    const pendingRes = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: newToken() }),
    });
    expect(pendingRes.status).toBe(201);
    const pendingBody = JoinEventResponse.parse(await pendingRes.json());
    expect(pendingBody.event).toBeNull();
  });

  it('paginates GET /events, uploaders, people, and blur-regions with cursor validation', async () => {
    // 52 events -> page 1 has 50 + joinRequests, page 2 has 2 + [] + nextCursor null
    listedEvents = Array.from({ length: MAX_EVENTS_PAGE + 2 }, (_, i) => ({
      id: randomUUID(),
      name: `Event ${i}`,
      type: 'wedding' as const,
      role: 'guest' as const,
      coverKey: null,
      startsAt: new Date(Date.parse(NOW_ISO) + i * 60_000).toISOString(),
      endsAt: END_ISO,
      archivedAt: null,
      albumOpen: true,
      deletedAt: null,
      lastViewedAt: null,
      latestActivityAt: null,
    }));
    const evPage1 = ListEventsResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events`, {
          headers: { Authorization: 'Bearer token-guest' },
        })
      ).json(),
    );
    expect(evPage1.events).toHaveLength(MAX_EVENTS_PAGE);
    expect(evPage1.joinRequests).toHaveLength(1);
    expect(evPage1.nextCursor).toBeTruthy();

    const evPage2 = ListEventsResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events?cursor=${encodeURIComponent(evPage1.nextCursor!)}`, {
          headers: { Authorization: 'Bearer token-guest' },
        })
      ).json(),
    );
    expect(evPage2.events).toHaveLength(2);
    expect(evPage2.joinRequests).toEqual([]);
    expect(evPage2.nextCursor).toBeNull();

    const badEvCursor = await fetch(`${app.baseUrl}/events?cursor=not-valid`, {
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(badEvCursor.status).toBe(400);

    // Two more uploaders than a page holds
    uploadersList = Array.from({ length: MAX_FILTER_LIST_PAGE + 2 }, (_, i) => ({
      userId: randomUUID(),
      fullName: `Uploader ${i}`,
      role: 'guest' as const,
      photoCount: 1000 - i,
      avatarKey: null,
      dnpActive: false,
    }));
    const upPage1 = ListUploadersResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events/${eventId}/media/uploaders`, {
          headers: { Authorization: 'Bearer token-guest' },
        })
      ).json(),
    );
    expect(upPage1.uploaders).toHaveLength(MAX_FILTER_LIST_PAGE);
    expect(upPage1.nextCursor).toBeTruthy();

    const upPage2 = ListUploadersResponse.parse(
      await (
        await fetch(
          `${app.baseUrl}/events/${eventId}/media/uploaders?cursor=${encodeURIComponent(upPage1.nextCursor!)}`,
          { headers: { Authorization: 'Bearer token-guest' } },
        )
      ).json(),
    );
    expect(upPage2.uploaders).toHaveLength(2);
    expect(upPage2.nextCursor).toBeNull();

    // Two more people than a page holds
    peopleList = Array.from({ length: MAX_FILTER_LIST_PAGE + 2 }, (_, i) => ({
      userId: randomUUID(),
      fullName: `Person ${i}`,
      photoCount: 1000 - i,
      avatarKey: null,
      dnpActive: false,
    }));
    const pePage1 = ListPeopleResponse.parse(
      await (
        await fetch(`${app.baseUrl}/events/${eventId}/media/people`, {
          headers: { Authorization: 'Bearer token-guest' },
        })
      ).json(),
    );
    expect(pePage1.people).toHaveLength(MAX_FILTER_LIST_PAGE);
    expect(pePage1.nextCursor).toBeTruthy();

    const pePage2 = ListPeopleResponse.parse(
      await (
        await fetch(
          `${app.baseUrl}/events/${eventId}/media/people?cursor=${encodeURIComponent(pePage1.nextCursor!)}`,
          { headers: { Authorization: 'Bearer token-guest' } },
        )
      ).json(),
    );
    expect(pePage2.people).toHaveLength(2);
    expect(pePage2.nextCursor).toBeNull();

    // 52 blur regions
    regionsList = Array.from({ length: MAX_BLUR_REGIONS_PAGE + 2 }, (_, i) => ({
      id: randomUUID(),
      x: 0.1,
      y: 0.1,
      width: 0.2,
      height: 0.2,
      drawnBy: { userId: ADMIN, fullName: 'Admin' },
      createdAt: new Date(Date.parse(NOW_ISO) + i * 1000).toISOString(),
    }));
    const brPage1 = ListBlurRegionsResponse.parse(
      await (
        await fetch(`${app.baseUrl}/media/${mediaId}/blur-regions`, {
          headers: { Authorization: 'Bearer token-admin' },
        })
      ).json(),
    );
    expect(brPage1.regions).toHaveLength(MAX_BLUR_REGIONS_PAGE);
    expect(brPage1.nextCursor).toBeTruthy();

    const brPage2 = ListBlurRegionsResponse.parse(
      await (
        await fetch(
          `${app.baseUrl}/media/${mediaId}/blur-regions?cursor=${encodeURIComponent(brPage1.nextCursor!)}`,
          { headers: { Authorization: 'Bearer token-admin' } },
        )
      ).json(),
    );
    expect(brPage2.regions).toHaveLength(2);
    expect(brPage2.nextCursor).toBeNull();
  });
});

describe('S-41 rate limits (429 rate_limited with Retry-After)', () => {
  const eventId = randomUUID();
  const mediaId = randomUUID();
  const liveToken = newToken();
  let lookupsWait: Promise<void> | null = null;
  let app: RunningApp;

  beforeAll(async () => {
    const baseDeps = testDeps({
      verifyToken,
      consent: { accepted: () => Promise.resolve(true), accept: () => Promise.resolve('created') },
      events: {
        ...testDeps().events,
        create: () =>
          Promise.resolve({
            outcome: 'created',
            event: {
              id: randomUUID(),
              name: 'Wedding',
              type: 'wedding',
              role: 'admin',
              coverKey: null,
              startsAt: NOW_ISO,
              endsAt: END_ISO,
              archivedAt: null,
              albumOpen: false,
              deletedAt: null,
            },
          }),
        findAccess: () =>
          Promise.resolve({
            deleted: false,
            albumOpen: true,
            readable: true,
            membership: { role: 'guest', status: 'active' },
          }),
      },
      invites: {
        ...testDeps().invites,
        resolve: async (lookup) => {
          await lookupsWait;
          return 'token' in lookup && lookup.token === liveToken
            ? {
                role: 'guest',
                event: {
                  id: eventId,
                  name: 'Wedding',
                  coverKey: null,
                  startsAt: NOW_ISO,
                  endsAt: END_ISO,
                  venueNames: ['Hall'],
                },
                membership: null,
              }
            : null;
        },
        join: () =>
          Promise.resolve({
            outcome: 'created',
            membership: { role: 'guest', status: 'pending' },
          }),
      },
      references: {
        ...testDeps().references,
        countKept: () => Promise.resolve(0),
      },
      blurRegions: {
        ...testDeps().blurRegions,
        add: () => Promise.resolve({ outcome: 'added', role: 'guest' }),
        list: () => Promise.resolve([]),
      },
    });
    // Explicitly omit any test override so createApp uses production default rate limits.
    const prodDeps: AppDeps = { ...baseDeps };
    delete (prodDeps as { rateLimiter?: unknown }).rateLimiter;

    const server = createApp(prodDeps).listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const addr = server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    app = {
      baseUrl: `http://127.0.0.1:${port}`,
      async close() {
        server.close();
        await new Promise<void>((resolve) => server.once('close', resolve));
      },
    };
  });

  afterAll(async () => {
    await app.close();
  });

  it('throttles per-IP failed invite lookups after 60/min without throttling valid lookups or other IPs', async () => {
    // 62 valid lookups from one IP succeed and never consume the failure budget.
    for (let i = 0; i < 62; i += 1) {
      const ok = await fetch(`${app.baseUrl}/invites/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ token: liveToken }),
      });
      expect(ok.status).toBe(200);
    }
    // 60 failed lookups return 404; the 61st returns 429 rate_limited with Retry-After.
    for (let i = 0; i < 60; i += 1) {
      const miss = await fetch(`${app.baseUrl}/invites/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ token: newToken() }),
      });
      expect(miss.status).toBe(404);
    }
    const limited = await fetch(`${app.baseUrl}/invites/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
      body: JSON.stringify({ token: newToken() }),
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await errorCode(limited)).toBe('rate_limited');

    // Another IP is unaffected.
    const otherIp = await fetch(`${app.baseUrl}/invites/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.11' },
      body: JSON.stringify({ token: liveToken }),
    });
    expect(otherIp.status).toBe(200);
  });

  it('answers no more than 40 lookups at once from one address, however many arrive together', async () => {
    let refused = 0;
    const refusals = Promise.withResolvers<void>();
    const guess = async () => {
      const { status } = await fetch(`${app.baseUrl}/invites/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.40' },
        body: JSON.stringify({ token: newToken() }),
      });
      if (status === 429 && (refused += 1) === 40) refusals.resolve();
      return status;
    };
    // Every lookup let through waits until 40 have been refused, so no timing decides the count.
    lookupsWait = refusals.promise;
    const statuses = await Promise.all(Array.from({ length: 80 }, guess));
    lookupsWait = null;
    expect(statuses.filter((status) => status === 404).length).toBe(40);
    expect(statuses.filter((status) => status === 429).length).toBe(40);
    // The 40 failures count toward the 60 a minute, so 20 more are answered and the next waits.
    for (let i = 0; i < 20; i += 1) expect(await guess()).toBe(404);
    expect(await guess()).toBe(429);
  });

  it('counts only the events an account made toward 5 an hour, not retries or refused bodies', async () => {
    const create = (requestId: string, name = 'Wedding') =>
      fetch(`${app.baseUrl}/events`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token-photographer', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          requestId,
          name,
          type: 'wedding',
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: [
            {
              name: 'Mehndi',
              startsAt: NOW_ISO,
              endsAt: END_ISO,
              venueIndex: 0,
              verificationRadiusM: 200,
            },
          ],
        }),
      }).then((res) => res.status);
    for (let i = 0; i < 6; i += 1) expect(await create(randomUUID(), '')).toBe(400);
    const last = randomUUID();
    for (let i = 0; i < 4; i += 1) expect(await create(randomUUID())).toBe(201);
    expect(await create(last)).toBe(201);
    // The answer to the fifth was lost, and the app sends it again.
    expect(await create(last)).toBe(201);
    expect(await create(last)).toBe(201);
    expect(await create(randomUUID())).toBe(429);
  });

  it('holds creates that arrive together to the same 5 an hour', async () => {
    const statuses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${app.baseUrl}/events`, {
          method: 'POST',
          headers: { Authorization: 'Bearer token-outsider', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            requestId: randomUUID(),
            name: 'Wedding',
            type: 'wedding',
            venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
            subEvents: [
              {
                name: 'Mehndi',
                startsAt: NOW_ISO,
                endsAt: END_ISO,
                venueIndex: 0,
                verificationRadiusM: 200,
              },
            ],
          }),
        }).then((res) => res.status),
      ),
    );
    expect(statuses.filter((status) => status === 201).length).toBe(5);
  });

  it('throttles per-account event creates (5/hr) and invite joins (5/min) without locking out shared Wi-Fi', async () => {
    const validEventBody = () =>
      JSON.stringify({
        requestId: randomUUID(),
        name: 'Wedding',
        type: 'wedding',
        venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
        subEvents: [
          {
            name: 'Mehndi',
            startsAt: NOW_ISO,
            endsAt: END_ISO,
            venueIndex: 0,
            verificationRadiusM: 200,
          },
        ],
      });

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${app.baseUrl}/events`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-admin',
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.5',
        },
        body: validEventBody(),
      });
      expect(res.status).toBe(201);
    }
    const sixthEvent = await fetch(`${app.baseUrl}/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-admin',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.5',
      },
      body: validEventBody(),
    });
    expect(sixthEvent.status).toBe(429);
    expect(Number(sixthEvent.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await errorCode(sixthEvent)).toBe('rate_limited');

    // Another account on the SAME Wi-Fi IP is unaffected.
    const otherAccount = await fetch(`${app.baseUrl}/events`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.5',
      },
      body: validEventBody(),
    });
    expect(otherAccount.status).toBe(201);

    // Invite joins: 5/min per account.
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${app.baseUrl}/invites/join`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-guest',
          'Content-Type': 'application/json',
          'X-Forwarded-For': '198.51.100.5',
        },
        body: JSON.stringify({ token: liveToken }),
      });
      expect(res.status).toBe(201);
    }
    const sixthJoin = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-guest',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.5',
      },
      body: JSON.stringify({ token: liveToken }),
    });
    expect(sixthJoin.status).toBe(429);
    expect(await errorCode(sixthJoin)).toBe('rate_limited');

    // Another account on the same IP still joins.
    const otherJoin = await fetch(`${app.baseUrl}/invites/join`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token-other-guest',
        'Content-Type': 'application/json',
        'X-Forwarded-For': '198.51.100.5',
      },
      body: JSON.stringify({ token: liveToken }),
    });
    expect(otherJoin.status).toBe(201);
  });

  it('throttles per-account reference uploads (15/hr) and blur-region writes (60/min)', async () => {
    for (let i = 0; i < 15; i += 1) {
      const res = await fetch(`${app.baseUrl}/events/${eventId}/references/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token-guest' },
      });
      expect(res.status).toBe(200);
    }
    const sixteenthRef = await fetch(`${app.baseUrl}/events/${eventId}/references/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest' },
    });
    expect(sixteenthRef.status).toBe(429);
    expect(await errorCode(sixteenthRef)).toBe('rate_limited');

    for (let i = 0; i < 60; i += 1) {
      const res = await fetch(`${app.baseUrl}/media/${mediaId}/blur-regions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: randomUUID(), x: 0.1, y: 0.1, width: 0.1, height: 0.1 }),
      });
      expect(res.status).toBe(201);
    }
    const sixtyFirstBlur = await fetch(`${app.baseUrl}/media/${mediaId}/blur-regions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token-guest', 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: randomUUID(), x: 0.1, y: 0.1, width: 0.1, height: 0.1 }),
    });
    expect(sixtyFirstBlur.status).toBe(429);
    expect(await errorCode(sixtyFirstBlur)).toBe('rate_limited');
  });

  it('enforces the 50/day per-account invite join cap across minute windows', async () => {
    let clock = Date.parse('2026-12-26T10:00:00.000Z');
    const dailyApp = await startApp(
      testDeps({
        verifyToken,
        consent: {
          accepted: () => Promise.resolve(true),
          accept: () => Promise.resolve('created'),
        },
        invites: {
          ...testDeps().invites,
          join: () =>
            Promise.resolve({
              outcome: 'created',
              membership: { role: 'guest', status: 'pending' },
            }),
        },
        rateLimiter: createRateLimiter({ now: () => clock }),
      }),
    );
    try {
      for (let batch = 0; batch < 10; batch += 1) {
        for (let i = 0; i < 5; i += 1) {
          const res = await fetch(`${dailyApp.baseUrl}/invites/join`, {
            method: 'POST',
            headers: {
              Authorization: 'Bearer token-guest',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ token: liveToken }),
          });
          expect(res.status).toBe(201);
        }
        clock += 61_000;
      }
      const fiftyFirst = await fetch(`${dailyApp.baseUrl}/invites/join`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-guest',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ token: liveToken }),
      });
      expect(fiftyFirst.status).toBe(429);
      expect(Number(fiftyFirst.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(await errorCode(fiftyFirst)).toBe('rate_limited');
    } finally {
      await dailyApp.close();
    }
  });
});
