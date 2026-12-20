import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  auditAndroidTargets,
  auditIosTargets,
  classifyAndroidScreen,
  createAndroidDriver,
  expandTargets,
  extractMcpHierarchy,
  loadCatalogEntries,
  runCapture,
  waitForAndroidScreen,
  waitForStableIosHierarchy,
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
            return { png: Buffer.from('fake-png'), targets: [] };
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
          return { png: Buffer.from('fake-png'), targets: [] };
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

// A phone that takes `lag` dumps to act on each link, as the Pixel did when links piled up. After a
// stop it shows Expo's launcher and drops app links until the dev-client link loads the app (unless
// `metroReachable` is false). A screen in `stuck` shows only the catalog's waiting view until the
// app has started that many times; the driver's first stop is start number one.
function fakePhone({ lag = 2, screens, stuck = {}, metroReachable = true } = {}) {
  const log = [];
  let showing = screenXml('stale.previous-run');
  const queue = [];
  let starts = 0;
  let onLauncher = false;
  const target = (url) => {
    if (url === DEV_CLIENT) return metroReachable ? HOME : LAUNCHER;
    if (url === 'momentlens-test://catalog') return INDEX;
    const screen = decodeURIComponent(url.match(/catalog\/([^?]+)/)[1]);
    if (starts < (stuck[screen] ?? 0)) return PENDING;
    return screens[screen];
  };
  const adbRun = (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('pm path')) return 'package:/data/app/base.apk\n';
    if (cmd.includes('wm density')) return 'Physical density: 480\n';
    if (cmd.includes('force-stop')) {
      starts += 1;
      queue.length = 0;
      showing = LAUNCHER;
      onLauncher = true;
      log.push('force-stop');
      return '';
    }
    if (cmd.includes('reverse')) return '';
    if (cmd.includes('am start')) {
      const url = args[args.indexOf('-d') + 1].slice(1, -1);
      log.push(url);
      if (url === DEV_CLIENT) onLauncher = !metroReachable;
      else if (onLauncher) return 'Status: ok\n';
      queue.push({ xml: target(url), wait: lag });
      return 'Status: ok\n';
    }
    if (cmd.includes('uiautomator')) {
      const next = queue[0];
      if (next && next.wait-- <= 0) {
        queue.shift();
        showing = next.xml;
      } else if (next && ![INDEX, HOME, LAUNCHER].includes(next.xml) && next.wait === 0) {
        showing = PENDING;
      }
      return showing;
    }
    if (cmd.includes('screencap')) return Buffer.from(showing);
    throw new Error(`unexpected adb ${cmd}`);
  };
  return { adbRun, log };
}

test('negative: the Android driver saves each screen it asked for, even on a slow phone', async () => {
  const screens = { login: screenXml('login.email'), events: screenXml('events.join-with-code') };
  const phone = fakePhone({ lag: 3, screens });
  const driver = createAndroidDriver({
    adbRun: phone.adbRun,
    timeouts: { coldStart: 2_000, open: 2_000 },
    pollMs: 0,
    metroStatus: metroUp,
  });
  const items = expandTargets(
    [
      { screen: 'login', states: ['loaded'] },
      { screen: 'events', states: ['loaded'] },
    ],
    { themes: ['light', 'dark'] },
  );
  const ids = { login: 'login.email', events: 'events.join-with-code' };
  for (const item of items) {
    const result = await driver.capture(item);
    assert.equal(result.status, 'ok', item.url);
    assert.equal(result.png.toString(), screens[item.screen], item.url);
    assert.equal(result.targets.at(-1).id, ids[item.screen], item.url);
  }
  // A stop, the dev-client link, then the index before every target link, one link in flight.
  assert.deepEqual(phone.log.slice(0, 2), ['force-stop', DEV_CLIENT]);
  const links = phone.log.slice(2);
  assert.equal(links.length, items.length * 2);
  links.forEach((url, i) => {
    assert.equal(url === 'momentlens-test://catalog', i % 2 === 0, url);
  });
});

test('negative: a screen that never opens is retried after a restart, then reported, never audited', async () => {
  const screens = { photo: screenXml('photo.back'), venue: screenXml('venue-qr.share') };
  const timeouts = { coldStart: 200, open: 100 };

  // Opens only after a second start: the driver's retry restarts the app and gets it.
  const recovers = fakePhone({ lag: 1, screens, stuck: { photo: 2 } });
  const driver = createAndroidDriver({
    adbRun: recovers.adbRun,
    timeouts,
    pollMs: 1,
    metroStatus: metroUp,
  });
  const [photo] = expandTargets([{ screen: 'photo', states: ['loaded'] }], { themes: ['light'] });
  const retried = await driver.capture(photo);
  assert.equal(retried.status, 'ok');
  assert.equal(retried.png.toString(), screens.photo);
  assert.equal(recovers.log.filter((l) => l === 'force-stop').length, 2);

  const never = fakePhone({ lag: 1, screens, stuck: { venue: Infinity } });
  const stuckDriver = createAndroidDriver({
    adbRun: never.adbRun,
    timeouts,
    pollMs: 1,
    metroStatus: metroUp,
  });
  const [venue] = expandTargets([{ screen: 'venue', states: ['loaded'] }], { themes: ['light'] });
  const failed = await stuckDriver.capture(venue);
  assert.equal(failed.status, 'not-rendered');
  assert.deepEqual(failed.targets, []);
  assert.match(failed.detail, /waiting view after/);
  assert.equal(failed.png.toString(), PENDING);
  assert.equal(never.log.filter((l) => l === 'force-stop').length, 2);
});

test('negative: the Android driver stops at once when Metro is down, and reports a launcher it never leaves', async () => {
  const screens = { login: screenXml('login.email') };
  const [login] = expandTargets([{ screen: 'login', states: ['loaded'] }], { themes: ['light'] });

  const noMetro = fakePhone({ screens });
  const down = createAndroidDriver({
    adbRun: noMetro.adbRun,
    pollMs: 1,
    metroStatus: async () => {
      throw new Error('fetch failed');
    },
  });
  await assert.rejects(down.capture(login), /Metro is not answering at http:\/\/localhost:8081/);
  assert.deepEqual(noMetro.log, []);

  const unreachable = fakePhone({ screens, metroReachable: false });
  const driver = createAndroidDriver({
    adbRun: unreachable.adbRun,
    timeouts: { coldStart: 30, open: 30 },
    pollMs: 1,
    metroStatus: metroUp,
  });
  const result = await driver.capture(login);
  assert.equal(result.status, 'not-rendered');
  assert.match(result.detail, /stayed on Expo's launcher/);
  assert.equal(unreachable.log.includes('momentlens-test://catalog'), false);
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
          png: Buffer.from('p'),
          targets: [],
          status: 'not-rendered',
          detail: 'still on the catalog waiting view after 20s',
        };
      }
      return { png: Buffer.from('l'), targets: [], status: 'ok' };
    },
  };
  const result = await runCapture({ platform: 'android', outDir, runName: 'run', items, driver });
  assert.equal(result.notRenderedCount, 1);
  const md = readFileSync(join(result.outDir, 'summary.md'), 'utf8');
  assert.match(md, /Screens captured: 1 of 2/);
  assert.match(
    md,
    /## Screens that did not open[\s\S]*photo\/loaded-admin-light\.png: still on the catalog waiting view/,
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
  assert.deepEqual(byScreen.get('event-home')?.roles, ['admin', 'photographer', 'guest']);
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

test('waitForStableIosHierarchy resolves early on two matching non-blank frames and ignores status bar', async () => {
  const makeFrame = (clockText, contentY, contentRid = 'events.list') => ({
    elements: [
      {
        b: '[0,0][402,874]',
        a11y: 'MomentLens Test',
        c: [
          { b: '[0,0][402,54]', c: [{ b: '[55,22][92,42]', a11y: clockText }] },
          contentRid
            ? { b: `[16,${contentY}][386,${contentY + 60}]`, rid: contentRid, a11y: 'Event' }
            : { b: '[0,0][402,874]' },
        ],
      },
    ],
  });

  // 1. Blank frame (with Expo dev-menu gearshape.fill) -> moving frame -> two identical content frames (with status bar clock tick).
  const frames = [
    {
      elements: [
        {
          b: '[0,0][402,874]',
          a11y: 'MomentLens Test',
          c: [
            { b: '[0,0][402,54]', c: [{ b: '[55,22][92,42]', a11y: '4:49 PM' }] },
            { b: '[348,96][374,122]', rid: 'gearshape.fill', a11y: 'gearshape.fill' },
          ],
        },
      ],
    },
    {
      elements: [
        {
          b: '[0,0][402,874]',
          a11y: 'MomentLens Test',
          c: [
            { b: '[0,0][402,54]', c: [{ b: '[55,22][92,42]', a11y: '4:49 PM' }] },
            { b: '[348,96][374,122]', rid: 'gearshape.fill', a11y: 'gearshape.fill' },
          ],
        },
      ],
    },
    makeFrame('4:49 PM', 120, 'events.list'),
    makeFrame('4:49 PM', 150, 'events.list'),
    makeFrame('4:50 PM', 150, 'events.list'),
  ];
  let calls = 0;
  const settled = await waitForStableIosHierarchy({
    inspect: async () => frames[Math.min(calls++, frames.length - 1)],
    settleMs: 500,
    floorMs: 5,
    pollIntervalMs: 5,
  });
  assert.equal(calls, 5);
  assert.equal(settled.elements[0].c[1].b, '[16,150][386,210]');

  // 2. Continuously changing frames fall back cleanly at the settleMs deadline without throwing.
  let changingCalls = 0;
  const fallback = await waitForStableIosHierarchy({
    inspect: async () => {
      changingCalls += 1;
      return makeFrame('4:50 PM', 100 + changingCalls * 10, 'events.list');
    },
    settleMs: 35,
    floorMs: 5,
    pollIntervalMs: 5,
  });
  assert.ok(changingCalls >= 2);
  assert.ok(Array.isArray(fallback.elements));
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
        return { png: Buffer.from('fake-png'), targets: [] };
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
