import type { ListChangesResponse } from '@momentlens/shared-types';
import { onlineManager } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { albumStatusQueryKey } from '@/features/album/use-album-switch';
import { catchUp, openChangeFeed, wake } from '@/features/event-shell/change-feed';
import { ConnectionWatch, setReconnecting } from '@/features/event-shell/connection-watch';
import { LiveSocket } from '@/features/event-shell/live-socket';
import { eventQueryKey, lostAccess, recheckEvent } from '@/features/event-shell/use-event';
import { refreshMediaStatus, settleFromFeed } from '@/features/my-media/status';
import { getQueue } from '@/features/upload-queue/queue';
import { getMediaStatus, liveConnection } from '@/lib/api';
import { catalogFlag } from '@/lib/catalog-flag';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

// The API pings every 30 s and cuts off a phone that has not answered by the next ping. A phone
// asleep for longer than one of them may hold a connection the API has already ended.
const STALE_AFTER_MS = 30_000;

// Keeps one open event up to date over its live connection (D-223), and returns what stops it.
// - `changes` wakes the change feed, which brings Home's album up to date (change-feed.ts, D-216).
//   Each phone waits a random part of the message's longest wait first (D-227).
//   The feed's answer also settles My Media's status badges.
// - `event` refetches GET /events/{eventId} and the Admin's album status, and never writes the cache
//   itself: only the API's answer releases waiting_album photos (arch §4.3, D-161).
// - `catch_up` does both.
// The feed is also asked each time the connection opens, the first time too, because a photo
// published between the album's load and the connection is otherwise not heard of. While there is no
// connection both the feed and the event are asked on a timer (connection-watch.ts). The feed alone
// would not do: an event deleted meanwhile refuses the connection, and its feed still answers for 14
// days (D-185). The feed itself asks on return to the foreground, and the event query refetches then
// too.
function startLiveUpdates(eventId: string, userId: string): () => void {
  let active = true;
  let statusFlight: AbortController | undefined;
  const isCurrent = () => active && useAuthStore.getState().userId === userId;

  async function reconcileQueue() {
    statusFlight?.abort();
    const controller = new AbortController();
    statusFlight = controller;
    const current = () => isCurrent() && !controller.signal.aborted;
    try {
      await refreshMediaStatus(
        await getQueue(),
        userId,
        eventId,
        true,
        (mediaIds) => getMediaStatus(eventId, { mediaIds }, controller.signal),
        current,
      );
    } catch (error) {
      if (current()) console.warn('Live queue recovery error', error);
    }
  }

  async function settleQueue(answer: ListChangesResponse) {
    if (answer.reset) {
      await reconcileQueue();
      return;
    }
    try {
      await settleFromFeed(
        await getQueue(),
        userId,
        eventId,
        answer,
        (mediaIds) => getMediaStatus(eventId, { mediaIds }),
        isCurrent,
      );
    } catch (error) {
      if (isCurrent()) console.warn('Change feed queue update error', error);
    }
  }
  const closeFeed = openChangeFeed(eventId, (answer) => void settleQueue(answer));

  function refetchEvent() {
    recheckEvent(eventId);
    void queryClient.invalidateQueries({ queryKey: albumStatusQueryKey(eventId), exact: true });
  }

  const useful = () => AppState.currentState !== 'background' && onlineManager.isOnline();
  const watch = new ConnectionWatch({
    refetch() {
      catchUp(eventId);
      recheckEvent(eventId);
    },
    useful,
    random: () => Math.random(),
    onReconnecting: (value) => setReconnecting(eventId, value),
  });
  const socket = new LiveSocket({
    connection: (spent) => liveConnection(eventId, userId, spent),
    useful,
    random: () => Math.random(),
    onOpen(again) {
      watch.connected();
      catchUp(eventId);
      if (!again) return;
      refetchEvent();
      void reconcileQueue();
    },
    onLost: () => watch.lost(),
    onMessage(message) {
      if (message.type === 'changes') {
        wake(eventId, message.changeNumber, message.longestWaitMs);
        return;
      }
      if (message.type === 'catch_up') catchUp(eventId);
      refetchEvent();
    },
    // The event query is what the shell reads, so a lost member sees Access Removed from this.
    async stillMember() {
      const queryKey = eventQueryKey(eventId);
      await queryClient.invalidateQueries({ queryKey, exact: true });
      return lostAccess(queryClient.getQueryState(queryKey)?.error) === null;
    },
  });

  let hiddenAt: number | null = null;
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'background') {
      hiddenAt = Date.now();
    } else if (state === 'active') {
      const stale = hiddenAt !== null && Date.now() - hiddenAt >= STALE_AFTER_MS;
      hiddenAt = null;
      if (stale) socket.replace();
      else socket.resume();
    }
  });
  // A connection made on the last network does not work on this one, and nothing may say so.
  const closeOnline = onlineManager.subscribe((online) => {
    if (online) socket.replace();
  });
  socket.start();

  return () => {
    active = false;
    appState.remove();
    closeOnline();
    socket.stop();
    watch.stop();
    statusFlight?.abort();
    closeFeed();
  };
}

// One connection for each open event, however many shells show it. A push tapped over an open photo
// mounts a second shell for the same event.
const running = new Map<string, { holders: number; stop: () => void }>();

export function useLiveUpdates(eventId: string) {
  const userId = useAuthStore((state) => state.userId);

  useEffect(() => {
    // The screen catalog shows fixed data, so nothing may change under it (D-198).
    if (!eventId || !userId || catalogFlag.active) return;
    // The next account on this phone gets a connection of its own.
    const key = `${userId} ${eventId}`;
    let entry = running.get(key);
    if (entry) {
      entry.holders += 1;
    } else {
      entry = { holders: 1, stop: startLiveUpdates(eventId, userId) };
      running.set(key, entry);
    }
    const held = entry;
    return () => {
      held.holders -= 1;
      if (held.holders > 0) return;
      running.delete(key);
      held.stop();
    };
  }, [eventId, userId]);
}
