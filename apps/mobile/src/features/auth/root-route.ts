import type { AuthStatus } from '@/stores/auth';
import type { ConsentGate } from '@/features/consent/gate';

// The one root screen open in each state, in the order the root Stack's guards open them
// (src/app/_layout.tsx). Every Stack.Protected there redirects here when its guard fails: since
// expo-router 58 a failing guard goes to its redirectTo, or to the navigator's anchor, which the
// root Stack has none of, so without it a launch at `/` showed Unmatched Route.
export type RootRoute = '/login' | '/session-ended' | '/unavailable' | '/consent' | '/';

export function rootRoute(state: {
  status: AuthStatus;
  unavailable: boolean;
  // null while nobody is signed in, which the status already covers.
  consent: ConsentGate | null;
}): RootRoute {
  if (state.status === 'signedOut') return '/login';
  if (state.status === 'sessionEnded') return '/session-ended';
  if (state.unavailable) return '/unavailable';
  return state.consent === 'accepted' ? '/' : '/consent';
}
