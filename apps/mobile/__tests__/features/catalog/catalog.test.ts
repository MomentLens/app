import { beforeAll, describe, expect, it, jest } from '@jest/globals';
import { Thumbhash, type PresignedImage } from '@momentlens/shared-types';
import { dirname } from 'node:path';

import type * as Gate from '@/features/consent/gate';
import type * as Api from '@/lib/api';
import type * as Images from '@/lib/images';
import type * as QueryClient from '@/lib/query-client';
import type * as Entries from '@/features/catalog/entries';
import type * as Navigation from '@/features/catalog/navigation';
import type * as Pictures from '@/features/catalog/pictures';
import type * as Session from '@/features/catalog/session';
import type * as Transport from '@/features/catalog/transport';
import type * as World from '@/features/catalog/world';

// The screen catalog's negative tests (S-33 card, D-198). They run the real request layer in
// catalog mode, so every answer goes through the same shared-types schema a real one does.

const mockStorage = new Map<string, string | number>();
jest.mock('react-native-mmkv', () => ({
  createMMKV: () => ({
    getString: (key: string) => mockStorage.get(key),
    getNumber: (key: string) => mockStorage.get(key),
    set: (key: string, value: string | number) => mockStorage.set(key, value),
    remove: (key: string) => mockStorage.delete(key),
  }),
}));
jest.mock('expo-network', () => ({ addNetworkStateListener: () => ({ remove() {} }) }));
jest.mock('nativewind', () => ({ colorScheme: { set: () => undefined } }));
// A real session must never be consulted: the catalog answers before api.ts asks for a token.
const mockGetSession = jest.fn(() => {
  throw new Error('The catalog asked Supabase for a session.');
});
jest.mock('@/lib/supabase', () => ({
  supabase: { auth: { getSession: mockGetSession, stopAutoRefresh: () => Promise.resolve() } },
  storedSessionUserId: () => null,
  removeStoredSession: () => undefined,
}));

const realFetch = globalThis.fetch;
const RealDate = Date;

let api: typeof Api;
let gate: typeof Gate;
let images: typeof Images;
let entries: typeof Entries;
let navigation: typeof Navigation;
let pictures: typeof Pictures;
let queries: typeof QueryClient;
let session: typeof Session;
let transport: typeof Transport;
let world: typeof World;

beforeAll(() => {
  jest.isolateModules(() => {
    api = jest.requireActual('@/lib/api');
    gate = jest.requireActual('@/features/consent/gate');
    images = jest.requireActual('@/lib/images');
    entries = jest.requireActual('@/features/catalog/entries');
    navigation = jest.requireActual('@/features/catalog/navigation');
    pictures = jest.requireActual('@/features/catalog/pictures');
    queries = jest.requireActual('@/lib/query-client');
    session = jest.requireActual('@/features/catalog/session');
    transport = jest.requireActual('@/features/catalog/transport');
    world = jest.requireActual('@/features/catalog/world');
  });
});

function enter(state: World.CatalogState, role: World.CatalogRole = 'admin') {
  session.enterCatalog({
    state,
    role,
    theme: 'light',
    auth: 'signedIn',
    consentRequired: false,
    unavailable: false,
  });
}

// Every answer the world gives, through the real api.ts functions and their schemas.
async function everyAnswer() {
  const E = world.IDS.event;
  const ids = [1, 2, 3, 4, 5, 6, 7, 8].map(world.mediaId);
  const answers: unknown[] = [
    await api.getHealth(),
    await api.getMyProfile(),
    await api.listEvents(),
    await api.getEvent(E),
    await api.markEventViewed(E),
    await api.listSubEvents(E),
    await api.getAlbumStatus(E),
    await api.listAlbum(E),
    await api.getMediaImages(E, { mediaIds: ids, size: 'thumbnail' }),
    await api.getMediaImages(E, { mediaIds: ids, size: 'full' }),
    await api.listUploaders(E),
    await api.listPeople(E),
    await api.getEventSettings(E),
    await api.listInvites(world.IDS.me, E),
    await api.listVenueQrs(world.IDS.me, E),
    await api.listAttendees(E),
    await api.listAttendees(E, {
      role: 'guest',
      subEventId: world.IDS.nikah,
      checkIn: 'checked_in',
    }),
    await api.listPendingRequests(E),
    await api.resolveInvite({ token: world.INVITE_TOKENS.guest }),
    await api.getMediaStatus(E, { mediaIds: ids }),
    await api.listFlaggedPhotos(E),
    await api.listReviewBlurRegions(E),
    await api.listReferences(world.IDS.me, E),
  ];
  for (const id of ids) {
    answers.push(
      await api.listPhotoFaces(E, id),
      await api.getMediaDetail(id),
      await api.listBlurRegions(id),
    );
  }
  return answers;
}

function presignedImages(value: unknown, found: PresignedImage[] = []): PresignedImage[] {
  if (Array.isArray(value)) value.forEach((v) => presignedImages(v, found));
  else if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.url === 'string' && typeof record.cacheKey === 'string')
      found.push(record as unknown as PresignedImage);
    else Object.values(record).forEach((v) => presignedImages(v, found));
  }
  return found;
}

const ANSWERING = ['empty', 'loaded', 'dnp-subject', 'dnp-other'] as const;

describe('the screen catalog', () => {
  it('parses every fixture through its schema, in every state and role', async () => {
    for (const state of ANSWERING)
      for (const role of world.CATALOG_ROLES) {
        enter(state, role);
        await expect(everyAnswer()).resolves.toBeDefined();
      }
    expect(mockGetSession).not.toHaveBeenCalled();
    // Every request above found its fixture, so none fell through to the 404 the index lists.
    expect([...transport.unanswered]).toEqual([]);
  });

  it('leaves a pending invite for Join Confirm and takes back only its own', () => {
    const real = JSON.stringify({
      lookup: { code: 'K7MPQ3' },
      eventName: 'A real event',
      role: 'guest',
    });
    session.leavePendingInvite(true);
    expect(mockStorage.get('pending-invite')).toContain(world.INVITE_TOKENS.guest);
    session.leavePendingInvite(false);
    expect(mockStorage.has('pending-invite')).toBe(false);
    mockStorage.set('pending-invite', real);
    session.leavePendingInvite(false);
    expect(mockStorage.get('pending-invite')).toBe(real);
    mockStorage.clear();
  });

  it('throws on a real network call', () => {
    enter('loaded');
    expect(globalThis.fetch).not.toBe(realFetch);
    expect(() => globalThis.fetch('https://api.momentlens.me/events')).toThrow(
      'makes no network calls',
    );
  });

  it('freezes the clock', () => {
    enter('loaded');
    expect(Date.now()).toBe(world.FROZEN_NOW);
    expect(new Date().getTime()).toBe(world.FROZEN_NOW);
    expect(new Date('2026-01-01T00:00:00.000Z').getTime()).toBe(
      RealDate.parse('2026-01-01T00:00:00.000Z'),
    );
  });

  // Root invariant 3: no fixture URL reaches any host, and the app never uses one.
  it('keeps every fixture image on catalog.invalid and shows the bundled picture', async () => {
    for (const state of ANSWERING) {
      enter(state);
      const found = presignedImages(await everyAnswer());
      expect(found.length).toBeGreaterThan(0);
      for (const image of found) {
        expect(new URL(image.url).hostname).toBe('catalog.invalid');
        const source = images.presignedSource(image);
        expect(source).toBe(pictures.pictureFor(image.url));
        expect(source).not.toHaveProperty('uri', image.url);
      }
    }
  });

  // Root invariant 2: a picture cached in one state never shows in another.
  it('gives each photo a distinct cache key in each state', () => {
    const keys = new Set<string>();
    let count = 0;
    for (const state of world.CATALOG_STATES)
      for (let n = 1; n <= 8; n++)
        for (const size of ['thumbnail', 'full'] as const) {
          keys.add(world.mediaImage(n, size, state).cacheKey);
          count++;
        }
    expect(keys.size).toBe(count);
  });

  it('shows the subject their own variant and everyone else the blurred one', () => {
    // Photo 4 shows the viewer; photo 5 does not.
    expect(world.mediaImage(4, 'full', 'dnp-subject')).toMatchObject({ isOwnVariant: true });
    expect(world.mediaImage(4, 'full', 'dnp-other').url).toContain('photo-4-blurred');
    expect(world.mediaImage(4, 'full', 'dnp-other')).toMatchObject({ isOwnVariant: false });
    expect(world.mediaImage(5, 'full', 'dnp-subject')).toMatchObject({ isOwnVariant: false });
    expect(world.mediaImage(4, 'full', 'loaded').url).not.toContain('blurred');
  });

  // The contract turns a malformed hash into null, so a typo in a fixture would only lose the
  // placeholder and say nothing.
  it('gives every photo the thumbhash of the version it shows', () => {
    for (const state of world.CATALOG_STATES)
      for (let n = 1; n <= 8; n++)
        expect(Thumbhash.safeParse(world.mediaImage(n, 'thumbnail', state).thumbhash).success).toBe(
          true,
        );
    // Photo 7 shows the viewer and its patch is large enough to change the hash.
    const own = world.mediaImage(7, 'full', 'dnp-subject');
    const other = world.mediaImage(7, 'full', 'dnp-other');
    expect(own.thumbhash).not.toBe(other.thumbhash);
    expect(world.mediaImage(7, 'thumbnail', 'dnp-other').thumbhash).toBe(other.thumbhash);
  });

  it('answers 500 in the error state, with /health still ok', async () => {
    enter('error');
    await expect(api.getEvent(world.IDS.event)).rejects.toMatchObject({ status: 500 });
    await expect(api.getHealth()).resolves.toMatchObject({ database: 'ok' });
  });

  it('never answers in the loading state until the caller cancels', async () => {
    enter('loading');
    const controller = new AbortController();
    const pending = api.getEvent(world.IDS.event, controller.signal);
    let settled = false;
    void pending.then(
      () => (settled = true),
      () => (settled = true),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  // The root Stack opens the app only once the consent gate says accepted. With no profile, as in
  // the loading and error states, the gate would hold every app screen behind Consent or nothing.
  it('opens the consent gate without a profile, except for the Consent screen', () => {
    const noProfile = { data: undefined, failed: true };
    enter('error');
    expect(gate.consentGate(world.IDS.me, gate.readKeptConsent(world.IDS.me), noProfile)).toBe(
      'accepted',
    );
    session.enterCatalog({
      state: 'loaded',
      role: 'admin',
      theme: 'light',
      auth: 'signedIn',
      consentRequired: true,
      unavailable: false,
    });
    expect(gate.consentGate(world.IDS.me, gate.readKeptConsent(world.IDS.me), noProfile)).toBe(
      'required',
    );
    mockStorage.clear();
  });

  // Both use the query client from the same module registry as the session, so they read the flag
  // enterCatalog set rather than a fresh copy that is always off.
  it('shows the privacy notice to everyone but the person who is blurred for them', () => {
    const notices = (state: World.CatalogState) =>
      [1, 2, 3, 4, 5, 6, 7, 8].filter((n) => world.mediaDetail(n, state).hasPrivacyBlur).length;
    expect(notices('dnp-other')).toBeGreaterThan(0);
    expect(notices('dnp-subject')).toBe(0);
    expect(notices('loaded')).toBe(0);
  });

  it('never saves the query cache while it is on', async () => {
    enter('loaded');
    // The fixture user's kept consent is the one thing the catalog stores on purpose.
    const before = new Set(mockStorage.keys());
    await queries.queryPersister.persistClient({
      timestamp: 1,
      buster: '',
      clientState: { queries: [], mutations: [] },
    });
    // The persister throttles writes to one a second.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    expect([...mockStorage.keys()].filter((key) => !before.has(key))).toEqual([]);
  });

  it('never restores the saved cache while it is on, and leaves it on disk', async () => {
    const saved = JSON.stringify({
      userId: 'someone-real',
      client: { timestamp: Date.now(), buster: '', clientState: { queries: [], mutations: [] } },
    });
    mockStorage.set('momentlens-queries', saved);
    enter('loaded');
    await expect(queries.queryPersister.restoreClient()).resolves.toBeUndefined();
    expect(mockStorage.get('momentlens-queries')).toBe(saved);
    mockStorage.delete('momentlens-queries');
  });

  it('defaults catalog taps and bare links to loaded while honoring explicit states', () => {
    // A live invite hands over to Join Confirm, so its own screen is never loaded.
    for (const entry of entries.CATALOG_ENTRIES) {
      expect(navigation.defaultCatalogState(entry)).toBe(
        entry.screen === 'invite' ? 'loading' : 'loaded',
      );
    }
    expect(navigation.resolveCatalogParams({ screen: 'event-home' })).toMatchObject({
      state: 'loaded',
      role: 'admin',
      theme: 'light',
    });
    expect(
      navigation.resolveCatalogParams({ screen: 'event-home', state: 'loading' }),
    ).toMatchObject({
      state: 'loading',
    });
  });

  // The root Stack as Expo Router 58 keeps it: a complete state, with routeNames and routeKeySeq.
  const rootStack = (focused: { name: string; key: string }) => ({
    key: 'root-stack-key',
    index: 2,
    routeKeySeq: 3,
    type: 'stack',
    stale: false as const,
    routeNames: ['(app)', '(auth)', 'catalog/[screen]', 'catalog/index'],
    routes: [{ name: '(app)', key: '(app)-1' }, { name: '(app)', key: '(app)-2' }, focused],
  });
  const resetFor = (stack: ReturnType<typeof rootStack>) => {
    const dispatch = jest.fn();
    navigation.keepOnlyCatalog({
      isReady: () => true,
      getRootState: () => ({
        key: 'container-key',
        index: 0,
        routes: [{ name: '__root', state: stack }],
      }),
      dispatch,
    });
    return dispatch;
  };

  it('prunes earlier routes from the nested Stack before opening a catalog screen', () => {
    for (const catalogName of ['catalog/[screen]', 'catalog/index']) {
      const focused = { name: catalogName, key: 'catalog-key' };
      const dispatch = resetFor(rootStack(focused));
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch).toHaveBeenCalledWith({
        type: 'RESET',
        target: 'root-stack-key',
        payload: {
          key: 'root-stack-key',
          index: 0,
          routeKeySeq: 3,
          type: 'stack',
          stale: false,
          routeNames: ['(app)', '(auth)', 'catalog/[screen]', 'catalog/index'],
          routes: [focused],
        },
      });
    }
  });

  // Expo Router 58 drops a partial RESET with a warning and keeps every route (S-38, #296). This
  // runs the router's own Stack reducer, so a payload it would ignore fails here, not on a phone.
  it("sends a RESET that Expo Router 58's Stack router applies, where a partial one is ignored", () => {
    // The routers module alone: the package index pulls in native-stack code Jest cannot load.
    // If an upgrade moves this file, the test fails loudly, and the upgrade slice re-checks RESET.
    const routersPath = `${dirname(require.resolve('expo-router/package.json'))}/build/react-navigation/routers`;
    const { StackRouter, RouterActionHandling } = jest.requireActual<{
      StackRouter: typeof import('expo-router').StackRouter;
      RouterActionHandling: typeof import('expo-router').RouterActionHandling;
    }>(routersPath);
    const router = StackRouter({});
    const focused = { name: 'catalog/[screen]', key: 'catalog-key' };
    const stack = rootStack(focused);
    const options = { routeNames: stack.routeNames, routeGetIdList: {} };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const partial = router.getStateForAction(
        stack as never,
        { type: 'RESET', payload: { index: 0, routes: [focused] }, target: stack.key } as never,
        options,
      );
      expect(partial).toBe(RouterActionHandling.Unhandled);

      const [[action]] = resetFor(stack).mock.calls as [[never]];
      const result = router.getStateForAction(stack as never, action, options);
      expect(result).not.toBe(RouterActionHandling.Unhandled);
      expect(result).not.toBeNull();
      const next = (result as { state: ReturnType<typeof rootStack> }).state;
      expect(next.key).toBe('root-stack-key');
      expect(next.index).toBe(0);
      expect(next.routes).toEqual([focused]);
    } finally {
      warn.mockRestore();
    }
  });

  it('leaves the Stack untouched when navigation is not ready or only catalog is mounted', () => {
    const notReadyDispatch = jest.fn();
    navigation.keepOnlyCatalog({
      isReady: () => false,
      getRootState: () => undefined,
      dispatch: notReadyDispatch,
    });
    expect(notReadyDispatch).not.toHaveBeenCalled();

    const singleRouteDispatch = jest.fn();
    navigation.keepOnlyCatalog({
      isReady: () => true,
      getRootState: () => ({
        key: 'container-key',
        index: 0,
        routes: [
          {
            name: '__root',
            state: {
              key: 'root-stack-key',
              index: 0,
              routes: [{ name: 'catalog/[screen]' }],
            },
          },
        ],
      }),
      dispatch: singleRouteDispatch,
    });
    expect(singleRouteDispatch).not.toHaveBeenCalled();
  });
});
