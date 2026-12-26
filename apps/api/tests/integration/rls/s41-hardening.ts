// S-41 RLS, privilege hardening, cover blur, QR future cap, concurrency, sweep, and retention tests.
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';

import { VERIFICATION_RADIUS_DEFAULT_M } from '@momentlens/shared-types';

import { createSql } from '../../../src/db/sql';
import { uploadKeys } from '../../../src/lib/keys';
import { createEventStore } from '../../../src/services/events';
import { createInviteStore } from '../../../src/services/invites';
import { createMediaStore, UPLOAD_LIMITS } from '../../../src/services/media';
import { createMediaImagesStore } from '../../../src/services/media-images';
import { createReferenceStore } from '../../../src/services/references';
import { createSubEventStore } from '../../../src/services/sub-events';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

export function registerS41HardeningRlsTests(ctx: RlsEventHarness): void {
  const { project, db, owner, admin, createNamedUser, HOUR, request, createdEvent, addMember } =
    ctx;

  describe('S-41: DB hardening, cover blur, QR future cap, concurrency, sweep and retention (D-213)', () => {
    const subEvents = createSubEventStore(db);
    const references = createReferenceStore(db);
    const events = createEventStore(db);
    const media = createMediaStore(db);
    const ATTEMPT = 'a1b2c3d4e5f6';

    it('revokes anon/authenticated write privileges on manual_blur_region, health_check, and any newly created table (backlog #31, invariant 14)', async () => {
      for (const table of ['public.manual_blur_region', 'public.health_check']) {
        for (const role of ['anon', 'authenticated']) {
          const [priv] = await owner`
            select
              has_table_privilege(${role}, ${table}, 'insert') as ins,
              has_table_privilege(${role}, ${table}, 'update') as upd,
              has_table_privilege(${role}, ${table}, 'delete') as del,
              has_table_privilege(${role}, ${table}, 'truncate') as trn`;
          expect(priv).toEqual({ ins: false, upd: false, del: false, trn: false });
        }
      }

      // Verify ALTER DEFAULT PRIVILEGES keeps a newly created public table closed to app roles.
      class Rollback extends Error {}
      let freshPrivs: Record<string, unknown> | undefined;
      await owner
        .begin(async (tx) => {
          await tx`create table public.s41_default_priv_probe (id integer primary key)`;
          const [row] = await tx`
            select
              has_table_privilege('anon', 'public.s41_default_priv_probe', 'select') as anon_sel,
              has_table_privilege('anon', 'public.s41_default_priv_probe', 'insert') as anon_ins,
              has_table_privilege('authenticated', 'public.s41_default_priv_probe', 'select') as auth_sel,
              has_table_privilege('authenticated', 'public.s41_default_priv_probe', 'insert') as auth_ins`;
          await tx`create function public.s41_default_priv_probe_fn() returns int language sql as 'select 1'`;
          const [fn] = await tx`
            select
              has_function_privilege('anon', 'public.s41_default_priv_probe_fn()', 'execute') as anon_exec,
              has_function_privilege('authenticated', 'public.s41_default_priv_probe_fn()', 'execute') as auth_exec`;
          freshPrivs = { ...row, ...fn };
          throw new Rollback();
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) throw error;
        });
      expect(freshPrivs).toEqual({
        anon_sel: false,
        anon_ins: false,
        auth_sel: false,
        auth_ins: false,
        anon_exec: false,
        auth_exec: false,
      });
    });

    it('revokes pg_net usage from momentlens_api when the net schema is present (backlog #31)', async () => {
      const [netSchema] = await owner`
        select 1 as present from pg_catalog.pg_namespace where nspname = 'net'`;
      if (netSchema === undefined) return;
      const [priv] = await owner`
        select
          has_schema_privilege('momentlens_api', 'net', 'usage') as api_net,
          has_schema_privilege('service_role', 'net', 'usage') as srv_net`;
      expect(priv).toEqual({ api_net: false, srv_net: false });
      await expect(db`select net.http_post(url => 'http://127.0.0.1:1')`).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('indexes the three foreign keys and deleted_at for retention (backlog #32, #309)', async () => {
      const indexes = await owner`
        select indexname from pg_catalog.pg_indexes
        where schemaname = 'public'
          and indexname in (
            'media_uploader_user_id_idx',
            'manual_blur_region_drawn_by_user_id_idx',
            'photo_flag_flagged_by_user_id_idx',
            'event_deleted_at_idx'
          )
        order by indexname`;
      expect(indexes.map((row) => String(row.indexname))).toEqual([
        'event_deleted_at_idx',
        'manual_blur_region_drawn_by_user_id_idx',
        'media_uploader_user_id_idx',
        'photo_flag_flagged_by_user_id_idx',
      ]);
    });

    it('enforces media worker key/publish checks, dnp_subject display checks, and blur min size (#309, backlog #18)', async () => {
      const a = await createNamedUser('S41 Check Admin');
      const event = await createdEvent(a.id);
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]!.id;
      const id = randomUUID();
      const now = new Date().toISOString();
      const base = {
        id,
        event_id: event.id,
        sub_event_id: subEventId,
        uploader_user_id: a.id,
        uploader_role_at_upload: 'admin',
        captured_at: now,
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: now,
      };
      expect((await admin.from('media').insert(base)).error).toBeNull();

      // Missing attempt token, malformed display key, and processed_at without keys/version fail.
      for (const bad of [
        { public_key: `${id}/public_v1.jpg` },
        { public_thumb_key: `${id}/public_thumb_v1.webp` },
        { public_display_key: `${id}/public_display_v1.jpg` },
        { processed_at: now },
        {
          public_key: `${id}/upload.jpg`,
          public_thumb_key: `${id}/public_thumb_v1_${ATTEMPT}.webp`,
          variant_version: 0,
          processed_at: now,
        },
      ]) {
        const res = await admin.from('media').update(bad).eq('id', id);
        expect(res.error?.code).toBe('23514');
      }

      // Valid keys + display key publish cleanly.
      const published = await admin
        .from('media')
        .update({
          public_key: `${id}/public_v1_${ATTEMPT}.jpg`,
          public_thumb_key: `${id}/public_thumb_v1_${ATTEMPT}.webp`,
          public_display_key: `${id}/public_display_v1_${ATTEMPT}.jpg`,
          variant_version: 1,
          processed_at: now,
        })
        .eq('id', id);
      expect(published.error).toBeNull();

      // manual_blur_region rejects width or height below 0.01 and accepts 0.01 x 0.01.
      for (const badRect of [
        { width: 0.009, height: 0.05 },
        { width: 0.05, height: 0.009 },
      ]) {
        const res = await admin.from('manual_blur_region').insert({
          id: randomUUID(),
          media_id: id,
          drawn_by_user_id: a.id,
          x: 0.1,
          y: 0.1,
          ...badRect,
        });
        expect(res.error?.code).toBe('23514');
      }
      const minOk = await admin.from('manual_blur_region').insert({
        id: randomUUID(),
        media_id: id,
        drawn_by_user_id: a.id,
        x: 0.1,
        y: 0.1,
        width: 0.01,
        height: 0.01,
      });
      expect(minOk.error).toBeNull();
    });

    it('enqueues cover_process via set_event_cover, hides unprocessed covers, and clears deleted event activity dot (D-213)', async () => {
      const a = await createNamedUser('S41 Cover Admin');
      const event = await createdEvent(a.id);
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]!.id;
      const rawCover = `events/${event.id}/cover_${randomUUID()}.jpg`;
      const [first] = await db`
        select * from public.set_event_cover(${event.id}, ${rawCover})`;
      expect(first).toMatchObject({
        outcome: 'updated',
        cover_version: 1,
        cover_processed_at: null,
      });
      expect(first?.message_id).not.toBeNull();

      // Repeat with the same key is idempotent and sends no second message.
      const [repeat] = await db`
        select * from public.set_event_cover(${event.id}, ${rawCover})`;
      expect(repeat).toEqual({
        outcome: 'unchanged',
        cover_version: 1,
        cover_processed_at: null,
        message_id: null,
      });

      // event_settings withholds the unprocessed cover until cover_process sets cover_processed_at.
      expect((await events.settings(event.id))?.coverKey).toBeNull();
      const blurredCover = `events/${event.id}/cover_public_v1_${ATTEMPT}.jpg`;
      await admin
        .from('event')
        .update({
          cover_public_key: blurredCover,
          cover_processed_at: new Date().toISOString(),
        })
        .eq('id', event.id);
      expect((await events.settings(event.id))?.coverKey).toBe(blurredCover);

      // Published photo lights latestActivityAt while live, then becomes null on soft-delete (p6-lifecycle-02).
      const photoId = randomUUID();
      const now = new Date().toISOString();
      expect(
        (
          await admin.from('media').insert({
            id: photoId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: randomBytes(32).toString('hex'),
            size_bytes: 100,
            upload_key: `${photoId}/upload.jpg`,
            upload_thumb_key: `${photoId}/upload_thumb.webp`,
            public_key: `${photoId}/upload.jpg`,
            public_thumb_key: `${photoId}/public_thumb_v1_${ATTEMPT}.webp`,
            variant_version: 1,
            uploaded_at: now,
            processed_at: now,
          })
        ).error,
      ).toBeNull();
      const liveListed = (await events.listForMember(a.id)).find((e) => e.id === event.id);
      expect(liveListed?.latestActivityAt).not.toBeNull();

      await admin.from('event').update({ deleted_at: now }).eq('id', event.id);
      const deletedListed = (await events.listForMember(a.id)).find((e) => e.id === event.id);
      expect(deletedListed?.latestActivityAt).toBeNull();
    });

    it('refuses Venue QR scans more than 5 minutes in the future while keeping no past cutoff (fu-4-03, D-213)', async () => {
      const [a, g] = await Promise.all([
        createNamedUser('S41 QR Admin'),
        createNamedUser('S41 QR Guest'),
      ]);
      const nowMs = Date.now();
      const startsAt = new Date(nowMs - 4 * 24 * HOUR).toISOString();
      const endsAt = new Date(nowMs + 2 * HOUR).toISOString();
      const event = await createdEvent(
        a.id,
        request({
          venues: [{ name: 'Hall', lat: 31.5204, lng: 74.3587 }],
          subEvents: [
            {
              name: 'Mehndi',
              startsAt,
              endsAt,
              venueIndex: 0,
              verificationRadiusM: VERIFICATION_RADIUS_DEFAULT_M,
            },
          ],
        }),
      );
      await addMember(event.id, g.id, 'guest', 'active');
      const sub = ((await subEvents.schedule(event.id)) ?? [])[0]!;
      const [venueRow] = await owner`
        select encode(qr_secret, 'hex') as secret from public.venue where id = ${sub.venue.id}`;
      const secret = venueRow?.secret as string;

      // 6 minutes in the future is refused -> Guest stays unverified.
      const makeOffer = (recordedAt: string) => {
        const mediaId = randomUUID();
        const keys = uploadKeys(mediaId);
        return {
          mediaId,
          eventId: event.id,
          subEventId: sub.id,
          userId: g.id,
          role: 'guest' as const,
          contentHash: randomBytes(32).toString('hex'),
          capturedAt: new Date(nowMs).toISOString(),
          uploadKey: keys.photo,
          uploadThumbKey: keys.thumbnail,
          qrScans: [
            {
              subEventId: sub.id,
              venueId: sub.venue.id,
              secret,
              recordedAt,
            },
          ],
        };
      };
      const futureScan = await media.start(
        makeOffer(new Date(nowMs + 6 * 60_000).toISOString()),
        UPLOAD_LIMITS,
      );
      expect(futureScan).toEqual({ outcome: 'unverified' });

      // 3 days in the past (offline guest) succeeds with no past cutoff.
      const pastScan = await media.start(
        makeOffer(new Date(nowMs - 3 * 24 * HOUR).toISOString()),
        UPLOAD_LIMITS,
      );
      expect(pastScan.outcome).toBe('created');
    });

    it('serializes concurrent last-reference deletes and activation-vs-delete races under row locks (p5-detect-03, invariant 8)', async () => {
      const [a, g1, g2] = await Promise.all([
        createNamedUser('S41 Race Admin'),
        createNamedUser('S41 Race Guest 1'),
        createNamedUser('S41 Race Guest 2'),
      ]);
      const event = await createdEvent(a.id);
      await Promise.all([
        addMember(event.id, g1.id, 'guest', 'active'),
        addMember(event.id, g2.id, 'guest', 'active'),
      ]);

      // Helper to seed an accepted reference for user in event.
      const seedAcceptedRef = async (userId: string) => {
        const refId = randomUUID();
        const key = `users/${userId}/events/${event.id}/reference_${refId}.jpg`;
        const added = await references.add(refId, event.id, userId, key);
        expect(added).toBe('added');
        const embedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
        await owner`
          update public.face_reference
          set status = 'accepted', embedding = ${embedding}::extensions.vector
          where id = ${refId}`;
        return refId;
      };

      // Case 1: Two simultaneous deletes of the last two accepted references while DNP is active.
      const [r1, r2] = await Promise.all([seedAcceptedRef(g1.id), seedAcceptedRef(g1.id)]);
      expect((await events.activateDoNotPublish(event.id, g1.id)).outcome).toBe('activated');

      const sqlA = createSql(project.apiDatabaseUrl);
      const sqlB = createSql(project.apiDatabaseUrl);
      try {
        const [del1, del2] = await Promise.all([
          createReferenceStore(sqlA).remove(r1, event.id, g1.id),
          createReferenceStore(sqlB).remove(r2, event.id, g1.id),
        ]);
        const outcomes = [del1.outcome, del2.outcome].sort();
        expect(outcomes).toEqual(['last_accepted_reference', 'removed']);
        const left = await references.list(event.id, g1.id);
        expect(left.filter((r) => r.status === 'accepted')).toHaveLength(1);

        // Case 2: Activation racing deletion of the sole accepted reference.
        const soleRef = await seedAcceptedRef(g2.id);
        const [actRes, delRes] = await Promise.all([
          createEventStore(sqlA).activateDoNotPublish(event.id, g2.id),
          createReferenceStore(sqlB).remove(soleRef, event.id, g2.id),
        ]);
        const [memberRow] = await owner`
          select dnp_activated_at from public.membership
          where event_id = ${event.id} and user_id = ${g2.id}`;
        const remaining = (await references.list(event.id, g2.id)).filter(
          (r) => r.status === 'accepted',
        );
        if (memberRow?.dnp_activated_at !== null) {
          // Activation won first -> delete MUST have been refused, keeping the accepted reference.
          expect(actRes.outcome).toBe('activated');
          expect(delRes.outcome).toBe('last_accepted_reference');
          expect(remaining).toHaveLength(1);
        } else {
          // Delete won first -> activation MUST have been refused with no_accepted_reference.
          expect(delRes.outcome).toBe('removed');
          expect(actRes.outcome).toBe('no_accepted_reference');
          expect(remaining).toHaveLength(0);
        }
      } finally {
        await Promise.all([sqlA.end(), sqlB.end()]);
      }
    }, 60_000);

    it('retention helpers hard-delete expired events only and keep active and in-window events (Q19, D-213)', async () => {
      const a = await createNamedUser('S41 Retention Admin');
      const [activeEv, inWindowEv, expiredEv] = await Promise.all([
        createdEvent(a.id),
        createdEvent(a.id),
        createdEvent(a.id),
      ]);
      const nowMs = Date.now();
      await admin
        .from('event')
        .update({ deleted_at: new Date(nowMs - (14 * 24 - 1) * HOUR).toISOString() })
        .eq('id', inWindowEv.id);
      await admin
        .from('event')
        .update({ deleted_at: new Date(nowMs - (14 * 24 + 1) * HOUR).toISOString() })
        .eq('id', expiredEv.id);

      const expiredRows = await db`
        select id from public.expired_deleted_events()
        where id = any(${[activeEv.id, inWindowEv.id, expiredEv.id]}::uuid[])`;
      expect(expiredRows.map((r) => String(r.id))).toEqual([expiredEv.id]);

      const [delActive] = await db`select public.delete_expired_event(${activeEv.id}) as deleted`;
      const [delWindow] = await db`select public.delete_expired_event(${inWindowEv.id}) as deleted`;
      const [delExpired] = await db`select public.delete_expired_event(${expiredEv.id}) as deleted`;
      expect(delActive?.deleted).toBe(false);
      expect(delWindow?.deleted).toBe(false);
      expect(delExpired?.deleted).toBe(true);

      const surviving = await owner`
        select id from public.event
        where id = any(${[activeEv.id, inWindowEv.id, expiredEv.id]}::uuid[])`;
      expect(surviving.map((r) => String(r.id)).sort()).toEqual(
        [activeEv.id, inWindowEv.id].sort(),
      );
    });

    it('loads active joined event summary via findEventForInvite and display keys via findForServing (D-213)', async () => {
      const [a, g] = await Promise.all([
        createNamedUser('S41 Join Admin'),
        createNamedUser('S41 Join Guest'),
      ]);
      const event = await createdEvent(a.id);
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]!.id;
      const inviteRow = await admin
        .from('invite')
        .select('token')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .single();
      expect(inviteRow.error).toBeNull();
      const token = (inviteRow.data as { token: string }).token;

      const inviteStore = createInviteStore(db);
      // Before join, findEventForInvite returns null (not an active member).
      expect(await inviteStore.findEventForInvite({ token }, g.id)).toBeNull();
      expect(await inviteStore.join(g.id, { token }, 150)).toEqual({
        outcome: 'created',
        membership: { role: 'guest', status: 'active' },
      });
      // After active join, findEventForInvite returns the joined EventRecord.
      expect(await inviteStore.findEventForInvite({ token }, g.id)).toMatchObject({
        id: event.id,
        name: event.name,
        role: 'guest',
        coverKey: null,
      });

      // findForServing reads both public_display_key and variant_display_key.
      const photoId = randomUUID();
      const now = new Date().toISOString();
      const pubDisplay = `${photoId}/public_display_v1_${ATTEMPT}.jpg`;
      expect(
        (
          await admin.from('media').insert({
            id: photoId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: randomBytes(32).toString('hex'),
            size_bytes: 2048,
            upload_key: `${photoId}/upload.jpg`,
            upload_thumb_key: `${photoId}/upload_thumb.webp`,
            public_key: `${photoId}/public_v1_${ATTEMPT}.jpg`,
            public_display_key: pubDisplay,
            public_thumb_key: `${photoId}/public_thumb_v1_${ATTEMPT}.webp`,
            variant_version: 1,
            uploaded_at: now,
            processed_at: now,
          })
        ).error,
      ).toBeNull();

      const [sub] = await owner<{ id: string }[]>`
        insert into public.subject (user_id) values (${g.id}) returning id`;
      const varDisplay = `${photoId}/${sub!.id}_display_v1_${ATTEMPT}.jpg`;
      await owner`
        insert into public.dnp_subject (
          media_id, subject_id, variant_key, variant_display_key, variant_thumb_key
        )
        values (
          ${photoId},
          ${sub!.id},
          ${`${photoId}/${sub!.id}_v1_${ATTEMPT}.jpg`},
          ${varDisplay},
          ${`${photoId}/${sub!.id}_thumb_v1_${ATTEMPT}.webp`}
        )`;

      const imgStore = createMediaImagesStore(db);
      const forGuest = await imgStore.findForServing(event.id, [photoId], g.id);
      expect(forGuest[0]?.variantDisplayKey).toBe(varDisplay);
      expect(forGuest[0]?.publicDisplayKey).toBe(pubDisplay);

      const forAdmin = await imgStore.findForServing(event.id, [photoId], a.id);
      expect(forAdmin[0]?.variantDisplayKey).toBeNull();
      expect(forAdmin[0]?.publicDisplayKey).toBe(pubDisplay);
    });
  });
}
