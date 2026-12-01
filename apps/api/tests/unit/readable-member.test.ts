// The two membership checks every event endpoint starts with (hb §5.3, D-185). requireActiveMember
// and the checks built on it refuse a deleted event even while its window is open, so no write
// opens with the window. requireReadableMember lets an active member in while the store says the
// window holds for their role, and the store asks deleted_event_readable, so these tests set
// `readable` directly rather than counting days.
import { describe, expect, it } from '@jest/globals';

import type { MembershipRole, MembershipStatus } from '@momentlens/shared-types';

import { ApiError } from '../../src/middleware/errors';
import {
  requireActiveMember,
  requireAdmin,
  requireMember,
  requireReadableMember,
} from '../../src/services/events';
import type { EventStore, MemberAccess } from '../../src/services/events';
import { testDeps } from '../support/app';

function storeWith(access: MemberAccess | null): EventStore {
  return { ...testDeps().events, findAccess: () => Promise.resolve(access) };
}

function access(
  deleted: boolean,
  readable: boolean,
  role: MembershipRole | null,
  status: MembershipStatus = 'active',
): MemberAccess {
  return {
    deleted,
    readable,
    albumOpen: true,
    membership: role === null ? null : { role, status },
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string | null> {
  try {
    await promise;
    return null;
  } catch (error) {
    if (error instanceof ApiError) return error.code;
    throw error;
  }
}

describe('the strict checks on a deleted event inside its window', () => {
  it.each(['admin', 'guest', 'photographer'] as const)(
    'refuses an active %s with 404, the window open included',
    async (role) => {
      const store = storeWith(access(true, true, role));
      await expect(codeOf(requireActiveMember(store, 'e', 'u'))).resolves.toBe('not_found');
      await expect(codeOf(requireMember(store, 'e', 'u'))).resolves.toBe('not_found');
      await expect(codeOf(requireAdmin(store, 'e', 'u', 'no'))).resolves.toBe('not_found');
    },
  );
});

describe('requireReadableMember', () => {
  it.each(['admin', 'guest', 'photographer'] as const)(
    'returns the role of an active %s of a live event',
    async (role) => {
      await expect(
        requireReadableMember(storeWith(access(false, true, role)), 'e', 'u'),
      ).resolves.toBe(role);
    },
  );

  it.each(['admin', 'guest'] as const)(
    'returns the role of an active %s of a deleted event while the window holds',
    async (role) => {
      await expect(
        requireReadableMember(storeWith(access(true, true, role)), 'e', 'u'),
      ).resolves.toBe(role);
    },
  );

  it('refuses a deleted event the window does not hold for with 404', async () => {
    for (const role of ['admin', 'guest', 'photographer'] as const) {
      const store = storeWith(access(true, false, role));
      await expect(codeOf(requireReadableMember(store, 'e', 'u'))).resolves.toBe('not_found');
    }
  });

  it.each(['pending', 'blocked', 'removed'] as const)(
    'refuses a %s member of a deleted event with 404, the window open for the role included',
    async (status) => {
      const store = storeWith(access(true, true, 'guest', status));
      await expect(codeOf(requireReadableMember(store, 'e', 'u'))).resolves.toBe('not_found');
    },
  );

  it('refuses no membership of a deleted event with 404', async () => {
    const store = storeWith(access(true, false, null));
    await expect(codeOf(requireReadableMember(store, 'e', 'u'))).resolves.toBe('not_found');
  });

  it('refuses a caller who is not active in a live event with 403, as before', async () => {
    for (const status of ['pending', 'blocked', 'removed'] as const) {
      const store = storeWith(access(false, true, 'guest', status));
      await expect(codeOf(requireReadableMember(store, 'e', 'u'))).resolves.toBe('not_member');
    }
    await expect(
      codeOf(requireReadableMember(storeWith(access(false, true, null)), 'e', 'u')),
    ).resolves.toBe('not_member');
  });

  it('refuses an unknown event with 404', async () => {
    await expect(codeOf(requireReadableMember(storeWith(null), 'e', 'u'))).resolves.toBe(
      'not_found',
    );
  });
});
