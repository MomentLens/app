// Compiles reader/Reader.java, runs it on the phone and reads its answers (D-204). capture.mjs
// uses it in place of `uiautomator dump` and `screencap`, and goes back to those two when this
// throws: no Android SDK or JDK here, or a phone whose Android refuses it.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('reader/Reader.java', import.meta.url));
const BUILT = fileURLToPath(new URL('.state/', import.meta.url));
const ON_PHONE = '/data/local/tmp/momentlens-reader.jar';

// "android-37" after "android-9", and "36.1.0" after "36.0.0".
const newest = (names) => names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);

function sdkFolder() {
  const places = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    join(homedir(), 'Library', 'Android', 'sdk'),
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
    join(homedir(), 'Android', 'Sdk'),
  ];
  const found = places.find((place) => place && existsSync(join(place, 'build-tools')));
  if (!found) throw new Error('no Android SDK found (ANDROID_HOME)');
  return found;
}

// Compiled once per version of Reader.java, into a git-ignored folder.
export function buildReader() {
  const version = createHash('sha256').update(readFileSync(SOURCE)).digest('hex').slice(0, 12);
  const jar = join(BUILT, `reader-${version}.jar`);
  if (existsSync(jar)) return jar;
  const sdk = sdkFolder();
  const platform = newest(readdirSync(join(sdk, 'platforms')).filter((n) => /^android-\d/.test(n)));
  const tools = newest(
    readdirSync(join(sdk, 'build-tools')).filter((n) => /^\d+\.\d+\.\d+$/.test(n)),
  );
  const androidJar = join(sdk, 'platforms', platform, 'android.jar');
  const java = (name) => (process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', name) : name);
  mkdirSync(BUILT, { recursive: true });
  const work = mkdtempSync(join(BUILT, 'reader-build-'));
  try {
    const run = (command, args) =>
      execFileSync(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    run(java('javac'), [
      ...['--release', '11', '-Xlint:-options', '-cp', androidJar, '-d', work, SOURCE],
    ]);
    const classes = readdirSync(work).map((name) => join(work, name));
    const output = join(work, 'reader.jar');
    run(java('java'), [
      ...['-cp', join(sdk, 'build-tools', tools, 'lib', 'd8.jar'), 'com.android.tools.r8.D8'],
      ...['--lib', androidJar, '--min-api', '30', '--output', output, ...classes],
    ]);
    renameSync(output, jar);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return jar;
}

// Cuts the reader's output into frames: a line "<id> <kind> <bytes> <note>", then that many bytes.
export function frameReader(onFrame) {
  let buffer = Buffer.alloc(0);
  let head = null;
  return (chunk) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (true) {
      if (!head) {
        const newline = buffer.indexOf(10);
        if (newline === -1) return;
        const line = buffer.toString('utf8', 0, newline).trim();
        buffer = buffer.subarray(newline + 1);
        const match = /^(\d+) (ready|tree|png|error) (\d+) (\S+)$/.exec(line);
        // Anything else is Android's own output, such as a linker warning before the first frame.
        if (match)
          head = { id: match[1], kind: match[2], length: Number(match[3]), note: match[4] };
        continue;
      }
      if (buffer.length < head.length) return;
      const body = Buffer.from(buffer.subarray(0, head.length));
      buffer = buffer.subarray(head.length);
      const frame = { ...head, body };
      head = null;
      onFrame(frame);
    }
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // A picture nobody waits for any more, after a run was stopped, must not end the process.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

// Wraps the running reader. `child` is a process with stdin and stdout, which tests replace.
export function talkToReader(child, { answerMs = 15_000 } = {}) {
  const waiting = new Map();
  const ready = deferred();
  let next = 1;
  let gone = null;
  const failAll = (error) => {
    gone ??= error;
    ready.reject(gone);
    for (const { tree, png } of waiting.values()) {
      tree.reject(gone);
      png.reject(gone);
    }
    waiting.clear();
  };
  child.stdout.on(
    'data',
    frameReader(({ id, kind, note, body }) => {
      if (kind === 'ready') {
        ready.resolve();
        return;
      }
      const entry = waiting.get(id);
      if (!entry) return;
      if (kind === 'tree')
        entry.tree.resolve({ xml: body.toString('utf8'), still: note === 'still' });
      if (kind === 'png') entry.png.resolve({ png: body, hash: note });
      if (kind === 'error') {
        const error = new Error(`the phone's reader: ${body.toString('utf8')}`);
        entry.tree.reject(error);
        entry.png.reject(error);
      }
      if (kind !== 'tree') waiting.delete(id);
    }),
  );
  let complaint = '';
  child.stderr?.on('data', (chunk) => {
    complaint = `${complaint}${chunk}`.slice(-600);
  });
  child.on('error', failAll);
  child.on('exit', (code) =>
    failAll(new Error(`the phone's reader stopped (${code}) ${complaint.trim()}`.trim())),
  );
  const within = (promise, what) => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`the phone's reader gave no ${what}`)), answerMs);
    });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  };
  return {
    ready: () => within(ready.promise, 'sign of life'),
    // The tree now, and the picture as a promise, because the phone is still encoding it.
    async snapshot({ stillMs }) {
      if (gone) throw gone;
      const id = String(next++);
      const entry = { tree: deferred(), png: deferred() };
      waiting.set(id, entry);
      child.stdin.write(`snap ${id} ${stillMs}\n`);
      const { xml, still } = await within(entry.tree.promise, 'answer');
      const picture = within(entry.png.promise, 'picture');
      // As above: a picture that is not wanted may arrive late or never.
      picture.catch(() => {});
      return { xml, still, picture };
    },
    close() {
      if (!gone) child.stdin.end('quit\n');
    },
  };
}

export async function startReader({ adbArgs = [], adb }) {
  adb('push', buildReader(), ON_PHONE);
  const reader = talkToReader(
    // -T: no terminal in between, which would change the bytes of a picture.
    spawn('adb', [...adbArgs, 'shell', '-T', `CLASSPATH=${ON_PHONE} exec app_process / Reader`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    }),
  );
  await reader.ready();
  return reader;
}
