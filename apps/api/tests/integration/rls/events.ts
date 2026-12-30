// RLS and SQL tests for event, venue, sub_event, membership, settings, album state, and consent.
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';
import { REALTIME_SUBSCRIBE_STATES } from '@supabase/supabase-js';
import { z } from 'zod';

import {
  MAX_EVENT_SPAN_MS,
  PRIVACY_POLICY_VERSION,
  VERIFICATION_RADIUS_DEFAULT_M,
} from '@momentlens/shared-types';
import type { CreateEventRequest } from '@momentlens/shared-types';

import { createServerClient } from '../../../src/db/supabase';
import {
  createEventParams,
  getAlbumStatus,
  markEventViewed,
  MAX_ACTIVE_GUESTS,
  setAlbumOpen,
  updateEventSettingsParams,
} from '../../../src/services/events';
import {
  createInviteStore,
  joinEventParams,
  resolveInviteParams,
} from '../../../src/services/invites';
import { createMediaStore, preflightUpload } from '../../../src/services/media';
import {
  acceptConsent,
  createConsentStore,
  createFindProfile,
  createPushTokenStore,
  deletePushToken,
  getOwnProfile,
  registerPushToken,
} from '../../../src/services/profiles';
import { createPushStore, silentNotifier } from '../../../src/services/push';
import { createSubEventStore } from '../../../src/services/sub-events';
import type { SqlClient } from '../../support/sql-client';
import { it, itNeedsRealtime } from './harness';
import type { RlsEventHarness } from './harness';

export function registerEventRlsTests(ctx: RlsEventHarness): void {
  const {
    project,
    silent,
    db,
    admin,
    anon,
    createNamedUser,
    signedInClient,
    store,
    HOUR,
    daysAgo,
    T0,
    iso,
    subEvent,
    request,
    create,
    createdEvent,
    eventsWithRequestId,
    addMember,
  } = ctx;

  it('creates the event, its venues, its sub-events and the Admin row in one call', async () => {
    const a = await createNamedUser();
    const body = request();
    const event = await createdEvent(a.id, body);
    expect(event).toEqual({
      id: expect.any(String),
      name: 'RLS Test Wedding',
      type: 'wedding',
      role: 'admin',
      coverKey: null,
      startsAt: iso(T0),
      endsAt: iso(T0 + 52 * HOUR),
      archivedAt: null,
      albumOpen: false,
      deletedAt: null,
    });

    const row = await admin
      .from('event')
      .select(
        'name, type, description, cover_key, approval_mode, album_open, create_request_id, deleted_at, archived_at',
      )
      .eq('id', event.id)
      .single();
    expect(row.error).toBeNull();
    expect(row.data).toMatchObject({
      name: 'RLS Test Wedding',
      type: 'wedding',
      // An empty description is stored as none.
      description: null,
      cover_key: null,
      approval_mode: 'auto',
      album_open: false,
      create_request_id: body.requestId,
      deleted_at: null,
      archived_at: null,
    });

    const venues = await admin
      .from('venue')
      .select('id, name, lat, lng, qr_secret')
      .eq('event_id', event.id);
    expect(venues.error).toBeNull();
    const venueRows = (venues.data ?? []) as {
      id: string;
      name: string;
      lat: number;
      lng: number;
      qr_secret: string;
    }[];
    expect(venueRows).toHaveLength(2);
    const hotel = venueRows.find((v) => v.name === 'Pearl Continental');
    const home = venueRows.find((v) => v.name === 'Family Home');
    expect([hotel?.lat, hotel?.lng]).toEqual([31.5546, 74.3572]);
    for (const venue of venueRows) {
      // PostgREST returns bytea as \x and its hex: 32 bytes is 64 hex digits.
      expect(venue.qr_secret).toMatch(/^\\x[0-9a-f]{64}$/);
    }
    expect(new Set(venueRows.map((v) => v.qr_secret)).size).toBe(2);

    const subEvents = await admin
      .from('sub_event')
      .select('name, description, starts_at, ends_at, venue_id, verification_radius_m')
      .eq('event_id', event.id);
    expect(subEvents.error).toBeNull();
    const byEvent = new Map(
      (subEvents.data ?? []).map((s: { name: string }) => [s.name, s as Record<string, unknown>]),
    );
    expect(byEvent.get('Mehndi')).toMatchObject({
      description: 'Yellow dress code',
      venue_id: home?.id,
      verification_radius_m: 300,
    });
    expect(new Date(byEvent.get('Mehndi')?.starts_at as string).toISOString()).toBe(iso(T0));
    // Two sub-events at one hall share its one venue row, and so its one QR, and each keeps
    // its own radius (D-111).
    expect(byEvent.get('Baraat')).toMatchObject({
      description: null,
      venue_id: hotel?.id,
      verification_radius_m: 150,
    });
    expect(byEvent.get('Walima')).toMatchObject({
      venue_id: hotel?.id,
      verification_radius_m: VERIFICATION_RADIUS_DEFAULT_M,
    });

    const members = await admin
      .from('membership')
      .select('user_id, role, status, admin_verified_at, last_viewed_at')
      .eq('event_id', event.id);
    expect(members.data).toEqual([
      {
        user_id: a.id,
        role: 'admin',
        status: 'active',
        admin_verified_at: null,
        last_viewed_at: null,
      },
    ]);
  });

  it('stores the approval mode the wizard chose', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
    const row = await admin.from('event').select('approval_mode').eq('id', event.id).single();
    expect(row.error).toBeNull();
    expect(row.data).toEqual({ approval_mode: 'manual' });
  });

  it('returns the first event when the same caller repeats a requestId', async () => {
    const a = await createNamedUser();
    const body = request();
    const first = await createdEvent(a.id, body);
    const again = await create(a.id, { ...body, name: 'Renamed on retry' });
    expect(again).toEqual({ outcome: 'repeated', event: first });
    await expect(eventsWithRequestId(body.requestId)).resolves.toHaveLength(1);
  });

  it('makes one event when two creates with one requestId arrive at once', async () => {
    const a = await createNamedUser();
    const body = request();
    const results = await Promise.all([create(a.id, body), create(a.id, body)]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'repeated']);
    const ids = results.map((r) => ('event' in r ? r.event.id : null));
    expect(ids[0]).toBe(ids[1]);
    await expect(eventsWithRequestId(body.requestId)).resolves.toHaveLength(1);
  });

  it("never returns A's event to B reusing A's requestId", async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const body = request();
    const first = await createdEvent(a.id, body);
    await expect(create(b.id, { ...body, name: 'B event' })).resolves.toEqual({
      outcome: 'taken',
    });
    await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([{ id: first.id }]);
    await expect(store.listForMember(b.id)).resolves.toEqual([]);
  });

  it('answers no_account for a user id with no account, and leaves nothing behind', async () => {
    const body = request();
    await expect(create(randomUUID(), body)).resolves.toEqual({ outcome: 'no_account' });
    await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
  });

  it('lists an event to active members only, and a deleted one only inside its window', async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const body = request();
    const event = await createdEvent(a.id, body);
    await expect(store.listForMember(b.id)).resolves.toEqual([]);

    await addMember(event.id, b.id, 'guest', 'pending');
    for (const status of ['pending', 'blocked', 'removed']) {
      await admin
        .from('membership')
        .update({ status })
        .eq('event_id', event.id)
        .eq('user_id', b.id);
      await expect(store.listForMember(b.id)).resolves.toEqual([]);
    }

    await admin
      .from('membership')
      .update({ status: 'active' })
      .eq('event_id', event.id)
      .eq('user_id', b.id);
    await expect(store.listForMember(b.id)).resolves.toEqual([
      { ...event, role: 'guest', lastViewedAt: null, latestActivityAt: null },
    ]);

    // Inside the 14-day window the Admin and a Guest still find it, marked deleted (D-185).
    const deletedAt = new Date().toISOString();
    await admin.from('event').update({ deleted_at: deletedAt }).eq('id', event.id);
    await expect(store.listForMember(a.id)).resolves.toEqual([
      { ...event, deletedAt, lastViewedAt: null, latestActivityAt: null },
    ]);
    await expect(store.listForMember(b.id)).resolves.toEqual([
      { ...event, role: 'guest', deletedAt, lastViewedAt: null, latestActivityAt: null },
    ]);
    // A retry of the create that made it finds it gone, rather than returning a deleted event,
    // although list_my_events still lists it to the Admin (arch:event).
    await expect(create(a.id, body)).resolves.toEqual({ outcome: 'gone' });

    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, HOUR) })
      .eq('id', event.id);
    await expect(store.listForMember(a.id)).resolves.toEqual([]);
    await expect(store.listForMember(b.id)).resolves.toEqual([]);
    await expect(create(a.id, body)).resolves.toEqual({ outcome: 'gone' });
  });

  // deleted_event_readable, through list_my_events and get_my_event (D-184, D-185). The window is
  // now() < deleted_at + 14 days, so an hour either side of day 14 tests its edge without
  // depending on the test machine's clock agreeing with the database's to the second.
  it('answers a deleted event to its Admin and Guests for 14 days, and to a Photographer never', async () => {
    const [a, g, p] = [await createNamedUser(), await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    await addMember(event.id, g.id, 'guest', 'active');
    await addMember(event.id, p.id, 'photographer', 'active');
    const row = async (userId: string) => {
      const result = await admin.rpc('get_my_event', {
        p_event_id: event.id,
        p_user_id: userId,
      });
      expect(result.error).toBeNull();
      return (result.data as { id: string | null; deleted_at: string | null }[])[0];
    };
    const listed = async (userId: string) =>
      (await store.listForMember(userId)).map((listedEvent) => listedEvent.id);

    const inside = daysAgo(14, -HOUR);
    await admin.from('event').update({ deleted_at: inside }).eq('id', event.id);
    for (const userId of [a.id, g.id]) {
      const shown = await row(userId);
      expect(shown?.id).toBe(event.id);
      expect(new Date(shown?.deleted_at ?? '').toISOString()).toBe(inside);
      await expect(listed(userId)).resolves.toEqual([event.id]);
    }
    await expect(row(p.id)).resolves.toMatchObject({ deleted: true, id: null, deleted_at: null });
    await expect(listed(p.id)).resolves.toEqual([]);

    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, HOUR) })
      .eq('id', event.id);
    for (const userId of [a.id, g.id, p.id]) {
      await expect(row(userId)).resolves.toMatchObject({
        deleted: true,
        id: null,
        deleted_at: null,
      });
      await expect(listed(userId)).resolves.toEqual([]);
    }
  });

  // The API's readable-member check reads findAccess, which asks deleted_event_readable (D-185).
  // The strict check reads the same row and refuses any deleted event.
  it('reads the window into findAccess for each role, an hour either side of day 14', async () => {
    const [a, g, p, r] = [
      await createNamedUser(),
      await createNamedUser(),
      await createNamedUser(),
      await createNamedUser(),
    ];
    const event = await createdEvent(a.id);
    await addMember(event.id, g.id, 'guest', 'active');
    await addMember(event.id, p.id, 'photographer', 'active');
    await addMember(event.id, r.id, 'guest', 'removed');
    const stranger = (await createNamedUser()).id;
    const readable = async (userId: string) => (await store.findAccess(event.id, userId))?.readable;

    for (const userId of [a.id, g.id, p.id, r.id, stranger]) {
      await expect(readable(userId)).resolves.toBe(true);
    }
    await expect(store.findAccess(event.id, g.id)).resolves.toEqual({
      deleted: false,
      albumOpen: false,
      readable: true,
      membership: { role: 'guest', status: 'active' },
    });

    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, -HOUR) })
      .eq('id', event.id);
    await expect(readable(a.id)).resolves.toBe(true);
    await expect(readable(g.id)).resolves.toBe(true);
    // The function sees the role alone; the check adds that the membership is active.
    await expect(readable(r.id)).resolves.toBe(true);
    await expect(store.findAccess(event.id, r.id)).resolves.toMatchObject({
      deleted: true,
      membership: { role: 'guest', status: 'removed' },
    });
    await expect(readable(p.id)).resolves.toBe(false);
    await expect(store.findAccess(event.id, stranger)).resolves.toEqual({
      deleted: true,
      albumOpen: false,
      readable: false,
      membership: null,
    });

    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, HOUR) })
      .eq('id', event.id);
    for (const userId of [a.id, g.id, p.id, r.id, stranger]) {
      await expect(readable(userId)).resolves.toBe(false);
    }
    await expect(store.findAccess(randomUUID(), a.id)).resolves.toBeNull();
  });

  // POST /events/{eventId}/delete and /archive, each one update filtered on deleted_at (D-185).
  it('deletes and archives with one filtered update each, answering the time already set on a repeat', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id);
    const column = async (name: 'deleted_at' | 'archived_at' | 'album_open') => {
      const row = await admin.from('event').select(name).eq('id', event.id).single();
      expect(row.error).toBeNull();
      return (row.data as Record<string, unknown>)[name];
    };
    await admin.from('event').update({ album_open: true }).eq('id', event.id);

    const archived = await store.markArchived(event.id);
    expect(archived?.changed).toBe(true);
    const archivedAt = archived?.at;
    expect(new Date(String(await column('archived_at'))).toISOString()).toBe(archivedAt);
    // Archive leaves the album as it is (D-122).
    await expect(column('album_open')).resolves.toBe(true);
    // A repeat answers the same time and says it wrote nothing, so it sends no second push.
    await expect(store.markArchived(event.id)).resolves.toEqual({
      at: archivedAt,
      changed: false,
    });

    // An archived event can be deleted, and the archive time stays.
    const deleted = await store.markDeleted(event.id);
    expect(deleted?.changed).toBe(true);
    const deletedAt = deleted?.at;
    expect(new Date(String(await column('deleted_at'))).toISOString()).toBe(deletedAt);
    await expect(store.markDeleted(event.id)).resolves.toEqual({
      at: deletedAt,
      changed: false,
    });
    expect(new Date(String(await column('archived_at'))).toISOString()).toBe(archivedAt);

    // A deleted event takes no archive, inside the window too.
    const second = await createdEvent(a.id);
    const secondDeleted = await store.markDeleted(second.id);
    expect(secondDeleted).not.toBeNull();
    await expect(store.markArchived(second.id)).resolves.toBeNull();
    const row = await admin.from('event').select('archived_at').eq('id', second.id).single();
    expect(row.data).toEqual({ archived_at: null });

    await expect(store.markDeleted(randomUUID())).resolves.toBeNull();
    await expect(store.markArchived(randomUUID())).resolves.toBeNull();
  });

  it('answers two deletes at once with one deleted_at', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id);
    const [first, second] = await Promise.all([
      store.markDeleted(event.id),
      store.markDeleted(event.id),
    ]);
    // One write set it; the other found it set. Only one of them sends the push.
    expect(first?.at).toBeDefined();
    expect(second?.at).toBe(first?.at);
    expect([first?.changed, second?.changed].sort()).toEqual([false, true]);
  });

  it('keeps a deleted event from a member who is not active, inside the window too', async () => {
    const [a, g] = [await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    await addMember(event.id, g.id, 'guest', 'pending');
    await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
    for (const status of ['pending', 'blocked', 'removed']) {
      await admin
        .from('membership')
        .update({ status })
        .eq('event_id', event.id)
        .eq('user_id', g.id);
      const result = await admin.rpc('get_my_event', { p_event_id: event.id, p_user_id: g.id });
      expect(result.error).toBeNull();
      expect(result.data).toEqual([
        expect.objectContaining({ deleted: true, status, id: null, deleted_at: null }),
      ]);
      await expect(store.listForMember(g.id)).resolves.toEqual([]);
    }
  });

  // get_my_event, read for GET /events/{eventId} (D-118).
  it('reads one event for an active member, and for nobody once soft-deleted', async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
      deleted: false,
      membership: { role: 'admin', status: 'active' },
      event,
      verification: { everySubEvent: true, subEventIds: [] },
      dnpActivatedAt: null,
    });
    await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
      deleted: false,
      membership: null,
      event: null,
      verification: null,
      dnpActivatedAt: null,
    });

    await addMember(event.id, b.id, 'photographer', 'pending');
    for (const status of ['pending', 'blocked', 'removed'] as const) {
      await admin
        .from('membership')
        .update({ status })
        .eq('event_id', event.id)
        .eq('user_id', b.id);
      await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
        deleted: false,
        membership: { role: 'photographer', status },
        event: null,
        verification: null,
        dnpActivatedAt: null,
      });
    }

    await admin
      .from('membership')
      .update({ status: 'active' })
      .eq('event_id', event.id)
      .eq('user_id', b.id);
    const forB = await store.findForCaller(event.id, b.id);
    expect(forB?.event).toEqual({ ...event, role: 'photographer' });
    // The same event, span included, that GET /events lists, plus the dot's two timestamps.
    await expect(store.listForMember(b.id)).resolves.toEqual([
      { ...forB!.event!, lastViewedAt: null, latestActivityAt: null },
    ]);

    const deletedAt = new Date().toISOString();
    await admin.from('event').update({ deleted_at: deletedAt }).eq('id', event.id);
    // Inside the 14-day window the Admin still reads the deleted event; a Photographer loses it
    // immediately, and from day 15 the Admin loses it too (D-185).
    await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
      deleted: true,
      membership: { role: 'admin', status: 'active' },
      event: { ...event, deletedAt },
      verification: { everySubEvent: true, subEventIds: [] },
      dnpActivatedAt: null,
    });
    await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
      deleted: true,
      membership: { role: 'photographer', status: 'active' },
      event: null,
      verification: null,
      dnpActivatedAt: null,
    });
    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, HOUR) })
      .eq('id', event.id);
    await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
      deleted: true,
      membership: { role: 'admin', status: 'active' },
      event: null,
      verification: null,
      dnpActivatedAt: null,
    });
  });

  it('finds nothing for an event id that does not exist', async () => {
    const a = await createNamedUser();
    await expect(store.findForCaller(randomUUID(), a.id)).resolves.toBeNull();
  });

  it("never hands the API a refused caller's view of the event's name or cover", async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    const coverKey = `events/${event.id}/cover_${randomUUID()}.jpg`;
    const coverPublicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
    await admin.from('event').update({ cover_key: coverKey }).eq('id', event.id);
    const hidden = {
      id: null,
      name: null,
      type: null,
      cover_key: null,
      starts_at: null,
      ends_at: null,
      archived_at: null,
      every_sub_event: null,
      verified_sub_event_ids: null,
      // Withheld with the rest, so a refused caller learns nothing about the album (D-161).
      album_open: null,
      dnp_activated_at: null,
      deleted_at: null,
    };
    const row = async (userId: string) => {
      const result = await admin.rpc('get_my_event', {
        p_event_id: event.id,
        p_user_id: userId,
      });
      expect(result.error).toBeNull();
      expect(result.data).toHaveLength(1);
      return (result.data as unknown[])[0];
    };

    await expect(row(b.id)).resolves.toEqual({
      deleted: false,
      role: null,
      status: null,
      ...hidden,
    });
    await addMember(event.id, b.id, 'guest', 'pending');
    await expect(row(b.id)).resolves.toEqual({
      deleted: false,
      role: 'guest',
      status: 'pending',
      ...hidden,
    });
    // Unprocessed cover stays withheld until cover_process sets cover_processed_at (D-213).
    await expect(row(a.id)).resolves.toMatchObject({
      name: 'RLS Test Wedding',
      cover_key: null,
      album_open: false,
    });
    await admin
      .from('event')
      .update({
        cover_public_key: coverPublicKey,
        cover_version: 1,
        cover_processed_at: new Date().toISOString(),
      })
      .eq('id', event.id);
    await expect(row(a.id)).resolves.toMatchObject({
      name: 'RLS Test Wedding',
      cover_key: coverPublicKey,
      album_open: false,
    });

    // The Admin keeps the event for 14 days after deletion (D-185), and from day 15 gets nothing.
    await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
    await expect(row(a.id)).resolves.toMatchObject({ deleted: true, cover_key: coverPublicKey });
    await expect(row(b.id)).resolves.toEqual({
      deleted: true,
      role: 'guest',
      status: 'pending',
      ...hidden,
    });
    await admin
      .from('event')
      .update({ deleted_at: daysAgo(14, HOUR) })
      .eq('id', event.id);
    await expect(row(a.id)).resolves.toEqual({
      deleted: true,
      role: 'admin',
      status: 'active',
      ...hidden,
    });
  });

  it('reads an archived event as usual, with the time it was archived', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id);
    const archivedAt = '2026-12-20T09:30:00.123Z';
    await admin.from('event').update({ archived_at: archivedAt }).eq('id', event.id);
    const found = await store.findForCaller(event.id, a.id);
    expect(found?.event).toEqual({ ...event, archivedAt });
  });

  it('lists an archived event with the time it was archived', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id);
    const archivedAt = '2026-12-20T09:30:00.123Z';
    await admin.from('event').update({ archived_at: archivedAt }).eq('id', event.id);
    await expect(store.listForMember(a.id)).resolves.toEqual([
      { ...event, archivedAt, lastViewedAt: null, latestActivityAt: null },
    ]);
  });

  it.each([
    ['no sub-events', { subEvents: [] }],
    [
      '16 sub-events',
      {
        venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
        subEvents: Array.from({ length: 16 }, (_, i) =>
          subEvent({
            name: `Sub-event ${i + 1}`,
            startsAt: iso(T0 + i * HOUR),
            endsAt: iso(T0 + i * HOUR + HOUR / 2),
            venueIndex: 0,
          }),
        ),
      },
    ],
    [
      'a span one millisecond over 336 hours',
      {
        venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
        subEvents: [
          subEvent({ name: 'First', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
          subEvent({
            name: 'Last',
            startsAt: iso(T0 + 2 * HOUR),
            endsAt: iso(T0 + MAX_EVENT_SPAN_MS + 1),
            venueIndex: 0,
          }),
        ],
      },
    ],
    ...[49, 2001, 200.5, null].map((radius): [string, Partial<CreateEventRequest>] => [
      `a sub-event radius of ${radius} m`,
      {
        venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
        subEvents: [
          {
            name: 'Nikkah',
            startsAt: iso(T0),
            endsAt: iso(T0 + HOUR),
            venueIndex: 0,
            // Cast: the contract refuses each of these before the API ever calls the function.
            verificationRadiusM: radius as unknown as number,
          },
        ],
      },
    ]),
    [
      'a first venue no sub-event uses',
      {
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
      },
    ],
    [
      'more venues than sub-events',
      {
        venues: [
          { name: 'Hall', lat: 31.5, lng: 74.3 },
          { name: 'Lawn', lat: 31.6, lng: 74.3 },
          { name: 'Home', lat: 31.7, lng: 74.3 },
        ],
        subEvents: [
          subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
          subEvent({
            name: 'Walima',
            startsAt: iso(T0 + 2 * HOUR),
            endsAt: iso(T0 + 3 * HOUR),
            venueIndex: 1,
          }),
        ],
      },
    ],
    [
      'an unknown approval mode',
      { approvalMode: 'invite_only' as CreateEventRequest['approvalMode'] },
    ],
    ['no approval mode', { approvalMode: null as unknown as CreateEventRequest['approvalMode'] }],
    [
      'an extra venue no sub-event uses',
      {
        subEvents: [
          subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
        ],
      },
    ],
    [
      'a venue index out of range',
      {
        subEvents: [
          subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 2 }),
        ],
      },
    ],
    [
      'a sub-event ending when it starts',
      {
        venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
        subEvents: [
          subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0), venueIndex: 0 }),
        ],
      },
    ],
    ['a name with spaces around it', { name: ' Padded ' }],
    ['an 81-character name', { name: 'a'.repeat(81) }],
    ['an unknown type', { type: 'party' as CreateEventRequest['type'] }],
  ])(
    'refuses %s in SQL too, and leaves no rows, if the contract check is ever skipped',
    async (_case, overrides) => {
      const a = await createNamedUser();
      const body = request(overrides);
      const result = await admin.rpc('create_event', createEventParams(a.id, body));
      expect(result.error).not.toBeNull();
      await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
      await expect(store.listForMember(a.id)).resolves.toEqual([]);
    },
  );

  it('keeps exactly one Admin per event, and keeps it active', async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    const second = await admin
      .from('membership')
      .insert({ event_id: event.id, user_id: b.id, role: 'admin', status: 'active' });
    expect(second.error?.code).toBe('23505');

    const demoted = await admin
      .from('membership')
      .update({ status: 'removed' })
      .eq('event_id', event.id)
      .eq('user_id', a.id);
    expect(demoted.error?.code).toBe('23514');

    const twice = await admin
      .from('membership')
      .insert({ event_id: event.id, user_id: a.id, role: 'guest', status: 'active' });
    expect(twice.error?.code).toBe('23505');
  });

  async function firstVenue(eventId: string): Promise<string> {
    const venue = await admin.from('venue').select('id').eq('event_id', eventId).limit(1).single();
    expect(venue.error).toBeNull();
    return (venue.data as { id: string }).id;
  }

  it("refuses a sub-event at another event's venue", async () => {
    const a = await createNamedUser();
    const [mine, theirs] = [await createdEvent(a.id), await createdEvent(a.id)];
    const result = await admin.from('sub_event').insert({
      event_id: mine.id,
      name: 'Borrowed hall',
      starts_at: iso(T0),
      ends_at: iso(T0 + HOUR),
      venue_id: await firstVenue(theirs.id),
    });
    expect(result.error?.code).toBe('23503');
  });

  it('gives a sub-event written with no radius 200 m, and refuses one outside 50 to 2000', async () => {
    const a = await createNamedUser();
    const event = await createdEvent(a.id);
    const venueId = await firstVenue(event.id);
    const row = {
      event_id: event.id,
      name: 'Added later',
      starts_at: iso(T0 + 60 * HOUR),
      ends_at: iso(T0 + 61 * HOUR),
      venue_id: venueId,
    };

    const plain = await admin
      .from('sub_event')
      .insert(row)
      .select('verification_radius_m')
      .single();
    expect(plain.error).toBeNull();
    expect(plain.data).toEqual({ verification_radius_m: VERIFICATION_RADIUS_DEFAULT_M });

    for (const radius of [49, 2001]) {
      const refused = await admin
        .from('sub_event')
        .insert({ ...row, verification_radius_m: radius });
      expect(refused.error?.code).toBe('23514');
    }
  });

  it("sets a cover only inside the event's own cover keys, and never on a deleted event", async () => {
    const a = await createNamedUser();
    const [event, other] = [await createdEvent(a.id), await createdEvent(a.id)];

    const key = `events/${event.id}/cover_${randomUUID()}.jpg`;
    const publicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
    await expect(store.setCover(event.id, key)).resolves.toEqual({
      outcome: 'updated',
      coverVersion: 1,
      coverProcessedAt: null,
    });
    // Unprocessed cover stays hidden from list_my_events until cover_process finishes (D-213).
    const [beforeBlur] = (await store.listForMember(a.id)).filter((e) => e.id === event.id);
    expect(beforeBlur?.coverKey).toBeNull();
    await admin
      .from('event')
      .update({
        cover_public_key: publicKey,
        cover_version: 1,
        cover_processed_at: new Date().toISOString(),
      })
      .eq('id', event.id);
    const [listed] = (await store.listForMember(a.id)).filter((e) => e.id === event.id);
    expect(listed?.coverKey).toBe(publicKey);

    const foreign = await admin
      .from('event')
      .update({ cover_key: `events/${other.id}/cover_${randomUUID()}.jpg` })
      .eq('id', event.id);
    expect(foreign.error?.code).toBe('23514');

    await expect(store.findAccess(event.id, a.id)).resolves.toEqual({
      deleted: false,
      albumOpen: false,
      readable: true,
      membership: { role: 'admin', status: 'active' },
    });
    await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
    await expect(
      store.setCover(event.id, `events/${event.id}/cover_${randomUUID()}.jpg`),
    ).resolves.toEqual({ outcome: 'not_found' });
    await expect(store.findAccess(event.id, a.id)).resolves.toEqual({
      deleted: true,
      albumOpen: false,
      readable: true,
      membership: { role: 'admin', status: 'active' },
    });
    await expect(store.findAccess(randomUUID(), a.id)).resolves.toBeNull();
  });

  it('shows the publishable key no rows and a signed-in member only their own event, and lets neither write or call a function', async () => {
    const [a, b] = [await createNamedUser(), await createNamedUser()];
    const event = await createdEvent(a.id);
    const invite = await admin
      .from('invite')
      .select('token, shortcode')
      .eq('event_id', event.id)
      .eq('role', 'guest')
      .single();
    expect(invite.error).toBeNull();
    const { token, shortcode } = invite.data as { token: string; shortcode: string };
    const clients = [
      anon,
      // The event's own Admin, who still reads nothing directly (root invariant 14).
      await signedInClient(a),
    ];

    for (const [index, client] of clients.entries()) {
      for (const table of ['event', 'venue', 'sub_event', 'membership', 'invite'] as const) {
        const read = await client.from(table).select('*');
        expect(read.error).toBeNull();
        // event's SELECT policy shows the signed-in Admin their own event's row, for Realtime
        // alone (D-161). The other four tables have no policy.
        if (table === 'event' && index === 1) {
          expect(
            z
              .array(z.object({ id: z.uuid() }))
              .parse(read.data)
              .map((r) => r.id),
          ).toEqual([event.id]);
        } else {
          expect(read.data).toEqual([]);
        }
      }

      await client.from('event').update({ name: 'Changed', album_open: true }).eq('id', event.id);
      await client.from('venue').update({ name: 'Changed' }).eq('event_id', event.id);
      await client.from('sub_event').update({ name: 'Changed' }).eq('event_id', event.id);
      await client.from('membership').update({ role: 'guest' }).eq('event_id', event.id);
      await client
        .from('invite')
        .update({ revoked_at: new Date().toISOString() })
        .eq('event_id', event.id);
      await client.from('invite').insert({
        event_id: event.id,
        role: 'photographer',
        token: randomBytes(32).toString('base64url'),
        shortcode: 'AB3K7X',
        revoked_at: new Date().toISOString(),
      });
      for (const table of ['invite', 'sub_event', 'venue', 'membership', 'event'] as const) {
        const column = table === 'event' ? 'id' : 'event_id';
        await client.from(table).delete().eq(column, event.id);
      }
      await client.from('membership').insert({
        event_id: event.id,
        user_id: a.id,
        role: 'photographer',
        status: 'active',
      });

      const body = request();
      const createCall = await client.rpc('create_event', createEventParams(a.id, body));
      expect(createCall.error).not.toBeNull();
      await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
      const listCall = await client.rpc('list_my_events', { p_user_id: a.id });
      expect(listCall.error).not.toBeNull();
      expect(listCall.data).toBeNull();
      const getCall = await client.rpc('get_my_event', {
        p_event_id: event.id,
        p_user_id: a.id,
      });
      expect(getCall.error).not.toBeNull();
      expect(getCall.data).toBeNull();
      const albumCall = await client.rpc('album_status', { p_event_id: event.id });
      expect(albumCall.error).not.toBeNull();
      expect(albumCall.data).toBeNull();
      const windowCall = await client.rpc('deleted_event_readable', {
        p_deleted_at: new Date().toISOString(),
        p_role: 'guest',
      });
      expect(windowCall.error).not.toBeNull();
      expect(windowCall.data).toBeNull();
      // join_event takes the user as a parameter, so a caller who could run it could put anyone
      // into any event, past the cap. resolve_invite would read anyone's membership.
      const joinCall = await client.rpc(
        'join_event',
        joinEventParams(b.id, { token }, MAX_ACTIVE_GUESTS),
      );
      expect(joinCall.error).not.toBeNull();
      const resolveCall = await client.rpc('resolve_invite', resolveInviteParams({ token }, a.id));
      expect(resolveCall.error).not.toBeNull();
      expect(resolveCall.data).toBeNull();
      const issueCall = await client.rpc('issue_invite', {
        p_event_id: event.id,
        p_role: 'guest',
      });
      expect(issueCall.error).not.toBeNull();
      const tokenCall = await client.rpc('new_invite_token');
      expect(tokenCall.error).not.toBeNull();
      const shortcodeCall = await client.rpc('new_invite_shortcode');
      expect(shortcodeCall.error).not.toBeNull();
    }

    await expect(store.listForMember(a.id)).resolves.toEqual([
      { ...event, lastViewedAt: null, latestActivityAt: null },
    ]);
    const counts = await Promise.all(
      (['venue', 'sub_event', 'membership'] as const).map((table) =>
        admin.from(table).select('id', { count: 'exact', head: true }).eq('event_id', event.id),
      ),
    );
    expect(counts.map((c) => c.count)).toEqual([2, 3, 1]);
    const live = await admin
      .from('invite')
      .select('role, token, shortcode')
      .eq('event_id', event.id)
      .is('revoked_at', null);
    expect(live.data).toHaveLength(2);
    expect(live.data).toContainEqual({ role: 'guest', token, shortcode });
    const all = await admin
      .from('invite')
      .select('id', { count: 'exact', head: true })
      .eq('event_id', event.id);
    expect(all.count).toBe(2);
    const names = await admin.from('venue').select('name').eq('event_id', event.id);
    expect((names.data ?? []).map((v: { name: string }) => v.name).sort()).toEqual([
      'Family Home',
      'Pearl Continental',
    ]);
    // About 60 calls in a row, each a round trip through the SSH tunnel, on a pool other tests
    // share. Alone it takes about 19 s; beside 15 others it passed 30 s in 3 of 6 runs.
  }, 60_000);

  describe('event_settings and update_event_settings', () => {
    const invites = createInviteStore(db);
    // A small cap, as the join_event tests pass, so the last place costs a few accounts.
    const CAP = 3;

    async function setEvent(eventId: string, fields: Record<string, unknown>) {
      const result = await admin.from('event').update(fields).eq('id', eventId);
      expect(result.error).toBeNull();
    }

    // A join request made at this time, so a test sets the order a switch admits in.
    async function addRequest(eventId: string, userId: string, role: string, requestedAt: string) {
      const result = await admin.from('membership').insert({
        event_id: eventId,
        user_id: userId,
        role,
        status: 'pending',
        requested_at: requestedAt,
      });
      expect(result.error).toBeNull();
    }

    // Each user's status in the event, in the order given, null for no row.
    async function statuses(eventId: string, users: { id: string }[]) {
      const result = await admin
        .from('membership')
        .select('user_id, status')
        .eq('event_id', eventId);
      expect(result.error).toBeNull();
      const rows = (result.data ?? []) as { user_id: string; status: string }[];
      return users.map((user) => rows.find((row) => row.user_id === user.id)?.status ?? null);
    }

    async function eventRow(eventId: string) {
      const result = await admin
        .from('event')
        .select('name, description, approval_mode')
        .eq('id', eventId)
        .single();
      expect(result.error).toBeNull();
      return result.data;
    }

    async function activeGuests(eventId: string) {
      const result = await admin
        .from('membership')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId)
        .eq('role', 'guest')
        .eq('status', 'active');
      expect(result.error).toBeNull();
      return result.count;
    }

    it('reads the form and the pending requests, and nothing for a deleted or unknown event', async () => {
      const [a, p1, p2, g, b] = [
        await createNamedUser(),
        await createNamedUser('Bilal Studio'),
        await createNamedUser('Ayesha Lens'),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(
        a.id,
        request({ approvalMode: 'manual', description: 'Mehndi at home' }),
      );
      await addRequest(event.id, p1.id, 'photographer', iso(T0 + HOUR));
      await addRequest(event.id, p2.id, 'photographer', iso(T0));
      await addRequest(event.id, g.id, 'guest', iso(T0));
      await addMember(event.id, b.id, 'photographer', 'blocked');

      const expected = {
        name: 'RLS Test Wedding',
        description: 'Mehndi at home',
        approvalMode: 'manual',
        coverKey: null,
        pendingCount: 3,
        pendingPhotographers: ['Ayesha Lens', 'Bilal Studio'],
      };
      await expect(store.settings(event.id)).resolves.toEqual(expected);
      await setEvent(event.id, { archived_at: new Date().toISOString() });
      await expect(store.settings(event.id)).resolves.toEqual(expected);
      await setEvent(event.id, { deleted_at: new Date().toISOString() });
      await expect(store.settings(event.id)).resolves.toBeNull();
      await expect(store.settings(randomUUID())).resolves.toBeNull();
    });

    it('admits every pending Photographer, then Guests oldest first up to the cap, on a switch to auto', async () => {
      const [a, g, x1, x2, x3, p1, p2, blocked, removed] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser('Late Photographer'),
        await createNamedUser('Early Photographer'),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(event.id, g.id, 'guest', 'active');
      await addRequest(event.id, x3.id, 'guest', iso(T0 + 3 * HOUR));
      await addRequest(event.id, x1.id, 'guest', iso(T0 + HOUR));
      await addRequest(event.id, x2.id, 'guest', iso(T0 + 2 * HOUR));
      // Later than every Guest, and still in: Photographers never count toward the cap.
      await addRequest(event.id, p1.id, 'photographer', iso(T0 + 4 * HOUR));
      await addRequest(event.id, p2.id, 'photographer', iso(T0));
      await addMember(event.id, blocked.id, 'guest', 'blocked');
      await addMember(event.id, removed.id, 'guest', 'removed');
      // x1 also waits on another of A's events, which this switch must not touch.
      const other = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(other.id, x1.id, 'guest', iso(T0));

      // A cap of 3 with one Guest active leaves two places, for x1 and x2.
      const admittedSwitch = await store.updateSettings(event.id, { approvalMode: 'auto' }, CAP);
      expect(admittedSwitch).toEqual({
        outcome: 'updated',
        admitted: 4,
        admittedUserIds: expect.arrayContaining([p1.id, p2.id, x1.id, x2.id]),
        settings: {
          name: 'RLS Test Wedding',
          description: null,
          approvalMode: 'auto',
          coverKey: null,
          pendingCount: 1,
          pendingPhotographers: [],
        },
      });
      if (admittedSwitch.outcome === 'updated') {
        expect(admittedSwitch.admittedUserIds.slice(0, 2).sort()).toEqual([p1.id, p2.id].sort());
        expect(admittedSwitch.admittedUserIds.slice(2).sort()).toEqual([x1.id, x2.id].sort());
      }
      await expect(
        statuses(event.id, [a, g, x1, x2, x3, p1, p2, blocked, removed]),
      ).resolves.toEqual([
        'active',
        'active',
        'active',
        'active',
        'pending',
        'active',
        'active',
        'blocked',
        'removed',
      ]);
      await expect(statuses(other.id, [x1])).resolves.toEqual(['pending']);
      await expect(eventRow(other.id)).resolves.toMatchObject({ approval_mode: 'manual' });

      // An event already past the cap admits no Guest, and still admits a Photographer.
      await setEvent(event.id, { approval_mode: 'manual' });
      await admin
        .from('membership')
        .update({ status: 'pending' })
        .eq('event_id', event.id)
        .eq('user_id', p1.id);
      await expect(
        store.updateSettings(event.id, { approvalMode: 'auto' }, 1),
      ).resolves.toMatchObject({ outcome: 'updated', admitted: 1 });
      await expect(statuses(event.id, [x3, p1])).resolves.toEqual(['pending', 'active']);
    });

    it('changes no membership on a switch to manual, on auto sent to an auto event, or on a name change', async () => {
      const [a, x, p] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser('Waiting Photographer'),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, x.id, 'guest', iso(T0));
      await addRequest(event.id, p.id, 'photographer', iso(T0));
      const unchanged = {
        pendingCount: 2,
        pendingPhotographers: ['Waiting Photographer'],
      };

      await expect(store.updateSettings(event.id, { name: 'Renamed' }, CAP)).resolves.toEqual({
        outcome: 'updated',
        admitted: 0,
        admittedUserIds: [],
        settings: expect.objectContaining({
          name: 'Renamed',
          approvalMode: 'manual',
          ...unchanged,
        }),
      });
      await expect(
        store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
      ).resolves.toMatchObject({ admitted: 0, settings: unchanged });

      // An auto event with requests still pending, as the cap leaves them: auto again admits
      // nobody, and manual changes nobody.
      await setEvent(event.id, { approval_mode: 'auto' });
      await expect(
        store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
      ).resolves.toMatchObject({ admitted: 0, settings: { approvalMode: 'auto', ...unchanged } });
      await expect(
        store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
      ).resolves.toMatchObject({
        admitted: 0,
        settings: { approvalMode: 'manual', ...unchanged },
      });
      await expect(statuses(event.id, [x, p])).resolves.toEqual(['pending', 'pending']);
    });

    it('writes the name and the description, clears an empty description, and edits an archived event', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id, request({ description: 'Old description' }));

      await expect(
        store.updateSettings(event.id, { name: 'New Name', description: 'New description' }, CAP),
      ).resolves.toMatchObject({
        settings: { name: 'New Name', description: 'New description', approvalMode: 'auto' },
      });
      await expect(store.updateSettings(event.id, { description: '' }, CAP)).resolves.toMatchObject(
        { settings: { name: 'New Name', description: null } },
      );
      await expect(eventRow(event.id)).resolves.toEqual({
        name: 'New Name',
        description: null,
        approval_mode: 'auto',
      });

      await setEvent(event.id, { archived_at: new Date().toISOString() });
      await expect(
        store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
      ).resolves.toMatchObject({ outcome: 'updated', settings: { approvalMode: 'manual' } });
    });

    it('answers not_found for a deleted or unknown event, and writes nothing', async () => {
      const [a, x] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, x.id, 'guest', iso(T0));
      await setEvent(event.id, { deleted_at: new Date().toISOString() });

      await expect(
        store.updateSettings(event.id, { name: 'Changed', approvalMode: 'auto' }, CAP),
      ).resolves.toEqual({ outcome: 'not_found' });
      await expect(eventRow(event.id)).resolves.toEqual({
        name: 'RLS Test Wedding',
        description: null,
        approval_mode: 'manual',
      });
      await expect(statuses(event.id, [x])).resolves.toEqual(['pending']);
      await expect(
        store.updateSettings(randomUUID(), { approvalMode: 'auto' }, CAP),
      ).resolves.toEqual({ outcome: 'not_found' });
    });

    it('refuses what the contract refuses, with nothing written', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const params = updateEventSettingsParams(event.id, { name: 'Valid' }, CAP);
      for (const refused of [
        { ...params, p_name: '   ' },
        { ...params, p_name: 'a'.repeat(81) },
        { ...params, p_description: ' padded ' },
        { ...params, p_description: 'a'.repeat(501) },
        { ...params, p_approval_mode: 'open' },
        { ...params, p_max_guests: -1 },
        { ...params, p_name: null },
      ]) {
        const call = await admin.rpc('update_event_settings', refused);
        expect(call.error).not.toBeNull();
      }
      await expect(eventRow(event.id)).resolves.toEqual({
        name: 'RLS Test Wedding',
        description: null,
        approval_mode: 'auto',
      });
    });

    it('lets two switches at once admit each request once, and never past the cap', async () => {
      const [a, g, x1, x2, x3] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(event.id, g.id, 'guest', 'active');
      await addRequest(event.id, x1.id, 'guest', iso(T0));
      await addRequest(event.id, x2.id, 'guest', iso(T0 + HOUR));
      await addRequest(event.id, x3.id, 'guest', iso(T0 + 2 * HOUR));

      const results = await Promise.all([
        store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
        store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
      ]);
      expect(results.map((r) => ('admitted' in r ? r.admitted : null)).sort()).toEqual([0, 2]);
      await expect(activeGuests(event.id)).resolves.toBe(CAP);
      await expect(statuses(event.id, [x1, x2, x3])).resolves.toEqual([
        'active',
        'active',
        'pending',
      ]);
    });

    it('lets a switch and a join for the last place leave the event at the cap', async () => {
      const [a, g, x, j] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addMember(event.id, g.id, 'guest', 'active');
      // An hour ago, so x asked before the join below, which stamps now(). T0 is in December,
      // and a join that took the lock first was then the older request and took x's place.
      await addRequest(event.id, x.id, 'guest', iso(Date.now() - HOUR));
      const invite = await admin
        .from('invite')
        .select('token')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .is('revoked_at', null)
        .single();
      expect(invite.error).toBeNull();
      const { token } = invite.data as { token: string };

      // A cap of 2 leaves one place. The switch first admits x and the join finds the event
      // full; the join first waits as a request, and the switch admits x, who asked earlier.
      const [switched, joined] = await Promise.all([
        store.updateSettings(event.id, { approvalMode: 'auto' }, 2),
        invites.join(j.id, { token }, 2),
      ]);
      expect(switched).toMatchObject({ outcome: 'updated', admitted: 1 });
      expect(['full', 'created']).toContain(joined.outcome);
      await expect(activeGuests(event.id)).resolves.toBe(2);
      await expect(statuses(event.id, [x])).resolves.toEqual(['active']);
    });

    it('lets neither the publishable key nor a signed-in Admin call either function', async () => {
      const [a, x] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      await addRequest(event.id, x.id, 'guest', iso(T0));
      const clients = [
        anon,
        // The event's own Admin, who still reads and writes nothing directly (root invariant 14).
        await signedInClient(a),
      ];

      for (const client of clients) {
        const read = await client.rpc('event_settings', { p_event_id: event.id });
        expect(read.error).not.toBeNull();
        expect(read.data).toBeNull();
        const write = await client.rpc(
          'update_event_settings',
          updateEventSettingsParams(
            event.id,
            { name: 'Changed', approvalMode: 'auto' },
            MAX_ACTIVE_GUESTS,
          ),
        );
        expect(write.error).not.toBeNull();
        expect(write.data).toBeNull();
      }

      await expect(eventRow(event.id)).resolves.toEqual({
        name: 'RLS Test Wedding',
        description: null,
        approval_mode: 'manual',
      });
      await expect(statuses(event.id, [x])).resolves.toEqual(['pending']);
    });
  });

  describe('S-31: the event policy, Realtime on event, the album state and consent', () => {
    const subEvents = createSubEventStore(db);
    const media = createMediaStore(db);
    const consent = createConsentStore(db);
    const findProfile = createFindProfile(db);
    const hash = () => randomBytes(32).toString('hex');

    async function firstSubEvent(eventId: string): Promise<string> {
      const found = ((await subEvents.schedule(eventId)) ?? [])[0];
      if (found === undefined) throw new Error('no sub-event found');
      return found.id;
    }

    // One media row by `uploader`, finished unless `uploaded` is false.
    async function seedMedia(
      eventId: string,
      subEventId: string,
      uploader: string,
      role: string,
      { uploaded = true, deleted = false } = {},
    ) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const result = await admin.from('media').insert({
        id,
        event_id: eventId,
        sub_event_id: subEventId,
        uploader_user_id: uploader,
        uploader_role_at_upload: role,
        captured_at: now,
        content_hash: hash(),
        size_bytes: uploaded ? 100 : null,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: uploaded ? now : null,
        processed_at: null,
        deleted_at: deleted ? now : null,
      });
      expect(result.error).toBeNull();
    }

    async function eventColumns(eventId: string) {
      const row = await admin.from('event').select('name, album_open').eq('id', eventId).single();
      expect(row.error).toBeNull();
      return row.data;
    }

    async function setEventColumns(eventId: string, fields: Record<string, unknown>) {
      const result = await admin.from('event').update(fields).eq('id', eventId);
      expect(result.error).toBeNull();
    }

    // The ids of the event rows this client can read.
    async function visibleEvents(client: SqlClient) {
      const read = await client.from('event').select('id');
      expect(read.error).toBeNull();
      return z
        .array(z.object({ id: z.uuid() }))
        .parse(read.data)
        .map((row) => row.id);
    }

    // A Realtime subscription to UPDATEs on one event's row, or on its photos, as `user`, signed in
    // on the client that subscribes, as the app opens one per open event. Every row it hears is kept in
    // `received`.
    const listen = async (
      user: { email: string; password: string },
      eventId: string,
      table: 'event' | 'media' = 'event',
    ) => {
      const client = createServerClient(project.url, project.publishableKey);
      const session = await client.auth.signInWithPassword({
        email: user.email,
        password: user.password,
      });
      expect(session.error).toBeNull();
      await client.realtime.setAuth(session.data.session?.access_token ?? null);
      const received: Record<string, unknown>[] = [];
      const signals: Record<string, unknown>[] = [];
      const channel = client
        // The app's topic, which the database's broadcasts name.
        .channel(`media:event:${eventId}`)
        .on('broadcast', { event: 'photo_unpublished' }, ({ payload }) => {
          signals.push(payload as Record<string, unknown>);
        })
        .on(
          'postgres_changes',
          {
            event: 'UPDATE',
            schema: 'public',
            table,
            filter: table === 'event' ? `id=eq.${eventId}` : `event_id=eq.${eventId}`,
          },
          (payload) => {
            received.push(payload.new);
          },
        );
      await new Promise<void>((resolve, reject) => {
        channel.subscribe((status, error) => {
          if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) resolve();
          if (
            status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR ||
            status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT
          ) {
            reject(error ?? new Error(`Realtime subscription ${status}`));
          }
        });
      });
      return {
        received,
        signals,
        async close() {
          await client.removeAllChannels();
          await client.realtime.disconnect();
        },
      };
    };

    async function waitFor(condition: () => boolean, ms: number) {
      const until = Date.now() + ms;
      while (!condition() && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }

    it('shows an event row to its active members only, deleted or not, and lets no client write it', async () => {
      const [a, g, p, pen, blk, rem, out, b] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
        createNamedUser('Pending'),
        createNamedUser('Blocked'),
        createNamedUser('Removed'),
        createNamedUser('Outsider'),
        createNamedUser('Other Admin'),
      ]);
      const event = await createdEvent(a.id);
      // g and p are active here too, so each reads exactly the events they belong to.
      const other = await createdEvent(b.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, pen.id, 'guest', 'pending');
      await addMember(event.id, blk.id, 'guest', 'blocked');
      await addMember(event.id, rem.id, 'photographer', 'removed');
      await addMember(other.id, rem.id, 'guest', 'active');

      const ca = await signedInClient(a);
      const cg = await signedInClient(g);
      const cp = await signedInClient(p);
      const cpen = await signedInClient(pen);
      const cblk = await signedInClient(blk);
      const crem = await signedInClient(rem);
      const cout = await signedInClient(out);
      for (const client of [ca, cg, cp]) {
        await expect(visibleEvents(client)).resolves.toEqual([event.id]);
      }
      for (const client of [cpen, cblk, cout]) {
        await expect(visibleEvents(client)).resolves.toEqual([]);
      }
      // Removed here and active in another event: that event's row and not this one.
      await expect(visibleEvents(crem)).resolves.toEqual([other.id]);
      await expect(visibleEvents(anon)).resolves.toEqual([]);

      // The policy grants reads only. Not even the Admin writes the row; the album write goes
      // through the API (root invariant 14).
      for (const client of [ca, cg]) {
        await client.from('event').update({ album_open: true, name: 'Changed' }).eq('id', event.id);
        await client.from('event').delete().eq('id', event.id);
        const insert = await client.from('event').insert({ name: 'Mine', type: 'wedding' });
        expect(insert.error).not.toBeNull();
      }
      await expect(eventColumns(event.id)).resolves.toEqual({
        name: 'RLS Test Wedding',
        album_open: false,
      });

      // A soft-deleted event still reaches its active members, so an open phone hears of the
      // deletion and refetches into the 14-day deleted state for Guests/Admin, or 404 from day 15
      // (D-161, D-185).
      const deletedAt = new Date().toISOString();
      await setEventColumns(event.id, { deleted_at: deletedAt });
      await expect(visibleEvents(cg)).resolves.toEqual([event.id]);
      await expect(visibleEvents(cout)).resolves.toEqual([]);
      await expect(store.findForCaller(event.id, g.id)).resolves.toMatchObject({
        deleted: true,
        event: expect.objectContaining({ id: event.id, deletedAt }),
      });
      await setEventColumns(event.id, { deleted_at: daysAgo(14, HOUR) });
      await expect(visibleEvents(cg)).resolves.toEqual([event.id]);
      await expect(store.findForCaller(event.id, g.id)).resolves.toMatchObject({
        deleted: true,
        event: null,
      });
    });

    itNeedsRealtime(
      'delivers an album change to an active member through Realtime, and nothing to an outsider or a removed member',
      async () => {
        const [a, g, rem, out] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Removed'),
          createNamedUser('Outsider'),
        ]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, rem.id, 'guest', 'removed');

        const listeners = await Promise.all([g, rem, out].map((user) => listen(user, event.id)));
        const [member, removed, outsider] = listeners as [
          (typeof listeners)[number],
          (typeof listeners)[number],
          (typeof listeners)[number],
        ];
        try {
          // A change made just after the subscription answers can still be missed while Realtime
          // registers it, so the album is toggled until the member hears one, five times at most.
          let open = false;
          for (let attempt = 0; attempt < 5 && member.received.length === 0; attempt += 1) {
            open = !open;
            await expect(store.setAlbum(event.id, open)).resolves.toEqual({
              albumOpen: open,
              changed: true,
            });
            await waitFor(() => member.received.length > 0, 4_000);
          }
          expect(member.received[0]).toMatchObject({ id: event.id });
          expect(typeof member.received[0]?.album_open).toBe('boolean');
          // Time for a delivery to the other two, if the policy let one through, to arrive.
          await new Promise((resolve) => setTimeout(resolve, 4_000));
          expect(removed.received).toEqual([]);
          expect(outsider.received).toEqual([]);
        } finally {
          await Promise.all(listeners.map((listener) => listener.close()));
        }
      },
      90_000,
    );

    // A failed `reprocess` or `blur_region` clears `processed_at`. The `media` policy hides the row
    // from then on, so Realtime drops that change and a trigger broadcasts instead (D-213).
    itNeedsRealtime(
      'tells a Guest with the album open that a photo was unpublished',
      async () => {
        const [a, g] = await Promise.all([createNamedUser('Admin'), createNamedUser('Guest')]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const subEvents = await admin.from('sub_event').select('id').eq('event_id', event.id);
        expect(subEvents.error).toBeNull();
        const [subEvent] = z.array(z.object({ id: z.uuid() })).parse(subEvents.data);
        const id = randomUUID();
        const now = new Date().toISOString();
        const seeded = await admin.from('media').insert({
          id,
          event_id: event.id,
          sub_event_id: subEvent?.id,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: 'd'.repeat(64),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          public_key: `${id}/upload.jpg`,
          public_thumb_key: `${id}/public_thumb_v1_a1b2c3d4e5f6.webp`,
          variant_version: 1,
          uploaded_at: now,
          processed_at: now,
          deleted_at: null,
        });
        expect(seeded.error).toBeNull();
        const setProcessed = async (value: string | null) => {
          const { error } = await admin.from('media').update({ processed_at: value }).eq('id', id);
          expect(error).toBeNull();
        };

        const guest = await listen(g, event.id, 'media');
        try {
          // The guest has to hear a change to a published photo first, or silence proves nothing.
          for (let attempt = 0; attempt < 5 && guest.received.length === 0; attempt += 1) {
            await setProcessed(new Date().toISOString());
            await waitFor(() => guest.received.length > 0, 4_000);
          }
          expect(guest.received.length).toBeGreaterThan(0);

          await setProcessed(null);
          await waitFor(() => guest.signals.length > 0, 10_000);
          expect(guest.signals).toHaveLength(1);
          // The channel is public, so the message names no photo: only the id Realtime gives it.
          expect(Object.keys(guest.signals[0] ?? {})).toEqual(['id']);
          expect(guest.signals[0]?.id).not.toBe(id);
        } finally {
          await guest.close();
        }
      },
      90_000,
    );

    it('counts finished uploads and names each active Photographer with none, through album_status', async () => {
      const [a, g, b, p1, p2, p3, p4, pending, removed] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Other Admin'),
        createNamedUser('Zara Lens'),
        createNamedUser('bilal studio'),
        createNamedUser('Asad Photos'),
        createNamedUser('Kamran Clicks'),
        createNamedUser('Pending Photographer'),
        createNamedUser('Removed Photographer'),
      ]);
      const event = await createdEvent(a.id);
      const subEventId = await firstSubEvent(event.id);
      await addMember(event.id, g.id, 'guest', 'active');
      for (const p of [p1, p2, p3, p4]) {
        await addMember(event.id, p.id, 'photographer', 'active');
      }
      await addMember(event.id, pending.id, 'photographer', 'pending');
      await addMember(event.id, removed.id, 'photographer', 'removed');

      // Finished: the Admin's, the Guest's and p1's. The rest do not count: an unfinished row, a
      // soft-deleted one, and p2's finished upload to another event.
      await seedMedia(event.id, subEventId, a.id, 'admin');
      await seedMedia(event.id, subEventId, g.id, 'guest');
      await seedMedia(event.id, subEventId, p1.id, 'photographer');
      await seedMedia(event.id, subEventId, g.id, 'guest', { uploaded: false });
      await seedMedia(event.id, subEventId, g.id, 'guest', { deleted: true });
      await seedMedia(event.id, subEventId, p3.id, 'photographer', { uploaded: false });
      await seedMedia(event.id, subEventId, p4.id, 'photographer', { deleted: true });
      const other = await createdEvent(b.id);
      await addMember(other.id, p2.id, 'photographer', 'active');
      await seedMedia(other.id, await firstSubEvent(other.id), p2.id, 'photographer');

      // Sorted by name, ignoring case. The pending and removed Photographers are not active.
      const expected = {
        albumOpen: false,
        uploadCount: 3,
        photographersWithoutUploads: ['Asad Photos', 'bilal studio', 'Kamran Clicks'],
      };
      await expect(store.albumStatus(event.id)).resolves.toEqual(expected);
      await expect(getAlbumStatus(store, a.id, event.id)).resolves.toEqual(expected);
      await expect(getAlbumStatus(store, g.id, event.id)).rejects.toMatchObject({
        code: 'wrong_role',
      });
      await expect(getAlbumStatus(store, b.id, event.id)).rejects.toMatchObject({
        code: 'not_member',
      });

      await setEventColumns(event.id, { archived_at: new Date().toISOString() });
      await expect(store.albumStatus(event.id)).resolves.toEqual(expected);
      await setEventColumns(event.id, { deleted_at: new Date().toISOString() });
      await expect(store.albumStatus(event.id)).resolves.toBeNull();
      await expect(store.albumStatus(randomUUID())).resolves.toBeNull();
    });

    it('opens and closes the album with one write that every read then carries, and refuses a deleted event', async () => {
      const [a, g, p, pending] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
        createNamedUser('Pending'),
      ]);
      const body = request();
      const event = await createdEvent(a.id, body);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'pending');
      await addMember(event.id, pending.id, 'guest', 'pending');

      // A Guest is refused before the write.
      await expect(
        setAlbumOpen(store, silentNotifier, g.id, event.id, { open: true }),
      ).rejects.toMatchObject({
        code: 'wrong_role',
      });
      await expect(
        setAlbumOpen(store, silentNotifier, pending.id, event.id, { open: true }),
      ).rejects.toMatchObject({ code: 'not_member' });
      await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: false });

      await expect(
        setAlbumOpen(store, silentNotifier, a.id, event.id, { open: true }),
      ).resolves.toEqual({
        albumOpen: true,
      });
      await expect(store.findAccess(event.id, g.id)).resolves.toMatchObject({ albumOpen: true });
      expect((await store.findForCaller(event.id, g.id))?.event?.albumOpen).toBe(true);
      expect((await store.listForMember(g.id)).map((e) => e.albumOpen)).toEqual([true]);
      // get_my_event withholds it, with the event's other columns, from a caller not active.
      expect((await store.findForCaller(event.id, pending.id))?.event).toBeNull();
      // A repeated create answers the state at the repeat.
      await expect(store.create(a.id, body)).resolves.toEqual({
        outcome: 'repeated',
        event: { ...event, albumOpen: true },
      });

      // A repeat sets the same state again and reports no change, so it pushes nothing, and the
      // last of two writes stays (D-142, D-185).
      await expect(store.setAlbum(event.id, true)).resolves.toEqual({
        albumOpen: true,
        changed: false,
      });
      await expect(store.setAlbum(event.id, false)).resolves.toEqual({
        albumOpen: false,
        changed: true,
      });
      await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: false });

      // An archived event takes it. A deleted one is refused and keeps its state.
      await setEventColumns(event.id, { archived_at: new Date().toISOString() });
      await expect(store.setAlbum(event.id, true)).resolves.toEqual({
        albumOpen: true,
        changed: true,
      });
      await setEventColumns(event.id, { deleted_at: new Date().toISOString() });
      await expect(store.setAlbum(event.id, false)).resolves.toBeNull();
      await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: true });
      await expect(store.setAlbum(randomUUID(), true)).resolves.toBeNull();
    });

    it('refuses every role at pre-flight while the album is closed, a resume included', async () => {
      const [a, g, p] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
      ]);
      const event = await createdEvent(a.id);
      const subEventId = await firstSubEvent(event.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      const deps = {
        events: store,
        media,
        logger: silent,
        presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
        claimUpload: () => Promise.resolve(null),
        deleteObject: () => Promise.resolve(),
      };
      const count = async () => {
        const result = await admin
          .from('media')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', event.id);
        expect(result.error).toBeNull();
        return result.count;
      };

      for (const user of [a, g, p]) {
        await expect(
          preflightUpload(deps, user.id, event.id, { contentHash: hash(), subEventId }),
        ).rejects.toMatchObject({ code: 'album_closed', status: 409 });
      }
      await expect(count()).resolves.toBe(0);

      // The Photographer starts a row while the album is open, and the album closes before the
      // files reach R2. The retry is refused, and the unfinished row waits for the album.
      await store.setAlbum(event.id, true);
      const contentHash = hash();
      const first = await preflightUpload(deps, p.id, event.id, { contentHash, subEventId });
      expect(first.created).toBe(true);
      await store.setAlbum(event.id, false);
      await expect(
        preflightUpload(deps, p.id, event.id, { contentHash, subEventId }),
      ).rejects.toMatchObject({ code: 'album_closed', status: 409 });
      await store.setAlbum(event.id, true);
      await expect(
        preflightUpload(deps, p.id, event.id, { contentHash, subEventId }),
      ).resolves.toMatchObject({ created: false, upload: { mediaId: first.upload.mediaId } });
      await expect(count()).resolves.toBe(1);
    });

    it('records consent once per version for the caller only, and shows clients none of it', async () => {
      const [a, b] = await Promise.all([createNamedUser('Ayesha'), createNamedUser('Bilal')]);
      const presignGet = () => Promise.resolve('https://unused.invalid/signed');

      await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);
      await expect(
        acceptConsent(consent, a.id, { policyVersion: PRIVACY_POLICY_VERSION }),
      ).resolves.toEqual({ created: true, response: { policyVersion: PRIVACY_POLICY_VERSION } });
      const firstRow = await admin.from('consent').select('*').eq('user_id', a.id);
      expect(firstRow.error).toBeNull();
      expect(firstRow.data).toEqual([
        {
          user_id: a.id,
          policy_version: PRIVACY_POLICY_VERSION,
          accepted_at: expect.any(String),
        },
      ]);
      // A repeat keeps the one row and its first time.
      await expect(consent.accept(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe('repeated');
      const again = await admin.from('consent').select('*').eq('user_id', a.id);
      expect(again.data).toEqual(firstRow.data);

      await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe(true);
      await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION + 1)).resolves.toBe(false);
      // A's row never clears B's.
      await expect(consent.accepted(b.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);
      await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
        consentRequired: false,
      });
      await expect(getOwnProfile(findProfile, consent, presignGet, b.id)).resolves.toMatchObject({
        consentRequired: true,
      });

      // RLS is on with no policy: a client reads nothing and writes nothing, A included.
      for (const client of [anon, await signedInClient(a), await signedInClient(b)]) {
        const read = await client.from('consent').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        const insert = await client
          .from('consent')
          .insert({ user_id: b.id, policy_version: PRIVACY_POLICY_VERSION });
        expect(insert.error).not.toBeNull();
        await client.from('consent').delete().eq('user_id', a.id);
        await client.from('consent').update({ policy_version: 7 }).eq('user_id', a.id);
      }
      await expect(admin.from('consent').select('*').eq('user_id', a.id)).resolves.toMatchObject({
        data: firstRow.data,
      });
      await expect(consent.accepted(b.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);

      const zero = await admin.from('consent').insert({ user_id: b.id, policy_version: 0 });
      expect(zero.error?.code).toBe('23514');

      // An account deleted since its token was issued: its rows go with it, and a late accept
      // answers no_account, which the endpoint turns into 401.
      const deleted = await admin.auth.admin.deleteUser(a.id);
      expect(deleted.error).toBeNull();
      const gone = await admin.from('consent').select('user_id').eq('user_id', a.id);
      expect(gone.data).toEqual([]);
      await expect(consent.accept(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe('no_account');
    });

    it("moves a push token to the caller, deletes only the caller's own, and shows clients none of it", async () => {
      const [a, b] = await Promise.all([createNamedUser('Ayesha'), createNamedUser('Bilal')]);
      const tokens = createPushTokenStore(db);
      const phone = `ExponentPushToken[${randomUUID()}]`;
      const rowOf = async () =>
        (await admin.from('push_token').select('user_id').eq('expo_push_token', phone)).data;

      await expect(registerPushToken(tokens, a.id, { token: phone })).resolves.toEqual({
        updatedAt: expect.any(String),
      });
      await expect(rowOf()).resolves.toEqual([{ user_id: a.id }]);
      // B signs in on the same phone: the row moves to B, and the answer names nobody.
      await expect(registerPushToken(tokens, b.id, { token: phone })).resolves.toEqual({
        updatedAt: expect.any(String),
      });
      await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);
      // A's late sign-out deletes nothing of B's.
      await expect(deletePushToken(tokens, a.id, { token: phone })).resolves.toEqual({
        deleted: false,
      });
      await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);

      // RLS is on with no policy: a client reads nothing and writes nothing, the holder included.
      for (const client of [anon, await signedInClient(a), await signedInClient(b)]) {
        const read = await client.from('push_token').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        const insert = await client
          .from('push_token')
          .insert({ expo_push_token: `ExpoPushToken[${randomUUID()}]`, user_id: a.id });
        expect(insert.error).not.toBeNull();
        await client.from('push_token').update({ user_id: a.id }).eq('expo_push_token', phone);
        await client.from('push_token').delete().eq('expo_push_token', phone);
      }
      await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);

      // The table refuses what ExpoPushToken refuses.
      const bad = await admin
        .from('push_token')
        .insert({ expo_push_token: 'fcm:1', user_id: a.id });
      expect(bad.error?.code).toBe('23514');

      await expect(deletePushToken(tokens, b.id, { token: phone })).resolves.toEqual({
        deleted: true,
      });
      await expect(rowOf()).resolves.toEqual([]);
      // An account deleted since its token was issued cannot register, and its tokens go with it.
      await registerPushToken(tokens, a.id, { token: phone });
      expect((await admin.auth.admin.deleteUser(a.id)).error).toBeNull();
      await expect(rowOf()).resolves.toEqual([]);
      await expect(registerPushToken(tokens, a.id, { token: phone })).rejects.toMatchObject({
        code: 'no_session',
      });
    });

    it('sends no event push to a phone whose owner was removed or blocked, or is still pending', async () => {
      const [a, g, blk, rem, pen] = await Promise.all([
        createNamedUser('Push Admin'),
        createNamedUser('Push Guest'),
        createNamedUser('Push Blocked'),
        createNamedUser('Push Removed'),
        createNamedUser('Push Pending'),
      ]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, blk.id, 'guest', 'blocked');
      await addMember(event.id, rem.id, 'guest', 'removed');
      await addMember(event.id, pen.id, 'guest', 'pending');
      const tokens = createPushTokenStore(db);
      for (const user of [a, g, blk, rem, pen]) {
        await registerPushToken(tokens, user.id, { token: `ExponentPushToken[${randomUUID()}]` });
      }
      const push = createPushStore(db);
      // Every one of them has a phone the API could reach.
      await expect(push.recipients([a, g, blk, rem, pen].map((u) => u.id))).resolves.toHaveLength(
        5,
      );
      const members = await push.activeMembers(event.id);
      expect(members.map((r) => r.userId).sort()).toEqual([a.id, g.id].sort());
    });

    it('computes dot timestamps per role, advances last_viewed_at forward only, and serves push lookups (D-186)', async () => {
      const [a, g, p, pen, blk, rem, out] = await Promise.all([
        createNamedUser('Dot Admin'),
        createNamedUser('Dot Guest'),
        createNamedUser('Dot Photographer'),
        createNamedUser('Dot Pending'),
        createNamedUser('Dot Blocked'),
        createNamedUser('Dot Removed'),
        createNamedUser('Dot Outsider'),
      ]);
      const event = await createdEvent(
        a.id,
        request({ name: 'Dot Wedding', approvalMode: 'manual' }),
      );
      const other = await createdEvent(out.id, request({ name: 'Other Wedding' }));
      await Promise.all([
        addMember(event.id, g.id, 'guest', 'active'),
        addMember(event.id, p.id, 'photographer', 'active'),
        addMember(event.id, blk.id, 'guest', 'blocked'),
        addMember(event.id, rem.id, 'guest', 'removed'),
      ]);
      const subId = await firstSubEvent(event.id);
      const pushStore = createPushStore(db);
      const tokens = createPushTokenStore(db);

      const tPhotoPhotographer = '2026-12-10T11:00:00.000Z';
      const tPhotoGuest = '2026-12-10T12:00:00.000Z';
      const tDeletedPhoto = '2026-12-10T14:00:00.000Z';
      const insertMedia = async (
        uploaderId: string,
        role: 'guest' | 'photographer',
        processedAt: string | null,
        deletedAt: string | null = null,
      ) => {
        const id = randomUUID();
        const res = await admin.from('media').insert({
          id,
          event_id: event.id,
          sub_event_id: subId,
          uploader_user_id: uploaderId,
          uploader_role_at_upload: role,
          captured_at: tPhotoPhotographer,
          content_hash: hash(),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          public_key: processedAt ? `${id}/upload.jpg` : null,
          public_thumb_key: processedAt ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
          variant_version: processedAt ? 1 : 0,
          uploaded_at: tPhotoPhotographer,
          processed_at: processedAt,
          deleted_at: deletedAt,
        });
        expect(res.error).toBeNull();
      };
      await Promise.all([
        insertMedia(p.id, 'photographer', tPhotoPhotographer),
        insertMedia(g.id, 'guest', tPhotoGuest),
        // Unprocessed and soft-deleted photos never light the dot.
        insertMedia(g.id, 'guest', null),
        insertMedia(p.id, 'photographer', tDeletedPhoto, tDeletedPhoto),
      ]);

      const pendingAt = '2026-12-10T13:00:00.000Z';
      expect(
        (
          await admin.from('membership').insert({
            event_id: event.id,
            user_id: pen.id,
            role: 'guest',
            status: 'pending',
            requested_at: pendingAt,
          })
        ).error,
      ).toBeNull();

      const dotFor = async (userId: string) =>
        (await store.listForMember(userId)).find((e) => e.id === event.id);

      // Photographer sees only own published photo; Guest sees newest published photo; Admin sees
      // the later pending request.
      await expect(dotFor(p.id)).resolves.toMatchObject({
        lastViewedAt: null,
        latestActivityAt: tPhotoPhotographer,
      });
      await expect(dotFor(g.id)).resolves.toMatchObject({
        lastViewedAt: null,
        latestActivityAt: tPhotoGuest,
      });
      await expect(dotFor(a.id)).resolves.toMatchObject({
        lastViewedAt: null,
        latestActivityAt: pendingAt,
      });

      // markEventViewed updates Admin and Guest without changing access_version, never moves back,
      // and refuses non-active callers and other events.
      const adminViewed = await markEventViewed(store, a.id, event.id);
      expect(adminViewed.lastViewedAt).toMatch(/Z$/);
      const adminRow = await admin
        .from('membership')
        .select('access_version, last_viewed_at')
        .eq('event_id', event.id)
        .eq('user_id', a.id)
        .single();
      expect(adminRow.data).toMatchObject({ access_version: 1 });
      await expect(dotFor(a.id)).resolves.toMatchObject({
        lastViewedAt: adminViewed.lastViewedAt,
      });

      const futureVisit = new Date(Date.now() + HOUR).toISOString();
      await admin
        .from('membership')
        .update({ last_viewed_at: futureVisit })
        .eq('event_id', event.id)
        .eq('user_id', g.id);
      await expect(markEventViewed(store, g.id, event.id)).resolves.toEqual({
        lastViewedAt: futureVisit,
      });

      // Clients cannot write membership.last_viewed_at directly.
      for (const client of [anon, await signedInClient(p), await signedInClient(a)]) {
        await client
          .from('membership')
          .update({ last_viewed_at: futureVisit })
          .eq('event_id', event.id)
          .eq('user_id', p.id);
      }
      await expect(dotFor(p.id)).resolves.toMatchObject({ lastViewedAt: null });

      for (const refusedId of [pen.id, blk.id, rem.id, out.id]) {
        await expect(markEventViewed(store, refusedId, event.id)).rejects.toMatchObject({
          code: 'not_member',
        });
      }
      await expect(markEventViewed(store, a.id, other.id)).rejects.toMatchObject({
        code: 'not_member',
      });

      // PushStore queries read tokens, toggles, event, full_name and invite event_id accurately.
      const adminToken = `ExponentPushToken[${randomUUID()}]`;
      const guestToken = `ExpoPushToken[${randomUUID()}]`;
      const photographerToken = `ExpoPushToken[${randomUUID()}]`;
      await registerPushToken(tokens, a.id, { token: adminToken });
      await registerPushToken(tokens, g.id, { token: guestToken });
      await registerPushToken(tokens, p.id, { token: photographerToken });
      await admin.from('profile').update({ notify_album: false }).eq('user_id', g.id);

      const liveInvite = await admin
        .from('invite')
        .select('token, shortcode')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .is('revoked_at', null)
        .single();
      const inv = liveInvite.data as { token: string; shortcode: string };
      await expect(pushStore.eventForInvite({ token: inv.token })).resolves.toBe(event.id);
      await expect(pushStore.eventForInvite({ code: inv.shortcode })).resolves.toBe(event.id);
      await expect(pushStore.fullName(pen.id)).resolves.toBe('Dot Pending');
      await expect(pushStore.event(event.id)).resolves.toEqual({
        name: 'Dot Wedding',
        deleted: false,
      });
      await expect(pushStore.admins(event.id)).resolves.toEqual([
        { userId: a.id, token: adminToken, notifyApproval: true, notifyAlbum: true },
      ]);
      await expect(pushStore.recipients([g.id, pen.id])).resolves.toEqual([
        { userId: g.id, token: guestToken, notifyApproval: true, notifyAlbum: false },
      ]);
      const activeUserIds = (await pushStore.activeMembers(event.id)).map((r) => r.userId).sort();
      expect(activeUserIds).toEqual([a.id, g.id, p.id].sort());
      // The delete push's recipients: no Photographer (D-185).
      const withoutPhotographers = await pushStore.activeMembers(event.id, {
        photographers: false,
      });
      expect(withoutPhotographers.map((r) => r.userId).sort()).toEqual([a.id, g.id].sort());
      await pushStore.deleteTokens([adminToken, guestToken, photographerToken]);
      await expect(pushStore.recipients([a.id, g.id, p.id])).resolves.toEqual([]);
    });
  });
}
