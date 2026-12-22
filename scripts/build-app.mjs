// Builds one variant of the app and installs it. When nothing native changed since the last build
// of that variant, it installs the saved build instead (D-204).
//
//   node scripts/build-app.mjs <android|ios> <real|test|bench> [options]
//
//   --device <name>   phone or simulator, by serial, model, name or UDID. Repeat it on Android to
//                     install one build on several phones.
//   --rebuild         build even when a saved build matches
//   --no-bundler      do not start Metro after installing
//
// `pnpm --filter mobile android`, `android:test` and `android:bench`, and the same three for ios,
// run this. The variants and their app ids are in apps/mobile/app.config.ts (hb §13.1).
//
// `real` and `test` are development builds: Metro serves their JavaScript, so a build depends only
// on native code and config. Expo's fingerprint hashes those, and a build is saved under that hash
// in the user's cache folder, which every worktree shares. `bench` is a release build with its
// JavaScript inside, so it is never reused.
//
// `android/` and `ios/` are generated for one variant at a time, and a folder left by another
// variant would build under that variant's id. A stamp file inside records what each was
// generated for, and the folder is generated again only when the stamp differs.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, platform as hostPlatform, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const MOBILE = join(ROOT, 'apps', 'mobile');
const WINDOWS = hostPlatform() === 'win32';
const METRO = 'http://localhost:8081';
const STAMP = '.build-app.json';
const KEEP = 2;
// Room for both platforms' C++ and still small beside Gradle's own cache.
const CCACHE_MAX = '3G';

export const VARIANTS = {
  real: { id: 'me.momentlens.app', release: false, env: {} },
  test: { id: 'me.momentlens.app.test', release: false, env: { APP_VARIANT: 'test' } },
  bench: {
    id: 'me.momentlens.app.bench',
    release: true,
    env: { APP_VARIANT: 'bench', EXPO_PUBLIC_BENCH: '1', SENTRY_DISABLE_AUTO_UPLOAD: 'true' },
  },
};

export function parseBuildArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      device: { type: 'string', multiple: true, default: [] },
      rebuild: { type: 'boolean', default: false },
      'no-bundler': { type: 'boolean', default: false },
    },
  });
  const [platform, variant, ...rest] = positionals;
  if (!['android', 'ios'].includes(platform) || !Object.hasOwn(VARIANTS, variant ?? '') || rest[0])
    throw new Error(
      'Usage: node scripts/build-app.mjs <android|ios> <real|test|bench> [--device <name>] [--rebuild] [--no-bundler]',
    );
  if (platform === 'ios' && values.device.length > 1)
    throw new Error('Name one --device for ios. Only Android installs on several at once.');
  return {
    platform,
    variant,
    devices: values.device,
    rebuild: values.rebuild,
    bundler: !values['no-bundler'],
  };
}

// The environment a variant builds in. A variable left in the shell from another variant's build
// must not reach this one: app.config.ts refuses some mixes and would silently accept others.
export function buildEnv(variant, env = process.env, ccache = null) {
  // CocoaPods stops unless the language is a UTF-8 one, and an agent's shell often sets none. ccache
  // counts the language as part of a file's input, so one value lets every shell share the cache.
  const out = { ...env, LANG: 'en_US.UTF-8' };
  delete out.APP_VARIANT;
  delete out.EXPO_PUBLIC_BENCH;
  Object.assign(out, VARIANTS[variant].env, {
    NODE_ENV: VARIANTS[variant].release ? 'production' : 'development',
  });
  if (ccache)
    Object.assign(out, {
      // The Podfile Expo generates reads USE_CCACHE when pods install. CMake reads the other two
      // when it configures a library, which covers the libraries React Native's own ccache
      // support does not.
      USE_CCACHE: '1',
      // On iOS, React Native's compiler script runs `$CCACHE_BINARY clang`. The Podfile sets that
      // variable as a build setting, which Xcode does not pass to a compile step, and while it is
      // empty the script runs plain clang with no error.
      CCACHE_BINARY: ccache,
      CMAKE_C_COMPILER_LAUNCHER: ccache,
      CMAKE_CXX_COMPILER_LAUNCHER: ccache,
      CCACHE_MAXSIZE: CCACHE_MAX,
      // The settings React Native's own ccache.conf uses on iOS. Without them ccache refuses every
      // file compiled against a precompiled header, which on Android was 178 of 395.
      CCACHE_SLOPPINESS:
        'clang_index_store,file_stat_matches,include_file_ctime,include_file_mtime,ivfsoverlay,pch_defines,modules,system_headers,time_macros',
      // Paths relative to the repo, so one worktree's objects serve another.
      CCACHE_BASEDIR: ROOT,
      CCACHE_NOHASHDIR: '1',
    });
  return out;
}

export function cacheRoot(os = hostPlatform(), env = process.env, home = homedir()) {
  if (os === 'win32')
    return join(env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'momentlens', 'builds');
  if (os === 'darwin') return join(home, 'Library', 'Caches', 'momentlens', 'builds');
  return join(env.XDG_CACHE_HOME ?? join(home, '.cache'), 'momentlens', 'builds');
}

const artifactName = (platform) => (platform === 'android' ? 'app.apk' : 'MomentLens.app');

export function findSaved(root, platform, variant, hash) {
  const path = join(root, `${platform}-${variant}-${hash}`, artifactName(platform));
  return existsSync(path) ? path : null;
}

// Copies a finished build in under its hash and drops the oldest beyond KEEP for that variant. The
// copy lands under a temporary name first, so an interrupted copy is never mistaken for a build.
export function saveBuild(root, platform, variant, hash, artifact, keep = KEEP) {
  mkdirSync(root, { recursive: true });
  const prefix = `${platform}-${variant}-`;
  const tmp = mkdtempSync(join(root, '.tmp-'));
  try {
    cpSync(artifact, join(tmp, artifactName(platform)), {
      recursive: true,
      verbatimSymlinks: true,
      mode: constants.COPYFILE_FICLONE,
    });
    const dest = join(root, `${prefix}${hash}`);
    rmSync(dest, { recursive: true, force: true });
    renameSync(tmp, dest);
    // The folder keeps the temporary one's times, and the order below reads them.
    const now = new Date();
    utimesSync(dest, now, now);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const saved = readdirSync(root)
    .filter((name) => name.startsWith(prefix))
    .sort((a, b) => statSync(join(root, b)).mtimeMs - statSync(join(root, a)).mtimeMs);
  for (const name of saved.slice(keep)) rmSync(join(root, name), { recursive: true, force: true });
}

export function stampMatches(dir, stamp) {
  try {
    const found = JSON.parse(readFileSync(join(dir, STAMP), 'utf8'));
    return found.variant === stamp.variant && found.hash === stamp.hash;
  } catch {
    return false;
  }
}

// `adb devices -l` lines: a serial, a state, then key:value pairs with underscores for spaces.
export function parseAdbDevices(text) {
  return text
    .split('\n')
    .slice(1)
    .flatMap((line) => {
      const [serial, state, ...pairs] = line.trim().split(/\s+/);
      if (!serial || !state) return [];
      const model = pairs.find((p) => p.startsWith('model:'))?.slice(6) ?? '';
      return [{ serial, state, model: model.replaceAll('_', ' ') }];
    });
}

// The phones to install on. One connected phone needs no name. With several, the name is required:
// installing on every phone at once could replace a build somebody is using.
export function pickAndroidDevices(connected, names) {
  const ready = connected.filter((d) => d.state === 'device');
  const list = connected.map((d) => `${d.serial} (${d.model || d.state})`).join(', ') || 'none';
  if (!names.length) {
    if (ready.length > 1)
      throw new Error(`Several phones are connected. Name one with --device: ${list}`);
    return ready;
  }
  return names.map((name) => {
    const wanted = name.replaceAll('_', ' ').toLowerCase();
    const hits = ready.filter((d) => d.serial === name || d.model.toLowerCase() === wanted);
    if (hits.length !== 1)
      throw new Error(`${hits.length} connected phones match "${name}". Connected: ${list}`);
    return hits[0];
  });
}

// The simulator to use, from `simctl list devices -j`: the one named, else a booted one, else the
// one Simulator opened last. A name that is no simulator is a physical iPhone, returned as null.
export function pickSimulator(devices, name, lastUdid) {
  const all = Object.values(devices)
    .flat()
    .filter((d) => d.isAvailable !== false);
  if (name) return all.find((d) => d.udid === name || d.name === name) ?? null;
  const pick = all.find((d) => d.state === 'Booted') ?? all.find((d) => d.udid === lastUdid);
  if (!pick) throw new Error('No simulator is booted. Boot one, or name one with --device.');
  return pick;
}

function capture(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64e6, shell: WINDOWS });
  if (r.error || r.status !== 0)
    throw new Error(
      `${cmd} ${args.slice(0, 4).join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim()}`,
    );
  return r.stdout;
}

const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

// Runs one step with its output on screen and says how long it took.
function step(name, cmd, args, options) {
  console.log(`› ${name}`);
  const started = Date.now();
  const r = spawnSync(cmd, args, { stdio: 'inherit', shell: WINDOWS, ...options });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${name} failed (exit ${r.status ?? r.signal})`);
  console.log(`› ${name}: ${seconds(started)}`);
}

const folderHash = (hash, dir) => {
  if (!existsSync(dir)) return;
  for (const file of readdirSync(dir).sort())
    hash.update(`${file}\0`).update(readFileSync(join(dir, file)));
};

// Everything that decides what a development build contains. Expo's fingerprint covers the config,
// the config plugins, the local modules and each native package's version. It does not see a pnpm
// patch, which changes a package under the same version, nor the autolinking settings beside the
// scripts in package.json, nor the compiler.
async function nativeHash(platform) {
  const fromExpo = createRequire(
    createRequire(join(MOBILE, 'package.json')).resolve('expo/package.json'),
  );
  const { createFingerprintAsync, SourceSkips } = fromExpo('@expo/fingerprint');
  const { hash: fingerprint } = await createFingerprintAsync(MOBILE, {
    platforms: [platform],
    silent: true,
    // The scripts in package.json change no native code.
    sourceSkips: SourceSkips.PackageJsonScriptsAll,
  });
  const hash = createHash('sha256').update(fingerprint);
  folderHash(hash, join(ROOT, 'patches'));
  hash.update(JSON.stringify(JSON.parse(readFileSync(join(MOBILE, 'package.json'), 'utf8')).expo));
  if (platform === 'ios') hash.update(capture('xcodebuild', ['-version']));
  return hash.digest('hex').slice(0, 16);
}

function generateNative(platform, variant, hash, env) {
  const dir = join(MOBILE, platform);
  const stamp = { variant, hash };
  // Pods install as part of generating ios/. A folder without them was interrupted.
  const complete = platform === 'android' || existsSync(join(dir, 'Pods', 'Manifest.lock'));
  if (complete && stampMatches(dir, stamp)) {
    console.log(`› ${platform}/ is already generated for ${variant}`);
    return;
  }
  step(
    `Generating ${platform}/ for ${variant}`,
    'pnpm',
    ['exec', 'expo', 'prebuild', '--clean', '--platform', platform],
    { cwd: MOBILE, env },
  );
  writeFileSync(join(dir, STAMP), `${JSON.stringify(stamp)}\n`);
}

// The Gradle call `expo run:android` makes, without needing a phone connected to build.
function buildAndroid(variant, env) {
  const type = VARIANTS[variant].release ? 'release' : 'debug';
  const android = join(MOBILE, 'android');
  const task = `app:assemble${type[0].toUpperCase()}${type.slice(1)}`;
  step(
    `Gradle ${task}`,
    WINDOWS ? 'gradlew.bat' : './gradlew',
    [
      task,
      '-x',
      'lint',
      '-x',
      'test',
      '--configure-on-demand',
      '--build-cache',
      '-PreactNativeDevServerPort=8081',
    ],
    { cwd: android, env },
  );
  return join(android, 'app', 'build', 'outputs', 'apk', type, `app-${type}.apk`);
}

function installAndroid(apk, phones) {
  for (const { serial, model } of phones) {
    const started = Date.now();
    // -r keeps the installed app's data. A signature mismatch fails here and is never answered by
    // uninstalling, which would delete photos still waiting to upload (spec §5.4).
    capture('adb', ['-s', serial, 'install', '-r', apk]);
    console.log(`› Installed on ${model || serial}: ${seconds(started)}`);
  }
}

// Expo builds, installs and opens the app, and `--output` leaves a copy of what it built. Debug is
// Expo's default and is never named here. When it is named, Expo ignores `--no-bundler`: it stops
// after compiling if another checkout's Metro has the port, and otherwise runs a Metro of its own
// before this script can save the build.
export function iosBuildArgs(variant, device, output) {
  const configuration = VARIANTS[variant].release ? ['--configuration', 'Release'] : [];
  return [
    ...['exec', 'expo', 'run:ios', '--no-bundler', '--no-install', ...configuration],
    ...['--output', output, '--device', device],
  ];
}

function buildIos(variant, device, env, output) {
  step('Xcode build and install', 'pnpm', iosBuildArgs(variant, device, output), {
    cwd: MOBILE,
    env,
  });
  const app = readdirSync(output).find((name) => name.endsWith('.app'));
  return app ? join(output, app) : null;
}

function installSimulator(app, simulator) {
  const started = Date.now();
  if (simulator.state !== 'Booted') capture('xcrun', ['simctl', 'boot', simulator.udid]);
  capture('xcrun', ['simctl', 'install', simulator.udid, app]);
  console.log(`› Installed on ${simulator.name}: ${seconds(started)}`);
}

function chooseSimulator(name) {
  const { devices } = JSON.parse(capture('xcrun', ['simctl', 'list', 'devices', '-j']));
  const last = spawnSync('defaults', ['read', 'com.apple.iphonesimulator', 'CurrentDeviceUDID'], {
    encoding: 'utf8',
  });
  return pickSimulator(devices, name, last.stdout?.trim());
}

// The folder of the app that the Metro on this port serves, or null when none is running.
const metroRoot = async () => {
  try {
    const res = await fetch(`${METRO}/status`, { signal: AbortSignal.timeout(1000) });
    if (!(await res.text()).includes('packager-status:running')) return null;
    return decodeURI(res.headers.get('x-react-native-project-root') ?? '');
  } catch {
    return null;
  }
};

// A development build loads its JavaScript from whatever Metro has the port, so a build made in one
// worktree can show another one's code.
export function metroNote(root, mobile = MOBILE) {
  if (!root || relative(root, mobile) === '') return `› Metro is already running at ${METRO}`;
  return `› The Metro at ${METRO} serves another checkout, ${root}, and the app shows that one's JavaScript. To see this checkout's, stop that Metro and run: pnpm --filter mobile start`;
}

async function main() {
  const { platform, variant, devices, rebuild, bundler } = parseBuildArgs(process.argv.slice(2));
  if (platform === 'ios' && hostPlatform() !== 'darwin')
    throw new Error('The iOS app builds only on a Mac.');
  const { release } = VARIANTS[variant];
  const started = Date.now();
  const ccache = WINDOWS ? null : spawnSync('which', ['ccache'], { encoding: 'utf8' });
  const ccachePath = ccache?.status === 0 ? ccache.stdout.trim() : null;
  const env = buildEnv(variant, process.env, ccachePath);
  // Expo's fingerprint reads app.config.ts in this process, so it needs the variant here too.
  for (const key of ['APP_VARIANT', 'EXPO_PUBLIC_BENCH']) delete process.env[key];
  Object.assign(process.env, VARIANTS[variant].env);

  // Checked before a build that can take minutes, so a missing phone or a wrong name fails now.
  const phones =
    platform === 'android'
      ? pickAndroidDevices(parseAdbDevices(capture('adb', ['devices', '-l'])), devices)
      : [];
  const simulator = platform === 'ios' ? chooseSimulator(devices[0]) : null;

  const hash = await nativeHash(platform);
  const root = cacheRoot();
  // A physical iPhone's build is signed for that phone, so only simulator builds are shared.
  const reusable = !release && (platform === 'android' || simulator !== null);
  const saved = reusable && !rebuild ? findSaved(root, platform, variant, hash) : null;

  let artifact = saved;
  if (saved) {
    console.log(`› Nothing native changed since the saved build ${hash}`);
    if (platform === 'ios') installSimulator(saved, simulator);
  } else {
    generateNative(platform, variant, hash, env);
    if (platform === 'android') {
      artifact = buildAndroid(variant, env);
      if (reusable) saveBuild(root, platform, variant, hash, artifact);
    } else {
      const output = mkdtempSync(join(tmpdir(), 'momentlens-app-'));
      try {
        artifact = buildIos(variant, simulator?.udid ?? devices[0], env, output);
        if (reusable && artifact) saveBuild(root, platform, variant, hash, artifact);
      } finally {
        rmSync(output, { recursive: true, force: true });
      }
    }
    // React Native's compiler script points ccache at its own config file, which sets no size.
    if (ccachePath) spawnSync(ccachePath, ['--cleanup'], { env, stdio: 'ignore' });
  }

  if (platform === 'android') {
    if (phones.length) installAndroid(artifact, phones);
    else console.log(`› No phone is connected, so nothing was installed. The APK: ${artifact}`);
  }
  console.log(`› Done in ${seconds(started)}`);

  if (release) return;
  const served = await metroRoot();
  if (served !== null) console.log(metroNote(served));
  if (served !== null || !bundler) return;
  const installed = platform === 'ios' || phones.length > 0;
  spawnSync(
    'pnpm',
    ['exec', 'expo', 'start', '--dev-client', ...(installed ? [`--${platform}`] : [])],
    { cwd: MOBILE, env: { ...env }, stdio: 'inherit', shell: WINDOWS },
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
