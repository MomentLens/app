import { describe, expect, it, jest } from '@jest/globals';

const mockClearMemoryCache = jest.fn(() => Promise.resolve(true));
const mockClearDiskCache = jest.fn(() => Promise.resolve(true));

jest.mock('expo-image', () => ({
  Image: {
    clearMemoryCache: mockClearMemoryCache,
    clearDiskCache: mockClearDiskCache,
  },
}));

// The size of each folder, whatever is inside it.
let mockSizes: Record<string, number> = {};
jest.mock('expo-file-system', () => ({
  Directory: class {
    exists = true;
    size: number;
    constructor(...parts: string[]) {
      this.size = mockSizes[parts.join('/')] ?? 0;
    }
  },
  File: class {},
  Paths: { cache: 'cache', document: 'documents' },
}));

describe('storage measurement & cache clear (S-29)', () => {
  function loadStorage() {
    let mod: typeof import('@/features/settings/storage');
    jest.isolateModules(() => {
      mod = jest.requireActual('@/features/settings/storage');
    });
    return mod!;
  }

  it('formats byte counts cleanly', () => {
    const { formatBytes } = loadStorage();
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024 * 4)).toBe('4 KB');
    expect(formatBytes(1024 * 1024 * 86)).toBe('86 MB');
    expect(formatBytes(1024 * 1024 * 1024 * 1.5)).toBe('1.5 GB');
  });

  it('sums cache and local queue/Local Only files without binary app size', async () => {
    const { measureStorage } = loadStorage();
    const fakeTree = (bytes: number | null) => ({
      exists: bytes !== null,
      size: bytes,
      list: () => [],
    });

    const result = await measureStorage('user-a', {
      cacheDir: () => fakeTree(86_000_000) as never,
      localDir: () => fakeTree(312_000_000) as never,
    });
    expect(result).toEqual({
      imageCacheBytes: 86_000_000,
      localFilesBytes: 312_000_000,
      totalBytes: 398_000_000,
    });

    const missing = await measureStorage('user-a', {
      cacheDir: () => fakeTree(null) as never,
      localDir: () => fakeTree(null) as never,
    });
    expect(missing).toEqual({
      imageCacheBytes: 0,
      localFilesBytes: 0,
      totalBytes: 0,
    });
  });

  it('counts only the image cache and the signed-in account’s own photos', async () => {
    mockSizes = {
      cache: 900,
      'cache/com.hackemist.SDImageCache/default': 40,
      'documents/upload-queue': 700,
      'documents/upload-queue/user-a': 5,
    };
    const { measureStorage } = loadStorage();
    expect(await measureStorage('user-a')).toEqual({
      imageCacheBytes: 40,
      localFilesBytes: 5,
      totalBytes: 45,
    });
    expect((await measureStorage(null)).localFilesBytes).toBe(0);
  });

  it('clears expo-image memory and disk caches', async () => {
    mockClearMemoryCache.mockClear();
    mockClearDiskCache.mockClear();
    const { clearImageCache } = loadStorage();
    await clearImageCache();
    expect(mockClearMemoryCache).toHaveBeenCalledTimes(1);
    expect(mockClearDiskCache).toHaveBeenCalledTimes(1);
  });
});
