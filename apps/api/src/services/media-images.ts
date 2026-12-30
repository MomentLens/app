import { z } from 'zod';

import type { MediaImage, MediaImagesRequest, MediaImagesResponse } from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import type { PhotoStore } from '../lib/files';
import { requireReadableMember } from './events';
import type { EventStore } from './events';

export interface MediaImagesRecord {
  id: string;
  eventId: string;
  uploaderUserId: string;
  uploadKey: string;
  uploadThumbKey: string;
  publicKey: string | null;
  publicDisplayKey?: string | null;
  publicThumbKey: string | null;
  publicThumbhash?: string | null;
  variantVersion: number;
  processedAt: string | null;
  deletedAt: string | null;
  // The requester's own file, display file, thumbnail and thumbhash from the dnp_subject row whose
  // subject belongs to them, all null when they are not a subject in this photo (D-57, D-213, hb
  // §5.2).
  variantKey: string | null;
  variantDisplayKey?: string | null;
  variantThumbKey: string | null;
  variantThumbhash?: string | null;
}

export interface MediaImagesStore {
  // userId is the authenticated requester, never a value the client sent (root invariant 3).
  findForServing(eventId: string, mediaIds: string[], userId: string): Promise<MediaImagesRecord[]>;
}

const MediaImageDbRow = z.object({
  id: z.uuid(),
  event_id: z.uuid(),
  uploader_user_id: z.uuid(),
  upload_key: z.string(),
  upload_thumb_key: z.string(),
  public_key: z.string().nullable(),
  public_display_key: z.string().nullable(),
  public_thumb_key: z.string().nullable(),
  public_thumbhash: z.string().nullable(),
  variant_version: z.number(),
  processed_at: z.string().nullable(),
  deleted_at: z.string().nullable(),
  variant_key: z.string().nullable(),
  variant_display_key: z.string().nullable(),
  variant_thumb_key: z.string().nullable(),
  variant_thumbhash: z.string().nullable(),
});

export function createMediaImagesStore(sql: Sql): MediaImagesStore {
  return {
    async findForServing(eventId, mediaIds, userId) {
      if (mediaIds.length === 0) return [];
      // The requester's own dnp_subject row, if any. dnp_subject.subject_id points at subject,
      // whose user_id is its own column, so the match is on subject.user_id (D-63). The primary key
      // (media_id, subject_id) and subject's unique user_id leave at most one row per photo.
      const rows = await sql`
        select m.id, m.event_id, m.uploader_user_id, m.upload_key, m.upload_thumb_key,
          m.public_key, m.public_display_key, m.public_thumb_key, m.public_thumbhash,
          m.variant_version, m.processed_at, m.deleted_at,
          own.variant_key, own.variant_display_key, own.variant_thumb_key, own.variant_thumbhash
        from public.media m
        left join lateral (
          select d.variant_key, d.variant_display_key, d.variant_thumb_key, d.variant_thumbhash
          from public.dnp_subject d
          join public.subject s on s.id = d.subject_id
          where d.media_id = m.id and s.user_id = ${userId}
        ) own on true
        where m.event_id = ${eventId}
          and m.id = any(${mediaIds}::uuid[])
          and m.processed_at is not null
          and m.deleted_at is null`;
      const parsed = z.array(MediaImageDbRow).parse(rows);
      return parsed.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        uploaderUserId: r.uploader_user_id,
        uploadKey: r.upload_key,
        uploadThumbKey: r.upload_thumb_key,
        publicKey: r.public_key,
        publicDisplayKey: r.public_display_key,
        publicThumbKey: r.public_thumb_key,
        publicThumbhash: r.public_thumbhash,
        variantVersion: r.variant_version,
        processedAt: r.processed_at,
        deletedAt: r.deleted_at,
        variantKey: r.variant_key,
        variantDisplayKey: r.variant_display_key,
        variantThumbKey: r.variant_thumb_key,
        variantThumbhash: r.variant_thumbhash,
      }));
    },
  };
}

export interface ServeImagesDeps {
  events: EventStore;
  mediaImages: MediaImagesStore;
  presignView: PhotoStore['presignView'];
}

// POST /events/{eventId}/media/images (D-57, D-60, D-86, D-148, arch §1, arch §3).
// Serves presigned URLs and versioned cache keys for visible published media: the requester's own
// Do Not Publish file when they are a subject in the photo, the public file otherwise.
// Omitted: foreign event rows, unprocessed rows, soft-deleted rows, and other uploaders'
// rows when requested by a Photographer. The visibility check comes first; being a subject says
// which file, never whether the requester may have one (hb §5.2).
// A read in D-184's window: for 14 days after deletion the event's Admin and active Guests get
// their photos as for a live event, by the same steps, and a Photographer and everyone from day 15
// get 404 before any row is read (D-185).
export async function serveMediaImages(
  deps: ServeImagesDeps,
  userId: string,
  eventId: string,
  request: MediaImagesRequest,
): Promise<MediaImagesResponse> {
  const role = await requireReadableMember(deps.events, eventId, userId);
  const isPhotographer = role === 'photographer';

  const rows = await deps.mediaImages.findForServing(eventId, request.mediaIds, userId);

  const images: Record<string, MediaImage> = {};
  const links: Promise<void>[] = [];

  for (const row of rows) {
    if (row.processedAt === null || row.deletedAt !== null) {
      continue;
    }

    // A Photographer sees only their own published uploads (arch §1, D-148).
    if (isPhotographer && row.uploaderUserId !== userId) {
      continue;
    }

    // All keys come from columns the worker wrote; nothing here builds a derived key (root
    // invariant 12). A subject's row always carries both full and thumbnail files, so a thumbnail
    // or 2048 px display request never falls back to the public file while the full size is
    // theirs (D-57, D-213). When a photo is at or below 2048 px (or pre-S-41), the display column
    // is null and falls back to the matching full column.
    const isOwnVariant = row.variantKey !== null && row.variantThumbKey !== null;
    const key = isOwnVariant
      ? request.size === 'thumbnail'
        ? row.variantThumbKey
        : request.size === 'display'
          ? (row.variantDisplayKey ?? row.variantKey)
          : row.variantKey
      : request.size === 'thumbnail'
        ? row.publicThumbKey
        : request.size === 'display'
          ? (row.publicDisplayKey ?? row.publicKey)
          : row.publicKey;
    if (!key) {
      continue;
    }

    // The client's upload thumbnail is unblurred and never published or served (root invariant 13,
    // D-212). Guards against pre-S-40 rows or any corrupted column pointing at upload_thumb_key.
    if (key === row.uploadThumbKey) {
      continue;
    }

    // The signed key plus variant_version, so a regeneration reaches phones as a new cache entry
    // (root invariant 2, D-86, D-148). It is the same whichever store the link is to.
    const cacheKey = `${key}#v${row.variantVersion}`;

    // The hash of the version signed above, the same for every size. A version with no hash gives
    // null, never the other version's: the subject's own hash shows the face the public file blurs
    // (D-57, D-191).
    const thumbhash = (isOwnVariant ? row.variantThumbhash : row.publicThumbhash) ?? null;

    links.push(
      deps.presignView(key, request.size).then((url) => {
        images[row.id] = { url, cacheKey, isOwnVariant, thumbhash };
      }),
    );
  }

  await Promise.all(links);

  return { images };
}
