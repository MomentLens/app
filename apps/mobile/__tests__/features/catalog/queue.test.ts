import { expect, it, jest } from '@jest/globals';

import { CATALOG_ENTRIES } from '@/features/catalog/entries';
import { catalogQueue } from '@/features/catalog/queue';
import { setCatalogSession, type CatalogSession } from '@/features/catalog/state';
import { IDS } from '@/features/catalog/world';

jest.mock('react-native', () => ({
  Image: { resolveAssetSource: () => ({ uri: 'asset:/catalog/photo.jpg' }) },
}));

const on = (state: CatalogSession['state']) =>
  setCatalogSession({
    state,
    role: 'guest',
    theme: 'light',
    auth: 'signedIn',
    consentRequired: false,
    unavailable: false,
  });

it('shows a photo in each state a person can meet, and only when the screen is loaded', () => {
  on('loaded');
  const photos = catalogQueue(IDS.me, IDS.event);
  expect(new Set(photos.map((photo) => photo.state))).toEqual(
    new Set([
      'published',
      'uploaded',
      'uploading',
      'queued',
      'waiting_verification',
      'waiting_album',
      'stopped',
      'local_only',
    ]),
  );
  expect(new Set(photos.map((photo) => photo.id)).size).toBe(photos.length);
  // What the queue itself keeps: a photo the server has holds no original on the phone.
  for (const photo of photos) {
    const sent = ['published', 'uploaded'].includes(photo.state);
    expect(photo.photoPath === null).toBe(sent);
    expect(photo.mediaId !== null).toBe(sent);
  }
  for (const state of ['loading', 'empty', 'error'] as const) {
    on(state);
    expect(catalogQueue(IDS.me, IDS.event)).toEqual([]);
  }
});

it("holds the photo the catalog's own link to a My Media photo opens", () => {
  on('loaded');
  const entry = CATALOG_ENTRIES.find((one) => one.screen === 'my-media-item');
  const ids = catalogQueue(IDS.me, IDS.event).map((photo) => photo.id);
  expect(ids.some((id) => entry?.href.includes(`/${id}`))).toBe(true);
});
