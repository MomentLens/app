// PUT and DELETE /profiles/me/push-token (arch:push_token, D-186). The store is an in-memory fake
// keyed on the token, as push_token is, so these tests check that the caller always comes from the
// verified session, that a registration moves a token without telling the caller who held it, and
// that a delete only ever removes the caller's own row. database.test.ts runs the real SQL and
// rls.test.ts checks that the app's own roles can do none of this directly.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import {
  DeletePushTokenResponse,
  ErrorResponse,
  RegisterPushTokenResponse,
} from '@momentlens/shared-types';

import type { VerifyToken } from '../../src/middleware/auth';
import type { PushTokenStore } from '../../src/services/profiles';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';

const A = randomUUID();
const B = randomUUID();
const GONE = randomUUID();

const sessions = new Map([
  ['token-a', A],
  ['token-b', B],
  ['token-gone', GONE],
]);

const verifyToken: VerifyToken = (token) => {
  const id = sessions.get(token);
  return Promise.resolve(id === undefined ? null : { id });
};

const PHONE_A = 'ExponentPushToken[phone-a]';
const PHONE_B = 'ExpoPushToken[phone-b]';
const NOW = '2026-11-30T12:00:00.000Z';

class FakeTokens implements PushTokenStore {
  // push_token's rows: token → the account holding it.
  readonly rows = new Map<string, string>();
  readonly writes: { method: 'register' | 'remove'; userId: string; token: string }[] = [];
  failWith: Error | null = null;

  register(userId: string, token: string): Promise<string | null> {
    this.writes.push({ method: 'register', userId, token });
    if (this.failWith) return Promise.reject(this.failWith);
    if (userId === GONE) return Promise.resolve(null);
    this.rows.set(token, userId);
    return Promise.resolve(NOW);
  }

  remove(userId: string, token: string): Promise<boolean> {
    this.writes.push({ method: 'remove', userId, token });
    if (this.failWith) return Promise.reject(this.failWith);
    if (this.rows.get(token) !== userId) return Promise.resolve(false);
    this.rows.delete(token);
    return Promise.resolve(true);
  }
}

const store = new FakeTokens();
let app: RunningApp;

beforeAll(async () => {
  app = await startApp(testDeps({ verifyToken, pushTokens: store }));
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  store.rows.clear();
  store.writes.length = 0;
  store.failWith = null;
});

function call(method: 'PUT' | 'DELETE', token?: string, body?: unknown): Promise<Response> {
  return fetch(`${app.baseUrl}/profiles/me/push-token`, {
    method,
    headers: {
      ...(token === undefined ? {} : { Authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });
}

async function errorCode(response: Response): Promise<string> {
  return ErrorResponse.parse(await response.json()).error.code;
}

describe.each(['PUT', 'DELETE'] as const)('%s /profiles/me/push-token refusals', (method) => {
  it('answers 401 no_session with no token or a bad one, and touches nothing', async () => {
    for (const token of [undefined, 'token-unknown']) {
      const response = await call(method, token, { token: PHONE_A });
      expect(response.status).toBe(401);
      expect(await errorCode(response)).toBe('no_session');
    }
    expect(store.writes).toEqual([]);
  });

  it.each([
    ['no token', {}],
    ['a token that is not an Expo push token', { token: 'fcm:abc123' }],
    ['a token over 255 characters', { token: `ExponentPushToken[${'x'.repeat(240)}]` }],
    ['a user id in the body', { token: PHONE_A, userId: B }],
    ['an array', [{ token: PHONE_A }]],
  ])('answers 400 invalid_request for %s, and touches nothing', async (_case, body) => {
    const response = await call(method, 'token-a', body);
    expect(response.status).toBe(400);
    expect(await errorCode(response)).toBe('invalid_request');
    expect(store.writes).toEqual([]);
  });

  it('answers 400 invalid_request for a body that is not JSON', async () => {
    const response = await call(method, 'token-a', '{"token": ');
    expect(response.status).toBe(400);
    expect(store.writes).toEqual([]);
  });

  it('answers 500 internal_error, naming no cause, when the store fails', async () => {
    store.failWith = new Error('connection reset by the database');
    const response = await call(method, 'token-a', { token: PHONE_A });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('connection reset');
  });
});

describe('PUT /profiles/me/push-token', () => {
  it('registers the token for the caller in the session', async () => {
    const response = await call('PUT', 'token-a', { token: PHONE_A });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(RegisterPushTokenResponse.parse(await response.json())).toEqual({ updatedAt: NOW });
    expect(store.writes).toEqual([{ method: 'register', userId: A, token: PHONE_A }]);
  });

  it('moves a token another account held, and the answer says nothing about that account', async () => {
    store.rows.set(PHONE_A, B);
    const response = await call('PUT', 'token-a', { token: PHONE_A });
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(Object.keys(JSON.parse(text) as object)).toEqual(['updatedAt']);
    expect(text).not.toContain(B);
    expect(store.rows.get(PHONE_A)).toBe(A);
  });

  it('accepts the ExpoPushToken form too', async () => {
    expect((await call('PUT', 'token-b', { token: PHONE_B })).status).toBe(200);
    expect(store.rows.get(PHONE_B)).toBe(B);
  });

  it('answers 401 no_session when the account was deleted after the session was issued', async () => {
    const response = await call('PUT', 'token-gone', { token: PHONE_A });
    expect(response.status).toBe(401);
    expect(await errorCode(response)).toBe('no_session');
  });
});

describe('DELETE /profiles/me/push-token', () => {
  it("deletes the caller's own token", async () => {
    store.rows.set(PHONE_A, A);
    const response = await call('DELETE', 'token-a', { token: PHONE_A });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(DeletePushTokenResponse.parse(await response.json())).toEqual({ deleted: true });
    expect(store.rows.has(PHONE_A)).toBe(false);
  });

  it("never deletes another account's token, and answers as for a token nobody holds", async () => {
    store.rows.set(PHONE_B, B);
    const theirs = await call('DELETE', 'token-a', { token: PHONE_B });
    const nobodys = await call('DELETE', 'token-a', { token: PHONE_A });
    expect(theirs.status).toBe(200);
    expect(await theirs.text()).toBe(await nobodys.text());
    expect(store.rows.get(PHONE_B)).toBe(B);
    expect(store.writes.map((w) => w.userId)).toEqual([A, A]);
  });

  it('answers deleted false on a repeat', async () => {
    store.rows.set(PHONE_A, A);
    await call('DELETE', 'token-a', { token: PHONE_A });
    const again = await call('DELETE', 'token-a', { token: PHONE_A });
    expect(DeletePushTokenResponse.parse(await again.json())).toEqual({ deleted: false });
  });
});
