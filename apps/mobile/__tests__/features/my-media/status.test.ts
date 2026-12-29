import { describe, expect, it, jest } from '@jest/globals';
import type { ListChangesResponse } from '@momentlens/shared-types';
import type { QueueStore } from '@/features/upload-queue/store';
import type { QueueItem } from '@/features/upload-queue/types';
import {
  applyMediaChange,
  refreshMediaStatus,
  settleFromFeed,
  type MediaChange,
} from '@/features/my-media/status';

// The API's ids are UUIDs, answered in lower case.
const media = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
const items = (count: number) =>
  Array.from(
    { length: count },
    (_, i) =>
      ({
        id: `local-${i}`,
        mediaId: media(i),
        state: 'uploaded',
        userId: 'A',
        eventId: 'event',
      }) as QueueItem,
  );
function fake(rows: QueueItem[]) {
  const update = jest.fn(async () => true);
  const remove = jest.fn(async () => true);
  const listForEvent = jest.fn(async (_accountId: string, _eventId: string) => rows);
  const reconcileMedia = jest.fn<QueueStore['reconcileMedia']>(async () => undefined);
  const finishMove = jest.fn(async () => true);
  return {
    store: { update, remove, listForEvent, reconcileMedia, finishMove } as unknown as QueueStore,
    update,
    remove,
    finishMove,
    listForEvent,
    reconcileMedia,
  };
}
describe('publish metadata refresh', () => {
  it('batches 51 ids as 50 and 1 without sending local files', async () => {
    const { store, listForEvent } = fake(items(51));
    const read = jest.fn(async (_ids: string[]) => ({ statuses: [] }));
    await refreshMediaStatus(store, 'A', 'event', false, read, () => true);
    expect(listForEvent).toHaveBeenCalledWith('A', 'event');
    expect(read.mock.calls.map(([ids]) => ids.length)).toEqual([50, 1]);
  });
  it('asks about published photos only on pull to refresh', async () => {
    const rows = items(2);
    rows[1]!.state = 'published';
    const { store } = fake(rows);
    const read = jest.fn(async (_ids: string[]) => ({ statuses: [] }));
    await refreshMediaStatus(store, 'A', 'event', false, read, () => true);
    expect(read).toHaveBeenLastCalledWith([media(0)]);
    await refreshMediaStatus(store, 'A', 'event', true, read, () => true);
    expect(read).toHaveBeenLastCalledWith([media(0), media(1)]);
  });
  it('leaves omitted ids alone and ignores ids outside the batch', async () => {
    const { store, update, remove } = fake(items(1));
    await refreshMediaStatus(
      store,
      'A',
      'event',
      false,
      async () => ({ statuses: [{ mediaId: 'foreign', status: 'published' }] }),
      () => true,
    );
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('removes a deleted photo and marks publication only from the server answer', async () => {
    const { store, reconcileMedia } = fake(items(3));
    await refreshMediaStatus(
      store,
      'A',
      'event',
      false,
      async () => ({
        statuses: [
          { mediaId: media(0), status: 'deleted' },
          { mediaId: media(1), status: 'published' },
          { mediaId: media(2), status: 'processing' },
        ],
      }),
      () => true,
    );
    expect(reconcileMedia.mock.calls[0]?.slice(0, 3)).toEqual([
      'A',
      'event',
      [
        { mediaId: media(0), status: 'deleted' },
        { mediaId: media(1), status: 'published' },
        { mediaId: media(2), status: 'processing' },
      ],
    ]);
  });
  it('writes nothing when every answer matches the local state', async () => {
    const rows = items(2);
    rows[1]!.state = 'published';
    const { store, update, remove } = fake(rows);
    await refreshMediaStatus(
      store,
      'A',
      'event',
      true,
      async () => ({
        statuses: [
          { mediaId: media(0), status: 'processing' },
          { mediaId: media(1), status: 'published' },
        ],
      }),
      () => true,
    );
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('moves a published photo back to processing when the worker unpublished it (D-108)', async () => {
    const rows = items(1);
    rows[0]!.state = 'published';
    const { store, reconcileMedia } = fake(rows);
    await refreshMediaStatus(
      store,
      'A',
      'event',
      true,
      async () => ({ statuses: [{ mediaId: media(0), status: 'processing' }] }),
      () => true,
    );
    expect(reconcileMedia.mock.calls[0]?.[2]).toEqual([
      { mediaId: media(0), status: 'processing' },
    ]);
  });
  it('leaves a malformed id out of the batch and matches ids in any case', async () => {
    const rows = items(2);
    rows[0]!.mediaId = 'not-a-uuid';
    rows[1]!.mediaId = media(1).toUpperCase();
    const { store, reconcileMedia } = fake(rows);
    const read = jest.fn(async (_ids: string[]) => ({
      statuses: [{ mediaId: media(1), status: 'published' as const }],
    }));
    await refreshMediaStatus(store, 'A', 'event', false, read, () => true);
    expect(read.mock.calls).toEqual([[[media(1)]]]);
    expect(reconcileMedia.mock.calls[0]?.[2]).toEqual([{ mediaId: media(1), status: 'published' }]);
  });
  it('discards a late response after switching accounts', async () => {
    const { store, update, remove } = fake(items(1));
    let current = true;
    await refreshMediaStatus(
      store,
      'A',
      'event',
      false,
      async () => {
        current = false;
        return { statuses: [{ mediaId: media(0), status: 'deleted' }] };
      },
      () => current,
    );
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('sends no request for an empty queue', async () => {
    const { store } = fake([]);
    const read = jest.fn(async () => ({ statuses: [] }));
    await refreshMediaStatus(store, 'A', 'event', false, read, () => true);
    expect(read).not.toHaveBeenCalled();
  });
});

describe('Realtime changes to My Media (D-145, D-148)', () => {
  const row = (fields: Partial<NonNullable<MediaChange['row']>> = {}) => ({
    uploaderUserId: 'A',
    processedAt: '2026-10-06T10:00:00+00:00',
    deletedAt: null,
    ...fields,
  });

  it("skips another uploader's photo without reading the queue", async () => {
    const { store, listForEvent, update } = fake(items(1));
    await applyMediaChange(
      store,
      'A',
      'event',
      { mediaId: media(0), row: row({ uploaderUserId: 'B' }) },
      () => true,
    );
    expect(listForEvent).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('publishes only from uploading or uploaded, guarded against the runner', async () => {
    const { store, update } = fake(items(1));
    await applyMediaChange(store, 'A', 'event', { mediaId: media(0), row: row() }, () => true);
    expect(update.mock.calls).toEqual([
      ['A', 'local-0', { state: 'published' }, ['uploading', 'uploaded']],
    ]);
  });

  it('moves a published photo back when the worker unpublishes it (D-108)', async () => {
    const rows = items(1);
    rows[0]!.state = 'published';
    const { store, update } = fake(rows);
    await applyMediaChange(
      store,
      'A',
      'event',
      { mediaId: media(0).toUpperCase(), row: row({ processedAt: null }) },
      () => true,
    );
    expect(update.mock.calls).toEqual([['A', 'local-0', { state: 'uploaded' }, ['published']]]);
  });

  it('removes a finished photo on a soft delete or a DELETE, and nothing still uploading', async () => {
    const rows = items(2);
    rows[1]!.mediaId = media(0);
    rows[1]!.state = 'uploading';
    const deleted = fake(rows);
    await applyMediaChange(
      deleted.store,
      'A',
      'event',
      { mediaId: media(0), row: row({ deletedAt: '2026-10-06T11:00:00+00:00' }) },
      () => true,
    );
    expect(deleted.remove.mock.calls).toEqual([['A', 'local-0']]);

    const cascaded = fake(items(1));
    await applyMediaChange(
      cascaded.store,
      'A',
      'event',
      { mediaId: media(0), row: null },
      () => true,
    );
    expect(cascaded.remove.mock.calls).toEqual([['A', 'local-0']]);
  });

  // S-30 (D-160). A published row holding a file is a move to Local Only waiting on its DELETE.
  const moving = () => {
    const rows = items(1);
    rows[0]!.state = 'published';
    rows[0]!.photoPath = 'A/local-0/moved.jpg';
    return rows;
  };
  it('completes a move in progress on a delete, never removing its download', async () => {
    for (const change of [
      { mediaId: media(0), row: row({ deletedAt: '2026-11-29T10:00:00+00:00' }) },
      { mediaId: media(0), row: null },
    ]) {
      const { store, remove, finishMove } = fake(moving());
      await applyMediaChange(store, 'A', 'event', change, () => true);
      expect(remove).not.toHaveBeenCalled();
      expect(finishMove.mock.calls).toEqual([['A', 'local-0']]);
    }
  });
  it('leaves a move in progress alone when the worker unpublishes it', async () => {
    const { store, update, remove } = fake(moving());
    await applyMediaChange(
      store,
      'A',
      'event',
      { mediaId: media(0), row: row({ processedAt: null }) },
      () => true,
    );
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
  it('never changes a Local Only photo', async () => {
    const rows = items(1);
    rows[0]!.state = 'local_only';
    for (const change of [
      { mediaId: media(0), row: row() },
      { mediaId: media(0), row: row({ processedAt: null }) },
      { mediaId: media(0), row: null },
    ]) {
      const { store, update, remove, finishMove } = fake(rows);
      await applyMediaChange(store, 'A', 'event', change, () => true);
      expect(update).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(finishMove).not.toHaveBeenCalled();
    }
  });
  it('never asks the status endpoint about a Local Only photo', async () => {
    const rows = items(1);
    rows[0]!.state = 'local_only';
    const { store } = fake(rows);
    const read = jest.fn(async (_ids: string[]) => ({ statuses: [] }));
    await refreshMediaStatus(store, 'A', 'event', true, read, () => true);
    expect(read).not.toHaveBeenCalled();
  });

  it('writes nothing once the account has signed out', async () => {
    const { store, update, remove } = fake(items(1));
    await applyMediaChange(store, 'A', 'event', { mediaId: media(0), row: row() }, () => false);
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe('what the change feed says about this phone’s photos (D-216)', () => {
  const none = { changed: [], removed: [] };
  const item = (i: number, uploaderUserId = 'A') =>
    ({ id: media(i), uploaderUserId }) as ListChangesResponse['changed'][number];
  const settle = async (
    rows: QueueItem[],
    answer: Pick<ListChangesResponse, 'changed' | 'removed'>,
    isCurrent = () => true,
  ) => {
    const queue = fake(rows);
    const read = jest.fn(async (_ids: string[]) => ({ statuses: [] }));
    await settleFromFeed(queue.store, 'A', 'event', answer, read, isCurrent);
    return { ...queue, asked: read.mock.calls.flatMap(([ids]) => ids) };
  };

  it('asks about a removed photo and a published one it still shows as processing', async () => {
    const rows = items(4);
    rows[0]!.state = 'published';
    rows[2]!.state = 'published';
    const { asked } = await settle(rows, { changed: [item(1), item(2)], removed: [media(0)] });
    expect(asked).toEqual([media(0), media(1)]);
  });

  it('asks nothing about other people’s photos, and reads the queue for none of them', async () => {
    const foreign = await settle(items(1), { ...none, changed: [item(0, 'B')] });
    expect(foreign.asked).toEqual([]);
    expect(foreign.listForEvent).not.toHaveBeenCalled();
    expect((await settle(items(1), { ...none, removed: [media(9)] })).asked).toEqual([]);
  });

  it('never asks about a Local Only photo, nor after the account signed out', async () => {
    const rows = items(1);
    rows[0]!.state = 'local_only';
    expect((await settle(rows, { ...none, removed: [media(0)] })).asked).toEqual([]);
    const late = await settle(items(1), { ...none, removed: [media(0)] }, () => false);
    expect(late.asked).toEqual([]);
  });
});
