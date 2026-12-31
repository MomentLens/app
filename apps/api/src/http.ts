import { createHash } from 'node:crypto';
import { parse } from 'node:querystring';

import * as Sentry from '@sentry/node';
import helmet from 'helmet';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';

import {
  HealthResponse,
  ListAlbumRequest,
  ListAlbumResponse,
  ListChangesRequest,
  ListChangesResponse,
  ListEventsRequest,
  ListEventsResponse,
  MediaImagesRequest,
  MediaImagesResponse,
  PreflightUploadRequest,
  PreflightUploadResponse,
} from '@momentlens/shared-types';

import type { AppDeps } from './app';
import { createPhotoStore } from './lib/files';
import { parseInput, PathId } from './middleware/body';
import { ApiError } from './middleware/errors';
import { listAlbum } from './services/album';
import { listChanges } from './services/changes';
import { listEvents } from './services/events';
import { preflightUpload } from './services/media';
import { serveMediaImages } from './services/media-images';

// S-62's framework-free half of the Hono and Elysia versions: everything Express, its middleware
// and server.ts do around a handler, so the benchmark compares frameworks and not missing checks.
// It never merges (D-219). S-65 reviews every check here again before it uses any of it.

const MAX_BODY_BYTES = 100 * 1024;
// server.ts gives a whole request 15 s.
const BODY_TIMEOUT_MS = 15_000;

export interface Call {
  request: Request;
  params: Record<string, string | undefined>;
}
interface Answer {
  status: number;
  body: unknown;
}
export type Handler = (call: Call) => Promise<Answer>;

const search = (url: string) => {
  const at = url.indexOf('?');
  return at === -1 ? '' : url.slice(at + 1);
};
// The path as the client sent it, without building a URL object.
const pathOf = (url: string) => {
  const start = url.indexOf('/', url.indexOf('://') + 3);
  if (start === -1) return '/';
  const end = url.indexOf('?', start);
  return end === -1 ? url.slice(start) : url.slice(start, end);
};

const BEARER = /^bearer +(\S+)$/i;
const refuseBody = (reason: string) =>
  new ApiError('invalid_request', `Body is not valid JSON: ${reason}`);

// express.json({ inflate: false }): the type, encoding, charset and size are checked before the
// body is read, and a body that is not application/json reaches the handler as undefined.
async function readJson(request: Request): Promise<unknown> {
  const { headers } = request;
  const length = headers.get('content-length');
  if (length === null && headers.get('transfer-encoding') === null) return undefined;
  const type = headers.get('content-type') ?? '';
  const [mime = '', ...rest] = type.split(';');
  if (mime.trim().toLowerCase() !== 'application/json') return undefined;
  const charset = /charset="?([^";\s]+)/i.exec(rest.join(';'))?.[1]?.toLowerCase();
  if (charset !== undefined && !charset.startsWith('utf-')) throw refuseBody('unsupported charset');
  const encoding = headers.get('content-encoding')?.toLowerCase();
  if (encoding !== undefined && encoding !== 'identity')
    throw refuseBody('content encoding unsupported');
  if (Number(length) > MAX_BODY_BYTES) throw refuseBody('request entity too large');

  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(refuseBody('request timed out')), BODY_TIMEOUT_MS);
  });
  let text: string;
  try {
    text = await Promise.race([length === null ? readCapped(request) : request.text(), late]);
  } finally {
    clearTimeout(timer);
  }
  if (text.length === 0) return {};
  if (!/^[\x20\x09\x0a\x0d]*[[{]/.test(text)) throw refuseBody('not an object or an array');
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw refuseBody(error instanceof Error ? error.message : 'unreadable body');
  }
}

// A chunked body names no size, so it is counted as it arrives.
async function readCapped(request: Request): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) throw refuseBody('request entity too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// helmet's headers, taken from helmet once, since it sends the same ones on every answer.
function fixedHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const res = {
    setHeader: (name: string, value: string) => (headers[name] = value),
    removeHeader: () => undefined,
  };
  helmet()({} as ExpressRequest, res as unknown as ExpressResponse, () => undefined);
  return {
    ...headers,
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

// The weak ETag Express puts on every answer.
const etagOf = (body: string) =>
  `W/"${Buffer.byteLength(body).toString(16)}-${createHash('sha1').update(body).digest('base64').slice(0, 27)}"`;

export function createHandlers(deps: AppDeps) {
  const photos = createPhotoStore(deps, deps.photoSpace, deps.logger);
  const mediaDeps = {
    events: deps.events,
    media: deps.media,
    presignPut: photos.presignPut,
    claimUpload: photos.claimUpload,
    deleteObject: photos.deleteObject,
    logger: deps.logger,
  };
  const imagesDeps = {
    events: deps.events,
    mediaImages: deps.mediaImages,
    presignView: photos.presignView,
  };

  async function user(request: Request): Promise<string> {
    const token = BEARER.exec(request.headers.get('authorization') ?? '')?.[1];
    const found = token === undefined ? null : await deps.verifyToken(token);
    if (found === null)
      throw new ApiError('no_session', 'Missing, invalid or expired access token');
    return found.id;
  }

  const handlers = {
    health: async () => {
      const database = await deps.checkDatabase();
      const body = HealthResponse.parse({
        status: database === 'ok' ? 'ok' : 'degraded',
        database,
        checkedAt: new Date().toISOString(),
      });
      return { status: body.status === 'ok' ? 200 : 503, body };
    },
    events: async ({ request }) => {
      const id = await user(request);
      const query = parseInput(ListEventsRequest, parse(search(request.url)));
      const list = await listEvents(deps.events, deps.presignGet, id, query);
      return { status: 200, body: ListEventsResponse.parse(list) };
    },
    album: async ({ request, params }) => {
      const id = await user(request);
      const eventId = parseInput(PathId, params.eventId);
      const query = parseInput(ListAlbumRequest, parse(search(request.url)));
      const page = await listAlbum(deps.events, deps.album, eventId, id, query);
      return { status: 200, body: ListAlbumResponse.parse(page) };
    },
    changes: async ({ request, params }) => {
      const id = await user(request);
      const eventId = parseInput(PathId, params.eventId);
      const query = parseInput(ListChangesRequest, parse(search(request.url)));
      const answer = await listChanges(deps.events, deps.changes, eventId, id, query);
      return { status: 200, body: ListChangesResponse.parse(answer) };
    },
    images: async ({ request, params }) => {
      const id = await user(request);
      const raw = await readJson(request);
      const eventId = parseInput(PathId, params.eventId);
      const answer = await serveMediaImages(
        imagesDeps,
        id,
        eventId,
        parseInput(MediaImagesRequest, raw),
      );
      return { status: 200, body: MediaImagesResponse.parse(answer) };
    },
    preflight: async ({ request, params }) => {
      const id = await user(request);
      const raw = await readJson(request);
      const eventId = parseInput(PathId, params.eventId);
      const { created, upload } = await preflightUpload(
        mediaDeps,
        id,
        eventId,
        parseInput(PreflightUploadRequest, raw),
      );
      return { status: created ? 201 : 200, body: PreflightUploadResponse.parse(upload) };
    },
    missing: ({ request }) => {
      throw new ApiError('not_found', `No route for ${request.method} ${pathOf(request.url)}`);
    },
  } satisfies Record<string, Handler>;
  return handlers;
}

export const ROUTES = [
  ['GET', '/health', 'health'],
  ['GET', '/events', 'events'],
  ['GET', '/events/:eventId/media', 'album'],
  ['GET', '/events/:eventId/changes', 'changes'],
  ['POST', '/events/:eventId/media/images', 'images'],
  ['POST', '/events/:eventId/media/preflight', 'preflight'],
] as const;

// Every other route Express registers, so the router searches a table of the same size. They
// answer 404 here: S-62 measures six calls.
export const OTHER_ROUTES: readonly string[] = [
  'GET /events/:eventId/attendees',
  'PATCH /events/:eventId/attendees/:userId/role',
  'POST /events/:eventId/attendees/:userId/remove',
  'POST /events/:eventId/attendees/:userId/block',
  'POST /events/:eventId/attendees/:userId/force-verify',
  'POST /media/:mediaId/blur-regions',
  'GET /media/:mediaId/blur-regions',
  'DELETE /blur-regions/:regionId',
  'POST /events',
  'GET /events/:eventId',
  'POST /events/:eventId/cover-upload',
  'PUT /events/:eventId/cover',
  'GET /events/:eventId/settings',
  'PATCH /events/:eventId/settings',
  'GET /events/:eventId/album',
  'PUT /events/:eventId/album',
  'POST /events/:eventId/viewed',
  'DELETE /events/:eventId/join-request',
  'POST /events/:eventId/do-not-publish',
  'POST /events/:eventId/delete',
  'POST /events/:eventId/archive',
  'GET /internal/files/check',
  'GET /internal/files/moved',
  'POST /invites/resolve',
  'POST /invites/join',
  'GET /events/:eventId/invites',
  'POST /events/:eventId/invites/regenerate',
  'GET /events/:eventId/join-requests',
  'POST /events/:eventId/join-requests/approve',
  'POST /events/:eventId/join-requests/reject',
  'POST /events/:eventId/join-requests/:userId/block',
  'GET /events/:eventId/media/uploaders',
  'GET /events/:eventId/media/people',
  'GET /events/:eventId/media/:mediaId/faces',
  'POST /events/:eventId/media/status',
  'POST /media/:mediaId/complete',
  'POST /media/:mediaId/flags',
  'GET /media/:mediaId',
  'DELETE /media/:mediaId',
  'GET /profiles/me',
  'PATCH /profiles/me',
  'POST /profiles/me/consent',
  'POST /profiles/me/avatar-upload',
  'PUT /profiles/me/avatar',
  'PUT /profiles/me/push-token',
  'DELETE /profiles/me/push-token',
  'GET /events/:eventId/references',
  'POST /events/:eventId/references/upload',
  'PUT /events/:eventId/references/:referenceId',
  'DELETE /events/:eventId/references/:referenceId',
  'GET /events/:eventId/review-queue/flags',
  'POST /media/:mediaId/flags/keep',
  'GET /events/:eventId/review-queue/blur-regions',
  'POST /blur-regions/:regionId/keep',
  'GET /events/:eventId/sub-events',
  'POST /events/:eventId/sub-events',
  'PATCH /sub-events/:subEventId',
  'DELETE /sub-events/:subEventId',
  'GET /events/:eventId/venue-qrs',
  'POST /events/:eventId/venue-qrs/:venueId/regenerate',
];

// Runs one request: request log, malformed paths, Sentry's scope, the handler, the error body.
export function createRunner({ logger }: Pick<AppDeps, 'logger'>) {
  const fixed = fixedHeaders();

  function send(request: Request, { status, body }: Answer, extra?: Record<string, string>) {
    const text = JSON.stringify(body);
    const etag = etagOf(text);
    // Named here because Hono answers HEAD with an empty copy, which would lose it.
    const length = String(Buffer.byteLength(text));
    const headers: Record<string, string> = {
      ...fixed,
      ...extra,
      ETag: etag,
      'Content-Length': length,
    };
    const fresh =
      status === 200 &&
      (request.method === 'GET' || request.method === 'HEAD') &&
      request.headers.get('if-none-match') === etag &&
      !/no-cache/.test(request.headers.get('cache-control') ?? '');
    if (fresh) {
      const { 'Content-Type': _type, 'Content-Length': _length, ...rest } = headers;
      return new Response(null, { status: 304, headers: rest });
    }
    return new Response(text, { status, headers });
  }

  function refuse(request: Request, error: unknown): Response {
    if (error instanceof ApiError) {
      const extra: Record<string, string> = {};
      if (error.status === 401) extra['WWW-Authenticate'] = 'Bearer';
      if (error.status === 429 && error.retryAfterSeconds !== undefined)
        extra['Retry-After'] = String(error.retryAfterSeconds);
      const body = { error: { code: error.code, message: error.message } };
      return send(request, { status: error.status, body }, extra);
    }
    // As Sentry.setupExpressErrorHandler does for a 500, before the body is written.
    Sentry.captureException(error, { mechanism: { type: 'auto.http.fetch', handled: false } });
    logger.error(
      { err: error, method: request.method, path: pathOf(request.url) },
      'request failed',
    );
    const body = { error: { code: 'internal_error', message: 'Internal error' } };
    return send(request, { status: 500, body });
  }

  return (route: string, handler: Handler, call: Call): Promise<Response> =>
    // One scope for each request, so two at once never share a report (instrument.ts).
    Sentry.withIsolationScope(async (scope) => {
      const { request } = call;
      const start = performance.now();
      scope.setSDKProcessingMetadata({
        normalizedRequest: {
          method: request.method,
          url: request.url,
          headers: Object.fromEntries(request.headers),
          query_string: search(request.url),
        },
      });
      let response: Response;
      try {
        try {
          decodeURIComponent(pathOf(request.url));
        } catch {
          throw new ApiError('invalid_request', 'Malformed request URI');
        }
        response = send(request, await handler(call));
      } catch (error) {
        response = refuse(request, error);
      }
      logger.info(
        {
          method: request.method,
          route,
          status: response.status,
          ms: Math.round((performance.now() - start) * 10) / 10,
          ...(request.signal.aborted ? { aborted: true } : {}),
        },
        'request',
      );
      return response;
    });
}
