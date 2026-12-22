import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildEnv,
  cacheRoot,
  findSaved,
  iosBuildArgs,
  metroNote,
  parseAdbDevices,
  parseBuildArgs,
  pickAndroidDevices,
  pickSimulator,
  saveBuild,
  stampMatches,
} from './build-app.mjs';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'build-app-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('arguments: platform and variant are required and checked', () => {
  assert.deepEqual(parseBuildArgs(['android', 'test', '--device', 'a', '--device', 'b']), {
    platform: 'android',
    variant: 'test',
    devices: ['a', 'b'],
    rebuild: false,
    bundler: true,
  });
  assert.equal(parseBuildArgs(['ios', 'real', '--rebuild', '--no-bundler']).bundler, false);
  assert.throws(() => parseBuildArgs(['android']), /Usage/);
  assert.throws(() => parseBuildArgs(['android', 'toString']), /Usage/);
  assert.throws(
    () => parseBuildArgs(['ios', 'test', '--device', 'a', '--device', 'b']),
    /Only Android/,
  );
});

test('a variant never inherits another variant from the shell', () => {
  const shell = { APP_VARIANT: 'bench', EXPO_PUBLIC_BENCH: '1', PATH: '/bin' };
  const real = buildEnv('real', shell);
  assert.equal('APP_VARIANT' in real, false);
  assert.equal('EXPO_PUBLIC_BENCH' in real, false);
  assert.equal(real.PATH, '/bin');
  const forTest = buildEnv('test', shell);
  assert.equal(forTest.APP_VARIANT, 'test');
  assert.equal('EXPO_PUBLIC_BENCH' in forTest, false);
  const bench = buildEnv('bench', {});
  assert.equal(bench.APP_VARIANT, 'bench');
  assert.equal(bench.EXPO_PUBLIC_BENCH, '1');
  assert.equal(bench.NODE_ENV, 'production');
});

test('ccache variables appear only when ccache is installed', () => {
  assert.equal('USE_CCACHE' in buildEnv('test', {}), false);
  const env = buildEnv('test', {}, '/opt/homebrew/bin/ccache');
  assert.equal(env.USE_CCACHE, '1');
  assert.equal(env.CCACHE_BINARY, '/opt/homebrew/bin/ccache');
  assert.equal(env.CMAKE_CXX_COMPILER_LAUNCHER, '/opt/homebrew/bin/ccache');
});

test('every build runs in one UTF-8 language, whatever the shell has', () => {
  for (const shell of [{}, { LANG: '' }, { LANG: 'C' }, { LANG: 'C.UTF-8' }])
    assert.equal(buildEnv('test', shell).LANG, 'en_US.UTF-8');
});

test('iOS: a development build never names Debug, which makes Expo ignore --no-bundler', () => {
  const dev = iosBuildArgs('test', 'UDID', '/out');
  assert.equal(dev.includes('--configuration'), false);
  assert.ok(dev.includes('--no-bundler'));
  assert.deepEqual(dev.slice(-4), ['--output', '/out', '--device', 'UDID']);
  assert.match(iosBuildArgs('bench', 'UDID', '/out').join(' '), /--configuration Release/);
});

test('a Metro that serves another checkout is named', () => {
  const here = join('/code', 'app', 'apps', 'mobile');
  assert.match(metroNote(here, here), /already running/);
  assert.match(metroNote('', here), /already running/, 'a Metro that does not say');
  const there = join('/code', 'other', 'apps', 'mobile');
  assert.ok(metroNote(there, here).includes(`another checkout, ${there}`));
});

test('the cache folder follows each system', () => {
  assert.equal(
    cacheRoot('darwin', {}, '/Users/a'),
    join('/Users/a', 'Library', 'Caches', 'momentlens', 'builds'),
  );
  assert.equal(cacheRoot('win32', { LOCALAPPDATA: 'L' }, 'H'), join('L', 'momentlens', 'builds'));
  assert.equal(
    cacheRoot('linux', {}, '/home/a'),
    join('/home/a', '.cache', 'momentlens', 'builds'),
  );
});

test('a saved build is found by platform, variant and hash, and only the newest are kept', (t) => {
  const root = join(tempDir(t), 'builds');
  const apk = join(tempDir(t), 'app-debug.apk');
  writeFileSync(apk, 'apk');
  assert.equal(findSaved(root, 'android', 'test', 'h1'), null);
  for (const [i, hash] of ['h1', 'h2', 'h3'].entries()) {
    saveBuild(root, 'android', 'test', hash, apk);
    const at = new Date(Date.now() - (10 - i) * 60_000);
    utimesSync(join(root, `android-test-${hash}`), at, at);
  }
  saveBuild(root, 'android', 'real', 'h1', apk);
  saveBuild(root, 'android', 'test', 'h4', apk);
  assert.ok(findSaved(root, 'android', 'test', 'h4'));
  assert.ok(findSaved(root, 'android', 'test', 'h3'));
  assert.equal(findSaved(root, 'android', 'test', 'h2'), null);
  assert.ok(findSaved(root, 'android', 'real', 'h1'), 'another variant is left alone');
  assert.equal(findSaved(root, 'ios', 'test', 'h4'), null);
  assert.equal(
    readdirSync(root).some((name) => name.startsWith('.tmp-')),
    false,
  );
});

test('an iOS build is a folder and is saved whole', (t) => {
  const root = join(tempDir(t), 'builds');
  const app = join(tempDir(t), 'MomentLens.app');
  mkdirSync(join(app, 'Frameworks'), { recursive: true });
  writeFileSync(join(app, 'Frameworks', 'a'), 'x');
  saveBuild(root, 'ios', 'test', 'h1', app);
  assert.ok(existsSync(join(findSaved(root, 'ios', 'test', 'h1'), 'Frameworks', 'a')));
});

test('a generated folder is reused only for the same variant and hash', (t) => {
  const dir = tempDir(t);
  const stamp = { variant: 'test', hash: 'h1' };
  assert.equal(stampMatches(dir, stamp), false, 'no stamp');
  writeFileSync(join(dir, '.build-app.json'), JSON.stringify(stamp));
  assert.equal(stampMatches(dir, stamp), true);
  assert.equal(stampMatches(dir, { ...stamp, variant: 'real' }), false);
  assert.equal(stampMatches(dir, { ...stamp, hash: 'h2' }), false);
  writeFileSync(join(dir, '.build-app.json'), '{');
  assert.equal(stampMatches(dir, stamp), false, 'half-written stamp');
});

const ADB = `List of devices attached
SERIAL1                device usb:1 product:cheetah model:Pixel_7_Pro device:cheetah transport_id:1
SERIAL2                device usb:2 product:sweet model:M2101K6G device:sweet transport_id:2
SERIAL3                unauthorized usb:3 transport_id:3
`;

test('adb: one phone needs no name, several do, and an unready one never matches', () => {
  const all = parseAdbDevices(ADB);
  assert.deepEqual(all[0], { serial: 'SERIAL1', state: 'device', model: 'Pixel 7 Pro' });
  assert.equal(all.length, 3);
  assert.deepEqual(pickAndroidDevices([], []), []);
  assert.equal(pickAndroidDevices([all[0], all[2]], [])[0].serial, 'SERIAL1');
  assert.throws(() => pickAndroidDevices(all, []), /Several phones/);
  assert.deepEqual(
    pickAndroidDevices(all, ['Pixel_7_Pro', 'SERIAL2']).map((d) => d.serial),
    ['SERIAL1', 'SERIAL2'],
  );
  assert.throws(() => pickAndroidDevices(all, ['SERIAL3']), /0 connected phones/);
});

test('simulator: the named one, then a booted one, then the last used', () => {
  const devices = {
    ios: [
      { udid: 'A', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true },
      { udid: 'B', name: 'iPhone Air', state: 'Booted', isAvailable: true },
      { udid: 'C', name: 'Old', state: 'Shutdown', isAvailable: false },
    ],
  };
  assert.equal(pickSimulator(devices, 'iPhone 18 Pro', '').udid, 'A');
  assert.equal(pickSimulator(devices, undefined, 'A').udid, 'B');
  assert.equal(pickSimulator(devices, 'My iPhone', ''), null);
  const off = { ios: [devices.ios[0], devices.ios[2]] };
  assert.equal(pickSimulator(off, undefined, 'A').udid, 'A');
  assert.throws(() => pickSimulator(off, undefined, 'C'), /No simulator/);
});
