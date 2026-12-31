import { STATUS_CODES } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

import * as Sentry from '@sentry/node';
import type { Logger } from 'pino';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { z } from 'zod';

import { LIVE_CLOSE } from '@momentlens/shared-types';

import { userFrom } from '../middleware/auth';
import type { Session, VerifySession } from '../middleware/auth';
import { ApiError, errorBody } from '../middleware/errors';
import { requireMember } from '../services/events';
import type { EventStore } from '../services/events';
import { createHub } from './hub';
import type { FindStandings, Place } from './hub';
import type { Listen } from './listen';

// How often each phone is pinged. One that has not answered by the next ping has gone without
// closing, as a phone that lost its network does. The pings also keep nginx from closing a quiet
// connection, which it does after 60 s.
const PING_MS = 30_000;

// How long a stopping API waits for phones to answer the close before it cuts them off.
const CLOSE_WAIT_MS = 2000;

const ROUTE = '/events/:eventId/live';
const PATH = /^\/events\/([^/?]+)\/live\/?(?:\?.*)?$/;

export interface LiveDeps {
  logger: Logger;
  verifyToken: VerifySession;
  events: EventStore;
  findStandings: FindStandings;
  listen: Listen;
}

export interface Live {
  // Refuses new connections, tells every phone the API is restarting, and resolves when all have gone.
  close(): Promise<void>;
}

// Answers a request that will not become a WebSocket, as errorHandler answers any other.
function refuse(socket: Duplex, error: unknown): number {
  const refusal =
    error instanceof ApiError ? error : new ApiError('internal_error', 'Internal error');
  const body = JSON.stringify(errorBody(refusal.code, refusal.message));
  const head = [
    `HTTP/1.1 ${refusal.status} ${STATUS_CODES[refusal.status]}`,
    'Content-Type: application/json; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Cache-Control: no-store',
    'Connection: close',
    ...(refusal.status === 401 ? ['WWW-Authenticate: Bearer'] : []),
  ];
  socket.once('finish', () => socket.destroy());
  socket.end(`${head.join('\r\n')}\r\n\r\n${body}`);
  return refusal.status;
}

// GET /events/{eventId}/live, the WebSocket a phone holds for an open event (D-192, D-223). It is on
// the API's own port and outside Express, which never sees an upgrade, so the checks requireAuth and
// a controller make for any other route are made here.
//
// A human reads this check before it merges (root AGENTS.md): who may connect is requireMember, and
// what they hear is the hub's, from the role that check returned. Nothing the phone sends decides
// either.
export function attachLive(
  server: Server,
  { logger, verifyToken, events, findStandings, listen }: LiveDeps,
  { pingMs = PING_MS, closeWaitMs = CLOSE_WAIT_MS }: { pingMs?: number; closeWaitMs?: number } = {},
): Live {
  const hub = createHub({ logger, findStandings });
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, maxPayload: 1024 });
  const sockets = new Set<WebSocket>();
  let stopping = false;

  const stopListening = listen({
    onNotice: (notice) => hub.receive(notice),
    onListening: () => void hub.recheck(),
  });

  function opened(ws: WebSocket, place: Place, session: Session) {
    sockets.add(ws);
    let answered = true;
    const ping = setInterval(() => {
      if (!answered) {
        ws.terminate();
        return;
      }
      answered = false;
      ws.ping();
    }, pingMs);
    // The token is checked once, so the connection may not outlive it.
    const expiry = setTimeout(
      () => place.close(LIVE_CLOSE.tokenExpired),
      session.expiresAt - Date.now(),
    );
    ws.on('pong', () => {
      answered = true;
    });
    // The phone has nothing to say here, so whoever sends something is not the app.
    ws.on('message', () => ws.terminate());
    // A `close` follows every error.
    ws.on('error', () => undefined);
    ws.on('close', () => {
      clearInterval(ping);
      clearTimeout(expiry);
      sockets.delete(ws);
      place.leave();
    });
    place.open(ws);
  }

  // Returns the status for the log, or null when the phone left before it got one.
  async function accept(req: IncomingMessage, socket: Duplex, head: Buffer) {
    let place: Place | undefined;
    try {
      const eventId = PATH.exec(req.url ?? '')?.[1];
      if (eventId === undefined) throw new ApiError('not_found', 'No such live route');
      const session = await userFrom(verifyToken, req.headers.authorization);
      if (session === null) {
        throw new ApiError('no_session', 'Missing, invalid or expired access token');
      }
      if (!z.uuid().safeParse(eventId).success) {
        throw new ApiError('invalid_request', 'eventId is not a uuid');
      }
      // Lower case, as Postgres writes ids in a notice. In another case the phone would connect, and
      // then hear nothing and never be closed.
      const member = { eventId: eventId.toLowerCase(), userId: session.id.toLowerCase() };
      place = hub.join(member);
      await place.check(() => requireMember(events, member.eventId, member.userId));
      if (stopping) {
        socket.destroy();
        return null;
      }
      let ws: WebSocket | undefined;
      // ws calls back at once, or not at all: it answers a bad handshake 400 itself, and drops a
      // phone that has gone.
      wss.handleUpgrade(req, socket, head, (accepted) => {
        ws = accepted;
      });
      if (ws === undefined) return socket.destroyed ? null : 400;
      opened(ws, place, session);
      place = undefined;
      return 101;
    } catch (error) {
      if (!(error instanceof ApiError)) {
        logger.error({ err: error, method: req.method, route: ROUTE }, 'request failed');
        Sentry.captureException(error);
      }
      return refuse(socket, error);
    } finally {
      // Set only when no connection opened.
      place?.leave();
    }
  }

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const start = performance.now();
    socket.on('error', () => socket.destroy());
    if (stopping) {
      socket.destroy();
      return;
    }
    void accept(req, socket, head).then((status) => {
      // The line requestLog writes for every other route.
      logger.info(
        {
          method: req.method,
          route: PATH.test(req.url ?? '') ? ROUTE : 'none',
          status,
          ms: Math.round((performance.now() - start) * 10) / 10,
          ...(status === null ? { aborted: true } : {}),
        },
        'request',
      );
    });
  });

  return {
    async close() {
      stopping = true;
      stopListening();
      logger.info({ open: sockets.size }, 'closing live connections');
      hub.closeAll(LIVE_CLOSE.restarting);
      const deadline = performance.now() + closeWaitMs;
      while (sockets.size > 0 && performance.now() < deadline) await sleep(20);
      for (const ws of sockets) ws.terminate();
    },
  };
}
