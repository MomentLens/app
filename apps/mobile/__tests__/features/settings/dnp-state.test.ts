import { describe, expect, it, jest } from '@jest/globals';
import type { Reference } from '@momentlens/shared-types';

import { dnpActivationState, dnpKnown, dnpProblem } from '@/features/settings/dnp-state';
import { AccountChangedError, ApiError } from '@/lib/api';

jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    getString: () => undefined,
    set: () => undefined,
    remove: () => undefined,
  }),
}));
jest.mock('@/lib/supabase', () => ({ supabase: { auth: {} } }));
jest.mock('expo-network', () => ({
  addNetworkStateListener: () => ({ remove: () => undefined }),
}));

function ref(
  status: Reference['status'],
  rejectReason: Reference['rejectReason'] = null,
): Reference {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    status,
    rejectReason,
    image: { url: 'https://r2.example.test/ref.jpg', cacheKey: 'ref-1' },
    createdAt: '2026-11-29T10:00:00.000Z',
  };
}

describe('Do Not Publish activation state (S-29)', () => {
  it('returns active when dnpActivatedAt is already set', () => {
    expect(
      dnpActivationState({
        dnpActivatedAt: '2026-11-29T12:00:00.000Z',
        references: [],
        checked: false,
      }),
    ).toBe('active');
  });

  it('blocks activation without an accepted reference in this event (root invariant 8)', () => {
    expect(dnpActivationState({ dnpActivatedAt: null, references: [], checked: true })).toBe(
      'missing_reference',
    );
    expect(
      dnpActivationState({
        dnpActivatedAt: null,
        references: [ref('pending'), ref('rejected', 'no_face')],
        checked: true,
      }),
    ).toBe('missing_reference');
  });

  it('requires the understanding checkbox even when an accepted reference exists', () => {
    expect(
      dnpActivationState({
        dnpActivatedAt: null,
        references: [ref('accepted')],
        checked: false,
      }),
    ).toBe('unchecked');
    expect(
      dnpActivationState({
        dnpActivatedAt: null,
        references: [ref('accepted')],
        checked: true,
      }),
    ).toBe('ready');
  });

  it('maps API refusals and account changes cleanly', () => {
    expect(dnpProblem(new ApiError('no ref', 409, 'no_accepted_reference'))).toMatch(
      /reference photo/i,
    );
    expect(dnpProblem(new ApiError('not member', 403, 'not_member'))).toMatch(/member/i);
    expect(dnpProblem(new ApiError('missing', 404, 'not_found'))).toMatch(/no longer available/i);
    expect(dnpProblem(new AccountChangedError())).toMatch(/account changed/i);
    expect(dnpProblem(new Error('offline'))).toMatch(/try again/i);
  });
});

describe('what Event Preferences says about Do Not Publish', () => {
  it('is Off only when the API said so', () => {
    expect(dnpKnown({ dnpActivatedAt: null }, false)).toBe('off');
    expect(dnpKnown({ dnpActivatedAt: null }, true)).toBe('off');
    expect(dnpKnown({ dnpActivatedAt: '2026-11-22T10:00:00.000Z' }, true)).toBe('on');
  });

  it.each([
    ['no event yet', undefined],
    ['an event drawn from the Events list', {}],
  ])('is never Off with %s', (_case, event) => {
    expect(dnpKnown(event, true)).toBe('loading');
    expect(dnpKnown(event, false)).toBe('failed');
  });
});
