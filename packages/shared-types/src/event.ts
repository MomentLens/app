import { z } from 'zod';

import { PresignedImage } from './image';
import { safeText, StoredName } from './text';

/** At most 15 sub-events per event, and at least one (spec §4.17, D-88). */
export const MAX_SUB_EVENTS = 15;

/** The most events one GET /events page holds (D-213). */
export const MAX_EVENTS_PAGE = 50;

/** The event's span, first sub-event start to last sub-event end, is at most 336 hours (D-110). */
export const MAX_EVENT_SPAN_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * How long a deleted event stays readable to its Admin and its active Guests, counted from
 * `deletedAt` (spec §4.21, D-184, D-185). The SQL function `deleted_event_readable` holds the same
 * 14 days and decides; this copy is for the app's banner and the date saving ends.
 */
export const DELETED_EVENT_WINDOW_DAYS = 14;

/**
 * A sub-event's verification radius in metres. Each sub-event has its own and the event has
 * none (spec §4.3, D-111).
 */
export const VERIFICATION_RADIUS_MIN_M = 50;
export const VERIFICATION_RADIUS_MAX_M = 2000;
export const VERIFICATION_RADIUS_DEFAULT_M = 200;

const NAME_MAX = 80;
const DESCRIPTION_MAX = 500;

/**
 * The name of an event, one of its venues or one of its sub-events: trimmed, then 1 to 80
 * characters with no NUL, lone surrogates, control characters, or invisible-only content
 * (D-110, D-213).
 */
export const EventName = safeText(1, NAME_MAX);
export type EventName = z.infer<typeof EventName>;

/**
 * An event's or a sub-event's description: trimmed, at most 500 characters, allowing newlines while
 * refusing NUL, lone surrogates, disallowed controls, and invisible-only content (D-110, D-213).
 */
export const EventDescription = safeText(0, DESCRIPTION_MAX, { allowNewlines: true });
export type EventDescription = z.infer<typeof EventDescription>;

/**
 * An instant as `Date.prototype.toISOString` prints it: UTC, `Z`, exactly three fraction digits.
 *
 * That is the one string format ECMAScript guarantees `Date.parse` reads, on Hermes as on V8.
 * Postgres prints a `timestamptz` with microseconds and `+00:00`, so the API converts every
 * value with `toISOString` before sending, and its response parse fails loudly if it forgets.
 */
export const Timestamp = z.iso.datetime({ precision: 3 });
export type Timestamp = z.infer<typeof Timestamp>;

export const EventType = z.enum(['wedding', 'engagement', 'other']);
export type EventType = z.infer<typeof EventType>;

/** A member's role in one event. Exactly one `admin` per event, its creator (D-102). */
export const MembershipRole = z.enum(['admin', 'photographer', 'guest']);
export type MembershipRole = z.infer<typeof MembershipRole>;

/**
 * Where a membership stands (arch:membership). `pending` is a join request. A `removed` person may
 * join again through a live invite, and a `blocked` one may not (D-102).
 */
export const MembershipStatus = z.enum(['pending', 'active', 'blocked', 'removed']);
export type MembershipStatus = z.infer<typeof MembershipStatus>;

/** The roles an invite joins as. The Admin is the event's creator and joins through none (D-102). */
export const InviteRole = MembershipRole.exclude(['admin']);
export type InviteRole = z.infer<typeof InviteRole>;

/** The caller's own membership of one event. */
export const Membership = z.object({
  role: MembershipRole,
  status: MembershipStatus,
});
export type Membership = z.infer<typeof Membership>;

/**
 * How a join request is handled (spec §4.4). `auto` lets a joiner in at once, `manual` holds them
 * as `pending` until the Admin approves. `auto` is the default, because the approval queue arrives
 * with S-07 and a `manual` event made before it lets nobody in (D-110).
 */
export const ApprovalMode = z.enum(['auto', 'manual']);
export type ApprovalMode = z.infer<typeof ApprovalMode>;

/** A venue as the wizard sends it. `venue.qr_secret` is made by `create_event`, never sent. */
export const VenueInput = z.object({
  name: EventName,
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});
export type VenueInput = z.infer<typeof VenueInput>;

/**
 * A sub-event as the wizard sends it. `venueIndex` points into the request's `venues`.
 * `verificationRadiusM` is this sub-event's own, and the GPS check for it compares against it
 * (spec §4.5). Two sub-events at one venue may use different radii (D-111).
 */
export const SubEventInput = z.object({
  name: EventName,
  description: EventDescription.optional(),
  startsAt: Timestamp,
  endsAt: Timestamp,
  venueIndex: z.int().min(0),
  verificationRadiusM: z.int().min(VERIFICATION_RADIUS_MIN_M).max(VERIFICATION_RADIUS_MAX_M),
});
export type SubEventInput = z.infer<typeof SubEventInput>;

/**
 * POST /events. Creates the event, its venues, its sub-events and the caller's `admin`
 * membership in one `create_event` call (D-110).
 *
 * - `requestId` is a uuid the app makes once per wizard. A repeat from the same caller returns
 *   the first event and creates nothing, so a retry after a timeout never makes a second event.
 * - The event has no venue of its own (D-111). Every venue must be used by at least one
 *   sub-event, so no unused QR is ever made, and there are at most as many venues as
 *   sub-events. Two sub-events at one hall point at one index and share its QR (spec §4.3).
 * - `approvalMode` is `auto` when the app leaves it out (D-110, D-111).
 * - Every check is on the body, so any breach is a 400 `invalid_request` (D-110). A sub-event
 *   may start in the past, and sub-events may overlap (spec §5.3).
 * - The cover is not here. It is uploaded after the event exists, because its key carries the
 *   event's id (arch §3).
 */
export const CreateEventRequest = z
  .object({
    requestId: z.uuid(),
    name: EventName,
    type: EventType,
    description: EventDescription.optional(),
    approvalMode: ApprovalMode.default('auto'),
    venues: z.array(VenueInput).min(1).max(MAX_SUB_EVENTS),
    subEvents: z.array(SubEventInput).min(1).max(MAX_SUB_EVENTS),
  })
  .superRefine((request, ctx) => {
    const used = new Set<number>();
    let first = Infinity;
    let last = -Infinity;

    request.subEvents.forEach((subEvent, i) => {
      const startsAt = Date.parse(subEvent.startsAt);
      const endsAt = Date.parse(subEvent.endsAt);
      if (endsAt <= startsAt) {
        ctx.addIssue({
          code: 'custom',
          path: ['subEvents', i, 'endsAt'],
          message: 'A sub-event must end after it starts',
        });
      }
      if (subEvent.venueIndex >= request.venues.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['subEvents', i, 'venueIndex'],
          message: 'No venue at this index',
        });
      }
      used.add(subEvent.venueIndex);
      first = Math.min(first, startsAt);
      last = Math.max(last, endsAt);
    });

    if (last - first > MAX_EVENT_SPAN_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['subEvents'],
        message: 'The event runs longer than 14 days',
      });
    }

    request.venues.forEach((_, i) => {
      if (!used.has(i)) {
        ctx.addIssue({
          code: 'custom',
          path: ['venues', i],
          message: 'No sub-event uses this venue',
        });
      }
    });
  });
export type CreateEventRequest = z.infer<typeof CreateEventRequest>;

/**
 * One event in the caller's Events list, and the body of a create.
 *
 * `startsAt` and `endsAt` are the span, computed from the sub-events on every read and never
 * stored (D-88). `role` is the caller's own. `cover` is null until a cover is set, so it is
 * always null in a create's response. Pass the event to `eventTiming` for its tab.
 *
 * `albumOpen` is the album's state when the API read the event. A create answers false, and a
 * repeated create answers the state at the repeat. Only the event's Admin changes it, through
 * PUT /events/{eventId}/album. A change on the live connection makes the app refetch the event and
 * never patches this field, because only an answer from the API releases `waiting_album` photos
 * (D-161, D-223).
 *
 * `deletedAt` is null for a live event. Set, the event is deleted and readable to this caller
 * until `deletedAt` plus DELETED_EVENT_WINDOW_DAYS, its Admin and active Guests only (D-185). The
 * Events tab lists it under Past, marked deleted, and the Event shell shows Home alone.
 */
export const EventSummary = z.object({
  id: z.uuid(),
  name: StoredName,
  type: EventType,
  role: MembershipRole,
  cover: PresignedImage.nullable(),
  startsAt: Timestamp,
  endsAt: Timestamp,
  archivedAt: Timestamp.nullable(),
  albumOpen: z.boolean(),
  deletedAt: Timestamp.nullable(),
});
export type EventSummary = z.infer<typeof EventSummary>;

/** POST /events. A 201 when this call created the event, a 200 when `requestId` repeated. */
export const CreateEventResponse = z.object({
  event: EventSummary,
});
export type CreateEventResponse = z.infer<typeof CreateEventResponse>;

/**
 * One of the caller's own join requests, a `pending` membership (D-115). The Events tab shows each
 * as a card that opens Pending Approval. `role` is the one the invite carried. `requestedAt` is
 * `membership.requested_at`, which every join and rejoin sets (arch:membership).
 */
export const JoinRequest = z.object({
  eventId: z.uuid(),
  eventName: StoredName,
  role: InviteRole,
  requestedAt: Timestamp,
});
export type JoinRequest = z.infer<typeof JoinRequest>;

/**
 * One event in GET /events: its summary and the two timestamps the card's "new since last visit"
 * dot compares (spec §2.5.10, D-126, D-186).
 *
 * `lastViewedAt` is the caller's `membership.last_viewed_at`, null until the caller first opens
 * the event. `latestActivityAt` is the newest published photo in the event that is not deleted,
 * counting only the caller's own uploads for a Photographer, and for the Admin the later of that
 * and the newest pending request. It is null when there is neither. The card shows the dot when
 * `latestActivityAt` is later than `lastViewedAt`, or when `lastViewedAt` is null and
 * `latestActivityAt` is not.
 */
export const EventListItem = EventSummary.extend({
  lastViewedAt: Timestamp.nullable(),
  latestActivityAt: Timestamp.nullable(),
});
export type EventListItem = z.infer<typeof EventListItem>;

/**
 * POST /events/{eventId}/viewed, with no body, for an active member of the event. The app sends
 * it when the Event shell opens and when the app returns to the foreground inside it (D-186). It
 * sets `last_viewed_at` to the later of its stored value and `now()`, so a late request never
 * moves it back, and answers 200 with the stored value. An archived event is allowed. A deleted or
 * unknown event is 404 `not_found`, and a caller whose membership is not `active` is 403
 * `not_member`.
 */
export const MarkEventViewedResponse = z.object({
  lastViewedAt: Timestamp,
});
export type MarkEventViewedResponse = z.infer<typeof MarkEventViewedResponse>;

/**
 * GET /events.
 *
 * - `events` holds every event where the caller's membership is `active` (D-110). A deleted event
 *   stays in it for DELETED_EVENT_WINDOW_DAYS for its Admin and its Guests, with `deletedAt` set,
 *   and leaves it at deletion for a Photographer (D-185). No order is promised; the app groups
 *   them by `eventTiming` and sorts within each tab.
 * - `joinRequests` holds the caller's own `pending` rows and nobody else's (D-115). Pending
 *   Approval polls this list: an event that moves to `events` opens Event Home, and one that
 *   leaves both lists sends the app back to the Events list.
 * - A blocked or removed membership lists nothing in either.
 */
/**
 * GET /events query parameters (D-213). Omitting `cursor` returns the first page of up to
 * `MAX_EVENTS_PAGE` events together with `joinRequests`.
 */
export const ListEventsRequest = z.strictObject({
  cursor: z.string().min(1).optional(),
});
export type ListEventsRequest = z.infer<typeof ListEventsRequest>;

export const ListEventsResponse = z.object({
  events: z.array(EventListItem),
  joinRequests: z.array(JoinRequest),
  nextCursor: z.string().min(1).nullable().optional(),
});
export type ListEventsResponse = z.infer<typeof ListEventsResponse>;

/**
 * Server coverage for one member in one event (D-155, D-157). `everySubEvent` covers a manual
 * check-in or an exempt Admin or Photographer role. `subEventIds` names the member's recorded
 * venue check-ins in this event. Evidence held only on a phone does not count here.
 */
export const VerificationState = z.object({
  everySubEvent: z.boolean(),
  subEventIds: z.array(z.uuid()).max(MAX_SUB_EVENTS),
});
export type VerificationState = z.infer<typeof VerificationState>;

/**
 * GET /events/{eventId}. The event as GET /events lists it, read for one event by the Event shell
 * through `useEvent(id)`, which every tab shares (D-118). The request has no body.
 *
 * - `role` is the caller's own, and the shell picks its tabs and landing tab from it.
 * - `cover` is presigned only after the membership check passes (root invariant 3).
 * - A caller whose membership is not `active` gets 403 `not_member`: pending, removed, blocked or
 *   never a member. The app tells a pending caller apart by the event's id in GET /events'
 *   `joinRequests`, and sends them to Pending Approval instead (D-118).
 * - An unknown event is 404 `not_found`. So is a deleted one, except to its Admin and its active
 *   Guests for DELETED_EVENT_WINDOW_DAYS after `deletedAt`, who get the event with `deletedAt` set
 *   (D-184, D-185). A Photographer gets 404 from the moment of deletion, and from day 15 so does
 *   everyone.
 * - `verification` is the caller's state, computed by the server. `everySubEvent` covers a manual
 *   check-in or an exempt role, Admin or Photographer. `subEventIds` names only this caller's
 *   check-ins in this event (D-155).
 * - `dnpActivatedAt` is `membership.dnp_activated_at` for this caller in this event: a timestamp
 *   when Do Not Publish is active, or null when it is off (D-129, D-174, D-183). `GET
 *   /events/{eventId}` always returns a timestamp or null; the field is optional for Events-list
 *   seeds and cached responses that predate S-29.
 * - `verification` is optional for Events-list seeds and cached responses that predate S-15. Its
 *   absence leaves the upload gate to pre-flight, so it has no default (D-155).
 */
export const GetEventResponse = z.object({
  event: EventSummary,
  verification: VerificationState.optional(),
  dnpActivatedAt: Timestamp.nullable().optional(),
});
export type GetEventResponse = z.infer<typeof GetEventResponse>;

/**
 * POST /events/{eventId}/do-not-publish, for any active member of the event, with no request body
 * (spec §4.11, D-56, D-87, D-129, D-183).
 *
 * Calls `activate_dnp` in one transaction: requires at least one `accepted` reference for the
 * caller in this event, sets `membership.dnp_activated_at` when null, and enqueues one
 * `reprocess` job for this event. Repeating the call when Do Not Publish is already active
 * returns 200 with the existing `dnpActivatedAt` and enqueues no second job. Archived events permit
 * activation.
 *
 * Refusals, in order:
 * - 401 `no_session` when unauthenticated.
 * - 400 `invalid_request` for a path id that is not a uuid.
 * - 404 `not_found` for an unknown or soft-deleted event.
 * - 403 `not_member` for a non-active member (pending, removed, blocked, or never joined).
 * - 409 `no_accepted_reference` when the caller has no `accepted` reference in this event.
 */
export const ActivateDoNotPublishResponse = z.object({
  dnpActivatedAt: Timestamp,
});
export type ActivateDoNotPublishResponse = z.infer<typeof ActivateDoNotPublishResponse>;

/**
 * POST /events/{eventId}/cover-upload, for the event's Admin only. The request has no body.
 *
 * The app PUTs the JPEG to `uploadUrl` with `Content-Type: image/jpeg` within 15 minutes
 * (arch §3), then sends `uploadId` to PUT /events/{eventId}/cover. The API builds the object key
 * from the path's event and `uploadId`, so the app never sees or sends a key (root invariant 12).
 */
export const CreateCoverUploadResponse = z.object({
  uploadId: z.uuid(),
  uploadUrl: z.url({ protocol: /^https$/ }),
});
export type CreateCoverUploadResponse = z.infer<typeof CreateCoverUploadResponse>;

/**
 * PUT /events/{eventId}/cover, for the event's Admin only. The API HEADs the object first and
 * answers 409 `upload_missing` when it is not in R2. A repeat with the same `uploadId` sets the
 * same cover again.
 */
export const SetEventCoverRequest = z.object({
  uploadId: z.uuid(),
});
export type SetEventCoverRequest = z.infer<typeof SetEventCoverRequest>;

/**
 * PUT /events/{eventId}/cover. The cover presigned for the Admin who uploaded it. `coverStatus`
 * reports whether `cover_process` is still blurring detected faces (`processing`) or has finished
 * (`ready`); invite previews and event reads show the cover only once `cover_process` finishes
 * (D-213).
 */
export const SetEventCoverResponse = z.object({
  cover: PresignedImage,
  coverStatus: z.enum(['processing', 'ready']).optional(),
});
export type SetEventCoverResponse = z.infer<typeof SetEventCoverResponse>;

/**
 * POST /events/{eventId}/delete, for the event's Admin only, with no request body (spec §4.21,
 * D-185). One update filtered on `deleted_at is null` sets `deleted_at`.
 *
 * - `deletedAt` is the time set. A repeat answers the time already set and changes nothing.
 * - An archived event can be deleted. Deletion mid-event is allowed (spec §5.6).
 * - The app sends it only with a connection and never queues it. S-27 sends the Album Lifecycle
 *   push from it.
 *
 * Refusals, in order: 401 `no_session`; 400 `invalid_request` for a path id that is not a uuid;
 * 404 `not_found` for an unknown event or one already outside the window; 403 `not_member` for a
 * caller who is not active; 403 `wrong_role` for an active Guest or Photographer.
 */
export const DeleteEventResponse = z.object({
  deletedAt: Timestamp,
});
export type DeleteEventResponse = z.infer<typeof DeleteEventResponse>;

/**
 * POST /events/{eventId}/archive, for the event's Admin only, with no request body (spec §4.21,
 * D-185). One update filtered on `deleted_at is null` sets `archived_at`.
 *
 * - `archivedAt` is the time set. A repeat answers the time already set and changes nothing.
 * - Archive is final: no endpoint clears `archived_at`. It leaves `album_open` as it is, so an
 *   archived event takes uploads while its album is open (D-122).
 * - A deleted event answers 404 `not_found`, inside the window too.
 * - The app sends it only with a connection and never queues it. S-27 sends the Album Lifecycle
 *   push from it.
 *
 * Refusals as for POST /events/{eventId}/delete.
 */
export const ArchiveEventResponse = z.object({
  archivedAt: Timestamp,
});
export type ArchiveEventResponse = z.infer<typeof ArchiveEventResponse>;

export type EventTiming = 'upcoming' | 'active' | 'past';

/**
 * Which Events tab an event goes in at `now` (D-110). Upcoming before the span starts, Active
 * from the start until the end, gaps between sub-events included, Past from the end. An
 * archived or deleted event is Past whatever its span (D-185). The bounds match the sub-event
 * status table in spec §4.3: the start is inside, the end is not.
 */
export function eventTiming(
  event: Pick<EventSummary, 'startsAt' | 'endsAt' | 'archivedAt' | 'deletedAt'>,
  now: Date,
): EventTiming {
  if (event.archivedAt !== null || event.deletedAt !== null) return 'past';
  const at = now.getTime();
  if (at < Date.parse(event.startsAt)) return 'upcoming';
  if (at < Date.parse(event.endsAt)) return 'active';
  return 'past';
}
