// RLS and SQL tests for blur regions, face references, face filtering, review queue, and DNP.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect } from '@jest/globals';
import type postgres from 'postgres';
import { z } from 'zod';

import type { Sql } from '../../../src/db/sql';
import { avatarKey } from '../../../src/lib/keys';
import { createAlbumStore, listUploaders } from '../../../src/services/album';
import { createAttendeeStore, listAttendees } from '../../../src/services/attendees';
import { createBlurRegionStore } from '../../../src/services/blur-regions';
import { createEventStore, MAX_ACTIVE_GUESTS } from '../../../src/services/events';
import { createFaceStore, listPeople } from '../../../src/services/faces';
import { createInviteStore } from '../../../src/services/invites';
import { createJoinRequestStore, listPendingRequests } from '../../../src/services/join-requests';
import { createPhotoFlagStore } from '../../../src/services/photo-flags';
import {
  createConsentStore,
  createFindProfile,
  createSetAvatar,
  createUpdateProfile,
  getOwnProfile,
  updateOwnProfile,
} from '../../../src/services/profiles';
import { createReferenceStore } from '../../../src/services/references';
import { createReviewQueueStore } from '../../../src/services/review-queue';
import { createSubEventStore } from '../../../src/services/sub-events';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

export function registerPrivacyRlsTests(ctx: RlsEventHarness): void {
  const {
    db,
    owner,
    admin,
    anon,
    createNamedUser,
    signedInClient,
    T0,
    iso,
    request,
    createdEvent,
    addMember,
  } = ctx;

  describe('S-19 manual_blur_region, add_blur_region and remove_blur_region (D-83, D-170)', () => {
    const subEvents = createSubEventStore(db);
    const regions = createBlurRegionStore(db);
    const RECT = { x: 0.1, y: 0.2, width: 0.3, height: 0.25 };

    class Rollback extends Error {}

    // An event with every role and status the card names, and one published photo.
    async function fixture() {
      const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
        createNamedUser('Blur Admin'),
        createNamedUser('Blur Guest'),
        createNamedUser('Blur Other Guest'),
        createNamedUser('Blur Photographer'),
        createNamedUser('Blur Pending'),
        createNamedUser('Blur Blocked'),
        createNamedUser('Blur Removed'),
        createNamedUser('Blur Outsider'),
      ]);
      const event = await createdEvent(a.id);
      const other = await createdEvent(out.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, g2.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, pen.id, 'guest', 'pending');
      await addMember(event.id, blk.id, 'guest', 'blocked');
      await addMember(event.id, rem.id, 'guest', 'removed');
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
      if (subEventId === undefined) throw new Error('no sub-event found');
      const photo = await seedPhoto(event.id, subEventId, a.id);
      return { a, g, g2, p, pen, blk, rem, out, event, other, subEventId, photo };
    }

    // A finished, published photo by `uploader`, as the worker leaves one.
    async function seedPhoto(
      eventId: string,
      subEventId: string,
      uploader: string,
      { processed = true } = {},
    ) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const result = await admin.from('media').insert({
        id,
        event_id: eventId,
        sub_event_id: subEventId,
        uploader_user_id: uploader,
        uploader_role_at_upload: 'admin',
        captured_at: now,
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: now,
        public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
        public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
        variant_version: processed ? 1 : 0,
        processed_at: processed ? now : null,
      });
      expect(result.error).toBeNull();
      return id;
    }

    async function seedRegion(mediaId: string, drawnBy: string) {
      const id = randomUUID();
      const result = await admin
        .from('manual_blur_region')
        .insert({ id, media_id: mediaId, drawn_by_user_id: drawnBy, ...RECT });
      expect(result.error).toBeNull();
      return id;
    }

    async function regionIds(mediaId: string) {
      const result = await admin.from('manual_blur_region').select('id').eq('media_id', mediaId);
      expect(result.error).toBeNull();
      return ((result.data ?? []) as { id: string }[]).map((r) => r.id).sort();
    }

    // blur_region messages for this photo, queued or archived. The dev server's worker has no
    // blur_region job until S-19a, so it archives one on its first read (D-170).
    async function messagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
      const rows = await sql`
        select msg_id from pgmq.q_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}
        union all
        select msg_id from pgmq.a_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
      return rows.length;
    }

    // Deletes the photo's queued messages, so the dev worker does not archive them and report
    // each to Sentry. One it has already read is archived anyway.
    async function dropMessages(mediaId: string) {
      await owner`
        select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
    }

    // Runs `body` in a transaction on the owner login that always rolls back, so no message it
    // sends reaches the worker. `api` calls a function as the API's role.
    async function rolledBack(
      body: (tx: postgres.TransactionSql, api: ApiCalls) => Promise<void>,
    ): Promise<void> {
      try {
        await owner.begin(async (tx) => {
          await body(tx, apiCalls(tx));
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
    }

    interface ApiCalls {
      add(
        userId: string,
        mediaId: string,
        regionId?: string,
        rect?: typeof RECT,
      ): Promise<Record<string, unknown>>;
      remove(userId: string, regionId: string): Promise<Record<string, unknown>>;
    }

    function apiCalls(tx: postgres.TransactionSql): ApiCalls {
      const asApi = async (query: () => Promise<Record<string, unknown>[]>) => {
        await tx`set local role service_role`;
        try {
          const [row, ...rest] = await query();
          if (row === undefined || rest.length > 0) throw new Error('expected one row');
          return row;
        } finally {
          await tx`reset role`;
        }
      };
      return {
        add: (userId, mediaId, regionId = randomUUID(), rect = RECT) =>
          asApi(
            () => tx`
              select * from public.add_blur_region(
                p_region_id => ${regionId}, p_media_id => ${mediaId}, p_user_id => ${userId},
                p_x => ${rect.x}, p_y => ${rect.y}, p_width => ${rect.width},
                p_height => ${rect.height})`,
          ),
        remove: (userId, regionId) =>
          asApi(
            () =>
              tx`select * from public.remove_blur_region(p_region_id => ${regionId}, p_user_id => ${userId})`,
          ),
      };
    }

    it('shows manual_blur_region to neither anon nor a signed-in member, and refuses their writes', async () => {
      const f = await fixture();
      const theirs = await seedRegion(f.photo, f.g.id);
      const guest = await signedInClient(f.g);

      for (const client of [anon, guest]) {
        const read = await client.from('manual_blur_region').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        await client
          .from('manual_blur_region')
          .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...RECT });
        await client.from('manual_blur_region').update({ x: 0.5 }).eq('id', theirs);
        await client.from('manual_blur_region').delete().eq('id', theirs);
        const add = await client.rpc('add_blur_region', {
          p_region_id: randomUUID(),
          p_media_id: f.photo,
          p_user_id: f.g.id,
          p_x: 0.1,
          p_y: 0.1,
          p_width: 0.1,
          p_height: 0.1,
        });
        expect(add.error).not.toBeNull();
        const remove = await client.rpc('remove_blur_region', {
          p_region_id: theirs,
          p_user_id: f.g.id,
        });
        expect(remove.error).not.toBeNull();
      }
      await expect(regionIds(f.photo)).resolves.toEqual([theirs]);
      const row = await admin.from('manual_blur_region').select('x').eq('id', theirs).single();
      expect(row.data).toEqual({ x: RECT.x });
      expect(await messagesFor(owner, f.photo)).toBe(0);
    });

    it('refuses a rectangle with no size or past an edge with its check constraint', async () => {
      const f = await fixture();
      for (const rect of [
        { x: 0.8, y: 0, width: 0.3, height: 0.1 },
        { x: 0, y: 0.9, width: 0.1, height: 0.2 },
        { x: 0.1, y: 0.1, width: 0, height: 0.1 },
        { x: 0.1, y: 0.1, width: 0.1, height: 0 },
        { x: -0.1, y: 0.1, width: 0.1, height: 0.1 },
      ]) {
        const result = await admin
          .from('manual_blur_region')
          .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...rect });
        expect(result.error?.code).toBe('23514');
      }
      // The whole image is a valid region; the server sets no minimum (D-170).
      const whole = { x: 0, y: 0, width: 1, height: 1 };
      const ok = await admin
        .from('manual_blur_region')
        .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...whole });
      expect(ok.error).toBeNull();
    });

    it('refuses in the contract order, and sends no second message while one waits', async () => {
      const f = await fixture();
      const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.a.id, { processed: false });
      const deleted = await seedPhoto(f.event.id, f.subEventId, f.a.id);
      await admin.from('media').update({ deleted_at: new Date().toISOString() }).eq('id', deleted);
      const departed = await seedRegion(f.photo, f.rem.id);

      await rolledBack(async (tx, api) => {
        // 404 first, for everyone, members and outsiders alike.
        for (const mediaId of [randomUUID(), unprocessed, deleted]) {
          for (const user of [f.a, f.out]) {
            await expect(api.add(user.id, mediaId)).resolves.toMatchObject({
              outcome: 'not_found',
              message_id: null,
            });
          }
        }
        await expect(api.remove(f.a.id, randomUUID())).resolves.toMatchObject({
          outcome: 'not_found',
        });

        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(api.add(user.id, f.photo)).resolves.toEqual({
            outcome: 'not_member',
            role: null,
            message_id: null,
          });
          await expect(api.remove(user.id, departed)).resolves.toMatchObject({
            outcome: 'not_member',
            media_id: null,
          });
        }
        await expect(api.add(f.p.id, f.photo)).resolves.toMatchObject({ outcome: 'wrong_role' });
        await expect(api.remove(f.p.id, departed)).resolves.toMatchObject({
          outcome: 'wrong_role',
        });
        expect(await messagesFor(tx, f.photo)).toBe(0);

        // A Guest adds; a repeat of the id stores and sends nothing new.
        const mine = randomUUID();
        const added = await api.add(f.g.id, f.photo, mine);
        expect(added).toEqual({
          outcome: 'added',
          role: 'guest',
          message_id: expect.any(Number),
        });
        expect(await messagesFor(tx, f.photo)).toBe(1);
        await expect(
          api.add(f.g.id, f.photo, mine, { x: 0.5, y: 0.5, width: 0.1, height: 0.1 }),
        ).resolves.toEqual({ outcome: 'repeat', role: 'guest', message_id: null });
        const [stored] = await tx`select x from public.manual_blur_region where id = ${mine}`;
        expect(stored).toEqual({ x: RECT.x });

        // The same id from another person, or on another photo, is taken.
        await expect(api.add(f.g2.id, f.photo, mine)).resolves.toMatchObject({
          outcome: 'duplicate',
        });
        const second = await seedPhoto(f.event.id, f.subEventId, f.a.id);
        await expect(api.add(f.g.id, second, mine)).resolves.toMatchObject({
          outcome: 'duplicate',
        });
        expect(await messagesFor(tx, f.photo)).toBe(1);

        // A closed album takes a region (D-170).
        await tx`update public.event set album_open = false where id = ${f.event.id}`;
        // The first message still waits, so it covers this region and nothing else is sent.
        await expect(api.add(f.a.id, f.photo)).resolves.toEqual({
          outcome: 'added',
          role: 'admin',
          message_id: null,
        });
        expect(await messagesFor(tx, f.photo)).toBe(1);

        // Another Guest cannot remove it; its drawer can, once.
        await expect(api.remove(f.g2.id, mine)).resolves.toMatchObject({
          outcome: 'not_drawer',
          media_id: null,
        });
        // Once a worker has read the message it may have missed the change, so a new one is sent.
        await tx`
          update pgmq.q_jobs set read_ct = 1
          where message->>'job' = 'blur_region' and message->>'media_id' = ${f.photo}`;
        await expect(api.remove(f.g.id, mine)).resolves.toEqual({
          outcome: 'removed',
          role: 'guest',
          media_id: f.photo,
          message_id: expect.any(Number),
        });
        await expect(api.remove(f.g.id, mine)).resolves.toMatchObject({ outcome: 'not_found' });
        expect(await messagesFor(tx, f.photo)).toBe(2);

        // The Admin removes a departed drawer's region.
        await expect(api.remove(f.a.id, departed)).resolves.toMatchObject({
          outcome: 'removed',
          role: 'admin',
          message_id: null,
        });
        expect(await messagesFor(tx, f.photo)).toBe(2);

        // A message for another photo covers nothing here.
        await expect(api.add(f.g.id, second)).resolves.toMatchObject({
          outcome: 'added',
          message_id: expect.any(Number),
        });

        // A deleted event is 404 for its Admin too.
        await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
        await expect(api.add(f.a.id, f.photo)).resolves.toMatchObject({ outcome: 'not_found' });
      });
      // Nothing of the above committed.
      expect(await messagesFor(owner, f.photo)).toBe(0);
      await expect(regionIds(f.photo)).resolves.toEqual([departed]);
    });

    it('keeps a drawer’s regions after they leave, and their account cannot be deleted under them', async () => {
      const f = await fixture();
      const id = await seedRegion(f.photo, f.g.id);
      await admin
        .from('membership')
        .update({ status: 'removed' })
        .eq('event_id', f.event.id)
        .eq('user_id', f.g.id);
      await expect(regionIds(f.photo)).resolves.toEqual([id]);
      const deleted = await admin.auth.admin.deleteUser(f.g.id);
      expect(deleted.error).not.toBeNull();
      await expect(regionIds(f.photo)).resolves.toEqual([id]);
    });

    it('runs through the store: access, lists by role with names, one message per write', async () => {
      const f = await fixture();
      await expect(regions.access(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'active',
        role: 'guest',
      });
      await expect(regions.access(f.photo, f.p.id)).resolves.toEqual({
        outcome: 'active',
        role: 'photographer',
      });
      for (const user of [f.pen, f.blk, f.rem, f.out]) {
        await expect(regions.access(f.photo, user.id)).resolves.toEqual({
          outcome: 'not_member',
        });
      }
      await expect(regions.access(randomUUID(), f.a.id)).resolves.toEqual({
        outcome: 'not_found',
      });

      // The dev worker has no blur_region job until S-19a and unpublishes a photo whose message it
      // reads (D-170), so each photo here takes at most one write, and that write comes last.
      const id = randomUUID();
      // Two sends of one id at once store one row and send one message (D-170).
      const both = await Promise.all([
        regions.add(f.g.id, f.photo, { id, ...RECT }),
        regions.add(f.g.id, f.photo, { id, ...RECT }),
      ]);
      expect(both.map((r) => r.outcome).sort()).toEqual(['added', 'repeat']);
      await expect(regionIds(f.photo)).resolves.toEqual([id]);
      expect(await messagesFor(owner, f.photo)).toBe(1);
      await dropMessages(f.photo);

      const photo = await seedPhoto(f.event.id, f.subEventId, f.a.id);
      const mine = await seedRegion(photo, f.g.id);
      const theirs = await seedRegion(photo, f.g2.id);
      await expect(regions.list(photo, f.g.id)).resolves.toEqual([
        {
          id: mine,
          ...RECT,
          drawnBy: { userId: f.g.id, fullName: 'Blur Guest' },
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
        },
      ]);
      const all = await regions.list(photo, null);
      expect(all.map((r) => r.drawnBy.fullName).sort()).toEqual(['Blur Guest', 'Blur Other Guest']);
      expect(all.map((r) => r.id).sort()).toEqual([mine, theirs].sort());

      await expect(regions.remove(theirs, f.g.id)).resolves.toEqual({ outcome: 'not_drawer' });
      expect(await messagesFor(owner, photo)).toBe(0);
      await expect(regions.remove(theirs, f.a.id)).resolves.toEqual({
        outcome: 'removed',
        role: 'admin',
        mediaId: photo,
      });
      await expect(regionIds(photo)).resolves.toEqual([mine]);
      expect(await messagesFor(owner, photo)).toBe(1);
      await dropMessages(photo);
    });

    // Root invariant 6: a worker that read the waiting message before the new region committed
    // would rebuild the photo without it, and nothing would rebuild it again.
    it('keeps the waiting message from every worker until the region it covers is saved', async () => {
      const f = await fixture();
      // Hidden for ten minutes, so the dev server's worker leaves it alone. It counts as waiting.
      await owner`
        select pgmq.send(
          'jobs', jsonb_build_object('job', 'blur_region', 'media_id', ${f.photo}::text), 600)`;
      // What pgmq.read does to take a message, for this photo's alone. The definition is checked, so
      // a pgmq that takes messages another way fails here.
      const [read] = await owner<{ body: string }[]>`
        select string_agg(pg_get_functiondef(p.oid), '') as body
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'pgmq' and p.proname = 'read'`;
      expect(read?.body).toMatch(/FOR UPDATE SKIP LOCKED/i);
      const take = (sql: Sql | postgres.TransactionSql) => sql`
        select msg_id from pgmq.q_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${f.photo}
        for update skip locked`;
      expect(await take(owner)).toHaveLength(1);

      await rolledBack(async (_tx, api) => {
        await expect(api.add(f.g.id, f.photo)).resolves.toMatchObject({
          outcome: 'added',
          message_id: null,
        });
        expect(await take(owner)).toHaveLength(0);
      });
      expect(await take(owner)).toHaveLength(1);

      // The other way round: a worker is taking the message, so the region sends its own at once.
      await owner.begin(async (worker) => {
        expect(await take(worker)).toHaveLength(1);
        await rolledBack(async (_tx, api) => {
          await expect(api.add(f.g.id, f.photo)).resolves.toMatchObject({
            outcome: 'added',
            message_id: expect.any(Number),
          });
        });
      });
      await dropMessages(f.photo);
    });

    it('answers not_found to an add that waited on a delete of its photo (the media row lock)', async () => {
      const f = await fixture();
      let release = () => undefined as void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked = () => undefined as void;
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      // A delete in flight: the media row updated and not yet committed.
      const deleting = owner.begin(async (tx) => {
        await tx`update public.media set deleted_at = now() where id = ${f.photo}`;
        locked();
        await released;
      });
      await isLocked;
      let settled = false;
      const adding = regions.add(f.g.id, f.photo, { id: randomUUID(), ...RECT }).finally(() => {
        settled = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(settled).toBe(false);
      release();
      await deleting;
      await expect(adding).resolves.toEqual({ outcome: 'not_found' });
      await expect(regionIds(f.photo)).resolves.toEqual([]);
      expect(await messagesFor(owner, f.photo)).toBe(0);
    });
  });

  describe('S-20 face_reference, face, add_face_reference and delete_face_reference (D-141, D-172)', () => {
    const subEvents = createSubEventStore(db);
    const references = createReferenceStore(db);
    const setAvatar = createSetAvatar(db);

    class Rollback extends Error {}

    // An event with every role and status the card names, and another event the owner is in.
    async function fixture() {
      const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
        createNamedUser('Reference Admin'),
        createNamedUser('Reference Guest'),
        createNamedUser('Reference Other Guest'),
        createNamedUser('Reference Photographer'),
        createNamedUser('Reference Pending'),
        createNamedUser('Reference Blocked'),
        createNamedUser('Reference Removed'),
        createNamedUser('Reference Outsider'),
      ]);
      const event = await createdEvent(a.id);
      const other = await createdEvent(out.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, g2.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, pen.id, 'guest', 'pending');
      await addMember(event.id, blk.id, 'guest', 'blocked');
      await addMember(event.id, rem.id, 'guest', 'removed');
      await addMember(other.id, g.id, 'guest', 'active');
      return { a, g, g2, p, pen, blk, rem, out, event, other };
    }

    const key = (userId: string, eventId: string, id: string) =>
      `users/${userId}/events/${eventId}/reference_${id}.jpg`;

    // reference_process messages for these references, queued or archived.
    async function messagesFor(sql: Sql | postgres.TransactionSql, ids: string[]) {
      const rows = await sql`
        select msg_id from pgmq.q_jobs
        where message->>'job' = 'reference_process'
          and message->>'face_reference_id' = any(${ids}::text[])
        union all
        select msg_id from pgmq.a_jobs
        where message->>'job' = 'reference_process'
          and message->>'face_reference_id' = any(${ids}::text[])`;
      return rows.length;
    }

    // Adds a reference through the store, as the API's role, in a transaction that counts the
    // reference_process messages the call sent for this id and then deletes them before the
    // commit. The dev server's worker runs reference_process: it would find no photo at the
    // key, archive the message and reject the reference as `failed`, or delete a message
    // whose row is gone, so a count or a status read after the commit races it. Here no
    // message ever reaches the queue, and the row stays `pending`.
    async function addUnseen(
      id: string,
      eventId: string,
      userId: string,
    ): Promise<{ outcome: string; sent: number }> {
      return owner.begin(async (tx) => {
        await tx`set local role service_role`;
        const store = createReferenceStore(tx as unknown as Sql);
        const outcome = await store.add(id, eventId, userId, key(userId, eventId, id));
        await tx`reset role`;
        const sent = await messagesFor(tx, [id]);
        await tx`
          select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
          where message->>'job' = 'reference_process'
            and message->>'face_reference_id' = ${id}`;
        return { outcome, sent };
      });
    }

    async function referenceIds(eventId: string) {
      const rows = await owner`
        select id from public.face_reference where event_id = ${eventId} order by id`;
      return rows.map((r) => r.id as string);
    }

    // Runs `body` in a transaction on the owner login that always rolls back, so no message it
    // sends reaches the worker. `api` calls a function as the API's role.
    async function rolledBack(
      body: (tx: postgres.TransactionSql, api: ApiCalls) => Promise<void>,
    ): Promise<void> {
      try {
        await owner.begin(async (tx) => {
          await body(tx, apiCalls(tx));
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
    }

    interface ApiCalls {
      add(userId: string, eventId: string, id?: string): Promise<Record<string, unknown>>;
      remove(userId: string, eventId: string, id: string): Promise<Record<string, unknown>>;
    }

    function apiCalls(tx: postgres.TransactionSql): ApiCalls {
      const asApi = async (query: () => Promise<Record<string, unknown>[]>) => {
        await tx`set local role service_role`;
        try {
          const [row, ...rest] = await query();
          if (row === undefined || rest.length > 0) throw new Error('expected one row');
          return row;
        } finally {
          await tx`reset role`;
        }
      };
      return {
        add: (userId, eventId, id = randomUUID()) =>
          asApi(
            () => tx`
              select * from public.add_face_reference(
                p_reference_id => ${id}, p_event_id => ${eventId}, p_user_id => ${userId},
                p_photo_key => ${key(userId, eventId, id)})`,
          ),
        remove: (userId, eventId, id) =>
          asApi(
            () => tx`
              select * from public.delete_face_reference(
                p_reference_id => ${id}, p_event_id => ${eventId}, p_user_id => ${userId})`,
          ),
      };
    }

    it('shows face_reference, face and dnp_subject to neither anon nor a signed-in member, and refuses their writes', async () => {
      const f = await fixture();
      const id = randomUUID();
      await expect(addUnseen(id, f.event.id, f.g.id)).resolves.toEqual({
        outcome: 'added',
        sent: 1,
      });
      // A face on a published photo, as the worker writes one from S-21.
      const subEventId = ((await subEvents.schedule(f.event.id)) ?? [])[0]?.id;
      if (subEventId === undefined) throw new Error('no sub-event found');
      const mediaId = randomUUID();
      const now = new Date().toISOString();
      const media = await admin.from('media').insert({
        id: mediaId,
        event_id: f.event.id,
        sub_event_id: subEventId,
        uploader_user_id: f.a.id,
        uploader_role_at_upload: 'admin',
        captured_at: now,
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${mediaId}/upload.jpg`,
        upload_thumb_key: `${mediaId}/upload_thumb.webp`,
        uploaded_at: now,
        public_key: `${mediaId}/public_v1_a1b2c3d4e5f6.jpg`,
        public_thumb_key: `${mediaId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
        variant_version: 1,
        processed_at: now,
      });
      expect(media.error).toBeNull();
      await owner`
        insert into public.face (media_id, x, y, width, height, embedding)
        values (${mediaId}, 0.1, 0.1, 0.2, 0.2,
          array_fill(0.01::real, array[512])::extensions.vector)`;
      // The guest's own subject file, as face_process writes one from S-21 (arch:dnp_subject).
      // add_face_reference made the guest's subject row.
      const [subject] = await owner`select id from public.subject where user_id = ${f.g.id}`;
      const subjectId = subject?.id as string;
      await owner`
        insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
        values (${mediaId}, ${subjectId}, ${`${mediaId}/${subjectId}_v1_a1b2c3d4e5f6.jpg`},
          ${`${mediaId}/${subjectId}_thumb_v1_a1b2c3d4e5f6.webp`})`;

      const guest = await signedInClient(f.g);
      for (const client of [anon, guest]) {
        for (const table of ['face_reference', 'face', 'dnp_subject']) {
          const read = await client.from(table).select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
        }
        await client.from('face_reference').update({ status: 'accepted' }).eq('id', id);
        await client.from('face_reference').delete().eq('id', id);
        await client.from('face').delete().eq('media_id', mediaId);
        await client.from('dnp_subject').delete().eq('media_id', mediaId);
        await client
          .from('dnp_subject')
          .update({ variant_key: `${mediaId}/upload.jpg` })
          .eq('media_id', mediaId);
        const add = await client.rpc('add_face_reference', {
          p_reference_id: randomUUID(),
          p_event_id: f.event.id,
          p_user_id: f.g.id,
          p_photo_key: key(f.g.id, f.event.id, randomUUID()),
        });
        expect(add.error).not.toBeNull();
        const remove = await client.rpc('delete_face_reference', {
          p_reference_id: id,
          p_event_id: f.event.id,
          p_user_id: f.g.id,
        });
        expect(remove.error).not.toBeNull();
      }
      const [stored] = await owner`select status from public.face_reference where id = ${id}`;
      expect(stored).toEqual({ status: 'pending' });
      const faces = await owner`select id from public.face where media_id = ${mediaId}`;
      expect(faces).toHaveLength(1);
      const files = await owner`
        select variant_key from public.dnp_subject where media_id = ${mediaId}`;
      expect(files).toEqual([{ variant_key: `${mediaId}/${subjectId}_v1_a1b2c3d4e5f6.jpg` }]);
    });

    it('refuses in the contract order and sends exactly one message per new reference', async () => {
      const f = await fixture();
      const theirs = randomUUID();
      const elsewhere = randomUUID();

      await rolledBack(async (tx, api) => {
        // 404 first, for an unknown event, members and outsiders alike.
        for (const user of [f.g, f.out]) {
          await expect(api.add(user.id, randomUUID())).resolves.toEqual({
            outcome: 'not_found',
            message_id: null,
          });
          await expect(api.remove(user.id, randomUUID(), randomUUID())).resolves.toEqual({
            outcome: 'not_found',
            photo_key: null,
          });
        }
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(api.add(user.id, f.event.id)).resolves.toEqual({
            outcome: 'not_member',
            message_id: null,
          });
          await expect(api.remove(user.id, f.event.id, randomUUID())).resolves.toEqual({
            outcome: 'not_member',
            photo_key: null,
          });
        }
        // No subject was made for anyone refused.
        const subjects = await tx`
          select user_id from public.subject
          where user_id = any(${[f.pen.id, f.blk.id, f.rem.id, f.out.id]}::uuid[])`;
        expect(subjects).toEqual([]);

        // Every role keeps references; the first one makes the caller's subject.
        for (const user of [f.a, f.p]) {
          await expect(api.add(user.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
        }

        // A Guest adds one; a repeat of the id stores and sends nothing new.
        const mine = randomUUID();
        await expect(api.add(f.g.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'added',
          message_id: expect.any(Number),
        });
        expect(await messagesFor(tx, [mine])).toBe(1);
        await expect(api.add(f.g.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'repeat',
          message_id: null,
        });
        expect(await messagesFor(tx, [mine])).toBe(1);
        const [row] = await tx`
          select status, reject_reason, embedding, photo_key
          from public.face_reference where id = ${mine}`;
        expect(row).toEqual({
          status: 'pending',
          reject_reason: null,
          embedding: null,
          photo_key: key(f.g.id, f.event.id, mine),
        });

        // The same id from another person, or in another event, is taken.
        await expect(api.add(f.g2.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'taken',
          message_id: null,
        });
        await expect(api.add(f.g.id, f.other.id, mine)).resolves.toEqual({
          outcome: 'taken',
          message_id: null,
        });

        // A key built for anyone but the caller, this event and this id raises.
        await tx`savepoint wrong_key`;
        await expect(
          tx`select * from public.add_face_reference(
            p_reference_id => ${theirs}, p_event_id => ${f.event.id}, p_user_id => ${f.g.id},
            p_photo_key => ${key(f.g2.id, f.event.id, theirs)})`,
        ).rejects.toMatchObject({ code: '22023' });
        await tx`rollback to savepoint wrong_key`;

        // Five kept references; a rejected one does not count; a 6th is refused.
        for (let i = 0; i < 4; i += 1) {
          await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
        }
        await expect(api.add(f.g.id, f.event.id)).resolves.toEqual({
          outcome: 'too_many',
          message_id: null,
        });
        await tx`
          update public.face_reference set status = 'rejected', reject_reason = 'no_face'
          where id = ${mine}`;
        await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
        await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({
          outcome: 'too_many',
        });
        // Another event counts its own.
        await expect(api.add(f.g.id, f.other.id, elsewhere)).resolves.toMatchObject({
          outcome: 'added',
        });

        // Delete: another person's, or the caller's from another event, matches nothing.
        await expect(api.remove(f.g2.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'not_found',
          photo_key: null,
        });
        await expect(api.remove(f.a.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'not_found',
          photo_key: null,
        });
        await expect(api.remove(f.g.id, f.event.id, elsewhere)).resolves.toEqual({
          outcome: 'not_found',
          photo_key: null,
        });
        await expect(api.remove(f.g.id, f.event.id, mine)).resolves.toEqual({
          outcome: 'removed',
          photo_key: key(f.g.id, f.event.id, mine),
        });
        await expect(api.remove(f.g.id, f.event.id, mine)).resolves.toMatchObject({
          outcome: 'not_found',
        });
        // A delete sends nothing until S-25 (D-172).
        expect(await messagesFor(tx, [mine])).toBe(1);

        // Removal from the event keeps the rows, and refuses the removed member (D-84).
        await tx`
          update public.membership set status = 'removed'
          where event_id = ${f.event.id} and user_id = ${f.g.id}`;
        const kept = await tx`
          select count(*)::int as n from public.face_reference fr
          join public.subject s on s.id = fr.subject_id
          where s.user_id = ${f.g.id} and fr.event_id = ${f.event.id}`;
        expect(kept).toEqual([{ n: 5 }]);
        await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({
          outcome: 'not_member',
        });

        // A deleted event is 404 for its Admin too.
        await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
        await expect(api.add(f.a.id, f.event.id)).resolves.toMatchObject({
          outcome: 'not_found',
        });
        await expect(api.remove(f.a.id, f.event.id, randomUUID())).resolves.toMatchObject({
          outcome: 'not_found',
        });
      });
      // Nothing of the above committed.
      await expect(referenceIds(f.event.id)).resolves.toEqual([]);
      await expect(referenceIds(f.other.id)).resolves.toEqual([]);
    });

    it('runs through the store, and stores one of a 5th and 6th sent at once (D-95)', async () => {
      const f = await fixture();
      const ids: string[] = [];
      const addOne = async () => {
        const id = randomUUID();
        ids.push(id);
        return addUnseen(id, f.event.id, f.g.id);
      };
      for (let i = 0; i < 4; i += 1) {
        await expect(addOne()).resolves.toEqual({ outcome: 'added', sent: 1 });
      }
      // Two transactions on two connections; the event lock lets one in at a time.
      const both = await Promise.all([addOne(), addOne()]);
      expect(both.sort((x, y) => x.outcome.localeCompare(y.outcome))).toEqual([
        { outcome: 'added', sent: 1 },
        { outcome: 'too_many', sent: 0 },
      ]);
      // Each transaction deleted its message before the commit, so the worker saw none.
      expect(await messagesFor(owner, ids)).toBe(0);
      await expect(references.countKept(f.event.id, f.g.id)).resolves.toBe(5);
      await expect(references.countKept(f.event.id, f.g2.id)).resolves.toBe(0);

      const listed = await references.list(f.event.id, f.g.id);
      expect(listed).toHaveLength(5);
      expect(listed[0]).toEqual({
        id: expect.any(String),
        status: 'pending',
        rejectReason: null,
        photoKey: key(f.g.id, f.event.id, listed[0]?.id ?? ''),
        createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      });
      await expect(references.list(f.event.id, f.g2.id)).resolves.toEqual([]);
      await expect(references.list(f.other.id, f.g.id)).resolves.toEqual([]);

      const first = listed[0]?.id ?? '';
      await expect(references.findOwner(first)).resolves.toEqual({
        userId: f.g.id,
        eventId: f.event.id,
      });
      await expect(references.findOwner(randomUUID())).resolves.toBeNull();

      await expect(references.remove(first, f.event.id, f.g2.id)).resolves.toEqual({
        outcome: 'not_found',
      });
      await expect(references.remove(first, f.event.id, f.g.id)).resolves.toEqual({
        outcome: 'removed',
        photoKey: key(f.g.id, f.event.id, first),
      });
      await expect(references.countKept(f.event.id, f.g.id)).resolves.toBe(4);
      // A delete sends no reference_process message.
      expect(await messagesFor(owner, ids)).toBe(0);
    });

    it('sets an avatar only in the caller’s own folder, and answers false with no profile', async () => {
      const [a, b] = await Promise.all([
        createNamedUser('Avatar Owner'),
        createNamedUser('Avatar Other'),
      ]);
      const mine = avatarKey(a.id, randomUUID());
      await expect(setAvatar(a.id, mine)).resolves.toBe(true);
      await expect(setAvatar(a.id, avatarKey(b.id, randomUUID()))).rejects.toMatchObject({
        code: '23514',
      });
      const [row] = await owner`select avatar_key from public.profile where user_id = ${a.id}`;
      expect(row).toEqual({ avatar_key: mine });
      await expect(setAvatar(randomUUID(), mine)).resolves.toBe(false);
      // Setting an avatar makes no subject and queues no job (D-141).
      const subjects = await owner`select id from public.subject where user_id = ${a.id}`;
      expect(subjects).toEqual([]);
    });
  });

  // S-23's reads of matched faces, all through face_hidden (D-46, D-176, spec §4.11.3). The
  // subject has Do Not Publish on in one event and off in another. face rows are written here as
  // the worker writes them from S-21 on, since nothing matches before S-26 (D-176).
  describe('S-23 face_hidden, the person and cluster filters, list_people and list_photo_faces (D-46, D-176)', () => {
    const subEvents = createSubEventStore(db);
    const albumStore = createAlbumStore(db);
    const faceStore = createFaceStore(db);
    const IdRow = z.object({ id: z.uuid() });

    // One subject per user, in one statement, in the order given.
    async function subjectsOf(userIds: string[]): Promise<string[]> {
      const rows = await owner`
        insert into public.subject (user_id)
        select u.id from unnest(${userIds}::uuid[]) with ordinality as u(id, n)
        order by u.n
        returning id, user_id`;
      const byUser = new Map(
        z
          .array(z.object({ id: z.uuid(), user_id: z.uuid() }))
          .parse(rows)
          .map((r) => [r.user_id, r.id]),
      );
      return userIds.map((u) => byUser.get(u)!);
    }

    async function setDnp(eventId: string, userId: string): Promise<void> {
      const result = await admin
        .from('membership')
        .update({ dnp_activated_at: new Date().toISOString() })
        .eq('event_id', eventId)
        .eq('user_id', userId);
      expect(result.error).toBeNull();
    }

    async function firstSubEvent(eventId: string): Promise<string> {
      const id = ((await subEvents.schedule(eventId)) ?? [])[0]?.id;
      if (id === undefined) throw new Error('no sub-event found');
      return id;
    }

    // A media row uploaded by the event's Admin: published unless told otherwise. The fixture
    // inserts every row in one call, because the dev project is a round trip away.
    function photo(
      eventId: string,
      subEventId: string,
      uploader: string,
      state: { processed?: boolean; deleted?: boolean } = {},
    ) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const processed = state.processed ?? true;
      return {
        id,
        event_id: eventId,
        sub_event_id: subEventId,
        uploader_user_id: uploader,
        uploader_role_at_upload: 'admin',
        captured_at: now,
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: now,
        public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
        public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
        variant_version: processed ? 1 : 0,
        processed_at: processed ? now : null,
        deleted_at: state.deleted ? now : null,
      };
    }

    interface FaceSeed {
      mediaId: string;
      x: number;
      subjectId?: string;
      clusterId?: string;
      dnpShared?: boolean;
    }

    // Face rows as the worker writes them, in one statement: a match carries its similarity.
    async function faces(seeds: FaceSeed[]): Promise<void> {
      const rows = seeds.map((f) => ({
        media_id: f.mediaId,
        x: f.x,
        matched_subject_id: f.subjectId ?? null,
        similarity: f.subjectId === undefined ? null : 0.9,
        cluster_id: f.clusterId ?? null,
        dnp_shared: f.dnpShared ?? false,
      }));
      await owner`
        insert into public.face
          (media_id, x, y, width, height, embedding, matched_subject_id, similarity, cluster_id,
            dnp_shared)
        select r.media_id, r.x, 0.1, 0.05, 0.05,
          array_fill(0.01::real, array[512])::extensions.vector,
          r.matched_subject_id, r.similarity, r.cluster_id, r.dnp_shared
        from jsonb_to_recordset(${owner.json(rows)}) as r(
          media_id uuid, x double precision, matched_subject_id uuid,
          similarity double precision, cluster_id uuid, dnp_shared boolean)`;
    }

    // One event where the subject has Do Not Publish on, with every case the card names, and
    // another event where the same subject has it off.
    async function fixture() {
      const [a, s, g, rem, blk, out] = await Promise.all([
        createNamedUser('Faces Admin'),
        createNamedUser('Faces Subject'),
        createNamedUser('Faces Guest'),
        createNamedUser('Faces Removed'),
        createNamedUser('Faces Blocked'),
        createNamedUser('Faces Stranger'),
      ]);
      const [event, other] = await Promise.all([createdEvent(a.id), createdEvent(a.id)]);
      const members = await admin.from('membership').insert([
        { event_id: event.id, user_id: s.id, role: 'guest', status: 'active' },
        { event_id: event.id, user_id: g.id, role: 'guest', status: 'active' },
        { event_id: event.id, user_id: rem.id, role: 'guest', status: 'removed' },
        { event_id: event.id, user_id: blk.id, role: 'guest', status: 'blocked' },
        { event_id: other.id, user_id: s.id, role: 'guest', status: 'active' },
      ]);
      expect(members.error).toBeNull();
      const [[sSub, gSub, remSub, blkSub], subEventId, otherSubEventId] = await Promise.all([
        subjectsOf([s, g, rem, blk, out].map((u) => u.id)),
        firstSubEvent(event.id),
        firstSubEvent(other.id),
        setDnp(event.id, s.id),
      ]);
      const cluster = randomUUID();

      // m1: the guest at 0.1, an Unknown at 0.3, the subject at 0.5 and again at 0.7.
      // m2: the subject alone.
      // m3: the guest, the removed and the blocked member, and a face with no match and no
      // cluster.
      // m4 unprocessed and m5 deleted, each with the subject, the guest and the Unknown.
      // o1: the other event, where the subject has Do Not Publish off.
      const rows = [
        photo(event.id, subEventId, a.id),
        photo(event.id, subEventId, a.id),
        photo(event.id, subEventId, a.id),
        photo(event.id, subEventId, a.id, { processed: false }),
        photo(event.id, subEventId, a.id, { deleted: true }),
        photo(other.id, otherSubEventId, a.id),
      ];
      const media = await admin.from('media').insert(rows);
      expect(media.error).toBeNull();
      const [m1, m2, m3, m4, m5, o1] = rows.map((r) => r.id) as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      await faces([
        { mediaId: m1, x: 0.5, subjectId: sSub },
        { mediaId: m1, x: 0.1, subjectId: gSub },
        { mediaId: m1, x: 0.3, clusterId: cluster },
        { mediaId: m1, x: 0.7, subjectId: sSub },
        { mediaId: m2, x: 0.4, subjectId: sSub },
        { mediaId: m3, x: 0.6, subjectId: gSub },
        { mediaId: m3, x: 0.2, subjectId: remSub },
        { mediaId: m3, x: 0.4, subjectId: blkSub },
        { mediaId: m3, x: 0.05 },
        ...[m4, m5].flatMap((m) => [
          { mediaId: m, x: 0.1, subjectId: sSub },
          { mediaId: m, x: 0.3, subjectId: gSub },
          { mediaId: m, x: 0.5, clusterId: cluster },
        ]),
        { mediaId: o1, x: 0.2, subjectId: sSub },
      ]);

      return {
        a,
        s,
        g,
        rem,
        blk,
        out,
        event,
        other,
        subEventId,
        cluster,
        m1,
        m2,
        m3,
        m4,
        m5,
        o1,
      };
    }

    const ids = (page: { media: { id: string }[] }) => page.media.map((m) => m.id).sort();
    const person = (userId: string, fullName: string) => ({ kind: 'person', userId, fullName });

    it("returns the subject their own photos, and everyone else the page a stranger's id gets", async () => {
      const f = await fixture();
      const query = (viewerId: string, personId: string, extra = {}) =>
        albumStore.query(f.event.id, { viewerId, personId, limit: 50, ...extra });

      // Find My Photos: the subject's published photos only (D-46).
      const mine = await query(f.s.id, f.s.id);
      expect(ids(mine)).toEqual([f.m1, f.m2].sort());
      expect(mine.sectionCounts).toEqual([{ subEventId: f.subEventId, count: 2 }]);

      // The Admin and another Guest: identical to a stranger with a subject and no face, and to
      // an id that names nobody, so the answer never says who turned Do Not Publish on (D-176).
      for (const viewer of [f.a.id, f.g.id]) {
        const hidden = await query(viewer, f.s.id);
        expect(hidden).toEqual({ media: [], sectionCounts: [], changeNumber: expect.any(Number) });
        expect(await query(viewer, f.out.id)).toEqual(hidden);
        expect(await query(viewer, randomUUID())).toEqual(hidden);
        expect(
          await query(viewer, f.s.id, { subEventId: f.subEventId, uploaderId: f.a.id }),
        ).toEqual(hidden);
      }

      // A person nobody hides is found by every viewer, stacked with the uploader filter.
      for (const viewer of [f.a.id, f.g.id, f.s.id]) {
        expect(ids(await query(viewer, f.g.id, { uploaderId: f.a.id }))).toEqual(
          [f.m1, f.m3].sort(),
        );
      }
      // A removed member's photos stay findable by person, as by uploader (D-148).
      expect(ids(await query(f.a.id, f.rem.id))).toEqual([f.m3]);

      // The rule is per event: in the other event the subject has it off, so the Admin finds
      // them, and the subject's photos there never leak into this event.
      const elsewhere = await albumStore.query(f.other.id, {
        viewerId: f.a.id,
        personId: f.s.id,
        limit: 50,
      });
      expect(ids(elsewhere)).toEqual([f.o1]);
    }, 120_000);

    it('keeps a former member with Do Not Publish on hidden from everyone but themselves (D-175, D-176)', async () => {
      const f = await fixture();
      await Promise.all([setDnp(f.event.id, f.rem.id), setDnp(f.event.id, f.blk.id)]);

      for (const former of [f.rem, f.blk]) {
        const find = (viewerId: string) =>
          albumStore.query(f.event.id, { viewerId, personId: former.id, limit: 50 });
        // The page an id that names nobody gets, for the Admin and for a Guest.
        for (const viewer of [f.a.id, f.g.id]) {
          expect(await find(viewer)).toEqual({
            media: [],
            sectionCounts: [],
            changeNumber: expect.any(Number),
          });
        }
        expect(ids(await find(former.id))).toEqual([f.m3]);

        const [subject] = await owner`
          select public.face_hidden(s.id, ${f.event.id}, ${f.g.id}) as from_guest,
            public.face_hidden(s.id, ${f.event.id}, null) as from_nobody,
            public.face_hidden(s.id, ${f.event.id}, ${former.id}) as from_self
          from public.subject s where s.user_id = ${former.id}`;
        expect(subject).toEqual({ from_guest: true, from_nobody: true, from_self: false });
      }
    }, 120_000);

    it('names the subject in the strip to the subject only, left to right, each identity once, and restricts Unknown clusters to the Admin (D-176, D-213)', async () => {
      const f = await fixture();
      const unknown = { kind: 'unknown', clusterId: f.cluster };
      const guest = person(f.g.id, 'Faces Guest');

      // Guests (including the subject) never receive Unknown clusters (D-213).
      expect(await faceStore.photoFaces(f.event.id, f.m1, f.s.id)).toEqual([
        guest,
        person(f.s.id, 'Faces Subject'),
      ]);
      expect(await faceStore.photoFaces(f.event.id, f.m1, f.g.id)).toEqual([guest]);
      expect(await faceStore.photoFaces(f.event.id, f.m1, f.a.id)).toEqual([guest, unknown]);
      for (const viewer of [f.a.id, f.g.id]) {
        expect(await faceStore.photoFaces(f.event.id, f.m2, viewer)).toEqual([]);
      }

      // m3: the removed and the blocked member, and the face with neither a match nor a cluster,
      // are left off for every viewer, the Admin included (D-176).
      for (const viewer of [f.a.id, f.g.id, f.s.id]) {
        expect(await faceStore.photoFaces(f.event.id, f.m3, viewer)).toEqual([guest]);
      }

      // In the other event Do Not Publish is off, so the Admin sees the subject named.
      expect(await faceStore.photoFaces(f.other.id, f.o1, f.a.id)).toEqual([
        person(f.s.id, 'Faces Subject'),
      ]);
    }, 120_000);

    it('answers null for a photo that is not a published, undeleted photo of this event', async () => {
      const f = await fixture();
      for (const mediaId of [f.m4, f.m5, f.o1, randomUUID()]) {
        for (const viewer of [f.a.id, f.s.id]) {
          await expect(faceStore.photoFaces(f.event.id, mediaId, viewer)).resolves.toBeNull();
        }
      }
      // This event's photo asked for under the other event is null too.
      await expect(faceStore.photoFaces(f.other.id, f.m1, f.a.id)).resolves.toBeNull();
    }, 120_000);

    it('lists the subject in People to the subject only, and never a removed or blocked member', async () => {
      const f = await fixture();
      const guest = {
        userId: f.g.id,
        fullName: 'Faces Guest',
        photoCount: 2,
        avatarKey: null,
        dnpActive: false,
      };
      const subject = {
        userId: f.s.id,
        fullName: 'Faces Subject',
        photoCount: 2,
        avatarKey: null,
        dnpActive: true,
      };

      // Both have two published photos; the tie sorts by name.
      expect(await faceStore.people(f.event.id, f.s.id)).toEqual([guest, subject]);
      for (const viewer of [f.a.id, f.g.id]) {
        expect(await faceStore.people(f.event.id, viewer)).toEqual([guest]);
      }
      expect(await faceStore.people(f.other.id, f.a.id)).toEqual([
        { ...subject, photoCount: 1, dnpActive: false },
      ]);
    }, 120_000);

    it('finds an Unknown cluster only in published photos for the Admin, never for Guests and never through a matched face (D-213)', async () => {
      const f = await fixture();
      const adminPage = await albumStore.query(f.event.id, {
        viewerId: f.a.id,
        clusterId: f.cluster,
        limit: 50,
      });
      expect(ids(adminPage)).toEqual([f.m1]);
      expect(
        await albumStore.query(f.event.id, {
          viewerId: f.a.id,
          clusterId: randomUUID(),
          limit: 50,
        }),
      ).toEqual({ media: [], sectionCounts: [], changeNumber: expect.any(Number) });

      // Guests cannot filter by Unknown clusters (spec-product-02, D-213).
      for (const viewer of [f.g.id, f.s.id]) {
        const guestPage = await albumStore.query(f.event.id, {
          viewerId: viewer,
          clusterId: f.cluster,
          limit: 50,
        });
        expect(guestPage).toEqual({
          media: [],
          sectionCounts: [],
          changeNumber: expect.any(Number),
        });
      }
      // A matched face cannot carry a cluster, so a cluster never leads to a named person.
      const sSub = IdRow.parse(
        (await owner`select id from public.subject where user_id = ${f.s.id}`)[0],
      ).id;
      await expect(
        faces([{ mediaId: f.m2, x: 0.8, subjectId: sSub, clusterId: f.cluster }]),
      ).rejects.toMatchObject({ code: '23514', constraint_name: 'face_cluster_check' });
      // Both filters at once is refused in the database too, not only by the contract.
      await expect(
        albumStore.query(f.event.id, {
          viewerId: f.a.id,
          personId: f.g.id,
          clusterId: f.cluster,
          limit: 50,
        }),
      ).rejects.toMatchObject({ code: '22023' });
    }, 120_000);

    it('hides dnp_shared faces in list_album, list_people and list_photo_faces for every viewer without surfacing them as Unknown (D-212)', async () => {
      const f = await fixture();
      const sharedOnly = photo(f.event.id, f.subEventId, f.a.id);
      const sharedClusterPhoto = photo(f.event.id, f.subEventId, f.a.id);
      const inserted = await admin.from('media').insert([sharedOnly, sharedClusterPhoto]);
      expect(inserted.error).toBeNull();
      const sSub = IdRow.parse(
        (await owner`select id from public.subject where user_id = ${f.s.id}`)[0],
      ).id;
      const sharedCluster = randomUUID();
      await faces([
        { mediaId: sharedOnly.id, x: 0.25, subjectId: sSub, dnpShared: true },
        { mediaId: sharedClusterPhoto.id, x: 0.5, clusterId: sharedCluster, dnpShared: true },
      ]);

      // Even the matched DNP subject cannot find the shared-only photo via Find My Photos,
      // People count excludes it, and Recognized Faces never lists it as person or Unknown.
      for (const viewer of [f.s.id, f.a.id, f.g.id]) {
        const byPerson = await albumStore.query(f.event.id, {
          viewerId: viewer,
          personId: f.s.id,
          limit: 50,
        });
        expect(ids(byPerson)).not.toContain(sharedOnly.id);
        if (viewer === f.s.id) {
          expect(ids(byPerson)).toEqual([f.m1, f.m2].sort());
          expect(byPerson.sectionCounts).toEqual([{ subEventId: f.subEventId, count: 2 }]);
        }

        const byCluster = await albumStore.query(f.event.id, {
          viewerId: viewer,
          clusterId: sharedCluster,
          limit: 50,
        });
        expect(byCluster).toEqual({
          media: [],
          sectionCounts: [],
          changeNumber: expect.any(Number),
        });

        expect(await faceStore.photoFaces(f.event.id, sharedOnly.id, viewer)).toEqual([]);
        expect(await faceStore.photoFaces(f.event.id, sharedClusterPhoto.id, viewer)).toEqual([]);
      }

      const peopleForSelf = await faceStore.people(f.event.id, f.s.id);
      expect(peopleForSelf.find((p) => p.userId === f.s.id)?.photoCount).toBe(2);
    }, 120_000);

    it('keeps the new functions from the publishable key and signed-in clients', async () => {
      const f = await fixture();
      for (const client of [anon, await signedInClient(f.s)]) {
        const calls = [
          client.rpc('face_hidden', {
            p_subject_id: randomUUID(),
            p_event_id: f.event.id,
            p_viewer_id: f.s.id,
          }),
          client.rpc('list_people', { p_event_id: f.event.id, p_viewer_id: f.s.id }),
          client.rpc('list_photo_faces', {
            p_event_id: f.event.id,
            p_media_id: f.m1,
            p_viewer_id: f.s.id,
          }),
          client.rpc('list_album', {
            p_event_id: f.event.id,
            p_viewer_id: f.s.id,
            p_person_id: f.s.id,
          }),
        ];
        for (const result of await Promise.all(calls)) {
          expect(result.error).not.toBeNull();
        }
      }
    }, 120_000);
  });

  describe('S-24 review queue: manual_blur_region.state, keep_photo_flags, keep_blur_region and list queries (D-181)', () => {
    const subEvents = createSubEventStore(db);
    const blurRegions = createBlurRegionStore(db);
    const photoFlags = createPhotoFlagStore(db);
    const reviewQueue = createReviewQueueStore(db);
    const RECT = { x: 0.1, y: 0.2, width: 0.3, height: 0.25 };

    class Rollback extends Error {}

    async function seedPhoto(
      eventId: string,
      subEventId: string,
      uploader: string,
      role: 'admin' | 'guest' | 'photographer',
      { processed = true, capturedAt = new Date().toISOString() } = {},
    ) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const result = await admin.from('media').insert({
        id,
        event_id: eventId,
        sub_event_id: subEventId,
        uploader_user_id: uploader,
        uploader_role_at_upload: role,
        captured_at: capturedAt,
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: now,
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
        createNamedUser('S24 Admin'),
        createNamedUser('S24 Guest'),
        createNamedUser('S24 Other Guest'),
        createNamedUser('S24 Photographer'),
        createNamedUser('S24 Pending'),
        createNamedUser('S24 Blocked'),
        createNamedUser('S24 Removed'),
        createNamedUser('S24 Outsider'),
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

    async function blurMessagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
      const rows = await sql`
        select msg_id from pgmq.q_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}
        union all
        select msg_id from pgmq.a_jobs
        where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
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

    it('denies anon/authenticated read/write on photo_flag & manual_blur_region and execute on keep_photo_flags & keep_blur_region, and enforces state check', async () => {
      const f = await fixture();
      const regionId = randomUUID();
      const seededRegion = await admin.from('manual_blur_region').insert({
        id: regionId,
        media_id: f.photo,
        drawn_by_user_id: f.g.id,
        ...RECT,
      });
      expect(seededRegion.error).toBeNull();
      const seededFlag = await admin
        .from('photo_flag')
        .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
      expect(seededFlag.error).toBeNull();

      const guest = await signedInClient(f.g);
      const adminClient = await signedInClient(f.a);
      for (const client of [anon, guest, adminClient]) {
        for (const table of ['photo_flag', 'manual_blur_region'] as const) {
          const read = await client.from(table).select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
        }
        const insFlag = await client
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id });
        expect(insFlag.error).not.toBeNull();
        await client.from('photo_flag').update({ state: 'kept' }).eq('media_id', f.photo);
        await client.from('photo_flag').delete().eq('media_id', f.photo);

        const insRegion = await client.from('manual_blur_region').insert({
          id: randomUUID(),
          media_id: f.photo,
          drawn_by_user_id: f.g2.id,
          ...RECT,
        });
        expect(insRegion.error).not.toBeNull();
        await client.from('manual_blur_region').update({ state: 'kept' }).eq('id', regionId);
        await client.from('manual_blur_region').delete().eq('id', regionId);

        const rpcKeepFlags = await client.rpc('keep_photo_flags', {
          p_media_id: f.photo,
          p_user_id: f.a.id,
        });
        expect(rpcKeepFlags.error).not.toBeNull();
        const rpcKeepRegion = await client.rpc('keep_blur_region', {
          p_region_id: regionId,
          p_user_id: f.a.id,
        });
        expect(rpcKeepRegion.error).not.toBeNull();
      }

      // manual_blur_region_state_check rejects invalid state and defaults to open.
      const badState = await admin.from('manual_blur_region').insert({
        id: randomUUID(),
        media_id: f.photo,
        drawn_by_user_id: f.g2.id,
        state: 'removed',
        ...RECT,
      });
      expect(badState.error?.code).toBe('23514');

      const regionRow = await admin
        .from('manual_blur_region')
        .select('state')
        .eq('id', regionId)
        .single();
      expect(regionRow.data).toEqual({ state: 'open' });
    });

    it('sets open vs kept state in add_blur_region for Guest vs Admin while BlurRegionStore.list returns both', async () => {
      const f = await fixture();
      const guestRegionId = randomUUID();
      const adminRegionId = randomUUID();

      await rolledBack(async (tx) => {
        await tx`set local role service_role`;
        try {
          const [guestRow] = await tx`
            select * from public.add_blur_region(
              p_region_id => ${guestRegionId}, p_media_id => ${f.photo}, p_user_id => ${f.g.id},
              p_x => ${RECT.x}, p_y => ${RECT.y}, p_width => ${RECT.width}, p_height => ${RECT.height}
            )`;
          expect(guestRow?.outcome).toBe('added');

          const [adminRow] = await tx`
            select * from public.add_blur_region(
              p_region_id => ${adminRegionId}, p_media_id => ${f.photo}, p_user_id => ${f.a.id},
              p_x => ${RECT.x}, p_y => ${RECT.y}, p_width => ${RECT.width}, p_height => ${RECT.height}
            )`;
          expect(adminRow?.outcome).toBe('added');

          const states = await tx<{ id: string; state: string }[]>`
            select id, state from public.manual_blur_region
            where id in (${guestRegionId}, ${adminRegionId})`;
          expect(new Map(states.map((s) => [s.id, s.state]))).toEqual(
            new Map([
              [guestRegionId, 'open'],
              [adminRegionId, 'kept'],
            ]),
          );
        } finally {
          await tx`reset role`;
        }
      });

      // Verify BlurRegionStore.list returns both open and kept regions for Admin.
      await admin.from('manual_blur_region').insert([
        {
          id: guestRegionId,
          media_id: f.photo,
          drawn_by_user_id: f.g.id,
          state: 'open',
          ...RECT,
        },
        {
          id: adminRegionId,
          media_id: f.photo,
          drawn_by_user_id: f.a.id,
          state: 'kept',
          ...RECT,
        },
      ]);
      const allForAdmin = await blurRegions.list(f.photo, null);
      expect(allForAdmin.map((r) => r.id).sort()).toEqual([adminRegionId, guestRegionId].sort());
    });

    it('enforces keep_photo_flags and keep_blur_region refusal order, idempotency, closed/archived allowance, and re-flagging', async () => {
      const f = await fixture();
      const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
        processed: false,
      });
      const deleted = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
      await admin.from('media').update({ deleted_at: new Date().toISOString() }).eq('id', deleted);

      const openRegionId = randomUUID();
      const deletedPhotoRegionId = randomUUID();
      await admin.from('manual_blur_region').insert([
        { id: openRegionId, media_id: f.photo, drawn_by_user_id: f.g.id, state: 'open', ...RECT },
        {
          id: deletedPhotoRegionId,
          media_id: deleted,
          drawn_by_user_id: f.g.id,
          state: 'open',
          ...RECT,
        },
      ]);

      // Two Guests flag the photo.
      await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({ outcome: 'flagged' });
      await expect(photoFlags.flag(f.photo, f.g2.id)).resolves.toEqual({ outcome: 'flagged' });

      // 404 not_found for unknown, unprocessed, deleted photo/region.
      for (const badMedia of [randomUUID(), unprocessed, deleted]) {
        await expect(reviewQueue.keepPhotoFlags(badMedia, f.a.id)).resolves.toEqual({
          outcome: 'not_found',
        });
      }
      for (const badRegion of [randomUUID(), deletedPhotoRegionId]) {
        await expect(reviewQueue.keepBlurRegion(badRegion, f.a.id)).resolves.toEqual({
          outcome: 'not_found',
        });
      }

      // 403 not_member for non-active members.
      for (const user of [f.pen, f.blk, f.rem, f.out]) {
        await expect(reviewQueue.keepPhotoFlags(f.photo, user.id)).resolves.toEqual({
          outcome: 'not_member',
        });
        await expect(reviewQueue.keepBlurRegion(openRegionId, user.id)).resolves.toEqual({
          outcome: 'not_member',
        });
      }

      // 403 wrong_role for active Guest and Photographer.
      for (const user of [f.g, f.p]) {
        await expect(reviewQueue.keepPhotoFlags(f.photo, user.id)).resolves.toEqual({
          outcome: 'wrong_role',
        });
        await expect(reviewQueue.keepBlurRegion(openRegionId, user.id)).resolves.toEqual({
          outcome: 'wrong_role',
        });
      }

      // Allowed while album is closed and event is archived.
      await admin
        .from('event')
        .update({ album_open: false, archived_at: new Date().toISOString() })
        .eq('id', f.event.id);

      await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
        outcome: 'kept',
        keptCount: 2,
      });
      await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
        outcome: 'kept',
        keptCount: 0,
      });

      // Guest whose flag is kept stays blocked from re-flagging; a third Guest brings photo back.
      await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
        outcome: 'already_flagged',
      });
      const g3 = await createNamedUser('S24 Third Guest');
      await addMember(f.event.id, g3.id, 'guest', 'active');
      await expect(photoFlags.flag(f.photo, g3.id)).resolves.toEqual({ outcome: 'flagged' });
      const flagsPage = await reviewQueue.listFlags(f.event.id, { limit: 50 });
      expect(flagsPage.openCount).toBe(1);
      expect(flagsPage.rows[0]?.flagCount).toBe(1);

      // keep_blur_region sets state='kept' without enqueuing blur_region, and is idempotent.
      await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
        outcome: 'kept',
      });
      await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
        outcome: 'kept',
      });
      expect(await blurMessagesFor(owner, f.photo)).toBe(0);
      const keptRegion = await admin
        .from('manual_blur_region')
        .select('state')
        .eq('id', openRegionId)
        .single();
      expect(keptRegion.data).toEqual({ state: 'kept' });

      // Soft-deleted event answers not_found.
      await admin
        .from('event')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', f.event.id);
      await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
        outcome: 'not_found',
      });
      await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
        outcome: 'not_found',
      });
    });

    it('lists and keyset-paginates open flags and blur regions against Postgres, excluding unpublished and deleted media', async () => {
      const f = await fixture();
      // Departed Guest uploaded and drew regions, then left; their name must still resolve.
      const departedPhoto = await seedPhoto(f.event.id, f.subEventId, f.rem.id, 'guest');
      const clearedPhoto = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
      const deletedPhoto = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
      await admin.from('media').update({ processed_at: null }).eq('id', clearedPhoto);
      await admin
        .from('media')
        .update({ deleted_at: new Date().toISOString() })
        .eq('id', deletedPhoto);

      // Two photos sharing the exact same millisecond in created_at to test tie-breaking.
      const sharedTs = '2026-12-10T15:00:00.123456+00:00';
      const olderTs = '2026-12-10T14:59:59.999999+00:00';
      await admin.from('photo_flag').insert([
        { media_id: f.photo, flagged_by_user_id: f.g.id, created_at: olderTs },
        { media_id: departedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
        { media_id: departedPhoto, flagged_by_user_id: f.g2.id, created_at: olderTs },
        { media_id: clearedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
        { media_id: deletedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
      ]);

      const flagPage1 = await reviewQueue.listFlags(f.event.id, { limit: 1 });
      expect(flagPage1.openCount).toBe(2);
      expect(flagPage1.rows).toHaveLength(2);
      expect(flagPage1.rows[0]?.media.id).toBe(departedPhoto);
      expect(flagPage1.rows[0]?.media.uploaderName).toBe('S24 Removed');
      expect(flagPage1.rows[0]?.flagCount).toBe(2);

      const flagPage2 = await reviewQueue.listFlags(f.event.id, {
        limit: 1,
        cursor: {
          latestFlaggedAt: flagPage1.rows[0]!.latestFlaggedAt,
          mediaId: flagPage1.rows[0]!.media.id,
        },
      });
      expect(flagPage2.openCount).toBe(2);
      expect(flagPage2.rows).toHaveLength(1);
      expect(flagPage2.rows[0]?.media.id).toBe(f.photo);

      // Blur regions: 2 open (same timestamp tie-break), 1 kept, 1 on cleared photo, 1 on deleted photo.
      const r1 = randomUUID();
      const r2 = randomUUID();
      const [firstId, secondId] = r1 > r2 ? [r1, r2] : [r2, r1];
      await admin.from('manual_blur_region').insert([
        {
          id: firstId,
          media_id: departedPhoto,
          drawn_by_user_id: f.rem.id,
          state: 'open',
          created_at: sharedTs,
          ...RECT,
        },
        {
          id: secondId,
          media_id: f.photo,
          drawn_by_user_id: f.g.id,
          state: 'open',
          created_at: sharedTs,
          ...RECT,
        },
        {
          id: randomUUID(),
          media_id: f.photo,
          drawn_by_user_id: f.a.id,
          state: 'kept',
          created_at: sharedTs,
          ...RECT,
        },
        {
          id: randomUUID(),
          media_id: clearedPhoto,
          drawn_by_user_id: f.g.id,
          state: 'open',
          created_at: sharedTs,
          ...RECT,
        },
        {
          id: randomUUID(),
          media_id: deletedPhoto,
          drawn_by_user_id: f.g.id,
          state: 'open',
          created_at: sharedTs,
          ...RECT,
        },
      ]);

      const regPage1 = await reviewQueue.listBlurRegions(f.event.id, { limit: 1 });
      expect(regPage1.openCount).toBe(2);
      expect(regPage1.rows).toHaveLength(2);
      expect(regPage1.rows[0]?.region.id).toBe(firstId);

      const regPage2 = await reviewQueue.listBlurRegions(f.event.id, {
        limit: 1,
        cursor: {
          createdAt: regPage1.rows[0]!.region.createdAt,
          regionId: regPage1.rows[0]!.region.id,
        },
      });
      expect(regPage2.openCount).toBe(2);
      expect(regPage2.rows).toHaveLength(1);
      expect(regPage2.rows[0]?.region.id).toBe(secondId);
    });

    it('sets regions the Admin drew before S-24 to kept and leaves Guest regions open', async () => {
      const f = await fixture();
      const adminRegionId = randomUUID();
      const guestRegionId = randomUUID();
      const migration = readFileSync(
        path.resolve(
          __dirname,
          '../../../../../supabase/migrations/20261128144156_review_queue_admin_regions_kept.sql',
        ),
        'utf8',
      );

      await rolledBack(async (tx) => {
        // Both rows as S-19 wrote them, before add_blur_region knew the drawer's role.
        await tx`
          insert into public.manual_blur_region
            (id, media_id, drawn_by_user_id, x, y, width, height, state)
          values
            (${adminRegionId}, ${f.photo}, ${f.a.id}, 0.1, 0.2, 0.3, 0.25, 'open'),
            (${guestRegionId}, ${f.photo}, ${f.g.id}, 0.1, 0.2, 0.3, 0.25, 'open')`;
        const before = await blurMessagesFor(tx, f.photo);

        await tx.unsafe(migration);
        await tx.unsafe(migration);

        const rows = await tx`
          select id, state from public.manual_blur_region
          where id in (${adminRegionId}, ${guestRegionId})`;
        const state = new Map(rows.map((row) => [row.id as string, row.state as string]));
        expect(state.get(adminRegionId)).toBe('kept');
        expect(state.get(guestRegionId)).toBe('open');
        // The blur stays on the photo, so nothing is regenerated.
        expect(await blurMessagesFor(tx, f.photo)).toBe(before);
      });
    });
  });

  describe('S-29: activate_dnp, last-reference guard, event-scoped avatars and cancelJoinRequest retention (D-183)', () => {
    const events = createEventStore(db);
    const attendees = createAttendeeStore(db);
    const joinRequests = createJoinRequestStore(db);
    const albumStore = createAlbumStore(db);
    const faceStore = createFaceStore(db);
    const subEvents = createSubEventStore(db);
    const findProfile = createFindProfile(db);
    const updateProfile = createUpdateProfile(db);
    const consent = createConsentStore(db);
    const setAvatar = createSetAvatar(db);
    const invites = createInviteStore(db);

    class Rollback extends Error {}

    async function rolledBack(body: (tx: postgres.TransactionSql) => Promise<void>): Promise<void> {
      try {
        await owner.begin(async (tx) => {
          await body(tx);
          throw new Rollback();
        });
      } catch (error) {
        if (!(error instanceof Rollback)) throw error;
      }
    }

    async function reprocessCount(
      tx: postgres.TransactionSql,
      eventId: string,
      subjectId: string,
    ): Promise<number> {
      await tx`reset role`;
      try {
        const rows = await tx`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'reprocess'
            and message->>'event_id' = ${eventId}
            and message->>'subject_id' = ${subjectId}
          union all
          select msg_id from pgmq.a_jobs
          where message->>'job' = 'reprocess'
            and message->>'event_id' = ${eventId}
            and message->>'subject_id' = ${subjectId}`;
        return rows.length;
      } finally {
        await tx`set local role service_role`;
      }
    }

    it('persists profile notification toggles for the caller only', async () => {
      const [a, b] = await Promise.all([createNamedUser('Notify A'), createNamedUser('Notify B')]);
      const presignGet = (key: string) => Promise.resolve(`https://signed.test/${key}`);

      await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
        notifyApproval: true,
        notifyAlbum: true,
      });
      await expect(
        updateOwnProfile(updateProfile, a.id, { notifyApproval: false }),
      ).resolves.toEqual({
        notifyApproval: false,
        notifyAlbum: true,
      });
      await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
        notifyApproval: false,
        notifyAlbum: true,
      });
      await expect(getOwnProfile(findProfile, consent, presignGet, b.id)).resolves.toMatchObject({
        notifyApproval: true,
        notifyAlbum: true,
      });
      await expect(
        updateOwnProfile(updateProfile, randomUUID(), { notifyAlbum: false }),
      ).rejects.toMatchObject({ code: 'no_session' });
    });

    it('blocks activate_dnp and direct membership.dnp_activated_at writes for anon and authenticated', async () => {
      const [a, g] = await Promise.all([
        createNamedUser('DNP Admin'),
        createNamedUser('DNP Guest'),
      ]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');

      for (const client of [anon, await signedInClient(g), await signedInClient(a)]) {
        const rpc = await client.rpc('activate_dnp', {
          p_event_id: event.id,
          p_user_id: g.id,
        });
        expect(rpc.error).not.toBeNull();
        await client
          .from('membership')
          .update({ dnp_activated_at: new Date().toISOString() })
          .eq('event_id', event.id)
          .eq('user_id', g.id);
      }
      const row = await admin
        .from('membership')
        .select('dnp_activated_at')
        .eq('event_id', event.id)
        .eq('user_id', g.id)
        .single();
      expect(row.data).toEqual({ dnp_activated_at: null });
    });

    it('enforces activate_dnp preconditions, idempotency, archived vs deleted, and last-reference guard', async () => {
      const [a, g, pen, rem, blk, out] = await Promise.all([
        createNamedUser('S29 Admin'),
        createNamedUser('S29 Guest'),
        createNamedUser('S29 Pending'),
        createNamedUser('S29 Removed'),
        createNamedUser('S29 Blocked'),
        createNamedUser('S29 Outsider'),
      ]);
      const [event, other] = await Promise.all([createdEvent(a.id), createdEvent(a.id)]);
      await Promise.all([
        addMember(event.id, g.id, 'guest', 'active'),
        addMember(event.id, pen.id, 'guest', 'pending'),
        addMember(event.id, rem.id, 'guest', 'removed'),
        addMember(event.id, blk.id, 'guest', 'blocked'),
        addMember(other.id, g.id, 'guest', 'active'),
      ]);

      await rolledBack(async (tx) => {
        const txSql = tx as unknown as Sql;
        const txEvents = createEventStore(txSql);
        const txRefs = createReferenceStore(txSql);

        await tx`set local role service_role`;
        // 0 references -> no_accepted_reference
        await expect(txEvents.activateDoNotPublish(event.id, g.id)).resolves.toEqual({
          outcome: 'no_accepted_reference',
        });

        // Pending + rejected references only -> no_accepted_reference; accepted in other event -> still refused
        const [sub] = await tx`
          insert into public.subject (user_id) values (${g.id}) returning id`;
        const subjectId = (sub as { id: string }).id;
        const unitEmbedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
        const pendingRef = randomUUID();
        const rejectedRef = randomUUID();
        const otherAcceptedRef = randomUUID();
        await tx`
          insert into public.face_reference (id, subject_id, event_id, photo_key, status, reject_reason, embedding)
          values
            (${pendingRef}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${pendingRef}.jpg`}, 'pending', null, null),
            (${rejectedRef}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${rejectedRef}.jpg`}, 'rejected', 'no_face', null),
            (${otherAcceptedRef}, ${subjectId}, ${other.id}, ${`users/${g.id}/events/${other.id}/reference_${otherAcceptedRef}.jpg`}, 'accepted', null, ${unitEmbedding}::vector)`;

        await expect(txEvents.activateDoNotPublish(event.id, g.id)).resolves.toEqual({
          outcome: 'no_accepted_reference',
        });

        // Non-active members -> not_member
        for (const userId of [pen.id, rem.id, blk.id, out.id]) {
          await expect(txEvents.activateDoNotPublish(event.id, userId)).resolves.toEqual({
            outcome: 'not_member',
          });
        }

        // Add two accepted references in this event, activate DNP, verify idempotency and get_my_event
        const accepted1 = randomUUID();
        const accepted2 = randomUUID();
        await tx`
          insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)
          values
            (${accepted1}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${accepted1}.jpg`}, 'accepted', ${unitEmbedding}::vector),
            (${accepted2}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${accepted2}.jpg`}, 'accepted', ${unitEmbedding}::vector)`;

        const first = await txEvents.activateDoNotPublish(event.id, g.id);
        expect(first.outcome).toBe('activated');
        if (first.outcome !== 'activated') throw new Error('expected activated');
        expect(await reprocessCount(tx, event.id, subjectId)).toBe(1);

        const repeat = await txEvents.activateDoNotPublish(event.id, g.id);
        expect(repeat).toEqual({
          outcome: 'already_active',
          dnpActivatedAt: first.dnpActivatedAt,
        });
        expect(await reprocessCount(tx, event.id, subjectId)).toBe(1);

        const caller = await txEvents.findForCaller(event.id, g.id);
        expect(caller?.dnpActivatedAt).toBe(first.dnpActivatedAt);

        // Pending/rejected reference can still be deleted while DNP is active
        await expect(txRefs.remove(pendingRef, event.id, g.id)).resolves.toMatchObject({
          outcome: 'removed',
        });
        await expect(txRefs.remove(rejectedRef, event.id, g.id)).resolves.toMatchObject({
          outcome: 'removed',
        });
        // Deleting 1 of 2 accepted references succeeds and enqueues reprocess
        await expect(txRefs.remove(accepted1, event.id, g.id)).resolves.toMatchObject({
          outcome: 'removed',
        });
        expect(await reprocessCount(tx, event.id, subjectId)).toBe(2);

        // Deleting the last accepted reference while DNP is active in this event is refused
        await expect(txRefs.remove(accepted2, event.id, g.id)).resolves.toEqual({
          outcome: 'last_accepted_reference',
        });
        expect(await reprocessCount(tx, event.id, subjectId)).toBe(2);

        // Deleting the only accepted reference in `other` (where DNP is off) succeeds
        await expect(txRefs.remove(otherAcceptedRef, other.id, g.id)).resolves.toMatchObject({
          outcome: 'removed',
        });

        // Archived event allows activation; soft-deleted event returns not_found
        const archivedRef = randomUUID();
        await tx`update public.event set archived_at = now() where id = ${other.id}`;
        await tx`
          insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)
          values (${archivedRef}, ${subjectId}, ${other.id}, ${`users/${g.id}/events/${other.id}/reference_${archivedRef}.jpg`}, 'accepted', ${unitEmbedding}::vector)`;
        await expect(txEvents.activateDoNotPublish(other.id, g.id)).resolves.toMatchObject({
          outcome: 'activated',
        });

        await tx`update public.event set deleted_at = now() where id = ${other.id}`;
        await expect(txEvents.activateDoNotPublish(other.id, g.id)).resolves.toEqual({
          outcome: 'not_found',
        });
      });
    });

    it('refuses to delete the last accepted reference while another is only pending or rejected (root invariant 8)', async () => {
      const [a, g] = await Promise.all([
        createNamedUser('Last Reference Admin'),
        createNamedUser('Last Reference Guest'),
      ]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');

      await rolledBack(async (tx) => {
        const txSql = tx as unknown as Sql;
        const txRefs = createReferenceStore(txSql);
        await tx`set local role service_role`;
        const [sub] = await tx`
          insert into public.subject (user_id) values (${g.id}) returning id`;
        const subjectId = (sub as { id: string }).id;
        const embedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
        const add = async (status: string, reason: string | null) => {
          const id = randomUUID();
          await tx`
            insert into public.face_reference
              (id, subject_id, event_id, photo_key, status, reject_reason, embedding)
            values (${id}, ${subjectId}, ${event.id},
              ${`users/${g.id}/events/${event.id}/reference_${id}.jpg`}, ${status}, ${reason},
              ${status === 'accepted' ? embedding : null}::vector)`;
          return id;
        };
        const accepted = await add('accepted', null);
        const pending = await add('pending', null);
        await add('rejected', 'no_face');
        await expect(
          createEventStore(txSql).activateDoNotPublish(event.id, g.id),
        ).resolves.toMatchObject({ outcome: 'activated' });

        // The pending photo protects nobody until the worker accepts it.
        await expect(txRefs.remove(accepted, event.id, g.id)).resolves.toEqual({
          outcome: 'last_accepted_reference',
        });
        await tx`
          update public.face_reference set status = 'accepted', embedding = ${embedding}::vector
          where id = ${pending}`;
        await expect(txRefs.remove(accepted, event.id, g.id)).resolves.toMatchObject({
          outcome: 'removed',
        });
      });
    });

    it('retains removed row with dnp_activated_at intact and advances access_version on cancelJoinRequest', async () => {
      const [a, g] = await Promise.all([
        createNamedUser('Cancel Admin'),
        createNamedUser('Cancel Guest'),
      ]);
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const { guest } = await admin
        .from('invite')
        .select('token')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .is('revoked_at', null)
        .single()
        .then((r) => ({ guest: r.data as { token: string } }));
      await invites.join(g.id, { token: guest.token }, MAX_ACTIVE_GUESTS);
      const dnpTime = '2026-11-29T10:00:00.000Z';
      await admin
        .from('membership')
        .update({ dnp_activated_at: dnpTime })
        .eq('event_id', event.id)
        .eq('user_id', g.id);

      const result = await invites.cancelJoinRequest(event.id, g.id);
      expect(result).toEqual({ role: 'guest', status: 'removed' });

      const row = await admin
        .from('membership')
        .select('status, access_version, dnp_activated_at')
        .eq('event_id', event.id)
        .eq('user_id', g.id)
        .single();
      expect(row.data).toMatchObject({ status: 'removed', access_version: 2 });
      expect(
        new Date((row.data as { dnp_activated_at: string }).dnp_activated_at).toISOString(),
      ).toBe(dnpTime);
    });

    it('returns event-scoped avatars across attendees, join-requests, uploaders, and people', async () => {
      const [a, subject, viewer, rejoiner] = await Promise.all([
        createNamedUser('Avatar Admin'),
        createNamedUser('Avatar Subject'),
        createNamedUser('Avatar Viewer'),
        createNamedUser('Avatar Rejoiner'),
      ]);
      const [event1, event2] = await Promise.all([
        createdEvent(a.id, request({ approvalMode: 'manual' })),
        createdEvent(a.id),
      ]);
      await Promise.all([
        addMember(event1.id, subject.id, 'guest', 'active'),
        addMember(event1.id, viewer.id, 'guest', 'active'),
        addMember(event1.id, rejoiner.id, 'guest', 'pending'),
        addMember(event2.id, subject.id, 'guest', 'active'),
        addMember(event2.id, viewer.id, 'guest', 'active'),
      ]);
      const subjectKey = avatarKey(subject.id, randomUUID());
      const viewerKey = avatarKey(viewer.id, randomUUID());
      const rejoinerKey = avatarKey(rejoiner.id, randomUUID());
      await Promise.all([
        setAvatar(subject.id, subjectKey),
        setAvatar(viewer.id, viewerKey),
        setAvatar(rejoiner.id, rejoinerKey),
      ]);
      // Enable DNP only in event1 for subject and rejoiner; event2 has DNP off for everyone.
      await Promise.all([
        admin
          .from('membership')
          .update({ dnp_activated_at: iso(T0) })
          .eq('event_id', event1.id)
          .in('user_id', [subject.id, rejoiner.id]),
      ]);

      const [sub1] = (await subEvents.schedule(event1.id)) ?? [];
      const [sub2] = (await subEvents.schedule(event2.id)) ?? [];
      const [subjectRow] = await owner`
        insert into public.subject (user_id) values (${subject.id}) returning id`;
      const subjectId = (subjectRow as { id: string }).id;
      const m1 = randomUUID();
      const m2 = randomUUID();
      await owner`
        insert into public.media (
          id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload,
          captured_at, content_hash, size_bytes, upload_key, upload_thumb_key,
          public_key, public_thumb_key, uploaded_at, processed_at, variant_version
        ) values
          (${m1}, ${event1.id}, ${sub1!.id}, ${subject.id}, 'guest', now(), ${randomBytes(32).toString('hex')}, 100, ${`${m1}/upload.jpg`}, ${`${m1}/upload_thumb.webp`}, ${`${m1}/public_v1_a1b2c3d4e5f6.jpg`}, ${`${m1}/public_thumb_v1_a1b2c3d4e5f6.webp`}, now(), now(), 1),
          (${m2}, ${event2.id}, ${sub2!.id}, ${subject.id}, 'guest', now(), ${randomBytes(32).toString('hex')}, 100, ${`${m2}/upload.jpg`}, ${`${m2}/upload_thumb.webp`}, ${`${m2}/public_v1_a1b2c3d4e5f6.jpg`}, ${`${m2}/public_thumb_v1_a1b2c3d4e5f6.webp`}, now(), now(), 1)`;
      const faceEmbedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
      await owner`
        insert into public.face (media_id, x, y, width, height, embedding, matched_subject_id, similarity)
        values
          (${m1}, 0.1, 0.1, 0.2, 0.2, ${faceEmbedding}::vector, ${subjectId}, 0.95),
          (${m2}, 0.1, 0.1, 0.2, 0.2, ${faceEmbedding}::vector, ${subjectId}, 0.95)`;

      const presignGet = (key: string) => Promise.resolve(`https://signed.test/${key}`);

      // Attendees (Admin view): DNP subject's avatar is null; non-DNP viewer's is presigned.
      const attendeesRes = await listAttendees(events, attendees, event1.id, a.id, {}, presignGet);
      expect(attendeesRes.attendees.find((x) => x.userId === subject.id)?.avatar).toBeNull();
      expect(attendeesRes.attendees.find((x) => x.userId === viewer.id)?.avatar?.cacheKey).toBe(
        viewerKey,
      );

      // Pending Approvals (Admin view): returning DNP rejoiner's avatar is null.
      const pendingRes = await listPendingRequests(
        events,
        joinRequests,
        event1.id,
        a.id,
        {},
        presignGet,
      );
      expect(pendingRes.requests.find((x) => x.userId === rejoiner.id)?.avatar).toBeNull();

      // Uploaders in event1: subject sees own avatar; viewer/Admin see null.
      const upSelf = await listUploaders(events, albumStore, event1.id, subject.id, presignGet);
      expect(upSelf.uploaders[0]?.avatar?.cacheKey).toBe(subjectKey);
      const upOther = await listUploaders(events, albumStore, event1.id, viewer.id, presignGet);
      expect(upOther.uploaders[0]?.avatar).toBeNull();

      // Uploaders in event2 (no DNP): viewer sees subject's presigned avatar.
      const upEvent2 = await listUploaders(events, albumStore, event2.id, viewer.id, presignGet);
      expect(upEvent2.uploaders[0]?.avatar?.cacheKey).toBe(subjectKey);

      // People in event1: subject sees self with avatar; viewer does not see DNP subject.
      const pplSelf = await listPeople(events, faceStore, event1.id, subject.id, presignGet);
      expect(pplSelf.people).toHaveLength(1);
      expect(pplSelf.people[0]?.avatar?.cacheKey).toBe(subjectKey);
      const pplOther = await listPeople(events, faceStore, event1.id, viewer.id, presignGet);
      expect(pplOther.people).toEqual([]);

      // People in event2 (no DNP): viewer sees subject with presigned avatar.
      const pplEvent2 = await listPeople(events, faceStore, event2.id, viewer.id, presignGet);
      expect(pplEvent2.people[0]?.avatar?.cacheKey).toBe(subjectKey);
    });
  });
}
