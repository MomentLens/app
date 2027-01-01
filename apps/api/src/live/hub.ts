import type { Logger } from 'pino';

import { LIVE_CLOSE } from '@momentlens/shared-types';
import type { LiveCloseCode, LiveMessage, MembershipRole } from '@momentlens/shared-types';

import type { LiveNotice } from './listen';

// An account keeps this many connections in each API process. One more closes its oldest.
export const MAX_SOCKETS_PER_ACCOUNT = 10;

// A phone that stops reading leaves its messages in the API's memory. Past this it is cut off.
export const MAX_UNSENT_BYTES = 64 * 1024;

// One photo makes every phone in the event ask the API what changed. Each waits a random part of this
// long for every phone open there, 0.3 s at 150 and 3 s at 1,500, so they do not all ask at once
// (D-227). The limit is the wait at the Guest cap. Connections are counted, not people, and one
// account may hold ten.
export const WAIT_MS_PER_PHONE = 2;
export const MAX_LONGEST_WAIT_MS = 3000;

// How many memberships one statement checks after the API's link to Postgres returns.
const RECHECK_BATCH = 1000;

// The part of a WebSocket the hub uses.
export interface LiveSocket {
  readonly bufferedAmount: number;
  send(message: string): void;
  close(code: number): void;
  terminate(): void;
}

export interface Member {
  eventId: string;
  userId: string;
}

// The role of an active member of a live event, or why there is none.
export type Standing = MembershipRole | 'not_member' | 'event_deleted';

// The standing of each member now, in the order asked.
export type FindStandings = (members: Member[]) => Promise<Standing[]>;

// One phone's place in the hub, from before its membership is read until its connection ends.
export interface Place {
  // Reads the caller's role with `readRole`, and again when a notice says it may have changed
  // meanwhile. Rejects as `readRole` does.
  check(readRole: () => Promise<MembershipRole>): Promise<void>;
  // Starts sending to the phone. Only after `check`.
  open(socket: LiveSocket): void;
  // Closes the phone's connection with a reason, and sends nothing more.
  close(code: LiveCloseCode): void;
  // The connection ended by itself. Safe to call twice.
  leave(): void;
}

export interface Hub {
  join(member: Member): Place;
  receive(notice: LiveNotice): void;
  // Notices may have been missed. Checks every member again and tells the phones to catch up.
  recheck(): Promise<void>;
  closeAll(code: LiveCloseCode): void;
}

interface Connection extends Member {
  // Null until the membership is read. It alone decides which photos the phone hears about.
  role: MembershipRole | null;
  // Null until the connection opens.
  socket: LiveSocket | null;
  // Its membership may have changed since it was read, so it must be read again.
  stale: boolean;
  // Notices from before it opened, sent once it does.
  held: LiveNotice[];
  // Changes may have been missed, so the phone is told to catch up.
  behind: boolean;
}

const EVENT: LiveMessage = { type: 'event' };
const CATCH_UP: LiveMessage = { type: 'catch_up' };

// The open connections of this process, by event, and who hears what (D-192, D-223). The phone names
// no topic: the role read from its membership decides. The Admin and Guests hear of every photo, a
// Photographer of their own only (D-08), and every role hears that the event changed (D-161).
//
// A phone joins before its membership is read. Read first, a removal that commits before the join
// would find nothing to close, and the removed member would stay connected.
export function createHub({
  logger,
  findStandings,
}: {
  logger: Logger;
  findStandings: FindStandings;
}): Hub {
  const byEvent = new Map<string, Set<Connection>>();
  // Open connections only, oldest first.
  const byAccount = new Map<string, Set<Connection>>();
  let recheckRun = 0;

  function add(index: Map<string, Set<Connection>>, key: string, connection: Connection) {
    const found = index.get(key);
    if (found === undefined) index.set(key, new Set([connection]));
    else found.add(connection);
  }

  function remove(index: Map<string, Set<Connection>>, key: string, connection: Connection) {
    const found = index.get(key);
    if (found?.delete(connection) && found.size === 0) index.delete(key);
  }

  function leave(connection: Connection) {
    remove(byEvent, connection.eventId, connection);
    remove(byAccount, connection.userId, connection);
  }

  // Leaves first, so nothing is sent to a connection that is closing.
  function close(connection: Connection, code: LiveCloseCode) {
    leave(connection);
    connection.socket?.close(code);
  }

  function send(connection: Connection, message: LiveMessage) {
    const { socket } = connection;
    if (socket === null) return;
    socket.send(JSON.stringify(message));
    if (socket.bufferedAmount > MAX_UNSENT_BYTES) {
      logger.warn({ unsent: socket.bufferedAmount }, 'live connection cut off: it stopped reading');
      leave(connection);
      // A close would wait behind the messages the phone is not reading.
      socket.terminate();
    }
  }

  // Worked out once for each notice and sent to everyone who hears it, so it never depends on who is
  // listening (root invariant 4). A phone whose membership is still being read does not count.
  function longestWait(eventId: string): number {
    let phones = 0;
    for (const connection of byEvent.get(eventId) ?? [])
      if (connection.socket !== null) phones += 1;
    return Math.min(phones * WAIT_MS_PER_PHONE, MAX_LONGEST_WAIT_MS);
  }

  function tell(connection: Connection, notice: LiveNotice, longestWaitMs: number) {
    if (notice.kind === 'event') {
      send(connection, EVENT);
    } else if (notice.kind === 'media') {
      if (connection.role === 'photographer' && notice.uploaderId !== connection.userId) return;
      send(connection, { type: 'changes', changeNumber: notice.changeNumber, longestWaitMs });
    }
  }

  function open(connection: Connection, socket: LiveSocket) {
    connection.socket = socket;
    // `check` leaves neither behind. Without one of them nobody may hear anything.
    if (connection.role === null || connection.stale) {
      close(connection, LIVE_CLOSE.accessChanged);
      return;
    }
    add(byAccount, connection.userId, connection);
    const own = byAccount.get(connection.userId);
    if (own !== undefined && own.size > MAX_SOCKETS_PER_ACCOUNT) {
      const [oldest] = own;
      if (oldest !== undefined) close(oldest, LIVE_CLOSE.tooManySockets);
    }
    const held = connection.held.splice(0);
    if (connection.behind) {
      connection.behind = false;
      send(connection, CATCH_UP);
    } else if (held.length > 0) {
      const wait = longestWait(connection.eventId);
      for (const notice of held) tell(connection, notice, wait);
    }
  }

  return {
    join(member) {
      const connection: Connection = {
        ...member,
        role: null,
        socket: null,
        stale: false,
        held: [],
        behind: false,
      };
      add(byEvent, member.eventId, connection);
      return {
        async check(readRole) {
          do {
            connection.stale = false;
            connection.role = await readRole();
          } while (connection.stale);
        },
        open: (socket) => open(connection, socket),
        close: (code) => close(connection, code),
        leave: () => leave(connection),
      };
    },

    receive(notice) {
      const wait = notice.kind === 'media' ? longestWait(notice.eventId) : 0;
      // A copy, because closing a connection takes it out of the set.
      for (const connection of [...(byEvent.get(notice.eventId) ?? [])]) {
        if (notice.kind === 'membership' && notice.userId !== connection.userId) continue;
        const accessMoved =
          notice.kind === 'membership' || (notice.kind === 'event' && notice.deleted);
        if (connection.socket === null) {
          if (accessMoved) connection.stale = true;
          else connection.held.push(notice);
        } else if (accessMoved) {
          const { accessChanged, eventDeleted } = LIVE_CLOSE;
          close(connection, notice.kind === 'membership' ? accessChanged : eventDeleted);
        } else if (!connection.behind) {
          tell(connection, notice, wait);
        }
      }
    },

    async recheck() {
      recheckRun += 1;
      const run = recheckRun;
      const opened: Connection[] = [];
      for (const connections of byEvent.values()) {
        for (const connection of connections) {
          connection.behind = true;
          if (connection.socket === null) connection.stale = true;
          else opened.push(connection);
        }
      }
      // Until its check comes back a connection hears nothing: its member may be gone.
      for (let from = 0; from < opened.length; from += RECHECK_BATCH) {
        const batch = opened.slice(from, from + RECHECK_BATCH);
        let standings: Standing[];
        try {
          standings = await findStandings(batch);
        } catch (error) {
          // The link dropped once more, and its return has started another run.
          if (run !== recheckRun) return;
          logger.error({ err: error }, 'live memberships could not be checked again');
          // Nobody stays connected unchecked. The phones come back and are checked one by one.
          for (const connection of opened.slice(from)) close(connection, LIVE_CLOSE.restarting);
          return;
        }
        if (run !== recheckRun) return;
        batch.forEach((connection, i) => {
          // Closed while the check ran.
          if (!byEvent.get(connection.eventId)?.has(connection)) return;
          const standing = standings[i];
          if (standing === 'event_deleted') {
            close(connection, LIVE_CLOSE.eventDeleted);
          } else if (standing !== connection.role) {
            close(connection, LIVE_CLOSE.accessChanged);
          } else {
            connection.behind = false;
            send(connection, CATCH_UP);
          }
        });
      }
    },

    closeAll(code) {
      for (const connections of [...byEvent.values()]) {
        for (const connection of [...connections]) close(connection, code);
      }
    },
  };
}
