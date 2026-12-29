import type {
  AlbumMediaItem,
  ListAlbumResponse,
  ListChangesResponse,
  SubEvent,
} from '@momentlens/shared-types';
import type { InfiniteData } from '@tanstack/react-query';

// Edits a loaded album with one answer from the change feed (D-216, spec §4.9). No React and no
// requests here: features/event-shell/change-feed.ts asks, and this says what the album becomes.

export interface AlbumPlace {
  subEventId: string;
  capturedAt: string;
  id: string;
}

// A page in the cache also holds the place of its last photo as the server sent it, null for the
// last page. The next page starts after that place even once the photo itself is deleted, so a photo
// that arrives between the two belongs to this page.
export type AlbumPage = ListAlbumResponse & { end: AlbumPlace | null };

// Home's paged album, or the single page the More sheet reads its counts from.
export type AlbumCache = InfiniteData<AlbumPage> | AlbumPage;

export function albumPage(response: ListAlbumResponse): AlbumPage {
  const last = response.nextCursor === null ? undefined : response.media.at(-1);
  return {
    ...response,
    end: last ? { subEventId: last.subEventId, capturedAt: last.capturedAt, id: last.id } : null,
  };
}

const pagesOf = (data: AlbumCache): readonly AlbumPage[] => ('pages' in data ? data.pages : [data]);

// The change number each loaded page was read at, or brought up to since.
export function numbersIn(data: AlbumCache): number[] {
  return pagesOf(data).map((page) => page.changeNumber);
}

export function hasMorePages(data: AlbumCache): boolean {
  return (pagesOf(data).at(-1)?.nextCursor ?? null) !== null;
}

// The feed carries no faces and counts the whole album, so an album filtered by a person, Unknown
// face or an uploader cannot be edited from it and loads again instead.
export function isPatchable(filters: {
  subEventId?: string;
  uploaderId?: string;
  personId?: string;
  clusterId?: string;
}): boolean {
  return !filters.uploaderId && !filters.personId && !filters.clusterId;
}

type Scheduled = Pick<SubEvent, 'id' | 'startsAt'>;

// Sub-events as the album's pages order them: by start, then by id (D-148).
function inPageOrder(subEvents: readonly Scheduled[]): Scheduled[] {
  return [...subEvents].sort(
    (a, b) =>
      Date.parse(a.startsAt) - Date.parse(b.startsAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

export function scheduleRank(subEvents: readonly Scheduled[]): ReadonlyMap<string, number> {
  return new Map(inPageOrder(subEvents).map((subEvent, index) => [subEvent.id, index]));
}

// What a newly fetched schedule means for the loaded pages. `order`: sections changed places, so
// every page's boundaries are wrong. `starts`: a start moved and the order held, so only a page
// still to come is wrong, because its cursor carries the old start. An added or deleted sub-event
// moves none of the others.
export function scheduleShift(
  before: readonly Scheduled[],
  after: readonly Scheduled[],
): 'none' | 'starts' | 'order' {
  const starts = new Map(after.map((subEvent) => [subEvent.id, Date.parse(subEvent.startsAt)]));
  const known = new Set(before.map((subEvent) => subEvent.id));
  const was = inPageOrder(before).filter((subEvent) => starts.has(subEvent.id));
  const is = inPageOrder(after).filter((subEvent) => known.has(subEvent.id));
  if (was.some((subEvent, index) => subEvent.id !== is[index]!.id)) return 'order';
  return was.some((subEvent) => Date.parse(subEvent.startsAt) !== starts.get(subEvent.id))
    ? 'starts'
    : 'none';
}

// Below zero when `a` comes first: by section, then newest capture, then highest id (D-147). NaN
// when a section's place is unknown.
function compare(a: AlbumPlace, b: AlbumPlace, rank: ReadonlyMap<string, number>): number {
  if (a.subEventId !== b.subEventId) {
    return (rank.get(a.subEventId) ?? NaN) - (rank.get(b.subEventId) ?? NaN);
  }
  return (
    Date.parse(b.capturedAt) - Date.parse(a.capturedAt) || (a.id > b.id ? -1 : a.id < b.id ? 1 : 0)
  );
}

// The album with `answer` applied, the same object when it changes nothing, or null when a new
// photo's sub-event is not in the schedule this phone has.
//
// `since` is the number the answer starts from. Each page is judged by its own number. One already
// at the answer's number or past it holds everything the answer says, and applying it there could
// bring back a photo deleted later. One from before `since` misses changes the answer does not
// carry, so it keeps its number and the feed asks again for it.
export function applyChanges<T extends AlbumCache>(
  data: T,
  subEventId: string | undefined,
  since: number,
  answer: ListChangesResponse,
  rank: ReadonlyMap<string, number>,
): T | null {
  const before = pagesOf(data);
  const open = (page: AlbumPage) =>
    page.changeNumber >= since && page.changeNumber < answer.changeNumber;
  if (!before.some(open)) return data;

  const removed = new Set(answer.removed);
  const changed = new Map(
    answer.changed
      .filter((item) => !subEventId || item.subEventId === subEventId)
      .map((item) => [item.id, item]),
  );
  const loaded = new Set(before.flatMap((page) => page.media.map((item) => item.id)));

  // A photo's place never changes, so one that is loaded is replaced where it stands.
  const pages = before.map((page, index) => {
    if (!open(page)) return page;
    const media = page.media
      .filter((item) => !removed.has(item.id))
      .map((item) => changed.get(item.id) ?? item);
    const sectionCounts =
      index === 0 && page.sectionCounts && answer.sectionCounts
        ? answer.sectionCounts.filter((count) => !subEventId || count.subEventId === subEventId)
        : page.sectionCounts;
    return { ...page, media, sectionCounts, changeNumber: answer.changeNumber };
  });

  for (const item of changed.values()) {
    if (loaded.has(item.id)) continue;
    const target = pageFor(item, before, rank);
    if (target === null) return null;
    // -1: its place is past the loaded pages, and it comes with its own page (D-148).
    if (target === -1 || !open(before[target]!)) continue;
    const media = pages[target]!.media;
    let at = 0;
    for (; at < media.length; at += 1) {
      const order = compare(item, media[at]!, rank);
      if (Number.isNaN(order)) return null;
      if (order < 0) break;
    }
    media.splice(at, 0, item);
  }

  return ('pages' in data ? { ...data, pages } : pages[0]) as T;
}

function pageFor(
  item: AlbumMediaItem,
  pages: readonly AlbumPage[],
  rank: ReadonlyMap<string, number>,
): number | null {
  for (let index = 0; index < pages.length; index += 1) {
    const { end } = pages[index]!;
    if (end === null) return index;
    const order = compare(item, end, rank);
    if (Number.isNaN(order)) return null;
    if (order <= 0) return index;
  }
  return -1;
}
