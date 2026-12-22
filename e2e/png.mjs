// Compares two screenshots without a dependency (D-204). iOS draws its glass bars a colour level or
// two apart from one picture to the next, so equal bytes is too strict a test of "nothing moved".
import { inflateSync } from 'node:zlib';

const LEVELS = 2;

// The pixels of an 8-bit RGB or RGBA PNG, which is what simctl, screencap and Bitmap.compress write.
// Anything else reads as null.
export function decodePng(png) {
  let width = 0;
  let height = 0;
  let channels = 0;
  const data = [];
  for (let at = 8; at + 8 <= png.length;) {
    const length = png.readUInt32BE(at);
    const type = png.toString('latin1', at + 4, at + 8);
    const chunk = png.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0);
      height = chunk.readUInt32BE(4);
      channels = { 2: 3, 6: 4 }[chunk[9]] ?? 0;
      if (chunk[8] !== 8 || channels === 0 || chunk[12] !== 0) return null;
    }
    if (type === 'IDAT') data.push(chunk);
    at += 12 + length;
  }
  if (!data.length) return null;
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = new Uint8Array(stride * height);
  let from = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[from++];
    const row = y * stride;
    const above = row - stride;
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[row + x - channels] : 0;
      const up = y > 0 ? pixels[above + x] : 0;
      let guess = 0;
      if (filter === 1) guess = left;
      else if (filter === 2) guess = up;
      else if (filter === 3) guess = (left + up) >> 1;
      else if (filter === 4) {
        const corner = y > 0 && x >= channels ? pixels[above + x - channels] : 0;
        const toLeft = Math.abs(up - corner);
        const toUp = Math.abs(left - corner);
        const toCorner = Math.abs(left + up - 2 * corner);
        if (toLeft <= toUp && toLeft <= toCorner) guess = left;
        else guess = toUp <= toCorner ? up : corner;
      }
      pixels[row + x] = raw[from++] + guess;
    }
  }
  return { width, height, channels, pixels };
}

// The share of pixels, from 0 to 1, where any channel is more than two levels apart. Pictures that
// cannot be compared are 1 apart.
export function changedShare(a, b) {
  if (a.equals(b)) return 0;
  const one = decodePng(a);
  const two = decodePng(b);
  if (!one || !two) return 1;
  const { width, height, channels, pixels } = one;
  if (width !== two.width || height !== two.height || channels !== two.channels) return 1;
  let changed = 0;
  for (let i = 0; i < pixels.length; i += channels) {
    for (let c = 0; c < channels; c++) {
      const apart = pixels[i + c] - two.pixels[i + c];
      if (apart > LEVELS || apart < -LEVELS) {
        changed += 1;
        break;
      }
    }
  }
  return changed / (width * height);
}

export const samePicture = (a, b) => changedShare(a, b) === 0;
