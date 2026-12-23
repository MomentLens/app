import { beforeEach, expect, it, jest } from '@jest/globals';

import { saveOriginalToGallery } from '@/features/capture/gallery';

// The gallery as Android's MediaProvider behaves: a repeated name becomes `name (1).jpg` and so on
// up to 31, and the save after that throws.
const mockGallery: string[] = [];
const mockFiles = new Set<string>();
const mockSave = jest.fn(async (uri: string) => {
  const name = uri
    .split('/')
    .pop()!
    .replace(/\.jpg$/, '');
  for (let n = 0; n < 32; n += 1) {
    const free = n === 0 ? `${name}.jpg` : `${name} (${n}).jpg`;
    if (!mockGallery.includes(free)) {
      mockGallery.push(free);
      return;
    }
  }
  throw new Error('Failed to build unique file');
});
jest.mock('expo-media-library/legacy', () => ({
  requestPermissionsAsync: async () => ({ granted: true }),
  saveToLibraryAsync: (uri: string) => mockSave(uri),
}));
jest.mock('expo-file-system', () => {
  class File {
    uri: string;
    constructor(...parts: string[]) {
      this.uri = parts.join('/');
    }
    get parentDirectory() {
      return { name: this.uri.split('/').at(-2) };
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    async copy(to: File) {
      if (!mockFiles.has(this.uri)) throw new Error('No such file');
      mockFiles.add(to.uri);
    }
    delete() {
      mockFiles.delete(this.uri);
    }
  }
  return { File, Paths: { cache: 'file:///cache' } };
});

const original = (id: string) => `file:///documents/upload-queue/owner/${id}/original.jpg`;

beforeEach(() => {
  mockGallery.length = 0;
  mockFiles.clear();
  mockSave.mockClear();
});

it('saves more photos than Android numbers copies of one name', async () => {
  for (let i = 0; i < 100; i += 1) {
    mockFiles.add(original(`capture-${i}`));
    await saveOriginalToGallery(original(`capture-${i}`));
  }
  expect(mockGallery).toHaveLength(100);
  expect(new Set(mockGallery).size).toBe(100);
});

it('keeps the original and leaves no copy behind, even when the save fails', async () => {
  mockFiles.add(original('one'));
  mockSave.mockRejectedValueOnce(new Error('No space'));
  await expect(saveOriginalToGallery(original('one'))).rejects.toThrow('No space');
  expect([...mockFiles]).toEqual([original('one')]);
});
