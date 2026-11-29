import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { ProfileResponse } from '@momentlens/shared-types';

import { PROFILE_QUERY_KEY } from '@/hooks/use-my-profile';
import {
  notificationProblem,
  saveNotificationPreference,
} from '@/features/settings/profile-notifications';
import { ApiError } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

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

const mockUpdateMyProfile = jest.fn<
  (
    owner: string,
    body: { notifyApproval?: boolean; notifyAlbum?: boolean },
  ) => Promise<{
    notifyApproval: boolean;
    notifyAlbum: boolean;
  }>
>();

jest.mock('@/lib/api', () => {
  const actual = jest.requireActual<typeof import('@/lib/api')>('@/lib/api');
  return {
    ...actual,
    updateMyProfile: (owner: string, body: { notifyApproval?: boolean; notifyAlbum?: boolean }) =>
      mockUpdateMyProfile(owner, body),
  };
});

describe('profile notification preferences (S-29)', () => {
  const owner = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const initialProfile: ProfileResponse = {
    userId: owner,
    fullName: 'Ukasha Anwar',
    avatar: null,
    consentRequired: false,
    notifyApproval: true,
    notifyAlbum: true,
  };

  beforeEach(() => {
    mockUpdateMyProfile.mockReset();
    queryClient.clear();
    useAuthStore.setState({ status: 'signedIn', userId: owner });
    queryClient.setQueryData(PROFILE_QUERY_KEY, initialProfile);
  });

  afterEach(() => {
    queryClient.clear();
    useAuthStore.setState({ status: 'signedOut', userId: null });
  });

  it('updates PROFILE_QUERY_KEY when PATCH /profiles/me succeeds for the owning account', async () => {
    mockUpdateMyProfile.mockResolvedValue({ notifyApproval: false, notifyAlbum: true });
    await saveNotificationPreference(owner, { notifyApproval: false });
    expect(mockUpdateMyProfile).toHaveBeenCalledWith(owner, { notifyApproval: false });
    expect(queryClient.getQueryData<ProfileResponse>(PROFILE_QUERY_KEY)).toEqual({
      ...initialProfile,
      notifyApproval: false,
      notifyAlbum: true,
    });
  });

  it('leaves the cached profile untouched if the signed-in account changed mid-request', async () => {
    mockUpdateMyProfile.mockImplementation(async () => {
      useAuthStore.setState({ status: 'signedIn', userId: other });
      return { notifyApproval: false, notifyAlbum: false };
    });
    await saveNotificationPreference(owner, { notifyAlbum: false });
    expect(queryClient.getQueryData<ProfileResponse>(PROFILE_QUERY_KEY)).toEqual(initialProfile);
  });

  it('leaves cached toggles unchanged when updateMyProfile fails and formats error text', async () => {
    mockUpdateMyProfile.mockRejectedValue(new ApiError('unauthorized', 401, 'no_session'));
    await expect(saveNotificationPreference(owner, { notifyApproval: false })).rejects.toThrow();
    expect(queryClient.getQueryData<ProfileResponse>(PROFILE_QUERY_KEY)).toEqual(initialProfile);
    expect(notificationProblem(new ApiError('unauthorized', 401, 'no_session'))).toMatch(
      /session/i,
    );
    expect(notificationProblem(new Error('offline'))).toMatch(/connection/i);
  });
});
