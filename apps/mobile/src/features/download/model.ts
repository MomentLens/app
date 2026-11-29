import {
  MAX_MEDIA_IMAGES_BATCH,
  type MediaImage,
  type MembershipRole,
} from '@momentlens/shared-types';

import { ApiError } from '@/lib/api';
import { byPlatform } from '@/lib/copy';

import type { SaveResult } from './save';

// S-28's decisions with no React in them, so tests reach them directly
// (spec §4.15, D-184).

// The most photos one save takes: the serving endpoint's batch (D-148, D-184).
export const SAVE_LIMIT = MAX_MEDIA_IMAGES_BATCH;
export const SAVE_LIMIT_MESSAGE = 'You can save up to 50 at a time.';

// A Photographer already holds the originals they uploaded, so they get neither Save nor Share
// (spec §4.10, spec §4.15). Every other active role does.
export function canSaveShare(role: MembershipRole): boolean {
  return role !== 'photographer';
}

// A tap on a tile while selecting: a photo that is selected comes out, and one that is not goes in
// unless the selection already holds the cap, in which case nothing changes and the screen says
// why (D-184).
export function addToSelection(
  ids: readonly string[],
  id: string,
): { ids: string[]; refused: boolean } {
  if (ids.includes(id)) return { ids: ids.filter((candidate) => candidate !== id), refused: false };
  if (ids.length >= SAVE_LIMIT) return { ids: [...ids], refused: true };
  return { ids: [...ids, id], refused: false };
}

// Select All: every loaded photo that is not selected yet, up to the cap.
export function selectAllOf(ids: readonly string[], available: readonly string[]): string[] {
  const next = [...ids];
  for (const id of available) {
    if (next.length >= SAVE_LIMIT) break;
    if (!next.includes(id)) next.push(id);
  }
  return next;
}

// The selection after the album changes: a photo deleted here or by someone else leaves it
// (D-148). The same array comes back when nothing left, so the store writes nothing.
export function keepAvailable(ids: readonly string[], available: ReadonlySet<string>): string[] {
  const kept = ids.filter((id) => available.has(id));
  return kept.length === ids.length ? (ids as string[]) : kept;
}

// The extension the presigned URL's path names, so the cached file keeps the served format.
export function extensionOf(url: string): string {
  const match = /\.([a-zA-Z0-9]{1,8})$/.exec(url.split('?')[0] ?? '');
  return match?.[1] ?? 'jpg';
}

// The selection bar's count, as iOS writes it (D-124). Android shows the count in the bar's title.
export function photoCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'Photo' : 'Photos'}`;
}

// One photo's signed file from the serving endpoint's answer. The map is keyed by media id, and a
// uuid's two spellings name the same row (arch §1).
export function imageFor(
  images: Readonly<Record<string, MediaImage>>,
  mediaId: string,
): MediaImage | undefined {
  const found = images[mediaId];
  if (found) return found;
  const key = Object.keys(images).find(
    (candidate) => candidate.toLowerCase() === mediaId.toLowerCase(),
  );
  return key === undefined ? undefined : images[key];
}

// A 403 or 404 says the caller lost the event: removed, blocked, or the event deleted (D-118,
// D-148). Nothing else on signing means that, so nothing else rechecks the event.
export function refusedByServer(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 404);
}

// The words after a save that finished: how many were saved, then why any were not.
export function saveSummary(result: Extract<SaveResult, { status: 'done' }>): {
  title: string;
  detail?: string;
} {
  const { saved, skipped, failed } = result;
  const lines: string[] = [];
  if (skipped > 0) {
    lines.push(
      `${skipped} ${skipped === 1 ? 'photo is' : 'photos are'} no longer in the album and ${skipped === 1 ? 'was' : 'were'} skipped.`,
    );
  }
  if (failed.length > 0) {
    lines.push(
      `${failed.length} ${failed.length === 1 ? 'photo' : 'photos'} could not be saved. Check your connection and try again.`,
    );
  }
  const title =
    saved === 0
      ? byPlatform('Nothing Saved', 'Nothing saved')
      : `Saved ${photoCountLabel(saved).toLowerCase()} to your gallery`;
  return lines.length > 0 ? { title, detail: lines.join('\n\n') } : { title };
}
