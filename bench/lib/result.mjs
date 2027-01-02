// Writes one bench result to bench/results/ (D-188, D-196). Every script in bench/ records through
// recordRun, so every result has the same shape and passes the same two guards:
//
// - Nothing that can open a photo leaves the run. A presigned URL, an access token or an R2
//   signature anywhere in the result, in a key or a value, refuses the whole file (invariant 3).
// - A run that does not finish leaves no file. The result is written to a temporary name only
//   after the measurement returns, and renamed into place; Ctrl-C or a failure before that writes
//   nothing, so a half run can never become a baseline.
//
// A run on a tree with uncommitted changes is recorded, flagged `dirty` with the changed paths,
// because its commit hash does not describe the code that ran.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
export const RESULTS_DIR = join(ROOT, 'bench', 'results');
export const FORMAT = 1;
export const KINDS = ['app-android', 'app-ios-sim', 'server', 'worker', 'ci', 'ab', 'video'];

const SHAPES = [
  // Any scheme: https, wss, postgres. A metric never needs an address.
  { what: 'a URL', test: (s) => /[a-z][a-z0-9+.-]*:\/\//i.test(s) },
  // A JWT is three base64url parts, and its header is JSON, so it starts with eyJ.
  { what: 'a JWT', test: (s) => /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/.test(s) },
  { what: 'an R2 signature', test: (s) => /x-amz-signature/i.test(s) },
  // S-68 runs on two clouds: Google's access and refresh tokens, and Modal's token id and secret.
  {
    what: 'a cloud token',
    test: (s) => /\bya29\.|\b1\/\/0[\w-]{6}|\ba[ks]-[A-Za-z0-9]{16}/.test(s),
  },
];

// The first string in `value`, key or value, that looks like something that opens a photo.
export function findSecret(value, path = 'result') {
  if (typeof value === 'string') {
    const shape = SHAPES.find((s) => s.test(value));
    return shape ? { path, what: shape.what } : null;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const found = findSecret(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, inner] of Object.entries(value)) {
      const inKey = findSecret(key, `${path} key`);
      if (inKey) return inKey;
      const found = findSecret(inner, `${path}.${key}`);
      if (found) return found;
    }
  }
  return null;
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// The commit and whether the tree matches it. Results already written are not the code under test,
// so bench/results/ never makes a tree dirty.
export function gitState(cwd = ROOT) {
  const commit = git(cwd, ['rev-parse', 'HEAD']);
  // -z separates entries with NUL and leaves each path unquoted; a rename's old path follows it as
  // its own entry. No trim: the status column can start with a space.
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd,
    encoding: 'utf8',
  }).split('\0');
  const files = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry) continue;
    if (entry[0] === 'R' || entry[0] === 'C') i += 1;
    const file = entry.slice(3);
    // Porcelain paths are relative to the repository's root.
    if (!file.startsWith('bench/results/')) files.push(file);
  }
  return { commit, dirty: files.length > 0, dirtyFiles: files };
}

function checkMetrics(metrics) {
  if (!metrics || typeof metrics !== 'object' || !Object.keys(metrics).length)
    throw new Error('A result needs at least one metric');
  for (const [name, m] of Object.entries(metrics)) {
    if (!/^[a-z0-9_.]+$/.test(name)) throw new Error(`Metric name ${name} is not snake_case`);
    if (!Number.isFinite(m?.value)) throw new Error(`Metric ${name} has no finite value`);
    if (typeof m.unit !== 'string' || !m.unit) throw new Error(`Metric ${name} has no unit`);
    if (!Number.isInteger(m.samples) || m.samples < 1)
      throw new Error(`Metric ${name} has no sample count`);
    if (m.better !== 'lower' && m.better !== 'higher')
      throw new Error(`Metric ${name} must say whether lower or higher is better`);
  }
}

const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

// Builds the result object. Separate from the write so tests can check the shape.
export function buildResult({
  kind,
  git: g,
  device,
  conditions,
  tools,
  metrics,
  startedAt,
  finishedAt,
  notes,
  video,
  cost,
}) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown result kind ${kind}`);
  if (!device?.name) throw new Error('A result needs a device name');
  checkMetrics(metrics);
  const result = {
    format: FORMAT,
    kind,
    commit: g.commit,
    dirty: g.dirty,
    dirty_files: g.dirtyFiles,
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    device,
    conditions: conditions ?? {},
    tools: tools ?? {},
    metrics,
    // Each clip's stages and settings, and what the run cost. Only kind `video` fills them (S-68).
    video: video ?? null,
    cost: cost ?? null,
    notes: notes ?? [],
  };
  const secret = findSecret(result);
  if (secret)
    throw new Error(
      `Refusing to write this result: ${secret.path} holds ${secret.what}. A result keeps numbers, never anything that opens a photo (invariant 3).`,
    );
  return result;
}

export function resultName(result) {
  return `${result.finished_at.slice(0, 10)}-${result.commit.slice(0, 7)}-${result.kind}-${slug(result.device.name)}`;
}

// Runs `measure` and writes its result, or nothing. `measure` returns { metrics, device?,
// conditions?, tools?, notes?, video?, cost? }; whatever it returns is merged over what was passed here.
export async function recordRun({
  kind,
  device,
  conditions,
  tools,
  measure,
  dir = RESULTS_DIR,
  cwd = ROOT,
  log = console.error,
}) {
  const before = gitState(cwd);
  if (before.dirty)
    log(
      `The tree has uncommitted changes (${before.dirtyFiles.length} files). The result will be flagged dirty, and the report will not use it as a baseline.`,
    );
  const startedAt = new Date();
  let temp = null;
  const onSignal = (signal) => {
    if (temp) rmSync(temp, { force: true });
    log(`Interrupted by ${signal}. No result was written.`);
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const measured = await measure();
    const after = gitState(cwd);
    if (after.commit !== before.commit)
      throw new Error('HEAD moved during the run, so the result would name the wrong commit.');
    const result = buildResult({
      kind,
      git: {
        ...after,
        dirty: before.dirty || after.dirty,
        dirtyFiles: [...new Set([...before.dirtyFiles, ...after.dirtyFiles])],
      },
      device: { ...device, ...measured.device },
      conditions: { ...conditions, ...measured.conditions },
      tools: { node: process.version, ...tools, ...measured.tools },
      metrics: measured.metrics,
      notes: measured.notes,
      video: measured.video,
      cost: measured.cost,
      startedAt,
      finishedAt: new Date(),
    });
    mkdirSync(dir, { recursive: true });
    let name = resultName(result);
    for (let n = 2; existsSync(join(dir, `${name}.json`)); n += 1)
      name = `${resultName(result)}-${n}`;
    const final = join(dir, `${name}.json`);
    temp = join(dir, `.${name}.json.partial`);
    writeFileSync(temp, `${JSON.stringify(result, null, 2)}\n`);
    renameSync(temp, final);
    temp = null;
    return { path: final, result };
  } finally {
    // Only a write that failed before its rename leaves a temporary file behind.
    if (temp) rmSync(temp, { force: true });
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}
