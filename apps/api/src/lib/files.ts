import { createHmac, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { access, link, mkdir, open, readFile, rmdir, stat, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Logger } from 'pino';
import { z } from 'zod';

import type { MediaImagesRequest } from '@momentlens/shared-types';

import { GET_URL_SECONDS, PUT_URL_SECONDS } from './r2';
import type { DeleteObject, ObjectSize, PresignPut, R2 } from './r2';

// The photo space: where a photo's files land first, on the server's own disk (D-209).
// scripts/provision.sh makes it, and describes its folders, its links and the copier's status file.
// worker/app/files.py is the worker's side of the same folders. A file's path inside incoming/,
// waiting/ and kept/ is its object key, and it moves from waiting/ to kept/ once R2 has it, so
// whoever looks for one looks in waiting/, then kept/, then R2, and deletes in that order too.
//
// No photo byte passes through this process: nginx takes and gives the files (root invariant 5).

export interface FilesSettings {
  dir: string;
  // The public address nginx serves the space under, with no slash at the end.
  url: string;
  secret: string;
}

// A link as nginx reports it to the API. Everything in it came from the caller.
export interface FileLink {
  method: string | undefined;
  key: string | undefined;
  expires: string | undefined;
  signature: string | undefined;
  contentType: string | undefined;
}

export interface PhotoSpace {
  // Whether this key's file belongs here. Covers, profile photos and references stay on R2.
  holds(key: string): boolean;
  // Whether new files go to this disk. The copier decides.
  accepting(): Promise<boolean>;
  // Both check nothing about who asked; the caller has already decided (root invariant 3).
  putLink(key: string, contentType: string): string;
  viewLink(key: string): string;
  // The seconds a good link still lives, or null for any other link.
  checkLink(link: FileLink): number | null;
  // Takes an upload out of nginx's reach and answers its size, or null when it is not here.
  claim(key: string): Promise<number | null>;
  isWaiting(key: string): Promise<boolean>;
  isKept(key: string): Promise<boolean>;
  remove(key: string): Promise<void>;
}

// A status older than this means the copier stopped, so files go to R2. The worker has the same.
const STATUS_MAX_AGE_S = 10;
const BOOT_ID = '/proc/sys/kernel/random/boot_id';

// One photo's own files. It also keeps ".." out of every path below.
const PHOTO_KEY = /^[0-9a-f-]{36}\/[A-Za-z0-9_-]+\.(?:jpg|webp)$/;
// Unblurred and never published, so no link shows it (root invariant 13).
const CLIENT_THUMBNAIL = '/upload_thumb.';

const Status = z.object({
  boot: z.string(),
  at: z.number(),
  accepting: z.boolean(),
  // server.mjs is emptying waiting/, so nothing may enter it.
  held: z.boolean().default(false),
});

const hasCode = (error: unknown, ...codes: string[]) =>
  codes.includes((error as NodeJS.ErrnoException | null)?.code ?? '');

// The answer, or null when the file or its folder is not there.
async function ifThere<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return null;
    throw error;
  }
}

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

// True when this call removed it.
const remove = async (path: string) => (await ifThere(unlink(path).then(() => true))) ?? false;

async function removeIfEmpty(folder: string): Promise<void> {
  try {
    await rmdir(folder);
  } catch (error) {
    if (!hasCode(error, 'ENOENT', 'ENOTEMPTY', 'EEXIST')) throw error;
  }
}

// Flushes the names in a folder. Somebody can remove an empty one first, and its names are gone.
async function flushFolder(folder: string): Promise<void> {
  const handle = await ifThere(open(folder, 'r'));
  if (handle === null) return;
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function readBootId(): string {
  try {
    return readFileSync(BOOT_ID, 'utf8').trim();
  } catch {
    return '';
  }
}

export function createPhotoSpace(settings: FilesSettings, boot = readBootId()): PhotoSpace {
  const incoming = join(settings.dir, 'incoming');
  const waiting = join(settings.dir, 'waiting');
  const kept = join(settings.dir, 'kept');
  const status = join(settings.dir, 'status', 'copier.json');

  const sign = (method: string, key: string, expires: string, contentType: string) =>
    createHmac('sha256', settings.secret)
      .update([method, key, expires, contentType].join('\n'))
      .digest();
  // The copier's status, or null when it is old, unreadable or from before a reboot.
  async function readStatus(): Promise<z.infer<typeof Status> | null> {
    try {
      const said = Status.parse(JSON.parse(await readFile(status, 'utf8')));
      // On Linux hrtime is CLOCK_MONOTONIC, the clock the copier writes, which no clock change
      // moves.
      const age = Number(process.hrtime.bigint()) / 1e9 - said.at;
      return boot !== '' && said.boot === boot && age < STATUS_MAX_AGE_S ? said : null;
    } catch {
      return null;
    }
  }
  const now = () => Math.floor(Date.now() / 1000);
  const address = (kind: 'up' | 'view', key: string, expires: string, signature: Buffer) =>
    `${settings.url}/${kind}/${key}?e=${expires}&s=${signature.toString('hex')}`;

  // Links an upload from incoming/ into waiting/, unless one is there already. nginx's PUT replaces
  // a file and ignores If-None-Match, so this link is what makes the first upload win (D-212).
  async function takeIn(key: string): Promise<void> {
    const from = join(incoming, key);
    const to = join(waiting, key);
    // R2 has the first upload already.
    let linked = await exists(join(kept, key));
    while (!linked) {
      try {
        await link(from, to);
        linked = true;
      } catch (error) {
        if (hasCode(error, 'EEXIST')) {
          linked = true;
        } else if (!hasCode(error, 'ENOENT')) {
          throw error;
        } else if (!(await exists(from))) {
          return;
        } else {
          // Again on each round, because the copier removes a photo's folder once it is empty.
          await mkdir(dirname(to)).catch((failure: unknown) => {
            if (!hasCode(failure, 'EEXIST')) throw failure;
          });
        }
      }
    }
    // The file just linked, or a later upload that nobody will read.
    if (await remove(from)) await removeIfEmpty(dirname(from));
  }

  return {
    holds: (key) => PHOTO_KEY.test(key),

    async accepting() {
      // No file, half of one, or a copier that refuses: all of them mean R2.
      return (await readStatus())?.accepting ?? false;
    },

    putLink(key, contentType) {
      const expires = String(now() + PUT_URL_SECONDS);
      return address('up', key, expires, sign('PUT', key, expires, contentType));
    },

    viewLink(key) {
      const expires = String(now() + GET_URL_SECONDS);
      return address('view', key, expires, sign('GET', key, expires, ''));
    },

    checkLink({ method, key, expires, signature, contentType }) {
      if (method !== 'PUT' && method !== 'GET') return null;
      if (key === undefined || !PHOTO_KEY.test(key)) return null;
      if (method === 'GET' && key.includes(CLIENT_THUMBNAIL)) return null;
      if (expires === undefined || !/^\d{1,12}$/.test(expires)) return null;
      if (signature === undefined || !/^[0-9a-f]{64}$/.test(signature)) return null;
      const right = sign(method, key, expires, method === 'PUT' ? (contentType ?? '') : '');
      if (!timingSafeEqual(right, Buffer.from(signature, 'hex'))) return null;
      const left = Number(expires) - now();
      return left > 0 ? left : null;
    },

    async claim(key) {
      // A link from before the hold can still finish during it. Left in incoming/, the photo counts
      // as missing, and the phone sends it again, to R2.
      if (!(await readStatus())?.held) await takeIn(key);
      const path = join(waiting, key);
      const file: FileHandle | null = await ifThere(open(path, 'r'));
      if (file === null) {
        return (await ifThere(stat(join(kept, key))))?.size ?? null;
      }
      try {
        const own = await file.stat();
        const first = await ifThere(stat(join(kept, key)));
        if (first !== null && first.ino !== own.ino) {
          // The copier moved the first upload away between the look in kept/ and the link, so this
          // is a later one.
          await remove(path);
          return first.size;
        }
        // nginx does not flush what it stores, and the photo is published from this file (root
        // invariant 1).
        await file.sync();
        await flushFolder(dirname(path));
        await flushFolder(waiting);
        return own.size;
      } finally {
        await file.close();
      }
    },

    isWaiting: (key) => exists(join(waiting, key)),
    isKept: (key) => exists(join(kept, key)),

    async remove(key) {
      for (const folder of [waiting, kept]) {
        const path = join(folder, key);
        if (await remove(path)) {
          await flushFolder(dirname(path));
          await removeIfEmpty(dirname(path));
        }
      }
    },
  };
}

// A photo's files, wherever they are: the server's disk or R2. Covers, profile photos and
// references go to R2 directly and never through here.
export interface PhotoStore {
  presignPut: PresignPut;
  // Signs a view of a file the caller has already decided the requester may have.
  presignView: (key: string, size: MediaImagesRequest['size']) => Promise<string>;
  // The size of a finished upload, or null when neither store has it. An upload on the disk is
  // claimed first, so no later PUT can change it.
  claimUpload: ObjectSize;
  deleteObject: DeleteObject;
}

export function createPhotoStore(r2: R2, space: PhotoSpace | null, logger: Logger): PhotoStore {
  if (space === null) {
    return {
      presignPut: r2.presignPut,
      presignView: (key) => r2.presignGet(key),
      claimUpload: r2.objectSize,
      deleteObject: r2.deleteObject,
    };
  }
  return {
    presignPut: async (key, contentType) =>
      space.holds(key) && (await space.accepting())
        ? space.putLink(key, contentType)
        : r2.presignPut(key, contentType),

    // A file on the disk is served from it whatever the copier's status says, because R2 may not
    // have it yet. A thumbnail stays near the phones for as long as it is here. A full or 2048 px
    // file leaves with the copy, because its traffic out of Azure is limited (D-209).
    presignView: async (key, size) =>
      space.holds(key) &&
      ((await space.isWaiting(key)) || (size === 'thumbnail' && (await space.isKept(key))))
        ? space.viewLink(key)
        : r2.presignGet(key),

    async claimUpload(key) {
      if (space.holds(key)) {
        try {
          const size = await space.claim(key);
          if (size !== null) return size;
        } catch (error) {
          // With the file in neither store the phone uploads it again, to R2 if the disk is broken.
          logger.error({ err: error, key }, 'could not claim an upload on the disk');
        }
      }
      return r2.objectSize(key);
    },

    async deleteObject(key) {
      // The disk first: the copier, when it finds the file gone, deletes what it just sent.
      if (space.holds(key)) await space.remove(key);
      await r2.deleteObject(key);
    },
  };
}
