import { PushData } from '@momentlens/shared-types';
import {
  addNotificationReceivedListener,
  addNotificationResponseReceivedListener,
  clearLastNotificationResponse,
  getLastNotificationResponse,
  setNotificationHandler,
  type NotificationResponse,
} from 'expo-notifications';
import { useRouter } from 'expo-router';
import { useEffect } from 'react';

import { eventQueryKey } from '@/features/event-shell/use-event';
import { EVENTS_QUERY_KEY } from '@/features/events/use-events';
import { joinRequestsQueryKey } from '@/features/manage/use-join-requests';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

import { registerForPush, watchPushToken } from './register';
import { pushTarget } from './route';

// A push that arrives while the app is open shows as a banner, as it would outside the app. The
// sound setting stays on, because Android shows no heads-up banner without it.
setNotificationHandler({
  handleNotification: () =>
    Promise.resolve({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
});

// Taps already routed, by notification id, so the cold-start response and the listener cannot
// both route one tap. Module scope, so a remount of the signed-in group keeps it.
const routed = new Set<string>();

// What a push for this account says changed, refetched so the screen on show catches up: Pending
// Approval moves on at an approval, the Admin's list of requests shows the new one, and the event
// shows its album open or closed (spec §4.16).
function refreshFor(data: unknown): void {
  const parsed = PushData.safeParse(data);
  if (!parsed.success || parsed.data.userId !== useAuthStore.getState().userId) {
    return;
  }
  const { kind, eventId } = parsed.data;
  void queryClient.invalidateQueries({ queryKey: EVENTS_QUERY_KEY });
  void queryClient.invalidateQueries({ queryKey: eventQueryKey(eventId), exact: true });
  if (kind === 'join_requested') {
    void queryClient.invalidateQueries({ queryKey: joinRequestsQueryKey(eventId) });
  }
}

// Push for the signed-in account, mounted once by the signed-in group: registers this phone on
// every launch and sign-in (D-186), keeps the token current, refreshes what a push changed, and
// routes a tap (spec §2.5.10), live or from a cold start.
export function usePush(): void {
  const router = useRouter();
  const userId = useAuthStore((state) => state.userId);

  useEffect(() => {
    if (userId === null) return;
    void registerForPush(userId);
    return watchPushToken(userId);
  }, [userId]);

  useEffect(() => {
    function open(response: NotificationResponse) {
      const { identifier, content } = response.notification.request;
      if (routed.has(identifier)) return;
      routed.add(identifier);
      clearLastNotificationResponse();
      refreshFor(content.data);
      const target = pushTarget(content.data, useAuthStore.getState().userId);
      if (target === '/') {
        router.dismissTo('/');
      } else if (target !== null) {
        router.navigate(target);
      }
    }

    // A tap that launched the app, or that arrived while nobody was signed in, is waiting here.
    const last = getLastNotificationResponse();
    if (last !== null) open(last);
    const taps = addNotificationResponseReceivedListener(open);
    const arrivals = addNotificationReceivedListener((notification) =>
      refreshFor(notification.request.content.data),
    );
    return () => {
      taps.remove();
      arrivals.remove();
    };
  }, [router]);
}
