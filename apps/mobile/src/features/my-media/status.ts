import {
  MAX_MEDIA_STATUS_BATCH,
  MediaStatusRequest,
  type ListChangesResponse,
  type MediaStatusResponse,
} from '@momentlens/shared-types';
import type { QueueStore } from '@/features/upload-queue/store';

// The API's own rule for one id, so an id it would refuse never joins a batch and fails the
// other 49 with it.
const askable = (id: string) => MediaStatusRequest.safeParse({ mediaIds: [id] }).success;

// The caller supplies a session guard and an abortable request. A response from an old account
// must not change the local queue, even if it arrives after that account signs out. `only` limits it
// to those media ids, in lower case.
export async function refreshMediaStatus(
  store: QueueStore,
  userId: string,
  eventId: string,
  all: boolean,
  read: (mediaIds: string[]) => Promise<MediaStatusResponse>,
  isCurrent: () => boolean,
  only?: ReadonlySet<string>,
): Promise<void> {
  // The API answers ids in lower case, so they are compared that way.
  const items = (await store.listForEvent(userId, eventId)).flatMap((item) =>
    item.mediaId !== null &&
    askable(item.mediaId) &&
    (!only || only.has(item.mediaId.toLowerCase())) &&
    (item.state === 'uploaded' || (all && item.state === 'published'))
      ? [{ item, mediaId: item.mediaId.toLowerCase() }]
      : [],
  );
  const ids = [...new Set(items.map(({ mediaId }) => mediaId))];
  const received: MediaStatusResponse['statuses'] = [];
  try {
    for (let offset = 0; offset < ids.length; offset += MAX_MEDIA_STATUS_BATCH) {
      if (!isCurrent()) return;
      const batch = ids.slice(offset, offset + MAX_MEDIA_STATUS_BATCH);
      const response = await read(batch);
      if (!isCurrent()) return;
      const targets = new Set(batch);
      received.push(...response.statuses.filter((result) => targets.has(result.mediaId)));
    }
  } finally {
    // Apply answered batches even if a later request fails, and notify the list once.
    if (isCurrent()) await store.reconcileMedia(userId, eventId, received, isCurrent);
  }
}

// Settles this account's queue after an answer from the change feed, the only word a phone gets of
// what became of its photos (D-216, D-223). The feed says only that a photo entered the album or left
// it, so the status read decides what became of it, and finishes a move to Local Only that was waiting
// on its DELETE (D-160). A photo whose state already fits the answer is not asked about, which is
// nearly every one.
export async function settleFromFeed(
  store: QueueStore,
  userId: string,
  eventId: string,
  answer: Pick<ListChangesResponse, 'changed' | 'removed'>,
  read: (mediaIds: string[]) => Promise<MediaStatusResponse>,
  isCurrent: () => boolean,
): Promise<void> {
  const mine = answer.changed.filter(
    (item) => item.uploaderUserId.toLowerCase() === userId.toLowerCase(),
  );
  if (!mine.length && !answer.removed.length) return;
  const shown = new Set(mine.map((item) => item.id));
  const removed = new Set(answer.removed);
  const items = await store.listForEvent(userId, eventId);
  // The worker can finish before completion's answer reaches the phone. The feed names the photo once,
  // so it is marked now. The runner's own write after it lands only on a photo still uploading.
  for (const item of items) {
    if (item.state !== 'uploading' || !item.mediaId || !shown.has(item.mediaId.toLowerCase())) {
      continue;
    }
    if (!isCurrent()) return;
    await store.update(userId, item.id, { state: 'published' }, ['uploading', 'uploaded']);
  }
  const unsettled = items.flatMap((item) => {
    const id = item.mediaId?.toLowerCase();
    if (id === undefined) return [];
    return removed.has(id) || (shown.has(id) && item.state === 'uploaded') ? [id] : [];
  });
  if (!unsettled.length || !isCurrent()) return;
  await refreshMediaStatus(store, userId, eventId, true, read, isCurrent, new Set(unsettled));
}
