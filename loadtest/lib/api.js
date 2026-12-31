import http from 'k6/http';
import { Counter } from 'k6/metrics';

import { config } from './config.js';

// Every call the test makes, by the short id that thresholds and the summary use. The route is
// the k6 `name` tag, so URLs with different ids count as one endpoint.
export const ROUTES = {
  sign_in: 'POST /auth/v1/token?grant_type=password',
  refresh: 'POST /auth/v1/token?grant_type=refresh_token',
  event: 'GET /events/{eventId}',
  sub_events: 'GET /events/{eventId}/sub-events',
  album_page: 'GET /events/{eventId}/media',
  images: 'POST /events/{eventId}/media/images',
  changes: 'GET /events/{eventId}/changes',
  preflight: 'POST /events/{eventId}/media/preflight',
  complete: 'POST /media/{mediaId}/complete',
  r2_put: 'PUT <R2 presigned URL>',
};

// The calls the API answers. Auth answers the sign-ins, and R2 or nginx the PUTs. Their P95 together
// is the API's own, which D-224 limits.
const API_ENDPOINTS = [
  'event',
  'sub_events',
  'album_page',
  'images',
  'changes',
  'preflight',
  'complete',
];

// apps/mobile/src/lib/api.ts, REQUEST_TIMEOUT_MS. The app gives up on a call after this long.
const APP_TIMEOUT = '10s';

// Errors that mean this machine ran out of ports, open files or buffers. They say nothing about the
// server, so the result names them apart from its failures.
export const loadMachineErrors = new Counter('load_machine_errors');
const OUT_OF_ROOM = /assign requested address|too many open files|no buffer space/i;
export function noteLoadMachine(error) {
  if (error && OUT_OF_ROOM.test(String(error))) loadMachineErrors.add(1);
}

async function call(method, url, body, params) {
  const res = await http.asyncRequest(method, url, body, params);
  noteLoadMachine(res.error);
  return res;
}

function tags(ep, phase) {
  return { ep, name: ROUTES[ep], phase, server: API_ENDPOINTS.includes(ep) ? 'api' : 'other' };
}

// `none` drops the body of an answer nobody reads once it has arrived, which saves this machine
// memory. The server's work is the same.
function authParams(token, ep, phase, responseType = 'text') {
  return {
    timeout: APP_TIMEOUT,
    responseType,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    tags: tags(ep, phase),
  };
}

function authHeaders() {
  return { apikey: config.publishableKey, 'Content-Type': 'application/json' };
}

// Signs in with a password, as the app's sign-in screen does. Returns the session or null.
export function signIn(email, password, phase) {
  const res = http.post(
    `${config.baseUrl}/auth/v1/token?grant_type=password`,
    JSON.stringify({ email, password }),
    { headers: authHeaders(), tags: tags('sign_in', phase) },
  );
  return res.status === 200 ? sessionFrom(res) : null;
}

export async function refreshSession(refreshToken, phase) {
  const res = await http.asyncRequest(
    'POST',
    `${config.baseUrl}/auth/v1/token?grant_type=refresh_token`,
    JSON.stringify({ refresh_token: refreshToken }),
    { headers: authHeaders(), tags: tags('refresh', phase) },
  );
  return res.status === 200 ? sessionFrom(res) : null;
}

function sessionFrom(res) {
  const body = res.json();
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    userId: body.user.id,
    signedInAt: Date.now(),
  };
}

function path(eventId, rest = '') {
  return `${config.baseUrl}/events/${eventId}${rest}`;
}

function albumQuery(cursor, subEventId) {
  const parts = [];
  if (subEventId) parts.push(`subEventId=${encodeURIComponent(subEventId)}`);
  if (cursor) parts.push(`cursor=${encodeURIComponent(cursor)}`);
  return parts.length ? `?${parts.join('&')}` : '';
}

// The phone's calls. Each returns the k6 response; callers read `status` and `json()`.
export const phoneApi = {
  event: (token, eventId, phase) =>
    call('GET', path(eventId), null, authParams(token, 'event', phase, 'none')),
  subEvents: (token, eventId, phase) =>
    call('GET', path(eventId, '/sub-events'), null, authParams(token, 'sub_events', phase, 'none')),
  albumPage: (token, eventId, { cursor, subEventId }, phase) =>
    call(
      'GET',
      path(eventId, `/media${albumQuery(cursor, subEventId)}`),
      null,
      authParams(token, 'album_page', phase),
    ),
  images: (token, eventId, mediaIds, phase) =>
    call(
      'POST',
      path(eventId, '/media/images'),
      JSON.stringify({ mediaIds, size: 'thumbnail' }),
      authParams(token, 'images', phase, 'none'),
    ),
  changes: (token, eventId, since, phase) =>
    call(
      'GET',
      path(eventId, `/changes?since=${since}`),
      null,
      authParams(token, 'changes', phase),
    ),
};

// The upload queue's calls.
export const uploadApi = {
  preflight: (token, eventId, body, phase) =>
    call(
      'POST',
      path(eventId, '/media/preflight'),
      JSON.stringify(body),
      authParams(token, 'preflight', phase),
    ),
  // Both headers are in the URL's signature, so R2 answers 403 to a PUT without either (D-212).
  put: (url, bytes, contentType, phase) =>
    call('PUT', url, bytes, {
      headers: { 'Content-Type': contentType, 'If-None-Match': '*' },
      tags: tags('r2_put', phase),
    }),
  complete: (token, mediaId, phase) =>
    call(
      'POST',
      `${config.baseUrl}/media/${mediaId}/complete`,
      null,
      authParams(token, 'complete', phase),
    ),
};
