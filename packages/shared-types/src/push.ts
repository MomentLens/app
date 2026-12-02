import { z } from 'zod';

import { Timestamp } from './event';

/**
 * The longest Expo push token `push_token` stores. The table's check uses the same bound and
 * pattern, and the two have to agree, because a stored token this schema rejects fails every send
 * to that account.
 */
export const EXPO_PUSH_TOKEN_MAX = 255;

/**
 * An Expo push token as `getExpoPushTokenAsync` returns it, `ExponentPushToken[...]` or
 * `ExpoPushToken[...]` (D-186).
 */
export const ExpoPushToken = z
  .string()
  .max(EXPO_PUSH_TOKEN_MAX)
  .regex(/^Expo(nent)?PushToken\[[^\]]+\]$/);
export type ExpoPushToken = z.infer<typeof ExpoPushToken>;

/**
 * PUT /profiles/me/push-token, for any signed-in caller (arch:push_token, D-186). The app sends
 * it at sign-in and on every launch, on Android only, since iOS registers no token in the demo.
 * The API upserts on the token, so a token another account held moves to the caller. The answer
 * never says whether it moved, and nothing reads or returns another account's row.
 */
export const RegisterPushTokenRequest = z.strictObject({
  token: ExpoPushToken,
});
export type RegisterPushTokenRequest = z.infer<typeof RegisterPushTokenRequest>;

/** PUT /profiles/me/push-token. A 200 every time, `updatedAt` being the stored registration time. */
export const RegisterPushTokenResponse = z.object({
  updatedAt: Timestamp,
});
export type RegisterPushTokenResponse = z.infer<typeof RegisterPushTokenResponse>;

/**
 * DELETE /profiles/me/push-token, sent by the app before it signs out (D-186). The body names the
 * token, because one account can hold a token on each of several phones. The API deletes the row
 * only when the caller holds it.
 */
export const DeletePushTokenRequest = z.strictObject({
  token: ExpoPushToken,
});
export type DeletePushTokenRequest = z.infer<typeof DeletePushTokenRequest>;

/**
 * DELETE /profiles/me/push-token. A 200 either way. `deleted` is false when the caller held no row
 * for the token, which covers a repeat, a token nobody holds and one another account now holds,
 * so the answer reveals nothing about other accounts. The app signs out whatever this says.
 */
export const DeletePushTokenResponse = z.object({
  deleted: z.boolean(),
});
export type DeletePushTokenResponse = z.infer<typeof DeletePushTokenResponse>;

/**
 * The two Android notification channels, and the only two (spec §4.16). The app creates both
 * before it registers a token, and the API names one as each message's `channelId`. A message
 * that names a channel the phone does not have is dropped on Android 8 and later, so these ids
 * never change.
 */
export const PushChannel = z.enum(['approval_alerts', 'album_lifecycle']);
export type PushChannel = z.infer<typeof PushChannel>;

/**
 * Why a push was sent, and so where its tap goes (spec §2.5.10, D-186).
 *
 * | kind | channel | recipient | tap opens |
 * |---|---|---|---|
 * | `join_requested` | approval_alerts | the event's Admin | Manage, Pending Approvals |
 * | `request_approved` | approval_alerts | the approved person | the event's landing tab |
 * | `request_rejected` | approval_alerts | the rejected person | Events |
 * | `album_opened`, `album_closed`, `event_archived` | album_lifecycle | every active member but the Admin who acted | Home, or My Media for a Photographer |
 * | `event_deleted` | album_lifecycle | every active Guest, and an Admin who did not act | Home |
 *
 * A switch to auto approval sends `request_approved` to each person it admitted. Blocking a
 * pending request sends nothing (D-186). A Photographer gets no `event_deleted`, because every
 * endpoint answers a Photographer 404 once the event is deleted (D-185).
 */
export const PushKind = z.enum([
  'join_requested',
  'request_approved',
  'request_rejected',
  'album_opened',
  'album_closed',
  'event_archived',
  'event_deleted',
]);
export type PushKind = z.infer<typeof PushKind>;

/**
 * The `data` object of every push the API sends. The visible title and body name the event, and
 * for `join_requested` also the requester (D-186); they are not part of this contract.
 *
 * `userId` is the recipient's. The app ignores a tap whose `userId` is not the signed-in account,
 * because a phone signed out with no connection can still hold the old account's token (D-186).
 * The app parses this with `safeParse` and ignores a tap that fails, so a push from a later build
 * with a new kind opens the app without routing it.
 */
export const PushData = z.object({
  kind: PushKind,
  eventId: z.uuid(),
  userId: z.uuid(),
});
export type PushData = z.infer<typeof PushData>;
