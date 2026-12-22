// The photos this phone took, for My Media in the screen catalog (D-198). The real list is the
// upload queue on the phone, which the catalog never writes to, so upload-queue/use-queue.ts reads
// this one while the catalog is on: one photo in each state a person can meet.
import { Image } from 'react-native';

import { pictureFor, pictureUrl, type PictureName } from '@/features/catalog/pictures';
import { catalogSession } from '@/features/catalog/state';
import { FROZEN_NOW, IDS, mediaId } from '@/features/catalog/world';
import type { QueueItem, QueueState } from '@/features/upload-queue/types';

const PHOTOS: [QueueState, Partial<QueueItem>?][] = [
  ['published'],
  ['uploaded'],
  ['uploading', { step: 'put_photo' }],
  ['queued'],
  ['waiting_verification'],
  ['waiting_album'],
  ['stopped', { stoppedReason: 'event_full' }],
  ['local_only'],
];

function bundledUri(n: number): string {
  const picture = `photo-${n}` as PictureName;
  const source = pictureFor(pictureUrl(picture, picture));
  return (source === null ? null : Image.resolveAssetSource(source))?.uri ?? '';
}

// Only the loaded state has photos. The first is `my-media-item`'s, named in entries.ts.
export function catalogQueue(userId: string, eventId: string): QueueItem[] {
  if (catalogSession().state !== 'loaded') return [];
  return PHOTOS.map(([state, over], index) => {
    const n = index + 1;
    const uri = bundledUri(n);
    const sent = state === 'published' || state === 'uploaded';
    return {
      id: n === 1 ? 'catalog-item' : `catalog-item-${n}`,
      userId,
      eventId,
      subEventId: n <= 4 ? IDS.nikah : IDS.mehndi,
      photoPath: sent ? null : `catalog/photo-${n}.jpg`,
      thumbnailPath: `catalog/photo-${n}.jpg`,
      photoUri: sent ? null : uri,
      thumbnailUri: uri,
      capturedAt: new Date(FROZEN_NOW - n * 600_000).toISOString(),
      createdAt: FROZEN_NOW - n * 600_000,
      state,
      step: sent ? 'complete' : 'prepare',
      mediaId: sent ? mediaId(n) : null,
      contentHash: null,
      retryCount: 0,
      nextRetryAt: null,
      stoppedReason: null,
      ...over,
    };
  });
}
