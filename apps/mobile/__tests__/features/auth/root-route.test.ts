import { describe, expect, it } from '@jest/globals';

import { rootRoute } from '@/features/auth/root-route';

// expo-router 58 sends a failing Stack.Protected guard to its redirectTo, or to the navigator's
// anchor, which the root Stack does not have. Without this a signed-out launch at `/` showed
// Unmatched Route instead of Login.
describe('rootRoute', () => {
  it('sends a signed-out person to Login', () => {
    expect(rootRoute({ status: 'signedOut', unavailable: false, consent: 'checking' })).toBe(
      '/login',
    );
  });

  it('sends an ended session to Session Ended', () => {
    expect(rootRoute({ status: 'sessionEnded', unavailable: false, consent: 'accepted' })).toBe(
      '/session-ended',
    );
  });

  it('puts Supabase Unavailable before consent and the app', () => {
    expect(rootRoute({ status: 'signedIn', unavailable: true, consent: 'accepted' })).toBe(
      '/unavailable',
    );
  });

  it('holds the app behind consent until it is accepted, a check still running included', () => {
    expect(rootRoute({ status: 'signedIn', unavailable: false, consent: 'required' })).toBe(
      '/consent',
    );
    expect(rootRoute({ status: 'signedIn', unavailable: false, consent: 'checking' })).toBe(
      '/consent',
    );
  });

  it('opens the app once consent is accepted', () => {
    expect(rootRoute({ status: 'signedIn', unavailable: false, consent: 'accepted' })).toBe('/');
  });
});
