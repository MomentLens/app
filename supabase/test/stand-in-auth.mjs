// A stand-in for the Supabase Auth endpoints the RLS tests call, for CI's throwaway database
// (scripts/localdb.mjs, D-197). It is not Auth: it serves only what auth-js 2.116 calls from
// apps/api/tests/integration/rls.test.ts and the API's getClaims check, and nothing the app calls.
//
//   GET    /auth/v1/health
//   GET    /auth/v1/.well-known/jwks.json      the public half of a fresh ES256 key, with a kid
//   POST   /auth/v1/admin/users                createUser, confirmed, with user_metadata
//   GET    /auth/v1/admin/users                listUsers, page and per_page
//   GET    /auth/v1/admin/users/:id            getUserById
//   DELETE /auth/v1/admin/users/:id            deleteUser, a hard delete
//   POST   /auth/v1/token?grant_type=password  signInWithPassword
//   GET    /auth/v1/user                       the user behind a bearer token it signed
//
// It writes auth.users as supabase_auth_admin, the login GoTrue uses, so the signup trigger and
// every ON DELETE rule run as they do on the server. A database error answers 500
// unexpected_failure, as GoTrue does, so a refused signup or a blocked delete reaches the test as
// an error. The admin endpoints need the service-role key as the bearer, as GoTrue's do.
//
// Settings, from the environment: STAND_IN_AUTH_PORT, AUTH_DATABASE_URL (supabase_auth_admin),
// SUPABASE_SERVICE_ROLE_KEY. Its only package is postgres, from apps/api.
import {
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  scryptSync,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
// postgres.js 4 is an ES module, so require() returns its namespace and the client is its default.
const postgres = require('postgres').default;

const port = Number(process.env.STAND_IN_AUTH_PORT);
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!port || !process.env.AUTH_DATABASE_URL || !serviceRoleKey) {
  console.error(
    'stand-in-auth needs STAND_IN_AUTH_PORT, AUTH_DATABASE_URL and SUPABASE_SERVICE_ROLE_KEY',
  );
  process.exit(2);
}
const sql = postgres(process.env.AUTH_DATABASE_URL, { max: 8, onnotice: () => {} });

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const kid = randomUUID();
const jwk = {
  ...publicKey.export({ format: 'jwk' }),
  kid,
  alg: 'ES256',
  use: 'sig',
  key_ops: ['verify'],
};
const signingKey = createPrivateKey(privateKey.export({ format: 'pem', type: 'pkcs8' }));
const issuer = `http://127.0.0.1:${port}/auth/v1`;

const b64 = (v) => Buffer.from(typeof v === 'string' ? v : JSON.stringify(v)).toString('base64url');
const signJwt = (claims) => {
  const head = `${b64({ alg: 'ES256', kid, typ: 'JWT' })}.${b64(claims)}`;
  const sig = sign('sha256', Buffer.from(head), { key: signingKey, dsaEncoding: 'ieee-p1363' });
  return `${head}.${sig.toString('base64url')}`;
};
const verifyJwt = (token) => {
  const [h, p, s] = String(token).split('.');
  if (!s) return null;
  const ok = verify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key: publicKey, dsaEncoding: 'ieee-p1363' },
    Buffer.from(s, 'base64url'),
  );
  if (!ok) return null;
  const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  return claims.exp * 1000 > Date.now() ? claims : null;
};

const hash = (password) => {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(password, salt, 32).toString('hex')}`;
};
const matches = (password, stored) => {
  const [kind, salt, want] = String(stored ?? '').split('$');
  const wanted = Buffer.from(want ?? '', 'hex');
  // A hash of another kind or length is a refused login, as GoTrue answers, never a crash.
  if (kind !== 'scrypt' || wanted.length !== 32) return false;
  const got = scryptSync(String(password), Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(got, wanted);
};

const USER_COLUMNS = sql`id, aud, role, email, email_confirmed_at, raw_app_meta_data, raw_user_meta_data, is_anonymous, deleted_at, last_sign_in_at, created_at, updated_at`;
const toUser = (r) => ({
  id: r.id,
  aud: r.aud,
  role: r.role,
  email: r.email,
  email_confirmed_at: r.email_confirmed_at,
  confirmed_at: r.email_confirmed_at,
  phone: '',
  last_sign_in_at: r.last_sign_in_at,
  app_metadata: r.raw_app_meta_data ?? {},
  user_metadata: r.raw_user_meta_data ?? {},
  identities: [],
  created_at: r.created_at,
  updated_at: r.updated_at,
  is_anonymous: r.is_anonymous,
  deleted_at: r.deleted_at,
});

class Answer extends Error {
  constructor(status, errorCode, msg) {
    super(msg);
    this.status = status;
    this.body = { code: status, error_code: errorCode, msg };
  }
}
const notFound = () => new Answer(404, 'user_not_found', 'User not found');
// A database error, as GoTrue reports one: the test sees an error and no user.
const dbFailure = (what, error) => {
  console.error(`stand-in-auth: ${what}: ${error.message}`);
  return new Answer(500, 'unexpected_failure', `Database error ${what}`);
};

const isUuid = (s) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const findUser = async (id) => {
  if (!isUuid(id)) throw notFound();
  const [row] = await sql`select ${USER_COLUMNS} from auth.users where id = ${id}`;
  if (!row) throw notFound();
  return row;
};

const requireServiceRole = (req) => {
  if (req.headers.authorization !== `Bearer ${serviceRoleKey}`)
    throw new Answer(403, 'not_admin', 'User not allowed');
};

const routes = {
  'GET /health': () => ({ name: 'stand-in-auth' }),
  'GET /.well-known/jwks.json': () => ({ keys: [jwk] }),

  'POST /admin/users': async (req, body) => {
    requireServiceRole(req);
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    if (!email || !body.password)
      throw new Answer(400, 'validation_failed', 'Email and password are required');
    const [taken] = await sql`select 1 from auth.users where email = ${email}`;
    if (taken)
      throw new Answer(
        422,
        'email_exists',
        'A user with this email address has already been registered',
      );
    const now = new Date();
    try {
      const [row] = await sql`
        insert into auth.users (instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        values ('00000000-0000-0000-0000-000000000000', ${randomUUID()}, 'authenticated', 'authenticated',
          ${email}, ${hash(body.password)}, ${body.email_confirm ? now : null},
          ${sql.json({ provider: 'email', providers: ['email'], ...(body.app_metadata ?? {}) })},
          ${sql.json(body.user_metadata ?? {})}, ${now}, ${now})
        returning ${USER_COLUMNS}`;
      return toUser(row);
    } catch (error) {
      throw dbFailure('creating new user', error);
    }
  },

  'GET /admin/users': async (req, _body, url) => {
    requireServiceRole(req);
    const page = Math.max(1, Number(url.searchParams.get('page')) || 1);
    const perPage = Math.min(1000, Math.max(1, Number(url.searchParams.get('per_page')) || 50));
    const rows = await sql`select ${USER_COLUMNS} from auth.users order by created_at, id
      limit ${perPage} offset ${(page - 1) * perPage}`;
    return { users: rows.map(toUser), aud: 'authenticated' };
  },

  'GET /admin/users/:id': async (req, _body, _url, id) => {
    requireServiceRole(req);
    return toUser(await findUser(id));
  },

  'DELETE /admin/users/:id': async (req, _body, _url, id) => {
    requireServiceRole(req);
    const row = await findUser(id);
    try {
      await sql`delete from auth.users where id = ${id}`;
    } catch (error) {
      throw dbFailure('deleting user', error);
    }
    return toUser(row);
  },

  'POST /token': async (_req, body, url) => {
    if (url.searchParams.get('grant_type') !== 'password')
      throw new Answer(400, 'unsupported_grant_type', 'Only the password grant is served here');
    const email = String(body.email ?? '')
      .trim()
      .toLowerCase();
    const [row] = await sql`select ${USER_COLUMNS}, encrypted_password from auth.users
      where email = ${email} and deleted_at is null`;
    if (!row || !matches(body.password, row.encrypted_password)) {
      const e = new Answer(400, 'invalid_credentials', 'Invalid login credentials');
      e.body = {
        ...e.body,
        error: 'invalid_grant',
        error_description: 'Invalid login credentials',
      };
      throw e;
    }
    const [signedIn] = await sql`update auth.users set last_sign_in_at = now() where id = ${row.id}
      returning ${USER_COLUMNS}`;
    const user = toUser(signedIn);
    const iat = Math.floor(Date.now() / 1000);
    const expiresIn = 3600;
    const accessToken = signJwt({
      iss: issuer,
      sub: user.id,
      aud: 'authenticated',
      exp: iat + expiresIn,
      iat,
      email: user.email,
      phone: '',
      app_metadata: user.app_metadata,
      user_metadata: user.user_metadata,
      role: 'authenticated',
      aal: 'aal1',
      amr: [{ method: 'password', timestamp: iat }],
      session_id: randomUUID(),
      is_anonymous: false,
    });
    return {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: expiresIn,
      expires_at: iat + expiresIn,
      refresh_token: randomBytes(16).toString('hex'),
      user,
    };
  },

  'GET /user': async (req) => {
    const claims = verifyJwt(String(req.headers.authorization ?? '').replace(/^Bearer /, ''));
    if (!claims) throw new Answer(403, 'bad_jwt', 'invalid JWT');
    return toUser(await findUser(claims.sub));
  },
};

const readBody = async (req) => {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : {};
};

createServer(async (req, res) => {
  const url = new URL(req.url, issuer);
  const path = url.pathname.replace(/^\/auth\/v1/, '').replace(/\/$/, '') || '/';
  const id = path.match(/^\/admin\/users\/([^/]+)$/)?.[1];
  const handler = routes[`${req.method} ${id ? '/admin/users/:id' : path}`];
  let status = 200;
  let body;
  try {
    if (!handler)
      throw new Answer(
        404,
        'not_found',
        `${req.method} ${url.pathname} is not served by the stand-in`,
      );
    body = await handler(req, await readBody(req), url, id && decodeURIComponent(id));
  } catch (error) {
    if (error instanceof Answer) {
      status = error.status;
      body = error.body;
    } else {
      console.error(`stand-in-auth: ${req.method} ${url.pathname}: ${error.stack}`);
      status = 500;
      body = { code: 500, error_code: 'unexpected_failure', msg: error.message };
    }
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}).listen(port, '127.0.0.1', () => console.log(`stand-in-auth listening on ${issuer}`));
