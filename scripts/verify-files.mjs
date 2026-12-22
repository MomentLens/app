// The checks for a few files, for `node scripts/verify.mjs --file <path>...` (D-205). While a change
// is being written, one file's lint, types and tests answer in seconds what a package's checks
// answer in a minute. It never replaces those: a slice's evidence is a run over whole targets.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const SCRIPTS = ['scripts', 'scripts/hooks', 'bench', 'bench/lib', 'loadtest', 'e2e'];
const PACKAGE = /^(apps\/[^/]+|packages\/[^/]+)\//;
// More tests than this and the run is a package's test suite, which has its own target.
export const MANY = 20;

// The test files that reach `file` through the scripts beside it: the ones that name it, or name a
// module that does. By name rather than by import, because some tests copy a script and run it.
export const scriptTests = (file, sources) => {
  const reached = new Set([file]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [path, text] of Object.entries(sources)) {
      if (reached.has(path)) continue;
      const names = [...reached].some((r) => {
        const stem = basename(r).replace(/\.mjs$/, '');
        return new RegExp(`['"/\`]${stem}(\\.mjs)?['"\`]`).test(text);
      });
      if (names) (reached.add(path), (grew = true));
    }
  }
  return [...reached].filter((p) => p.endsWith('.test.mjs'));
};

// The worker's tests for one module: test_<name>.py, and the tests that import it.
export const workerTests = (file, tests) => {
  if (/^worker\/tests\/test_\w+\.py$/.test(file)) return [file];
  const dotted = file
    .replace(/^worker\//, '')
    .replace(/(\/__init__)?\.py$/, '')
    .replaceAll('/', '.');
  const [, parent, name] = dotted.match(/^(?:(.*)\.)?([^.]+)$/);
  const imports = new RegExp(
    `^\\s*(from ${dotted}\\b|import ${dotted}\\b${parent ? `|from ${parent} import .*\\b${name}\\b` : ''})`,
    'm',
  );
  return Object.entries(tests)
    .filter(([path, text]) => basename(path) === `test_${name}.py` || imports.test(text))
    .map(([path]) => path);
};

// Of the tests that import a file, the ones to run: all of them, or when there are many, the ones
// named after it.
export const nearest = (tests, files) => {
  if (tests.length <= MANY) return { run: tests, left: 0 };
  const stems = files.map((f) => basename(f).replace(/\.(test\.)?\w+$/, ''));
  const run = tests.filter((t) => stems.some((s) => basename(t).startsWith(`${s}.`)));
  return { run, left: tests.length - run.length };
};

// A test that ran: Jest counts it, and Node prints its title, where a file with none prints its path.
export const RAN = /^Tests:.*\b[1-9]\d* (passed|failed)|^\s*[✔✖] (?!\S+\.test\.mjs \()/m;

const read = (root, dirs, wanted) =>
  Object.fromEntries(
    dirs
      .filter((d) => existsSync(join(root, d)))
      .flatMap((d) => readdirSync(join(root, d)).map((f) => `${d}/${f}`))
      .filter(wanted)
      .map((f) => [f, readFileSync(join(root, f), 'utf8')]),
  );

// The checks for these files, in the form verify.mjs runs. `name` limits the tests to the ones whose
// title holds it, and `fix` lets the linters and formatters write.
export const fileChecks = (root, files, { python, name: title = null, fix = false }) => {
  // On Windows the commands go through a shell, which splits a title at its spaces.
  const name = title && process.platform === 'win32' ? `"${title}"` : title;
  const checks = [];
  // Jest and Node both pass a run in which no test had the name asked for.
  const matched = name ? (output) => RAN.test(output) : null;
  const add = (title, cmd, args, more = {}) =>
    checks.push({ target: 'file', id: `file:${title}`, name: title, cmd, args, ...more });
  const run = (cmd, args, cwd) =>
    spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });

  const docs = files.filter((f) => f.endsWith('.md'));
  if (docs.length) add('docs check', 'node', ['scripts/doc.mjs', 'check']);
  const python3 = files.filter((f) => /^worker\/.*\.py$/.test(f));
  const rest = files.filter((f) => !docs.includes(f) && !python3.includes(f));

  const groups = Map.groupBy(
    rest.filter((f) => PACKAGE.test(f) && /\.[cm]?[jt]sx?$/.test(f)),
    (f) => f.match(PACKAGE)[1],
  );
  for (const [folder, all] of groups) {
    const pkg = basename(folder);
    const cwd = folder;
    const local = all.map((f) => f.slice(folder.length + 1));
    add(`${pkg} lint`, 'pnpm', ['exec', 'eslint', ...(fix ? ['--fix'] : []), ...local], { cwd });
    // A schema's types are used in the API and the app, so theirs are checked too.
    for (const p of pkg === 'shared-types' ? ['shared-types', 'api', 'mobile'] : [pkg])
      if (!checks.some((c) => c.name === `${p} typecheck`))
        add(`${p} typecheck`, 'pnpm', ['--filter', p, 'typecheck']);
    if (pkg === 'shared-types') continue;
    // As each package's own test script starts it. The API's flag is for postgres.js, an ES module, and
    // the app's Babel helpers are found only through the paths pnpm sets.
    const [cmd, ...jest] =
      pkg === 'api'
        ? ['node', '--experimental-vm-modules', 'node_modules/jest/bin/jest.js']
        : ['pnpm', 'exec', 'jest'];
    const listed = run(
      cmd,
      [...jest, '--listTests', '--findRelatedTests', ...local],
      join(root, cwd),
    );
    const tests = (listed.stdout ?? '').split(/\r?\n/).filter((l) => /\.test\.\w+$/.test(l));
    const { run: some, left } = nearest(tests, all);
    const note = left ? `${left} more tests import it, and the ${pkg} target runs them` : '';
    const more = { cwd, note, slow: true, ran: matched };
    // A listing that failed is run again as the check, so its error is what the table shows.
    if (listed.status !== 0)
      add(`${pkg} tests`, cmd, [...jest, '--findRelatedTests', ...local], more);
    else if (some.length)
      add(
        `${pkg} tests`,
        cmd,
        [...jest, '--runTestsByPath', ...some, ...(name ? ['-t', name] : [])],
        more,
      );
    else add(`${pkg} tests`, null, [], { gate: () => ({ skipped: note || 'no test imports it' }) });
  }

  if (python3.length) {
    const cwd = 'worker';
    const local = python3.map((f) => f.slice('worker/'.length));
    const need = () =>
      python() ? null : 'a Python with Ruff and pytest (root AGENTS.md, Commands)';
    add('worker ruff', python, ['-m', 'ruff', 'check', ...(fix ? ['--fix'] : []), ...local], {
      cwd,
      need,
    });
    add(
      'worker ruff format',
      python,
      ['-m', 'ruff', 'format', ...(fix ? [] : ['--check']), ...local],
      {
        ...{ cwd, need },
      },
    );
    const all = read(root, ['worker/tests'], (f) => /\/test_\w+\.py$/.test(f));
    const tests = [...new Set(python3.flatMap((f) => workerTests(f, all)))].map((f) => f.slice(7));
    if (tests.length)
      add('worker tests', python, ['-m', 'pytest', '-q', ...tests, ...(name ? ['-k', name] : [])], {
        ...{ cwd, need, slow: true },
      });
    else add('worker tests', null, [], { gate: () => ({ skipped: 'no test imports it' }) });
  }

  const scripts = rest.filter((f) => f.endsWith('.mjs') && SCRIPTS.includes(dirname(f)));
  if (scripts.length) {
    const sources = read(root, SCRIPTS, (f) => f.endsWith('.mjs'));
    const tests = [...new Set(scripts.flatMap((f) => scriptTests(f, sources)))];
    const pick = name ? ['--test-name-pattern', name] : [];
    if (tests.length)
      add('script tests', 'node', ['--test', ...pick, ...tests], { slow: true, ran: matched });
    else add('script tests', null, [], { gate: () => ({ skipped: 'no test names it' }) });
  }

  if (rest.some((f) => /^supabase\/.*\.sql$/.test(f)))
    add('sql', null, [], {
      gate: () => ({ skipped: 'a migration needs a database: run the rls and worker-sql targets' }),
    });
  if (rest.length)
    add('format', 'pnpm', [
      'exec',
      'prettier',
      fix ? '--write' : '--check',
      '--ignore-unknown',
      ...rest,
    ]);
  return checks;
};
