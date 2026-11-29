import { Directory, Paths } from 'expo-file-system';
import { Image } from 'expo-image';

export interface StorageBreakdown {
  imageCacheBytes: number;
  localFilesBytes: number;
  totalBytes: number;
}

export interface StorageDirs {
  cacheDir: () => Directory;
  localDir: () => Directory;
}

const defaultDirs: StorageDirs = {
  cacheDir: () => new Directory(Paths.cache),
  localDir: () => new Directory(Paths.document, 'upload-queue'),
};

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  const gb = bytes / (1024 * 1024 * 1024);
  return `${gb.toFixed(1).replace(/\.0$/, '')} GB`;
}

async function directoryBytes(directory: Directory): Promise<number> {
  try {
    if (!directory.exists) return 0;
    if (typeof directory.size === 'number' && Number.isFinite(directory.size)) {
      return directory.size;
    }
    let total = 0;
    const pending: Directory[] = [directory];
    let visited = 0;
    while (pending.length > 0) {
      const current = pending.pop()!;
      for (const entry of current.list()) {
        if (entry instanceof Directory) {
          pending.push(entry);
        } else {
          total += entry.size ?? 0;
        }
      }
      if (++visited % 50 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    return total;
  } catch {
    return 0;
  }
}

// Measures image cache (Paths.cache) and Local Only & upload queue files (Paths.document/upload-queue).
// Binary app size is intentionally omitted per D-183.
export async function measureStorage(dirs: StorageDirs = defaultDirs): Promise<StorageBreakdown> {
  const [imageCacheBytes, localFilesBytes] = await Promise.all([
    directoryBytes(dirs.cacheDir()),
    directoryBytes(dirs.localDir()),
  ]);
  return {
    imageCacheBytes,
    localFilesBytes,
    totalBytes: imageCacheBytes + localFilesBytes,
  };
}

export async function clearImageCache(): Promise<void> {
  await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
}
