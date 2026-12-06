// The result writer's guards (S-32 card, negative tests). Run with `node --test`.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildResult, findSecret, gitState, recordRun } from './result.mjs';
import { single } from './stats.mjs';

const RESULT_MODULE = fileURLToPath(new URL('./result.mjs', import.meta.url));

// A git repository with one commit, so the writer has a commit and a tree to compare.
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'bench-result-'));
  const run = (...args) => execFileSync('git', args, { cwd: dir });
  run('init', '-q');
  run('config', 'user.email', 'bench@example.test');
  run('config', 'user.name', 'Bench');
  writeFileSync(join(dir, 'app.txt'), 'v1\n');
  run('add', '.');
  run('commit', '-q', '-m', 'init');
  return dir;
}

const base = {
  kind: 'app-android',
  device: { name: 'Pixel 7 Pro' },
  git: { commit: 'a'.repeat(40), dirty: false, dirtyFiles: [] },
  metrics: { cold_start_ms: single(812, { unit: 'ms' }) },
  startedAt: new Date('2026-12-06T10:00:00Z'),
  finishedAt: new Date('2026-12-06T10:05:00Z'),
};

const PRESIGNED =
  'https://momentlens-dev-apac.0123.r2.cloudflarestorage.com/media/a.webp?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=abc123';
const JWT =
  'eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMiLCJyb2xlIjoiYXV0aGVudGljYXRlZCJ9.c2lnbmF0dXJl';

describe('the result writer refuses anything that opens a photo', () => {
  it('rejects a URL', () => {
    assert.throws(
      () => buildResult({ ...base, notes: ['tile came from https://api.momentlens.me/x'] }),
      /result\.notes\[0\] holds a URL/,
    );
  });

  it('rejects a JWT', () => {
    assert.throws(
      () => buildResult({ ...base, conditions: { account: JWT } }),
      /result\.conditions\.account holds a JWT/,
    );
  });

  it('rejects an X-Amz-Signature value without a scheme', () => {
    assert.throws(
      () =>
        buildResult({ ...base, device: { name: 'Pixel', extra: 'a.webp?X-Amz-Signature=abc' } }),
      /holds an R2 signature/,
    );
  });

  it('rejects one in a key, deep in the metrics', () => {
    const metrics = { cold_start_ms: { ...single(1, { unit: 'ms' }), by: { [PRESIGNED]: 1 } } };
    assert.throws(() => buildResult({ ...base, metrics }), /key holds a URL/);
  });

  it('accepts numbers, ids and plain names', () => {
    const result = buildResult({
      ...base,
      conditions: { event_id: '550b897f-0fdf-42b7-be99-3f578205860c', host: 'api.momentlens.me' },
    });
    assert.equal(findSecret(result), null);
    assert.equal(result.video, null);
    assert.equal(result.cost, null);
  });

  it('writes nothing when the result holds a secret', async () => {
    const cwd = repo();
    const dir = join(cwd, 'out');
    await assert.rejects(
      recordRun({
        kind: 'server',
        device: { name: 'dev server' },
        cwd,
        dir,
        log: () => {},
        measure: async () => ({
          metrics: { p95_ms: single(120, { unit: 'ms' }) },
          notes: [PRESIGNED],
        }),
      }),
      /Refusing to write/,
    );
    assert.throws(() => readdirSync(dir), /ENOENT/);
  });
});

describe('the result writer and an interrupted run', () => {
  it('writes nothing when the measurement fails', async () => {
    const cwd = repo();
    const dir = join(cwd, 'out');
    await assert.rejects(
      recordRun({
        kind: 'app-android',
        device: { name: 'Pixel 7 Pro' },
        cwd,
        dir,
        log: () => {},
        measure: async () => {
          throw new Error('adb lost the phone');
        },
      }),
      /adb lost the phone/,
    );
    assert.throws(() => readdirSync(dir), /ENOENT/);
  });

  it('writes nothing when the run is stopped with Ctrl-C', async () => {
    const cwd = repo();
    const dir = join(cwd, 'out');
    const script = `
      import { recordRun } from ${JSON.stringify(RESULT_MODULE)};
      await recordRun({
        kind: 'app-android', device: { name: 'Pixel 7 Pro' },
        cwd: ${JSON.stringify(cwd)}, dir: ${JSON.stringify(dir)}, log: () => {},
        measure: async () => {
          console.log('measuring');
          await new Promise((resolve) => setTimeout(resolve, 10000));
          return { metrics: { cold_start_ms: { value: 1, unit: 'ms', samples: 1, better: 'lower' } } };
        },
      });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd });
    child.stdout.setEncoding('utf8');
    await new Promise((resolve) =>
      child.stdout.on('data', (d) => d.includes('measuring') && resolve()),
    );
    child.kill('SIGINT');
    const [code] = await once(child, 'exit');
    assert.equal(code, 130);
    assert.throws(() => readdirSync(dir), /ENOENT/);
  });

  it('writes the file once the run completes', async () => {
    const cwd = repo();
    const dir = join(cwd, 'out');
    const { path, result } = await recordRun({
      kind: 'app-android',
      device: { name: 'Pixel 7 Pro' },
      cwd,
      dir,
      log: () => {},
      measure: async () => ({ metrics: { cold_start_ms: single(800, { unit: 'ms' }) } }),
    });
    assert.deepEqual(readdirSync(dir), [path.slice(dir.length + 1)]);
    assert.match(path, /-app-android-pixel-7-pro\.json$/);
    assert.equal(JSON.parse(readFileSync(path, 'utf8')).commit, result.commit);
  });
});

describe('the result writer and a dirty tree', () => {
  it('flags a changed tracked file and names it', async () => {
    const cwd = repo();
    writeFileSync(join(cwd, 'app.txt'), 'v2\n');
    const warnings = [];
    const { result } = await recordRun({
      kind: 'app-android',
      device: { name: 'Pixel 7 Pro' },
      cwd,
      dir: join(cwd, 'bench', 'results'),
      log: (line) => warnings.push(line),
      measure: async () => ({ metrics: { cold_start_ms: single(800, { unit: 'ms' }) } }),
    });
    assert.equal(result.dirty, true);
    assert.deepEqual(result.dirty_files, ['app.txt']);
    assert.match(warnings.join('\n'), /uncommitted changes/);
  });

  it('flags a new untracked file', () => {
    const cwd = repo();
    writeFileSync(join(cwd, 'flow.yaml'), 'appId: x\n');
    assert.deepEqual(gitState(cwd), {
      commit: gitState(cwd).commit,
      dirty: true,
      dirtyFiles: ['flow.yaml'],
    });
  });

  it('a clean tree is not dirty', () => {
    assert.equal(gitState(repo()).dirty, false);
  });
});
