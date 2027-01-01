import type {
  GetEventResponse,
  ListChangesResponse,
  ListSubEventsResponse,
  MembershipRole,
  SubEvent,
} from '@momentlens/shared-types';
import {
  onlineManager,
  type Query,
  type QueryCacheNotifyEvent,
  type QueryKey,
} from '@tanstack/react-query';
import { AppState } from 'react-native';

import {
  applyChanges,
  hasMorePages,
  isPatchable,
  numbersIn,
  scheduleRank,
  scheduleShift,
  type AlbumCache,
} from '@/features/album/changes';
import { albumStatusQueryKey } from '@/features/album/use-album-switch';
import type { AlbumFilters } from '@/features/album/use-album';
import { refetchDelay } from '@/features/event-shell/connection-watch';
import { eventQueryKey, recheckEvent } from '@/features/event-shell/use-event';
import { reviewQueueKey } from '@/features/review-queue/model';
import { subEventsQueryKey } from '@/features/schedule/use-sub-events';
import { ApiError, listChanges } from '@/lib/api';
import { catalogFlag } from '@/lib/catalog-flag';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

// Keeps an open event's loaded album up to date with GET /events/{eventId}/changes (D-216). The live
// connection only wakes it. It asks what changed since the lowest number any loaded page holds and
// edits the pages in place, so a live update loads no album page. There is one feed per event,
// however many screens hold it open, and it makes one request at a time.

// A burst of photos arrives as a burst of wakes. The feed asks once the wakes pause for QUIET_MS,
// and at least every MAX_WAIT_MS while they keep coming.
const QUIET_MS = 1000;
const MAX_WAIT_MS = 4000;
// A connection can die with neither end hearing of it, and lose the last message of a burst.
const LAST_ASK_MS = 30_000;

export type AnswerListener = (answer: ListChangesResponse) => void;

const isAlbum = (query: Query, eventId: string) =>
  query.queryKey[0] === 'album' && query.queryKey[1] === eventId;

// Both album keys, Home's and the More sheet's, end with their filters.
const filtersOf = (key: QueryKey) => (key.at(-1) ?? {}) as AlbumFilters;

class ChangeFeed {
  private holders = 0;
  private listeners = new Set<AnswerListener>();
  private closers: (() => void)[] = [];

  // The number this phone's upload queue is caught up to, and a Photographer's only number, since
  // they have no album pages.
  private applied: number | undefined;
  // The highest number seen on a wake, a page or an answer.
  private heard = 0;
  // A wake came with no number, so only asking tells whether anything changed.
  private blind = false;
  private role: MembershipRole | undefined;
  private schedule: SubEvent[] | undefined;

  private flight: AbortController | undefined;
  private failures = 0;
  private starting = false;
  private patching = false;
  private ranAt = -Infinity;
  private firstPendingAt: number | null = null;
  // This phone's part of the longest wait, drawn once for everything the next run covers. Drawing
  // again for each photo would favour the shortest or the longest part, and bunch the phones up.
  private spread: number | undefined;
  private gatherTimer: ReturnType<typeof setTimeout> | undefined;
  private lastAskTimer: ReturnType<typeof setTimeout> | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    readonly eventId: string,
    readonly userId: string,
  ) {}

  open(listener?: AnswerListener): () => void {
    if (listener) this.listeners.add(listener);
    this.holders += 1;
    if (this.holders === 1) this.start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (listener) this.listeners.delete(listener);
      this.holders -= 1;
      if (this.holders === 0) this.stop();
    };
  }

  // Something changed. With a number, the feed asks only if this phone is behind it. With a longest
  // wait, every phone in the event heard the same message, and each waits a random part of it so
  // they do not all ask at once (D-227).
  wake(number?: number, longestWaitMs = 0): void {
    if (!this.isCurrent()) return;
    if (number === undefined) this.blind = true;
    else this.heard = Math.max(this.heard, number);
    clearTimeout(this.lastAskTimer);
    this.lastAskTimer = setTimeout(
      () => {
        this.blind = true;
        void this.request();
      },
      LAST_ASK_MS + Math.random() * longestWaitMs,
    );
    this.gather(longestWaitMs);
  }

  // Changes may have gone by unheard: the app was hidden, offline, or without its connection.
  catchUp(): void {
    if (!this.isCurrent()) return;
    this.blind = true;
    this.gather();
  }

  private isCurrent(): boolean {
    return this.holders > 0 && useAuthStore.getState().userId === this.userId;
  }

  private start(): void {
    const cache = queryClient.getQueryCache();
    const appState = AppState.addEventListener('change', (state) => {
      if (state === 'active') this.catchUp();
    });
    this.closers = [
      cache.subscribe((event) => this.onCacheEvent(event)),
      onlineManager.subscribe((online) => {
        if (online) this.catchUp();
      }),
      () => appState.remove(),
    ];
    // The album can outlive its screen in the cache by a few minutes, with nothing listening.
    this.onRole();
    this.onSchedule();
    if (this.lowest() !== undefined || this.role === 'photographer') this.catchUp();
  }

  private stop(): void {
    for (const close of this.closers) close();
    this.closers = [];
    this.halt();
  }

  private halt(): void {
    this.flight?.abort();
    this.flight = undefined;
    clearTimeout(this.gatherTimer);
    clearTimeout(this.lastAskTimer);
    clearTimeout(this.retryTimer);
    this.gatherTimer = undefined;
    this.firstPendingAt = null;
    this.spread = undefined;
    this.failures = 0;
    this.blind = false;
  }

  // --- What the phone holds -----------------------------------------------------------------

  // An invalidated album is waiting to load again. It is never edited, because an edit would clear
  // the mark, and its old number must not hold the others back.
  private loadedAlbums(): { query: Query; data: AlbumCache }[] {
    return queryClient
      .getQueryCache()
      .findAll({ queryKey: ['album', this.eventId] })
      .flatMap((query) =>
        query.state.data !== undefined && !query.state.isInvalidated
          ? [{ query, data: query.state.data as AlbumCache }]
          : [],
      );
  }

  // The number to ask from: the lowest any loaded page holds, because a page can land from before
  // an answer that has already been applied to the others.
  private lowest(): number | undefined {
    const numbers = this.loadedAlbums().flatMap(({ data }) => numbersIn(data));
    if (this.applied !== undefined) numbers.push(this.applied);
    return numbers.length ? Math.min(...numbers) : undefined;
  }

  private isBehind(): boolean {
    const lowest = this.lowest();
    return lowest !== undefined && lowest < this.heard;
  }

  private onCacheEvent(event: QueryCacheNotifyEvent): void {
    if (event.type !== 'updated' || event.action.type !== 'success' || !this.isCurrent()) return;
    const [root, id] = event.query.queryKey;
    if (id !== this.eventId) return;
    if (root === 'event') this.onRole();
    else if (root === 'sub-events') this.onSchedule();
    else if (root === 'album' && !this.patching) this.onAlbum();
  }

  // A page loaded, or the app edited one itself.
  private onAlbum(): void {
    const numbers = this.loadedAlbums().flatMap(({ data }) => numbersIn(data));
    if (!numbers.length) return;
    this.applied ??= Math.min(...numbers);
    this.heard = Math.max(this.heard, ...numbers);
    this.askIfBehind();
  }

  // Another role sees another album, or none (D-08), so nothing the old role loaded stays.
  private onRole(): void {
    const role = queryClient.getQueryData<GetEventResponse>(eventQueryKey(this.eventId))?.event
      .role;
    if (role === undefined || role === this.role) return;
    const changed = this.role !== undefined;
    this.role = role;
    if (!changed) {
      // They have no album page to bring the number, so the feed asks for it.
      if (role === 'photographer') this.catchUp();
      return;
    }
    this.halt();
    this.applied = undefined;
    this.heard = 0;
    queryClient.removeQueries({ queryKey: ['album', this.eventId] });
    if (role === 'photographer') this.catchUp();
  }

  // A Delay that reorders the sections, or moves a start that a page still to come continues from,
  // leaves the loaded pages with the wrong boundaries (D-148).
  private onSchedule(): void {
    const next = this.readSchedule();
    if (!next) return;
    const shift = this.schedule ? scheduleShift(this.schedule, next) : 'none';
    this.schedule = next;
    if (shift === 'none') return;
    this.loadAgain(
      this.loadedAlbums().flatMap(({ query, data }) =>
        shift === 'order' || hasMorePages(data) ? [query] : [],
      ),
    );
  }

  private readSchedule(): SubEvent[] | undefined {
    return queryClient.getQueryData<ListSubEventsResponse>(subEventsQueryKey(this.eventId))
      ?.subEvents;
  }

  // On screen, an album loads again now. Off screen it is only marked, and loads when it is shown.
  private loadAgain(queries: readonly Query[]): void {
    if (!queries.length) return;
    const chosen = new Set(queries);
    void queryClient.invalidateQueries({ predicate: (query) => chosen.has(query) });
  }

  // --- Asking -------------------------------------------------------------------------------

  // A run already on its way covers this too, and asking now would cut its wait short.
  private askIfBehind(): void {
    if (this.gatherTimer === undefined && (this.blind || this.isBehind())) this.gather();
  }

  private gather(longestWaitMs = 0): void {
    const now = Date.now();
    // What only this phone knows of, such as its own delete or its return to the app, needs no
    // spreading, and takes a photo that was waiting along with it.
    if (longestWaitMs === 0) this.spread = 0;
    else this.spread ??= Math.random() * longestWaitMs;
    // Nothing changed for a while, so there is nothing to gather: a lone photo shows at once, or
    // after this phone's wait. The short wait joins calls made together, such as two listeners
    // hearing one return to the app.
    if (this.firstPendingAt === null && now - this.ranAt >= MAX_WAIT_MS) {
      if (this.starting) return;
      if (this.spread > 0) {
        this.gatherTimer ??= setTimeout(() => this.run(), this.spread);
        return;
      }
      this.starting = true;
      void Promise.resolve().then(() => {
        this.starting = false;
        if (this.isCurrent()) this.run();
      });
      return;
    }
    this.firstPendingAt ??= now;
    clearTimeout(this.gatherTimer);
    // The spread moves the limit as well. Added to the time left instead, it would start over with
    // each photo, and a steady stream of them would never be asked about.
    const due = Math.min(now + QUIET_MS, this.firstPendingAt + MAX_WAIT_MS) + this.spread;
    this.gatherTimer = setTimeout(() => this.run(), Math.max(0, due - now));
  }

  private run(): void {
    clearTimeout(this.gatherTimer);
    this.gatherTimer = undefined;
    this.firstPendingAt = null;
    this.spread = undefined;
    this.ranAt = Date.now();
    this.refreshLists();
    // An album that never loaded, or is still waiting to load again, has no pages to edit.
    void queryClient.refetchQueries({
      type: 'active',
      predicate: (query) =>
        isAlbum(query, this.eventId) &&
        query.state.fetchStatus === 'idle' &&
        (query.state.isInvalidated || query.state.data === undefined),
    });
    if (this.blind || this.isBehind()) void this.request(true);
  }

  // Lists a change to a photo also changes, and the feed does not carry. Only the ones on screen
  // load, so a Guest's phone usually loads none.
  private refreshLists(): void {
    // Only marked, and loaded when the filter sheet next opens, as the People list is. Home holds it
    // for one avatar while an uploader filter is on, and a full event's list is too long to load for
    // every photo (D-226).
    void queryClient.invalidateQueries({
      queryKey: ['uploaders', this.eventId],
      refetchType: 'none',
    });
    void queryClient.invalidateQueries({
      queryKey: albumStatusQueryKey(this.eventId),
      exact: true,
    });
    // The Admin's Review Queue: a delete, an unpublish or a regenerated version changes it (D-181).
    void queryClient.invalidateQueries({ queryKey: reviewQueueKey(this.eventId) });
  }

  // `listsFresh`: the wake that led here has refreshed the other lists already.
  private async request(listsFresh = false): Promise<void> {
    // A wake during a request is taken up when it ends.
    if (!this.isCurrent() || this.flight) return;
    // Coming back to the app or online asks again.
    if (AppState.currentState === 'background' || !onlineManager.isOnline()) return;
    const since = this.lowest();
    // The first album page brings the number. A Photographer has no album, so they ask for it.
    if (since === undefined && this.role !== 'photographer') return;

    this.blind = false;
    clearTimeout(this.retryTimer);
    const flight = new AbortController();
    this.flight = flight;
    const live = () => this.flight === flight && this.isCurrent();
    try {
      const answer = await listChanges(this.eventId, since, flight.signal);
      if (!live()) return;
      this.failures = 0;
      await this.apply(answer, since, live);
      if (!live()) return;
      if (answer.changed.length || answer.removed.length || answer.reset) {
        if (!listsFresh) this.refreshLists();
        for (const listener of this.listeners) listener(answer);
      }
    } catch (error) {
      if (!live()) return;
      this.flight = undefined;
      this.onFailure(error);
      return;
    }
    this.flight = undefined;
    this.askIfBehind();
  }

  // The number has not moved, so the next request covers what this one missed.
  private onFailure(error: unknown): void {
    const status = error instanceof ApiError ? error.status : undefined;
    if (status === 403 || status === 404) {
      recheckEvent(this.eventId);
      return;
    }
    if (status !== undefined && status < 500 && status !== 429) return;
    this.blind = true;
    this.retryTimer = setTimeout(
      () => void this.request(),
      refetchDelay(this.failures, Math.random()),
    );
    this.failures += 1;
  }

  private async apply(
    answer: ListChangesResponse,
    since: number | undefined,
    live: () => boolean,
  ): Promise<void> {
    if (answer.reset) {
      this.heard = answer.changeNumber;
      this.applied = answer.changeNumber;
      // A page read since then is up to date, unless the server's own count went back.
      const wentBack = since !== undefined && since > answer.changeNumber;
      this.loadAgain(
        this.loadedAlbums().flatMap(({ query, data }) =>
          wentBack || Math.min(...numbersIn(data)) < answer.changeNumber ? [query] : [],
        ),
      );
    } else {
      this.heard = Math.max(this.heard, answer.changeNumber);
      if (since !== undefined && this.patch(answer, since).length) {
        // Somebody added a sub-event and this phone has not heard of it. Every screen that shows an
        // album has the schedule open too.
        await queryClient.refetchQueries({
          type: 'active',
          queryKey: subEventsQueryKey(this.eventId),
          exact: true,
        });
        if (!live()) return;
        this.loadAgain(this.patch(answer, since));
      }
      this.applied = Math.max(this.applied ?? 0, answer.changeNumber);
    }
  }

  // Edits every loaded album, and returns the ones that hold a photo it could not place.
  private patch(answer: ListChangesResponse, since: number): Query[] {
    const rank = scheduleRank(this.readSchedule() ?? []);
    const unplaced: Query[] = [];
    const outdated: Query[] = [];
    this.patching = true;
    try {
      for (const { query, data } of this.loadedAlbums()) {
        const filters = filtersOf(query.queryKey);
        if (!isPatchable(filters)) {
          if (Math.min(...numbersIn(data)) < answer.changeNumber) outdated.push(query);
          continue;
        }
        const next = applyChanges(data, filters.subEventId, since, answer, rank);
        if (next === null) unplaced.push(query);
        else if (next !== data) queryClient.setQueryData(query.queryKey, next);
      }
    } finally {
      this.patching = false;
    }
    this.loadAgain(outdated);
    return unplaced;
  }
}

const feeds = new Map<string, ChangeFeed>();

// Opens the event's feed for the signed-in account and returns how to let go of it. The feed runs
// while anything holds it. `listener` hears every answer that changed something.
export function openChangeFeed(eventId: string, listener?: AnswerListener): () => void {
  const { userId } = useAuthStore.getState();
  // The screen catalog shows fixed data, so nothing may change under it (D-198).
  if (!eventId || !userId || catalogFlag.active) return () => undefined;
  let feed = feeds.get(eventId);
  // The last account's numbers go with it.
  if (feed?.userId !== userId) {
    feed = new ChangeFeed(eventId, userId);
    feeds.set(eventId, feed);
  }
  return feed.open(listener);
}

// Tells an open event that its album changed, with the change's number when the caller knows it.
// Whatever carries live updates calls this and nothing else, and passes on the longest wait the API
// sent. Without one the feed asks as soon as it can, for a change this phone made itself.
export function wake(eventId: string, number?: number, longestWaitMs?: number): void {
  feeds.get(eventId)?.wake(number, longestWaitMs);
}

// Asks an open event for whatever this phone may have missed.
export function catchUp(eventId: string): void {
  feeds.get(eventId)?.catchUp();
}
