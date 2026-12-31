import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener, Server } from 'node:http';

import type { Logger } from 'pino';

// How long a client may take to send its headers, and its whole request. Bodies are small JSON
// (root invariant 5), so only a stalled or hostile client takes longer. Node checks open
// connections on an interval, 30 s by default, so a limit is enforced up to one interval late.
const LIMITS = {
  headersTimeout: 10_000,
  requestTimeout: 15_000,
  connectionsCheckingInterval: 5000,
};

// How long a stopping API waits for the requests and pushes it has started. Every dependency has a
// shorter deadline, and systemd kills the process only after 90 s.
export const STOP_TIMEOUT_MS = 15_000;

export function createApiServer(app: RequestListener, limits: Partial<typeof LIMITS> = {}): Server {
  return createServer({ ...LIMITS, ...limits }, app);
}

// Stops taking connections, waits for the requests already running, then runs `cleanup`. Resolves
// to true when all of it finished, and to false at the deadline, when the caller exits anyway.
// Without it a deploy cuts off every request in progress, a completed upload's answer among them.
// `closeLive` ends the live connections, which `close` would otherwise wait for until the deadline.
export async function stopServer(
  server: Server,
  cleanup: () => Promise<unknown>,
  {
    logger,
    closeLive = () => Promise.resolve(),
    timeoutMs = STOP_TIMEOUT_MS,
  }: { logger: Logger; closeLive?: () => Promise<void>; timeoutMs?: number },
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  const finished = (async () => {
    const closed = once(server, 'close');
    const liveClosed = closeLive();
    // Also closes the connections with no request running.
    server.close();
    // A connection whose request ends later stays open for reuse and would hold the close back.
    const idle = setInterval(() => server.closeIdleConnections(), 100);
    try {
      await liveClosed;
      await closed;
    } finally {
      clearInterval(idle);
    }
    await cleanup();
    return true;
  })().catch((error: unknown) => {
    logger.error({ err: error }, 'API cleanup failed');
    return true;
  });
  try {
    return await Promise.race([finished, deadline]);
  } finally {
    clearTimeout(timer);
  }
}
