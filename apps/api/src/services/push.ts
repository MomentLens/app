import type { Logger } from 'pino';
import { z } from 'zod';

import { DELETED_EVENT_WINDOW_DAYS } from '@momentlens/shared-types';
import type { InviteLookup, PushChannel, PushData, PushKind } from '@momentlens/shared-types';

import type { Sql } from '../db/sql';

// Every push the API sends goes through this file, after the write that caused it has committed
// (arch:push_token, D-186). A send is best effort: nothing here throws, a failure is logged, and
// nothing is retried, so a crash or an Expo outage between a commit and its send loses that push.
//
// Expo's push service takes at most 100 messages a request and answers one ticket per message, in
// order. A ticket of DeviceNotRegistered means the app was uninstalled or its token replaced, so
// the row is deleted. Receipts, which Expo reports later and which can also say
// DeviceNotRegistered, are not read: a token that only a receipt would catch stays until the
// phone's next registration moves or replaces it.
export const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_BATCH_SIZE = 100;
const EXPO_TIMEOUT_MS = 10_000;

// One phone of one account, with that account's two switches from Settings (spec §4.16).
export interface PushRecipient {
  userId: string;
  token: string;
  notifyApproval: boolean;
  notifyAlbum: boolean;
}

export interface PushEvent {
  name: string;
  deleted: boolean;
}

// Every read and write the sender makes. It decides nothing: the notifier below drops the actor,
// a switched-off channel and a deleted event, the delete's own push excepted.
export interface PushStore {
  // Null when no event has this id. A soft-deleted event comes back with deleted set.
  event(eventId: string): Promise<PushEvent | null>;
  // The event an invite belongs to, revoked or not. join_event returns no event id, and an
  // invite's event never changes, so the lookup after the commit finds the event it joined.
  eventForInvite(lookup: InviteLookup): Promise<string | null>;
  fullName(userId: string): Promise<string | null>;
  // Every token held by these accounts.
  recipients(userIds: string[]): Promise<PushRecipient[]>;
  // Every token held by the event's active Admin.
  admins(eventId: string): Promise<PushRecipient[]>;
  // Every token held by the event's active members, every role unless photographers is false.
  activeMembers(eventId: string, options?: { photographers?: boolean }): Promise<PushRecipient[]>;
  deleteTokens(tokens: string[]): Promise<void>;
}

const RecipientRow = z
  .object({
    user_id: z.uuid(),
    expo_push_token: z.string(),
    notify_approval: z.boolean(),
    notify_album: z.boolean(),
  })
  .transform((row): PushRecipient => ({
    userId: row.user_id,
    token: row.expo_push_token,
    notifyApproval: row.notify_approval,
    notifyAlbum: row.notify_album,
  }));
const Recipients = z.array(RecipientRow);

export function createPushStore(sql: Sql): PushStore {
  return {
    async event(eventId) {
      const [row] = await sql`
        select name, deleted_at is not null as deleted from public.event where id = ${eventId}`;
      return row === undefined
        ? null
        : z.object({ name: z.string(), deleted: z.boolean() }).parse(row);
    },

    async eventForInvite(lookup) {
      const [row] =
        'token' in lookup
          ? await sql`select event_id from public.invite where token = ${lookup.token}`
          : await sql`select event_id from public.invite where shortcode = ${lookup.code}`;
      return row === undefined ? null : z.object({ event_id: z.uuid() }).parse(row).event_id;
    },

    async fullName(userId) {
      const [row] = await sql`select full_name from public.profile where user_id = ${userId}`;
      return row === undefined ? null : z.object({ full_name: z.string() }).parse(row).full_name;
    },

    async recipients(userIds) {
      if (userIds.length === 0) return [];
      return Recipients.parse(
        await sql`
          select t.user_id, t.expo_push_token, p.notify_approval, p.notify_album
          from public.push_token t
          join public.profile p on p.user_id = t.user_id
          where t.user_id = any(${userIds}::uuid[])`,
      );
    },

    async admins(eventId) {
      return Recipients.parse(
        await sql`
          select t.user_id, t.expo_push_token, p.notify_approval, p.notify_album
          from public.membership m
          join public.push_token t on t.user_id = m.user_id
          join public.profile p on p.user_id = m.user_id
          where m.event_id = ${eventId} and m.role = 'admin' and m.status = 'active'`,
      );
    },

    async activeMembers(eventId, { photographers = true } = {}) {
      return Recipients.parse(
        await sql`
          select t.user_id, t.expo_push_token, p.notify_approval, p.notify_album
          from public.membership m
          join public.push_token t on t.user_id = m.user_id
          join public.profile p on p.user_id = m.user_id
          where m.event_id = ${eventId} and m.status = 'active'
            and (${photographers}::boolean or m.role <> 'photographer')`,
      );
    },

    async deleteTokens(tokens) {
      if (tokens.length === 0) return;
      await sql`delete from public.push_token where expo_push_token = any(${tokens}::text[])`;
    },
  };
}

// Which switch, and which Android channel, each kind belongs to. The two channels are the only two
// (spec §4.16), and the app creates both before it registers a token.
const CHANNEL: Record<PushKind, PushChannel> = {
  join_requested: 'approval_alerts',
  request_approved: 'approval_alerts',
  request_rejected: 'approval_alerts',
  album_opened: 'album_lifecycle',
  album_closed: 'album_lifecycle',
  event_archived: 'album_lifecycle',
  event_deleted: 'album_lifecycle',
};

// What the notification shows. It names the event, and the Admin's alert also names the
// requester (D-186). Expo and FCM see this text.
function copy(kind: PushKind, eventName: string, requester: string | null) {
  switch (kind) {
    case 'join_requested':
      return {
        title: 'New join request',
        body: `${requester ?? 'Someone'} asked to join ${eventName}`,
      };
    case 'request_approved':
      return { title: "You're in", body: `${eventName} approved your request` };
    case 'request_rejected':
      return { title: 'Request declined', body: `${eventName} declined your request` };
    case 'album_opened':
      return { title: 'Album open', body: eventName };
    case 'album_closed':
      return { title: 'Album closed', body: eventName };
    case 'event_archived':
      return { title: 'Event archived', body: eventName };
    case 'event_deleted':
      return {
        title: 'Event deleted',
        body: `${eventName}. You have ${DELETED_EVENT_WINDOW_DAYS} days to save its photos.`,
      };
  }
}

// What a send site calls. Every method resolves, never rejects, so a caller fires it with `void`
// after its write commits and answers the request without waiting for Expo.
export interface Notifier {
  // A pending request was made or remade through this invite: alert the event's Admin.
  joinRequested(lookup: InviteLookup, requesterId: string): Promise<void>;
  // The Admin approved or rejected these requests, or a switch to auto approval admitted them.
  requestsDecided(
    eventId: string,
    actorId: string,
    outcome: 'approved' | 'rejected',
    userIds: string[],
  ): Promise<void>;
  // The Admin changed album_open. Only a write that changed it calls this.
  albumChanged(eventId: string, actorId: string, open: boolean): Promise<void>;
  // The Admin archived the event. Only a write that set archived_at calls this.
  eventArchived(eventId: string, actorId: string): Promise<void>;
  // The Admin deleted the event. Only a write that set deleted_at calls this. A Photographer gets
  // nothing, because every endpoint answers a Photographer 404 once the event is deleted (D-185).
  eventDeleted(eventId: string, actorId: string): Promise<void>;
}

export interface NotifierDeps {
  store: PushStore;
  logger: Logger;
  fetch?: typeof fetch;
}

const Tickets = z.object({
  data: z.array(
    z.object({
      status: z.enum(['ok', 'error']),
      message: z.string().nullish(),
      details: z.object({ error: z.string().nullish() }).loose().nullish(),
    }),
  ),
});

export function createNotifier({ store, logger, fetch: send = fetch }: NotifierDeps): Notifier {
  // One Expo request per 100 messages, in turn. A failed batch is logged and the rest still go.
  async function deliver(messages: ExpoMessage[]): Promise<void> {
    for (let i = 0; i < messages.length; i += EXPO_BATCH_SIZE) {
      const batch = messages.slice(i, i + EXPO_BATCH_SIZE);
      try {
        const response = await send(EXPO_PUSH_URL, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(EXPO_TIMEOUT_MS),
        });
        if (!response.ok) {
          logger.warn(
            { status: response.status, count: batch.length },
            'Expo refused a push batch',
          );
          continue;
        }
        const parsed = Tickets.safeParse(await response.json());
        if (!parsed.success || parsed.data.data.length !== batch.length) {
          logger.warn(
            { count: batch.length },
            'Expo answered a push batch with unreadable tickets',
          );
          continue;
        }
        const dead: string[] = [];
        parsed.data.data.forEach((ticket, j) => {
          if (ticket.status === 'ok') return;
          const error = ticket.details?.error;
          if (error === 'DeviceNotRegistered') {
            dead.push(batch[j]?.to ?? '');
          } else {
            logger.warn({ error, message: ticket.message }, 'Expo refused a push');
          }
        });
        await store.deleteTokens(dead.filter((t) => t !== ''));
      } catch (error) {
        logger.warn({ err: error, count: batch.length }, 'A push batch failed');
      }
    }
  }

  // The one place every push is built: the actor dropped, the channel's switch read per account,
  // a deleted event refused, and each message carrying its own recipient's id. event_deleted is the
  // one kind a deleted event sends: its send site runs after the delete commits, so the event it
  // reads is always deleted.
  async function push(
    eventId: string,
    actorId: string | null,
    kind: PushKind,
    load: () => Promise<PushRecipient[]>,
    requester: string | null = null,
  ): Promise<void> {
    try {
      const event = await store.event(eventId);
      if (event === null || (event.deleted && kind !== 'event_deleted')) return;
      const channel = CHANNEL[kind];
      const recipients = (await load()).filter(
        (r) =>
          r.userId !== actorId &&
          (channel === 'approval_alerts' ? r.notifyApproval : r.notifyAlbum),
      );
      if (recipients.length === 0) return;
      const text = copy(kind, event.name, requester);
      await deliver(
        recipients.map((r) => ({
          to: r.token,
          ...text,
          data: { kind, eventId, userId: r.userId } satisfies PushData,
          channelId: channel,
          sound: 'default',
          priority: 'high',
        })),
      );
    } catch (error) {
      logger.warn({ err: error, kind, eventId }, 'A push was not sent');
    }
  }

  return {
    async joinRequested(lookup, requesterId) {
      try {
        const eventId = await store.eventForInvite(lookup);
        if (eventId === null) return;
        const requester = await store.fullName(requesterId);
        await push(eventId, requesterId, 'join_requested', () => store.admins(eventId), requester);
      } catch (error) {
        logger.warn({ err: error }, 'A join request push was not sent');
      }
    },

    async requestsDecided(eventId, actorId, outcome, userIds) {
      if (userIds.length === 0) return;
      const kind = outcome === 'approved' ? 'request_approved' : 'request_rejected';
      await push(eventId, actorId, kind, () => store.recipients(userIds));
    },

    async albumChanged(eventId, actorId, open) {
      await push(eventId, actorId, open ? 'album_opened' : 'album_closed', () =>
        store.activeMembers(eventId),
      );
    },

    async eventArchived(eventId, actorId) {
      await push(eventId, actorId, 'event_archived', () => store.activeMembers(eventId));
    },

    async eventDeleted(eventId, actorId) {
      await push(eventId, actorId, 'event_deleted', () =>
        store.activeMembers(eventId, { photographers: false }),
      );
    },
  };
}

// The same notifier, with a way to wait for the sends it has started. No request waits for its push,
// so a stopping API has to (server.ts).
export function trackSends(notifier: Notifier): {
  notifier: Notifier;
  settled: () => Promise<void>;
} {
  const running = new Set<Promise<void>>();
  const track = (send: Promise<void>): Promise<void> => {
    running.add(send);
    void send.finally(() => running.delete(send));
    return send;
  };
  return {
    notifier: {
      joinRequested: (...args) => track(notifier.joinRequested(...args)),
      requestsDecided: (...args) => track(notifier.requestsDecided(...args)),
      albumChanged: (...args) => track(notifier.albumChanged(...args)),
      eventArchived: (...args) => track(notifier.eventArchived(...args)),
      eventDeleted: (...args) => track(notifier.eventDeleted(...args)),
    },
    settled: async () => {
      await Promise.all(running);
    },
  };
}

interface ExpoMessage {
  to: string;
  title: string;
  body: string;
  data: PushData;
  channelId: PushChannel;
  sound: 'default';
  priority: 'high';
}

// A notifier that sends nothing, for tests that do not check pushes.
export const silentNotifier: Notifier = {
  joinRequested: () => Promise.resolve(),
  requestsDecided: () => Promise.resolve(),
  albumChanged: () => Promise.resolve(),
  eventArchived: () => Promise.resolve(),
  eventDeleted: () => Promise.resolve(),
};
