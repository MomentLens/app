// The API's own SigV4 signer, against the AWS SDK's presigner. R2 accepts what the SDK signs, so the
// same signature over the same query is the proof.
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { describe, expect, it } from '@jest/globals';

import { createPresigner } from '../../src/lib/presign';
import { TEST_R2 } from '../support/app';

const client = new S3Client({
  region: 'auto',
  endpoint: `https://${TEST_R2.accountId}.r2.cloudflarestorage.com`,
  credentials: { accessKeyId: TEST_R2.accessKeyId, secretAccessKey: TEST_R2.secretAccessKey },
  requestChecksumCalculation: 'WHEN_REQUIRED',
  responseChecksumValidation: 'WHEN_REQUIRED',
});
const parts = (url: string) => {
  const { origin, pathname, searchParams } = new URL(url);
  return { origin, pathname, query: [...searchParams].sort(([a], [b]) => (a < b ? -1 : 1)) };
};

const KEYS = [
  '2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11/public_thumb_v3.webp',
  'users/2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11/avatar_1.jpg',
  "odd/a b+c&d=e!'()*~é.jpg",
];
// Two days in either order, so a key kept from one day is never used on the other.
const TIMES = ['2026-12-23T23:59:59Z', '2026-12-24T00:00:00Z', '2026-12-23T23:59:59Z'];

describe('createPresigner', () => {
  const presign = createPresigner(TEST_R2);

  it.each(KEYS)('signs a GET of %s as the SDK does', async (key) => {
    for (const time of TIMES) {
      const now = new Date(time);
      const sdk = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: TEST_R2.bucket, Key: key }),
        { expiresIn: 3600, signingDate: now },
      );
      expect(parts(presign({ method: 'GET', key, expiresIn: 3600 }, now))).toEqual(parts(sdk));
    }
  });

  it.each(KEYS)('signs a PUT of %s and its content type as the SDK does', async (key) => {
    const now = new Date(TIMES[0]!);
    const sdk = await getSignedUrl(
      client,
      new PutObjectCommand({ Bucket: TEST_R2.bucket, Key: key, ContentType: 'image/webp' }),
      { expiresIn: 900, signableHeaders: new Set(['content-type']), signingDate: now },
    );
    const mine = presign({ method: 'PUT', key, expiresIn: 900, contentType: 'image/webp' }, now);
    expect(parts(mine)).toEqual(parts(sdk));
  });

  it.each(KEYS)(
    'signs a single-use PUT of %s with If-None-Match: * as the SDK does (D-212)',
    async (key) => {
      const now = new Date(TIMES[0]!);
      const sdk = await getSignedUrl(
        client,
        new PutObjectCommand({
          Bucket: TEST_R2.bucket,
          Key: key,
          ContentType: 'image/jpeg',
          IfNoneMatch: '*',
        }),
        {
          expiresIn: 900,
          signableHeaders: new Set(['content-type', 'if-none-match']),
          signingDate: now,
        },
      );
      const mine = presign(
        { method: 'PUT', key, expiresIn: 900, contentType: 'image/jpeg', ifNoneMatch: '*' },
        now,
      );
      expect(parts(mine)).toEqual(parts(sdk));
      expect(new URL(mine).searchParams.get('X-Amz-SignedHeaders')).toBe(
        'content-type;host;if-none-match',
      );
    },
  );
});
