import { expect, it, jest } from '@jest/globals';

import { couldNotLoad } from '@/features/event-shell/could-not-load';

jest.mock('@/features/event-shell/use-event', () => ({
  lostAccess: (error: { status?: number } | null) => (error?.status === 403 ? 'not_member' : null),
}));

const failed = { status: 500 } as never;
const refused = { status: 403 } as never;

it.each([
  ['a first request that failed', undefined, failed, 'idle', true],
  ['a first request held back offline', undefined, null, 'paused', true],
  ['a first request on its way', undefined, null, 'fetching', false],
  ['earlier data and a failed refetch', {}, failed, 'idle', false],
  ['a refusal, which is an answer', undefined, refused, 'idle', false],
] as const)('%s', (_case, data, error, fetchStatus, expected) => {
  expect(couldNotLoad({ data, error, fetchStatus })).toBe(expected);
});
