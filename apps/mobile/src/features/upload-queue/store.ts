import type { MediaStatusResponse } from '@momentlens/shared-types';
import { backoffDelay } from './transitions';
import { CAPTURE_SCHEMA } from '@/features/capture/capture-store';
import { GPS_SCHEMA } from '@/features/verification/readings';
import { QR_SCHEMA } from '@/features/verification/qr-scans';
import type {
  QueueCounts,
  QueueItem,
  QueuePatch,
  QueuePhoto,
  QueueState,
  WaitingState,
  VerificationScope,
} from './types';

export interface QueueDatabase {
  execAsync(sql: string): Promise<void>;
  runAsync(sql: string, ...params: (string | number | null)[]): Promise<{ changes: number }>;
  getAllAsync<T>(sql: string, ...params: (string | number | null)[]): Promise<T[]>;
}
export interface QueueFiles {
  copy(
    owner: string,
    id: string,
    uri: string,
  ): Promise<{ photoPath: string; thumbnailPath: string }>;
  delete(path: string): Promise<void>;
  list(): Promise<string[]>;
  uri(path: string): string;
}
const COLUMNS =
  'id, userId, eventId, subEventId, photoPath, thumbnailPath, capturedAt, createdAt, state, step, mediaId, contentHash, retryCount, nextRetryAt, stoppedReason';
// True for a queue row `q` whose twin, another photo of the account in the same event with the
// same hash, is still in flight holding a server row. A photo with no media id waits for any such
// twin. One with a media id waits only for an older twin, so two photos never wait for each other.
// A row with no hash yet matches nothing.
const HAS_TWIN = `EXISTS (SELECT 1 FROM queue_item t WHERE t.userId = q.userId AND t.eventId = q.eventId AND t.id != q.id AND t.contentHash = q.contentHash AND t.mediaId IS NOT NULL AND t.state IN ('queued','uploading') AND (q.mediaId IS NULL OR t.createdAt < q.createdAt OR (t.createdAt = q.createdAt AND t.id < q.id)))`;
// A move to Local Only forgets everything the server gave the photo (D-160).
const LOCAL_ONLY =
  "state = 'local_only', step = 'prepare', mediaId = NULL, contentHash = NULL, retryCount = 0, nextRetryAt = NULL, stoppedReason = NULL";
// A published photo holding its downloaded file: a move to Local Only waiting on its DELETE. Every
// other published or uploaded row has no file (D-160).
const MOVING = "state = 'published' AND photoPath IS NOT NULL";
const SCHEMA = `
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS queue_item (
  id TEXT PRIMARY KEY NOT NULL,
  userId TEXT NOT NULL, eventId TEXT NOT NULL, subEventId TEXT NOT NULL,
  photoPath TEXT, thumbnailPath TEXT NOT NULL, capturedAt TEXT,
  createdAt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('queued','waiting_album','waiting_verification','uploading','uploaded','published','stopped','local_only')),
  step TEXT NOT NULL CHECK(step IN ('prepare','preflight','put_photo','put_thumbnail','complete')),
  mediaId TEXT, contentHash TEXT,
  retryCount INTEGER NOT NULL DEFAULT 0 CHECK(retryCount >= 0), nextRetryAt INTEGER,
  stoppedReason TEXT CHECK(stoppedReason IN ('event_full','too_many_unfinished','sub_event_missing','invalid_request','not_uploader','not_member','not_found')),
  CHECK(state NOT IN ('uploaded','published') OR mediaId IS NOT NULL),
  CHECK(state != 'stopped' OR stoppedReason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS queue_owner_event ON queue_item(userId, eventId, createdAt);
${CAPTURE_SCHEMA}
${GPS_SCHEMA}
${QR_SCHEMA}
PRAGMA user_version = 4;
`;
type StoredItem = Omit<QueueItem, 'photoUri' | 'thumbnailUri'>;

export class QueueStore {
  private ready: Promise<void> | undefined;
  // Serializes disk and SQL mutations with the startup sweep. A sweep cannot delete a copy
  // between its creation and INSERT, and a late completion cannot restore a deleted item.
  private tail: Promise<unknown> = Promise.resolve();
  private listeners = new Set<() => void>();
  constructor(
    private db: QueueDatabase,
    private files: QueueFiles,
    private makeId: () => string,
  ) {}

  initialize(): Promise<void> {
    if (!this.ready) {
      this.ready = this.db.execAsync(SCHEMA).catch((error: unknown) => {
        this.ready = undefined;
        throw error;
      });
    }
    return this.ready;
  }
  // Deletes files no row references: a copy left by a kill before its INSERT, or a source left by
  // a kill after the completion UPDATE. It runs on the mutation chain, so reads do not wait for it.
  // It never fails. A file it cannot list or delete waits for the next launch, and the queue
  // works meanwhile.
  sweep(): Promise<void> {
    return this.mutate(async () => {
      const rows = await this.db.getAllAsync<Pick<StoredItem, 'photoPath' | 'thumbnailPath'>>(
        "SELECT photoPath, thumbnailPath FROM queue_item UNION ALL SELECT photoPath, thumbnailPath FROM capture_journal WHERE galleryState != 'handed_off'",
      );
      const keep = new Set(rows.flatMap((row) => [row.photoPath, row.thumbnailPath]));
      for (const path of await this.files.list()) {
        if (keep.has(path)) continue;
        try {
          await this.files.delete(path);
        } catch {
          // The next launch tries again.
        }
      }
    }).catch(() => undefined);
  }
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private changed() {
    for (const listener of this.listeners) listener();
  }
  async captureRead<T>(read: (db: QueueDatabase, disk: QueueFiles) => Promise<T>): Promise<T> {
    await this.initialize();
    return read(this.db, this.files);
  }
  captureMutation<T>(write: (db: QueueDatabase, disk: QueueFiles) => Promise<T>): Promise<T> {
    return this.mutate(async () => {
      try {
        return await write(this.db, this.files);
      } finally {
        this.changed();
      }
    });
  }
  verificationRead<T>(read: (db: QueueDatabase) => Promise<T>): Promise<T> {
    return this.captureRead((db) => read(db));
  }
  verificationMutation<T>(write: (db: QueueDatabase) => Promise<T>, notify = true): Promise<T> {
    return this.mutate(async () => {
      const result = await write(this.db);
      if (notify) this.changed();
      return result;
    });
  }
  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.tail.then(async () => {
      await this.initialize();
      return operation();
    });
    this.tail = work.catch(() => undefined);
    return work;
  }
  private hydrate(row: StoredItem): QueueItem {
    return {
      ...row,
      photoUri: row.photoPath ? this.files.uri(row.photoPath) : null,
      thumbnailUri: this.files.uri(row.thumbnailPath),
    };
  }
  async listForEvent(userId: string, eventId: string): Promise<QueueItem[]> {
    await this.initialize();
    const rows = await this.db.getAllAsync<StoredItem>(
      `SELECT ${COLUMNS} FROM queue_item WHERE userId = ? AND eventId = ? ORDER BY createdAt DESC, id DESC`,
      userId,
      eventId,
    );
    return rows.map((row) => this.hydrate(row));
  }

  // A status refresh commits together and wakes My Media once. SQL batches stay below bind limits.
  reconcileMedia(
    userId: string,
    eventId: string,
    statuses: MediaStatusResponse['statuses'],
    isCurrent: () => boolean,
  ): Promise<void> {
    return this.mutate(async () => {
      if (!isCurrent() || statuses.length === 0) return;
      const answers = new Map(
        statuses.map((status) => [status.mediaId.toLowerCase(), status.status]),
      );
      const cleanup: string[] = [];
      let changes = 0;
      await this.db.execAsync('BEGIN IMMEDIATE');
      try {
        const ids = [...answers.keys()];
        for (let offset = 0; offset < ids.length; offset += 50) {
          const batch = ids.slice(offset, offset + 50);
          const found = await this.db.getAllAsync<StoredItem>(
            `SELECT ${COLUMNS} FROM queue_item WHERE userId = ? AND eventId = ? AND state IN ('uploaded','published') AND lower(mediaId) IN (${batch.map(() => '?').join(',')})`,
            userId,
            eventId,
            ...batch,
          );
          if (!isCurrent()) {
            await this.db.execAsync('ROLLBACK');
            return;
          }
          // A move in progress keeps its download. `deleted` completes the move, since the phone
          // asked for that delete, and any other answer leaves it for the DELETE to settle (D-160).
          const moving = (row: StoredItem) => row.state === 'published' && row.photoPath !== null;
          const finished = found.filter(
            (row) => moving(row) && answers.get(row.mediaId!.toLowerCase()) === 'deleted',
          );
          if (finished.length) {
            changes += (
              await this.db.runAsync(
                `UPDATE queue_item SET ${LOCAL_ONLY} WHERE userId = ? AND id IN (${finished.map(() => '?').join(',')}) AND ${MOVING}`,
                userId,
                ...finished.map((row) => row.id),
              )
            ).changes;
          }
          const rows = found.filter((row) => !moving(row));
          for (const target of ['deleted', 'published', 'uploaded'] as const) {
            const selected = rows.filter((row) => {
              const status = answers.get(row.mediaId!.toLowerCase());
              return (
                (status === 'deleted'
                  ? 'deleted'
                  : status === 'published'
                    ? 'published'
                    : 'uploaded') === target && row.state !== target
              );
            });
            if (!selected.length) continue;
            const placeholders = selected.map(() => '?').join(',');
            const sql =
              target === 'deleted'
                ? `DELETE FROM queue_item WHERE userId = ? AND id IN (${placeholders})`
                : `UPDATE queue_item SET state = ?, photoPath = NULL WHERE userId = ? AND id IN (${placeholders})`;
            changes += (
              await this.db.runAsync(
                sql,
                ...(target === 'deleted' ? [] : [target]),
                userId,
                ...selected.map((row) => row.id),
              )
            ).changes;
            for (const row of selected) {
              if (target === 'deleted') cleanup.push(row.thumbnailPath);
              if (row.photoPath) cleanup.push(row.photoPath);
            }
          }
        }
        if (!isCurrent()) {
          await this.db.execAsync('ROLLBACK');
          return;
        }
        await this.db.execAsync('COMMIT');
      } catch (error) {
        await this.db.execAsync('ROLLBACK');
        throw error;
      }
      if (changes) this.changed();
      await Promise.allSettled(cleanup.map((path) => this.files.delete(path)));
    });
  }
  enqueue(
    userId: string,
    eventId: string,
    subEventId: string,
    photo: QueuePhoto,
  ): Promise<QueueItem> {
    return this.mutate(async () => {
      const id = this.makeId();
      const paths = await this.files.copy(userId, id, photo.uri);
      const createdAt = Date.now();
      try {
        await this.db.runAsync(
          `INSERT INTO queue_item (id,userId,eventId,subEventId,photoPath,thumbnailPath,capturedAt,createdAt,state,step) VALUES (?,?,?,?,?,?,?,?,'queued','prepare')`,
          id,
          userId,
          eventId,
          subEventId,
          paths.photoPath,
          paths.thumbnailPath,
          photo.capturedAt,
          createdAt,
        );
      } catch (error) {
        // A failed cleanup leaves only an orphan, which the next launch sweeps.
        await Promise.allSettled([
          this.files.delete(paths.photoPath),
          this.files.delete(paths.thumbnailPath),
        ]);
        throw error;
      }
      this.changed();
      return this.hydrate({
        id,
        userId,
        eventId,
        subEventId,
        ...paths,
        capturedAt: photo.capturedAt,
        createdAt,
        state: 'queued',
        step: 'prepare',
        mediaId: null,
        contentHash: null,
        retryCount: 0,
        nextRetryAt: null,
        stoppedReason: null,
      });
    });
  }
  // My Media's Delete. The DELETE itself refuses an uploading photo, so it cannot race the runner's
  // move to uploading, and one of the two wins (D-146).
  remove(userId: string, id: string): Promise<boolean> {
    return this.deleteRow(userId, id, true);
  }
  // The runner's drop after a duplicate answer (arch §4). A photo My Media moved to Local Only while
  // its pre-flight was in flight stays: the answer belongs to the server row it left behind (D-160).
  drop(userId: string, id: string): Promise<boolean> {
    return this.deleteRow(userId, id, false);
  }
  private deleteRow(userId: string, id: string, fromMyMedia: boolean): Promise<boolean> {
    return this.mutate(async () => {
      const [row] = await this.db.getAllAsync<StoredItem>(
        `SELECT ${COLUMNS} FROM queue_item WHERE userId = ? AND id = ?`,
        userId,
        id,
      );
      if (!row) return false;
      const result = await this.db.runAsync(
        `DELETE FROM queue_item WHERE userId = ? AND id = ? AND state != ${fromMyMedia ? "'uploading'" : "'local_only'"}`,
        userId,
        id,
      );
      if (!result.changes) return false;
      this.changed();
      // Delete the row first. A crash or a disk refusal leaves an orphan for the next launch.
      await Promise.allSettled(
        [row.photoPath, row.thumbnailPath]
          .filter((path): path is string => path !== null)
          .map((path) => this.files.delete(path)),
      );
      return true;
    });
  }
  // My Media's Move to Local Only for a photo the queue has not sent (D-160). One guarded write: the
  // runner's next write lands only on a photo still queued or uploading, so a moved photo is never
  // PUT, and Stage 1's `prepared` finds no queued row and keeps the source. A row with no file has
  // nothing to keep. The server row of a photo moved after pre-flight stays, D-122's cost.
  toLocalOnly(userId: string, id: string): Promise<boolean> {
    return this.mutate(async () => {
      const result = await this.db.runAsync(
        `UPDATE queue_item SET ${LOCAL_ONLY} WHERE userId = ? AND id = ? AND state IN ('queued','waiting_album','waiting_verification','stopped') AND photoPath IS NOT NULL`,
        userId,
        id,
      );
      if (result.changes) this.changed();
      return result.changes > 0;
    });
  }
  // A published photo's move holds the file the image endpoint gave this account (D-160). `place`
  // puts the download in the photo's folder and returns its path. It runs on the mutation chain, so
  // the launch sweep cannot take the file before the row names it. A published row that holds a
  // file is a move in progress.
  holdDownload(userId: string, id: string, place: () => Promise<string>): Promise<boolean> {
    return this.mutate(async () => {
      const [row] = await this.db.getAllAsync<Pick<StoredItem, 'id'>>(
        "SELECT id FROM queue_item WHERE userId = ? AND id = ? AND state = 'published' AND photoPath IS NULL",
        userId,
        id,
      );
      if (!row) return false;
      const path = await place();
      const result = await this.db.runAsync(
        "UPDATE queue_item SET photoPath = ? WHERE userId = ? AND id = ? AND state = 'published' AND photoPath IS NULL",
        path,
        userId,
        id,
      );
      if (!result.changes) {
        await Promise.allSettled([this.files.delete(path)]);
        return false;
      }
      this.changed();
      return true;
    });
  }
  // The DELETE succeeded, or the server says the photo is deleted: the move is done.
  finishMove(userId: string, id: string): Promise<boolean> {
    return this.mutate(() => this.finishMoveNow(userId, [id]).then((changes) => changes > 0));
  }
  private async finishMoveNow(userId: string, ids: readonly string[]): Promise<number> {
    if (!ids.length) return 0;
    const result = await this.db.runAsync(
      `UPDATE queue_item SET ${LOCAL_ONLY} WHERE userId = ? AND id IN (${ids.map(() => '?').join(',')}) AND ${MOVING}`,
      userId,
      ...ids,
    );
    if (result.changes) this.changed();
    return result.changes;
  }
  // A definite refusal of the DELETE: the photo stays published and the download goes (D-160).
  abandonMove(userId: string, id: string): Promise<boolean> {
    return this.mutate(async () => {
      const [row] = await this.db.getAllAsync<Pick<StoredItem, 'photoPath'>>(
        `SELECT photoPath FROM queue_item WHERE userId = ? AND id = ? AND ${MOVING}`,
        userId,
        id,
      );
      if (!row?.photoPath) return false;
      const result = await this.db.runAsync(
        `UPDATE queue_item SET photoPath = NULL WHERE userId = ? AND id = ? AND ${MOVING}`,
        userId,
        id,
      );
      if (!result.changes) return false;
      this.changed();
      await Promise.allSettled([this.files.delete(row.photoPath)]);
      return true;
    });
  }
  // One photo's state, or null when the row is gone. A move whose own write changed nothing reads
  // it to tell a move another path finished from one that never happened.
  async stateOf(userId: string, id: string): Promise<QueueState | null> {
    await this.initialize();
    const [row] = await this.db.getAllAsync<Pick<StoredItem, 'state'>>(
      'SELECT state FROM queue_item WHERE userId = ? AND id = ?',
      userId,
      id,
    );
    return row?.state ?? null;
  }
  // Moves a kill or a lost answer left between the download and the DELETE, for the launch's resume.
  async movesInProgress(userId: string): Promise<QueueItem[]> {
    await this.initialize();
    const rows = await this.db.getAllAsync<StoredItem>(
      `SELECT ${COLUMNS} FROM queue_item WHERE userId = ? AND ${MOVING} ORDER BY createdAt ASC, id ASC`,
      userId,
    );
    return rows.map((row) => this.hydrate(row));
  }
  // With `from`, the write lands only on a photo still in one of those states.
  update(
    userId: string,
    id: string,
    patch: QueuePatch,
    from?: readonly QueueState[],
  ): Promise<boolean> {
    return this.mutate(async () => {
      const allowed = [
        'state',
        'step',
        'mediaId',
        'contentHash',
        'retryCount',
        'nextRetryAt',
        'stoppedReason',
      ] as const;
      const entries = allowed
        .filter((key) => patch[key] !== undefined)
        .map((key) => [key, patch[key]!] as const);
      if (entries.length === 0) return false;
      const finished = patch.state === 'uploaded' || patch.state === 'published';
      const [row] = finished
        ? await this.db.getAllAsync<StoredItem>(
            `SELECT ${COLUMNS} FROM queue_item WHERE userId = ? AND id = ?`,
            userId,
            id,
          )
        : [];
      const set = entries.map(([key]) => `${key} = ?`).join(',');
      const guard = from?.length ? ` AND state IN (${from.map(() => '?').join(',')})` : '';
      const result = await this.db.runAsync(
        `UPDATE queue_item SET ${set}${finished ? ',photoPath = NULL' : ''} WHERE userId = ? AND id = ?${guard}`,
        ...entries.map(([, value]) => value),
        userId,
        id,
        ...(from ?? []),
      );
      if (result.changes) this.changed();
      if (finished && result.changes && row?.photoPath)
        await Promise.allSettled([this.files.delete(row.photoPath)]);
      return result.changes > 0;
    });
  }

  // The runner's next photo for one account: the oldest queued or uploading photo across every
  // event whose backoff ends by `horizon`, leaving out `skip` and any photo waiting for its twin
  // (D-146). Waiting, stopped, finished and Local Only photos never qualify.
  async nextUpload(
    userId: string,
    horizon: number,
    skip: readonly string[],
  ): Promise<QueueItem | null> {
    await this.initialize();
    const skipped = skip.length ? ` AND q.id NOT IN (${skip.map(() => '?').join(',')})` : '';
    const [row] = await this.db.getAllAsync<StoredItem>(
      `SELECT ${COLUMNS} FROM queue_item q WHERE q.userId = ? AND q.state IN ('queued','uploading') AND (q.nextRetryAt IS NULL OR q.nextRetryAt <= ?) AND NOT ${HAS_TWIN}${skipped} ORDER BY q.createdAt ASC, q.id ASC LIMIT 1`,
      userId,
      horizon,
      ...skip,
    );
    return row ? this.hydrate(row) : null;
  }
  // Whether this photo waits for its twin, by the same rule nextUpload leaves it out by.
  async waitsForTwin(userId: string, id: string): Promise<boolean> {
    await this.initialize();
    const rows = await this.db.getAllAsync<{ id: string }>(
      `SELECT q.id FROM queue_item q WHERE q.userId = ? AND q.id = ? AND ${HAS_TWIN}`,
      userId,
      id,
    );
    return rows.length > 0;
  }
  // Foreground, reconnect or a release makes every queued or uploading photo due now. retryCount
  // stays, so the next failure backs off from where it was (D-146).
  clearBackoff(userId: string): Promise<number> {
    return this.mutate(async () => {
      const result = await this.db.runAsync(
        `UPDATE queue_item SET nextRetryAt = NULL WHERE userId = ? AND state IN ('queued','uploading') AND nextRetryAt IS NOT NULL`,
        userId,
      );
      if (result.changes) this.changed();
      return result.changes;
    });
  }
  // When the account's next backoff after `after` ends, or null when nothing is backing off.
  async nextWake(userId: string, after: number): Promise<number | null> {
    await this.initialize();
    const [row] = await this.db.getAllAsync<{ at: number | null }>(
      `SELECT MIN(nextRetryAt) AS at FROM queue_item WHERE userId = ? AND state IN ('queued','uploading') AND nextRetryAt > ?`,
      userId,
      after,
    );
    return row?.at ?? null;
  }
  // A photo left uploading by a kill, or by an account change mid-upload, is queued again at
  // pre-flight, which resumes its row (arch §4). One at step complete stays uploading: both files
  // were sent, so completion runs again and pre-flight never does (D-122). The runner calls this
  // only while no attempt is in flight.
  recover(userId: string): Promise<number> {
    return this.mutate(async () => {
      const result = await this.db.runAsync(
        `UPDATE queue_item SET state = 'queued', step = CASE WHEN step IN ('put_photo','put_thumbnail') THEN 'preflight' ELSE step END WHERE userId = ? AND state = 'uploading' AND step != 'complete'`,
        userId,
      );
      if (result.changes) this.changed();
      return result.changes;
    });
  }
  // Stage 1's result in one write: the photo points at upload.jpg, stores its hash and moves to
  // pre-flight, and only then is the source deleted. Every later attempt sends those bytes, so a
  // kill never changes the hash (arch §4, D-146). False when My Media deleted the photo meanwhile.
  prepared(userId: string, id: string, photoPath: string, contentHash: string): Promise<boolean> {
    return this.mutate(async () => {
      const [row] = await this.db.getAllAsync<Pick<StoredItem, 'photoPath'>>(
        'SELECT photoPath FROM queue_item WHERE userId = ? AND id = ?',
        userId,
        id,
      );
      if (!row) return false;
      const result = await this.db.runAsync(
        `UPDATE queue_item SET photoPath = ?, contentHash = ?, step = 'preflight', retryCount = 0, nextRetryAt = NULL WHERE userId = ? AND id = ? AND state = 'queued' AND step = 'prepare'`,
        photoPath,
        contentHash,
        userId,
        id,
      );
      if (!result.changes) return false;
      this.changed();
      if (row.photoPath && row.photoPath !== photoPath)
        await Promise.allSettled([this.files.delete(row.photoPath)]);
      return true;
    });
  }
  // Album release covers the event. Verification requires a named scope, and never clears
  // another photo's backoff (D-146, D-155).
  release(
    userId: string,
    eventId: string,
    state: WaitingState,
    subEventIds?: VerificationScope,
  ): Promise<number> {
    const ids =
      state === 'waiting_verification' && subEventIds !== 'all' ? (subEventIds ?? []) : null;
    if (ids?.length === 0) return Promise.resolve(0);
    return this.mutate(async () => {
      const result = await this.db.runAsync(
        `UPDATE queue_item SET state = 'queued', retryCount = 0, nextRetryAt = NULL WHERE userId = ? AND eventId = ? AND state = ?${ids ? ` AND lower(subEventId) IN (${ids.map(() => '?').join(',')})` : ''}`,
        userId,
        eventId,
        state,
        ...(ids?.map((id) => id.toLowerCase()) ?? []),
      );
      if (result.changes) this.changed();
      return result.changes;
    });
  }
  // A fresh 200 from GET /events/{eventId} releases photos stopped by not_member or not_found. One
  // stopped after both files were sent retries completion, and any other goes back through
  // pre-flight (D-146). Each counts the stop as a failure and backs off, so a server whose
  // pre-flight refuses while its event read answers 200 gets one request per backoff, not a loop.
  releaseLostAccess(userId: string, eventId: string, now: number): Promise<number> {
    return this.mutate(async () => {
      const rows = await this.db.getAllAsync<Pick<StoredItem, 'id' | 'retryCount'>>(
        `SELECT id, retryCount FROM queue_item WHERE userId = ? AND eventId = ? AND state = 'stopped' AND stoppedReason IN ('not_member','not_found')`,
        userId,
        eventId,
      );
      let released = 0;
      for (const row of rows) {
        const failures = row.retryCount + 1;
        const result = await this.db.runAsync(
          `UPDATE queue_item SET state = CASE WHEN step = 'complete' THEN 'uploading' ELSE 'queued' END, stoppedReason = NULL, retryCount = ?, nextRetryAt = ? WHERE userId = ? AND id = ? AND state = 'stopped' AND stoppedReason IN ('not_member','not_found')`,
          failures,
          now + backoffDelay(failures),
          userId,
          row.id,
        );
        released += result.changes;
      }
      if (released) this.changed();
      return released;
    });
  }
}
export function queueCounts(rows: readonly QueueItem[]): QueueCounts {
  const counts = { queued: 0, waitingAlbum: 0, waitingVerification: 0, uploading: 0 };
  for (const row of rows) {
    if (row.state === 'queued') counts.queued++;
    else if (row.state === 'waiting_album') counts.waitingAlbum++;
    else if (row.state === 'waiting_verification') counts.waitingVerification++;
    else if (row.state === 'uploading') counts.uploading++;
  }
  return counts;
}
