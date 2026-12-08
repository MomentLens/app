// The auth.uid() shim in ci-bootstrap.sql reads a caller's id the way Supabase Auth's own function
// does (D-197). A uid() that returns null for a signed-in caller makes every "sees nothing"
// assertion in the RLS suite pass for the wrong reason (fu-8-02), so scripts/localdb.mjs runs this
// before any suite. It needs DATABASE_URL, the postgres login of a database the bootstrap ran on.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, test } from 'node:test';

const require = createRequire(new URL('../../apps/api/package.json', import.meta.url));
// postgres.js 4 is an ES module, so require() returns its namespace and the client is its default.
const postgres = require('postgres').default;

const url = process.env.DATABASE_URL;
const sql = url ? postgres(url, { max: 1, onnotice: () => {} }) : null;
after(() => sql?.end());

// Runs as `role` with these settings, as tests/support/sql-client.ts runs a caller.
const as = (role, settings) =>
  sql.begin(async (tx) => {
    await tx`select set_config('role', ${role}, true)`;
    for (const [name, value] of Object.entries(settings))
      await tx`select set_config(${name}, ${value}, true)`;
    const [row] = await tx`select auth.uid() as uid, auth.role() as role`;
    return row;
  });

test(
  'auth.uid() and auth.role() read the sub and role inside request.jwt.claims',
  {
    skip: !sql && 'needs DATABASE_URL',
  },
  async () => {
    const sub = randomUUID();
    const row = await as('authenticated', {
      'request.jwt.claims': JSON.stringify({ sub, role: 'authenticated' }),
    });
    assert.equal(row.uid, sub);
    assert.equal(row.role, 'authenticated');
  },
);

test(
  'auth.uid() reads request.jwt.claim.sub first, as Auth did before the JSON setting',
  {
    skip: !sql && 'needs DATABASE_URL',
  },
  async () => {
    const sub = randomUUID();
    const row = await as('authenticated', {
      'request.jwt.claim.sub': sub,
      'request.jwt.claims': JSON.stringify({ sub: randomUUID() }),
    });
    assert.equal(row.uid, sub);
  },
);

test(
  'auth.uid() is null for a caller with no claims',
  {
    skip: !sql && 'needs DATABASE_URL',
  },
  async () => {
    const row = await as('anon', { 'request.jwt.claims': JSON.stringify({ role: 'anon' }) });
    assert.equal(row.uid, null);
    assert.equal(row.role, 'anon');
  },
);
