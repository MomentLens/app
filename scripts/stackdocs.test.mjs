// The docs:check rule for docs/StackDocs.md (D-199). Run with `node --test scripts/`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { majorOf, parseStackDocs, stackErrors } from './stackdocs.mjs';

const HEAD = '| Dependency | Pin | Docs | Migration guide | llms.txt |\n|---|---|---|---|---|\n';
const row = (name, pin) => `| ${name} | ${pin} | https://example.org/${name} | - | - |\n`;

// The smallest repo that passes: one runtime of each kind, a root and a workspace package, and
// a worker requirements file whose transitive part needs no rows.
const BASE = {
  'package.json': JSON.stringify({
    packageManager: 'pnpm@12.23.0',
    devEngines: {
      runtime: [
        { name: 'node', version: '26.13.1', onFail: 'download' },
        { name: 'bun', version: '1.5.0', onFail: 'download' },
      ],
    },
    devDependencies: { eslint: '10.15.0', 'typescript-native': 'npm:typescript@7.0.2' },
  }),
  'pnpm-workspace.yaml': "packages:\n  - 'apps/*'\n",
  'apps/api/package.json': JSON.stringify({
    dependencies: { postgres: '3.4.9', '@momentlens/shared-types': 'workspace:*' },
    devDependencies: { tsx: '0.28.2' },
  }),
  'worker/requirements.txt':
    '# Exactly pinned.\nfastapi==0.141.1\n# Transitive dependencies of the packages above.\nanyio==4.16.0\n',
  'worker/.python-version': '3.12\n',
  '.github/workflows/ci.yml': 'steps:\n  - with:\n      node-version: 26.13.1\n',
  'docs/StackDocs.md':
    '# Stack docs\n\n## Runtimes\n\n' +
    HEAD +
    row('node', '26.13.1') +
    row('bun', '1.5.0') +
    row('pnpm', '12.23.0') +
    row('python', '3.12') +
    '\n## Root\n\n' +
    HEAD +
    row('eslint', '10.15.0') +
    row('typescript-native', 'npm:typescript@7.0.2') +
    '\n## apps/api\n\n' +
    HEAD +
    row('postgres', '3.4.9') +
    row('tsx', '0.28.2') +
    '\n## worker\n\n' +
    HEAD +
    row('fastapi', '==0.141.1'),
};

const errorsFor = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'stackdocs-'));
  try {
    for (const [p, text] of Object.entries({ ...BASE, ...files })) {
      if (text === null) continue;
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), text);
    }
    return stackErrors(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const codes = (errors) => errors.map((e) => e.code);

test('a repo whose rows match its pins passes', () => {
  assert.deepEqual(errorsFor(), []);
});

test('a pin with no row fails, and names the file that pins it', () => {
  const e = errorsFor({
    'apps/api/package.json': JSON.stringify({ dependencies: { postgres: '3.4.9', zod: '4.6.5' } }),
    'docs/StackDocs.md': BASE['docs/StackDocs.md'].replace(row('tsx', '0.28.2'), ''),
  });
  assert.deepEqual(codes(e), ['stack-row']);
  assert.match(e[0].msg, /apps\/api\/package\.json pins zod 4\.6\.5/);
});

test('a major upgrade without its row fails', () => {
  const e = errorsFor({
    'apps/api/package.json': JSON.stringify({
      dependencies: { postgres: '4.0.1' },
      devDependencies: { tsx: '0.28.2' },
    }),
  });
  assert.deepEqual(codes(e), ['stack-major']);
});

test('a 0.x minor upgrade without its row fails, and a patch passes', () => {
  const minor = { dependencies: { postgres: '3.4.9' }, devDependencies: { tsx: '0.29.0' } };
  assert.deepEqual(codes(errorsFor({ 'apps/api/package.json': JSON.stringify(minor) })), [
    'stack-major',
  ]);
  const patch = { dependencies: { postgres: '3.4.9' }, devDependencies: { tsx: '0.28.9' } };
  assert.deepEqual(errorsFor({ 'apps/api/package.json': JSON.stringify(patch) }), []);
});

test('a row for a dependency nothing pins any more fails', () => {
  const e = errorsFor({
    'docs/StackDocs.md': BASE['docs/StackDocs.md'] + row('uvicorn', '==0.53.0'),
  });
  assert.deepEqual(codes(e), ['stack-stale']);
});

test('the worker rows stop at the transitive marker', () => {
  // anyio sits below the marker, so it needs no row; above it, it would.
  const above = '# Exactly pinned.\nfastapi==0.141.1\nanyio==4.16.0\n';
  assert.deepEqual(codes(errorsFor({ 'worker/requirements.txt': above })), ['stack-row']);
});

test('a runtime upgrade without its row fails', () => {
  assert.deepEqual(codes(errorsFor({ 'worker/.python-version': '3.14\n' })), ['stack-major']);
});

test('each runtime the root pins needs a row', () => {
  const text = BASE['docs/StackDocs.md'];
  for (const [name, pin] of [
    ['node', '26.13.1'],
    ['bun', '1.5.0'],
  ]) {
    const e = errorsFor({ 'docs/StackDocs.md': text.replace(row(name, pin), '') });
    assert.deepEqual(codes(e), ['stack-row']);
    assert.match(e[0].msg, new RegExp(`package\\.json pins ${name} `));
  }
});

test('CI on another Node than devEngines.runtime fails', () => {
  const e = errorsFor({
    '.github/workflows/ci.yml': 'steps:\n  - with:\n      node-version: 24.21.0\n',
  });
  assert.deepEqual(codes(e), ['stack-node']);
  assert.equal(e[0].line, 3);
});

test('a repo with no StackDocs.md fails', () => {
  assert.deepEqual(codes(errorsFor({ 'docs/StackDocs.md': null })), ['stack-docs']);
});

test('a corpus with no package.json, like the doc.mjs fixtures, is skipped', () => {
  assert.deepEqual(errorsFor({ 'package.json': null }), []);
});

test('majorOf reads the forms the repo pins with', () => {
  assert.equal(majorOf('~57.0.22'), '57');
  assert.equal(majorOf('^5.0.15'), '5');
  assert.equal(majorOf('npm:typescript@7.0.2'), '7');
  assert.equal(majorOf('==4.14.0.94'), '4');
  assert.equal(majorOf('0.21.0'), '0.21');
  assert.equal(majorOf('3.12'), '3');
  assert.equal(majorOf('3.12', true), '3.12');
});

test('parseStackDocs reads rows with their section, line and empty columns', () => {
  const rows = parseStackDocs(
    '## Root\n\n' + HEAD + '| eslint | 10.15.0 | https://a | - | https://b |\n',
  );
  assert.deepEqual(rows, [
    {
      section: 'Root',
      name: 'eslint',
      pin: '10.15.0',
      line: 5,
      docs: 'https://a',
      migration: null,
      llms: 'https://b',
    },
  ]);
});
