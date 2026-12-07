import type { PresignedImage } from '@momentlens/shared-types';
import type { ImageSource } from 'expo-image';

import { catalogFlag } from '@/lib/catalog-flag';

// The screen catalog's picture map, in development and bench builds only. The condition is written
// out here rather than imported, because Metro folds it to `false` in a release build only when it
// sees it in this file, and then leaves the catalog out of the bundle (D-198).
const catalogPictures: typeof import('@/features/catalog/pictures') | null =
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- an import cannot be left out of a release bundle
  __DEV__ || process.env.EXPO_PUBLIC_BENCH === '1' ? require('@/features/catalog/pictures') : null;

// The expo-image source for a presigned image. It caches under the key the API returned and never
// under the URL, which changes on every request and lives one hour (arch §3, root invariant 2).
//
// In the screen catalog a fixture's URL names a bundled picture, and the source is that bundled
// module, so no request leaves the phone and no disk cache entry is made (D-198).
export type PresignedSource = ImageSource | number;

export function presignedSource(image: PresignedImage): PresignedSource {
  if (catalogFlag.active && catalogPictures) {
    const picture = catalogPictures.pictureFor(image.url);
    if (picture !== null) return picture;
  }
  return { uri: image.url, cacheKey: image.cacheKey };
}
