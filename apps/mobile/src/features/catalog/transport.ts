// The screen catalog's request layer (D-198). While the catalog is on, src/lib/api.ts hands every
// request here instead of to the network, and parses the answer with the same shared-types schema
// as a real one, so a fixture that drifts from the contract fails as a real answer would.
//
// - loading: the request never answers, until the caller cancels it.
// - error: every request but /health answers 500 internal_error, and /health answers ok, so the
//   screen draws its own error rather than Supabase Unavailable.
// - empty: every list is empty, where its schema allows an empty list.
// - loaded, dnp-subject, dnp-other: the world as it is, with each viewer's file (world.ts).
//
// A request the world has no answer for is 404 not_found, and the catalog index lists it, so a
// missing fixture shows up rather than passing as an empty screen.
import { catalogSession } from '@/features/catalog/state';
import * as world from '@/features/catalog/world';

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Answer = { status: number; body: unknown };
type Handler = (match: RegExpMatchArray, body: unknown) => Answer;

const ok = (body: unknown): Answer => ({ status: 200, body });
const UUID = '([0-9a-f-]{36})';

// Requests no fixture answers yet, for the catalog index to show.
export const unanswered = new Set<string>();

function routes(): [Method, RegExp, Handler][] {
  const { state, role, consentRequired } = catalogSession();
  const empty = state === 'empty';
  return [
    [
      'GET',
      /^\/health$/,
      () => ok({ status: 'ok', database: 'ok', checkedAt: new Date().toISOString() }),
    ],
    ['GET', /^\/profiles\/me$/, () => ok(world.profile(state, consentRequired))],
    [
      'GET',
      /^\/events$/,
      () =>
        ok({
          events: empty ? [] : world.eventList(role, state),
          joinRequests: empty ? [] : world.joinRequests(),
        }),
    ],
    ['POST', /^\/invites\/resolve$/, () => ok(world.invitePreview(state))],
    [
      'GET',
      new RegExp(`^/events/${UUID}/settings$`),
      () => ok({ settings: world.settings(state) }),
    ],
    ['GET', new RegExp(`^/events/${UUID}/invites$`), () => ok({ invites: world.invites() })],
    ['GET', new RegExp(`^/events/${UUID}/venue-qrs$`), () => ok({ venueQrs: world.venueQrs() })],
    [
      'GET',
      new RegExp(`^/events/${UUID}/attendees(\\?.*)?$`),
      () => ok({ attendees: empty ? [] : world.attendees(role, state), nextCursor: null }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/join-requests(\\?.*)?$`),
      () =>
        ok({
          requests: empty ? [] : world.pendingRequests(),
          nextCursor: null,
          guestPlacesLeft: 42,
        }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/review-queue/flags(\\?.*)?$`),
      () => {
        const photos = empty ? [] : world.flaggedPhotos(state);
        return ok({ photos, openCount: photos.length, nextCursor: null });
      },
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/review-queue/blur-regions(\\?.*)?$`),
      () => {
        const regions = empty ? [] : world.reviewBlurRegions(state);
        return ok({ regions, openCount: regions.length, nextCursor: null });
      },
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/references$`),
      () => ok({ references: empty ? [] : world.references(state) }),
    ],
    [
      'POST',
      new RegExp(`^/events/${UUID}/media/status$`),
      (_, body) => {
        // Only the caller's finished photos are named, and every one here has finished.
        const { mediaIds } = body as { mediaIds: string[] };
        const statuses = mediaIds
          .filter((mediaId) => world.photoNumber(mediaId) !== null)
          .map((mediaId) => ({ mediaId, status: 'published' as const }));
        return ok({ statuses });
      },
    ],
    [
      'GET',
      new RegExp(`^/media/${UUID}/blur-regions$`),
      (m) => ok({ regions: world.blurRegions(world.photoNumber(m[1]) ?? 0) }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}$`),
      () =>
        ok({
          event: world.event(role, state),
          verification: { everySubEvent: false, subEventIds: [world.IDS.mehndi, world.IDS.nikah] },
          dnpActivatedAt:
            state === 'dnp-subject' ? new Date(world.FROZEN_NOW - 86_400_000).toISOString() : null,
        }),
    ],
    [
      'POST',
      new RegExp(`^/events/${UUID}/viewed$`),
      () => ok({ lastViewedAt: new Date().toISOString() }),
    ],
    ['GET', new RegExp(`^/events/${UUID}/sub-events$`), () => ok({ subEvents: world.SUB_EVENTS })],
    [
      'GET',
      new RegExp(`^/events/${UUID}/album$`),
      () => ok({ albumOpen: true, uploadCount: empty ? 0 : 8, photographersWithoutUploads: [] }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/media(\\?.*)?$`),
      () =>
        ok({
          media: empty ? [] : world.albumMedia(state),
          sectionCounts: empty ? [] : world.sectionCounts(),
          nextCursor: null,
          changeNumber: 0,
        }),
    ],
    [
      'POST',
      new RegExp(`^/events/${UUID}/media/images$`),
      (_, body) => {
        const { mediaIds, size } = body as { mediaIds: string[]; size: 'thumbnail' | 'full' };
        const images: Record<string, unknown> = {};
        for (const mediaId of mediaIds) {
          const n = world.photoNumber(mediaId);
          if (n !== null) images[mediaId] = world.mediaImage(n, size, state);
        }
        return ok({ images });
      },
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/media/uploaders$`),
      () => ok({ uploaders: empty ? [] : world.uploaders(state) }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/media/people$`),
      () => ok({ people: empty ? [] : world.people(state) }),
    ],
    [
      'GET',
      new RegExp(`^/events/${UUID}/media/${UUID}/faces$`),
      (m) => ok({ faces: world.photoFaces(world.photoNumber(m[2]) ?? 1) }),
    ],
    [
      'GET',
      new RegExp(`^/media/${UUID}$`),
      (m) => ok(world.mediaDetail(world.photoNumber(m[1]) ?? 1, state)),
    ],
  ];
}

function respond({ status, body }: Answer): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function aborted(): Error {
  return Object.assign(new Error('The request was cancelled.'), { name: 'AbortError' });
}

export function answer(
  path: string,
  { method = 'GET', body, signal }: { method?: Method; body?: unknown; signal?: AbortSignal },
): Promise<Response> {
  const { state } = catalogSession();
  if (signal?.aborted) return Promise.reject(aborted());
  if (state === 'loading' && path !== '/health') {
    return new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(aborted()));
    });
  }
  if (state === 'error' && path !== '/health') {
    return Promise.resolve(
      respond({
        status: 500,
        body: { error: { code: 'internal_error', message: 'The catalog error state.' } },
      }),
    );
  }
  for (const [m, pattern, handler] of routes()) {
    const match = path.match(pattern);
    if (m === method && match) return Promise.resolve(respond(handler(match, body)));
  }
  unanswered.add(`${method} ${path}`);
  return Promise.resolve(
    respond({ status: 404, body: { error: { code: 'not_found', message: 'No fixture.' } } }),
  );
}
