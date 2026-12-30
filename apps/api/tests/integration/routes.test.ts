// Every route the app serves, against its negative tests (apps/api/AGENTS.md, ax-verify-loop-07). A new
// route fails here until it refuses a caller with no session and names the test that sends it the
// wrong person. The second half is a pointer: that test proves the refusal, this one that it exists.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';

import { createApp } from '../../src/app';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';

// Open to anyone: /health for the uptime probe, and an invite's preview before sign-up (D-115).
const PUBLIC = ['GET /health', 'POST /invites/resolve'];

// Called by nginx alone, which refuses them from outside. A signed link is the permission, not a
// session (D-209).
const NGINX_ONLY = ['GET /internal/files/check', 'GET /internal/files/moved'];

// The file under tests/ and a piece of the negative test's title.
const NEGATIVE_TESTS: Record<string, [file: string, title: string]> = {
  'GET /internal/files/check': ['unit/files.test.ts', 'is refused with %s'],
  'GET /internal/files/moved': [
    'integration/files-nginx.test.ts',
    'gives no R2 link to a caller with a bad signature',
  ],
  'GET /profiles/me': ['integration/profiles.test.ts', "never returns A's row to B"],
  'PATCH /profiles/me': ['integration/profiles.test.ts', 'updates only the caller row'],
  'POST /profiles/me/consent': [
    'integration/profiles.test.ts',
    "records B's acceptance for B only",
  ],
  'POST /profiles/me/avatar-upload': ['integration/avatar.test.ts', "in the caller's own folder"],
  'PUT /profiles/me/avatar': [
    'integration/avatar.test.ts',
    "answers 409 for another user's uploadId",
  ],
  'PUT /profiles/me/push-token': [
    'integration/push-tokens.test.ts',
    'moves a token another account held',
  ],
  'DELETE /profiles/me/push-token': [
    'integration/push-tokens.test.ts',
    "never deletes another account's token",
  ],
  'POST /events': [
    'integration/events.test.ts',
    "never returns A's event to B reusing A's requestId",
  ],
  'GET /events': ['integration/events.test.ts', "never another user's"],
  'GET /events/:eventId': [
    'integration/events.test.ts',
    "refuses A for another event, though A is this event's Admin",
  ],
  'GET /events/:eventId/settings': [
    'integration/events.test.ts',
    "refuses A for another event, though A is this event's Admin",
  ],
  'PATCH /events/:eventId/settings': [
    'integration/events.test.ts',
    "refuses A for another event, though A is this event's Admin",
  ],
  'GET /events/:eventId/album': [
    'integration/events.test.ts',
    "refuses A for another event, though A is this event's Admin",
  ],
  'PUT /events/:eventId/album': [
    'integration/events.test.ts',
    "refuses A for another event, though A is this event's Admin",
  ],
  'POST /events/:eventId/cover-upload': [
    'integration/events.test.ts',
    "refuses A for another event's cover",
  ],
  'PUT /events/:eventId/cover': ['integration/events.test.ts', 'never HEADs the object'],
  'POST /events/:eventId/viewed': ['integration/events.test.ts', "never writes A's visit there"],
  'POST /events/:eventId/do-not-publish': [
    'integration/events.test.ts',
    'POST /events/{eventId}/do-not-publish',
  ],
  'POST /events/:eventId/delete': ['integration/events.test.ts', 'POST /events/{eventId}/delete'],
  'POST /events/:eventId/archive': ['integration/events.test.ts', 'POST /events/{eventId}/archive'],
  'POST /invites/resolve': ['integration/invites.test.ts', "never another member's"],
  'POST /invites/join': ['integration/invites.test.ts', 'refuses a body naming a user'],
  'DELETE /events/:eventId/join-request': [
    'integration/invites.test.ts',
    "leaves A's in the same event",
  ],
  'GET /events/:eventId/invites': [
    'integration/invite-management.test.ts',
    'refuses an Admin asking for another event',
  ],
  'POST /events/:eventId/invites/regenerate': [
    'integration/invite-management.test.ts',
    'refuses an Admin asking for another event',
  ],
  'GET /events/:eventId/venue-qrs': [
    'integration/venue-qrs.test.ts',
    'refuses an Admin asking for another event',
  ],
  'POST /events/:eventId/venue-qrs/:venueId/regenerate': [
    'integration/venue-qrs.test.ts',
    'refuses an Admin asking for another event',
  ],
  'GET /events/:eventId/attendees': ['integration/attendees.test.ts', 'denies another event'],
  'PATCH /events/:eventId/attendees/:userId/role': [
    'integration/attendees.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/attendees/:userId/remove': [
    'integration/attendees.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/attendees/:userId/block': [
    'integration/attendees.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/attendees/:userId/force-verify': [
    'integration/attendees.test.ts',
    'refuses another event and a deleted event before the grant',
  ],
  'GET /events/:eventId/join-requests': [
    'integration/join-requests.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/join-requests/approve': [
    'integration/join-requests.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/join-requests/reject': [
    'integration/join-requests.test.ts',
    'denies another event',
  ],
  'POST /events/:eventId/join-requests/:userId/block': [
    'integration/join-requests.test.ts',
    'denies another event',
  ],
  'GET /events/:eventId/sub-events': [
    'integration/sub-events.test.ts',
    'answers %s 403 not_member',
  ],
  'POST /events/:eventId/sub-events': [
    'integration/sub-events.test.ts',
    'answers %s 403 wrong_role, and writes nothing',
  ],
  'PATCH /sub-events/:subEventId': [
    'integration/sub-events.test.ts',
    "answers an Admin 403 not_member for another event's sub-event",
  ],
  'DELETE /sub-events/:subEventId': [
    'integration/sub-events.test.ts',
    "answers an Admin 403 not_member for another event's sub-event",
  ],
  'GET /events/:eventId/changes': [
    'integration/changes.test.ts',
    'refuses the %s caller with 403 not_member',
  ],
  'GET /events/:eventId/media': ['integration/album.test.ts', 'refuses ${who} with 403 not_member'],
  'GET /events/:eventId/media/uploaders': [
    'integration/album.test.ts',
    'refuses ${who} with 403 not_member',
  ],
  'GET /events/:eventId/media/people': [
    'integration/faces.test.ts',
    'refuses ${who} with 403 not_member',
  ],
  'GET /events/:eventId/media/:mediaId/faces': [
    'integration/faces.test.ts',
    'refuses ${who} with 403 not_member',
  ],
  'POST /events/:eventId/media/images': [
    'integration/media-images.test.ts',
    "no response to A holds B's key",
  ],
  'POST /events/:eventId/media/status': [
    'integration/media.test.ts',
    "omits another member's ids for %s",
  ],
  'POST /events/:eventId/media/preflight': [
    'integration/media.test.ts',
    'answers %s 403 not_member, and reaches no store',
  ],
  'POST /media/:mediaId/complete': [
    'integration/media.test.ts',
    "answers %s 403 not_uploader for someone else's photo",
  ],
  'GET /media/:mediaId': [
    'unit/media-delete.test.ts',
    'answers ${who} 404 not_found, as for an id',
  ],
  'DELETE /media/:mediaId': [
    'unit/media-delete.test.ts',
    "refuses another Guest deleting someone else's photo",
  ],
  'POST /media/:mediaId/flags': ['unit/photo-flags.test.ts', 'refuses ${who} with 403 not_member'],
  'POST /media/:mediaId/blur-regions': [
    'integration/blur-regions.test.ts',
    'refuses ${who} with 403 not_member',
  ],
  'GET /media/:mediaId/blur-regions': [
    'integration/blur-regions.test.ts',
    'refuses ${who} with 403 not_member',
  ],
  'DELETE /blur-regions/:regionId': [
    'integration/blur-regions.test.ts',
    "refuses a Guest removing another person's region",
  ],
  'GET /events/:eventId/review-queue/flags': [
    'integration/review-queue.test.ts',
    'refuses %s with 403 wrong_role',
  ],
  'POST /media/:mediaId/flags/keep': [
    'integration/review-queue.test.ts',
    'refuses %s with 403 wrong_role',
  ],
  'GET /events/:eventId/review-queue/blur-regions': [
    'integration/review-queue.test.ts',
    'refuses %s with 403 wrong_role',
  ],
  'POST /blur-regions/:regionId/keep': [
    'integration/review-queue.test.ts',
    'refuses %s with 403 wrong_role',
  ],
  'GET /events/:eventId/references': [
    'integration/references.test.ts',
    'answers %s 403 not_member, and touches no row or object',
  ],
  'POST /events/:eventId/references/upload': [
    'integration/references.test.ts',
    'answers %s 403 not_member, and touches no row or object',
  ],
  'PUT /events/:eventId/references/:referenceId': [
    'integration/references.test.ts',
    "answers 404 not_found for another user's reference id",
  ],
  'DELETE /events/:eventId/references/:referenceId': [
    'integration/references.test.ts',
    "answers 404 for the caller's reference from another event",
  ],
};

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
  handle: { stack?: Layer[] };
}

function routesIn(stack: Layer[]): string[] {
  return stack.flatMap(({ route, handle }) => {
    if (route === undefined) return routesIn(handle.stack ?? []);
    return Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`);
  });
}

const ROUTES = routesIn((createApp(testDeps()).router as unknown as { stack: Layer[] }).stack);

let app: RunningApp;
beforeAll(async () => {
  app = await startApp(testDeps());
});
afterAll(async () => {
  await app.close();
});

it('names a negative test for every route, and no route that is gone', () => {
  const needed = ROUTES.filter((route) => route !== 'GET /health');
  expect(needed.length).toBeGreaterThan(0);
  expect(Object.keys(NEGATIVE_TESTS).sort()).toEqual(needed.sort());
});

it.each(Object.entries(NEGATIVE_TESTS))(
  '%s has the negative test it names',
  (_route, [file, title]) => {
    expect(readFileSync(join(__dirname, '..', file), 'utf8')).toContain(title);
  },
);

describe('a caller with no session', () => {
  it.each(ROUTES.filter((route) => ![...PUBLIC, ...NGINX_ONLY].includes(route)))(
    'gets 401 from %s',
    async (route) => {
      const [method = '', path = ''] = route.split(' ');
      const url = path.replace(/:\w+/g, '2f1c7a36-8a51-4c43-9b7c-6f2a1d0e5b11');
      const response = await fetch(`${app.baseUrl}${url}`, { method });
      expect(response.status).toBe(401);
    },
  );

  it.each(NGINX_ONLY)('gets 403 from %s with no signed link', async (route) => {
    const response = await fetch(`${app.baseUrl}${route.split(' ')[1]}`, { redirect: 'manual' });
    expect(response.status).toBe(403);
  });
});
