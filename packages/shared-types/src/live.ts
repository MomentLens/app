import { z } from 'zod';

/**
 * Every message the API sends on GET /events/{eventId}/live, the live connection a phone holds for
 * an open event (D-192, D-223). The phone sends nothing on it. The event is the one in the path, and
 * the API reads the caller's membership to pick what they hear, so no message names an event or a
 * topic.
 *
 * | type | when | the app |
 * |---|---|---|
 * | `changes` | a photo entered the album, left it or got a new version | asks GET /events/{eventId}/changes, unless it already holds `changeNumber` |
 * | `event` | the event's own row changed, such as the album opening or closing (D-161) | refetches the event and, for the Admin, the album status |
 * | `catch_up` | the API may have missed changes | does both |
 *
 * `changeNumber` is the event's number, `ListChangesResponse`'s `changeNumber`. A Photographer gets
 * `changes` for their own photos only (D-08), and the event-wide number in it (D-216).
 *
 * `longestWaitMs` is the longest time, in milliseconds, the phone may wait before it asks. The phone
 * waits a random part of it, so one photo does not make every phone in a large event ask at once.
 * It grows with the connections open in the event, and 0 means ask at once. It is the same for
 * everyone who hears the message, so it says nothing about the viewer (D-227).
 *
 * The objects are strict, so a photo id, an uploader, a key or a face cannot join a message without
 * failing the API's tests. A Do Not Publish subject and every other Guest get the same message (root
 * invariants 3 and 4).
 *
 * The app parses with `safeParse` and treats a message that fails as `catch_up`, so a build from
 * before a new type still brings itself up to date.
 */
export const LiveMessage = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('changes'),
    changeNumber: z.int().positive(),
    longestWaitMs: z.int().nonnegative(),
  }),
  z.strictObject({ type: z.literal('event') }),
  z.strictObject({ type: z.literal('catch_up') }),
]);
export type LiveMessage = z.infer<typeof LiveMessage>;

/**
 * The WebSocket close codes the API uses on an open live connection. 4000 to 4999 is the range the
 * protocol leaves to applications, and the last three digits follow the HTTP status they resemble.
 *
 * | name | why | the app |
 * |---|---|---|
 * | `tokenExpired` | the access token it connected with ran out | connects again with a fresh token |
 * | `accessChanged` | the member was removed or blocked, or their role changed | refetches the event, which answers `not_member` or the new role, and connects again only if still a member |
 * | `eventDeleted` | the event was deleted | refetches the event and does not connect again (D-185) |
 * | `tooManySockets` | the account opened more connections than it may hold, and this was the oldest | does not connect again until the event is next opened or the app returns to the foreground |
 * | `restarting` | the API is stopping for a deploy | waits a random time, then connects again |
 *
 * Any other code, 1006 included, is a dropped connection: the app connects again with growing waits
 * and then asks the feed what it missed. A refusal comes before the connection opens, as an HTTP
 * 401, 403 or 404 with `ErrorResponse`.
 */
export const LIVE_CLOSE = {
  tokenExpired: 4401,
  accessChanged: 4403,
  eventDeleted: 4404,
  tooManySockets: 4429,
  restarting: 4503,
} as const;
export type LiveCloseCode = (typeof LIVE_CLOSE)[keyof typeof LIVE_CLOSE];
