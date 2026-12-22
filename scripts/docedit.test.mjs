// The doc.mjs commands that write, run on a small copy of the docs in a git repo of their own.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { amend, nextId, setText } from './docedit.mjs';

const LOG = `# Log

# A. One

### D-01: Photos upload once
**Decision.** One upload per photo.
**Why.** Bytes cost money.
**Reopen if.** They stop.

---

# B. Two

### D-02 — Thumbnails are small
**Decision.** 400px.
**Why.** Grids.

### D-03: Blur runs twice
**Decision.** Two passes.
**Why.** Safety.
**Reopen if.** It is slow.

## Open items that are not decisions yet

- One.
`;
const DOCS = {
  'Idea.md': '# Spec\n\n## 1. Intro\n\nWhat the app is.\n\n## 2. Upload\n\nHow, D-01.\n',
  'EngineeringHandbook.md':
    '# Handbook\n\n## 1. Setup\n\nInstall the tools.\nThen run.\n\n### 1.1 Mac\n\nBrew.\n\n---\n\n## 2. Testing\n\nRun, D-03.\n',
  'DecisionLog.md': LOG,
  'ARCHITECTURE.md': '# Architecture\n\n## 1. Data\n\nThe tables, D-02.\n',
  'WorkSlices.md':
    '# Slices\n\n# Phase 1 — one\n\nBuild on hb §1.\n\n| ID | Slice | Spec | Owner | Depends on |\n|---|---|---|---|---|\n| S-01 | First | spec §1, spec §2 | U | |\n',
};

const world = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'docedit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'scripts'));
  mkdirSync(join(dir, 'docs'));
  for (const f of ['doc.mjs', 'docindex.mjs', 'stackdocs.mjs', 'docedit.mjs'])
    copyFileSync(join(import.meta.dirname, f), join(dir, 'scripts', f));
  for (const [f, text] of Object.entries(DOCS)) writeFileSync(join(dir, 'docs', f), text);
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
      ...{ cwd: dir, encoding: 'utf8' },
    }).trim();
  git('init', '-q', '-b', 'main');
  git('add', '-A');
  git('commit', '-qm', 'docs');
  return {
    git,
    read: (f) => readFileSync(join(dir, 'docs', f), 'utf8'),
    doc: (args, input = '') => {
      const r = spawnSync(process.execPath, [join(dir, 'scripts/doc.mjs'), ...args], {
        ...{ cwd: dir, encoding: 'utf8', input },
      });
      return { code: r.status, text: `${r.stdout}${r.stderr}` };
    },
  };
};

const entry = (over = {}) =>
  Object.entries({
    Decision: 'Blur runs once.',
    Why: 'One pass is enough.',
    Rejected: 'Three passes.',
    Rule: 'hb §2.',
    'Reopen if': 'A face is missed.',
    ...over,
  })
    .filter(([, v]) => v !== null)
    .map(([k, v]) => `**${k}.** ${v}`)
    .join('\n');

test('decide numbers an entry, places it, and records what it does to older ones', (t) => {
  const w = world(t);
  const text = entry({
    Decision: 'Supersedes D-03 and amends D-01. Blur runs once.',
    'In D-01': 'A retry sends the same key.',
  });
  const r = w.doc(['decide', 'Blur', 'runs once'], text);
  assert.equal(r.code, 0, r.text);
  assert.match(r.text, /D-04 added/);
  assert.match(r.text, /cites D-01, so read whether it still holds: .*spec §2/);
  assert.match(r.text, /cites D-03, so read whether it still holds: .*hb §2/);
  const log = w.read('DecisionLog.md');
  assert.match(
    log,
    /\*\*Amended \(see D-04\)\.\*\* A retry sends the same key\.\n\*\*Reopen if\.\*\* They stop/,
  );
  assert.match(
    log,
    /### D-03: Blur runs twice ~~\(SUPERSEDED by D-04\)~~\n\*\*Decision\.\*\* Two passes\.\n\*\*Removed/,
  );
  assert.match(
    log,
    new RegExp(`git show ${w.git('log', '-1', '--format=%h')}:docs/DecisionLog\\.md`),
  );
  assert.doesNotMatch(log, /It is slow|\*\*In D-01/);
  assert.match(
    log,
    /### D-04: Blur runs once\n\*\*Decision\.\*\*[\s\S]*A face is missed\.\n\n## Open items/,
  );
  assert.match(log, /They stop\.\n\n---\n\n# B\. Two/);
  assert.equal(w.doc(['check']).code, 0, w.doc(['check']).text);
});

test('decide writes nothing when the entry is incomplete, too long or breaks the docs', (t) => {
  const w = world(t);
  const refuses = (over, why) => {
    const r = w.doc(['decide', 'X'], entry(over));
    assert.equal(r.code, 1, r.text);
    assert.match(r.text, why);
    assert.equal(w.read('DecisionLog.md'), LOG);
  };
  refuses({ Why: null, Rule: null }, /needs a line for: \*\*Why\.\*\* \*\*Rule\.\*\*/);
  refuses({ Decision: `${'Blur. '.repeat(120)}` }, /put the rule's text in the section/);
  refuses({ Rule: 'see the docs' }, /names the section that holds the rule/);
  refuses({ Decision: 'Amends D-01. X.' }, /say what changed in D-01/);
  refuses({ 'In D-01': 'x' }, /does not say it amends D-01/);
  refuses({ Rule: 'hb §9.' }, /dangling-citation[\s\S]*nothing was written/);
  refuses({ Decision: 'Supersedes D-77. X.' }, /resolves to nothing|no D-77/);
  assert.match(w.doc(['decide', 'X']).text, /comes on stdin/);
});

test('a number taken on main is not used again', () => {
  assert.equal(nextId('### D-09: a\n', '### D-11: b\n### D-10 — c\n'), 'D-12');
});

test('amend adds one line, above Reopen if where there is one', () => {
  const at = amend(LOG, 'D-02', 'D-03', 'Now 500px.');
  assert.match(at, /\*\*Why\.\*\* Grids\.\n\*\*Amended \(see D-03\)\.\*\* Now 500px\.\n\n### D-03/);
  assert.throws(() => amend(at, 'D-02', 'D-03', 'Again.'), /already says/);
  assert.throws(() => amend(LOG, 'D-2', 'D-03', 'x'), /no D-2/);
});

test('set replaces a section and nothing around it, or one piece of it', (t) => {
  const w = world(t);
  assert.equal(w.doc(['set', 'hb', '§1'], 'New text.\n\nMore.').code, 0);
  assert.match(
    w.read('EngineeringHandbook.md'),
    /## 1\. Setup\n\nNew text\.\n\nMore\.\n\n### 1\.1 Mac\n\nBrew\.\n\n---/,
  );
  assert.equal(w.doc(['set', 'hb', '1.1'], 'Port.').code, 0);
  assert.match(w.read('EngineeringHandbook.md'), /### 1\.1 Mac\n\nPort\.\n\n---\n\n## 2\. Testing/);
  const row = w.doc(['set', 'S-01', '--old', '| First |'], '| The $& first |');
  assert.equal(row.code, 0, row.text);
  assert.match(
    w.read('WorkSlices.md'),
    /\| S-01 \| The \$& first \| spec §1, spec §2 \| U \| \|\n/,
  );
  assert.match(w.doc(['set', 'hb §2', '--old', 'nowhere'], 'x').text, /there 0 times/);
  assert.match(w.doc(['set', 'D-01'], 'x').text, /a decision is not rewritten/);
  // A section may cite one that is written next, so this is kept, and said.
  const r = w.doc(['set', 'spec', '§1'], 'See hb §7.');
  assert.match(r.text, /dangling-citation[\s\S]*spec §1 written/);
  assert.match(w.read('Idea.md'), /See hb §7\./);
});

test('the last section of a file keeps its final line end', () => {
  assert.equal(
    setText('# A\n\n## 1. B\n\nold\n', { start: 3, end: 6 }, 'new'),
    '# A\n\n## 1. B\n\nnew\n',
  );
});
