import { File, Paths } from 'expo-file-system';
import { getNetworkStateAsync } from 'expo-network';
import * as Sharing from 'expo-sharing';

import { galleryPermission, saveDownloadToGallery } from '@/features/capture/gallery';
import { recheckEvent } from '@/features/event-shell/use-event';
import { getMediaImages } from '@/lib/api';
import { isOnline } from '@/lib/query-client';
import { TEMPORARY } from '@/lib/temporary-files';
import { useAuthStore } from '@/stores/auth';

import { extensionOf } from './model';
import type { SaveDeps } from './save';
import type { ShareDeps } from './share';

// The app's wiring for S-28's Save and Share (D-184). Every request names the account that started
// it, so an account change sends nothing under the next one (spec §4.1).

// Each download gets its own cache file. Save and Share can run on one photo at once, and each
// deletes its file when it ends, so a shared name would delete the file the other is still using.
let downloadCount = 0;

function discard(uri: string): void {
  try {
    const file = new File(uri);
    if (file.exists) file.delete();
  } catch {
    /* The OS clears the cache folder. */
  }
}

export const downloadDeps: SaveDeps & ShareDeps = {
  currentUser: () => useAuthStore.getState().userId,
  online: async () => isOnline(await getNetworkStateAsync()),
  permission: galleryPermission,
  // The one image-serving endpoint, which decides which file this viewer gets (root invariant 3).
  sign: (eventId, request, owner) => getMediaImages(eventId, request, undefined, owner),
  // Straight from R2 on the presigned URL, never through the API (root invariant 5). The file goes
  // to the cache folder, and Android may leave a partial file there when a download fails.
  download: async (url, owner, id) => {
    downloadCount += 1;
    const name = `${TEMPORARY.download}${owner}-${id}-${Date.now()}-${downloadCount}.${extensionOf(url)}`;
    const target = new File(Paths.cache, name);
    try {
      const file = await File.downloadFileAsync(url, target, { idempotent: true });
      return file.uri;
    } catch (error) {
      discard(target.uri);
      throw error;
    }
  },
  discard: async (uri) => discard(uri),
  saveToGallery: saveDownloadToGallery,
  share: async (uri) => {
    if (!(await Sharing.isAvailableAsync())) {
      throw new Error('This device cannot open a share sheet.');
    }
    await Sharing.shareAsync(uri, {
      mimeType: 'image/jpeg',
      UTI: 'public.jpeg',
      dialogTitle: 'Share photo',
    });
  },
  lost: recheckEvent,
};
