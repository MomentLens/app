// SQL tests for S-66's notices: the triggers that tell the API what changed, on the channel
// momentlens_live (D-192, D-223, root invariants 1, 2, 4 and 14).
import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect } from '@jest/globals';

import { createSubEventStore } from '../../../src/services/sub-events';
import { it } from './harness';
import type { RlsEventHarness } from './harness';

type Notice = Record<string, unknown>;

export function registerLiveRlsTests(ctx: RlsEventHarness): void {
  const { db, owner, admin, createNamedUser, createdEvent, addMember } = ctx;

  describe('S-66 live notices (D-223)', () => {
    const subEvents = createSubEventStore(db);
    const now = () => new Date().toISOString();
    // Other tests write at the same time on this channel, so every read below picks one event.
    const heard: Notice[] = [];
    const arrivals = new Map<string, () => void>();
    let listener: { unlisten: () => Promise<void> } | undefined;

    // As momentlens_api, the login the API listens with.
    beforeAll(async () => {
      listener = await db.listen('momentlens_live', (payload) => {
        const notice = JSON.parse(payload) as Notice;
        if (notice.kind === 'test') arrivals.get(String(notice.id))?.();
        else heard.push(notice);
      });
    });
    afterAll(async () => {
      await listener?.unlisten();
    });

    // What one event's writes have sent since the last call. Notices arrive in commit order, so once
    // this call's own marker is here, everything committed before it is too.
    const read = new Map<string, number>();
    async function notices(eventId: string) {
      const id = randomUUID();
      const arrived = new Promise<void>((resolve) => arrivals.set(id, resolve));
      await db`select pg_notify('momentlens_live', ${JSON.stringify({ kind: 'test', id })})`;
      await arrived;
      const all = heard.filter((notice) => notice.eventId === eventId);
      const from = read.get(eventId) ?? 0;
      read.set(eventId, all.length);
      return all.slice(from);
    }

    async function fixture() {
      const [a, g] = await Promise.all([createNamedUser('Admin'), createNamedUser('Guest')]);
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
      if (subEventId === undefined) throw new Error('no sub-event found');
      await notices(event.id);
      return { a, g, eventId: event.id, subEventId };
    }
    type Fixture = Awaited<ReturnType<typeof fixture>>;

    async function upload(f: Fixture, fields: Record<string, unknown> = {}) {
      const id = randomUUID();
      const result = await admin.from('media').insert({
        id,
        event_id: f.eventId,
        sub_event_id: f.subEventId,
        uploader_user_id: f.g.id,
        uploader_role_at_upload: 'guest',
        captured_at: now(),
        content_hash: randomBytes(32).toString('hex'),
        size_bytes: 100,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        uploaded_at: now(),
        ...fields,
      });
      expect(result.error).toBeNull();
      return id;
    }

    async function update(table: string, id: string, fields: Record<string, unknown>) {
      const result = await admin.from(table).update(fields).eq('id', id);
      expect(result.error).toBeNull();
    }

    const publish = (id: string, version = 1) =>
      update('media', id, {
        public_key: `${id}/public_v${version}_a1b2c3d4e5f6.jpg`,
        public_thumb_key: `${id}/public_thumb_v${version}_a1b2c3d4e5f6.webp`,
        variant_version: version,
        processed_at: now(),
      });

    async function membershipId(eventId: string, userId: string) {
      const [row] = await db`
        select id from public.membership where event_id = ${eventId} and user_id = ${userId}`;
      return String(row?.id);
    }

    const media = (f: Fixture, changeNumber: number) => ({
      kind: 'media',
      eventId: f.eventId,
      uploaderId: f.g.id,
      changeNumber,
    });

    it('sends nothing for a photo until the worker publishes it (root invariant 1)', async () => {
      const f = await fixture();
      const id = await upload(f);
      // The worker's other writes, before processed_at.
      await update('media', id, { width: 1200, height: 800 });
      expect(await notices(f.eventId)).toEqual([]);
      await publish(id);
      expect(await notices(f.eventId)).toEqual([media(f, 1)]);
    });

    it('sends one number for a new version, a photo taken down and a deletion (root invariant 2)', async () => {
      const f = await fixture();
      const id = await upload(f);
      await publish(id);
      await publish(id, 2);
      await update('media', id, { width: 1200 });
      await update('media', id, { processed_at: null });
      await publish(id, 3);
      await update('media', id, { deleted_at: now() });
      expect(await notices(f.eventId)).toEqual([1, 2, 3, 4, 5].map((n) => media(f, n)));
    });

    it('sends the number of a photo inserted already published, as seed data is', async () => {
      const f = await fixture();
      const id = randomUUID();
      await upload(f, {
        id,
        upload_key: `${id}/upload.jpg`,
        upload_thumb_key: `${id}/upload_thumb.webp`,
        public_key: `${id}/public_v1_a1b2c3d4e5f6.jpg`,
        public_thumb_key: `${id}/public_thumb_v1_a1b2c3d4e5f6.webp`,
        variant_version: 1,
        processed_at: now(),
      });
      expect(await notices(f.eventId)).toEqual([media(f, 1)]);
    });

    it('sends nothing for a write that rolls back', async () => {
      const f = await fixture();
      await expect(
        db.begin(async (tx) => {
          await tx`update public.event set album_open = not album_open where id = ${f.eventId}`;
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      expect(await notices(f.eventId)).toEqual([]);
    });

    it("says when the event's row changes, and marks only the update that deletes it", async () => {
      const f = await fixture();
      const event = (deleted: boolean) => ({ kind: 'event', eventId: f.eventId, deleted });
      await update('event', f.eventId, { album_open: true });
      expect(await notices(f.eventId)).toEqual([event(false)]);
      // The same values again.
      await update('event', f.eventId, { album_open: true });
      expect(await notices(f.eventId)).toEqual([]);
      await update('event', f.eventId, { deleted_at: now() });
      expect(await notices(f.eventId)).toEqual([event(true)]);
      await update('event', f.eventId, { name: 'Renamed after deletion' });
      expect(await notices(f.eventId)).toEqual([event(false)]);
    });

    it('names the member whose role or status changed or whose row went, and no other write', async () => {
      const f = await fixture();
      const id = await membershipId(f.eventId, f.g.id);
      const notice = { kind: 'membership', eventId: f.eventId, userId: f.g.id };
      await update('membership', id, { last_viewed_at: now() });
      await update('membership', id, { admin_verified_at: now() });
      expect(await notices(f.eventId)).toEqual([]);
      for (const fields of [
        { role: 'photographer' },
        { status: 'removed' },
        { status: 'active' },
        { status: 'blocked' },
      ]) {
        await update('membership', id, fields);
        expect(await notices(f.eventId)).toEqual([notice]);
      }
      await db`delete from public.membership where id = ${id}`;
      expect(await notices(f.eventId)).toEqual([notice]);
    });

    it('carries nothing but ids and a number, and no name, key or face (root invariant 4)', async () => {
      const f = await fixture();
      await publish(await upload(f));
      await update('event', f.eventId, { name: 'A new name' });
      await update('membership', await membershipId(f.eventId, f.g.id), { status: 'removed' });
      expect((await notices(f.eventId)).map((notice) => Object.keys(notice).sort())).toEqual([
        ['changeNumber', 'eventId', 'kind', 'uploaderId'],
        ['deleted', 'eventId', 'kind'],
        ['eventId', 'kind', 'userId'],
      ]);
    });

    // S-66 added the notices while Realtime's two policies were still there, so this checked that it
    // added no third one. S-67 dropped both with Realtime, and the live connection checks the
    // membership itself, so the answer is now no policy at all (D-223, D-225).
    it('adds no policy: phones read no table at all (root invariant 14)', async () => {
      const rows = await owner`
        select tablename, cmd from pg_catalog.pg_policies
        where schemaname = 'public' order by tablename`;
      expect([...rows]).toEqual([]);
    });
  });
}
