// mutate.mjs against small texts and a small checkout of its own, so no package's tests run here. The
// first test is the one that reads the real code: it fails when a planted bug no longer matches it.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  affectedBugs,
  changedLines,
  check,
  failed,
  judge,
  latestFunction,
  linkModules,
  localSettings,
  pick,
  plant,
  plantAll,
  sqlBug,
  table,
  tally,
} from './mutate.mjs';
import { BUGS } from './mutations.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

test('every planted bug still matches the code', () => {
  assert.deepEqual(
    check(ROOT, BUGS),
    [],
    'a line with a planted bug changed: update that bug in scripts/mutations.mjs',
  );
});

test('every invariant and every human-read surface has a bug planted', () => {
  for (let n = 1; n <= 14; n += 1) assert.ok(pick(BUGS, { inv: String(n) }).length, `${n}`);
  for (const surface of ['serving', 'rls', 'queue', 'auth'])
    assert.ok(pick(BUGS, { surface }).length, surface);
});

test('a bug is planted only where its text is there once, and is put in as written', () => {
  assert.deepEqual(plant('a b c', { find: 'b', put: '$& x' }), { planted: 'a $& x c' });
  assert.match(plant('a b b', { find: 'b', put: 'x' }).error, /2 times/);
  assert.match(plant('a', { find: 'b', put: 'x' }).error, /0 times/);
  assert.match(plant('a', { find: 'a', put: 'a' }).error, /changes nothing/);
});

const MIGRATIONS = [
  `create function public.f(a int)
returns int language sql as $$
  select 1;
$$;
create function public.f_other() returns int language sql as $$ select 9; $$;`,
  `create or replace function public.f(a int)
returns int language sql as $body$
  select 2;
$body$;
create policy p on public.media
  for select using (a is not null);`,
];

test('a database bug goes into the newest definition, and the original comes back', () => {
  assert.equal(latestFunction(MIGRATIONS, 'f').body, '\n  select 2;\n');
  assert.equal(latestFunction(MIGRATIONS, 'missing'), null);
  const fn = sqlBug({ fn: 'f', find: 'select 2', put: 'select 3' }, MIGRATIONS);
  assert.match(fn.on, /^create or replace function public\.f\([\s\S]*select 3;\n\$body\$;$/);
  assert.match(fn.off, /select 2;/);
  assert.match(sqlBug({ fn: 'f', find: 'select 1', put: 'x' }, MIGRATIONS).error, /0 times/);

  const policy = sqlBug({ policy: 'p', find: 'a is not null', put: 'true' }, MIGRATIONS);
  assert.match(policy.on, /^drop policy p on public\.media;\ncreate policy p[\s\S]*\(true\);$/);
  assert.match(policy.off, /^drop policy p on public\.media;\ncreate policy p[\s\S]*not null\);$/);
  assert.match(sqlBug({ policy: 'q', find: 'a', put: 'b' }, MIGRATIONS).error, /no migration/);
});

test('the list is refused with a stale text, a repeated id or no invariant', () => {
  const bug = { id: 'x', inv: [1], what: 'w', file: 'worker/app/variants.py' };
  assert.match(check(ROOT, [{ ...bug, find: 'not in the file', put: '' }])[0], /0 times/);
  assert.match(check(ROOT, [{ ...bug, file: 'worker/app/gone.py' }])[0], /is gone/);
  assert.match(check(ROOT, [{ ...bug, inv: [15], find: 'def plan(', put: '' }])[0], /14/);
  const twice = check(
    ROOT,
    [1, 2].map(() => ({ ...bug, inv: [], find: 'def plan(', put: 'x' })),
  );
  assert.equal(twice.filter((p) => /two bugs/.test(p)).length, 1);
  assert.equal(twice.filter((p) => /no invariant/.test(p)).length, 2);
});

test('a change meets the bugs on its lines, in its migrations and in the list itself', () => {
  const diff = [
    ...['--- a/worker/a.py', '+++ b/worker/a.py', '@@ -3 +3,2 @@', '-x', '+y', '+z'],
    ...['@@ -9,2 +9,0 @@ def f():', '-gone', '-gone'],
    ...['--- /dev/null', '+++ b/supabase/migrations/2_b.sql', '@@ -0,0 +1,5 @@'],
    ...['--- a/worker/dead.py', '+++ /dev/null', '@@ -1,4 +0,0 @@'],
  ].join('\n');
  const changed = changedLines(diff);
  assert.deepEqual(
    [...changed],
    [
      ['worker/a.py', [[3, 4], [9, 10]]], // prettier-ignore
      ['supabase/migrations/2_b.sql', [[1, 5]]],
    ],
  );
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1};`).join('\n');
  const read = (file) => (file === 'worker/a.py' ? lines : MIGRATIONS[1]);
  const at = (id, find) => ({ id, file: 'worker/a.py', find, put: '' });
  const bugs = [
    at('above', 'line 2;'),
    at('on', 'line 4;'),
    at('spans', 'line 1;\nline 2;\nline 3;'),
    at('ends-before', 'line 1;\nline 2;\n'),
    at('beside-the-cut', 'line 10;'),
    at('below', 'line 11;'),
    { id: 'edited', file: 'worker/b.py', find: 'x', put: 'now' },
    { id: 'other-file', file: 'worker/b.py', find: 'x', put: 'y' },
    { id: 'made-again', fn: 'f' },
    { id: 'not-made-again', fn: 'f_other' },
    { id: 'policy', policy: 'p' },
  ];
  const old = bugs.map((b) => (b.id === 'edited' ? { ...b, put: 'then' } : b));
  const ids = (list) => affectedBugs(bugs, { changed, read, old: list }).map((b) => b.id);
  assert.deepEqual(ids(old), [
    ...['on', 'spans', 'beside-the-cut', 'edited', 'made-again', 'policy'],
  ]);
  assert.ok(ids(old.filter((b) => b.id !== 'other-file')).includes('other-file'), 'a new bug');
});

test('only the throwaway database is accepted, never the tunnel to the dev server', () => {
  const env = (port, host = '127.0.0.1', local = '1') =>
    [
      `DATABASE_URL=postgresql://postgres:p@${host}:${port}/postgres`,
      `API_DATABASE_URL=postgresql://api:p@${host}:${port}/postgres`,
      'SUPABASE_URL=http://127.0.0.1:54321',
      `RLS_LOCAL_DB=${local}`,
    ].join('\n');
  assert.equal(localSettings(env(54329)).RLS_LOCAL_DB, '1');
  assert.throws(() => localSettings(env(15432)), /not scripts\/localdb/);
  assert.throws(() => localSettings(env(54329, 'db.example.com')), /not scripts\/localdb/);
  assert.throws(() => localSettings(env(54329, '127.0.0.1', '')), /not scripts\/localdb/);
  assert.throws(() => localSettings(''), /not scripts\/localdb/);
});

test('a bug counts as caught only when a named test failed', () => {
  assert.deepEqual(judge({ status: 0, output: '' }), { result: 'passed' });
  assert.deepEqual(judge({ status: 1, output: '  ● album › hides it\n' }), {
    result: 'caught',
    by: 'album › hides it',
  });
  assert.deepEqual(judge({ status: 1, output: 'FAILED tests/test_a.py::test_b - assert 1\n' }), {
    result: 'caught',
    by: 'tests/test_a.py::test_b',
  });
  assert.equal(judge({ status: null, output: '', timedOut: true }).result, 'caught');
  // A bug that does not compile proves nothing about the tests.
  const suite = '  ● Test suite failed to run\n    SyntaxError\n';
  assert.equal(judge({ status: 1, output: suite }).result, 'broken');
  assert.equal(judge({ status: 2, output: 'ERROR tests/test_a.py\n' }).result, 'broken');
});

test('the counts put a bug under each invariant it breaks and leave harmless ones out', () => {
  const results = [
    { bug: { id: 'a', inv: [1, 3], surface: 'serving' }, result: 'caught' },
    { bug: { id: 'b', inv: [3] }, result: 'missed' },
    { bug: { id: 'c', inv: [3], harmless: 'why' }, result: 'missed' },
  ];
  const rows = tally(results);
  assert.deepEqual(rows.get('Invariant 3'), { planted: 2, caught: 1, missed: 1, harmless: 1 });
  assert.equal(rows.get('Total').planted, 2);
  assert.ok(!rows.has('Invariant 2'));
  assert.match(table(rows), /\| Invariant 1 \| 1 \| 1 \| 0 \| 0 \|/);

  assert.deepEqual(results.map(failed), [false, true, false]);
  assert.ok(failed({ bug: { harmless: 'why' }, result: 'caught' }));
  assert.ok(failed({ bug: {}, result: 'broken' }));
});

test('bugs are chosen by suite, invariant, surface and id', () => {
  const bugs = [
    { id: 'a', inv: [1], file: 'worker/app/x.py' },
    { id: 'b', inv: [11], surface: 'queue', file: 'apps/mobile/x.ts' },
    { id: 'c', inv: [1], fn: 'f' },
  ];
  const ids = (options) => pick(bugs, options).map((b) => b.id);
  assert.deepEqual(ids({}), ['a', 'b', 'c']);
  assert.deepEqual(ids({ inv: '1' }), ['a', 'c']);
  assert.deepEqual(ids({ inv: '1', suite: 'sql' }), ['c']);
  assert.deepEqual(ids({ inv: '1', surface: 'queue' }), ['a', 'b', 'c']);
  assert.throws(() => ids({ id: 'nope' }), /unknown: nope/);
  assert.throws(() => ids({ inv: '15' }), /unknown: 15/);
});

// A checkout with one API file and a stand-in for Jest that fails when the file is wrong.
const checkout = (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mutate-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const put = (path, text) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put('.gitignore', 'node_modules\n.env\n');
  put('.env', 'SECRET=1\n');
  put('apps/api/src/rule.ts', 'allow = member;\nlimit = 5;\n');
  put(
    'apps/api/node_modules/jest/bin/jest.js',
    `const { existsSync, readFileSync } = require('node:fs');
     if (existsSync('../../.env')) throw new Error('the root .env was copied');
     const text = readFileSync('src/rule.ts', 'utf8');
     if (text.includes('syntax')) { console.log('  ● Test suite failed to run'); process.exit(1); }
     if (!text.includes('allow = member')) { console.log('  ● only a member'); process.exit(1); }`,
  );
  assert.equal(spawnSync('git', ['init', '-q'], { cwd: root }).status, 0);
  return { root, put };
};
const rule = (id, find, put, more = {}) => ({
  ...{ id, inv: [3], what: id, file: 'apps/api/src/rule.ts', find, put },
  ...more,
});

test('bugs are planted in a copy, judged by its tests, and the checkout stays as it was', async (t) => {
  const { root } = checkout(t);
  const temp = join(root, 'node_modules/temp');
  mkdirSync(temp, { recursive: true });
  const results = await plantAll(
    root,
    [
      rule('open', 'allow = member', 'allow = anyone'),
      rule('limit', 'limit = 5', 'limit = 50'),
      rule('typo', 'limit = 5', 'syntax'),
    ],
    { jobs: 2, log: () => {}, temp },
  );
  assert.deepEqual(Object.fromEntries(results.map((r) => [r.bug.id, r.result])), {
    open: 'caught',
    limit: 'missed',
    typo: 'broken',
  });
  assert.equal(
    readFileSync(join(root, 'apps/api/src/rule.ts'), 'utf8'),
    'allow = member;\nlimit = 5;\n',
  );
  assert.deepEqual(readdirSync(temp), []);
});

test('a suite that already fails stops the run, because it would catch everything', async (t) => {
  const { root, put } = checkout(t);
  put('apps/api/src/rule.ts', 'allow = anyone;\nlimit = 5;\n');
  await assert.rejects(
    plantAll(root, [rule('limit', 'limit = 5', 'limit = 50')], { log: () => {} }),
    /api tests fail with no bug planted:\nonly a member/,
  );
});

test('a workspace package in the copy is the copy’s, and an installed one is the checkout’s', (t) => {
  const { root, put } = checkout(t);
  put('packages/shared-types/index.ts', '');
  put('node_modules/.pnpm/zod/index.js', '');
  mkdirSync(join(root, 'apps/api/node_modules/@momentlens'), { recursive: true });
  const link = (to, from) => symlinkSync(join(root, to), join(root, from), 'junction');
  link('packages/shared-types', 'apps/api/node_modules/@momentlens/shared-types');
  link('node_modules/.pnpm/zod', 'apps/api/node_modules/zod');
  const copy = join(root, 'copy');
  mkdirSync(join(copy, 'packages/shared-types'), { recursive: true });
  linkModules(root, copy);
  const real = (path) => realpathSync(join(copy, 'apps/api/node_modules', path));
  assert.equal(real('@momentlens/shared-types'), join(copy, 'packages/shared-types'));
  assert.equal(real('zod'), join(root, 'node_modules/.pnpm/zod'));
  assert.ok(!existsSync(join(copy, 'apps/api/node_modules/.pnpm')));
});

test('the command refuses an option it does not know', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts/mutate.mjs'), '--inv', '15'], {
    encoding: 'utf8',
  });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unknown: 15\nusage:/);
});
