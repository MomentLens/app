import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  auditAndroidTargets,
  auditIosTargets,
  expandTargets,
  extractMcpHierarchy,
  loadCatalogEntries,
  runCapture,
  waitForStableIosHierarchy,
} from './capture.mjs';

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
