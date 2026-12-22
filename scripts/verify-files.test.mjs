// Which tests `verify.mjs --file` picks for a file, and that it runs them.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';

import { fileChecks, MANY, nearest, RAN, scriptTests, workerTests } from './verify-files.mjs';

const root = join(import.meta.dirname, '..');

test('a script gets the tests that name it, through the modules between them too', () => {
  const sources = {
    'scripts/a.mjs': '',
    'scripts/world.mjs': "import { x } from './a.mjs';",
    'scripts/a.test.mjs': "import { x } from './a.mjs';",
    'scripts/b.test.mjs': "import { w } from './world.mjs';",
    'scripts/copies.test.mjs': "for (const f of ['a', 'c']) copy(`${f}.mjs`);",
    'scripts/other.test.mjs': "import { y } from './aa.mjs';",
  };
  assert.deepEqual(scriptTests('scripts/a.mjs', sources).sort(), [
    'scripts/a.test.mjs',
    'scripts/b.test.mjs',
    'scripts/copies.test.mjs',
  ]);
  assert.deepEqual(scriptTests('scripts/other.test.mjs', sources), ['scripts/other.test.mjs']);
});

test('a worker module gets its own test and the ones that import it', () => {
  const tests = {
    'worker/tests/test_blur.py': 'import numpy',
    'worker/tests/test_jobs.py': 'from app.blur import rects\n',
    'worker/tests/test_pkg.py': 'from app import blur\n',
    'worker/tests/test_region.py': 'from app.blur_region import x\n',
  };
  assert.deepEqual(workerTests('worker/app/blur.py', tests).sort(), [
    'worker/tests/test_blur.py',
    'worker/tests/test_jobs.py',
    'worker/tests/test_pkg.py',
  ]);
  assert.deepEqual(workerTests('worker/tests/test_blur.py', tests), ['worker/tests/test_blur.py']);
});

test('a file half the package imports runs the tests named after it, and says how many it left', () => {
  const many = Array.from({ length: MANY + 1 }, (_, i) => `/r/t${i}.test.ts`);
  assert.deepEqual(nearest([...many, '/r/keys.test.ts'], ['src/keys.ts']), {
    run: ['/r/keys.test.ts'],
    left: MANY + 1,
  });
  assert.deepEqual(nearest(['/r/x.test.ts'], ['src/keys.ts']), { run: ['/r/x.test.ts'], left: 0 });
});

test('each kind of file gets its own checks, and a migration says what it still needs', () => {
  const names = (...files) => fileChecks(root, files, { python: () => null }).map((c) => c.name);
  assert.deepEqual(names('docs/Idea.md'), ['docs check']);
  assert.deepEqual(names('packages/shared-types/src/media.ts'), [
    'shared-types lint',
    'shared-types typecheck',
    'api typecheck',
    'mobile typecheck',
    'format',
  ]);
  assert.deepEqual(names('supabase/migrations/1.sql'), ['sql', 'format']);
  assert.deepEqual(names('worker/app/blur.py'), [
    'worker ruff',
    'worker ruff format',
    'worker tests',
  ]);
});

test('a run in which no test had the name asked for is not a pass', () => {
  assert.match('Tests:       23 skipped, 1 passed, 24 total', RAN);
  assert.match('✔ keys hold the version (1.2ms)', RAN);
  assert.doesNotMatch('Tests:       24 skipped, 24 total', RAN);
  assert.doesNotMatch('✔ scripts/stackdocs.test.mjs (43.5ms)\nℹ pass 1', RAN);
});

// A doc runs no tests. A script here would run every test that names it, this file among them, which
// starts itself again without end.
test('a run keeps its log apart, refuses a path that is not there, and never nests', () => {
  const verify = (env, ...args) => {
    const r = spawnSync(process.execPath, ['scripts/verify.mjs', '--file', ...args], {
      ...{ cwd: root, encoding: 'utf8', timeout: 30_000 },
      env: { ...process.env, GITHUB_ACTIONS: '', VERIFY_DEPTH: '', ...env },
    });
    return { code: r.status, text: `${r.stdout}${r.stderr}` };
  };
  const ok = verify({}, 'docs/Idea.md');
  assert.equal(ok.code, 0, ok.text);
  assert.match(ok.text, /\| docs check \| passed \|.*verify-file/);
  const gone = verify({}, 'scripts/nothing.mjs');
  assert.equal(gone.code, 2);
  assert.match(gone.text, /no file at scripts\/nothing\.mjs/);
  const deep = verify({ VERIFY_DEPTH: '2' }, 'docs/Idea.md');
  assert.equal(deep.code, 2);
  assert.match(deep.text, /started itself/);
});
