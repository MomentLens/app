// The screen catalog's switch (D-198). Opening a catalog link turns it on for the rest of the app's
// run; a reload turns it off, since nothing it changes is saved.
//
// While it is on:
// - every API request is answered from fixtures (transport.ts), and any real `fetch` throws;
// - the clock is frozen at FROZEN_NOW, so sub-event statuses never drift (spec §4.3);
// - Realtime opens no channel (use-media-realtime.ts), and the query cache is never saved
//   (query-client.ts), so neither a fixture nor a live change crosses into the real app;
// - the auth store says a fixture user is signed in, or signed out for the signed-out screens. The
//   stored Supabase session is left alone, and auto-refresh stops, so nothing signs it out.
import { colorScheme } from 'nativewind';
import { LogBox } from 'react-native';

import { consentStorage, keepConsent, keptConsentKey } from '@/features/consent/gate';
import { catalogFlag } from '@/lib/catalog-flag';
import { queryClient } from '@/lib/query-client';
import { supabase } from '@/lib/supabase';
import { useAuthStore } from '@/stores/auth';
import { useServiceStore } from '@/stores/service';
import { setCatalogSession, type CatalogSession } from '@/features/catalog/state';
import { FROZEN_NOW, IDS, INVITE_TOKENS, SUB_EVENTS } from '@/features/catalog/world';
import { saveSubEvent, startDraft, updateBasics } from '@/features/events/draft';
import {
  clearPendingInvite,
  readPendingInvite,
  savePendingInvite,
} from '@/features/join/pending-invite';

// Release-bundle check: this string is in the catalog's code and nowhere else, so a test can look
// for it in an exported bundle (bench/ci.mjs).
export const CATALOG_SENTINEL = 'momentlens-screen-catalog-v1';

const RealDate = Date;

function freezeClock(): void {
  if (Date !== RealDate) return;
  class FrozenDate extends RealDate {
    constructor(...args: ConstructorParameters<typeof Date> | []) {
      if (args.length === 0) super(FROZEN_NOW);
      else super(...(args as ConstructorParameters<typeof Date>));
    }
    static now(): number {
      return FROZEN_NOW;
    }
  }
  globalThis.Date = FrozenDate as DateConstructor;
}

function blockNetwork(): void {
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`The screen catalog makes no network calls, and something asked for ${url}.`);
  }) as typeof fetch;
}

export function enterCatalog(next: CatalogSession): void {
  const first = setCatalogSession(next);
  catalogFlag.active = true;
  if (first) {
    console.info(`${CATALOG_SENTINEL}: fixtures on, network off, clock frozen.`);
    freezeClock();
    blockNetwork();
    // The error state makes screens log the failures they expect, and a development build draws a
    // banner over the screen for each. Metro's log still gets every line.
    LogBox.ignoreAllLogs(true);
    void supabase.auth.stopAutoRefresh();
  }
  // Each catalog entry starts from an empty cache, so no state shows another's data, and an error
  // shows at once rather than after the usual retries. Most queries here decide for themselves
  // whether to retry, so those retry with no wait.
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { networkMode: 'always', retry: false, retryDelay: 0 },
    mutations: { networkMode: 'always', retry: false },
  });
  colorScheme.set(next.theme);
  // The app opens only once the consent gate says accepted, which waits for the profile. In the
  // loading state that never answers and in the error state it fails, so the gate would hold every
  // screen behind it. The gate also accepts consent kept on the phone, so the fixture user keeps
  // it, except for the Consent screen itself. The fixture user's id belongs to no real account.
  if (next.consentRequired) consentStorage.remove(keptConsentKey(IDS.me));
  else keepConsent(IDS.me);
  // Auth first: the service store clears Supabase Unavailable whenever the user changes.
  useAuthStore.setState(
    next.auth === 'signedIn'
      ? { status: 'signedIn', userId: IDS.me }
      : { status: next.auth, userId: null },
  );
  useServiceStore.setState({ unavailable: next.unavailable });
}

// The Create Event wizard opens only over a draft its user started, as the + button starts one.
// Step 1 shows an empty draft; steps 2 and 3 show the world's wedding already entered. The draft
// lives in memory only, so nothing of it outlives the run.
export function startCatalogDraft(kind: 'empty' | 'filled'): void {
  startDraft(IDS.me);
  if (kind === 'empty') return;
  updateBasics({
    name: 'Ayesha & Bilal',
    type: 'wedding',
    description: 'Three days in Karachi: Mehndi, Nikah and Walima.',
    approvalRequired: true,
  });
  for (const subEvent of SUB_EVENTS) {
    saveSubEvent({
      key: subEvent.id,
      name: subEvent.name,
      startsAt: new Date(subEvent.startsAt),
      endsAt: new Date(subEvent.endsAt),
      venue: {
        key: subEvent.venue.id,
        name: subEvent.venue.name,
        lat: subEvent.venue.lat,
        lng: subEvent.venue.lng,
      },
      radiusM: subEvent.verificationRadiusM,
    });
  }
}

// Join Confirm reads the invite a link or code left in MMKV, which outlives the run. The catalog
// leaves one there for that screen only, and takes back only its own, never a real pending invite.
export function leavePendingInvite(wanted: boolean): void {
  if (wanted) {
    savePendingInvite({
      lookup: { token: INVITE_TOKENS.guest },
      eventName: 'Ayesha & Bilal',
      role: 'guest',
    });
    return;
  }
  const left = readPendingInvite();
  if (left && 'token' in left.lookup && left.lookup.token === INVITE_TOKENS.guest) {
    clearPendingInvite();
  }
}
