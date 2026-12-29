import type { ListChangesResponse } from '@momentlens/shared-types';
import type { RealtimePostgresChangesPayload } from '@supabase/supabase-js';
import { onlineManager } from '@tanstack/react-query';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { albumStatusQueryKey } from '@/features/album/use-album-switch';
import { catchUp, openChangeFeed, wake } from '@/features/event-shell/change-feed';
import { ConnectionWatch, setReconnecting } from '@/features/event-shell/connection-watch';
import { recheckEvent } from '@/features/event-shell/use-event';
import { applyMediaChange, refreshMediaStatus, settleFromFeed } from '@/features/my-media/status';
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
  // The event's number for the photo's latest change in the album (D-216).
  change_number: number;
}

// The topic is fixed, because the database broadcasts to it by name, and realtime-js has one channel per
// topic: asked again, it hands back the same one, and adding a listener to it throws. So one mount holds
// a topic until its leave completes, and any other mount of that event waits here. A push tapped over an
// open photo mounts a second shell for the same event. The holder's channel serves both, because
// everything it does is keyed by the event.
const held = new Map<string, Promise<void>>();

// Opens one Realtime channel per open event in the Event shell, carrying a `media` listener filtered
// on event_id and an `event` listener on the event's own row (D-148, D-161). Removed on unmount and
// logout.
// - `media` wakes the change feed, which brings Home's album up to date (change-feed.ts, D-216), and
//   updates My Media's queue status badges from the row itself (D-145, D-148).
// - `event` refetches GET /events/{eventId} and the Admin's album status, and never writes the
//   cache itself: only the API's answer releases waiting_album photos (arch §4.3). A soft delete
//   reaches the phone this way too, and the refetch moves Admin/Guests into the 14-day deleted
//   state (or Photographers into 404).
// - `photo_unpublished` is a broadcast from the database and wakes the feed. Realtime does not
//   deliver the `media` change itself, because the policy hides the row from then on (D-213).
// While the channel is down the feed is asked on a timer (connection-watch.ts), and once when the
// channel comes back. The feed itself asks on return to the foreground, and the event query refetches
// then too.
export function useMediaRealtime(eventId: string) {
  const currentUserId = useAuthStore((state) => state.userId);

  useEffect(() => {
    // The screen catalog shows fixed data, so nothing may change under it (D-198).
    if (!eventId || catalogFlag.active) return;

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

    // What Realtime dropped, the feed's answer still names, and the queue settles from it.
    async function settleQueue(answer: ListChangesResponse) {
      if (answer.reset) {
        await reconcileQueue();
        return;
      }
      if (!currentUserId) return;
      const current = () => active && useAuthStore.getState().userId === currentUserId;
      try {
        await settleFromFeed(
          await getQueue(),
          currentUserId,
          eventId,
          answer,
          (mediaIds) => getMediaStatus(eventId, { mediaIds }),
          current,
        );
      } catch (error) {
        if (current()) console.warn('Change feed queue update error', error);
      }
    }
    const closeFeed = openChangeFeed(eventId, (answer) => void settleQueue(answer));

    async function handleMediaPayload(payload: RealtimePostgresChangesPayload<MediaRowPayload>) {
      const row = payload.eventType === 'DELETE' ? null : payload.new;
      // A photo still waiting for the worker is in nobody's album, and only its uploader hears of
      // it. Version 0 tells it apart from a published photo a failed job took down, which is.
      const waiting = row?.processed_at === null && !row.deleted_at && row.variant_version === 0;
      if (!waiting) wake(eventId, row?.change_number);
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
      refetch: () => catchUp(eventId),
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
        .on('broadcast', { event: 'photo_unpublished' }, () => wake(eventId))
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
              catchUp(eventId);
              refetchEvent();
              void reconcileQueue();
            }
            mayHaveMissed = true;
          }
        });
    };
    open();

    return () => {
      active = false;
      watch.stop();
      statusFlight?.abort();
      closeFeed();
      if (!channel) return;
      void Promise.resolve(supabase.removeChannel(channel)).then(release, release);
    };
  }, [eventId, currentUserId]);
}
