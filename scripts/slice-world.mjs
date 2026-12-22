// What the tests of slice.mjs share: a slice card, a PR description, and a small world with a real
// git remote in a temp folder and a stand-in for gh that keeps issues and PRs in a JSON file and
// rebases a merge the way GitHub does.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { putSection } from './slice.mjs';

export const repo = dirname(dirname(fileURLToPath(import.meta.url)));
export const template = readFileSync(join(repo, '.github', 'ISSUE_TEMPLATE', 'slice.md'), 'utf8');

export const card = (over = {}) =>
  [
    '## Slice card',
    '',
    `**Revision:** ${over.revision ?? 2}, 2026-12-23`,
    `**Schema stage:** ${over.schema ?? 'no. Nothing new'}`,
    over.shape === null ? '' : `**Shape:** ${over.shape ?? 'one PR, `feat/s-12`'}`,
    '**Build order and files, one build session per package:**',
    ...(over.order ?? ['1. `repo`: `scripts/a.mjs`']),
    '**Negative tests:**',
    '1. `api`: not a package line',
  ].join('\n');

export const description = (over = {}) =>
  Object.entries({
    'Where to look': '`a.ts`',
    'Human-read surfaces': 'none',
    Tests: 'a.test.ts',
    'On a device': 'none',
    'Shared infrastructure': 'none',
    ...over,
  })
    .map(([h, t]) => `## ${h}\n${t}\n`)
    .join('\n');

const FAKE_GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const { execFileSync } = require('node:child_process');
const at = process.env.GH_STATE;
const s = JSON.parse(readFileSync(at, 'utf8'));
const a = process.argv.slice(2);
const opt = (n) => (a.includes(n) ? a[a.indexOf(n) + 1] : null);
const git = (...x) => execFileSync('git', x, { cwd: s.hub, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const out = (v) => console.log(typeof v === 'string' ? v : JSON.stringify(v));
const head = (b) => { try { return git('rev-parse', 'refs/heads/' + b); } catch { return null; } };
s.log.push(a.slice(0, 3).join(' '));
const pr = () => s.prs.find((p) => String(p.number) === a[2]);
const view = (p) => ({ ...p, headRefOid: head(p.headRefName) ?? p.headRefOid, comments: p.comments ?? [], files: p.files ?? [] });
const cmd = a[0] + ' ' + a[1];
if (cmd === 'api user') out('me');
else if (a[0] === 'api' && a[1].startsWith('orgs/')) out(s.owners.join('\\n'));
else if (a[0] === 'api' && opt('-X') === 'PATCH') s.comments[Number(a[3].split('/').at(-1))] = readFileSync(opt('-F').slice(6), 'utf8');
else if (cmd === 'issue list') out(s.issues.map(({ body, ...i }) => i));
else if (cmd === 'issue view') out({ ...s.issues.find((i) => String(i.number) === a[2]), url: 'https://x/issues/' + a[2] });
else if (cmd === 'issue edit') s.issues.find((i) => String(i.number) === a[2]).body = readFileSync(opt('--body-file'), 'utf8');
else if (cmd === 'issue comment') { s.comments.push(readFileSync(opt('--body-file'), 'utf8')); out('https://x/issues/' + a[2] + '#issuecomment-' + (s.comments.length - 1)); }
else if (cmd === 'issue close') s.issues.find((i) => String(i.number) === a[2]).state = 'CLOSED';
else if (cmd === 'pr list') out(s.prs.map(view));
else if (cmd === 'pr view') out(view(pr()));
else if (cmd === 'pr create') {
  const n = 100 + s.prs.length;
  s.prs.push({ number: n, state: 'OPEN', url: 'https://x/pull/' + n, title: opt('--title'), body: readFileSync(opt('--body-file'), 'utf8'), author: { login: 'me' }, headRefName: opt('--head'), baseRefName: opt('--base'), reviewDecision: 'REVIEW_REQUIRED', files: [{ path: 'apps/api/a.ts' }] });
  out('https://x/pull/' + n);
} else if (cmd === 'pr edit') pr().body = readFileSync(opt('--body-file'), 'utf8');
else if (cmd === 'pr checks') { out([{ name: 'test', bucket: s.ci }]); if (s.ci !== 'pass') process.exitCode = 1; }
else if (cmd === 'pr merge') {
  const p = pr();
  if (p.baseRefName === 'main' && !a.includes('--admin') && p.reviewDecision !== 'APPROVED') { console.error('review required'); process.exit(1); }
  if (opt('--match-head-commit') !== head(p.headRefName)) { console.error('head moved'); process.exit(1); }
  p.headRefOid = head(p.headRefName);
  git('checkout', '-q', '--detach', p.baseRefName);
  // A new author date gives each commit a new id, as GitHub's rebase does.
  for (const c of git('rev-list', '--reverse', p.baseRefName + '..' + p.headRefName).split('\\n').filter(Boolean)) { git('cherry-pick', c); git('commit', '-q', '--amend', '--no-edit', '--date', '2030-01-01T00:00:00'); }
  git('branch', '-f', p.baseRefName, 'HEAD');
  git('branch', '-D', p.headRefName);
  p.state = 'MERGED';
  if (p.baseRefName === 'main') for (const m of p.body.matchAll(/Closes #(\\d+)/g)) s.issues.find((i) => i.number === Number(m[1])).state = 'CLOSED';
} else { console.error('fake gh has no ' + a.join(' ')); process.exitCode = 1; }
writeFileSync(at, JSON.stringify(s));
`;

export const world = (t, { theCard = card(), owners = ['me'] } = {}) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'slice-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    ...process.env,
    PATH: `${join(dir, 'bin')}${delimiter}${process.env.PATH}`,
    GH_STATE: join(dir, 'gh.json'),
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
  };
  writeFileSync(
    env.GIT_CONFIG_GLOBAL,
    '[user]\nname = t\nemail = t@example.com\n[init]\ndefaultBranch = main\n[commit]\ngpgsign = false\n',
  );
  const clone = join(dir, 'clone');
  const hub = join(dir, 'hub');
  const git = (...args) => {
    const r = spawnSync('git', args, { cwd: clone, encoding: 'utf8', env });
    assert.equal(r.status, 0, `git ${args.join(' ')}\n${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'gh'), FAKE_GH);
  chmodSync(join(dir, 'bin', 'gh'), 0o755);
  mkdirSync(join(clone, 'scripts'), { recursive: true });
  for (const f of ['slice', 'readiness', 'gitstate', 'docindex'])
    cpSync(join(repo, 'scripts', `${f}.mjs`), join(clone, 'scripts', `${f}.mjs`));
  cpSync(join(repo, 'docs'), join(clone, 'docs'), { recursive: true });
  cpSync(join(repo, '.github'), join(clone, '.github'), { recursive: true });
  mkdirSync(join(clone, 'packages/shared-types/src'), { recursive: true });
  writeFileSync(join(clone, 'packages/shared-types/src/media.ts'), 'export const Media = 1;\n');
  writeFileSync(join(clone, '.gitignore'), '.slices\n');
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'base');
  spawnSync('git', ['clone', '-q', clone, hub], { env });
  git('remote', 'add', 'origin', hub);
  // GitHub takes a push to any branch; a clone refuses one to the branch it has checked out.
  spawnSync('git', ['checkout', '-q', '--detach'], { cwd: hub, env });
  git('fetch', '-q', 'origin');

  const body = putSection(template.replace(/^---[\s\S]*?---\n/, ''), 'card', theCard);
  writeFileSync(
    env.GH_STATE,
    JSON.stringify({
      ...{ hub, owners, ci: 'pass', log: [], comments: [], prs: [] },
      issues: [{ number: 7, title: 'S-12: Join', state: 'OPEN', body }],
    }),
  );
  const state = (change) => {
    const s = JSON.parse(readFileSync(env.GH_STATE, 'utf8'));
    if (change) (change(s), writeFileSync(env.GH_STATE, JSON.stringify(s)));
    return s;
  };
  const slice = (...args) => {
    const r = spawnSync(process.execPath, ['scripts/slice.mjs', ...args], {
      ...{ cwd: clone, encoding: 'utf8', env },
    });
    return { ok: r.status === 0, text: `${r.stdout}${r.stderr}` };
  };
  const passes = (...args) => {
    const r = slice(...args);
    assert.ok(r.ok, `slice ${args.join(' ')}\n${r.text}`);
    return r.text;
  };
  const stops = (pattern, ...args) => {
    const r = slice(...args);
    assert.equal(r.ok, false, `slice ${args.join(' ')} should have stopped\n${r.text}`);
    assert.match(r.text, pattern);
  };
  const scratch = (name, text) => {
    mkdirSync(join(clone, '.slices/S-12'), { recursive: true });
    writeFileSync(join(clone, '.slices/S-12', name), text);
  };
  const commit = (path, text = 'x\n') => {
    mkdirSync(dirname(join(clone, path)), { recursive: true });
    writeFileSync(join(clone, path), text);
    git('add', '-A');
    git('commit', '-qm', `feat: ${path}`);
  };
  // A readiness record with every ready-for-review row filled, saved through the script.
  const record = () => {
    const now = passes('section', 'S-12', 'readiness');
    const text = now.slice(now.indexOf('## Readiness'));
    scratch(
      'readiness.md',
      text.replace(
        /^\| (?!Item|Human read|Review|-)([^|]+) \| \| \| \| \|$/gm,
        '| $1 | met | | a test | me |',
      ),
    );
    return passes('section', 'S-12', 'readiness', '--put');
  };
  return { clone, git, slice, passes, stops, state, scratch, commit, record };
};
export const posix = {
  skip: process.platform === 'win32' && 'the stand-in for gh is a shell script',
};
