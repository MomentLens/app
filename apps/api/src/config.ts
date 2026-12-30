import { z } from 'zod';

import type { FilesSettings } from './lib/files';
import type { R2Settings } from './lib/r2';

// Unset and empty mean the same, as in .env.example.
const emptyOr = <T extends z.ZodType<string>>(value: T) =>
  z.union([z.literal(''), value]).default('');

// Settings the API cannot run without. index.ts reads them once at startup, so a missing or
// malformed value stops the process with a message naming the variable, instead of surfacing
// later as a failed query or an unsigned URL. The API holds no Supabase secret key: its data
// goes through API_DATABASE_URL, a login that runs as service_role (D-164).
const Env = z.object({
  SUPABASE_URL: z.url(),
  // The anon JWT, the stack's ANON_KEY_ASYMMETRIC. Only the token check sends it, and Auth ignores
  // it, so it grants nothing. The sb_publishable_ key needed Envoy to swap it for this JWT (D-164).
  // The role is read because a service_role JWT here would be a secret in the wrong variable.
  SUPABASE_PUBLISHABLE_KEY: z
    .string()
    .refine((key) => jwtRole(key) === 'anon', 'must be the anon JWT, whose role is anon'),
  // Postgres on the server's loopback. The login is momentlens_api, never the postgres superuser.
  API_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL'),
  // It becomes part of the R2 hostname, so anything else would sign URLs for a host that is not R2.
  R2_ACCOUNT_ID: z
    .string()
    .regex(/^[0-9a-f]{32}$/, 'must be the 32-character Cloudflare account ID'),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  R2_BUCKET: z.string().min(1),
  // The photo space on the server's disk (D-209). provision.sh fills in all three. All are empty on
  // a laptop, where every file goes to R2.
  FILES_DIR: emptyOr(z.string().startsWith('/', 'must be an absolute path')),
  // The contract takes https links alone, so any other would fail each upload and not the start.
  FILES_URL: emptyOr(z.url({ protocol: /^https$/ })),
  // Whoever can guess it can read any photo on the disk.
  FILES_SECRET: emptyOr(z.string().min(32)),
});
export type Env = z.infer<typeof Env>;

const CheckedEnv = Env.refine(
  (env) =>
    new Set([env.FILES_DIR, env.FILES_URL, env.FILES_SECRET].map((v) => v === '')).size === 1,
  'FILES_DIR, FILES_URL and FILES_SECRET must be all set or all empty',
);

// The role claim of a JWT, read without verifying the signature. That is enough to catch the wrong
// key in the wrong variable, which is all this is for.
function jwtRole(token: string): unknown {
  const payload = token.split('.')[1];
  if (payload === undefined) return undefined;
  try {
    const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof claims === 'object' && claims !== null
      ? (claims as { role?: unknown }).role
      : undefined;
  } catch {
    return undefined;
  }
}

export const DEFAULT_HOST = '127.0.0.1';

// Defaults to loopback so nginx is the only public entry point (backlog #33, D-213).
export function parseHost(raw: string | undefined): string {
  if (raw === undefined || raw === '') {
    return DEFAULT_HOST;
  }
  const host = raw.trim();
  if (host.length === 0 || /\s/.test(host)) {
    throw new Error(`HOST must be a hostname or IP with no spaces, got "${raw}"`);
  }
  return host;
}

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const result = CheckedEnv.safeParse(source);
  if (!result.success) {
    throw new Error(`Invalid environment.\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function r2Settings(env: Env): R2Settings {
  return {
    accountId: env.R2_ACCOUNT_ID,
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    bucket: env.R2_BUCKET,
  };
}

// Null when this machine has no photo space.
export function filesSettings(env: Env): FilesSettings | null {
  if (env.FILES_DIR === '') return null;
  return {
    dir: env.FILES_DIR,
    url: env.FILES_URL.replace(/\/+$/, ''),
    secret: env.FILES_SECRET,
  };
}
