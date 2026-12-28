import { describe, expect, it } from '@jest/globals';

import { presignedSource, thumbhashPlaceholder } from '@/lib/images';

describe('presignedSource', () => {
  it('caches under the API cache key, not the URL, which changes every hour', () => {
    const image = { url: 'https://r2.example.test/get?sig=abc', cacheKey: 'events/e/cover_u.jpg' };
    expect(presignedSource(image)).toEqual({ uri: image.url, cacheKey: 'events/e/cover_u.jpg' });
  });
});

describe('thumbhashPlaceholder', () => {
  const image = {
    url: 'https://r2.example.test/get?sig=abc',
    cacheKey: 'm/thumb_v1#v1',
    isOwnVariant: false,
    thumbhash: '1QcSHQRnh493V4dIh4eXh1h4kJUI',
  };

  it('hands expo-image the hash that came with the image', () => {
    expect(thumbhashPlaceholder(image)).toEqual({ thumbhash: image.thumbhash });
  });

  // An empty source would still count as a placeholder, and the view would try to load it.
  it('gives no placeholder when the version has no hash, or the image is not signed yet', () => {
    expect(thumbhashPlaceholder({ ...image, thumbhash: null })).toBeUndefined();
    expect(thumbhashPlaceholder(undefined)).toBeUndefined();
  });
});
