import { onlineManager } from '@tanstack/react-query';
import { File, Paths } from 'expo-file-system';
import { AppState } from 'react-native';

import { getCaptures } from '@/features/capture/runtime';
import { getQueue, toLocalOnly } from '@/features/upload-queue/queue';
import { placeInQueue } from '@/features/upload-queue/files';
import { deleteMedia, getMediaImages, getMediaStatus } from '@/lib/api';
import { useAuthStore } from '@/stores/auth';
import { TEMPORARY } from '@/lib/temporary-files';

import { excludeMediaFromBackup } from '../../../modules/local-media';
import { resumeMoves, type MoveDeps } from './move-published';
import type { MyMediaItem } from './sections';

// The extension the presigned URL's path names, so the moved file keeps the served format.
function extensionOf(url: string): string {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(url.split('?')[0] ?? '');
  return match?.[1] ?? 'jpg';
}

function discard(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    /* The OS clears the cache folder. */
  }
}

// The app's wiring for S-30's moves and deletes. Every request names the account that started it,
// so an account change sends nothing under the next one (spec §4.1).
export const moveDeps: MoveDeps = {
  store: getQueue,
  currentUser: () => useAuthStore.getState().userId,
  exclude: excludeMediaFromBackup,
  sign: async (eventId, mediaId, owner) => {
    const { images } = await getMediaImages(
      eventId,
      { mediaIds: [mediaId], size: 'full' },
      undefined,
      owner,
    );
    const key = Object.keys(images).find((id) => id.toLowerCase() === mediaId.toLowerCase());
    return key === undefined ? null : (images[key] ?? null);
  },
  // Straight from R2 on the presigned URL, never through the API (root invariant 5). The file goes
  // to the cache folder first; Android may leave a partial file there when a download fails.
  download: async (url, owner, id) => {
    const target = new File(Paths.cache, `${TEMPORARY.move}${owner}-${id}.${extensionOf(url)}`);
    try {
      const file = await File.downloadFileAsync(url, target, { idempotent: true });
      return file.uri;
    } catch (error) {
      discard(target.uri);
      throw error;
    }
  },
  place: (temporary, owner, id) => placeInQueue(owner, id, temporary),
  discard: async (temporary) => discard(temporary),
  remove: (mediaId, owner) => deleteMedia(mediaId, owner),
  finished: async (eventId, mediaId, owner) => {
    const { statuses } = await getMediaStatus(eventId, { mediaIds: [mediaId] }, undefined, owner);
    return statuses.length > 0;
  },
};

let resuming: { owner: string | null; done: Promise<void> } | null = null;
// Finishes moves a kill or a lost answer left between the download and the DELETE (D-160). A call
// for the account already resuming joins that run. One for another account runs after it, since
// the old run stops as soon as it sees the switch.
export function resumePendingMoves(): Promise<void> {
  const owner = useAuthStore.getState().userId;
  if (resuming && resuming.owner === owner) return resuming.done;
  const previous = resuming?.done ?? Promise.resolve();
  const entry: { owner: string | null; done: Promise<void> } = {
    owner,
    done: previous
      .then(() => resumeMoves(moveDeps))
      .catch(() => undefined)
      .finally(() => {
        if (resuming === entry) resuming = null;
      }),
  };
  resuming = entry;
  return entry.done;
}

let started = false;
// The launch's resume, run again for each account that signs in, when the network comes back and
// when the app is opened again. The root layout calls it once.
export function startMoveResume(): void {
  if (started) return;
  started = true;
  let owner = useAuthStore.getState().userId;
  void resumePendingMoves();
  useAuthStore.subscribe((state) => {
    if (state.userId === owner) return;
    owner = state.userId;
    void resumePendingMoves();
  });
  onlineManager.subscribe((online) => {
    if (online) void resumePendingMoves();
  });
  AppState.addEventListener('change', (state) => {
    if (state === 'active') void resumePendingMoves();
  });
}

// Move to Local Only for a photo the queue has not sent or a Public draft (D-160). The iOS backup
// exclusion runs first and a failure refuses the move. `refused` means the photo changed first:
// the runner claimed it, or its gallery save started.
export async function moveUnsent(
  item: MyMediaItem,
): Promise<'moved' | 'account' | 'backup' | 'refused'> {
  const current = () => useAuthStore.getState().userId === item.userId;
  if (!current()) return 'account';
  try {
    await excludeMediaFromBackup();
  } catch {
    return 'backup';
  }
  if (!current()) return 'account';
  const moved =
    item.state === 'capture_draft'
      ? await (await getCaptures()).toLocalOnly(item.userId, item.id)
      : await toLocalOnly(item.userId, item.id);
  return moved ? 'moved' : 'refused';
}
