// The API's stores run against a real Postgres, through the API's own login (D-164). They check the
// parts a fake cannot: each SQL call's parameters, the types postgres.js returns, and the functions'
// rows as the zod schemas read them.
//
// It reads two URLs. TEST_DATABASE_URL is the momentlens_api login, which every store uses.
// TEST_ADMIN_DATABASE_URL is a role that can insert into auth.users, which is how these tests
// create accounts, since Auth is not in the loop. Without both, the file is skipped. Plain
// `pnpm test` skips it, and verify.mjs's rls check runs it beside rls.test.ts on the throwaway
// Postgres. Accounts use @store.test, and afterAll deletes them.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { pino } from 'pino';
import postgres from 'postgres';

import { LIVE_CLOSE, PRIVACY_POLICY_VERSION } from '@momentlens/shared-types';
import type { CreateEventRequest } from '@momentlens/shared-types';

import { createDatabase, DATABASE_TIMEOUT_MS } from '../../src/db/sql';
import type { Sql } from '../../src/db/sql';
import { uploadKeys } from '../../src/lib/keys';
import { createFindStandings, createListener } from '../../src/live/listen';
import { attachLive } from '../../src/live/upgrade';
import { createApiServer } from '../../src/server';
import { createAlbumStore } from '../../src/services/album';
import type { AttendeePage } from '../../src/services/attendees';
import { createAttendeeStore } from '../../src/services/attendees';
import { createConsentStore, createFindProfile } from '../../src/services/profiles';
import { createEventStore, MAX_ACTIVE_GUESTS } from '../../src/services/events';
import { createDatabaseCheck } from '../../src/services/health';
import { createInviteManagementStore, createInviteStore } from '../../src/services/invites';
import { createMediaStore, UPLOAD_LIMITS } from '../../src/services/media';
import { createMediaImagesStore } from '../../src/services/media-images';
import { createPushTokenStore } from '../../src/services/profiles';
import { createPushStore } from '../../src/services/push';
import { createSubEventStore } from '../../src/services/sub-events';
import { createVenueQrStore } from '../../src/services/venue-qrs';
import { openPhone } from '../support/live-client';

const APP_URL = process.env.TEST_DATABASE_URL;
const ADMIN_URL = process.env.TEST_ADMIN_DATABASE_URL;
const describeDb = APP_URL && ADMIN_URL ? describe : describe.skip;

const HOUR = 60 * 60 * 1000;
const T0 = Date.now() + 2 * 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const logger = pino({ level: 'silent' });

function request(overrides: Partial<CreateEventRequest> = {}): CreateEventRequest {
  return {
    requestId: randomUUID(),
    name: 'Store Test Wedding',
    type: 'wedding',
    description: '',
    approvalMode: 'auto',
    venues: [{ name: 'Hall', lat: 31.55, lng: 74.35 }],
    subEvents: [
      {
        name: 'Mehndi',
        startsAt: iso(T0),
        endsAt: iso(T0 + 4 * HOUR),
        venueIndex: 0,
        verificationRadiusM: 150,
      },
    ],
    ...overrides,
  };
}

async function makeUser(admin: postgres.Sql, fullName: string): Promise<string> {
  const id = randomUUID();
  await admin`
    insert into auth.users (id, aud, role, email, raw_user_meta_data, created_at, updated_at)
    values (
      ${id}, 'authenticated', 'authenticated', ${`${id}@store.test`},
      ${admin.json({ full_name: fullName })}, now(), now()
    )`;
  return id;
}

describeDb('the API stores against Postgres', () => {
  let sql: Sql;
  let admin: postgres.Sql;
  let adminId: string;
  let guestId: string;
  let eventId: string;
  let mediaId: string;

  beforeAll(async () => {
    sql = createDatabase(APP_URL!);
    admin = postgres(ADMIN_URL!, { max: 1 });
    adminId = await makeUser(admin, 'Admin Person');
    guestId = await makeUser(admin, 'Guest Person');
    const created = await createEventStore(sql).create(adminId, request());
    if (created.outcome !== 'created') {
      throw new Error(`setup expected created, got ${created.outcome}`);
    }
    eventId = created.event.id;
  });

  afterAll(async () => {
    await sql.end();
    try {
      // media.uploader_user_id has no cascade, so a photo outlives its account until deleted here.
      await admin`
        delete from public.media
        where uploader_user_id in (select id from auth.users where email like '%@store.test')`;
      await admin`delete from auth.users where email like '%@store.test'`;
    } finally {
      await admin.end();
    }
  });

  it('answers the health check from the seeded row', async () => {
    expect(await createDatabaseCheck(sql, logger)()).toBe('ok');
  });

  it('runs as service_role, and cancels a statement past the deadline', async () => {
    expect(await sql`select session_user, current_user`).toEqual([
      { session_user: 'momentlens_api', current_user: 'service_role' },
    ]);
    const slept = sql`select pg_sleep(${DATABASE_TIMEOUT_MS / 1000 + 1})`;
    await expect(slept).rejects.toMatchObject({ code: '57014' });
  });

  it('reads the profile the signup trigger made', async () => {
    const profile = await createFindProfile(sql)(adminId);
    expect(profile?.fullName).toBe('Admin Person');
    expect(profile?.dnpActive).toBe(false);
  });

  it('creates an event once per request id, and reads it back for its admin', async () => {
    const events = createEventStore(sql);
    const body = request();
    const first = await events.create(adminId, body);
    expect(first.outcome).toBe('created');
    expect(await events.create(adminId, body)).toEqual({
      outcome: 'repeated',
      event: expect.objectContaining({ id: first.outcome === 'created' ? first.event.id : '' }),
    });
    expect((await events.create(guestId, body)).outcome).toBe('taken');

    if (first.outcome !== 'created') throw new Error('unreachable');
    const listed = await events.listForMember(adminId);
    expect(listed.map((event) => event.id)).toContain(first.event.id);

    const caller = await events.findForCaller(first.event.id, adminId);
    expect(caller?.membership?.role).toBe('admin');
    expect(caller?.event?.startsAt).toBe(iso(T0));
    // An Admin counts as verified for every sub-event (D-122).
    expect(caller?.verification?.everySubEvent).toBe(true);
  });

  it('reads and changes the settings, and opens and closes the album', async () => {
    const events = createEventStore(sql);
    const settings = await events.settings(eventId);
    expect(settings?.approvalMode).toBe('auto');

    const updated = await events.updateSettings(
      eventId,
      { name: 'Renamed Wedding' },
      MAX_ACTIVE_GUESTS,
    );
    expect(updated.outcome).toBe('updated');
    expect((await events.settings(eventId))?.name).toBe('Renamed Wedding');

    expect(await events.setAlbum(eventId, true)).toEqual({ albumOpen: true, changed: true });
    expect((await events.albumStatus(eventId))?.albumOpen).toBe(true);
    expect(await events.setAlbum(eventId, true)).toEqual({ albumOpen: true, changed: false });
    expect(await events.setAlbum(eventId, false)).toEqual({ albumOpen: false, changed: true });
  });

  it('adds, changes and removes a sub-event', async () => {
    const subEvents = createSubEventStore(sql);
    const added = await subEvents.add(eventId, {
      requestId: randomUUID(),
      name: 'Walima',
      startsAt: iso(T0 + 24 * HOUR),
      endsAt: iso(T0 + 28 * HOUR),
      venue: { name: 'Garden', lat: 31.5, lng: 74.3 },
      verificationRadiusM: 150,
    });
    if (added.outcome !== 'added') throw new Error(`expected added, got ${added.outcome}`);
    const walima = added.subEvents.find((subEvent) => subEvent.name === 'Walima');
    if (walima === undefined) throw new Error('the new sub-event is not in the schedule');

    expect((await subEvents.update(eventId, walima.id, { name: 'Walima Dinner' })).outcome).toBe(
      'updated',
    );
    expect((await subEvents.remove(eventId, walima.id)).outcome).toBe('deleted');
    expect((await subEvents.schedule(eventId))?.map((s) => s.name)).toEqual(['Mehndi']);
  });

  it('records a consent once', async () => {
    const consent = createConsentStore(sql);
    expect(await consent.accepted(guestId, PRIVACY_POLICY_VERSION)).toBe(false);
    expect(await consent.accept(guestId, PRIVACY_POLICY_VERSION)).toBe('created');
    expect(await consent.accept(guestId, PRIVACY_POLICY_VERSION)).toBe('repeated');
    expect(await consent.accepted(guestId, PRIVACY_POLICY_VERSION)).toBe(true);
  });

  it('admits a guest through an invite, then lists them as an attendee', async () => {
    const invites = createInviteManagementStore(sql);
    const listed = await invites.list(eventId, adminId);
    if (listed.outcome !== 'listed') throw new Error(`expected listed, got ${listed.outcome}`);
    const guestInvite = listed.invites.find((invite) => invite.role === 'guest');
    if (guestInvite === undefined) throw new Error('the event has no guest invite');

    const preview = await createInviteStore(sql).resolve({ token: guestInvite.token }, guestId);
    expect(preview?.role).toBe('guest');
    expect(preview?.event.name).toBe('Renamed Wedding');

    const joined = await createInviteStore(sql).join(
      guestId,
      { token: guestInvite.token },
      MAX_ACTIVE_GUESTS,
    );
    expect(joined.outcome).toBe('created');

    const firstPage: AttendeePage = {
      search: '',
      role: null,
      subEventId: null,
      checkIn: null,
      after: null,
    };
    const attendees = await createAttendeeStore(sql).list(eventId, adminId, firstPage);
    if (attendees.outcome !== 'listed')
      throw new Error(`expected listed, got ${attendees.outcome}`);
    expect(attendees.rows.map((row) => row.userId)).toContain(guestId);
  });

  it('uploads a photo as a guest, completes it, and reports it as processing', async () => {
    await createEventStore(sql).setAlbum(eventId, true);
    mediaId = randomUUID();
    const keys = uploadKeys(mediaId);
    const subEventId = (await createSubEventStore(sql).schedule(eventId))?.[0]?.id;
    if (subEventId === undefined) throw new Error('the event has no sub-event');

    const media = createMediaStore(sql);
    const started = await media.start(
      {
        mediaId,
        eventId,
        subEventId,
        userId: guestId,
        role: 'guest',
        contentHash: randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', ''),
        capturedAt: iso(T0 + HOUR),
        uploadKey: keys.photo,
        uploadThumbKey: keys.thumbnail,
        verifiedSubEventIds: [subEventId],
      },
      UPLOAD_LIMITS,
    );
    expect(started.outcome).toBe('created');

    const completed = await media.complete(mediaId, guestId, 2048);
    expect(completed).toEqual({ outcome: 'completed', messageId: expect.any(Number) });

    const statuses = await media.statuses(eventId, guestId, [mediaId]);
    expect(statuses.statuses).toEqual([{ mediaId, status: 'processing' }]);
  });

  it('shows a published photo in the album, its uploaders and the serving read', async () => {
    const albums = createAlbumStore(sql);
    expect((await albums.query(eventId, { viewerId: adminId, limit: 50 })).media).toEqual([]);

    // What the worker's face_process job writes for a photo with no face, processed_at last (D-55).
    const displayKey = `${mediaId}/public_display_v1_a1b2c3d4e5f6.jpg`;
    await admin`
      update public.media
      set width = 4000, height = 3000, public_key = upload_key,
        public_display_key = ${displayKey},
        public_thumb_key = ${`${mediaId}/public_thumb_v1_a1b2c3d4e5f6.webp`},
        variant_version = 1, processed_at = now()
      where id = ${mediaId}`;

    const album = await albums.query(eventId, { viewerId: adminId, limit: 50 });
    expect(album.media).toEqual([
      expect.objectContaining({ id: mediaId, width: 4000, height: 3000, variantVersion: 1 }),
    ]);
    // Postgres's microseconds survive, so the keyset cursor resumes exactly after this photo.
    expect(album.media[0]?.capturedAt).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/);

    const uploaders = await albums.uploaders(eventId);
    expect(uploaders.map((uploader) => uploader.userId)).toEqual([guestId]);

    const served = await createMediaImagesStore(sql).findForServing(eventId, [mediaId], guestId);
    expect(served).toEqual([
      expect.objectContaining({
        id: mediaId,
        publicKey: uploadKeys(mediaId).photo,
        publicDisplayKey: displayKey,
        variantKey: null,
        variantDisplayKey: null,
        variantThumbKey: null,
      }),
    ]);
    expect(served[0]?.processedAt).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+\+00:00$/);
    // Asked for under another event, this event's photo is not there (root invariant 3).
    expect(
      await createMediaImagesStore(sql).findForServing(randomUUID(), [mediaId], guestId),
    ).toEqual([]);
  });

  // The serving read's subject join on the real schema (hb §5.2, D-63). Two subjects in one photo,
  // each matched through subject.user_id; nobody else joins a row.
  it("joins a subject's own dnp_subject row for that subject alone", async () => {
    const b = await makeUser(admin, 'Subject B');
    const c = await makeUser(admin, 'Subject C');
    const subjects = await admin<{ id: string; user_id: string }[]>`
      insert into public.subject (user_id) values (${b}), (${c}) returning id, user_id`;
    const subjectOf = (userId: string) => subjects.find((s) => s.user_id === userId)!.id;
    const files = (userId: string) => ({
      variantKey: `${mediaId}/${subjectOf(userId)}_v1_a1b2c3d4e5f6.jpg`,
      variantDisplayKey: `${mediaId}/${subjectOf(userId)}_display_v1_a1b2c3d4e5f6.jpg`,
      variantThumbKey: `${mediaId}/${subjectOf(userId)}_thumb_v1_a1b2c3d4e5f6.webp`,
      variantThumbhash:
        userId === b ? 'Yi1iLWItYi1iLWItYi1iLWItYi0=' : 'Yy1jLWMtYy1jLWMtYy1jLWMtYy0=',
    });
    const publicThumbhash = 'cHVibGljLXB1YmxpYy1wdWJsaWM=';
    await admin`update public.media set public_thumbhash = ${publicThumbhash} where id = ${mediaId}`;
    for (const userId of [b, c]) {
      const f = files(userId);
      await admin`
        insert into public.dnp_subject (
          media_id, subject_id, variant_key, variant_display_key, variant_thumb_key, variant_thumbhash
        )
        values (
          ${mediaId}, ${subjectOf(userId)}, ${f.variantKey}, ${f.variantDisplayKey}, ${f.variantThumbKey},
          ${f.variantThumbhash}
        )`;
    }

    const store = createMediaImagesStore(sql);
    for (const userId of [b, c]) {
      expect(await store.findForServing(eventId, [mediaId], userId)).toEqual([
        expect.objectContaining({ id: mediaId, publicThumbhash, ...files(userId) }),
      ]);
    }
    for (const userId of [guestId, adminId]) {
      expect(await store.findForServing(eventId, [mediaId], userId)).toEqual([
        expect.objectContaining({
          id: mediaId,
          publicThumbhash,
          variantKey: null,
          variantThumbKey: null,
          variantThumbhash: null,
        }),
      ]);
    }

    await admin`delete from public.dnp_subject where media_id = ${mediaId}`;
  });

  it('keeps the venue codes to the admin', async () => {
    const admin = await createVenueQrStore(sql).list(eventId, adminId);
    if (admin.outcome !== 'listed') throw new Error(`expected listed, got ${admin.outcome}`);
    expect(admin.venueQrs).toHaveLength(1);

    expect((await createVenueQrStore(sql).list(eventId, guestId)).outcome).toBe('wrong_role');
  });

  // S-27 (arch:push_token, D-186). Its own accounts and event, so it reads no other test's rows.
  it('moves, reads and deletes push tokens, and stores each visit once forward', async () => {
    const tokens = createPushTokenStore(sql);
    const push = createPushStore(sql);
    const events = createEventStore(sql);
    const [owner, guest, other] = await Promise.all([
      makeUser(admin, 'Push Admin'),
      makeUser(admin, 'Push Guest'),
      makeUser(admin, 'Push Other'),
    ]);
    const created = await events.create(
      owner,
      request({ name: 'Push Wedding', approvalMode: 'manual' }),
    );
    if (created.outcome !== 'created') throw new Error(`expected created, got ${created.outcome}`);
    const event = created.event.id;
    const listed = await createInviteManagementStore(sql).list(event, owner);
    if (listed.outcome !== 'listed') throw new Error(`expected listed, got ${listed.outcome}`);
    const invite = listed.invites.find((i) => i.role === 'guest');
    if (invite === undefined) throw new Error('the event has no guest invite');

    const phone = `ExponentPushToken[${randomUUID()}]`;
    const adminPhone = `ExpoPushToken[${randomUUID()}]`;
    expect(await tokens.register(other, phone)).toMatch(/Z$/);
    expect(await tokens.register(owner, adminPhone)).toMatch(/Z$/);
    // The phone signs in to the guest's account: the token moves, and the old account loses it.
    expect(await tokens.register(guest, phone)).toMatch(/Z$/);
    expect(await push.recipients([other])).toEqual([]);
    expect(await push.recipients([guest])).toEqual([
      { userId: guest, token: phone, notifyApproval: true, notifyAlbum: true },
    ]);
    // Another account's delete leaves the row; the holder's own delete removes it.
    expect(await tokens.remove(other, phone)).toBe(false);
    expect(await push.recipients([guest])).toHaveLength(1);
    expect(await tokens.register(randomUUID(), phone)).toBeNull();

    // A pending request: the Admin gets the alert, found through the invite; the guest is not active.
    const joined = await createInviteStore(sql).join(
      guest,
      { token: invite.token },
      MAX_ACTIVE_GUESTS,
    );
    expect(joined).toMatchObject({ outcome: 'created', membership: { status: 'pending' } });
    expect(await push.eventForInvite({ token: invite.token })).toBe(event);
    expect(await push.eventForInvite({ code: invite.code })).toBe(event);
    expect(await push.fullName(guest)).toBe('Push Guest');
    expect(await push.admins(event)).toEqual([
      { userId: owner, token: adminPhone, notifyApproval: true, notifyAlbum: true },
    ]);
    expect((await push.activeMembers(event)).map((r) => r.userId)).toEqual([owner]);
    expect(await events.markViewed(event, guest)).toBeNull();

    // The switch to auto names the person it admitted, and they become a member to push to.
    const switched = await events.updateSettings(
      event,
      { approvalMode: 'auto' },
      MAX_ACTIVE_GUESTS,
    );
    expect(switched).toMatchObject({ outcome: 'updated', admitted: 1, admittedUserIds: [guest] });
    expect((await push.activeMembers(event)).map((r) => r.userId).sort()).toEqual(
      [owner, guest].sort(),
    );
    await admin`update public.profile set notify_album = false where user_id = ${guest}`;
    expect(await push.recipients([guest])).toEqual([
      { userId: guest, token: phone, notifyApproval: true, notifyAlbum: false },
    ]);

    // A visit stores now(), and a stored value later than now() is never moved back.
    const first = await events.markViewed(event, guest);
    expect(first).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    const later = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    await admin`
      update public.membership set last_viewed_at = ${later}
      where event_id = ${event} and user_id = ${guest}`;
    expect(await events.markViewed(event, guest)).toBe(later);
    expect(await events.markViewed(event, other)).toBeNull();

    // The album reports a change once, and two racing writes to the same state report one.
    const writes = await Promise.all([events.setAlbum(event, true), events.setAlbum(event, true)]);
    expect(writes.map((w) => w?.changed).sort()).toEqual([false, true]);

    // Deleted: the sender sees it, the visit and the album are refused.
    await admin`update public.event set deleted_at = now() where id = ${event}`;
    expect(await push.event(event)).toEqual({ name: 'Push Wedding', deleted: true });
    expect(await events.markViewed(event, guest)).toBeNull();
    expect(await events.setAlbum(event, false)).toBeNull();
    expect(await push.event(randomUUID())).toBeNull();

    expect(await tokens.remove(guest, phone)).toBe(true);
    await push.deleteTokens([adminPhone]);
    expect(await push.recipients([guest, owner])).toEqual([]);
  });

  // An event with one active member of each kind asked for, and what changes them.
  async function liveEvent() {
    const [owner, guest, photographer] = [
      await makeUser(admin, 'Live Admin'),
      await makeUser(admin, 'Live Guest'),
      await makeUser(admin, 'Live Photographer'),
    ];
    const created = await createEventStore(sql).create(owner, request());
    if (created.outcome !== 'created') throw new Error(created.outcome);
    const id = created.event.id;
    await admin`
      insert into public.membership (event_id, user_id, role, status)
      values (${id}, ${guest}, 'guest', 'active'), (${id}, ${photographer}, 'photographer', 'active')`;
    const setStatus = (userId: string, status: string) => admin`
      update public.membership set status = ${status} where event_id = ${id} and user_id = ${userId}`;
    return { id, owner, guest, photographer, setStatus };
  }

  it('reads many live standings at once, each in the place it was asked (D-223)', async () => {
    const find = createFindStandings(sql);
    const [a, b] = [await liveEvent(), await liveEvent()];
    const at = (eventId: string, userId: string) => ({ eventId, userId });
    await a.setStatus(a.guest, 'blocked');
    await admin`update public.event set deleted_at = now() where id = ${b.id}`;
    await expect(
      find([
        at(a.id, a.photographer),
        at(b.id, b.owner),
        at(a.id, a.guest),
        at(a.id, a.owner),
        // Another event's member, the same member twice, and an event that never was.
        at(a.id, b.guest),
        at(a.id, a.photographer),
        at(randomUUID(), a.owner),
      ]),
    ).resolves.toEqual([
      'photographer',
      'event_deleted',
      'not_member',
      'admin',
      'not_member',
      'photographer',
      'event_deleted',
    ]);
    for (const status of ['pending', 'removed'] as const) {
      await a.setStatus(a.guest, status);
      await expect(find([at(a.id, a.guest)])).resolves.toEqual(['not_member']);
    }
    await expect(find([])).resolves.toEqual([]);
  });

  it('closes a live connection on removal, also one made while LISTEN was down (D-223)', async () => {
    const event = await liveEvent();
    // LISTEN goes through this proxy, so the test can cut it and hold it down.
    const { hostname, port } = new URL(APP_URL!);
    const links = new Set<Socket>();
    let up = true;
    const proxy = createServer((near) => {
      near.on('error', () => near.destroy());
      if (!up) {
        near.destroy();
        return;
      }
      const far = connect(Number(port), hostname);
      far.on('error', () => near.destroy());
      far.on('close', () => near.destroy());
      near.on('close', () => far.destroy());
      near.pipe(far).pipe(near);
      links.add(near);
    }).listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const listening = new URL(APP_URL!);
    listening.hostname = '127.0.0.1';
    listening.port = String((proxy.address() as AddressInfo).port);
    const listenSql = createDatabase(listening.href);

    let heardListening: () => void = () => undefined;
    const nextListening = () => new Promise<void>((resolve) => (heardListening = resolve));
    const started = nextListening();
    const server = createApiServer((_req, res) => res.end());
    const listen = createListener(listenSql, logger);
    const live = attachLive(server, {
      logger,
      // The token is the user's id here. live.test.ts checks real ones.
      verifyToken: (id) => Promise.resolve({ id, expiresAt: Date.now() + HOUR }),
      events: createEventStore(sql),
      findStandings: createFindStandings(sql),
      listen: ({ onNotice, onListening }) =>
        listen({
          onNotice,
          onListening: () => {
            onListening();
            heardListening();
          },
        }),
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      await started;
      const apiPort = (server.address() as AddressInfo).port;
      const open = (userId: string) => openPhone(apiPort, `/events/${event.id}/live`, userId);
      const [owner, guest, photographer] = [
        await open(event.owner),
        await open(event.guest),
        await open(event.photographer),
      ];

      await event.setStatus(event.guest, 'removed');
      await expect(guest.closed).resolves.toBe(LIVE_CLOSE.accessChanged);

      up = false;
      for (const link of links) link.destroy();
      await event.setStatus(event.photographer, 'blocked');
      const again = nextListening();
      up = true;
      await again;
      await expect(photographer.closed).resolves.toBe(LIVE_CLOSE.accessChanged);
      expect(photographer.heard).toEqual([]);

      const ended = owner.closed;
      await admin`update public.event set deleted_at = now() where id = ${event.id}`;
      await expect(ended).resolves.toBe(LIVE_CLOSE.eventDeleted);
      expect(owner.heard).toEqual(['{"type":"catch_up"}']);
    } finally {
      await live.close();
      server.close();
      await listenSql.end();
      proxy.close();
    }
  });
});
