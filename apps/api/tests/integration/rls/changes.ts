// SQL tests for S-57's change feed: event_change, media.change_number, number_media_change and
// list_changes (D-216, arch §1, root invariants 1, 2, 4 and 14).
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';
import { z } from 'zod';

import { createAlbumStore, listAlbum } from '../../../src/services/album';
import { createChangeStore, listChanges } from '../../../src/services/changes';
import { createSubEventStore } from '../../../src/services/sub-events';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

const Feed = z.strictObject({
  change_number: z.number(),
  reset: z.boolean(),
  // Strict, so a key, a thumbhash or anything about a face or a subject fails the parse.
  changed: z.array(
    z.strictObject({
      id: z.uuid(),
      sub_event_id: z.uuid(),
      captured_at: z.string(),
      uploader_user_id: z.uuid(),
      uploader_name: z.string(),
      uploader_role: z.string(),
      width: z.number().nullable(),
      height: z.number().nullable(),
      variant_version: z.number(),
    }),
  ),
  removed: z.array(z.uuid()),
  section_counts: z.array(z.strictObject({ sub_event_id: z.uuid(), count: z.number() })).nullable(),
});

export function registerChangeRlsTests(ctx: RlsEventHarness): void {
  const {
    db,
    store,
    owner,
    admin,
    anon,
    createNamedUser,
    signedInClient,
    createdEvent,
    addMember,
  } = ctx;

  describe('S-57 change feed (D-216)', () => {
    const subEvents = createSubEventStore(db);
    const albumStore = createAlbumStore(db);
    const changeStore = createChangeStore(db);
    const keys = (id: string, version: number) => ({
      public_key: `${id}/public_v${version}_a1b2c3d4e5f6.jpg`,
      public_thumb_key: `${id}/public_thumb_v${version}_a1b2c3d4e5f6.webp`,
      variant_version: version,
    });

    async function fixture() {
      const [a, g, p] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
      ]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
      if (subEventId === undefined) throw new Error('no sub-event found');
      return { a, g, p, eventId: event.id, subEventId };
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>;

    // An uploaded photo the worker has not finished, as complete_upload leaves it.
    async function upload(f: Fixture, uploaderId: string, role = 'guest', count = 1) {
      const ids = Array.from({ length: count }, () => randomUUID());
      const now = new Date().toISOString();
      const result = await admin.from('media').insert(
        ids.map((id) => ({
          id,
          event_id: f.eventId,
          sub_event_id: f.subEventId,
          uploader_user_id: uploaderId,
          uploader_role_at_upload: role,
          captured_at: now,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now,
        })),
      );
      expect(result.error).toBeNull();
      return ids;
    }

    async function update(id: string, fields: Record<string, unknown>) {
      const result = await admin.from('media').update(fields).eq('id', id);
      expect(result.error).toBeNull();
    }

    const publish = (id: string, version = 1) =>
      update(id, { ...keys(id, version), processed_at: new Date().toISOString() });

    async function published(f: Fixture, uploaderId: string, role = 'guest') {
      const [id] = await upload(f, uploaderId, role);
      await publish(id!);
      return id!;
    }

    async function numberOf(id: string) {
      const result = await admin.from('media').select('change_number').eq('id', id).single();
      expect(result.error).toBeNull();
      return (result.data as { change_number: number }).change_number;
    }

    async function feed(f: Fixture, viewerId: string, role: string, since?: number, limit = 200) {
      const [row] = await db`
        select public.list_changes(
          p_event_id => ${f.eventId},
          p_viewer_id => ${viewerId},
          p_role => ${role},
          p_since => ${since ?? null},
          p_limit => ${limit}
        ) as result`;
      return Feed.parse(row?.result);
    }

    it('numbers a photo when it enters the album, gets a new version, leaves and comes back, and at no other time', async () => {
      const f = await fixture();
      const [id] = await upload(f, f.g.id);
      const other = await fixture();
      await published(other, other.g.id);
      expect(await numberOf(id!)).toBe(0);

      await publish(id!);
      expect(await numberOf(id!)).toBe(1);
      // A write that changes nothing a viewer sees takes no number.
      await update(id!, { width: 1200, height: 800 });
      expect(await numberOf(id!)).toBe(1);
      await update(id!, keys(id!, 2));
      expect(await numberOf(id!)).toBe(2);
      await update(id!, { processed_at: null });
      expect(await numberOf(id!)).toBe(3);
      // Out of the album already, so its deletion is no second change.
      const [unseen] = await upload(f, f.g.id);
      await update(unseen!, { deleted_at: new Date().toISOString() });
      expect(await numberOf(unseen!)).toBe(0);
      await publish(id!, 3);
      expect(await numberOf(id!)).toBe(4);
      await update(id!, { deleted_at: new Date().toISOString() });
      expect(await numberOf(id!)).toBe(5);
      // The other event counted only its own photo.
      expect((await feed(other, other.g.id, 'guest')).change_number).toBe(1);
    });

    it('numbers a deletion made through delete_media', async () => {
      const f = await fixture();
      const id = await published(f, f.g.id);
      const [row] = await db`
        select outcome from public.delete_media(p_media_id => ${id}, p_user_id => ${f.g.id})`;
      expect(row?.outcome).toBe('deleted');
      expect((await feed(f, f.a.id, 'admin', 1)).removed).toEqual([id]);
    });

    it('answers what entered, changed and left since a number, with the counts', async () => {
      const f = await fixture();
      const kept = await published(f, f.g.id);
      const start = (await feed(f, f.g.id, 'guest')).change_number;
      expect(start).toBe(1);

      const added = await published(f, f.a.id, 'admin');
      const gone = await published(f, f.g.id);
      await update(gone, { deleted_at: new Date().toISOString() });
      await update(kept, keys(kept, 2));

      const answer = await feed(f, f.g.id, 'guest', start);
      expect(answer).toMatchObject({ change_number: 5, reset: false, removed: [gone] });
      expect(answer.changed.map((m) => [m.id, m.variant_version, m.uploader_name])).toEqual([
        [added, 1, 'Admin'],
        [kept, 2, 'Guest'],
      ]);
      expect(answer.section_counts).toEqual([{ sub_event_id: f.subEventId, count: 2 }]);

      const empty = { change_number: 5, reset: false, changed: [], removed: [] };
      expect(await feed(f, f.g.id, 'guest', 5)).toEqual({ ...empty, section_counts: null });
      expect(await feed(f, f.g.id, 'guest')).toEqual({ ...empty, section_counts: null });
      // The album page reports the same number.
      const page = await albumStore.query(f.eventId, { viewerId: f.g.id, limit: 50 });
      expect(page.changeNumber).toBe(5);
    });

    it('answers a reset above the number and past the limit, and not at the limit', async () => {
      const f = await fixture();
      for (const id of await upload(f, f.g.id, 'guest', 3)) await publish(id);
      const reset = {
        change_number: 3,
        reset: true,
        changed: [],
        removed: [],
        section_counts: null,
      };
      expect(await feed(f, f.g.id, 'guest', 4)).toEqual(reset);
      expect(await feed(f, f.g.id, 'guest', 0, 2)).toEqual(reset);
      const full = await feed(f, f.g.id, 'guest', 0, 3);
      expect(full.reset).toBe(false);
      expect(full.changed).toHaveLength(3);
    });

    it('gives a Photographer their own photos only, in both lists, and no counts (D-08)', async () => {
      const f = await fixture();
      const mine = await published(f, f.p.id, 'photographer');
      const mineGone = await published(f, f.p.id, 'photographer');
      const theirs = await published(f, f.g.id);
      const theirsGone = await published(f, f.g.id);
      for (const id of [mineGone, theirsGone]) {
        await update(id, { deleted_at: new Date().toISOString() });
      }

      const answer = await feed(f, f.p.id, 'photographer', 0);
      expect(answer.changed.map((m) => m.id)).toEqual([mine]);
      expect(answer.removed).toEqual([mineGone]);
      expect(answer.section_counts).toBeNull();
      expect(answer.change_number).toBe(6);

      const guest = await feed(f, f.g.id, 'guest', 0);
      expect(guest.changed.map((m) => m.id)).toEqual([mine, theirs]);
      expect(guest.removed).toEqual([mineGone, theirsGone]);
    });

    it('answers through the API by the stored membership, and refuses anyone the event no longer admits', async () => {
      const f = await fixture();
      const mine = await published(f, f.p.id, 'photographer');
      const theirs = await published(f, f.g.id);
      const ask = (userId: string) =>
        listChanges(store, changeStore, f.eventId, userId, { since: 0 });

      const photographer = await ask(f.p.id);
      expect(photographer.changed.map((m) => m.id)).toEqual([mine]);
      expect(photographer).toMatchObject({ changeNumber: 2, reset: false, sectionCounts: null });
      const guest = await ask(f.g.id);
      expect(guest.changed.map((m) => m.id)).toEqual([mine, theirs]);
      expect(guest.sectionCounts).toEqual([{ subEventId: f.subEventId, count: 2 }]);
      // The feed's item is the album page's item.
      const page = await listAlbum(store, albumStore, f.eventId, f.g.id, {});
      expect(page.changeNumber).toBe(2);
      const byId = (x: { id: string }, y: { id: string }) => x.id.localeCompare(y.id);
      expect([...guest.changed].sort(byId)).toEqual([...page.media].sort(byId));
      expect(await listChanges(store, changeStore, f.eventId, f.g.id, {})).toMatchObject({
        changeNumber: 2,
        changed: [],
      });

      const outsider = await createNamedUser('Outsider');
      await expect(ask(outsider.id)).rejects.toMatchObject({ code: 'not_member' });

      // Deleted an hour ago: the Admin and the Guest keep it, the Photographer does not (D-185).
      const HOUR = 60 * 60 * 1000;
      const deletedAgo = async (ms: number) => {
        const at = new Date(Date.now() - ms).toISOString();
        const result = await admin.from('event').update({ deleted_at: at }).eq('id', f.eventId);
        expect(result.error).toBeNull();
      };
      await deletedAgo(HOUR);
      expect((await ask(f.a.id)).changed).toHaveLength(2);
      expect((await ask(f.g.id)).changed).toHaveLength(2);
      await expect(ask(f.p.id)).rejects.toMatchObject({ code: 'not_found' });
      await deletedAgo(14 * 24 * HOUR + HOUR);
      await expect(ask(f.g.id)).rejects.toMatchObject({ code: 'not_found' });
    });

    it('puts a photo the worker has not finished in no answer, its uploader included (root invariant 1)', async () => {
      const f = await fixture();
      const [waiting] = await upload(f, f.p.id, 'photographer');
      await published(f, f.g.id);
      for (const [viewer, role] of [
        [f.p.id, 'photographer'],
        [f.g.id, 'guest'],
        [f.a.id, 'admin'],
      ] as const) {
        expect(JSON.stringify(await feed(f, viewer, role, 0))).not.toContain(waiting);
      }
    });

    it('gives a Do Not Publish subject, another Guest and the Admin one answer, with the photo in it (root invariant 4)', async () => {
      const f = await fixture();
      const id = await published(f, f.a.id, 'admin');
      const subject = await admin.from('subject').insert({ user_id: f.g.id }).select('id').single();
      expect(subject.error).toBeNull();
      const variant = await admin.from('dnp_subject').insert({
        media_id: id,
        subject_id: (subject.data as { id: string }).id,
        variant_key: `${id}/${(subject.data as { id: string }).id}_v1_a1b2c3d4e5f6.jpg`,
        variant_thumb_key: `${id}/${(subject.data as { id: string }).id}_thumb_v1_a1b2c3d4e5f6.webp`,
      });
      expect(variant.error).toBeNull();
      const guest = await createNamedUser('Other Guest');
      await addMember(f.eventId, guest.id, 'guest', 'active');

      const own = await feed(f, f.g.id, 'guest', 0);
      expect(own.changed.map((m) => m.id)).toEqual([id]);
      expect(await feed(f, guest.id, 'guest', 0)).toEqual(own);
      expect(await feed(f, f.a.id, 'admin', 0)).toEqual(own);
    });

    it('never shows a number while a lower one is uncommitted', async () => {
      const f = await fixture();
      const [first, second] = await upload(f, f.g.id, 'guest', 2);
      const publishIn = (sql: typeof owner, id: string) => {
        const k = keys(id, 1);
        return sql`
          update public.media
          set public_key = ${k.public_key}, public_thumb_key = ${k.public_thumb_key},
              variant_version = 1, processed_at = now()
          where id = ${id}`;
      };

      let secondDone = false;
      let blocked: Promise<unknown> = Promise.resolve();
      await owner.begin(async (tx) => {
        await publishIn(tx as unknown as typeof owner, first!);
        const [self] = await tx`select pg_backend_pid() as pid`;
        blocked = publishIn(owner, second!).then(() => {
          secondDone = true;
        });
        // Wait until the second write is queued behind this transaction's row lock.
        for (let tries = 0; ; tries += 1) {
          const [waiting] = await db`
            select count(*)::int as n from pg_stat_activity
            where ${self!.pid as number} = any (pg_blocking_pids(pid))`;
          if (waiting?.n === 1) break;
          if (tries === 200) throw new Error('the second write never waited');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(secondDone).toBe(false);
        expect(await feed(f, f.g.id, 'guest', 0)).toMatchObject({ change_number: 0, changed: [] });
      });
      await blocked;
      expect([await numberOf(first!), await numberOf(second!)]).toEqual([1, 2]);
      const answer = await feed(f, f.g.id, 'guest', 0);
      expect(answer.changed.map((m) => m.id)).toEqual([first, second]);
    });

    it('refuses a call with no viewer or an unknown role', async () => {
      const f = await fixture();
      await expect(feed(f, f.g.id, 'stranger', 0)).rejects.toMatchObject({ code: '22023' });
      await expect(
        db`select public.list_changes(p_event_id => ${f.eventId}, p_viewer_id => null, p_role => 'guest')`,
      ).rejects.toMatchObject({ code: '22023' });
    });

    it('shows phones no row of event_change, lets nobody but the trigger write it, and lets phones call no function (root invariant 14)', async () => {
      const f = await fixture();
      await published(f, f.g.id);
      const asAdmin = await signedInClient(f.a);
      for (const client of [anon, asAdmin]) {
        const read = await client.from('event_change').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        const call = await client.rpc('list_changes', {
          p_event_id: f.eventId,
          p_viewer_id: f.a.id,
          p_role: 'admin',
        });
        expect(call.error?.code).toBe('42501');
      }
      for (const client of [anon, asAdmin, admin]) {
        const write = await client
          .from('event_change')
          .update({ last_number: 99 })
          .eq('event_id', f.eventId);
        expect(write.error?.code).toBe('42501');
      }
      const inRealtime = await owner`
        select 1 from pg_catalog.pg_publication_tables
        where schemaname = 'public' and tablename = 'event_change'`;
      expect([...inRealtime]).toEqual([]);
    });
  });
}
