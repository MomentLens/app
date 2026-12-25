import type { MediaImage, SubEvent } from '@momentlens/shared-types';
import { presignedSource, type PresignedSource } from '@/lib/images';
import type { QueueItem, StoppedReason } from '@/features/upload-queue/types';
import type { CaptureDraft } from '@/features/capture/capture-store';

export type MyMediaItem = QueueItem | CaptureDraft;

type SectionEvent = Pick<SubEvent, 'id' | 'name' | 'startsAt' | 'endsAt'>;
export interface MediaSection {
  key: string;
  name: string;
  number: number | null;
  subEvent: SectionEvent | null;
  items: MyMediaItem[];
  canAdd: boolean;
}
export function mediaSections(
  schedule: readonly SectionEvent[],
  rows: readonly MyMediaItem[],
  now: Date,
): MediaSection[] {
  const byId = new Map<string, MyMediaItem[]>();
  for (const item of rows) {
    const list = byId.get(item.subEventId);
    if (list) list.push(item);
    else byId.set(item.subEventId, [item]);
  }
  const sections = schedule
    .flatMap((subEvent, index) => {
      const items = byId.get(subEvent.id) ?? [];
      const started = Date.parse(subEvent.startsAt) <= now.getTime();
      return started || items.length
        ? [
            {
              key: subEvent.id,
              name: subEvent.name,
              number: index + 1,
              subEvent,
              items,
              canAdd: started,
            },
          ]
        : [];
    })
    .sort(
      (a, b) =>
        Date.parse(b.subEvent.startsAt) - Date.parse(a.subEvent.startsAt) ||
        b.key.localeCompare(a.key),
    );
  const known = new Set(schedule.map((sub) => sub.id));
  const removed = rows.filter((item) => !known.has(item.subEventId));
  const result: MediaSection[] = sections;
  if (removed.length)
    result.push({
      key: 'removed',
      name: 'Removed sub-event',
      number: null,
      subEvent: null,
      items: removed,
      canAdd: false,
    });
  return result;
}
const REASONS: Record<StoppedReason, string> = {
  event_full: 'This event is full',
  too_many_unfinished: 'Too many unfinished uploads',
  sub_event_missing: 'This sub-event was removed',
  invalid_request: 'This photo could not be uploaded',
  not_uploader: 'This photo belongs to another account',
  not_member: 'Your access was removed',
  not_found: 'This event is no longer available',
};
// `percent` is how much of the photo has been sent, while it is being sent. It takes the spinner's
// place, so a photo on its way out reads differently from one the server is still working on.
export function tileStatus(
  item: MyMediaItem,
  percent?: number,
): {
  kind: 'clock' | 'spinner' | 'percent' | 'check' | 'phone' | 'reason';
  label: string;
} {
  switch (item.state) {
    case 'capture_draft':
      return {
        kind: 'reason',
        label:
          item.galleryState === 'saving'
            ? 'Saving to gallery'
            : item.galleryState === 'saved'
              ? 'Ready to queue. Hold to retry.'
              : item.galleryState === 'uncertain'
                ? 'Gallery save interrupted. Hold to retry.'
                : 'Gallery save needed. Hold to retry.',
      };
    case 'stopped':
      return { kind: 'reason', label: REASONS[item.stoppedReason ?? 'invalid_request'] };
    case 'uploaded':
      return { kind: 'spinner', label: 'Processing' };
    case 'uploading':
      return percent === undefined
        ? { kind: 'spinner', label: 'Uploading' }
        : { kind: 'percent', label: `Uploading, ${percent}%` };
    case 'published':
      return moving(item)
        ? { kind: 'spinner', label: 'Moving to this phone' }
        : { kind: 'check', label: 'Published' };
    case 'local_only':
      return { kind: 'phone', label: 'Local only' };
    case 'waiting_album':
      return { kind: 'clock', label: 'Waiting for the album to open' };
    case 'waiting_verification':
      return { kind: 'clock', label: 'Waiting for check-in' };
    default:
      return { kind: 'clock', label: 'Queued' };
  }
}
// A published photo holding its downloaded file: a move to Local Only waiting on its DELETE (D-160).
function moving(item: MyMediaItem): boolean {
  return item.state === 'published' && Boolean(item.photoPath);
}
// How My Media deletes a photo (D-160): on the phone until it uploads, and through
// DELETE /media/{mediaId} after. Never while it uploads, since S-11 may already have sent it and
// the photo could still publish, and never while a move to Local Only waits on its DELETE.
export function deleteKind(item: MyMediaItem): 'local' | 'remote' | null {
  if (item.state === 'capture_draft') return item.galleryState === 'saving' ? null : 'local';
  if (item.state === 'uploading' || moving(item)) return null;
  if (item.state === 'uploaded' || item.state === 'published')
    return item.mediaId === null ? null : 'remote';
  return 'local';
}
// Move to Local Only, wherever local Delete is offered outside "Removed sub-event", and for a
// published photo. Never while it uploads or processes, and never without a file to keep (D-160).
export function canMove(item: MyMediaItem, removed: boolean): boolean {
  if (removed) return false;
  switch (item.state) {
    case 'capture_draft':
      return item.galleryState !== 'saving';
    case 'queued':
    case 'waiting_album':
    case 'waiting_verification':
    case 'stopped':
      return item.photoPath !== null;
    case 'published':
      return item.photoPath === null && item.mediaId !== null;
    default:
      return false;
  }
}
// What the viewer shows (D-160). A file on the phone opens directly. A photo still processing shows
// its 300px thumbnail. A published photo opens only through the image-serving endpoint, so the
// viewer never draws a file the server did not choose for this account (root invariant 3).
export type ViewerSource =
  | { kind: 'local'; uri: string }
  | { kind: 'processing'; uri: string }
  | { kind: 'remote'; mediaId: string; placeholder: string };
export function viewerSource(item: MyMediaItem): ViewerSource {
  if (item.state === 'published' && item.photoUri === null && item.mediaId !== null)
    return { kind: 'remote', mediaId: item.mediaId, placeholder: item.thumbnailUri };
  if (item.state === 'uploaded') return { kind: 'processing', uri: item.thumbnailUri };
  return { kind: 'local', uri: item.photoUri ?? item.thumbnailUri };
}
// The served file, cached under the endpoint's key, the object key plus variant_version, never the
// rotating URL or the media id (root invariant 2, D-86).
export function remoteImage(image: MediaImage): PresignedSource {
  return presignedSource(image);
}
// What the delete dialog says the phone's copy leaves behind. A draft that never reached the
// gallery, or whose save did not finish, may have no other copy.
export function deleteWarning(item: MyMediaItem): string {
  if (item.state === 'local_only')
    return 'This removes it from MomentLens on this phone and cannot be undone. A photo taken in Local Only has no other copy.';
  if (item.state === 'capture_draft') {
    if (item.galleryState === 'pending' || item.galleryState === 'failed')
      return 'This photo is not in your gallery yet. Deleting removes the only copy.';
    if (item.galleryState === 'uncertain')
      return 'A gallery save did not finish, so a copy may or may not be in your gallery. Deleting removes the copy on this phone.';
  }
  return 'This removes the local copy. The photo in your gallery stays.';
}
export type MediaListItem =
  | { type: 'top'; key: 'top' }
  | { type: 'notice'; key: 'notice' }
  | { type: 'header'; key: string; section: MediaSection }
  | { type: 'photos'; key: string; items: MyMediaItem[]; removed: boolean }
  | { type: 'empty'; key: string };
// The title, banners and lines above the sections are the list's first row, and the loading,
// error or empty notice stands in for the sections. FlashList 2.3 places sticky headers by an
// offset that starts at its first row, so with a ListHeaderComponent above that row the first
// section header stuck over the title before anything scrolled.
export function mediaRows(sections: readonly MediaSection[] | null): MediaListItem[] {
  const rows = sections ? mediaListItems(sections) : [];
  return [
    { type: 'top', key: 'top' },
    ...(rows.length ? rows : [{ type: 'notice' as const, key: 'notice' as const }]),
  ];
}
export function mediaListItems(sections: readonly MediaSection[]): MediaListItem[] {
  return sections.flatMap((section) => {
    const list: MediaListItem[] = [{ type: 'header', key: `header/${section.key}`, section }];
    if (!section.items.length) list.push({ type: 'empty', key: `empty/${section.key}` });
    for (let i = 0; i < section.items.length; i += 3) {
      list.push({
        type: 'photos',
        key: `photos/${section.key}/${section.items[i]!.id}`,
        items: section.items.slice(i, i + 3),
        removed: section.subEvent === null,
      });
    }
    return list;
  });
}
