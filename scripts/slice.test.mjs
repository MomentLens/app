// The parsing in slice.mjs, on strings.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { card, description, template } from './slice-world.mjs';
import {
  cutSection,
  fillHeads,
  fillRows,
  layout,
  missingSections,
  nextStage,
  ofSlice,
  prBody,
  prHead,
  putSection,
  readCard,
  surfaces,
  topDown,
} from './slice.mjs';

test('a section edit keeps the rest of the body as it is', () => {
  const body = 'top\n\n## Explanation\n\nold\n\n## Slice card\n\nx\n\n## Readiness\n\n| a |\n';
  assert.equal(cutSection(body, 'explanation').text, '## Explanation\n\nold');
  const next = putSection(body, 'explanation', 'new');
  assert.equal(next, body.replace('old', 'new'));
  assert.equal(
    putSection(body, 'readiness', '## Readiness\n\n| b |'),
    body.replace('| a |', '| b |'),
  );
  assert.equal(cutSection('no headings', 'card'), null);
});

test('the card gives the shape, the schema stage and the packages in order', () => {
  assert.deepEqual(
    readCard(card({ schema: 'yes', order: ['1. `apps/api`: x', '2. `apps/mobile`'] })),
    {
      revision: '2',
      shape: 'one',
      schema: true,
      packages: ['api', 'mobile'],
    },
  );
  assert.equal(readCard(card({ shape: 'a stack, B runs mobile' })).shape, 'stack');
  assert.equal(readCard(card({ shape: null })).shape, null);
  // The template's own placeholders are not an answer.
  assert.equal(readCard(cutSection(template, 'card').text).shape, null);
});

test('one PR has one branch, and a stack cuts each branch from the one below', () => {
  const one = readCard(card({ schema: 'yes' }));
  assert.deepEqual(layout('S-12', 'Join', one), [
    { stage: 'all', branch: 'feat/s-12', title: 'S-12: Join', base: 'main' },
  ]);
  const stack = readCard(
    card({ shape: 'stack', schema: 'yes', order: ['1. `apps/api`: x', '2. `apps/mobile`: y'] }),
  );
  const list = layout('S-12', 'Join', stack, { rulings: true });
  assert.deepEqual(
    list.map((l) => [l.branch, l.base]),
    [
      ['docs/s-12-rulings', 'main'],
      ['feat/s-12-schema', 'docs/s-12-rulings'],
      ['feat/s-12-api', 'feat/s-12-schema'],
      ['feat/s-12-mobile', 'feat/s-12-api'],
    ],
  );
  // A doc-fix PR that merged early leaves the schema on main.
  assert.equal(
    layout('S-12', 'Join', stack, { rulings: true, merged: ['docs/s-12-rulings'] })[0].base,
    'main',
  );
  // S-30's issue closed when its doc-fix PR said Closes, so only the lowest code PR says it.
  assert.match(prHead('S-12', 9, list, 0), /Part of #9/);
  assert.match(prHead('S-12', 9, list, 1), /2 of 4, based on `docs\/s-12-rulings`\. Closes #9/);
  assert.doesNotMatch(prHead('S-12', 9, list, 2), /Closes|Part of/);
});

test('the next stage skips a schema the card does not have', () => {
  const c = readCard(card({ order: ['1. `apps/api`: x', '2. `apps/mobile`: y'] }));
  assert.equal(nextStage('S-12', c, 'readback'), '/slice S-12 build api');
  assert.equal(nextStage('S-12', c, 'build', 'api'), '/slice S-12 build mobile');
  assert.equal(nextStage('S-12', c, 'build', 'mobile'), '/slice S-12 done');
  assert.equal(nextStage('S-12', c, 'cleanup'), null);
});

test('a description names every section, and a comment is not text', () => {
  const wanted = ['Where to look', 'Tests'];
  assert.deepEqual(missingSections(description(), wanted), []);
  assert.deepEqual(missingSections(description({ Tests: '<!-- later -->' }), wanted), ['Tests']);
  assert.equal(surfaces(description()), null);
  assert.equal(surfaces(description({ 'Human-read surfaces': 'None.' })), null);
  assert.equal(
    surfaces(description({ 'Human-read surfaces': 'auth, `auth.ts:10`' })),
    'auth, `auth.ts:10`',
  );
});

test('the verify table goes under Tests once, however often the PR is posted', () => {
  const once = prBody('head\n', description(), '| Check | Result |');
  assert.match(
    once,
    /## Tests\na\.test\.ts\n\n<!-- verify -->\n\| Check \| Result \|\n<!-- \/verify -->\n\n## On/,
  );
  assert.equal(prBody('head\n', once, '| Check | Result |'), once);
  const tail = prBody('head\n', '## Tests\nx\n', '| t |');
  assert.match(tail, /## Tests\nx\n\n<!-- verify -->\n\| t \|\n<!-- \/verify -->\n$/);
});

test('readiness rows: heads are filled only where a result is, and a pipe is escaped', () => {
  const table = cutSection(template, 'readiness').text;
  const some = table.replace('| Schema | | | | |', '| Schema | met | | `a \\| b` | me |');
  const filled = fillHeads(some, 'abc1234');
  assert.match(filled, /\| Schema \| met \| abc1234 \| `a \\\| b` \| me \|/);
  assert.match(filled, /\| RLS \| \| \| \| \|/);
  const rows = fillRows(table, {
    Review: { result: 'met', head: 'abc1234', evidence: 'a | b', by: 'me' },
  });
  assert.match(rows, /\| Review \| met \| abc1234 \| a \\\| b \| me \|/);
});

test('a stack merges from the top, and unrelated PRs are not a stack', () => {
  const pr = (headRefName, baseRefName) => ({ headRefName, baseRefName });
  const [a, b, c] = [pr('a', 'main'), pr('b', 'a'), pr('c', 'b')];
  assert.deepEqual(topDown([b, a, c]), [c, b, a]);
  assert.equal(topDown([a, pr('z', 'main')]), null);
});

test("another slice's branches are never this one's", () => {
  const all = ['feat/s-3', 'feat/s-3-api', 'docs/s-3-rulings', 'feat/s-32', 'feat/s-32a', 'main'];
  assert.deepEqual(ofSlice('S-3', all), ['feat/s-3', 'feat/s-3-api', 'docs/s-3-rulings']);
  assert.deepEqual(ofSlice('S-32', all), ['feat/s-32']);
});
