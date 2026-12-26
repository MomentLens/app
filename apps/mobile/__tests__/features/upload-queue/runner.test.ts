import { beforeEach, describe, expect, it } from '@jest/globals';
import type {
  CompleteUploadResponse,
  PreflightUploadRequest,
  PreflightUploadResponse,
} from '@momentlens/shared-types';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { BackgroundCoordinator, type NativeProtection } from '@/features/upload-queue/background';
import {
  gateFor,
  PREPARE_TIMEOUT_MS,
  UploadRunner,
  type NetworkGate,
  type PutResult,
  type RunnerActivity,
  type RunnerDeps,
} from '@/features/upload-queue/runner';
import { QueueStore, type QueueDatabase, type QueueFiles } from '@/features/upload-queue/store';
import type { QueueItem } from '@/features/upload-queue/types';
import { CaptureStore } from '@/features/capture/capture-store';

const EVENT = '0b6f1c2a-3d4e-4f5a-8b9c-0d1e2f3a4b5c';
const OTHER_EVENT = '5d6e7f80-91a2-4b3c-8d4e-5f6a7b8c9d0e';
const SUB = '7c8d9e0f-1a2b-4c3d-9e4f-5a6b7c8d9e0f';
const photo = { uri: 'file:///picker/photo.heic', capturedAt: null };
// A date a real phone has, because the runner compares a capture time with the clock.
const START = Date.parse('2026-10-05T12:00:00.000Z');

// An error shaped like lib/api's ApiError: the status and code the transitions read.
class AnswerError extends Error {
  constructor(
    readonly status?: number,
    readonly code?: string,
    readonly timedOut = false,
  ) {
    super(`HTTP ${status ?? 'no answer'} ${code ?? ''}`);
  }
}
const noAnswer = () => new AnswerError(undefined, undefined, true);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function until(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('The condition never held');
}
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

// S-12's pre-flight and completion, as arch §4 steps 2 to 5 describe them. A test scripts an
// answer by pushing a function that runs in place of the next call.
interface ServerRow {
  id: string;
  userId: string;
  hash: string;
  finished: boolean;
}
type ServerCall =
  | { call: 'preflight'; userId: string; eventId: string; body: PreflightUploadRequest }
  | { call: 'complete'; userId: string; mediaId: string };
class Server {
  rows = new Map<string, ServerRow>();
  calls: ServerCall[] = [];
  preflightScript: ((signal: AbortSignal) => Promise<PreflightUploadResponse>)[] = [];
  completeScript: ((signal: AbortSignal) => Promise<CompleteUploadResponse>)[] = [];
  urls(id: string): PreflightUploadResponse {
    return {
      mediaId: id,
      photoUploadUrl: `https://r2.example.test/${id}/photo?sig=1`,
      thumbnailUploadUrl: `https://r2.example.test/${id}/thumb?sig=1`,
    };
  }
  async preflight(
    userId: string,
    eventId: string,
    body: PreflightUploadRequest,
    signal: AbortSignal,
  ) {
    this.calls.push({ call: 'preflight', userId, eventId, body });
    const scripted = this.preflightScript.shift();
    if (scripted) return scripted(signal);
    return this.realPreflight(userId, body);
  }
  realPreflight(userId: string, body: PreflightUploadRequest): PreflightUploadResponse {
    const rows = [...this.rows.values()];
    const own = rows.find(
      (row) => row.userId === userId && row.hash === body.contentHash && !row.finished,
    );
    if (own) return this.urls(own.id);
    if (rows.some((row) => row.hash === body.contentHash && row.finished)) {
      throw new AnswerError(409, 'duplicate');
    }
    const id = randomUUID();
    this.rows.set(id, { id, userId, hash: body.contentHash, finished: false });
    return this.urls(id);
  }
  async complete(userId: string, mediaId: string, signal: AbortSignal) {
    this.calls.push({ call: 'complete', userId, mediaId });
    const scripted = this.completeScript.shift();
    if (scripted) return scripted(signal);
    return this.realComplete(userId, mediaId);
  }
  realComplete(userId: string, mediaId: string): CompleteUploadResponse {
    const row = this.rows.get(mediaId);
    if (!row) throw new AnswerError(409, 'duplicate');
    if (row.userId !== userId) throw new AnswerError(403, 'not_uploader');
    row.finished = true;
    return { status: 'completed' };
  }
  count(call: ServerCall['call']) {
    return this.calls.filter((entry) => entry.call === call).length;
  }
}

interface Put {
  path: string;
  url: string;
  contentType: string;
  bytes: Uint8Array;
}
let database: DatabaseSync;
let disk: Map<string, Uint8Array>;
let store: QueueStore;
let server: Server;
let user: string | null;
let clock: number;
let gate: NetworkGate;
let puts: Put[];
let putScript: ((signal: AbortSignal) => Promise<PutResult>)[];
let prepares: string[];
let prepareScript: (() => Promise<never>)[];
let lost: string[];
let timers: { wake: () => void; at: number; cancelled: boolean }[];
let nextId: number;

function createStore() {
  const db: QueueDatabase = {
    execAsync: async (sql) => {
      database.exec(sql);
    },
    runAsync: async (sql, ...params) => ({
      changes: Number(database.prepare(sql).run(...params).changes),
    }),
    getAllAsync: async <T>(sql: string, ...params: (string | number | null)[]) =>
      database.prepare(sql).all(...params) as T[],
  };
  const files: QueueFiles = {
    copy: async (owner, id) => {
      const photoPath = `${owner}/${id}/source.heic`;
      const thumbnailPath = `${owner}/${id}/thumb.webp`;
      disk.set(photoPath, new TextEncoder().encode(`heic:${id}`));
      disk.set(thumbnailPath, new TextEncoder().encode(`webp:${id}`));
      return { photoPath, thumbnailPath };
    },
    delete: async (path) => {
      disk.delete(path);
    },
    list: async () => [...disk.keys()],
    uri: (path) => `file:///documents/upload-queue/${path}`,
  };
  return new QueueStore(db, files, () => `item-${++nextId}`);
}

function createRunner(overrides: Partial<RunnerDeps> = {}, lanes = 1) {
  const own = store;
  const deps: RunnerDeps = {
    store: async () => own,
    userId: () => user,
    prepare: async (item: QueueItem) => {
      prepares.push(item.id);
      const scripted = prepareScript.shift();
      if (scripted) return scripted();
      // Stage 1's output: new bytes at upload.jpg in the photo's own folder.
      const photoPath = `${item.userId}/${item.id}/upload.jpg`;
      const bytes = new TextEncoder().encode(`jpeg:${item.id}`);
      disk.set(photoPath, bytes);
      return { photoPath, contentHash: sha256(bytes) };
    },
    discard: async (path) => {
      disk.delete(path);
    },
    preflight: (userId, eventId, body, signal) => server.preflight(userId, eventId, body, signal),
    complete: (userId, mediaId, signal) => server.complete(userId, mediaId, signal),
    put: async (path, url, contentType, signal) => {
      const bytes = disk.get(path);
      if (!bytes) return 'missing';
      puts.push({ path, url, contentType, bytes });
      const scripted = putScript.shift();
      return scripted ? scripted(signal) : 'ok';
    },
    gate: async () => gate,
    lostAccess: (eventId) => {
      lost.push(eventId);
    },
    now: () => clock,
    schedule: (wake, delayMs) => {
      const timer = { wake, at: clock + delayMs, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    warn: () => undefined,
    ...overrides,
  };
  return new UploadRunner(deps, lanes);
}

// Moves the clock to the earliest live timer and fires it.
async function fireNextTimer(runner: UploadRunner) {
  const live = timers.filter((timer) => !timer.cancelled).sort((a, b) => a.at - b.at);
  const next = live[0];
  if (!next) throw new Error('No timer is scheduled');
  clock = Math.max(clock, next.at);
  next.cancelled = true;
  next.wake();
  await runner.run();
}

async function only(userId = 'A', eventId = EVENT) {
  const rows = await store.listForEvent(userId, eventId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

beforeEach(() => {
  database = new DatabaseSync(':memory:');
  disk = new Map();
  nextId = 0;
  store = createStore();
  server = new Server();
  user = 'A';
  clock = START;
  gate = 'open';
  puts = [];
  putScript = [];
  prepares = [];
  prepareScript = [];
  lost = [];
  timers = [];
});

describe('one photo through the loop', () => {
  it('never hashes, verifies or sends a Local Only capture or a Public gallery draft', async () => {
    const captures = new CaptureStore(store, {
      original: async (owner, id) => {
        const path = `${owner}/${id}/original.jpg`;
        disk.set(path, new Uint8Array([1]));
        return path;
      },
      thumbnail: async (path) => {
        const thumb = path.replace('original.jpg', 'thumb.webp');
        disk.set(thumb, new Uint8Array([2]));
        return thumb;
      },
    });
    const shot = {
      userId: 'A',
      eventId: EVENT,
      subEventId: SUB,
      capturedAt: new Date(clock).toISOString(),
    };
    await captures.persist('local', { ...shot, mode: 'local_only' }, 'file:///camera.jpg');
    await captures.persist('draft', { ...shot, mode: 'public' }, 'file:///camera.jpg');
    await createRunner().run();
    expect(prepares).toEqual([]);
    expect(puts).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(lost).toEqual([]);
    expect((await store.listForEvent('A', EVENT))[0]?.state).toBe('local_only');
    expect(await captures.list('A', EVENT)).toHaveLength(1);
  });
  it('prepares once, pre-flights, PUTs both files to their own URLs, completes and keeps the thumbnail', async () => {
    const item = await store.enqueue('A', EVENT, SUB, photo);
    await createRunner().run();

    const [preflight, complete] = server.calls;
    expect(preflight).toMatchObject({ call: 'preflight', userId: 'A', eventId: EVENT });
    const mediaId = [...server.rows.keys()][0]!;
    expect(complete).toEqual({ call: 'complete', userId: 'A', mediaId });
    expect(puts.map(({ path, url, contentType }) => ({ path, url, contentType }))).toEqual([
      {
        path: 'A/item-1/upload.jpg',
        url: server.urls(mediaId).photoUploadUrl,
        contentType: 'image/jpeg',
      },
      {
        path: item.thumbnailPath,
        url: server.urls(mediaId).thumbnailUploadUrl,
        contentType: 'image/webp',
      },
    ]);
    expect(await only()).toMatchObject({
      state: 'uploaded',
      mediaId,
      photoPath: null,
      thumbnailPath: item.thumbnailPath,
    });
    // The source went when upload.jpg was stored, and upload.jpg when completion answered.
    expect([...disk.keys()]).toEqual([item.thumbnailPath]);
    expect(server.rows.get(mediaId)?.finished).toBe(true);
  });

  it('sends the EXIF capture time, or the time the photo entered the queue (D-147)', async () => {
    const exif = '2026-10-04T10:15:30.000Z';
    await store.enqueue('A', EVENT, SUB, { uri: photo.uri, capturedAt: exif });
    const added = await store.enqueue('A', EVENT, SUB, photo);
    await createRunner().run();
    const sent = server.calls.flatMap((entry) => (entry.call === 'preflight' ? [entry.body] : []));
    expect(sent.map((body) => body.capturedAt)).toEqual([
      exif,
      new Date(added.createdAt).toISOString(),
    ]);
    expect(sent.every((body) => body.subEventId === SUB)).toBe(true);
  });

  it.each(['1980-01-01T00:00:00.000Z', '2026-10-07T12:00:00.000Z'])(
    'sends when the photo was added in place of a capture time the API refuses, %s (D-213)',
    async (impossible) => {
      const added = await store.enqueue('A', EVENT, SUB, {
        uri: photo.uri,
        capturedAt: impossible,
      });
      await createRunner().run();
      const sent = server.calls.flatMap((c) => (c.call === 'preflight' ? [c.body] : []));
      expect(sent.map((body) => body.capturedAt)).toEqual([
        new Date(added.createdAt).toISOString(),
      ]);
    },
  );

  it('moves the oldest photo first across events', async () => {
    await store.enqueue('A', OTHER_EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    await createRunner().run();
    expect(prepares).toEqual(['item-1', 'item-2']);
  });
});

describe('root invariant 7: the hash is SHA-256 of the exact upload.jpg bytes PUT', () => {
  it('sends the hash of the file it PUTs to the photo URL', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    await createRunner().run();
    const preflight = server.calls[0];
    if (preflight?.call !== 'preflight') throw new Error('No pre-flight');
    const photoPut = puts.find((put) => put.contentType === 'image/jpeg')!;
    expect(sha256(photoPut.bytes)).toBe(preflight.body.contentHash);
    expect(photoPut.path).toBe('A/item-1/upload.jpg');
  });

  it('never runs Stage 1 again once the hash is stored, across a retry and a relaunch', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(noAnswer()));
    await createRunner().run();
    expect(await only()).toMatchObject({ step: 'preflight', state: 'queued' });

    // A relaunch: a new store on the same database, a new runner.
    store = createStore();
    await createRunner().retryNow();
    expect(prepares).toEqual(['item-1']);
    const hashes = server.calls.flatMap((entry) =>
      entry.call === 'preflight' ? [entry.body.contentHash] : [],
    );
    expect(hashes).toHaveLength(2);
    expect(hashes[0]).toBe(hashes[1]);
    expect((await only()).state).toBe('uploaded');
  });
});

describe('root invariant 13: the thumbnail goes only to thumbnailUploadUrl', () => {
  it('PUTs the thumbnail once, as WebP, to the thumbnail URL and the photo nowhere else', async () => {
    const item = await store.enqueue('A', EVENT, SUB, photo);
    await createRunner().run();
    const mediaId = [...server.rows.keys()][0]!;
    const thumbnailPuts = puts.filter((put) => put.path === item.thumbnailPath);
    expect(thumbnailPuts).toEqual([
      expect.objectContaining({
        url: server.urls(mediaId).thumbnailUploadUrl,
        contentType: 'image/webp',
      }),
    ]);
    expect(puts.filter((put) => put.url === server.urls(mediaId).thumbnailUploadUrl)).toHaveLength(
      1,
    );
  });
});

describe('every arch §4 answer moves the photo to its state', () => {
  // Pre-flight answers. Each row is what the queue holds after the answer.
  it.each<[string, AnswerError, Partial<QueueItem>]>([
    [
      'no answer',
      noAnswer(),
      { state: 'queued', step: 'preflight', retryCount: 1, nextRetryAt: START + 5_000 },
    ],
    [
      '500 internal_error',
      new AnswerError(500, 'internal_error'),
      { state: 'queued', step: 'preflight', retryCount: 1, nextRetryAt: START + 5_000 },
    ],
    [
      'a 200 that is not JSON',
      new AnswerError(200),
      { state: 'queued', step: 'preflight', retryCount: 1 },
    ],
    [
      '401 no_session',
      new AnswerError(401, 'no_session'),
      { state: 'queued', step: 'preflight', retryCount: 0, nextRetryAt: null },
    ],
    [
      '400 invalid_request',
      new AnswerError(400, 'invalid_request'),
      { state: 'stopped', stoppedReason: 'invalid_request' },
    ],
    [
      '409 album_closed',
      new AnswerError(409, 'album_closed'),
      { state: 'waiting_album', stoppedReason: null },
    ],
    [
      '409 unverified',
      new AnswerError(409, 'unverified'),
      { state: 'waiting_verification', stoppedReason: null },
    ],
    [
      '422 event_full',
      new AnswerError(422, 'event_full'),
      { state: 'stopped', stoppedReason: 'event_full' },
    ],
    [
      '422 too_many_unfinished',
      new AnswerError(422, 'too_many_unfinished'),
      { state: 'stopped', stoppedReason: 'too_many_unfinished' },
    ],
    [
      '409 sub_event_missing',
      new AnswerError(409, 'sub_event_missing'),
      { state: 'stopped', stoppedReason: 'sub_event_missing' },
    ],
    [
      '403 not_member',
      new AnswerError(403, 'not_member'),
      { state: 'stopped', stoppedReason: 'not_member', step: 'preflight' },
    ],
    [
      '404 not_found',
      new AnswerError(404, 'not_found'),
      { state: 'stopped', stoppedReason: 'not_found', step: 'preflight' },
    ],
  ])('pre-flight %s', async (_name, error, expected) => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(error));
    await createRunner().run();
    expect(await only()).toMatchObject(expected);
    expect(puts).toEqual([]);
    expect(server.count('complete')).toBe(0);
  });

  it('pre-flight 409 duplicate leaves the queue with its files and no prompt', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(409, 'duplicate')));
    await createRunner().run();
    expect(await store.listForEvent('A', EVENT)).toEqual([]);
    expect([...disk.keys()]).toEqual([]);
  });

  it('pre-flight 403 and 404 ask the Event shell to check the event again', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(403, 'not_member')));
    await createRunner().run();
    expect(lost).toEqual([EVENT]);
  });

  it('pre-flight 201 or 200 makes it uploading at the photo PUT', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const hang = deferred<PutResult>();
    putScript.push(() => hang.promise);
    const running = createRunner().run();
    await until(() => puts.length === 2);
    const mediaId = [...server.rows.keys()][0]!;
    expect(await only()).toMatchObject({ state: 'uploading', step: 'put_photo', mediaId });
    hang.resolve('ok');
    await running;
  });

  it.each([
    ['the photo PUT', 0],
    ['the thumbnail PUT', 1],
  ])(
    'a failed %s goes back to queued at pre-flight and sends both files next time',
    async (_name, failing) => {
      await store.enqueue('A', EVENT, SUB, photo);
      if (failing === 1) putScript.push(async () => 'ok');
      putScript.push(async () => 'failed');
      const runner = createRunner();
      await runner.run();
      expect(await only()).toMatchObject({
        state: 'queued',
        step: 'preflight',
        retryCount: 1,
        nextRetryAt: clock + 5_000,
      });
      await fireNextTimer(runner);
      expect(server.count('preflight')).toBe(2);
      expect(server.rows.size).toBe(1);
      // Both files go together on each attempt, the failed one and the retry.
      expect(puts.map((put) => put.contentType)).toEqual([
        'image/jpeg',
        'image/webp',
        'image/jpeg',
        'image/webp',
      ]);
      expect((await only()).state).toBe('uploaded');
    },
  );

  // Completion answers, after both PUTs.
  it.each<[string, AnswerError, Partial<QueueItem>]>([
    [
      'no answer',
      noAnswer(),
      { state: 'uploading', step: 'complete', retryCount: 1, nextRetryAt: START + 5_000 },
    ],
    ['503', new AnswerError(503), { state: 'uploading', step: 'complete', retryCount: 1 }],
    [
      '401 no_session',
      new AnswerError(401, 'no_session'),
      { state: 'uploading', step: 'complete', retryCount: 0 },
    ],
    [
      '400 invalid_request',
      new AnswerError(400, 'invalid_request'),
      { state: 'stopped', stoppedReason: 'invalid_request' },
    ],
    [
      '403 not_member',
      new AnswerError(403, 'not_member'),
      { state: 'stopped', stoppedReason: 'not_member', step: 'complete' },
    ],
    [
      '404 not_found',
      new AnswerError(404, 'not_found'),
      { state: 'stopped', stoppedReason: 'not_found', step: 'complete' },
    ],
    [
      '403 not_uploader',
      new AnswerError(403, 'not_uploader'),
      { state: 'stopped', stoppedReason: 'not_uploader' },
    ],
    [
      '409 upload_missing',
      new AnswerError(409, 'upload_missing'),
      { state: 'queued', step: 'preflight', retryCount: 1 },
    ],
  ])('completion %s', async (_name, error, expected) => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => Promise.reject(error));
    await createRunner().run();
    expect(await only()).toMatchObject(expected);
    expect(server.count('preflight')).toBe(1);
  });

  it('clears the retry count once a completion that failed answers', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => Promise.reject(new AnswerError(503)));
    const runner = createRunner();
    await runner.run();
    expect(await only()).toMatchObject({ state: 'uploading', retryCount: 1 });
    await fireNextTimer(runner);
    expect(await only()).toMatchObject({ state: 'uploaded', retryCount: 0, nextRetryAt: null });
  });

  it('completion 409 duplicate leaves the queue with its files and no prompt', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => Promise.reject(new AnswerError(409, 'duplicate')));
    await createRunner().run();
    expect(await store.listForEvent('A', EVENT)).toEqual([]);
    expect([...disk.keys()]).toEqual([]);
  });

  it('completion 409 upload_missing resumes the row with fresh URLs and sends both files again', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => Promise.reject(new AnswerError(409, 'upload_missing')));
    const runner = createRunner();
    await runner.run();
    await fireNextTimer(runner);
    expect(server.rows.size).toBe(1);
    expect(puts.map((put) => put.contentType)).toEqual([
      'image/jpeg',
      'image/webp',
      'image/jpeg',
      'image/webp',
    ]);
    expect((await only()).state).toBe('uploaded');
  });
});

describe('a kill or a lost answer', () => {
  it('resumes after a kill past pre-flight and never drops the photo as its own duplicate', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    // The app dies during the photo PUT. Nothing from the first process runs again.
    putScript.push(() => new Promise<PutResult>(() => undefined));
    void createRunner().run();
    await until(() => puts.length === 2);

    store = createStore();
    await createRunner().run();
    expect(server.count('preflight')).toBe(2);
    expect(server.rows.size).toBe(1);
    const mediaId = [...server.rows.keys()][0]!;
    expect(server.rows.get(mediaId)?.finished).toBe(true);
    expect(await only()).toMatchObject({ state: 'uploaded', mediaId });
  });

  it('shows a photo killed mid-upload as queued again, so My Media can delete it', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    putScript.push(() => new Promise<PutResult>(() => undefined));
    void createRunner().run();
    await until(() => puts.length === 2);

    store = createStore();
    gate = 'offline';
    await createRunner().run();
    expect(await only()).toMatchObject({ state: 'queued', step: 'preflight' });
    expect(await store.remove('A', 'item-1')).toBe(true);
  });

  it('after a lost completion answer, completes again and never pre-flights', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    // The server marks the photo uploaded, and the answer never reaches the phone.
    server.completeScript.push(async () => {
      const mediaId = [...server.rows.keys()][0]!;
      server.realComplete('A', mediaId);
      throw noAnswer();
    });
    const runner = createRunner();
    await runner.run();
    expect(await only()).toMatchObject({ state: 'uploading', step: 'complete' });

    await fireNextTimer(runner);
    expect(server.count('preflight')).toBe(1);
    expect(server.count('complete')).toBe(2);
    expect((await only()).state).toBe('uploaded');
  });

  it('completes again after a relaunch when the completion answer was lost', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => new Promise<CompleteUploadResponse>(() => undefined));
    void createRunner().run();
    await until(() => server.count('complete') === 1);

    store = createStore();
    await createRunner().run();
    expect(server.count('preflight')).toBe(1);
    expect(server.count('complete')).toBe(2);
    expect((await only()).state).toBe('uploaded');
  });

  it('counts a kill during Stage 1 and stops the photo after the third (D-146)', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    for (let launch = 1; launch <= 3; launch++) {
      prepareScript.push(() => new Promise<never>(() => undefined));
      store = createStore();
      void createRunner().run();
      await until(() => prepares.length === launch);
    }
    store = createStore();
    await createRunner().run();
    expect(prepares).toHaveLength(3);
    expect(await only()).toMatchObject({ state: 'stopped', stoppedReason: 'invalid_request' });
    expect(server.calls).toEqual([]);
  });

  it('stops a photo whose Stage 1 fails three times, with backoff between', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    for (let i = 0; i < 3; i++) prepareScript.push(() => Promise.reject(new Error('decode')));
    const runner = createRunner();
    await runner.run();
    expect(await only()).toMatchObject({
      state: 'queued',
      step: 'prepare',
      retryCount: 1,
      nextRetryAt: clock + 5_000,
    });
    await fireNextTimer(runner);
    expect(await only()).toMatchObject({ retryCount: 2, nextRetryAt: clock + 10_000 });
    await fireNextTimer(runner);
    expect(await only()).toMatchObject({ state: 'stopped', stoppedReason: 'invalid_request' });
    expect(server.calls).toEqual([]);
  });
});

describe('the account that queued the photo', () => {
  it('cancels the PUT when the account changes, sends nothing more and leaves the item as it was', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    putScript.push(
      (signal) =>
        new Promise<PutResult>((resolve) => {
          signal.addEventListener('abort', () => resolve('failed'));
        }),
    );
    const runner = createRunner();
    const running = runner.run();
    await until(() => puts.length === 2);
    const before = await only();

    user = 'B';
    void runner.accountChanged();
    await running;
    expect(await only()).toEqual(before);
    expect(server.calls).toHaveLength(1);
    expect(server.calls.every((entry) => entry.userId === 'A')).toBe(true);
    expect(puts).toHaveLength(2);
  });

  it('ignores a pre-flight answer that arrives after the account changed', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer = deferred<PreflightUploadResponse>();
    server.preflightScript.push(() => answer.promise);
    const runner = createRunner();
    const running = runner.run();
    await until(() => server.count('preflight') === 1);
    const before = await only();

    user = 'B';
    void runner.accountChanged();
    answer.resolve(server.urls(randomUUID()));
    await running;
    expect(await only()).toEqual(before);
    expect(puts).toEqual([]);
  });

  it('ignores a completion answer that arrives after the account changed', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer = deferred<CompleteUploadResponse>();
    server.completeScript.push(() => answer.promise);
    const runner = createRunner();
    const running = runner.run();
    await until(() => server.count('complete') === 1);

    user = null;
    void runner.accountChanged();
    answer.resolve({ status: 'completed' });
    await running;
    expect(await only()).toMatchObject({ state: 'uploading', step: 'complete' });
  });

  it('finishes the photo when its account signs back in', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    putScript.push(
      (signal) =>
        new Promise<PutResult>((resolve) => {
          signal.addEventListener('abort', () => resolve('failed'));
        }),
    );
    const runner = createRunner();
    const running = runner.run();
    await until(() => puts.length === 2);
    user = 'B';
    void runner.accountChanged();
    await running;

    user = 'A';
    await runner.accountChanged();
    expect(server.rows.size).toBe(1);
    expect((await only()).state).toBe('uploaded');
    expect(server.calls.every((entry) => entry.userId === 'A')).toBe(true);
  });

  it('never picks another account’s photos or a Local Only photo', async () => {
    await store.enqueue('B', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    await store.update('A', 'item-2', { state: 'local_only' });
    await createRunner().run();
    expect(prepares).toEqual([]);
    expect(server.calls).toEqual([]);
    expect((await only('B')).state).toBe('queued');
    expect((await only('A')).state).toBe('local_only');
  });

  it('starts nothing with nobody signed in', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    user = null;
    await createRunner().run();
    expect(prepares).toEqual([]);
  });
});

describe('My Media Delete racing the runner', () => {
  it('lets a Delete before the pre-flight answer win, and PUTs nothing for the deleted row', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer = deferred<PreflightUploadResponse>();
    server.preflightScript.push(() => answer.promise);
    const running = createRunner().run();
    await until(() => server.count('preflight') === 1);

    expect(await store.remove('A', 'item-1')).toBe(true);
    answer.resolve(server.urls(randomUUID()));
    await running;
    expect(puts).toEqual([]);
    expect(server.count('complete')).toBe(0);
    expect(await store.listForEvent('A', EVENT)).toEqual([]);
    expect([...disk.keys()]).toEqual([]);
  });

  it('refuses a Delete once the photo is uploading, and the upload finishes', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const hang = deferred<PutResult>();
    putScript.push(() => hang.promise);
    const running = createRunner().run();
    await until(() => puts.length === 2);

    expect(await store.remove('A', 'item-1')).toBe(false);
    hang.resolve('ok');
    await running;
    expect((await only()).state).toBe('uploaded');
  });

  it('cleans up the prepared file when a Delete lands during Stage 1', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const release = deferred<void>();
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        const photoPath = `${item.userId}/${item.id}/upload.jpg`;
        const bytes = new TextEncoder().encode('jpeg');
        disk.set(photoPath, bytes);
        await release.promise;
        return { photoPath, contentHash: sha256(bytes) };
      },
    });
    const running = runner.run();
    await until(() => prepares.length === 1);
    expect(await store.remove('A', 'item-1')).toBe(true);
    release.resolve();
    await running;
    expect(server.calls).toEqual([]);
    expect([...disk.keys()]).toEqual([]);
  });

  // S-30's Move to Local Only races the runner the way Delete does (D-160).
  it('never PUTs a photo moved to Local Only before its pre-flight answer', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer = deferred<PreflightUploadResponse>();
    server.preflightScript.push(() => answer.promise);
    const running = createRunner().run();
    await until(() => server.count('preflight') === 1);

    expect(await store.toLocalOnly('A', 'item-1')).toBe(true);
    answer.resolve(server.urls(randomUUID()));
    await running;
    expect(puts).toEqual([]);
    expect(server.count('complete')).toBe(0);
    const moved = await only();
    expect(moved).toMatchObject({ state: 'local_only', mediaId: null, contentHash: null });
    expect(disk.has(moved.photoPath!)).toBe(true);
  });

  it('keeps a moved photo when its pre-flight answers duplicate', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer = deferred<PreflightUploadResponse>();
    server.preflightScript.push(() => answer.promise);
    const running = createRunner().run();
    await until(() => server.count('preflight') === 1);

    await store.toLocalOnly('A', 'item-1');
    answer.reject(new AnswerError(409, 'duplicate'));
    await running;
    const moved = await only();
    expect(moved.state).toBe('local_only');
    expect(disk.has(moved.photoPath!)).toBe(true);
    expect(disk.has(moved.thumbnailPath)).toBe(true);
  });

  it('keeps the source of a photo moved during Stage 1 and discards the prepared file', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const release = deferred<void>();
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        const photoPath = `${item.userId}/${item.id}/upload.jpg`;
        const bytes = new TextEncoder().encode('jpeg');
        disk.set(photoPath, bytes);
        await release.promise;
        return { photoPath, contentHash: sha256(bytes) };
      },
    });
    const running = runner.run();
    await until(() => prepares.length === 1);
    expect(await store.toLocalOnly('A', 'item-1')).toBe(true);
    release.resolve();
    await running;
    expect(server.calls).toEqual([]);
    expect(await only()).toMatchObject({
      state: 'local_only',
      photoPath: 'A/item-1/source.heic',
      contentHash: null,
    });
    expect([...disk.keys()].sort()).toEqual(['A/item-1/source.heic', 'A/item-1/thumb.webp']);
  });
});

describe('waiting, backoff and release', () => {
  it('backs off 5 seconds doubling, and pauses the whole runner after a failure with no answer', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(noAnswer()));
    const runner = createRunner();
    await runner.run();
    // The second photo waits for the pause rather than meeting the same outage at once.
    expect(server.count('preflight')).toBe(1);
    expect(timers.filter((timer) => !timer.cancelled).map((timer) => timer.at)).toEqual([
      clock + 5_000,
    ]);

    server.preflightScript.push(() => Promise.reject(noAnswer()));
    await fireNextTimer(runner);
    const first = (await store.listForEvent('A', EVENT)).find((row) => row.id === 'item-1')!;
    expect(first).toMatchObject({ retryCount: 2, nextRetryAt: clock + 10_000 });
    expect(prepares).toEqual(['item-1']);

    // The first photo's own backoff is now longer than the pause, so the second goes next.
    await fireNextTimer(runner);
    expect(prepares).toEqual(['item-1', 'item-2']);
  });

  it('retries every photo at once on the foreground, ignoring its backoff', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(noAnswer()));
    const runner = createRunner();
    await runner.run();
    expect((await only()).nextRetryAt).toBe(clock + 5_000);

    await runner.retryNow();
    expect((await only()).state).toBe('uploaded');
  });

  it('waits on a 401 without a timer until something wakes it', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(401, 'no_session')));
    const runner = createRunner();
    await runner.run();
    expect(server.count('preflight')).toBe(1);
    expect(timers.filter((timer) => !timer.cancelled)).toEqual([]);

    await runner.retryNow();
    const rows = await store.listForEvent('A', EVENT);
    expect(rows.map((row) => row.state)).toEqual(['uploaded', 'uploaded']);
  });

  it('waits offline, and on cellular while Upload over Mobile Data is off', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const runner = createRunner();
    for (const closed of ['offline', 'cellular'] as const) {
      gate = closed;
      await runner.run();
      expect(prepares).toEqual([]);
      expect(server.calls).toEqual([]);
    }
    gate = 'open';
    await runner.run();
    expect((await only()).state).toBe('uploaded');
  });

  it.each(['offline', 'cellular'] as const)(
    'looks at a gate closed by %s again after 15 s, with no network event',
    async (closed) => {
      await store.enqueue('A', EVENT, SUB, photo);
      const runner = createRunner();
      gate = closed;
      await runner.run();
      const live = () => timers.filter((timer) => !timer.cancelled);
      expect(live().map((timer) => timer.at - clock)).toEqual([15_000]);
      await fireNextTimer(runner);
      expect(live()).toHaveLength(1);
      expect(server.calls).toEqual([]);
      gate = 'open';
      await fireNextTimer(runner);
      expect((await only()).state).toBe('uploaded');
    },
  );

  it('looks again for a photo that was backing off, and not at all with nothing to send', async () => {
    const runner = createRunner();
    gate = 'offline';
    await runner.run();
    expect(timers).toEqual([]);
    const item = await store.enqueue('A', EVENT, SUB, photo);
    await store.update('A', item.id, { nextRetryAt: clock + 300_000, retryCount: 6 });
    await runner.run();
    expect(timers.map((timer) => timer.at - clock)).toEqual([15_000]);
    runner.suspend();
    expect(timers[0]!.cancelled).toBe(true);
  });

  it('logs each change of state once, naming nothing', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const lines: string[] = [];
    const runner = createRunner({ log: (line) => lines.push(line) });
    gate = 'offline';
    await runner.run();
    await runner.run();
    gate = 'open';
    await runner.run();
    runner.suspend();
    expect(lines).toEqual([
      'Uploads: offline',
      'Uploads: uploading',
      'Uploads: idle',
      'Uploads: suspended',
    ]);
  });

  it.each(['waiting_album', 'waiting_verification'] as const)(
    'release moves %s photos of that event back to queued, and they upload',
    async (state) => {
      await store.enqueue('A', EVENT, SUB, photo);
      await store.enqueue('A', OTHER_EVENT, SUB, photo);
      const code = state === 'waiting_album' ? 'album_closed' : 'unverified';
      server.preflightScript.push(
        () => Promise.reject(new AnswerError(409, code)),
        () => Promise.reject(new AnswerError(409, code)),
      );
      const runner = createRunner();
      await runner.run();
      expect(await store.release('B', EVENT, state, [SUB])).toBe(0);
      expect(await store.release('A', EVENT, state, [SUB])).toBe(1);
      await runner.retryNow();
      expect((await only('A', EVENT)).state).toBe('uploaded');
      expect((await only('A', OTHER_EVENT)).state).toBe(state);
    },
  );

  it('a fresh event answer releases a photo stopped at completion back to completion', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(() => Promise.reject(new AnswerError(403, 'not_member')));
    const runner = createRunner();
    await runner.run();
    expect(await store.releaseLostAccess('A', EVENT, clock)).toBe(1);
    expect(await only()).toMatchObject({
      state: 'uploading',
      step: 'complete',
      stoppedReason: null,
    });
    await runner.retryNow();
    expect(server.count('preflight')).toBe(1);
    expect((await only()).state).toBe('uploaded');
  });

  it('a fresh event answer releases a photo stopped at pre-flight back to pre-flight', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(404, 'not_found')));
    const runner = createRunner();
    await runner.run();
    expect(await store.releaseLostAccess('A', EVENT, clock)).toBe(1);
    expect(await only()).toMatchObject({ state: 'queued', step: 'preflight' });
    await runner.retryNow();
    expect((await only()).state).toBe('uploaded');
  });

  it('never releases a photo stopped for a reason that does not clear', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(422, 'event_full')));
    await createRunner().run();
    expect(await store.releaseLostAccess('A', EVENT, clock)).toBe(0);
    expect((await only()).state).toBe('stopped');
  });

  it('stops a photo whose prepared file is gone instead of retrying for ever', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(async () => {
      disk.delete('A/item-1/upload.jpg');
      return server.realPreflight('A', (server.calls[0] as { body: PreflightUploadRequest }).body);
    });
    await createRunner().run();
    expect(await only()).toMatchObject({ state: 'stopped', stoppedReason: 'invalid_request' });
  });
});

describe('found by the done stage review', () => {
  it('keeps the backoff through a lost-access release, so a pre-flight refused while the event answers 200 cannot loop', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    for (let i = 0; i < 20; i++) {
      server.preflightScript.push(() => Promise.reject(new AnswerError(404, 'not_found')));
    }
    const releases: Promise<unknown>[] = [];
    // As queue.ts wires it: the Event shell's fresh 200 releases the photo and wakes the runner.
    const runner: UploadRunner = createRunner({
      lostAccess: (eventId) => {
        releases.push(store.releaseLostAccess('A', eventId, clock).then(() => runner.run()));
      },
    });
    await runner.run();
    await until(() => releases.length === 1);
    await Promise.all(releases);
    expect(server.count('preflight')).toBe(1);
    expect(await only()).toMatchObject({
      state: 'queued',
      step: 'preflight',
      retryCount: 1,
      nextRetryAt: clock + 5_000,
    });

    // Each refusal doubles the wait, as any other failure does.
    await fireNextTimer(runner);
    await until(() => releases.length === 2);
    await Promise.all(releases);
    expect(server.count('preflight')).toBe(2);
    expect((await only()).nextRetryAt).toBe(clock + 10_000);
  });

  // A run() can land after the loop's last look at `again` and before `running` is cleared. Each
  // case lands it a different number of microtask hops after the last nextWake read.
  it.each(Array.from({ length: 24 }, (_, hops) => hops))(
    'starts another pass for a run() that lands %i hops after the last check',
    async (hops) => {
      let passes = 0;
      let armed = true;
      const fake = {
        recover: async () => 0,
        clearBackoff: async () => 0,
        nextUpload: async () => {
          passes++;
          return null;
        },
        nextWake: async () => {
          if (armed) {
            armed = false;
            let later = Promise.resolve();
            for (let i = 0; i < hops; i++) later = later.then(() => undefined);
            void later.then(() => runner.run());
          }
          return null;
        },
      } as unknown as QueueStore;
      const runner: UploadRunner = createRunner({ store: async () => fake });
      await runner.run();
      await until(() => passes >= 2);
    },
  );

  it('holds a second copy of the same photo while the first is in flight, then drops it as a duplicate', async () => {
    // One photo added twice on one phone: Stage 1 writes the same bytes for both.
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        const photoPath = `${item.userId}/${item.id}/upload.jpg`;
        const bytes = new TextEncoder().encode('jpeg:same photo');
        disk.set(photoPath, bytes);
        return { photoPath, contentHash: sha256(bytes) };
      },
    });
    await store.enqueue('A', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(
      () => Promise.reject(noAnswer()),
      () => Promise.reject(noAnswer()),
    );
    await runner.run(); // item-1's completion gets no answer
    await fireNextTimer(runner); // nor again, so it backs off 10 seconds
    await fireNextTimer(runner); // the pause ends, and item-2 is prepared
    const second = (path: string) => path.startsWith('A/item-2/');
    expect(prepares).toEqual(['item-1', 'item-2']);
    expect(server.count('preflight')).toBe(1);
    expect(puts.filter((put) => second(put.path))).toEqual([]);

    await fireNextTimer(runner); // item-1 completes, and item-2's pre-flight answers duplicate
    const rows = await store.listForEvent('A', EVENT);
    expect(rows.map((row) => [row.id, row.state])).toEqual([['item-1', 'uploaded']]);
    expect(puts.filter((put) => second(put.path))).toEqual([]);
    expect(server.count('complete')).toBe(3);
  });

  it('binds no skip list while every attempt settles its photo', async () => {
    for (let i = 0; i < 3; i++) await store.enqueue('A', EVENT, SUB, photo);
    const skips: string[][] = [];
    const nextUpload = store.nextUpload.bind(store);
    store.nextUpload = async (userId, horizon, skip) => {
      skips.push([...skip]);
      return nextUpload(userId, horizon, skip);
    };
    const runner = createRunner();
    await runner.run();
    await runner.retryNow();
    expect((await store.listForEvent('A', EVENT)).map((row) => row.state)).toEqual([
      'uploaded',
      'uploaded',
      'uploaded',
    ]);
    expect(skips.every((skip) => skip.length === 0)).toBe(true);
  });

  it('a shut-down runner cancels its PUT, writes nothing more and starts nothing', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    putScript.push(
      (signal) =>
        new Promise<PutResult>((resolve) => {
          signal.addEventListener('abort', () => resolve('failed'));
        }),
    );
    const runner = createRunner();
    const running = runner.run();
    await until(() => puts.length === 2);
    const before = await only();

    runner.shutdown();
    await running;
    await runner.run();
    await runner.retryNow();
    expect(await only()).toEqual(before);
    expect(server.calls).toHaveLength(1);
    expect(timers.filter((timer) => !timer.cancelled)).toEqual([]);
  });
});

// Native protection ends with expiry, refusal or service shutdown, and the runner suspends until
// the app returns to the foreground (D-158). Unlike shutdown(), suspension can be undone, and it
// keeps every photo's step, prepared file, hash and retry count.
describe('reversible suspension (D-158)', () => {
  // A call that never answers by itself and fails once its attempt is aborted, as fetch does.
  const untilAborted =
    <T>(fail: () => T) =>
    (signal: AbortSignal) =>
      new Promise<T>((resolve, reject) => {
        signal.addEventListener('abort', () => {
          try {
            resolve(fail());
          } catch (error) {
            reject(error);
          }
        });
      });
  const abortAnswer = () => {
    throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
  };
  const live = () => timers.filter((timer) => !timer.cancelled);

  it('aborts a pre-flight in flight, writes nothing, and resumes through pre-flight with the stored bytes', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(untilAborted<PreflightUploadResponse>(abortAnswer));
    const runner = createRunner();
    const running = runner.run();
    await until(() => server.count('preflight') === 1);
    const before = await only();
    expect(before).toMatchObject({ state: 'queued', step: 'preflight', retryCount: 0 });

    runner.suspend();
    await running;
    expect(await only()).toEqual(before);
    expect(live()).toEqual([]);

    runner.resume();
    await runner.retryNow();
    const after = await only();
    expect(after.state).toBe('uploaded');
    expect(prepares).toEqual(['item-1']);
    const hashes = server.calls.flatMap((entry) =>
      entry.call === 'preflight' ? [entry.body.contentHash] : [],
    );
    expect(hashes).toEqual([before.contentHash, before.contentHash]);
  });

  it.each<[string, number]>([
    ['photo', 0],
    ['thumbnail', 1],
  ])(
    'aborts the %s PUT without counting a failure, and recovery returns through pre-flight',
    async (_file, index) => {
      await store.enqueue('A', EVENT, SUB, photo);
      if (index === 1) putScript.push(async () => 'ok');
      putScript.push(untilAborted<PutResult>(() => 'failed'));
      const runner = createRunner();
      const running = runner.run();
      await until(() => puts.length === 2);
      const before = await only();

      runner.suspend();
      await running;
      expect(await only()).toEqual(before);
      expect(before).toMatchObject({ state: 'uploading', retryCount: 0 });

      runner.resume();
      await runner.retryNow();
      expect(server.count('preflight')).toBe(2);
      expect(server.rows.size).toBe(1);
      expect(prepares).toEqual(['item-1']);
      expect(await only()).toMatchObject({ state: 'uploaded', retryCount: 0 });
      // Both files went again on the resumed row, from the same upload.jpg.
      expect(puts.slice(-2).map((entry) => entry.path)).toEqual([
        'A/item-1/upload.jpg',
        before.thumbnailPath,
      ]);
    },
  );

  it('after the completion checkpoint, retries completion only', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.completeScript.push(untilAborted<CompleteUploadResponse>(abortAnswer));
    const runner = createRunner();
    const running = runner.run();
    await until(() => server.count('complete') === 1);

    runner.suspend();
    await running;
    expect(await only()).toMatchObject({ state: 'uploading', step: 'complete', retryCount: 0 });

    // A relaunch's recovery leaves it at completion too.
    await store.recover('A');
    runner.resume();
    await runner.retryNow();
    expect(server.count('preflight')).toBe(1);
    expect(server.count('complete')).toBe(2);
    expect(puts).toHaveLength(2);
    expect((await only()).state).toBe('uploaded');
  });

  it('lets Stage 1 store its bytes once, then sends nothing until resumed', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const stage1 = deferred<{ photoPath: string; contentHash: string }>();
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        return stage1.promise;
      },
    });
    const running = runner.run();
    await until(() => prepares.length === 1);

    runner.suspend();
    const bytes = new TextEncoder().encode('jpeg:item-1');
    disk.set('A/item-1/upload.jpg', bytes);
    stage1.resolve({ photoPath: 'A/item-1/upload.jpg', contentHash: sha256(bytes) });
    await running;
    expect(await only()).toMatchObject({
      state: 'queued',
      step: 'preflight',
      contentHash: sha256(bytes),
    });
    expect(server.calls).toEqual([]);

    runner.resume();
    await runner.retryNow();
    expect(prepares).toEqual(['item-1']);
    expect((await only()).state).toBe('uploaded');
  });

  it('starts no pass, Stage 1 or timer while suspended, whatever wakes it', async () => {
    const runner = createRunner();
    runner.suspend();
    await store.enqueue('A', EVENT, SUB, photo);
    await runner.run();
    await runner.retryNow();
    await runner.accountChanged();
    expect(prepares).toEqual([]);
    expect(server.calls).toEqual([]);
    expect(live()).toEqual([]);
  });

  it('keeps backoff and retry counts, cancels the timer, and a wake while suspended clears nothing', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(noAnswer()));
    const runner = createRunner();
    await runner.run();
    const backingOff = await only();
    expect(backingOff).toMatchObject({ retryCount: 1, nextRetryAt: clock + 5_000 });
    expect(live()).toHaveLength(1);

    runner.suspend();
    expect(live()).toEqual([]);
    // A reconnect in the background, after protection ended, waits for the foreground.
    await runner.retryNow();
    runner.resume();
    await runner.run();
    expect(await only()).toEqual(backingOff);
    expect(server.count('preflight')).toBe(1);
    // The resumed runner sets its own timer for the backoff it kept.
    expect(live().map((timer) => timer.at)).toEqual([clock + 5_000]);

    await fireNextTimer(runner);
    expect((await only()).state).toBe('uploaded');
  });

  it('a release in the background stores its change and waits for the foreground to send', async () => {
    const item = await store.enqueue('A', EVENT, SUB, photo);
    await store.update('A', item.id, { state: 'waiting_album' });
    const runner = createRunner();
    runner.suspend();
    // queue.ts's release: the durable write, then a wake.
    expect(await store.release('A', EVENT, 'waiting_album')).toBe(1);
    await runner.retryNow();
    await runner.run();
    expect(await only()).toMatchObject({ state: 'queued' });
    expect(prepares).toEqual([]);
    expect(server.calls).toEqual([]);

    runner.resume();
    await runner.retryNow();
    expect((await only()).state).toBe('uploaded');
  });

  it('shutdown stays permanent after a suspension', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const runner = createRunner();
    runner.suspend();
    runner.shutdown();
    runner.resume();
    await runner.retryNow();
    expect(server.calls).toEqual([]);
  });
});

// What the runner reports after each pass. The coordinator keeps native protection only while the
// report is uploading or backoff (D-158).
describe('activity reports', () => {
  function recorded() {
    const reports: [string, string][] = [];
    const runner = createRunner({
      activity: (userId, activity) => {
        reports.push([userId, activity]);
      },
    });
    return { reports, runner };
  }

  it('reports uploading while an attempt runs, then idle once nothing is left', async () => {
    const { reports, runner } = recorded();
    await runner.run();
    expect(reports).toEqual([['A', 'idle']]);
    reports.length = 0;
    await store.enqueue('A', EVENT, SUB, photo);
    await runner.run();
    expect(reports).toEqual([
      ['A', 'uploading'],
      ['A', 'idle'],
    ]);
  });

  it('reports backoff while queued work waits on a timer, for a pause or a photo backoff', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(noAnswer()));
    const { reports, runner } = recorded();
    await runner.run();
    expect(reports.at(-1)).toEqual(['A', 'backoff']);
  });

  it.each(['waiting_album', 'waiting_verification', 'stopped', 'local_only'] as const)(
    'reports idle when only %s photos remain',
    async (state) => {
      const item = await store.enqueue('A', EVENT, SUB, photo);
      await store.update('A', item.id, {
        state,
        ...(state === 'stopped' ? { stoppedReason: 'event_full' as const } : {}),
      });
      const { reports, runner } = recorded();
      await runner.run();
      expect(reports).toEqual([['A', 'idle']]);
    },
  );

  it.each(['offline', 'cellular'] as const)(
    'reports %s when the gate is closed',
    async (closed) => {
      await store.enqueue('A', EVENT, SUB, photo);
      gate = closed;
      const { reports, runner } = recorded();
      await runner.run();
      expect(reports).toEqual([['A', closed]]);
    },
  );

  it('reports session after a 401', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(401, 'no_session')));
    const { reports, runner } = recorded();
    await runner.run();
    expect(reports.at(-1)).toEqual(['A', 'session']);
  });

  it('reports nothing for a pass that a suspension or an account change cut short', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    putScript.push(
      (signal) =>
        new Promise<PutResult>((resolve) => {
          signal.addEventListener('abort', () => resolve('failed'));
        }),
    );
    const { reports, runner } = recorded();
    const running = runner.run();
    await until(() => puts.length === 2);
    runner.suspend();
    await running;
    expect(reports).toEqual([['A', 'uploading']]);
  });
});

describe('the network gate (D-146)', () => {
  it.each<[boolean, boolean, string | undefined, NetworkGate]>([
    [false, true, 'WIFI', 'offline'],
    [true, true, 'CELLULAR', 'open'],
    [true, false, 'WIFI', 'open'],
    [true, false, 'ETHERNET', 'open'],
    [true, false, 'CELLULAR', 'cellular'],
    [true, false, 'VPN', 'cellular'],
    [true, false, 'UNKNOWN', 'cellular'],
    [true, false, undefined, 'cellular'],
  ])('online %s, Mobile Data %s, network %s: %s', (online, mobileData, type, expected) => {
    expect(gateFor(online, mobileData, type)).toBe(expected);
  });
});

// The album can open while a pre-flight is in flight. The release that the event answer starts
// then finds nothing waiting, so the runner checks again after its own waiting write (arch §4.3,
// D-161).
describe('S-31: the album opening during a pre-flight', () => {
  type AlbumAnswer = { open: boolean; at: number };
  function albumRunner(answer: () => AlbumAnswer | undefined) {
    const asked: [string, string][] = [];
    const runner = createRunner({
      albumAnswer: (userId, eventId) => {
        asked.push([userId, eventId]);
        return answer();
      },
    });
    return { runner, asked };
  }

  it('releases the photo when an open answer arrived after its pre-flight was sent', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    let answer: AlbumAnswer | undefined;
    server.preflightScript.push(async () => {
      // The Admin opens the album and the event refetch lands before this refusal does.
      clock += 10;
      answer = { open: true, at: clock };
      throw new AnswerError(409, 'album_closed');
    });
    const { runner, asked } = albumRunner(() => answer);
    await runner.run();
    expect((await only()).state).toBe('uploaded');
    expect(server.count('preflight')).toBe(2);
    expect(asked).toContainEqual(['A', EVENT]);
  });

  it('keeps the photo waiting when the open answer arrived before its pre-flight was sent', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const answer: AlbumAnswer = { open: true, at: clock - 1 };
    server.preflightScript.push(() => Promise.reject(new AnswerError(409, 'album_closed')));
    const { runner } = albumRunner(() => answer);
    await runner.run();
    expect((await only()).state).toBe('waiting_album');
    expect(server.count('preflight')).toBe(1);
  });

  it('keeps the photo waiting when the newer answer shows the album closed', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    let answer: AlbumAnswer | undefined;
    server.preflightScript.push(async () => {
      clock += 10;
      answer = { open: false, at: clock };
      throw new AnswerError(409, 'album_closed');
    });
    const { runner } = albumRunner(() => answer);
    await runner.run();
    expect((await only()).state).toBe('waiting_album');
    expect(server.count('preflight')).toBe(1);
  });

  it('keeps the photo waiting with no fetched answer at all', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    server.preflightScript.push(() => Promise.reject(new AnswerError(409, 'album_closed')));
    const { runner } = albumRunner(() => undefined);
    await runner.run();
    expect((await only()).state).toBe('waiting_album');
  });

  it('writes nothing more when the account changed during the refused pre-flight', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    let answer: AlbumAnswer | undefined;
    server.preflightScript.push(async () => {
      clock += 10;
      answer = { open: true, at: clock };
      user = 'B';
      throw new AnswerError(409, 'album_closed');
    });
    const { runner } = albumRunner(() => answer);
    await runner.run();
    // The answer belongs to an account that is gone, so the photo is left as it was.
    expect((await only()).state).toBe('queued');
    expect(server.count('preflight')).toBe(1);
  });
});

describe('transport changes during an attempt', () => {
  it.each(['preflight', 'photo', 'thumbnail', 'complete'] as const)(
    'cancels %s on disallowed cellular and resumes its durable checkpoint',
    async (stage) => {
      await store.enqueue('A', EVENT, SUB, photo);
      const blocked = (signal: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
          );
        });
      if (stage === 'preflight') server.preflightScript.push(blocked);
      else if (stage === 'complete') server.completeScript.push(blocked);
      else {
        if (stage === 'thumbnail') putScript.push(async () => 'ok');
        putScript.push(blocked);
      }
      const runner = createRunner();
      const running = runner.run();
      await until(() =>
        stage === 'preflight'
          ? server.count('preflight') === 1
          : stage === 'complete'
            ? server.count('complete') === 1
            : puts.length === 2,
      );
      const before = await only();
      gate = 'cellular';
      await runner.networkChanged();
      await running;
      expect(await only()).toEqual(
        stage === 'photo' || stage === 'thumbnail'
          ? { ...before, state: 'queued', step: 'preflight' }
          : before,
      );
      expect(server.count('complete')).toBe(stage === 'complete' ? 1 : 0);
      gate = 'open';
      await runner.networkChanged();
      expect((await only()).state).toBe('uploaded');
      expect(prepares).toEqual(['item-1']);
      expect(server.count('preflight')).toBe(stage === 'complete' ? 1 : 2);
      runner.shutdown();
    },
  );
  it('finishes local preparation but sends nothing when Wi-Fi disappears', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const prepared = deferred<{ photoPath: string; contentHash: string }>();
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        return prepared.promise;
      },
    });
    const running = runner.run();
    await until(() => prepares.length === 1);
    gate = 'cellular';
    const changed = runner.networkChanged();
    const bytes = new TextEncoder().encode('jpeg:item-1');
    disk.set('A/item-1/upload.jpg', bytes);
    prepared.resolve({ photoPath: 'A/item-1/upload.jpg', contentHash: sha256(bytes) });
    await changed;
    await running;
    expect(server.calls).toHaveLength(0);
    gate = 'open';
    await runner.networkChanged();
    expect(prepares).toEqual(['item-1']);
    expect((await only()).state).toBe('uploaded');
    runner.shutdown();
  });
  it('checks the gate before completion even if the transport event arrives late', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    // Both PUTs start together, so the next send after them is completion.
    putScript.push(async () => {
      gate = 'cellular';
      return 'ok';
    });
    const runner = createRunner();
    await runner.run();
    expect(puts).toHaveLength(2);
    expect(server.count('complete')).toBe(0);
    expect(await only()).toMatchObject({ state: 'uploading', step: 'complete', retryCount: 0 });
    gate = 'open';
    await runner.networkChanged();
    expect((await only()).state).toBe('uploaded');
    // Completion went once the gate opened, and neither file was sent again.
    expect(server.count('preflight')).toBe(1);
    expect(puts).toHaveLength(2);
    runner.shutdown();
  });
});

// A photo's two files go to R2 together, and photos still go one at a time (spec §4.8.3).
describe('both files of one photo go together', () => {
  // A PUT that answers only once its attempt is aborted, as an upload does.
  const failsWhenAborted = (signal: AbortSignal) =>
    new Promise<PutResult>((resolve) => {
      signal.addEventListener('abort', () => resolve('failed'));
    });
  // Lets every promise chain the runner has started run as far as it can.
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  it('starts the thumbnail before the photo answers and completes only after both', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const photoPut = deferred<PutResult>();
    const thumbnailPut = deferred<PutResult>();
    putScript.push(
      () => photoPut.promise,
      () => thumbnailPut.promise,
    );
    const running = createRunner().run();
    await until(() => puts.length === 2);
    expect(puts.map((put) => put.contentType)).toEqual(['image/jpeg', 'image/webp']);

    photoPut.resolve('ok');
    await settle();
    expect(await only()).toMatchObject({ state: 'uploading', step: 'put_photo' });
    expect(server.count('complete')).toBe(0);

    thumbnailPut.resolve('ok');
    await running;
    expect(server.count('complete')).toBe(1);
    expect((await only()).state).toBe('uploaded');
  });

  it.each<[string, number]>([
    ['photo', 0],
    ['thumbnail', 1],
  ])(
    'a failed %s PUT cancels the other, and both go again after pre-flight',
    async (_file, failing) => {
      await store.enqueue('A', EVENT, SUB, photo);
      const other: AbortSignal[] = [];
      const waits = (signal: AbortSignal) => {
        other.push(signal);
        return failsWhenAborted(signal);
      };
      const fails = async (): Promise<PutResult> => 'failed';
      putScript.push(...(failing === 0 ? [fails, waits] : [waits, fails]));
      const runner = createRunner();
      await runner.run();
      expect(other).toHaveLength(1);
      expect(other[0]!.aborted).toBe(true);
      expect(await only()).toMatchObject({ state: 'queued', step: 'preflight', retryCount: 1 });

      await fireNextTimer(runner);
      expect(server.count('preflight')).toBe(2);
      expect(server.rows.size).toBe(1);
      expect(puts.slice(2).map((put) => put.contentType)).toEqual(['image/jpeg', 'image/webp']);
      expect((await only()).state).toBe('uploaded');
    },
  );

  it('stops the photo when a file is missing, even if the other PUT failed', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    disk.delete((await only()).thumbnailPath);
    putScript.push(async () => 'failed');
    await createRunner().run();
    expect(await only()).toMatchObject({ state: 'stopped', stoppedReason: 'invalid_request' });
    expect(server.count('complete')).toBe(0);
  });
});

describe('two photos at a time', () => {
  // Holds every photo's PUT until the test lets it go, by queue id.
  function heldPuts() {
    const held = new Map<string, ReturnType<typeof deferred<PutResult>>>();
    const started: string[] = [];
    let most = 0;
    const put: RunnerDeps['put'] = async (path, _url, _type, signal) => {
      const id = path.split('/')[1]!;
      if (path.endsWith('.webp')) return 'ok';
      const answer = deferred<PutResult>();
      held.set(id, answer);
      started.push(id);
      most = Math.max(most, held.size);
      signal.addEventListener('abort', () => answer.resolve('failed'));
      return answer.promise.finally(() => held.delete(id));
    };
    return { put, held, started, most: () => most };
  }
  const states = async () =>
    (await store.listForEvent('A', EVENT)).map((row) => [row.id, row.state]).sort();

  it('never holds more than two, and sends each photo once', async () => {
    const wire = heldPuts();
    const runner = createRunner({ put: wire.put }, 2);
    for (let i = 0; i < 5; i += 1) await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    for (let sent = 0; sent < 5; sent += 1) {
      await until(() => wire.started.length >= Math.min(5, sent + 2));
      wire.held.get(wire.started[sent]!)!.resolve('ok');
    }
    await done;
    expect(wire.most()).toBe(2);
    expect(wire.started).toEqual(['item-1', 'item-2', 'item-3', 'item-4', 'item-5']);
    expect(server.count('preflight')).toBe(5);
    expect(server.count('complete')).toBe(5);
    expect((await states()).every(([, state]) => state === 'uploaded')).toBe(true);
  });

  it('starts a photo taken while the first is still uploading', async () => {
    const wire = heldPuts();
    const runner = createRunner({ put: wire.put }, 2);
    await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    await until(() => wire.started.length === 1);
    await store.enqueue('A', EVENT, SUB, photo);
    void runner.run();
    await until(() => wire.started.length === 2);
    for (const answer of wire.held.values()) answer.resolve('ok');
    await done;
    expect(await states()).toEqual([
      ['item-1', 'uploaded'],
      ['item-2', 'uploaded'],
    ]);
  });

  it('never sends two copies of one photo together, and drops the second as a duplicate', async () => {
    const wire = heldPuts();
    const runner = createRunner(
      {
        put: wire.put,
        prepare: async (item) => {
          const photoPath = `${item.userId}/${item.id}/upload.jpg`;
          const bytes = new TextEncoder().encode('jpeg:same photo');
          disk.set(photoPath, bytes);
          return { photoPath, contentHash: sha256(bytes) };
        },
      },
      2,
    );
    await store.enqueue('A', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    await until(() => wire.started.length === 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.count('preflight')).toBe(1);
    const [first] = wire.started;
    wire.held.get(first!)!.resolve('ok');
    await done;
    expect(await states()).toEqual([[first, 'uploaded']]);
    expect(server.rows.size).toBe(1);
  });

  it('leaves a copy alone while the first waits for pre-flight, and sends the next photo', async () => {
    const wire = heldPuts();
    const answer = deferred<void>();
    server.preflightScript.push(async () => {
      await answer.promise;
      const [sent] = server.calls;
      if (sent?.call !== 'preflight') throw new Error('Pre-flight was not the first call');
      return server.realPreflight('A', sent.body);
    });
    let looks = 0;
    const own = store;
    const counted = new Proxy(own, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === 'nextUpload') looks += 1;
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const runner = createRunner(
      {
        store: async () => counted,
        put: wire.put,
        prepare: async (item) => {
          const photoPath = `${item.userId}/${item.id}/upload.jpg`;
          const name = item.id === 'item-3' ? 'another photo' : 'same photo';
          const bytes = new TextEncoder().encode(`jpeg:${name}`);
          disk.set(photoPath, bytes);
          return { photoPath, contentHash: sha256(bytes) };
        },
      },
      2,
    );
    for (let i = 0; i < 3; i += 1) await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    await until(() => wire.started.length === 1);
    expect(wire.started).toEqual(['item-3']);
    await new Promise((resolve) => setTimeout(resolve, 30));
    // One look for each of the three photos. A copy that is picked again and again asks hundreds.
    expect(looks).toBeLessThanOrEqual(4);
    wire.held.get('item-3')!.resolve('ok');
    answer.resolve();
    await until(() => wire.started.length === 2);
    wire.held.get('item-1')!.resolve('ok');
    await done;
    expect(await states()).toEqual([
      ['item-1', 'uploaded'],
      ['item-3', 'uploaded'],
    ]);
    expect(server.rows.size).toBe(2);
  });

  it('pauses both after one gets no answer, once the other has finished', async () => {
    const wire = heldPuts();
    const runner = createRunner({ put: wire.put }, 2);
    for (let i = 0; i < 3; i += 1) await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    await until(() => wire.started.length === 2);
    wire.held.get('item-1')!.resolve('failed');
    await new Promise((resolve) => setTimeout(resolve, 5));
    wire.held.get('item-2')!.resolve('ok');
    await done;
    expect(await states()).toEqual([
      ['item-1', 'queued'],
      ['item-2', 'uploaded'],
      ['item-3', 'queued'],
    ]);
    expect(wire.started).toEqual(['item-1', 'item-2']);
  });

  it('cancels both when the account changes, and sends nothing for either afterwards', async () => {
    const wire = heldPuts();
    const runner = createRunner({ put: wire.put }, 2);
    await store.enqueue('A', EVENT, SUB, photo);
    await store.enqueue('A', EVENT, SUB, photo);
    const done = runner.run();
    await until(() => wire.started.length === 2);
    user = 'B';
    void runner.accountChanged();
    await done;
    expect(server.count('complete')).toBe(0);
    user = 'A';
    const again = runner.run();
    await until(() => wire.started.length === 4);
    for (const answer of wire.held.values()) answer.resolve('ok');
    await again;
    expect((await states()).every(([, state]) => state === 'uploaded')).toBe(true);
    expect(server.rows.size).toBe(2);
  });

  it('waits for the photo in flight before a queue failure ends the pass', async () => {
    const wire = heldPuts();
    const own = store;
    let broken = false;
    const flaky = new Proxy(own, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (key === 'nextUpload' && broken) return () => Promise.reject(new Error('disk full'));
        return typeof value === 'function' ? (value as () => unknown).bind(target) : value;
      },
    });
    const warnings: unknown[] = [];
    const runner = createRunner(
      {
        put: wire.put,
        store: async () => flaky,
        warn: (_message, error) => {
          warnings.push(error);
        },
      },
      2,
    );
    await store.enqueue('A', EVENT, SUB, photo);
    let ended = false;
    const done = runner.run().then(() => (ended = true));
    await until(() => wire.started.length === 1);
    broken = true;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ended).toBe(false);
    wire.held.get('item-1')!.resolve('ok');
    await done;
    expect(await states()).toEqual([['item-1', 'uploaded']]);
    // The lane that failed says so, or a queue database that cannot be read leaves no trace.
    expect(warnings).toEqual([new Error('disk full')]);
  });
});

describe('S-41 #298: prepare timeout, SQLite read-error retry, and idle foreground stop', () => {
  it('times out a hung native prepare call, releases the lane with backoff, and ignores late results', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    const hung = deferred<{ photoPath: string; contentHash: string }>();
    const runner = createRunner({
      prepare: async (item) => {
        prepares.push(item.id);
        return hung.promise;
      },
    });
    const run = runner.run();
    await until(() => prepares.length === 1 && timers.some((t) => !t.cancelled));
    // Advance clock to the Stage 1 timeout and fire it.
    const timeout = timers.find((t) => !t.cancelled)!;
    expect(timeout.at).toBe(clock + PREPARE_TIMEOUT_MS);
    clock = timeout.at;
    timeout.cancelled = true;
    timeout.wake();
    await run;

    const row = await only();
    expect(row).toMatchObject({
      state: 'queued',
      step: 'prepare',
      retryCount: 1,
      contentHash: null,
      nextRetryAt: clock + 5_000,
    });

    // A late resolution after timeout must never persist a hash or move the row to preflight.
    disk.set('A/item-1/upload-late.jpg', new Uint8Array([1]));
    hung.resolve({ photoPath: 'A/item-1/upload-late.jpg', contentHash: '0'.repeat(64) });
    await until(() => !disk.has('A/item-1/upload-late.jpg'));
    expect((await only()).step).toBe('prepare');
    expect((await only()).contentHash).toBeNull();
  });

  it('schedules a 15 second retry after a SQLite queue read error and uploads once it recovers', async () => {
    await store.enqueue('A', EVENT, SUB, photo);
    let broken = true;
    const activities: RunnerActivity[] = [];
    const runner = createRunner({
      store: async () => {
        if (broken) throw new Error('database is locked');
        return store;
      },
      activity: (_userId, state) => activities.push(state),
    });

    await runner.run();
    expect(activities).toEqual(['error']);
    const live = timers.filter((t) => !t.cancelled);
    expect(live).toHaveLength(1);
    expect(live[0]!.at).toBe(clock + 15_000);

    broken = false;
    await fireNextTimer(runner);
    expect((await only()).state).toBe('uploaded');
    expect(activities.at(-1)).toBe('idle');
  });

  it('stops Android foreground protection when only waiting_verification rows remain in another event', async () => {
    const waiting = await store.enqueue('A', OTHER_EVENT, SUB, photo);
    await store.update('A', waiting.id, { state: 'waiting_verification' }, ['queued']);
    await store.enqueue('A', EVENT, SUB, photo);

    const started: string[] = [];
    const stopped: string[] = [];
    const native: NativeProtection = {
      start: async (id) => {
        started.push(id);
        return true;
      },
      stop: async (id) => {
        stopped.push(id);
      },
    };
    let coordinator!: BackgroundCoordinator;
    const runner = createRunner({
      activity: (userId, state) => coordinator.activity(userId, state),
    });
    coordinator = new BackgroundCoordinator(
      { native, runner, userId: () => user, makeId: () => 'task-1' },
      true,
    );

    await runner.run();
    await Promise.resolve();
    expect(started).toEqual(['task-1']);
    expect(stopped).toEqual(['task-1']);
    expect((await store.listForEvent('A', EVENT))[0]!.state).toBe('uploaded');
    expect((await store.listForEvent('A', OTHER_EVENT))[0]!.state).toBe('waiting_verification');
  });
});
