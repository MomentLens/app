import { describe, expect, it } from '@jest/globals';

import { pushTarget } from '@/features/push/route';

const EVENT_ID = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const ME = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
const SOMEONE_ELSE = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4a5b';

function data(kind: string, userId = ME) {
  return { kind, eventId: EVENT_ID, userId };
}

describe('pushTarget', () => {
  it('ignores a tap meant for another account on this phone (D-186)', () => {
    expect(pushTarget(data('request_approved', SOMEONE_ELSE), ME)).toBeNull();
    expect(pushTarget(data('join_requested', SOMEONE_ELSE), ME)).toBeNull();
  });

  it('ignores a tap while nobody is signed in', () => {
    expect(pushTarget(data('album_opened'), null)).toBeNull();
  });

  it('ignores data that is not a push this build knows', () => {
    expect(pushTarget(data('event_renamed'), ME)).toBeNull();
    expect(pushTarget({ kind: 'album_opened', eventId: 'not-a-uuid', userId: ME }, ME)).toBeNull();
    expect(pushTarget(undefined, ME)).toBeNull();
    expect(pushTarget({}, ME)).toBeNull();
  });

  it('opens Pending Approvals for the Admin', () => {
    expect(pushTarget(data('join_requested'), ME)).toEqual({
      pathname: '/event/[id]/manage/approvals',
      params: { id: EVENT_ID },
    });
  });

  // Home is the landing tab for a Guest and the Admin. The shell sends a Photographer, who has no
  // Home, to My Media (redirectFor), so the tap needs no role.
  it.each(['request_approved', 'album_opened', 'album_closed', 'event_archived', 'event_deleted'])(
    'opens Home for %s',
    (kind) => {
      expect(pushTarget(data(kind), ME)).toEqual({
        pathname: '/event/[id]/home',
        params: { id: EVENT_ID },
      });
    },
  );

  it('opens Events for a rejected request', () => {
    expect(pushTarget(data('request_rejected'), ME)).toBe('/');
  });
});
