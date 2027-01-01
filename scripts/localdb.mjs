// A throwaway database for the RLS and worker SQL suites, the way CI's job `RLS and worker SQL,
// dev project` runs them (D-195, D-197). It never reaches the dev server's database.
//
//   node scripts/localdb.mjs up     start it; prints the settings the suites need
//   node scripts/localdb.mjs down   stop it and the stand-in Auth
//
// `up` starts supabase/postgres at the tag the dev server runs, on 127.0.0.1:54329, then applies
// supabase/test/ci-bootstrap.sql as supabase_admin and every migration in supabase/migrations/ in
// order as postgres, each in one transaction and stopping at the first error, and gives the worker's
// login the rights in infra/supabase/worker-role.sql. It then runs
// supabase/test/shim.test.mjs, because a wrong auth.uid() lets every negative test pass (fu-8-02),
// starts supabase/test/stand-in-auth.mjs on 127.0.0.1:54321, and makes one account, which the
// worker's SQL test needs to own its test photo. Any failure exits non-zero.
//
// The settings go to .slices/localdb/env, and to $GITHUB_ENV in CI. On a developer's machine,
// load that file so the root .env's dev-project values are not used:
//
//   node --env-file=.slices/localdb/env scripts/verify.mjs rls worker-sql --force
//
// LOCALDB_LAST_MIGRATION names the last migration file to apply, for a run that needs an older schema
// (bench/ab/rig.mjs). The suites need every migration, so leave it unset for them.
//
// It needs Docker and Node; psql runs inside the container. The suites still need what
// scripts/verify.mjs names: pnpm for rls, the worker's Python for worker-sql. r2-bucket.test.ts does
// not run here and goes through the tunnel. RLS_LOCAL_DB below is what tells a suite it is on the
// throwaway Postgres; the Realtime delivery test that used to skip on it went with Realtime (S-67).
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
// The db image in Supabase's docker-compose.yml at the commit infra/supabase/setup.sh pins.
const IMAGE = 'supabase/postgres:17.6.1.136';
// Another name and other ports let a second database run beside this one (bench/ab.mjs, D-220).
const NAME = process.env.LOCALDB_NAME ?? 'localdb';
const CONTAINER = `momentlens-${NAME}`;
const PG_PORT = Number(process.env.LOCALDB_PG_PORT ?? 54329);
const AUTH_PORT = Number(process.env.LOCALDB_AUTH_PORT ?? 54321);
const LAST_MIGRATION = process.env.LOCALDB_LAST_MIGRATION;
// Not secrets: a container on loopback that lives for one run. ci-bootstrap.sql sets the same.
const PASSWORD = 'postgres';
const state = join(root, '.slices', NAME);
const pidFile = join(state, 'auth.pid');

const db = (login) => `postgresql://${login}:${PASSWORD}@127.0.0.1:${PG_PORT}/postgres`;
const settings = {
  SUPABASE_URL: `http://127.0.0.1:${AUTH_PORT}`,
  // The stand-in checks the service-role value as GoTrue does, and ignores the publishable one.
  SUPABASE_PUBLISHABLE_KEY: 'stand-in-publishable-key',
  SUPABASE_SERVICE_ROLE_KEY: 'stand-in-service-role-key',
  API_DATABASE_URL: db('momentlens_api'),
  DATABASE_URL: db('postgres'),
  // The worker's own login, for infra/supabase/test_worker_role.py. Nothing else reads it.
  WORKER_DATABASE_URL: db('momentlens_worker'),
  RLS_LOCAL_DB: '1',
};

const log = (msg) => console.log(`localdb: ${msg}`);
const die = (msg) => {
  console.error(`localdb: ${msg}`);
  process.exit(1);
};
const docker = (args, input) =>
  spawnSync('docker', args, { encoding: 'utf8', input, maxBuffer: 64e6 });
const psql = (login, file) => psqlText(login, readFileSync(file, 'utf8'));
const psqlText = (login, sql) =>
  docker(
    [
      'exec',
      '-i',
      '-e',
      `PGPASSWORD=${PASSWORD}`,
      CONTAINER,
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      login,
      '-d',
      'postgres',
      '-X',
      '-q',
      '-v',
      'ON_ERROR_STOP=1',
      '--single-transaction',
      '-f',
      '-',
    ],
    sql,
  );

const down = () => {
  if (existsSync(pidFile)) {
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')));
    } catch {
      // Already gone.
    }
    rmSync(pidFile);
  }
  docker(['rm', '-f', CONTAINER]);
};

const up = async () => {
  const started = Date.now();
  const since = () => `${((Date.now() - started) / 1000).toFixed(1)} s`;
  const migrations = readdirSync(join(root, 'supabase', 'migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  if (LAST_MIGRATION !== undefined) {
    const last = migrations.indexOf(LAST_MIGRATION);
    // Applying every migration instead would build a schema the caller did not ask for.
    if (last === -1)
      die(`LOCALDB_LAST_MIGRATION: no file "${LAST_MIGRATION}" in supabase/migrations`);
    migrations.length = last + 1;
  }
  if (docker(['version']).status !== 0) die('Docker is not running.');
  if (docker(['inspect', CONTAINER]).status === 0)
    die(`${CONTAINER} is already running. Run node scripts/localdb.mjs down first.`);
  mkdirSync(state, { recursive: true });

  const run = docker([
    'run',
    '-d',
    '--name',
    CONTAINER,
    '-p',
    `127.0.0.1:${PG_PORT}:5432`,
    '-e',
    `POSTGRES_PASSWORD=${PASSWORD}`,
    IMAGE,
  ]);
  if (run.status !== 0) die(`could not start ${IMAGE}:\n${run.stderr}`);
  log(`started ${IMAGE} (${since()})`);

  // The image's entrypoint runs its init scripts on a socket-only server, then restarts on TCP. A
  // TCP login as supabase_admin answers only after that.
  for (let ready = false; !ready;) {
    if (Date.now() - started > 180_000)
      die(
        `Postgres did not start in 180 s:\n${docker(['logs', '--tail', '40', CONTAINER]).stderr}`,
      );
    const r = docker([
      'exec',
      '-e',
      `PGPASSWORD=${PASSWORD}`,
      CONTAINER,
      'psql',
      '-h',
      '127.0.0.1',
      '-U',
      'supabase_admin',
      '-d',
      'postgres',
      '-tAc',
      'select 1',
    ]);
    ready = r.status === 0 && r.stdout.trim() === '1';
    if (!ready) await sleep(1000);
  }
  log(`Postgres answers (${since()})`);

  const boot = psql('supabase_admin', join(root, 'supabase', 'test', 'ci-bootstrap.sql'));
  if (boot.status !== 0) die(`ci-bootstrap.sql failed:\n${boot.stderr}`);

  for (const file of migrations) {
    const r = psql('postgres', join(root, 'supabase', 'migrations', file));
    if (r.status !== 0) die(`${file} failed:\n${r.stderr}`);
  }
  log(
    `applied the bootstrap and ${migrations.length} migrations, up to ${migrations.at(-1)} (${since()})`,
  );

  // The worker's login and its rights, as setup.sh makes them. The grant to postgres is for the
  // tests alone, which switch to the role from their own session.
  const worker = psqlText(
    'postgres',
    `create role momentlens_worker login noinherit password '${PASSWORD}';
grant momentlens_worker to postgres;
${readFileSync(join(root, 'infra', 'supabase', 'worker-role.sql'), 'utf8')}`,
  );
  if (worker.status !== 0) die(`worker-role.sql failed:\n${worker.stderr}`);

  // pg_net with the rights the server's webhooks.sql gives, then what setup.sh does about them.
  const net = psqlText(
    'supabase_admin',
    `create extension if not exists pg_net schema extensions;
grant usage on schema net to postgres, anon, authenticated, service_role;
grant execute on all functions in schema net to postgres, anon, authenticated, service_role;
${readFileSync(join(root, 'infra', 'supabase', 'close-pg-net.sql'), 'utf8')}`,
  );
  if (net.status !== 0) die(`close-pg-net.sql failed:\n${net.stderr}`);

  const shim = spawnSync(
    process.execPath,
    ['--test', '--test-reporter=tap', 'supabase/test/shim.test.mjs'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: settings.DATABASE_URL },
    },
  );
  // Every test ran and passed: a skipped one means it never reached the database.
  const count = (label) => Number(shim.stdout.match(new RegExp(`^# ${label} (\\d+)`, 'm'))?.[1]);
  if (shim.status !== 0 || !(count('pass') > 0) || count('fail') !== 0 || count('skipped') !== 0)
    die(
      `the auth.uid() shim test failed, so no suite can be trusted:\n${shim.stdout}${shim.stderr}`,
    );
  log('the auth.uid() shim reads the claims as Auth does');

  const out = openSync(join(state, 'auth.log'), 'w');
  const auth = spawn(process.execPath, ['supabase/test/stand-in-auth.mjs'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    env: {
      ...process.env,
      STAND_IN_AUTH_PORT: String(AUTH_PORT),
      AUTH_DATABASE_URL: db('supabase_auth_admin'),
      SUPABASE_SERVICE_ROLE_KEY: settings.SUPABASE_SERVICE_ROLE_KEY,
    },
  });
  closeSync(out);
  auth.unref();
  writeFileSync(pidFile, String(auth.pid));
  const authUrl = `${settings.SUPABASE_URL}/auth/v1`;
  for (let i = 0; ; i += 1) {
    const ok = await fetch(`${authUrl}/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) break;
    if (i === 50)
      die(`the stand-in Auth did not answer:\n${readFileSync(join(state, 'auth.log'), 'utf8')}`);
    await sleep(100);
  }

  const owner = await fetch(`${authUrl}/admin/users`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${settings.SUPABASE_SERVICE_ROLE_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      email: 'worker-sql-owner@localdb.test',
      password: 'worker-sql-owner',
      email_confirm: true,
      user_metadata: { full_name: 'Worker SQL owner' },
    }),
  });
  if (!owner.ok) die(`could not make the worker SQL test's account: ${await owner.text()}`);
  log(`the stand-in Auth answers on ${authUrl} (${since()})`);

  const env = Object.entries(settings)
    .map(([k, v]) => `${k}=${v}\n`)
    .join('');
  writeFileSync(join(state, 'env'), env);
  if (process.env.GITHUB_ENV) appendFileSync(process.env.GITHUB_ENV, env);
  log(`ready in ${since()}; settings in .slices/${NAME}/env`);
};

const command = process.argv[2];
if (command === 'up') await up();
else if (command === 'down') down();
else {
  console.log('usage: node scripts/localdb.mjs up|down');
  process.exit(2);
}
