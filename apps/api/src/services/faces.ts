import { z } from 'zod';

import { StoredName, MAX_FILTER_LIST_PAGE } from '@momentlens/shared-types';
import type {
  ListPeopleRequest,
  ListPeopleResponse,
  ListPhotoFacesResponse,
  MembershipRole,
  PhotoFace,
} from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import type { PresignGet } from '../lib/r2';
import { ApiError } from '../middleware/errors';
import { presignAvatar } from './avatar';
import { requireReadableMember } from './events';
import type { EventStore } from './events';

// The People half of the filter sheet and the Recognized Faces strip (spec §2.5.2, §2.5.6,
// D-176). Which matched faces a viewer may see is one SQL rule, face_hidden, that list_people and
// list_photo_faces both call, so this file never decides it. It passes the caller from the session
// as the viewer and nothing from the request (root invariant 4).

export interface PersonRecord {
  userId: string;
  fullName: string;
  photoCount: number;
  avatarKey: string | null;
  dnpActive: boolean;
}

export interface FaceStore {
  // Active members with a face matched in a published photo of the event, as this viewer may see
  // them.
  people(eventId: string, viewerId: string): Promise<PersonRecord[]>;

  // Each identity in one photo, left to right, as this viewer may see them. Null when the photo is
  // not a published, undeleted photo of this event.
  photoFaces(eventId: string, mediaId: string, viewerId: string): Promise<PhotoFace[] | null>;
}

const ListPeopleRpcResult = z.object({
  people: z.array(
    z.object({
      user_id: z.uuid(),
      full_name: StoredName,
      photo_count: z.int().positive(),
      avatar_key: z.string().nullable(),
      dnp_active: z.boolean(),
    }),
  ),
});

const ListPhotoFacesRpcResult = z
  .object({
    faces: z.array(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('person'), user_id: z.uuid(), full_name: StoredName }),
        z.object({ kind: z.literal('unknown'), cluster_id: z.uuid() }),
      ]),
    ),
  })
  .nullable();

export function createFaceStore(sql: Sql): FaceStore {
  return {
    async people(eventId, viewerId) {
      const [row] = await sql`
        select public.list_people(p_event_id => ${eventId}, p_viewer_id => ${viewerId}) as result`;
      return ListPeopleRpcResult.parse(row?.result).people.map((p) => ({
        userId: p.user_id,
        fullName: p.full_name,
        photoCount: p.photo_count,
        avatarKey: p.avatar_key,
        dnpActive: p.dnp_active,
      }));
    },

    async photoFaces(eventId, mediaId, viewerId) {
      const [row] = await sql`
        select public.list_photo_faces(
          p_event_id => ${eventId},
          p_media_id => ${mediaId},
          p_viewer_id => ${viewerId}
        ) as result`;
      const parsed = ListPhotoFacesRpcResult.parse(row?.result ?? null);
      if (parsed === null) return null;
      return parsed.faces.map((f) =>
        f.kind === 'person'
          ? { kind: 'person', userId: f.user_id, fullName: f.full_name }
          : { kind: 'unknown', clusterId: f.cluster_id },
      );
    },
  };
}

const PeopleCursorPayload = z.strictObject({
  eventId: z.uuid(),
  photoCount: z.int().positive(),
  fullName: z.string(),
  userId: z.uuid(),
});
type PeopleCursorPayload = z.infer<typeof PeopleCursorPayload>;

function encodePeopleCursor(payload: PeopleCursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodePeopleCursor(token: string): PeopleCursorPayload {
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new Error('Noncanonical token');
    return PeopleCursorPayload.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    throw new ApiError('invalid_request', 'Invalid cursor');
  }
}

function comparePersonRow(
  a: { photoCount: number; fullName: string; userId: string },
  b: { photoCount: number; fullName: string; userId: string },
): number {
  if (b.photoCount !== a.photoCount) return b.photoCount - a.photoCount;
  const nameDiff = a.fullName.localeCompare(b.fullName);
  if (nameDiff !== 0) return nameDiff;
  return a.userId.localeCompare(b.userId);
}

// The album's readers only: a Photographer sees no other member's name, because the name list is
// the guest list (D-08), and has no album (spec §4.10). Both reads are in D-184's window, so a
// deleted event's Admin and Guests keep the People chips and the face strip for 14 days (D-185).
async function requireAlbumReader(
  events: EventStore,
  eventId: string,
  userId: string,
  refusal: string,
): Promise<MembershipRole> {
  const role = await requireReadableMember(events, eventId, userId);
  if (role === 'photographer') {
    throw new ApiError('wrong_role', refusal);
  }
  return role;
}

export async function listPeople(
  events: EventStore,
  store: FaceStore,
  eventId: string,
  userId: string,
  presignGet: PresignGet,
  request: ListPeopleRequest = {},
): Promise<ListPeopleResponse> {
  await requireAlbumReader(events, eventId, userId, 'Photographers cannot list people');
  let cursor: PeopleCursorPayload | null = null;
  if (request.cursor !== undefined) {
    cursor = decodePeopleCursor(request.cursor);
    if (cursor.eventId !== eventId) {
      throw new ApiError('invalid_request', 'Cursor event mismatch');
    }
  }
  const records = [...(await store.people(eventId, userId))].sort(comparePersonRow);
  const filtered =
    cursor === null ? records : records.filter((row) => comparePersonRow(row, cursor) > 0);
  const hasMore = filtered.length > MAX_FILTER_LIST_PAGE;
  const page = hasMore ? filtered.slice(0, MAX_FILTER_LIST_PAGE) : filtered;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodePeopleCursor({
          eventId,
          photoCount: last.photoCount,
          fullName: last.fullName,
          userId: last.userId,
        })
      : null;

  return {
    people: await Promise.all(
      page.map(async (r) => ({
        userId: r.userId,
        fullName: r.fullName,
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

export async function listPhotoFaces(
  events: EventStore,
  store: FaceStore,
  eventId: string,
  mediaId: string,
  userId: string,
): Promise<ListPhotoFacesResponse> {
  const role = await requireAlbumReader(
    events,
    eventId,
    userId,
    'Photographers cannot see recognized faces',
  );
  const faces = await store.photoFaces(eventId, mediaId, userId);
  if (faces === null) {
    throw new ApiError('not_found', 'Photo not found');
  }
  // Unknown clusters are Admin-only (spec-product-02, D-213); SQL filters them and the service
  // enforces the same rule as defense in depth.
  return {
    faces: role === 'admin' ? faces : faces.filter((face) => face.kind !== 'unknown'),
  };
}
