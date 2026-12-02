import { PushData } from '@momentlens/shared-types';
import type { Href } from 'expo-router';

// Where a tapped push opens (spec §2.5.10, D-186), or null when the tap only opens the app.
//
// - The push carries its recipient's id. A phone signed out with no connection still holds the
//   old account's token until the next sign-in moves it, so a tap meant for another account, or
//   arriving while nobody is signed in, routes nowhere.
// - Data this build cannot parse, such as a kind added later, routes nowhere either.
// - Approved, album, archive and delete pushes open Home. Home is the landing tab of a Guest and
//   the Admin, and the Event shell sends a Photographer, who has no Home, to My Media
//   (redirectFor). So the tap needs no role, and works before the Events list has loaded (D-118).
//   A deleted event stays readable at Home for 14 days, and a Photographer, who could not read it,
//   gets no delete push (D-185).
export function pushTarget(data: unknown, signedInUserId: string | null): Href | null {
  const parsed = PushData.safeParse(data);
  if (!parsed.success || signedInUserId === null || parsed.data.userId !== signedInUserId) {
    return null;
  }
  const id = parsed.data.eventId;
  switch (parsed.data.kind) {
    case 'join_requested':
      return { pathname: '/event/[id]/manage/approvals', params: { id } };
    case 'request_approved':
    case 'album_opened':
    case 'album_closed':
    case 'event_archived':
    case 'event_deleted':
      return { pathname: '/event/[id]/home', params: { id } };
    case 'request_rejected':
      return '/';
  }
}
