import type { RequestHandler } from 'express';
import type { Logger } from 'pino';

// One line per request, once its response has closed: p50 and p95 per route come from these. It
// logs the route's pattern, never the path, because a path holds ids and an unmatched one holds
// whatever the caller typed. The caller is not named.
export function requestLog(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const start = performance.now();
    res.once('close', () => {
      const route = req.route as { path: string } | undefined;
      logger.info(
        {
          method: req.method,
          route: route?.path ?? 'none',
          status: res.statusCode,
          ms: Math.round((performance.now() - start) * 10) / 10,
          // The caller hung up first, so the status is not one it saw.
          ...(res.writableFinished ? {} : { aborted: true }),
        },
        'request',
      );
    });
    next();
  };
}
