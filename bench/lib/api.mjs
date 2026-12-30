// The calls setup.mjs and worker.mjs make, through the same Auth and API endpoints the app uses.
// loadtest/seed.mjs makes the same calls, but it runs as a script and cannot be imported, so the
// few it needs are repeated here.
import { createHash, randomUUID } from 'node:crypto';

// R2 answers a stored file with 200, or 412 when it already has it. The server's own disk answers 201,
// or 204 over an earlier try (D-209, D-212).
const STORED = [200, 201, 204, 412];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createApi({ baseUrl, publishableKey }) {
  const root = baseUrl.replace(/\/+$/, '');

  // One HTTP call, retried on a network failure, a 429 or a 5xx. Returns { status, body }. A PUT to
  // R2 whose first answer was lost gets a 412 on the retry: the object is stored (D-212).
  async function call(method, path, { token, body, auth = false, raw, contentType } = {}) {
    const url = path.startsWith('http') ? path : `${root}${path}`;
    const headers = {};
    if (auth) headers.apikey = publishableKey;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    // Only an upload to a signed link sends raw bytes. A link to R2 signs both headers (D-212).
    if (raw !== undefined) {
      headers['Content-Type'] = contentType;
      headers['If-None-Match'] = '*';
    }
    for (let attempt = 0; ; attempt += 1) {
      let res;
      try {
        res = await fetch(url, {
          method,
          headers,
          body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
        });
      } catch (error) {
        // The URL may be presigned, so the message names the method and the path only.
        if (attempt >= 5) throw new Error(`${method} ${new URL(url).pathname}: ${error.message}`);
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 5) {
        // The API says how long its limits last, a minute for joins. Longer than two is not waited out.
        const after = Number(res.headers.get('retry-after')) * 1000;
        if (after > 120_000)
          return { status: res.status, body: await res.json().catch(() => null) };
        await sleep(Math.max(after || 0, 1000 * 2 ** attempt));
        continue;
      }
      const text = await res.text();
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    }
  }

  function expect(result, statuses, what) {
    if (!statuses.includes(result.status))
      throw new Error(
        `${what} answered ${result.status}: ${JSON.stringify(result.body).slice(0, 300)}`,
      );
    return result.body;
  }

  async function signIn(email, password) {
    const body = expect(
      await call('POST', '/auth/v1/token?grant_type=password', {
        auth: true,
        body: { email, password },
      }),
      [200],
      `Sign-in for ${email}`,
    );
    return { token: body.access_token, userId: body.user.id };
  }

  // Signs the account up, or in when it exists. Email autoconfirm is on (arch §7), so no mail goes out.
  async function account(email, password, fullName) {
    const result = await call('POST', '/auth/v1/signup', {
      auth: true,
      body: { email, password, data: { full_name: fullName } },
    });
    if (result.status === 200 && result.body?.access_token)
      return { token: result.body.access_token, userId: result.body.user.id };
    if (result.status === 422 || result.status === 400) return signIn(email, password);
    expect(result, [200], `Sign-up for ${email}`);
    throw new Error(`Sign-up for ${email} returned no session. Is email autoconfirm off?`);
  }

  // Pre-flight, both PUTs to the links it names, then completion: the app's path for one photo
  // (spec §4.8). Returns the media id. The presigned URLs stay inside this function.
  async function upload(token, eventId, subEventId, bytes, thumbnail) {
    const pre = expect(
      await call('POST', `/events/${eventId}/media/preflight`, {
        token,
        body: { contentHash: createHash('sha256').update(bytes).digest('hex'), subEventId },
      }),
      [201, 200],
      'Pre-flight',
    );
    expect(
      await call('PUT', pre.photoUploadUrl, { raw: bytes, contentType: 'image/jpeg' }),
      STORED,
      'Photo PUT',
    );
    expect(
      await call('PUT', pre.thumbnailUploadUrl, { raw: thumbnail, contentType: 'image/webp' }),
      STORED,
      'Thumbnail PUT',
    );
    expect(await call('POST', `/media/${pre.mediaId}/complete`, { token }), [200], 'Completion');
    return pre.mediaId;
  }

  return { call, expect, signIn, account, upload };
}

// A JPEG comment segment after the JFIF header gives each upload its own SHA-256, so pre-flight
// never answers `duplicate` (root invariant 7). The same trick as loadtest/seed.mjs.
export function uniqueJpeg(base, nonce = randomUUID()) {
  let at = 2;
  if (base[2] === 0xff && base[3] === 0xe0) at = 4 + base.readUInt16BE(4);
  const text = Buffer.from(`momentlens-bench ${nonce}`, 'ascii');
  const header = Buffer.from([0xff, 0xfe, (text.length + 2) >> 8, (text.length + 2) & 0xff]);
  return Buffer.concat([base.subarray(0, at), header, text, base.subarray(at)]);
}

// The pixel size from a JPEG's start-of-frame marker, or null when there is none.
export function jpegSize(bytes) {
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    const length = bytes.readUInt16BE(i + 2);
    // SOF0 to SOF15, except DHT (C4), JPG (C8) and DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return { height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    i += 2 + length;
  }
  return null;
}

export async function pool(items, limit, task) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next;
        next += 1;
        await task(items[i], i);
      }
    }),
  );
}
