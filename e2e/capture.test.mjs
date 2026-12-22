import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  auditAndroidTargets,
  auditIosTargets,
  classifyAndroidScreen,
  createAndroidDriver,
  createMarkStream,
  expandTargets,
  extractMcpHierarchy,
  findShifted,
  findTwins,
  loadCatalogEntries,
  loadTestIdPrefixes,
  looksAlike,
  pauseAnimations,
  runCapture,
  screenIsLocked,
  settleIos,
  waitForAndroidScreen,
  wrongScreen,
} from './capture.mjs';
import { parseUiDump } from '../bench/lib/ui.mjs';

const tempRoots = [];

function makeTempOutDir() {
  const dir = mkdtempSync(join(tmpdir(), 'ml-capture-test-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop(), { recursive: true, force: true });
  }
});

test('negative: an interrupted or failing capture writes no folder', async () => {
  const outDir = makeTempOutDir();
  const entries = [
    { screen: 'login', route: '(auth)/login', href: '/login', states: ['loaded'] },
    { screen: 'events', route: '(app)/(tabs)/(events)/index', href: '/', states: ['loaded'] },
  ];
  const items = expandTargets(entries, { themes: ['light'] });

  let calls = 0;
  await assert.rejects(
    runCapture({
      platform: 'android',
      outDir,
      runName: 'failed-run',
      items,
      driver: {
        async capture(_item, { pngPath }) {
          calls += 1;
          if (calls === 1) {
            return { picture: { png: Buffer.from('fake-png') }, targets: [] };
          }
          throw new Error(`device disconnected before ${pngPath}`);
        },
      },
    }),
    /device disconnected/,
  );

  assert.deepEqual(readdirSync(outDir), []);
});

test('negative: an aborted capture leaves no folder or staging directory', async () => {
  const outDir = makeTempOutDir();
  const entries = [
    { screen: 'login', route: '(auth)/login', href: '/login', states: ['loaded'] },
    { screen: 'events', route: '(app)/(tabs)/(events)/index', href: '/', states: ['loaded'] },
  ];
  const items = expandTargets(entries, { themes: ['light'] });
  const controller = new AbortController();

  await assert.rejects(
    runCapture({
      platform: 'ios',
      outDir,
      runName: 'aborted-run',
      items,
      signal: controller.signal,
      driver: {
        async capture() {
          controller.abort(new Error('SIGINT'));
          return { picture: { png: Buffer.from('fake-png') }, targets: [] };
        },
      },
    }),
    /SIGINT|abort/i,
  );

  assert.deepEqual(readdirSync(outDir), []);
});

test('Android tap-target audit flags clickable or testID-bearing nodes under 48dp', () => {
  // At 480 dpi (3x scale), 48dp = 144px; 143px = 47.7dp (< 48dp).
  const xml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
  <node index="0" text="" resource-id="login.log-in" class="android.view.ViewGroup" content-desc="Log in" clickable="true" enabled="true" selected="false" bounds="[0,0][300,144]" />
  <node index="1" text="" resource-id="login.forgot-password" class="android.view.ViewGroup" content-desc="Forgot password" clickable="true" enabled="true" selected="false" bounds="[0,200][300,343]" />
  <node index="2" text="Title" resource-id="" class="android.widget.TextView" content-desc="" clickable="false" enabled="true" selected="false" bounds="[0,400][200,450]" />
  </hierarchy>`;

  const results = auditAndroidTargets(xml, 480);
  assert.equal(results.length, 2);
  assert.equal(results[0].id, 'login.log-in');
  assert.equal(results[0].flagged, false);
  assert.equal(results[1].id, 'login.forgot-password');
  assert.equal(results[1].flagged, true);
  assert.ok(results[1].heightDp < 48);
});

// One uiautomator dump: each node is [resource-id, text, clickable, bounds].
function dumpXml(nodes) {
  const body = nodes
    .map(
      ([id, text, clickable, bounds]) =>
        `<node index="0" text="${text}" resource-id="${id}" class="android.view.View" content-desc="" clickable="${clickable}" enabled="true" selected="false" bounds="${bounds}" />`,
    )
    .join('');
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${body}</hierarchy>`;
}
const SHELL = [
  ['', '', false, '[0,0][1440,3120]'],
  ['me.momentlens.app.test:id/action_bar_root', '', false, '[0,0][1440,3120]'],
  ['android:id/content', '', false, '[0,0][1440,3120]'],
];
const INDEX = dumpXml([
  ...SHELL,
  ['', 'Screen catalog', false, '[60,200][700,300]'],
  ['catalog.login', '', true, '[0,400][1440,560]'],
]);
const PENDING = dumpXml([...SHELL, ['catalog-pending', '', false, '[0,0][1440,3120]']]);
// Expo's launcher, which a development build opens after a stop and which ignores app links.
const LAUNCHER = dumpXml([
  ...SHELL,
  ['', 'DEVELOPMENT SERVERS', false, '[60,500][700,560]'],
  ['', 'http://localhost:8081', true, '[60,900][1380,1060]'],
]);
const HOME = dumpXml([...SHELL, ['', 'Events', false, '[60,200][400,300]']]);
const DEV_CLIENT = 'momentlens-test://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081';
const metroUp = async () => 'packager-status:running';
const screenXml = (id, y = 400) => dumpXml([...SHELL, [id, '', true, `[0,${y}][1440,${y + 168}]`]]);
const ERROR = dumpXml([
  ...SHELL,
  ['', 'Render Error', false, '[0,100][1440,200]'],
  ['', 'Maximum update depth exceeded. This can happen when...', false, '[0,300][1440,500]'],
  ['', 'Dismiss', true, '[0,2900][720,3000]'],
  ['', 'Minimize', true, '[720,2900][1440,3000]'],
]);

test('Android audit skips native views inside a bottom-nav item but keeps app controls', () => {
  // At 480 dpi (3x scale), 48dp = 144px.
  const xml = dumpXml([
    ['me.momentlens.app.test:id/navigation_bar_item_icon_view', '', false, '[100,2900][171,2971]'],
    [
      'me.momentlens.app.test:id/navigation_bar_item_large_label_view',
      'Events',
      false,
      '[80,2980][210,3028]',
    ],
    ['me.momentlens.app.test:id/navigation_bar_item', '', true, '[0,2860][360,3100]'],
    ['android:id/content', '', false, '[0,0][1440,3120]'],
    // A Text with onPress reports clickable="false" but is still a control.
    ['login.forgot-password', 'Forgot password?', false, '[0,200][400,267]'],
    ['login.email', '', true, '[0,400][1200,474]'],
  ]);
  const results = auditAndroidTargets(xml, 480);
  assert.deepEqual(
    results.map((r) => [r.id, r.flagged]),
    [
      ['me.momentlens.app.test:id/navigation_bar_item', false],
      ['login.forgot-password', true],
      ['login.email', true],
    ],
  );
});

test('classifyAndroidScreen tells the index, the waiting view, the error overlay and a screen apart', () => {
  const kind = (xml) => classifyAndroidScreen(parseUiDump(xml));
  assert.equal(kind(INDEX), 'index');
  assert.equal(kind(PENDING), 'pending');
  assert.equal(kind(ERROR), 'error');
  assert.equal(kind(screenXml('login.email')), 'screen');
  // A spinner-only loading screen has no label or testID, and is still a screen.
  assert.equal(kind(dumpXml([...SHELL, ['', '', false, '[600,1400][840,1640]']])), 'screen');
  // A sheet drawn over the waiting view has its own controls, so it is the screen.
  assert.equal(
    kind(
      dumpXml([
        ...SHELL,
        ['catalog-pending', '', false, '[0,0][1440,3120]'],
        ['attendee-sheet.close', '', true, '[1200,1600][1368,1768]'],
      ]),
    ),
    'screen',
  );
});

test('negative: waitForAndroidScreen never returns the index, the waiting view or a moving frame', async () => {
  const reads = [
    INDEX,
    PENDING,
    screenXml('events.join-with-code', 900),
    screenXml('events.join-with-code', 600),
    screenXml('events.join-with-code', 400),
    screenXml('events.join-with-code', 400),
  ];
  let read = 0;
  let shots = 0;
  const result = await waitForAndroidScreen({
    dump: async () => reads[Math.min(read++, reads.length - 1)],
    screenshot: async () => Buffer.from(`shot-${++shots}`),
    want: 'screen',
    timeoutMs: 5_000,
    pollMs: 0,
  });
  assert.equal(result.landed, true);
  assert.equal(result.settled, true);
  assert.equal(result.xml, reads[5]);
  // The screenshot taken between reads 5 and 6, the first identical pair.
  assert.equal(result.png.toString(), 'shot-3');
  assert.equal(read, 6);
});

test('negative: waitForAndroidScreen reports a waiting view that never opens, and stops at the error overlay', async () => {
  const stuck = await waitForAndroidScreen({
    dump: async () => PENDING,
    screenshot: async () => Buffer.from('x'),
    want: 'screen',
    timeoutMs: 20,
    pollMs: 1,
  });
  assert.equal(stuck.landed, false);
  assert.equal(stuck.kind, 'pending');

  let reads = 0;
  const error = await waitForAndroidScreen({
    dump: async () => (reads++, ERROR),
    screenshot: async () => Buffer.from('x'),
    want: 'screen',
    timeoutMs: 5_000,
    pollMs: 1,
  });
  assert.equal(error.landed, false);
  assert.equal(error.kind, 'error');
  assert.equal(reads, 1);

  let y = 0;
  const moving = await waitForAndroidScreen({
    dump: async () => screenXml('upload.progress', (y += 10)),
    screenshot: async () => Buffer.from('x'),
    want: 'screen',
    timeoutMs: 20,
    pollMs: 1,
  });
  assert.equal(moving.landed, true);
  assert.equal(moving.settled, false);
});

const mark = (item, route = item.route) =>
  `MLCATALOG ${JSON.stringify({ screen: item.screen, state: item.state, role: item.role, theme: item.theme, route })}\n`;

// A phone that opens each link a moment after it is sent, and whose app then says in the log which
// screen has drawn. After a stop it shows Expo's launcher and drops app links until the dev-client
// link loads the app (unless `metroReachable` is false). A screen in `silent` never says it has
// drawn until the app has started that many times. `opens` sends a screen's link to another route.
// The part of `dumpsys window policy` the driver reads, as the Pixel 7 Pro prints it.
const windowPolicy = (locked) =>
  `    KeyguardServiceDelegate\n      showing=${locked}\n      occluded=false\n      interactiveState=INTERACTIVE_STATE_AWAKE\n`;

function fakePhone({
  screens,
  silent = {},
  opens = {},
  metroReachable = true,
  policy = windowPolicy(false),
} = {}) {
  const log = [];
  const settings = new Map([['window_animation_scale', '1.0']]);
  const logcat = new PassThrough();
  let showing = screenXml('stale.previous-run');
  let starts = 0;
  let onLauncher = false;
  const adbRun = (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('pm path')) return 'package:/data/app/base.apk\n';
    if (cmd.includes('dumpsys window policy')) return policy;
    if (cmd.includes('wm density')) return 'Physical density: 480\n';
    if (cmd.includes('settings')) {
      const [, , verb, , name, value] = args;
      if (verb === 'get') return `${settings.get(name) ?? 'null'}\n`;
      if (verb === 'put') settings.set(name, value);
      if (verb === 'delete') settings.delete(name);
      return '';
    }
    if (cmd.includes('force-stop')) {
      starts += 1;
      showing = LAUNCHER;
      onLauncher = true;
      log.push('force-stop');
      return '';
    }
    if (cmd.includes('reverse')) return '';
    if (cmd.includes('am start')) {
      const url = args[args.indexOf('-d') + 1].slice(1, -1);
      log.push(url);
      if (url === DEV_CLIENT) {
        onLauncher = !metroReachable;
        showing = metroReachable ? HOME : LAUNCHER;
        return 'Status: ok\n';
      }
      if (onLauncher) return 'Status: ok\n';
      const link = new URL(url);
      const item = { screen: decodeURIComponent(link.pathname.slice(1)) };
      for (const key of ['state', 'role', 'theme']) item[key] = link.searchParams.get(key);
      if (starts < (silent[item.screen] ?? 0)) {
        showing = PENDING;
        return 'Status: ok\n';
      }
      setTimeout(() => {
        showing = screens[item.screen];
        logcat.write(mark(item, opens[item.screen] ?? `(app)/${item.screen}`));
      }, 5);
      return 'Status: ok\n';
    }
    if (cmd.includes('uiautomator')) return showing;
    if (cmd.includes('screencap')) return Buffer.from(showing);
    throw new Error(`unexpected adb ${cmd}`);
  };
  // The program on the phone. It stops answering after `answers` snapshots.
  const openReader =
    (answers = Infinity) =>
    async () => ({
      async snapshot() {
        if (answers-- <= 0) throw new Error("the phone's reader stopped (137)");
        const png = Buffer.from(showing);
        return { xml: showing, still: true, picture: Promise.resolve({ png }) };
      },
      close() {},
    });
  const openLog = () => ({ stdout: logcat, kill: () => log.push('log closed') });
  return { adbRun, log, settings, openLog, openReader };
}

function androidDriver(phone, { said = [], answers, ...options } = {}) {
  return createAndroidDriver({
    adbRun: phone.adbRun,
    timeouts: { coldStart: 200, open: 60 },
    pollMs: 1,
    metroStatus: metroUp,
    openLog: phone.openLog,
    openReader: phone.openReader(answers),
    keepFile: join(makeTempOutDir(), 'animations.json'),
    say: (line) => said.push(line),
    ...options,
  });
}

const target = (screen, themes = ['light']) =>
  expandTargets([{ screen, route: `(app)/${screen}`, states: ['loaded'] }], { themes });

test('negative: the Android driver saves each screen it asked for, with one link for each', async () => {
  const screens = { login: screenXml('login.email'), events: screenXml('events.join-with-code') };
  const phone = fakePhone({ screens });
  const driver = androidDriver(phone);
  const items = [...target('login', ['light', 'dark']), ...target('events', ['light', 'dark'])];
  const ids = { login: 'login.email', events: 'events.join-with-code' };
  for (const item of items) {
    const result = await driver.capture(item);
    assert.equal(result.status, 'ok', item.url);
    assert.equal((await result.picture).png.toString(), screens[item.screen], item.url);
    assert.equal(result.targets.at(-1).id, ids[item.screen], item.url);
  }
  await driver.close();
  const links = items.map((item) => item.url);
  assert.deepEqual(phone.log, ['force-stop', DEV_CLIENT, ...links, 'log closed']);
});

test('negative: a locked phone stops the run before it opens anything', () => {
  const phone = fakePhone({ screens: {}, policy: windowPolicy(true) });
  assert.throws(() => androidDriver(phone), /The phone is locked/);
  assert.deepEqual(phone.log, []);
  assert.equal(screenIsLocked('interactiveState=INTERACTIVE_STATE_SLEEP'), true);
  assert.equal(screenIsLocked(windowPolicy(false)), false);
});

test('the Android driver goes on with uiautomator when the reader is missing or stops, and says so', async () => {
  const screens = { login: screenXml('login.email'), events: screenXml('events.join-with-code') };

  const said = [];
  const phone = fakePhone({ screens });
  const driver = androidDriver(phone, {
    said,
    openReader: async () => {
      throw new Error('no Android SDK found (ANDROID_HOME)');
    },
  });
  const [login] = target('login');
  const [events] = target('events');
  const slow = await driver.capture(login);
  assert.equal(slow.status, 'ok');
  assert.equal((await slow.picture).png.toString(), screens.login);
  assert.match(said.join('\n'), /uiautomator, which is slower: no Android SDK/);

  const later = [];
  const stops = androidDriver(fakePhone({ screens }), { said: later, answers: 1 });
  assert.equal((await stops.capture(login)).status, 'ok');
  assert.deepEqual(later, []);
  const after = await stops.capture(events);
  assert.equal(after.status, 'ok');
  assert.equal((await after.picture).png.toString(), screens.events);
  assert.match(later.join('\n'), /uiautomator from here on: the phone's reader stopped \(137\)/);
});

test('negative: a screen that never draws, or opens another route, is retried after a restart, then reported, never audited', async () => {
  const screens = { photo: screenXml('photo.back'), venue: screenXml('venue-qr.share') };
  const [photo] = target('photo');
  const [venue] = target('venue');

  // Draws only after a second start: the driver's retry restarts the app and gets it.
  const recovers = fakePhone({ screens, silent: { photo: 2 } });
  const retried = await androidDriver(recovers).capture(photo);
  assert.equal(retried.status, 'ok');
  assert.equal((await retried.picture).png.toString(), screens.photo);
  assert.equal(recovers.log.filter((l) => l === 'force-stop').length, 2);

  const never = fakePhone({ screens, silent: { venue: Infinity } });
  const failed = await androidDriver(never).capture(venue);
  assert.equal(failed.status, 'not-rendered');
  assert.deepEqual(failed.targets, []);
  assert.match(failed.detail, /never said this screen had drawn/);
  assert.equal((await failed.picture).png.toString(), PENDING);
  assert.equal(never.log.filter((l) => l === 'force-stop').length, 2);

  const elsewhere = fakePhone({ screens, opens: { venue: '(app)/(tabs)/(events)/index' } });
  const redirected = await androidDriver(elsewhere).capture(venue);
  assert.equal(redirected.status, 'not-rendered');
  assert.deepEqual(redirected.targets, []);
  assert.equal(redirected.detail, 'the app opened (app)/(tabs)/(events)/index instead');
});

test('negative: the Android driver stops at once when Metro is down, and reports a launcher it never leaves', async () => {
  const screens = { login: screenXml('login.email') };
  const [login] = target('login');

  const noMetro = fakePhone({ screens });
  const down = androidDriver(noMetro, {
    metroStatus: async () => {
      throw new Error('fetch failed');
    },
  });
  await assert.rejects(down.capture(login), /Metro is not answering at http:\/\/localhost:8081/);
  assert.deepEqual(noMetro.log, []);

  const unreachable = fakePhone({ screens, metroReachable: false });
  const result = await androidDriver(unreachable, {
    timeouts: { coldStart: 30, open: 30 },
  }).capture(login);
  assert.equal(result.status, 'not-rendered');
  assert.match(result.detail, /stayed on Expo's launcher/);
  assert.equal(unreachable.log.includes(login.url), false);
});

test('negative: a phone gets its own animation settings back, even after a run that was killed', async () => {
  const phone = fakePhone({ screens: { login: screenXml('login.email') } });
  const adb = (...args) => phone.adbRun(args);
  const keepFile = join(makeTempOutDir(), 'animations.json');
  const own = () => Object.fromEntries(phone.settings);
  const before = own();

  const driver = androidDriver(phone, { keepFile });
  await driver.capture(target('login')[0]);
  assert.equal(phone.settings.get('window_animation_scale'), '0');
  assert.equal(phone.settings.get('animator_duration_scale'), '0');
  await driver.close();
  assert.deepEqual(own(), before);
  assert.equal(existsSync(keepFile), false);

  // Killed: nothing restored them. The next run must not take the zeros for the phone's own.
  pauseAnimations(adb, keepFile);
  pauseAnimations(adb, keepFile)();
  assert.deepEqual(own(), before);
});

test('createMarkStream finds the line of the screen it expects, however the log is cut', async () => {
  const stream = new PassThrough();
  const marks = createMarkStream(stream);
  const [light, dark] = target('photo', ['light', 'dark']);
  const drawn = marks.expect(dark, { timeoutMs: 1_000 });
  const line = mark(dark, '(app)/photo');
  stream.write(`I ReactNativeJS: MLCATALOG {not json}\n${mark(light)}12-22 I ReactNativeJS: `);
  stream.write(line.slice(0, 30));
  stream.write(`${line.slice(30)}`);
  assert.equal((await drawn).theme, 'dark');
  assert.equal(await marks.expect(light, { timeoutMs: 5 }), null);
});

test('negative: wrongScreen refuses silence and another route, and passes the route that was asked for', () => {
  const [item] = target('photo');
  assert.match(wrongScreen(null, item), /never said/);
  assert.match(wrongScreen({ route: '(app)/index' }, item), /opened \(app\)\/index instead/);
  assert.equal(wrongScreen({ route: '(app)/photo' }, item), null);
});

test('runCapture lists screens that did not open in the summary and counts them', async () => {
  const outDir = makeTempOutDir();
  const items = expandTargets(
    [
      { screen: 'login', states: ['loaded'] },
      { screen: 'photo', states: ['loaded'] },
    ],
    { themes: ['light'] },
  );
  const driver = {
    async capture(item) {
      if (item.screen === 'photo') {
        return {
          picture: { png: Buffer.from('p') },
          targets: [],
          status: 'not-rendered',
          detail: 'the app opened (app)/(tabs)/(events)/index instead',
        };
      }
      return { picture: { png: Buffer.from('l') }, targets: [], status: 'ok' };
    },
  };
  const result = await runCapture({ platform: 'android', outDir, runName: 'run', items, driver });
  assert.equal(result.notRenderedCount, 1);
  const md = readFileSync(join(result.outDir, 'summary.md'), 'utf8');
  assert.match(md, /Screens captured: 1 of 2/);
  assert.match(
    md,
    /## Screens that did not open[\s\S]*photo\/loaded-admin-light\.png: the app opened/,
  );
});

test('iOS tap-target audit flags interactive or testID-bearing nodes under 44pt', () => {
  const hierarchy = {
    attributes: { bounds: '[0,0][393,852]' },
    children: [
      {
        attributes: {
          'resource-id': 'login.log-in',
          accessibilityText: 'Log in',
          clickable: true,
          bounds: '[16,600][377,650]',
        },
        children: [],
      },
      {
        attributes: {
          'resource-id': 'login.forgot-password',
          accessibilityText: 'Forgot password',
          clickable: true,
          bounds: '[16,660][180,695]',
        },
        children: [],
      },
      {
        attributes: {
          accessibilityText: 'Heading',
          clickable: false,
          bounds: '[16,100][200,124]',
        },
        children: [],
      },
    ],
  };

  const results = auditIosTargets(hierarchy);
  assert.equal(results.length, 2);
  assert.equal(results[0].id, 'login.log-in');
  assert.equal(results[0].flagged, false);
  assert.equal(results[1].id, 'login.forgot-password');
  assert.equal(results[1].flagged, true);
  assert.equal(results[1].heightPt, 35);
});

test('loadCatalogEntries parses all routes from apps/mobile/src/features/catalog/entries.ts', () => {
  const entries = loadCatalogEntries();
  assert.ok(entries.length >= 54, `expected >= 54 entries, got ${entries.length}`);
  const byScreen = new Map(entries.map((e) => [e.screen, e]));
  assert.deepEqual(byScreen.get('login')?.states, ['loaded']);
  assert.deepEqual(byScreen.get('events')?.states, ['loading', 'empty', 'loaded', 'error']);
  assert.deepEqual(byScreen.get('event-media')?.roles, ['admin', 'photographer', 'guest']);
  assert.deepEqual(byScreen.get('event-home')?.sameLook, [['loaded', 'dnp-subject']]);
  // A link to the Create tab's route goes on to Events, so that is the route to wait for.
  assert.equal(byScreen.get('create')?.route, '(app)/(tabs)/(events)/index');
  assert.deepEqual(byScreen.get('photo')?.states, [
    'loading',
    'loaded',
    'error',
    'dnp-subject',
    'dnp-other',
  ]);
  assert.deepEqual(byScreen.get('event-preferences-dnp')?.states, [
    'loading',
    'empty',
    'loaded',
    'error',
    'dnp-subject',
  ]);
});

test('iOS tap-target audit handles Maestro MCP compact hierarchy and ignores zero-size nodes', () => {
  const compactHierarchy = {
    ui_schema: { platform: 'ios' },
    elements: [
      {
        b: '[0,0][402,874]',
        a11y: 'MomentLens Test',
        c: [
          {
            b: '[16,600][386,650]',
            rid: 'login.log-in',
            a11y: 'Log in',
            clickable: true,
          },
          {
            b: '[14,64][55,105]',
            rid: 'event-header.back-to-events',
            a11y: 'Back to Events',
          },
          {
            b: '[0,0][0,0]',
            rid: 'hidden.zero-size',
          },
          {
            b: '[16,120][200,150]',
            txt: 'Plain label',
          },
        ],
      },
    ],
  };

  const results = auditIosTargets(compactHierarchy);
  assert.equal(results.length, 2);
  assert.equal(results[0].id, 'login.log-in');
  assert.equal(results[0].flagged, false);
  assert.equal(results[1].id, 'event-header.back-to-events');
  assert.equal(results[1].widthPt, 41);
  assert.equal(results[1].heightPt, 41);
  assert.equal(results[1].flagged, true);
});

test('extractMcpHierarchy parses single-item, first-call multi-item, and error responses', () => {
  const single = extractMcpHierarchy({
    result: {
      content: [
        { type: 'text', text: JSON.stringify({ ui_schema: {}, elements: [{ b: '[0,0][1,1]' }] }) },
      ],
    },
  });
  assert.equal(single.elements.length, 1);

  const firstCall = extractMcpHierarchy({
    result: {
      content: [
        { type: 'text', text: 'Important: Maestro Viewer is available at http://127.0.0.1:9999/.' },
        {
          type: 'text',
          text: JSON.stringify({ ui_schema: {}, elements: [{ b: '[0,0][402,874]' }] }),
        },
      ],
    },
  });
  assert.equal(firstCall.elements[0].b, '[0,0][402,874]');

  assert.throws(
    () =>
      extractMcpHierarchy({
        result: {
          isError: true,
          content: [{ type: 'text', text: 'device offline' }],
        },
      }),
    /device offline/,
  );
});

// One iOS screen's tree: a clock in the status bar, and one thing under it unless it is blank.
const iosTree = (y, clock = '9:41') => ({
  elements: [
    {
      b: '[0,0][402,874]',
      a11y: 'MomentLens Test',
      c: [
        { b: '[0,0][402,54]', c: [{ b: '[55,22][92,42]', a11y: clock }] },
        { b: '[348,96][374,122]', rid: 'gearshape.fill', a11y: 'gearshape.fill' },
        ...(y === null ? [] : [{ b: `[16,${y}][386,${y + 60}]`, rid: 'events.list' }]),
      ],
    },
  ],
});
// Hands out one value after another, and the last one again after that.
const inTurn = (values) => {
  let at = 0;
  return async () => values[Math.min(at++, values.length - 1)];
};

test('negative: settleIos never returns a moving or blank screen as settled', async () => {
  const shots = ['blank', 'blank', 'sliding', 'there', 'there'].map((name) => Buffer.from(name));
  const settled = await settleIos({
    shoot: inTurn(shots),
    inspect: inTurn([iosTree(null), iosTree(null), iosTree(150), iosTree(150, '9:42')]),
    gapMs: 0,
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.png.toString(), 'there');
  assert.equal(settled.hierarchy.elements[0].c[2].b, '[16,150][386,210]');

  let frame = 0;
  const moving = await settleIos({
    shoot: async () => Buffer.from(`frame-${++frame}`),
    inspect: async () => iosTree(100 + frame),
    gapMs: 1,
    maxMs: 20,
  });
  assert.equal(moving.settled, false);

  const blank = await settleIos({
    shoot: async () => Buffer.from('blank'),
    inspect: async () => iosTree(null),
    gapMs: 1,
    maxMs: 20,
  });
  assert.equal(blank.settled, false);
});

test('settleIos takes a spinner after two equal trees while loading, and three otherwise', async () => {
  for (const [loading, trees] of [
    [true, 2],
    [false, 3],
  ]) {
    let shots = 0;
    let reads = 0;
    const result = await settleIos({
      shoot: async () => Buffer.from(`turn-${++shots}`),
      inspect: async () => (reads++, iosTree(150)),
      changed: () => 0.001,
      loading,
      gapMs: 0,
    });
    assert.equal(result.settled, true);
    assert.equal(result.moving, true);
    assert.equal(reads, trees);
  }
});

test('negative: settleIos waits for a photo that fades in under a tree that does not change', async () => {
  let shots = 0;
  // Each fade step changes 5% of the screen, far more than a spinner does.
  const steps = [0.05, 0.05, 0.05, 0.05, 0];
  const result = await settleIos({
    shoot: async () => Buffer.from(`step-${++shots}`),
    inspect: async () => iosTree(150),
    changed: () => steps.shift(),
    gapMs: 0,
  });
  assert.equal(result.settled, true);
  assert.equal(result.png.toString(), 'step-6');
});

test('negative: settleIos takes the second picture only after the tree is read', async () => {
  const order = [];
  await settleIos({
    shoot: async () => (order.push('picture'), Buffer.from('same')),
    inspect: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      order.push('tree');
      return iosTree(150);
    },
    gapMs: 0,
  });
  assert.deepEqual(order, ['picture', 'tree', 'picture']);
});

test('expandTargets lists every light screen before the first dark one', () => {
  const items = expandTargets([
    { screen: 'login', states: ['loaded'] },
    { screen: 'photo', states: ['loading', 'loaded'], roles: ['guest'] },
  ]);
  assert.deepEqual(
    items.map((item) => `${item.theme} ${item.screen} ${item.role} ${item.state}`),
    ['light', 'dark'].flatMap((theme) => [
      `${theme} login admin loaded`,
      `${theme} photo guest loading`,
      `${theme} photo guest loaded`,
    ]),
  );
  assert.equal(
    items[1].url,
    'momentlens-test://catalog/photo?state=loading&role=guest&theme=light',
  );
});

test('findShifted reports a screen whose buttons sit elsewhere in dark, or are missing', () => {
  const at = (theme, buttons) => ({
    ...{ screen: 'attendees', state: 'loaded', role: 'admin', theme, status: 'ok' },
    buttons: buttons.map(([id, y]) => ({ id, label: '', bounds: [17, y, 372, y + 40] })),
  });
  const shifted = (light, dark) =>
    findShifted([at('light', light), at('dark', dark)], (capture) => capture.buttons).length;
  const header = [
    ['search', 132],
    ['all', 172],
  ];
  // The native header was missing, so everything sat 52 points higher.
  assert.equal(
    shifted(header, [
      ['search', 80],
      ['all', 120],
    ]),
    1,
  );
  assert.equal(shifted(header, header.slice(1)), 1);
  // The same buttons read in another order, a point apart.
  assert.equal(
    shifted(header, [
      ['all', 173],
      ['search', 132],
    ]),
    0,
  );
  assert.equal(findShifted([at('light', header)], (capture) => capture.buttons).length, 0);
  // A row behind the tab bar, which only one theme's taller page lists.
  const tabs = [...header, ['tab', 700]];
  assert.equal(shifted(tabs, [...tabs, ['hidden-row', 710]]), 0);
  assert.equal(shifted(tabs, [...tabs, ['new-row', 400]]), 1);
});

test('findTwins reports two states with one picture, unless the entry says they look alike', () => {
  const capture = (state, hash, over) => ({
    ...{ screen: 'photo', state, role: 'guest', theme: 'light', status: 'ok', hash },
    ...over,
  });
  const items = [{ screen: 'photo', sameLook: [['loaded', 'dnp-subject']] }];
  const states = (captures, looksLike) =>
    findTwins(captures, items, looksLike).map((twin) => twin.states);
  assert.deepEqual(states([capture('loading', 'a'), capture('error', 'a')]), [
    ['loading', 'error'],
  ]);
  assert.deepEqual(states([capture('loaded', 'a'), capture('dnp-subject', 'a')]), []);
  assert.deepEqual(states([capture('loading', 'a'), capture('error', 'b')]), []);
  // A colour level apart: the bytes differ and the picture does not.
  assert.deepEqual(
    states([capture('loading', 'a'), capture('error', 'b')], () => true),
    [['loading', 'error']],
  );
  assert.deepEqual(states([capture('loading', 'a'), capture('error', 'a', { theme: 'dark' })]), []);
  // What the phone showed in place of two screens that never opened says nothing about them.
  const lost = { status: 'not-rendered' };
  assert.deepEqual(states([capture('loading', 'a', lost), capture('error', 'a', lost)]), []);
});

test('negative: looksAlike sees through a spinner that stopped at another angle', () => {
  // A load that failed and still shows the loading spinner.
  assert.equal(looksAlike({ moving: true }, { moving: true }, 0.0004), true);
  // Where one of them stands still, the same small difference is a changed word.
  assert.equal(looksAlike({}, { moving: true }, 0.0004), false);
  assert.equal(looksAlike({}, {}, 0.0004), false);
  assert.equal(looksAlike({}, {}, 0), true);
  assert.equal(looksAlike({ moving: true }, { moving: true }, 0.01), false);
});

test('negative: runCapture counts look-alike states and lists them in the summary', async () => {
  const outDir = makeTempOutDir();
  const items = expandTargets([{ screen: 'photo', states: ['loading', 'error', 'loaded'] }], {
    themes: ['light'],
  });
  const driver = {
    async capture({ state }) {
      const png = Buffer.from(state === 'loaded' ? 'photo' : 'spinner');
      return { picture: Promise.resolve({ png }), targets: [] };
    },
  };
  const result = await runCapture({ platform: 'ios', outDir, runName: 'run', items, driver });
  assert.equal(result.twinCount, 1);
  const md = readFileSync(join(result.outDir, 'summary.md'), 'utf8');
  assert.match(md, /- photo, admin, light: loading and error/);
});

test('runCapture captures a screen that looks wrong once more, and reports it only if it still does', async () => {
  const items = expandTargets([{ screen: 'events', states: ['loaded', 'error'] }]);
  const run = async (blanks) => {
    const seen = [];
    const driver = {
      async capture({ state, theme }) {
        seen.push(`${state} ${theme}`);
        // The first pictures of the light error screen are blank, as when the Mac stops drawing.
        const blank = state === 'error' && theme === 'light' && blanks-- > 0;
        const button = { id: 'events.retry', label: '', bounds: [0, 100, 90, 130], flagged: true };
        return {
          picture: Promise.resolve({ png: Buffer.from(`${blank} ${state} ${theme}`) }),
          targets: blank ? [] : [button],
        };
      },
    };
    const outDir = makeTempOutDir();
    const result = await runCapture({ platform: 'ios', outDir, runName: 'run', items, driver });
    return { ...result, seen };
  };

  const once = await run(1);
  assert.deepEqual(once.seen.slice(4), ['error light', 'error dark']);
  assert.equal(once.shiftedCount, 0);
  assert.equal(once.count, 4);
  // The second picture replaces the first, and its buttons are the ones audited.
  assert.equal(
    readFileSync(join(once.outDir, 'events/error-admin-light.png'), 'utf8'),
    'false error light',
  );
  assert.equal(once.flaggedCount, 4);

  const twice = await run(2);
  assert.equal(twice.seen.length, 6);
  assert.equal(twice.shiftedCount, 1);
  assert.equal(twice.flaggedCount, 3);
});

test('negative: --out with a path is refused before the first screen', () => {
  const script = fileURLToPath(new URL('capture.mjs', import.meta.url));
  const run = spawnSync(process.execPath, [script, '--platform', 'ios', '--out', 'runs/one'], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--out is a folder name inside \.capture\/, not a path: runs\/one/);
});

test("iOS tap-target audit skips the status bar and Apple's own symbols", () => {
  const prefixes = loadTestIdPrefixes();
  for (const ours of ['album', 'event', 'login', 'photo-viewer'])
    assert.ok(prefixes.has(ours), ours);
  const hierarchy = {
    elements: [
      {
        b: '[0,0][402,874]',
        c: [
          { b: '[304,23][327,41]', rid: 'wifi', a11y: 'Wi-Fi' },
          { b: '[186,800][216,831]', rid: 'photo.stack', a11y: 'Stack of photos' },
          { b: '[16,223][63,257]', rid: 'album.chip-all', a11y: 'All sub-events' },
        ],
      },
    ],
  };
  assert.deepEqual(
    auditIosTargets(hierarchy, prefixes).map((found) => [found.id, found.flagged]),
    [['album.chip-all', true]],
  );
});

test('runCapture always invokes driver.close() on success and failure', async () => {
  const entries = [{ screen: 'login', route: '(auth)/login', href: '/login', states: ['loaded'] }];
  const items = expandTargets(entries, { themes: ['light'] });

  let closedOnSuccess = 0;
  const outSuccess = makeTempOutDir();
  await runCapture({
    platform: 'ios',
    outDir: outSuccess,
    runName: 'ok-run',
    items,
    driver: {
      async capture() {
        return { picture: { png: Buffer.from('fake-png') }, targets: [] };
      },
      async close() {
        closedOnSuccess += 1;
      },
    },
  });
  assert.equal(closedOnSuccess, 1);

  let closedOnFail = 0;
  const outFail = makeTempOutDir();
  await assert.rejects(
    runCapture({
      platform: 'ios',
      outDir: outFail,
      runName: 'fail-run',
      items,
      driver: {
        async capture() {
          throw new Error('boom');
        },
        async close() {
          closedOnFail += 1;
        },
      },
    }),
    /boom/,
  );
  assert.equal(closedOnFail, 1);
});
