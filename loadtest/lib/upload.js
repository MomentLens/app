import { sha256 } from 'k6/crypto';
import { Counter } from 'k6/metrics';

import { uploadApi } from './api.js';

export const uploadsCompleted = new Counter('uploads_completed');
export const uploadFailures = new Counter('upload_failures');

// The same photo with a JPEG comment segment carrying `nonce`, so each upload has its own
// SHA-256 and pre-flight never answers 409 duplicate (root invariant 7). The segment goes after
// the JFIF header, where every decoder expects optional segments.
export function uniqueJpeg(base, nonce) {
  let at = 2;
  if (base[2] === 0xff && base[3] === 0xe0) at = 4 + ((base[4] << 8) | base[5]);
  const text = `momentlens-loadtest ${nonce}`;
  const segment = new Uint8Array(4 + text.length);
  segment[0] = 0xff;
  segment[1] = 0xfe;
  segment[2] = (text.length + 2) >> 8;
  segment[3] = (text.length + 2) & 0xff;
  for (let i = 0; i < text.length; i += 1) segment[4 + i] = text.charCodeAt(i) & 0x7f;
  const out = new Uint8Array(base.length + segment.length);
  out.set(base.subarray(0, at), 0);
  out.set(segment, at);
  out.set(base.subarray(at), at + segment.length);
  return out.buffer;
}

function code(res) {
  try {
    return res.json().error.code;
  } catch {
    return String(res.status);
  }
}

// R2 answers a stored file with 200, and the server's own disk with 201, or 204 over an earlier try.
const stored = (res) => [200, 201, 204].includes(res.status);

// One photo the way the upload queue sends it: pre-flight with the hash, both PUTs to the signed
// addresses it names, on the server's disk or in R2 (D-209), then completion. The server's worker then processes it and sets
// processed_at, and Realtime tells every phone in the event. Resolves to true when it completed.
// `onMedia` gets the photo's id as soon as its row exists, so a run can record what to delete.
export async function uploadOne({
  token,
  eventId,
  subEventId,
  photo,
  thumbnail,
  nonce,
  phase,
  onMedia,
}) {
  const bytes = uniqueJpeg(photo, nonce);
  const pre = await uploadApi.preflight(
    token,
    eventId,
    { contentHash: sha256(bytes, 'hex'), subEventId },
    phase,
  );
  if (pre.status !== 201 && pre.status !== 200) {
    uploadFailures.add(1, { phase, step: 'preflight', code: code(pre) });
    return false;
  }
  const { mediaId, photoUploadUrl, thumbnailUploadUrl } = pre.json();
  if (onMedia) onMedia(mediaId);
  const photoPut = await uploadApi.put(photoUploadUrl, bytes, 'image/jpeg', phase);
  if (!stored(photoPut)) {
    uploadFailures.add(1, { phase, step: 'r2_photo', code: String(photoPut.status) });
    return false;
  }
  const thumbPut = await uploadApi.put(thumbnailUploadUrl, thumbnail, 'image/webp', phase);
  if (!stored(thumbPut)) {
    uploadFailures.add(1, { phase, step: 'r2_thumbnail', code: String(thumbPut.status) });
    return false;
  }
  const done = await uploadApi.complete(token, mediaId, phase);
  if (done.status !== 200) {
    uploadFailures.add(1, { phase, step: 'complete', code: code(done) });
    return false;
  }
  uploadsCompleted.add(1, { phase });
  return true;
}
