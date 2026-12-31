// docs/StackDocs.md: every direct dependency, its pin and its docs for that version (D-199).
//
//   node scripts/stackdocs.mjs                 download every row's pages into .stackdocs/
//   node scripts/stackdocs.mjs expo-camera zod download only the rows with those names
//   node scripts/stackdocs.mjs --links         check every address answers; download nothing
//
// stackErrors() is the docs:check rule, imported by scripts/doc.mjs. It reads only files in the
// repo, never the network, so the pre-commit hook and CI give the same answer offline.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const STACKDOCS = 'docs/StackDocs.md';
const TRANSITIVE = '# Transitive dependencies';
const REQUIREMENTS = ['worker/requirements.txt', 'worker/requirements-dev.txt'];
const COLUMNS = ['docs', 'migration', 'llms'];

// The rows of every table under a `## <section>` heading, with the line each sits on.
export const parseStackDocs = (text) => {
  const rows = [];
  let section = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const h = line.match(/^## (.+?)\s*$/);
    if (h) section = h[1];
    const cells = line
      .match(/^\|(.+)\|\s*$/)?.[1]
      .split('|')
      .map((c) => c.trim());
    if (!section || !cells || cells.length !== 5) return;
    if (cells[0] === 'Dependency' || /^-+$/.test(cells[0])) return;
    const [name, pin, ...urls] = cells;
    const row = { section, name, pin, line: i + 1 };
    COLUMNS.forEach((c, k) => (row[c] = urls[k] === '-' ? null : urls[k]));
    rows.push(row);
  });
  return rows;
};

// The part of a version that has to match: the major, or for 0.x the minor too, since a 0.x
// minor is where those packages break their API. Python breaks at its minor (3.12 to 3.14), so
// its row passes `minor`. Range marks and npm aliases are stripped.
export const majorOf = (spec, minor = false) => {
  const v = String(spec)
    .replace(/^npm:.+@/, '')
    .replace(/^(==|>=|<=|[~^=v])+/, '');
  const [a, b] = v.split('.');
  return a === '0' || minor ? `${a}.${b}` : a;
};

const readIf = (root, path) => {
  const full = join(root, ...path.split('/'));
  return existsSync(full) ? readFileSync(full, 'utf8') : null;
};

// What the repo pins, as { section: [{ name, spec, file }] }. Sections are named as
// StackDocs.md heads them: Root, each workspace folder, worker and Runtimes.
export const repoPins = (root) => {
  const pins = {};
  const add = (section, name, spec, file, minor = false) =>
    (pins[section] ??= []).push({ name, spec, file, minor });
  const fromPackage = (section, file) => {
    const pkg = JSON.parse(readIf(root, file));
    for (const field of ['dependencies', 'devDependencies'])
      for (const [name, spec] of Object.entries(pkg[field] ?? {}))
        if (!spec.startsWith('workspace:')) add(section, name, spec, file);
    return pkg;
  };
  const rootPkg = fromPackage('Root', 'package.json');
  // pnpm-workspace.yaml lists folder globs like 'apps/*'. Only that one shape is used here.
  const workspace = readIf(root, 'pnpm-workspace.yaml') ?? '';
  for (const m of workspace.matchAll(/^\s*-\s*'?([\w-]+)\/\*'?\s*$/gm)) {
    const dir = join(root, m[1]);
    if (!existsSync(dir)) continue;
    for (const d of readdirSync(dir).sort())
      if (readIf(root, `${m[1]}/${d}/package.json`) !== null)
        fromPackage(`${m[1]}/${d}`, `${m[1]}/${d}/package.json`);
  }
  for (const file of REQUIREMENTS) {
    const text = readIf(root, file);
    if (text === null) continue;
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith(TRANSITIVE)) break;
      const m = line.match(/^([A-Za-z0-9_.-]+)==([^\s;]+)/);
      if (m) add('worker', m[1], `==${m[2]}`, file);
    }
  }
  // Node, and the Bun the API runs on (D-221).
  for (const { name, version } of rootPkg.devEngines?.runtime ?? [])
    add('Runtimes', name, version, 'package.json');
  const pnpm = rootPkg.packageManager?.match(/^pnpm@(.+)$/)?.[1];
  if (pnpm) add('Runtimes', 'pnpm', pnpm, 'package.json');
  const python = readIf(root, 'worker/.python-version')?.trim();
  if (python) add('Runtimes', 'python', python, 'worker/.python-version', true);
  return pins;
};

// The docs:check rule. Skips quietly in a corpus with no package.json, as the doc.mjs fixtures are.
export const stackErrors = (root) => {
  if (readIf(root, 'package.json') === null) return [];
  const text = readIf(root, STACKDOCS);
  if (text === null)
    return [
      {
        code: 'stack-docs',
        file: STACKDOCS,
        line: 1,
        msg: 'missing; every pin needs a row (D-199)',
      },
    ];
  const errors = [];
  const rows = parseStackDocs(text);
  const pins = repoPins(root);
  const key = (section, name) => `${section}\0${name}`;
  const byKey = new Map(rows.map((r) => [key(r.section, r.name), r]));
  const pinned = new Set();
  for (const [section, list] of Object.entries(pins))
    for (const p of list) {
      pinned.add(key(section, p.name));
      const row = byKey.get(key(section, p.name));
      if (!row)
        errors.push({
          code: 'stack-row',
          file: STACKDOCS,
          line: 1,
          msg: `${p.file} pins ${p.name} ${p.spec}, and "## ${section}" has no row for it`,
        });
      else if (majorOf(row.pin, p.minor) !== majorOf(p.spec, p.minor))
        errors.push({
          code: 'stack-major',
          file: STACKDOCS,
          line: row.line,
          msg: `${p.name} is ${row.pin} here and ${p.spec} in ${p.file}; update the row and its docs links`,
        });
    }
  for (const r of rows)
    if (!pinned.has(key(r.section, r.name)))
      errors.push({
        code: 'stack-stale',
        file: STACKDOCS,
        line: r.line,
        msg: `"## ${r.section}" lists ${r.name}, which nothing there pins any more; delete the row`,
      });
  // actions/setup-node does not read devEngines.runtime, so CI names the version itself.
  const node = pins.Runtimes?.find((p) => p.name === 'node')?.spec;
  const ci = readIf(root, '.github/workflows/ci.yml');
  if (node && ci)
    for (const m of ci.matchAll(/node-version:\s*['"]?([\w.]+)/g))
      if (m[1] !== node)
        errors.push({
          code: 'stack-node',
          file: '.github/workflows/ci.yml',
          line: ci.slice(0, m.index).split('\n').length,
          msg: `node-version ${m[1]} differs from devEngines.runtime ${node} in package.json`,
        });
  return errors;
};

// --- Download and link check ------------------------------------------------------------

const slug = (s) => s.replace(/^@/, '').replace(/[^\w.-]+/g, '-');

// Pages are read by an agent, so HTML is reduced to its text. Markdown and plain text, which
// is what llms.txt files are, stay as they are.
const asText = (body, type) => {
  if (!/html/.test(type)) return body;
  return body
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|\/p|\/div|\/h\d|\/li|\/tr|\/pre)\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
};

const fetchPage = async (url) => {
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': 'stackdocs-fetcher' },
    });
    const type = res.headers.get('content-type') ?? '';
    return { url, status: res.status, ok: res.ok, type, body: res.ok ? await res.text() : '' };
  } catch (err) {
    return { url, status: 0, ok: false, type: '', body: '', error: err.message };
  }
};

// Eight at a time, and each address once however many rows share it.
const fetchAll = async (urls) => {
  const out = new Map();
  const queue = [...new Set(urls)];
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      for (let u = queue.shift(); u; u = queue.shift()) out.set(u, await fetchPage(u));
    }),
  );
  return out;
};

const main = async () => {
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  const args = process.argv.slice(2);
  const links = args.includes('--links');
  const names = args.filter((a) => !a.startsWith('--'));
  const text = readIf(root, STACKDOCS);
  if (text === null) throw new Error(`${STACKDOCS} is missing`);
  let rows = parseStackDocs(text);
  if (names.length) {
    rows = rows.filter((r) => names.includes(r.name));
    const missing = names.filter((n) => !rows.some((r) => r.name === n));
    if (missing.length) console.log(`No row for: ${missing.join(', ')}`);
  }
  const pages = await fetchAll(rows.flatMap((r) => COLUMNS.map((c) => r[c]).filter(Boolean)));
  if (links) {
    const bad = [...pages.values()].filter((p) => !p.ok);
    for (const p of bad)
      console.log(`${p.status || 'ERR'}  ${p.url}${p.error ? `  ${p.error}` : ''}`);
    console.log(`${pages.size - bad.length} of ${pages.size} addresses answered.`);
    process.exit(bad.length ? 1 : 0);
  }
  const index = [
    '# Downloaded stack docs',
    '',
    `From ${STACKDOCS}, ${new Date().toISOString()}.`,
    '',
  ];
  let failed = 0;
  for (const r of rows) {
    const dir = join(root, '.stackdocs', slug(r.section), slug(r.name));
    for (const c of COLUMNS) {
      const page = r[c] && pages.get(r[c]);
      if (!page) continue;
      if (!page.ok) {
        failed++;
        index.push(`- ${r.section} ${r.name} ${c}: failed (${page.status || page.error}) ${r[c]}`);
        continue;
      }
      mkdirSync(dir, { recursive: true });
      const ext = /html/.test(page.type) ? 'txt' : r[c].endsWith('.md') ? 'md' : 'txt';
      const file = join(dir, `${c}.${ext}`);
      writeFileSync(
        file,
        `Source: ${r[c]}\nPinned: ${r.name} ${r.pin}\n\n${asText(page.body, page.type)}\n`,
      );
      index.push(`- ${r.section} ${r.name} ${r.pin} ${c}: ${file.slice(root.length + 1)}`);
    }
  }
  mkdirSync(join(root, '.stackdocs'), { recursive: true });
  writeFileSync(join(root, '.stackdocs', 'INDEX.md'), index.join('\n') + '\n');
  console.log(
    `Saved ${rows.length} rows into .stackdocs/ (INDEX.md lists them). ${failed} page(s) failed.`,
  );
  process.exit(failed ? 1 : 0);
};

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
