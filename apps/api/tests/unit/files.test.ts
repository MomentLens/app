// The photo space from the API's side (D-209): which store a file goes to and comes from, how an
// upload is claimed, and which links are good. The nginx in front of it is in files-nginx.test.ts.
import { createHmac } from 'node:crypto';
import { linkSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';

import { afterAll, beforeEach, expect, it, jest } from '@jest/globals';
import { pino } from 'pino';

import { createPhotoSpace, createPhotoStore } from '../../src/lib/files';
import type { PhotoStore } from '../../src/lib/files';
import { describeDisk, TEST_FILES, TestSpace } from '../support/photo-space';

const PHOTO = '7f3c1a52-0000-4000-8000-000000000001';
const UPLOAD = `${PHOTO}/upload.jpg`;
const THUMB = `${PHOTO}/public_thumb_v1_0123456789ab.webp`;
const CLIENT_THUMB = `${PHOTO}/upload_thumb.webp`;
const COVER = `events/${PHOTO}/cover_${PHOTO}.jpg`;

const disk = new TestSpace();
const inR2 = new Map<string, number>();
const deleted: string[] = [];
const logs: Record<string, unknown>[] = [];
const logger = pino(
  {},
  { write: (line: string) => logs.push(JSON.parse(line) as Record<string, unknown>) },
);
const r2 = {
  presignGet: (key: string) => Promise.resolve(`https://r2.test/get/${key}`),
  presignPut: (key: string) => Promise.resolve(`https://r2.test/put/${key}`),
  objectSize: (key: string) => Promise.resolve(inR2.get(key) ?? null),
  deleteObject: (key: string) => {
    deleted.push(key);
    return Promise.resolve();
  },
};
const store = createPhotoStore(r2, disk.space, logger);

beforeEach(() => {
  disk.reset();
  inR2.clear();
  deleted.length = 0;
  logs.length = 0;
});
afterAll(() => disk.remove());

// What nginx tells the API about a link, read from the link itself.
function asked(link: string, contentType?: string) {
  const url = new URL(link);
  const [, kind, key = ''] = /^\/files\/(up|view)\/(.+)$/.exec(url.pathname) ?? [];
  return {
    method: kind === 'up' ? 'PUT' : 'GET',
    key,
    expires: url.searchParams.get('e') ?? undefined,
    signature: url.searchParams.get('s') ?? undefined,
    contentType,
  };
}

describeDisk('a link to the photo space', () => {
  const put = () => asked(disk.space.putLink(UPLOAD, 'image/jpeg'), 'image/jpeg');
  const view = () => asked(disk.space.viewLink(THUMB));
  const now = () => Math.floor(Date.now() / 1000);

  it('is in the format provision.sh describes, so the worker can sign one too (D-194)', () => {
    const { key, expires, signature } = put();
    expect(signature).toBe(
      createHmac('sha256', TEST_FILES.secret)
        .update(`PUT\n${key}\n${expires}\nimage/jpeg`)
        .digest('hex'),
    );
    expect(view().signature).toBe(
      createHmac('sha256', TEST_FILES.secret)
        .update(`GET\n${THUMB}\n${view().expires}\n`)
        .digest('hex'),
    );
  });

  it('lives 15 minutes for an upload and an hour for a view, as in R2', () => {
    expect(Math.abs(Number(put().expires) - now() - 900)).toBeLessThanOrEqual(1);
    expect(Math.abs(Number(view().expires) - now() - 3600)).toBeLessThanOrEqual(1);
  });

  it('is good as signed, and tells how long it still lives', () => {
    expect(disk.space.checkLink(put())).toBeGreaterThan(890);
    expect(disk.space.checkLink(view())).toBeGreaterThan(3590);
    // A view sends no body, so a type on it says nothing.
    expect(disk.space.checkLink({ ...view(), contentType: 'text/html' })).not.toBeNull();
  });

  it.each([
    ['no signature', () => ({ ...put(), signature: undefined })],
    ['an empty signature', () => ({ ...put(), signature: '' })],
    ['a signature that is not hex', () => ({ ...put(), signature: 'z'.repeat(64) })],
    ['a later expiry', () => ({ ...put(), expires: String(now() + 9999) })],
    ['no expiry', () => ({ ...put(), expires: undefined })],
    ['another photo', () => ({ ...put(), key: UPLOAD.replace('1/', '2/') })],
    ['another file of the photo', () => ({ ...view(), key: UPLOAD })],
    ['another content type', () => ({ ...put(), contentType: 'text/html' })],
    ['no content type', () => ({ ...put(), contentType: undefined })],
    ['an upload link used to view', () => ({ ...put(), method: 'GET' })],
    ['a view link used to upload', () => ({ ...view(), method: 'PUT', contentType: '' })],
    ['no method', () => ({ ...view(), method: undefined })],
  ])('is refused with %s', (_why, link) => {
    expect(disk.space.checkLink(link())).toBeNull();
  });

  // Signed with the right secret, so only the rule itself can refuse these.
  const signed = (method: string, key: string, expires: string, type = '') => ({
    method,
    key,
    expires,
    contentType: type,
    signature: createHmac('sha256', TEST_FILES.secret)
      .update([method, key, expires, type].join('\n'))
      .digest('hex'),
  });
  it.each([
    ['an expired link', () => signed('GET', THUMB, String(now() - 1))],
    ['an expiry that is not a number', () => signed('GET', THUMB, 'soon')],
    ['another method', () => signed('DELETE', THUMB, String(now() + 60))],
    [
      'the client thumbnail to view (root invariant 13)',
      () => signed('GET', CLIENT_THUMB, String(now() + 60)),
    ],
    ['a path with ..', () => signed('GET', `${PHOTO}/../incoming/x.jpg`, String(now() + 60))],
    ["a cover, whose files are R2's", () => signed('GET', COVER, String(now() + 60))],
  ])('is refused for %s, even with a good signature', (_why, link) => {
    expect(disk.space.checkLink(link())).toBeNull();
  });
});

describeDisk('where an upload goes', () => {
  it('goes to the disk while the copier takes files', async () => {
    expect(await store.presignPut(UPLOAD, 'image/jpeg')).toContain(
      `https://api.example.com/files/up/${UPLOAD}?e=`,
    );
  });

  it.each([
    ['refuses', () => disk.status({ accepting: false })],
    ['stopped 10 s ago', () => disk.status({ at: Number(process.hrtime.bigint()) / 1e9 - 10 })],
    ['last wrote before a reboot', () => disk.status({ boot: 'the-boot-before' })],
    ['says something that is not true or false', () => disk.status({ accepting: 'true' })],
    ['left half a file', () => disk.rawStatus('{"boot": "this')],
    ['never ran', () => rmSync(`${disk.dir}/status/copier.json`)],
  ])('goes to R2 when the copier %s', async (_why, change) => {
    change();
    expect(await store.presignPut(UPLOAD, 'image/jpeg')).toBe(`https://r2.test/put/${UPLOAD}`);
  });

  it('goes to R2 on a machine that cannot tell its boots apart', async () => {
    const space = createPhotoSpace({ ...TEST_FILES, dir: disk.dir }, '');
    disk.status({ boot: '' });
    expect(await space.accepting()).toBe(false);
  });

  it('goes to R2 for a key that is not a photo', async () => {
    expect(await store.presignPut(COVER, 'image/jpeg')).toBe(`https://r2.test/put/${COVER}`);
  });
});

describeDisk('claiming an upload', () => {
  it('moves it from incoming/ to waiting/ and leaves no empty folder', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    expect(disk.read('waiting', UPLOAD)).toBe('photo');
    expect(disk.photos('incoming')).toEqual([]);
  });

  it('keeps the first of two uploads, and answers its size (D-212)', async () => {
    disk.put('incoming', UPLOAD, 'first');
    await store.claimUpload(UPLOAD);
    disk.put('incoming', UPLOAD, 'the second one');
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    expect(disk.read('waiting', UPLOAD)).toBe('first');
    expect(disk.photos('incoming')).toEqual([]);
  });

  it('takes nothing in while server.mjs empties the disk, and keeps what is in already', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    disk.status({ accepting: false, held: true });
    expect(await store.claimUpload(UPLOAD)).toBeNull();
    expect(disk.photos('waiting')).toEqual([]);
    // A copier that turns new files away for another reason still lets a sent photo in.
    disk.status({ accepting: false });
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    disk.status({ accepting: false, held: true });
    expect(await store.claimUpload(UPLOAD)).toBe(5);
  });

  it('keeps the first one after the copier moved it to kept/ too', async () => {
    disk.put('kept', UPLOAD, 'first');
    disk.put('incoming', UPLOAD, 'the second one');
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    expect(disk.read('waiting', UPLOAD)).toBeNull();
    expect(disk.read('kept', UPLOAD)).toBe('first');
  });

  it('drops a second upload that was linked while the copier moved the first away', async () => {
    disk.put('waiting', UPLOAD, 'the second one');
    disk.put('kept', UPLOAD, 'first');
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    expect(disk.read('waiting', UPLOAD)).toBeNull();
  });

  it('leaves a file alone that the copier has linked into kept/ and not yet removed', async () => {
    disk.put('waiting', UPLOAD, 'photo');
    disk.put('kept', UPLOAD, '');
    rmSync(disk.path('kept', UPLOAD));
    linkSync(disk.path('waiting', UPLOAD), disk.path('kept', UPLOAD));
    expect(await store.claimUpload(UPLOAD)).toBe(5);
    expect(disk.read('waiting', UPLOAD)).toBe('photo');
  });

  it('gives two completions at once the same file', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    const sizes = await Promise.all([1, 2, 3].map(() => store.claimUpload(UPLOAD)));
    expect(sizes).toEqual([5, 5, 5]);
    expect(disk.read('waiting', UPLOAD)).toBe('photo');
  });

  it('claims the file itself, so a later PUT to incoming/ cannot change it', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    const { ino } = statSync(disk.path('incoming', UPLOAD));
    await store.claimUpload(UPLOAD);
    expect(statSync(disk.path('waiting', UPLOAD)).ino).toBe(ino);
    // As nginx stores an upload: a new file, renamed into place.
    disk.put('incoming', `${PHOTO}/new.jpg`, 'swapped');
    renameSync(disk.path('incoming', `${PHOTO}/new.jpg`), disk.path('incoming', UPLOAD));
    expect(disk.read('waiting', UPLOAD)).toBe('photo');
  });

  it('flushes the photo and both folder names before it answers (root invariant 1)', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    // Every open file shares one prototype, which node:fs does not export.
    const any = await open(disk.path('incoming', UPLOAD), 'r');
    const flushed: number[] = [];
    const sync = jest
      .spyOn(Object.getPrototypeOf(any) as FileHandle, 'sync')
      .mockImplementation(async function (this: FileHandle) {
        flushed.push((await this.stat()).ino);
      });
    try {
      await store.claimUpload(UPLOAD);
    } finally {
      sync.mockRestore();
      await any.close();
    }
    const inodes = [
      disk.path('waiting', UPLOAD),
      `${disk.dir}/waiting/${PHOTO}`,
      `${disk.dir}/waiting`,
    ];
    expect(flushed).toEqual(inodes.map((path) => statSync(path).ino));
  });

  it('asks R2 for a file that is not on the disk, and makes no folder for it', async () => {
    inR2.set(UPLOAD, 77);
    expect(await store.claimUpload(UPLOAD)).toBe(77);
    expect(await store.claimUpload(THUMB)).toBeNull();
    expect(disk.photos('waiting')).toEqual([]);
  });

  it('asks R2 when the disk fails, and logs it', async () => {
    disk.put('incoming', UPLOAD, 'photo');
    // A file where the folder should be, so nothing can be put in it.
    writeFileSync(`${disk.dir}/waiting/${PHOTO}`, '');
    inR2.set(UPLOAD, 77);
    expect(await store.claimUpload(UPLOAD)).toBe(77);
    expect(logs).toContainEqual(expect.objectContaining({ level: 50, key: UPLOAD }));
  });
});

describeDisk('where a viewer gets a file', () => {
  const FULL = `${PHOTO}/public_v1_0123456789ab.jpg`;
  const fromDisk = (key: string) => `https://api.example.com/files/view/${key}?e=`;

  it('gives a thumbnail from the disk for as long as it is there', async () => {
    disk.put('waiting', THUMB, 'x');
    expect(await store.presignView(THUMB, 'thumbnail')).toContain(fromDisk(THUMB));
    renameSync(`${disk.dir}/waiting/${PHOTO}`, `${disk.dir}/kept/${PHOTO}`);
    expect(await store.presignView(THUMB, 'thumbnail')).toContain(fromDisk(THUMB));
    rmSync(disk.path('kept', THUMB));
    expect(await store.presignView(THUMB, 'thumbnail')).toBe(`https://r2.test/get/${THUMB}`);
  });

  it.each(['full', 'display'] as const)(
    'gives a %s photo from the disk only until R2 has it',
    async (size) => {
      disk.put('waiting', FULL, 'x');
      expect(await store.presignView(FULL, size)).toContain(fromDisk(FULL));
      renameSync(`${disk.dir}/waiting/${PHOTO}`, `${disk.dir}/kept/${PHOTO}`);
      expect(await store.presignView(FULL, size)).toBe(`https://r2.test/get/${FULL}`);
    },
  );

  it('still gives a waiting file when the copier has stopped, because R2 has no copy', async () => {
    disk.put('waiting', FULL, 'x');
    rmSync(`${disk.dir}/status/copier.json`);
    expect(await store.presignView(FULL, 'full')).toContain(fromDisk(FULL));
  });
});

describeDisk('deleting an upload', () => {
  it('removes it from waiting/, kept/ and R2', async () => {
    disk.put('waiting', UPLOAD, 'x');
    disk.put('kept', UPLOAD, 'x');
    await store.deleteObject(UPLOAD);
    expect([disk.photos('waiting'), disk.photos('kept'), deleted]).toEqual([[], [], [UPLOAD]]);
  });

  it('leaves R2 alone when the disk fails, so a retry deletes in the same order', async () => {
    writeFileSync(`${disk.dir}/waiting/${PHOTO}`, '');
    await expect(store.deleteObject(UPLOAD)).rejects.toThrow();
    expect(deleted).toEqual([]);
  });
});

describeDisk('with no photo space', () => {
  it('uses R2 for everything', async () => {
    const plain: PhotoStore = createPhotoStore(r2, null, logger);
    inR2.set(UPLOAD, 9);
    expect(await plain.presignPut(UPLOAD, 'image/jpeg')).toBe(`https://r2.test/put/${UPLOAD}`);
    expect(await plain.presignView(THUMB, 'thumbnail')).toBe(`https://r2.test/get/${THUMB}`);
    expect(await plain.claimUpload(UPLOAD)).toBe(9);
    await plain.deleteObject(UPLOAD);
    expect(deleted).toEqual([UPLOAD]);
  });
});
