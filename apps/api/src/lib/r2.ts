import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3';

import { createPresigner } from './presign';

// A presigned GET URL lives one hour, and a presigned PUT URL 15 minutes (arch §3, D-105).
export const GET_URL_SECONDS = 3600;
export const PUT_URL_SECONDS = 900;

// How long one HEAD or DELETE may take, the SDK's own retries included. The phone gives up after
// 10 s, so a stalled request fails here first. A connection that has not opened after a second is
// dropped, which leaves the retry time to finish.
export const R2_TIMEOUT_MS = 4000;
const CONNECT_TIMEOUT_MS = 1000;

export interface R2Settings {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  // momentlens-dev or momentlens-stable, matching the Supabase project (arch §3)
  bucket: string;
}

// Signs a GET for one object key. It checks nothing about who asked; the caller has already
// decided the requester may have this file (root invariant 3). It lives an hour unless `seconds`
// says less.
export type PresignGet = (key: string, seconds?: number) => Promise<string>;

// Signs a single-use PUT of one object key with this content type and If-None-Match: * (D-212).
// The caller has already decided the requester may upload it, and built the key in lib/keys.ts
// (root invariant 12).
export type PresignPut = (key: string, contentType: string) => Promise<string>;

// Sends R2 a HEAD for one key, answering the object's size in bytes, or null on a 404. Rejects for
// anything else, which says nothing about the object.
export type ObjectSize = (key: string) => Promise<number | null>;

// Deletes one key. R2 answers a delete of a missing key as done. Rejects on any failure, which the
// caller logs or propagates; nothing here retries.
export type DeleteObject = (key: string) => Promise<void>;

export interface R2 {
  presignGet: PresignGet;
  presignPut: PresignPut;
  objectSize: ObjectSize;
  deleteObject: DeleteObject;
}

function isNotFound(error: unknown): boolean {
  const status = (error as { $metadata?: { httpStatusCode?: number } } | null)?.$metadata
    ?.httpStatusCode;
  return status === 404;
}

// The API's one R2 client. Signing is local, with no request to R2, so a presigned URL says
// nothing about whether the object exists. Both buckets are private, so a URL without a
// signature is refused, which is why nothing here ever returns one (D-57).
export function createR2(settings: R2Settings): R2 {
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${settings.accountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
    },
    // R2 takes a checksum only where the S3 API requires one.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: { connectionTimeout: CONNECT_TIMEOUT_MS },
  });

  const presign = createPresigner(settings);
  // A new deadline for each request. The SDK has none of its own.
  const deadline = () => ({ abortSignal: AbortSignal.timeout(R2_TIMEOUT_MS) });

  // The HEAD's answer for one key, or null on a 404.
  const head = async (key: string) => {
    try {
      return await client.send(
        new HeadObjectCommand({ Bucket: settings.bucket, Key: key }),
        deadline(),
      );
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  };

  return {
    presignGet: (key, seconds = GET_URL_SECONDS) =>
      Promise.resolve(presign({ method: 'GET', key, expiresIn: seconds })),
    // Content-Type and If-None-Match: * go in the signature, so the upload must be sent with this
    // type and R2 refuses overwriting an existing object with 412 (D-212). Unsigned, a client
    // could store an HTML page under a .jpg key or swap bytes after publishing.
    presignPut: (key, contentType) =>
      Promise.resolve(
        presign({
          method: 'PUT',
          key,
          expiresIn: PUT_URL_SECONDS,
          contentType,
          ifNoneMatch: '*',
        }),
      ),
    objectSize: async (key) => {
      const found = await head(key);
      if (found === null) {
        return null;
      }
      if (found.ContentLength === undefined) {
        throw new Error(`R2 answered a HEAD for ${key} with no Content-Length`);
      }
      return found.ContentLength;
    },
    deleteObject: async (key) => {
      await client.send(new DeleteObjectCommand({ Bucket: settings.bucket, Key: key }), deadline());
    },
  };
}
