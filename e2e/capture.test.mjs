import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import {
  auditAndroidTargets,
  auditIosTargets,
  expandTargets,
  loadCatalogEntries,
  runCapture,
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
