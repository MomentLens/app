import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { onlineManager } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { albumStatusQueryKey } from '@/features/album/use-album-switch';
import { ConnectionWatch, setReconnecting } from '@/features/event-shell/connection-watch';
import { recheckEvent } from '@/features/event-shell/use-event';
import { applyMediaChange, refreshMediaStatus } from '@/features/my-media/status';
import { reviewQueueKey } from '@/features/review-queue/model';
import { getMediaStatus } from '@/lib/api';
import { getQueue } from '@/features/upload-queue/queue';
import { queryClient } from '@/lib/query-client';
import { catalogFlag } from '@/lib/catalog-flag';
import { supabase } from '@/lib/supabase';
import { useAuthStore } from '@/stores/auth';

interface MediaRowPayload {
  id: string;
  event_id: string;
  uploader_user_id: string;
  processed_at: string | null;
  deleted_at: string | null;
  // 0 until the worker first publishes the photo.
  variant_version: number;
}

// A burst of photos arrives as a burst of changes. The album's loaded pages refetch once the
// changes pause for QUIET_MS, and at least every MAX_WAIT_MS while they keep coming, rather than
// once per change, each of which would cancel the refetch before it.
const QUIET_MS = 1000;
const MAX_WAIT_MS = 4000;

// The topic is fixed, because the database broadcasts to it by name, and realtime-js has one channel per
// topic: asked again, it hands back the same one, and adding a listener to it throws. So one mount holds
// a topic until its leave completes, and any other mount of that event waits here. A push tapped over an
// open photo mounts a second shell for the same event. The holder's channel serves both, because
// everything it does is keyed by the event.
const held = new Map<string, Promise<void>>();

// Opens one Realtime channel per open event in the Event shell, carrying a `media` listener filtered
// on event_id and an `event` listener on the event's own row (D-148, D-161). Removed on unmount and
// logout.
// - `media` updates Home's album queries and My Media's queue status badges live (D-145, D-148).
// - `event` refetches GET /events/{eventId} and the Admin's album status, and never writes the
//   cache itself: only the API's answer releases waiting_album photos (arch §4.3). A soft delete
//   reaches the phone this way too, and the refetch moves Admin/Guests into the 14-day deleted
//   state (or Photographers into 404).
// - `photo_unpublished` is a broadcast from the database and refetches the album. Realtime does not
//   deliver the `media` change itself, because the policy hides the row from then on (D-213).
// While the channel is down the album is asked again on a timer (connection-watch.ts).
// Both refetch on reconnect, and the album's pages on app foreground; the event query refetches on
// foreground by itself.
export function useMediaRealtime(eventId: string) {
  const currentUserId = useAuthStore((state) => state.userId);

  useEffect(() => {
    // The screen catalog shows fixed data, so nothing may change under it (D-198).
    if (!eventId || catalogFlag.active) return;

    let refetchTimer: ReturnType<typeof setTimeout> | undefined;
    let firstPendingAt: number | null = null;
    let refetchedAt = -Infinity;
    let active = true;
    let statusFlight: AbortController | undefined;

    async function reconcileQueue() {
      if (!currentUserId) return;
      statusFlight?.abort();
      const controller = new AbortController();
      statusFlight = controller;
      const current = () =>
        active && !controller.signal.aborted && useAuthStore.getState().userId === currentUserId;
      try {
        await refreshMediaStatus(
          await getQueue(),
          currentUserId,
          eventId,
          true,
          (mediaIds) => getMediaStatus(eventId, { mediaIds }, controller.signal),
          current,
        );
      } catch (error) {
        if (current()) console.warn('Realtime queue recovery error', error);
      }
    }

    function refetchAlbum() {
      if (refetchTimer !== undefined) clearTimeout(refetchTimer);
      refetchTimer = undefined;
      firstPendingAt = null;
      refetchedAt = Date.now();
      void queryClient.invalidateQueries({ queryKey: ['album', eventId] });
      void queryClient.invalidateQueries({ queryKey: ['uploaders', eventId] });
      void queryClient.invalidateQueries({ queryKey: albumStatusQueryKey(eventId), exact: true });
      // The Admin's Review Queue: a delete, an unpublish or a regenerated version changes it
      // (D-181). Only queries on screen refetch, so a Guest's phone fetches nothing.
      void queryClient.invalidateQueries({ queryKey: reviewQueueKey(eventId) });
    }

    function scheduleRefetch() {
      const now = Date.now();
      // Nothing changed for a while, so there is nothing to gather: a lone photo shows at once.
      if (refetchTimer === undefined && now - refetchedAt >= MAX_WAIT_MS) {
        refetchAlbum();
        return;
      }
      firstPendingAt ??= now;
      if (refetchTimer !== undefined) clearTimeout(refetchTimer);
      const wait = Math.max(0, Math.min(QUIET_MS, firstPendingAt + MAX_WAIT_MS - now));
      refetchTimer = setTimeout(refetchAlbum, wait);
    }

    async function handleMediaPayload(payload: RealtimePostgresChangesPayload<MediaRowPayload>) {
      const row = payload.eventType === 'DELETE' ? null : payload.new;
      // A photo still waiting for the worker is in nobody's album, and only its uploader hears of
      // it. Version 0 tells it apart from a published photo a failed job took down, which is.
      const waiting = row?.processed_at === null && !row.deleted_at && row.variant_version === 0;
      if (!waiting) scheduleRefetch();
      // The Admin's upload count takes a photo in before the worker has handled it (D-161).
      else
        void queryClient.invalidateQueries({ queryKey: albumStatusQueryKey(eventId), exact: true });

      if (!currentUserId) return;
      const mediaId =
        payload.eventType === 'DELETE' ? (payload.old as Partial<MediaRowPayload>).id : row?.id;
      if (!mediaId) return;

      try {
        await applyMediaChange(
          await getQueue(),
          currentUserId,
          eventId,
          {
            mediaId,
            row:
              row === null
                ? null
                : {
                    uploaderUserId: row.uploader_user_id,
                    processedAt: row.processed_at,
                    deletedAt: row.deleted_at,
                  },
          },
          // A change that lands after this account signed out must not touch its queue.
          () => useAuthStore.getState().userId === currentUserId,
        );
      } catch (err) {
        console.warn('Realtime queue update error', err);
      }
    }

    function refetchEvent() {
      recheckEvent(eventId);
      void queryClient.invalidateQueries({ queryKey: albumStatusQueryKey(eventId), exact: true });
    }

    const watch = new ConnectionWatch({
      refetch: refetchAlbum,
      useful: () => AppState.currentState !== 'background' && onlineManager.isOnline(),
      random: () => Math.random(),
      onReconnecting: (value) => setReconnecting(eventId, value),
    });
    // Whether changes may have gone by unheard before the next SUBSCRIBED.
    let mayHaveMissed = false;
    const topic = `media:event:${eventId}`;
    let channel: ReturnType<typeof supabase.channel> | undefined;
    let release: () => void = () => undefined;
    const open = () => {
      if (!active) return;
      const holder = held.get(topic);
      if (holder) {
        mayHaveMissed = true;
        void holder.then(open);
        return;
      }
      held.set(
        topic,
        new Promise((resolve) => {
          release = () => {
            held.delete(topic);
            resolve();
          };
        }),
      );
      channel = supabase
        .channel(topic)
        .on(
          'postgres_changes',
          {
            event: '*',
            schema: 'public',
            table: 'media',
            filter: `event_id=eq.${eventId}`,
          },
          (payload) => {
            void handleMediaPayload(
              payload as unknown as RealtimePostgresChangesPayload<MediaRowPayload>,
            );
          },
        )
        .on('broadcast', { event: 'photo_unpublished' }, scheduleRefetch)
        .on(
          'postgres_changes',
          { event: '*', schema: 'public', table: 'event', filter: `id=eq.${eventId}` },
          refetchEvent,
        )
        .subscribe((status) => {
          if (!active) return;
          if (status !== 'SUBSCRIBED') {
            watch.lost();
          } else {
            watch.connected();
            // After a dropped connection, or after waiting for the topic.
            if (mayHaveMissed) {
              refetchAlbum();
              refetchEvent();
              void reconcileQueue();
            }
            mayHaveMissed = true;
          }
        });
    };
    open();

    // Refetch on foreground
    const appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') refetchAlbum();
    });

    return () => {
      active = false;
      watch.stop();
      statusFlight?.abort();
      if (refetchTimer !== undefined) clearTimeout(refetchTimer);
      appStateSub.remove();
      if (!channel) return;
      void Promise.resolve(supabase.removeChannel(channel)).then(release, release);
    };
  }, [eventId, currentUserId]);
}
