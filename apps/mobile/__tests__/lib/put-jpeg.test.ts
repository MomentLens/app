import { afterEach, describe, expect, it, jest } from '@jest/globals';

import { PhotoUploadError } from '@/lib/photo-upload-error';
import { putJpeg } from '@/lib/put-jpeg';

const UPLOAD_URL = 'https://account.r2.cloudflarestorage.com/momentlens-dev/put?X-Amz-Signature=1';

type UploadOptions = { httpMethod?: string; headers?: Record<string, string> };
const mockUpload = jest.fn((_url: string, _options?: UploadOptions) =>
  Promise.resolve({ status: 200, body: '', headers: {} }),
);
const mockFiles: string[] = [];
let mockExists = true;
jest.mock('expo-file-system', () => ({
  File: jest.fn((uri: string) => {
    mockFiles.push(uri);
    return { uri, exists: mockExists, upload: mockUpload };
  }),
}));

afterEach(() => {
  jest.clearAllMocks();
  mockFiles.length = 0;
  mockExists = true;
});

describe('putJpeg', () => {
  it('PUTs the prepared JPEG with Content-Type and If-None-Match: * and no auth token (D-212)', async () => {
    await expect(putJpeg('file:///cache/photo.jpg', UPLOAD_URL)).resolves.toBeUndefined();

    expect(mockFiles).toEqual(['file:///cache/photo.jpg']);
    expect(mockUpload).toHaveBeenCalledTimes(1);
    const [url, options] = mockUpload.mock.calls[0]!;
    expect(url).toBe(UPLOAD_URL);
    expect(options?.httpMethod).toBe('PUT');
    expect(options?.headers).toEqual({
      'Content-Type': 'image/jpeg',
      'If-None-Match': '*',
    });
  });

  it('treats HTTP 412 as already stored on retry (D-212)', async () => {
    mockUpload.mockResolvedValueOnce({ status: 412, body: '<Error/>', headers: {} });

    await expect(putJpeg('file:///cache/photo.jpg', UPLOAD_URL)).resolves.toBeUndefined();
  });

  it('rejects with refused when R2 answers 403', async () => {
    mockUpload.mockResolvedValueOnce({ status: 403, body: '<Error/>', headers: {} });

    const failed = putJpeg('file:///cache/photo.jpg', UPLOAD_URL);
    await expect(failed).rejects.toBeInstanceOf(PhotoUploadError);
    await expect(failed).rejects.toMatchObject({ failure: 'refused' });
  });

  it('rejects with unreachable when the PUT throws', async () => {
    mockUpload.mockRejectedValueOnce(new Error('offline'));

    const failed = putJpeg('file:///cache/photo.jpg', UPLOAD_URL);
    await expect(failed).rejects.toBeInstanceOf(PhotoUploadError);
    await expect(failed).rejects.toMatchObject({ failure: 'unreachable' });
  });

  it('rejects with file_missing without uploading when the prepared file is gone', async () => {
    mockExists = false;

    const failed = putJpeg('file:///cache/photo.jpg', UPLOAD_URL);
    await expect(failed).rejects.toBeInstanceOf(PhotoUploadError);
    await expect(failed).rejects.toMatchObject({ failure: 'file_missing' });
    expect(mockUpload).not.toHaveBeenCalled();
  });
});
