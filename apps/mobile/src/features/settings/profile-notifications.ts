import type { ProfileResponse, UpdateProfileRequest } from '@momentlens/shared-types';

import { PROFILE_QUERY_KEY } from '@/hooks/use-my-profile';
import { ApiError, updateMyProfile } from '@/lib/api';
import { queryClient } from '@/lib/query-client';
import { useAuthStore } from '@/stores/auth';

export async function saveNotificationPreference(
  owner: string,
  patch: UpdateProfileRequest,
): Promise<void> {
  const updated = await updateMyProfile(owner, patch);
  if (useAuthStore.getState().userId === owner) {
    queryClient.setQueryData<ProfileResponse>(PROFILE_QUERY_KEY, (profile) =>
      profile
        ? {
            ...profile,
            notifyApproval: updated.notifyApproval,
            notifyAlbum: updated.notifyAlbum,
          }
        : profile,
    );
  }
}

export function notificationProblem(error: unknown): string {
  if (error instanceof ApiError && error.status === 401) {
    return 'Your session could not be confirmed. Try again.';
  }
  return 'Could not save notification preferences. Check your connection and try again.';
}
