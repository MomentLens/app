import { hash } from 'node:crypto';

import { isAuthError, isAuthRetryableFetchError } from '@supabase/supabase-js';
import type { Request, RequestHandler } from 'express';
import { z } from 'zod';

import type { Supabase } from '../db/supabase';
import { createKeyFinder } from '../lib/signing-keys';
import type { SigningKey } from '../lib/signing-keys';
import { ApiError } from './errors';

export interface AuthUser {
  id: string;
}

// Resolves to the user a token belongs to, or null when the token is not a valid session for this
// project. Rejects when the token could not be checked at all, because Auth could not be reached.
export type VerifyToken = (token: string) => Promise<AuthUser | null>;

// The same, with when the token runs out, in milliseconds since 1970. A live connection outlasts the
// check that opened it, so it closes then (D-223).
export interface Session extends AuthUser {
  expiresAt: number;
}
export type VerifySession = (token: string) => Promise<Session | null>;

// The claims the API trusts once the signature is good. Supabase signs a signed-in user's access
// token with role `authenticated` and the user's id as `sub`. A token for any other role, such as
// a legacy anon key, is not a user.
const UserClaims = z.object({
  sub: z.uuid(),
  role: z.literal('authenticated'),
  // Seconds since 1970. getClaims refuses a token without it.
  exp: z.number(),
});

// The most tokens remembered at once. The oldest goes first, and its next request checks it again.
const MAX_REMEMBERED = 30_000;

// True for an Auth answer that says the token is bad: a JWT that fails the local check, or a 4xx
// from Auth for one it checked itself. False for a network failure, a 5xx or a 429, which say
// nothing about the token.
function rejectsToken(error: unknown): boolean {
  if (!isAuthError(error) || isAuthRetryableFetchError(error)) {
    return false;
  }
  const status = error.status;
  return status !== undefined && status >= 400 && status < 500 && status !== 429;
}

// Checks a Supabase access token with getClaims (D-109). The project signs with an asymmetric key,
// so getClaims verifies the signature and expiry against the key Auth publishes for the token's kid,
// which lib/signing-keys.ts finds and getClaims is handed. On its own getClaims asks Auth about any
// token it cannot check locally, an HS256 token or a kid the project does not publish, so anyone
// could make the API call Auth with every forged token. Such a token is refused before getClaims.
//
// Neither getClaims nor this check can see a sign-out: an access token stays valid until it
// expires, up to an hour (D-109, Cost).
//
// A token that passed is remembered until its own expiry, under its SHA-256 so no token is kept.
// Its signature cannot change, and checking it again took over a third of the CPU of a small
// request. A refused token is never remembered. A key taken out of the JWKS stops new tokens at
// once and remembered ones when they expire, within the hour a sign-out already takes.
export function createTokenVerifier(
  supabase: Supabase,
  fetchKeys: () => Promise<unknown>,
  { now = Date.now, max = MAX_REMEMBERED }: { now?: () => number; max?: number } = {},
): VerifySession {
  const remembered = new Map<string, Session>();
  const findKey = createKeyFinder(fetchKeys, now);

  return async (token) => {
    const digest = hash('sha256', token, 'base64');
    const known = remembered.get(digest);
    if (known !== undefined) {
      if (known.expiresAt > now()) return known;
      // Expired. getClaims says so below, as it would have without this.
      remembered.delete(digest);
    }

    let key: SigningKey | null;
    try {
      key = await findKey(token);
    } catch (cause) {
      throw new Error('Could not check the access token with Supabase Auth', { cause });
    }
    if (key === null) return null;

    let result: Awaited<ReturnType<Supabase['auth']['getClaims']>>;
    try {
      result = await supabase.auth.getClaims(token, { jwks: { keys: [key] } });
    } catch {
      // getClaims throws instead of returning an error for some malformed tokens: a header or
      // payload that is base64url but not JSON. It has its key, so it makes no request, and every
      // throw here is about the token.
      return null;
    }
    if (result.error) {
      if (rejectsToken(result.error)) {
        return null;
      }
      throw new Error('Could not check the access token with Supabase Auth', {
        cause: result.error,
      });
    }
    const claims = UserClaims.safeParse(result.data?.claims);
    if (!claims.success) return null;
    if (remembered.size >= max) {
      const [oldest] = remembered.keys();
      if (oldest !== undefined) remembered.delete(oldest);
    }
    const session = { id: claims.data.sub, expiresAt: claims.data.exp * 1000 };
    remembered.set(digest, session);
    return session;
  };
}

// "Bearer <token>". The scheme is case-insensitive (RFC 6750 §2.1).
const BEARER = /^bearer +(\S+)$/i;

// The user an Authorization header names, or null when it names no valid session.
export async function userFrom<User extends AuthUser>(
  verify: (token: string) => Promise<User | null>,
  header: string | undefined,
): Promise<User | null> {
  const match = BEARER.exec(header ?? '');
  return match?.[1] === undefined ? null : verify(match[1]);
}

// Every authenticated route runs this first. It answers 401 no_session unless the request carries
// a valid access token, and otherwise sets req.user, the one source of the caller's identity.
// Nothing downstream checks identity again, and nothing reads a user id from the request itself.
export function requireAuth(verify: VerifyToken): RequestHandler {
  return async (req, _res, next) => {
    const user = await userFrom(verify, req.headers.authorization);
    if (user === null) {
      throw new ApiError('no_session', 'Missing, invalid or expired access token');
    }
    req.user = user;
    next();
  };
}

// For a route that answers with or without a session, POST /invites/resolve (D-115). No
// Authorization header means signed out, and sets req.user to null. A header that is there but
// names no valid session answers 401 no_session, as requireAuth does: an expired session must not
// quietly get the signed-out answer, because the app routes on the membership it would leave out.
export function optionalAuth(verify: VerifyToken): RequestHandler {
  return async (req, _res, next) => {
    const header = req.headers.authorization;
    if (header === undefined) {
      req.user = null;
      next();
      return;
    }
    const user = await userFrom(verify, header);
    if (user === null) {
      throw new ApiError('no_session', 'Invalid or expired access token');
    }
    req.user = user;
    next();
  };
}

// The caller on a route behind requireAuth. Throws when requireAuth did not run, which is a
// wiring mistake and answers 500 rather than serving the route to nobody in particular.
export function authenticatedUser(req: Request): AuthUser {
  if (req.user === undefined || req.user === null) {
    throw new Error(`requireAuth did not run before ${req.method} ${req.path}`);
  }
  return req.user;
}

// The caller on a route behind optionalAuth, or null when signed out. Throws when optionalAuth did
// not run, for the same reason authenticatedUser does.
export function sessionUser(req: Request): AuthUser | null {
  if (req.user === undefined) {
    throw new Error(`optionalAuth did not run before ${req.method} ${req.path}`);
  }
  return req.user;
}
