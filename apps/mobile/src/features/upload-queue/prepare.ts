import { randomUUID } from 'expo-crypto';
import { File } from 'expo-file-system';

import { encodeUploadJpeg } from '@/lib/upload-jpeg';

import type { QueueFiles } from './store';

export interface PreparedUpload {
  photoPath: string;
  contentHash: string;
}

// Stage 1, the same for every role (spec §4.8.1, D-58). encodeUploadJpeg draws the photo upright
// with no EXIF and shrinks only an edge past 4096px (D-99, D-146). The result goes to a file in the
// photo's own queue folder, and the hash is taken over the bytes of that file, which are the bytes
// the PUT sends (root invariant 7). The caller stores both in one write before anything is sent, so
// Stage 1 never runs twice for a photo.
//
// Each call writes a name of its own. The runner stops waiting after a minute, but it cannot stop
// the native work, and a slow first attempt that wrote over the file a retry was sending would
// break invariant 7. The launch sweep has finished before the runner's first write, so it never
// deletes a file in progress, and it deletes one that a kill left half written.
export async function prepareUpload(
  sourcePath: string,
  files: Pick<QueueFiles, 'uri'>,
): Promise<PreparedUpload> {
  const photoPath = `${sourcePath.slice(0, sourcePath.lastIndexOf('/'))}/upload-${randomUUID()}.jpg`;
  const cached = new File((await encodeUploadJpeg(files.uri(sourcePath))).uri);
  const target = new File(files.uri(photoPath));
  try {
    await cached.copy(target, { overwrite: true });
    // Native code reads and hashes the file, so its megabytes never enter JavaScript. The answer is
    // 64 lower-case hex characters on both platforms, which is what ContentHash takes.
    return { photoPath, contentHash: await target.digest('SHA-256') };
  } catch (error) {
    try {
      if (target.exists) target.delete();
    } catch {
      /* The launch sweep retries. */
    }
    throw error;
  } finally {
    try {
      if (cached.exists) cached.delete();
    } catch {
      /* The OS clears cache files. */
    }
  }
}
