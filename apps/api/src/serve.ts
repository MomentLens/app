import type { Logger } from 'pino';

import { STOP_TIMEOUT_MS } from './server';

// Bun.serve in place of server.ts's node:http. Bun has one limit, on a connection where nothing
// moves, where Node has one for the headers and one for the whole request.
const IDLE_TIMEOUT_S = 15;

export function serve(
  fetch: (request: Request) => Response | Promise<Response>,
  { port, host, logger }: { port: number; host: string; logger: Logger },
) {
  const server = Bun.serve({ port, hostname: host, idleTimeout: IDLE_TIMEOUT_S, fetch });
  logger.info({ host, port }, 'API listening');
  return {
    // Takes no new connection, waits for the requests already running, then cleans up. False at
    // the deadline, as stopServer.
    async stop(cleanup: () => Promise<unknown>): Promise<boolean> {
      const finished = (async () => {
        await server.stop();
        await cleanup();
        return true;
      })().catch((error: unknown) => {
        logger.error({ err: error }, 'API cleanup failed');
        return true;
      });
      return Promise.race([finished, Bun.sleep(STOP_TIMEOUT_MS).then(() => false)]);
    },
  };
}
