import { describe, expect, it } from '@jest/globals';
import type { MediaImage } from '@momentlens/shared-types';
import {
  canMove,
  deleteKind,
  deleteWarning,
  mediaRows,
  mediaSections,
  remoteImage,
  tileStatus,
  viewerSource,
} from '@/features/my-media/sections';
import type { QueueItem } from '@/features/upload-queue/types';
import type { CaptureDraft } from '@/features/capture/capture-store';

const schedule = [
  { id: 'old', name: 'Mehndi', startsAt: '2026-10-03T12:00:00Z', endsAt: '2026-10-03T14:00:00Z' },
  { id: 'live', name: 'Nikah', startsAt: '2026-10-05T12:00:00Z', endsAt: '2026-10-05T14:00:00Z' },
  {
    id: 'future',
    name: 'Walima',
    startsAt: '2026-10-06T12:00:00Z',
    endsAt: '2026-10-06T14:00:00Z',
  },
];
const now = new Date('2026-10-05T13:00:00Z');
const item = (subEventId: string) =>
  ({ id: subEventId, subEventId, state: 'queued', createdAt: 1 }) as QueueItem;

describe('My Media sections', () => {
  it('shows Public drafts in their capture section and preserves Local Only badges', () => {
    const draft = {
      ...item('live'),
      state: 'capture_draft',
      galleryState: 'uncertain',
    } as CaptureDraft;
    expect(mediaSections(schedule, [draft], now)[0]?.items).toEqual([draft]);
    expect(tileStatus(draft)).toMatchObject({ kind: 'reason' });
    expect(deleteKind({ ...draft, galleryState: 'saving' })).toBeNull();
    expect(tileStatus({ ...item('live'), state: 'local_only' }).kind).toBe('phone');
  });
  it('omits an Upcoming sub-event with no items', () => {
    expect(mediaSections(schedule, [], now).map((s) => s.key)).toEqual(['live', 'old']);
  });
  it('keeps a future section holding items after a schedule edit', () => {
    const sections = mediaSections(schedule, [item('future')], now);
    expect(sections[0]).toMatchObject({ key: 'future', number: 3, canAdd: false });
  });
  it('puts items with a deleted sub-event in the last section with Delete only', () => {
    const sections = mediaSections(schedule, [item('removed')], now);
    expect(sections[sections.length - 1]).toMatchObject({
      key: 'removed',
      name: 'Removed sub-event',
      canAdd: false,
    });
  });
  it('keeps the queue order inside a section', () => {
    const rows = ['a', 'b', 'c'].map((id) => ({ ...item('live'), id }));
    expect(mediaSections(schedule, rows, now)[0]!.items.map((row) => row.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });
  // D-145 kept Delete to the phone's copy of a photo the queue had not sent. S-30 deletes every
  // photo of the account: on the phone until it uploads, through DELETE after (D-160).
  const at = (state: QueueItem['state'], fields: Partial<QueueItem> = {}) =>
    ({
      ...item('live'),
      state,
      photoPath: 'A/x/source.jpg',
      mediaId: null,
      ...fields,
    }) as QueueItem;
  const published = at('published', { photoPath: null, mediaId: 'm1' });
  const moving = at('published', { photoPath: 'A/x/moved.jpg', mediaId: 'm1' });
  it('deletes on the phone until a photo uploads, and through the API after (D-160)', () => {
    expect(deleteKind(at('queued'))).toBe('local');
    expect(deleteKind(at('waiting_verification'))).toBe('local');
    expect(deleteKind(at('stopped', { stoppedReason: 'event_full' }))).toBe('local');
    expect(deleteKind(at('local_only'))).toBe('local');
    expect(deleteKind(at('uploaded', { photoPath: null, mediaId: 'm1' }))).toBe('remote');
    expect(deleteKind(published)).toBe('remote');
  });
  it('offers no Delete while a photo uploads or moves', () => {
    expect(deleteKind(at('uploading'))).toBeNull();
    expect(deleteKind(moving)).toBeNull();
  });
  it('moves a photo the queue has not sent, a draft and a published photo (D-160)', () => {
    for (const state of ['queued', 'waiting_album', 'waiting_verification'] as const)
      expect(canMove(at(state), false)).toBe(true);
    expect(canMove(at('stopped', { stoppedReason: 'event_full' }), false)).toBe(true);
    expect(canMove(published, false)).toBe(true);
    const draft = {
      ...item('live'),
      state: 'capture_draft',
      galleryState: 'failed',
    } as CaptureDraft;
    expect(canMove(draft, false)).toBe(true);
  });
  it('refuses a move while uploading, processing, saving, moving, local or removed', () => {
    expect(canMove(at('uploading'), false)).toBe(false);
    expect(canMove(at('uploaded', { photoPath: null, mediaId: 'm1' }), false)).toBe(false);
    expect(canMove(at('local_only'), false)).toBe(false);
    expect(canMove(moving, false)).toBe(false);
    expect(
      canMove(at('stopped', { photoPath: null, stoppedReason: 'invalid_request' }), false),
    ).toBe(false);
    const saving = {
      ...item('live'),
      state: 'capture_draft',
      galleryState: 'saving',
    } as CaptureDraft;
    expect(canMove(saving, false)).toBe(false);
    expect(canMove(at('queued'), true)).toBe(false);
    expect(canMove(published, true)).toBe(false);
  });
  it('shows a move in progress as moving, with no badge for published', () => {
    expect(tileStatus(moving)).toEqual({ kind: 'spinner', label: 'Moving to this phone' });
  });
  it('opens a file on the phone directly and a processing photo as its thumbnail', () => {
    const local = {
      ...at('local_only'),
      photoUri: 'file:///p.jpg',
      thumbnailUri: 'file:///t.webp',
    };
    expect(viewerSource(local)).toEqual({ kind: 'local', uri: 'file:///p.jpg' });
    const processing = {
      ...at('uploaded', { photoPath: null, mediaId: 'm1' }),
      photoUri: null,
      thumbnailUri: 'file:///t.webp',
    };
    expect(viewerSource(processing)).toEqual({ kind: 'processing', uri: 'file:///t.webp' });
  });
  it('opens a published photo only through the endpoint, under its cache key, never the media id', () => {
    const served = { ...published, photoUri: null, thumbnailUri: 'file:///t.webp' };
    expect(viewerSource(served)).toEqual({
      kind: 'remote',
      mediaId: 'm1',
      placeholder: 'file:///t.webp',
    });
    const image = {
      url: 'https://r2.example.test/k?sig=1',
      cacheKey: 'k#v4',
      isOwnVariant: false,
    } as MediaImage;
    expect(remoteImage(image)).toEqual({ uri: image.url, cacheKey: 'k#v4' });
  });
  it('uses schedule order for numerals while displaying newest first', () => {
    expect(mediaSections(schedule, [], now).map((s) => s.number)).toEqual([2, 1]);
  });
  it('shows the reason instead of a badge for a stopped item', () => {
    expect(tileStatus({ ...item('live'), state: 'stopped', stoppedReason: 'event_full' })).toEqual({
      kind: 'reason',
      label: 'This event is full',
    });
    expect(tileStatus({ ...item('live'), state: 'uploaded' }).kind).toBe('spinner');
    // Being sent and being processed never look the same.
    expect(tileStatus({ ...item('live'), state: 'uploading' }, 40)).toEqual({
      kind: 'percent',
      label: 'Uploading, 40%',
    });
    expect(tileStatus({ ...item('live'), state: 'uploading' }).kind).toBe('spinner');
    expect(tileStatus({ ...item('live'), state: 'uploaded' }, 100).label).toBe('Processing');
    expect(tileStatus({ ...item('live'), state: 'published' }).kind).toBe('check');
  });
  it('starts the list with its own top row so no section header sits at the list origin', () => {
    const rows = mediaRows(mediaSections(schedule, [item('live')], now));
    expect(rows.map((row) => row.type)).toEqual(['top', 'header', 'photos', 'header', 'empty']);
    expect(mediaRows(null).map((row) => row.type)).toEqual(['top', 'notice']);
    expect(mediaRows([]).map((row) => row.type)).toEqual(['top', 'notice']);
  });
  it('says what the delete leaves behind for each gallery state', () => {
    const draft = (galleryState: CaptureDraft['galleryState']) =>
      ({ ...item('live'), state: 'capture_draft', galleryState }) as CaptureDraft;
    const onlyCopy = 'This photo is not in your gallery yet. Deleting removes the only copy.';
    const stays = 'This removes the local copy. The photo in your gallery stays.';
    expect(deleteWarning(draft('pending'))).toBe(onlyCopy);
    expect(deleteWarning(draft('failed'))).toBe(onlyCopy);
    expect(deleteWarning(draft('uncertain'))).toBe(
      'A gallery save did not finish, so a copy may or may not be in your gallery. Deleting removes the copy on this phone.',
    );
    expect(deleteWarning(draft('saved'))).toBe(stays);
    expect(deleteWarning(item('live'))).toBe(stays);
    expect(deleteWarning({ ...item('live'), state: 'local_only' })).toBe(
      'This removes it from MomentLens on this phone and cannot be undone. A photo taken in Local Only has no other copy.',
    );
  });
});
