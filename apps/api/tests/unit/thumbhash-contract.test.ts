import { describe, expect, it } from '@jest/globals';

import { MediaImage, MediaImagesResponse } from '@momentlens/shared-types';

const image = { url: 'https://r2.test/a.webp', cacheKey: 'a#v1', isOwnVariant: false };
const HASH = '1QcSHQRnh493V4dIh4eXh1h4kJUI';

describe('MediaImage.thumbhash (S-55)', () => {
  it('keeps a hash and a null', () => {
    expect(MediaImage.parse({ ...image, thumbhash: HASH }).thumbhash).toBe(HASH);
    expect(MediaImage.parse({ ...image, thumbhash: null }).thumbhash).toBeNull();
  });

  it('reads an answer from before S-55 as null', () => {
    expect(MediaImage.parse(image)).toEqual({ ...image, thumbhash: null });
  });

  it.each(['', 'not base64!', HASH.slice(0, 27), HASH + HASH, 7])(
    'reads the malformed hash %p as null and keeps every image in the batch',
    (thumbhash) => {
      const id = '00000000-0000-4000-8000-000000000001';
      const other = '00000000-0000-4000-8000-000000000002';
      const parsed = MediaImagesResponse.parse({
        images: { [id]: { ...image, thumbhash }, [other]: { ...image, thumbhash: HASH } },
      });
      expect(parsed.images[id]).toEqual({ ...image, thumbhash: null });
      expect(parsed.images[other]?.thumbhash).toBe(HASH);
    },
  );
});
