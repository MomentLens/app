import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';

import { albumPage, isPatchable } from '@/features/album/changes';
import { openChangeFeed } from '@/features/event-shell/change-feed';
import { recheckEvent, retryUnlessRefused } from '@/features/event-shell/use-event';
import { ApiError, listAlbum, listPeople, listUploaders } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

// The album's query parameters. `personId` and `clusterId` are exclusive; each stacks with the
// other two (spec §2.5.2).
export interface AlbumFilters {
  subEventId?: string;
  uploaderId?: string;
  personId?: string;
  clusterId?: string;
}

// The filters the More sheet's counts follow: every one but the sub-event chip.
export type IdentityFilters = Omit<AlbumFilters, 'subEventId'>;

export function albumQueryKey(eventId: string, filters: AlbumFilters = {}) {
  return ['album', eventId, filters] as const;
}

export function uploadersQueryKey(eventId: string) {
  return ['uploaders', eventId] as const;
}

export function peopleQueryKey(eventId: string) {
  return ['people', eventId] as const;
}

// GET /events/{eventId}/media as infinite query.
// The album query is NOT persisted across a restart (D-148, root invariant 2).
// A persisted page holds the variant_version it was loaded with, so offline it would show a
// pre-blur file from disk cache.
//
// The change feed keeps the pages up to date for as long as this is mounted, so a remount, a
// reconnect or a return to the app loads nothing again (D-216). An album filtered by a person,
// Unknown face or an uploader does load again then: a new face match changes no photo's number, so
// the feed never hears of it.
export function useAlbum(eventId: string, filters: AlbumFilters = {}) {
  const userId = useAuthStore((state) => state.userId);
  useEffect(() => openChangeFeed(eventId), [eventId, userId]);
  return useInfiniteQuery({
    queryKey: albumQueryKey(eventId, filters),
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      try {
        return albumPage(await listAlbum(eventId, { ...filters, cursor: pageParam }, signal));
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          recheckEvent(eventId);
        }
        throw error;
      }
    },
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    staleTime: isPatchable(filters) ? Infinity : 0,
    retry: retryUnlessRefused,
  });
}

// Loads the album's next page, for the grid and the photo view. TanStack Query would cancel a reload
// that is under way, add one page to the old ones and forget that they were out of date. So this
// waits for a reload, and starts it again when it failed.
export function loadNextPage(
  eventId: string,
  filters: AlbumFilters,
  album: Pick<
    ReturnType<typeof useAlbum>,
    'hasNextPage' | 'isFetching' | 'fetchNextPage' | 'refetch'
  >,
): void {
  if (!album.hasNextPage || album.isFetching) return;
  const state = queryClient.getQueryState(albumQueryKey(eventId, filters));
  if (state?.fetchStatus === 'fetching') return;
  if (state?.isInvalidated) void album.refetch({ cancelRefetch: false });
  else void album.fetchNextPage({ cancelRefetch: false });
}

// Every section's count under the identity filters alone, for the More sheet. With a chip active,
// the album's own counts cover that one sub-event, so the sheet reads the first page of the
// chip-free album instead. It sits under ['album', eventId], so the change feed edits it too, and
// it is only enabled while the sheet needs it.
export function useSectionCounts(eventId: string, filters: IdentityFilters, enabled: boolean) {
  return useQuery({
    queryKey: ['album', eventId, 'section-counts', filters] as const,
    queryFn: async ({ signal }) => {
      try {
        return albumPage(await listAlbum(eventId, filters, signal));
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          recheckEvent(eventId);
        }
        throw error;
      }
    },
    select: (page) => page.sectionCounts ?? [],
    staleTime: isPatchable(filters) ? Infinity : 0,
    retry: retryUnlessRefused,
    enabled,
  });
}

// An event holds 2,000 photos, so it has at most 2,000 uploaders, which are 4 pages of
// MAX_FILTER_LIST_PAGE (spec §4.17, D-226). An API from before S-88 sends 50 rows a page, and then
// they are 40. The limit only stops a cursor that never ends.
const MAX_FILTER_PAGES = 40;

// GET /events/{eventId}/media/uploaders for the filter sheet.
export function useUploaders(eventId: string, enabled = true) {
  return useQuery({
    queryKey: uploadersQueryKey(eventId),
    queryFn: async ({ signal }) => {
      try {
        const first = await listUploaders(eventId, signal);
        if (!first.nextCursor) return first;
        const uploaders = [...first.uploaders];
        let cursor: string | null | undefined = first.nextCursor;
        for (let page = 1; cursor && page < MAX_FILTER_PAGES; page++) {
          const next = await listUploaders(eventId, signal, cursor);
          uploaders.push(...next.uploaders);
          cursor = next.nextCursor;
        }
        return { uploaders, nextCursor: cursor ?? null };
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          recheckEvent(eventId);
        }
        throw error;
      }
    },
    enabled,
    retry: retryUnlessRefused,
    staleTime: 60 * 1000,
  });
}

// GET /events/{eventId}/media/people for the People half of the filter sheet. It reads again every
// time the sheet opens, because a match can change without anything the app is told about: a
// reference added, `reprocess`, or someone turning Do Not Publish on (D-176). Not persisted.
export function usePeople(eventId: string, enabled = true) {
  return useQuery({
    queryKey: peopleQueryKey(eventId),
    queryFn: async ({ signal }) => {
      try {
        const first = await listPeople(eventId, signal);
        if (!first.nextCursor) return first;
        const people = [...first.people];
        let cursor: string | null | undefined = first.nextCursor;
        for (let page = 1; cursor && page < MAX_FILTER_PAGES; page++) {
          const next = await listPeople(eventId, signal, cursor);
          people.push(...next.people);
          cursor = next.nextCursor;
        }
        return { people, nextCursor: cursor ?? null };
      } catch (error) {
        if (error instanceof ApiError && (error.status === 403 || error.status === 404)) {
          recheckEvent(eventId);
        }
        throw error;
      }
    },
    enabled,
    retry: retryUnlessRefused,
    staleTime: 0,
    refetchOnMount: 'always',
  });
}
