// requireAuth against the real getClaims check (D-109). A fake Auth server stands in for the
// project, serving its JWKS, so every token here is checked the way production checks one. The
// same check against a token from the dev project is in rls.test.ts.
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createClient } from '@supabase/supabase-js';

import { ErrorResponse } from '@momentlens/shared-types';

import { createKeyFetcher } from '../../src/db/supabase';
import { KEYS_TTL_MS, UNKNOWN_KEY_WAIT_MS } from '../../src/lib/signing-keys';
import { createTokenVerifier } from '../../src/middleware/auth';
import type { FindProfile } from '../../src/services/profiles';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';
import {
  createTestKey,
  signHs256Token,
  signToken,
  startFakeAuth,
  userClaims,
} from '../support/fake-auth';
import type { FakeAuth, TestKey } from '../support/fake-auth';

// Answers every user with a profile, so the response says which user requireAuth attached.
const echoProfile: FindProfile = (userId) =>
  Promise.resolve({
    userId,
    fullName: 'Test User',
    avatarKey: null,
    dnpActive: false,
    notifyApproval: true,
    notifyAlbum: true,
  });

function startAppAgainst(
  auth: FakeAuth,
  remember?: Parameters<typeof createTokenVerifier>[2],
): Promise<RunningApp> {
  // auth-js would cache a JWKS it fetched in a module-level map keyed by the client's storage key,
  // which every client for 127.0.0.1 shares. A storage key of its own gives each app an empty one.
  const client = createClient(auth.url, 'sb_secret_test', {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storageKey: `sb-test-${randomUUID()}`,
    },
  });
  const verifyToken = createTokenVerifier(
    client,
    createKeyFetcher(auth.url, 'sb_secret_test'),
    remember,
  );
  return startApp(testDeps({ verifyToken, findProfile: echoProfile }));
}

function getMe(app: RunningApp, authorization?: string): Promise<Response> {
  return fetch(`${app.baseUrl}/profiles/me`, {
    headers: authorization === undefined ? {} : { Authorization: authorization },
  });
}

async function expectNoSession(response: Response): Promise<void> {
  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toBe('Bearer');
  const body = ErrorResponse.parse(await response.json());
  expect(body.error.code).toBe('no_session');
}

let projectKey: TestKey;
let otherProjectKey: TestKey;
let auth: FakeAuth;
let app: RunningApp;

beforeAll(async () => {
  projectKey = await createTestKey();
  otherProjectKey = await createTestKey();
  auth = await startFakeAuth([projectKey]);
  app = await startAppAgainst(auth);
});

afterAll(async () => {
  await app.close();
  await auth.close();
});

beforeEach(() => {
  auth.failWith = null;
});

describe('requireAuth', () => {
  it("accepts a token the project signed and attaches the token's sub as the user", async () => {
    const userId = randomUUID();
    const token = await signToken(projectKey, userClaims(userId));
    const response = await getMe(app, `Bearer ${token}`);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { userId: string }).userId).toBe(userId);
  });

  it('accepts the scheme in any case, as RFC 6750 allows', async () => {
    const token = await signToken(projectKey, userClaims(randomUUID()));
    expect((await getMe(app, `bearer ${token}`)).status).toBe(200);
  });

  describe('answers 401 no_session', () => {
    it('with no Authorization header', async () => {
      await expectNoSession(await getMe(app));
    });

    it.each([
      ['an empty bearer', 'Bearer '],
      ['another scheme', 'Basic dXNlcjpwYXNz'],
      ['a token with no scheme', 'eyJhbGciOiJFUzI1NiJ9.e30.c2ln'],
      ['a value that is not a JWT', 'Bearer not-a-jwt'],
      ['three base64url parts that are not JSON', 'Bearer aGVsbG8.d29ybGQ.c2ln'],
      [
        'a header that decodes to null',
        `Bearer ${Buffer.from('null').toString('base64url')}.e30.c2ln`,
      ],
    ])('for %s', async (_case, authorization) => {
      await expectNoSession(await getMe(app, authorization));
    });

    it('for an expired token the project signed', async () => {
      const token = await signToken(
        projectKey,
        userClaims(randomUUID(), { exp: Math.floor(Date.now() / 1000) - 1 }),
      );
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });

    it('for a token with no exp', async () => {
      const claims: Record<string, unknown> = userClaims(randomUUID());
      delete claims.exp;
      await expectNoSession(await getMe(app, `Bearer ${await signToken(projectKey, claims)}`));
    });

    it("for a token whose payload was swapped for another user's", async () => {
      const [header, , signature] = (await signToken(projectKey, userClaims(randomUUID()))).split(
        '.',
      );
      const forged = Buffer.from(JSON.stringify(userClaims(randomUUID()))).toString('base64url');
      await expectNoSession(await getMe(app, `Bearer ${header}.${forged}.${signature}`));
    });

    it('for a token claiming alg none', async () => {
      const [, payload] = (await signToken(projectKey, userClaims(randomUUID()))).split('.');
      const header = Buffer.from(
        JSON.stringify({ alg: 'none', typ: 'JWT', kid: projectKey.kid }),
      ).toString('base64url');
      await expectNoSession(await getMe(app, `Bearer ${header}.${payload}.`));
    });

    it("for another project's token, whose kid this project does not publish", async () => {
      const token = await signToken(otherProjectKey, userClaims(randomUUID()));
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });

    it("for another project's token that reuses this project's kid", async () => {
      const token = await signToken(otherProjectKey, userClaims(randomUUID()), {
        kid: projectKey.kid,
      });
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });

    it('for an HS256 token, which Auth does not recognize', async () => {
      const token = signHs256Token('a-guessed-secret', userClaims(randomUUID()));
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });

    it('for a token the project signed for a role other than authenticated', async () => {
      const token = await signToken(projectKey, userClaims(randomUUID(), { role: 'anon' }));
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });

    it('for a token the project signed whose sub is not a user id', async () => {
      const token = await signToken(projectKey, userClaims('not-a-uuid'));
      await expectNoSession(await getMe(app, `Bearer ${token}`));
    });
  });

  // A 401 sends the app to refresh its session. An outage is not a dead session, so it answers
  // 500, which Sentry reports and the app shows as an error.
  describe('answers 500 internal_error when it cannot check the token', () => {
    it.each([
      ['Auth is down', 503],
      ['Auth is rate limiting', 429],
    ])('when %s', async (_case, status) => {
      const coldApp = await startAppAgainst(auth);
      try {
        auth.failWith = status;
        const token = await signToken(projectKey, userClaims(randomUUID()));
        const response = await getMe(coldApp, `Bearer ${token}`);
        expect(response.status).toBe(500);
        expect(ErrorResponse.parse(await response.json()).error.code).toBe('internal_error');
      } finally {
        await coldApp.close();
      }
    });
  });

  it('checks tokens against the cached JWKS, with no call to Auth per request', async () => {
    const coldApp = await startAppAgainst(auth);
    try {
      const jwksBefore = auth.jwksRequests;
      const userBefore = auth.userRequests;
      for (let i = 0; i < 3; i += 1) {
        const token = await signToken(projectKey, userClaims(randomUUID()));
        expect((await getMe(coldApp, `Bearer ${token}`)).status).toBe(200);
      }
      expect(auth.jwksRequests - jwksBefore).toBe(1);
      expect(auth.userRequests - userBefore).toBe(0);
    } finally {
      await coldApp.close();
    }
  });

  // sys-api-05: before, each of these cost Auth one or two requests, and anyone can send them.
  describe('asks Auth nothing about a forged token', () => {
    const sendAll = async (app: RunningApp, tokens: string[]) => {
      for (const token of tokens) await expectNoSession(await getMe(app, `Bearer ${token}`));
    };
    const alg = (token: string, header: object) => {
      const [, payload, signature] = token.split('.');
      return `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${payload}.${signature}`;
    };

    it('that names an algorithm Auth does not sign with', async () => {
      const app = await startAppAgainst(auth);
      try {
        const [jwks, user] = [auth.jwksRequests, auth.userRequests];
        const signed = await signToken(projectKey, userClaims(randomUUID()));
        await sendAll(app, [
          signHs256Token('a-guessed-secret', userClaims(randomUUID())),
          alg(signed, { alg: 'HS256', typ: 'JWT', kid: projectKey.kid }),
          alg(signed, { typ: 'JWT', kid: projectKey.kid }),
          alg(signed, { alg: 'ES256', typ: 'JWT' }),
        ]);
        expect(auth.userRequests - user).toBe(0);
        expect(auth.jwksRequests - jwks).toBe(0);
        // An algorithm the API can check, but not the one this key signs with.
        await sendAll(app, [alg(signed, { alg: 'RS256', typ: 'JWT', kid: projectKey.kid })]);
        expect(auth.userRequests - user).toBe(0);
      } finally {
        await app.close();
      }
    });

    it('that names an unknown key, beyond one read of the keys', async () => {
      const app = await startAppAgainst(auth);
      try {
        const [jwks, user] = [auth.jwksRequests, auth.userRequests];
        const forged = await Promise.all(
          Array.from({ length: 10 }, () =>
            signToken(otherProjectKey, userClaims(randomUUID()), { kid: randomUUID() }),
          ),
        );
        await sendAll(app, forged);
        expect(auth.userRequests - user).toBe(0);
        expect(auth.jwksRequests - jwks).toBe(1);
      } finally {
        await app.close();
      }
    });
  });

  it('accepts a key Auth starts using, once forged key ids stop holding the read back', async () => {
    let now = Date.now();
    const keys = [projectKey];
    const rotating = await startFakeAuth(keys);
    const app = await startAppAgainst(rotating, { now: () => now });
    try {
      const first = await signToken(projectKey, userClaims(randomUUID()));
      expect((await getMe(app, `Bearer ${first}`)).status).toBe(200);
      const next = await createTestKey();
      keys.push(next);
      const bearer = `Bearer ${await signToken(next, userClaims(randomUUID()))}`;
      await expectNoSession(await getMe(app, bearer));
      now += UNKNOWN_KEY_WAIT_MS;
      expect((await getMe(app, bearer)).status).toBe(200);
    } finally {
      await app.close();
      await rotating.close();
    }
  });

  // A 401 says the session is dead. While Auth cannot say whether it publishes the key, nobody knows.
  it('answers 500, not 401, for a new key while Auth is down, and asks Auth once', async () => {
    let now = Date.now();
    const keys = [projectKey];
    const rotating = await startFakeAuth(keys);
    const app = await startAppAgainst(rotating, { now: () => now });
    try {
      const old = () => signToken(projectKey, userClaims(randomUUID()));
      expect((await getMe(app, `Bearer ${await old()}`)).status).toBe(200);
      const next = await createTestKey();
      keys.push(next);
      const bearer = `Bearer ${await signToken(next, userClaims(randomUUID()))}`;
      now += UNKNOWN_KEY_WAIT_MS;
      rotating.failWith = 503;
      const before = rotating.jwksRequests;
      for (let i = 0; i < 3; i += 1) expect((await getMe(app, bearer)).status).toBe(500);
      expect(rotating.jwksRequests - before).toBe(1);
      // A key already read still works through the outage.
      expect((await getMe(app, `Bearer ${await old()}`)).status).toBe(200);
      rotating.failWith = null;
      now += UNKNOWN_KEY_WAIT_MS;
      expect((await getMe(app, bearer)).status).toBe(200);
    } finally {
      await app.close();
      await rotating.close();
    }
  });

  it('stops accepting a key Auth has withdrawn, once the keys are read again', async () => {
    let now = Date.now();
    const keys = [projectKey, otherProjectKey];
    const rotating = await startFakeAuth(keys);
    const app = await startAppAgainst(rotating, { now: () => now });
    try {
      const token = () => signToken(otherProjectKey, userClaims(randomUUID()));
      expect((await getMe(app, `Bearer ${await token()}`)).status).toBe(200);
      keys.pop();
      now += KEYS_TTL_MS;
      await expectNoSession(await getMe(app, `Bearer ${await token()}`));
    } finally {
      await app.close();
      await rotating.close();
    }
  });

  it('answers 500, not 401, when Auth publishes no key at all', async () => {
    const empty = await startFakeAuth([]);
    const app = await startAppAgainst(empty);
    try {
      const token = await signToken(projectKey, userClaims(randomUUID()));
      expect((await getMe(app, `Bearer ${token}`)).status).toBe(500);
    } finally {
      await app.close();
      await empty.close();
    }
  });

  describe('remembers a token it has checked', () => {
    it('and still refuses it once it expires', async () => {
      // Only the memory's clock moves, so a 401 at the end could come only from its expiry check
      // and the check that follows, which finds the token's own expiry has passed.
      let now = Date.now();
      const exp = Math.floor(now / 1000) + 2;
      const app = await startAppAgainst(auth, { now: () => now });
      try {
        const bearer = `Bearer ${await signToken(projectKey, userClaims(randomUUID(), { exp }))}`;
        expect((await getMe(app, bearer)).status).toBe(200);
        expect((await getMe(app, bearer)).status).toBe(200);
        await new Promise((done) => setTimeout(done, exp * 1000 - Date.now() + 50));
        now = Date.now();
        await expectNoSession(await getMe(app, bearer));
      } finally {
        await app.close();
      }
    });

    it('and never answers another token with that user, one with the same signature included', async () => {
      const [mine, other] = [randomUUID(), randomUUID()];
      const token = await signToken(projectKey, userClaims(mine));
      expect((await getMe(app, `Bearer ${token}`)).status).toBe(200);
      const [header, , signature] = token.split('.');
      const forged = Buffer.from(JSON.stringify(userClaims(other))).toString('base64url');
      await expectNoSession(await getMe(app, `Bearer ${header}.${forged}.${signature}`));
      await expectNoSession(await getMe(app, `Bearer ${token}x`));
      const second = await getMe(app, `Bearer ${await signToken(projectKey, userClaims(other))}`);
      expect(second.status).toBe(200);
      expect(JSON.stringify(await second.json())).toContain(other);
    });

    it('up to a limit, letting the oldest go', async () => {
      const app = await startAppAgainst(auth, { max: 2 });
      try {
        for (let i = 0; i < 6; i += 1) {
          const token = await signToken(projectKey, userClaims(randomUUID()));
          expect((await getMe(app, `Bearer ${token}`)).status).toBe(200);
          expect((await getMe(app, `Bearer ${token}`)).status).toBe(200);
        }
      } finally {
        await app.close();
      }
    });

    it('and checks the oldest again once the limit has let it go', async () => {
      // The memory's clock stands still, so it never calls a token expired. Only a second check
      // of the token itself can.
      const start = Date.now();
      const exp = Math.floor(start / 1000) + 3;
      const app = await startAppAgainst(auth, { now: () => start, max: 2 });
      try {
        const bearers = await Promise.all(
          [1, 2, 3].map(
            async () => `Bearer ${await signToken(projectKey, userClaims(randomUUID(), { exp }))}`,
          ),
        );
        for (const bearer of bearers) expect((await getMe(app, bearer)).status).toBe(200);
        await new Promise((done) => setTimeout(done, exp * 1000 - Date.now() + 50));
        expect((await getMe(app, bearers[2])).status).toBe(200);
        await expectNoSession(await getMe(app, bearers[0]));
      } finally {
        await app.close();
      }
    });
  });
});
