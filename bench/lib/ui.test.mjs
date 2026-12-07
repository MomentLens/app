import assert from 'node:assert/strict';
import { test } from 'node:test';

import { center, findByTestId, findNode, parseUiDump } from './ui.mjs';

// Trimmed from a real dump of the bench app's Events screen on the Pixel 7 Pro.
const DUMP = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" clickable="false" enabled="true" selected="false" bounds="[0,0][1080,2340]">
<node index="0" text="" resource-id="events.event-10" content-desc="Bench album 10, happening now" clickable="true" enabled="true" selected="false" bounds="[33,500][1047,700]" />
<node index="1" text="Bench album 1" resource-id="events.event-1" content-desc="" clickable="true" enabled="true" selected="false" bounds="[66,760][560,820]" />
<node index="2" text="" content-desc="Tom &amp; Jerry&apos;s &quot;day&quot;" enabled="true" selected="false" bounds="[0,900][100,1000]" />
<node index="3" text="Take photo" resource-id="capture.shutter" content-desc="" clickable="true" enabled="false" selected="false" bounds="[440,1900][640,2100]" />
<node index="4" text="Hidden" resource-id="hidden.node" content-desc="" clickable="true" enabled="true" selected="false" bounds="[0,0][0,0]" />
<node index="5" text="" resource-id="me.momentlens.app.test:id/tab.home" content-desc="Home" clickable="true" enabled="true" selected="true" bounds="[0,2094][360,2283]" />
</node></hierarchy>UI hierchary dumped to: /dev/tty`;

test('a dump becomes nodes with labels, testID, state and bounds', () => {
  const nodes = parseUiDump(DUMP);
  assert.equal(nodes.length, 6);
  assert.deepEqual(findNode(nodes, 'Home'), {
    id: 'me.momentlens.app.test:id/tab.home',
    text: '',
    desc: 'Home',
    clickable: true,
    enabled: true,
    selected: true,
    bounds: [0, 2094, 360, 2283],
  });
  assert.equal(findNode(nodes, 'Take photo').enabled, false);
});

test('findByTestId matches exact resource-id, :id/ suffix, and RegExp, excluding zero-area nodes', () => {
  const nodes = parseUiDump(DUMP);
  assert.deepEqual(findByTestId(nodes, 'events.event-1').bounds, [66, 760, 560, 820]);
  assert.equal(findByTestId(nodes, 'events.event'), undefined);
  assert.equal(findByTestId(nodes, 'tab.home').desc, 'Home');
  assert.equal(findByTestId(nodes, /^capture\./).text, 'Take photo');
  assert.equal(findByTestId(nodes, 'hidden.node'), undefined);
});

test('XML entities in a label are decoded', () => {
  assert.ok(findNode(parseUiDump(DUMP), 'Tom & Jerry\'s "day"'));
});

test('a string label matches whole labels only', () => {
  const nodes = parseUiDump(DUMP);
  assert.deepEqual(findNode(nodes, 'Bench album 1').bounds, [66, 760, 560, 820]);
  assert.equal(findNode(nodes, 'Bench album'), undefined);
  assert.equal(findNode(nodes, /^Bench album 10,/).desc, 'Bench album 10, happening now');
});

test('a node with no area is never a tap target', () => {
  assert.equal(findNode(parseUiDump(DUMP), 'Hidden'), undefined);
});

test('the tap point is the middle of the bounds', () => {
  assert.deepEqual(center({ bounds: [0, 2094, 360, 2283] }), [180, 2189]);
});
