import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { MediaImage } from '@momentlens/shared-types';
import { DatabaseSync } from 'node:sqlite';

import {
  deleteUnsent,
  deleteUploaded,
  movePublished,
  resumeMoves,
  type MoveDeps,
} from '@/features/my-media/move-published';
import { AccountChangedError, ApiError } from '@/lib/api';
import { QueueStore, type QueueDatabase, type QueueFiles } from '@/features/upload-queue/store';
import type { QueueItem } from '@/features/upload-queue/types';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

// S-30's move of a published photo to Local Only, and Delete through DELETE /media/{mediaId}
// (D-160, D-179). The real queue store, with the network and the disk faked.

const EVENT = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const MEDIA = '00000000-0000-4000-8000-000000000001';
const IMAGE: MediaImage = {
  url: 'https://r2.example.test/variants/m1/own-a.jpg?sig=1',
  cacheKey: 'variants/m1/own-a.jpg#v3',
  isOwnVariant: true,
} as MediaImage;
const noAnswer = () => new ApiError('no answer', undefined, undefined, true);

let database: DatabaseSync;
let files: Set<string>;
let store: QueueStore;
let user: string | null;
let deps: MoveDeps;
let calls: string[];
let sign: jest.Mock<MoveDeps['sign']>;
let remove: jest.Mock<MoveDeps['remove']>;
let exclude: jest.Mock<MoveDeps['exclude']>;
let finished: jest.Mock<MoveDeps['finished']>;
beforeEach(() => {
  database = new DatabaseSync(':memory:');
  files = new Set();
  user = 'A';
  calls = [];
  const db: QueueDatabase = {
    execAsync: async (sql) => {
      database.exec(sql);
    },
    runAsync: async (sql, ...params) => ({
      changes: Number(database.prepare(sql).run(...params).changes),
    }),
    getAllAsync: async <T>(sql: string, ...params: (string | number | null)[]) =>
      database.prepare(sql).all(...params) as T[],
  };
  const disk: QueueFiles = {
    copy: async (owner, id) => {
      files.add(`${owner}/${id}/source.jpg`);
      files.add(`${owner}/${id}/thumb.webp`);
      return { photoPath: `${owner}/${id}/source.jpg`, thumbnailPath: `${owner}/${id}/thumb.webp` };
    },
    delete: async (path) => {
      files.delete(path);
    },
    list: async () => [...files],
    uri: (path) => `file:///documents/upload-queue/${path}`,
  };
  store = new QueueStore(db, disk, () => 'item-1');
  sign = jest.fn<MoveDeps['sign']>(async (eventId, mediaId, owner) => {
    calls.push(`sign ${eventId} ${mediaId} ${owner}`);
    return IMAGE;
  });
  remove = jest.fn<MoveDeps['remove']>(async (mediaId, owner) => {
    calls.push(`delete ${mediaId} ${owner}`);
  });
  finished = jest.fn<MoveDeps['finished']>(async (eventId, mediaId, owner) => {
    calls.push(`status ${eventId} ${mediaId} ${owner}`);
    return false;
  });
  exclude = jest.fn<MoveDeps['exclude']>(async () => {
    calls.push('exclude');
  });
  deps = {
    store: async () => store,
    currentUser: () => user,
    exclude,
    sign,
    download: async (url, owner, id) => {
      calls.push(`download ${url}`);
      files.add(`cache/${owner}-${id}`);
      return `cache/${owner}-${id}`;
    },
    place: async (temp, owner, id) => {
      files.delete(temp);
      files.add(`${owner}/${id}/moved.jpg`);
      return `${owner}/${id}/moved.jpg`;
    },
    discard: async (temp) => {
      files.delete(temp);
    },
    remove,
    finished,
  };
});
const row = () =>
  database.prepare("SELECT * FROM queue_item WHERE id = 'item-1'").get() as Record<string, unknown>;
async function published(): Promise<QueueItem> {
  await store.enqueue('A', EVENT, 'sub', { uri: 'file:///p.jpg', capturedAt: null });
  await store.update('A', 'item-1', { state: 'published', mediaId: MEDIA });
  return (await store.listForEvent('A', EVENT))[0]!;
}

describe('moving a published photo to Local Only', () => {
  it('downloads the endpoint’s URL for this account, then deletes, then turns Local Only', async () => {
    const item = await published();
    expect(await movePublished(deps, item)).toBe('moved');
    expect(calls).toEqual([
      'exclude',
      `sign ${EVENT} ${MEDIA} A`,
      `download ${IMAGE.url}`,
      `delete ${MEDIA} A`,
    ]);
    expect(row()).toMatchObject({
      state: 'local_only',
      mediaId: null,
      photoPath: 'A/item-1/moved.jpg',
    });
    expect([...files].sort()).toEqual(['A/item-1/moved.jpg', 'A/item-1/thumb.webp']);
  });
  it('changes nothing and sends nothing for another account', async () => {
    const item = await published();
    user = 'B';
    expect(await movePublished(deps, item)).toBe('account');
    expect(calls).toEqual([]);
    expect(row()).toMatchObject({ state: 'published', photoPath: null });
  });
  it('refuses the move when the iOS backup exclusion fails, before any request', async () => {
    const item = await published();
    exclude.mockRejectedValueOnce(new Error('no helper'));
    expect(await movePublished(deps, item)).toBe('backup');
    expect(calls).toEqual([]);
    expect(row()).toMatchObject({ state: 'published', photoPath: null });
  });
  it('stops when the Admin deleted the photo first and the endpoint leaves it out', async () => {
    const item = await published();
    sign.mockResolvedValueOnce(null);
    expect(await movePublished(deps, item)).toBe('refused');
    expect(remove).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ state: 'published', photoPath: null });
  });
  it('stops on a refused signing, and only offers a retry when no answer came', async () => {
    const item = await published();
    sign.mockRejectedValueOnce(new ApiError('gone', 404, 'not_found'));
    expect(await movePublished(deps, item)).toBe('refused');
    sign.mockRejectedValueOnce(noAnswer());
    expect(await movePublished(deps, item)).toBe('failed');
    expect(remove).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ state: 'published', photoPath: null });
  });
  it('writes nothing when the account changes during the download', async () => {
    const item = await published();
    deps.download = async (url, owner, id) => {
      user = 'B';
      files.add(`cache/${owner}-${id}`);
      return `cache/${owner}-${id}`;
    };
    expect(await movePublished(deps, item)).toBe('account');
    expect(row()).toMatchObject({ state: 'published', photoPath: null });
    expect([...files]).toEqual(['A/item-1/thumb.webp']);
  });
  it('keeps the move after a lost DELETE answer, and the resume finishes it', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(noAnswer());
    expect(await movePublished(deps, item)).toBe('pending');
    expect(row()).toMatchObject({ state: 'published', photoPath: 'A/item-1/moved.jpg' });
    calls = [];
    await resumeMoves(deps);
    expect(calls).toEqual([`delete ${MEDIA} A`]);
    expect(row()).toMatchObject({ state: 'local_only', photoPath: 'A/item-1/moved.jpg' });
  });
  it('resumes only the signed-in account’s moves, and nothing for another', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(noAnswer());
    await movePublished(deps, item);
    user = 'B';
    calls = [];
    await resumeMoves(deps);
    expect(calls).toEqual([]);
    expect(row()).toMatchObject({ state: 'published', photoPath: 'A/item-1/moved.jpg' });
  });
  it('gives the download up and keeps the photo published after a definite refusal', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(new ApiError('no', 403, 'not_member'));
    expect(await movePublished(deps, item)).toBe('refused');
    expect(row()).toMatchObject({ state: 'published', mediaId: MEDIA, photoPath: null });
    expect([...files]).toEqual(['A/item-1/thumb.webp']);
  });
  it('reports the move done when Realtime finishes it before the DELETE answers', async () => {
    const item = await published();
    remove.mockImplementationOnce(async () => {
      // The delete event for this DELETE lands first and completes the move.
      await store.finishMove('A', 'item-1');
    });
    expect(await movePublished(deps, item)).toBe('moved');
    expect(row()).toMatchObject({ state: 'local_only', photoPath: 'A/item-1/moved.jpg' });
  });
  it('completes the move and keeps the copy when the DELETE answers 404', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(new ApiError('gone', 404, 'not_found'));
    expect(await movePublished(deps, item)).toBe('moved');
    expect(row()).toMatchObject({ state: 'local_only', photoPath: 'A/item-1/moved.jpg' });
    expect([...files].sort()).toEqual(['A/item-1/moved.jpg', 'A/item-1/thumb.webp']);
  });
  it('answers busy, and sends nothing more, while a move of the same photo runs', async () => {
    const item = await published();
    let release!: () => void;
    remove.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    const first = movePublished(deps, item);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await movePublished(deps, item)).toBe('busy');
    release();
    expect(await first).toBe('moved');
    expect(remove).toHaveBeenCalledTimes(1);
  });
  it('keeps the move for later when the account changes before the DELETE', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(new AccountChangedError());
    expect(await movePublished(deps, item)).toBe('account');
    expect(row()).toMatchObject({ state: 'published', photoPath: 'A/item-1/moved.jpg' });
  });
  it('refuses a photo that is still processing', async () => {
    await store.enqueue('A', EVENT, 'sub', { uri: 'file:///p.jpg', capturedAt: null });
    await store.update('A', 'item-1', { state: 'uploaded', mediaId: MEDIA });
    const item = (await store.listForEvent('A', EVENT))[0]!;
    expect(await movePublished(deps, item)).toBe('gone');
    expect(remove).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ state: 'uploaded', photoPath: null });
  });
});

describe('Delete of an uploaded photo', () => {
  it('removes the row and its thumbnail once the DELETE answers', async () => {
    const item = await published();
    expect(await deleteUploaded(deps, item)).toBe('deleted');
    expect(calls).toEqual([`delete ${MEDIA} A`]);
    expect(row()).toBeUndefined();
    expect(files.size).toBe(0);
  });
  it('keeps the row after a lost answer, and a retry deletes it (D-179)', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(noAnswer());
    expect(await deleteUploaded(deps, item)).toBe('failed');
    expect(row()).toMatchObject({ state: 'published' });
    expect(await deleteUploaded(deps, item)).toBe('deleted');
    expect(row()).toBeUndefined();
  });
  it('keeps the row after a definite refusal', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(new ApiError('no', 403, 'not_uploader'));
    expect(await deleteUploaded(deps, item)).toBe('refused');
    expect(row()).toMatchObject({ state: 'published', mediaId: MEDIA });
  });
  it('removes the row when the server no longer has the photo', async () => {
    const item = await published();
    remove.mockRejectedValueOnce(new ApiError('gone', 404, 'not_found'));
    expect(await deleteUploaded(deps, item)).toBe('deleted');
    expect(row()).toBeUndefined();
  });
  it('sends nothing and changes nothing for another account', async () => {
    const item = await published();
    user = 'B';
    expect(await deleteUploaded(deps, item)).toBe('account');
    expect(remove).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ state: 'published' });
  });
});

describe('deleting a photo the queue has not sent', () => {
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  async function unsent(mediaId: string | null): Promise<QueueItem> {
    await store.enqueue('A', EVENT, 'sub', { uri: 'file:///p.jpg', capturedAt: null });
    await store.update('A', 'item-1', {
      state: 'queued',
      step: 'preflight',
      contentHash: 'hash-1',
      mediaId,
    });
    return (await store.listForEvent('A', EVENT))[0]!;
  }
  // The same photo added twice, inserted beside the first, since this store makes one id.
  function twin(values: { mediaId: string | null; contentHash: string | null }) {
    const source = row();
    const copy = { ...source, id: 'item-2', ...values };
    const names = Object.keys(copy);
    database
      .prepare(
        `INSERT INTO queue_item (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`,
      )
      .run(...(Object.values(copy) as (string | number | null)[]));
  }

  it('removes the photo, then the unfinished row it left on the server', async () => {
    expect(await deleteUnsent(deps, await unsent(MEDIA))).toBe(true);
    await settle();
    expect(row()).toBeUndefined();
    expect(files.size).toBe(0);
    expect(calls).toEqual([`status ${EVENT} ${MEDIA} A`, `delete ${MEDIA} A`]);
  });

  it('sends nothing for a photo that never reached the server', async () => {
    expect(await deleteUnsent(deps, await unsent(null))).toBe(true);
    await settle();
    expect(calls).toEqual([]);
  });

  it('never deletes a row the server holds as a finished photo', async () => {
    finished.mockResolvedValueOnce(true);
    expect(await deleteUnsent(deps, await unsent(MEDIA))).toBe(true);
    await settle();
    expect(remove).not.toHaveBeenCalled();
  });

  it.each([
    { mediaId: MEDIA, contentHash: null },
    { mediaId: null, contentHash: 'hash-1' },
  ])('keeps the row while another copy on the phone needs it: %o', async (copy) => {
    const item = await unsent(MEDIA);
    twin(copy);
    expect(await deleteUnsent(deps, item)).toBe(true);
    await settle();
    expect(calls).toEqual([]);
  });

  it('is done on the phone when the server gives no answer', async () => {
    finished.mockRejectedValueOnce(noAnswer());
    expect(await deleteUnsent(deps, await unsent(MEDIA))).toBe(true);
    await settle();
    expect(row()).toBeUndefined();
    expect(remove).not.toHaveBeenCalled();
  });

  it('leaves a photo the runner is sending, and one of another account', async () => {
    const item = await unsent(MEDIA);
    await store.update('A', 'item-1', { state: 'uploading' });
    expect(await deleteUnsent(deps, item)).toBe(false);
    await store.update('A', 'item-1', { state: 'queued' });
    user = 'B';
    expect(await deleteUnsent(deps, item)).toBe(false);
    await settle();
    expect(calls).toEqual([]);
    expect(row()).toBeDefined();
  });
});
