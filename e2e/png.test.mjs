import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';

import { changedShare, decodePng, samePicture } from './png.mjs';

// Writes an RGB picture with the given filter on every row, by the PNG standard's own formulas.
function encode({ width, height, pixels, filter = 0, depth = 8 }) {
  const stride = width * 3;
  const at = (x, y) => (x < 0 || y < 0 ? 0 : pixels[y * stride + x]);
  const raw = [];
  for (let y = 0; y < height; y++) {
    raw.push(filter);
    for (let x = 0; x < stride; x++) {
      const left = at(x - 3, y);
      const up = at(x, y - 1);
      const corner = x < 3 ? 0 : at(x - 3, y - 1);
      const p = left + up - corner;
      const nearest = [left, up, corner].reduce((best, v) =>
        Math.abs(p - v) < Math.abs(p - best) ? v : best,
      );
      const guess = [0, left, up, Math.floor((left + up) / 2), nearest][filter];
      raw.push((at(x, y) - guess) & 255);
    }
  }
  const chunk = (type, body) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(body.length);
    return Buffer.concat([length, Buffer.from(type, 'latin1'), body, Buffer.alloc(4)]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([depth, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(Buffer.from(raw))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const size = { width: 7, height: 5 };
const pixels = Uint8Array.from({ length: 105 }, (_, i) => (i * 73 + (i % 11) * 19) & 255);

test('decodePng reads back every row filter', () => {
  for (const filter of [0, 1, 2, 3, 4]) {
    const decoded = decodePng(encode({ ...size, pixels, filter }));
    assert.deepEqual([...decoded.pixels], [...pixels], `filter ${filter}`);
  }
});

test('negative: samePicture allows two colour levels and no more', () => {
  const base = encode({ ...size, pixels });
  const moved = (levels) => {
    const other = Uint8Array.from(pixels, (v) => Math.min(v, 250));
    const changed = other.slice();
    changed[40] += levels;
    return samePicture(
      encode({ ...size, pixels: other }),
      encode({ ...size, pixels: changed, filter: 4 }),
    );
  };
  assert.equal(samePicture(base, encode({ ...size, pixels, filter: 2 })), true);
  assert.equal(moved(2), true);
  assert.equal(moved(3), false);
  assert.equal(samePicture(base, encode({ width: 5, height: 7, pixels })), false);
  // One changed pixel of 35.
  const one = pixels.slice();
  one[40] = pixels[40] ^ 128;
  assert.equal(changedShare(base, encode({ ...size, pixels: one })), 1 / 35);
  // A format it cannot read is never called the same.
  assert.equal(samePicture(base, encode({ ...size, pixels, depth: 16 })), false);
  assert.equal(samePicture(Buffer.from('one'), Buffer.from('two')), false);
});
