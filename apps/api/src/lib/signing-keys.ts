import { z } from 'zod';

// How long the keys are used before they are read again, as long as getClaims caches them.
export const KEYS_TTL_MS = 10 * 60 * 1000;

// The least time between two reads caused by a key id nobody published. Anyone can put any key id
// in a token, so without this each forged token would cost Auth a request.
export const UNKNOWN_KEY_WAIT_MS = 30 * 1000;

// The algorithms getClaims checks here, with the public key. For any other, HS256 among them, it
// asks Auth about each token.
const Algorithm = z.enum(['ES256', 'RS256']);
const TokenHeader = z.object({ alg: Algorithm, kid: z.string().min(1) });

const SigningKey = z.looseObject({
  kid: z.string().min(1),
  alg: Algorithm,
  kty: z.string(),
  key_ops: z.array(z.string()).default(['verify']),
});
export type SigningKey = z.infer<typeof SigningKey>;
const KeySet = z.object({ keys: z.array(z.unknown()) });

function readHeader(token: string): z.infer<typeof TokenHeader> | null {
  try {
    const json = Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8');
    return TokenHeader.safeParse(JSON.parse(json)).data ?? null;
  } catch {
    return null;
  }
}

// Finds the published key a token says it was signed with, or null when Auth publishes no such key,
// which makes the token a forgery or older than its key's removal. It verifies nothing: the header
// is the caller's own claim, and getClaims checks the signature against the key this returns.
//
// Rejects when the keys are needed and Auth cannot be read, which says nothing about the token.
export function createKeyFinder(fetchKeys: () => Promise<unknown>, now: () => number = Date.now) {
  let keys = new Map<string, SigningKey>();
  let readAt = -Infinity;
  let triedAt = -Infinity;
  let reading: Promise<void> | null = null;
  // Why the last read failed, or null when it worked.
  let failure: unknown = null;

  // One read at a time, which every token waiting for the keys shares.
  function read(): Promise<void> {
    reading ??= (async () => {
      triedAt = now();
      try {
        const published = KeySet.parse(await fetchKeys()).keys.flatMap(
          (key) => SigningKey.safeParse(key).data ?? [],
        );
        // Auth always publishes one (infra/supabase/setup.sh checks). None is a fault in Auth, and
        // taking it as an answer would sign everybody out.
        if (published.length === 0) throw new Error('Auth publishes no usable signing key');
        keys = new Map(published.map((key) => [key.kid, key]));
        readAt = now();
        failure = null;
      } catch (error) {
        failure = error ?? new Error('Could not read the signing keys');
        throw error;
      } finally {
        reading = null;
      }
    })();
    return reading;
  }

  return async (token: string): Promise<SigningKey | null> => {
    const header = readHeader(token);
    if (header === null) return null;
    if (now() - readAt >= KEYS_TTL_MS) await read();
    // A key added since the last read, or an invented one.
    if (!keys.has(header.kid) && (reading !== null || now() - triedAt >= UNKNOWN_KEY_WAIT_MS)) {
      await read();
    }
    const key = keys.get(header.kid);
    // The last read failed, so the key may be a new one. Null here would end a good session.
    if (key === undefined && failure !== null) {
      throw new Error('The signing keys could not be read', { cause: failure });
    }
    return key?.alg === header.alg ? key : null;
  };
}
