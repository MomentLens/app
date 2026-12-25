import { Image } from 'expo-image';

import { clearPendingInvite } from '@/features/join/pending-invite';
import { unregisterForPush } from '@/features/push/register';
import { clearQueries } from '@/lib/query-client';
import { removeStoredSession, storedSessionUserId, supabase } from '@/lib/supabase';
import { clearTemporaryFiles } from '@/lib/temporary-files';
import { useAuthStore } from '@/stores/auth';

// True only while logout() is signing out, so the SIGNED_OUT that auth-js sends during it reads as
// a choice, and every other SIGNED_OUT as a session that ended (features/auth/session.ts).
let chosenLogoutInProgress = false;

export function isChosenLogout(): boolean {
  return chosenLogoutInProgress;
}

// Everything one account left in memory or on disk that the next account must not see. The team
// hands phones around, and expo-image's disk cache holds the last account's images, the unblurred
// ones included (apps/mobile/AGENTS.md, spec §4.1). The queries saved for an offline start go too
// (D-118), and any photo a save, share or move left in the cache folder. The upload queue is per
// account already and is not touched.
export async function clearAccountCaches(): Promise<void> {
  clearTemporaryFiles();
  await clearQueries();
  await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
}

// The user's own logout, which goes to Login. It signs out this device only, so the account's
// other device stays signed in (D-109, spec §4.1), and resolves once the caches are clear. It
// drops an invite opened and not yet joined too, so the next person on the phone is not handed it
// (D-115).
export async function logout(): Promise<void> {
  clearPendingInvite();
  chosenLogoutInProgress = true;
  try {
    // This phone stops getting the account's pushes. It runs while the session still works, and
    // inside the flag, so a refresh it finds rejected still reads as this logout. Offline it gives
    // up after a few seconds (D-186).
    await unregisterForPush();
    // auth-js removes the stored session and sends SIGNED_OUT even when it cannot reach Supabase
    // to revoke it. session.ts moves the app to Login and clears the caches in response.
    await supabase.auth.signOut({ scope: 'local' });
  } catch (error) {
    // Still logged out: the check below removes whatever is left.
    console.warn('signOut failed', error);
  } finally {
    chosenLogoutInProgress = false;
  }

  // auth-js 2.116.0 returns without removing anything when it cannot load the session first,
  // which is what happens offline once the access token has expired. A logout the user asked for
  // must work offline too, on a shared phone most of all.
  if (storedSessionUserId() !== null) {
    removeStoredSession();
  }
  if (useAuthStore.getState().status === 'signedIn') {
    useAuthStore.setState({ status: 'signedOut', userId: null });
    await clearAccountCaches();
  }
}
