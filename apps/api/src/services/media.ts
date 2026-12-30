import { randomUUID } from 'node:crypto';

import type { Logger } from 'pino';
import { z } from 'zod';

import {
  currentSubEvent,
  MAX_CAPTURED_AT_FUTURE_MS,
  MAX_PHOTO_BYTES,
  MAX_THUMB_BYTES,
  MembershipRole,
  readingMatches,
} from '@momentlens/shared-types';
import type {
  CompleteUploadResponse,
  DeleteMediaResponse,
  MediaDetailResponse,
  MediaStatusRequest,
  MediaStatusResponse,
  PreflightUploadRequest,
  PreflightUploadResponse,
  SubEvent,
} from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import { uploadKeys } from '../lib/keys';
import type { PhotoStore } from '../lib/files';
import { ApiError } from '../middleware/errors';
import { requireActiveMember, requireMember, toTimestamp } from './events';
import type { EventStore } from './events';
import { createSubEventStore } from './sub-events';

// The most media rows an event holds that are not soft-deleted, unfinished ones included
// (spec §4.17, D-95). start_upload counts against it under the event lock.
export const MAX_EVENT_MEDIA = 2000;

// The most unfinished rows one person holds in an event that are not soft-deleted (D-122). The phone
// uploads one photo at a time and resumes its own unfinished row, so only rows it abandoned add up.
// Without a limit, one member could fill MAX_EVENT_MEDIA with pre-flights that never upload.
export const MAX_UNFINISHED_UPLOADS = 50;

// The two limits start_upload checks under the event lock. Tests pass smaller ones.
export interface UploadLimits {
  maxMedia: number;
  maxUnfinished: number;
}

export const UPLOAD_LIMITS: UploadLimits = {
  maxMedia: MAX_EVENT_MEDIA,
  maxUnfinished: MAX_UNFINISHED_UPLOADS,
};

const PHOTO_TYPE = 'image/jpeg';
const THUMBNAIL_TYPE = 'image/webp';

// A new media row as pre-flight offers it to start_upload. The id and both keys are built here
// before the call, and start_upload keeps them only when it inserts (root invariant 12).
export interface NewUpload {
  mediaId: string;
  eventId: string;
  subEventId: string;
  userId: string;
  role: MembershipRole;
  contentHash: string;
  // Null when the photo has no EXIF time; start_upload then stamps the pre-flight's time (D-98).
  capturedAt: string | null;
  uploadKey: string;
  uploadThumbKey: string;
  // Only ids accepted by the API's schedule check. SQL stores no GPS data (D-155).
  verifiedSubEventIds?: string[];
  // SQL rechecks the current secret and scan-time winner under the event lock (D-156).
  qrScans?: SelectedQrScan[];
}

export interface SelectedQrScan {
  subEventId: string;
  venueId: string;
  secret: string;
  recordedAt: string;
}

// What start_upload did (supabase/migrations/..._media_upload.sql). `created` inserted the row
// offered; `resumed` found the caller's own unfinished row with this hash and returns its id and
// keys, which are the ones to sign. A photo refusal can still record accepted check-ins (D-155).
export type StartResult =
  | { outcome: 'created' | 'resumed'; mediaId: string; uploadKey: string; uploadThumbKey: string }
  | {
      outcome:
        | 'not_found'
        | 'not_member'
        | 'sub_event_missing'
        | 'duplicate'
        | 'unverified'
        | 'full'
        | 'too_many';
    };

// One media row as completion reads it, before any check.
export interface UploadRecord {
  id: string;
  eventId: string;
  uploaderUserId: string;
  uploadKey: string;
  uploadThumbKey: string;
  uploaded: boolean;
}

// What complete_upload did. `completed` carries the id of the message it sent, or null when the
// row was already finished and it sent none. `duplicate` deleted the row, whose objects are the
// caller's to delete. `gone` found no row, or a soft-deleted one. Another completion deleted it as a
// duplicate, or its uploader deleted it (D-122).
// `not_found` is an event soft-deleted since the service's check.
export type CompleteResult =
  | { outcome: 'completed'; messageId: number | null }
  | { outcome: 'duplicate' | 'gone' | 'not_uploader' | 'not_found' | 'not_member' };

// What GET /media/{mediaId} reads for the authenticated caller (D-179).
export type MediaDetailLookup =
  | { outcome: 'not_found' }
  | { outcome: 'not_member' }
  | { outcome: 'active'; role: MembershipRole; detail: MediaDetailResponse };

// What delete_media did (D-130, D-160, D-179). `deleted` carries the row's deleted_at and the
// message id of the media_delete job it sent, or null when the row was already deleted.
export type DeleteMediaResult =
  | { outcome: 'not_found' | 'not_member' | 'not_uploader' }
  | { outcome: 'deleted'; deletedAt: string; messageId: number | null };

// Every read and write of media that upload, detail and delete make.
export interface MediaStore {
  // The event-scoped schedule, read only when pre-flight carries verification records.
  verificationSchedule(eventId: string): Promise<SubEvent[] | null>;
  statuses(eventId: string, userId: string, mediaIds: string[]): Promise<MediaStatusResponse>;
  start(upload: NewUpload, limits: UploadLimits): Promise<StartResult>;
  // Null when no row has this id, or the row was soft-deleted (D-122).
  findUpload(mediaId: string): Promise<UploadRecord | null>;
  complete(mediaId: string, userId: string, sizeBytes: number): Promise<CompleteResult>;
  detail(mediaId: string, userId: string): Promise<MediaDetailLookup>;
  remove(mediaId: string, userId: string): Promise<DeleteMediaResult>;
}

export interface MediaDeps {
  events: EventStore;
  media: MediaStore;
  presignPut: PhotoStore['presignPut'];
  claimUpload: PhotoStore['claimUpload'];
  deleteObject: PhotoStore['deleteObject'];
  logger: Logger;
}

// One row of start_upload. The id and keys are null for every refusal.
const StartRow = z.union([
  z
    .object({
      outcome: z.enum(['created', 'resumed']),
      media_id: z.uuid(),
      upload_key: z.string(),
      upload_thumb_key: z.string(),
    })
    .transform((row) => ({
      outcome: row.outcome,
      mediaId: row.media_id,
      uploadKey: row.upload_key,
      uploadThumbKey: row.upload_thumb_key,
    })),
  z
    .object({
      outcome: z.enum([
        'not_found',
        'not_member',
        'sub_event_missing',
        'duplicate',
        'unverified',
        'full',
        'too_many',
      ]),
      media_id: z.null(),
      upload_key: z.null(),
      upload_thumb_key: z.null(),
    })
    .transform((row) => ({ outcome: row.outcome })),
]);

// One row of complete_upload. message_id is pgmq's bigint, well inside a double's integers.
const CompleteRow = z.union([
  z
    .object({ outcome: z.literal('completed'), message_id: z.int().nullable() })
    .transform((row) => ({ outcome: row.outcome, messageId: row.message_id })),
  z
    .object({
      outcome: z.enum(['duplicate', 'gone', 'not_uploader', 'not_found', 'not_member']),
      message_id: z.null(),
    })
    .transform((row) => ({ outcome: row.outcome })),
]);

const UploadRow = z
  .object({
    id: z.uuid(),
    event_id: z.uuid(),
    uploader_user_id: z.uuid(),
    upload_key: z.string(),
    upload_thumb_key: z.string(),
    uploaded_at: z.string().nullable(),
  })
  .transform((row): UploadRecord => ({
    id: row.id,
    eventId: row.event_id,
    uploaderUserId: row.uploader_user_id,
    uploadKey: row.upload_key,
    uploadThumbKey: row.upload_thumb_key,
    uploaded: row.uploaded_at !== null,
  }));

const StatusRow = z.object({
  id: z.uuid(),
  processed_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
});

const DetailRow = z.object({
  role: MembershipRole.nullable(),
  status: z.string().nullable(),
  has_privacy_blur: z.boolean(),
  has_manual_blur: z.boolean(),
  flagged_by_me: z.boolean(),
});

const DeleteRow = z.union([
  z
    .object({
      outcome: z.literal('deleted'),
      deleted_at: z.string(),
      message_id: z.int().nullable(),
    })
    .transform((row) => ({
      outcome: row.outcome,
      deletedAt: row.deleted_at,
      messageId: row.message_id,
    })),
  z
    .object({
      outcome: z.enum(['not_found', 'not_member', 'not_uploader']),
      deleted_at: z.null(),
      message_id: z.null(),
    })
    .transform((row) => ({ outcome: row.outcome })),
]);

// start_upload's arguments. Exported so the dev-project test can call it with the publishable key
// and see it refused.
export function startUploadParams(upload: NewUpload, limits: UploadLimits) {
  return {
    p_media_id: upload.mediaId,
    p_event_id: upload.eventId,
    p_sub_event_id: upload.subEventId,
    p_user_id: upload.userId,
    p_role: upload.role,
    p_content_hash: upload.contentHash,
    p_captured_at: upload.capturedAt,
    p_upload_key: upload.uploadKey,
    p_upload_thumb_key: upload.uploadThumbKey,
    p_max_media: limits.maxMedia,
    p_max_unfinished: limits.maxUnfinished,
    p_verified_sub_event_ids: upload.verifiedSubEventIds ?? [],
    p_qr_scans: (upload.qrScans ?? []).map((scan) => ({
      sub_event_id: scan.subEventId,
      venue_id: scan.venueId,
      secret: scan.secret,
      recorded_at: scan.recordedAt,
    })),
  };
}

// Runs a function that returns its one row as rows, and parses that row. One call is one
// transaction (D-95).
async function callOne<T extends z.ZodType>(
  name: string,
  query: Promise<Record<string, unknown>[]>,
  row: T,
): Promise<z.output<T>> {
  const rows = await query;
  const [first, ...rest] = z.array(row).parse(rows);
  if (first === undefined || rest.length > 0) {
    throw new Error(`${name} returned ${rest.length + (first ? 1 : 0)} rows, expected 1`);
  }
  return first;
}

export function createMediaStore(sql: Sql): MediaStore {
  const subEvents = createSubEventStore(sql);
  return {
    verificationSchedule: (eventId) => subEvents.schedule(eventId),
    async statuses(eventId, userId, mediaIds) {
      const rows = await sql`
        select id, processed_at, deleted_at from public.media
        where event_id = ${eventId}
          and uploader_user_id = ${userId}
          and id = any(${mediaIds}::uuid[])
          and uploaded_at is not null`;
      return {
        statuses: z
          .array(StatusRow)
          .parse(rows)
          .map((row) => ({
            mediaId: row.id,
            status:
              row.deleted_at !== null
                ? 'deleted'
                : row.processed_at !== null
                  ? 'published'
                  : 'processing',
          })),
      };
    },

    async start(upload, limits) {
      const p = startUploadParams(upload, limits);
      return callOne(
        'start_upload',
        sql`
          select * from public.start_upload(
            p_media_id => ${p.p_media_id},
            p_event_id => ${p.p_event_id},
            p_sub_event_id => ${p.p_sub_event_id},
            p_user_id => ${p.p_user_id},
            p_role => ${p.p_role},
            p_content_hash => ${p.p_content_hash},
            p_captured_at => ${p.p_captured_at},
            p_upload_key => ${p.p_upload_key},
            p_upload_thumb_key => ${p.p_upload_thumb_key},
            p_max_media => ${p.p_max_media},
            p_max_unfinished => ${p.p_max_unfinished},
            p_verified_sub_event_ids => ${p.p_verified_sub_event_ids}::uuid[],
            p_qr_scans => ${sql.json(p.p_qr_scans)}
          )`,
        StartRow,
      );
    },

    async findUpload(mediaId) {
      // By primary key. A soft-deleted row reads as none, as complete_upload treats it.
      const [row] = await sql`
        select id, event_id, uploader_user_id, upload_key, upload_thumb_key, uploaded_at
        from public.media
        where id = ${mediaId} and deleted_at is null`;
      return row === undefined ? null : UploadRow.parse(row);
    },

    async complete(mediaId, userId, sizeBytes) {
      return callOne(
        'complete_upload',
        sql`
          select * from public.complete_upload(
            p_media_id => ${mediaId},
            p_user_id => ${userId},
            p_size_bytes => ${sizeBytes}
          )`,
        CompleteRow,
      );
    },

    async detail(mediaId, userId) {
      // Viewer-scoped detail for GET /media/{mediaId} (D-179, D-212, root invariant 4).
      // has_privacy_blur joins subject to compare subject.user_id with the authenticated viewer
      // (D-63) and also checks face.dnp_shared, so it is false when the viewer is the sole
      // unshared Do Not Publish subject, true when any face is shared across multiple DNP subjects,
      // and never returns subject ids.
      // A deleted event's photo is found only for an active member while deleted_event_readable
      // holds for their role, its Admin and Guests for 14 days, so everyone else gets 404, as
      // GET /events/{eventId} answers them (D-184, D-185).
      const rows = await sql`
        select
          mb.role,
          mb.status,
          (
            exists (
              select 1
              from public.dnp_subject d
              join public.subject s on s.id = d.subject_id
              where d.media_id = m.id
                and s.user_id is distinct from ${userId}
            )
            or exists (
              select 1
              from public.face f
              where f.media_id = m.id
                and f.dnp_shared
            )
          ) as has_privacy_blur,
          exists (
            select 1
            from public.manual_blur_region r
            where r.media_id = m.id
          ) as has_manual_blur,
          exists (
            select 1
            from public.photo_flag f
            where f.media_id = m.id
              and f.flagged_by_user_id = ${userId}
          ) as flagged_by_me
        from public.media m
        join public.event e on e.id = m.event_id
        left join public.membership mb on mb.event_id = m.event_id and mb.user_id = ${userId}
        where m.id = ${mediaId}
          and m.processed_at is not null
          and m.deleted_at is null
          and (
            e.deleted_at is null
            or (mb.status = 'active' and public.deleted_event_readable(e.deleted_at, mb.role))
          )`;
      const found = z.array(DetailRow).parse(rows)[0];
      if (found === undefined) return { outcome: 'not_found' };
      if (found.status !== 'active' || found.role === null) return { outcome: 'not_member' };
      return {
        outcome: 'active',
        role: found.role,
        detail: {
          hasPrivacyBlur: found.has_privacy_blur,
          hasManualBlur: found.has_manual_blur,
          flaggedByMe: found.flagged_by_me,
        },
      };
    },

    async remove(mediaId, userId) {
      return callOne(
        'delete_media',
        sql`
          select * from public.delete_media(
            p_media_id => ${mediaId},
            p_user_id => ${userId}
          )`,
        DeleteRow,
      );
    },
  };
}

// Membership comes first. The database read then scopes every id to this uploader and event,
// including deleted rows but excluding unfinished uploads (arch:media, D-145).
export async function mediaStatus(
  deps: Pick<MediaDeps, 'events' | 'media'>,
  userId: string,
  eventId: string,
  request: MediaStatusRequest,
): Promise<MediaStatusResponse> {
  await requireMember(deps.events, eventId, userId);
  return deps.media.statuses(
    eventId,
    userId,
    request.mediaIds.map((id) => id.toLowerCase()),
  );
}

// POST /events/{eventId}/media/preflight, for every active role alike (D-58). `created` is false
// for a resume. The event comes from the path and the role from the membership, never the body.
// The API judges GPS and selects QR targets with one schedule read after access and album checks
// (D-155, D-156). Only SQL accepts a QR secret, under the lock shared by rotation and schedule writes.
// start_upload records accepted check-ins, then checks the photo's sub-event, resume, duplicate,
// verification and limits under the event lock (arch §4.1, D-122).
export async function preflightUpload(
  deps: MediaDeps,
  userId: string,
  eventId: string,
  request: PreflightUploadRequest,
): Promise<{ created: boolean; upload: PreflightUploadResponse }> {
  if (
    request.capturedAt != null &&
    Date.parse(request.capturedAt) > Date.now() + MAX_CAPTURED_AT_FUTURE_MS
  ) {
    throw new ApiError(
      'invalid_request',
      'Capture time cannot be more than 24 hours in the future',
    );
  }

  // Check 1 (arch §4.1, D-12, D-122, D-161): every role alike, and a resume too, since it runs
  // before start_upload can return the caller's own unfinished row. A closed album stops nothing
  // already past pre-flight, because completion does not check it (D-146).
  const { role, albumOpen } = await requireActiveMember(deps.events, eventId, userId);
  if (!albumOpen) {
    throw new ApiError('album_closed', "The event's album is closed");
  }

  const verifiedSubEventIds = new Set<string>();
  const qrScans: SelectedQrScan[] = [];
  if (request.verifications?.length) {
    const schedule = await deps.media.verificationSchedule(eventId);
    if (schedule === null) {
      throw new ApiError('not_found', 'No such event');
    }
    const subEvents = new Map(schedule.map((subEvent) => [subEvent.id.toLowerCase(), subEvent]));
    for (const record of request.verifications) {
      if (record.kind === 'gps') {
        const subEvent = subEvents.get(record.subEventId.toLowerCase());
        if (subEvent !== undefined && readingMatches(record, subEvent)) {
          verifiedSubEventIds.add(subEvent.id.toLowerCase());
        }
      } else {
        const venueSchedule = schedule.filter(
          (subEvent) => subEvent.venue.id.toLowerCase() === record.venueId.toLowerCase(),
        );
        const target = currentSubEvent(venueSchedule, new Date(record.recordedAt));
        if (target !== null) {
          qrScans.push({
            subEventId: target.id.toLowerCase(),
            venueId: target.venue.id.toLowerCase(),
            secret: record.secret,
            recordedAt: record.recordedAt,
          });
        }
      }
    }
  }

  const mediaId = randomUUID();
  const keys = uploadKeys(mediaId);
  let result: StartResult;
  try {
    result = await deps.media.start(
      {
        mediaId,
        eventId,
        subEventId: request.subEventId,
        userId,
        role,
        contentHash: request.contentHash,
        capturedAt: request.capturedAt ?? null,
        uploadKey: keys.photo,
        uploadThumbKey: keys.thumbnail,
        verifiedSubEventIds: [...verifiedSubEventIds],
        qrScans,
      },
      UPLOAD_LIMITS,
    );
  } catch {
    // A database error can echo a submitted secret. Never send it to logs or Sentry (D-156).
    throw new Error('start_upload failed');
  }

  switch (result.outcome) {
    case 'created':
    case 'resumed': {
      // The keys start_upload returned, which for a resume are the row's own and not the ones
      // built above. A resumed upload re-PUTs them; nobody can read them before uploaded_at is set.
      const [photoUploadUrl, thumbnailUploadUrl] = await Promise.all([
        deps.presignPut(result.uploadKey, PHOTO_TYPE),
        deps.presignPut(result.uploadThumbKey, THUMBNAIL_TYPE),
      ]);
      return {
        created: result.outcome === 'created',
        upload: { mediaId: result.mediaId, photoUploadUrl, thumbnailUploadUrl },
      };
    }
    case 'not_found':
      // Soft-deleted after the check.
      throw new ApiError('not_found', 'No such event');
    case 'not_member':
      // Membership changed while start_upload waited for the event lock.
      throw new ApiError('not_member', 'Not an active member of this event');
    case 'sub_event_missing':
      throw new ApiError('sub_event_missing', 'No such sub-event in this event');
    case 'duplicate':
      // A finished photo in this event, deleted or not, has these bytes (D-96).
      throw new ApiError('duplicate', 'This photo is already in the event');
    case 'unverified':
      throw new ApiError('unverified', 'Not checked in for this sub-event');
    case 'full':
      throw new ApiError('event_full', `The event holds ${MAX_EVENT_MEDIA} photos`);
    case 'too_many':
      throw new ApiError(
        'too_many_unfinished',
        `The caller holds ${MAX_UNFINISHED_UPLOADS} unfinished uploads in this event`,
      );
  }
}

// Deletes a duplicate's two objects after complete_upload deleted its row. A failure is logged and
// changes nothing about the answer (D-122).
async function deleteObjects(deps: MediaDeps, upload: UploadRecord): Promise<void> {
  const keys = [upload.uploadKey, upload.uploadThumbKey];
  const results = await Promise.allSettled(keys.map((key) => deps.deleteObject(key)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      deps.logger.error(
        { err: result.reason as unknown, mediaId: upload.id, key: keys[index] },
        'could not delete a duplicate upload',
      );
    }
  });
}

const DUPLICATE_MESSAGE = 'Another finished photo in this event has these bytes';

// POST /media/{mediaId}/complete, by the photo's uploader. The checks run in arch §4's order, all
// before either store is touched (D-122). Then each file is claimed on the server's disk, or else
// looked up in R2 with a HEAD (D-209), then complete_upload, which marks the row
// uploaded and enqueues its job in one transaction (D-95). The row's processed_at stays null; the
// worker sets it last (root invariant 1).
export async function completeUpload(
  deps: MediaDeps,
  userId: string,
  mediaId: string,
): Promise<CompleteUploadResponse> {
  const upload = await deps.media.findUpload(mediaId);
  if (upload === null) {
    // A duplicate completion deleted the row, and this is the answer the phone lost, or the uploader
    // deleted it. Either way the phone drops the photo (D-122).
    throw new ApiError('duplicate', DUPLICATE_MESSAGE);
  }
  if (upload.uploaderUserId !== userId) {
    throw new ApiError('not_uploader', 'Only the uploader completes an upload');
  }
  await requireMember(deps.events, upload.eventId, userId);
  if (upload.uploaded) {
    // uploaded_at never goes back to null, so a repeat has nothing to check or send.
    return { status: 'completed' };
  }

  const [photoSize, thumbnailSize] = await Promise.all([
    deps.claimUpload(upload.uploadKey),
    deps.claimUpload(upload.uploadThumbKey),
  ]);
  // An empty object is a PUT that sent nothing. Delete any 0-byte object before answering
  // upload_missing so retries do not loop on R2's 412 (D-212), propagating a delete error as 500.
  if (photoSize === null || thumbnailSize === null || photoSize === 0 || thumbnailSize === 0) {
    const emptyKeys: string[] = [];
    if (photoSize === 0) emptyKeys.push(upload.uploadKey);
    if (thumbnailSize === 0) emptyKeys.push(upload.uploadThumbKey);
    if (emptyKeys.length > 0) {
      const deleted = await Promise.allSettled(emptyKeys.map((key) => deps.deleteObject(key)));
      const failed = deleted.find(
        (result): result is PromiseRejectedResult => result.status === 'rejected',
      );
      if (failed !== undefined) {
        throw failed.reason;
      }
    }
    throw new ApiError('upload_missing', 'The photo or its thumbnail is not in storage');
  }
  // Enforce upload byte caps before completing (D-213): delete oversized objects first so a retry
  // does not loop on R2's 412, propagating a delete error as 500.
  if (photoSize > MAX_PHOTO_BYTES || thumbnailSize > MAX_THUMB_BYTES) {
    const oversizedKeys: string[] = [];
    if (photoSize > MAX_PHOTO_BYTES) oversizedKeys.push(upload.uploadKey);
    if (thumbnailSize > MAX_THUMB_BYTES) oversizedKeys.push(upload.uploadThumbKey);
    const results = await Promise.allSettled(oversizedKeys.map((key) => deps.deleteObject(key)));
    const rejected = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (rejected !== undefined) {
      throw rejected.reason;
    }
    throw new ApiError('file_too_large', 'The photo or its thumbnail exceeds the upload size cap');
  }

  const result = await deps.media.complete(mediaId, userId, photoSize);
  switch (result.outcome) {
    case 'completed':
      if (result.messageId !== null) {
        deps.logger.info(
          { mediaId, eventId: upload.eventId, messageId: result.messageId },
          'upload completed and its job enqueued',
        );
      }
      return { status: 'completed' };
    case 'duplicate':
      await deleteObjects(deps, upload);
      throw new ApiError('duplicate', DUPLICATE_MESSAGE);
    case 'gone':
      throw new ApiError('duplicate', DUPLICATE_MESSAGE);
    case 'not_uploader':
      throw new ApiError('not_uploader', 'Only the uploader completes an upload');
    case 'not_found':
      throw new ApiError('not_found', 'No such event');
    case 'not_member':
      throw new ApiError('not_member', 'You are no longer an active member of this event');
  }
}

// GET /media/{mediaId} (spec §2.5.6, arch:media, D-179). Viewer-scoped blur and flag booleans for
// active Guests and the event Admin; Photographers get 403 wrong_role, everyone else 404.
export async function getMediaDetail(
  media: MediaStore,
  userId: string,
  mediaId: string,
): Promise<MediaDetailResponse> {
  const found = await media.detail(mediaId, userId);
  // One answer for both, so nobody outside the event learns that the photo exists. The phone rechecks
  // the event on a 404 as on a 403, so a removed member still reaches Access Removed.
  if (found.outcome !== 'active') {
    throw new ApiError('not_found', 'No such photo');
  }
  if (found.role === 'photographer') {
    throw new ApiError('wrong_role', 'Photographers cannot view photo detail');
  }
  return found.detail;
}

// DELETE /media/{mediaId} (spec §2.5.6, §4.21, D-130, D-160, D-179). Permanent deletion through
// delete_media, which sets deleted_at and enqueues one media_delete job in one transaction.
export async function deleteMedia(
  deps: Pick<MediaDeps, 'media' | 'logger'>,
  userId: string,
  mediaId: string,
): Promise<DeleteMediaResponse> {
  const result = await deps.media.remove(mediaId, userId);
  switch (result.outcome) {
    case 'not_found':
      throw new ApiError('not_found', 'No such photo');
    case 'not_member':
      throw new ApiError('not_member', 'Not an active member of this event');
    case 'not_uploader':
      throw new ApiError(
        'not_uploader',
        'Only the uploader or the event Admin can delete this photo',
      );
    case 'deleted':
      if (result.messageId !== null) {
        deps.logger.info(
          { mediaId, messageId: result.messageId },
          'media deleted and cleanup job enqueued',
        );
      }
      return { mediaId, deletedAt: toTimestamp(result.deletedAt) };
  }
}
