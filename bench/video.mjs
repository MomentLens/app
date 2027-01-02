#!/usr/bin/env node
// S-68's video spike: blurring a 60 s clip on Modal, on Colab and on the dev server, and sending
// one from a phone (D-193, D-194, D-228). Each step records one result of kind `video`.
//
//   node bench/video.mjs modal|colab|server|track|put --clip <file> [--plan cold,warm,...] [--repeat 5]
//   node bench/video.mjs score <modal result> <colab result>
//   node bench/video.mjs clean
//
// A clip has to be in video/clips.sha256. The step cuts it to what the app will send: upright,
// 1080p, 30 frames a second, repeated up to 60 s. Every object goes under spike/s-68/ in the dev
// bucket, where no product key goes (invariant 12), and its key is written to
// .runs/video/keys-<pid>.txt before it is made. A step deletes its own objects when it ends, and `clean`
// deletes whatever stopped steps left, so run it when no step is running.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { cpuCredits } from './lib/azure.mjs';
import { recordRun, ROOT } from './lib/result.mjs';
import { metric, single } from './lib/stats.mjs';
import { phoneNetwork, phoneRelay, putOnce } from './video/put.mjs';

const HERE = join(ROOT, 'bench', 'video');
const RUNS = join(ROOT, 'bench', '.runs', 'video');
// One list per process, so a step never deletes what another running step still needs.
const KEYS = join(RUNS, `keys-${process.pid}.txt`);
const PREFIX = 'spike/s-68/';
const CLIP_S = 60;
// The cloud GPU's type, which video/modal_app.py reads too. Each type is its own Modal app.
const GPU = process.env.S68_GPU ?? 'L4';
// D-228: nearer than this, the cheaper provider wins.
const TIE = 0.1;
const MODEL_FILES = {
  buffalo_l: ['det_10g.onnx', 'w600k_r50.onnx'],
  s86: ['det_500m.onnx', 'edgeface_base.onnx'],
};

export function readClips(path = join(HERE, 'clips.sha256')) {
  const lines = readFileSync(path, 'utf8').split('\n');
  return new Map(
    lines.filter((l) => l.trim() && !l.startsWith('#')).map((l) => l.trim().split(/\s+/, 2)),
  );
}

export function clipBox(name, path = join(HERE, 'clips.sha256')) {
  const line = readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim().split(/\s+/))
    .find((l) => l[1] === name);
  const box = line?.[2]?.split(',').map(Number) ?? [];
  if (box.length !== 4 || !box.every((v) => v >= 0 && v <= 1))
    throw new Error(`${name} has no face box in bench/video/clips.sha256`);
  return box;
}

export function assertListed(path, clips = readClips()) {
  const digest = createHash('sha256').update(readFileSync(path)).digest('hex');
  const name = clips.get(digest);
  if (!name)
    throw new Error(`${path} is not in bench/video/clips.sha256, so nobody could repeat this run.`);
  return { name, digest };
}

// NVENC and CUDA can both give way to the CPU without an error, and the time would then be wrong.
export function assertDevice(run) {
  if (run.asked !== 'gpu') return run;
  if (run.encoder !== 'hevc_nvenc')
    throw new Error(`A GPU was asked for, and the clip was encoded with ${run.encoder}.`);
  for (const part of ['detector', 'recognizer'])
    if (run.providers?.[part] !== 'CUDAExecutionProvider')
      throw new Error(`A GPU was asked for, and the ${part} ran on ${run.providers?.[part]}.`);
  return run;
}

// D-228: the lowest total of the three medians wins, and within 10% the cheaper clip does.
export function pickProvider(providers) {
  const timings = ['cold_s', 'warm_s', 'burst_s'];
  const inside = Object.entries(providers).filter(([, p]) => !p.out);
  const missing = inside.filter(
    ([, p]) => ![...timings, 'usd_per_clip'].every((k) => Number.isFinite(p[k])),
  );
  if (missing.length)
    return { winner: null, why: `${missing.map(([n]) => n).join(', ')} has a number missing` };
  const ranked = inside
    .map(([name, p]) => ({ name, total: timings.reduce((s, k) => s + p[k], 0), ...p }))
    .sort((a, b) => a.total - b.total);
  if (!ranked.length) return { winner: null, why: 'every provider is out' };
  const near = ranked.filter((p) => p.total <= ranked[0].total * (1 + TIE));
  if (near.length === 1)
    return { winner: ranked[0].name, why: `lowest total, ${ranked[0].total.toFixed(1)} s` };
  const cheapest = near.sort((a, b) => a.usd_per_clip - b.usd_per_clip)[0];
  return { winner: cheapest.name, why: 'within 10% of the lowest total, and cheaper per clip' };
}

export function runMetrics(name, runs) {
  const out = {};
  for (const stage of Object.keys(runs[0].stages)) {
    const values = runs.map((r) => r.stages[stage]).filter(Number.isFinite);
    if (values.length) out[`video_${name}_${stage}`] = metric(values, { unit: 's', stat: 'p50' });
  }
  return out;
}

export function spikeKey(run, name) {
  const key = `${PREFIX}${run}/${name}`;
  if (!/^spike\/s-68\/[a-z0-9]+\/[a-z0-9_]+\.[a-z0-9]+$/.test(key))
    throw new Error(`${key} is not a key this spike may write`);
  return key;
}

// --- R2: links out, objects deleted after ---

function r2() {
  process.loadEnvFile(join(ROOT, '.env'));
  const need = createRequire(join(ROOT, 'apps', 'api', 'package.json'));
  const s3 = need('@aws-sdk/client-s3');
  const { getSignedUrl } = need('@aws-sdk/s3-request-presigner');
  const { R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET: Bucket } = process.env;
  if (Bucket !== 'momentlens-dev-apac') throw new Error('R2_BUCKET is not the dev bucket.');
  const client = new s3.S3Client({
    region: 'auto',
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
    requestChecksumCalculation: 'WHEN_REQUIRED',
  });
  const sign = (command, expiresIn) => getSignedUrl(client, command, { expiresIn });
  const note = (key) => {
    mkdirSync(RUNS, { recursive: true });
    appendFileSync(KEYS, `${key}\n`);
    return key;
  };
  return {
    // Two hours, because five clips wait in turn behind one GPU. The phone's links live for the
    // product's 15 minutes (arch §3).
    get: (Key) => sign(new s3.GetObjectCommand({ Bucket, Key }), 7200),
    put: (Key, seconds = 7200) =>
      sign(new s3.PutObjectCommand({ Bucket, Key: note(Key) }), seconds),
    upload: (Key, file) =>
      client.send(new s3.PutObjectCommand({ Bucket, Key: note(Key), Body: readFileSync(file) })),
    size: async (Key) =>
      (await client.send(new s3.HeadObjectCommand({ Bucket, Key }))).ContentLength,
    clean: async (lists = [KEYS]) => {
      let count = 0;
      for (const list of lists.filter((l) => existsSync(l))) {
        for (const Key of new Set(readFileSync(list, 'utf8').split('\n').filter(Boolean))) {
          if (!Key.startsWith(PREFIX)) throw new Error(`${Key} is outside ${PREFIX}`);
          await client.send(new s3.DeleteObjectCommand({ Bucket, Key }));
          count += 1;
        }
        rmSync(list);
      }
      return count;
    },
  };
}

// The clip as the app will send it. HEVC at 17 Mbit/s, about what a Pixel records at 1080p.
function prepare(path, seconds = CLIP_S) {
  const { name, digest } = assertListed(path);
  mkdirSync(RUNS, { recursive: true });
  const out = join(RUNS, `${name}-${seconds}s.mp4`);
  if (!existsSync(out)) {
    const partial = join(RUNS, `.${name}-${seconds}s.mp4`);
    const probe = ['-v', 'error', '-select_streams', 'v:0', '-show_entries'];
    const [w, h] = execFileSync('ffprobe', [
      ...probe,
      'stream=width,height',
      '-of',
      'csv=p=0',
      path,
    ])
      .toString()
      .trim()
      .split(',')
      .map(Number);
    const fit = "scale='if(gt(iw,ih),min(1920,iw),-2)':'if(gt(iw,ih),-2,min(1920,ih))'";
    const input = ['-v', 'error', '-y', '-stream_loop', '-1', '-i', path, '-t', String(seconds)];
    const video = ['-vf', `fps=30,${fit}`, '-c:v', 'hevc_videotoolbox', '-b:v', '17M'];
    const maps = ['-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-c:a', 'aac'];
    console.error(`Preparing ${name}: ${w}x${h} to 1080p, ${seconds} s`);
    execFileSync('ffmpeg', [...input, ...maps, ...video, '-tag:v', 'hvc1', partial]);
    renameSync(partial, out);
  }
  return { name, digest, seconds, path: out, bytes: statSync(out).size };
}

const outputNames = (subjects) => [
  ...['public', ...Array.from({ length: subjects }, (_, i) => `subject${i + 1}`)].flatMap((n) => [
    `${n}.mp4`,
    `${n}.webp`,
  ]),
  'tracks.npz',
];

// One clip's work, with its own links. Every attempt writes under its own folder.
async function makeTask(store, source, { subjects = 1, models = 's86', ...rest } = {}) {
  const run = randomBytes(6).toString('hex');
  const names = outputNames(subjects);
  const links = await Promise.all(names.map((n) => store.put(spikeKey(run, n))));
  const outputs = Object.fromEntries(names.map((n, i) => [n, links[i]]));
  return { source, outputs, subjects, models, device: 'gpu', every: 1, ...rest };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A child's stdout, with `input` on its stdin. Its stderr goes to the terminal.
async function pipe(command, args, input, options = {}) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'inherit'], ...options });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stdin.end(input);
  const code = await new Promise((done) => child.on('close', done));
  if (code !== 0) throw new Error(`${command} ${args[0]} stopped with code ${code}`);
  return out;
}

const lastJson = (out) => JSON.parse(out.trim().split('\n').at(-1));

// Each scenario's raw runs also land here at once, so a stopped step loses nothing measured.
function keepRaw(step, scenario, runs) {
  const line = { at: new Date().toISOString(), step, scenario, runs };
  appendFileSync(join(RUNS, 'raw.jsonl'), `${JSON.stringify(line)}\n`);
}

function checked(runs) {
  const failed = runs.filter((r) => r.failed);
  if (failed.length)
    throw new Error(`${failed.length} of ${runs.length} clips failed: ${failed[0].failed}`);
  return runs.map(assertDevice);
}

// --- Modal ---

const { S68_REGION: REGION, S68_ROUTE: ROUTE } = process.env;
// As modal_app.py names it.
const MODAL_APP = [
  `momentlens-s68-${GPU.toLowerCase()}`,
  ...(REGION ? [`in-${REGION}`] : []),
  ...(ROUTE ? [`via-${ROUTE}`] : []),
].join('-');

const modalPython = join(homedir(), '.local', 'share', 'uv', 'tools', 'modal', 'bin', 'python');
const modal = (request) =>
  pipe(modalPython, [join(HERE, 'modal_app.py')], JSON.stringify(request)).then(lastJson);

function modalContainers() {
  const r = spawnSync('modal', ['container', 'list', '--json'], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('modal container list failed');
  return JSON.parse(r.stdout).filter((c) =>
    JSON.stringify(c).includes(`"${MODAL_APP}"`),
  ).length;
}

async function modalIdle() {
  for (let i = 0; i < 60; i += 1) {
    if (!modalContainers()) return;
    await sleep(5000);
  }
  throw new Error('Modal still has a container running after 5 minutes');
}

async function stepModal({ store, clip, source, plan, repeat }) {
  const scenarios = {};
  const metrics = {};
  const keep = (name, runs) => {
    keepRaw('modal', name, runs);
    scenarios[name] = [...(scenarios[name] ?? []), ...checked(runs)];
  };
  const task = (options) => makeTask(store, source, options);
  const whole = (name, values) => {
    metrics[`video_${name}_s`] = metric(values, { unit: 's', stat: 'p50' });
  };
  if (plan.includes('cold')) {
    for (let i = 0; i < repeat; i += 1) {
      await modalIdle();
      keep('cold', await modal({ tasks: [await task()] }));
    }
    const cold = scenarios.cold;
    whole(
      'cold',
      cold.map((r) => r.request_s),
    );
    // Everything before the clip's own work: waiting for a GPU, the container and the models.
    whole(
      'cold_ready',
      cold.map((r) => r.request_s - r.stages.total_s),
    );
  }
  if (plan.includes('warm')) {
    keep('warm_up', await modal({ tasks: [await task()] }));
    for (let i = 0; i < repeat; i += 1) keep('warm', await modal({ tasks: [await task()] }));
    whole(
      'warm',
      scenarios.warm.map((r) => r.request_s),
    );
  }
  if (plan.includes('matrix'))
    for (const models of ['s86', 'buffalo_l'])
      for (const subjects of [0, 1, 2]) {
        const name = `${models}_${subjects}`;
        keep(name, await modal({ tasks: [await task({ models, subjects })] }));
      }
  for (const [name, cls] of [
    ['burst', 'Five'],
    ['burst_one_gpu', 'One'],
  ]) {
    if (!plan.includes(name)) continue;
    const times = [];
    // One GPU takes five clips in turn, so its time is five warm runs. Once is enough.
    for (let i = 0; i < (name === 'burst' ? Math.min(3, repeat) : 1); i += 1) {
      await modalIdle();
      const tasks = await Promise.all(Array.from({ length: 5 }, () => task()));
      const runs = await modal({ cls, tasks });
      keep(name, runs);
      times.push(Math.max(...runs.map((r) => r.request_s)));
    }
    whole(name, times);
  }
  for (const [name, runs] of Object.entries(scenarios))
    if (name !== 'warm_up') Object.assign(metrics, runMetrics(name, runs));
  let sweep;
  if (plan.includes('sweep')) [sweep] = await modal({ method: 'sweep', tasks: [{ source }] });
  return {
    metrics,
    video: { clip: describe(clip), scenarios, encoder_sweep: sweep?.rows ?? null },
    tools: { modal: execFileSync('modal', ['--version']).toString().trim() },
  };
}

// SAM 2 following one box for the whole clip (S-74).
async function stepTrack({ clip, source }) {
  const request = JSON.stringify({ source, box: clipBox(clip.name) });
  const runs = lastJson(await pipe(modalPython, [join(HERE, 'sam2_speed.py')], request));
  keepRaw('track', 'sam2', runs);
  const metrics = {};
  for (const r of runs) {
    const name = `video_${r.model.replace(/[^a-z0-9]+/g, '_')}`;
    metrics[`${name}_fps`] = single(r.fps, { unit: 'frames/s', better: 'higher' });
    metrics[`${name}_total_s`] = single(r.stages.total_s, { unit: 's' });
  }
  return { metrics, video: { clip: describe(clip), trackers: runs } };
}

// --- Colab ---

const colab = (...args) => ['--config', join(RUNS, 'colab-sessions.json'), ...args];

// The Colab sessions this run started, by name. Nobody else's is ever stopped: a person may have a
// notebook open on the same account.
const colabOurs = new Set();

function colabName() {
  const name = `s68-${randomBytes(3).toString('hex')}`;
  colabOurs.add(name);
  return name;
}

// Ends them and asks Colab until it lists none of them. A stop can fail on the network, and a
// session nobody stopped goes on spending units.
async function colabRelease() {
  for (let i = 0; i < 10; i += 1) {
    const list = spawnSync('colab', colab('sessions'), { encoding: 'utf8' });
    const left = [...colabOurs].filter((name) => list.stdout.includes(`[${name}]`));
    if (list.status === 0 && !left.length) return colabOurs.clear();
    for (const name of left) spawnSync('colab', colab('stop', '-s', name));
    if (i) await sleep(5000);
  }
  throw new Error(
    `Colab may still run ${[...colabOurs].join(', ')}. Stop each with: colab stop -s`,
  );
}

function colabPins() {
  const lines = readFileSync(join(ROOT, 'worker', 'requirements.txt'), 'utf8').split('\n');
  const pin = (name) => lines.find((l) => l.startsWith(`${name}==`));
  return {
    packages: ['onnxruntime-gpu[cuda,cudnn]==1.32.0', pin('onnx'), 'scikit-image', 'tqdm'],
    packages_alone: [pin('insightface'), 'opencv-contrib-python-headless==5.1.0.95'],
  };
}

// The job as one file, because Colab takes one. It holds the clip's links, so only this user can
// read it, and it is deleted once the job ends.
async function colabJob(job, args) {
  const folder = mkdtempSync(join(RUNS, 'job-'));
  const file = join(folder, 'job.py');
  const text = [
    `import json as _json`,
    `JOB = _json.loads(${JSON.stringify(JSON.stringify(job))})`,
    `PIPELINE = ${JSON.stringify(readFileSync(join(HERE, 'pipeline.py'), 'utf8'))}`,
    readFileSync(join(HERE, 'colab_job.py'), 'utf8'),
  ].join('\n');
  writeFileSync(file, text, { mode: 0o600 });
  const begun = performance.now();
  const runs = [];
  try {
    const child = spawn('colab', colab(...args(file)), { stdio: ['ignore', 'pipe', 'inherit'] });
    let rest = '';
    child.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines)
        if (line.startsWith('S68 '))
          runs.push({
            ...JSON.parse(line.slice(4)),
            request_s: (performance.now() - begun) / 1000,
          });
    });
    const code = await new Promise((done) => child.on('close', done));
    const wall = (performance.now() - begun) / 1000;
    if (runs.length < job.tasks.length)
      runs.push({ failed: `colab stopped with code ${code}`, request_s: wall });
    return runs;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

async function stepColab(options) {
  try {
    return await colabScenarios(options);
  } finally {
    await colabRelease();
  }
}

async function colabScenarios({ store, clip, source, plan, repeat }) {
  const folder = randomBytes(6).toString('hex');
  const models = {};
  for (const file of Object.values(MODEL_FILES).flat()) {
    const key = spikeKey(folder, file);
    await store.upload(key, join(RUNS, 'models', file));
    models[file] = await store.get(key);
  }
  const job = async (count, options) => ({
    ...colabPins(),
    models,
    tasks: await Promise.all(Array.from({ length: count }, () => makeTask(store, source, options))),
  });
  const fresh = (file) => ['run', '-s', colabName(), '--gpu', GPU, '--timeout', '600', file];
  const scenarios = {};
  const metrics = {};
  const keep = (name, runs) => {
    keepRaw('colab', name, runs);
    scenarios[name] = [...(scenarios[name] ?? []), ...checked(runs)];
  };
  const whole = (name, values) => {
    metrics[`video_${name}_s`] = metric(values, { unit: 's', stat: 'p50' });
  };
  if (plan.includes('cold')) {
    for (let i = 0; i < repeat; i += 1) keep('cold', await colabJob(await job(1), fresh));
    const cold = scenarios.cold;
    whole(
      'cold',
      cold.map((r) => r.request_s),
    );
    whole(
      'cold_ready',
      cold.map((r) => r.request_s - r.stages.total_s),
    );
  }
  if (plan.includes('warm') || plan.includes('matrix')) {
    const session = colabName();
    const exec = (file) => ['exec', '-s', session, '--timeout', '600', '-f', file];
    execFileSync('colab', colab('new', '-s', session, '--gpu', GPU), { stdio: 'inherit' });
    keep('warm_up', await colabJob(await job(1), exec));
    if (plan.includes('warm')) {
      for (let i = 0; i < repeat; i += 1) keep('warm', await colabJob(await job(1), exec));
      whole(
        'warm',
        scenarios.warm.map((r) => r.request_s),
      );
    }
    if (plan.includes('matrix'))
      for (const name of ['s86', 'buffalo_l'])
        for (const subjects of [0, 1, 2])
          keep(
            `${name}_${subjects}`,
            await colabJob(await job(2, { models: name, subjects }), exec),
          );
    await colabRelease();
  }
  if (plan.includes('burst_one_gpu')) {
    const runs = await colabJob(await job(5), fresh);
    keep('burst_one_gpu', runs);
    whole('burst_one_gpu', [Math.max(...runs.map((r) => r.request_s))]);
  }
  if (plan.includes('burst')) {
    const times = [];
    for (let i = 0; i < Math.min(3, repeat); i += 1) {
      const jobs = await Promise.all(Array.from({ length: 5 }, () => job(1)));
      const runs = (await Promise.all(jobs.map((j) => colabJob(j, fresh)))).flat();
      keep('burst', runs);
      times.push(Math.max(...runs.map((r) => r.request_s)));
    }
    whole('burst', times);
  }
  for (const [name, runs] of Object.entries(scenarios))
    if (name !== 'warm_up') Object.assign(metrics, runMetrics(name, runs));
  return {
    metrics,
    video: { clip: describe(clip), scenarios },
    tools: { colab: execFileSync('colab', ['version']).toString().trim() },
  };
}

// --- The dev server's CPU ---

const IMAGE = 'momentlens-s68';
const CPU_EVERY = [1, 2, 5, 10];
const ssh = (command, input = '') => pipe('ssh', ['momentlens', command], input);

// A container with ffmpeg and the pipeline. The server keeps neither after the step.
async function serverImage(store) {
  const run = randomBytes(6).toString('hex');
  const pins = readFileSync(join(ROOT, 'worker', 'requirements.txt'), 'utf8')
    .split('\n')
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('opencv-') && !l.includes('win32'))
    .concat('opencv-contrib-python-headless==5.1.0.95');
  const models = [];
  for (const file of Object.values(MODEL_FILES).flat()) {
    const key = spikeKey(run, file);
    await store.upload(key, join(RUNS, 'models', file));
    models.push(`curl -fsS -o models/${file} '${await store.get(key)}'`);
  }
  const text = [
    'FROM python:3.14-slim',
    'RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg',
    'COPY requirements.txt .',
    'RUN pip install --no-cache-dir --no-deps -r requirements.txt',
    'COPY models /models',
    'COPY pipeline.py .',
  ].join('\n');
  const files = { 'requirements.txt': pins.join('\n'), Dockerfile: text };
  files['pipeline.py'] = readFileSync(join(HERE, 'pipeline.py'), 'utf8');
  const write = Object.entries(files).map(
    ([name, body]) => `echo ${Buffer.from(body).toString('base64')} | base64 -d > ${name}`,
  );
  const build = `sudo docker build -q -t ${IMAGE} .`;
  const script = ['set -e', 'd=$(mktemp -d)', `trap 'rm -rf "$d"' EXIT`, 'cd "$d"', 'mkdir models'];
  // On stdin, because the models' links must not show in the server's process list.
  await ssh('bash -s', [...script, ...write, ...models, build].join('\n'));
}

async function stepServer({ store, clip, source, plan }) {
  // Without SYS_NICE, Docker blocks the call x265 makes to start its threads, and it encodes on one.
  const run = (command, input) =>
    ssh(
      `sudo docker run --rm -i --network host --cap-add SYS_NICE ${IMAGE} ${command}`,
      input,
    ).then(lastJson);
  const pipeline = 'python -W ignore pipeline.py';
  const before = cpuCredits();
  const scenarios = {};
  const metrics = {};
  const extra = {};
  try {
    await serverImage(store);
    if (plan.includes('csrt')) {
      const command = `${pipeline} csrt clip.mp4 ${clipBox(clip.name).join(',')}`;
      extra.trackers = [await run(`sh -c 'cat > clip.mp4 && ${command}'`, readFileSync(clip.path))];
      keepRaw('server', 'csrt', extra.trackers);
      metrics.video_csrt_fps = single(extra.trackers[0].fps, {
        unit: 'frames/s',
        better: 'higher',
      });
    }
    if (plan.includes('sweep')) {
      extra.encoder_sweep = await run(
        `sh -c 'cat > clip.mp4 && ${pipeline} sweep clip.mp4 cpu'`,
        readFileSync(clip.path),
      );
      keepRaw('server', 'sweep', extra.encoder_sweep);
    }
    // Two subjects, looking for faces on every Kth frame. D-193 reopens if it takes over 10 minutes.
    const cases = CPU_EVERY.filter((k) => plan.includes(`k${k}`)).map((every) => ({
      every,
      subjects: 2,
    }));
    for (const options of cases) {
      const task = await makeTask(store, source, {
        ...options,
        device: 'cpu',
        model_dir: '/models',
      });
      const result = await run(`${pipeline} run`, JSON.stringify(task));
      const name = `cpu_${task.models}_${task.subjects}_every_${task.every}`;
      keepRaw('server', name, [result]);
      scenarios[name] = [result];
      Object.assign(metrics, runMetrics(name, [result]));
    }
  } finally {
    spawnSync('ssh', ['momentlens', `sudo docker rmi -f ${IMAGE} python:3.14-slim`]);
  }
  const after = cpuCredits();
  return {
    metrics,
    video: { clip: describe(clip), scenarios, ...extra },
    conditions: {
      cpu_credits_before: before.credits,
      cpu_credits_before_at: before.at,
      cpu_credits_after: after.credits,
      cpu_credits_after_at: after.at,
    },
  };
}

// --- This Mac ---

// From a file to files, with no network, so a home connection's speed is not in the time. The demo
// laptop would fetch and store through R2 as the others do (D-194).
async function stepMac({ clip, plan, repeat }) {
  const folder = mkdtempSync(join(RUNS, 'mac-'));
  const scenarios = {};
  const metrics = {};
  const python = join(ROOT, 'worker', '.venv', 'bin', 'python');
  const run = async (name, subjects, models = 's86') => {
    const outputs = Object.fromEntries(outputNames(subjects).map((n) => [n, join(folder, n)]));
    const task = { source: clip.path, outputs, subjects, models, device: 'mac', every: 1 };
    const input = JSON.stringify({ ...task, model_dir: join(RUNS, 'models') });
    const args = ['-W', 'ignore', join(HERE, 'pipeline.py'), 'run'];
    const result = lastJson(await pipe(python, args, input));
    keepRaw('mac', name, [result]);
    scenarios[name] = [...(scenarios[name] ?? []), result];
  };
  try {
    if (plan.includes('warm')) for (let i = 0; i < repeat; i += 1) await run('warm', 1);
    if (plan.includes('matrix'))
      for (const subjects of [0, 2]) await run(`s86_${subjects}`, subjects);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  for (const [name, runs] of Object.entries(scenarios))
    Object.assign(metrics, runMetrics(name, runs));
  return { metrics, video: { clip: describe(clip), scenarios } };
}

// --- The phone's uploads ---

async function stepPut({ store, clip, repeat, serial }) {
  if (!serial) throw new Error('--serial names the phone, from adb devices');
  const network = phoneNetwork(serial);
  if (!network.startsWith('MOBILE'))
    throw new Error(
      `The phone is on ${network}. Turn its Wi-Fi off, so the clip uses mobile data.`,
    );
  const run = randomBytes(6).toString('hex');
  const first = await store.put(spikeKey(run, 'put0.mp4'), 900);
  const relay = await phoneRelay(serial, new URL(first).host);
  const tries = [];
  try {
    for (let i = 0; i < repeat; i += 1) {
      const key = spikeKey(run, `put${i}.mp4`);
      const sent = await putOnce(await store.put(key, 900), clip.path, relay);
      // A 200 is R2's word. The stored size is the check.
      if (sent.ok && (await store.size(key)) !== clip.bytes) sent.ok = false;
      tries.push({ ...sent, network: phoneNetwork(serial) });
      keepRaw('put', 'put', [tries.at(-1)]);
      console.error(
        `  PUT ${i + 1} of ${repeat}: ${sent.ok ? 'stored' : 'failed'} in ${sent.seconds} s`,
      );
    }
  } finally {
    relay.close();
  }
  const stored = tries.filter((t) => t.ok);
  const metrics = { video_put_failed: single(tries.length - stored.length, { unit: 'PUTs' }) };
  if (stored.length) {
    metrics.video_put_s = metric(
      stored.map((t) => t.seconds),
      { unit: 's' },
    );
    const speeds = stored.map((t) => (t.bytes * 8) / t.seconds / 1e6);
    metrics.video_put_mbps = metric(speeds, { unit: 'Mbit/s', better: 'higher' });
  }
  return { metrics, conditions: { network }, video: { clip: describe(clip), puts: tries } };
}

const describe = ({ name, digest, seconds, bytes }) => ({ name, sha256: digest, seconds, bytes });

const STEPS = {
  modal: {
    run: stepModal,
    device: `Modal ${GPU}`,
    plan: ['cold', 'warm', 'matrix', 'burst', 'burst_one_gpu', 'sweep'],
  },
  colab: {
    run: stepColab,
    device: `Colab ${GPU}`,
    plan: ['cold', 'warm', 'matrix', 'burst', 'burst_one_gpu'],
  },
  server: { run: stepServer, device: 'dev server CPU', plan: ['sweep', 'csrt', 'k1'] },
  mac: { run: stepMac, device: 'M1 Air', plan: ['warm', 'matrix'] },
  track: { run: stepTrack, device: `Modal ${GPU} trackers`, plan: [] },
  put: { run: stepPut, device: 'Pixel 7 Pro uploads', plan: [] },
};

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      clip: { type: 'string' },
      plan: { type: 'string' },
      repeat: { type: 'string' },
      serial: { type: 'string' },
      device: { type: 'string' },
    },
  });
  const [name, ...files] = positionals;
  if (name === 'clean') {
    const lists = readdirSync(RUNS).filter((f) => /^keys-\d+\.txt$/.test(f));
    return console.log(`Deleted ${await r2().clean(lists.map((f) => join(RUNS, f)))} objects`);
  }
  if (name === 'score') {
    const [m, c] = files.map((f) => JSON.parse(readFileSync(f, 'utf8')));
    const read = (r) => ({
      cold_s: r.metrics.video_cold_s?.value,
      warm_s: r.metrics.video_warm_s?.value,
      burst_s: r.metrics.video_burst_s?.value,
      usd_per_clip: r.cost?.usd_per_clip,
      out: r.metrics.video_cold_ready_s?.p50 > 300 ? 'a GPU took over 5 minutes to start' : null,
    });
    return console.log(pickProvider({ modal: read(m), colab: read(c) }));
  }
  const step = STEPS[name];
  if (!step || !values.clip)
    throw new Error(`Usage: node bench/video.mjs ${Object.keys(STEPS).join('|')} --clip <file>`);
  const repeat = Number(values.repeat ?? (name === 'put' ? 10 : 5));
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error('--repeat must be 1 or more');
  const plan = values.plan?.split(',') ?? step.plan;
  const known = [...step.plan, ...(name === 'server' ? CPU_EVERY.map((k) => `k${k}`) : [])];
  const unknown = plan.filter((p) => !known.includes(p));
  if (unknown.length) throw new Error(`${name} has no ${unknown.join(', ')} in its plan`);
  const clip = prepare(resolve(values.clip));
  const store = r2();
  try {
    const { path } = await recordRun({
      kind: 'video',
      device: { name: values.device ?? step.device },
      conditions: { plan, repeat },
      measure: async () => {
        let source = null;
        if (name !== 'put' && name !== 'mac') {
          const key = spikeKey(randomBytes(6).toString('hex'), 'clip.mp4');
          await store.upload(key, clip.path);
          source = await store.get(key);
        }
        return step.run({ store, clip, source, plan, repeat, serial: values.serial });
      },
    });
    console.log(`Recorded ${path}`);
  } finally {
    console.error(`Deleted ${await store.clean()} objects`);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
