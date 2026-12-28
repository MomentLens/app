import type { MediaImage, PresignedImage } from '@momentlens/shared-types';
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

// The small blurry picture expo-image draws until the photo itself loads (S-55, D-191). The hash
// comes with the signed image and describes the same version, so take both from one MediaImage:
// under Do Not Publish another version's hash has another version's faces in it (D-57).
//
// Undefined when there is no hash, which leaves the view's own background showing. Pass the same
// `placeholderContentFit` as `contentFit` beside it, because the default shrinks a placeholder.
export function thumbhashPlaceholder(image: MediaImage | undefined): ImageSource | undefined {
  return image?.thumbhash ? { thumbhash: image.thumbhash } : undefined;
}
