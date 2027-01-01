import { randomUUID } from 'node:crypto';

import { z } from 'zod';

import {
  ApprovalMode,
  EventType,
  InviteRole,
  MAX_AUX_UPLOAD_BYTES,
  MAX_EVENTS_PAGE,
  MAX_SUB_EVENTS,
  MembershipRole,
  MembershipStatus,
  Timestamp,
} from '@momentlens/shared-types';
import type {
  ActivateDoNotPublishResponse,
  AlbumStatusResponse,
  ArchiveEventResponse,
  CreateCoverUploadResponse,
  CreateEventRequest,
  DeleteEventResponse,
  EventSettings,
  EventSummary,
  GetEventResponse,
  GetEventSettingsResponse,
  JoinRequest,
  ListEventsRequest,
  ListEventsResponse,
  MarkEventViewedResponse,
  PresignedImage,
  SetAlbumRequest,
  SetAlbumResponse,
  SetEventCoverResponse,
  UpdateEventSettingsRequest,
  UpdateEventSettingsResponse,
} from '@momentlens/shared-types';

import { isForeignKeyViolation } from '../db/sql';
import type { Sql } from '../db/sql';
import { coverKey } from '../lib/keys';
import type { DeleteObject, ObjectSize, PresignGet, PresignPut } from '../lib/r2';
import { ApiError } from '../middleware/errors';
import { requireConsent } from './profiles';
import type { ConsentStore } from './profiles';
import type { Notifier } from './push';

// At most 1,500 active Guests in one event. The Admin and Photographers do not count (spec §4.17,
// D-102, D-226). Every SQL function that makes a Guest active takes this number and enforces it under
// the event's lock.
export const MAX_ACTIVE_GUESTS = 1500;

// One event as the caller sees it, before its cover is presigned. Timestamps are already in
// toISOString form.
export interface EventRecord {
  id: string;
  name: string;
  type: EventType;
  role: MembershipRole;
  coverKey: string | null;
  startsAt: string;
  endsAt: string;
  archivedAt: string | null;
  albumOpen: boolean;
  deletedAt: string | null;
}

// One event of the caller's Events list: the record and the two timestamps its card's dot compares
// (spec §2.5.10, D-186). list_my_events computes latestActivityAt per the caller's role.
export interface ListedEventRecord extends EventRecord {
  lastViewedAt: string | null;
  latestActivityAt: string | null;
}

// What create_event did (supabase/migrations/..._create_event_venue_sub_event_membership.sql).
// no_account is a valid token whose account was deleted since it was issued.
export type CreateEventResult =
  | { outcome: 'created' | 'repeated'; event: EventRecord }
  | { outcome: 'taken' | 'gone' | 'no_account' };

// The caller's membership of one event, and whether the event is soft-deleted.
export interface EventAccess {
  deleted: boolean;
  membership: { role: MembershipRole; status: MembershipStatus } | null;
}

// What findAccess reads: the access, whether the album is open, which pre-flight checks (D-122),
// and whether deleted_event_readable holds for the caller's role. `readable` is true for an event
// that is not deleted, and for a deleted one only while the window is open to that role, so the
// 14-day comparison is made in SQL and nowhere else (D-185).
export interface MemberAccess extends EventAccess {
  albumOpen: boolean;
  readable: boolean;
}

// One event read for one caller by get_my_event. `event` is null unless the caller's membership is
// active and the event is not deleted or deleted_event_readable holds for the caller's role, so the
// store never returns an event the caller may not see (D-185).
export interface CallerEvent extends EventAccess {
  event: EventRecord | null;
  verification: NonNullable<GetEventResponse['verification']> | null;
  dnpActivatedAt: string | null;
}

// The Event Settings form as event_settings reads it, before its cover is presigned (D-142).
export interface SettingsRecord {
  name: string;
  description: string | null;
  approvalMode: ApprovalMode;
  coverKey: string | null;
  pendingCount: number;
  pendingPhotographers: string[];
}

// Manage's status card as album_status reads it (D-161). It is the response as it stands: nothing
// in it is presigned.
export type AlbumStatusRecord = AlbumStatusResponse;

// What update_event_settings did (supabase/migrations/..._update_event_settings.sql). not_found is
// an event soft-deleted after the service's check, and then nothing was written.
// admittedUserIds names each person a switch to auto made active, Photographers first, so each
// gets an Approval Alert (D-142, D-186).
export type UpdateSettingsResult =
  | { outcome: 'updated'; admitted: number; admittedUserIds: string[]; settings: SettingsRecord }
  | { outcome: 'not_found' };

// What the album write set, and whether album_open was different before it. Only a write that
// changed it sends Album Lifecycle, so a repeat or a second phone's same tap sends nothing (D-186).
// What a delete or an archive wrote: the time now set, and whether this call set it.
export interface LifecycleWrite {
  at: string;
  changed: boolean;
}

export interface AlbumWrite {
  albumOpen: boolean;
  changed: boolean;
}

// What set_event_cover did (supabase/migrations/20261226160000_s41_db_hardening.sql).
export type SetCoverResult =
  | { outcome: 'not_found' }
  | { outcome: 'updated' | 'unchanged'; coverVersion: number; coverProcessedAt: string | null };

// What activate_dnp did (supabase/migrations/20261129111119_dnp_activation_and_avatars.sql).
export type ActivateDnpResult =
  | { outcome: 'not_found' | 'not_member' | 'no_accepted_reference' }
  | { outcome: 'activated' | 'already_active'; dnpActivatedAt: string };

// Every read and write of event, venue, sub_event and membership that S-02 makes, S-03's list of
// join requests, S-07a's settings and S-31's album state. It checks nothing about who asks; the
// functions below do.
export interface EventStore {
  create(userId: string, request: CreateEventRequest): Promise<CreateEventResult>;
  // Every event where the user's membership is active. A deleted event stays while
  // deleted_event_readable holds, for its Admin and Guests only (D-110, D-185).
  listForMember(userId: string): Promise<ListedEventRecord[]>;
  // Every one of the user's own pending memberships, soft-deleted events left out (D-115).
  listJoinRequests(userId: string): Promise<JoinRequest[]>;
  // Null when no event has this id.
  findForCaller(eventId: string, userId: string): Promise<CallerEvent | null>;
  // Null when no event has this id.
  findAccess(eventId: string, userId: string): Promise<MemberAccess | null>;
  // Stores cover_key and enqueues cover_process atomically (D-213).
  setCover(eventId: string, key: string): Promise<SetCoverResult>;
  // Null when the event does not exist or is soft-deleted.
  settings(eventId: string): Promise<SettingsRecord | null>;
  // One update_event_settings call. A switch to auto admits Guests until maxGuests are active.
  updateSettings(
    eventId: string,
    request: UpdateEventSettingsRequest,
    maxGuests: number,
  ): Promise<UpdateSettingsResult>;
  // Null when the event does not exist or is soft-deleted.
  albumStatus(eventId: string): Promise<AlbumStatusRecord | null>;
  // Sets album_open and returns the state it set and whether that changed it. Null when the event
  // does not exist or is soft-deleted, and then nothing was written.
  setAlbum(eventId: string, open: boolean): Promise<AlbumWrite | null>;
  // Sets the caller's last_viewed_at to the later of its stored value and now(), and returns it.
  // Null when the caller is not an active member of an event that is not deleted, and then
  // nothing was written (D-186).
  markViewed(eventId: string, userId: string): Promise<string | null>;
  // Activates Do Not Publish for the caller in this event in one transaction (D-183).
  activateDoNotPublish(eventId: string, userId: string): Promise<ActivateDnpResult>;
  // Sets deleted_at where it is null and returns it with changed true, or returns the deleted_at
  // already set with changed false. Null when no event has this id (D-185).
  markDeleted(eventId: string): Promise<LifecycleWrite | null>;
  // Sets archived_at where it is null and returns it with changed true, or returns the archived_at
  // already set with changed false. Null when the event does not exist or is soft-deleted, and
  // then nothing was written (D-185).
  markArchived(eventId: string): Promise<LifecycleWrite | null>;
}

// Postgres prints a timestamptz with microseconds and +00:00. The contract wants toISOString's
// form, and an unreadable value is a bug to fail on, not one to send.
export function toTimestamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Unreadable timestamp from Postgres: ${value}`);
  }
  return date.toISOString();
}

// A row of list_my_events, and the summary half of a create_event row. Parsed rather than cast,
// so a renamed column fails here, and every column not named here, qr_secret included, is dropped.
const EventRow = z.object({
  id: z.uuid(),
  name: z.string(),
  type: EventType,
  role: MembershipRole,
  cover_key: z.string().nullable(),
  starts_at: z.string().transform(toTimestamp),
  ends_at: z.string().transform(toTimestamp),
  archived_at: z.string().transform(toTimestamp).nullable(),
  album_open: z.boolean(),
  deleted_at: z.string().transform(toTimestamp).nullable(),
});

function toRecord(row: z.infer<typeof EventRow>): EventRecord {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    role: row.role,
    coverKey: row.cover_key,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    archivedAt: row.archived_at,
    albumOpen: row.album_open,
    deletedAt: row.deleted_at,
  };
}

export function parseEventRecord(row: unknown): EventRecord {
  return toRecord(EventRow.parse(row));
}

const SetCoverRow = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.enum(['updated', 'unchanged']),
    cover_version: z.int().min(0),
    cover_processed_at: z.string().transform(toTimestamp).nullable(),
    message_id: z.int().nullable(),
  }),
  z.object({
    outcome: z.literal('not_found'),
    cover_version: z.null(),
    cover_processed_at: z.null(),
    message_id: z.null(),
  }),
]);

// A row of list_my_events, with the dot's two timestamps that create_event does not return.
const ListedEventRow = EventRow.extend({
  last_viewed_at: z.string().transform(toTimestamp).nullable(),
  latest_activity_at: z.string().transform(toTimestamp).nullable(),
});

const CreateEventRow = z.discriminatedUnion('outcome', [
  EventRow.extend({ outcome: z.enum(['created', 'repeated']) }),
  z.object({ outcome: z.enum(['taken', 'gone']) }),
]);

// A pending membership with its event's id and name, from listJoinRequests' join.
const JoinRequestRow = z.object({
  role: InviteRole,
  requested_at: z.string().transform(toTimestamp),
  event_id: z.uuid(),
  event_name: z.string(),
});

// The access half of a get_my_event row. role and status are null together, when the caller has
// no membership.
const CallerRow = z.object({
  deleted: z.boolean(),
  role: MembershipRole.nullable(),
  status: MembershipStatus.nullable(),
});

const VerificationRow = z
  .object({
    every_sub_event: z.boolean(),
    verified_sub_event_ids: z.array(z.uuid()).max(MAX_SUB_EVENTS),
  })
  .transform((row): NonNullable<GetEventResponse['verification']> => ({
    everySubEvent: row.every_sub_event,
    subEventIds: row.verified_sub_event_ids,
  }));

const DnpRow = z.object({
  dnp_activated_at: z.string().transform(toTimestamp).nullable(),
});

const ActivateDnpRow = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.enum(['activated', 'already_active']),
    dnp_activated_at: z.string().transform(toTimestamp),
  }),
  z.object({
    outcome: z.enum(['not_found', 'not_member', 'no_accepted_reference']),
    dnp_activated_at: z.null(),
  }),
]);

// event_settings' object. Parsed rather than cast, so a renamed key fails here. So does a null in
// pending_photographers, a Photographer with no profile, rather than drop them from the confirm.
const SettingsRow = z
  .object({
    name: z.string(),
    description: z.string().nullable(),
    approval_mode: ApprovalMode,
    cover_key: z.string().nullable(),
    pending_count: z.int().min(0),
    pending_photographers: z.array(z.string()),
  })
  .transform((row): SettingsRecord => ({
    name: row.name,
    description: row.description,
    approvalMode: row.approval_mode,
    coverKey: row.cover_key,
    pendingCount: row.pending_count,
    pendingPhotographers: row.pending_photographers,
  }));

// update_event_settings' one row. An outcome not named here fails the parse.
const UpdateSettingsRow = z.union([
  z
    .object({
      outcome: z.literal('updated'),
      admitted: z.int().min(0),
      admitted_user_ids: z.array(z.uuid()),
      settings: SettingsRow,
    })
    .refine((row) => row.admitted === row.admitted_user_ids.length, {
      message: 'admitted does not match admitted_user_ids',
    })
    .transform((row) => ({
      outcome: 'updated' as const,
      admitted: row.admitted,
      admittedUserIds: row.admitted_user_ids,
      settings: row.settings,
    })),
  z
    .object({
      outcome: z.literal('not_found'),
      admitted: z.literal(0),
      admitted_user_ids: z.array(z.uuid()).length(0),
      settings: z.null(),
    })
    .transform(() => ({ outcome: 'not_found' as const })),
]);

// album_status's object. Parsed rather than cast, so a renamed key fails here. So does a null in
// photographers_without_uploads, a Photographer with no profile, rather than leave them out of the
// Close Album dialog.
const AlbumStatusRow = z
  .object({
    album_open: z.boolean(),
    upload_count: z.int().min(0),
    photographers_without_uploads: z.array(z.string()),
  })
  .transform((row): AlbumStatusRecord => ({
    albumOpen: row.album_open,
    uploadCount: row.upload_count,
    photographersWithoutUploads: row.photographers_without_uploads,
  }));

// findAccess's one row. role and status are null together, when the caller has no membership.
const AccessRow = z.object({
  deleted_at: z.string().nullable(),
  album_open: z.boolean(),
  role: MembershipRole.nullable(),
  status: MembershipStatus.nullable(),
  readable: z.boolean(),
});

const TimestampRows = z.array(z.object({ at: z.string().transform(toTimestamp) }));

// The one row of a write by primary key, or none. More than one is a bug to fail on.
function atMostOne(rows: z.infer<typeof TimestampRows>, what: string): string | null {
  if (rows.length > 1) {
    throw new Error(`${what} matched ${rows.length} events, expected at most 1`);
  }
  return rows[0]?.at ?? null;
}

// create_event's arguments for a parsed request. Exported so the dev-project test can call the
// function with a request the contract would refuse, and see the database refuse it too.
export function createEventParams(userId: string, request: CreateEventRequest) {
  return {
    p_user_id: userId,
    p_request_id: request.requestId,
    p_name: request.name,
    p_type: request.type,
    p_description: request.description ?? null,
    p_approval_mode: request.approvalMode,
    p_venues: request.venues.map((venue) => ({
      name: venue.name,
      lat: venue.lat,
      lng: venue.lng,
    })),
    p_sub_events: request.subEvents.map((subEvent) => ({
      name: subEvent.name,
      description: subEvent.description ?? null,
      starts_at: subEvent.startsAt,
      ends_at: subEvent.endsAt,
      venue_index: subEvent.venueIndex,
      verification_radius_m: subEvent.verificationRadiusM,
    })),
  };
}

// update_event_settings' arguments for a parsed request. A field the request leaves out is null,
// which the function leaves as it is. An empty description is sent as it is, and the function
// clears the description for it. Exported so the dev-project test can call the function directly.
export function updateEventSettingsParams(
  eventId: string,
  request: UpdateEventSettingsRequest,
  maxGuests: number,
) {
  return {
    p_event_id: eventId,
    p_name: request.name ?? null,
    p_description: request.description ?? null,
    p_approval_mode: request.approvalMode ?? null,
    p_max_guests: maxGuests,
  };
}

export function createEventStore(sql: Sql): EventStore {
  return {
    async create(userId, request) {
      // One call, one transaction: the event, its venues, its sub-events and the Admin's row
      // commit together or not at all (D-95, D-110).
      const p = createEventParams(userId, request);
      const rows = await sql`
        select * from public.create_event(
          p_user_id => ${p.p_user_id},
          p_request_id => ${p.p_request_id},
          p_name => ${p.p_name},
          p_type => ${p.p_type},
          p_description => ${p.p_description},
          p_approval_mode => ${p.p_approval_mode},
          p_venues => ${sql.json(p.p_venues)}::jsonb,
          p_sub_events => ${sql.json(p.p_sub_events)}::jsonb
        )`.catch((error: unknown) => {
        // The caller's account no longer exists, deleted within its token's hour.
        if (isForeignKeyViolation(error, 'membership_user_id_fkey')) {
          return null;
        }
        throw error;
      });
      if (rows === null) {
        return { outcome: 'no_account' };
      }
      const [row, ...rest] = z.array(CreateEventRow).parse(rows);
      if (row === undefined || rest.length > 0) {
        throw new Error(`create_event returned ${rest.length + (row ? 1 : 0)} rows, expected 1`);
      }
      switch (row.outcome) {
        case 'created':
        case 'repeated':
          return { outcome: row.outcome, event: toRecord(row) };
        case 'taken':
        case 'gone':
          return { outcome: row.outcome };
      }
    },

    async listForMember(userId) {
      // A function because the span is an aggregate over sub_event.
      const rows = await sql`select * from public.list_my_events(p_user_id => ${userId})`;
      return z
        .array(ListedEventRow)
        .parse(rows)
        .map((row) => ({
          ...toRecord(row),
          lastViewedAt: row.last_viewed_at,
          // A visit to a deleted event is refused, so a dot on it could never be cleared.
          latestActivityAt: row.deleted_at === null ? row.latest_activity_at : null,
        }));
    },

    async findForCaller(eventId, userId) {
      // A function for the span, as in listForMember, and so the access and the event come from one
      // snapshot: a membership changed between two reads cannot pair one answer with the other.
      const rows = await sql`
        select * from public.get_my_event(p_event_id => ${eventId}, p_user_id => ${userId})`;
      if (rows.length > 1) {
        throw new Error(`get_my_event returned ${rows.length} rows, expected at most 1`);
      }
      const [row] = rows;
      if (row === undefined) {
        return null;
      }
      const access = CallerRow.parse(row);
      const membership =
        access.role === null || access.status === null
          ? null
          : { role: access.role, status: access.status };
      // EventRow refuses the null columns get_my_event sends anyone else, so a function that
      // stopped nulling them for an active member of a live event would fail here rather than send
      // a blank event. For a deleted event the function decides the window, and fills the columns
      // only while it holds, so the id says which it decided (D-185).
      const shown =
        membership?.status === 'active' &&
        (!access.deleted || z.object({ id: z.uuid().nullable() }).parse(row).id !== null);
      return {
        deleted: access.deleted,
        membership,
        event: shown ? toRecord(EventRow.parse(row)) : null,
        verification: shown ? VerificationRow.parse(row) : null,
        dnpActivatedAt: shown ? DnpRow.parse(row).dnp_activated_at : null,
      };
    },

    async listJoinRequests(userId) {
      // The (user_id, status) index finds the rows. The inner join drops a row whose event is
      // soft-deleted.
      const rows = await sql`
        select m.role, m.requested_at, e.id as event_id, e.name as event_name
        from public.membership m
        join public.event e on e.id = m.event_id
        where m.user_id = ${userId} and m.status = 'pending' and e.deleted_at is null`;
      return z
        .array(JoinRequestRow)
        .parse(rows)
        .map((row) => ({
          eventId: row.event_id,
          eventName: row.event_name,
          role: row.role,
          requestedAt: row.requested_at,
        }));
    },

    async findAccess(eventId, userId) {
      // One statement, by primary key and by the (event_id, user_id) unique key, so the role the
      // window is judged on and the role returned come from one snapshot. deleted_event_readable
      // is null for a deleted event and no membership, which is not readable (D-185).
      const rows = await sql`
        select e.deleted_at, e.album_open, m.role, m.status,
          coalesce(public.deleted_event_readable(e.deleted_at, m.role), false) as readable
        from public.event e
        left join public.membership m on m.event_id = e.id and m.user_id = ${userId}
        where e.id = ${eventId}`;
      if (rows.length > 1) {
        throw new Error(`findAccess read ${rows.length} rows, expected at most 1`);
      }
      const [found] = rows;
      if (found === undefined) {
        return null;
      }
      const row = AccessRow.parse(found);
      return {
        deleted: row.deleted_at !== null,
        albumOpen: row.album_open,
        readable: row.readable,
        membership:
          row.role === null || row.status === null ? null : { role: row.role, status: row.status },
      };
    },

    async setCover(eventId, key) {
      // One call, one transaction: updates cover_key, clears cover_public_key/cover_processed_at,
      // bumps cover_version, and enqueues cover_process (D-95, D-213).
      const rows = await sql`
        select * from public.set_event_cover(
          p_event_id => ${eventId},
          p_cover_key => ${key}
        )`;
      const [row, ...rest] = z.array(SetCoverRow).parse(rows);
      if (row === undefined || rest.length > 0) {
        throw new Error(`set_event_cover returned ${rest.length + (row ? 1 : 0)} rows, expected 1`);
      }
      if (row.outcome === 'not_found') {
        return { outcome: 'not_found' };
      }
      return {
        outcome: row.outcome,
        coverVersion: row.cover_version,
        coverProcessedAt: row.cover_processed_at,
      };
    },

    async settings(eventId) {
      // A function so the pending count and the names come from one snapshot, and so GET and the
      // write read the settings in one place.
      const [row] = await sql`select public.event_settings(p_event_id => ${eventId}) as settings`;
      return SettingsRow.nullable().parse(row?.settings ?? null);
    },

    async albumStatus(eventId) {
      // A function so the state, the count and the names come from one snapshot (D-161).
      const [row] = await sql`select public.album_status(p_event_id => ${eventId}) as status`;
      return AlbumStatusRow.nullable().parse(row?.status ?? null);
    },

    async setAlbum(eventId, open) {
      // One statement by primary key. The deleted_at filter makes it refuse an event deleted since
      // findAccess read it, as setCover's does. Two writes resolve as last write wins (D-142).
      // The subquery locks the row before it reads the old value, so of two writes racing to the
      // same state the second waits, reads the first's value and reports no change: one push.
      const rows = await sql`
        update public.event e set album_open = ${open}
        from (
          select id, album_open from public.event
          where id = ${eventId} and deleted_at is null
          for no key update
        ) old_row
        where e.id = old_row.id
        returning e.album_open, old_row.album_open is distinct from e.album_open as changed`;
      const parsed = z
        .array(z.object({ album_open: z.boolean(), changed: z.boolean() }))
        .parse(rows);
      if (parsed.length > 1) {
        throw new Error(`The album write changed ${parsed.length} events, expected at most 1`);
      }
      const [row] = parsed;
      return row === undefined ? null : { albumOpen: row.album_open, changed: row.changed };
    },

    async markViewed(eventId, userId) {
      // greatest skips a null, so the first visit stores now(), and a request that arrives late
      // never moves the stored value back (D-186). The joins refuse a caller who is not active
      // and an event deleted since the service's check.
      const rows = await sql`
        update public.membership m
        set last_viewed_at = greatest(m.last_viewed_at, now())
        from public.event e
        where e.id = m.event_id
          and e.id = ${eventId}
          and e.deleted_at is null
          and m.user_id = ${userId}
          and m.status = 'active'
        returning m.last_viewed_at`;
      const parsed = z
        .array(z.object({ last_viewed_at: z.string().transform(toTimestamp) }))
        .max(1)
        .parse(rows);
      return parsed[0]?.last_viewed_at ?? null;
    },

    async updateSettings(eventId, request, maxGuests) {
      // One call, one transaction, under the event's lock: the fields, the switch and every
      // request it admits commit together or not at all (D-95, D-142).
      const p = updateEventSettingsParams(eventId, request, maxGuests);
      const rows = await sql`
        select * from public.update_event_settings(
          p_event_id => ${p.p_event_id},
          p_name => ${p.p_name},
          p_description => ${p.p_description},
          p_approval_mode => ${p.p_approval_mode},
          p_max_guests => ${p.p_max_guests}
        )`;
      const [row, ...rest] = z.array(UpdateSettingsRow).parse(rows);
      if (row === undefined || rest.length > 0) {
        throw new Error(
          `update_event_settings returned ${rest.length + (row ? 1 : 0)} rows, expected 1`,
        );
      }
      return row;
    },

    async markDeleted(eventId) {
      // One update filtered on deleted_at is null, so a repeat writes nothing (D-185). Under read
      // committed a second delete waits for the first to commit, then finds deleted_at set and
      // updates no row, and the read after it is a new statement, so it sees the first one's time.
      const set = atMostOne(
        TimestampRows.parse(
          await sql`
            update public.event set deleted_at = now()
            where id = ${eventId} and deleted_at is null
            returning deleted_at as at`,
        ),
        'The delete',
      );
      if (set !== null) {
        return { at: set, changed: true };
      }
      const already = atMostOne(
        TimestampRows.parse(
          await sql`
            select deleted_at as at from public.event
            where id = ${eventId} and deleted_at is not null`,
        ),
        'The deleted event read',
      );
      return already === null ? null : { at: already, changed: false };
    },

    async markArchived(eventId) {
      // As markDeleted, and both statements refuse a deleted event, so an archive never lands on
      // one deleted since the service's check (D-185). album_open is left as it is (D-122).
      const set = atMostOne(
        TimestampRows.parse(
          await sql`
            update public.event set archived_at = now()
            where id = ${eventId} and deleted_at is null and archived_at is null
            returning archived_at as at`,
        ),
        'The archive',
      );
      if (set !== null) {
        return { at: set, changed: true };
      }
      const already = atMostOne(
        TimestampRows.parse(
          await sql`
            select archived_at as at from public.event
            where id = ${eventId} and deleted_at is null and archived_at is not null`,
        ),
        'The archived event read',
      );
      return already === null ? null : { at: already, changed: false };
    },

    async activateDoNotPublish(eventId, userId) {
      const rows = await sql`
        select * from public.activate_dnp(p_event_id => ${eventId}, p_user_id => ${userId})`;
      const [row, ...rest] = z.array(ActivateDnpRow).parse(rows);
      if (row === undefined || rest.length > 0) {
        throw new Error(`activate_dnp returned ${rest.length + (row ? 1 : 0)} rows, expected 1`);
      }
      if (row.outcome === 'activated' || row.outcome === 'already_active') {
        return { outcome: row.outcome, dnpActivatedAt: row.dnp_activated_at };
      }
      return { outcome: row.outcome };
    },
  };
}

// The one function that presigns an event cover. Call it only for a viewer the endpoint has
// already checked is an active member of the event, or holds one of its live invites (arch §1,
// arch §3, D-115).
//
// The cover never passes through the worker, so a Do Not Publish guest in it is unblurred, and
// through an invite that reaches people who are not members yet; spec §6.2 defers that (D-110,
// D-115). The cache key is the object key, which is new for every cover.
export async function presignCover(key: string, presignGet: PresignGet): Promise<PresignedImage> {
  return { url: await presignGet(key), cacheKey: key };
}

export async function toEventSummary(
  record: EventRecord,
  presignGet: PresignGet,
): Promise<EventSummary> {
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    role: record.role,
    cover: record.coverKey === null ? null : await presignCover(record.coverKey, presignGet),
    startsAt: record.startsAt,
    endsAt: record.endsAt,
    archivedAt: record.archivedAt,
    albumOpen: record.albumOpen,
    deletedAt: record.deletedAt,
  };
}

const toSummary = toEventSummary;

// POST /events. Anyone signed in may create an event and becomes its Admin (spec §2.5.1, D-102).
export async function createEvent(
  store: EventStore,
  presignGet: PresignGet,
  userId: string,
  request: CreateEventRequest,
): Promise<{ created: boolean; event: EventSummary }> {
  const result = await store.create(userId, request);
  switch (result.outcome) {
    case 'created':
    case 'repeated':
      return {
        created: result.outcome === 'created',
        event: await toSummary(result.event, presignGet),
      };
    case 'taken':
      // Another account's event holds this requestId. Saying nothing about it keeps that event
      // hidden; an honest app never reuses a requestId it did not make (D-110).
      throw new ApiError('duplicate', 'This requestId belongs to another account');
    case 'gone':
      throw new ApiError('not_found', 'The event this requestId created has been deleted');
    case 'no_account':
      // As GET /profiles/me does for an account deleted within the token's hour.
      throw new ApiError('no_session', 'No account for this session');
  }
}

const EventsCursorPayload = z.strictObject({
  startsAt: Timestamp,
  id: z.uuid(),
});
type EventsCursorPayload = z.infer<typeof EventsCursorPayload>;

function encodeEventsCursor(payload: EventsCursorPayload): string {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeEventsCursor(token: string): EventsCursorPayload {
  try {
    const bytes = Buffer.from(token, 'base64url');
    if (bytes.toString('base64url') !== token) throw new Error('Noncanonical token');
    return EventsCursorPayload.parse(JSON.parse(bytes.toString('utf8')) as unknown);
  } catch {
    throw new ApiError('invalid_request', 'Invalid cursor');
  }
}

function compareListedEvents(
  a: Pick<EventRecord, 'startsAt' | 'id'>,
  b: Pick<EventRecord, 'startsAt' | 'id'>,
): number {
  const startDiff = Date.parse(b.startsAt) - Date.parse(a.startsAt);
  if (startDiff !== 0) return startDiff;
  return a.id.localeCompare(b.id);
}

// GET /events. The store returns only the caller's active memberships, so every cover here is one
// the caller may see. The join requests carry no cover, and are returned on the first page only
// (D-213).
export async function listEvents(
  store: EventStore,
  presignGet: PresignGet,
  userId: string,
  request: ListEventsRequest = {},
): Promise<ListEventsResponse> {
  const cursor = request.cursor === undefined ? null : decodeEventsCursor(request.cursor);
  const [records, joinRequests] = await Promise.all([
    store.listForMember(userId),
    cursor === null ? store.listJoinRequests(userId) : Promise.resolve([]),
  ]);
  const sorted = [...records].sort(compareListedEvents);
  const filtered =
    cursor === null ? sorted : sorted.filter((row) => compareListedEvents(row, cursor) > 0);
  const hasMore = filtered.length > MAX_EVENTS_PAGE;
  const page = hasMore ? filtered.slice(0, MAX_EVENTS_PAGE) : filtered;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeEventsCursor({ startsAt: last.startsAt, id: last.id })
      : null;
  return {
    events: await Promise.all(
      page.map(async (record) => ({
        ...(await toSummary(record, presignGet)),
        lastViewedAt: record.lastViewedAt,
        latestActivityAt: record.latestActivityAt,
      })),
    ),
    joinRequests,
    nextCursor,
  };
}

// GET /events/{eventId}, the Event shell's one read of the caller's role (D-118). The checks run
// before the cover is presigned, so a refused caller gets no URL (root invariant 3). A deleted event
// is 404 to everyone the store sent no event for: its Admin and active Guests get it, marked
// deleted, for the 14 days of the window, and everyone else gets 404, a Photographer from the
// moment of deletion (D-184, D-185). Any caller of a live event who is not active, pending included,
// is 403 not_member; the app finds a pending caller's request in GET /events (hb §5.3).
export async function getEvent(
  store: EventStore,
  presignGet: PresignGet,
  userId: string,
  eventId: string,
): Promise<GetEventResponse> {
  const found = await store.findForCaller(eventId, userId);
  if (found === null || (found.deleted && found.event === null)) {
    throw new ApiError('not_found', 'No such event');
  }
  if (found.membership?.status !== 'active') {
    throw new ApiError('not_member', 'Not an active member of this event');
  }
  if (found.event === null || found.verification === null) {
    throw new Error('The event store found an active member but no event or verification state');
  }
  return {
    event: await toSummary(found.event, presignGet),
    verification: found.verification,
    dnpActivatedAt: found.dnpActivatedAt,
  };
}

// The check an endpoint on one event makes before anything else: the event exists and is not
// deleted, and the caller is an active member of it (hb §5.3). A 403 on an event is how the app
// learns its user was removed or blocked. Returns the caller's role, and whether the album is open
// for pre-flight, which checks it after this (D-122).
export async function requireActiveMember(
  store: EventStore,
  eventId: string,
  userId: string,
): Promise<{ role: MembershipRole; albumOpen: boolean }> {
  const access = await store.findAccess(eventId, userId);
  if (access === null || access.deleted) {
    throw new ApiError('not_found', 'No such event');
  }
  if (access.membership?.status !== 'active') {
    throw new ApiError('not_member', 'Not an active member of this event');
  }
  return { role: access.membership.role, albumOpen: access.albumOpen };
}

// The check a read in D-184's window makes instead, for the eight reads Home and the single photo
// view make (D-185). A live event answers as requireActiveMember. A deleted one lets an active
// member in only while the store says deleted_event_readable holds for their role, its Admin and
// Guests for 14 days, and is 404 to everyone else, a removed or pending member included, as
// GET /events/{eventId} answers them. Never call it from a write: every write takes
// requireActiveMember, which refuses a deleted event inside the window too.
export async function requireReadableMember(
  store: EventStore,
  eventId: string,
  userId: string,
): Promise<MembershipRole> {
  const access = await store.findAccess(eventId, userId);
  if (access === null) {
    throw new ApiError('not_found', 'No such event');
  }
  const active = access.membership?.status === 'active';
  if (access.deleted && !(active && access.readable)) {
    throw new ApiError('not_found', 'No such event');
  }
  if (!active || access.membership === null) {
    throw new ApiError('not_member', 'Not an active member of this event');
  }
  return access.membership.role;
}

// requireActiveMember, for an endpoint that needs only the caller's role.
export async function requireMember(
  store: EventStore,
  eventId: string,
  userId: string,
): Promise<MembershipRole> {
  return (await requireActiveMember(store, eventId, userId)).role;
}

// requireMember, and then that member is the event's Admin. `refusal` is the 403 wrong_role
// message, for logs.
export async function requireAdmin(
  store: EventStore,
  eventId: string,
  userId: string,
  refusal: string,
): Promise<void> {
  if ((await requireMember(store, eventId, userId)) !== 'admin') {
    throw new ApiError('wrong_role', refusal);
  }
}

const COVER_REFUSAL = "Only the event's Admin sets its cover";

// POST /events/{eventId}/cover-upload. A presigned PUT for a new cover key. Nothing is written:
// the cover changes only when PUT /events/{eventId}/cover finds the object.
export async function startCoverUpload(
  store: EventStore,
  presignPut: PresignPut,
  userId: string,
  eventId: string,
): Promise<CreateCoverUploadResponse> {
  await requireAdmin(store, eventId, userId, COVER_REFUSAL);
  const uploadId = randomUUID();
  return {
    uploadId,
    uploadUrl: await presignPut(coverKey(eventId, uploadId), 'image/jpeg'),
  };
}

// PUT /events/{eventId}/cover. The key comes from the path's event and the uploadId, never from
// the body, so an uploadId presigned for another event names an object that is not there
// (root invariant 12). The HEAD runs after the Admin check, so nobody else learns what exists.
// A 0-byte object is deleted before answering upload_missing so retries do not loop on R2's 412,
// propagating a delete error as 500 (D-212).
export async function setEventCover(
  store: EventStore,
  objectSize: ObjectSize,
  deleteObject: DeleteObject,
  presignGet: PresignGet,
  userId: string,
  eventId: string,
  uploadId: string,
): Promise<SetEventCoverResponse> {
  await requireAdmin(store, eventId, userId, COVER_REFUSAL);
  const key = coverKey(eventId, uploadId);
  const size = await objectSize(key);
  if (size === null || size === 0) {
    if (size === 0) {
      await deleteObject(key);
    }
    throw new ApiError('upload_missing', 'No cover has been uploaded for this uploadId');
  }
  if (size > MAX_AUX_UPLOAD_BYTES) {
    await deleteObject(key);
    throw new ApiError('file_too_large', `Cover exceeds ${MAX_AUX_UPLOAD_BYTES} byte limit`);
  }
  const result = await store.setCover(eventId, key);
  if (result.outcome === 'not_found') {
    throw new ApiError('not_found', 'No such event');
  }
  return {
    cover: await presignCover(key, presignGet),
    coverStatus: result.coverProcessedAt === null ? 'processing' : 'ready',
  };
}

const SETTINGS_REFUSAL = "Only the event's Admin reads or changes its settings";

async function toSettings(record: SettingsRecord, presignGet: PresignGet): Promise<EventSettings> {
  return {
    name: record.name,
    description: record.description,
    approvalMode: record.approvalMode,
    cover: record.coverKey === null ? null : await presignCover(record.coverKey, presignGet),
    pendingCount: record.pendingCount,
    pendingPhotographers: record.pendingPhotographers,
  };
}

// GET /events/{eventId}/settings, for the event's Admin only (D-142). The check runs before the
// read, so a refused caller gets no field, no pending name and no cover URL (root invariant 3).
export async function getEventSettings(
  store: EventStore,
  presignGet: PresignGet,
  userId: string,
  eventId: string,
): Promise<GetEventSettingsResponse> {
  await requireAdmin(store, eventId, userId, SETTINGS_REFUSAL);
  const settings = await store.settings(eventId);
  if (settings === null) {
    // Soft-deleted after the check.
    throw new ApiError('not_found', 'No such event');
  }
  return { settings: await toSettings(settings, presignGet) };
}

// PATCH /events/{eventId}/settings, for the event's Admin only (D-142). The store is called only
// after the check, so a refused caller writes nothing and admits nobody. The cap is the server's,
// never the request's.
export async function updateEventSettings(
  store: EventStore,
  presignGet: PresignGet,
  notifier: Notifier,
  userId: string,
  eventId: string,
  request: UpdateEventSettingsRequest,
): Promise<UpdateEventSettingsResponse> {
  await requireAdmin(store, eventId, userId, SETTINGS_REFUSAL);
  const result = await store.updateSettings(eventId, request, MAX_ACTIVE_GUESTS);
  if (result.outcome === 'not_found') {
    throw new ApiError('not_found', 'No such event');
  }
  // After the commit, and not awaited: the notifier never rejects (D-186).
  if (result.admittedUserIds.length > 0) {
    void notifier.requestsDecided(eventId, userId, 'approved', result.admittedUserIds);
  }
  return {
    settings: await toSettings(result.settings, presignGet),
    admitted: result.admitted,
  };
}

const ALBUM_REFUSAL = "Only the event's Admin reads or changes the album's state";

// GET /events/{eventId}/album, for the event's Admin only (D-161). Manage's status card and the
// Close Album dialog read it. The check runs before the read, so a refused caller learns nothing
// about the album, its count or who has uploaded.
export async function getAlbumStatus(
  store: EventStore,
  userId: string,
  eventId: string,
): Promise<AlbumStatusResponse> {
  await requireAdmin(store, eventId, userId, ALBUM_REFUSAL);
  const status = await store.albumStatus(eventId);
  if (status === null) {
    // Soft-deleted after the check.
    throw new ApiError('not_found', 'No such event');
  }
  return status;
}

// PUT /events/{eventId}/album, for the event's Admin only (D-161). The store is called only after
// the check, so a refused caller changes nothing. A repeat sets the same state again, and an
// archived event takes it (D-142). Each write reaches open phones as a change on the live
// connection, which makes them refetch the event; pre-flight reads the state on every call
// (D-122, D-223).
//
// Album Lifecycle goes to every active member but the Admin, and only when the write changed the
// state, an archived event included (arch:event, D-186).
export async function setAlbumOpen(
  store: EventStore,
  notifier: Notifier,
  userId: string,
  eventId: string,
  request: SetAlbumRequest,
): Promise<SetAlbumResponse> {
  await requireAdmin(store, eventId, userId, ALBUM_REFUSAL);
  const written = await store.setAlbum(eventId, request.open);
  if (written === null) {
    // Soft-deleted after the check.
    throw new ApiError('not_found', 'No such event');
  }
  if (written.changed) {
    void notifier.albumChanged(eventId, userId, written.albumOpen);
  }
  return { albumOpen: written.albumOpen };
}

// POST /events/{eventId}/viewed, for any active member, an archived event included (D-186). The
// check comes first so a refused caller learns the same 404 or 403 as every event endpoint gives.
export async function markEventViewed(
  store: EventStore,
  userId: string,
  eventId: string,
): Promise<MarkEventViewedResponse> {
  await requireActiveMember(store, eventId, userId);
  const lastViewedAt = await store.markViewed(eventId, userId);
  if (lastViewedAt === null) {
    // Removed, blocked or deleted between the check and the write.
    await requireActiveMember(store, eventId, userId);
    throw new ApiError('not_member', 'Not an active member of this event');
  }
  return { lastViewedAt };
}

// POST /events/{eventId}/do-not-publish, for any active member with at least one accepted
// reference in this event (spec §4.11, D-56, D-87, D-129, D-183, D-213).
export async function activateDoNotPublish(
  store: EventStore,
  consent: ConsentStore,
  userId: string,
  eventId: string,
): Promise<ActivateDoNotPublishResponse> {
  await requireActiveMember(store, eventId, userId);
  await requireConsent(consent, userId);
  const result = await store.activateDoNotPublish(eventId, userId);
  switch (result.outcome) {
    case 'not_found':
      throw new ApiError('not_found', 'No such event');
    case 'not_member':
      throw new ApiError('not_member', 'Not an active member of this event');
    case 'no_accepted_reference':
      throw new ApiError(
        'no_accepted_reference',
        'Upload and wait for at least one accepted reference photo in this event first',
      );
    case 'activated':
    case 'already_active':
      return { dnpActivatedAt: result.dnpActivatedAt };
  }
}

const LIFECYCLE_REFUSAL = "Only the event's Admin deletes or archives it";

// POST /events/{eventId}/delete, for the event's Admin only (spec §4.21, D-185). The check is the
// window's, so the Admin's repeat inside the 14 days answers the time already set rather than 404,
// and a repeat from day 15 is 404 like every other request. A Guest of a deleted event gets 403
// wrong_role, a Photographer 404. Deleting an archived event, or one in progress, is allowed
// (spec §5.6). The phone refetches into the deleted state on the live change this write makes
// (D-223).
// Album Lifecycle goes to every active Guest, and to no Photographer, only when this call set
// deleted_at, so a repeat sends nothing (D-185, D-186).
export async function deleteEvent(
  store: EventStore,
  notifier: Notifier,
  userId: string,
  eventId: string,
): Promise<DeleteEventResponse> {
  if ((await requireReadableMember(store, eventId, userId)) !== 'admin') {
    throw new ApiError('wrong_role', LIFECYCLE_REFUSAL);
  }
  const written = await store.markDeleted(eventId);
  if (written === null) {
    // Gone since the check. Nothing hard-deletes an event yet (D-44), but a retention job would.
    throw new ApiError('not_found', 'No such event');
  }
  if (written.changed) {
    // After the commit, and not awaited: the notifier never rejects (D-186).
    void notifier.eventDeleted(eventId, userId);
  }
  return { deletedAt: written.at };
}

// POST /events/{eventId}/archive, for the event's Admin only (spec §4.21, D-185). Archive is final:
// no endpoint clears archived_at. A deleted event answers 404, inside the window too, because the
// check is the strict one. album_open is left as it is, so an archived event with an open album
// still takes uploads (D-122). Album Lifecycle goes to every active member but the Admin, only
// when this call set archived_at (D-185, D-186).
export async function archiveEvent(
  store: EventStore,
  notifier: Notifier,
  userId: string,
  eventId: string,
): Promise<ArchiveEventResponse> {
  await requireAdmin(store, eventId, userId, LIFECYCLE_REFUSAL);
  const written = await store.markArchived(eventId);
  if (written === null) {
    // Soft-deleted after the check.
    throw new ApiError('not_found', 'No such event');
  }
  if (written.changed) {
    void notifier.eventArchived(eventId, userId);
  }
  return { archivedAt: written.at };
}
