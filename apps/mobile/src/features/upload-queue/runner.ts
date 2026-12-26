import type {
  CompleteUploadResponse,
  PreflightUploadRequest,
  PreflightUploadResponse,
  VerificationRecords,
} from '@momentlens/shared-types';

import type { VerificationGate } from '@/features/verification/gate';

import { isPossibleCaptureTime } from '@/lib/captured-at';

import type { PreparedUpload } from './prepare';
import type { QueueStore } from './store';
import {
  backoffDelay,
  MAX_PREPARE_ATTEMPTS,
  RUNNER_PAUSE_MS,
  transitionFor,
  type Call,
  type Transition,
} from './transitions';
import type { QueueItem, StoppedReason } from './types';

// The upload loop, a human-read surface (D-68, D-97). One runner moves photos one at a time,
// oldest first across every event, for the signed-in account only. S-14's background task calls
// the same runner (D-146). Every native call comes in through RunnerDeps, so tests drive this file
// against a real SQLite store; queue.ts supplies the app's.

export type PutResult = 'ok' | 'failed' | 'missing';
// `cellular` means cellular while "Upload over Mobile Data" is off.
export type NetworkGate = 'open' | 'offline' | 'cellular';

// While "Upload over Mobile Data" is off, only Wi-Fi and Ethernet are open (D-146). Cellular behind
// a VPN reports `VPN`, and a network the phone cannot name reports `UNKNOWN` or nothing, so all of
// them wait. `networkType` is expo-network's NetworkStateType.
export function gateFor(
  online: boolean,
  mobileData: boolean,
  networkType: string | undefined,
): NetworkGate {
  if (!online) return 'offline';
  if (mobileData) return 'open';
  return networkType === 'WIFI' || networkType === 'ETHERNET' ? 'open' : 'cellular';
}

export interface RunnerDeps {
  store(): Promise<QueueStore>;
  // The signed-in account, read again before every write.
  userId(): string | null;
  prepare(item: QueueItem): Promise<PreparedUpload>;
  // Deletes a prepared file whose photo My Media deleted during Stage 1.
  discard(path: string): Promise<void>;
  preflight(
    userId: string,
    eventId: string,
    body: PreflightUploadRequest,
    signal: AbortSignal,
  ): Promise<PreflightUploadResponse>;
  complete(userId: string, mediaId: string, signal: AbortSignal): Promise<CompleteUploadResponse>;
  // A PUT of a queue file to R2. `missing` when the file is not on disk.
  put(path: string, url: string, contentType: string, signal: AbortSignal): Promise<PutResult>;
  gate(): Promise<NetworkGate>;
  verification?: Pick<VerificationGate, 'beforePreflight' | 'settled' | 'coverage'>;
  // A 403 or 404 means the caller's place in the event changed. The Event shell checks again.
  lostAccess(eventId: string): void;
  // The album state in this account's last event answer the API sent, and when it arrived. A copy
  // restored from disk, seeded from the Events list or written by the app is never one (D-161).
  albumAnswer?(userId: string, eventId: string): { open: boolean; at: number } | undefined;
  now(): number;
  schedule(wake: () => void, delayMs: number): () => void;
  // What the runner is doing for an account. S-14's coordinator reads it (D-158).
  activity?(userId: string, activity: RunnerActivity): void;
  // One line each time the runner's state changes, for a phone's log. It names no photo, event or
  // account.
  log?(message: string): void;
  warn?(message: string, error: unknown): void;
}

// Reported when a pass picks a photo, and again when the runner goes quiet. Background protection
// stays only while the runner is uploading or backing off (D-158).
// - uploading: an attempt is running, Stage 1 included.
// - backoff: queued work waits on a timer the runner set.
// - idle: nothing queued or uploading, or only waiting, stopped, finished or Local Only photos.
// - offline, cellular: the network gate is closed. Cellular waits for Wi-Fi.
// - session: a 401. The runner waits for the session.
// - error: the queue database failed.
export type RunnerActivity =
  'uploading' | 'backoff' | 'idle' | 'offline' | 'cellular' | 'session' | 'error';

// How one attempt ended for the pass that made it.
// - next: the photo moved on, or waits on its own backoff. The pass takes the next photo.
// - outage: no answer. The whole runner pauses, so an outage meets one photo, not all of them.
// - session: a 401. The runner waits for the session, the foreground or a reconnect.
// - cancelled: the account changed or the runner was suspended. Nothing was written.
type Attempt = 'next' | 'outage' | 'session' | 'cancelled';
// How a pass ended, which decides whether a timer wakes the runner. The last four wait for
// something outside the runner, and a closed gate is also looked at again every 15 seconds.
type Pass = 'idle' | 'paused' | 'offline' | 'cellular' | 'session' | 'error';

// How soon a pass that met a closed network gate or a queue database error looks again, while
// photos wait. The phone's network event normally wakes the runner first; this covers one that
// never came, and a transient SQLite read failure (#298).
const GATE_RECHECK_MS = 15_000;

// How long Stage 1 (EXIF rotation, JPEG encode, SHA-256) may take before the runner releases the
// lane and retries with backoff (#298). A hung native call would otherwise hold a lane and keep
// Android's foreground service alive until restart.
export const PREPARE_TIMEOUT_MS = 60_000;

const PHOTO_TYPE = 'image/jpeg';
const THUMBNAIL_TYPE = 'image/webp';

// A promise and what resolves it. Hermes may not have Promise.withResolvers.
function signalled() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

export class UploadRunner {
  private running: Promise<void> | null = null;
  private again = false;
  // The next pass clears every backoff first, so each photo is tried once now. Foreground,
  // reconnect and an album release ask for one. Verification releases wake run() (D-155).
  private fresh = false;
  // Photos whose attempt threw on a queue write this round. Each keeps the state the last write
  // left, which may still be due, so without this the pass would pick it again at once.
  private failed = new Set<string>();
  private stopped = false;
  // Native protection ended in the background (D-158). Nothing runs until resume().
  private suspended = false;
  private owner: string | null = null;
  private pausedUntil = 0;
  private controller: AbortController | null = null;
  private cancelTimer: (() => void) | null = null;

  // Wakes a lane that found nothing to do while the other still had a photo.
  private wake: () => void = () => undefined;

  // The last state logged.
  private logged = '';

  // `lanes` is how many photos upload at the same time.
  constructor(
    private deps: RunnerDeps,
    private lanes = 1,
  ) {}

  // Starts a pass, or asks the running one for another. Resolves once the runner is idle.
  run(): Promise<void> {
    if (this.stopped || this.suspended) return Promise.resolve();
    if (this.running) {
      this.again = true;
      this.wake();
      return this.running;
    }
    this.running = this.loop().finally(() => {
      this.running = null;
      // A run() that landed after the loop's last look at `again` found `running` still set.
      // It gets its pass here, and whoever awaits this promise waits for that pass too.
      return this.again ? this.run() : undefined;
    });
    return this.running;
  }

  // Foreground, reconnect, a release or a refreshed session: every photo is tried once now,
  // whatever its backoff (D-146). A suspended runner keeps its backoff: a wake in the background
  // after protection ended waits for the foreground, which asks again (D-158).
  retryNow(): Promise<void> {
    if (this.stopped || this.suspended) return Promise.resolve();
    this.fresh = true;
    this.pausedUntil = 0;
    return this.run();
  }

  // The signed-in account changed. The current attempt is cancelled, its PUT included, and writes
  // nothing more (D-146). The next pass belongs to the new account.
  accountChanged(): Promise<void> {
    this.controller?.abort();
    return this.retryNow();
  }

  // Transport and preference changes also stop a PUT already in flight (D-146).
  async networkChanged(): Promise<void> {
    try {
      if ((await this.deps.gate()) !== 'open') this.controller?.abort();
    } catch {
      this.controller?.abort();
    }
    return this.run();
  }

  // Stops the runner for good. The current attempt is cancelled as an account change cancels it,
  // and no pass or timer starts again. queue.ts calls it when Fast Refresh replaces this runner.
  shutdown(): void {
    this.stopped = true;
    this.controller?.abort();
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  // Native expiry, refusal or service shutdown in the background (D-158). The current attempt is
  // cancelled as an account change cancels it, so it writes nothing, and the timer goes. Every
  // photo keeps its step, prepared file, hash and retry count, and recovery takes it from there
  // after resume(): pre-flight after an interrupted pre-flight or PUT, completion alone after
  // both PUTs. A Stage 1 already running finishes and stores its bytes, which are never encoded
  // again.
  suspend(): void {
    this.suspended = true;
    this.log('suspended');
    this.controller?.abort();
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  // Lets run() start again. The caller asks for the pass it wants: the foreground asks for
  // retryNow().
  resume(): void {
    this.suspended = false;
  }

  private async loop(): Promise<void> {
    for (;;) {
      this.again = false;
      this.cancelTimer?.();
      this.cancelTimer = null;
      if (this.stopped || this.suspended) return;
      const userId = this.deps.userId();
      if (userId === null) return;
      if (userId !== this.owner) {
        this.owner = userId;
        this.failed.clear();
        this.pausedUntil = 0;
      }
      const fresh = this.fresh;
      this.fresh = false;
      if (fresh) this.failed.clear();
      let pass: Pass;
      if (!fresh && this.deps.now() < this.pausedUntil) {
        pass = 'paused';
      } else {
        const controller = new AbortController();
        this.controller = controller;
        try {
          pass = await this.pass(userId, controller.signal, fresh);
        } catch (error) {
          // The queue database failed. The next foreground or reconnect tries again.
          this.deps.warn?.('The upload queue could not run', error);
          pass = 'error';
        }
      }
      if (this.again) continue;
      await this.wakeLater(userId, pass);
      if (!this.again || this.stopped || this.suspended) return;
    }
  }

  private log(state: string): void {
    if (state === this.logged) return;
    this.logged = state;
    this.deps.log?.(`Uploads: ${state}`);
  }

  private report(userId: string, activity: RunnerActivity): void {
    this.log(activity);
    this.deps.activity?.(userId, activity);
  }

  // Sets the timer for a pause, the next backoff or a closed gate, and reports what the runner now
  // waits for. A
  // pass cut short by a suspension or an account change reports nothing: its report would belong
  // to the protection or the account that ended.
  private async wakeLater(userId: string, pass: Pass): Promise<void> {
    let at: number | null = null;
    if (pass === 'paused') {
      at = this.pausedUntil;
    } else if (pass === 'idle') {
      try {
        at = await (await this.deps.store()).nextWake(userId, this.deps.now());
      } catch {
        at = null;
      }
    } else if (pass === 'offline' || pass === 'cellular') {
      try {
        const store = await this.deps.store();
        const waiting = await store.nextUpload(userId, Number.MAX_SAFE_INTEGER, []);
        if (waiting) at = this.deps.now() + GATE_RECHECK_MS;
      } catch {
        at = null;
      }
    } else if (pass === 'error') {
      // A transient SQLite read error retries in 15 s instead of stalling until restart (#298).
      // Activity stays `error` (not `backoff`) so Android's foreground service still stops.
      at = this.deps.now() + GATE_RECHECK_MS;
    }
    if (this.stopped || this.suspended || this.deps.userId() !== userId) return;
    if (at !== null) {
      this.cancelTimer = this.deps.schedule(
        () => {
          this.cancelTimer = null;
          // A new round gives a photo whose queue write failed another try.
          this.failed.clear();
          void this.run();
        },
        Math.max(0, at - this.deps.now()),
      );
    }
    this.report(userId, pass === 'paused' || (pass === 'idle' && at !== null) ? 'backoff' : pass);
  }

  private live(userId: string, signal: AbortSignal): boolean {
    return !signal.aborted && !this.stopped && !this.suspended && this.deps.userId() === userId;
  }

  private async canSend(userId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.live(userId, signal)) return false;
    if ((await this.deps.gate()) !== 'open') {
      this.controller?.abort();
      this.again = true;
      return false;
    }
    return this.live(userId, signal);
  }

  // Every attempt that returns `next` leaves its photo settled or backing off past now, so the
  // pass never picks it twice without a skip list. Only a thrown queue write needs one.
  private async pass(userId: string, signal: AbortSignal, fresh: boolean): Promise<Pass> {
    const store = await this.deps.store();
    // Nothing is in flight between passes, so a photo still uploading was left by a kill or by an
    // account change.
    await store.recover(userId);
    // Foreground, reconnect or a release makes every photo due now. Its count keeps the next
    // failure's backoff where it was (D-146).
    if (fresh) await store.clearBackoff(userId);
    // The photos in flight, one a lane.
    const taken = new Map<string, QueueItem>();
    // A copy of a photo in flight, left alone until something settles.
    const held = new Set<string>();
    // Why the pass is over. Each lane finishes the photo it holds and then stops.
    let ended: Pass | null = null;
    let settled = signalled();
    const wake = () => {
      held.clear();
      const waiting = settled;
      settled = signalled();
      waiting.resolve();
    };
    this.wake = wake;

    // One lane chooses at a time, so two never take the same photo.
    let choosing: Promise<unknown> = Promise.resolve();
    const take = (): Promise<QueueItem | null> => {
      const chosen = choosing.then(async () => {
        const skip = [...new Set([...this.failed, ...taken.keys(), ...held])];
        const item = await store.nextUpload(userId, this.deps.now(), skip);
        if (item) taken.set(item.id, item);
        return item;
      });
      choosing = chosen.catch(() => undefined);
      return chosen;
    };
    // The same photo queued twice. waitsForTwin sees a copy once it holds a server row; this sees
    // one a lane has hashed and not yet sent. Without it both pre-flights resume one row, and My
    // Media shows two photos for one upload.
    const copyInFlight = (row: QueueItem) => {
      taken.set(row.id, row);
      const copy = [...taken.values()].some(
        (other) =>
          other.id !== row.id &&
          other.eventId === row.eventId &&
          other.contentHash !== null &&
          other.contentHash === row.contentHash,
      );
      if (copy) held.add(row.id);
      return copy;
    };

    const lane = async () => {
      while (ended === null) {
        if (!this.live(userId, signal)) {
          ended = 'idle';
          break;
        }
        const gate = await this.deps.gate();
        if (gate !== 'open') {
          ended ??= gate;
          break;
        }
        const next = settled.promise;
        const item = await take();
        if (!item) {
          if (taken.size > 0 || settled.promise !== next) {
            // The other lane is busy, or settled while this one looked. A new photo, or that one
            // settling, gives this lane work.
            await next;
            continue;
          }
          ended ??= 'idle';
          break;
        }
        try {
          if (!this.live(userId, signal)) {
            ended = 'idle';
            break;
          }
          this.report(userId, 'uploading');
          const attempt = await this.attempt(store, item, signal, copyInFlight);
          if (attempt === 'outage') {
            this.pausedUntil = this.deps.now() + RUNNER_PAUSE_MS;
            ended = 'paused';
          } else if (attempt === 'session') {
            ended = 'session';
          } else if (attempt === 'cancelled') {
            ended ??= 'idle';
          }
        } catch (error) {
          if (!this.live(userId, signal)) {
            ended = 'idle';
            break;
          }
          // A failed queue write. The photo stays as the last write left it, and waits for the
          // next round.
          this.deps.warn?.('An upload attempt failed', error);
          this.failed.add(item.id);
        } finally {
          taken.delete(item.id);
          // A held copy changed nothing for the other lane. Waking here would let go of the copy
          // itself, and this lane would pick it again at once, for as long as the first one waits.
          if (!held.has(item.id)) wake();
        }
      }
    };
    // Every lane has stopped before the pass answers or throws, so nothing is in flight between
    // passes, which recover() counts on.
    const results = await Promise.allSettled(
      Array.from({ length: this.lanes }, () =>
        lane().catch((error: unknown) => {
          ended ??= 'error';
          wake();
          throw error;
        }),
      ),
    );
    this.wake = () => undefined;
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
    return ended ?? 'idle';
  }

  private async attempt(
    store: QueueStore,
    item: QueueItem,
    signal: AbortSignal,
    copyInFlight: (row: QueueItem) => boolean,
  ): Promise<Attempt> {
    let row = item;
    if (row.step === 'prepare') {
      const prepared = await this.prepare(store, row);
      if (prepared === null) return 'next';
      row = prepared;
      // The same photo queued twice hashes the same. While the other copy is in flight holding a
      // server row, this one waits, and nextUpload leaves it out. Pre-flight now would resume that
      // row and give My Media two photos for one upload. Once the other uploads, this pre-flight
      // answers duplicate.
      if (await store.waitsForTwin(row.userId, row.id)) return 'next';
    }
    if (row.step === 'preflight' && copyInFlight(row)) return 'next';
    if (row.step !== 'complete') {
      const sent = await this.send(store, row, signal);
      if (typeof sent === 'string') return sent;
      row = sent;
    }
    return this.complete(store, row, signal);
  }

  // Stage 1, once per photo. The attempt is counted before it starts, so a photo that kills the
  // app is counted too, and the third failed or interrupted attempt stops it (D-146). Stage 1 is
  // local, so an account change does not cancel it: its result belongs to the photo's own account.
  private async prepare(store: QueueStore, row: QueueItem): Promise<QueueItem | null> {
    const { userId, id } = row;
    if (row.photoPath === null || row.retryCount >= MAX_PREPARE_ATTEMPTS) {
      await this.stop(store, row, 'invalid_request');
      return null;
    }
    const attempts = row.retryCount + 1;
    if (!(await store.update(userId, id, { retryCount: attempts }, ['queued']))) return null;
    let prepared: PreparedUpload;
    let cancelTimeout: () => void = () => undefined;
    try {
      prepared = await new Promise<PreparedUpload>((resolve, reject) => {
        let settled = false;
        cancelTimeout = this.deps.schedule(() => {
          if (settled) return;
          settled = true;
          reject(new Error('Stage 1 timed out'));
        }, PREPARE_TIMEOUT_MS);
        this.deps.prepare(row).then(
          (result) => {
            if (settled) {
              // Stage 1 finished after its time ran out. The retry writes a file of its own, so
              // this one belongs to nobody.
              void this.deps.discard(result.photoPath).catch(() => undefined);
              return;
            }
            settled = true;
            resolve(result);
          },
          (error: unknown) => {
            if (settled) return;
            settled = true;
            reject(error);
          },
        );
      });
    } catch (error) {
      this.deps.warn?.('Stage 1 failed', error);
      if (attempts >= MAX_PREPARE_ATTEMPTS) {
        await this.stop(store, row, 'invalid_request');
      } else {
        await store.update(userId, id, { nextRetryAt: this.deps.now() + backoffDelay(attempts) }, [
          'queued',
        ]);
      }
      return null;
    } finally {
      cancelTimeout();
    }
    if (!(await store.prepared(userId, id, prepared.photoPath, prepared.contentHash))) {
      // My Media deleted the photo while Stage 1 ran.
      await this.deps.discard(prepared.photoPath).catch(() => undefined);
      return null;
    }
    return { ...row, ...prepared, step: 'preflight', retryCount: 0, nextRetryAt: null };
  }

  // Pre-flight, then both PUTs. Returns the row at step complete, or how the attempt ended.
  private async send(
    store: QueueStore,
    row: QueueItem,
    signal: AbortSignal,
  ): Promise<QueueItem | Attempt> {
    const { userId, id } = row;
    if (row.contentHash === null || row.photoPath === null) {
      await this.stop(store, row, 'invalid_request');
      return 'next';
    }
    if (!this.live(userId, signal)) return 'cancelled';
    const records = this.deps.verification ? await this.deps.verification.beforePreflight(row) : [];
    if (!this.live(userId, signal)) return 'cancelled';
    if (records === null) {
      await store.update(
        userId,
        id,
        {
          state: 'waiting_verification',
          retryCount: 0,
          nextRetryAt: null,
        },
        ['queued'],
      );
      await this.recheckVerification(store, row);
      return 'next';
    }
    // An album answer that arrives after this moment can release the photo this pre-flight
    // leaves waiting (D-161).
    const sentAt = this.deps.now();
    let upload: PreflightUploadResponse;
    if (!(await this.canSend(userId, signal))) return 'cancelled';
    try {
      upload = await this.deps.preflight(
        userId,
        row.eventId,
        {
          contentHash: row.contentHash,
          subEventId: row.subEventId,
          // Always a capture time, so the album sorts every photo by it (D-147). One the API would
          // refuse gives way to when the photo entered the queue, for rows queued before S-41 too.
          capturedAt:
            row.capturedAt !== null && isPossibleCaptureTime(row.capturedAt, this.deps.now())
              ? row.capturedAt
              : new Date(row.createdAt).toISOString(),
          ...(records.length ? { verifications: records } : {}),
        },
        signal,
      );
    } catch (error) {
      if (!this.live(userId, signal)) return 'cancelled';
      const answer = typeof error === 'object' && error !== null ? error : {};
      await this.settleVerification(row, records, {
        status: 'status' in answer && typeof answer.status === 'number' ? answer.status : undefined,
        code: 'code' in answer ? answer.code : undefined,
      });
      if (!this.live(userId, signal)) return 'cancelled';
      return this.apply(
        store,
        row,
        'preflight',
        transitionFor('preflight', error),
        records,
        sentAt,
      );
    }
    if (!this.live(userId, signal)) return 'cancelled';
    await this.settleVerification(row, records, null);
    if (!this.live(userId, signal)) return 'cancelled';
    // The photo turns uploading only while it is still queued. My Media's Delete refuses an
    // uploading photo, so one of the two writes wins, and a deleted photo is never PUT (D-146).
    const claimed = await store.update(
      userId,
      id,
      { state: 'uploading', step: 'put_photo', mediaId: upload.mediaId, nextRetryAt: null },
      ['queued'],
    );
    if (!claimed) return 'next';
    const uploading: QueueItem = {
      ...row,
      state: 'uploading',
      step: 'put_photo',
      mediaId: upload.mediaId,
      nextRetryAt: null,
    };

    // Each file goes only to its own URL. The thumbnail is unblurred, so it goes to R2 and
    // nowhere else (root invariant 13). The photo stays at step put_photo until both are sent.
    if (!(await this.canSend(userId, signal))) return 'cancelled';
    const sent = await this.putBoth(row.photoPath, row.thumbnailPath, upload, signal);
    if (sent !== 'ok') return this.putFailed(store, uploading, sent, signal);
    if (!this.live(userId, signal)) return 'cancelled';
    // Stored before completion is sent, so a lost answer or a kill retries completion and never
    // pre-flight, which would send both files again (D-122).
    if (!(await store.update(userId, id, { step: 'complete' }, ['uploading']))) return 'next';
    return { ...uploading, step: 'complete' };
  }

  private async settleVerification(
    row: QueueItem,
    records: VerificationRecords,
    answer: { status?: number; code?: unknown } | null,
  ): Promise<void> {
    try {
      await this.deps.verification?.settled(row.userId, row.eventId, records, answer);
    } catch {
      // A cleanup failure keeps the fix for an idempotent retry. It must not lose a successful
      // pre-flight or include coordinates in an error report (D-36, D-155).
      this.deps.warn?.('The check-in reading could not be cleared', undefined);
    }
  }

  // A fix or event fetch may have released this sub-event just before the waiting write. Check
  // after that write too. A refused snapshot cannot release itself if its cleanup failed.
  private async recheckVerification(
    store: QueueStore,
    row: QueueItem,
    refused: VerificationRecords = [],
  ): Promise<void> {
    const coverage = await this.deps.verification?.coverage(row.userId, row.eventId, refused);
    if (this.stopped || this.controller?.signal.aborted || this.deps.userId() !== row.userId)
      return;
    if (coverage === 'all' || coverage?.includes(row.subEventId.toLowerCase()))
      await store.release(row.userId, row.eventId, 'waiting_verification', [row.subEventId]);
  }

  // The album may have opened while the pre-flight was in flight. The release its event answer
  // started then found nothing waiting, so check after the waiting write too, as a check-in does.
  // Only an answer that arrived after the pre-flight was sent counts (arch §4.3, D-161). One in the
  // same millisecond counts too: its order is unknown, and a wrong guess costs one more pre-flight,
  // where the opposite guess would leave the photo waiting on an open album.
  private async recheckAlbum(store: QueueStore, row: QueueItem, sentAt: number): Promise<void> {
    const answer = this.deps.albumAnswer?.(row.userId, row.eventId);
    if (this.stopped || this.controller?.signal.aborted || this.deps.userId() !== row.userId)
      return;
    if (answer?.open && answer.at >= sentAt)
      await store.release(row.userId, row.eventId, 'waiting_album');
  }

  // Sends the photo and its thumbnail together. R2 took about a second to accept even an 8 KB
  // thumbnail from Lahore on 2026-11-04, so sending them one after the other added that second to
  // every photo. Photos still go one at a time, so the rest of a session stays cancelable
  // (spec §4.8.3). Either file failing cancels the other, and both settle before this returns, so
  // no PUT from this attempt is still sending when the photo goes back through pre-flight. A
  // missing file outranks a failure, because a retry cannot bring the file back.
  private async putBoth(
    photoPath: string,
    thumbnailPath: string,
    upload: PreflightUploadResponse,
    signal: AbortSignal,
  ): Promise<PutResult> {
    const both = new AbortController();
    const abort = () => both.abort();
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort);
    const send = async (path: string, url: string, contentType: string) => {
      try {
        const result = await this.deps.put(path, url, contentType, both.signal);
        if (result !== 'ok') abort();
        return result;
      } catch (error) {
        abort();
        throw error;
      }
    };
    try {
      const results = await Promise.allSettled([
        send(photoPath, upload.photoUploadUrl, PHOTO_TYPE),
        send(thumbnailPath, upload.thumbnailUploadUrl, THUMBNAIL_TYPE),
      ]);
      const values: PutResult[] = [];
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
        values.push(result.value);
      }
      if (values.includes('missing')) return 'missing';
      return values.includes('failed') ? 'failed' : 'ok';
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  // A failed or timed-out PUT sends the photo back through pre-flight, which resumes its row with
  // fresh URLs, and both files go again (D-146). A PUT cancelled by an account change writes
  // nothing.
  private async putFailed(
    store: QueueStore,
    row: QueueItem,
    result: PutResult,
    signal: AbortSignal,
  ): Promise<Attempt> {
    if (!this.live(row.userId, signal)) return 'cancelled';
    if (result === 'missing') {
      // upload.jpg or the thumbnail is gone, and no other bytes match the stored hash.
      await this.stop(store, row, 'invalid_request');
      return 'next';
    }
    const failures = row.retryCount + 1;
    await store.update(
      row.userId,
      row.id,
      {
        state: 'queued',
        step: 'preflight',
        retryCount: failures,
        nextRetryAt: this.deps.now() + backoffDelay(failures),
      },
      ['uploading'],
    );
    return 'outage';
  }

  private async complete(store: QueueStore, row: QueueItem, signal: AbortSignal): Promise<Attempt> {
    const { userId, id } = row;
    if (row.mediaId === null) {
      await this.stop(store, row, 'invalid_request');
      return 'next';
    }
    if (!(await this.canSend(userId, signal))) return 'cancelled';
    try {
      await this.deps.complete(userId, row.mediaId, signal);
    } catch (error) {
      if (!this.live(userId, signal)) return 'cancelled';
      return this.apply(store, row, 'complete', transitionFor('complete', error));
    }
    if (!this.live(userId, signal)) return 'cancelled';
    // The photo stays in My Media with its thumbnail and media id, and the status read tells the
    // phone when it is published (D-145). The update deletes upload.jpg.
    await store.update(userId, id, { state: 'uploaded', retryCount: 0, nextRetryAt: null }, [
      'uploading',
    ]);
    return 'next';
  }

  // A refusal, moved as arch §4's table says. The photo keeps its step, so a photo stopped after
  // both files were sent retries completion once released (D-146).
  private async apply(
    store: QueueStore,
    row: QueueItem,
    call: Call,
    transition: Transition,
    verifications: VerificationRecords = [],
    sentAt?: number,
  ): Promise<Attempt> {
    const { userId, id } = row;
    switch (transition.type) {
      case 'cancel':
        return 'cancelled';
      case 'session':
        return 'session';
      case 'drop':
        await store.drop(userId, id);
        return 'next';
      case 'stop':
        await this.stop(store, row, transition.reason);
        return 'next';
      case 'wait':
        await store.update(
          userId,
          id,
          { state: transition.state, retryCount: 0, nextRetryAt: null },
          ['queued'],
        );
        if (transition.state === 'waiting_verification')
          await this.recheckVerification(store, row, verifications);
        else if (sentAt !== undefined) await this.recheckAlbum(store, row, sentAt);
        return 'next';
      case 'resend': {
        const failures = row.retryCount + 1;
        await store.update(
          userId,
          id,
          {
            state: 'queued',
            step: 'preflight',
            retryCount: failures,
            nextRetryAt: this.deps.now() + backoffDelay(failures),
          },
          ['uploading'],
        );
        return 'next';
      }
      case 'retry': {
        const failures = row.retryCount + 1;
        await store.update(
          userId,
          id,
          { retryCount: failures, nextRetryAt: this.deps.now() + backoffDelay(failures) },
          [call === 'preflight' ? 'queued' : 'uploading'],
        );
        return 'outage';
      }
    }
  }

  private async stop(store: QueueStore, row: QueueItem, reason: StoppedReason): Promise<void> {
    await store.update(
      row.userId,
      row.id,
      { state: 'stopped', stoppedReason: reason, nextRetryAt: null },
      [row.state],
    );
    if (reason === 'not_member' || reason === 'not_found') this.deps.lostAccess(row.eventId);
  }
}
