import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { MediaImagesRequest, MediaImagesResponse } from '@momentlens/shared-types';

import { sharePhoto, type ShareDeps } from '@/features/download/share';
import { ApiError } from '@/lib/api';

jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));

// S-28's Share (D-184): one photo, the same file Save takes, opened in the phone's share sheet.
// There is no sharing link (spec §4.15).

const EVENT = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const A = '00000000-0000-4000-8000-000000000001';

const IMAGE = {
  url: 'https://r2.example.test/a/public_v3.jpg?sig=1',
  cacheKey: 'a/public_v3.jpg#v3',
  isOwnVariant: false,
  thumbhash: null,
};

let calls: string[];
let signed: MediaImagesRequest[];
let owner: string | null;
let deps: ShareDeps;

beforeEach(() => {
  calls = [];
  signed = [];
  owner = 'user-1';
  deps = {
    currentUser: () => owner,
    online: async () => true,
    sign: jest.fn<ShareDeps['sign']>(async (_eventId, request, account) => {
      signed.push(request);
      calls.push(`sign ${request.mediaIds.join(',')} ${request.size} ${account}`);
      const images: MediaImagesResponse['images'] = { [A]: IMAGE };
      return { images };
    }),
    download: jest.fn<ShareDeps['download']>(async (url, account, id) => {
      calls.push(`download ${url} ${account} ${id}`);
      return `file:///cache/share-${account}-${id}.jpg`;
    }),
    discard: jest.fn<ShareDeps['discard']>(async (uri) => {
      calls.push(`discard ${uri}`);
    }),
    share: jest.fn<ShareDeps['share']>(async (uri) => {
      calls.push(`share ${uri}`);
    }),
    lost: jest.fn<ShareDeps['lost']>((eventId) => {
      calls.push(`lost ${eventId}`);
    }),
  };
});

describe('sharing one photo', () => {
  it('signs the full file, shares it, then deletes the cache copy', async () => {
    expect(await sharePhoto(deps, EVENT, A)).toBe('shared');
    expect(signed).toEqual([{ mediaIds: [A], size: 'full' }]);
    expect(calls).toEqual([
      `sign ${A} full user-1`,
      `download ${IMAGE.url} user-1 ${A}`,
      `share file:///cache/share-user-1-${A}.jpg`,
      `discard file:///cache/share-user-1-${A}.jpg`,
    ]);
  });

  it('deletes the cache copy when the share sheet fails to open', async () => {
    deps.share = jest.fn<ShareDeps['share']>(async () => {
      throw new Error('no share sheet');
    });
    expect(await sharePhoto(deps, EVENT, A)).toBe('failed');
    expect(deps.discard).toHaveBeenCalledWith(`file:///cache/share-user-1-${A}.jpg`);
    // A new URL would not open the sheet, so the photo is not signed or downloaded again.
    expect(signed).toHaveLength(1);
    expect(deps.download).toHaveBeenCalledTimes(1);
  });

  it('says there is no connection instead of signing when the phone is offline', async () => {
    deps.online = jest.fn<ShareDeps['online']>(async () => false);
    expect(await sharePhoto(deps, EVENT, A)).toBe('offline');
    expect(deps.sign).not.toHaveBeenCalled();
  });

  it('answers gone when the endpoint leaves the photo out', async () => {
    deps.sign = jest.fn<ShareDeps['sign']>(async () => ({ images: {} }));
    expect(await sharePhoto(deps, EVENT, A)).toBe('gone');
    expect(deps.download).not.toHaveBeenCalled();
  });

  it('signs once more when R2 refuses the file', async () => {
    let attempts = 0;
    deps.download = jest.fn<ShareDeps['download']>(async (url, account, id) => {
      attempts += 1;
      if (attempts === 1) throw new Error('R2 refused the object');
      return `file:///cache/share-${account}-${id}.jpg`;
    });
    expect(await sharePhoto(deps, EVENT, A)).toBe('shared');
    expect(signed.map((request) => request.mediaIds)).toEqual([[A], [A]]);
  });

  it('stops and rechecks the event when the endpoint refuses the caller', async () => {
    deps.sign = jest.fn<ShareDeps['sign']>(async () => {
      throw new ApiError('not a member', 403, 'not_member');
    });
    expect(await sharePhoto(deps, EVENT, A)).toBe('lost');
    expect(deps.lost).toHaveBeenCalledWith(EVENT);
  });

  it('opens no share sheet for the next account when the account changes mid-way', async () => {
    deps.download = jest.fn<ShareDeps['download']>(async (_url, account, id) => {
      owner = 'user-2';
      return `file:///cache/share-${account}-${id}.jpg`;
    });
    expect(await sharePhoto(deps, EVENT, A)).toBe('account');
    expect(deps.share).not.toHaveBeenCalled();
    expect(deps.discard).toHaveBeenCalledWith(`file:///cache/share-user-1-${A}.jpg`);
  });
});
