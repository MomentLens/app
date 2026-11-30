import type { ListEventsResponse } from '@momentlens/shared-types';
import { useEffect } from 'react';
import { AppState } from 'react-native';

import { EVENTS_QUERY_KEY } from '@/features/events/use-events';
import { withViewedAt } from '@/features/events/new-activity';
import { askAndRegisterForPush } from '@/features/push/register';
import { markEventViewed } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

// Sends the visit and writes the answer into the Events list, so the card's dot is gone before the
// list's next fetch (spec §2.5.10). Best effort: a visit that fails only leaves a dot lit, and a
// refusal reaches the shell through its own event query.
function sendViewed(eventId: string): void {
  markEventViewed(eventId).then(
    ({ lastViewedAt }) => {
      queryClient.setQueryData<ListEventsResponse>(EVENTS_QUERY_KEY, (list) =>
        list
          ? {
              ...list,
              events: list.events.map((event) =>
                event.id === eventId ? withViewedAt(event, lastViewedAt) : event,
              ),
            }
          : list,
      );
    },
    (error: unknown) => console.warn('Recording the event visit failed', error),
  );
}

// While the shell shows an event's tabs, records a visit when they appear, on each return to the
// foreground, and when the person leaves, so photos they saw inside do not light the dot (D-186,
// S-27 card revision 3). Opening an event is also one of the two places that ask for
// notifications, once per device.
export function useMarkViewed(eventId: string, showing: boolean): void {
  const userId = useAuthStore((state) => state.userId);

  useEffect(() => {
    if (!showing) return;
    sendViewed(eventId);
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') sendViewed(eventId);
    });
    return () => {
      subscription.remove();
      sendViewed(eventId);
    };
  }, [eventId, showing]);

  useEffect(() => {
    if (showing && userId !== null) void askAndRegisterForPush(userId);
  }, [showing, userId]);
}
