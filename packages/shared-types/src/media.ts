import { z } from 'zod';

import { MembershipRole, Timestamp } from './event';
import { PresignedImage } from './image';
import { StoredName } from './text';
import { VerificationRecords } from './verification';

/**
 * Upload size caps enforced on completion by the API (422 `file_too_large` after deleting the
 * oversized object) and on download by the worker (D-213).
 */
export const MAX_PHOTO_BYTES = 40 * 1024 * 1024;
export const MAX_THUMB_BYTES = 1 * 1024 * 1024;
export const MAX_AUX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** Longest-edge pixel sizes the worker writes for album thumbnails and viewer display files (D-213). */
export const THUMBNAIL_MAX_EDGE_PX = 600;
export const DISPLAY_MAX_EDGE_PX = 2048;

/**
 * Capture-time bounds accepted by pre-flight (D-213). The schema rejects timestamps before
 * `MIN_CAPTURED_AT_ISO` or past `MAX_CAPTURED_AT_ISO` (such as year 0 or year 9999), and the API
 * additionally refuses timestamps more than `MAX_CAPTURED_AT_FUTURE_MS` ahead of server time.
 */
export const MIN_CAPTURED_AT_ISO = '2000-01-01T00:00:00.000Z';
export const MAX_CAPTURED_AT_ISO = '2100-01-01T00:00:00.000Z';
export const MAX_CAPTURED_AT_FUTURE_MS = 24 * 60 * 60 * 1000;

const MIN_CAPTURED_AT_MS = Date.parse(MIN_CAPTURED_AT_ISO);
const MAX_CAPTURED_AT_MS = Date.parse(MAX_CAPTURED_AT_ISO);

export const CapturedAt = Timestamp.refine(
  (value) => {
    const ms = Date.parse(value);
    return ms >= MIN_CAPTURED_AT_MS && ms <= MAX_CAPTURED_AT_MS;
  },
  { message: 'Capture time must be between 2000-01-01 and 2100-01-01' },
);
export type CapturedAt = z.infer<typeof CapturedAt>;

/**
 * A photo's content hash: SHA-256 over the exact bytes the phone uploads, after the EXIF strip and
 * the JPEG conversion, as 64 lower-case hex characters (root invariant 7). Never the thumbnail's,
 * because WebP encoders differ across platforms (D-53).
 */
export const ContentHash = z.string().regex(/^[0-9a-f]{64}$/);
export type ContentHash = z.infer<typeof ContentHash>;

/**
 * POST /events/{eventId}/media/preflight, for every active role alike: Admin, Guest and
 * Photographer (D-58). JSON only, with no image bytes, the thumbnail included (D-69).
 *
 * - `subEventId` must be a sub-event of the event in the path. The row's `event_id` comes from the
 *   path's event and never from the body (D-122).
 * - `capturedAt` is the photo's EXIF capture time in UTC. The phone converts an EXIF time with no
 *   zone before sending it. Any instant is accepted, and the API uses the time of the pre-flight
 *   when it is null or left out (D-98, D-122).
 * - `verifications` carries at most 15 GPS readings and 15 QR scans for this account and event.
 *   A GPS reading names its sub-event; a QR scan names its venue and the server selects the
 *   sub-event at the scan time. Either can cover a sub-event different from the photo's.
 *   `start_upload` rechecks QR evidence under the event lock and records accepted check-ins before
 *   its photo checks (D-155, D-156). An absent or empty list supplies no new check-in.
 */
export const PreflightUploadRequest = z.object({
  contentHash: ContentHash,
  subEventId: z.uuid(),
  capturedAt: CapturedAt.nullish(),
  verifications: VerificationRecords.optional(),
});
export type PreflightUploadRequest = z.infer<typeof PreflightUploadRequest>;

/**
 * POST /events/{eventId}/media/preflight. A 201 when this call created the media row, and a 200
 * when it resumed the caller's own unfinished row with the same hash (D-82, D-122).
 *
 * - The app PUTs the photo to `photoUploadUrl` with `Content-Type: image/jpeg` and the thumbnail to
 *   `thumbnailUploadUrl` with `Content-Type: image/webp`, one after the other, within 15 minutes
 *   (arch §3), then calls POST /media/{mediaId}/complete. A PUT that fails or expires sends the
 *   photo back to pre-flight, which resumes the same row.
 * - The API built both object keys from `mediaId` and stored them on the row, so the app never
 *   sees or sends a key (root invariant 12).
 * - A resume returns the row's existing id and keys, re-signed, and keeps its own sub-event,
 *   capture time and role whatever this request sent. A soft-deleted unfinished row never
 *   resumes, and the photo gets a new row (D-122).
 *
 * The other answers, each the error body from Handbook §5.3, in the order the API checks:
 * - 404 `not_found` when the event is soft-deleted or unknown. 403 `not_member` when the caller is
 *   not an `active` member: pending, blocked, removed or never a member.
 * - 409 `album_closed` when the album is closed. S-12 builds this check switched off, and S-31
 *   switches it on (D-122).
 * - 409 `sub_event_missing` when the sub-event is not one of this event's, or was deleted after
 *   the photo was queued (D-122).
 * - 409 `duplicate` when a finished photo in this event has the hash, a soft-deleted one included
 *   (D-96), unless the caller has an unfinished row with the hash, which resumes first (D-122).
 *   The app drops the photo from its queue with no prompt.
 * - 409 `unverified` when a new upload has no check-in for this user and sub-event, no manual
 *   check-in and no exempt role. Admin and Photographer pass. A resume skips this check (D-155).
 * - 422 `event_full` when the event already holds 2,000 media rows that are not soft-deleted,
 *   unfinished ones included (spec §4.17). A resume skips this check.
 * - 422 `too_many_unfinished` when the caller already holds 50 unfinished rows in this event that
 *   are not soft-deleted (D-122). A resume skips this check too.
 */
export const PreflightUploadResponse = z.object({
  mediaId: z.uuid(),
  photoUploadUrl: z.url({ protocol: /^https$/ }),
  thumbnailUploadUrl: z.url({ protocol: /^https$/ }),
});
export type PreflightUploadResponse = z.infer<typeof PreflightUploadResponse>;

/**
 * POST /media/{mediaId}/complete, by the photo's uploader, with no body. The API HEADs both objects
 * in R2, then marks the row uploaded and enqueues its processing job in one transaction (D-95).
 *
 * A 200 means the photo is uploaded. A repeat answers 200 again and enqueues nothing. The photo is
 * not in the album yet. The worker sets `processed_at` last, and the live connection then tells
 * every phone in the event to ask the change feed for the row (D-55, D-223).
 *
 * The other answers, in the order the API checks (D-122):
 * - 409 `duplicate` when no row has this id, which only a duplicate completion causes, or when the
 *   row was soft-deleted. The app drops the photo with no prompt (D-122).
 * - 403 `not_uploader` to anyone but the uploader. Then 404 `not_found` when the event was deleted
 *   since pre-flight, then 403 `not_member` to an uploader who is no longer an `active` member.
 * - 409 `upload_missing` when either object is not in R2 or is empty. The row stays unfinished,
 *   nothing is enqueued, and the app uploads both files again. Once the PUT URLs have expired, it
 *   gets fresh ones from a pre-flight, which resumes the row (arch §3, arch §4).
 * - 409 `duplicate` when another finished row in the event already has the hash. The API has
 *   deleted this row and its two objects, and the app drops the photo with no prompt (D-96).
 */
export const CompleteUploadResponse = z.object({
  status: z.literal('completed'),
});
export type CompleteUploadResponse = z.infer<typeof CompleteUploadResponse>;

/** The most media ids one status read accepts (arch:media, D-145). */
export const MAX_MEDIA_STATUS_BATCH = 50;

/**
 * An uploaded photo is `processing` until the worker sets `processed_at` last, then `published`.
 * `deleted` takes precedence over both once `deleted_at` is set (root invariant 1, D-145).
 */
export const MediaPublishState = z.enum(['processing', 'published', 'deleted']);
export type MediaPublishState = z.infer<typeof MediaPublishState>;

/**
 * POST /events/{eventId}/media/status, for every active role (arch:media, D-145).
 * The path identifies the event; the body names 1 to 50 distinct media ids.
 * A UUID's upper-case and lower-case spellings identify the same row in Postgres.
 * An empty batch, an oversized batch or a repeated id answers 400 `invalid_request`.
 */
export const MediaStatusRequest = z.strictObject({
  mediaIds: z
    .array(z.uuid())
    .min(1)
    .max(MAX_MEDIA_STATUS_BATCH)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'A media id appears more than once',
    }),
});
export type MediaStatusRequest = z.infer<typeof MediaStatusRequest>;

/**
 * POST /events/{eventId}/media/status. A 200 with only the caller's finished rows in this event.
 * Another uploader's row, another event's row, an unfinished row or an unknown id is omitted.
 * An empty result is valid. Match entries by `mediaId`, with no promised order (D-145).
 * The body carries no image, object key or URL.
 *
 * Refusals use the existing `ErrorResponse` (hb §5.3): 401 `no_session`, 404 `not_found` for
 * an unknown or deleted event, then 403 `not_member` for a caller whose membership is not active.
 * No role, album state or sub-event timing check limits this read.
 */
export const MediaStatusResponse = z.object({
  statuses: z
    .array(
      z.object({
        mediaId: z.uuid(),
        status: MediaPublishState,
      }),
    )
    .max(MAX_MEDIA_STATUS_BATCH),
});
export type MediaStatusResponse = z.infer<typeof MediaStatusResponse>;

/** The most media ids one serving batch accepts (D-148). */
export const MAX_MEDIA_IMAGES_BATCH = 50;

/** The most media rows one album page holds (D-148). */
export const MAX_ALBUM_PAGE = 50;

/**
 * Whether the caller wants a 600 px album thumbnail, a 2048 px viewer display image, or the full
 * resolution file (D-148, D-213). The serving endpoint reads the matching column:
 * `variant_thumb_key`, `variant_display_key` (falling back to `variant_key`), or `variant_key` on
 * the requester's own `dnp_subject` row when one exists, otherwise `public_thumb_key`,
 * `public_display_key` (falling back to `public_key`), or `public_key` on `media` (hb §5.2).
 */
export const MediaImageSize = z.enum(['thumbnail', 'display', 'full']);
export type MediaImageSize = z.infer<typeof MediaImageSize>;

/**
 * GET /events/{eventId}/media, for every active role except Photographer (D-148). Query
 * parameters, with no body. The path identifies the event.
 *
 * - `subEventId` filters to one sub-event. The chip row sends it. Without it the album shows
 *   every sub-event's section.
 * - `uploaderId` filters to one uploader. The Uploader sheet sends it. Without it every uploader
 *   contributes.
 * - `personId` filters to photos with a face matched to that user. Find My Photos sends the
 *   caller's own user id; the People sheet and a named face in the strip send someone else's. The
 *   API takes the viewer from the session. A person hidden from this viewer by Do Not Publish
 *   gets the same empty page as an id with no match, so the answer never says who turned it on
 *   (spec §4.11.3, D-46, D-176).
 * - `clusterId` filters to photos with a face in that Unknown cluster. Only an Unknown face in
 *   the strip sends it (spec §2.5.2).
 * - `personId` and `clusterId` are exclusive. Each stacks with `subEventId` and `uploaderId`: an
 *   active chip plus an active uploader filter gives "Sarah's photos from the reception" (spec
 *   §2.5.2).
 * - `cursor` is the opaque keyset cursor the previous page returned. The first request leaves it
 *   out. The API validates its encoding; a tampered or stale cursor is 400 `invalid_request`, and
 *   so is a cursor from another set of filters.
 *
 * Refusals, in order: 401 `no_session`; 404 `not_found` for an unknown or deleted event; 403
 * `not_member` for a non-active member; 403 `wrong_role` for a Photographer (D-148). 400
 * `invalid_request` for both `personId` and `clusterId`.
 */
export const ListAlbumRequest = z
  .strictObject({
    subEventId: z.uuid().optional(),
    uploaderId: z.uuid().optional(),
    personId: z.uuid().optional(),
    clusterId: z.uuid().optional(),
    cursor: z.string().min(1).optional(),
  })
  .refine((r) => r.personId === undefined || r.clusterId === undefined, {
    message: 'personId and clusterId are exclusive',
    path: ['clusterId'],
  });
export type ListAlbumRequest = z.infer<typeof ListAlbumRequest>;

/**
 * One photo in the album grid and the single photo view. The serving endpoint handles URLs; this
 * carries only metadata needed for layout, section headers, the tile and the photo overlay.
 *
 * - `uploaderUserId` and `uploaderName` come from joining `profile` in `list_album`, giving the
 *   single photo view uploader metadata and Delete ownership without an extra request per swipe
 *   (D-179).
 * - `uploaderRole` is `uploader_role_at_upload`, display and filter metadata only (spec §4.4).
 * - `width` and `height` are the photo's pixel dimensions, written by the worker (D-22). They
 *   are null until the worker finishes; the album query already filters on `processed_at`, so a
 *   null here would mean a consistency bug, but the schema still allows it to stay forward-safe.
 * - `variantVersion` is the row's `variant_version`, bumped on every regeneration (D-60). The app
 *   asks the serving endpoint again for a photo whose version changed, so a retroactive blur
 *   replaces the tile instead of leaving the pre-blur thumbnail on screen (root invariant 2).
 */
export const AlbumMediaItem = z.object({
  id: z.uuid(),
  subEventId: z.uuid(),
  capturedAt: Timestamp,
  uploaderUserId: z.uuid(),
  uploaderName: StoredName,
  uploaderRole: MembershipRole,
  width: z.int().positive().nullable(),
  height: z.int().positive().nullable(),
  variantVersion: z.int().nonnegative(),
});
export type AlbumMediaItem = z.infer<typeof AlbumMediaItem>;

/**
 * One sub-event section's photo count under the active filters, returned with the first page
 * so the grid can draw its section headers with counts before all pages are loaded (D-148).
 */
export const SectionCount = z.object({
  subEventId: z.uuid(),
  count: z.int().nonnegative(),
});
export type SectionCount = z.infer<typeof SectionCount>;

/**
 * GET /events/{eventId}/media. A 200 with one page of the album in D-148's section order:
 * sub-events by start ascending, then by id, and within each section `captured_at` descending,
 * then `id` descending.
 *
 * - `media` is the page, up to 50 rows.
 * - `sectionCounts` appears only on the first page (when the request carried no `cursor`) and
 *   holds the photo count for every sub-event that has at least one photo under the active
 *   filters. Subsequent pages set it to null so the app does not re-render its counts.
 * - `nextCursor` is null on the last page. The app sends it unchanged to fetch the next.
 * - `changeNumber` is the event's change number when this page was read, 0 before the first change.
 *   The page holds every change up to it. The app keeps the lowest number among its loaded pages
 *   and sends it as `since` to GET /events/{eventId}/changes (D-216).
 */
export const ListAlbumResponse = z.object({
  media: z.array(AlbumMediaItem).max(MAX_ALBUM_PAGE),
  sectionCounts: z.array(SectionCount).nullable(),
  nextCursor: z.string().min(1).nullable(),
  changeNumber: z.int().nonnegative(),
});
export type ListAlbumResponse = z.infer<typeof ListAlbumResponse>;

/** The most changed photos one feed answer holds, four album pages. Past it the answer is a reset. */
export const MAX_CHANGES = 200;

/**
 * GET /events/{eventId}/changes, for every active role (D-216). Query parameters, with no body.
 *
 * `since` is the last change number the app applied, in decimal digits. Left out, the answer is the
 * current number and no changes, which is how a Photographer starts, having no album page.
 *
 * Refusals, in order: 401 `no_session`; 400 `invalid_request` for a `since` that is not a whole
 * number of 0 or more; 404 `not_found` for an unknown event, and for a deleted one outside the
 * 14 days its Admin and active Guests keep (D-185); 403 `not_member` for a non-active member.
 */
export const ListChangesRequest = z.strictObject({
  since: z
    .string()
    .regex(/^[0-9]{1,16}$/)
    .transform(Number)
    .pipe(z.int().nonnegative())
    .optional(),
});
export type ListChangesRequest = z.infer<typeof ListChangesRequest>;

/**
 * GET /events/{eventId}/changes. A 200 with what changed in the album after `since`. Applying the
 * same answer twice changes nothing.
 *
 * - `changeNumber` is the number this answer brings the app up to. It counts every photo in the
 *   event, for a Photographer too.
 * - `reset` is true when the app must load the album again: `since` is above the server's number, or
 *   more than `MAX_CHANGES` photos changed. The lists are then empty and `sectionCounts` null.
 * - `changed` holds whole items for photos that entered the album or got a new `variantVersion`. A
 *   Photographer gets their own photos only, here and in `removed` (D-08).
 * - `removed` holds the ids of photos that left the album, with no reason. It can name a photo the
 *   app never loaded.
 * - `sectionCounts` holds the whole album's counts, with no filter applied. It is null when nothing
 *   changed after `since`, when `since` was left out, and always for a Photographer.
 *
 * It carries no key, URL, thumbhash, face or Do Not Publish state, so a subject, another Guest and
 * the Admin get the same answer (root invariants 3 and 4).
 */
export const ListChangesResponse = z.object({
  changeNumber: z.int().nonnegative(),
  reset: z.boolean(),
  changed: z.array(AlbumMediaItem).max(MAX_CHANGES),
  removed: z.array(z.uuid()).max(MAX_CHANGES),
  sectionCounts: z.array(SectionCount).nullable(),
});
export type ListChangesResponse = z.infer<typeof ListChangesResponse>;

/**
 * POST /events/{eventId}/media/images, for every active role (D-148). The body names 1 to 50
 * distinct media ids and a `size`. The endpoint answers with a presigned URL and cache key for
 * each id the caller may see, and silently omits every other id.
 *
 * A Photographer gets only their own published photos signed. A Guest or Admin gets every
 * published photo in the event. No id that has no `processed_at` is ever signed, the uploader
 * included (D-148, root invariant 1).
 *
 * Refusals, in order: 401 `no_session`; 404 `not_found` for an unknown or deleted event; 403
 * `not_member` for a non-active member. No role check: every active role may call it, the
 * Photographer included, who receives only their own photos (arch §1).
 * 400 `invalid_request` for a body that fails validation: empty, oversized, or repeated ids.
 *
 * A requester who is a Do Not Publish subject in a photo gets their own file for it, with
 * `isOwnVariant` true. Everyone else gets the public file, in which that subject's face is
 * blurred (D-57). The server decides from the `dnp_subject` rows, never from anything in the body
 * (root invariant 3).
 */
export const MediaImagesRequest = z.strictObject({
  mediaIds: z
    .array(z.uuid())
    .min(1)
    .max(MAX_MEDIA_IMAGES_BATCH)
    .refine((ids) => new Set(ids.map((id) => id.toLowerCase())).size === ids.length, {
      message: 'A media id appears more than once',
    }),
  size: MediaImageSize,
});
export type MediaImagesRequest = z.infer<typeof MediaImagesRequest>;

/**
 * A thumbhash as the worker stores it: base64 of the 17 to 24 bytes an opaque picture gives. The
 * same rule as the checks on `media.public_thumbhash` and `dnp_subject.variant_thumbhash`.
 */
export const Thumbhash = z
  .string()
  .min(24)
  .max(32)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);
export type Thumbhash = z.infer<typeof Thumbhash>;

/**
 * One image the serving endpoint returned. `cacheKey` is the signed object key, then `#v`,
 * then `variant_version` (D-148, D-86, root invariant 2). The app caches under it, never under
 * `url`, which rotates hourly.
 *
 * `isOwnVariant` is true when the file is the requester's own variant, in which their face is not
 * blurred and other subjects' faces are. It drives the self-visible marker (spec §4.13, D-93). A
 * Photographer who is a subject in their own upload gets it like anyone else (hb §5.2).
 *
 * `thumbhash` is the base64 code of about 25 bytes that the app draws as a blurry picture until the
 * image loads (D-191). It describes the version `url` serves, so a subject gets the hash of their own
 * version and everyone else gets the public one, the same for every `size` (D-57). It is null when
 * that version has none. A subject whose own hash is missing gets null, never the public hash. A
 * missing or malformed value reads as null, so a bad placeholder never costs the batch its images and
 * a newer app works with an API from before S-55.
 */
export const MediaImage = PresignedImage.extend({
  isOwnVariant: z.boolean(),
  thumbhash: Thumbhash.nullable().catch(null),
});
export type MediaImage = z.infer<typeof MediaImage>;

/**
 * POST /events/{eventId}/media/images. A 200 with the signed images the caller may see. Each
 * entry is keyed by its media id. An id the caller may not see, or one with no public file yet,
 * is absent from the map, with no error and no null.
 */
export const MediaImagesResponse = z.object({
  images: z.record(z.uuid(), MediaImage),
});
export type MediaImagesResponse = z.infer<typeof MediaImagesResponse>;

/**
 * One uploader in the Uploader filter sheet: an active member of this event who has at least one
 * published photo. A removed or blocked uploader is left off the list, and their photos stay
 * visible under All (D-148).
 *
 * `avatar` is event-scoped through `presignAvatar`: presigned for the caller, or null when that
 * uploader has Do Not Publish active in this event and is not the caller (D-35, D-129, D-183).
 */
export const Uploader = z.object({
  userId: z.uuid(),
  fullName: StoredName,
  role: MembershipRole,
  photoCount: z.int().positive(),
  avatar: PresignedImage.nullable(),
});
export type Uploader = z.infer<typeof Uploader>;

/**
 * The most rows one Uploaders or People filter-sheet page holds (D-213). The API reads the whole list
 * for every page, so a full event's 1,500 Guests come in 3 calls rather than 30 (D-226).
 */
export const MAX_FILTER_LIST_PAGE = 500;

/**
 * GET /events/{eventId}/media/uploaders query parameters (D-213).
 */
export const ListUploadersRequest = z.strictObject({
  cursor: z.string().min(1).optional(),
});
export type ListUploadersRequest = z.infer<typeof ListUploadersRequest>;

/**
 * GET /events/{eventId}/media/uploaders, for every active role except Photographer (D-148, D-213).
 *
 * Refusals, in order: 401 `no_session`; 404 `not_found` for an unknown or deleted event; 403
 * `not_member` for a non-active member; 403 `wrong_role` for a Photographer (D-148).
 */
export const ListUploadersResponse = z.object({
  uploaders: z.array(Uploader),
  nextCursor: z.string().min(1).nullable().optional(),
});
export type ListUploadersResponse = z.infer<typeof ListUploadersResponse>;

/**
 * GET /media/{mediaId}, for an active Guest or the event's Admin, with no body and no query
 * parameters (spec §2.5.6, arch:media, D-179). Returns viewer-scoped blur and flag state for the
 * single photo view without exposing subject ids, face boxes or blur-region boxes.
 *
 * - `hasPrivacyBlur` is true only when another Do Not Publish subject's face is blurred in the
 *   file this viewer receives, so it is false when the viewer is the photo's sole Do Not Publish
 *   subject.
 * - `hasManualBlur` is true when the photo has at least one stored manual blur region.
 * - `flaggedByMe` is true when this caller has already flagged the photo, in either `open` or
 *   `kept` state.
 * - Allowed while the album is closed or the event is archived.
 *
 * Refusals, in order (hb §5.3): 401 `no_session`; 400 `invalid_request` for a non-uuid path id;
 * 404 `not_found` for an unknown, unprocessed or soft-deleted photo, a soft-deleted event, or a
 * caller who is not an active member of the photo's event, so they learn nothing about the id;
 * 403 `wrong_role` for a Photographer.
 */
export const MediaDetailResponse = z.object({
  hasPrivacyBlur: z.boolean(),
  hasManualBlur: z.boolean(),
  flaggedByMe: z.boolean(),
});
export type MediaDetailResponse = z.infer<typeof MediaDetailResponse>;

/**
 * POST /media/{mediaId}/flags, for an active Guest only, with no body (spec §2.5.6,
 * arch:photo_flag, D-179). Records one flag per Guest per photo, with no reason text and no
 * unflag.
 *
 * - Answers 201 `{ flagged: true }` on the first flag and 200 `{ flagged: true }` on a repeat
 *   without duplicating the row or reopening a `kept` flag.
 * - Allowed while the album is closed or the event is archived.
 *
 * Refusals, in order (hb §5.3): 401 `no_session`; 400 `invalid_request` for a non-uuid path id;
 * 404 `not_found` for an unknown, unprocessed or soft-deleted photo, or a soft-deleted event;
 * 403 `not_member` for a non-active member of the photo's event; 403 `wrong_role` for the Admin
 * or a Photographer.
 */
export const FlagPhotoResponse = z.object({
  flagged: z.literal(true),
});
export type FlagPhotoResponse = z.infer<typeof FlagPhotoResponse>;

/**
 * DELETE /media/{mediaId}, for the photo's uploader or the event's Admin, with no body
 * (spec §2.5.6, spec §4.21, arch:media, D-130, D-160, D-179). Permanent deletion: sets
 * `deleted_at` and enqueues one `media_delete` job in one transaction through `delete_media`.
 *
 * - Answers 200 `{ mediaId, deletedAt }` on the first delete.
 * - When `deleted_at` is already set, a repeat by either authorized deleter (the uploader or the
 *   Admin) answers 200 with the existing `deletedAt` and enqueues no second `media_delete` job.
 * - On an unfinished row (`uploaded_at` null), the Admin gets 404 `not_found`, while the uploader
 *   may soft-delete it (D-122).
 * - Allowed while the album is closed or the event is archived.
 *
 * Refusals, in order (hb §5.3): 401 `no_session`; 400 `invalid_request` for a non-uuid path id;
 * 404 `not_found` for an unknown photo, a soft-deleted event, or an unfinished row when the
 * caller is the Admin; 403 `not_member` for a non-active member of the photo's event; 403
 * `not_uploader` for any other active member (such as another Guest, or a Photographer on someone
 * else's photo), whether the photo is live or already deleted.
 */
export const DeleteMediaResponse = z.object({
  mediaId: z.uuid(),
  deletedAt: Timestamp,
});
export type DeleteMediaResponse = z.infer<typeof DeleteMediaResponse>;

/**
 * One person in the People half of the filter sheet: an active member of this event with a face
 * matched in at least one of its published photos, and how many of those photos there are.
 *
 * A person with Do Not Publish on in this event is listed to themselves and to nobody else (spec
 * §4.11.3, D-46, D-176). A removed or blocked member is left off, as on the Uploader list (D-148).
 * `avatar` is event-scoped through `presignAvatar`: presigned for the caller, or null when that
 * person has Do Not Publish active in this event and is not the caller (D-35, D-129, D-183).
 */
export const Person = z.object({
  userId: z.uuid(),
  fullName: StoredName,
  photoCount: z.int().positive(),
  avatar: PresignedImage.nullable(),
});
export type Person = z.infer<typeof Person>;

/**
 * GET /events/{eventId}/media/people query parameters (D-213).
 */
export const ListPeopleRequest = z.strictObject({
  cursor: z.string().min(1).optional(),
});
export type ListPeopleRequest = z.infer<typeof ListPeopleRequest>;

/**
 * GET /events/{eventId}/media/people, for every active role except Photographer (spec §2.5.2,
 * D-176, D-213). Sorted by `photoCount` descending, then name, then user id. Unknown clusters are
 * not on it; a face in the strip is the only way to reach one, for the event's Admin only.
 *
 * Refusals, in order: 401 `no_session`; 404 `not_found` for an unknown or deleted event; 403
 * `not_member` for a non-active member; 403 `wrong_role` for a Photographer.
 */
export const ListPeopleResponse = z.object({
  people: z.array(Person),
  nextCursor: z.string().min(1).nullable().optional(),
});
export type ListPeopleResponse = z.infer<typeof ListPeopleResponse>;

/**
 * One identity in the Recognized Faces strip of one photo: a named person, or an Unknown cluster
 * (spec §2.5.6, §4.11.3). Each identity appears once, however many of its faces the photo holds.
 * No face box and no crop: the strip is a row of name chips (D-176).
 *
 * Tapping a `person` filters the album with `personId`, and tapping an `unknown` with `clusterId`.
 */
export const PhotoFace = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person'), userId: z.uuid(), fullName: StoredName }),
  z.object({ kind: z.literal('unknown'), clusterId: z.uuid() }),
]);
export type PhotoFace = z.infer<typeof PhotoFace>;

/**
 * GET /events/{eventId}/media/{mediaId}/faces, for every active role except Photographer (spec
 * §2.5.6, D-176). No body and no query parameters. `faces` reads the photo left to right.
 *
 * Left off: a face matched to someone with Do Not Publish on in this event, for every viewer but
 * that person; a face matched to a removed or blocked member; and a face with neither a match nor
 * a cluster, which every face is until arch §6 records thresholds (D-172). So `faces` can be empty.
 * The app opens the strip with a fresh request each time, because a match can change without a
 * `variant_version` bump (D-176).
 *
 * Refusals, in order: 401 `no_session`; 404 `not_found` for an unknown or deleted event; 403
 * `not_member` for a non-active member; 403 `wrong_role` for a Photographer; 404 `not_found` for
 * a photo that is not a published, undeleted photo of this event.
 */
export const ListPhotoFacesResponse = z.object({
  faces: z.array(PhotoFace),
});
export type ListPhotoFacesResponse = z.infer<typeof ListPhotoFacesResponse>;
