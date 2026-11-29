import type { MediaImagesRequest, MediaImagesResponse } from '@momentlens/shared-types';

import { AccountChangedError } from '@/lib/api';

import { imageFor, refusedByServer } from './model';

// S-28's Share: one photo, the same file Save takes, opened in the phone's share sheet. There is
// no sharing link in v1, and `expo-sharing` shares one file at a time (spec §4.15, D-184).
export interface ShareDeps {
  currentUser: () => string | null;
  online: () => Promise<boolean>;
  sign: (
    eventId: string,
    request: MediaImagesRequest,
    owner: string,
  ) => Promise<MediaImagesResponse>;
  download: (url: string, owner: string, id: string) => Promise<string>;
  discard: (uri: string) => Promise<void>;
  share: (uri: string) => Promise<void>;
  lost: (eventId: string) => void;
}

// `gone` is a photo the endpoint left out, which leaves the viewer to say it is no longer there.
export type ShareResult = 'shared' | 'offline' | 'account' | 'lost' | 'gone' | 'failed';

export async function sharePhoto(
  deps: ShareDeps,
  eventId: string,
  mediaId: string,
): Promise<ShareResult> {
  if (!(await deps.online())) return 'offline';
  const owner = deps.currentUser();
  if (owner === null) return 'account';

  let image: string | undefined;
  try {
    image = imageFor(
      (await deps.sign(eventId, { mediaIds: [mediaId], size: 'full' }, owner)).images,
      mediaId,
    )?.url;
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    if (refusedByServer(error)) {
      deps.lost(eventId);
      return 'lost';
    }
    return 'failed';
  }
  if (image === undefined) return 'gone';

  const first = await holdAndShare(deps, image, owner, mediaId);
  if (first !== 'unfetched') return first;
  // R2 refused the file, so it is signed once more and fetched on the new URL (arch §3, D-184). A
  // share sheet that failed is not signed again, because a new URL would not change it.
  let again: string | undefined;
  try {
    again = imageFor(
      (await deps.sign(eventId, { mediaIds: [mediaId], size: 'full' }, owner)).images,
      mediaId,
    )?.url;
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    if (refusedByServer(error)) return 'lost';
    return 'failed';
  }
  if (again === undefined) return 'failed';
  const second = await holdAndShare(deps, again, owner, mediaId);
  return second === 'unfetched' ? 'failed' : second;
}

// The cache copy is deleted after the share sheet closes, whether it shared anything or not
// (D-184). The sheet reads the file while it is open, so the delete waits for its answer.
// `unfetched` is a download that failed, and `failed` a share sheet that failed after it.
async function holdAndShare(
  deps: ShareDeps,
  url: string,
  owner: string,
  id: string,
): Promise<'shared' | 'unfetched' | 'failed' | 'account'> {
  let uri: string | null = null;
  try {
    try {
      uri = await deps.download(url, owner, id);
    } catch {
      return 'unfetched';
    }
    if (deps.currentUser() !== owner) return 'account';
    await deps.share(uri);
    return 'shared';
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
