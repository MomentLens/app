// POST /events, GET /events, GET /events/{eventId}, the two cover endpoints, the two settings
// endpoints and the two album endpoints (D-110, D-115, D-118, D-142, D-161, arch §3). The event
// store is an in-memory fake keyed by user, so these tests check what the API does with each answer
// the store gives. rls.test.ts runs the real store, create_event, list_my_events, get_my_event, the
// join request list, event_settings, update_event_settings, album_status and the album write
// against the dev project.
// URLs are signed by the real R2 presigner with test credentials.
import { gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import {
  ActivateDoNotPublishResponse,
  AlbumStatusResponse,
  CreateCoverUploadResponse,
  ArchiveEventResponse,
  CreateEventResponse,
  DeleteEventResponse,
  ErrorResponse,
  GetEventResponse,
  GetEventSettingsResponse,
  ListEventsResponse,
  MarkEventViewedResponse,
  MAX_EVENT_SPAN_MS,
  SetAlbumResponse,
  SetEventCoverResponse,
  UpdateEventSettingsResponse,
  VERIFICATION_RADIUS_DEFAULT_M,
} from '@momentlens/shared-types';
import type {
  ApprovalMode,
  CreateEventRequest,
  JoinRequest,
  MembershipRole,
  MembershipStatus,
  SubEventInput,
  UpdateEventSettingsRequest,
} from '@momentlens/shared-types';

import type { AppDeps } from '../../src/app';
import type { VerifyToken } from '../../src/middleware/auth';
import type {
  ActivateDnpResult,
  AlbumStatusRecord,
  CallerEvent,
  CreateEventResult,
  MemberAccess,
  EventRecord,
  ListedEventRecord,
  EventStore,
  SettingsRecord,
  SetCoverResult,
  UpdateSettingsResult,
  AlbumWrite,
  LifecycleWrite,
} from '../../src/services/events';
import { startApp, TEST_R2, testDeps } from '../support/app';
import { fakeReadable } from '../support/deleted-window';
import type { RunningApp } from '../support/app';
import { recordingNotifier } from '../support/fake-push';

const A = randomUUID();
const B = randomUUID();
// One user per role and status, for the tests that seed an event with all of them as members.
const G = randomUUID();
const P = randomUUID();
const PENDING = randomUUID();
const PENDING_PHOTOGRAPHER = randomUUID();
const BLOCKED = randomUUID();
const REMOVED = randomUUID();
// A second active Photographer, for the album status that names those with no upload.
const P2 = randomUUID();

// Every user's profile name, for the pending Photographers the settings name and the Photographers
// the album status names.
const NAMES = new Map<string, string>([
  [PENDING_PHOTOGRAPHER, 'Kamran Studio'],
  [P, 'Zara Lens'],
  [P2, 'Asad Photos'],
]);

const tokens = new Map([
  ['token-a', A],
  ['token-b', B],
  ['token-guest', G],
  ['token-photographer', P],
  ['token-pending', PENDING],
  ['token-pending-photographer', PENDING_PHOTOGRAPHER],
  ['token-blocked', BLOCKED],
  ['token-removed', REMOVED],
  ['token-photographer-2', P2],
]);

const verifyToken: VerifyToken = (token) => {
  const id = tokens.get(token);
  return Promise.resolve(id === undefined ? null : { id });
};

interface FakeEvent {
  id: string;
  requestId: string;
  name: string;
  type: EventRecord['type'];
  description: string | null;
  approvalMode: ApprovalMode;
  coverKey: string | null;
  startsAt: string;
  endsAt: string;
  archivedAt: string | null;
  deleted: boolean;
  // When it was deleted, and whether that is inside the 14-day window, which the real store asks
  // deleted_event_readable (D-185).
  deletedAt: string | null;
  windowOpen: boolean;
  albumOpen: boolean;
  // Finished uploads not deleted, and the users who made them, as album_status counts them.
  uploadCount: number;
  uploaders: Set<string>;
  members: Map<string, { role: MembershipRole; status: MembershipStatus }>;
  acceptedReferences: Set<string>;
  dnpActivatedAt: Map<string, string>;
  checkIns: Map<string, string[]>;
  manualCheckIns: Set<string>;
  // A column the real row has and no response may carry, to check the API drops it.
  qrSecret: string;
}

// When every seeded join request was made. The real store reads membership.requested_at.
const REQUESTED_AT = '2026-12-01T10:00:00.000Z';
// What the fake's delete and archive set. The real store writes now().
const DELETED_AT = '2026-12-12T09:00:00.000Z';
const ARCHIVED_AT = '2026-12-12T08:00:00.000Z';

// Answers as create_event, list_my_events and the join request list do: a repeat from the creator
// returns the first event, anyone else's is taken, a soft-deleted event is gone, a list holds active
// memberships only, and the join requests are the caller's own pending rows.
class FakeEvents implements EventStore {
  readonly events = new Map<string, FakeEvent>();
  readonly creates: { userId: string; request: CreateEventRequest }[] = [];
  readonly covers: { eventId: string; key: string }[] = [];
  readonly settingsWrites: {
    eventId: string;
    request: UpdateEventSettingsRequest;
    maxGuests: number;
  }[] = [];
  readonly albumWrites: { eventId: string; open: boolean }[] = [];
  // Each caller's membership.last_viewed_at, by `${eventId}:${userId}`, and every viewed write.
  readonly viewedAt = new Map<string, string>();
  readonly viewedWrites: { eventId: string; userId: string }[] = [];
  // What the next viewed write stores as now().
  now = '2026-12-10T15:00:00.000Z';
  readonly dnpActivations: { eventId: string; userId: string }[] = [];
  readonly lifecycleWrites: { eventId: string; kind: 'delete' | 'archive' }[] = [];
  failWith: Error | null = null;
  unknownUsers = new Set<string>();

  seed(
    members: Record<string, [MembershipRole, MembershipStatus]>,
    extra: Partial<FakeEvent> = {},
  ) {
    const event: FakeEvent = {
      id: randomUUID(),
      requestId: randomUUID(),
      name: 'Seeded Event',
      type: 'wedding',
      description: null,
      approvalMode: 'auto',
      coverKey: null,
      startsAt: '2026-12-10T14:00:00.000Z',
      endsAt: '2026-12-11T23:00:00.000Z',
      archivedAt: null,
      deleted: false,
      deletedAt: null,
      windowOpen: false,
      albumOpen: false,
      uploadCount: 0,
      uploaders: new Set(),
      members: new Map(
        Object.entries(members).map(([user, [role, status]]) => [user, { role, status }]),
      ),
      qrSecret: 'c2VjcmV0LXNob3VsZC1uZXZlci1sZWF2ZQ',
      acceptedReferences: new Set(),
      dnpActivatedAt: new Map(),
      checkIns: new Map(),
      manualCheckIns: new Set(),
      ...extra,
    };
    this.events.set(event.id, event);
    return event;
  }

  private record(event: FakeEvent, userId: string): EventRecord {
    const role = event.members.get(userId)?.role ?? 'guest';
    // Cast: the real store's row parse drops every column the record does not name.
    return {
      id: event.id,
      name: event.name,
      type: event.type,
      role,
      coverKey: event.coverKey,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      archivedAt: event.archivedAt,
      albumOpen: event.albumOpen,
      deletedAt: event.deleted ? event.deletedAt : null,
      qrSecret: event.qrSecret,
    } as EventRecord;
  }

  create(userId: string, request: CreateEventRequest): Promise<CreateEventResult> {
    this.creates.push({ userId, request });
    if (this.failWith) return Promise.reject(this.failWith);
    if (this.unknownUsers.has(userId)) return Promise.resolve({ outcome: 'no_account' });
    const existing = [...this.events.values()].find((e) => e.requestId === request.requestId);
    if (existing) {
      if (existing.members.get(userId)?.role !== 'admin') {
        return Promise.resolve({ outcome: 'taken' });
      }
      if (existing.deleted) return Promise.resolve({ outcome: 'gone' });
      return Promise.resolve({ outcome: 'repeated', event: this.record(existing, userId) });
    }
    const starts = request.subEvents.map((s) => Date.parse(s.startsAt));
    const ends = request.subEvents.map((s) => Date.parse(s.endsAt));
    const event = this.seed(
      { [userId]: ['admin', 'active'] },
      {
        requestId: request.requestId,
        name: request.name,
        type: request.type,
        startsAt: new Date(Math.min(...starts)).toISOString(),
        endsAt: new Date(Math.max(...ends)).toISOString(),
      },
    );
    return Promise.resolve({ outcome: 'created', event: this.record(event, userId) });
  }

  listForMember(userId: string): Promise<ListedEventRecord[]> {
    if (this.failWith) return Promise.reject(this.failWith);
    // list_my_events computes the dot's timestamps in Postgres, so the fake answers null for both.
    return Promise.resolve(
      [...this.events.values()]
        .filter((e) => {
          const member = e.members.get(userId);
          return member?.status === 'active' && fakeReadable(e, member.role);
        })
        .map((e) => ({ ...this.record(e, userId), lastViewedAt: null, latestActivityAt: null })),
    );
  }

  listJoinRequests(userId: string): Promise<JoinRequest[]> {
    if (this.failWith) return Promise.reject(this.failWith);
    return Promise.resolve(
      [...this.events.values()].flatMap((e) => {
        const member = e.members.get(userId);
        if (e.deleted || member?.status !== 'pending' || member.role === 'admin') return [];
        return [{ eventId: e.id, eventName: e.name, role: member.role, requestedAt: REQUESTED_AT }];
      }),
    );
  }

  // Hands back a live event to every caller, where the real get_my_event returns it only to an
  // active member. So each refusal of a live event below is the service's own check holding, not
  // the store's. A deleted event comes back only as get_my_event sends it, to an active member
  // while deleted_event_readable holds, because that is the store's decision (D-185).
  findForCaller(eventId: string, userId: string): Promise<CallerEvent | null> {
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId.toLowerCase());
    if (event === undefined) return Promise.resolve(null);
    const member = event.members.get(userId);
    const hidden =
      event.deleted && !(member?.status === 'active' && fakeReadable(event, member.role));
    return Promise.resolve({
      deleted: event.deleted,
      membership: member ?? null,
      event: hidden ? null : this.record(event, userId),
      verification: hidden
        ? null
        : {
            everySubEvent:
              event.manualCheckIns.has(userId) ||
              ['admin', 'photographer'].includes(event.members.get(userId)?.role ?? ''),
            subEventIds: event.checkIns.get(userId) ?? [],
          },
      dnpActivatedAt: hidden ? null : (event.dnpActivatedAt.get(userId) ?? null),
    });
  }

  findAccess(eventId: string, userId: string): Promise<MemberAccess | null> {
    const event = this.events.get(eventId.toLowerCase());
    if (event === undefined) return Promise.resolve(null);
    return Promise.resolve({
      deleted: event.deleted,
      albumOpen: event.albumOpen,
      readable: fakeReadable(event, event.members.get(userId)?.role),
      membership: event.members.get(userId) ?? null,
    });
  }

  // As the delete's two statements: set deleted_at where it is null, or answer the one set.
  markDeleted(eventId: string): Promise<LifecycleWrite | null> {
    this.lifecycleWrites.push({ eventId, kind: 'delete' });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined) return Promise.resolve(null);
    const changed = !event.deleted;
    if (changed) {
      event.deleted = true;
      event.windowOpen = true;
      event.deletedAt = DELETED_AT;
    }
    return Promise.resolve(event.deletedAt === null ? null : { at: event.deletedAt, changed });
  }

  // As the archive's two statements, which skip a deleted event.
  markArchived(eventId: string): Promise<LifecycleWrite | null> {
    this.lifecycleWrites.push({ eventId, kind: 'archive' });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve(null);
    const changed = event.archivedAt === null;
    event.archivedAt ??= ARCHIVED_AT;
    return Promise.resolve({ at: event.archivedAt, changed });
  }

  setCover(eventId: string, key: string): Promise<SetCoverResult> {
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve({ outcome: 'not_found' });
    this.covers.push({ eventId, key });
    const unchanged = event.coverKey === key;
    event.coverKey = key;
    return Promise.resolve({
      outcome: unchanged ? 'unchanged' : 'updated',
      coverVersion: 1,
      coverProcessedAt: null,
    });
  }

  // As event_settings: null for a deleted event, the pending requests counted, and the pending
  // Photographers named in the order they were seeded.
  settings(eventId: string): Promise<SettingsRecord | null> {
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve(null);
    return Promise.resolve(this.settingsOf(event));
  }

  // As update_event_settings, except that a switch to auto admits every pending request: the cap
  // is the dev project's to test, so here it is only recorded.
  updateSettings(
    eventId: string,
    request: UpdateEventSettingsRequest,
    maxGuests: number,
  ): Promise<UpdateSettingsResult> {
    this.settingsWrites.push({ eventId, request, maxGuests });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve({ outcome: 'not_found' });
    const admittedUserIds: string[] = [];
    if (request.approvalMode === 'auto' && event.approvalMode === 'manual') {
      for (const [userId, member] of event.members) {
        if (member.status === 'pending') {
          member.status = 'active';
          admittedUserIds.push(userId);
        }
      }
    }
    event.name = request.name ?? event.name;
    if (request.description !== undefined) {
      event.description = request.description === '' ? null : request.description;
    }
    event.approvalMode = request.approvalMode ?? event.approvalMode;
    return Promise.resolve({
      outcome: 'updated',
      admitted: admittedUserIds.length,
      admittedUserIds,
      settings: this.settingsOf(event),
    });
  }

  // As album_status: null for a deleted event, and every active Photographer with no finished
  // upload named, in the order they were seeded.
  albumStatus(eventId: string): Promise<AlbumStatusRecord | null> {
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve(null);
    return Promise.resolve({
      albumOpen: event.albumOpen,
      uploadCount: event.uploadCount,
      photographersWithoutUploads: [...event.members.entries()]
        .filter(
          ([user, m]) =>
            m.role === 'photographer' && m.status === 'active' && !event.uploaders.has(user),
        )
        .map(([user]) => NAMES.get(user) ?? 'No Name'),
    });
  }

  // As the album write: one update that skips a deleted event, answering the state it set and
  // whether that changed it.
  setAlbum(eventId: string, open: boolean): Promise<AlbumWrite | null> {
    this.albumWrites.push({ eventId, open });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve(null);
    const changed = event.albumOpen !== open;
    event.albumOpen = open;
    return Promise.resolve({ albumOpen: open, changed });
  }

  // As the viewed write: the later of the stored value and now, for an active member of an event
  // not deleted, and null for anyone else.
  markViewed(eventId: string, userId: string): Promise<string | null> {
    this.viewedWrites.push({ eventId, userId });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId);
    if (event === undefined || event.deleted) return Promise.resolve(null);
    if (event.members.get(userId)?.status !== 'active') return Promise.resolve(null);
    const key = `${eventId}:${userId}`;
    const stored = this.viewedAt.get(key);
    const next = stored !== undefined && stored > this.now ? stored : this.now;
    this.viewedAt.set(key, next);
    return Promise.resolve(next);
  }

  activateDoNotPublish(eventId: string, userId: string): Promise<ActivateDnpResult> {
    this.dnpActivations.push({ eventId, userId });
    if (this.failWith) return Promise.reject(this.failWith);
    const event = this.events.get(eventId.toLowerCase());
    if (event === undefined || event.deleted) return Promise.resolve({ outcome: 'not_found' });
    const member = event.members.get(userId);
    if (member?.status !== 'active') return Promise.resolve({ outcome: 'not_member' });
    const existing = event.dnpActivatedAt.get(userId);
    if (existing !== undefined) {
      return Promise.resolve({ outcome: 'already_active', dnpActivatedAt: existing });
    }
    if (!event.acceptedReferences.has(userId)) {
      return Promise.resolve({ outcome: 'no_accepted_reference' });
    }
    const now = '2026-11-29T16:00:00.000Z';
    event.dnpActivatedAt.set(userId, now);
    return Promise.resolve({ outcome: 'activated', dnpActivatedAt: now });
  }

  private settingsOf(event: FakeEvent): SettingsRecord {
    const pending = [...event.members.entries()].filter(([, m]) => m.status === 'pending');
    return {
      name: event.name,
      description: event.description,
      approvalMode: event.approvalMode,
      coverKey: event.coverKey,
      pendingCount: pending.length,
      pendingPhotographers: pending
        .filter(([, m]) => m.role === 'photographer')
        .map(([user]) => NAMES.get(user) ?? 'No Name'),
    };
  }
}

let store: FakeEvents;
const pushes = recordingNotifier();
// Keys the fake R2 has an object at (key -> byte size), and every HEAD or DELETE asked for.
let uploaded: Map<string, number>;
let heads: string[];
let deletes: string[];
let failDelete: boolean;
let app: RunningApp;

function deps(overrides: Partial<AppDeps> = {}): AppDeps {
  return testDeps({
    verifyToken,
    events: store,
    notifier: pushes.notifier,
    objectSize: (key) => {
      heads.push(key);
      return Promise.resolve(uploaded.get(key) ?? null);
    },
    deleteObject: (key) => {
      deletes.push(key);
      if (failDelete) return Promise.reject(new Error('R2 delete failed'));
      uploaded.delete(key);
      return Promise.resolve();
    },
    ...overrides,
  });
}

beforeAll(async () => {
  store = new FakeEvents();
  uploaded = new Map();
  heads = [];
  deletes = [];
  failDelete = false;
  app = await startApp(deps());
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  store.events.clear();
  store.creates.length = 0;
  store.covers.length = 0;
  store.settingsWrites.length = 0;
  store.albumWrites.length = 0;
  store.lifecycleWrites.length = 0;
  store.viewedAt.clear();
  store.viewedWrites.length = 0;
  store.now = '2026-12-10T15:00:00.000Z';
  pushes.calls.length = 0;
  store.failWith = null;
  store.unknownUsers.clear();
  uploaded.clear();
  heads.length = 0;
  deletes.length = 0;
  failDelete = false;
});

function send(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  const init: RequestInit = {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...headers,
    },
  };
  if (body !== undefined) {
    init.body =
      typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body);
  }
  return fetch(`${app.baseUrl}${path}`, init);
}

async function errorCode(response: Response): Promise<string> {
  return ErrorResponse.parse(await response.json()).error.code;
}

const HOUR = 60 * 60 * 1000;
const T0 = Date.parse('2026-12-10T14:00:00.000Z');

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

// A sub-event at the slider's starting radius, unless the case sets its own (D-111).
function subEvent(
  fields: Omit<SubEventInput, 'verificationRadiusM'> & { verificationRadiusM?: number },
): SubEventInput {
  return { verificationRadiusM: VERIFICATION_RADIUS_DEFAULT_M, ...fields };
}

function validRequest(overrides: Partial<CreateEventRequest> = {}): CreateEventRequest {
  return {
    requestId: randomUUID(),
    name: 'Ayesha & Bilal',
    type: 'wedding',
    approvalMode: 'auto',
    venues: [
      { name: 'Pearl Continental', lat: 31.5546, lng: 74.3572 },
      { name: 'Family Home', lat: 31.52, lng: 74.35 },
    ],
    subEvents: [
      subEvent({ name: 'Mehndi', startsAt: iso(T0), endsAt: iso(T0 + 4 * HOUR), venueIndex: 1 }),
      subEvent({
        name: 'Baraat',
        startsAt: iso(T0 + 24 * HOUR),
        endsAt: iso(T0 + 30 * HOUR),
        venueIndex: 0,
      }),
    ],
    ...overrides,
  };
}

function subEvents(count: number) {
  return Array.from({ length: count }, (_, i) =>
    subEvent({
      name: `Sub-event ${i + 1}`,
      startsAt: iso(T0 + i * HOUR),
      endsAt: iso(T0 + i * HOUR + HOUR / 2),
      venueIndex: 0,
    }),
  );
}

// One venue per sub-event, sub-event i at venue i.
function venues(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    name: `Venue ${i + 1}`,
    lat: 31.5 + i / 100,
    lng: 74.3,
  }));
}

describe('POST /events', () => {
  it('answers 401 no_session with no token, and creates nothing', async () => {
    const response = await send('POST', '/events', undefined, validRequest());
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
    expect(store.creates).toEqual([]);
  });

  it('creates the event with the caller as its Admin, and answers 201', async () => {
    const request = validRequest();
    const response = await send('POST', '/events', 'token-a', request);
    expect(response.status).toBe(201);
    expect(response.headers.get('cache-control')).toBe('no-store');

    const { event } = CreateEventResponse.parse(await response.json());
    expect(event).toMatchObject({
      name: 'Ayesha & Bilal',
      type: 'wedding',
      role: 'admin',
      cover: null,
      startsAt: iso(T0),
      endsAt: iso(T0 + 30 * HOUR),
      archivedAt: null,
    });
    expect(store.creates).toEqual([{ userId: A, request }]);
  });

  it('returns the first event with 200 when the same caller repeats a requestId', async () => {
    const request = validRequest();
    const first = CreateEventResponse.parse(
      await (await send('POST', '/events', 'token-a', request)).json(),
    );
    const again = await send('POST', '/events', 'token-a', request);
    expect(again.status).toBe(200);
    expect(CreateEventResponse.parse(await again.json()).event.id).toBe(first.event.id);
    expect(store.events.size).toBe(1);
  });

  it("never returns A's event to B reusing A's requestId", async () => {
    const request = validRequest();
    const first = CreateEventResponse.parse(
      await (await send('POST', '/events', 'token-a', request)).json(),
    );
    const response = await send('POST', '/events', 'token-b', { ...request, name: 'B event' });
    expect(response.status).toBe(409);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('duplicate');
    expect(text).not.toContain(first.event.id);
    expect(text).not.toContain('Ayesha');
    expect(store.events.size).toBe(1);
  });

  it('answers 404 not_found when the repeated event has been deleted since', async () => {
    const request = validRequest();
    const first = CreateEventResponse.parse(
      await (await send('POST', '/events', 'token-a', request)).json(),
    );
    const created = store.events.get(first.event.id);
    if (created) created.deleted = true;
    const response = await send('POST', '/events', 'token-a', request);
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('not_found');
  });

  it('answers 401 no_session when the account was deleted after the token was issued', async () => {
    store.unknownUsers.add(A);
    const response = await send('POST', '/events', 'token-a', validRequest());
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
  });

  it('answers 500 internal_error, naming no cause, when the store fails', async () => {
    store.failWith = new Error('connection to db.example.supabase.co refused');
    const response = await send('POST', '/events', 'token-a', validRequest());
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('internal_error');
    expect(text).not.toContain('supabase');
  });

  it('refuses a body over 100 kB with 400 invalid_request, even of a valid request', async () => {
    const padded = JSON.stringify(validRequest()) + ' '.repeat(100 * 1024);
    const response = await send('POST', '/events', 'token-a', padded);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe('invalid_request');
    expect(store.creates).toEqual([]);
  });

  describe('refuses a body past a limit with 400 invalid_request, and creates nothing', () => {
    const cases: [string, unknown][] = [
      ['no sub-events', validRequest({ subEvents: [], venues: [validRequest().venues[0]!] })],
      [
        '16 sub-events',
        validRequest({ subEvents: subEvents(16), venues: [validRequest().venues[0]!] }),
      ],
      [
        'a span one millisecond over 336 hours',
        validRequest({
          subEvents: [
            subEvent({ name: 'First', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
            subEvent({
              name: 'Last',
              startsAt: iso(T0 + 2 * HOUR),
              endsAt: iso(T0 + MAX_EVENT_SPAN_MS + 1),
              venueIndex: 1,
            }),
          ],
        }),
      ],
      [
        'a sub-event ending when it starts',
        validRequest({
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0), venueIndex: 0 }),
          ],
          venues: [validRequest().venues[0]!],
        }),
      ],
      [
        'a sub-event ending before it starts',
        validRequest({
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 - 1), venueIndex: 0 }),
          ],
          venues: [validRequest().venues[0]!],
        }),
      ],
      ...[49, 2001, 200.5].map((radius): [string, unknown] => [
        `a sub-event radius of ${radius} m`,
        validRequest({
          subEvents: [
            subEvent({ name: 'Mehndi', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 1 }),
            subEvent({
              name: 'Baraat',
              startsAt: iso(T0 + 24 * HOUR),
              endsAt: iso(T0 + 30 * HOUR),
              venueIndex: 0,
              verificationRadiusM: radius,
            }),
          ],
        }),
      ]),
      [
        // What a client written for D-110's contract sends: one radius for the event, none on
        // its sub-events.
        'a radius on the event and none on its sub-event',
        {
          ...validRequest({ venues: [validRequest().venues[0]!] }),
          verificationRadiusM: 200,
          subEvents: [{ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }],
        },
      ],
      ['an unknown approval mode', { ...validRequest(), approvalMode: 'invite_only' }],
      ['a null approval mode', { ...validRequest(), approvalMode: null }],
      [
        'a venue index out of range',
        validRequest({
          subEvents: [
            subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 2 }),
          ],
        }),
      ],
      [
        'a negative venue index',
        validRequest({
          subEvents: [
            subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: -1 }),
          ],
        }),
      ],
      [
        // The event has no venue of its own, so venues[0] needs a sub-event too (D-111).
        'a first venue no sub-event uses',
        validRequest({
          // Two sub-events for two venues, so the venue count passes and only this check fails.
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 1 }),
            subEvent({
              name: 'Walima',
              startsAt: iso(T0 + 2 * HOUR),
              endsAt: iso(T0 + 3 * HOUR),
              venueIndex: 1,
            }),
          ],
        }),
      ],
      [
        '16 venues for 15 sub-events',
        validRequest({ subEvents: subEvents(15), venues: venues(16) }),
      ],
      [
        'an extra venue no sub-event uses',
        validRequest({
          subEvents: [
            subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
          ],
        }),
      ],
      ['no venues', validRequest({ venues: [] })],
      ['a blank name', validRequest({ name: ' 　 ' })],
      ['an 81-character name', validRequest({ name: 'a'.repeat(81) })],
      ['a 501-character description', validRequest({ description: 'd'.repeat(501) })],
      ['an unknown type', { ...validRequest(), type: 'party' }],
      ['a requestId that is not a uuid', { ...validRequest(), requestId: 'retry-1' }],
      ['no requestId', { ...validRequest(), requestId: undefined }],
      [
        'a time with an offset instead of Z',
        validRequest({
          subEvents: [
            subEvent({
              name: 'Mehndi',
              startsAt: '2026-12-10T19:00:00.000+05:00',
              endsAt: iso(T0 + HOUR),
              venueIndex: 0,
            }),
          ],
          venues: [validRequest().venues[0]!],
        }),
      ],
      ['a latitude of 91', validRequest({ venues: [{ name: 'Nowhere', lat: 91, lng: 0 }] })],
      ['an array', [validRequest()]],
    ];

    it.each(cases)('%s', async (_case, body) => {
      const response = await send('POST', '/events', 'token-a', body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.creates).toEqual([]);
    });

    it('a body that is not JSON', async () => {
      const response = await send('POST', '/events', 'token-a', '{"name": ');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.creates).toEqual([]);
    });

    it('no body at all', async () => {
      const response = await send('POST', '/events', 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
    });

    // The app never compresses one, and unpacking what a stranger sent is work for nothing.
    it('a compressed body, even of a valid request', async () => {
      const response = await fetch(`${app.baseUrl}/events`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer token-a',
          'Content-Type': 'application/json',
          'Content-Encoding': 'gzip',
        },
        body: gzipSync(JSON.stringify(validRequest())),
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.creates).toEqual([]);
    });

    it('a JSON body sent as text/plain', async () => {
      const response = await send('POST', '/events', 'token-a', JSON.stringify(validRequest()), {
        'Content-Type': 'text/plain',
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
    });
  });

  it.each([
    [
      '15 sub-events',
      validRequest({ subEvents: subEvents(15), venues: [validRequest().venues[0]!] }),
    ],
    [
      'a span of exactly 336 hours',
      validRequest({
        subEvents: [
          subEvent({ name: 'First', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
          subEvent({
            name: 'Last',
            startsAt: iso(T0 + 2 * HOUR),
            endsAt: iso(T0 + MAX_EVENT_SPAN_MS),
            venueIndex: 1,
          }),
        ],
      }),
    ],
    ...[50, 2000].map((radius): [string, CreateEventRequest] => [
      `a sub-event radius of ${radius} m`,
      validRequest({
        subEvents: [
          subEvent({
            name: 'Nikkah',
            startsAt: iso(T0),
            endsAt: iso(T0 + HOUR),
            venueIndex: 0,
            verificationRadiusM: radius,
          }),
        ],
        venues: [validRequest().venues[0]!],
      }),
    ]),
    [
      '15 sub-events at 15 venues',
      validRequest({
        subEvents: subEvents(15).map((s, i) => ({ ...s, venueIndex: i })),
        venues: venues(15),
      }),
    ],
    [
      'a sub-event that started in the past',
      validRequest({
        subEvents: [
          subEvent({
            name: 'Dholki',
            startsAt: iso(Date.now() - 3 * HOUR),
            endsAt: iso(Date.now() + HOUR),
            venueIndex: 0,
          }),
        ],
        venues: [validRequest().venues[0]!],
      }),
    ],
    [
      'overlapping sub-events at one venue',
      validRequest({
        subEvents: [
          subEvent({
            name: 'Nikkah',
            startsAt: iso(T0),
            endsAt: iso(T0 + 2 * HOUR),
            venueIndex: 0,
          }),
          subEvent({
            name: 'Rukhsati',
            startsAt: iso(T0 + HOUR),
            endsAt: iso(T0 + 3 * HOUR),
            venueIndex: 0,
          }),
        ],
        venues: [validRequest().venues[0]!],
      }),
    ],
  ])('accepts %s', async (_case, body) => {
    const response = await send('POST', '/events', 'token-a', body);
    expect(response.status).toBe(201);
  });

  it('passes the store only fields the contract names, never a key or a secret from the body', async () => {
    const request = validRequest();
    await send('POST', '/events', 'token-a', {
      ...request,
      coverKey: `events/${randomUUID()}/cover_${randomUUID()}.jpg`,
      qrSecret: 'chosen-by-the-client',
      userId: B,
      // D-110's event-wide radius and event venue, which D-111 removed.
      verificationRadiusM: 2000,
      venueId: randomUUID(),
    });
    expect(store.creates).toEqual([{ userId: A, request }]);
  });

  it("passes each sub-event's own radius to the store", async () => {
    const request = validRequest({
      subEvents: [
        subEvent({
          name: 'Nikkah',
          startsAt: iso(T0),
          endsAt: iso(T0 + 2 * HOUR),
          venueIndex: 0,
          verificationRadiusM: 150,
        }),
        subEvent({
          name: 'Walima',
          startsAt: iso(T0 + 24 * HOUR),
          endsAt: iso(T0 + 28 * HOUR),
          venueIndex: 0,
          verificationRadiusM: 600,
        }),
      ],
      venues: [validRequest().venues[0]!],
    });
    const response = await send('POST', '/events', 'token-a', request);
    expect(response.status).toBe(201);
    expect(store.creates[0]?.request.subEvents.map((s) => s.verificationRadiusM)).toEqual([
      150, 600,
    ]);
  });

  it('passes a manual approval mode to the store', async () => {
    const request = validRequest({ approvalMode: 'manual' });
    const response = await send('POST', '/events', 'token-a', request);
    expect(response.status).toBe(201);
    expect(store.creates[0]?.request.approvalMode).toBe('manual');
  });

  it('passes auto to the store when the body leaves the approval mode out', async () => {
    const body: Record<string, unknown> = { ...validRequest() };
    delete body.approvalMode;
    const response = await send('POST', '/events', 'token-a', body);
    expect(response.status).toBe(201);
    expect(store.creates[0]?.request.approvalMode).toBe('auto');
  });
});

describe('GET /events', () => {
  it('answers 401 no_session with no token', async () => {
    const response = await send('GET', '/events');
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
  });

  it("lists the caller's events with their role, and never another user's", async () => {
    const mine = store.seed({ [A]: ['admin', 'active'] }, { name: 'Mine' });
    const guestOf = store.seed(
      { [B]: ['admin', 'active'], [A]: ['guest', 'active'] },
      { name: 'Invited' },
    );
    store.seed({ [B]: ['admin', 'active'] }, { name: 'Only B' });

    const response = await send('GET', '/events', 'token-a');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    const { events } = ListEventsResponse.parse(JSON.parse(text));
    expect(events.map((e) => [e.id, e.role]).sort()).toEqual(
      [
        [mine.id, 'admin'],
        [guestOf.id, 'guest'],
      ].sort(),
    );
    expect(text).not.toContain('Only B');
  });

  it.each(['pending', 'blocked', 'removed'] as const)(
    'leaves out an event where the caller is %s',
    async (status) => {
      store.seed({ [B]: ['admin', 'active'], [A]: ['guest', status] });
      const { events } = ListEventsResponse.parse(
        await (await send('GET', '/events', 'token-a')).json(),
      );
      expect(events).toEqual([]);
    },
  );

  it("lists the caller's own pending requests with the event's name and the role, and nobody else's", async () => {
    const asGuest = store.seed(
      { [B]: ['admin', 'active'], [A]: ['guest', 'pending'] },
      { name: 'Mehndi Night' },
    );
    const asPhotographer = store.seed(
      { [B]: ['admin', 'active'], [A]: ['photographer', 'pending'] },
      { name: 'Walima' },
    );
    // A is this event's Admin, and B's request to it is not A's own.
    const administered = store.seed({ [A]: ['admin', 'active'], [B]: ['guest', 'pending'] });
    store.seed({ [B]: ['admin', 'active'] }, { name: 'Only B' });

    const response = await send('GET', '/events', 'token-a');
    expect(response.status).toBe(200);
    const text = await response.text();
    const { events, joinRequests } = ListEventsResponse.parse(JSON.parse(text));
    expect(events.map((e) => e.id)).toEqual([administered.id]);
    const byName = (a: JoinRequest, b: JoinRequest) => a.eventName.localeCompare(b.eventName);
    expect([...joinRequests].sort(byName)).toEqual([
      { eventId: asGuest.id, eventName: 'Mehndi Night', role: 'guest', requestedAt: REQUESTED_AT },
      {
        eventId: asPhotographer.id,
        eventName: 'Walima',
        role: 'photographer',
        requestedAt: REQUESTED_AT,
      },
    ]);
    expect(text).not.toContain(B);
    expect(text).not.toContain('Only B');

    const forB = ListEventsResponse.parse(await (await send('GET', '/events', 'token-b')).json());
    expect(forB.joinRequests.map((r) => r.eventId)).toEqual([administered.id]);
  });

  it.each(['active', 'blocked', 'removed'] as const)(
    'lists no join request for a %s membership',
    async (status) => {
      store.seed({ [B]: ['admin', 'active'], [A]: ['guest', status] });
      const { joinRequests } = ListEventsResponse.parse(
        await (await send('GET', '/events', 'token-a')).json(),
      );
      expect(joinRequests).toEqual([]);
    },
  );

  it('leaves out a request to a soft-deleted event', async () => {
    store.seed({ [B]: ['admin', 'active'], [A]: ['guest', 'pending'] }, { deleted: true });
    const { joinRequests } = ListEventsResponse.parse(
      await (await send('GET', '/events', 'token-a')).json(),
    );
    expect(joinRequests).toEqual([]);
  });

  it("tells the caller whether each event's album is open (D-161)", async () => {
    const open = store.seed({ [A]: ['guest', 'active'] }, { name: 'Open', albumOpen: true });
    const closed = store.seed({ [A]: ['admin', 'active'] }, { name: 'Closed' });
    const { events } = ListEventsResponse.parse(
      await (await send('GET', '/events', 'token-a')).json(),
    );
    expect(Object.fromEntries(events.map((e) => [e.id, e.albumOpen]))).toEqual({
      [open.id]: true,
      [closed.id]: false,
    });
  });

  it('leaves out a soft-deleted event', async () => {
    store.seed({ [A]: ['admin', 'active'] }, { deleted: true });
    const { events } = ListEventsResponse.parse(
      await (await send('GET', '/events', 'token-a')).json(),
    );
    expect(events).toEqual([]);
  });

  it('answers an empty list, not an error, for a user in no event', async () => {
    const response = await send('GET', '/events', 'token-b');
    expect(response.status).toBe(200);
    expect(ListEventsResponse.parse(await response.json())).toEqual({
      events: [],
      joinRequests: [],
      nextCursor: null,
    });
  });

  it('never sends a QR secret, whatever the store row carries', async () => {
    const event = store.seed({ [A]: ['admin', 'active'] });
    const text = await (await send('GET', '/events', 'token-a')).text();
    expect(text).not.toContain(event.qrSecret);
    expect(text.toLowerCase()).not.toContain('qr');
  });

  it('presigns the cover for the caller, cached by its key, never a bucket URL', async () => {
    const eventId = randomUUID();
    const key = `events/${eventId}/cover_${randomUUID()}.jpg`;
    store.seed({ [A]: ['guest', 'active'] }, { id: eventId, coverKey: key });

    const { events } = ListEventsResponse.parse(
      await (await send('GET', '/events', 'token-a')).json(),
    );
    const cover = events[0]?.cover;
    expect(cover?.cacheKey).toBe(key);
    const url = new URL(cover?.url ?? '');
    expect(url.hostname).toBe(`${TEST_R2.bucket}.${TEST_R2.accountId}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('answers 500 rather than send a stored name the contract rejects', async () => {
    store.seed({ [A]: ['admin', 'active'] }, { name: '   ' });
    const response = await send('GET', '/events', 'token-a');
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe('internal_error');
  });
});

describe('GET /events/{eventId}', () => {
  let event: FakeEvent;
  let coverKey: string;

  beforeEach(() => {
    const id = randomUUID();
    coverKey = `events/${id}/cover_${randomUUID()}.jpg`;
    event = store.seed(
      {
        [A]: ['admin', 'active'],
        [G]: ['guest', 'active'],
        [P]: ['photographer', 'active'],
        [PENDING]: ['guest', 'pending'],
        [BLOCKED]: ['guest', 'blocked'],
        [REMOVED]: ['guest', 'removed'],
      },
      { id, name: 'Mehndi Night', coverKey },
    );
  });

  // A refused body names nothing about the event: not its name, not its cover key, and no URL.
  async function expectRefused(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe(code);
    expect(text).not.toContain('Mehndi Night');
    expect(text).not.toContain(coverKey);
    expect(text).not.toContain('X-Amz');
  }

  it('answers 401 no_session with no token', async () => {
    await expectRefused(await send('GET', `/events/${event.id}`), 401, 'no_session');
  });

  it.each([
    ['another user, in no role', 'token-b'],
    ['a pending member', 'token-pending'],
    ['a blocked member', 'token-blocked'],
    ['a removed member', 'token-removed'],
  ])('answers %s 403 not_member, with no cover URL', async (_who, token) => {
    await expectRefused(await send('GET', `/events/${event.id}`, token), 403, 'not_member');
  });

  it("refuses A for another event, though A is this event's Admin", async () => {
    const other = store.seed({ [B]: ['admin', 'active'] }, { name: 'Only B' });
    const response = await send('GET', `/events/${other.id}`, 'token-a');
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('not_member');
    expect(text).not.toContain('Only B');
  });

  it.each([
    ['its Admin', 'token-a'],
    ['a Guest', 'token-guest'],
    ['another user', 'token-b'],
  ])('answers 404 not_found for a soft-deleted event, to %s too', async (_who, token) => {
    event.deleted = true;
    await expectRefused(await send('GET', `/events/${event.id}`, token), 404, 'not_found');
  });

  it('answers 404 not_found for an event that does not exist', async () => {
    const response = await send('GET', `/events/${randomUUID()}`, 'token-a');
    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe('not_found');
  });

  it('answers 400 invalid_request for an event id that is not a uuid', async () => {
    const response = await send('GET', '/events/not-a-uuid', 'token-a');
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe('invalid_request');
  });

  it.each([
    ['the Admin', 'token-a', 'admin'],
    ['a Guest', 'token-guest', 'guest'],
    ['a Photographer', 'token-photographer', 'photographer'],
  ] as const)('gives %s the event with their own role', async (_who, token, role) => {
    const response = await send('GET', `/events/${event.id}`, token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = GetEventResponse.parse(await response.json());
    expect(body).toEqual({
      event: {
        id: event.id,
        name: 'Mehndi Night',
        type: 'wedding',
        role,
        cover: { url: expect.any(String), cacheKey: coverKey },
        startsAt: event.startsAt,
        endsAt: event.endsAt,
        archivedAt: null,
        albumOpen: false,
        deletedAt: null,
      },
      verification: { everySubEvent: role !== 'guest', subEventIds: [] },
      dnpActivatedAt: null,
    });
  });

  it('returns the caller own dnpActivatedAt timestamp when Do Not Publish is active', async () => {
    event.dnpActivatedAt.set(G, '2026-11-29T16:00:00.000Z');
    const guestRes = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, 'token-guest')).json(),
    );
    expect(guestRes.dnpActivatedAt).toBe('2026-11-29T16:00:00.000Z');
    const adminRes = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, 'token-a')).json(),
    );
    expect(adminRes.dnpActivatedAt).toBeNull();
  });

  it('presigns the cover for the caller, cached by its key, never a bucket URL', async () => {
    const { event: body } = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, 'token-guest')).json(),
    );
    const url = new URL(body.cover?.url ?? '');
    expect(url.hostname).toBe(`${TEST_R2.bucket}.${TEST_R2.accountId}.r2.cloudflarestorage.com`);
    expect(url.pathname).toBe(`/${coverKey}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('returns only the callers check-ins in this event', async () => {
    const own = randomUUID();
    const anotherUsers = randomUUID();
    const anotherEvents = randomUUID();
    event.checkIns.set(G, [own]);
    event.checkIns.set(A, [anotherUsers]);
    store.seed({ [G]: ['guest', 'active'] }, { checkIns: new Map([[G, [anotherEvents]]]) });
    const response = await send('GET', `/events/${event.id}`, 'token-guest');
    expect(response.status).toBe(200);
    const body = GetEventResponse.parse(await response.json());
    expect(body.verification).toEqual({ everySubEvent: false, subEventIds: [own] });
    expect(JSON.stringify(body)).not.toContain(anotherUsers);
    expect(JSON.stringify(body)).not.toContain(anotherEvents);
  });

  it('returns a manual check-in from the server for a Guest', async () => {
    event.manualCheckIns.add(G);
    const response = await send('GET', `/events/${event.id}`, 'token-guest');
    expect(response.status).toBe(200);
    expect(GetEventResponse.parse(await response.json()).verification).toEqual({
      everySubEvent: true,
      subEventIds: [],
    });
  });

  it.each(['token-pending', 'token-blocked', 'token-removed', 'token-b'])(
    'returns no verification state to inactive caller %s',
    async (token) => {
      event.checkIns.set(tokens.get(token)!, [randomUUID()]);
      const response = await send('GET', `/events/${event.id}`, token);
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body).not.toHaveProperty('verification');
      expect(body).not.toHaveProperty('event');
    },
  );

  it('sends a null cover for an event with none', async () => {
    event.coverKey = null;
    const { event: body } = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, 'token-a')).json(),
    );
    expect(body.cover).toBeNull();
  });

  it('opens an archived event as usual, with the time it was archived', async () => {
    event.archivedAt = '2026-12-20T09:30:00.123Z';
    const response = await send('GET', `/events/${event.id}`, 'token-guest');
    expect(response.status).toBe(200);
    const { event: body } = GetEventResponse.parse(await response.json());
    expect(body.archivedAt).toBe('2026-12-20T09:30:00.123Z');
  });

  it.each([
    ['the Admin', 'token-a'],
    ['a Guest', 'token-guest'],
    ['a Photographer', 'token-photographer'],
  ])('tells %s whether the album is open, as the store read it (D-161)', async (_who, token) => {
    event.albumOpen = true;
    const opened = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, token)).json(),
    );
    expect(opened.event.albumOpen).toBe(true);
    event.albumOpen = false;
    const closed = GetEventResponse.parse(
      await (await send('GET', `/events/${event.id}`, token)).json(),
    );
    expect(closed.event.albumOpen).toBe(false);
  });

  it('treats an uppercase event id as the same event', async () => {
    const response = await send('GET', `/events/${event.id.toUpperCase()}`, 'token-a');
    expect(response.status).toBe(200);
    expect(GetEventResponse.parse(await response.json()).event.id).toBe(event.id);
  });

  it('never sends a QR secret, whatever the store row carries', async () => {
    const text = await (await send('GET', `/events/${event.id}`, 'token-a')).text();
    expect(text).not.toContain(event.qrSecret);
    expect(text.toLowerCase()).not.toContain('qr');
  });

  it('answers 500 internal_error, naming no cause, when the store fails', async () => {
    store.failWith = new Error('connection reset by the database');
    const response = await send('GET', `/events/${event.id}`, 'token-a');
    expect(response.status).toBe(500);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('internal_error');
    expect(text).not.toContain('connection reset');
  });

  it('answers 500 rather than send a stored name the contract rejects', async () => {
    event.name = '   ';
    const response = await send('GET', `/events/${event.id}`, 'token-a');
    expect(response.status).toBe(500);
    expect(await errorCode(response)).toBe('internal_error');
  });

  it('answers 500 when the store finds an active member but no event', async () => {
    const broken = await startApp(
      deps({
        events: Object.assign(Object.create(store) as FakeEvents, {
          findForCaller: () =>
            Promise.resolve({
              deleted: false,
              membership: { role: 'guest', status: 'active' },
              event: null,
              verification: null,
            }),
        }),
      }),
    );
    try {
      const response = await fetch(`${broken.baseUrl}/events/${event.id}`, {
        headers: { Authorization: 'Bearer token-guest' },
      });
      expect(response.status).toBe(500);
      expect(await errorCode(response)).toBe('internal_error');
    } finally {
      await broken.close();
    }
  });
});

describe('the cover endpoints', () => {
  let event: FakeEvent;

  beforeEach(() => {
    event = store.seed({
      [A]: ['admin', 'active'],
      [G]: ['guest', 'active'],
      [P]: ['photographer', 'active'],
      [PENDING]: ['guest', 'pending'],
      [BLOCKED]: ['guest', 'blocked'],
      [REMOVED]: ['guest', 'removed'],
    });
  });

  function uploadedCover(eventId = event.id, size = 12_345): { uploadId: string; key: string } {
    const uploadId = randomUUID();
    const key = `events/${eventId}/cover_${uploadId}.jpg`;
    uploaded.set(key, size);
    return { uploadId, key };
  }

  // Each refusal is checked on both endpoints, and on each the HEAD never runs, so a caller who
  // may not set the cover cannot learn whether an object exists.
  const refusals: [string, string, number, string][] = [
    ['another user, in no role', 'token-b', 403, 'not_member'],
    ['a pending member', 'token-pending', 403, 'not_member'],
    ['a blocked member', 'token-blocked', 403, 'not_member'],
    ['a removed member', 'token-removed', 403, 'not_member'],
    ['a Guest', 'token-guest', 403, 'wrong_role'],
    ['a Photographer', 'token-photographer', 403, 'wrong_role'],
  ];

  describe('POST /events/{eventId}/cover-upload', () => {
    it('answers 401 no_session with no token', async () => {
      const response = await send('POST', `/events/${event.id}/cover-upload`);
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe('no_session');
    });

    it.each(refusals)('refuses %s', async (_who, token, status, code) => {
      const response = await send('POST', `/events/${event.id}/cover-upload`, token);
      expect(response.status).toBe(status);
      expect(await errorCode(response)).toBe(code);
    });

    it("refuses A for another event's cover, where A is no member", async () => {
      const other = store.seed({ [B]: ['admin', 'active'] });
      const response = await send('POST', `/events/${other.id}/cover-upload`, 'token-a');
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('not_member');
    });

    it('answers 404 not_found for a soft-deleted event, to its Admin too', async () => {
      event.deleted = true;
      const response = await send('POST', `/events/${event.id}/cover-upload`, 'token-a');
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('not_found');
    });

    it('answers 404 not_found for an event that does not exist', async () => {
      const response = await send('POST', `/events/${randomUUID()}/cover-upload`, 'token-a');
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('not_found');
    });

    it('answers 400 invalid_request for an event id that is not a uuid', async () => {
      const response = await send('POST', '/events/not-a-uuid/cover-upload', 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
    });

    it("gives the Admin a 15-minute PUT URL for a fresh key under this event's covers", async () => {
      const response = await send('POST', `/events/${event.id}/cover-upload`, 'token-a');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = CreateCoverUploadResponse.parse(await response.json());

      const url = new URL(body.uploadUrl);
      expect(url.hostname).toBe(`${TEST_R2.bucket}.${TEST_R2.accountId}.r2.cloudflarestorage.com`);
      expect(url.pathname).toBe(`/events/${event.id}/cover_${body.uploadId}.jpg`);
      expect(url.searchParams.get('X-Amz-Expires')).toBe('900');
      expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('content-type;host;if-none-match');

      const second = CreateCoverUploadResponse.parse(
        await (await send('POST', `/events/${event.id}/cover-upload`, 'token-a')).json(),
      );
      expect(second.uploadId).not.toBe(body.uploadId);
    });
  });

  describe('PUT /events/{eventId}/cover', () => {
    it('answers 401 no_session with no token', async () => {
      const { uploadId } = uploadedCover();
      const response = await send('PUT', `/events/${event.id}/cover`, undefined, { uploadId });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe('no_session');
    });

    it.each(refusals)(
      'refuses %s, and never HEADs the object',
      async (_who, token, status, code) => {
        const { uploadId } = uploadedCover();
        const response = await send('PUT', `/events/${event.id}/cover`, token, { uploadId });
        expect(response.status).toBe(status);
        expect(await errorCode(response)).toBe(code);
        expect(heads).toEqual([]);
        expect(store.covers).toEqual([]);
      },
    );

    it('answers 404 not_found for a soft-deleted event, and never HEADs the object', async () => {
      const { uploadId } = uploadedCover();
      event.deleted = true;
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('not_found');
      expect(heads).toEqual([]);
    });

    it.each([
      ['an uploadId that is not a uuid', { uploadId: 'cover.jpg' }],
      ['no uploadId', {}],
      [
        'a key in place of an uploadId',
        { key: `events/${randomUUID()}/cover_${randomUUID()}.jpg` },
      ],
    ])('answers 400 invalid_request for %s', async (_case, body) => {
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.covers).toEqual([]);
    });

    it('refuses image bytes sent to the API, which only ever takes the uploadId (invariant 5)', async () => {
      const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...new Array<number>(1024).fill(0)]);
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', jpeg, {
        'Content-Type': 'image/jpeg',
      });
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(heads).toEqual([]);
      expect(store.covers).toEqual([]);
    });

    it('answers 409 upload_missing for an uploadId never uploaded, deleting nothing', async () => {
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', {
        uploadId: randomUUID(),
      });
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe('upload_missing');
      expect(deletes).toEqual([]);
      expect(store.covers).toEqual([]);
    });

    it('deletes a 0-byte cover object before answering 409 upload_missing, and writes no cover (D-212)', async () => {
      const { uploadId, key } = uploadedCover(event.id, 0);
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe('upload_missing');
      expect(deletes).toEqual([key]);
      expect(uploaded.has(key)).toBe(false);
      expect(store.covers).toEqual([]);
    });

    it('answers 500 internal_error when deleting a 0-byte cover fails, and writes no cover (D-212)', async () => {
      const { uploadId, key } = uploadedCover(event.id, 0);
      failDelete = true;
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      expect(response.status).toBe(500);
      expect(await errorCode(response)).toBe('internal_error');
      expect(deletes).toEqual([key]);
      expect(store.covers).toEqual([]);
    });

    it("answers 409 upload_missing for an uploadId presigned for another event, even A's own", async () => {
      const other = store.seed({ [A]: ['admin', 'active'] });
      const { uploadId, key } = uploadedCover(other.id);
      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      expect(response.status).toBe(409);
      expect(await errorCode(response)).toBe('upload_missing');
      expect(heads).toEqual([`events/${event.id}/cover_${uploadId}.jpg`]);
      expect(heads).not.toContain(key);
      expect(deletes).toEqual([]);
      expect(store.covers).toEqual([]);
    });

    it("sets the cover from the path's event and the uploadId, ignoring a key in the body", async () => {
      const { uploadId, key } = uploadedCover();
      const elsewhere = `events/${randomUUID()}/cover_${randomUUID()}.jpg`;
      uploaded.set(elsewhere, 12_345);

      const response = await send('PUT', `/events/${event.id}/cover`, 'token-a', {
        uploadId,
        key: elsewhere,
        coverKey: elsewhere,
      });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(store.covers).toEqual([{ eventId: event.id, key }]);

      const { cover } = SetEventCoverResponse.parse(await response.json());
      expect(cover.cacheKey).toBe(key);
      const url = new URL(cover.url);
      expect(url.hostname).toBe(`${TEST_R2.bucket}.${TEST_R2.accountId}.r2.cloudflarestorage.com`);
      expect(url.pathname).toBe(`/${key}`);
      expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('treats an uppercase event id as the same event, and stores the lowercase key', async () => {
      const { uploadId, key } = uploadedCover();
      const response = await send('PUT', `/events/${event.id.toUpperCase()}/cover`, 'token-a', {
        uploadId: uploadId.toUpperCase(),
      });
      expect(response.status).toBe(200);
      expect(store.covers).toEqual([{ eventId: event.id, key }]);
    });

    it('sets the same cover again when the uploadId repeats', async () => {
      const { uploadId, key } = uploadedCover();
      await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      const again = await send('PUT', `/events/${event.id}/cover`, 'token-a', { uploadId });
      expect(again.status).toBe(200);
      expect(store.covers).toEqual([
        { eventId: event.id, key },
        { eventId: event.id, key },
      ]);
    });

    it('answers 404 not_found when the event is deleted between the check and the write', async () => {
      const { uploadId } = uploadedCover();
      const racing = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            setCover: () => Promise.resolve({ outcome: 'not_found' as const }),
          }),
        }),
      );
      try {
        const response = await fetch(`${racing.baseUrl}/events/${event.id}/cover`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ uploadId }),
        });
        expect(response.status).toBe(404);
        expect(await errorCode(response)).toBe('not_found');
      } finally {
        await racing.close();
      }
    });
  });
});

describe('the settings endpoints', () => {
  let event: FakeEvent;
  let coverKey: string;

  beforeEach(() => {
    const id = randomUUID();
    coverKey = `events/${id}/cover_${randomUUID()}.jpg`;
    event = store.seed(
      {
        [A]: ['admin', 'active'],
        [G]: ['guest', 'active'],
        [P]: ['photographer', 'active'],
        [PENDING]: ['guest', 'pending'],
        [PENDING_PHOTOGRAPHER]: ['photographer', 'pending'],
        [BLOCKED]: ['guest', 'blocked'],
        [REMOVED]: ['guest', 'removed'],
      },
      {
        id,
        name: 'Mehndi Night',
        description: 'Yellow dress code',
        approvalMode: 'manual',
        coverKey,
      },
    );
  });

  // A refused body names nothing the settings hold: not the name, the description, the cover key
  // or a URL, and not a pending Photographer.
  async function expectRefused(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe(code);
    for (const secret of ['Mehndi Night', 'Yellow dress code', coverKey, 'X-Amz', 'Kamran']) {
      expect(text).not.toContain(secret);
    }
  }

  // Nothing written and nobody admitted.
  function expectUnchanged() {
    expect(store.settingsWrites).toEqual([]);
    expect(event.name).toBe('Mehndi Night');
    expect(event.approvalMode).toBe('manual');
    expect(event.members.get(PENDING)?.status).toBe('pending');
    expect(event.members.get(PENDING_PHOTOGRAPHER)?.status).toBe('pending');
  }

  // Both endpoints refuse the same callers in the same order. The PATCH carries a switch to auto,
  // the one write that admits anyone.
  describe.each([
    ['GET', undefined],
    ['PATCH', { approvalMode: 'auto' }],
  ] as const)('%s /events/{eventId}/settings', (method, body) => {
    const call = (eventId: string, token?: string) =>
      send(method, `/events/${eventId}/settings`, token, body);

    it('answers 401 no_session with no token, and writes nothing', async () => {
      await expectRefused(await call(event.id), 401, 'no_session');
      expectUnchanged();
    });

    it.each([
      ['another user, in no role', 'token-b', 'not_member'],
      ['a pending Guest', 'token-pending', 'not_member'],
      ['a pending Photographer', 'token-pending-photographer', 'not_member'],
      ['a blocked member', 'token-blocked', 'not_member'],
      ['a removed member', 'token-removed', 'not_member'],
      ['a Guest', 'token-guest', 'wrong_role'],
      ['a Photographer', 'token-photographer', 'wrong_role'],
    ])('refuses %s with 403, and writes nothing', async (_who, token, code) => {
      await expectRefused(await call(event.id, token), 403, code);
      expectUnchanged();
    });

    it("refuses A for another event, though A is this event's Admin", async () => {
      const other = store.seed(
        { [B]: ['admin', 'active'], [PENDING]: ['guest', 'pending'] },
        { name: 'Only B', approvalMode: 'manual' },
      );
      const response = await call(other.id, 'token-a');
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('not_member');
      expect(text).not.toContain('Only B');
      expect(store.settingsWrites).toEqual([]);
      expect(other.approvalMode).toBe('manual');
      expect(other.members.get(PENDING)?.status).toBe('pending');
    });

    it.each([
      ['its Admin', 'token-a'],
      ['a Guest', 'token-guest'],
      ['another user', 'token-b'],
    ])('answers 404 not_found for a soft-deleted event, to %s too', async (_who, token) => {
      event.deleted = true;
      await expectRefused(await call(event.id, token), 404, 'not_found');
      expectUnchanged();
    });

    it('answers 404 not_found for an event that does not exist', async () => {
      const response = await call(randomUUID(), 'token-a');
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('not_found');
      expect(store.settingsWrites).toEqual([]);
    });

    it('answers 400 invalid_request for an event id that is not a uuid', async () => {
      const response = await call('not-a-uuid', 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.settingsWrites).toEqual([]);
    });

    it('treats an uppercase event id as the same event', async () => {
      const response = await call(event.id.toUpperCase(), 'token-a');
      expect(response.status).toBe(200);
    });

    it('answers 500 internal_error, naming no cause, when the store fails', async () => {
      store.failWith = new Error('connection reset by the database');
      const response = await call(event.id, 'token-a');
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('internal_error');
      expect(text).not.toContain('connection reset');
    });
  });

  describe('GET /events/{eventId}/settings', () => {
    it('gives the Admin the form, the pending count and each pending Photographer by name', async () => {
      const response = await send('GET', `/events/${event.id}/settings`, 'token-a');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(GetEventSettingsResponse.parse(await response.json())).toEqual({
        settings: {
          name: 'Mehndi Night',
          description: 'Yellow dress code',
          approvalMode: 'manual',
          cover: { url: expect.any(String), cacheKey: coverKey },
          pendingCount: 2,
          pendingPhotographers: ['Kamran Studio'],
        },
      });
      expect(store.settingsWrites).toEqual([]);
    });

    it('presigns the cover for the Admin, cached by its key, never a bucket URL', async () => {
      const { settings } = GetEventSettingsResponse.parse(
        await (await send('GET', `/events/${event.id}/settings`, 'token-a')).json(),
      );
      const url = new URL(settings.cover?.url ?? '');
      expect(url.hostname).toBe(`${TEST_R2.bucket}.${TEST_R2.accountId}.r2.cloudflarestorage.com`);
      expect(url.pathname).toBe(`/${coverKey}`);
      expect(url.searchParams.get('X-Amz-Expires')).toBe('3600');
      expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    });

    it('sends a null cover and a null description for an event with neither', async () => {
      event.coverKey = null;
      event.description = null;
      const { settings } = GetEventSettingsResponse.parse(
        await (await send('GET', `/events/${event.id}/settings`, 'token-a')).json(),
      );
      expect(settings.cover).toBeNull();
      expect(settings.description).toBeNull();
    });

    it('answers an archived event as any other', async () => {
      event.archivedAt = '2026-12-20T09:30:00.123Z';
      const response = await send('GET', `/events/${event.id}/settings`, 'token-a');
      expect(response.status).toBe(200);
    });

    it('never sends the type or a QR secret, whatever the store row carries', async () => {
      const text = await (await send('GET', `/events/${event.id}/settings`, 'token-a')).text();
      expect(text).not.toContain('wedding');
      expect(text).not.toContain(event.qrSecret);
    });

    it('answers 404 not_found when the event is deleted between the check and the read', async () => {
      const racing = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            settings: () => Promise.resolve(null),
          }),
        }),
      );
      try {
        const response = await fetch(`${racing.baseUrl}/events/${event.id}/settings`, {
          headers: { Authorization: 'Bearer token-a' },
        });
        expect(response.status).toBe(404);
        expect(await errorCode(response)).toBe('not_found');
      } finally {
        await racing.close();
      }
    });

    it('answers 500 rather than name more pending Photographers than pending requests', async () => {
      const broken = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            settings: (): Promise<SettingsRecord> =>
              Promise.resolve({
                name: 'Mehndi Night',
                description: null,
                approvalMode: 'manual',
                coverKey: null,
                pendingCount: 0,
                pendingPhotographers: ['Kamran Studio'],
              }),
          }),
        }),
      );
      try {
        const response = await fetch(`${broken.baseUrl}/events/${event.id}/settings`, {
          headers: { Authorization: 'Bearer token-a' },
        });
        expect(response.status).toBe(500);
        expect(await errorCode(response)).toBe('internal_error');
      } finally {
        await broken.close();
      }
    });
  });

  describe('PATCH /events/{eventId}/settings', () => {
    const patch = (body: unknown, token = 'token-a', eventId = event.id) =>
      send('PATCH', `/events/${eventId}/settings`, token, body);

    it.each([
      ['an empty body', {}],
      ['only undefined fields', { name: undefined }],
      ['a type', { type: 'engagement' }],
      ['a cover key', { coverKey: `events/${randomUUID()}/cover_${randomUUID()}.jpg` }],
      ['an uploadId', { uploadId: randomUUID() }],
      ['albumOpen', { albumOpen: true }],
      ['albumOpen beside a valid field', { name: 'New Name', albumOpen: true }],
      ['a blank name', { name: ' 　\t' }],
      ['an 81-character name', { name: 'a'.repeat(81) }],
      ['a name that is not a string', { name: 42 }],
      ['a 501-character description', { description: 'a'.repeat(501) }],
      ['a null description', { description: null }],
      ['an approval mode that does not exist', { approvalMode: 'open' }],
      ['a body that is an array', [{ name: 'New Name' }]],
    ])('answers 400 invalid_request for %s, and writes nothing', async (_case, body) => {
      const response = await patch(body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('answers 400 invalid_request for a body that is not JSON', async () => {
      const response = await patch('{"name": ');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('answers 400 invalid_request for no body at all', async () => {
      const response = await send('PATCH', `/events/${event.id}/settings`, 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('checks the body before the caller, so a bad body is 400 from anyone', async () => {
      const response = await patch({}, 'token-b');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('passes the store only the fields the body names, trimmed, and the cap of 1,500', async () => {
      const response = await patch({ name: '  Mehndi & Dholki  ' });
      expect(response.status).toBe(200);
      expect(store.settingsWrites).toEqual([
        { eventId: event.id, request: { name: 'Mehndi & Dholki' }, maxGuests: 1500 },
      ]);
    });

    it('answers with the settings after the write, and admits nobody for a name change', async () => {
      const response = await patch({ name: 'Mehndi & Dholki' });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(UpdateEventSettingsResponse.parse(await response.json())).toEqual({
        settings: {
          name: 'Mehndi & Dholki',
          description: 'Yellow dress code',
          approvalMode: 'manual',
          cover: { url: expect.any(String), cacheKey: coverKey },
          pendingCount: 2,
          pendingPhotographers: ['Kamran Studio'],
        },
        admitted: 0,
      });
    });

    it('says how many a switch to auto admitted, and who is still pending', async () => {
      const response = await patch({ approvalMode: 'auto' });
      expect(response.status).toBe(200);
      const body = UpdateEventSettingsResponse.parse(await response.json());
      expect(body.admitted).toBe(2);
      expect(body.settings).toMatchObject({
        approvalMode: 'auto',
        pendingCount: 0,
        pendingPhotographers: [],
      });
    });

    it('sends an Approval Alert to each person a switch to auto admitted, after the write', async () => {
      const response = await patch({ approvalMode: 'auto' });
      expect(response.status).toBe(200);
      expect(pushes.calls).toEqual([
        {
          method: 'requestsDecided',
          eventId: event.id,
          actorId: A,
          outcome: 'approved',
          userIds: [PENDING, PENDING_PHOTOGRAPHER],
        },
      ]);
    });

    it('sends nothing for a change that admits nobody, a repeat switch to auto included', async () => {
      expect((await patch({ name: 'Mehndi & Dholki' })).status).toBe(200);
      expect((await patch({ approvalMode: 'auto' })).status).toBe(200);
      pushes.calls.length = 0;
      expect((await patch({ approvalMode: 'auto' })).status).toBe(200);
      expect(pushes.calls).toEqual([]);
    });

    it('sends nothing when a caller other than the Admin switches to auto', async () => {
      for (const token of ['token-guest', 'token-photographer', 'token-pending', 'token-b']) {
        expect((await patch({ approvalMode: 'auto' }, token)).status).toBe(403);
      }
      expect(pushes.calls).toEqual([]);
    });

    it('passes an empty description to the store, which clears it', async () => {
      const response = await patch({ description: '' });
      expect(response.status).toBe(200);
      expect(store.settingsWrites[0]?.request).toEqual({ description: '' });
      const { settings } = UpdateEventSettingsResponse.parse(await response.json());
      expect(settings.description).toBeNull();
    });

    it('changes an archived event as any other', async () => {
      event.archivedAt = '2026-12-20T09:30:00.123Z';
      const response = await patch({ description: 'Mehndi at home' });
      expect(response.status).toBe(200);
      expect(event.description).toBe('Mehndi at home');
    });

    it('answers 404 not_found when the event is deleted between the check and the write', async () => {
      const racing = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            updateSettings: (): Promise<UpdateSettingsResult> =>
              Promise.resolve({ outcome: 'not_found' }),
          }),
        }),
      );
      try {
        const response = await fetch(`${racing.baseUrl}/events/${event.id}/settings`, {
          method: 'PATCH',
          headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ approvalMode: 'auto' }),
        });
        expect(response.status).toBe(404);
        expect(await errorCode(response)).toBe('not_found');
        expect(pushes.calls).toEqual([]);
      } finally {
        await racing.close();
      }
    });
  });
});

describe('the album endpoints', () => {
  let event: FakeEvent;

  beforeEach(() => {
    event = store.seed(
      {
        [A]: ['admin', 'active'],
        [G]: ['guest', 'active'],
        [P]: ['photographer', 'active'],
        [P2]: ['photographer', 'active'],
        [PENDING]: ['guest', 'pending'],
        [PENDING_PHOTOGRAPHER]: ['photographer', 'pending'],
        [BLOCKED]: ['guest', 'blocked'],
        [REMOVED]: ['photographer', 'removed'],
      },
      { name: 'Mehndi Night', uploadCount: 37, uploaders: new Set([A, G, P2]) },
    );
  });

  // A refused body says nothing about the album: not its state, its count or a Photographer's name.
  async function expectRefused(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    const text = await response.text();
    expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe(code);
    for (const secret of ['Mehndi Night', 'albumOpen', 'uploadCount', '37', 'Zara', 'Kamran']) {
      expect(text).not.toContain(secret);
    }
  }

  // Nothing written, and the album still closed.
  function expectUnchanged() {
    expect(store.albumWrites).toEqual([]);
    expect(event.albumOpen).toBe(false);
  }

  // Both endpoints refuse the same callers in the same order. The PUT opens the album, which is
  // the write a refused caller must not make.
  describe.each([
    ['GET', undefined],
    ['PUT', { open: true }],
  ] as const)('%s /events/{eventId}/album', (method, body) => {
    const call = (eventId: string, token?: string) =>
      send(method, `/events/${eventId}/album`, token, body);

    it('answers 401 no_session with no token, and writes nothing', async () => {
      await expectRefused(await call(event.id), 401, 'no_session');
      expectUnchanged();
    });

    it.each([
      ['another user, in no role', 'token-b', 'not_member'],
      ['a pending Guest', 'token-pending', 'not_member'],
      ['a pending Photographer', 'token-pending-photographer', 'not_member'],
      ['a blocked member', 'token-blocked', 'not_member'],
      ['a removed member', 'token-removed', 'not_member'],
      ['a Guest', 'token-guest', 'wrong_role'],
      ['a Photographer', 'token-photographer', 'wrong_role'],
    ])('refuses %s with 403, and writes nothing', async (_who, token, code) => {
      await expectRefused(await call(event.id, token), 403, code);
      expectUnchanged();
    });

    it("refuses A for another event, though A is this event's Admin", async () => {
      const other = store.seed(
        { [B]: ['admin', 'active'], [P]: ['photographer', 'active'] },
        { name: 'Only B', uploadCount: 5 },
      );
      const response = await call(other.id, 'token-a');
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('not_member');
      expect(text).not.toContain('Only B');
      expect(text).not.toContain('Zara');
      expect(store.albumWrites).toEqual([]);
      expect(other.albumOpen).toBe(false);
    });

    it.each([
      ['its Admin', 'token-a'],
      ['a Guest', 'token-guest'],
      ['another user', 'token-b'],
    ])('answers 404 not_found for a soft-deleted event, to %s too', async (_who, token) => {
      event.deleted = true;
      await expectRefused(await call(event.id, token), 404, 'not_found');
      expectUnchanged();
    });

    it('answers 404 not_found for an event that does not exist', async () => {
      const response = await call(randomUUID(), 'token-a');
      expect(response.status).toBe(404);
      expect(await errorCode(response)).toBe('not_found');
      expect(store.albumWrites).toEqual([]);
    });

    it('answers 400 invalid_request for an event id that is not a uuid', async () => {
      const response = await call('not-a-uuid', 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expect(store.albumWrites).toEqual([]);
    });

    it('treats an uppercase event id as the same event', async () => {
      const response = await call(event.id.toUpperCase(), 'token-a');
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
    });

    it('answers 500 internal_error, naming no cause, when the store fails', async () => {
      store.failWith = new Error('connection reset by the database');
      const response = await call(event.id, 'token-a');
      expect(response.status).toBe(500);
      const text = await response.text();
      expect(ErrorResponse.parse(JSON.parse(text)).error.code).toBe('internal_error');
      expect(text).not.toContain('connection reset');
    });
  });

  describe('GET /events/{eventId}/album', () => {
    const get = (token = 'token-a') => send('GET', `/events/${event.id}/album`, token);

    it('gives the Admin the state, the upload count and each active Photographer with no upload', async () => {
      const response = await get();
      expect(response.status).toBe(200);
      // P2 has uploaded, and the pending and removed Photographers are not active.
      expect(AlbumStatusResponse.parse(await response.json())).toEqual({
        albumOpen: false,
        uploadCount: 37,
        photographersWithoutUploads: ['Zara Lens'],
      });
      expect(store.albumWrites).toEqual([]);
    });

    it('says the album is open once it is', async () => {
      event.albumOpen = true;
      expect(AlbumStatusResponse.parse(await (await get()).json()).albumOpen).toBe(true);
    });

    it('answers an archived event as any other', async () => {
      event.archivedAt = '2026-12-20T09:30:00.123Z';
      const response = await get();
      expect(response.status).toBe(200);
      expect(AlbumStatusResponse.parse(await response.json()).uploadCount).toBe(37);
    });

    it('answers 404 not_found when the event is deleted between the check and the read', async () => {
      const racing = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            albumStatus: (): Promise<AlbumStatusRecord | null> => Promise.resolve(null),
          }),
        }),
      );
      try {
        const response = await fetch(`${racing.baseUrl}/events/${event.id}/album`, {
          headers: { Authorization: 'Bearer token-a' },
        });
        expect(response.status).toBe(404);
        expect(await errorCode(response)).toBe('not_found');
      } finally {
        await racing.close();
      }
    });

    it('answers 500 rather than send a stored name the contract rejects', async () => {
      NAMES.set(P, '   ');
      try {
        const response = await get();
        expect(response.status).toBe(500);
        expect(await errorCode(response)).toBe('internal_error');
      } finally {
        NAMES.set(P, 'Zara Lens');
      }
    });
  });

  describe('PUT /events/{eventId}/album', () => {
    const put = (body: unknown, token = 'token-a') =>
      send('PUT', `/events/${event.id}/album`, token, body);

    it.each([
      ['no open', {}],
      ['open as a string', { open: 'true' }],
      ['open as null', { open: null }],
      ['open as a number', { open: 1 }],
      ['a field the contract does not name', { open: true, albumOpen: true }],
      ['an event id in the body', { open: true, eventId: randomUUID() }],
      ['an array', [{ open: true }]],
    ])('answers 400 invalid_request for %s, and writes nothing', async (_case, body) => {
      const response = await put(body);
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('answers 400 invalid_request for a body that is not JSON', async () => {
      const response = await put('{"open": tru');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('answers 400 invalid_request for no body at all', async () => {
      const response = await send('PUT', `/events/${event.id}/album`, 'token-a');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('checks the body before the caller, so a bad body is 400 from anyone', async () => {
      const response = await put({ open: 'yes' }, 'token-guest');
      expect(response.status).toBe(400);
      expect(await errorCode(response)).toBe('invalid_request');
      expectUnchanged();
    });

    it('opens the album, answers the state it set, and every member reads it open', async () => {
      const response = await put({ open: true });
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const json = (await response.json()) as Record<string, unknown>;
      expect(Object.keys(json)).toEqual(['albumOpen']);
      expect(SetAlbumResponse.parse(json)).toEqual({ albumOpen: true });
      expect(store.albumWrites).toEqual([{ eventId: event.id, open: true }]);
      for (const token of ['token-a', 'token-guest', 'token-photographer']) {
        const read = GetEventResponse.parse(
          await (await send('GET', `/events/${event.id}`, token)).json(),
        );
        expect(read.event.albumOpen).toBe(true);
      }
    });

    it('closes an open album', async () => {
      event.albumOpen = true;
      const response = await put({ open: false });
      expect(response.status).toBe(200);
      expect(SetAlbumResponse.parse(await response.json())).toEqual({ albumOpen: false });
      expect(event.albumOpen).toBe(false);
    });

    it('sets the same state again on a repeat, and answers the same', async () => {
      const first = SetAlbumResponse.parse(await (await put({ open: true })).json());
      const second = SetAlbumResponse.parse(await (await put({ open: true })).json());
      expect(second).toEqual(first);
      expect(event.albumOpen).toBe(true);
    });

    it('sends Album Lifecycle once for the write that opened the album, never for a repeat', async () => {
      await put({ open: true });
      await put({ open: true });
      expect(pushes.calls).toEqual([
        { method: 'albumChanged', eventId: event.id, actorId: A, open: true },
      ]);
    });

    it('sends Album Lifecycle when the album closes', async () => {
      event.albumOpen = true;
      await put({ open: false });
      expect(pushes.calls).toEqual([
        { method: 'albumChanged', eventId: event.id, actorId: A, open: false },
      ]);
    });

    it('sends nothing for a closed album closed again', async () => {
      expect((await put({ open: false })).status).toBe(200);
      expect(pushes.calls).toEqual([]);
    });

    it('sends Album Lifecycle for an archived event', async () => {
      event.archivedAt = '2026-12-20T09:30:00.123Z';
      await put({ open: true });
      expect(pushes.calls).toHaveLength(1);
    });

    it('sends nothing for a refused write or a deleted event', async () => {
      for (const token of ['token-guest', 'token-photographer', 'token-b', 'token-pending']) {
        expect((await put({ open: true }, token)).status).toBe(403);
      }
      event.deleted = true;
      expect((await put({ open: true })).status).toBe(404);
      expect(pushes.calls).toEqual([]);
    });

    it("keeps the last of two writes, as two of the Admin's phones would send them (D-142)", async () => {
      await put({ open: true });
      await put({ open: false });
      expect(store.albumWrites.map((w) => w.open)).toEqual([true, false]);
      expect(event.albumOpen).toBe(false);
    });

    it('changes an archived event as any other', async () => {
      event.archivedAt = '2026-12-20T09:30:00.123Z';
      const response = await put({ open: true });
      expect(response.status).toBe(200);
      expect(event.albumOpen).toBe(true);
    });

    it('answers 404 not_found when the event is deleted between the check and the write', async () => {
      const racing = await startApp(
        deps({
          events: Object.assign(Object.create(store) as FakeEvents, {
            setAlbum: (): Promise<AlbumWrite | null> => Promise.resolve(null),
          }),
        }),
      );
      try {
        const response = await fetch(`${racing.baseUrl}/events/${event.id}/album`, {
          method: 'PUT',
          headers: { Authorization: 'Bearer token-a', 'Content-Type': 'application/json' },
          body: JSON.stringify({ open: true }),
        });
        expect(response.status).toBe(404);
        expect(await errorCode(response)).toBe('not_found');
        expect(pushes.calls).toEqual([]);
      } finally {
        await racing.close();
      }
    });
  });
});

// The Events list's "new since last visit" dot (spec §2.5.10, D-126, D-186). The app sends this when
// the Event shell opens and when it returns to the foreground inside it.
describe('POST /events/{eventId}/viewed', () => {
  let event: FakeEvent;

  beforeEach(() => {
    event = store.seed(
      {
        [A]: ['admin', 'active'],
        [G]: ['guest', 'active'],
        [P]: ['photographer', 'active'],
        [PENDING]: ['guest', 'pending'],
        [BLOCKED]: ['guest', 'blocked'],
        [REMOVED]: ['guest', 'removed'],
      },
      { name: 'Mehndi Night' },
    );
  });

  const view = (token?: string, eventId = event.id) =>
    send('POST', `/events/${eventId}/viewed`, token);

  it.each([
    ['the Admin', 'token-a', A],
    ['a Guest', 'token-guest', G],
    ['a Photographer', 'token-photographer', P],
  ])('stores the visit for %s, and only for them', async (_who, token, userId) => {
    const response = await view(token);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(MarkEventViewedResponse.parse(await response.json())).toEqual({
      lastViewedAt: '2026-12-10T15:00:00.000Z',
    });
    expect(store.viewedWrites).toEqual([{ eventId: event.id, userId }]);
    expect([...store.viewedAt.keys()]).toEqual([`${event.id}:${userId}`]);
  });

  it('never moves a visit back, so a late request leaves the later value', async () => {
    store.viewedAt.set(`${event.id}:${G}`, '2026-12-10T16:00:00.000Z');
    const response = await view('token-guest');
    expect(MarkEventViewedResponse.parse(await response.json()).lastViewedAt).toBe(
      '2026-12-10T16:00:00.000Z',
    );
  });

  it('stores a visit to an archived event', async () => {
    event.archivedAt = '2026-12-20T09:30:00.123Z';
    expect((await view('token-guest')).status).toBe(200);
  });

  it('answers 401 no_session with no token, and writes nothing', async () => {
    const response = await view();
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
    expect(store.viewedWrites).toEqual([]);
  });

  it.each([
    ['another user, in no role', 'token-b'],
    ['a pending Guest', 'token-pending'],
    ['a blocked member', 'token-blocked'],
    ['a removed member', 'token-removed'],
  ])('refuses %s with 403 not_member, and writes nothing', async (_who, token) => {
    const response = await view(token);
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('not_member');
    expect(store.viewedAt.size).toBe(0);
  });

  it("refuses A for another event, and never writes A's visit there", async () => {
    const other = store.seed({ [B]: ['admin', 'active'] }, { name: 'Only B' });
    const response = await view('token-a', other.id);
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('not_member');
    expect(store.viewedAt.size).toBe(0);
  });

  it('answers 404 not_found for a deleted event or one that does not exist', async () => {
    event.deleted = true;
    expect(await errorCode(await view('token-a'))).toBe('not_found');
    expect(await errorCode(await view('token-a', randomUUID()))).toBe('not_found');
    expect(store.viewedAt.size).toBe(0);
  });

  it('answers 400 invalid_request for an event id that is not a uuid', async () => {
    const response = await view('token-a', 'not-a-uuid');
    expect(response.status).toBe(400);
    expect(store.viewedWrites).toEqual([]);
  });

  it('answers 403 not_member when the membership ends between the check and the write', async () => {
    const racing = await startApp(
      deps({
        events: Object.assign(Object.create(store) as FakeEvents, {
          markViewed: (): Promise<string | null> => Promise.resolve(null),
        }),
      }),
    );
    try {
      const response = await fetch(`${racing.baseUrl}/events/${event.id}/viewed`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token-guest' },
      });
      expect(response.status).toBe(403);
      expect(await errorCode(response)).toBe('not_member');
    } finally {
      await racing.close();
    }
  });
});

describe('POST /events/{eventId}/do-not-publish', () => {
  let event: FakeEvent;

  beforeEach(() => {
    store.dnpActivations.length = 0;
    event = store.seed({
      [A]: ['admin', 'active'],
      [G]: ['guest', 'active'],
      [P]: ['photographer', 'active'],
      [PENDING]: ['guest', 'pending'],
      [BLOCKED]: ['guest', 'blocked'],
      [REMOVED]: ['guest', 'removed'],
    });
  });

  it('answers 401 no_session with no token', async () => {
    const response = await send('POST', `/events/${event.id}/do-not-publish`);
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
    expect(store.dnpActivations).toEqual([]);
  });

  it('answers 400 invalid_request for a non-uuid event id', async () => {
    const response = await send('POST', '/events/not-a-uuid/do-not-publish', 'token-guest');
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe('invalid_request');
    expect(store.dnpActivations).toEqual([]);
  });

  it('answers 404 not_found for an unknown or soft-deleted event', async () => {
    const unknown = await send('POST', `/events/${randomUUID()}/do-not-publish`, 'token-guest');
    expect(unknown.status).toBe(404);
    expect(await errorCode(unknown)).toBe('not_found');

    event.deleted = true;
    const deleted = await send('POST', `/events/${event.id}/do-not-publish`, 'token-a');
    expect(deleted.status).toBe(404);
    expect(await errorCode(deleted)).toBe('not_found');
  });

  it.each([
    ['non-member', 'token-b'],
    ['pending member', 'token-pending'],
    ['removed member', 'token-removed'],
    ['blocked member', 'token-blocked'],
  ])('answers 403 not_member for a %s', async (_who, token) => {
    const response = await send('POST', `/events/${event.id}/do-not-publish`, token);
    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe('not_member');
  });

  it('answers 409 no_accepted_reference when caller has no accepted reference in this event', async () => {
    const other = store.seed({ [G]: ['guest', 'active'] });
    other.acceptedReferences.add(G);
    const response = await send('POST', `/events/${event.id}/do-not-publish`, 'token-guest');
    expect(response.status).toBe(409);
    expect(await errorCode(response)).toBe('no_accepted_reference');
    expect(event.dnpActivatedAt.has(G)).toBe(false);
  });

  it('activates Do Not Publish, returns 200 dnpActivatedAt, and is idempotent on repeat', async () => {
    event.acceptedReferences.add(G);
    const first = await send('POST', `/events/${event.id}/do-not-publish`, 'token-guest');
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const firstBody = ActivateDoNotPublishResponse.parse(await first.json());
    expect(firstBody.dnpActivatedAt).toBe('2026-11-29T16:00:00.000Z');

    const second = await send('POST', `/events/${event.id}/do-not-publish`, 'token-guest');
    expect(second.status).toBe(200);
    expect(ActivateDoNotPublishResponse.parse(await second.json())).toEqual(firstBody);
  });

  it('allows activation on an archived event', async () => {
    event.archivedAt = '2026-12-20T09:30:00.123Z';
    event.acceptedReferences.add(P);
    const response = await send('POST', `/events/${event.id}/do-not-publish`, 'token-photographer');
    expect(response.status).toBe(200);
    expect(ActivateDoNotPublishResponse.parse(await response.json()).dnpActivatedAt).toBe(
      '2026-11-29T16:00:00.000Z',
    );
  });
});

// D-184's and D-185's 14-day window, and the two endpoints that end an event. The fake decides the
// window as deleted_event_readable would; rls.test.ts checks the 14 days against the real function.
describe('a deleted event inside its window', () => {
  const everyone = {
    [A]: ['admin', 'active'],
    [G]: ['guest', 'active'],
    [P]: ['photographer', 'active'],
    [PENDING]: ['guest', 'pending'],
    [BLOCKED]: ['guest', 'blocked'],
    [REMOVED]: ['guest', 'removed'],
  } satisfies Record<string, [MembershipRole, MembershipStatus]>;

  function seedDeleted(windowOpen: boolean) {
    return store.seed(everyone, {
      deleted: true,
      windowOpen,
      deletedAt: DELETED_AT,
      albumOpen: true,
    });
  }

  it('answers GET /events/{eventId} to the Admin and an active Guest, marked deleted', async () => {
    const event = seedDeleted(true);
    for (const [token, role] of [
      ['token-a', 'admin'],
      ['token-guest', 'guest'],
    ] as const) {
      const response = await send('GET', `/events/${event.id}`, token);
      expect(response.status).toBe(200);
      const body = GetEventResponse.parse(await response.json());
      expect(body.event).toMatchObject({ id: event.id, role, deletedAt: DELETED_AT });
    }
  });

  it.each([
    ['a Photographer', 'token-photographer'],
    ['a pending member', 'token-pending'],
    ['a blocked member', 'token-blocked'],
    ['a removed member', 'token-removed'],
    ["another event's Admin", 'token-b'],
  ])('answers GET /events/{eventId} 404 not_found to %s', async (_who, token) => {
    store.seed({ [B]: ['admin', 'active'] });
    const event = seedDeleted(true);
    const response = await send('GET', `/events/${event.id}`, token);
    expect(response.status).toBe(404);
    await expect(errorCode(response)).resolves.toBe('not_found');
  });

  it('answers GET /events/{eventId} 404 not_found to everyone from day 15', async () => {
    const event = seedDeleted(false);
    for (const token of ['token-a', 'token-guest', 'token-photographer']) {
      const response = await send('GET', `/events/${event.id}`, token);
      expect(response.status).toBe(404);
    }
  });

  it('lists the event in GET /events to a Guest inside the window, never to a Photographer, and to nobody from day 15', async () => {
    const event = seedDeleted(true);
    const listed = async (token: string) =>
      ListEventsResponse.parse(await (await send('GET', '/events', token)).json()).events;
    await expect(listed('token-guest')).resolves.toEqual([
      expect.objectContaining({ id: event.id, deletedAt: DELETED_AT }),
    ]);
    await expect(listed('token-photographer')).resolves.toEqual([]);
    store.events.get(event.id)!.windowOpen = false;
    await expect(listed('token-guest')).resolves.toEqual([]);
    await expect(listed('token-a')).resolves.toEqual([]);
  });

  // Every write the Event Settings, Manage and Do Not Publish screens make, by the Admin, inside
  // the window. Each answers 404 before its store write (D-184).
  it.each([
    ['POST', 'cover-upload', undefined],
    ['PUT', 'cover', { uploadId: randomUUID() }],
    ['PATCH', 'settings', { name: 'Renamed' }],
    ['GET', 'settings', undefined],
    ['GET', 'album', undefined],
    ['PUT', 'album', { open: false }],
    ['POST', 'archive', undefined],
  ])(
    'answers the Admin 404 not_found on %s /events/{eventId}/%s, and writes nothing',
    async (method, path, body) => {
      const event = seedDeleted(true);
      const response = await send(method, `/events/${event.id}/${path}`, 'token-a', body);
      expect(response.status).toBe(404);
      await expect(errorCode(response)).resolves.toBe('not_found');
      expect(store.covers).toEqual([]);
      expect(store.settingsWrites).toEqual([]);
      expect(store.albumWrites).toEqual([]);
      expect(store.lifecycleWrites).toEqual([]);
      expect(store.events.get(event.id)?.albumOpen).toBe(true);
      expect(store.events.get(event.id)?.archivedAt).toBeNull();
    },
  );

  it('answers 404 not_found to Do Not Publish activation inside the window', async () => {
    const event = seedDeleted(true);
    store.events.get(event.id)!.acceptedReferences.add(G);
    const response = await send('POST', `/events/${event.id}/do-not-publish`, 'token-guest');
    expect(response.status).toBe(404);
    await expect(errorCode(response)).resolves.toBe('not_found');
    expect(store.events.get(event.id)?.dnpActivatedAt.size).toBe(0);
  });
});

describe('POST /events/{eventId}/delete', () => {
  const path = (id: string) => `/events/${id}/delete`;

  it('deletes the event for its Admin and answers the time set', async () => {
    const event = store.seed({ [A]: ['admin', 'active'], [G]: ['guest', 'active'] });
    const response = await send('POST', path(event.id), 'token-a');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(DeleteEventResponse.parse(await response.json())).toEqual({ deletedAt: DELETED_AT });
    expect(store.lifecycleWrites).toEqual([{ eventId: event.id, kind: 'delete' }]);
    expect(pushes.calls).toEqual([{ method: 'eventDeleted', eventId: event.id, actorId: A }]);
    // The Guest keeps the event, marked deleted (D-184).
    const read = await send('GET', `/events/${event.id}`, 'token-guest');
    expect(GetEventResponse.parse(await read.json()).event.deletedAt).toBe(DELETED_AT);
  });

  it('answers a repeat inside the window with the time already set, and changes nothing', async () => {
    const event = store.seed({ [A]: ['admin', 'active'] });
    await send('POST', path(event.id), 'token-a');
    const repeat = await send('POST', path(event.id), 'token-a');
    expect(repeat.status).toBe(200);
    expect(DeleteEventResponse.parse(await repeat.json())).toEqual({ deletedAt: DELETED_AT });
    expect(store.events.get(event.id)?.deletedAt).toBe(DELETED_AT);
    // Only the first delete pushes.
    expect(pushes.calls).toEqual([{ method: 'eventDeleted', eventId: event.id, actorId: A }]);
  });

  it('deletes an archived event, and mid-event (spec §5.6)', async () => {
    const event = store.seed(
      { [A]: ['admin', 'active'] },
      { archivedAt: '2026-12-11T00:00:00.000Z', startsAt: iso(Date.now() - HOUR) },
    );
    const response = await send('POST', path(event.id), 'token-a');
    expect(response.status).toBe(200);
    expect(store.events.get(event.id)?.archivedAt).toBe('2026-12-11T00:00:00.000Z');
  });

  it.each([
    ['an active Guest', 'token-guest', 403, 'wrong_role'],
    ['an active Photographer', 'token-photographer', 403, 'wrong_role'],
    ["another event's Admin", 'token-b', 403, 'not_member'],
    ['a pending member', 'token-pending', 403, 'not_member'],
    ['a removed member', 'token-removed', 403, 'not_member'],
  ])('refuses %s (%s) with %i %s, and writes nothing', async (_who, token, status, code) => {
    store.seed({ [B]: ['admin', 'active'] });
    const event = store.seed({
      [A]: ['admin', 'active'],
      [G]: ['guest', 'active'],
      [P]: ['photographer', 'active'],
      [PENDING]: ['guest', 'pending'],
      [REMOVED]: ['guest', 'removed'],
    });
    const response = await send('POST', path(event.id), token);
    expect(response.status).toBe(status);
    await expect(errorCode(response)).resolves.toBe(code);
    expect(store.lifecycleWrites).toEqual([]);
    expect(store.events.get(event.id)?.deleted).toBe(false);
    expect(pushes.calls).toEqual([]);
  });

  it.each([
    ['a Guest', 'token-guest', 'wrong_role'],
    ['a Photographer', 'token-photographer', 'not_found'],
  ])(
    'refuses %s on a deleted event inside the window, and writes nothing',
    async (_who, token, code) => {
      const event = store.seed(
        { [A]: ['admin', 'active'], [G]: ['guest', 'active'], [P]: ['photographer', 'active'] },
        { deleted: true, windowOpen: true, deletedAt: DELETED_AT },
      );
      const response = await send('POST', path(event.id), token);
      await expect(errorCode(response)).resolves.toBe(code);
      expect(store.lifecycleWrites).toEqual([]);
      expect(pushes.calls).toEqual([]);
    },
  );

  it('answers 404 not_found from day 15 and for an unknown event, and writes nothing', async () => {
    const old = store.seed(
      { [A]: ['admin', 'active'] },
      { deleted: true, windowOpen: false, deletedAt: '2026-11-01T00:00:00.000Z' },
    );
    for (const id of [old.id, randomUUID()]) {
      const response = await send('POST', path(id), 'token-a');
      expect(response.status).toBe(404);
      await expect(errorCode(response)).resolves.toBe('not_found');
    }
    expect(store.lifecycleWrites).toEqual([]);
  });

  it('answers 401 with no token and 400 for a path id that is not a uuid', async () => {
    const event = store.seed({ [A]: ['admin', 'active'] });
    const anonymous = await send('POST', path(event.id));
    expect(anonymous.status).toBe(401);
    await expect(errorCode(anonymous)).resolves.toBe('no_session');
    const malformed = await send('POST', path('not-a-uuid'), 'token-a');
    expect(malformed.status).toBe(400);
    await expect(errorCode(malformed)).resolves.toBe('invalid_request');
    expect(store.lifecycleWrites).toEqual([]);
  });
});

describe('POST /events/{eventId}/archive', () => {
  const path = (id: string) => `/events/${id}/archive`;

  it('archives the event for its Admin, leaves the album as it is, and answers the time set', async () => {
    const event = store.seed({ [A]: ['admin', 'active'] }, { albumOpen: true });
    const response = await send('POST', path(event.id), 'token-a');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(ArchiveEventResponse.parse(await response.json())).toEqual({ archivedAt: ARCHIVED_AT });
    expect(store.events.get(event.id)?.albumOpen).toBe(true);
    expect(store.lifecycleWrites).toEqual([{ eventId: event.id, kind: 'archive' }]);
    expect(pushes.calls).toEqual([{ method: 'eventArchived', eventId: event.id, actorId: A }]);
  });

  it('answers a repeat with the time already set, and sends no push', async () => {
    const event = store.seed(
      { [A]: ['admin', 'active'] },
      { archivedAt: '2026-12-11T00:00:00.000Z' },
    );
    const response = await send('POST', path(event.id), 'token-a');
    expect(response.status).toBe(200);
    expect(ArchiveEventResponse.parse(await response.json())).toEqual({
      archivedAt: '2026-12-11T00:00:00.000Z',
    });
    expect(pushes.calls).toEqual([]);
  });

  it.each([
    ['an active Guest', 'token-guest', 403, 'wrong_role'],
    ['an active Photographer', 'token-photographer', 403, 'wrong_role'],
    ["another event's Admin", 'token-b', 403, 'not_member'],
    ['a pending member', 'token-pending', 403, 'not_member'],
  ])('refuses %s (%s) with %i %s, and writes nothing', async (_who, token, status, code) => {
    store.seed({ [B]: ['admin', 'active'] });
    const event = store.seed({
      [A]: ['admin', 'active'],
      [G]: ['guest', 'active'],
      [P]: ['photographer', 'active'],
      [PENDING]: ['guest', 'pending'],
    });
    const response = await send('POST', path(event.id), token);
    expect(response.status).toBe(status);
    await expect(errorCode(response)).resolves.toBe(code);
    expect(store.lifecycleWrites).toEqual([]);
    expect(store.events.get(event.id)?.archivedAt).toBeNull();
    expect(pushes.calls).toEqual([]);
  });

  it('answers 404 not_found for a deleted event, from day 15 and for an unknown one', async () => {
    const old = store.seed(
      { [A]: ['admin', 'active'] },
      { deleted: true, windowOpen: false, deletedAt: '2026-11-01T00:00:00.000Z' },
    );
    for (const id of [old.id, randomUUID()]) {
      const response = await send('POST', path(id), 'token-a');
      expect(response.status).toBe(404);
    }
    expect(store.lifecycleWrites).toEqual([]);
  });

  it('answers 500 internal_error, naming no cause, when the store fails', async () => {
    const event = store.seed({ [A]: ['admin', 'active'] });
    store.failWith = new Error('connection refused to db.example');
    const response = await send('POST', path(event.id), 'token-a');
    expect(response.status).toBe(500);
    expect(ErrorResponse.parse(await response.json()).error).toEqual({
      code: 'internal_error',
      message: 'Internal error',
    });
  });
});
