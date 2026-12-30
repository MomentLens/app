// RLS and SQL tests for media uploads, album queries, Realtime SELECT policy, flags, and deletes.
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';
import type postgres from 'postgres';
import { z } from 'zod';

import type { Sql } from '../../../src/db/sql';
import { uploadKeys } from '../../../src/lib/keys';
import { createAlbumStore, listAlbum } from '../../../src/services/album';
import {
  createMediaStore,
  MAX_EVENT_MEDIA,
  preflightUpload,
  startUploadParams,
  UPLOAD_LIMITS,
} from '../../../src/services/media';
import type { NewUpload, StartResult } from '../../../src/services/media';
import { createPhotoFlagStore } from '../../../src/services/photo-flags';
import { createSubEventStore } from '../../../src/services/sub-events';
import { createVenueQrStore } from '../../../src/services/venue-qrs';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

export function registerMediaRlsTests(ctx: RlsEventHarness): void {
  const {
    silent,
    db,
    owner,
    admin,
    anon,
    createNamedUser,
    signedInClient,
    store,
    HOUR,
    daysAgo,
    T0,
    iso,
    createdEvent,
    addMember,
  } = ctx;

  describe('media, start_upload and complete_upload', () => {
    const media = createMediaStore(db);
    const subEvents = createSubEventStore(db);

    // A SHA-256 as the phone sends it: 64 lowercase hex characters.
    const hash = () => (randomUUID() + randomUUID()).replaceAll('-', '');

    // An event made by `adminId`, with its three sub-event ids by name. Its album is open, so
    // pre-flight reaches the checks after the album's (D-161).
    async function eventWithSchedule(adminId: string) {
      const event = await createdEvent(adminId);
      await expect(store.setAlbum(event.id, true)).resolves.toEqual({
        albumOpen: true,
        changed: true,
      });
      const schedule = (await subEvents.schedule(event.id)) ?? [];
      const id = (name: string) => {
        const found = schedule.find((s) => s.name === name);
        if (found === undefined) throw new Error(`no sub-event named ${name}`);
        return found.id;
      };
      return { event, mehndi: id('Mehndi'), baraat: id('Baraat'), walima: id('Walima') };
    }

    // A pre-flight's offer to start_upload, with a fresh id and the keys built from it, as the
    // service makes one.
    function newUpload(
      eventId: string,
      subEventId: string,
      userId: string,
      fields: Partial<NewUpload> = {},
    ): NewUpload {
      const mediaId = randomUUID();
      const keys = uploadKeys(mediaId);
      return {
        mediaId,
        eventId,
        subEventId,
        userId,
        role: 'guest',
        contentHash: hash(),
        capturedAt: '2026-12-10T15:42:07.000Z',
        uploadKey: keys.photo,
        uploadThumbKey: keys.thumbnail,
        // These older SQL tests start after the API has accepted a check-in. Gate tests
        // below pass an empty list when the caller has supplied none (D-155).
        verifiedSubEventIds: [subEventId],
        ...fields,
      };
    }

    // The media id start_upload created or resumed, failing the test on a refusal.
    function started(result: StartResult): string {
      if (!('mediaId' in result)) throw new Error(`expected a row, got ${result.outcome}`);
      return result.mediaId;
    }

    async function mediaRow(mediaId: string) {
      const result = await admin
        .from('media')
        .select(
          'id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at, content_hash, size_bytes, upload_key, upload_thumb_key, uploaded_at, variant_version, processed_at, deleted_at',
        )
        .eq('id', mediaId)
        .maybeSingle();
      expect(result.error).toBeNull();
      return result.data as Record<string, unknown> | null;
    }

    async function countMedia(eventId: string): Promise<number> {
      const result = await admin
        .from('media')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', eventId);
      expect(result.error).toBeNull();
      return result.count ?? -1;
    }

    async function softDeleteMedia(mediaId: string) {
      const result = await admin
        .from('media')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', mediaId);
      expect(result.error).toBeNull();
    }

    async function softDeleteEvent(eventId: string) {
      const result = await admin
        .from('event')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', eventId);
      expect(result.error).toBeNull();
    }

    describe('S-15 venue verification', () => {
      async function checkIns(userId: string) {
        const result = await admin
          .from('venue_verification')
          .select('*')
          .eq('user_id', userId)
          .order('sub_event_id');
        expect(result.error).toBeNull();
        return z
          .array(
            z
              .object({
                user_id: z.uuid(),
                sub_event_id: z.uuid(),
                method: z.literal('gps'),
                verified_at: z.string(),
              })
              .strict(),
          )
          .parse(result.data);
      }

      const apiDeps = () => ({
        events: store,
        media,
        logger: silent,
        presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
        claimUpload: () => Promise.resolve(null),
        deleteObject: () => Promise.resolve(),
      });

      it('answers 409 without a check-in, rejects another users row and ignores a spoofed Photographer role', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const other = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, other.id, 'guest', 'active');
        await expect(
          preflightUpload(apiDeps(), g.id, event.id, { contentHash: hash(), subEventId: mehndi }),
        ).rejects.toMatchObject({ code: 'unverified', status: 409 });
        const seeded = await admin
          .from('venue_verification')
          .insert({ user_id: other.id, sub_event_id: mehndi, method: 'gps' });
        expect(seeded.error).toBeNull();
        await expect(
          media.start(
            newUpload(event.id, mehndi, g.id, { role: 'photographer', verifiedSubEventIds: [] }),
            UPLOAD_LIMITS,
          ),
        ).resolves.toEqual({ outcome: 'unverified' });
        await expect(checkIns(g.id)).resolves.toEqual([]);
        await expect(countMedia(event.id)).resolves.toBe(0);
      });

      it('records Y before refusing a photo in X, ignores a foreign sub-event and preserves the first check-in on retry', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi, baraat } = await eventWithSchedule(a.id);
        const foreign = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const offer = newUpload(event.id, mehndi, g.id, {
          verifiedSubEventIds: [baraat, foreign.mehndi],
        });
        await expect(media.start(offer, UPLOAD_LIMITS)).resolves.toEqual({
          outcome: 'unverified',
        });
        const before = await checkIns(g.id);
        expect(before).toEqual([
          { user_id: g.id, sub_event_id: baraat, method: 'gps', verified_at: expect.any(String) },
        ]);
        await expect(media.start(offer, UPLOAD_LIMITS)).resolves.toEqual({
          outcome: 'unverified',
        });
        await expect(checkIns(g.id)).resolves.toEqual(before);
        await expect(countMedia(event.id)).resolves.toBe(0);
      });

      it('uses the stored schedule to reject invalid GPS and accepts an old fix at the venues coordinates', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const historical = await admin
          .from('sub_event')
          .update({
            starts_at: '2000-01-01T14:00:00.000Z',
            ends_at: '2000-01-01T18:00:00.000Z',
          })
          .eq('event_id', event.id);
        expect(historical.error).toBeNull();
        const scheduled = (await subEvents.schedule(event.id))!.find((row) => row.id === mehndi)!;
        const fix = {
          kind: 'gps' as const,
          subEventId: mehndi,
          lat: scheduled.venue.lat,
          lng: scheduled.venue.lng,
          accuracyM: 0,
          recordedAt: scheduled.startsAt,
        };
        for (const change of [
          { lat: scheduled.venue.lat + 0.1 },
          { recordedAt: new Date(Date.parse(scheduled.startsAt) - 1).toISOString() },
          { recordedAt: scheduled.endsAt },
          { accuracyM: scheduled.verificationRadiusM + 1 },
          { subEventId: randomUUID() },
        ]) {
          await expect(
            preflightUpload(apiDeps(), g.id, event.id, {
              contentHash: hash(),
              subEventId: mehndi,
              verifications: [{ ...fix, ...change }],
            }),
          ).rejects.toMatchObject({ code: 'unverified', status: 409 });
        }
        await expect(checkIns(g.id)).resolves.toEqual([]);
        await expect(countMedia(event.id)).resolves.toBe(0);
        await expect(
          preflightUpload(apiDeps(), g.id, event.id, {
            contentHash: hash(),
            subEventId: mehndi,
            verifications: [fix],
          }),
        ).resolves.toMatchObject({ created: true });
        expect(await checkIns(g.id)).toEqual([
          { user_id: g.id, sub_event_id: mehndi, method: 'gps', verified_at: expect.any(String) },
        ]);
      }, 60_000);

      it('refuses pending, blocked, removed, non-members and another events Admin without writing a check-in or media', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const foreignAdmin = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await eventWithSchedule(foreignAdmin.id);
        await addMember(event.id, g.id, 'guest', 'pending');
        for (const status of ['pending', 'blocked', 'removed'] as const) {
          const changed = await admin
            .from('membership')
            .update({ status })
            .eq('event_id', event.id)
            .eq('user_id', g.id);
          expect(changed.error).toBeNull();
          await expect(
            media.start(newUpload(event.id, mehndi, g.id), UPLOAD_LIMITS),
          ).resolves.toEqual({ outcome: 'not_member' });
        }
        const removed = await admin
          .from('membership')
          .delete()
          .eq('event_id', event.id)
          .eq('user_id', g.id);
        expect(removed.error).toBeNull();
        for (const userId of [g.id, foreignAdmin.id]) {
          await expect(
            media.start(newUpload(event.id, mehndi, userId), UPLOAD_LIMITS),
          ).resolves.toEqual({ outcome: 'not_member' });
          await expect(checkIns(userId)).resolves.toEqual([]);
        }
        await expect(countMedia(event.id)).resolves.toBe(0);
      });

      it('checks unverified before the cap, records a check-in on full or duplicate, and resumes without verification', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi, baraat, walima } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const full = { maxMedia: 0, maxUnfinished: 50 };
        await expect(
          media.start(newUpload(event.id, mehndi, g.id, { verifiedSubEventIds: [] }), full),
        ).resolves.toEqual({ outcome: 'unverified' });
        await expect(media.start(newUpload(event.id, mehndi, g.id), full)).resolves.toEqual({
          outcome: 'full',
        });
        expect((await checkIns(g.id)).map((row) => row.sub_event_id)).toEqual([mehndi]);
        const original = newUpload(event.id, mehndi, g.id, { verifiedSubEventIds: [] });
        started(await media.start(original, UPLOAD_LIMITS));
        const deleted = await admin.from('venue_verification').delete().eq('user_id', g.id);
        expect(deleted.error).toBeNull();
        await expect(
          media.start(
            newUpload(event.id, mehndi, g.id, {
              verifiedSubEventIds: [],
              contentHash: original.contentHash,
            }),
            full,
          ),
        ).resolves.toMatchObject({ outcome: 'resumed', mediaId: original.mediaId });
        const completed = newUpload(event.id, mehndi, a.id, { verifiedSubEventIds: [] });
        started(await media.start(completed, UPLOAD_LIMITS));
        await expect(media.complete(completed.mediaId, a.id, 100)).resolves.toMatchObject({
          outcome: 'completed',
        });
        await expect(
          media.start(
            newUpload(event.id, walima, g.id, {
              contentHash: completed.contentHash,
              verifiedSubEventIds: [baraat],
            }),
            full,
          ),
        ).resolves.toEqual({ outcome: 'duplicate' });
        expect((await checkIns(g.id)).map((row) => row.sub_event_id)).toEqual([baraat]);
      }, 60_000);

      it('lets Admin, Photographer and a manually checked-in Guest create without per-sub-event rows', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const p = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        const checked = await admin
          .from('membership')
          .update({ admin_verified_at: new Date().toISOString() })
          .eq('event_id', event.id)
          .eq('user_id', g.id);
        expect(checked.error).toBeNull();
        for (const userId of [a.id, p.id, g.id]) {
          await expect(
            preflightUpload(apiDeps(), userId, event.id, {
              contentHash: hash(),
              subEventId: mehndi,
            }),
          ).resolves.toMatchObject({ created: true });
          await expect(checkIns(userId)).resolves.toEqual([]);
          expect((await store.findForCaller(event.id, userId))?.verification).toEqual({
            everySubEvent: true,
            subEventIds: [],
          });
        }
      });

      it('returns only this users verification rows in this event, with no state for inactive members', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi, baraat } = await eventWithSchedule(a.id);
        const foreign = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const seeded = await admin.from('venue_verification').insert([
          { user_id: g.id, sub_event_id: mehndi, method: 'gps' },
          { user_id: a.id, sub_event_id: baraat, method: 'gps' },
          { user_id: g.id, sub_event_id: foreign.mehndi, method: 'gps' },
        ]);
        expect(seeded.error).toBeNull();
        expect((await store.findForCaller(event.id, g.id))?.verification).toEqual({
          everySubEvent: false,
          subEventIds: [mehndi],
        });
        for (const status of ['pending', 'blocked', 'removed'] as const) {
          const changed = await admin
            .from('membership')
            .update({ status })
            .eq('event_id', event.id)
            .eq('user_id', g.id);
          expect(changed.error).toBeNull();
          expect((await store.findForCaller(event.id, g.id))?.verification).toBeNull();
        }
      });

      it('gives the app keys no verification rows, writes or RPC execution', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi, baraat } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const row = { user_id: g.id, sub_event_id: mehndi, method: 'gps' };
        expect((await admin.from('venue_verification').insert(row)).error).toBeNull();
        const before = await checkIns(g.id);
        const clients = [anon, await signedInClient(g)];
        for (const client of clients) {
          const read = await client.from('venue_verification').select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          expect(
            (await client.from('venue_verification').insert({ ...row, sub_event_id: baraat }))
              .error,
          ).not.toBeNull();
          expect(
            (await client.from('venue_verification').update({ method: 'gps' }).eq('user_id', g.id))
              .error,
          ).not.toBeNull();
          expect(
            (await client.from('venue_verification').delete().eq('user_id', g.id)).error,
          ).not.toBeNull();
          const direct = await client.rpc(
            'start_upload',
            startUploadParams(newUpload(event.id, baraat, g.id), UPLOAD_LIMITS),
          );
          expect(direct.error).not.toBeNull();
          expect(
            (await client.rpc('get_my_event', { p_event_id: event.id, p_user_id: g.id })).error,
          ).not.toBeNull();
        }
        await expect(checkIns(g.id)).resolves.toEqual(before);
        await expect(countMedia(event.id)).resolves.toBe(0);
      });
    });

    describe('S-16 venue QR schema', () => {
      const Credential = z.object({
        venue_id: z.uuid(),
        venue_name: z.string(),
        secret: z.string().regex(/^[0-9a-f]{64}$/),
      });

      async function qrList(eventId: string, actorId: string) {
        const result = await createVenueQrStore(db).list(eventId, actorId);
        return z.object({ outcome: z.string(), venue_qrs: z.array(Credential).optional() }).parse(
          result.outcome === 'listed'
            ? {
                outcome: result.outcome,
                venue_qrs: result.venueQrs.map((qr) => ({
                  venue_id: qr.venueId,
                  venue_name: qr.venueName,
                  secret: qr.payload.secret,
                })),
              }
            : result,
        );
      }

      async function rotate(eventId: string, actorId: string, venueId: string, secret: string) {
        const result = await createVenueQrStore(db).regenerate(eventId, actorId, venueId, {
          expectedSecret: secret,
        });
        return z.object({ outcome: z.string(), venue_qr: Credential.optional() }).parse(
          result.outcome === 'regenerated'
            ? {
                outcome: result.outcome,
                venue_qr: {
                  venue_id: result.venueQr.venueId,
                  venue_name: result.venueQr.venueName,
                  secret: result.venueQr.payload.secret,
                },
              }
            : result,
        );
      }

      async function credential(eventId: string, actorId: string, venueId: string) {
        const listed = await qrList(eventId, actorId);
        expect(listed.outcome).toBe('listed');
        const qr = listed.venue_qrs?.find((item) => item.venue_id === venueId);
        if (!qr) throw new Error('Expected a QR for the selected venue');
        return qr;
      }

      async function scansStart(upload: NewUpload, scans: unknown[], limits = UPLOAD_LIMITS) {
        const result = await admin.rpc('start_upload', {
          ...startUploadParams(upload, limits),
          p_qr_scans: scans,
        });
        expect(result.error).toBeNull();
        const rows = z.array(z.object({ outcome: z.string() })).parse(result.data);
        expect(rows).toHaveLength(1);
        return rows[0]?.outcome;
      }

      async function qrRows(userId: string) {
        const result = await admin
          .from('venue_verification')
          .select('*')
          .eq('user_id', userId)
          .order('sub_event_id');
        expect(result.error).toBeNull();
        return z
          .array(
            z.strictObject({
              user_id: z.uuid(),
              sub_event_id: z.uuid(),
              method: z.enum(['gps', 'qr']),
              verified_at: z.string(),
            }),
          )
          .parse(result.data);
      }

      async function fixture() {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const setup = await eventWithSchedule(a.id);
        await addMember(setup.event.id, g.id, 'guest', 'active');
        const schedule = (await subEvents.schedule(setup.event.id)) ?? [];
        const sub = schedule.find((item) => item.id === setup.mehndi);
        if (!sub) throw new Error('Expected Mehndi in the schedule');
        const qr = await credential(setup.event.id, a.id, sub.venue.id);
        const scan = {
          sub_event_id: sub.id,
          venue_id: qr.venue_id,
          secret: qr.secret,
          recorded_at: iso(T0 + HOUR),
        };
        const upload = newUpload(setup.event.id, sub.id, g.id, { verifiedSubEventIds: [] });
        return { ...setup, a, g, sub, qr, scan, upload };
      }

      const qrApiDeps = (mediaStore = media) => ({
        events: store,
        media: mediaStore,
        logger: silent,
        presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
        claimUpload: () => Promise.resolve(null),
        deleteObject: () => Promise.resolve(),
      });

      it('accepts QR through API preflight and retains the server method and time on a GPS retry', async () => {
        const f = await fixture();
        const request = {
          contentHash: hash(),
          subEventId: f.mehndi,
          verifications: [
            {
              kind: 'qr' as const,
              version: 1 as const,
              venueId: f.qr.venue_id,
              secret: f.qr.secret,
              recordedAt: f.scan.recorded_at,
            },
          ],
        };
        await expect(
          preflightUpload(qrApiDeps(), f.g.id, f.event.id, request),
        ).resolves.toMatchObject({ created: true });
        const before = await qrRows(f.g.id);
        expect(before).toEqual([
          {
            user_id: f.g.id,
            sub_event_id: f.mehndi,
            method: 'qr',
            verified_at: expect.any(String),
          },
        ]);
        await expect(
          preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
            ...request,
            verifications: [
              {
                kind: 'gps',
                subEventId: f.mehndi,
                lat: f.sub.venue.lat,
                lng: f.sub.venue.lng,
                accuracyM: 0,
                recordedAt: f.scan.recorded_at,
              },
            ],
          }),
        ).resolves.toMatchObject({ created: false });
        await expect(qrRows(f.g.id)).resolves.toEqual(before);
      });

      it('retains a QR check-in for Y when API preflight refuses the photo in X', async () => {
        const f = await fixture();
        await expect(
          preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
            contentHash: hash(),
            subEventId: f.baraat,
            verifications: [
              {
                kind: 'qr',
                version: 1,
                venueId: f.qr.venue_id,
                secret: f.qr.secret,
                recordedAt: f.scan.recorded_at,
              },
            ],
          }),
        ).rejects.toMatchObject({ code: 'unverified', status: 409 });
        expect((await qrRows(f.g.id)).map((row) => [row.sub_event_id, row.method])).toEqual([
          [f.mehndi, 'qr'],
        ]);
        await expect(countMedia(f.event.id)).resolves.toBe(0);
      });

      it('refuses another events real QR and accepts valid GPS alongside an incorrect QR secret', async () => {
        const f = await fixture();
        const foreign = await eventWithSchedule(f.a.id);
        const foreignSub = (await subEvents.schedule(foreign.event.id))?.[0];
        if (!foreignSub) throw new Error('Expected the foreign event schedule');
        const foreignQr = await credential(foreign.event.id, f.a.id, foreignSub.venue.id);
        await expect(
          preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
            contentHash: hash(),
            subEventId: f.mehndi,
            verifications: [
              {
                kind: 'qr',
                version: 1,
                venueId: foreignQr.venue_id,
                secret: foreignQr.secret,
                recordedAt: foreignSub.startsAt,
              },
            ],
          }),
        ).rejects.toMatchObject({ code: 'unverified' });
        await expect(qrRows(f.g.id)).resolves.toEqual([]);
        const wrongSecret = (f.qr.secret.startsWith('0') ? '1' : '0') + f.qr.secret.slice(1);
        await expect(
          preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
            contentHash: hash(),
            subEventId: f.mehndi,
            verifications: [
              {
                kind: 'qr',
                version: 1,
                venueId: f.qr.venue_id,
                secret: wrongSecret,
                recordedAt: f.scan.recorded_at,
              },
              {
                kind: 'gps',
                subEventId: f.mehndi,
                lat: f.sub.venue.lat,
                lng: f.sub.venue.lng,
                accuracyM: 0,
                recordedAt: f.scan.recorded_at,
              },
            ],
          }),
        ).resolves.toMatchObject({ created: true });
        expect((await qrRows(f.g.id)).map((row) => row.method)).toEqual(['gps']);
      });

      it('gives two concurrent API rotations of one displayed secret one winner', async () => {
        const f = await fixture();
        const qrStore = createVenueQrStore(db);
        const results = await Promise.all([
          qrStore.regenerate(f.event.id, f.a.id, f.qr.venue_id, { expectedSecret: f.qr.secret }),
          qrStore.regenerate(f.event.id, f.a.id, f.qr.venue_id, { expectedSecret: f.qr.secret }),
        ]);
        expect(results.map((result) => result.outcome).sort()).toEqual([
          'regenerated',
          'venue_qr_changed',
        ]);
        const winner = results.find((result) => result.outcome === 'regenerated');
        expect(winner?.venueQr.payload.secret).not.toBe(f.qr.secret);
        expect((await credential(f.event.id, f.a.id, f.qr.venue_id)).secret).toBe(
          winner?.venueQr.payload.secret,
        );
      });

      it.each(['rotation', 'schedule', 'removal'] as const)(
        'refuses a %s between API schedule selection and SQL acceptance',
        async (change) => {
          const f = await fixture();
          const raced = {
            ...media,
            async verificationSchedule(eventId: string) {
              const snapshot = await media.verificationSchedule(eventId);
              if (change === 'rotation') {
                expect((await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).outcome).toBe(
                  'regenerated',
                );
              } else if (change === 'schedule') {
                const updated = await subEvents.update(f.event.id, f.baraat, {
                  venue: { id: f.sub.venue.id },
                  startsAt: iso(T0 + HOUR),
                  endsAt: iso(T0 + 2 * HOUR),
                });
                expect(updated.outcome).toBe('updated');
              } else {
                const removed = await admin
                  .from('membership')
                  .update({ status: 'removed' })
                  .eq('event_id', f.event.id)
                  .eq('user_id', f.g.id);
                expect(removed.error).toBeNull();
              }
              return snapshot;
            },
          };
          await expect(
            preflightUpload(qrApiDeps(raced), f.g.id, f.event.id, {
              contentHash: hash(),
              subEventId: f.mehndi,
              verifications: [
                {
                  kind: 'qr',
                  version: 1,
                  venueId: f.qr.venue_id,
                  secret: f.qr.secret,
                  recordedAt: f.scan.recorded_at,
                },
              ],
            }),
          ).rejects.toMatchObject({ code: change === 'removal' ? 'not_member' : 'unverified' });
          await expect(qrRows(f.g.id)).resolves.toEqual([]);
          await expect(countMedia(f.event.id)).resolves.toBe(0);
        },
      );

      it('lists one credential per venue and permits management on archived events', async () => {
        const f = await fixture();
        const schedule = (await subEvents.schedule(f.event.id)) ?? [];
        const expected = [...new Set(schedule.map((item) => item.venue.id))].sort();
        const before = await qrList(f.event.id, f.a.id);
        expect(before.venue_qrs?.map((qr) => qr.venue_id)).toEqual(expected);
        expect(
          (
            await admin
              .from('event')
              .update({ archived_at: iso(T0) })
              .eq('id', f.event.id)
          ).error,
        ).toBeNull();
        await expect(qrList(f.event.id, f.a.id)).resolves.toEqual(before);
        expect((await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).outcome).toBe(
          'regenerated',
        );
      });

      it('refuses wrong roles, inactive members, outsiders and another events venue without exposing a secret', async () => {
        const f = await fixture();
        for (const role of ['guest', 'photographer']) {
          expect(
            (
              await admin
                .from('membership')
                .update({ role })
                .eq('event_id', f.event.id)
                .eq('user_id', f.g.id)
            ).error,
          ).toBeNull();
          await expect(qrList(f.event.id, f.g.id)).resolves.toEqual({ outcome: 'wrong_role' });
          await expect(rotate(f.event.id, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
            outcome: 'wrong_role',
          });
        }
        for (const status of ['pending', 'blocked', 'removed']) {
          expect(
            (
              await admin
                .from('membership')
                .update({ status })
                .eq('event_id', f.event.id)
                .eq('user_id', f.g.id)
            ).error,
          ).toBeNull();
          await expect(qrList(f.event.id, f.g.id)).resolves.toEqual({ outcome: 'not_member' });
          await expect(rotate(f.event.id, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
            outcome: 'not_member',
          });
        }
        const outsider = await createNamedUser();
        const other = await eventWithSchedule(outsider.id);
        await expect(qrList(f.event.id, outsider.id)).resolves.toEqual({ outcome: 'not_member' });
        await expect(rotate(f.event.id, outsider.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
          outcome: 'not_member',
        });
        const foreign = (await subEvents.schedule(other.event.id))?.[0]?.venue.id;
        if (!foreign) throw new Error('Expected another event venue');
        await expect(rotate(f.event.id, f.a.id, foreign, f.qr.secret)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(credential(f.event.id, f.a.id, f.qr.venue_id)).resolves.toEqual(f.qr);
      }, 90_000);

      it('refuses unknown and deleted events before membership checks', async () => {
        const f = await fixture();
        for (const eventId of [randomUUID(), f.event.id]) {
          if (eventId === f.event.id) await softDeleteEvent(eventId);
          await expect(qrList(eventId, f.g.id)).resolves.toEqual({ outcome: 'not_found' });
          await expect(rotate(eventId, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
            outcome: 'not_found',
          });
        }
      });

      it('rotates once per displayed secret and preserves invites, memberships and recorded check-ins', async () => {
        const f = await fixture();
        expect(await scansStart(f.upload, [f.scan])).toBe('created');
        const before = await qrRows(f.g.id);
        const invites = await admin.from('invite').select('*').eq('event_id', f.event.id);
        const memberships = await admin.from('membership').select('*').eq('event_id', f.event.id);
        expect(invites.error).toBeNull();
        expect(memberships.error).toBeNull();
        const changed = await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret);
        expect(changed.outcome).toBe('regenerated');
        expect(changed.venue_qr?.secret).not.toBe(f.qr.secret);
        await expect(rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
          outcome: 'venue_qr_changed',
        });
        await expect(qrRows(f.g.id)).resolves.toEqual(before);
        expect((await admin.from('invite').select('*').eq('event_id', f.event.id)).data).toEqual(
          invites.data,
        );
        expect(
          (await admin.from('membership').select('*').eq('event_id', f.event.id)).data,
        ).toEqual(memberships.data);
        const late = await createNamedUser();
        await addMember(f.event.id, late.id, 'guest', 'active');
        expect(
          await scansStart(newUpload(f.event.id, f.mehndi, late.id, { verifiedSubEventIds: [] }), [
            f.scan,
          ]),
        ).toBe('unverified');
        await expect(qrRows(late.id)).resolves.toEqual([]);
      }, 90_000);

      it('refuses wrong proof and spoofed exemption, and writes nothing for removed membership', async () => {
        const f = await fixture();
        for (const change of [
          { secret: '0'.repeat(64) },
          { venue_id: randomUUID() },
          { sub_event_id: f.baraat },
          { recorded_at: f.sub.endsAt },
          { recorded_at: iso(T0 - 1) },
        ]) {
          expect(
            await scansStart({ ...f.upload, role: 'photographer' }, [{ ...f.scan, ...change }]),
          ).toBe('unverified');
        }
        await expect(qrRows(f.g.id)).resolves.toEqual([]);
        expect(
          (
            await admin
              .from('membership')
              .update({ status: 'removed' })
              .eq('event_id', f.event.id)
              .eq('user_id', f.g.id)
          ).error,
        ).toBeNull();
        expect(await scansStart(f.upload, [f.scan])).toBe('not_member');
        await expect(qrRows(f.g.id)).resolves.toEqual([]);
        await expect(countMedia(f.event.id)).resolves.toBe(0);
      }, 60_000);

      it('rechecks the scan-time winner after a schedule edit, includes the start and excludes the end', async () => {
        const f = await fixture();
        expect(
          (
            await admin
              .from('sub_event')
              .update({
                venue_id: f.sub.venue.id,
                starts_at: iso(T0 + HOUR),
                ends_at: iso(T0 + 2 * HOUR),
              })
              .eq('id', f.baraat)
          ).error,
        ).toBeNull();
        expect(await scansStart(f.upload, [f.scan])).toBe('unverified');
        expect(
          await scansStart({ ...f.upload, subEventId: f.baraat }, [
            { ...f.scan, sub_event_id: f.baraat },
          ]),
        ).toBe('created');
        expect((await qrRows(f.g.id)).map((row) => row.sub_event_id)).toEqual([f.baraat]);
      });

      it('keeps a check-in on photo refusal, preserves its first method/time, and prefers GPS in a first-method tie', async () => {
        const f = await fixture();
        const full = { ...UPLOAD_LIMITS, maxMedia: 0 };
        expect(await scansStart(f.upload, [f.scan], full)).toBe('full');
        const before = await qrRows(f.g.id);
        expect(before).toHaveLength(1);
        expect(before[0]?.method).toBe('qr');
        expect(
          await scansStart({ ...f.upload, verifiedSubEventIds: [f.mehndi] }, [f.scan], full),
        ).toBe('full');
        await expect(qrRows(f.g.id)).resolves.toEqual(before);
        const other = await createNamedUser();
        await addMember(f.event.id, other.id, 'guest', 'active');
        expect(await scansStart(newUpload(f.event.id, f.mehndi, other.id), [f.scan], full)).toBe(
          'full',
        );
        expect((await qrRows(other.id))[0]?.method).toBe('gps');
      }, 60_000);

      it('gives the app keys no QR secrets, table writes or RPC execution', async () => {
        const f = await fixture();
        const clients = [anon, await signedInClient(f.a)];
        for (const client of clients) {
          const read = await client.from('venue').select('qr_secret').eq('event_id', f.event.id);
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          expect(
            (
              await client
                .from('venue_verification')
                .insert({ user_id: f.g.id, sub_event_id: f.mehndi, method: 'qr' })
            ).error,
          ).not.toBeNull();
          expect(
            (await client.rpc('list_venue_qrs', { p_event_id: f.event.id, p_actor_id: f.a.id }))
              .error,
          ).not.toBeNull();
          expect(
            (
              await client.rpc('regenerate_venue_qr', {
                p_event_id: f.event.id,
                p_actor_id: f.a.id,
                p_venue_id: f.qr.venue_id,
                p_expected_secret: f.qr.secret,
              })
            ).error,
          ).not.toBeNull();
          expect(
            (
              await client.rpc('start_upload', {
                ...startUploadParams(f.upload, UPLOAD_LIMITS),
                p_qr_scans: [f.scan],
              })
            ).error,
          ).not.toBeNull();
        }
        await expect(qrRows(f.g.id)).resolves.toEqual([]);
        await expect(credential(f.event.id, f.a.id, f.qr.venue_id)).resolves.toEqual(f.qr);
      }, 60_000);
    });

    it("creates the row with the keys built from its id, and resumes the caller's unfinished row with its own id and keys", async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const { event, mehndi, baraat } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');

      const first = newUpload(event.id, mehndi, g.id);
      await expect(media.start(first, UPLOAD_LIMITS)).resolves.toEqual({
        outcome: 'created',
        mediaId: first.mediaId,
        uploadKey: `${first.mediaId}/upload.jpg`,
        uploadThumbKey: `${first.mediaId}/upload_thumb.webp`,
      });
      const row = await mediaRow(first.mediaId);
      expect(row).toMatchObject({
        event_id: event.id,
        sub_event_id: mehndi,
        uploader_user_id: g.id,
        uploader_role_at_upload: 'guest',
        content_hash: first.contentHash,
        size_bytes: null,
        uploaded_at: null,
        variant_version: 0,
        processed_at: null,
        deleted_at: null,
      });
      expect(new Date(row?.captured_at as string).toISOString()).toBe(first.capturedAt);

      // The app was killed after pre-flight. The retry offers a new id, another sub-event and
      // another time, and gets the first row back as it was.
      const retry = newUpload(event.id, baraat, g.id, {
        contentHash: first.contentHash,
        capturedAt: null,
      });
      await expect(media.start(retry, UPLOAD_LIMITS)).resolves.toEqual({
        outcome: 'resumed',
        mediaId: first.mediaId,
        uploadKey: first.uploadKey,
        uploadThumbKey: first.uploadThumbKey,
      });
      await expect(countMedia(event.id)).resolves.toBe(1);
      await expect(mediaRow(first.mediaId)).resolves.toMatchObject({ sub_event_id: mehndi });
    });

    it('stamps the time of the pre-flight on a photo with no capture time (D-98)', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const before = Date.now();
      const upload = newUpload(event.id, mehndi, a.id, { role: 'admin', capturedAt: null });
      started(await media.start(upload, UPLOAD_LIMITS));
      const at = Date.parse((await mediaRow(upload.mediaId))?.captured_at as string);
      // A minute either side, for the clocks of this machine and the database.
      expect(Math.abs(at - before)).toBeLessThan(60_000);
    });

    it("refuses another event's sub-event and a deleted one, and a soft-deleted event, writing nothing", async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const other = await eventWithSchedule(a.id);

      await expect(
        media.start(newUpload(event.id, other.mehndi, a.id), UPLOAD_LIMITS),
      ).resolves.toEqual({ outcome: 'sub_event_missing' });
      await expect(
        media.start(newUpload(event.id, randomUUID(), a.id), UPLOAD_LIMITS),
      ).resolves.toEqual({ outcome: 'sub_event_missing' });

      await softDeleteEvent(event.id);
      await expect(media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS)).resolves.toEqual({
        outcome: 'not_found',
      });
      await expect(countMedia(event.id)).resolves.toBe(0);
      await expect(countMedia(other.event.id)).resolves.toBe(0);
    });

    it("treats another user's unfinished row as no duplicate, refuses a live finished duplicate, and lets a deleted photo upload again (D-130)", async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const p = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      const contentHash = hash();

      const mine = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
      const theirs = newUpload(event.id, mehndi, g.id, { contentHash });
      const racing = newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash });
      started(await media.start(mine, UPLOAD_LIMITS));
      await expect(media.start(theirs, UPLOAD_LIMITS)).resolves.toMatchObject({
        outcome: 'created',
        mediaId: theirs.mediaId,
      });
      await expect(media.start(racing, UPLOAD_LIMITS)).resolves.toMatchObject({
        outcome: 'created',
        mediaId: racing.mediaId,
      });

      await expect(media.complete(mine.mediaId, a.id, 1000)).resolves.toMatchObject({
        outcome: 'completed',
      });
      // The Guest's own unfinished row resumes, and completion answers duplicate while mine is live (D-122).
      await expect(
        media.start(newUpload(event.id, mehndi, g.id, { contentHash }), UPLOAD_LIMITS),
      ).resolves.toMatchObject({ outcome: 'resumed', mediaId: theirs.mediaId });
      await expect(media.complete(racing.mediaId, p.id, 1000)).resolves.toEqual({
        outcome: 'duplicate',
      });
      await expect(mediaRow(racing.mediaId)).resolves.toBeNull();
      // A new pre-flight with the same hash is refused while mine is live.
      await expect(
        media.start(
          newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash }),
          UPLOAD_LIMITS,
        ),
      ).resolves.toEqual({ outcome: 'duplicate' });

      // Once mine is soft-deleted, the same bytes can be uploaded and completed again (D-130).
      await softDeleteMedia(mine.mediaId);
      const reupload = newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash });
      await expect(media.start(reupload, UPLOAD_LIMITS)).resolves.toMatchObject({
        outcome: 'created',
        mediaId: reupload.mediaId,
      });
      await expect(media.complete(theirs.mediaId, g.id, 1000)).resolves.toMatchObject({
        outcome: 'completed',
      });
      // With theirs now live, p's racing reupload is refused at completion as a live duplicate.
      await expect(media.complete(reupload.mediaId, p.id, 1000)).resolves.toEqual({
        outcome: 'duplicate',
      });
      await expect(mediaRow(reupload.mediaId)).resolves.toBeNull();
      await expect(countMedia(event.id)).resolves.toBe(2);
    });

    it('takes the same photo into two events (root invariant 7)', async () => {
      const a = await createNamedUser();
      const first = await eventWithSchedule(a.id);
      const second = await eventWithSchedule(a.id);
      const contentHash = hash();
      for (const { event, mehndi } of [first, second]) {
        const upload = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
        await expect(media.start(upload, UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
        });
        await expect(media.complete(upload.mediaId, a.id, 1000)).resolves.toMatchObject({
          outcome: 'completed',
        });
      }
    });

    it('completes once: one message, the size and uploaded_at set, processed_at still null, and a repeat changes nothing', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
      started(await media.start(upload, UPLOAD_LIMITS));

      const first = await media.complete(upload.mediaId, a.id, 2_481_337);
      expect(first).toEqual({ outcome: 'completed', messageId: expect.any(Number) });
      const row = await mediaRow(upload.mediaId);
      expect(row).toMatchObject({ size_bytes: 2_481_337, processed_at: null });
      expect(row?.uploaded_at).not.toBeNull();

      await expect(media.complete(upload.mediaId, a.id, 99)).resolves.toEqual({
        outcome: 'completed',
        messageId: null,
      });
      await expect(mediaRow(upload.mediaId)).resolves.toEqual(row);

      // Two completions of one fresh row at once send one message between them.
      const next = newUpload(event.id, mehndi, a.id, { role: 'admin' });
      started(await media.start(next, UPLOAD_LIMITS));
      const both = await Promise.all([
        media.complete(next.mediaId, a.id, 10),
        media.complete(next.mediaId, a.id, 10),
      ]);
      const sent = both.filter((r) => r.outcome === 'completed' && r.messageId !== null);
      expect(both.map((r) => r.outcome)).toEqual(['completed', 'completed']);
      expect(sent).toHaveLength(1);
    });

    it('completes once by queueing face_process for that photo (root invariant 1)', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
      started(await media.start(upload, UPLOAD_LIMITS));
      // Read before a commit, so the dev server's worker cannot take the message first.
      const undo = new Error('rolled back on purpose');
      await owner
        .begin(async (tx) => {
          const [done] = await tx<{ message_id: string }[]>`
            select message_id from public.complete_upload(
              p_media_id => ${upload.mediaId}, p_user_id => ${a.id}, p_size_bytes => 10
            )`;
          const queued = await tx`
            select message from pgmq.q_jobs where msg_id = ${done!.message_id}`;
          expect([...queued]).toEqual([
            { message: { job: 'face_process', media_id: upload.mediaId } },
          ]);
          throw undo;
        })
        .catch((error: unknown) => {
          if (error !== undo) throw error;
        });
    });

    it.each(['removed', 'blocked'] as const)(
      'refuses completion after membership becomes %s',
      async (status) => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const upload = newUpload(event.id, mehndi, g.id);
        started(await media.start(upload, UPLOAD_LIMITS));
        const changed = await admin
          .from('membership')
          .update({ status })
          .eq('event_id', event.id)
          .eq('user_id', g.id);
        expect(changed.error).toBeNull();
        await expect(media.complete(upload.mediaId, g.id, 10)).resolves.toEqual({
          outcome: 'not_member',
        });
        await expect(mediaRow(upload.mediaId)).resolves.toMatchObject({
          uploaded_at: null,
          size_bytes: null,
          processed_at: null,
        });
      },
    );

    it('answers not_uploader to anyone else, not_found for a soft-deleted event, and gone for no row, changing nothing', async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      const upload = newUpload(event.id, mehndi, g.id);
      started(await media.start(upload, UPLOAD_LIMITS));

      // The event's Admin included.
      await expect(media.complete(upload.mediaId, a.id, 10)).resolves.toEqual({
        outcome: 'not_uploader',
      });
      await expect(media.complete(randomUUID(), g.id, 10)).resolves.toEqual({ outcome: 'gone' });
      await softDeleteEvent(event.id);
      await expect(media.complete(upload.mediaId, g.id, 10)).resolves.toEqual({
        outcome: 'not_found',
      });
      await expect(mediaRow(upload.mediaId)).resolves.toMatchObject({
        uploaded_at: null,
        size_bytes: null,
      });
    });

    it('ends two users completing one hash at once as one completed and one duplicate, the loser deleted', async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      const contentHash = hash();
      const mine = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
      const theirs = newUpload(event.id, mehndi, g.id, { contentHash });
      started(await media.start(mine, UPLOAD_LIMITS));
      started(await media.start(theirs, UPLOAD_LIMITS));

      const results = await Promise.all([
        media.complete(mine.mediaId, a.id, 10),
        media.complete(theirs.mediaId, g.id, 10),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['completed', 'duplicate']);
      const loser = results[0]?.outcome === 'duplicate' ? mine : theirs;
      await expect(mediaRow(loser.mediaId)).resolves.toBeNull();
      await expect(countMedia(event.id)).resolves.toBe(1);
    });

    it('ends two devices on one account sending one photo at once with one row', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const contentHash = hash();
      const results = await Promise.all([
        media.start(newUpload(event.id, mehndi, a.id, { contentHash }), UPLOAD_LIMITS),
        media.start(newUpload(event.id, mehndi, a.id, { contentHash }), UPLOAD_LIMITS),
      ]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'resumed']);
      expect(started(results[0])).toBe(started(results[1]));
      await expect(countMedia(event.id)).resolves.toBe(1);
    });

    it('refuses the 2,001st row, lets one of two pre-flights take the last place, counts unfinished rows and not soft-deleted ones, and still resumes at the cap', async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');

      // 1,999 unfinished rows from the Guest, inserted directly in four batches.
      const filler = Array.from({ length: MAX_EVENT_MEDIA - 1 }, () => {
        const id = randomUUID();
        const keys = uploadKeys(id);
        return {
          id,
          event_id: event.id,
          sub_event_id: mehndi,
          uploader_user_id: g.id,
          uploader_role_at_upload: 'guest',
          captured_at: '2026-12-10T15:00:00.000Z',
          content_hash: hash(),
          upload_key: keys.photo,
          upload_thumb_key: keys.thumbnail,
        };
      });
      for (let i = 0; i < filler.length; i += 500) {
        const insert = await admin.from('media').insert(filler.slice(i, i + 500));
        expect(insert.error).toBeNull();
      }

      const offers = [
        newUpload(event.id, mehndi, a.id, { role: 'admin' }),
        newUpload(event.id, mehndi, a.id, { role: 'admin' }),
      ];
      const results = await Promise.all(offers.map((o) => media.start(o, UPLOAD_LIMITS)));
      expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'full']);
      await expect(countMedia(event.id)).resolves.toBe(MAX_EVENT_MEDIA);

      // The winner's own retry resumes at the cap.
      const winner = offers[results.findIndex((r) => r.outcome === 'created')];
      await expect(
        media.start(
          newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash: winner?.contentHash }),
          UPLOAD_LIMITS,
        ),
      ).resolves.toMatchObject({ outcome: 'resumed', mediaId: winner?.mediaId });
      await expect(media.start(newUpload(event.id, mehndi, g.id), UPLOAD_LIMITS)).resolves.toEqual({
        outcome: 'full',
      });

      // A soft-deleted row frees its place. The Admin takes it, since the Guest's 1,998 unfinished
      // rows are far past the per-uploader limit.
      await softDeleteMedia(filler[0]?.id ?? '');
      await expect(
        media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), UPLOAD_LIMITS),
      ).resolves.toMatchObject({ outcome: 'created' });
      await expect(
        media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), UPLOAD_LIMITS),
      ).resolves.toEqual({ outcome: 'full' });
    }, 60_000);

    it('refuses a new row once the caller holds the most unfinished rows allowed, and lets a resume, another person and a freed place through', async () => {
      const a = await createNamedUser();
      const g = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      const limits = { ...UPLOAD_LIMITS, maxUnfinished: 2 };

      const first = newUpload(event.id, mehndi, g.id);
      const second = newUpload(event.id, mehndi, g.id);
      started(await media.start(first, limits));
      started(await media.start(second, limits));
      await expect(media.start(newUpload(event.id, mehndi, g.id), limits)).resolves.toEqual({
        outcome: 'too_many',
      });
      await expect(
        media.start(newUpload(event.id, mehndi, g.id, { contentHash: first.contentHash }), limits),
      ).resolves.toMatchObject({ outcome: 'resumed', mediaId: first.mediaId });
      started(await media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), limits));

      // A finished upload frees a place, and so does a soft-deleted unfinished row.
      await media.complete(first.mediaId, g.id, 10);
      started(await media.start(newUpload(event.id, mehndi, g.id), limits));
      await expect(media.start(newUpload(event.id, mehndi, g.id), limits)).resolves.toEqual({
        outcome: 'too_many',
      });
      await softDeleteMedia(second.mediaId);
      started(await media.start(newUpload(event.id, mehndi, g.id), limits));
      await expect(countMedia(event.id)).resolves.toBe(5);
    });

    it('never resumes a soft-deleted unfinished row, and completes it as gone', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const contentHash = hash();
      const deleted = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
      started(await media.start(deleted, UPLOAD_LIMITS));
      await softDeleteMedia(deleted.mediaId);

      const again = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
      await expect(media.start(again, UPLOAD_LIMITS)).resolves.toMatchObject({
        outcome: 'created',
        mediaId: again.mediaId,
      });
      await expect(media.findUpload(deleted.mediaId)).resolves.toBeNull();
      await expect(media.complete(deleted.mediaId, a.id, 10)).resolves.toEqual({
        outcome: 'gone',
      });
      await expect(mediaRow(deleted.mediaId)).resolves.toMatchObject({
        uploaded_at: null,
        size_bytes: null,
      });
      await expect(media.complete(again.mediaId, a.id, 10)).resolves.toMatchObject({
        outcome: 'completed',
      });
    });

    it('refuses to delete a sub-event with an unfinished or a soft-deleted photo, and deletes one with none', async () => {
      const a = await createNamedUser();
      const { event, mehndi, baraat, walima } = await eventWithSchedule(a.id);
      started(await media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS));
      const finished = newUpload(event.id, baraat, a.id);
      started(await media.start(finished, UPLOAD_LIMITS));
      await media.complete(finished.mediaId, a.id, 10);
      await softDeleteMedia(finished.mediaId);

      await expect(subEvents.remove(event.id, mehndi)).resolves.toEqual({
        outcome: 'has_media',
      });
      await expect(subEvents.remove(event.id, baraat)).resolves.toEqual({
        outcome: 'has_media',
      });
      await expect(subEvents.remove(event.id, walima)).resolves.toMatchObject({
        outcome: 'deleted',
      });
      await expect(countMedia(event.id)).resolves.toBe(2);
    });

    it("refuses, in the table itself, another event's sub-event, a key outside the row's own family, a bad hash, and a row published before its upload", async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const other = await eventWithSchedule(a.id);
      const valid = () => {
        const id = randomUUID();
        const keys = uploadKeys(id);
        return {
          id,
          event_id: event.id,
          sub_event_id: mehndi,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: '2026-12-10T15:00:00.000Z',
          content_hash: hash(),
          upload_key: keys.photo,
          upload_thumb_key: keys.thumbnail,
        };
      };
      const insert = (row: Record<string, unknown>) => admin.from('media').insert(row);

      await expect(insert({ ...valid(), sub_event_id: other.mehndi })).resolves.toMatchObject({
        error: { code: '23503' },
      });
      const stolen = valid();
      await expect(insert({ ...valid(), upload_key: stolen.upload_key })).resolves.toMatchObject({
        error: { code: '23514' },
      });
      await expect(
        insert({ ...valid(), upload_thumb_key: `events/${event.id}/cover_${randomUUID()}.jpg` }),
      ).resolves.toMatchObject({ error: { code: '23514' } });
      await expect(
        insert({ ...valid(), content_hash: hash().toUpperCase() }),
      ).resolves.toMatchObject({ error: { code: '23514' } });
      await expect(
        insert({ ...valid(), processed_at: new Date().toISOString() }),
      ).resolves.toMatchObject({ error: { code: '23514' } });
      await expect(
        insert({ ...valid(), uploaded_at: new Date().toISOString() }),
      ).resolves.toMatchObject({ error: { code: '23514' } });
      await expect(countMedia(event.id)).resolves.toBe(0);
    });

    it('blocks deleting an account that has photos (Ukasha, S-12 api build)', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      started(await media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS));

      const deleted = await admin.auth.admin.deleteUser(a.id);
      expect(deleted.error).not.toBeNull();
      const still = await admin.auth.admin.getUserById(a.id);
      expect(still.data.user?.id).toBe(a.id);
      // The event's delete in afterAll removes the row, and the account goes after it.
    });

    it('shows the publishable key and a signed-in uploader no media rows, and lets neither write or call the functions', async () => {
      const a = await createNamedUser();
      const { event, mehndi } = await eventWithSchedule(a.id);
      const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
      started(await media.start(upload, UPLOAD_LIMITS));
      const before = await mediaRow(upload.mediaId);
      const clients = [
        anon,
        // The row's own uploader, who still reads and writes nothing directly (root invariant 14).
        await signedInClient(a),
      ];

      for (const client of clients) {
        const read = await client.from('media').select('id').eq('event_id', event.id);
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        const write = await client
          .from('media')
          .update({ processed_at: new Date().toISOString() })
          .eq('id', upload.mediaId);
        expect(write.error).not.toBeNull();
        const insert = await client.from('media').insert({ ...upload, id: randomUUID() });
        expect(insert.error).not.toBeNull();
        const start = await client.rpc(
          'start_upload',
          startUploadParams(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS),
        );
        expect(start.error).not.toBeNull();
        const complete = await client.rpc('complete_upload', {
          p_media_id: upload.mediaId,
          p_user_id: a.id,
          p_size_bytes: 10,
        });
        expect(complete.error).not.toBeNull();
      }

      await expect(mediaRow(upload.mediaId)).resolves.toEqual(before);
      await expect(countMedia(event.id)).resolves.toBe(1);
    });
  });

  describe('media SELECT policy and list_album (S-13)', () => {
    const albumStore = createAlbumStore(db);
    const subEvents = createSubEventStore(db);

    async function eventWithSchedule(adminId: string) {
      const event = await createdEvent(adminId);
      const schedule = (await subEvents.schedule(event.id)) ?? [];
      const found = schedule[0];
      if (!found) throw new Error('no sub-event found');
      return { event, subEventId: found.id };
    }

    it('enforces active_event_role and the media SELECT policy for Realtime across roles and statuses', async () => {
      const [a, g, p, pen, blk, rem, out] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
        createNamedUser('Pending'),
        createNamedUser('Blocked'),
        createNamedUser('Removed'),
        createNamedUser('Outsider'),
      ]);

      const { event, subEventId } = await eventWithSchedule(a.id);

      // Set up memberships
      await admin.from('membership').insert([
        { event_id: event.id, user_id: g.id, role: 'guest', status: 'active' },
        { event_id: event.id, user_id: p.id, role: 'photographer', status: 'active' },
        { event_id: event.id, user_id: pen.id, role: 'guest', status: 'pending' },
        { event_id: event.id, user_id: blk.id, role: 'guest', status: 'blocked' },
        { event_id: event.id, user_id: rem.id, role: 'guest', status: 'removed' },
      ]);

      // Insert media rows:
      // 1. Unfinished row (uploaded_at is null) - visible to NO ONE
      const unfinishedId = randomUUID();
      // 2. Admin's own uploaded but unprocessed row
      const adminUnprocessedId = randomUUID();
      // 3. Guest's own uploaded but unprocessed row
      const guestUnprocessedId = randomUUID();
      // 4. Admin's published row
      const adminPublishedId = randomUUID();
      // 5. Photographer's published row
      const photoPublishedId = randomUUID();
      // 6. Published row that is soft-deleted
      const softDeletedId = randomUUID();

      const now = new Date().toISOString();
      const seeded = await admin.from('media').insert([
        {
          id: unfinishedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: 'a'.repeat(64),
          size_bytes: null,
          upload_key: `${unfinishedId}/upload.jpg`,
          upload_thumb_key: `${unfinishedId}/upload_thumb.webp`,
          public_key: null,
          public_thumb_key: null,
          variant_version: 0,
          uploaded_at: null,
          processed_at: null,
          deleted_at: null,
        },
        {
          id: adminUnprocessedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: 'b'.repeat(64),
          size_bytes: 100,
          upload_key: `${adminUnprocessedId}/upload.jpg`,
          upload_thumb_key: `${adminUnprocessedId}/upload_thumb.webp`,
          public_key: null,
          public_thumb_key: null,
          variant_version: 0,
          uploaded_at: now,
          processed_at: null,
          deleted_at: null,
        },
        {
          id: guestUnprocessedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: g.id,
          uploader_role_at_upload: 'guest',
          captured_at: now,
          content_hash: 'c'.repeat(64),
          size_bytes: 100,
          upload_key: `${guestUnprocessedId}/upload.jpg`,
          upload_thumb_key: `${guestUnprocessedId}/upload_thumb.webp`,
          public_key: null,
          public_thumb_key: null,
          variant_version: 0,
          uploaded_at: now,
          processed_at: null,
          deleted_at: null,
        },
        {
          id: adminPublishedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: 'd'.repeat(64),
          size_bytes: 100,
          upload_key: `${adminPublishedId}/upload.jpg`,
          upload_thumb_key: `${adminPublishedId}/upload_thumb.webp`,
          public_key: `${adminPublishedId}/upload.jpg`,
          public_thumb_key: `${adminPublishedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
          variant_version: 1,
          uploaded_at: now,
          processed_at: now,
          deleted_at: null,
        },
        {
          id: photoPublishedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: p.id,
          uploader_role_at_upload: 'photographer',
          captured_at: now,
          content_hash: 'e'.repeat(64),
          size_bytes: 100,
          upload_key: `${photoPublishedId}/upload.jpg`,
          upload_thumb_key: `${photoPublishedId}/upload_thumb.webp`,
          public_key: `${photoPublishedId}/upload.jpg`,
          public_thumb_key: `${photoPublishedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
          variant_version: 1,
          uploaded_at: now,
          processed_at: now,
          deleted_at: null,
        },
        {
          id: softDeletedId,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: 'f'.repeat(64),
          size_bytes: 100,
          upload_key: `${softDeletedId}/upload.jpg`,
          upload_thumb_key: `${softDeletedId}/upload_thumb.webp`,
          public_key: `${softDeletedId}/upload.jpg`,
          public_thumb_key: `${softDeletedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
          variant_version: 1,
          uploaded_at: now,
          processed_at: now,
          deleted_at: now,
        },
      ]);
      expect(seeded.error).toBeNull();

      // Non-member, pending, blocked, removed, outsider: receive NOTHING (empty array)
      for (const user of [pen, blk, rem, out]) {
        const client = await signedInClient(user);
        const res = await client.from('media').select('id').eq('event_id', event.id);
        expect(res.error).toBeNull();
        expect(res.data).toEqual([]);
      }

      // Guest sees:
      // - guestUnprocessedId (their own unprocessed row)
      // - adminPublishedId (published row)
      // - photoPublishedId (published row)
      // - softDeletedId (soft delete reaches members)
      // But NOT:
      // - unfinishedId (no uploaded_at)
      // - adminUnprocessedId (another user's unprocessed row)
      const guestClient = await signedInClient(g);
      const guestRes = await guestClient.from('media').select('id').eq('event_id', event.id);
      expect(guestRes.error).toBeNull();
      const guestIds = new Set(guestRes.data!.map((r: { id: string }) => r.id));
      expect(guestIds.has(guestUnprocessedId)).toBe(true);
      expect(guestIds.has(adminPublishedId)).toBe(true);
      expect(guestIds.has(photoPublishedId)).toBe(true);
      expect(guestIds.has(softDeletedId)).toBe(true);
      expect(guestIds.has(unfinishedId)).toBe(false);
      expect(guestIds.has(adminUnprocessedId)).toBe(false);

      // Photographer sees ONLY their own uploads:
      // - photoPublishedId
      // But NOT adminPublishedId, guestUnprocessedId, softDeletedId, etc.
      const photoClient = await signedInClient(p);
      const photoRes = await photoClient.from('media').select('id').eq('event_id', event.id);
      expect(photoRes.error).toBeNull();
      expect(photoRes.data!.map((r: { id: string }) => r.id)).toEqual([photoPublishedId]);

      // Admin sees:
      // - adminUnprocessedId (own unprocessed)
      // - adminPublishedId
      // - photoPublishedId
      // - softDeletedId
      // But NOT unfinishedId or guestUnprocessedId
      const adminClient = await signedInClient(a);
      const adminRes = await adminClient.from('media').select('id').eq('event_id', event.id);
      expect(adminRes.error).toBeNull();
      const adminIds = new Set(adminRes.data!.map((r: { id: string }) => r.id));
      expect(adminIds.has(adminUnprocessedId)).toBe(true);
      expect(adminIds.has(adminPublishedId)).toBe(true);
      expect(adminIds.has(photoPublishedId)).toBe(true);
      expect(adminIds.has(softDeletedId)).toBe(true);
      expect(adminIds.has(unfinishedId)).toBe(false);
      expect(adminIds.has(guestUnprocessedId)).toBe(false);
    });

    it('protects list_album and list_uploaders from publishable key and authenticated clients', async () => {
      const a = await createNamedUser('Admin');
      const event = await createdEvent(a.id);
      const clients = [anon, await signedInClient(a)];

      for (const client of clients) {
        const resAlbum = await client.rpc('list_album', { p_event_id: event.id });
        expect(resAlbum.error).not.toBeNull();
        const resUploaders = await client.rpc('list_uploaders', { p_event_id: event.id });
        expect(resUploaders.error).not.toBeNull();
      }
    });

    it('executes list_album and list_uploaders via the service role', async () => {
      const a = await createNamedUser('Admin');
      const event = await createdEvent(a.id);
      const albumResult = await albumStore.query(event.id, { viewerId: a.id, limit: 50 });
      expect(albumResult.media).toEqual([]);
      expect(albumResult.sectionCounts).toEqual([]);
      const uploadersResult = await albumStore.uploaders(event.id);
      expect(uploadersResult).toEqual([]);
    });

    // The album query against real rows (hb §11.3, D-55, D-148). Pages are read through the
    // service, so the cursor goes out and back the way the app sends it.
    it('pages every published row once, in section order, newest capture first, and nothing else', async () => {
      const [a, g] = await Promise.all([createNamedUser('Admin'), createNamedUser('Guest')]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      const schedule = (await subEvents.schedule(event.id)) ?? [];
      const mehndi = schedule.find((sub) => sub.name === 'Mehndi')!.id;
      const baraat = schedule.find((sub) => sub.name === 'Baraat')!.id;
      const other = await createdEvent(a.id);
      const otherSchedule = (await subEvents.schedule(other.id)) ?? [];

      const minute = (base: number, n: number) => new Date(base + n * 60_000).toISOString();
      // Microseconds, as now() writes a capture time when pre-flight has none (D-98).
      const micro = (base: number, n: number, digits: string) =>
        `${new Date(base + n * 60_000).toISOString().slice(0, 19)}.${digits}+00:00`;

      interface Seed {
        id: string;
        eventId: string;
        subEventId: string;
        uploader: string;
        capturedAt: string;
        uploaded: boolean;
        processed: boolean;
        deleted: boolean;
        version: number;
      }
      const seed = (fields: Partial<Seed> & Pick<Seed, 'subEventId' | 'capturedAt'>): Seed => ({
        id: randomUUID(),
        eventId: event.id,
        uploader: a.id,
        uploaded: true,
        processed: true,
        deleted: false,
        version: 1,
        ...fields,
      });

      // 30 Mehndi photos, then 30 Baraat photos, so page one ends inside Baraat. Rows 50 and 51
      // overall share a millisecond, and only their microseconds order them.
      const mehndiRows = Array.from({ length: 30 }, (_, k) =>
        seed({
          subEventId: mehndi,
          capturedAt: minute(T0, 60 - k),
          uploader: k % 3 ? a.id : g.id,
        }),
      );
      const baraatBase = T0 + 25 * HOUR;
      const baraatRows = Array.from({ length: 30 }, (_, k) =>
        seed({
          subEventId: baraat,
          capturedAt:
            k === 19
              ? micro(baraatBase, 10, '123456')
              : k === 20
                ? micro(baraatBase, 10, '123200')
                : minute(baraatBase, 29 - k),
          version: k === 0 ? 2 : 1,
        }),
      );
      const hidden = [
        seed({ subEventId: mehndi, capturedAt: minute(T0, 90), processed: false }),
        seed({
          subEventId: mehndi,
          capturedAt: minute(T0, 91),
          uploaded: false,
          processed: false,
        }),
        seed({ subEventId: baraat, capturedAt: minute(baraatBase, 90), deleted: true }),
        seed({
          eventId: other.id,
          subEventId: otherSchedule[0]!.id,
          capturedAt: minute(T0, 92),
        }),
      ];

      const now = new Date().toISOString();
      const inserted = await admin.from('media').insert(
        [...mehndiRows, ...baraatRows, ...hidden].map((row) => ({
          id: row.id,
          event_id: row.eventId,
          sub_event_id: row.subEventId,
          uploader_user_id: row.uploader,
          uploader_role_at_upload: row.uploader === a.id ? 'admin' : 'guest',
          captured_at: row.capturedAt,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: row.uploaded ? 100 : null,
          upload_key: `${row.id}/upload.jpg`,
          upload_thumb_key: `${row.id}/upload_thumb.webp`,
          public_key: row.processed ? `${row.id}/upload.jpg` : null,
          public_thumb_key: row.processed
            ? `${row.id}/public_thumb_v${row.version}_a1b2c3d4e5f6.webp`
            : null,
          uploaded_at: row.uploaded ? now : null,
          processed_at: row.processed ? now : null,
          deleted_at: row.deleted ? now : null,
          variant_version: row.processed ? row.version : 0,
          width: row.processed ? 1200 : null,
          height: row.processed ? 800 : null,
        })),
      );
      expect(inserted.error).toBeNull();

      const pages = [];
      let cursor: string | undefined;
      do {
        const page = await listAlbum(store, albumStore, event.id, g.id, { cursor });
        pages.push(page);
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined && pages.length < 5);

      expect(pages.map((page) => page.media.length)).toEqual([50, 10]);
      expect(pages[0]!.sectionCounts).toEqual([
        { subEventId: mehndi, count: 30 },
        { subEventId: baraat, count: 30 },
      ]);
      expect(pages[1]!.sectionCounts).toBeNull();
      const served = pages.flatMap((page) => page.media);
      // Within a section the rows were seeded newest first, so the seed order is the album order.
      expect(served.map((item) => item.id)).toEqual(
        [...mehndiRows, ...baraatRows].map((r) => r.id),
      );
      expect(served.find((item) => item.id === baraatRows[0]!.id)?.variantVersion).toBe(2);
      // D-179: list_album joins profile for uploader identity on every item.
      expect(served.find((item) => item.id === mehndiRows[0]!.id)).toMatchObject({
        uploaderUserId: g.id,
        uploaderName: 'Guest',
      });
      expect(served.find((item) => item.id === mehndiRows[1]!.id)).toMatchObject({
        uploaderUserId: a.id,
        uploaderName: 'Admin',
      });

      const guestInMehndi = await listAlbum(store, albumStore, event.id, g.id, {
        uploaderId: g.id,
        subEventId: mehndi,
      });
      expect(guestInMehndi.media.map((item) => item.id)).toEqual(
        mehndiRows.filter((row) => row.uploader === g.id).map((row) => row.id),
      );
      expect(guestInMehndi.sectionCounts).toEqual([{ subEventId: mehndi, count: 10 }]);
    });
  });

  describe('S-22 delete_media, photo_flag, flag_photo and media detail (D-130, D-160, D-179)', () => {
    const subEvents = createSubEventStore(db);
    const media = createMediaStore(db);
    const photoFlags = createPhotoFlagStore(db);

    class Rollback extends Error {}

    async function seedPhoto(
      eventId: string,
      subEventId: string,
      uploader: string,
      role: 'admin' | 'guest' | 'photographer',
      { uploaded = true, processed = true, contentHash = randomBytes(32).toString('hex') } = {},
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
        content_hash: contentHash,
        size_bytes: uploaded ? 100 : null,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: uploaded ? now : null,
        public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
        public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
        variant_version: processed ? 1 : 0,
        processed_at: processed ? now : null,
      });
      expect(result.error).toBeNull();
      return id;
    }

    async function fixture() {
      const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
        createNamedUser('S22 Admin'),
        createNamedUser('S22 Guest'),
        createNamedUser('S22 Other Guest'),
        createNamedUser('S22 Photographer'),
        createNamedUser('S22 Pending'),
        createNamedUser('S22 Blocked'),
        createNamedUser('S22 Removed'),
        createNamedUser('S22 Outsider'),
      ]);
      const event = await createdEvent(a.id);
      await createdEvent(out.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, g2.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, pen.id, 'guest', 'pending');
      await addMember(event.id, blk.id, 'guest', 'blocked');
      await addMember(event.id, rem.id, 'guest', 'removed');
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
      if (subEventId === undefined) throw new Error('no sub-event found');
      const photo = await seedPhoto(event.id, subEventId, g.id, 'guest');
      return { a, g, g2, p, pen, blk, rem, out, event, subEventId, photo };
    }

    async function deleteMessagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
      const rows = await sql`
        select msg_id from pgmq.q_jobs
        where message->>'job' = 'media_delete' and message->>'media_id' = ${mediaId}
        union all
        select msg_id from pgmq.a_jobs
        where message->>'job' = 'media_delete' and message->>'media_id' = ${mediaId}`;
      return rows.length;
    }

    async function rolledBack(body: (tx: postgres.TransactionSql) => Promise<void>) {
      try {
        await owner.begin(async (tx) => {
          await body(tx);
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
    }

    async function callDeleteInTx(tx: postgres.TransactionSql, mediaId: string, userId: string) {
      await tx`set local role service_role`;
      try {
        const [row] = await tx`
          select * from public.delete_media(p_media_id => ${mediaId}, p_user_id => ${userId})`;
        if (row === undefined) throw new Error('delete_media returned no row');
        return row as { outcome: string; deleted_at: string | null; message_id: number | null };
      } finally {
        await tx`reset role`;
      }
    }

    const PUBLIC_HASH = '1QcSHQRnh493V4dIh4eXh1h4kJUI';
    const SUBJECT_HASH = '3OcRJYB4d3h/iIeHeEh3eIhw+j2w';

    it('S-55: empties public_thumbhash when a photo is deleted, and only then (D-130)', async () => {
      const f = await fixture();
      const hash = async (tx: postgres.TransactionSql) => {
        const [row] = await tx`
          select public_thumbhash from public.media where id = ${f.photo}`;
        return row?.public_thumbhash as unknown;
      };
      await rolledBack(async (tx) => {
        await tx`update public.media set public_thumbhash = ${PUBLIC_HASH} where id = ${f.photo}`;
        // A refused delete changes nothing.
        await expect(callDeleteInTx(tx, f.photo, f.g2.id)).resolves.toMatchObject({
          outcome: 'not_uploader',
        });
        expect(await hash(tx)).toBe(PUBLIC_HASH);
        await expect(callDeleteInTx(tx, f.photo, f.g.id)).resolves.toMatchObject({
          outcome: 'deleted',
        });
        expect(await hash(tx)).toBeNull();
      });
    });

    it('S-55: stores only base64 thumbhashes of 24 to 32 characters, and shows a subject hash to no phone (D-57, invariant 14)', async () => {
      const f = await fixture();
      const subject = await admin
        .from('subject')
        .insert({ user_id: f.g2.id })
        .select('id')
        .single();
      expect(subject.error).toBeNull();
      const subjectId = String(subject.data?.id);
      const own = await admin.from('dnp_subject').insert({
        media_id: f.photo,
        subject_id: subjectId,
        variant_key: `${f.photo}/${subjectId}_v1_a1b2c3d4e5f6.jpg`,
        variant_thumb_key: `${f.photo}/${subjectId}_thumb_v1_a1b2c3d4e5f6.webp`,
        variant_thumbhash: SUBJECT_HASH,
      });
      expect(own.error).toBeNull();

      for (const bad of [
        '',
        PUBLIC_HASH.slice(0, 20),
        PUBLIC_HASH.slice(0, 27),
        `${PUBLIC_HASH}${PUBLIC_HASH}`,
        `${PUBLIC_HASH.slice(0, 24)}-_-_`,
        `${PUBLIC_HASH.slice(0, 27)}\n`,
      ]) {
        const onMedia = await admin
          .from('media')
          .update({ public_thumbhash: bad })
          .eq('id', f.photo);
        expect(onMedia.error?.code).toBe('23514');
        const onSubject = await admin
          .from('dnp_subject')
          .update({ variant_thumbhash: bad })
          .eq('media_id', f.photo);
        expect(onSubject.error?.code).toBe('23514');
      }
      const good = await admin
        .from('media')
        .update({ public_thumbhash: PUBLIC_HASH })
        .eq('id', f.photo);
      expect(good.error).toBeNull();

      // The subject, another member, the Admin and a signed-out phone all read no row.
      for (const user of [f.g2, f.g, f.a]) {
        const client = await signedInClient(user);
        const read = await client.from('dnp_subject').select('variant_thumbhash');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
      }
      const signedOut = await anon.from('dnp_subject').select('variant_thumbhash');
      expect(signedOut.data ?? []).toEqual([]);
      const stored = await admin
        .from('dnp_subject')
        .select('variant_thumbhash')
        .eq('media_id', f.photo);
      expect(stored.data).toEqual([{ variant_thumbhash: SUBJECT_HASH }]);
    });

    it('shows photo_flag to neither anon nor signed-in clients and blocks direct writes and RPCs', async () => {
      const f = await fixture();
      const seeded = await admin
        .from('photo_flag')
        .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
      expect(seeded.error).toBeNull();

      const guest = await signedInClient(f.g);
      const adminClient = await signedInClient(f.a);
      for (const client of [anon, guest, adminClient]) {
        const read = await client.from('photo_flag').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        const ins = await client
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id });
        expect(ins.error).not.toBeNull();
        await client.from('photo_flag').update({ state: 'kept' }).eq('media_id', f.photo);
        await client.from('photo_flag').delete().eq('media_id', f.photo);
        const rpcFlag = await client.rpc('flag_photo', {
          p_media_id: f.photo,
          p_user_id: f.g2.id,
        });
        expect(rpcFlag.error).not.toBeNull();
        const rpcDel = await client.rpc('delete_media', {
          p_media_id: f.photo,
          p_user_id: f.g.id,
        });
        expect(rpcDel.error).not.toBeNull();
      }

      // Check constraint refuses invalid states, and unique constraint refuses duplicate rows.
      const badState = await admin
        .from('photo_flag')
        .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id, state: 'deleted' });
      expect(badState.error?.code).toBe('23514');
      const dup = await admin
        .from('photo_flag')
        .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
      expect(dup.error?.code).toBe('23505');

      const remaining = await admin.from('photo_flag').select('state').eq('media_id', f.photo);
      expect(remaining.data).toEqual([{ state: 'open' }]);
      expect(await deleteMessagesFor(owner, f.photo)).toBe(0);
    });

    it('enforces flag_photo access order, role checks, idempotency, and kept preservation', async () => {
      const f = await fixture();
      const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
        processed: false,
      });
      const deleted = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
      await admin.from('media').update({ deleted_at: new Date().toISOString() }).eq('id', deleted);

      // 404 for unknown, unprocessed, deleted photo.
      for (const id of [randomUUID(), unprocessed, deleted]) {
        await expect(photoFlags.flag(id, f.g.id)).resolves.toEqual({ outcome: 'not_found' });
      }
      // 403 not_member for non-active members.
      for (const user of [f.pen, f.blk, f.rem, f.out]) {
        await expect(photoFlags.flag(f.photo, user.id)).resolves.toEqual({
          outcome: 'not_member',
        });
      }
      // 403 wrong_role for Admin and Photographer.
      for (const user of [f.a, f.p]) {
        await expect(photoFlags.flag(f.photo, user.id)).resolves.toEqual({
          outcome: 'wrong_role',
        });
      }

      // Allowed while album is closed (default on createdEvent) and while archived.
      await admin
        .from('event')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', f.event.id);
      await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({ outcome: 'flagged' });
      await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'already_flagged',
      });

      // Kept flag stays kept on repeat.
      await admin
        .from('photo_flag')
        .update({ state: 'kept' })
        .eq('media_id', f.photo)
        .eq('flagged_by_user_id', f.g.id);
      await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'already_flagged',
      });
      const afterKept = await admin
        .from('photo_flag')
        .select('state')
        .eq('media_id', f.photo)
        .eq('flagged_by_user_id', f.g.id)
        .single();
      expect(afterKept.data).toEqual({ state: 'kept' });

      // Soft-deleted event answers not_found.
      await admin
        .from('event')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', f.event.id);
      await expect(photoFlags.flag(f.photo, f.g2.id)).resolves.toEqual({
        outcome: 'not_found',
      });
    });

    it('enforces delete_media authorization, unfinished-row rule, single media_delete job and re-upload after delete', async () => {
      const f = await fixture();
      const contentHash = randomBytes(32).toString('hex');
      const finished = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
        contentHash,
      });
      const unfinished = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
        uploaded: false,
        processed: false,
      });

      // Rolled-back transaction checks every refusal and verifies exactly one media_delete job
      // without leaving messages for the dev worker.
      await rolledBack(async (tx) => {
        await expect(callDeleteInTx(tx, randomUUID(), f.g.id)).resolves.toMatchObject({
          outcome: 'not_found',
          message_id: null,
        });
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(callDeleteInTx(tx, finished, user.id)).resolves.toMatchObject({
            outcome: 'not_member',
            message_id: null,
          });
        }
        // Admin gets not_found on another user's unfinished row; other Guest/Photographer get not_uploader.
        await expect(callDeleteInTx(tx, unfinished, f.a.id)).resolves.toMatchObject({
          outcome: 'not_found',
          message_id: null,
        });
        await expect(callDeleteInTx(tx, finished, f.g2.id)).resolves.toMatchObject({
          outcome: 'not_uploader',
          message_id: null,
        });
        await expect(callDeleteInTx(tx, finished, f.p.id)).resolves.toMatchObject({
          outcome: 'not_uploader',
          message_id: null,
        });
        expect(await deleteMessagesFor(tx, finished)).toBe(0);

        // First delete by uploader sets deleted_at and sends exactly one media_delete message.
        const first = await callDeleteInTx(tx, finished, f.g.id);
        expect(first.outcome).toBe('deleted');
        expect(first.deleted_at).not.toBeNull();
        expect(first.message_id).not.toBeNull();
        expect(await deleteMessagesFor(tx, finished)).toBe(1);

        // Repeat by uploader and by Admin returns the same deleted_at with no second message.
        const byUploaderAgain = await callDeleteInTx(tx, finished, f.g.id);
        expect(byUploaderAgain).toEqual({
          outcome: 'deleted',
          deleted_at: first.deleted_at,
          message_id: null,
        });
        const byAdminAgain = await callDeleteInTx(tx, finished, f.a.id);
        expect(byAdminAgain).toEqual({
          outcome: 'deleted',
          deleted_at: first.deleted_at,
          message_id: null,
        });
        expect(await deleteMessagesFor(tx, finished)).toBe(1);

        // Other active members still get not_uploader after deletion.
        await expect(callDeleteInTx(tx, finished, f.g2.id)).resolves.toMatchObject({
          outcome: 'not_uploader',
          message_id: null,
        });
        await expect(callDeleteInTx(tx, finished, f.p.id)).resolves.toMatchObject({
          outcome: 'not_uploader',
          message_id: null,
        });

        // Uploader may soft-delete their own unfinished row.
        const delUnfinished = await callDeleteInTx(tx, unfinished, f.g.id);
        expect(delUnfinished.outcome).toBe('deleted');
        expect(delUnfinished.message_id).not.toBeNull();
        expect(await deleteMessagesFor(tx, unfinished)).toBe(1);

        // Soft-deleted event answers not_found even for authorized deleters.
        await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
        await expect(callDeleteInTx(tx, finished, f.g.id)).resolves.toMatchObject({
          outcome: 'not_found',
          message_id: null,
        });
      });

      // Re-upload of the same bytes succeeds after delete_media (D-130) through the real store,
      // and clean up the queued media_delete job afterwards.
      await admin
        .from('event')
        .update({ archived_at: new Date().toISOString() })
        .eq('id', f.event.id);
      const removed = await media.remove(finished, f.a.id);
      expect(removed).toEqual({
        outcome: 'deleted',
        deletedAt: expect.any(String),
        messageId: expect.any(Number),
      });
      await owner`
        select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
        where message->>'job' = 'media_delete' and message->>'media_id' = ${finished}`;

      const reuploadId = randomUUID();
      const keys = uploadKeys(reuploadId);
      const started = await media.start(
        {
          mediaId: reuploadId,
          eventId: f.event.id,
          subEventId: f.subEventId,
          userId: f.a.id,
          role: 'admin',
          contentHash,
          capturedAt: new Date().toISOString(),
          uploadKey: keys.photo,
          uploadThumbKey: keys.thumbnail,
        },
        UPLOAD_LIMITS,
      );
      expect(started).toMatchObject({ outcome: 'created', mediaId: reuploadId });
      const completed = await media.complete(reuploadId, f.a.id, 1234);
      expect(completed).toEqual({ outcome: 'completed', messageId: expect.any(Number) });
      await owner`
        select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
        where message->>'job' = 'face_process' and message->>'media_id' = ${reuploadId}`;
    });

    it('computes viewer-scoped media.detail booleans against real dnp_subject, manual_blur_region and photo_flag', async () => {
      const f = await fixture();
      const subjects = await owner<{ id: string; user_id: string }[]>`
        insert into public.subject (user_id) values (${f.g.id}), (${f.g2.id})
        on conflict (user_id) do update set user_id = excluded.user_id
        returning id, user_id`;
      const gSubject = subjects.find((s) => s.user_id === f.g.id)!.id;
      const g2Subject = subjects.find((s) => s.user_id === f.g2.id)!.id;

      // Sole DNP subject: false for f.g, true for f.g2 and f.a.
      await owner`
        insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
        values (
          ${f.photo}, ${gSubject},
          ${`${f.photo}/${gSubject}_v1_a1b2c3d4e5f6.jpg`},
          ${`${f.photo}/${gSubject}_thumb_v1_a1b2c3d4e5f6.webp`}
        )`;
      await expect(media.detail(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'active',
        role: 'guest',
        detail: { hasPrivacyBlur: false, hasManualBlur: false, flaggedByMe: false },
      });
      await expect(media.detail(f.photo, f.g2.id)).resolves.toEqual({
        outcome: 'active',
        role: 'guest',
        detail: { hasPrivacyBlur: true, hasManualBlur: false, flaggedByMe: false },
      });

      // Second DNP subject + manual blur region + kept flag by f.g.
      await owner`
        insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
        values (
          ${f.photo}, ${g2Subject},
          ${`${f.photo}/${g2Subject}_v1_a1b2c3d4e5f6.jpg`},
          ${`${f.photo}/${g2Subject}_thumb_v1_a1b2c3d4e5f6.webp`}
        )`;
      await admin.from('manual_blur_region').insert({
        id: randomUUID(),
        media_id: f.photo,
        drawn_by_user_id: f.a.id,
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.2,
      });
      await admin
        .from('photo_flag')
        .insert({ media_id: f.photo, flagged_by_user_id: f.g.id, state: 'kept' });

      await expect(media.detail(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'active',
        role: 'guest',
        detail: { hasPrivacyBlur: true, hasManualBlur: true, flaggedByMe: true },
      });
      await expect(media.detail(f.photo, f.a.id)).resolves.toEqual({
        outcome: 'active',
        role: 'admin',
        detail: { hasPrivacyBlur: true, hasManualBlur: true, flaggedByMe: false },
      });
      await expect(media.detail(f.photo, f.p.id)).resolves.toMatchObject({
        outcome: 'active',
        role: 'photographer',
      });
      for (const user of [f.pen, f.blk, f.rem, f.out]) {
        await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_member' });
      }
      await expect(media.detail(randomUUID(), f.g.id)).resolves.toEqual({ outcome: 'not_found' });
    });

    it('counts face.dnp_shared toward media.detail hasPrivacyBlur for every viewer, sole subject included (D-212)', async () => {
      const f = await fixture();
      const subjects = await owner<{ id: string; user_id: string }[]>`
        insert into public.subject (user_id) values (${f.g.id})
        on conflict (user_id) do update set user_id = excluded.user_id
        returning id, user_id`;
      const gSubject = subjects[0]!.id;

      // Sole DNP subject with no shared face: false for f.g, true for others.
      await owner`
        insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
        values (
          ${f.photo}, ${gSubject},
          ${`${f.photo}/${gSubject}_v1_a1b2c3d4e5f6.jpg`},
          ${`${f.photo}/${gSubject}_thumb_v1_a1b2c3d4e5f6.webp`}
        )`;
      await expect(media.detail(f.photo, f.g.id)).resolves.toMatchObject({
        outcome: 'active',
        detail: { hasPrivacyBlur: false },
      });

      // Adding a dnp_shared face makes hasPrivacyBlur true for f.g too, and even with no
      // dnp_subject rows at all every viewer sees hasPrivacyBlur true.
      await owner`
        insert into public.face
          (media_id, x, y, width, height, embedding, matched_subject_id, similarity, dnp_shared)
        values (
          ${f.photo}, 0.2, 0.2, 0.1, 0.1,
          array_fill(0.01::real, array[512])::extensions.vector,
          ${gSubject}, 0.9, true
        )`;
      for (const viewer of [f.g.id, f.g2.id, f.a.id]) {
        await expect(media.detail(f.photo, viewer)).resolves.toMatchObject({
          outcome: 'active',
          detail: { hasPrivacyBlur: true },
        });
      }

      await owner`delete from public.dnp_subject where media_id = ${f.photo}`;
      for (const viewer of [f.g.id, f.g2.id, f.a.id]) {
        await expect(media.detail(f.photo, viewer)).resolves.toMatchObject({
          outcome: 'active',
          detail: { hasPrivacyBlur: true },
        });
      }
    });

    // GET /media/{mediaId} is a read in D-184's window, and DELETE /media/{mediaId} a write that
    // stays refused (D-185).
    it('reads a deleted event photo for its Admin and Guests for 14 days, and deletes it for nobody', async () => {
      const f = await fixture();
      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, -HOUR) })
        .eq('id', f.event.id);
      await expect(media.detail(f.photo, f.g.id)).resolves.toMatchObject({
        outcome: 'active',
        role: 'guest',
      });
      await expect(media.detail(f.photo, f.a.id)).resolves.toMatchObject({
        outcome: 'active',
        role: 'admin',
      });
      for (const user of [f.p, f.pen, f.blk, f.rem, f.out]) {
        await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_found' });
      }
      for (const user of [f.g, f.a]) {
        await expect(media.remove(f.photo, user.id)).resolves.toMatchObject({
          outcome: 'not_found',
        });
      }
      const row = await admin.from('media').select('deleted_at').eq('id', f.photo).single();
      expect(row.data).toEqual({ deleted_at: null });
      expect(await deleteMessagesFor(owner, f.photo)).toBe(0);

      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', f.event.id);
      for (const user of [f.g, f.a]) {
        await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_found' });
      }
    });
  });
}
