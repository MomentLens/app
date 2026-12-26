// Plants one bug at a time in a copy of the code, runs the tests, and says which bugs they caught.
//
//   node scripts/mutate.mjs --suite worker             the worker's planted bugs
//   node scripts/mutate.mjs --inv 1,6 --surface queue  by root invariant, or by human-read surface
//   node scripts/mutate.mjs --id worker-first-send     one bug, by id
//   node scripts/mutate.mjs --base origin/main         the bugs on lines that differ from a commit
//   node scripts/mutate.mjs --list                     the bugs, without running anything
//   node scripts/mutate.mjs --check                    every bug still matches the code; no tests run
//
// The invariants in root AGENTS.md fail silently, so a passing suite says nothing about one unless a
// test fails when it is broken. scripts/mutations.mjs holds the bugs: each is one small wrong edit,
// the invariant or human-read surface it breaks, and the file it goes in.
//
// Exits 1 when a bug is missed, when a planted edit no longer matches the code or does not run, and
// when a bug marked harmless is caught. CI runs --check through mutate.test.mjs, so a pull request
// that changes a line with a planted bug updates the list too. CI then plants the bugs that pull
// request can have affected and holds it until the tests catch them (--base, D-213): a bug whose
// text is on a changed line, one in a function or policy that a changed migration makes, and one the
// pull request adds to the list or edits. All of them would take several minutes.
//
// The checkout is never edited. Each lane works in its own copy under the system's temporary folder,
// with the checkout's node_modules linked in, and the copies are deleted at the end. A copy holds
// what git would commit, so the root .env is not in it.
//
// A database bug (suite sql) replaces a function or a policy in the throwaway Postgres that
// scripts/localdb.mjs starts, and puts the original back. The address comes from .slices/localdb/env
// and nowhere else, so the dev server's database is out of reach. Start it first with
// `node scripts/localdb.mjs up`. These run one at a time, because they share that database.
//
// Each bug meets the tests nearest to it first, and the package's whole suite only when those pass,
// so "missed" always means the whole suite passed. --jobs <n> sets how many bugs run side by side.
import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { BUGS, SURFACES } from './mutations.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const SUITES = ['worker', 'api', 'mobile', 'sql'];

// Which tests a bug meets, from the file it is in. A shared-types bug names its suite.
export const suiteOf = (bug) => {
  if (bug.suite) return bug.suite;
  if (!bug.file) return 'sql';
  if (bug.file.startsWith('worker/')) return 'worker';
  if (bug.file.startsWith('apps/api/')) return 'api';
  if (bug.file.startsWith('apps/mobile/')) return 'mobile';
  throw new Error(`${bug.id}: no suite for ${bug.file}`);
};

const occurrences = (text, part) => text.split(part).length - 1;

// The text with the bug planted, or an error when the edit does not fit in exactly one place.
export const plant = (text, bug) => {
  const n = occurrences(text, bug.find);
  if (n !== 1) return { error: `its text is there ${n} times, not once` };
  const planted = text.replace(bug.find, () => bug.put);
  return planted === text ? { error: 'it changes nothing' } : { planted };
};

// The newest `create function public.<name>` in the migrations, as `create or replace`. Migrations
// are applied in the order of their names, so the last one is what the database runs.
export const latestFunction = (migrations, name) => {
  const start = new RegExp(`^create (?:or replace )?function public\\.${name}\\(`, 'gim');
  let found = null;
  for (const sql of migrations) {
    for (const m of sql.matchAll(start)) {
      const rest = sql.slice(m.index);
      const quote = rest.match(/\bas (\$\w*\$)/i);
      if (!quote) continue;
      const body = quote.index + quote[0].length;
      const end = rest.indexOf(quote[1], body);
      if (end === -1) continue;
      found = {
        create: `${rest.slice(0, end + quote[1].length)};`.replace(
          /^create (or replace )?function/i,
          'create or replace function',
        ),
        body: rest.slice(body, end),
      };
    }
  }
  return found;
};

// The newest `create policy <name>`, or an `alter policy` after it, neither with a `;` inside.
export const latestPolicy = (migrations, name) => {
  let found = null;
  for (const sql of migrations)
    for (const m of sql.matchAll(new RegExp(`^create policy ${name}\\b[^;]*;`, 'gim')))
      found = { create: m[0], table: m[0].match(/\bon (public\.\w+)/i)?.[1] };
  return found;
};

export const readMigrations = (root) => {
  const dir = join(root, 'supabase', 'migrations');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((f) => readFileSync(join(dir, f), 'utf8'));
};

// The statements that plant a database bug and that take it out again.
export const sqlBug = (bug, migrations) => {
  if (bug.plant) return { on: bug.plant, off: bug.undo };
  const source = bug.fn ? latestFunction(migrations, bug.fn) : latestPolicy(migrations, bug.policy);
  if (!source) return { error: `no migration creates ${bug.fn ?? bug.policy}` };
  const { planted, error } = plant(source.create, bug);
  if (error) return { error };
  if (bug.fn) return { on: planted, off: source.create, body: source.body };
  const drop = `drop policy ${bug.policy} on ${source.table};`;
  return { on: `${drop}\n${planted}`, off: `${drop}\n${source.create}` };
};

// The lines of each file's new side that `git diff -U0` says changed. Lines taken out leave none
// behind, so the two that now meet there stand for them.
export const changedLines = (diff) => {
  const files = new Map();
  let ranges = null;
  for (const line of diff.split('\n')) {
    const file = line.match(/^\+\+\+ (?:b\/(.+?)|\/dev\/null)\t?$/);
    if (file) files.set(file[1], (ranges = []));
    const hunk = line.match(/^@@ -\S+ \+(\d+)(?:,(\d+))? @@/);
    if (!hunk || !ranges) continue;
    const [from, count] = [Number(hunk[1]), Number(hunk[2] ?? 1)];
    ranges.push(count ? [from, from + count - 1] : [from, from + 1]);
  }
  files.delete(undefined);
  return files;
};

// The bugs a change can have affected. `read` gives a file's text now, and `old` is the list before.
export const affectedBugs = (bugs, { changed, read, old }) => {
  const before = new Map(old.map((b) => [b.id, JSON.stringify(b)]));
  const migrations = [...changed.keys()].filter((f) => /^supabase\/migrations\/.+\.sql$/.test(f));
  const made = migrations.map(read);
  return bugs.filter((bug) => {
    if (before.get(bug.id) !== JSON.stringify(bug)) return true;
    if (!bug.file) {
      if (bug.fn) return latestFunction(made, bug.fn) !== null;
      if (bug.policy) return latestPolicy(made, bug.policy) !== null;
      return made.length > 0;
    }
    const ranges = changed.get(bug.file);
    if (!ranges) return false;
    const text = read(bug.file);
    const first = text.slice(0, text.indexOf(bug.find)).split('\n').length;
    const last = first + bug.find.replace(/\n$/, '').split('\n').length - 1;
    return ranges.some(([from, to]) => from <= last && to >= first);
  });
};

const since = async (root, base) => {
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64e6 });
    if (r.status !== 0) throw new Error(`git ${args[0]} ${base} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  const changed = changedLines(git('diff', '-U0', '--no-ext-diff', '--no-color', base, '--'));
  // The list imports nothing, so its old text loads by itself.
  const text = git('show', `${base}:scripts/mutations.mjs`);
  const { BUGS: old } = await import(`data:text/javascript,${encodeURIComponent(text)}`);
  return { changed, old, read: (file) => readFileSync(join(root, file), 'utf8') };
};

// What is wrong with the list, one line for each problem.
export const check = (root, bugs) => {
  const problems = [];
  const migrations = bugs.some((b) => suiteOf(b) === 'sql') ? readMigrations(root) : [];
  const ids = new Set();
  for (const bug of bugs) {
    const say = (why) => problems.push(`${bug.id}: ${why}`);
    if (ids.has(bug.id)) say('two bugs have this id');
    ids.add(bug.id);
    if (!bug.what) say('it does not say what it breaks');
    if (!bug.inv?.length && !bug.surface) say('it names no invariant and no surface');
    if (bug.inv?.some((n) => !(n >= 1 && n <= 14))) say('there are 14 invariants');
    if (bug.surface && !SURFACES.includes(bug.surface)) say(`no surface is named ${bug.surface}`);
    if (!SUITES.includes(suiteOf(bug))) say(`no suite is named ${bug.suite}`);
    if (bug.file) {
      const path = join(root, bug.file);
      if (!existsSync(path)) say(`${bug.file} is gone`);
      else {
        const { error } = plant(readFileSync(path, 'utf8'), bug);
        if (error) say(`${error}, in ${bug.file}`);
      }
    } else {
      const { error } = sqlBug(bug, migrations);
      if (error) say(error);
    }
  }
  return problems;
};

// Only the throwaway database: the file localdb.mjs writes, on loopback, and never the port hb
// §13.4 tunnels the dev server's Postgres to.
export const localSettings = (text) => {
  const env = Object.fromEntries(
    text
      .split(/\r?\n/)
      .filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
  );
  for (const name of ['DATABASE_URL', 'API_DATABASE_URL', 'SUPABASE_URL']) {
    const url = URL.canParse(env[name] ?? '') ? new URL(env[name]) : null;
    if (env.RLS_LOCAL_DB !== '1' || url?.hostname !== '127.0.0.1' || url.port === '15432')
      throw new Error(`${name} in .slices/localdb/env is not scripts/localdb.mjs's database`);
  }
  return env;
};

// What a test run says about the bug: caught by a named test, passed, or the bug never ran.
export const judge = ({ status, output, timedOut }) => {
  if (timedOut) return { result: 'caught', by: 'the tests never finished' };
  if (status === 0) return { result: 'passed' };
  const text = output.replace(/\u001b\[[0-9;]*m/g, '');
  const jest = [...text.matchAll(/^\s*● (.+)$/gm)]
    .map((m) => m[1])
    .find((t) => !/Test suite failed to run|^Console$/.test(t));
  const pytest = text.match(/^FAILED (\S+::.+?)(?: - .*)?$/m)?.[1];
  const by = jest ?? pytest;
  if (by) return { result: 'caught', by };
  return { result: 'broken', by: text.trim().split('\n').slice(-12).join('\n') };
};

// One row per invariant and per surface. A bug that breaks two invariants counts under both.
export const tally = (results) => {
  const rows = new Map();
  const groups = [
    ...Array.from({ length: 14 }, (_, i) => [`Invariant ${i + 1}`, (b) => b.inv?.includes(i + 1)]),
    ...SURFACES.map((s) => [
      s === 'matching' ? 'Face matching, no surface' : `Surface: ${s}`,
      (b) => b.surface === s,
    ]),
    ['Total', () => true],
  ];
  for (const [name, belongs] of groups) {
    const all = results.filter((r) => belongs(r.bug));
    const real = all.filter((r) => !r.bug.harmless);
    if (!all.length) continue;
    rows.set(name, {
      planted: real.length,
      caught: real.filter((r) => r.result === 'caught').length,
      missed: real.filter((r) => r.result === 'missed').length,
      harmless: all.length - real.length,
    });
  }
  return rows;
};

export const table = (rows) =>
  [
    '| Breaks | Planted | Caught | Missed | Harmless |',
    '|---|---:|---:|---:|---:|',
    ...[...rows].map(
      ([name, r]) => `| ${name} | ${r.planted} | ${r.caught} | ${r.missed} | ${r.harmless} |`,
    ),
  ].join('\n');

export const failed = (r) =>
  r.result === 'broken' || r.result === (r.bug.harmless ? 'caught' : 'missed');

// --- the copies -------------------------------------------------------------------------------

const PACKAGES = ['apps/api', 'apps/mobile', 'packages/shared-types'];

// Links each installed package, and points a workspace package at the copy rather than the checkout.
export const linkModules = (root, copy) => {
  const own = new Map(
    PACKAGES.filter((p) => existsSync(join(root, p))).map((p) => [realpathSync(join(root, p)), p]),
  );
  const links = (from, to) => {
    if (!existsSync(from)) return;
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from)) {
      if (name.startsWith('.')) continue;
      if (name.startsWith('@')) links(join(from, name), join(to, name));
      else {
        const real = realpathSync(join(from, name));
        const target = own.has(real) ? join(copy, own.get(real)) : real;
        symlinkSync(target, join(to, name), 'junction');
      }
    }
  };
  for (const p of PACKAGES) links(join(root, p, 'node_modules'), join(copy, p, 'node_modules'));
  links(join(root, 'node_modules'), join(copy, 'node_modules'));
};

const makeCopy = (root, into, files) => {
  for (const file of files) {
    const to = join(into, file);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(join(root, file), to, { mode: constants.COPYFILE_FICLONE });
  }
  linkModules(root, into);
};

const children = new Set();
const run = (cmd, args, { cwd, env = {}, timeout = 180_000 }) =>
  new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(child);
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeout);
    const keep = (d) => (output += d);
    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', keep);
    child.on('error', (e) => (output += e.message));
    child.on('close', (status) => {
      clearTimeout(timer);
      children.delete(child);
      resolve({ status, output, timedOut });
    });
  });

let python;
const pythonOf = (root) => (python ??= findPython(root));
const findPython = (root) => {
  const venv = join(
    root,
    'worker/.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const found = [venv, 'python3', 'python'].find(
    (p) => spawnSync(p, ['-m', 'pytest', '--version']).status === 0,
  );
  if (!found) throw new Error('no Python with pytest; create worker/.venv as AGENTS.md says');
  return found;
};

// The runs a suite makes for a bug, nearest first. The last is the whole suite.
const runsOf = (suite, bug, { root, copy, local }) => {
  const node = (args, env) => (options) => run(process.execPath, args, { env, ...options });
  const jest = 'node_modules/jest/bin/jest.js';
  // Packages pnpm hoists for one another are found here, as its own launcher sets it.
  const NODE_PATH = join(root, 'node_modules/.pnpm/node_modules');
  if (suite === 'worker') {
    const py = pythonOf(root);
    const args = ['-m', 'pytest', '-q', '-x', '--no-header', '-p', 'no:cacheprovider'];
    // With no bytecode written, an edit that keeps the file's size and second is still read.
    const env = { PYTHONDONTWRITEBYTECODE: '1' };
    return [() => run(py, args, { cwd: join(copy, 'worker'), env })];
  }
  if (suite === 'api' || suite === 'mobile') {
    const cwd = join(copy, 'apps', suite);
    const args = [...(suite === 'api' ? ['--experimental-vm-modules'] : []), jest, '--bail'];
    const env = { NODE_PATH, REQUIRE_SUPABASE: '' };
    // Jest finds related tests only for a file inside the app, not in packages/shared-types.
    const related = bug?.file.startsWith(`apps/${suite}/`) && [
      '-i',
      '--findRelatedTests',
      join(copy, bug.file),
    ];
    return [
      ...(related ? [() => node([...args, ...related], env)({ cwd })] : []),
      () => node([...args, '--maxWorkers=2'], env)({ cwd }),
    ];
  }
  // As scripts/verify.mjs runs its rls check.
  const env = {
    ...local,
    NODE_PATH,
    REQUIRE_SUPABASE: '1',
    TEST_DATABASE_URL: local.API_DATABASE_URL,
    TEST_ADMIN_DATABASE_URL: local.DATABASE_URL,
  };
  const rls = [
    '--experimental-vm-modules',
    jest,
    'tests/integration/rls.test.ts',
    'tests/integration/database.test.ts',
    '--maxConcurrency=16',
  ];
  const api = { cwd: join(copy, 'apps/api') };
  const workerSql = () =>
    run(pythonOf(root), ['-m', 'pytest', '-q', '-x', 'tests/test_dev_sql.py', '--dev-sql'], {
      cwd: join(copy, 'worker'),
      env: { ...local, PYTHONDONTWRITEBYTECODE: '1' },
    });
  // A worker query is tried on the real database, then on the worker's own tests.
  if (bug?.file?.startsWith('worker/'))
    return [workerSql, ...runsOf('worker', bug, { root, copy, local })];
  return [
    ...(bug?.tests ? [() => node([...rls, '-t', bug.tests], env)(api)] : []),
    // An API query's text is also read by the API's own tests.
    ...(bug?.file ? runsOf('api', bug, { root, copy, local }).slice(0, 1) : []),
    () => node(rls, env)(api),
    ...(bug?.file ? [] : [workerSql]),
  ];
};

// On a busy machine a test can run out of time with no help from the bug, so that run is made again.
const SLOW = /Exceeded timeout of/;
const meet = async (runs) => {
  for (const go of runs) {
    let made = await go();
    if (SLOW.test(made.output)) made = await go();
    const verdict = judge(made);
    if (verdict.result !== 'passed') return verdict;
  }
  return { result: 'missed' };
};

// --- the run ----------------------------------------------------------------------------------

const describe = (r) =>
  `${(r.bug.harmless && r.result === 'missed' ? 'harmless' : r.result).padEnd(8)} ${r.bug.id}: ${r.bug.what}` +
  (r.result === 'caught' ? `\n           by ${r.by}` : r.result === 'broken' ? `\n${r.by}` : '');

export const plantAll = async (
  root,
  bugs,
  { jobs = 2, log = console.log, temp = tmpdir() } = {},
) => {
  const suites = SUITES.filter((s) => bugs.some((b) => suiteOf(b) === s));
  const base = realpathSync(mkdtempSync(join(temp, 'momentlens-mutate-')));
  const listed = spawnSync('git', ['ls-files', '-z', '-co', '--exclude-standard'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64e6,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  const files = listed.stdout
    .split('\0')
    .filter((f) => f && existsSync(join(root, f)) && !/^(audits|bench|loadtest|e2e)\//.test(f));

  let db = null;
  let off = null;
  const results = [];
  const clean = () => {
    for (const child of children) child.kill('SIGKILL');
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  };
  const stop = async () => {
    clean();
    if (db && off) await db.unsafe(off).catch((e) => log(`could not undo: ${e.message}`));
    process.exit(130);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    let local = null;
    if (suites.includes('sql')) {
      const path = join(root, '.slices/localdb/env');
      if (!existsSync(path)) throw new Error('run node scripts/localdb.mjs up first');
      local = localSettings(readFileSync(path, 'utf8'));
      const require = createRequire(join(root, 'apps/api/package.json'));
      const { default: postgres } = await import(pathToFileURL(require.resolve('postgres')).href);
      db = postgres(local.DATABASE_URL, { max: 1, onnotice: () => {} });
    }

    const lanes = Array.from({ length: Math.max(1, Math.min(jobs, bugs.length)) }, (_, i) =>
      join(base, String(i)),
    );
    for (const copy of lanes) makeCopy(root, copy, files);

    // A suite that fails on the code as it is would call every bug caught.
    const baselines = suites.map((suite, i) => async () => {
      const copy = lanes[i % lanes.length];
      const verdict = await meet(runsOf(suite, null, { root, copy, local }));
      if (verdict.result !== 'missed')
        throw new Error(`the ${suite} tests fail with no bug planted:\n${verdict.by}`);
    });
    for (let i = 0; i < baselines.length; i += lanes.length)
      await Promise.all(baselines.slice(i, i + lanes.length).map((b) => b()));

    const migrations = db ? readMigrations(root) : [];
    const plantInFile = async (bug, copy) => {
      const path = join(copy, bug.file);
      const before = readFileSync(path, 'utf8');
      const { planted, error } = plant(before, bug);
      if (error) return { result: 'broken', by: error };
      writeFileSync(path, planted);
      try {
        return await meet(runsOf(suiteOf(bug), bug, { root, copy, local }));
      } finally {
        writeFileSync(path, before);
      }
    };
    const plantInDatabase = async (bug, copy) => {
      const statements = sqlBug(bug, migrations);
      if (statements.error) return { result: 'broken', by: statements.error };
      if (statements.body) {
        const rows = await db`
          select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = ${bug.fn} and p.prosrc = ${statements.body}`;
        if (rows.length !== 1)
          return {
            result: 'broken',
            by: `the database's ${bug.fn} is not the migrations' one. Run scripts/localdb.mjs down, then up`,
          };
      }
      try {
        await db.unsafe(statements.on);
      } catch (e) {
        return { result: 'broken', by: e.message };
      }
      off = statements.off;
      try {
        return await meet(runsOf('sql', bug, { root, copy, local }));
      } finally {
        await db.unsafe(off);
        off = null;
      }
    };

    // Database bugs share one database, so one lane takes them all and the rest take the files.
    const inFiles = bugs.filter((b) => suiteOf(b) !== 'sql');
    const inDatabase = bugs.filter((b) => suiteOf(b) === 'sql');
    const work = async (copy, i) => {
      const next = () => (i === 0 && inDatabase.shift()) || inFiles.shift();
      for (let bug = next(); bug; bug = next()) {
        const verdict = await (bug.file ? plantInFile : plantInDatabase)(bug, copy);
        const result = { bug, ...verdict };
        results.push(result);
        log(describe(result));
      }
    };
    await Promise.all(lanes.map(work));
    return results;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
    await db?.end({ timeout: 5 });
    clean();
  }
};

const USAGE = `usage: node scripts/mutate.mjs [--suite <${SUITES.join('|')},...>] [--inv <1-14,...>] [--surface <${SURFACES.join('|')},...>] [--id <id,...>] [--base <commit>] [--jobs <n>] [--list | --check]`;

export const pick = (bugs, { suite, inv, surface, id }) => {
  const list = (v) => (v ?? '').split(',').filter(Boolean);
  const [suites, invs, surfaces, ids] = [suite, inv, surface, id].map(list);
  const known = [
    ...suites.map((s) => [s, SUITES.includes(s)]),
    ...invs.map((n) => [n, /^([1-9]|1[0-4])$/.test(n)]),
    ...surfaces.map((s) => [s, SURFACES.includes(s)]),
    ...ids.map((i) => [i, bugs.some((b) => b.id === i)]),
  ];
  const unknown = known.filter(([, ok]) => !ok).map(([v]) => v);
  if (unknown.length) throw new Error(`unknown: ${unknown.join(', ')}`);
  // --inv and --surface together mean either one. Every other pair narrows.
  const about = invs.length || surfaces.length;
  return bugs.filter(
    (b) =>
      (!suites.length || suites.includes(suiteOf(b))) &&
      (!ids.length || ids.includes(b.id)) &&
      (!about || b.inv?.some((n) => invs.includes(String(n))) || surfaces.includes(b.surface)),
  );
};

if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        suite: { type: 'string' },
        inv: { type: 'string' },
        surface: { type: 'string' },
        id: { type: 'string' },
        base: { type: 'string' },
        jobs: { type: 'string' },
        list: { type: 'boolean' },
        check: { type: 'boolean' },
      },
    });
    const jobs = Number(values.jobs ?? Math.min(2, availableParallelism()));
    if (!Number.isInteger(jobs) || jobs < 1) throw new Error('--jobs takes a whole number');
    let bugs = pick(BUGS, values);
    if (!bugs.length) throw new Error('no planted bug matches');
    const problems = check(ROOT, BUGS);
    if (problems.length) {
      console.log(
        `scripts/mutations.mjs no longer matches the code. Update each one's text, or remove it with its reason in the pull request:\n${problems.join('\n')}`,
      );
      process.exit(1);
    }
    if (values.base) bugs = affectedBugs(bugs, await since(ROOT, values.base));
    // CI installs a package's tools only when there is a bug to plant in it.
    if (values.list && process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `bugs=${bugs.length}\n`);
    if (values.check) console.log(`${BUGS.length} planted bugs match the code`);
    else if (!bugs.length) console.log(`No planted bug is on a line changed since ${values.base}`);
    else if (values.list)
      for (const b of bugs)
        console.log(
          `${b.id}  [${[...(b.inv ?? []).map((n) => `invariant ${n}`), b.surface].filter(Boolean).join(', ')}]  ${b.what}${b.harmless ? `\n    harmless: ${b.harmless}` : ''}`,
        );
    else {
      const started = Date.now();
      const results = await plantAll(ROOT, bugs, { jobs });
      const bad = results.filter(failed);
      console.log(`\n${table(tally(results))}`);
      for (const r of bad)
        console.log(
          `\n${r.result === 'caught' ? `${r.bug.id} is marked harmless and a test caught it, so unmark it` : `${r.result}: ${r.bug.id}`}`,
        );
      console.log(`\n${results.length} bugs in ${((Date.now() - started) / 1000).toFixed(0)} s`);
      process.exitCode = bad.length ? 1 : 0;
    }
  } catch (e) {
    console.error(`mutate: ${e.message}\n${USAGE}`);
    process.exitCode = 2;
  }
}
