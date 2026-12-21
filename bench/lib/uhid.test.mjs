import assert from 'node:assert/strict';
import { test } from 'node:test';

import { create2, input2, KEYS_DESCRIPTOR, line, tapLines, touchDescriptor } from './uhid.mjs';

// Undoes the \xHH escapes mksh's print turns into bytes.
const bytes = (l) =>
  Buffer.from(
    l
      .trim()
      .split(' ')[1]
      .split('\\x')
      .slice(1)
      .map((h) => parseInt(h, 16)),
  );

test('create2 lays out a packed uhid_event the kernel reads', () => {
  const d = touchDescriptor(1080, 2400);
  const b = create2('momentlens-bench touch', d, 0x4d01);
  assert.equal(b.readUInt32LE(0), 11);
  assert.equal(b.toString('latin1', 4, 26), 'momentlens-bench touch');
  assert.equal(b.readUInt16LE(260), d.length);
  assert.equal(b.readUInt16LE(262), 0x06);
  assert.deepEqual([...b.subarray(280)], d);
  assert.equal(b.length, 280 + d.length);
});

test('the touchscreen spans the panel, one pixel to one unit', () => {
  const d = touchDescriptor(1080, 2400);
  const max = (usage) => {
    const i = d.findIndex((v, k) => v === 0x09 && d[k + 1] === usage && d[k + 2] === 0x26);
    return d[i + 3] | (d[i + 4] << 8);
  };
  assert.equal(max(0x30), 1079);
  assert.equal(max(0x31), 2399);
});

test('a tap is a down report then an up report at the same point', () => {
  const [down, up] = tapLines(541.4, 832.6).trim().split('\n');
  assert.match(down, /^3 /);
  assert.deepEqual([...bytes(down)], [12, 0, 0, 0, 8, 0, 1, 1, 0, 29, 2, 65, 3, 1]);
  assert.deepEqual([...bytes(up)], [12, 0, 0, 0, 8, 0, 1, 0, 0, 29, 2, 65, 3, 1]);
});

test('every byte is escaped, so a zero or a space survives the shell read', () => {
  const l = line(4, input2([1, 0]));
  assert.equal(l, '4 \\x0c\\x00\\x00\\x00\\x02\\x00\\x01\\x00\n');
  assert.ok(KEYS_DESCRIPTOR.length < 4096);
});
