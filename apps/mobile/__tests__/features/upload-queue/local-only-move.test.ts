import { beforeEach, describe, expect, it } from '@jest/globals';
import { DatabaseSync } from 'node:sqlite';

import { QueueStore, type QueueDatabase, type QueueFiles } from '@/features/upload-queue/store';
import type { QueueState } from '@/features/upload-queue/types';

// S-30's moves to Local Only on the queue (D-160). The move is one guarded write on the queue's
// mutation chain, and a published photo's move holds its downloaded file on the row until the
// DELETE answers.

const MEDIA = '00000000-0000-4000-8000-000000000001';
let nextId = 0;
let database: DatabaseSync;
let files: Set<string>;
let store: QueueStore;
beforeEach(() => {
  database = new DatabaseSync(':memory:');
  files = new Set();
  nextId = 0;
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
      const photoPath = `${owner}/${id}/source.jpg`;
      const thumbnailPath = `${owner}/${id}/thumb.webp`;
      files.add(photoPath);
      files.add(thumbnailPath);
      return { photoPath, thumbnailPath };
    },
    delete: async (path) => {
      files.delete(path);
    },
    list: async () => [...files],
    uri: (path) => `file:///documents/queue/${path}`,
  };
  store = new QueueStore(db, disk, () => `item-${++nextId}`);
});
const photo = { uri: 'file:///picker/photo.jpg', capturedAt: null };
const row = (id: string) =>
  database.prepare('SELECT * FROM queue_item WHERE id = ?').get(id) as
    Record<string, unknown> | undefined;
async function queued(): Promise<string> {
  return (await store.enqueue('A', 'event', 'sub', photo)).id;
}
async function published(): Promise<string> {
  const id = await queued();
  await store.update('A', id, { state: 'published', mediaId: MEDIA });
  return id;
}
// The downloaded file, placed in the photo's folder by the caller's callback.
const place = (id: string) => async () => {
  const path = `A/${id}/moved.jpg`;
  files.add(path);
  return path;
};

describe('moving a photo the queue has not sent', () => {
  it.each<QueueState>(['queued', 'waiting_album', 'waiting_verification'])(
    'moves a %s photo in one write and clears what the server gave it',
    async (state) => {
      const id = await queued();
      await store.update('A', id, {
        state,
        contentHash: 'hash',
        retryCount: 2,
        nextRetryAt: 99,
      });
      expect(await store.toLocalOnly('A', id)).toBe(true);
      expect(row(id)).toMatchObject({
        state: 'local_only',
        mediaId: null,
        contentHash: null,
        retryCount: 0,
        nextRetryAt: null,
        stoppedReason: null,
        photoPath: `A/${id}/source.jpg`,
      });
      expect(files.has(`A/${id}/source.jpg`)).toBe(true);
    },
  );
  it('moves a stopped photo that kept its unfinished server row (D-122)', async () => {
    const id = await queued();
    await store.update('A', id, {
      state: 'stopped',
      stoppedReason: 'event_full',
      mediaId: MEDIA,
    });
    expect(await store.toLocalOnly('A', id)).toBe(true);
    expect(row(id)).toMatchObject({ state: 'local_only', mediaId: null, stoppedReason: null });
  });
  it('changes nothing for another account', async () => {
    const id = await queued();
    expect(await store.toLocalOnly('B', id)).toBe(false);
    expect(row(id)).toMatchObject({ state: 'queued' });
  });
  it.each<QueueState>(['uploading', 'uploaded', 'local_only'])(
    'refuses a %s photo',
    async (state) => {
      const id = await queued();
      await store.update('A', id, { state, mediaId: MEDIA });
      const before = row(id);
      expect(await store.toLocalOnly('A', id)).toBe(false);
      expect(row(id)).toEqual(before);
    },
  );
  it('refuses a stopped photo with no file left to keep', async () => {
    const id = await queued();
    database
      .prepare(
        "UPDATE queue_item SET photoPath = NULL, state = 'stopped', stoppedReason = 'invalid_request' WHERE id = ?",
      )
      .run(id);
    expect(await store.toLocalOnly('A', id)).toBe(false);
  });
  it('never drops a photo moved while its pre-flight answered duplicate', async () => {
    const id = await queued();
    await store.toLocalOnly('A', id);
    expect(await store.drop('A', id)).toBe(false);
    expect(row(id)).toMatchObject({ state: 'local_only' });
    expect(files.has(`A/${id}/source.jpg`)).toBe(true);
  });
  it('lets the sweep keep a moved photo and delete it once Delete removes the row', async () => {
    const id = await queued();
    await store.toLocalOnly('A', id);
    await store.sweep();
    expect(files.has(`A/${id}/source.jpg`)).toBe(true);
    expect(files.has(`A/${id}/thumb.webp`)).toBe(true);
    expect(await store.remove('A', id)).toBe(true);
    expect(files.size).toBe(0);
  });
});

describe('moving a published photo', () => {
  it('holds the download on the row, then finishes as Local Only', async () => {
    const id = await published();
    expect(await store.holdDownload('A', id, place(id))).toBe(true);
    expect(row(id)).toMatchObject({ state: 'published', photoPath: `A/${id}/moved.jpg` });
    expect((await store.movesInProgress('A')).map((item) => item.id)).toEqual([id]);
    expect(await store.finishMove('A', id)).toBe(true);
    expect(row(id)).toMatchObject({
      state: 'local_only',
      mediaId: null,
      photoPath: `A/${id}/moved.jpg`,
      thumbnailPath: `A/${id}/thumb.webp`,
    });
    expect(await store.movesInProgress('A')).toEqual([]);
  });
  it('refuses a processing photo and another account, and deletes the placed file', async () => {
    const id = await queued();
    await store.update('A', id, { state: 'uploaded', mediaId: MEDIA });
    expect(await store.holdDownload('A', id, place(id))).toBe(false);
    expect(files.has(`A/${id}/moved.jpg`)).toBe(false);
    const other = await published();
    expect(await store.holdDownload('B', other, place(other))).toBe(false);
    expect(row(other)).toMatchObject({ photoPath: null });
    expect(await store.finishMove('B', other)).toBe(false);
  });
  it('gives the file up and leaves the photo published after a definite refusal', async () => {
    const id = await published();
    await store.holdDownload('A', id, place(id));
    expect(await store.abandonMove('A', id)).toBe(true);
    expect(row(id)).toMatchObject({ state: 'published', mediaId: MEDIA, photoPath: null });
    expect(files.has(`A/${id}/moved.jpg`)).toBe(false);
    expect(files.has(`A/${id}/thumb.webp`)).toBe(true);
  });
  it('lets the sweep keep a move in progress', async () => {
    const id = await published();
    await store.holdDownload('A', id, place(id));
    await store.sweep();
    expect(files.has(`A/${id}/moved.jpg`)).toBe(true);
  });
  it('completes the move when the status read answers deleted, never removing it', async () => {
    const id = await published();
    await store.holdDownload('A', id, place(id));
    await store.reconcileMedia('A', 'event', [{ mediaId: MEDIA, status: 'deleted' }], () => true);
    expect(row(id)).toMatchObject({ state: 'local_only', photoPath: `A/${id}/moved.jpg` });
    expect(files.has(`A/${id}/moved.jpg`)).toBe(true);
  });
  it('keeps the download when the status read answers processing', async () => {
    const id = await published();
    await store.holdDownload('A', id, place(id));
    await store.reconcileMedia(
      'A',
      'event',
      [{ mediaId: MEDIA, status: 'processing' }],
      () => true,
    );
    expect(row(id)).toMatchObject({ state: 'published', photoPath: `A/${id}/moved.jpg` });
    expect(files.has(`A/${id}/moved.jpg`)).toBe(true);
  });
  it('never lets the status read touch a Local Only row', async () => {
    const id = await published();
    await store.holdDownload('A', id, place(id));
    await store.finishMove('A', id);
    database.prepare('UPDATE queue_item SET mediaId = ? WHERE id = ?').run(MEDIA, id);
    await store.reconcileMedia('A', 'event', [{ mediaId: MEDIA, status: 'deleted' }], () => true);
    expect(row(id)).toMatchObject({ state: 'local_only' });
  });
});
