// One PR from its first build to the merge, against the stand-in for GitHub.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

import { description, posix, world } from './slice-world.mjs';

test('one PR, from the first build to a tidy main', posix, (t) => {
  const w = world(t);
  assert.match(w.passes('start', 'S-12', 'build', 'repo'), /Branch: feat\/s-12, new/);
  assert.equal(w.git('branch', '--show-current'), 'feat/s-12');
  w.commit('scripts/a.mjs');

  w.stops(/ledger-build-repo\.md does not exist/, 'post', 'S-12', 'build', 'repo');
  w.scratch('ledger-build-repo.md', '- Kept it small. Why: less to read.\n');
  w.scratch('pr.md', description({ Tests: '<!-- none yet -->' }));
  w.stops(/no text under: Tests/, 'post', 'S-12', 'build', 'repo');
  w.scratch('pr.md', description());
  assert.match(
    w.passes('post', 'S-12', 'build', 'repo'),
    /Next, in a fresh session: \/slice S-12 done/,
  );
  assert.match(w.state().prs[0].body, /Closes #7/);
  assert.match(
    w.state().comments[0],
    /^## Ledger: build repo, \d{4}-\d\d-\d\d, me, card revision 2\n/,
  );

  // A second run neither posts the ledger again nor opens a second PR.
  w.passes('post', 'S-12', 'build', 'repo');
  assert.equal(w.state().comments.length, 1);
  assert.equal(w.state().prs.length, 1);

  w.stops(/NOT READY to review/, 'cleanup', 'S-12');
  assert.match(w.record(), /ready to review/);
  w.state((s) => (s.ci = 'fail'));
  w.stops(/CI on #100 is not green/, 'cleanup', 'S-12');
  assert.equal(w.state().prs[0].state, 'OPEN');
  w.state((s) => (s.ci = 'pass'));

  assert.match(w.passes('cleanup', 'S-12', '--plan'), /Would merge #100/);
  assert.equal(w.state().prs[0].state, 'OPEN');
  const done = w.passes('cleanup', 'S-12');
  assert.match(done, /Merged #100 into main/);
  assert.match(done, /Deleted feat\/s-12/);
  assert.match(done, /If it is up: node scripts\/server\.mjs deploy/);
  assert.equal(w.state().issues[0].state, 'CLOSED');
  assert.match(
    w.state().issues[0].body,
    /\| Review \| n\/a: code owner's PR touches no human-read surface \|/,
  );
  assert.equal(w.git('branch', '--show-current'), 'main');
  assert.ok(existsSync(join(w.clone, 'scripts/a.mjs')));
  assert.equal(existsSync(join(w.clone, '.slices/S-12')), false);
});

test('a human-read surface needs a review of these changes and a named reader', posix, (t) => {
  const w = world(t);
  w.passes('start', 'S-12', 'build', 'repo');
  w.commit('scripts/a.mjs');
  w.scratch('ledger-build-repo.md', '- x');
  w.scratch('pr.md', description({ 'Human-read surfaces': 'auth, `a.mjs:1`' }));
  w.passes('post', 'S-12', 'build', 'repo');
  w.record();
  w.stops(/no "\/code-review ran" comment for its current changes/, 'cleanup', 'S-12');
  const old = w.git('rev-parse', 'origin/main');
  const say = (head) => (s) =>
    (s.prs[0].comments = [
      { body: `/code-review ran on ${head} against main: 0 findings.`, url: 'u' },
    ]);
  w.state(say(old.slice(0, 9)));
  w.stops(/no "\/code-review ran" comment/, 'cleanup', 'S-12');
  w.state(say(w.git('rev-parse', '--short', 'HEAD')));
  w.stops(/Ask the developer who read them/, 'cleanup', 'S-12');
  assert.equal(w.state().prs[0].state, 'OPEN');
  w.passes('cleanup', 'S-12', '--read-by', 'me');
  assert.match(
    w.state().issues[0].body,
    /\| Human read \| met \| \w+ \| the surfaces #100 names \| me \|/,
  );
});

test('a PR from someone who is not a code owner waits for an approval', posix, (t) => {
  const w = world(t, { owners: ['boss'] });
  w.passes('start', 'S-12', 'build', 'repo');
  w.commit('scripts/a.mjs');
  w.scratch('ledger-build-repo.md', '- x');
  w.scratch('pr.md', description());
  w.passes('post', 'S-12', 'build', 'repo');
  w.record();
  w.stops(/no code owner's approval/, 'cleanup', 'S-12');
  w.state((s) => (s.prs[0].reviewDecision = 'APPROVED'));
  w.passes('cleanup', 'S-12');
});
