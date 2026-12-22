// Every route under src/app, with the states the catalog shows it in (D-198). A test fails on a
// route with no entry (__tests__/features/catalog/coverage.test.ts), so a slice that adds a route
// adds its entry here.
//
// `route` is the route file's path under src/app without its extension. `href` opens it with the
// world's ids. `roles` lists the roles whose screens differ; an entry without it shows the Admin's.
// `auth` is who is signed in: a fixture user unless it says otherwise.
import type { AuthStatus } from '@/stores/auth';
import {
  IDS,
  INVITE_TOKENS,
  mediaId,
  type CatalogRole,
  type CatalogState,
} from '@/features/catalog/world';

export interface CatalogEntry {
  screen: string;
  route: string;
  href: string;
  states: readonly CatalogState[];
  roles?: readonly CatalogRole[];
  auth?: AuthStatus;
  consentRequired?: boolean;
  unavailable?: boolean;
  // The screen reads the invite a link or code left in MMKV, so the catalog leaves one there.
  pendingInvite?: boolean;
  // The Create Event wizard opens only over a started draft: empty for step 1, filled after.
  draft?: 'empty' | 'filled';
  preload?: 'attendees';
  // The route a link here hands over to, when that is the design. e2e/capture.mjs refuses a screen
  // that opened any other route.
  opens?: string;
  // States that look the same on a phone, by design. e2e/capture.mjs fails on any other pair that
  // does, because it means a missing fixture or a picture taken too early.
  sameLook?: readonly (readonly CatalogState[])[];
}

const E = IDS.event;
const DATA = ['loading', 'loaded', 'error'] as const;
const LIST = ['loading', 'empty', 'loaded', 'error'] as const;
const PHOTO = ['loading', 'loaded', 'error', 'dnp-subject', 'dnp-other'] as const;
const ALBUM = ['loading', 'empty', 'loaded', 'error', 'dnp-subject', 'dnp-other'] as const;
const STATIC = ['loaded'] as const;
const ALL_ROLES = ['admin', 'photographer', 'guest'] as const;
// Home and its viewer. A Photographer has neither, and a link to one lands on My Media (D-118).
const HOME_ROLES = ['admin', 'guest'] as const;

export const CATALOG_ENTRIES: readonly CatalogEntry[] = [
  // Signed out (spec §2.4).
  { screen: 'login', route: '(auth)/login', href: '/login', states: STATIC, auth: 'signedOut' },
  { screen: 'signup', route: '(auth)/signup', href: '/signup', states: STATIC, auth: 'signedOut' },
  {
    screen: 'forgot-password',
    route: '(auth)/forgot-password',
    href: '/forgot-password',
    states: STATIC,
    auth: 'signedOut',
  },
  {
    screen: 'reset-password',
    route: 'reset-password',
    href: '/reset-password',
    states: STATIC,
    auth: 'signedOut',
  },
  {
    screen: 'session-ended',
    route: 'session-ended',
    href: '/session-ended',
    states: STATIC,
    auth: 'sessionEnded',
  },
  { screen: 'join-code', route: 'join-code', href: '/join-code', states: STATIC },
  { screen: 'join-error', route: 'join-error', href: '/join-error', states: STATIC },
  { screen: 'join-blocked', route: 'join-blocked', href: '/join-blocked', states: STATIC },
  {
    screen: 'invite',
    route: 'invite/[token]',
    href: `/invite/${INVITE_TOKENS.guest}`,
    // A live invite hands over to Join Confirm at once, which has its own entry.
    states: ['loading', 'error'],
  },
  { screen: 'consent', route: 'consent', href: '/consent', states: STATIC, consentRequired: true },
  {
    screen: 'unavailable',
    route: 'unavailable',
    href: '/unavailable',
    states: STATIC,
    unavailable: true,
  },

  // Tabs.
  { screen: 'events', route: '(app)/(tabs)/(events)/index', href: '/', states: LIST },
  // Only iOS 26's tab bar button sits behind this route, and a link to it goes on to Events by
  // design (create.tsx). The entry shows that.
  {
    screen: 'create',
    route: '(app)/(tabs)/create',
    href: '/create',
    states: STATIC,
    opens: '(app)/(tabs)/(events)/index',
  },
  { screen: 'profile', route: '(app)/(tabs)/profile/index', href: '/profile', states: DATA },
  {
    screen: 'profile-about',
    route: '(app)/(tabs)/profile/about',
    href: '/profile/about',
    states: STATIC,
  },
  {
    screen: 'profile-change-password',
    route: '(app)/(tabs)/profile/change-password',
    href: '/profile/change-password',
    states: STATIC,
  },
  {
    screen: 'profile-delete-account',
    route: '(app)/(tabs)/profile/delete-account',
    href: '/profile/delete-account',
    states: STATIC,
  },
  {
    screen: 'profile-licenses',
    route: '(app)/(tabs)/profile/licenses',
    href: '/profile/licenses',
    states: STATIC,
  },
  {
    screen: 'profile-storage',
    route: '(app)/(tabs)/profile/storage',
    href: '/profile/storage',
    states: STATIC,
  },

  // Create Event.
  {
    screen: 'events-new',
    route: '(app)/events/new/index',
    href: '/events/new',
    states: STATIC,
    draft: 'empty',
  },
  {
    screen: 'events-new-sub-events',
    route: '(app)/events/new/sub-events',
    href: '/events/new/sub-events',
    states: STATIC,
    draft: 'filled',
  },
  {
    screen: 'events-new-review',
    route: '(app)/events/new/review',
    href: '/events/new/review',
    states: STATIC,
    draft: 'filled',
  },

  // Joining.
  {
    screen: 'join-confirm',
    route: '(app)/join/confirm',
    href: '/join/confirm',
    states: DATA,
    pendingInvite: true,
  },
  {
    screen: 'join-pending',
    route: '(app)/join/pending/[eventId]',
    href: `/join/pending/${IDS.pendingEvent}`,
    states: DATA,
    // It waits for a person, so it draws the same while the list loads and when that fails.
    sameLook: [['loading', 'error']],
  },

  // The event shell.
  {
    screen: 'event-home',
    route: '(app)/event/[id]/home/index',
    href: `/event/${E}/home`,
    states: ALBUM,
    roles: HOME_ROLES,
    // The subject gets their own unblurred thumbnail, which is the plain picture.
    sameLook: [['loaded', 'dnp-subject']],
  },
  {
    screen: 'event-media',
    route: '(app)/event/[id]/media/index',
    href: `/event/${E}/media`,
    states: LIST,
    roles: ALL_ROLES,
  },
  {
    screen: 'event-schedule',
    route: '(app)/event/[id]/schedule/index',
    href: `/event/${E}/schedule`,
    states: DATA,
    roles: ALL_ROLES,
  },
  {
    screen: 'manage',
    route: '(app)/event/[id]/manage/index',
    href: `/event/${E}/manage`,
    states: DATA,
  },
  {
    screen: 'manage-approvals',
    route: '(app)/event/[id]/manage/approvals',
    href: `/event/${E}/manage/approvals`,
    states: LIST,
  },
  {
    screen: 'manage-attendees',
    route: '(app)/event/[id]/manage/attendees',
    href: `/event/${E}/manage/attendees`,
    states: LIST,
  },
  {
    screen: 'manage-invite',
    route: '(app)/event/[id]/manage/invite',
    href: `/event/${E}/manage/invite`,
    states: DATA,
  },
  {
    screen: 'manage-review-queue',
    route: '(app)/event/[id]/manage/review-queue',
    href: `/event/${E}/manage/review-queue`,
    states: LIST,
  },
  {
    screen: 'manage-settings',
    route: '(app)/event/[id]/manage/settings',
    href: `/event/${E}/manage/settings`,
    states: DATA,
  },

  // Over the shell.
  {
    screen: 'photo',
    route: '(app)/photo/[eventId]/[mediaId]',
    href: `/photo/${E}/${mediaId(4)}`,
    states: PHOTO,
    roles: HOME_ROLES,
  },
  {
    screen: 'blur',
    route: '(app)/blur/[eventId]/[mediaId]',
    href: `/blur/${E}/${mediaId(4)}`,
    states: DATA,
  },
  {
    screen: 'review-flag',
    route: '(app)/review-flag/[eventId]/[mediaId]',
    href: `/review-flag/${E}/${mediaId(5)}`,
    states: DATA,
  },
  {
    screen: 'my-media-item',
    route: '(app)/my-media/[eventId]/[itemId]',
    href: `/my-media/${E}/catalog-item`,
    states: STATIC,
  },
  { screen: 'capture', route: '(app)/capture/[eventId]', href: `/capture/${E}`, states: STATIC },
  {
    screen: 'scan-venue',
    route: '(app)/scan-venue/[eventId]',
    href: `/scan-venue/${E}`,
    states: STATIC,
  },
  {
    screen: 'scan-result',
    route: '(app)/scan-result/[eventId]',
    href: `/scan-result/${E}`,
    states: STATIC,
  },
  {
    screen: 'attendee',
    route: '(app)/attendee/[eventId]/[userId]',
    href: `/attendee/${E}/${IDS.bilal}`,
    // A cold link to the sheet returns to Attendees unless the list has loaded (D-143), so the
    // catalog loads it first. That leaves the loaded state only.
    states: STATIC,
    preload: 'attendees',
  },
  {
    screen: 'references',
    route: '(app)/references/[eventId]',
    href: `/references/${E}`,
    states: LIST,
  },
  {
    screen: 'sub-event',
    route: '(app)/sub-event/[eventId]/[subEventId]/index',
    href: `/sub-event/${E}/${IDS.nikah}`,
    states: DATA,
    roles: ALL_ROLES,
  },
  {
    screen: 'sub-event-delay',
    route: '(app)/sub-event/[eventId]/[subEventId]/delay',
    href: `/sub-event/${E}/${IDS.nikah}/delay`,
    states: STATIC,
  },
  {
    screen: 'venue-qr',
    route: '(app)/venue-qr/[eventId]/[venueId]',
    href: `/venue-qr/${E}/${IDS.venueHall}`,
    states: DATA,
  },

  // Event Preferences.
  {
    screen: 'event-preferences',
    route: '(app)/event-preferences/[eventId]/index',
    href: `/event-preferences/${E}`,
    states: ['loading', 'loaded', 'error', 'dnp-subject'],
  },
  {
    screen: 'event-preferences-account-settings',
    route: '(app)/event-preferences/[eventId]/account-settings',
    href: `/event-preferences/${E}/account-settings`,
    states: DATA,
  },
  {
    screen: 'event-preferences-dnp',
    route: '(app)/event-preferences/[eventId]/dnp',
    href: `/event-preferences/${E}/dnp`,
    states: ['loading', 'empty', 'loaded', 'error', 'dnp-subject'],
    // The row that tells them apart is below the fold.
    sameLook: [['loading', 'error']],
  },
  {
    screen: 'event-preferences-references',
    route: '(app)/event-preferences/[eventId]/references',
    href: `/event-preferences/${E}/references`,
    states: LIST,
  },
  {
    screen: 'event-preferences-about',
    route: '(app)/event-preferences/[eventId]/about',
    href: `/event-preferences/${E}/about`,
    states: STATIC,
  },
  {
    screen: 'event-preferences-change-password',
    route: '(app)/event-preferences/[eventId]/change-password',
    href: `/event-preferences/${E}/change-password`,
    states: STATIC,
  },
  {
    screen: 'event-preferences-delete-account',
    route: '(app)/event-preferences/[eventId]/delete-account',
    href: `/event-preferences/${E}/delete-account`,
    states: STATIC,
  },
  {
    screen: 'event-preferences-licenses',
    route: '(app)/event-preferences/[eventId]/licenses',
    href: `/event-preferences/${E}/licenses`,
    states: STATIC,
  },
  {
    screen: 'event-preferences-storage',
    route: '(app)/event-preferences/[eventId]/storage',
    href: `/event-preferences/${E}/storage`,
    states: STATIC,
  },
];

// Routes with no screen of their own: the layouts, and the catalog itself.
export function isCatalogued(route: string): boolean {
  return !/(^|\/)_layout$/.test(route) && !route.startsWith('catalog/');
}

export function findEntry(screen: string): CatalogEntry | undefined {
  return CATALOG_ENTRIES.find((entry) => entry.screen === screen);
}
