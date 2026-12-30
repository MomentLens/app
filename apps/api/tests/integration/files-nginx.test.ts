// The whole path of a photo on the server's disk (D-209): the nginx rules scripts/provision.sh
// writes, run by a real nginx in front of the real API. scripts/provision.test.mjs tests the same
// rules against a stand-in for the API; here both sides have to agree on the link and the folders.
// CI's machine has nginx, and fails here if it ever loses it. Any other machine without it skips.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';

import { MediaImagesResponse, PreflightUploadResponse } from '@momentlens/shared-types';

import type { EventStore } from '../../src/services/events';
import type { MediaImagesRecord } from '../../src/services/media-images';
import type { MediaStore, UploadRecord } from '../../src/services/media';
import { startApp, testDeps } from '../support/app';
import type { RunningApp } from '../support/app';
import { TEST_FILES, TestSpace } from '../support/photo-space';

const PROVISION = join(__dirname, '../../../../scripts/provision.sh');
const GUEST = randomUUID();
const EVENT = randomUUID();

const canRun =
  process.platform !== 'win32' &&
  (process.env.CI !== undefined || spawnSync('nginx', ['-v']).error === undefined);
const describeNginx = canRun ? describe : describe.skip;

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

const answers = (port: number) =>
  new Promise<boolean>((done) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.destroy();
      done(true);
    });
    socket.on('error', () => done(false));
  });

describeNginx('a photo on the disk, through nginx and the API', () => {
  let dir: string;
  let base: string;
  let disk: TestSpace;
  let app: RunningApp;
  let nginx: ChildProcess;
  const uploads = new Map<string, UploadRecord>();
  const published: MediaImagesRecord[] = [];
  const inR2 = new Map<string, number>();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'files-nginx-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    disk = new TestSpace();
    const events: Partial<EventStore> = {
      findAccess: () =>
        Promise.resolve({
          deleted: false,
          readable: true,
          albumOpen: true,
          membership: { role: 'guest', status: 'active' },
        }),
    };
    const media: Partial<MediaStore> = {
      start: ({ mediaId, eventId, userId, uploadKey, uploadThumbKey }) => {
        const row = { id: mediaId, eventId, uploaderUserId: userId, uploadKey, uploadThumbKey };
        uploads.set(mediaId, { ...row, uploaded: false });
        return Promise.resolve({ outcome: 'created', mediaId, uploadKey, uploadThumbKey });
      },
      findUpload: (id) => Promise.resolve(uploads.get(id) ?? null),
      complete: (id) => {
        const row = uploads.get(id);
        if (row) row.uploaded = true;
        return Promise.resolve({ outcome: 'completed', messageId: 1 });
      },
    };
    const defaults = testDeps();
    app = await startApp(
      testDeps({
        verifyToken: () => Promise.resolve({ id: GUEST }),
        events: { ...defaults.events, ...events },
        media: { ...defaults.media, ...media },
        mediaImages: { findForServing: () => Promise.resolve(published) },
        objectSize: (key) => Promise.resolve(inR2.get(key) ?? null),
        photoSpace: disk.space,
      }),
    );

    // provision.sh's own function, with no certificate, so it writes the plain HTTP site.
    const text = readFileSync(PROVISION, 'utf8');
    const from = text.indexOf('write_site() {');
    const end = '\nEOF\n}';
    const site = join(dir, 'site.conf');
    const wrote = spawnSync(
      'bash',
      [
        '-euc',
        `DOMAIN=api.example.com API_PORT=${new URL(app.baseUrl).port} FILES_DIR='${disk.dir}' site='${site}'\n` +
          `${text.slice(from, text.indexOf(end, from) + end.length)}\nwrite_site`,
      ],
      { encoding: 'utf8' },
    );
    expect(wrote.stderr).toBe('');
    writeFileSync(
      site,
      readFileSync(site, 'utf8').replace('listen 80;', `listen 127.0.0.1:${port};`),
    );
    const temp = ['client_body', 'proxy', 'fastcgi', 'uwsgi', 'scgi']
      .map((name) => `${name}_temp_path ${dir}/${name};`)
      .join(' ');
    const conf = join(dir, 'nginx.conf');
    writeFileSync(
      conf,
      `daemon off; pid ${dir}/pid; error_log ${dir}/error.log;\nevents {}\n` +
        `http { access_log off; ${temp} include ${site}; }\n`,
    );
    nginx = spawn('nginx', ['-p', dir, '-e', join(dir, 'error.log'), '-c', conf], {
      stdio: 'ignore',
    });
    for (let i = 0; !(await answers(port)); i++) {
      if (i === 100 || nginx.exitCode !== null) {
        throw new Error(`nginx did not start: ${readFileSync(join(dir, 'error.log'), 'utf8')}`);
      }
      await wait(50);
    }
  });

  afterAll(async () => {
    if (nginx.exitCode === null) {
      nginx.kill();
      await once(nginx, 'exit');
    }
    await app.close();
    disk.remove();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    disk.reset();
    uploads.clear();
    published.length = 0;
    inR2.clear();
  });

  const post = (path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  // The links name the server. Here nginx is on a local port instead.
  const local = (url: string) => url.replace(TEST_FILES.url, `${base}/files`);
  const preflight = async () =>
    PreflightUploadResponse.parse(
      await (
        await post(`/events/${EVENT}/media/preflight`, {
          contentHash: 'a'.repeat(64),
          subEventId: randomUUID(),
        })
      ).json(),
    );
  // As apps/mobile/src/lib/put-jpeg.ts sends it.
  const put = async (url: string, body: string | Buffer, type = 'image/jpeg') =>
    (
      await fetch(local(url), {
        method: 'PUT',
        headers: { 'Content-Type': type, 'If-None-Match': '*' },
        body: new Uint8Array(Buffer.from(body)),
      })
    ).status;
  const complete = async (id: string) => (await post(`/media/${id}/complete`)).status;

  it('takes a 5 MB upload, and completion claims it', async () => {
    const upload = await preflight();
    const photo = Buffer.alloc(5 * 1024 * 1024, 'p');
    expect(await put(upload.photoUploadUrl, photo)).toBe(201);
    expect(await put(upload.thumbnailUploadUrl, 'thumb', 'image/webp')).toBe(201);
    expect(await complete(upload.mediaId)).toBe(200);
    expect(disk.read('waiting', `${upload.mediaId}/upload.jpg`)?.length).toBe(photo.length);
    expect(disk.photos('incoming')).toEqual([]);
  });

  it('refuses a photo sent as another type, and completion finds nothing', async () => {
    const upload = await preflight();
    expect(await put(upload.photoUploadUrl, '<script>', 'text/html')).toBe(403);
    expect(await put(upload.thumbnailUploadUrl, 'thumb', 'image/webp')).toBe(201);
    expect(await complete(upload.mediaId)).toBe(409);
  });

  it('keeps the photo that was completed when the link is used again', async () => {
    const upload = await preflight();
    await put(upload.photoUploadUrl, 'first');
    await put(upload.thumbnailUploadUrl, 'thumb', 'image/webp');
    expect(await complete(upload.mediaId)).toBe(200);
    expect(await put(upload.photoUploadUrl, 'swapped')).toBe(201);
    expect(await complete(upload.mediaId)).toBe(200);
    expect(disk.read('waiting', `${upload.mediaId}/upload.jpg`)).toBe('first');
  });

  it('keeps it when a slow second upload starts before completion and ends after it', async () => {
    const upload = await preflight();
    await put(upload.photoUploadUrl, 'first');
    await put(upload.thumbnailUploadUrl, 'thumb', 'image/webp');
    const body = Buffer.alloc(2_000_000, 's');
    const slow = request(local(upload.photoUploadUrl), {
      method: 'PUT',
      headers: { 'Content-Type': 'image/jpeg', 'Content-Length': body.length },
    });
    const answered = once(slow, 'response') as Promise<[{ statusCode: number }]>;
    slow.write(body.subarray(0, 1_500_000));
    // Its body is over nginx's buffer, so it is past the link check once temp/ has a file.
    for (let i = 0; readdirSync(join(disk.dir, 'temp')).length === 0; i++) {
      if (i === 200) throw new Error('the upload never started');
      await wait(20);
    }
    expect(await complete(upload.mediaId)).toBe(200);
    slow.end(body.subarray(1_500_000));
    expect((await answered)[0].statusCode).toBe(201);
    expect(disk.read('waiting', `${upload.mediaId}/upload.jpg`)).toBe('first');
  });

  // One published photo, and the link its viewer gets.
  async function viewed(size: 'thumbnail' | 'full') {
    const id = randomUUID();
    const row: MediaImagesRecord = {
      id,
      eventId: EVENT,
      uploaderUserId: GUEST,
      uploadKey: `${id}/upload.jpg`,
      uploadThumbKey: `${id}/upload_thumb.webp`,
      publicKey: `${id}/public_v1_0123456789ab.jpg`,
      publicThumbKey: `${id}/public_thumb_v1_0123456789ab.webp`,
      variantVersion: 1,
      processedAt: '2026-12-30T10:00:00.000Z',
      deletedAt: null,
      variantKey: null,
      variantThumbKey: null,
    };
    published.push(row);
    const key = (size === 'full' ? row.publicKey : row.publicThumbKey) ?? '';
    disk.put('waiting', key, 'the file');
    const answer = await post(`/events/${EVENT}/media/images`, { mediaIds: [id], size });
    const url = MediaImagesResponse.parse(await answer.json()).images[id]?.url ?? '';
    expect(url).toContain(`${TEST_FILES.url}/view/${key}?`);
    return { key, url: local(url) };
  }

  it('shows a viewer the file behind the link they were given', async () => {
    const { url } = await viewed('thumbnail');
    const shown = await fetch(url);
    expect([shown.status, shown.headers.get('content-type')]).toEqual([200, 'image/webp']);
    expect(await shown.text()).toBe('the file');
  });

  it('sends the viewer to R2 for the time the link has left, once the file is gone', async () => {
    const { key, url } = await viewed('full');
    await disk.space.remove(key);
    const moved = await fetch(url, { redirect: 'manual' });
    expect(moved.status).toBe(302);
    const to = new URL(moved.headers.get('location') ?? '');
    expect([to.hostname.endsWith('.r2.cloudflarestorage.com'), to.pathname]).toEqual([
      true,
      `/${key}`,
    ]);
    const seconds = Number(to.searchParams.get('X-Amz-Expires'));
    expect(seconds).toBeGreaterThan(3500);
    expect(seconds).toBeLessThanOrEqual(3600);
  });

  it("does not show one photo's file through another one's link", async () => {
    const a = await viewed('full');
    const b = await viewed('full');
    expect((await fetch(a.url.replace(a.key, b.key))).status).toBe(403);
  });

  it('gives no R2 link to a caller with a bad signature', async () => {
    const { key, url } = await viewed('full');
    const { searchParams } = new URL(url);
    // Straight to the API, as something on the server could.
    const ask = (changes: Record<string, string>) =>
      fetch(`${app.baseUrl}/internal/files/moved`, {
        redirect: 'manual',
        headers: {
          'X-File-Method': 'GET',
          'X-File-Key': key,
          'X-File-Expires': searchParams.get('e') ?? '',
          'X-File-Signature': searchParams.get('s') ?? '',
          ...changes,
        },
      });
    expect((await ask({})).status).toBe(302);
    const bad: Record<string, string>[] = [
      { 'X-File-Signature': '0'.repeat(64) },
      { 'X-File-Key': `${randomUUID()}/public_v1_0123456789ab.jpg` },
      { 'X-File-Expires': '99999999999' },
      { 'X-File-Method': 'PUT' },
    ];
    for (const changes of bad) {
      const refused = await ask(changes);
      expect([refused.status, refused.headers.get('location')]).toEqual([403, null]);
    }
  });

  it("keeps the API's two internal addresses from outside", async () => {
    for (const path of ['/internal/files/check', '/Internal/files/moved'])
      expect((await fetch(`${base}${path}`)).status).toBe(404);
  });
});
