import { File, Paths } from 'expo-file-system';
import { requestPermissionsAsync, saveToLibraryAsync } from 'expo-media-library/legacy';

export async function galleryPermission(): Promise<boolean> {
  return (await requestPermissionsAsync(true, ['photo'])).granted;
}
// Keep the original camera bytes. Upload preparation happens after this save (D-90).
//
// The gallery takes the file's name, and every capture is kept as `<capture id>/original.jpg`.
// Android numbers a repeated name up to `original (31).jpg` and then refuses the next one, so after
// 32 photos every capture failed to save and never joined the upload queue. The capture's id makes
// the name its own.
export async function saveOriginalToGallery(uri: string): Promise<void> {
  const original = new File(uri);
  const named = new File(Paths.cache, `MomentLens_${original.parentDirectory.name}.jpg`);
  await original.copy(named, { overwrite: true });
  try {
    await saveToLibraryAsync(named.uri);
  } finally {
    try {
      if (named.exists) named.delete();
    } catch {
      /* The OS clears the cache. */
    }
  }
}
// S-28's Save puts the file the serving endpoint signed into the gallery, from the cache copy the
// download wrote (D-184). expo-media-library stays behind this module.
export async function saveDownloadToGallery(uri: string): Promise<void> {
  await saveToLibraryAsync(uri);
}
