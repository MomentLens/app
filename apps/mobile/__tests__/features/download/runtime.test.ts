import { expect, it, jest } from '@jest/globals';

import { downloadDeps } from '@/features/download/runtime';

// Save and Share can run on one photo at once from the single photo view, and each deletes its
// cache file when it ends (D-184). Two downloads of one photo must land in two files, or the first
// to finish deletes the file the other is still saving or sharing.

const mockDownloaded: string[] = [];

jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(directory: string, name?: string) {
      this.uri = name === undefined ? directory : `${directory}/${name}`;
    }
    get exists() {
      return false;
    }
    delete() {}
    static async downloadFileAsync(_url: string, target: MockFile) {
      mockDownloaded.push(target.uri);
      return target;
    }
  }
  return { File: MockFile, Paths: { cache: 'file:///cache' } };
});
jest.mock('expo-network', () => ({ getNetworkStateAsync: async () => ({}) }));
jest.mock('expo-sharing', () => ({}));
jest.mock('@/features/capture/gallery', () => ({
  galleryPermission: async () => true,
  saveDownloadToGallery: async () => undefined,
}));
jest.mock('@/features/event-shell/use-event', () => ({ recheckEvent: () => undefined }));
jest.mock('@/lib/api', () => ({ getMediaImages: async () => ({ images: {} }) }));
jest.mock('@/lib/query-client', () => ({ isOnline: () => true }));
jest.mock('@/stores/auth', () => ({ useAuthStore: { getState: () => ({ userId: 'user-1' }) } }));

it('gives two downloads of one photo two cache files', async () => {
  const url = 'https://r2.example.test/a/public_v1.jpg?sig=1';
  const first = await downloadDeps.download(url, 'user-1', 'a');
  const second = await downloadDeps.download(url, 'user-1', 'a');
  expect(first).not.toBe(second);
  expect(mockDownloaded).toEqual([first, second]);
  expect(first).toMatch(/^file:\/\/\/cache\/download-user-1-a-.+\.jpg$/);
});
