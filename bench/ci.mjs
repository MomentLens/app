#!/usr/bin/env node
// The cheap metrics, on every PR (D-188, D-196):
//
// - The JS bundle: `expo export` for Android, the size of the Hermes bytecode the app ships. CI
//   fails when it grows more than 10% over the newest committed `ci` result. Until the first one
//   is committed (the v1 baseline), it reports and passes. The same export must hold none of the
//   screen catalog's code or pictures (D-198).
// - API microbenchmarks (api-micro.mts): reported in the job summary, never a failure, because
//   GitHub's runners vary too much to gate on time.
//
//   node bench/ci.mjs            measure both, compare, print the summary
//   node bench/ci.mjs bundle     the bundle alone, or `api` for the microbenchmarks alone
//   node bench/ci.mjs --record   also write a `ci` result to bench/results/, for the baseline PR
//
// The bundle is the production app, not the bench variant: no APP_VARIANT, no EXPO_PUBLIC_*
// variable and no .env file, so the Mac and a runner bundle the same input. `--clear` matters:
// Expo writes EXPO_PUBLIC_ variables into the code when it transforms a file, and Metro's cache
// does not key on them, so a bench export earlier on the same machine would otherwise hand this one
// its transformed files, catalog included.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { change } from './report.mjs';
import { recordRun, ROOT } from './lib/result.mjs';
import { single } from './lib/stats.mjs';

const { values: args, positionals } = parseArgs({
  allowPositionals: true,
  options: { record: { type: 'boolean', default: false } },
});
const shell = process.platform === 'win32';
// With a shell, Node joins the arguments with spaces and quotes none, so a temp folder under a
// Windows profile such as C:\Users\First Last would split in two. cmd.exe takes double quotes.
const quote = (a) => (shell && /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '""')}"` : a);

function run(cmd, cmdArgs, opts = {}) {
  const r = spawnSync(cmd, cmdArgs.map(quote), {
    encoding: 'utf8',
    maxBuffer: 64e6,
    shell,
    ...opts,
  });
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${cmdArgs.join(' ')} failed (exit ${r.status}):\n${r.stdout}\n${r.stderr}`,
    );
  return r.stdout;
}

const filesUnder = (dir) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((d) => d.isFile())
    .map((d) => join(d.parentPath, d.name));

// What of the screen catalog an export holds: its marker string, the host its fixtures use, or one
// of its pictures, which Expo names by the MD5 of their bytes. Each marker must still be in the
// catalog's source, or the search would pass on a string nothing uses any more.
const CATALOG_MARKERS = {
  'session.ts': 'momentlens-screen-catalog-v1',
  'pictures.ts': 'catalog.invalid',
};
export function catalogIn(js, assets, mobile = join(ROOT, 'apps', 'mobile')) {
  for (const [file, marker] of Object.entries(CATALOG_MARKERS))
    if (!readFileSync(join(mobile, 'src/features/catalog', file), 'utf8').includes(marker))
      throw new Error(`"${marker}" is no longer in the catalog's ${file}, so this check is blind`);
  const pictures = filesUnder(join(mobile, 'assets', 'catalog'));
  if (!pictures.length) throw new Error('assets/catalog holds no picture, so this check is blind');
  const shipped = new Set(assets.map((file) => basename(file)));
  const code = js.map((file) => readFileSync(file));
  return [
    ...Object.values(CATALOG_MARKERS).filter((marker) =>
      code.some((bytes) => bytes.includes(marker)),
    ),
    ...pictures
      .filter((file) => shipped.has(createHash('md5').update(readFileSync(file)).digest('hex')))
      .map((file) => basename(file)),
  ];
}

export function measureBundle() {
  const out = mkdtempSync(join(tmpdir(), 'momentlens-bundle-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith('EXPO_PUBLIC_') && k !== 'APP_VARIANT' && k !== 'NODE_ENV',
    ),
  );
  try {
    run(
      'pnpm',
      [
        '--filter',
        'mobile',
        'exec',
        'expo',
        'export',
        '--platform',
        'android',
        '--output-dir',
        out,
        '--clear',
      ],
      {
        cwd: ROOT,
        env: { ...env, EXPO_NO_DOTENV: '1', CI: '1' },
      },
    );
    const js = filesUnder(join(out, '_expo', 'static', 'js', 'android'));
    if (!js.length) throw new Error('expo export wrote no Android bundle');
    const assets = existsSync(join(out, 'assets')) ? filesUnder(join(out, 'assets')) : [];
    const leaked = catalogIn(js, assets);
    if (leaked.length)
      throw new Error(
        `The release bundle under the real app id holds the screen catalog (D-198): ${leaked.join(', ')}`,
      );
    const size = (files) => files.reduce((sum, f) => sum + statSync(f).size, 0);
    return {
      js_bundle_android_bytes: single(size(js), { unit: 'bytes' }),
      bundle_assets_android_bytes: single(size(assets), { unit: 'bytes' }),
    };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export function measureApi() {
  const stdout = run('pnpm', ['--filter', 'api', 'exec', 'tsx', '../../bench/api-micro.mts'], {
    cwd: ROOT,
  });
  const line = stdout.trim().split('\n').at(-1);
  const metrics = {};
  for (const [name, m] of Object.entries(JSON.parse(line))) {
    metrics[`api_micro_${name}_p50_ms`] = {
      value: m.p50_ms,
      stat: 'p50',
      unit: 'ms',
      better: 'lower',
      samples: m.requests,
    };
    metrics[`api_micro_${name}_p95_ms`] = {
      value: m.p95_ms,
      stat: 'p95',
      unit: 'ms',
      better: 'lower',
      samples: m.requests,
    };
    metrics[`api_micro_${name}_rps`] = {
      value: m.requests_per_s,
      stat: 'single',
      unit: 'requests/s',
      better: 'higher',
      samples: m.requests,
    };
  }
  return metrics;
}

// The newest `ci` result that is committed and clean. Committed, because CI compares with what
// main holds, never with a file that only exists on one machine.
export function committedBaseline(root = ROOT) {
  const listed = run('git', ['ls-files', 'bench/results/*.json'], { cwd: root })
    .split('\n')
    .filter(Boolean);
  return (
    listed
      .map((f) => JSON.parse(readFileSync(join(root, f), 'utf8')))
      .filter((r) => r.kind === 'ci' && !r.dirty && r.metrics?.js_bundle_android_bytes)
      .sort((a, b) => a.finished_at.localeCompare(b.finished_at))
      .at(-1) ?? null
  );
}

// Whether the bundle check fails, and the line that says why.
export function bundleVerdict(base, headBytes) {
  if (!base)
    return {
      failed: false,
      line: 'No committed `ci` result yet, so the bundle is not compared. The v1 baseline PR adds one.',
    };
  const baseBytes = base.metrics.js_bundle_android_bytes.value;
  const c = change(baseBytes, headBytes, 'lower');
  const pct = `${(c.fraction * 100).toFixed(1)}%`;
  return c.flagged
    ? {
        failed: true,
        line: `The JS bundle grew ${pct} over commit ${base.commit.slice(0, 7)} (${baseBytes} to ${headBytes} bytes), more than the 10% D-196 allows.`,
      }
    : {
        failed: false,
        line: `The JS bundle changed ${pct} against commit ${base.commit.slice(0, 7)} (${baseBytes} to ${headBytes} bytes), inside the 10% D-196 allows.`,
      };
}

function summary(metrics, verdict, api) {
  const fmt = (v) => Number(v).toLocaleString('en');
  const rows = Object.entries(metrics).map(([n, m]) => `| ${n} | ${fmt(m.value)} | ${m.unit} |`);
  return [
    '## Bench: cheap metrics',
    '',
    ...(verdict ? [verdict.line, ''] : []),
    ...(api
      ? [
          'API microbenchmarks run on this runner with faked stores. They report and never fail (D-196).',
          '',
        ]
      : []),
    '| Metric | Value | Unit |',
    '|---|---:|---|',
    ...rows,
    '',
  ].join('\n');
}

async function main() {
  const only = positionals[0];
  if (positionals.length > 1 || (only && !['bundle', 'api'].includes(only)))
    throw new Error('Usage: node bench/ci.mjs [bundle|api] [--record]');
  // A committed result is compared metric by metric, so it always holds both parts.
  if (args.record && only) throw new Error('--record measures both parts. Drop the word after it.');
  let verdict = null;
  const measure = async () => {
    const metrics = {
      ...(only === 'api' ? {} : measureBundle()),
      ...(only === 'bundle' ? {} : measureApi()),
    };
    if (only !== 'api')
      verdict = bundleVerdict(committedBaseline(), metrics.js_bundle_android_bytes.value);
    return { metrics };
  };
  let metrics;
  if (args.record) {
    const { path, result } = await recordRun({
      kind: 'ci',
      // Every ci result shares this name, so the report compares them with each other.
      device: {
        name: 'ci',
        platform: `${platform()}-${arch()}`,
        cpu: cpus()[0]?.model ?? 'unknown',
      },
      tools: { pnpm: run('pnpm', ['--version']).trim() },
      measure,
    });
    metrics = result.metrics;
    console.log(`Recorded ${path}`);
  } else {
    metrics = (await measure()).metrics;
  }
  const text = summary(metrics, verdict, only !== 'bundle');
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  if (verdict?.failed) process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
