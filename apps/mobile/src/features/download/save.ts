import type { MediaImagesRequest, MediaImagesResponse } from '@momentlens/shared-types';

import { AccountChangedError } from '@/lib/api';

import { SAVE_LIMIT, imageFor, refusedByServer } from './model';

// S-28's Save: up to 50 photos from the album, into the phone's gallery (spec §4.15, D-184). It
// signs them all at the start through the one image-serving endpoint, so every file is the one
// that endpoint chose for this viewer, the subject's own variant included (D-57, root invariants
// 3 and 4). Nothing is queued and nothing resumes: a killed app keeps what it saved.
export interface SaveDeps {
  // The account that started the save. A change mid-way stops it, so nothing is fetched or saved
  // under the next account (spec §4.1).
  currentUser: () => string | null;
  online: () => Promise<boolean>;
  // Write access to the gallery. Asked before anything is signed, so a refusal downloads nothing.
  permission: () => Promise<boolean>;
  sign: (
    eventId: string,
    request: MediaImagesRequest,
    owner: string,
  ) => Promise<MediaImagesResponse>;
  // Fetches the presigned URL to a cache file and returns where it went (root invariant 5).
  download: (url: string, owner: string, id: string) => Promise<string>;
  discard: (uri: string) => Promise<void>;
  saveToGallery: (uri: string) => Promise<void>;
  // A 403 or 404 on signing means the caller lost the event: the shell refetches it (D-118).
  lost: (eventId: string) => void;
}

// `offline` and `permission` answer before anything is signed. `lost` and `account` stop the batch
// where it stands, and the photos already saved stay in the gallery. `failed` holds the ids the
// screen offers to try again, which is empty when every photo the endpoint listed was saved.
export type SaveResult =
  | { status: 'offline' }
  | { status: 'permission' }
  | { status: 'account' }
  | { status: 'lost' }
  | { status: 'done'; saved: number; skipped: number; failed: string[] };

export async function savePhotos(
  deps: SaveDeps,
  eventId: string,
  mediaIds: readonly string[],
  onProgress?: (done: number, total: number) => void,
): Promise<SaveResult> {
  const ids = [...new Set(mediaIds)].slice(0, SAVE_LIMIT);
  if (ids.length === 0) return { status: 'done', saved: 0, skipped: 0, failed: [] };
  if (!(await deps.online())) return { status: 'offline' };
  if (!(await deps.permission())) return { status: 'permission' };
  const owner = deps.currentUser();
  if (owner === null) return { status: 'account' };

  // One signing call for the whole batch, at the size that is saved: the file the album shows,
  // never a thumbnail (spec §4.15). A URL a screen cached is never reused, because a regeneration
  // deletes the object an older URL names (arch §3, D-184).
  let images: MediaImagesResponse['images'];
  try {
    images = (await deps.sign(eventId, { mediaIds: ids, size: 'full' }, owner)).images;
  } catch (error) {
    if (error instanceof AccountChangedError) return { status: 'account' };
    if (refusedByServer(error)) {
      deps.lost(eventId);
      return { status: 'lost' };
    }
    return { status: 'done', saved: 0, skipped: 0, failed: ids };
  }

  let saved = 0;
  let skipped = 0;
  const failed: string[] = [];
  for (const [index, id] of ids.entries()) {
    if (deps.currentUser() !== owner) return { status: 'account' };
    const image = imageFor(images, id);
    // The endpoint leaves out a photo this viewer may not see, or one deleted since: it is gone
    // from the album rather than a failure (D-148).
    if (!image) {
      skipped += 1;
      onProgress?.(index + 1, ids.length);
      continue;
    }
    const outcome = await saveOne(deps, eventId, id, image.url, owner);
    if (outcome === 'account') return { status: 'account' };
    if (outcome === 'lost') {
      deps.lost(eventId);
      return { status: 'lost' };
    }
    if (outcome === 'saved') saved += 1;
    else failed.push(id);
    onProgress?.(index + 1, ids.length);
  }
  return { status: 'done', saved, skipped, failed };
}

async function saveOne(
  deps: SaveDeps,
  eventId: string,
  id: string,
  url: string,
  owner: string,
): Promise<'saved' | 'failed' | 'account' | 'lost'> {
  const first = await holdAndSave(deps, url, owner, id);
  if (first !== 'unfetched') return first;
  // R2 refused the file: a regeneration deleted the object the URL names, so the photo is signed
  // once more and fetched on the new URL (arch §3, D-184). A gallery failure is not signed again,
  // because a new URL would not change it.
  let again: string | undefined;
  try {
    again = imageFor(
      (await deps.sign(eventId, { mediaIds: [id], size: 'full' }, owner)).images,
      id,
    )?.url;
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    if (refusedByServer(error)) return 'lost';
    return 'failed';
  }
  if (again === undefined) return 'failed';
  const second = await holdAndSave(deps, again, owner, id);
  return second === 'unfetched' ? 'failed' : second;
}

// Downloads to the cache folder, saves that copy to the gallery, then deletes it whether the save
// worked or not (D-184). The gallery keeps its own copy. `unfetched` is a download that failed,
// and `failed` a gallery save that failed after the download worked.
async function holdAndSave(
  deps: SaveDeps,
  url: string,
  owner: string,
  id: string,
): Promise<'saved' | 'unfetched' | 'failed' | 'account'> {
  let uri: string | null = null;
  try {
    try {
      uri = await deps.download(url, owner, id);
    } catch {
      return 'unfetched';
    }
    if (deps.currentUser() !== owner) return 'account';
    await deps.saveToGallery(uri);
    return 'saved';
  } catch {
    return 'failed';
  } finally {
    if (uri !== null) {
      try {
        await deps.discard(uri);
      } catch {
        /* The OS clears the cache folder. */
      }
    }
  }
}
