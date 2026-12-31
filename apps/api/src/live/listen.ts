import type { Logger } from 'pino';
import { z } from 'zod';

import { MembershipRole } from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import type { FindStandings } from './hub';

// The channel three triggers notify (supabase/migrations/20261231210419_s66_live_notify.sql). Every
// API process listens, so each one hears every change, whichever process or worker made it.
export const LIVE_CHANNEL = 'momentlens_live';

// How long to wait before the first LISTEN is tried again.
const RETRY_MS = 1000;

// What the triggers send. The ids choose connections here and never reach a phone.
const LiveNotice = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('media'),
    eventId: z.uuid(),
    uploaderId: z.uuid(),
    changeNumber: z.int().positive(),
  }),
  z.object({ kind: z.literal('event'), eventId: z.uuid(), deleted: z.boolean() }),
  z.object({ kind: z.literal('membership'), eventId: z.uuid(), userId: z.uuid() }),
]);
export type LiveNotice = z.infer<typeof LiveNotice>;

export interface LiveHandlers {
  onNotice: (notice: LiveNotice) => void;
  // The API listens from now on. Whatever committed before this may have gone by unheard, because
  // Postgres keeps no notice for a listener that was away.
  onListening: () => void;
}

// Starts listening, and returns what stops it.
export type Listen = (handlers: LiveHandlers) => () => void;

// LISTEN on a connection of its own, which postgres.js opens beside the pool and never closes for
// being idle. When that connection drops, postgres.js opens another and listens again. It does not
// do that for a first LISTEN that fails, as when the API starts before Postgres, so this does.
export function createListener(
  sql: Sql,
  logger: Logger,
  { retryMs = RETRY_MS }: { retryMs?: number } = {},
): Listen {
  return ({ onNotice, onListening }) => {
    let stopped = false;
    let retry: NodeJS.Timeout | undefined;

    function hear(payload: string) {
      if (stopped) return;
      let notice: LiveNotice;
      try {
        notice = LiveNotice.parse(JSON.parse(payload));
      } catch (error) {
        // A kind from a newer migration, or a test's marker on a shared database.
        logger.warn({ err: error }, 'live notice not understood');
        return;
      }
      onNotice(notice);
    }

    function start() {
      sql
        .listen(LIVE_CHANNEL, hear, () => {
          if (stopped) return;
          logger.info('listening for live notices');
          onListening();
        })
        .catch((error: unknown) => {
          if (stopped) return;
          logger.error({ err: error }, 'could not listen for live notices, trying again');
          retry = setTimeout(start, retryMs);
        });
    }
    start();

    // The connection itself closes with the pool, in sql.end().
    return () => {
      stopped = true;
      clearTimeout(retry);
    };
  };
}

const StandingRow = z.object({
  standing: z.union([MembershipRole, z.literal('not_member'), z.literal('event_deleted')]),
});

// The rule of requireActiveMember, for many members in one statement: a deleted event first, then a
// membership that is active (services/events.ts).
export function createFindStandings(sql: Sql): FindStandings {
  return async (members) => {
    const rows = await sql`
      select case
          when e.id is null or e.deleted_at is not null then 'event_deleted'
          when m.status = 'active' then m.role::text
          else 'not_member'
        end as standing
      from unnest(
        ${members.map((member) => member.eventId)}::uuid[],
        ${members.map((member) => member.userId)}::uuid[]
      ) with ordinality as asked (event_id, user_id, place)
      left join public.event e on e.id = asked.event_id
      left join public.membership m on m.event_id = asked.event_id and m.user_id = asked.user_id
      order by asked.place`;
    return z
      .array(StandingRow)
      .length(members.length)
      .parse(rows)
      .map((row) => row.standing);
  };
}
