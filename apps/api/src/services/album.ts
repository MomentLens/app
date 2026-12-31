import { z } from 'zod';

import {
  StoredName,
  MAX_ALBUM_PAGE,
  MAX_FILTER_LIST_PAGE,
  MembershipRole,
} from '@momentlens/shared-types';
import type {
  AlbumMediaItem,
  ListAlbumRequest,
  ListAlbumResponse,
  ListUploadersRequest,
  ListUploadersResponse,
  SectionCount,
} from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import type { PresignGet } from '../lib/r2';
import { ApiError } from '../middleware/errors';
import { presignAvatar } from './avatar';
import { requireReadableMember, toTimestamp } from './events';
import type { EventStore } from './events';

// A timestamp exactly as Postgres wrote it, microseconds and offset included. The cursor carries
// the last row's values unchanged, because list_album compares them with the columns themselves:
// cut to the API's milliseconds, a row captured later in the same millisecond would fall between
// two pages, and a sub-event starting part-way through one would restart its section.
const PgTimestamp = z.iso.datetime({ offset: true });

// The cursor names the filters its page was made under, and a request with other filters is 400
// invalid_request. The viewer is not in it: every page takes the viewer from the session.
export const CursorPayload = z.strictObject({
  eventId: z.uuid(),
  subEventId: z.uuid().nullable(),
  uploaderId: z.uuid().nullable(),
  personId: z.uuid().nullable(),
  clusterId: z.uuid().nullable(),
  startsAt: PgTimestamp,
  subEventIdRow: z.uuid(),
  capturedAt: PgTimestamp,
  mediaId: z.uuid(),
});
export type CursorPayload = z.infer<typeof CursorPayload>;

export function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

export function decodeCursor(token: string): CursorPayload {
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new Error('Noncanonical token');
    return CursorPayload.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    throw new ApiError('invalid_request', 'Invalid cursor');
  }
}

// A published photo as list_album and list_changes both return it.
export interface MediaRow {
  id: string;
  subEventId: string;
  capturedAt: string;
  uploaderUserId: string;
  uploaderName: string;
  uploaderRole: MembershipRole;
  width: number | null;
  height: number | null;
  variantVersion: number;
}

export interface AlbumMediaRow extends MediaRow {
  startsAt: string;
}

export interface AlbumQueryResult {
  media: AlbumMediaRow[];
  sectionCounts: SectionCount[] | null;
  // The event's change number in the page's own snapshot (D-216).
  changeNumber: number;
}

export interface UploaderRecord {
  userId: string;
  fullName: string;
  role: MembershipRole;
  photoCount: number;
  avatarKey: string | null;
  dnpActive: boolean;
}

// Where the next page starts: the last row of the page before it, as Postgres wrote it.
export interface AlbumCursor {
  startsAt: string;
  subEventIdRow: string;
  capturedAt: string;
  mediaId: string;
}

// viewerId is the caller from the session, never a value from the request. list_album hides a
// Do Not Publish subject from every viewer but that subject, so the person filter's answer depends
// on it (D-46, D-176). personId and clusterId are exclusive; list_album refuses both.
export interface AlbumQueryOptions {
  viewerId: string;
  subEventId?: string;
  uploaderId?: string;
  personId?: string;
  clusterId?: string;
  cursor?: AlbumCursor;
  limit: number;
}

export interface AlbumStore {
  query(eventId: string, options: AlbumQueryOptions): Promise<AlbumQueryResult>;

  uploaders(eventId: string): Promise<UploaderRecord[]>;
}

// The parts of an answer list_album and list_changes share, read and mapped once so the feed's items
// always match the album's.
export const MediaRpcRow = z.object({
  id: z.uuid(),
  sub_event_id: z.uuid(),
  captured_at: PgTimestamp,
  uploader_user_id: z.uuid(),
  uploader_name: StoredName,
  uploader_role: MembershipRole,
  width: z.number().nullable(),
  height: z.number().nullable(),
  variant_version: z.number(),
});

export const SectionCountRpcRow = z.object({
  sub_event_id: z.uuid(),
  count: z.number(),
});

export function toMediaRow(row: z.infer<typeof MediaRpcRow>): MediaRow {
  return {
    id: row.id,
    subEventId: row.sub_event_id,
    capturedAt: row.captured_at,
    uploaderUserId: row.uploader_user_id,
    uploaderName: row.uploader_name,
    uploaderRole: row.uploader_role,
    width: row.width,
    height: row.height,
    variantVersion: row.variant_version,
  };
}

export function toSectionCount(row: z.infer<typeof SectionCountRpcRow>): SectionCount {
  return { subEventId: row.sub_event_id, count: row.count };
}

// Names each field, so a column added to a row reaches no phone until the contract has it.
export function toAlbumItem(row: MediaRow): AlbumMediaItem {
  return {
    id: row.id,
    subEventId: row.subEventId,
    capturedAt: toTimestamp(row.capturedAt),
    uploaderUserId: row.uploaderUserId,
    uploaderName: row.uploaderName,
    uploaderRole: row.uploaderRole,
    width: row.width,
    height: row.height,
    variantVersion: row.variantVersion,
  };
}

const ListAlbumRpcResult = z.object({
  media: z.array(MediaRpcRow.extend({ starts_at: PgTimestamp })),
  section_counts: z.array(SectionCountRpcRow).nullable(),
  change_number: z.int().nonnegative(),
});

const ListUploadersRpcResult = z.object({
  uploaders: z.array(
    z.object({
      user_id: z.uuid(),
      full_name: StoredName,
      role: MembershipRole,
      photo_count: z.number(),
      avatar_key: z.string().nullable(),
      dnp_active: z.boolean(),
    }),
  ),
});

export function createAlbumStore(sql: Sql): AlbumStore {
  return {
    async query(eventId, options) {
      const [row] = await sql`
        select public.list_album_kept(
          p_event_id => ${eventId},
          p_sub_event_id => ${options.subEventId ?? null},
          p_uploader_id => ${options.uploaderId ?? null},
          p_after_starts_at => ${options.cursor?.startsAt ?? null},
          p_after_sub_event_id => ${options.cursor?.subEventIdRow ?? null},
          p_after_captured_at => ${options.cursor?.capturedAt ?? null},
          p_after_media_id => ${options.cursor?.mediaId ?? null},
          p_limit => ${options.limit},
          p_viewer_id => ${options.viewerId},
          p_person_id => ${options.personId ?? null},
          p_cluster_id => ${options.clusterId ?? null}
        ) as result`;
      const parsed = ListAlbumRpcResult.parse(row?.result);
      return {
        media: parsed.media.map((m) => ({ ...toMediaRow(m), startsAt: m.starts_at })),
        sectionCounts: parsed.section_counts?.map(toSectionCount) ?? null,
        changeNumber: parsed.change_number,
      };
    },

    async uploaders(eventId) {
      const [row] = await sql`select public.list_uploaders(p_event_id => ${eventId}) as result`;
      const parsed = ListUploadersRpcResult.parse(row?.result);
      return parsed.uploaders.map((u) => ({
        userId: u.user_id,
        fullName: u.full_name,
        role: u.role,
        photoCount: u.photo_count,
        avatarKey: u.avatar_key,
        dnpActive: u.dnp_active,
      }));
    },
  };
}

export async function listAlbum(
  events: EventStore,
  store: AlbumStore,
  eventId: string,
  userId: string,
  request: ListAlbumRequest,
): Promise<ListAlbumResponse> {
  // A read in D-184's window: a deleted event's Admin and Guests keep the album for 14 days, and
  // list_album filters nothing on the event, so this check alone decides (D-185).
  const role = await requireReadableMember(events, eventId, userId);
  if (role === 'photographer') {
    throw new ApiError('wrong_role', 'Photographers cannot access the album');
  }
  if (request.clusterId !== undefined && role !== 'admin') {
    throw new ApiError('wrong_role', 'Only the event Admin can filter by Unknown clusters');
  }

  let cursorPayload: CursorPayload | undefined;
  if (request.cursor) {
    cursorPayload = decodeCursor(request.cursor);
    if (
      cursorPayload.eventId !== eventId ||
      cursorPayload.subEventId !== (request.subEventId ?? null) ||
      cursorPayload.uploaderId !== (request.uploaderId ?? null) ||
      cursorPayload.personId !== (request.personId ?? null) ||
      cursorPayload.clusterId !== (request.clusterId ?? null)
    ) {
      throw new ApiError('invalid_request', 'Cursor filters mismatch');
    }
  }

  const result = await store.query(eventId, {
    viewerId: userId,
    subEventId: request.subEventId,
    uploaderId: request.uploaderId,
    personId: request.personId,
    clusterId: request.clusterId,
    cursor: cursorPayload
      ? {
          startsAt: cursorPayload.startsAt,
          subEventIdRow: cursorPayload.subEventIdRow,
          capturedAt: cursorPayload.capturedAt,
          mediaId: cursorPayload.mediaId,
        }
      : undefined,
    limit: MAX_ALBUM_PAGE,
  });

  const hasNextPage = result.media.length > MAX_ALBUM_PAGE;
  const pageItems = hasNextPage ? result.media.slice(0, MAX_ALBUM_PAGE) : result.media;

  let nextCursor: string | null = null;
  const lastItem = pageItems[pageItems.length - 1];
  if (hasNextPage && lastItem !== undefined) {
    nextCursor = encodeCursor({
      eventId,
      subEventId: request.subEventId ?? null,
      uploaderId: request.uploaderId ?? null,
      personId: request.personId ?? null,
      clusterId: request.clusterId ?? null,
      startsAt: lastItem.startsAt,
      subEventIdRow: lastItem.subEventId,
      capturedAt: lastItem.capturedAt,
      mediaId: lastItem.id,
    });
  }

  return {
    media: pageItems.map(toAlbumItem),
    sectionCounts: result.sectionCounts,
    nextCursor,
    changeNumber: result.changeNumber,
  };
}

const UploadersCursorPayload = z.strictObject({
  eventId: z.uuid(),
  photoCount: z.int().positive(),
  fullName: z.string(),
  userId: z.uuid(),
});
type UploadersCursorPayload = z.infer<typeof UploadersCursorPayload>;

function encodeUploadersCursor(payload: UploadersCursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeUploadersCursor(token: string): UploadersCursorPayload {
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new Error('Noncanonical token');
    return UploadersCursorPayload.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    throw new ApiError('invalid_request', 'Invalid cursor');
  }
}

function compareFilterRow(
  a: { photoCount: number; fullName: string; userId: string },
  b: { photoCount: number; fullName: string; userId: string },
): number {
  if (b.photoCount !== a.photoCount) return b.photoCount - a.photoCount;
  const nameDiff = a.fullName.localeCompare(b.fullName);
  if (nameDiff !== 0) return nameDiff;
  return a.userId.localeCompare(b.userId);
}

export async function listUploaders(
  events: EventStore,
  store: AlbumStore,
  eventId: string,
  userId: string,
  presignGet: PresignGet,
  request: ListUploadersRequest = {},
): Promise<ListUploadersResponse> {
  // A read in D-184's window, as listAlbum (D-185).
  const role = await requireReadableMember(events, eventId, userId);
  if (role === 'photographer') {
    throw new ApiError('wrong_role', 'Photographers cannot access uploaders');
  }

  let cursor: UploadersCursorPayload | null = null;
  if (request.cursor !== undefined) {
    cursor = decodeUploadersCursor(request.cursor);
    if (cursor.eventId !== eventId) {
      throw new ApiError('invalid_request', 'Cursor event mismatch');
    }
  }

  const records = [...(await store.uploaders(eventId))].sort(compareFilterRow);
  const filtered =
    cursor === null ? records : records.filter((row) => compareFilterRow(row, cursor) > 0);
  const hasMore = filtered.length > MAX_FILTER_LIST_PAGE;
  const page = hasMore ? filtered.slice(0, MAX_FILTER_LIST_PAGE) : filtered;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeUploadersCursor({
          eventId,
          photoCount: last.photoCount,
          fullName: last.fullName,
          userId: last.userId,
        })
      : null;

  return {
    uploaders: await Promise.all(
      page.map(async (r) => ({
        userId: r.userId,
        fullName: r.fullName,
        role: r.role,
        photoCount: r.photoCount,
        avatar: await presignAvatar(
          { userId: r.userId, avatarKey: r.avatarKey, dnpActive: r.dnpActive },
          userId,
          presignGet,
        ),
      })),
    ),
    nextCursor,
  };
}
