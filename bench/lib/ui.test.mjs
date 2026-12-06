import assert from 'node:assert/strict';
import { test } from 'node:test';

import { center, findNode, parseUiDump } from './ui.mjs';

// Trimmed from a real dump of the bench app's Events screen on the Pixel 7 Pro.
const DUMP = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">
<node index="0" text="" resource-id="" class="android.widget.FrameLayout" content-desc="" enabled="true" selected="false" bounds="[0,0][1080,2340]">
<node index="0" text="" content-desc="Bench album 10, happening now" enabled="true" selected="false" bounds="[33,500][1047,700]" />
<node index="1" text="Bench album 1" content-desc="" enabled="true" selected="false" bounds="[66,760][560,820]" />
<node index="2" text="" content-desc="Tom &amp; Jerry&apos;s &quot;day&quot;" enabled="true" selected="false" bounds="[0,900][100,1000]" />
<node index="3" text="Take photo" content-desc="" enabled="false" selected="false" bounds="[440,1900][640,2100]" />
<node index="4" text="Hidden" content-desc="" enabled="true" selected="false" bounds="[0,0][0,0]" />
<node index="5" text="" content-desc="Home" enabled="true" selected="true" bounds="[0,2094][360,2283]" />
</node></hierarchy>UI hierchary dumped to: /dev/tty`;

test('a dump becomes nodes with labels, state and bounds', () => {
  const nodes = parseUiDump(DUMP);
  assert.equal(nodes.length, 6);
  assert.deepEqual(findNode(nodes, 'Home'), {
    text: '',
    desc: 'Home',
    enabled: true,
    selected: true,
    bounds: [0, 2094, 360, 2283],
  });
  assert.equal(findNode(nodes, 'Take photo').enabled, false);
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
