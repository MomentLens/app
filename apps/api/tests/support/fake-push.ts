import type { InviteLookup } from '@momentlens/shared-types';

import type { Notifier } from '../../src/services/push';

// One call a send site made. tests/unit/push.test.ts checks what each call sends; an endpoint
// test checks only which calls it made, and that a refused or repeated request made none.
export type PushCall =
  | { method: 'joinRequested'; lookup: InviteLookup; requesterId: string }
  | {
      method: 'requestsDecided';
      eventId: string;
      actorId: string;
      outcome: 'approved' | 'rejected';
      userIds: string[];
    }
  | { method: 'albumChanged'; eventId: string; actorId: string; open: boolean }
  | { method: 'eventArchived' | 'eventDeleted'; eventId: string; actorId: string };

// A notifier that records each call and sends nothing. A send site calls it before it answers,
// so the calls are all here by the time the test reads the response.
export function recordingNotifier(): { notifier: Notifier; calls: PushCall[] } {
  const calls: PushCall[] = [];
  return {
    calls,
    notifier: {
      joinRequested(lookup, requesterId) {
        calls.push({ method: 'joinRequested', lookup, requesterId });
        return Promise.resolve();
      },
      requestsDecided(eventId, actorId, outcome, userIds) {
        calls.push({ method: 'requestsDecided', eventId, actorId, outcome, userIds });
        return Promise.resolve();
      },
      albumChanged(eventId, actorId, open) {
        calls.push({ method: 'albumChanged', eventId, actorId, open });
        return Promise.resolve();
      },
      eventArchived(eventId, actorId) {
        calls.push({ method: 'eventArchived', eventId, actorId });
        return Promise.resolve();
      },
      eventDeleted(eventId, actorId) {
        calls.push({ method: 'eventDeleted', eventId, actorId });
        return Promise.resolve();
      },
    },
  };
}
