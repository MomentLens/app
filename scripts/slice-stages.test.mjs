// Stacks, section edits, what each stage refuses, and what cleanup keeps.
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { card, description, posix, world } from './slice-world.mjs';
import { putSection } from './slice.mjs';

test('a stack: each stage waits for the one below, and it merges from the top', posix, (t) => {
  const w = world(t, {
    theCard: card({ shape: 'a stack', schema: 'yes', order: ['1. `apps/api`: x'] }),
  });
  w.stops(/feat\/s-12-schema is not on GitHub/, 'start', 'S-12', 'build', 'api');
  w.passes('start', 'S-12', 'schema');
  w.commit('packages/shared-types/src/join.ts', 'export const Join = 1;\n');
  w.scratch('ledger-schema.md', '- x');
  w.scratch('pr-schema.md', description());
  w.passes('post', 'S-12', 'schema');
  w.passes('start', 'S-12', 'build', 'api');
  w.commit('apps/api/a.ts');
  w.scratch('ledger-build-api.md', '- x');
  w.scratch('pr-api.md', description());
  w.passes('post', 'S-12', 'build', 'api');
  const [schema, api] = w.state().prs;
  assert.deepEqual([schema.baseRefName, api.baseRefName], ['main', 'feat/s-12-schema']);
  assert.match(schema.body, /1 of 2, based on `main`\. Closes #7/);
  assert.doesNotMatch(api.body, /Closes/);
  w.record();
  const done = w.passes('cleanup', 'S-12');
  assert.ok(done.indexOf('Merged #101') < done.indexOf('Merged #100'), done);
  assert.ok(existsSync(join(w.clone, 'apps/api/a.ts')));
  assert.equal(w.git('branch', '--format=%(refname:short)'), 'main');
});

test(
  "cleanup keeps a branch whose commits never reached main, and a worktree's own files",
  posix,
  (t) => {
    const w = world(t);
    w.git('switch', '-qc', 'feat/s-12-extra');
    w.commit('scripts/extra.mjs');
    w.git('switch', '-q', 'main');
    w.git('worktree', 'add', '-q', '-b', 'feat/s-12-side', '../side');
    writeFileSync(join(w.clone, '../side/notes.txt'), 'mine');
    w.state((s) =>
      s.prs.push({
        ...{ number: 100, state: 'MERGED', title: 'S-12: Join', body: '', author: { login: 'me' } },
        ...{
          headRefName: 'feat/s-12',
          baseRefName: 'main',
          headRefOid: w.git('rev-parse', 'HEAD'),
        },
      }),
    );
    const text = w.passes('cleanup', 'S-12');
    assert.match(text, /Kept feat\/s-12-extra: 1 of its commits never reached main/);
    assert.match(text, /Kept feat\/s-12-side: .*side holds changes git does not have/);
    assert.ok(existsSync(join(w.clone, '../side/notes.txt')));
  },
);

test(
  'a section edit stops when someone else changed that section, and not for another one',
  posix,
  (t) => {
    const w = world(t);
    w.passes('section', 'S-12', 'explanation');
    const other = (name, text) => (s) =>
      (s.issues[0].body = putSection(s.issues[0].body, name, text));
    w.state(other('card', card({ revision: 3 })));
    w.scratch('explanation.md', '## Explanation\n\nmine');
    w.passes('section', 'S-12', 'explanation', '--put');
    assert.match(w.state().issues[0].body, /mine[\s\S]*\*\*Revision:\*\* 3/);
    w.state(other('explanation', 'theirs'));
    w.scratch('explanation.md', '## Explanation\n\nmine again');
    w.stops(/someone changed "## Explanation"/, 'section', 'S-12', 'explanation', '--put');
    assert.match(w.state().issues[0].body, /theirs/);
    w.passes('section', 'S-12', 'card');
    w.scratch('card.md', `${card()}\n\n## Another\n\nx`);
    w.stops(/second "## " heading/, 'section', 'S-12', 'card', '--put');
  },
);

test('start refuses what would lose work or build on nothing', posix, (t) => {
  const w = world(t, { theCard: card({ schema: 'yes' }) });
  w.stops(
    /feat\/s-12 does not exist, so the stage before this one has not run/,
    'start',
    'S-12',
    'build',
    'repo',
  );
  w.stops(/the card gives the slice no|does not exist/, 'start', 'S-12', 'build', 'mobile');
  writeFileSync(join(w.clone, '.gitignore'), '.slices\nx\n');
  w.stops(/uncommitted changes/, 'start', 'S-12', 'schema');
  w.git('checkout', '-q', '.');
  w.state((s) => (s.issues[0].body = putSection(s.issues[0].body, 'card', card({ shape: null }))));
  w.stops(/no Shape line/, 'start', 'S-12', 'schema');
});

test('the read-back lists each dependency and stops on an open one', posix, (t) => {
  const w = world(t);
  // S-12's real row depends on other slices, and this world has no issue for them.
  w.stops(/Depends on:[\s\S]*no issue found[\s\S]*not finished/, 'start', 'S-12');
});

test('a verify run counts only while the commit holds what it checked', posix, (t) => {
  const w = world(t);
  w.passes('start', 'S-12', 'build', 'repo');
  w.commit('scripts/a.mjs');
  w.scratch('ledger-build-repo.md', '- x');
  w.scratch('pr.md', description());
  const files = { 'scripts/a.mjs': w.git('rev-parse', 'HEAD:scripts/a.mjs') };
  const rows = [{ name: 'docs check', result: 'passed', note: '' }];
  w.scratch('summary.json', JSON.stringify({ files, rows }));
  w.passes('post', 'S-12', 'build', 'repo');
  assert.match(w.state().prs[0].body, /\| docs check \| passed \|/);
  w.commit('scripts/a.mjs', 'changed\n');
  assert.match(
    w.passes('post', 'S-12', 'build', 'repo'),
    /changed since the last verify\.mjs run: scripts\/a\.mjs/,
  );
  assert.doesNotMatch(w.state().prs[0].body, /docs check/);
  w.scratch('summary.json', JSON.stringify({ files, rows: [{ ...rows[0], result: 'failed' }] }));
  w.stops(/the last verify\.mjs run failed: docs check/, 'post', 'S-12', 'build', 'repo');
});

test('issue lookup picks the slice issue over audit findings with the same prefix', posix, (t) => {
  const w = world(t);
  // Put a newer open finding before the real slice issue (and a lower-numbered non-slice issue).
  w.state((s) => {
    s.issues.unshift(
      { number: 304, title: 'S-12: Audit finding', state: 'OPEN', body: 'Finding body only' },
      { number: 2, title: 'S-12: Earlier note without card', state: 'OPEN', body: 'No card here' },
    );
  });
  const text = w.passes('section', 'S-12', 'card');
  assert.match(text, /## Slice card/);
});
