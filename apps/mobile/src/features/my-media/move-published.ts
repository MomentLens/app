import type { MediaImage } from '@momentlens/shared-types';

import { AccountChangedError, ApiError } from '@/lib/api';
import type { QueueStore } from '@/features/upload-queue/store';
import type { QueueItem } from '@/features/upload-queue/types';

// S-30's move of a published photo to Local Only, and Delete of an uploaded one, through S-22's
// DELETE /media/{mediaId} (D-160, D-179). The upload queue's state machine is a human-read surface,
// and these write to it only through the store's guarded methods.
export interface MoveDeps {
  store: () => Promise<QueueStore>;
  currentUser: () => string | null;
  // S-09's iOS backup exclusion. A failure refuses the move (D-160).
  exclude: () => Promise<void>;
  // The image endpoint's full file for this account, or null when it leaves the photo out.
  sign: (eventId: string, mediaId: string, owner: string) => Promise<MediaImage | null>;
  // Downloads the presigned URL to a temporary file and returns where it went.
  download: (url: string, owner: string, id: string) => Promise<string>;
  // Moves the temporary file into the photo's queue folder and returns its relative path.
  place: (temporary: string, owner: string, id: string) => Promise<string>;
  discard: (temporary: string) => Promise<void>;
  remove: (mediaId: string, owner: string) => Promise<unknown>;
  // Whether the server holds this account's upload as finished. An unfinished row is left out of
  // the status answer (D-145).
  finished: (eventId: string, mediaId: string, owner: string) => Promise<boolean>;
}

// `account`: another account is signed in, and nothing was sent or written for it. `backup`: the
// iOS exclusion failed. `refused`: the server said no, and the photo stays published. `failed`: no
// answer before the download, and nothing changed. `pending`: the file is held and the DELETE had no
// answer, so the next launch, reconnect or return to the app finishes the move. `gone`: the photo
// is no longer published here.
// `busy`: a move of this photo is already running.
export type MoveResult =
  'moved' | 'account' | 'backup' | 'refused' | 'failed' | 'pending' | 'gone' | 'busy';
export type DeleteResult = 'deleted' | 'account' | 'refused' | 'failed';

// A move or a resume in flight, so My Media's tap and the launch's resume never run one twice.
const inFlight = new Set<string>();

// A 4xx that says the server decided, as against no answer, a timeout, a rate limit or a 401 the
// refresh could not fix, none of which say anything about the photo.
function refusedOn(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.timedOut || error.status === undefined) return false;
  return error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
}

export async function movePublished(deps: MoveDeps, item: QueueItem): Promise<MoveResult> {
  const { userId, id, mediaId } = item;
  if (deps.currentUser() !== userId) return 'account';
  if (mediaId === null || item.state !== 'published') return 'gone';
  if (inFlight.has(id)) return 'busy';
  inFlight.add(id);
  try {
    try {
      await deps.exclude();
    } catch {
      return 'backup';
    }
    if (item.photoPath === null) {
      const held = await holdServedFile(deps, item, mediaId);
      if (held !== 'held') return held;
    }
    return await settleDelete(deps, userId, id, mediaId);
  } finally {
    inFlight.delete(id);
  }
}

// Downloads the file the image endpoint gives this account, never one keyed by the media id
// (root invariants 2 and 3), and records it on the row.
async function holdServedFile(
  deps: MoveDeps,
  item: QueueItem,
  mediaId: string,
): Promise<'held' | MoveResult> {
  const { userId, id } = item;
  let image: MediaImage | null;
  try {
    image = await deps.sign(item.eventId, mediaId, userId);
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    return refusedOn(error) ? 'refused' : 'failed';
  }
  // The Admin deleted it first, or this account may no longer see it.
  if (image === null) return 'refused';
  let temporary: string;
  try {
    temporary = await deps.download(image.url, userId, id);
  } catch {
    return 'failed';
  }
  if (deps.currentUser() !== userId) {
    await deps.discard(temporary).catch(() => undefined);
    return 'account';
  }
  const store = await deps.store();
  let held = false;
  try {
    held = await store.holdDownload(userId, id, () => deps.place(temporary, userId, id));
  } catch {
    await deps.discard(temporary).catch(() => undefined);
    return 'failed';
  }
  if (!held) {
    await deps.discard(temporary).catch(() => undefined);
    return 'gone';
  }
  return 'held';
}

// The DELETE of a move whose file is held. A repeat answers 200 with the first deletedAt, so a
// resend after a lost answer is safe, and so is one after the Admin deleted it meanwhile (D-179).
// A 404 means the server no longer has the photo, as when its event was deleted, so the move
// completes and the person keeps the copy they asked for, as Delete reads the same answer.
async function settleDelete(
  deps: MoveDeps,
  userId: string,
  id: string,
  mediaId: string,
): Promise<MoveResult> {
  const store = await deps.store();
  try {
    await deps.remove(mediaId, userId);
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    const gone = error instanceof ApiError && error.status === 404;
    if (!gone) {
      if (!refusedOn(error)) return 'pending';
      await store.abandonMove(userId, id);
      return 'refused';
    }
  }
  if (await store.finishMove(userId, id)) return 'moved';
  // A status read that the change feed started for this DELETE can land before its answer and finish the
  // move first.
  return (await store.stateOf(userId, id)) === 'local_only' ? 'moved' : 'gone';
}

// The resume of moves a kill or a lost answer left between the download and the DELETE.
// Only the signed-in account's, under its own session (D-160).
export async function resumeMoves(deps: MoveDeps): Promise<void> {
  const userId = deps.currentUser();
  if (userId === null) return;
  const store = await deps.store();
  for (const item of await store.movesInProgress(userId)) {
    if (deps.currentUser() !== userId) return;
    if (item.mediaId === null || inFlight.has(item.id)) continue;
    inFlight.add(item.id);
    try {
      if ((await settleDelete(deps, userId, item.id, item.mediaId)) === 'account') return;
    } finally {
      inFlight.delete(item.id);
    }
  }
}

// My Media's Delete of a processing or published photo (D-160). The row goes only once the server
// answers that the photo is deleted, or that it no longer has it. A refusal keeps it, and with no
// answer the person can try again, which the API answers as the first time (D-179).
export async function deleteUploaded(deps: MoveDeps, item: QueueItem): Promise<DeleteResult> {
  const { userId, id, mediaId } = item;
  if (deps.currentUser() !== userId || mediaId === null) return 'account';
  try {
    await deps.remove(mediaId, userId);
  } catch (error) {
    if (error instanceof AccountChangedError) return 'account';
    const gone = error instanceof ApiError && error.status === 404;
    if (!gone) return refusedOn(error) ? 'refused' : 'failed';
  }
  if (deps.currentUser() !== userId) return 'account';
  await (await deps.store()).remove(userId, id);
  return 'deleted';
}

// My Media's Delete of a photo the queue has not sent (D-160). It goes from the phone first, and
// that is all the person waits for. A photo that got past pre-flight also left an unfinished row on
// the server, which counts toward the account's 50 unfinished uploads and the event's 2,000
// photos, so that row is deleted too, once and without a retry. False when the photo stayed,
// because the runner had started sending it.
export async function deleteUnsent(deps: MoveDeps, item: QueueItem): Promise<boolean> {
  const { userId, id, eventId } = item;
  if (deps.currentUser() !== userId) return false;
  const store = await deps.store();
  const row = (await store.listForEvent(userId, eventId)).find((other) => other.id === id);
  if (!(await store.remove(userId, id))) return false;
  if (row?.mediaId) void deleteUnfinished(deps, store, row, row.mediaId).catch(() => undefined);
  return true;
}

async function deleteUnfinished(
  deps: MoveDeps,
  store: QueueStore,
  row: QueueItem,
  mediaId: string,
): Promise<void> {
  // The same photo added twice shares one server row, and the other copy still needs it.
  const shared = (await store.listForEvent(row.userId, row.eventId)).some(
    (other) =>
      other.mediaId === mediaId ||
      (other.contentHash !== null && other.contentHash === row.contentHash),
  );
  if (shared || deps.currentUser() !== row.userId) return;
  // The account's other phone can have finished this row, and then it is a photo in the album.
  if (await deps.finished(row.eventId, mediaId, row.userId)) return;
  if (deps.currentUser() !== row.userId) return;
  await deps.remove(mediaId, row.userId);
}
