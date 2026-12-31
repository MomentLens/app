import { z } from 'zod';

import { MAX_CHANGES } from '@momentlens/shared-types';
import type {
  ListChangesRequest,
  ListChangesResponse,
  MembershipRole,
} from '@momentlens/shared-types';

import type { Sql } from '../db/sql';
import { MediaRpcRow, SectionCountRpcRow, toAlbumItem, toMediaRow, toSectionCount } from './album';
import type { MediaRow } from './album';
import { requireReadableMember } from './events';
import type { EventStore } from './events';

// viewerId is the caller from the session, and role is that caller's own membership role. Neither
// is ever a value from the request: together they decide whose photos the answer holds (D-08).
export interface ChangeQuery {
  viewerId: string;
  role: MembershipRole;
  since: number | null;
  limit: number;
}

export type ChangeResult = Omit<ListChangesResponse, 'changed'> & { changed: MediaRow[] };

export interface ChangeStore {
  since(eventId: string, query: ChangeQuery): Promise<ChangeResult>;
}

const ListChangesRpcResult = z.object({
  change_number: z.int().nonnegative(),
  reset: z.boolean(),
  changed: z.array(MediaRpcRow),
  removed: z.array(z.uuid()),
  section_counts: z.array(SectionCountRpcRow).nullable(),
});

export function createChangeStore(sql: Sql): ChangeStore {
  return {
    async since(eventId, query) {
      const [row] = await sql`
        select public.list_changes_kept(
          p_event_id => ${eventId},
          p_viewer_id => ${query.viewerId},
          p_role => ${query.role},
          p_since => ${query.since},
          p_limit => ${query.limit}
        ) as result`;
      const parsed = ListChangesRpcResult.parse(row?.result);
      return {
        changeNumber: parsed.change_number,
        reset: parsed.reset,
        changed: parsed.changed.map(toMediaRow),
        removed: parsed.removed,
        sectionCounts: parsed.section_counts?.map(toSectionCount) ?? null,
      };
    },
  };
}

export async function listChanges(
  events: EventStore,
  store: ChangeStore,
  eventId: string,
  userId: string,
  request: ListChangesRequest,
): Promise<ListChangesResponse> {
  // The album's own check, so a deleted event's Admin and Guests keep the feed for the 14 days they
  // keep the album (D-185). list_changes checks no membership. Unlike the album it lets a
  // Photographer in, and answers them with their own photos only (D-216).
  const role = await requireReadableMember(events, eventId, userId);
  const result = await store.since(eventId, {
    viewerId: userId,
    role,
    since: request.since ?? null,
    limit: MAX_CHANGES,
  });
  return { ...result, changed: result.changed.map(toAlbumItem) };
}
