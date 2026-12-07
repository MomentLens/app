// The catalog's bundled pictures (D-198): abstract shapes generated for the catalog, with no
// face and no real photo in any of them. Each `-blurred` copy has a pixelated patch, standing in
// for the variant another viewer gets under Do Not Publish.
//
// A fixture names a picture in its presigned URL, `https://catalog.invalid/<picture>/<key>`.
// `.invalid` is reserved and never resolves (RFC 2606), so a URL that slipped past this map could
// reach no host (root invariant 3).

export const CATALOG_HOST = 'catalog.invalid';

const PICTURES = {
  'photo-1': require('../../../assets/catalog/photo-1.jpg'),
  'photo-2': require('../../../assets/catalog/photo-2.jpg'),
  'photo-3': require('../../../assets/catalog/photo-3.jpg'),
  'photo-4': require('../../../assets/catalog/photo-4.jpg'),
  'photo-5': require('../../../assets/catalog/photo-5.jpg'),
  'photo-6': require('../../../assets/catalog/photo-6.jpg'),
  'photo-7': require('../../../assets/catalog/photo-7.jpg'),
  'photo-8': require('../../../assets/catalog/photo-8.jpg'),
  'photo-1-blurred': require('../../../assets/catalog/photo-1-blurred.jpg'),
  'photo-2-blurred': require('../../../assets/catalog/photo-2-blurred.jpg'),
  'photo-3-blurred': require('../../../assets/catalog/photo-3-blurred.jpg'),
  'photo-4-blurred': require('../../../assets/catalog/photo-4-blurred.jpg'),
  'photo-5-blurred': require('../../../assets/catalog/photo-5-blurred.jpg'),
  'photo-6-blurred': require('../../../assets/catalog/photo-6-blurred.jpg'),
  'photo-7-blurred': require('../../../assets/catalog/photo-7-blurred.jpg'),
  'photo-8-blurred': require('../../../assets/catalog/photo-8-blurred.jpg'),
  cover: require('../../../assets/catalog/cover.jpg'),
  'avatar-1': require('../../../assets/catalog/avatar-1.jpg'),
  'avatar-2': require('../../../assets/catalog/avatar-2.jpg'),
  'avatar-3': require('../../../assets/catalog/avatar-3.jpg'),
} as const;

export type PictureName = keyof typeof PICTURES;

export function pictureUrl(picture: PictureName, cacheKey: string): string {
  return `https://${CATALOG_HOST}/${picture}/${encodeURIComponent(cacheKey)}`;
}

// The bundled module for a fixture URL, or null for any other URL. Throws for a catalog URL that
// names no picture, so a typo in a fixture shows up as a failure rather than a blank tile. Plain
// string work rather than `new URL`, whose React Native polyfill has thrown on `hostname`.
export function pictureFor(url: string): number | null {
  const prefix = `https://${CATALOG_HOST}/`;
  if (!url.startsWith(prefix)) return null;
  const name = url.slice(prefix.length).split('/')[0] as PictureName;
  const picture: number | undefined = PICTURES[name];
  if (picture === undefined) throw new Error(`The catalog has no picture named ${name}.`);
  return picture;
}
