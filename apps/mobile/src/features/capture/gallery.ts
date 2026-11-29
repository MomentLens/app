import { requestPermissionsAsync, saveToLibraryAsync } from 'expo-media-library/legacy';

export async function galleryPermission(): Promise<boolean> {
  return (await requestPermissionsAsync(true, ['photo'])).granted;
}
// Keep the original camera bytes. Upload preparation happens after this save (D-90).
export async function saveOriginalToGallery(uri: string): Promise<void> {
  await saveToLibraryAsync(uri);
}
// S-28's Save puts the file the serving endpoint signed into the gallery, from the cache copy the
// download wrote (D-184). expo-media-library stays behind this module.
export async function saveDownloadToGallery(uri: string): Promise<void> {
  await saveToLibraryAsync(uri);
}
