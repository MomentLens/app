import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { MediaImagesRequest, MediaImagesResponse } from '@momentlens/shared-types';

import { savePhotos, type SaveDeps } from '@/features/download/save';
import { AccountChangedError, ApiError } from '@/lib/api';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

// S-28's save to the gallery (D-184): sign at the start through the image-serving endpoint, take
// each photo's file from R2 on the URL it signed, save it, and delete the cache copy.

const EVENT = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const A = '00000000-0000-4000-8000-000000000001';
const B = '00000000-0000-4000-8000-000000000002';
const C = '00000000-0000-4000-8000-000000000003';

function image(id: string, version = 1) {
  return {
    url: `https://r2.example.test/${id}/public_v${version}.jpg?sig=${version}`,
    cacheKey: `${id}/public_v${version}.jpg#v${version}`,
    isOwnVariant: false,
    thumbhash: null,
  };
}

let calls: string[];
let signed: MediaImagesRequest[];
let owner: string | null;
let deps: SaveDeps;
let left: Set<string>;
let refuseDownload: Set<string>;
let refuseGallery: Set<string>;
let version: number;
let signedImages: MediaImagesResponse['images'];
let fileFor: Map<string, string>;

beforeEach(() => {
  calls = [];
  signed = [];
  owner = 'user-1';
  left = new Set();
  refuseDownload = new Set();
  refuseGallery = new Set();
  version = 1;
  signedImages = { [A]: image(A), [B]: image(B), [C]: image(C) };
  fileFor = new Map();
  deps = {
    currentUser: () => owner,
    online: async () => true,
    permission: async () => true,
    sign: jest.fn<SaveDeps['sign']>(async (eventId, request, account) => {
      signed.push(request);
      calls.push(`sign ${request.mediaIds.join(',')} ${request.size} ${account}`);
      const images: MediaImagesResponse['images'] = {};
      for (const id of request.mediaIds) {
        if (left.has(id)) continue;
        images[id] = signedImages[id] ?? image(id, version);
      }
      return { images };
    }),
    download: jest.fn<SaveDeps['download']>(async (url, account, id) => {
      calls.push(`download ${url} ${account} ${id}`);
      if (refuseDownload.has(id)) throw new Error('R2 refused the object');
      const uri = `file:///cache/save-${account}-${id}.jpg`;
      fileFor.set(uri, id);
      return uri;
    }),
    discard: jest.fn<SaveDeps['discard']>(async (uri) => {
      calls.push(`discard ${uri}`);
    }),
    saveToGallery: jest.fn<SaveDeps['saveToGallery']>(async (uri) => {
      calls.push(`gallery ${uri}`);
      const id = fileFor.get(uri);
      if (id !== undefined && refuseGallery.has(id)) throw new Error('the gallery refused it');
    }),
    lost: jest.fn<SaveDeps['lost']>((eventId) => {
      calls.push(`lost ${eventId}`);
    }),
  };
});

describe('saving photos to the gallery', () => {
  it('signs every photo at full size when the save starts, and saves each one', async () => {
    const result = await savePhotos(deps, EVENT, [A, B]);
    expect(result).toEqual({ status: 'done', saved: 2, skipped: 0, failed: [] });
    expect(signed).toEqual([{ mediaIds: [A, B], size: 'full' }]);
    expect(calls).toEqual([
      `sign ${A},${B} full user-1`,
      `download ${image(A).url} user-1 ${A}`,
      `gallery file:///cache/save-user-1-${A}.jpg`,
      `discard file:///cache/save-user-1-${A}.jpg`,
      `download ${image(B).url} user-1 ${B}`,
      `gallery file:///cache/save-user-1-${B}.jpg`,
      `discard file:///cache/save-user-1-${B}.jpg`,
    ]);
  });

  it('downloads only the URL the endpoint signed, never one a screen kept', async () => {
    signedImages = { [A]: image(A, 4) };
    await savePhotos(deps, EVENT, [A]);
    expect(deps.download).toHaveBeenCalledWith(image(A, 4).url, 'user-1', A);
  });

  it('signs again for every save, so a regenerated file is never served from an old URL', async () => {
    await savePhotos(deps, EVENT, [A]);
    signedImages = {};
    version = 2;
    await savePhotos(deps, EVENT, [A]);
    expect(signed).toHaveLength(2);
    expect(deps.download).toHaveBeenNthCalledWith(1, image(A, 1).url, 'user-1', A);
    expect(deps.download).toHaveBeenNthCalledWith(2, image(A, 2).url, 'user-1', A);
  });

  it('skips and counts a photo the endpoint left out, and saves the rest', async () => {
    left.add(B);
    const result = await savePhotos(deps, EVENT, [A, B, C]);
    expect(result).toEqual({ status: 'done', saved: 2, skipped: 1, failed: [] });
    expect(deps.download).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), B);
  });

  it('stops the batch and rechecks the event when the endpoint refuses the caller', async () => {
    deps.sign = jest.fn<SaveDeps['sign']>(async () => {
      throw new ApiError('not a member', 403, 'not_member');
    });
    const result = await savePhotos(deps, EVENT, [A, B]);
    expect(result).toEqual({ status: 'lost' });
    expect(deps.lost).toHaveBeenCalledWith(EVENT);
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('stops the batch on a 404, which says the event or the caller is gone', async () => {
    deps.sign = jest.fn<SaveDeps['sign']>(async () => {
      throw new ApiError('not found', 404, 'not_found');
    });
    expect(await savePhotos(deps, EVENT, [A])).toEqual({ status: 'lost' });
    expect(deps.lost).toHaveBeenCalledWith(EVENT);
  });

  it('deletes the cache file after a gallery save and after a failure', async () => {
    refuseGallery.add(B);
    const result = await savePhotos(deps, EVENT, [A, B]);
    expect(result).toEqual({ status: 'done', saved: 1, skipped: 0, failed: [B] });
    expect(deps.discard).toHaveBeenCalledWith(`file:///cache/save-user-1-${A}.jpg`);
    expect(deps.discard).toHaveBeenCalledWith(`file:///cache/save-user-1-${B}.jpg`);
  });

  it('does not sign or download again when the gallery refuses a file it was given', async () => {
    refuseGallery.add(B);
    const result = await savePhotos(deps, EVENT, [B]);
    expect(result).toEqual({ status: 'done', saved: 0, skipped: 0, failed: [B] });
    expect(signed.map((request) => request.mediaIds)).toEqual([[B]]);
    expect(deps.download).toHaveBeenCalledTimes(1);
  });

  it('asks for gallery permission before signing, and downloads nothing without it', async () => {
    deps.permission = jest.fn<SaveDeps['permission']>(async () => false);
    expect(await savePhotos(deps, EVENT, [A])).toEqual({ status: 'permission' });
    expect(deps.sign).not.toHaveBeenCalled();
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('says there is no connection instead of signing when the phone is offline', async () => {
    deps.online = jest.fn<SaveDeps['online']>(async () => false);
    expect(await savePhotos(deps, EVENT, [A])).toEqual({ status: 'offline' });
    expect(deps.sign).not.toHaveBeenCalled();
  });

  it('signs the photo once more when R2 refuses the file, then saves it (D-184)', async () => {
    refuseDownload.add(B);
    const retry = jest.fn<SaveDeps['download']>(async (url, account, id) => {
      calls.push(`download ${url} ${account} ${id}`);
      if (refuseDownload.has(B)) {
        refuseDownload.delete(B);
        throw new Error('R2 refused the object');
      }
      const uri = `file:///cache/save-${account}-${id}.jpg`;
      fileFor.set(uri, id);
      return uri;
    });
    deps.download = retry;
    const result = await savePhotos(deps, EVENT, [B]);
    expect(result).toEqual({ status: 'done', saved: 1, skipped: 0, failed: [] });
    expect(signed.map((request) => request.mediaIds)).toEqual([[B], [B]]);
    expect(retry).toHaveBeenCalledTimes(2);
  });

  it('counts a photo as failed when R2 refuses it twice, and does not stop the batch', async () => {
    refuseDownload.add(B);
    const result = await savePhotos(deps, EVENT, [B, C]);
    expect(result).toEqual({ status: 'done', saved: 1, skipped: 0, failed: [B] });
    expect(signed.map((request) => request.mediaIds)).toEqual([[B, C], [B]]);
  });

  it('counts a photo as failed when the second signing leaves it out', async () => {
    refuseDownload.add(B);
    let signings = 0;
    const sign = jest.fn<SaveDeps['sign']>(async (_eventId, request) => {
      signed.push(request);
      signings += 1;
      const images: MediaImagesResponse['images'] = signings === 1 ? { [B]: image(B) } : {};
      return { images };
    });
    deps.sign = sign;
    expect(await savePhotos(deps, EVENT, [B])).toEqual({
      status: 'done',
      saved: 0,
      skipped: 0,
      failed: [B],
    });
  });

  it('stops for another account, saving nothing for it', async () => {
    deps.download = jest.fn<SaveDeps['download']>(async (_url, account, id) => {
      owner = 'user-2';
      return `file:///cache/save-${account}-${id}.jpg`;
    });
    expect(await savePhotos(deps, EVENT, [A, B])).toEqual({ status: 'account' });
    expect(deps.saveToGallery).not.toHaveBeenCalled();
  });

  it('reports progress for every photo it takes up', async () => {
    const progress: string[] = [];
    await savePhotos(deps, EVENT, [A, B, C], (done, total) => progress.push(`${done}/${total}`));
    expect(progress).toEqual(['1/3', '2/3', '3/3']);
  });

  it('treats a repeated id as one photo', async () => {
    await savePhotos(deps, EVENT, [A, A]);
    expect(signed).toEqual([{ mediaIds: [A], size: 'full' }]);
  });

  it('does nothing for an empty selection', async () => {
    expect(await savePhotos(deps, EVENT, [])).toEqual({
      status: 'done',
      saved: 0,
      skipped: 0,
      failed: [],
    });
    expect(deps.sign).not.toHaveBeenCalled();
  });
});

describe('an account change while the batch runs', () => {
  it('stops before the next photo', async () => {
    deps.saveToGallery = jest.fn<SaveDeps['saveToGallery']>(async (uri) => {
      calls.push(`gallery ${uri}`);
      owner = 'user-2';
    });
    expect(await savePhotos(deps, EVENT, [A, B])).toEqual({ status: 'account' });
    expect(deps.download).toHaveBeenCalledTimes(1);
  });

  it('does not report a refusal from the API as a saved photo', async () => {
    deps.sign = jest.fn<SaveDeps['sign']>(async () => {
      throw new AccountChangedError();
    });
    expect(await savePhotos(deps, EVENT, [A])).toEqual({ status: 'account' });
  });
});
