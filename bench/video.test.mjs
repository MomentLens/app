// The video spike's guards and its rule for a winner (S-68 card, negative tests). `node --test`.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildResult } from './lib/result.mjs';
import { single } from './lib/stats.mjs';
import {
  assertDevice,
  assertListed,
  clipBox,
  pickProvider,
  readClips,
  runMetrics,
  spikeKey,
} from './video.mjs';

const RESULT_MODULE = fileURLToPath(new URL('./lib/result.mjs', import.meta.url));

const gpuRun = {
  asked: 'gpu',
  encoder: 'hevc_nvenc',
  providers: { detector: 'CUDAExecutionProvider', recognizer: 'CUDAExecutionProvider' },
  stages: { download_s: 1, analyse_s: 10, render_s: 5, upload_s: 2, total_s: 18 },
  files: 2,
};

describe('a clip has to be in clips.sha256', () => {
  it('refuses a clip whose hash is not listed', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'video-')), 'clip.mp4');
    writeFileSync(path, 'not a listed clip');
    assert.throws(() => assertListed(path), /not in bench\/video\/clips\.sha256/);
  });

  it('accepts a listed one, and reads the committed list', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'video-')), 'clip.mp4');
    writeFileSync(path, 'abc');
    const digest = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    assert.equal(assertListed(path, new Map([[digest, 'a']])).name, 'a');
    for (const name of readClips().values()) assert.equal(clipBox(name).length, 4);
    assert.throws(() => clipBox('nobody'), /no face box/);
  });
});

describe('a GPU run that used the CPU fails', () => {
  it('accepts NVENC with CUDA', () => assert.equal(assertDevice(gpuRun), gpuRun));

  it('refuses a CPU encoder', () => {
    assert.throws(() => assertDevice({ ...gpuRun, encoder: 'libx265' }), /encoded with libx265/);
  });

  it('refuses either model on the CPU provider, or a provider nobody reported', () => {
    for (const name of ['detector', 'recognizer'])
      assert.throws(
        () =>
          assertDevice({
            ...gpuRun,
            providers: { ...gpuRun.providers, [name]: 'CPUExecutionProvider' },
          }),
        new RegExp(`${name} ran on CPUExecutionProvider`),
      );
    assert.throws(() => assertDevice({ ...gpuRun, providers: {} }), /detector ran on undefined/);
  });

  it('leaves a run that asked for the CPU alone', () => {
    const cpu = { ...gpuRun, asked: 'cpu', encoder: 'libx265', providers: {} };
    assert.equal(assertDevice(cpu), cpu);
  });
});

describe('a video result', () => {
  const base = {
    kind: 'video',
    device: { name: 'Modal L4' },
    git: { commit: 'a'.repeat(40), dirty: false, dirtyFiles: [] },
    metrics: { video_cold_s: single(40, { unit: 's' }) },
    startedAt: new Date('2027-01-03T10:00:00Z'),
    finishedAt: new Date('2027-01-03T10:05:00Z'),
  };

  it('keeps its runs and its cost', () => {
    const result = buildResult({
      ...base,
      video: { runs: [gpuRun] },
      cost: { usd_per_clip: 0.02 },
    });
    assert.equal(result.video.runs.length, 1);
    assert.equal(result.cost.usd_per_clip, 0.02);
  });

  it('refuses a presigned link or a token inside them', () => {
    const link = 'https://x.r2.cloudflarestorage.com/spike/s-68/a.mp4?X-Amz-Signature=abc';
    const jwt = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln';
    assert.throws(() => buildResult({ ...base, video: { runs: [{ source: link }] } }), /a URL/);
    assert.throws(() => buildResult({ ...base, cost: { account: jwt } }), /a JWT/);
  });

  it('refuses a Google or Modal token, which holds no URL', () => {
    for (const token of [
      'ya29.a0AfB_byExample',
      '1//0gExampleRefresh',
      'ak-Ab12Cd34Ef56Gh78',
      'as-Ab12Cd34Ef56Gh78',
    ])
      assert.throws(
        () => buildResult({ ...base, video: { runs: [{ error: `login ${token}` }] } }),
        /a cloud token/,
      );
  });

  it('writes nothing when the run is stopped', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'video-'));
    const git = (...args) => execFileSync('git', args, { cwd });
    git('init', '-q');
    git(
      '-c',
      'user.name=B',
      '-c',
      'user.email=b@example.test',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'i',
    );
    const dir = join(cwd, 'out');
    const script = `
      import { recordRun } from ${JSON.stringify(RESULT_MODULE)};
      await recordRun({ kind: 'video', device: { name: 'Modal L4' },
        cwd: ${JSON.stringify(cwd)}, dir: ${JSON.stringify(dir)}, log: () => {},
        measure: async () => { console.log('measuring'); await new Promise((r) => setTimeout(r, 10000)); } });`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { cwd });
    await once(child.stdout, 'data');
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 143);
    assert.throws(() => readdirSync(dir), /ENOENT/);
  });
});

describe("D-228's rule for the provider", () => {
  const modal = { cold_s: 60, warm_s: 30, burst_s: 110, usd_per_clip: 0.03 };

  it('takes the lower total of the three medians', () => {
    const colab = { cold_s: 200, warm_s: 20, burst_s: 300, usd_per_clip: 0.01 };
    assert.equal(pickProvider({ modal, colab }).winner, 'modal');
  });

  it('takes the cheaper one within 10%', () => {
    const colab = { cold_s: 70, warm_s: 30, burst_s: 115, usd_per_clip: 0.01 };
    assert.equal(pickProvider({ modal, colab }).winner, 'colab');
  });

  it('never picks one that is out, and names nobody when a number is missing', () => {
    const colab = { ...modal, warm_s: 1, out: 'the login did not last' };
    assert.equal(pickProvider({ modal, colab }).winner, 'modal');
    assert.equal(pickProvider({ modal, colab: { ...modal, burst_s: null } }).winner, null);
  });
});

it('takes the median of each stage, in seconds', () => {
  const m = runMetrics(
    'warm',
    [18, 20, 30].map((total_s) => ({ ...gpuRun, stages: { ...gpuRun.stages, total_s } })),
  );
  assert.equal(m.video_warm_total_s.value, 20);
  assert.equal(m.video_warm_total_s.samples, 3);
  assert.equal(m.video_warm_render_s.unit, 's');
});

it('puts every object under the spike folder, where no product key goes', () => {
  assert.match(spikeKey('a1', 'public.mp4'), /^spike\/s-68\/a1\/public\.mp4$/);
  assert.throws(() => spikeKey('../x', 'public.mp4'), /key/);
});
