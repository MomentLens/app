import type { GetEventResponse, Reference } from '@momentlens/shared-types';

import { peopleQueryKey, uploadersQueryKey } from '@/features/album/use-album';
import { eventQueryKey, recheckEvent } from '@/features/event-shell/use-event';
import { AccountChangedError, ApiError, activateDoNotPublish } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

export type DnpActivationState = 'active' | 'missing_reference' | 'unchecked' | 'ready';

// Tracks activations triggered during this app session so Event Preferences can display the
// "Blurring Your Face" progress notice right after turning Do Not Publish on.
const justActivated = new Set<string>();
const activationKey = (owner: string | null, eventId: string) =>
  `${owner ?? ''}:${eventId.toLowerCase()}`;

export function wasDnpJustActivated(owner: string | null, eventId: string): boolean {
  return owner !== null && justActivated.has(activationKey(owner, eventId));
}

export function dnpActivationState({
  dnpActivatedAt,
  references,
  checked,
}: {
  dnpActivatedAt: string | null | undefined;
  references: readonly Reference[] | undefined;
  checked: boolean;
}): DnpActivationState {
  if (dnpActivatedAt != null) return 'active';
  const hasAccepted = references?.some((reference) => reference.status === 'accepted') ?? false;
  if (!hasAccepted) return 'missing_reference';
  return checked ? 'ready' : 'unchecked';
}

// Do Not Publish on this event as the phone knows it. The event's answer may not have arrived, and
// an event opened from the Events list draws without this field, so nothing known is never `off`: a
// person who turned it on would read that they are not protected.
export type DnpKnown = 'on' | 'off' | 'loading' | 'failed';
export function dnpKnown(
  event: Pick<GetEventResponse, 'dnpActivatedAt'> | undefined,
  isFetching: boolean,
): DnpKnown {
  if (event?.dnpActivatedAt !== undefined) return event.dnpActivatedAt === null ? 'off' : 'on';
  return isFetching ? 'loading' : 'failed';
}

export function dnpProblem(error: unknown): string {
  if (error instanceof AccountChangedError) {
    return 'The signed-in account changed. Open Do Not Publish again.';
  }
  if (error instanceof ApiError) {
    if (error.code === 'no_accepted_reference') {
      return 'Add at least one ready reference photo in this event before turning on Do Not Publish.';
    }
    if (error.code === 'not_member' || error.status === 403) {
      return 'Only active members of this event can turn on Do Not Publish.';
    }
    if (error.code === 'not_found' || error.status === 404) {
      return 'This event is no longer available.';
    }
  }
  return 'Could not turn on Do Not Publish. Check your connection and try again.';
}

export async function activateEventDnp(owner: string, eventId: string): Promise<string> {
  const { dnpActivatedAt } = await activateDoNotPublish(owner, eventId);
  if (useAuthStore.getState().userId === owner) {
    justActivated.add(activationKey(owner, eventId));
    queryClient.setQueryData<GetEventResponse>(eventQueryKey(eventId), (current) =>
      current ? { ...current, dnpActivatedAt } : current,
    );
    recheckEvent(eventId);
    void queryClient.invalidateQueries({ queryKey: ['album', eventId] });
    void queryClient.invalidateQueries({ queryKey: peopleQueryKey(eventId) });
    void queryClient.invalidateQueries({ queryKey: uploadersQueryKey(eventId) });
    void queryClient.invalidateQueries({ queryKey: ['attendees', eventId] });
    void queryClient.invalidateQueries({ queryKey: ['join-requests', eventId] });
  }
  return dnpActivatedAt;
}
