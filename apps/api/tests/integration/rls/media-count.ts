// SQL tests for S-87's stored photo counts: media_count, keep_media_count, media_count_drift, and
// list_album and list_changes reading them (D-216, D-220, root invariants 1, 4 and 14).
import { randomBytes, randomUUID } from 'node:crypto';

import { describe, expect } from '@jest/globals';

import { createAlbumStore, listAlbum } from '../../../src/services/album';
import { createChangeStore, listChanges } from '../../../src/services/changes';
import { createSubEventStore } from '../../../src/services/sub-events';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

export function registerMediaCountRlsTests(ctx: RlsEventHarness): void {
  const {
    db,
    store,
    owner,
    admin,
    anon,
    HOUR,
    createNamedUser,
    signedInClient,
    createdEvent,
    addMember,
  } = ctx;

  describe('S-87 stored photo counts (D-220)', () => {
    const subEvents = createSubEventStore(db);
    const albumStore = createAlbumStore(db);
    const changeStore = createChangeStore(db);
    const now = () => new Date().toISOString();

    async function fixture() {
      const [a, g, p] = await Promise.all([
        createNamedUser('Admin'),
        createNamedUser('Guest'),
        createNamedUser('Photographer'),
      ]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      const [first, second, third] = ((await subEvents.schedule(event.id)) ?? []).map((s) => s.id);
      if (!first || !second || !third) throw new Error('expected three sub-events');
      return { a, g, p, eventId: event.id, first, second, third };
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>;

    // Uploaded photos the worker has not finished, as complete_upload leaves them.
    async function upload(f: Fixture, subEventId: string, count = 1, uploaderId = f.g.id) {
      const ids = Array.from({ length: count }, () => randomUUID());
      const result = await admin.from('media').insert(
        ids.map((id) => ({
          id,
          event_id: f.eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploaderId,
          uploader_role_at_upload: 'guest',
          captured_at: now(),
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now(),
        })),
      );
      expect(result.error).toBeNull();
      return ids;
    }

    async function update(id: string, fields: Record<string, unknown>) {
      const result = await admin.from('media').update(fields).eq('id', id);
      expect(result.error).toBeNull();
    }

    const publishedFields = (id: string, version = 1) => ({
      public_key: `${id}/public_v${version}_a1b2c3d4e5f6.jpg`,
      public_thumb_key: `${id}/public_thumb_v${version}_a1b2c3d4e5f6.webp`,
      variant_version: version,
      processed_at: now(),
    });
    const publish = (id: string, version = 1) => update(id, publishedFields(id, version));

    async function published(f: Fixture, subEventId: string, count = 1, uploaderId = f.g.id) {
      const ids = await upload(f, subEventId, count, uploaderId);
      for (const id of ids) await publish(id);
      return ids;
    }

    async function drift(eventId: string) {
      const rows = await db`
        select sub_event_id, stored, counted from public.media_count_drift()
        where event_id = ${eventId}`;
      return [...rows];
    }

    // The stored numbers in schedule order, after checking that each equals a real count.
    async function counts(f: Fixture) {
      expect(await drift(f.eventId)).toEqual([]);
      const rows = await db`
        select sub_event_id, shown from public.media_count where event_id = ${f.eventId}`;
      const shown = new Map(rows.map((r) => [String(r.sub_event_id), Number(r.shown)]));
      return [f.first, f.second, f.third].map((id) => shown.get(id) ?? 0);
    }

    it('follows a photo into the album and out of it, and changes at no other time (root invariant 1)', async () => {
      const f = await fixture();
      const [one, two] = await upload(f, f.first, 2);
      expect(await counts(f)).toEqual([0, 0, 0]);

      await publish(one!);
      await publish(two!);
      expect(await counts(f)).toEqual([2, 0, 0]);
      // A regeneration writes processed_at and the version again.
      await publish(one!, 2);
      await update(one!, { width: 1200, height: 800 });
      expect(await counts(f)).toEqual([2, 0, 0]);
      await update(one!, { processed_at: null });
      expect(await counts(f)).toEqual([1, 0, 0]);
      await update(one!, { processed_at: null });
      expect(await counts(f)).toEqual([1, 0, 0]);
      // Out of the album already, so its deletion takes nothing off.
      await update(one!, { deleted_at: now() });
      expect(await counts(f)).toEqual([1, 0, 0]);
      // A worker job that finishes after the deletion.
      await publish(one!, 3);
      expect(await counts(f)).toEqual([1, 0, 0]);
    });

    it('takes a photo off once when delete_media is called twice', async () => {
      const f = await fixture();
      const [id] = await published(f, f.first, 2);
      for (let call = 0; call < 2; call += 1) {
        await db`select outcome from public.delete_media(p_media_id => ${id!}, p_user_id => ${f.g.id})`;
        expect(await counts(f)).toEqual([1, 0, 0]);
      }
    });

    it('follows a photo that moves to another sub-event, and ignores an unpublished one that does', async () => {
      const f = await fixture();
      const [id] = await published(f, f.first, 2);
      await update(id!, { sub_event_id: f.second });
      expect(await counts(f)).toEqual([1, 1, 0]);
      const [waiting] = await upload(f, f.first);
      await update(waiting!, { sub_event_id: f.second });
      expect(await counts(f)).toEqual([1, 1, 0]);
      // A move and a publish in one write count the photo once, where it lands.
      await update(waiting!, { ...publishedFields(waiting!), sub_event_id: f.third });
      expect(await counts(f)).toEqual([1, 1, 1]);
    });

    it('counts many rows changed by one statement, inserts and hard deletes included', async () => {
      const f = await fixture();
      const rows = [f.first, f.first, f.second, f.third].map((subEventId) => {
        const id = randomUUID();
        return {
          id,
          event_id: f.eventId,
          sub_event_id: subEventId,
          uploader_user_id: f.g.id,
          uploader_role_at_upload: 'guest',
          captured_at: now(),
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now(),
          ...publishedFields(id),
        };
      });
      expect((await admin.from('media').insert(rows)).error).toBeNull();
      expect(await counts(f)).toEqual([2, 1, 1]);
      const [waiting] = await upload(f, f.first);
      const gone = [rows[0]!.id, rows[2]!.id, waiting!];
      expect((await admin.from('media').delete().in('id', gone)).error).toBeNull();
      expect(await counts(f)).toEqual([1, 0, 1]);
    });

    it('drops the count with its sub-event, and with the event when the sweep deletes it', async () => {
      const f = await fixture();
      const [id] = await published(f, f.first, 3);
      await published(f, f.second);
      await update(id!, { deleted_at: now() });
      const rowsLeft = async () =>
        (await db`select 1 from public.media_count where event_id = ${f.eventId}`).length;

      // A sub-event that had a photo keeps a row at 0 until it is deleted itself.
      const [moved] = await published(f, f.third);
      await update(moved!, { sub_event_id: f.second });
      expect(await counts(f)).toEqual([2, 2, 0]);
      expect(await rowsLeft()).toBe(3);
      await db`
        select * from public.delete_sub_event(p_event_id => ${f.eventId}, p_sub_event_id => ${f.third})`;
      expect(((await subEvents.schedule(f.eventId)) ?? []).map((s) => s.id)).toEqual([
        f.first,
        f.second,
      ]);
      expect(await rowsLeft()).toBe(2);

      // The Admin's own deletion keeps the photos and their counts for 14 days (D-185).
      const deletedAgo = async (ms: number) => {
        const at = new Date(Date.now() - ms).toISOString();
        const result = await admin.from('event').update({ deleted_at: at }).eq('id', f.eventId);
        expect(result.error).toBeNull();
      };
      await deletedAgo(HOUR);
      expect(await counts(f)).toEqual([2, 2, 0]);
      const page = await listAlbum(store, albumStore, f.eventId, f.g.id, {});
      expect(page.sectionCounts?.map((s) => s.count)).toEqual([2, 2]);

      await deletedAgo(14 * 24 * HOUR + HOUR);
      const [swept] = await db`select public.delete_expired_event(${f.eventId}) as deleted`;
      expect(swept?.deleted).toBe(true);
      expect(await rowsLeft()).toBe(0);
      expect(await drift(f.eventId)).toEqual([]);
    });

    it('stays right and never deadlocks while connections change one sub-event and two', async () => {
      const f = await fixture();
      const same = await upload(f, f.first, 12);
      const across = await upload(f, f.second, 12);
      // Each photo enters, leaves and comes back on its own, over the pool's connections.
      await Promise.all(
        [...same, ...across].map(async (id) => {
          await publish(id);
          await update(id, { processed_at: null });
          await publish(id, 2);
        }),
      );
      expect(await counts(f)).toEqual([12, 12, 0]);

      // Opposite moves: each statement changes both counts.
      await Promise.all([
        ...same.map((id) => update(id, { sub_event_id: f.second })),
        ...across.slice(0, 6).map((id) => update(id, { sub_event_id: f.first })),
      ]);
      expect(await counts(f)).toEqual([6, 18, 0]);
    });

    it('gives the album and the feed the same counts, and leaves out a sub-event at 0', async () => {
      const f = await fixture();
      await published(f, f.first, 2);
      await published(f, f.third);
      const [gone] = await published(f, f.second);
      await update(gone!, { deleted_at: now() });
      await upload(f, f.first);

      const expected = [
        { subEventId: f.first, count: 2 },
        { subEventId: f.third, count: 1 },
      ];
      const page = await listAlbum(store, albumStore, f.eventId, f.g.id, {});
      expect(page.sectionCounts).toEqual(expected);
      const feed = await listChanges(store, changeStore, f.eventId, f.g.id, { since: 0 });
      expect(feed.sectionCounts).toEqual(expected);
      const one = await listAlbum(store, albumStore, f.eventId, f.g.id, { subEventId: f.third });
      expect(one.sectionCounts).toEqual([{ subEventId: f.third, count: 1 }]);
    });

    it('still counts an album filtered by uploader, person or Unknown face', async () => {
      const f = await fixture();
      const [mine] = await published(f, f.first, 2);
      await published(f, f.first, 1, f.a.id);
      // Unprocessed, by the same uploader and with the same faces, so each filter could count it.
      const [waiting] = await upload(f, f.first);
      const subject = await admin.from('subject').insert({ user_id: f.g.id }).select('id').single();
      expect(subject.error).toBeNull();
      const subjectId = (subject.data as { id: string }).id;
      const cluster = randomUUID();
      const embedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
      for (const mediaId of [mine!, waiting!]) {
        for (const [x, matched, unknown] of [
          [0.2, subjectId, null],
          [0.6, null, cluster],
        ] as const) {
          await owner`
            insert into public.face
              (media_id, x, y, width, height, embedding, matched_subject_id, similarity, cluster_id)
            values (${mediaId}, ${x}, 0.2, 0.1, 0.1, ${embedding}::extensions.vector,
              ${matched}, ${matched === null ? null : 0.9}, ${unknown})`;
        }
      }

      const sections = async (filter: Record<string, string>) =>
        (await albumStore.query(f.eventId, { viewerId: f.a.id, limit: 50, ...filter }))
          .sectionCounts;
      expect(await sections({})).toEqual([{ subEventId: f.first, count: 3 }]);
      expect(await sections({ uploaderId: f.g.id })).toEqual([{ subEventId: f.first, count: 2 }]);
      expect(await sections({ uploaderId: f.a.id })).toEqual([{ subEventId: f.first, count: 1 }]);
      expect(await sections({ personId: f.g.id })).toEqual([{ subEventId: f.first, count: 1 }]);
      expect(await sections({ clusterId: cluster })).toEqual([{ subEventId: f.first, count: 1 }]);
    });

    it("gives a Photographer no counts, and nobody another event's (D-08)", async () => {
      const f = await fixture();
      const other = await fixture();
      await published(f, f.first, 1, f.p.id);
      await published(other, other.first);

      const feed = await listChanges(store, changeStore, f.eventId, f.p.id, { since: 0 });
      expect(feed.changed).toHaveLength(1);
      expect(feed.sectionCounts).toBeNull();
      const theirs = await albumStore.query(f.eventId, {
        viewerId: f.g.id,
        subEventId: other.first,
        limit: 50,
      });
      expect(theirs).toMatchObject({ media: [], sectionCounts: [] });
      // The table itself refuses a count under another event's sub-event.
      await expect(
        owner`
          insert into public.media_count (event_id, sub_event_id, shown)
          values (${f.eventId}, ${other.first}, 1)`,
      ).rejects.toMatchObject({ code: '23503' });
    });

    it('gives a Do Not Publish subject, another Guest and the Admin one count (root invariant 4)', async () => {
      const f = await fixture();
      const [id] = await published(f, f.first, 2, f.a.id);
      const subject = await admin.from('subject').insert({ user_id: f.g.id }).select('id').single();
      expect(subject.error).toBeNull();
      const subjectId = (subject.data as { id: string }).id;
      const variant = await admin.from('dnp_subject').insert({
        media_id: id!,
        subject_id: subjectId,
        variant_key: `${id}/${subjectId}_v1_a1b2c3d4e5f6.jpg`,
        variant_thumb_key: `${id}/${subjectId}_thumb_v1_a1b2c3d4e5f6.webp`,
      });
      expect(variant.error).toBeNull();
      const guest = await createNamedUser('Other Guest');
      await addMember(f.eventId, guest.id, 'guest', 'active');

      for (const viewer of [f.g.id, guest.id, f.a.id]) {
        const page = await listAlbum(store, albumStore, f.eventId, viewer, {});
        expect(page.sectionCounts).toEqual([{ subEventId: f.first, count: 2 }]);
        const feed = await listChanges(store, changeStore, f.eventId, viewer, { since: 0 });
        expect(feed.sectionCounts).toEqual([{ subEventId: f.first, count: 2 }]);
      }
    });

    it('lists a wrong or missing count, which never refuses a change to a photo', async () => {
      const f = await fixture();
      const [id] = await published(f, f.first);
      await published(f, f.second);
      await owner`
        update public.media_count set shown = 0
        where event_id = ${f.eventId} and sub_event_id = ${f.first}`;
      await owner`
        delete from public.media_count
        where event_id = ${f.eventId} and sub_event_id = ${f.second}`;
      const byId = (x: { sub_event_id?: unknown }, y: { sub_event_id?: unknown }) =>
        String(x.sub_event_id).localeCompare(String(y.sub_event_id));
      expect((await drift(f.eventId)).sort(byId)).toEqual(
        [f.first, f.second]
          .map((sub_event_id) => ({ sub_event_id, stored: 0, counted: 1 }))
          .sort(byId),
      );
      // The count goes to -1 and the photo is still deleted.
      await update(id!, { deleted_at: now() });
      expect((await drift(f.eventId)).find((r) => r.sub_event_id === f.first)).toEqual({
        sub_event_id: f.first,
        stored: -1,
        counted: 0,
      });
    });

    it('shows phones no count, lets nobody but the trigger write one, and lets phones call neither function (root invariant 14)', async () => {
      const f = await fixture();
      await published(f, f.first);
      const asAdmin = await signedInClient(f.a);
      for (const client of [anon, asAdmin]) {
        const read = await client.from('media_count').select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
        for (const name of ['media_count_drift', 'keep_media_count']) {
          expect((await client.rpc(name, {})).error?.code).toBe('42501');
        }
      }
      for (const client of [anon, asAdmin, admin]) {
        const write = await client
          .from('media_count')
          .update({ shown: 99 })
          .eq('event_id', f.eventId);
        expect(write.error?.code).toBe('42501');
        const insert = await client
          .from('media_count')
          .insert({ event_id: f.eventId, sub_event_id: f.second, shown: 1 });
        expect(insert.error?.code).toBe('42501');
        const remove = await client.from('media_count').delete().eq('event_id', f.eventId);
        expect(remove.error?.code).toBe('42501');
      }
      const inRealtime = await owner`
        select 1 from pg_catalog.pg_publication_tables
        where schemaname = 'public' and tablename = 'media_count'`;
      expect([...inRealtime]).toEqual([]);
      const policies = await owner`
        select 1 from pg_catalog.pg_policies
        where schemaname = 'public' and tablename = 'media_count'`;
      expect([...policies]).toEqual([]);
      expect(await counts(f)).toEqual([1, 0, 0]);
    });
  });
}
