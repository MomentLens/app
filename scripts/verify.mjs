// The checks CI runs, runnable on any machine, so local verification and CI cannot drift (D-149).
//
//   node scripts/verify.mjs api mobile          lint, typecheck, test and build for those packages
//   node scripts/verify.mjs all --base origin/feat/s-12-schema --slice S-12
//   node scripts/verify.mjs --plan rls worker-sql --base origin/main
//   node scripts/verify.mjs --file apps/api/src/lib/keys.ts [--name "<test title>"] [--fix]
//
// --file runs only what those files touch: their lint, their package's types, and the tests that
// import them (verify-files.mjs). It is for the minutes while a change is being written. Its result
// is kept apart from the slice's, because it is not evidence that a package passes.
//
// Targets: docs, format, worker, rls, worker-sql, bench, e2e, any workspace package by folder name
// (api, mobile, shared-types), packages for all of those, or all. A target and a check's name, such
// as mobile:test or api:lint, names one check, and --except takes one out of a target. mobile's
// bundle check exports the release bundle and fails when it grew over 10% (D-196) or holds the
// screen catalog (D-198). bench runs bench/'s and loadtest/'s tests and the API microbenchmarks.
// Each check prints one row: passed, failed, skipped with its reason, or unavailable with what is missing, and how
// long it took. Full output goes to .slices/<slice>/, or .slices/verify/ without --slice, and CI
// prints it too. The rows go to summary.json there. --json prints that in place of the table: the
// result, then each check that did not pass with the end of its output, so an agent reads one
// answer rather than a table and then a log.
//
// --changed skips a check when no file that differs from --base can affect it (AFFECTS below). CI
// passes it on a pull request, and every push to main runs everything (D-204). --shard <i>/<n>
// runs one part of the app's tests, which CI splits over two machines.
//
// rls and worker-sql need a database: CI's throwaway one from scripts/localdb.mjs, or the dev
// project through the tunnel (hb §13.4). They run only when a path they test changed against --base
// (default origin/main): supabase/, apps/api/ or what pins and starts Bun for rls, worker/ or
// supabase/ for worker-sql, and this script, localdb.mjs or CI's workflow for both. --force runs them
// anyway. A database that does not answer makes them unavailable at once (database-answers.mjs).
//
// The server runs the API on Bun, so its tests and the RLS suite run with Bun's own runner as well as
// with Jest on Node (D-222). rls:runtimes then asks every GET route on both and compares the answers
// (bench/ab/runtimes.mjs); it needs the throwaway database.
//
// --strict counts an unavailable check as a failure; CI passes it, because there a missing
// secret or tool is a broken job, not a machine without it. --plan prints what would run.
//
// Checks run side by side, as many at once as the machine has cores, or --jobs <n>; --jobs 1 runs
// them one at a time. The test suites and the lint start first, because they take longest. rls and
// worker-sql wait on the dev project rather than the CPU, so they start at once and take no slot. The
// checks of one of these targets run in turn, because they share a database.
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
import { dirname, join, relative, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

import { hashFiles } from './gitstate.mjs';
import { fileChecks } from './verify-files.mjs';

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
// Targets are every word that is neither a flag nor the value after one of these.
const VALUED = ['--base', '--slice', '--jobs', '--except', '--shard', '--name'];
const words = argv.filter((a, i) => !a.startsWith('--') && !VALUED.includes(argv[i - 1]));
// With --file every word is a path, from here or from the repo root, so none is a target.
const files = flag('--file')
  ? words.map((w) => {
      const path = relative(root, resolvePath(w)).split('\\').join('/');
      return existsSync(join(root, path)) ? path : w.split('\\').join('/').replace(/^\.\//, '');
    })
  : [];
const wanted = files.length ? ['file'] : words;
const except = (option('--except') ?? '').split(',').filter(Boolean);
const shard = option('--shard');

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
const SCRIPTS = { api: ['lint', 'typecheck', 'test', 'test:bun', 'build'] };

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

// What is missing when nothing answers at the database a check reads, or null. Asked once for each
// address. `node` reads the root .env itself, so this script never holds the value.
const answers = new Map();
const databaseNeed = (key) => {
  if (!answers.has(key)) {
    const r = run('node', [
      '--env-file-if-exists=.env',
      join('scripts', 'database-answers.mjs'),
      key,
    ]);
    answers.set(
      key,
      r.status === 0
        ? null
        : `a database that answers at ${key} (${r.stdout.trim() || 'the check itself failed'}): start one with node scripts/localdb.mjs up, or open node scripts/server.mjs tunnel`,
    );
  }
  return answers.get(key);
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
  const committed = lines(run('git', ['diff', '--name-only', '--no-renames', `${base}...HEAD`]));
  if (committed === null)
    return (changedCache = { error: `git cannot compare with ${base}; fetch it first` });
  const local = [
    ...(lines(run('git', ['diff', '--name-only', '--no-renames', 'HEAD'])) ?? []),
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
const SUITE_TOOLING = [
  'scripts/verify.mjs',
  'scripts/localdb.mjs',
  'scripts/database-answers.mjs',
  // CI plants the database's bugs in the same job (scripts/mutate.mjs --base).
  'scripts/mutate.mjs',
  'scripts/mutations.mjs',
  '.github/workflows/ci.yml',
];
// A check that needs a database, gated on its paths. Returns a reason to skip, or null.
const gate = (prefixes) => {
  if (force) return null;
  const t = touches(prefixes);
  if (t.error) return { unavailable: t.error };
  return t.hit
    ? null
    : { skipped: `nothing under ${prefixes.join(' or ')} changed against ${base}` };
};

// What each check reads, for --changed: the checks a changed path can affect, by target or by
// target and check. A path that matches no line here runs every check, so a new folder, the
// lockfile, a root config file, a patch, scripts/ and CI's own workflow all do. docs and format
// read the whole repo and are never skipped. A test that starts reading a file outside its own
// folder needs that file here.
const AFFECTS = [
  [/^docs\/ARCHITECTURE\.md$/, ['worker']], // test_matching.py reads §6's thresholds
  [/\.md$/, []],
  [/^(docs|audits|tests|\.claude|\.codex|\.agents)\//, []],
  [/^apps\/mobile\/src\/features\/catalog\//, ['mobile', 'e2e']],
  [/^apps\/mobile\//, ['mobile']],
  [/^apps\/api\//, ['api', 'bench']],
  [/^packages\/shared-types\//, ['shared-types', 'api', 'mobile', 'bench', 'e2e']],
  [/^supabase\//, ['api']],
  [/^worker\//, ['worker', 'bench']],
  [/^bench\//, ['bench', 'e2e', 'mobile:bundle']],
  [/^loadtest\//, ['bench']],
  [/^e2e\//, ['e2e']],
];
// The files --changed compares, as the set of targets they affect, or null for all of them.
const affected = () => {
  const c = changed();
  if (c.error) return null;
  const out = new Set();
  for (const file of c.files) {
    const line = AFFECTS.find(([pattern]) => pattern.test(file));
    if (!line) return null;
    for (const target of line[1]) out.add(target);
  }
  return out;
};
const unaffected = (c) => {
  if (!flag('--changed') || force || c.gate || ['docs', 'format'].includes(c.target)) return null;
  const hit = affected();
  if (hit === null || hit.has(c.target) || hit.has(c.id)) return null;
  return { skipped: `no change against ${base} affects it` };
};

// Every check: a name, the target it belongs to, and how to run it. `need` returns what is
// missing to run it, or null.
const checks = [];
const add = (target, name, cmd, args, opts = {}) =>
  checks.push({
    target,
    name,
    id: `${target}:${name.split(' ').slice(1).join('-') || name}`,
    cmd,
    args,
    ...opts,
  });

add('docs', 'docs check', 'node', ['scripts/doc.mjs', 'check']);
add('docs', 'docs tests', 'node', ['--test', 'scripts/*.test.mjs', 'scripts/hooks/*.test.mjs']);
const pnpmNeed = () => (has('pnpm') ? null : 'pnpm');
add('bench', 'bench tests', 'node', [
  '--test',
  'bench/*.test.mjs',
  'bench/lib/*.test.mjs',
  'loadtest/*.test.mjs',
]);
add('bench', 'bench api', 'node', ['bench/ci.mjs', 'api'], { need: pnpmNeed });
add('mobile', 'mobile bundle', 'node', ['bench/ci.mjs', 'bundle'], { need: pnpmNeed, slow: true });
add('e2e', 'e2e tests', 'node', ['--test', 'e2e/*.test.mjs']);
add('format', 'format', 'pnpm', ['format:check'], { need: pnpmNeed });
// In CI the Jest cache lives in the checkout, where the workflow saves it between runs, and the
// app's tests have the machine to themselves, so they use every core. jest.config.js holds them to
// two workers for a developer's machine.
const jestArgs = (folder) => [
  ...(ci ? [`--cacheDirectory=${join(root, '.slices', 'jest-cache')}`] : []),
  ...(folder === 'mobile' && ci ? ['--maxWorkers=100%'] : []),
  ...(folder === 'mobile' && shard ? [`--shard=${shard}`] : []),
];
for (const p of packages)
  for (const s of SCRIPTS[p.folder] ?? ['lint', 'typecheck', 'test'])
    if (p.scripts[s])
      add(
        p.folder,
        `${p.folder} ${s}`,
        'pnpm',
        ['--filter', p.name, s, ...(s === 'test' ? jestArgs(p.folder) : [])],
        { need: pnpmNeed, slow: s !== 'typecheck' && s !== 'build' },
      );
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
// Against CI's throwaway database (scripts/localdb.mjs sets RLS_LOCAL_DB) it runs rls.test.ts and
// database.test.ts, the one test of the image-serving query on a real Postgres:
// r2-bucket.test.ts needs the real bucket, and runs with test:rls through the tunnel (D-197).
const localDb = process.env.RLS_LOCAL_DB === '1';
const rls = {
  // database.test.ts reads the two logins under names of its own, and skips without them.
  env: localDb
    ? {
        REQUIRE_SUPABASE: '1',
        TEST_DATABASE_URL: process.env.API_DATABASE_URL,
        TEST_ADMIN_DATABASE_URL: process.env.DATABASE_URL,
      }
    : { REQUIRE_SUPABASE: '1' },
  // package.json pins Bun, and provision.sh holds the line that starts the API on it.
  gate: () =>
    gate([
      ...['supabase/', 'apps/api/', 'package.json', 'scripts/provision.sh', 'bench/ab/runtimes.'],
      ...SUITE_TOOLING,
    ]),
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
    return m.length
      ? m.join(', ')
      : (databaseNeed('API_DATABASE_URL') ?? databaseNeed('DATABASE_URL'));
  },
};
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
        'tests/integration/database.test.ts',
        '--maxConcurrency=16',
      ]
    : ['--filter', 'api', 'test:rls'],
  rls,
);
add(
  'rls',
  'rls bun',
  'pnpm',
  [
    ...['--filter', 'api', 'exec', 'bun', '--env-file=../../.env', 'test', '--max-concurrency=16'],
    'tests/integration/rls.test.ts',
    `tests/integration/${localDb ? 'database' : 'r2-bucket'}.test.ts`,
  ],
  rls,
);
add('rls', 'rls runtimes', 'node', ['bench/ab/runtimes.mjs'], {
  ...rls,
  need: () => (localDb ? rls.need() : 'the throwaway database (node scripts/localdb.mjs up)'),
});
add(
  'worker-sql',
  'worker sql',
  () => py(),
  [
    ...['-m', 'pytest', 'tests/test_dev_sql.py', '--dev-sql'],
    // The worker's own queries run with the rights its login has on the server (D-213).
    ...(localDb ? ['../infra/supabase/test_worker_role.py', '-p', 'worker_role_plugin'] : []),
  ],
  {
    cwd: 'worker',
    env: localDb ? { PYTHONPATH: join(root, 'infra', 'supabase') } : {},
    gate: () => gate(['worker/', 'supabase/', 'infra/supabase/', ...SUITE_TOOLING]),
    need: () =>
      pyNeed() ??
      (missingKeys(['DATABASE_URL']).length ? 'DATABASE_URL' : databaseNeed('DATABASE_URL')),
  },
);

// A test that runs this script on a file that test itself covers would start itself without end.
const depth = Number(process.env.VERIFY_DEPTH || 0);
if (depth >= 2) {
  console.log('STOPPED: a test started this script, which started itself again');
  process.exit(2);
}
process.env.VERIFY_DEPTH = String(depth + 1);
const absent = files.filter((f) => !existsSync(join(root, f)));
if (absent.length || (flag('--file') && !files.length)) {
  console.log(absent.length ? `no file at ${absent.join(', ')}` : '--file needs at least one path');
  process.exit(2);
}
if (files.length)
  checks.push(...fileChecks(root, files, { python, name: option('--name'), fix: flag('--fix') }));

const targets = new Set(checks.map((c) => c.target));
// `packages` is every workspace package, so CI names no package and misses no new one.
const list = [
  ...new Set(
    wanted.flatMap((t) =>
      t === 'all' ? [...targets] : t === 'packages' ? packages.map((p) => p.folder) : [t],
    ),
  ),
];
const known = (t) => targets.has(t) || checks.some((c) => c.id === t);
const unknown = [...list, ...except].filter((t) => !known(t));
if (
  !list.length ||
  unknown.length ||
  !(Number.isInteger(jobs) && jobs > 0) ||
  (shard !== null && !/^[1-9]\d*\/[1-9]\d*$/.test(shard))
) {
  console.log(
    `${unknown.length ? `unknown target: ${unknown.join(' ')}. ` : ''}usage: node scripts/verify.mjs <target...> | --file <path...> [--name <test>] [--fix] [--base <ref>] [--slice <id>] [--strict] [--changed] [--force] [--plan] [--json] [--jobs <n>] [--except <target,...>] [--shard <i>/<n>]\ntargets: ${[...targets].join(' ')} packages all, or one check: ${checks.map((c) => c.id).join(' ')}`,
  );
  process.exit(2);
}
const names = (list, c) => list.includes(c.target) || list.includes(c.id);
const selected = checks.filter((c) => names(list, c) && !names(except, c));

// Decide each check's fate before running any, so --plan and a real run agree.
const decide = (c) => {
  const g = c.gate?.() ?? unaffected(c);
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
    const g = c.gate?.() ?? unaffected(c);
    runs.set(c.target, (runs.get(c.target) ?? false) || !g?.skipped);
  }
  if (process.env.GITHUB_OUTPUT)
    for (const [t, r] of [...runs, ['any', [...runs.values()].some(Boolean)]])
      appendFileSync(process.env.GITHUB_OUTPUT, `${t.replace(/-/g, '_')}=${r}\n`);
  process.exit(0);
}

const logs = join(root, '.slices', files.length ? 'verify-file' : slice || 'verify');
mkdirSync(logs, { recursive: true });
// Every fate is decided before the first check starts, since a gate runs git and a need may probe
// for Python, and both block.
const plan = selected.map((c) => ({ c, d: decide(c) }));
const execute = async ({ c, d }) => {
  if (d.result !== 'run') return { name: c.name, result: d.result, note: d.note, log: '' };
  const cmd = typeof c.cmd === 'function' ? c.cmd() : c.cmd;
  const started = Date.now();
  const r = await runCheck(cmd, c.args, join(root, c.cwd ?? ''), c.env);
  const out = `$ ${[cmd, ...c.args].join(' ')}\n${r.stdout}${r.stderr}${r.error ? `\n${r.error.message}` : ''}`;
  // A file name on Windows holds no colon.
  const log = join(logs, `${c.name.replace(/[\s:]+/g, '-')}.log`);
  writeFileSync(log, out);
  if (ci) console.log(`::group::${c.name}\n${out}\n::endgroup::`);
  const idle = r.status === 0 && c.ran && !c.ran(`${r.stdout}\n${r.stderr}`);
  const ok = r.status === 0 && !idle;
  return {
    name: c.name,
    result: ok ? 'passed' : 'failed',
    note: ok ? (c.note ?? '') : idle ? 'no test has that name' : `exit ${r.status ?? r.signal}`,
    seconds: (Date.now() - started) / 1000,
    log: log.slice(root.length + 1),
  };
};
// The content of each changed file, so scripts/slice.mjs can tell whether this run covered a commit.
const covered = changed().error ? null : hashFiles(root, changed().files);
const results = new Map();
const pooled = [
  ...plan.filter((p) => !p.c.gate && p.c.slow),
  ...plan.filter((p) => !p.c.gate && !p.c.slow),
];
const takeNext = async () => {
  for (let p = pooled.shift(); p; p = pooled.shift()) results.set(p.c, await execute(p));
};
await Promise.all([
  ...[
    ...Map.groupBy(
      plan.filter((p) => p.c.gate),
      (p) => p.c.target,
    ).values(),
  ].map(async (group) => {
    for (const p of group) results.set(p.c, await execute(p));
  }),
  ...Array.from({ length: jobs }, takeNext),
]);
const rows = selected.map((c) => results.get(c));

const failed = rows.filter((r) => r.result === 'failed' || (strict && r.result === 'unavailable'));
// The last lines of a log, with colour codes and blank lines out. Test runners end on their summary
// and put the failure just above it.
const tail = (log, lines = 30) =>
  readFileSync(join(root, log), 'utf8')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .split('\n')
    .filter((l) => l.trim())
    .slice(-lines)
    .map((l) => l.slice(0, 300));
const report = {
  ok: failed.length === 0,
  passed: rows.filter((r) => r.result === 'passed').map((r) => r.name),
  other: rows
    .filter((r) => r.result !== 'passed')
    .map((r) => ({
      check: r.name,
      result: r.result,
      note: r.note,
      ...(r.result === 'failed' ? { log: r.log, tail: tail(r.log) } : {}),
    })),
};
writeFileSync(
  join(logs, 'summary.json'),
  `${JSON.stringify({ ...report, base, files: covered, rows }, null, 2)}\n`,
);
if (flag('--json')) {
  console.log(JSON.stringify(report, null, 1));
  process.exit(failed.length ? 1 : 0);
}

console.log('| Check | Result | Time | Log |\n|---|---|---:|---|');
for (const r of rows)
  console.log(
    `| ${r.name} | ${r.result}${r.note ? `: ${r.note}` : ''} | ${r.seconds === undefined ? '' : `${r.seconds.toFixed(1)} s`} | ${r.log} |`,
  );
// CI has printed each log in full already.
if (!ci)
  for (const r of failed.filter((f) => f.log))
    console.log(`\n--- ${r.name}, the end of ${r.log}\n${tail(r.log).join('\n')}`);
process.exit(failed.length ? 1 : 0);
