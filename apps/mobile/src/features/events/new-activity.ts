import type { EventListItem } from '@momentlens/shared-types';

// The Events card's "new since last visit" dot (spec §2.5.10, D-126, D-186): activity later than
// the caller's last visit, or any activity in an event they never opened. GET /events works out
// both timestamps; the app only compares them, as instants, since one may carry an offset.
export function hasNewActivity({
  lastViewedAt,
  latestActivityAt,
}: Pick<EventListItem, 'lastViewedAt' | 'latestActivityAt'>): boolean {
  if (latestActivityAt === null) {
    return false;
  }
  return lastViewedAt === null || Date.parse(latestActivityAt) > Date.parse(lastViewedAt);
}

// A listed event with the visit POST /events/{eventId}/viewed answered. It keeps the later of the
// two, as the API does, so an answer that lands after a newer one cannot bring the dot back.
export function withViewedAt<T extends Pick<EventListItem, 'lastViewedAt'>>(
  event: T,
  viewedAt: string,
): T {
  if (event.lastViewedAt !== null && Date.parse(event.lastViewedAt) >= Date.parse(viewedAt)) {
    return event;
  }
  return { ...event, lastViewedAt: viewedAt };
}
