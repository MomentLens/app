import type { MembershipRole } from '@momentlens/shared-types';

// deleted_event_readable as a fake event store answers it. An event that is not deleted is
// readable to anyone. A deleted one is readable only while `windowOpen`, and only to its Admin and
// its Guests (D-185). The real store asks the SQL function, and rls.test.ts checks the 14 days there.
export function fakeReadable(
  event: { deleted: boolean; windowOpen?: boolean },
  role: MembershipRole | undefined,
): boolean {
  return !event.deleted || (event.windowOpen === true && (role === 'admin' || role === 'guest'));
}
