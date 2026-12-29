import { describe, expect, it } from '@jest/globals';
import type { AlbumMediaItem, ListChangesResponse } from '@momentlens/shared-types';

import {
  albumPage,
  applyChanges,
  isPatchable,
  numbersIn,
  scheduleRank,
  scheduleShift,
  type AlbumPage,
} from '@/features/album/changes';

const MEHNDI = '11111111-1111-4111-8111-111111111111';
const NIKAH = '22222222-2222-4222-8222-222222222222';
const WALIMA = '33333333-3333-4333-8333-333333333333';
const rank = scheduleRank([
  { id: NIKAH, startsAt: '2026-12-02T12:00:00.000Z' },
  { id: MEHNDI, startsAt: '2026-12-01T12:00:00.000Z' },
]);

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
// `minute` is the capture time, so a higher one sorts first in its section.
function photo(n: number, minute: number, subEventId = MEHNDI, variantVersion = 1): AlbumMediaItem {
  return {
    id: uuid(n),
    subEventId,
    capturedAt: `2026-12-01T13:${String(minute).padStart(2, '0')}:00.000Z`,
    uploaderUserId: uuid(900),
    uploaderName: 'Sana',
    uploaderRole: 'guest',
    width: 10,
    height: 10,
    variantVersion,
  };
}
const page = (
  media: AlbumMediaItem[],
  changeNumber: number,
  nextCursor: string | null = null,
  sectionCounts: AlbumPage['sectionCounts'] = null,
) => albumPage({ media, changeNumber, nextCursor, sectionCounts });
const answer = (over: Partial<ListChangesResponse>): ListChangesResponse => ({
  changeNumber: 41,
  reset: false,
  changed: [],
  removed: [],
  sectionCounts: null,
  ...over,
});
const data = (...pages: AlbumPage[]) => ({ pages, pageParams: pages.map(() => undefined) });
const ids = (result: ReturnType<typeof applyChanges>) =>
  result && 'pages' in result
    ? result.pages.map((p) => p.media.map((item) => Number(item.id.slice(-12))))
    : null;
const apply = (
  before: ReturnType<typeof data>,
  over: Partial<ListChangesResponse>,
  since = 40,
  subEventId?: string,
) => applyChanges(before, subEventId, since, answer(over), rank);

describe('applyChanges', () => {
  it('puts a new photo in the album order: section by start, newest first, then by id', () => {
    const before = data(page([photo(1, 30), photo(2, 10), photo(3, 50, NIKAH)], 40));
    const result = apply(before, {
      changed: [photo(4, 20), photo(5, 55, NIKAH), photo(6, 10), photo(7, 5)],
    });
    expect(ids(result)).toEqual([[1, 4, 6, 2, 7, 5, 3]]);
  });

  it('starts an empty album with its first photo', () => {
    const result = apply(data(page([], 40, null, [])), {
      changed: [photo(1, 1)],
      sectionCounts: [{ subEventId: MEHNDI, count: 1 }],
    });
    expect(ids(result)).toEqual([[1]]);
    expect(result && 'pages' in result && result.pages[0]!.sectionCounts).toEqual([
      { subEventId: MEHNDI, count: 1 },
    ]);
  });

  it('replaces a regenerated photo, so its new version is signed (root invariant 2)', () => {
    const before = data(page([photo(1, 30), photo(2, 10)], 40));
    const result = apply(before, { changed: [photo(2, 10, MEHNDI, 2)] });
    expect(ids(result)).toEqual([[1, 2]]);
    expect(result && 'pages' in result && result.pages[0]!.media[1]!.variantVersion).toBe(2);
  });

  it('takes out a removed photo and ignores an id it never loaded', () => {
    const before = data(page([photo(1, 30), photo(2, 10)], 40));
    expect(ids(apply(before, { removed: [uuid(1), uuid(77)] }))).toEqual([[2]]);
  });

  it('changes nothing when the same answer comes twice', () => {
    const over = { changed: [photo(3, 20)], removed: [uuid(1)] };
    const once = apply(data(page([photo(1, 30), photo(2, 10)], 40)), over);
    expect(applyChanges(once!, undefined, 40, answer(over), rank)).toBe(once);
  });

  it('leaves a photo past the loaded pages for its own page', () => {
    const before = data(page([photo(1, 30), photo(2, 20)], 40, 'next'));
    expect(ids(apply(before, { changed: [photo(3, 10)] }))).toEqual([[1, 2]]);
  });

  it('keeps the end a page was loaded with after its last photo is deleted', () => {
    // The next page starts after photo 2, so photo 3 is in no page the server will still send.
    const first = apply(data(page([photo(1, 30), photo(2, 20)], 40, 'next')), {
      removed: [uuid(2)],
    });
    const second = applyChanges(
      first!,
      undefined,
      41,
      answer({ changeNumber: 42, changed: [photo(3, 25)] }),
      rank,
    );
    expect(ids(second)).toEqual([[1, 3]]);
  });

  it('puts a photo between two pages into the later one', () => {
    const before = data(page([photo(1, 30)], 40, 'next'), page([photo(2, 10)], 40));
    expect(ids(apply(before, { changed: [photo(3, 20)] }))).toEqual([[1], [3, 2]]);
  });

  it('never lets an older answer bring a photo back into a page read after it', () => {
    const before = data(page([photo(1, 30)], 40, 'next'), page([photo(2, 10)], 45));
    const result = apply(before, { changed: [photo(3, 5)] });
    expect(ids(result)).toEqual([[1], [2]]);
    expect(numbersIn(result!)).toEqual([41, 45]);
  });

  it('leaves a page read before `since` alone, because the answer misses changes it needs', () => {
    const before = data(page([photo(1, 30), photo(2, 10)], 38));
    const result = apply(before, { removed: [uuid(1)] });
    expect(result).toBe(before);
  });

  it('keeps a sub-event chip to its own section and its own count', () => {
    const before = data(page([photo(1, 30)], 40, null, [{ subEventId: MEHNDI, count: 1 }]));
    const result = apply(
      before,
      {
        changed: [photo(2, 20), photo(3, 20, NIKAH)],
        sectionCounts: [
          { subEventId: MEHNDI, count: 2 },
          { subEventId: NIKAH, count: 1 },
        ],
      },
      40,
      MEHNDI,
    );
    expect(ids(result)).toEqual([[1, 2]]);
    expect(result && 'pages' in result && result.pages[0]!.sectionCounts).toEqual([
      { subEventId: MEHNDI, count: 2 },
    ]);
  });

  it('says when a photo belongs to a sub-event this phone has not loaded', () => {
    const before = data(page([photo(1, 30)], 40));
    expect(apply(before, { changed: [photo(2, 20, WALIMA)] })).toBeNull();
    // A deletion needs no place.
    expect(ids(apply(before, { removed: [uuid(1)] }))).toEqual([[]]);
  });

  it('patches the single page the More sheet reads its counts from', () => {
    const single = page([photo(1, 30)], 40, null, [{ subEventId: MEHNDI, count: 1 }]);
    const counts = [{ subEventId: MEHNDI, count: 2 }];
    expect(
      applyChanges(
        single,
        undefined,
        40,
        answer({ changed: [photo(2, 20)], sectionCounts: counts }),
        rank,
      ),
    ).toMatchObject({ sectionCounts: counts, changeNumber: 41 });
  });
});

it('patches an album under a chip, and never one filtered by a person or an uploader', () => {
  expect(isPatchable({})).toBe(true);
  expect(isPatchable({ subEventId: MEHNDI, uploaderId: undefined })).toBe(true);
  expect(isPatchable({ uploaderId: 'a' })).toBe(false);
  expect(isPatchable({ personId: 'a' })).toBe(false);
  expect(isPatchable({ clusterId: 'a' })).toBe(false);
});

describe('scheduleShift', () => {
  const at = (id: string, hour: number) => ({
    id,
    startsAt: `2026-12-01T${String(hour).padStart(2, '0')}:00:00.000Z`,
  });
  it('tells a changed order from a moved start, and ignores an added sub-event', () => {
    const before = [at(MEHNDI, 10), at(NIKAH, 12)];
    expect(scheduleShift(before, [at(MEHNDI, 10), at(NIKAH, 12)])).toBe('none');
    expect(scheduleShift(before, [at(MEHNDI, 10), at(WALIMA, 11), at(NIKAH, 12)])).toBe('none');
    expect(scheduleShift(before, [at(MEHNDI, 11), at(NIKAH, 12)])).toBe('starts');
    expect(scheduleShift(before, [at(MEHNDI, 13), at(NIKAH, 12)])).toBe('order');
  });
});
