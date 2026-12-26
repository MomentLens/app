// The git and GitHub steps every stage of /slice repeats, so an agent runs one command where the
// skill used to describe ten (D-205). The skill keeps what needs judgement.
//
//   node scripts/slice.mjs start S-12 [readback|schema|build <package>|done]
//   node scripts/slice.mjs branch S-12 readback          cut the branch for the read-back's doc fixes
//   node scripts/slice.mjs section S-12 card [--put]     read or replace one section of the issue
//   node scripts/slice.mjs post S-12 build api           push, open or update the PR, post the ledger
//   node scripts/slice.mjs cleanup S-12 [--plan] [--read-by <login>]
//   node scripts/slice.mjs worktree S-12 [stage]         a second checkout on the slice's branch
//   node scripts/slice.mjs exports [word...]             what packages/shared-types exports
//
// The files an agent writes are in .slices/<id>/: explanation.md, card.md and readiness.md, one per
// section of the issue; pr.md, or pr-<stage>.md in a stack; and ledger-<stage>.md. `start` fills the
// first three. Nothing here force-pushes, deploys, approves or writes a readiness result a person has
// to supply. A command that cannot go on says why, names what it waits on and exits 1, and running it
// again carries on from there.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildIndex } from './docindex.mjs';
import { differing, patchId } from './gitstate.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));

// ---------------------------------------------------------------------------------------------
// Reading the issue, the card and a PR description. No git, no network.

const HEADINGS = {
  explanation: '## Explanation',
  card: '## Slice card',
  readiness: '## Readiness',
};
const linesOf = (text) => text.split(/\r\n|\r|\n/);
const noComments = (text) => text.replace(/<!--[\s\S]*?-->/g, '');

// One section of the issue body, from its heading to the next one of the same level.
export const cutSection = (body, name) => {
  const lines = linesOf(body);
  const from = lines.findIndex((l) => l.trim() === HEADINGS[name]);
  if (from === -1) return null;
  const next = lines.findIndex((l, i) => i > from && /^## /.test(l));
  const to = next === -1 ? lines.length : next;
  return {
    before: lines.slice(0, from).join('\n'),
    text: lines.slice(from, to).join('\n').trimEnd(),
    after: lines.slice(to).join('\n'),
  };
};

// The body with that one section replaced. The rest keeps what is on GitHub now, so an edit to
// another section is never lost.
export const putSection = (body, name, text) => {
  const at = cutSection(body, name);
  if (!at) return null;
  const clean = linesOf(text).join('\n').trim();
  const whole = clean.startsWith(HEADINGS[name]) ? clean : `${HEADINGS[name]}\n\n${clean}`;
  return [at.before, whole, at.after ? `\n${at.after}` : ''].join('\n').trimEnd() + '\n';
};

// What the scripts need from the card. The rest is for the agent.
export const readCard = (text) => {
  const card = noComments(text ?? '');
  const shape = card.match(/^\*\*Shape:\*\*\s*(one PR|(?:an? )?stack)/im)?.[1].toLowerCase();
  const schema = card.match(/^\*\*Schema stage:\*\*\s*(yes|no)\b/im)?.[1].toLowerCase();
  const order = card.split(/^\*\*Build order and files[^\n]*$/m)[1]?.split(/^\*\*/m)[0] ?? '';
  const packages = [...order.matchAll(/^\s*\d+\.\s+`?(?:apps\/)?(api|mobile|worker|repo)\b/gm)];
  return {
    revision: card.match(/^\*\*Revision:\*\*\s*(\d+)/m)?.[1] ?? null,
    shape: shape ? (shape === 'one pr' ? 'one' : 'stack') : null,
    schema: schema ? schema === 'yes' : null,
    packages: [...new Set(packages.map((m) => m[1]))],
  };
};

// The branches of a slice from the bottom up, each with the PR it carries and the branch it is cut
// from. `merged` holds the branches whose PR already reached the branch below.
export const layout = (id, name, card, { rulings = false, merged = [] } = {}) => {
  const low = id.toLowerCase();
  if (card.shape === 'one')
    return [{ stage: 'all', branch: `feat/${low}`, title: `${id}: ${name}`, base: 'main' }];
  const list = [
    rulings && ['readback', `docs/${low}-rulings`, 'doc fixes from the read-back'],
    card.schema && ['schema', `feat/${low}-schema`, 'schema'],
    ...card.packages.map((p) => [p, `feat/${low}-${p}`, p]),
  ].filter((r) => r && !merged.includes(r[1]));
  return list.map(([stage, branch, title], i) => ({
    stage,
    branch,
    title: `${id}: ${title}`,
    base: i ? list[i - 1][1] : 'main',
  }));
};

// The command after this stage.
export const nextStage = (id, card, stage, pkg) => {
  const order = [
    'readback',
    ...(card.schema ? ['schema'] : []),
    ...card.packages.map((p) => `build ${p}`),
    'done',
    'cleanup',
  ];
  const at = order.indexOf(pkg ? `${stage} ${pkg}` : stage);
  return at === -1 || at === order.length - 1 ? null : `/slice ${id} ${order[at + 1]}`;
};

// A PR description's sections, by heading, without its comments.
const prSections = (text) =>
  new Map(
    linesOf(noComments(text))
      .join('\n')
      .split(/^## /m)
      .slice(1)
      .map((s) => [s.split('\n')[0].trim(), s.split('\n').slice(1).join('\n').trim()]),
  );
const PR_SECTIONS = () => [
  ...prSections(readFileSync(join(root, '.github', 'pull_request_template.md'), 'utf8')).keys(),
];

// The sections of the template this description leaves out or empty.
export const missingSections = (text, wanted) => {
  const have = prSections(text);
  return wanted.filter((h) => !have.get(h));
};

// The human-read surfaces a description names, or null when it says none.
export const surfaces = (text) => {
  const said = prSections(text).get('Human-read surfaces') ?? '';
  return !said || /^[`*_-]*\s*none\b/i.test(said) ? null : said;
};

// The two lines every description opens with. The bottom code PR closes the issue, because it is
// the last to reach main; a doc-fix PR can merge before the build exists, so it never does.
export const prHead = (id, issue, list, at) => {
  const lowestCode = list.find((l) => !l.branch.startsWith('docs/'));
  const link =
    list[at] === lowestCode
      ? `Closes #${issue}`
      : list[at].stage === 'readback'
        ? `Part of #${issue}`
        : null;
  const shape =
    list[at].stage === 'all'
      ? `one PR, ${link} (D-195).`
      : `${at + 1} of ${list.length}, based on \`${list[at].base}\`.${link ? ` ${link}` : ''}`;
  return `**Slice:** ${id}, issue #${issue}\n**Shape:** ${shape}\n`;
};

// The agent writes the sections. The opening lines and the table are this script's, so an earlier
// copy of either is dropped first.
export const prBody = (head, text, table) => {
  const at = linesOf(text).join('\n').search(/^## /m);
  let body = at === -1 ? '' : linesOf(text).join('\n').slice(at).trimEnd();
  if (table) {
    body = body.replace(/\n*<!-- verify -->[\s\S]*?<!-- \/verify -->/, '');
    const block = `\n\n<!-- verify -->\n${table}\n<!-- /verify -->\n`;
    body = body.replace(
      /(^## Tests\n[\s\S]*?)(\n+(?=## )|$(?![\s\S]))/m,
      (_, tests, gap) => `${tests.trimEnd()}${block}${gap ? '\n' : ''}`,
    );
  }
  return `${head}\n${body.trimEnd()}\n`;
};

// The Readiness table with a result for each label given. Every other row keeps its cells.
export const fillRows = (section, rows) =>
  linesOf(section)
    .map((line) => {
      const label = line.match(/^\|\s*([^|]+?)\s*\|/)?.[1];
      const row = rows[label];
      if (!row) return line;
      const cells = [row.result, row.head, row.evidence, row.by];
      return `| ${[label, ...cells.map((c) => c.replace(/(?<!\\)\|/g, '\\|'))].join(' | ')} |`;
    })
    .join('\n');

// Every row of a result takes the head it was checked at, so the agent leaves that cell empty.
export const fillHeads = (section, head) =>
  linesOf(section)
    .map((line) => {
      const cells = line.split(/(?<!\\)\|/);
      if (cells.length !== 7 || /^\s*(Item|:?-+:?)\s*$/.test(cells[1])) return line;
      if (!cells[2].trim() || cells[3].trim()) return line;
      cells[3] = ` ${head} `;
      return cells.join('|');
    })
    .join('\n');

// A stack from the top down, the order it merges in.
export const topDown = (prs) => {
  const out = [];
  let at = prs.find((p) => !prs.some((q) => q.baseRefName === p.headRefName));
  while (at && !out.includes(at)) {
    out.push(at);
    at = prs.find((p) => p.headRefName === at.baseRefName);
  }
  return out.length === prs.length ? out : null;
};

// ---------------------------------------------------------------------------------------------
// git, gh and the files in .slices/<id>/

const say = (line = '') => console.log(line);
const stop = (why) => {
  console.log(`STOPPED: ${why}`);
  process.exit(1);
};
const run = (cmd, args, opts = {}) =>
  spawnSync(cmd, args, { cwd: root, encoding: 'utf8', maxBuffer: 256e6, ...opts });
const git = (...args) => {
  const r = run('git', args);
  if (r.status !== 0) stop(`git ${args.join(' ')} failed:\n${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
};
const gitOk = (...args) => run('git', args).status === 0;
const gh = (...args) => {
  const r = run('gh', args);
  if (r.error) stop('the GitHub CLI, gh, is not installed or not on PATH');
  if (r.status !== 0) stop(`gh ${args.slice(0, 3).join(' ')} failed:\n${r.stderr.trim()}`);
  return r.stdout.trim();
};
const ghJson = (...args) => JSON.parse(gh(...args));
const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const short = (commit) => git('rev-parse', '--short', commit);

const folder = (id) => join(root, '.slices', id);
const file = (id, name) => join(folder(id), name);
const rel = (path) => relative(process.cwd(), path) || path;
const readIf = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
const write = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

const findIssue = (id) => {
  const hits = ghJson(
    ...['issue', 'list', '--state', 'all', '--limit', '100'],
    ...['--search', `${id} in:title`, '--json', 'number,title,state'],
  )
    .filter((i) => i.title.startsWith(`${id}:`))
    .sort((a, b) => a.number - b.number);
  if (!hits.length) return null;
  let first = null;
  for (const hit of hits) {
    const { body, url } = ghJson('issue', 'view', String(hit.number), '--json', 'body,url');
    const full = { ...hit, url, name: hit.title.slice(id.length + 1).trim(), body };
    if (hits.length === 1 || cutSection(body, 'card')) return full;
    first ??= full;
  }
  return first;
};
const issueOf = (id) => findIssue(id) ?? stop(`no issue has a title that starts with "${id}:"`);

const slicePrs = (id) =>
  ghJson(
    ...['pr', 'list', '--state', 'all', '--limit', '100', '--search', `${id} in:title`],
    ...[
      '--json',
      'number,title,state,url,body,author,headRefName,baseRefName,headRefOid,reviewDecision,files',
    ],
  ).filter((p) => p.title.startsWith(`${id}:`));

const login = () => gh('api', 'user', '-q', '.login');
// A token without org read access fails this call, and the slice is then treated as anyone else's.
const owners = () => {
  const r = run('gh', ['api', 'orgs/MomentLens/teams/maintainers/members', '-q', '.[].login']);
  return r.status === 0 ? r.stdout.split('\n').filter(Boolean) : [];
};

// The working copy of a section, beside a copy of what GitHub held when it was read. A draft the
// agent has started stays as it is.
const seenFile = (id, name) => file(id, join('.seen', `${name}.md`));
const pull = (id, body, name) => {
  const text = cutSection(body, name)?.text;
  if (text === undefined) stop(`the issue has no "${HEADINGS[name]}" section`);
  const mine = readIf(file(id, `${name}.md`));
  const seen = readIf(seenFile(id, name));
  if (mine !== null && mine !== seen && mine !== text) return { text, draft: true };
  write(file(id, `${name}.md`), text);
  write(seenFile(id, name), text);
  return { text, draft: false };
};
const push = (id, issue, name, text) => {
  const { body } = ghJson('issue', 'view', String(issue.number), '--json', 'body');
  const now = cutSection(body, name);
  if (!now) stop(`the issue has no "${HEADINGS[name]}" section`);
  if (now.text !== readIf(seenFile(id, name)))
    stop(
      `someone changed "${HEADINGS[name]}" in #${issue.number} since you read it. Keep your draft under another name, run \`section ${id} ${name}\` and merge the two`,
    );
  const fresh = putSection(body, name, text);
  if (
    (fresh.match(/^## /gm) ?? []).length !== (linesOf(body).join('\n').match(/^## /gm) ?? []).length
  )
    stop(
      'the new text holds a second "## " heading, which would cut the issue into other sections',
    );
  write(file(id, 'issue.md'), fresh);
  gh('issue', 'edit', String(issue.number), '--body-file', file(id, 'issue.md'));
  const saved = cutSection(fresh, name).text;
  write(file(id, `${name}.md`), saved);
  write(seenFile(id, name), saved);
};

const cardOf = (id, issue) => {
  const card = readCard(cutSection(issue.body, 'card')?.text);
  if (!card.shape || card.schema === null)
    stop(
      `the card in #${issue.number} has no ${card.shape ? 'Schema stage' : 'Shape'} line, which says how the slice ships. Add it, raise the revision, and run this again`,
    );
  return card;
};
const layoutOf = (id, issue, card, prs) => {
  const rulings = `docs/${id.toLowerCase()}-rulings`;
  return layout(id, issue.name, card, {
    rulings: gitOk('rev-parse', '--verify', '--quiet', `origin/${rulings}`),
    merged: prs.filter((p) => p.state === 'MERGED').map((p) => p.headRefName),
  });
};
const STAGES = ['readback', 'schema', 'build', 'done'];
const spot = (list, stage, pkg) => {
  if (list[0]?.stage === 'all') return 0;
  if (stage === 'done') return list.length - 1;
  return list.findIndex((l) => l.stage === (pkg ?? stage));
};

const worktrees = () =>
  git('worktree', 'list', '--porcelain')
    .split('\n\n')
    .map((block) => ({
      path: block.match(/^worktree (.+)$/m)?.[1],
      branch: block.match(/^branch refs\/heads\/(.+)$/m)?.[1] ?? null,
    }))
    .filter((w) => w.path);

// The folder Metro serves, when one runs from this checkout. Switching the branch under it changes
// the app on the phone.
const metroHere = async (dir) => {
  for (const port of [8081, 8082]) {
    try {
      const r = await fetch(`http://localhost:${port}/status`, {
        signal: AbortSignal.timeout(1500),
      });
      const serves = decodeURI(r.headers.get('X-React-Native-Project-Root') ?? '');
      if ((await r.text()).includes('packager-status') && (!serves || serves.startsWith(dir + sep)))
        return port;
    } catch {
      // Nothing listens there.
    }
  }
  return null;
};

// Gets this checkout onto `branch`: the local one, GitHub's, or a new one cut from `from`.
const checkout = async (branch, from) => {
  const remote = gitOk('rev-parse', '--verify', '--quiet', `origin/${branch}`);
  const local = gitOk('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`);
  if (git('branch', '--show-current') !== branch) {
    const held = worktrees().find((w) => w.branch === branch);
    if (held) stop(`${branch} is checked out in ${held.path}. Run this stage there`);
    if (git('status', '--porcelain', '--untracked-files=no'))
      stop('this checkout has uncommitted changes. Commit them on their own branch first');
    const port = await metroHere(root);
    if (port)
      stop(
        `Metro on port ${port} serves this checkout, so its branch stays. Run \`node scripts/slice.mjs worktree\` and work there, or stop Metro`,
      );
    if (local) git('switch', '-q', branch);
    else if (remote) git('switch', '-q', '-c', branch, '--track', `origin/${branch}`);
    else if (from) git('switch', '-q', '-c', branch, '--no-track', from);
    else return null;
  }
  if (remote && !gitOk('merge', '-q', '--ff-only', `origin/${branch}`))
    if (!gitOk('merge-base', '--is-ancestor', `origin/${branch}`, 'HEAD'))
      stop(`${branch} here and on GitHub hold different commits. Compare them before going on`);
  return local || remote ? 'on' : 'cut';
};

// Which stage has to have pushed before this one, when it has not.
const branchFor = async (id, list, stage, pkg, card) => {
  const at = spot(list, stage, pkg);
  if (at === -1) stop(`the card gives the slice no ${pkg ? `${pkg} build` : `${stage} stage`}`);
  const { branch, base } = list[at];
  const first = card.schema ? 'schema' : 'build';
  const opens =
    stage === 'readback' ||
    stage === 'schema' ||
    (stage === 'build' && first === 'build' && pkg === card.packages[0]);
  const one = list[at].stage === 'all';
  if (!one && stage !== 'done' && base !== 'main')
    if (!gitOk('rev-parse', '--verify', '--quiet', `origin/${base}`))
      stop(`${base} is not on GitHub, so the stage before this one has not run`);
  const from = one ? (opens ? 'origin/main' : null) : stage === 'done' ? null : `origin/${base}`;
  const how = await checkout(branch, from);
  if (!how) stop(`${branch} does not exist, so the stage before this one has not run`);
  return { ...list[at], at, how };
};

const verifyRun = (id) => {
  const text = readIf(file(id, 'summary.json'));
  return text ? JSON.parse(text) : null;
};
// The last run's rows, and whether the commit holds what it checked.
const verifyTable = (id, base) => {
  const last = verifyRun(id);
  if (!last) return { table: null, stale: 'no verify.mjs run is recorded for this slice' };
  const moved = last.files ? differing(root, base, 'HEAD', last.files) : null;
  const rows = last.rows.map((r) => `| ${r.name} | ${r.result}${r.note ? `: ${r.note}` : ''} |`);
  return {
    table: ['| Check | Result |', '|---|---|', ...rows].join('\n'),
    failed: last.rows.filter((r) => r.result === 'failed').map((r) => r.name),
    stale:
      moved === null
        ? 'the last verify.mjs run does not say what it covered'
        : moved.length
          ? `changed since the last verify.mjs run: ${moved.slice(0, 6).join(', ')}${moved.length > 6 ? ` and ${moved.length - 6} more` : ''}`
          : null,
  };
};

// ---------------------------------------------------------------------------------------------
// The commands

const verbs = {};

verbs.exports = (words) => {
  const dir = join(root, 'packages', 'shared-types', 'src');
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts') && n !== 'index.ts')) {
    const names = [
      ...readFileSync(join(dir, f), 'utf8').matchAll(
        /^export (?:async )?(?:const|function|type|interface|class|enum) (\w+)/gm,
      ),
    ].map((m) => m[1]);
    const unique = [...new Set(names)].filter(
      (n) =>
        !words.length || words.some((w) => `${f} ${n}`.toLowerCase().includes(w.toLowerCase())),
    );
    if (unique.length) say(`${f}: ${unique.join(' ')}`);
  }
};

const sliceRow = (id) => {
  const row = Object.values(buildIndex().chunks).find(
    (c) => c.key === id && c.flags.includes('row'),
  );
  return row ?? stop(`docs/WorkSlices.md has no row for ${id}`);
};

// Whether each slice this one depends on is finished, and what its readiness record left open. A
// merged PR proves nothing in a stack, so the closed issue is what counts (D-116).
const dependencies = (id) => {
  const { deps } = sliceRow(id);
  if (!deps.length) return say('Depends on: nothing');
  say('Depends on:');
  let open = 0;
  for (const dep of deps) {
    const issue = findIssue(dep);
    if (!issue || issue.state !== 'CLOSED') {
      open++;
      say(`  ${dep}: ${issue ? `#${issue.number} is OPEN` : 'no issue found'}`);
      continue;
    }
    const record = cutSection(issue.body, 'readiness')?.text;
    const rows = record ? linesOf(record).filter((l) => /^\|(?!\s*(Item\b|:?-))/.test(l)) : [];
    const cells = rows.map((l) => l.split(/(?<!\\)\|/).map((c) => c.trim()));
    const weak = cells.filter((c) => !/^(met\b|n\/a)/i.test(c[2] ?? ''));
    say(
      `  ${dep}: #${issue.number} closed, ${
        !rows.length
          ? 'readiness unknown, so check in merged code that what you build against exists'
          : weak.length
            ? weak.map((c) => `${c[1]}: ${c[2] || 'empty'}`).join('; ')
            : 'every readiness row met or n/a'
      }`,
    );
  }
  if (open) stop(`${open} of its dependencies ${open === 1 ? 'is' : 'are'} not finished`);
};

verbs.start = async (id, [stage = 'readback', pkg]) => {
  if (!STAGES.includes(stage)) stop(`"${stage}" is not one of: ${STAGES.join(', ')}`);
  if (stage === 'build' && !pkg) stop('which package? api, mobile, worker or repo');
  git('fetch', '--quiet', '--prune', 'origin');
  const issue = issueOf(id);
  const me = login();
  const owner = owners().includes(me);
  say(`${id}: ${issue.name} · ${issue.url} · ${issue.state.toLowerCase()}`);
  say(`Developer: ${me}, ${owner ? 'a code owner' : 'not a code owner'}`);
  const prs = slicePrs(id);
  for (const p of prs)
    say(`PR #${p.number} ${p.state.toLowerCase()}: ${p.headRefName} into ${p.baseRefName}`);

  for (const name of Object.keys(HEADINGS))
    if (pull(id, issue.body, name).draft)
      say(`Kept your unsent draft of ${rel(file(id, `${name}.md`))}`);
  if (stage === 'readback') {
    dependencies(id);
    say('\npackages/shared-types exports:');
    return verbs.exports([]);
  }
  const card = cardOf(id, issue);
  if (stage === 'schema' && !card.schema)
    stop(`the card gives the slice no schema stage. Next: ${nextStage(id, card, 'readback')}`);
  const list = layoutOf(id, issue, card, prs);
  const spotted = await branchFor(id, list, stage, pkg, card);
  say(`Branch: ${spotted.branch}, ${spotted.how === 'cut' ? 'new' : 'up to date'}`);
  say(
    `Check with: node scripts/verify.mjs docs format ${pkg && pkg !== 'repo' ? `${pkg} ` : ''}rls worker-sql --slice ${id} --base origin/${spotted.base}`,
  );
  if (stage === 'schema') (say('\npackages/shared-types exports:'), verbs.exports([]));
  for (const name of stage === 'done' ? ['explanation', 'card', 'readiness'] : ['card'])
    say(
      `\n${noComments(cutSection(issue.body, name).text)
        .replace(/^<\/?(details|summary).*$/gm, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim()}`,
    );
};

verbs.branch = async (id, [stage = 'readback', pkg]) => {
  git('fetch', '--quiet', '--prune', 'origin');
  const issue = issueOf(id);
  const card = cardOf(id, issue);
  const list = layoutOf(id, issue, card, slicePrs(id));
  // The doc-fix branch does not exist yet, so the list from GitHub leaves it out.
  if (stage === 'readback' && card.shape === 'stack' && list[0]?.stage !== 'readback')
    list.unshift(layout(id, issue.name, card, { rulings: true })[0]);
  const s = await branchFor(id, list, stage, pkg, card);
  say(`${s.how === 'cut' ? 'Cut' : 'On'} ${s.branch}, for a PR into ${s.base}`);
};

verbs.section = (id, [name, ...rest]) => {
  if (!HEADINGS[name]) stop(`which section? ${Object.keys(HEADINGS).join(', ')}`);
  const issue = issueOf(id);
  const path = file(id, `${name}.md`);
  if (!rest.includes('--put')) {
    const { text, draft } = pull(id, issue.body, name);
    say(
      draft ? `Your unsent draft in ${rel(path)} is unchanged. GitHub holds:\n` : `${rel(path)}:\n`,
    );
    return say(text);
  }
  let text =
    readIf(path) ?? stop(`${rel(path)} does not exist. Run \`section ${id} ${name}\` first`);
  if (name === 'readiness') text = fillHeads(text, short('HEAD'));
  if (text === readIf(seenFile(id, name))) return say('Nothing changed, so nothing was sent.');
  push(id, issue, name, text);
  say(`Replaced ${name} in ${issue.url}`);
  if (name !== 'readiness') return;
  const r = readiness(id, 'review', 'HEAD');
  say(r.text);
  if (!r.ok) process.exit(1);
};

const readiness = (id, stage, head) => {
  const r = run(process.execPath, [
    ...[join(root, 'scripts', 'readiness.mjs'), '--body-file', file(id, 'issue.md')],
    ...['--stage', stage, '--head', head],
  ]);
  return { ok: r.status === 0, text: `${r.stdout}${r.stderr}`.trim() };
};

// Posts a ledger entry once. A second run after an edit updates that comment.
const postLedger = (id, issue, name, text) => {
  const at = file(id, join('.seen', `ledger-${name}.json`));
  const was = readIf(at) ? JSON.parse(readIf(at)) : null;
  if (was?.text === text) return was.url;
  const out = file(id, join('.seen', `ledger-${name}.md`));
  write(out, text);
  let url;
  if (was?.url) {
    const comment = was.url.match(/issuecomment-(\d+)/)[1];
    gh(
      'api',
      '-X',
      'PATCH',
      `repos/{owner}/{repo}/issues/comments/${comment}`,
      '-F',
      `body=@${out}`,
    );
    url = was.url;
  } else url = gh('issue', 'comment', String(issue.number), '--body-file', out).split('\n').at(-1);
  write(at, JSON.stringify({ url, text }));
  return url;
};
const ledgerText = (stage, card, text) => {
  const body = linesOf(text)
    .join('\n')
    .replace(/^## Ledger:[^\n]*\n+/, '')
    .trim();
  const day = new Date().toLocaleDateString('en-CA');
  return `## Ledger: ${stage}, ${day}, ${login()}, card revision ${card.revision ?? 'none'}\n\n${body}\n`;
};

verbs.post = async (id, [stage, pkg]) => {
  if (!STAGES.includes(stage)) stop(`which stage? ${STAGES.join(', ')}`);
  if (stage === 'build' && !pkg) stop('which package? api, mobile, worker or repo');
  const label = pkg ? `${stage}-${pkg}` : stage;
  const ledger =
    readIf(file(id, `ledger-${label}.md`)) ??
    stop(
      `${rel(file(id, `ledger-${label}.md`))} does not exist. Write this stage's decisions there`,
    );
  git('fetch', '--quiet', 'origin');
  const issue = issueOf(id);
  const card = cardOf(id, issue);
  const prs = slicePrs(id);
  const list = layoutOf(id, issue, card, prs);
  const branch = git('branch', '--show-current');
  if (stage === 'readback' && branch === `docs/${id.toLowerCase()}-rulings`)
    if (list[0]?.stage !== 'readback')
      list.unshift(layout(id, issue.name, card, { rulings: true })[0]);
  const at = list.findIndex((l) => l.branch === branch);

  // A read-back that fixed no docs has no branch, so it posts only its ledger.
  if (at === -1 && stage !== 'readback') stop(`${branch} is not one of this slice's branches`);
  if (at !== -1) {
    if (git('status', '--porcelain', '--untracked-files=no'))
      stop('there are uncommitted changes. Commit them first');
    const spotted = list[at];
    const path = file(id, spotted.stage === 'all' ? 'pr.md' : `pr-${spotted.stage}.md`);
    const text = readIf(path) ?? stop(`${rel(path)} does not exist. Write the PR's sections there`);
    const missing = missingSections(text, PR_SECTIONS());
    if (missing.length)
      stop(
        `${rel(path)} has no text under: ${missing.join(', ')}. Write "none" where there is nothing`,
      );
    const { table, stale, failed } = verifyTable(id, `origin/${spotted.base}`);
    if (failed?.length) stop(`the last verify.mjs run failed: ${failed.join(', ')}`);
    if (stale) say(`Warning: ${stale}. The PR goes up without a table.`);
    const pushed = run('git', ['push', '-q', '-u', 'origin', branch]);
    if (pushed.status !== 0)
      stop(
        /non-fast-forward|fetch first|rejected/.test(pushed.stderr)
          ? `GitHub refused the push, because ${branch} there holds commits this one does not. After a rebase it needs \`git push --force-with-lease\`, and the developer's yes`
          : `git push failed:\n${pushed.stderr.trim()}`,
      );
    write(path, text);
    const sent = file(id, join('.seen', 'pr.md'));
    write(sent, prBody(prHead(id, issue.number, list, at), text, stale ? null : table));
    const open = prs.find((p) => p.headRefName === branch && p.state === 'OPEN');
    const url = open
      ? (gh('pr', 'edit', String(open.number), '--body-file', sent), open.url)
      : gh(
          ...['pr', 'create', '--base', spotted.base, '--head', branch],
          ...['--title', spotted.title, '--body-file', sent],
        )
          .split('\n')
          .at(-1);
    say(`PR: ${url}`);
  }
  say(
    `Ledger: ${postLedger(id, issue, label, ledgerText(pkg ? `${stage} ${pkg}` : stage, card, ledger))}`,
  );
  if (stage === 'done') {
    write(file(id, 'issue.md'), issue.body);
    const r = readiness(id, 'review', 'HEAD');
    say(r.text);
    if (!r.ok) process.exit(1);
  }
  const next = nextStage(id, card, stage, pkg);
  if (next) say(`Next, in a fresh session: ${next}`);
};

verbs.worktree = async (id, [stage = 'build']) => {
  git('fetch', '--quiet', 'origin');
  const issue = issueOf(id);
  const card = cardOf(id, issue);
  const list = layoutOf(id, issue, card, slicePrs(id));
  const target =
    list.filter((l) => gitOk('rev-parse', '--verify', '--quiet', `origin/${l.branch}`)).at(-1) ??
    list[0];
  const main = worktrees()[0].path;
  const path = join(dirname(main), `${basename(main)}-${id.toLowerCase()}`);
  const held = worktrees().find((w) => w.branch === target.branch);
  if (held) return say(`${target.branch} is already checked out in ${held.path}`);
  if (existsSync(path)) stop(`${path} already exists`);
  const local = gitOk('rev-parse', '--verify', '--quiet', `refs/heads/${target.branch}`);
  const remote = gitOk('rev-parse', '--verify', '--quiet', `origin/${target.branch}`);
  git(
    ...['worktree', 'add', '-q'],
    ...(local
      ? [path, target.branch]
      : ['-b', target.branch, path, remote ? `origin/${target.branch}` : 'origin/main']),
  );
  for (const env of ['.env', join('apps', 'mobile', '.env')])
    if (existsSync(join(main, env))) copyFileSync(join(main, env), join(path, env));
  const r = run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
    cwd: path,
    shell: process.platform === 'win32',
  });
  say(
    `${path} is on ${target.branch}, with the .env files${r.status === 0 ? ' and packages' : ''}.`,
  );
  if (r.status !== 0) stop(`pnpm install failed there:\n${(r.stdout ?? '').slice(-1500)}`);
  say(`Work there. Next: cd ${path} && node scripts/slice.mjs start ${id} ${stage}`);
};

// ---------------------------------------------------------------------------------------------
// Cleanup: check the record, merge, prove it, then delete.

const checksOf = (pr) => {
  // gh exits 1 or 8 when a check failed or is pending, and still prints the list.
  const r = run('gh', ['pr', 'checks', String(pr), '--json', 'name,bucket']);
  try {
    return JSON.parse(r.stdout);
  } catch {
    return [];
  }
};
const waitForChecks = (pr) => {
  // GitHub takes a few seconds to list the checks of a new head.
  for (let i = 0; i < 24 && !checksOf(pr.number).length; i++) wait(5000);
  if (checksOf(pr.number).some((c) => c.bucket === 'pending')) {
    say(`Waiting for CI on #${pr.number}`);
    run('gh', ['pr', 'checks', String(pr.number), '--watch', '--interval', '30']);
  }
  const list = checksOf(pr.number);
  if (!list.length) stop(`#${pr.number} has no CI run`);
  const bad = list.filter((c) => !['pass', 'skipping'].includes(c.bucket));
  if (bad.length)
    stop(
      `CI on #${pr.number} is not green: ${bad.map((c) => `${c.name} (${c.bucket})`).join(', ')}`,
    );
};

// The comment that says /code-review read these changes, on this head or one holding the same ones.
const reviewComment = (pr) => {
  const { comments } = ghJson('pr', 'view', String(pr.number), '--json', 'comments');
  const base = `origin/${pr.baseRefName}`;
  return comments.find((c) => {
    const head = c.body.match(/\/code-review ran on `?([0-9a-f]{7,40})/)?.[1];
    if (!head) return false;
    if (pr.headRefOid.startsWith(head)) return true;
    const a = patchId(root, base, head);
    return a !== null && a === patchId(root, base, pr.headRefOid);
  });
};

// The two ready-to-merge rows, from what GitHub shows. A person supplies the human read.
const mergeRows = (prs, me, owner, readBy) => {
  const head = short(prs[0].headRefOid);
  const named = prs.filter((p) => surfaces(p.body));
  const list = named.map((p) => `#${p.number}`).join(', ');
  const review = [];
  for (const p of prs) {
    if (p.reviewDecision === 'APPROVED') review.push(`#${p.number} approved`);
    else if (!(owner && p.author.login === me))
      stop(`#${p.number} has no code owner's approval. It goes back to ${p.author.login}`);
    else if (named.includes(p)) {
      const c = reviewComment(p);
      if (!c)
        stop(
          `#${p.number} names a human-read surface and has no "/code-review ran" comment for its current changes. Run /code-review on it, fix what it finds, post the comment as stages/done.md words it, and run this again`,
        );
      review.push(`#${p.number} ${c.url}`);
    }
  }
  if (named.length && !readBy)
    stop(
      `${list} names these human-read surfaces:\n${named.map((p) => surfaces(p.body)).join('\n')}\nAsk the developer who read them, then run this again with --read-by <their login>`,
    );
  return {
    'Human read': named.length
      ? { result: 'met', head, evidence: `the surfaces ${list} names`, by: readBy }
      : { result: 'n/a: touches none', head, evidence: 'the PR descriptions', by: me },
    Review: review.length
      ? { result: 'met', head, evidence: review.join('; '), by: me }
      : {
          result: "n/a: code owner's PR touches no human-read surface",
          head,
          evidence: 'D-200',
          by: me,
        },
  };
};

const mergeAll = (prs, me, owner) => {
  prs.forEach((pr, i) => {
    waitForChecks(pr);
    const last = i === prs.length - 1;
    const mine = owner && pr.author.login === me;
    if (last && i > 0 && !mine) {
      const { reviewDecision } = ghJson(
        'pr',
        'view',
        String(pr.number),
        '--json',
        'reviewDecision',
      );
      if (reviewDecision !== 'APPROVED')
        stop(
          `folding the stack dropped #${pr.number}'s approval. A code owner approves it once more`,
        );
    }
    // --admin passes the review rule on main for a code owner's own PR, never the CI rule.
    const admin = pr.baseRefName === 'main' && mine ? ['--admin'] : [];
    gh(
      ...['pr', 'merge', String(pr.number), '--rebase', ...admin],
      '--match-head-commit',
      pr.headRefOid,
    );
    say(`Merged #${pr.number} into ${pr.baseRefName}`);
    if (last) return;
    // The next PR down now carries these commits, under a head GitHub needs a moment to show.
    const next = prs[i + 1];
    for (let n = 0; n < 24; n++) {
      const { headRefOid } = ghJson('pr', 'view', String(next.number), '--json', 'headRefOid');
      if (headRefOid !== next.headRefOid) {
        next.headRefOid = headRefOid;
        return;
      }
      wait(5000);
    }
    stop(`GitHub did not move #${pr.number}'s commits onto #${next.number}`);
  });
};

// Every branch of this slice in this clone: feat/s-3 and feat/s-3-api, never feat/s-32.
export const ofSlice = (id, branches) => {
  const re = new RegExp(`^(feat|fix|docs)/${id.toLowerCase()}(-|$)`);
  return branches.filter((b) => re.test(b));
};

// Deletes what reached main, and names what did not. Rebase and merge gives every commit a new id,
// so `git cherry` compares changes, and -D is needed after it.
const removeBranches = (id, plan) => {
  const local = git('for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n');
  for (const branch of ofSlice(id, local)) {
    const left = git('cherry', 'origin/main', branch)
      .split('\n')
      .filter((l) => l.startsWith('+'));
    if (left.length) {
      say(`Kept ${branch}: ${left.length} of its commits never reached main`);
      continue;
    }
    const at = worktrees().findIndex((w) => w.branch === branch);
    if (at !== -1) {
      const { path } = worktrees()[at];
      const why =
        at === 0
          ? `${path} is still on it`
          : resolve(path) === resolve(root)
            ? `this session runs in ${path}. Remove that worktree from the main clone`
            : path.split(sep).join('/').includes('/.claude/worktrees/')
              ? `the desktop app made ${path} and removes it`
              : run('git', ['-C', path, 'status', '--porcelain']).stdout.trim()
                ? `${path} holds changes git does not have`
                : null;
      if (why) {
        say(`Kept ${branch}: ${why}`);
        continue;
      }
      if (!plan) git('worktree', 'remove', path);
      say(`${plan ? 'Would remove' : 'Removed'} the worktree ${path}`);
    }
    if (!plan) git('branch', '-q', '-D', branch);
    say(`${plan ? 'Would delete' : 'Deleted'} ${branch}`);
  }
};

const updateMain = async (id) => {
  const main = worktrees()[0];
  const at = (...args) => run('git', ['-C', main.path, ...args]);
  if (main.branch !== 'main') {
    if (!main.branch || !ofSlice(id, [main.branch]).length)
      return say(
        `${main.path} stays on ${main.branch ?? 'a detached commit'}; its main is not updated`,
      );
    const port = await metroHere(main.path);
    if (port)
      return say(`Metro on port ${port} serves ${main.path}, so it stays on ${main.branch}`);
    if (at('switch', '-q', 'main').status !== 0)
      return say(`${main.path} has changes that keep it on ${main.branch}`);
  }
  const was = at('rev-parse', 'HEAD').stdout.trim();
  const r = at('merge', '-q', '--ff-only', 'origin/main');
  if (r.status !== 0) return say(`${main.path} could not fast-forward main:\n${r.stderr.trim()}`);
  const changed = at('diff', '--name-only', was, 'HEAD').stdout.split('\n');
  say(`${main.path} is on main at ${at('rev-parse', '--short', 'HEAD').stdout.trim()}`);
  if (changed.includes('pnpm-lock.yaml')) {
    const i = run('pnpm', ['install', '--frozen-lockfile', '--prefer-offline'], {
      cwd: main.path,
      shell: process.platform === 'win32',
    });
    say(
      i.status === 0 ? 'Installed the new packages' : 'pnpm install failed there. Run it by hand',
    );
  }
  if (
    changed.some((f) => /^apps\/mobile\/(package\.json|app\.(json|config\.\w+)|modules\/)/.test(f))
  )
    say('The development build may need a rebuild: native inputs changed (hb §10)');
};

verbs.cleanup = async (id, rest) => {
  const plan = rest.includes('--plan');
  const readBy = rest.includes('--read-by') ? rest[rest.indexOf('--read-by') + 1] : null;
  git('fetch', '--quiet', '--prune', 'origin');
  const issue = issueOf(id);
  const card = readCard(cutSection(issue.body, 'card')?.text);
  const all = slicePrs(id);
  const openPrs = all.filter((p) => p.state === 'OPEN');
  if (!all.length) stop(`${id} has no PR`);
  if (openPrs.length) {
    const prs =
      topDown(openPrs) ?? stop('the open PRs do not form one stack. Look at their base branches');
    const me = login();
    const owner = owners().includes(me);
    const head = prs[0].headRefOid;
    write(file(id, 'issue.md'), issue.body);
    const review = readiness(id, 'review', head);
    say(review.text);
    if (!review.ok)
      stop(
        'each row above waits on evidence, a rerun of the done stage, or an exception only Ukasha can record',
      );
    const rows = mergeRows(prs, me, owner, readBy);
    for (const [k, v] of Object.entries(rows)) say(`${k}: ${v.result} (${v.evidence})`);
    if (plan)
      return say(`Would merge ${prs.map((p) => `#${p.number}`).join(', then ')}, after green CI`);
    prs.forEach(waitForChecks);
    const record = cutSection(issue.body, 'readiness').text;
    write(seenFile(id, 'readiness'), record);
    push(id, issue, 'readiness', fillRows(record, rows));
    const merge = readiness(id, 'merge', head);
    say(merge.text);
    if (!merge.ok) stop('the readiness record does not allow the merge');
    mergeAll(prs, me, owner);
  } else say('Every PR has merged already');

  if (!plan) {
    git('fetch', '--quiet', '--prune', 'origin');
    let { state } = ghJson('issue', 'view', String(issue.number), '--json', 'state');
    // GitHub closes the issue a moment after the merge that says Closes.
    for (let i = 0; i < 6 && state !== 'CLOSED' && openPrs.length; i++) {
      wait(3000);
      ({ state } = ghJson('issue', 'view', String(issue.number), '--json', 'state'));
    }
    if (state !== 'CLOSED')
      gh(
        ...['issue', 'close', String(issue.number)],
        ...['--comment', `Merged in ${all.map((p) => `#${p.number}`).join(', ')}.`],
      );
    say(`Issue #${issue.number} is closed`);
    // The folder with the logs goes at the end, so the evidence is posted first.
    const { table } = verifyTable(id, 'origin/main');
    const notes = readIf(file(id, 'ledger-cleanup.md')) ?? '- Merged with no decision to record.';
    const text = `${ledgerText('cleanup', card, notes)}${table ? `\nThe last \`scripts/verify.mjs\` run before the merge:\n\n${table}\n` : ''}`;
    if (existsSync(folder(id))) say(`Ledger: ${postLedger(id, issue, 'cleanup', text)}`);
    await updateMain(id);
  }
  removeBranches(id, plan);
  const gone = git('for-each-ref', '--format=%(refname:short) %(upstream:track)', 'refs/heads')
    .split('\n')
    .filter((l) => l.endsWith('[gone]') && !ofSlice(id, [l.split(' ')[0]]).length);
  if (gone.length)
    say(`Other branches GitHub no longer has: ${gone.map((l) => l.split(' ')[0]).join(', ')}`);
  if (!plan) {
    git('worktree', 'prune');
    rmSync(folder(id), { recursive: true, force: true });
  }
  const serverSide = /^(apps\/api|worker|supabase\/migrations)\//;
  if (all.some((p) => p.files.some((f) => serverSide.test(f.path))))
    say('The dev server does not run this yet. If it is up: node scripts/server.mjs deploy');
};

const USAGE = `usage: node scripts/slice.mjs <command> <id> ...
  start <id> [readback|schema|build <package>|done]   the issue, the card, the branch
  branch <id> readback                                 the branch for the read-back's doc fixes
  section <id> explanation|card|readiness [--put]      read or replace one section of the issue
  post <id> <stage> [<package>]                        push, open or update the PR, post the ledger
  cleanup <id> [--plan] [--read-by <login>]            check the record, merge, tidy up
  worktree <id> [<stage>]                              a second checkout on the slice's branch
  exports [<word>...]                                  what packages/shared-types exports`;

if (import.meta.main) {
  const [verb, id, ...rest] = process.argv.slice(2);
  if (!Object.hasOwn(verbs, verb ?? '')) {
    console.log(USAGE);
    process.exit(2);
  }
  if (verb === 'exports') verbs.exports([id, ...rest].filter(Boolean));
  else if (!/^(S-\d+[a-z]?|P0-\d+)$/.test(id ?? '')) {
    console.log(`"${id ?? ''}" is not a slice id, such as S-12 or P0-3.\n${USAGE}`);
    process.exit(2);
  } else await verbs[verb](id, rest);
}
