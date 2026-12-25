import type { UseQueryResult } from '@tanstack/react-query';

import { lostAccess } from '@/features/event-shell/use-event';

// Whether a screen has nothing to show because its data never arrived: the request failed, or it is
// held back while the phone is offline. A refusal is an answer, and data from earlier is still
// data. A screen that skips this check says something false, such as "It may have been deleted".
export function couldNotLoad(
  query: Pick<UseQueryResult<unknown, unknown>, 'data' | 'error' | 'fetchStatus'>,
): boolean {
  if (query.data !== undefined || lostAccess(query.error)) return false;
  return Boolean(query.error) || query.fetchStatus === 'paused';
}
