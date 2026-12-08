// The checks CI runs, runnable on any machine, so local verification and CI cannot drift (D-149).
//
//   node scripts/verify.mjs api mobile          lint, typecheck, test and build for those packages
//   node scripts/verify.mjs all --base origin/feat/s-12-schema --slice S-12
//   node scripts/verify.mjs --plan rls worker-sql --base origin/main
//
// Targets: docs, format, worker, rls, worker-sql, bench, e2e, any workspace package by folder name
// (api, mobile, shared-types), packages for all of those, or all. bench runs bench/'s tests and
// its CI metrics: the JS bundle's size, which fails over 10% growth, and API microbenchmarks (D-196). Each check prints one row: passed, failed, skipped with its
// reason, or unavailable with what is missing. Full output goes to .slices/<slice>/, or
// .slices/verify/ without --slice, and CI prints it too.
//
// rls and worker-sql need a database: CI's throwaway one from scripts/localdb.mjs, or the dev
// project through the tunnel (hb §13.4). They run only when a path they test changed against --base
// (default origin/main): supabase/ or apps/api/ for rls, worker/ or supabase/ for worker-sql, and
// this script, localdb.mjs or CI's workflow for both. --force runs them anyway.
// --strict counts an unavailable check as a failure; CI passes it, because there a missing
// secret or tool is a broken job, not a machine without it. --plan prints what would run.
//
// Checks run side by side, as many at once as the machine has cores, or --jobs <n>; --jobs 1 runs
// them one at a time. The test suites and the lint start first, because they take longest. rls and
// worker-sql wait on the dev project rather than the CPU, so they start at once and take no slot.
// Each check's output is held until it ends, so no two checks share a log line.
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2).filter((a) => a !== '--');
const flag = (name) => argv.includes(name);
const option = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};
const base = option('--base') || 'origin/main';
const slice = option('--slice');
const strict = flag('--strict');
const force = flag('--force');
const ci = Boolean(process.env.GITHUB_ACTIONS);
const jobs = option('--jobs') === null ? availableParallelism() : Number(option('--jobs'));
// Targets are every word that is neither a flag nor the value after --base, --slice or --jobs.
const wanted = argv.filter(
  (a, i) => !a.startsWith('--') && !['--base', '--slice', '--jobs'].includes(argv[i - 1]),
);

const run = (cmd, args, cwd = root, env = {}) =>
  spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 256e6,
    shell: process.platform === 'win32',
  });
// The same as run, for a check: it does not block, so checks can run side by side. Nothing reads
// stdin, so it is closed rather than left open for a command that might wait on it.
const runCheck = (cmd, args, cwd, env = {}) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...env },
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.setEncoding('utf8').on('data', (d) => (stdout += d));
    child.stderr.setEncoding('utf8').on('data', (d) => (stderr += d));
    child.on('error', (error) => resolve({ status: null, signal: null, stdout, stderr, error }));
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
const found = new Map();
const has = (cmd) => {
  if (!found.has(cmd)) found.set(cmd, run(cmd, ['--version']).status === 0);
  return found.get(cmd);
};

// Workspace packages, read from the folders pnpm-workspace.yaml names, so a new package is
// checked without editing this file. Each runs the scripts it has, as `pnpm -r --if-present`.
const packages = ['apps', 'packages'].flatMap((dir) =>
  readdirSync(join(root, dir), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, dir, d.name, 'package.json')))
    .map((d) => {
      const pkg = JSON.parse(readFileSync(join(root, dir, d.name, 'package.json'), 'utf8'));
      return { folder: d.name, name: pkg.name, scripts: pkg.scripts ?? {} };
    }),
);
// The API's build is the only build CI runs; the app builds through EAS (Handbook §13.1).
const SCRIPTS = { api: ['lint', 'typecheck', 'test', 'build'] };

// Key names only, never a value. test:rls and the worker's dev SQL test both read the root .env.
const envKeys = () => {
  const out = new Set(Object.keys(process.env).filter((k) => process.env[k]));
  if (existsSync(join(root, '.env')))
    for (const line of readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(\S.*)?$/);
      if (m?.[2]) out.add(m[1]);
    }
  return out;
};
const missingKeys = (keys) => {
  const have = envKeys();
  return keys.filter((k) => !have.has(k));
};

// The worker's Python: its venv on a developer's machine, the job's Python in CI. One without
// Ruff and pytest is not the worker's, so its checks are unavailable rather than failed.
let pyCache;
const python = () => {
  if (pyCache !== undefined) return pyCache;
  const venv = join(
    root,
    'worker',
    '.venv',
    process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python',
  );
  const usable = (p) =>
    run(p, ['-m', 'ruff', '--version']).status === 0 &&
    run(p, ['-m', 'pytest', '--version']).status === 0;
  pyCache =
    [venv, 'python3', 'python'].find((p) => (p !== venv || existsSync(p)) && usable(p)) ?? null;
  return pyCache;
};

let changedCache = null;
const changed = () => {
  if (changedCache) return changedCache;
  const lines = (r) => (r.status === 0 ? r.stdout.split('\n').filter(Boolean) : null);
  const committed = lines(run('git', ['diff', '--name-only', `${base}...HEAD`]));
  if (committed === null)
    return (changedCache = { error: `git cannot compare with ${base}; fetch it first` });
  const local = [
    ...(lines(run('git', ['diff', '--name-only', 'HEAD'])) ?? []),
    ...(lines(run('git', ['ls-files', '--others', '--exclude-standard'])) ?? []),
  ];
  return (changedCache = { files: [...new Set([...committed, ...local])] });
};
const touches = (prefixes) => {
  const c = changed();
  if (c.error) return { error: c.error };
  return {
    hit: c.files.some((f) => prefixes.some((p) => f.startsWith(p))),
  };
};
// The files that start the database the two suites run against, or run them. A change to one runs
// both suites.
const SUITE_TOOLING = ['scripts/verify.mjs', 'scripts/localdb.mjs', '.github/workflows/ci.yml'];
// A check that needs a database, gated on its paths. Returns a reason to skip, or null.
const gate = (prefixes) => {
  if (force) return null;
  const t = touches(prefixes);
  if (t.error) return { unavailable: t.error };
  return t.hit
    ? null
    : { skipped: `nothing under ${prefixes.join(' or ')} changed against ${base}` };
};

// Every check: a name, the target it belongs to, and how to run it. `need` returns what is
// missing to run it, or null.
const checks = [];
const add = (target, name, cmd, args, opts = {}) =>
  checks.push({ target, name, cmd, args, ...opts });

add('docs', 'docs check', 'node', ['scripts/doc.mjs', 'check']);
add('docs', 'docs tests', 'node', ['--test', 'scripts/*.test.mjs', 'scripts/hooks/*.test.mjs']);
add('bench', 'bench tests', 'node', ['--test', 'bench/*.test.mjs', 'bench/lib/*.test.mjs']);
add('bench', 'bench ci', 'node', ['bench/ci.mjs'], {
  need: () => (has('pnpm') ? null : 'pnpm'),
  slow: true,
});
add('e2e', 'e2e tests', 'node', ['--test', 'e2e/*.test.mjs']);
add('format', 'format', 'pnpm', ['format:check'], { need: () => (has('pnpm') ? null : 'pnpm') });
for (const p of packages)
  for (const s of SCRIPTS[p.folder] ?? ['lint', 'typecheck', 'test'])
    if (p.scripts[s])
      add(p.folder, `${p.folder} ${s}`, 'pnpm', ['--filter', p.name, s], {
        need: () => (has('pnpm') ? null : 'pnpm'),
        slow: s === 'test' || s === 'lint',
      });
const py = () => python();
const pyNeed = () =>
  py() ? null : 'a Python with Ruff and pytest; create worker/.venv as root AGENTS.md says';
add('worker', 'worker ruff', () => py(), ['-m', 'ruff', 'check', '.'], {
  cwd: 'worker',
  need: pyNeed,
});
add('worker', 'worker ruff format', () => py(), ['-m', 'ruff', 'format', '--check', '.'], {
  cwd: 'worker',
  need: pyNeed,
});
add('worker', 'worker pytest', () => py(), ['-m', 'pytest'], { cwd: 'worker', need: pyNeed });
// Against CI's throwaway database (scripts/localdb.mjs sets RLS_LOCAL_DB) it runs rls.test.ts alone:
// r2-bucket.test.ts needs the real bucket, and runs with test:rls through the tunnel (D-197).
const localDb = process.env.RLS_LOCAL_DB === '1';
add(
  'rls',
  'rls',
  'pnpm',
  localDb
    ? [
        '--filter',
        'api',
        'exec',
        // The api's test scripts pass this flag too. Without it Jest cannot load postgres.js 4,
        // which is an ES module only.
        'node',
        '--experimental-vm-modules',
        'node_modules/jest/bin/jest.js',
        'tests/integration/rls.test.ts',
        '--maxConcurrency=16',
      ]
    : ['--filter', 'api', 'test:rls'],
  {
    env: localDb ? { REQUIRE_SUPABASE: '1' } : {},
    gate: () => gate(['supabase/', 'apps/api/', ...SUITE_TOOLING]),
    need: () => {
      // The five settings rls.test.ts reads (D-164).
      const m = missingKeys([
        'SUPABASE_URL',
        'SUPABASE_PUBLISHABLE_KEY',
        'SUPABASE_SERVICE_ROLE_KEY',
        'API_DATABASE_URL',
        'DATABASE_URL',
      ]);
      if (!has('pnpm')) m.unshift('pnpm');
      return m.length ? m.join(', ') : null;
    },
  },
);
add(
  'worker-sql',
  'worker sql',
  () => py(),
  ['-m', 'pytest', 'tests/test_dev_sql.py', '--dev-sql'],
  {
    cwd: 'worker',
    gate: () => gate(['worker/', 'supabase/', ...SUITE_TOOLING]),
    need: () => pyNeed() ?? (missingKeys(['DATABASE_URL']).length ? 'DATABASE_URL' : null),
  },
);

const targets = new Set(checks.map((c) => c.target));
// `packages` is every workspace package, so CI names no package and misses no new one.
const list = [
  ...new Set(
    wanted.flatMap((t) =>
      t === 'all' ? [...targets] : t === 'packages' ? packages.map((p) => p.folder) : [t],
    ),
  ),
];
const unknown = list.filter((t) => !targets.has(t));
if (!list.length || unknown.length || !(Number.isInteger(jobs) && jobs > 0)) {
  console.log(
    `${unknown.length ? `unknown target: ${unknown.join(' ')}. ` : ''}usage: node scripts/verify.mjs <target...> [--base <ref>] [--slice <id>] [--strict] [--force] [--plan] [--jobs <n>]\ntargets: ${[...targets].join(' ')} packages all`,
  );
  process.exit(2);
}
const selected = checks.filter((c) => list.includes(c.target));

// Decide each check's fate before running any, so --plan and a real run agree.
const decide = (c) => {
  const g = c.gate?.();
  if (g?.skipped) return { result: 'skipped', note: g.skipped };
  if (g?.unavailable) return { result: 'unavailable', note: g.unavailable };
  const missing = c.need?.();
  if (missing) return { result: 'unavailable', note: `needs ${missing}` };
  return { result: 'run' };
};

if (flag('--plan')) {
  const runs = new Map();
  for (const c of selected) {
    const d = decide(c);
    console.log(`${c.name.padEnd(20)} ${d.result === 'run' ? 'runs' : `${d.result}: ${d.note}`}`);
    // A gated target counts as running when its gate opens, even if this machine lacks the
    // secret: the job that installs and runs it is where a missing secret should fail.
    const g = c.gate?.();
    runs.set(c.target, (runs.get(c.target) ?? false) || !g?.skipped);
  }
  if (process.env.GITHUB_OUTPUT)
    for (const [t, r] of runs)
      appendFileSync(process.env.GITHUB_OUTPUT, `${t.replace(/-/g, '_')}=${r}\n`);
  process.exit(0);
}

const logs = join(root, '.slices', slice || 'verify');
mkdirSync(logs, { recursive: true });
// Every fate is decided before the first check starts, since a gate runs git and a need may probe
// for Python, and both block.
const plan = selected.map((c) => ({ c, d: decide(c) }));
const execute = async ({ c, d }) => {
  if (d.result !== 'run') return { name: c.name, result: d.result, note: d.note, log: '' };
  const cmd = typeof c.cmd === 'function' ? c.cmd() : c.cmd;
  const r = await runCheck(cmd, c.args, join(root, c.cwd ?? ''), c.env);
  const out = `$ ${[cmd, ...c.args].join(' ')}\n${r.stdout}${r.stderr}${r.error ? `\n${r.error.message}` : ''}`;
  const log = join(logs, `${c.name.replace(/\s+/g, '-')}.log`);
  writeFileSync(log, out);
  if (ci) console.log(`::group::${c.name}\n${out}\n::endgroup::`);
  return {
    name: c.name,
    result: r.status === 0 ? 'passed' : 'failed',
    note: r.status === 0 ? '' : `exit ${r.status ?? r.signal}`,
    log: log.slice(root.length + 1),
  };
};
const results = new Map();
const pooled = [
  ...plan.filter((p) => !p.c.gate && p.c.slow),
  ...plan.filter((p) => !p.c.gate && !p.c.slow),
];
const takeNext = async () => {
  for (let p = pooled.shift(); p; p = pooled.shift()) results.set(p.c, await execute(p));
};
await Promise.all([
  ...plan.filter((p) => p.c.gate).map(async (p) => results.set(p.c, await execute(p))),
  ...Array.from({ length: jobs }, takeNext),
]);
const rows = selected.map((c) => results.get(c));

console.log('| Check | Result | Log |\n|---|---|---|');
for (const r of rows)
  console.log(`| ${r.name} | ${r.result}${r.note ? `: ${r.note}` : ''} | ${r.log} |`);
const failed = rows.filter((r) => r.result === 'failed' || (strict && r.result === 'unavailable'));
process.exit(failed.length ? 1 : 0);
