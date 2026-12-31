import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';

import { ErrorResponse } from '@momentlens/shared-types';
import type { ErrorCode } from '@momentlens/shared-types';

// Handbook §5.3's table, code to status. A code added to ErrorCode fails typecheck here until it
// has a status, so the API cannot send a code without one.
const STATUS: Record<ErrorCode, number> = {
  invalid_request: 400,
  no_session: 401,
  not_member: 403,
  wrong_role: 403,
  not_uploader: 403,
  not_drawer: 403,
  blocked: 403,
  consent_required: 403,
  not_found: 404,
  duplicate: 409,
  album_closed: 409,
  unverified: 409,
  upload_missing: 409,
  last_sub_event: 409,
  sub_event_has_media: 409,
  sub_event_missing: 409,
  membership_changed: 409,
  invite_changed: 409,
  venue_qr_changed: 409,
  no_accepted_reference: 409,
  last_accepted_reference: 409,
  event_full: 422,
  too_many_unfinished: 422,
  too_many_references: 422,
  too_many_sub_events: 422,
  event_too_long: 422,
  file_too_large: 422,
  rate_limited: 429,
  internal_error: 500,
};

// An answer the API chose to give. Throw it, or pass it to next(), from any handler. The status
// comes from the code, so the two cannot disagree. `message` goes to the body for logs and is
// never shown to a user as it stands.
//
// `status` is also what Sentry's error handler reads, and it reports only 500 and above, so a
// 4xx ApiError never reaches Sentry.
export class ApiError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(code: ErrorCode, message: string, options?: { retryAfterSeconds?: number }) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = STATUS[code];
    this.retryAfterSeconds = options?.retryAfterSeconds;
  }
}

export function errorBody(code: ErrorCode, message: string): ErrorResponse {
  return ErrorResponse.parse({ error: { code, message } });
}

// Rejects malformed percent-encoded paths (such as /%ff or /events/%ff) with 400 invalid_request
// before routing or Sentry ever sees them (backlog #29, D-213).
export const malformedUriCheck: RequestHandler = (req, _res, next) => {
  try {
    decodeURIComponent(req.path);
    next();
  } catch {
    next(new ApiError('invalid_request', 'Malformed request URI'));
  }
};

// Converts any URIError raised during Express param decoding into a 400 ApiError before
// Sentry.setupExpressErrorHandler runs, so bad percent-escapes never report as 500s (D-213).
export const uriErrorConverter: ErrorRequestHandler = (err: unknown, _req, _res, next) => {
  if (err instanceof URIError) {
    next(new ApiError('invalid_request', 'Malformed request URI'));
    return;
  }
  next(err);
};

// After every route, so a path nothing matched gets the one error body instead of Express's HTML.
export const notFound: RequestHandler = (req, _res, next) => {
  next(new ApiError('not_found', `No route for ${req.method} ${req.path}`));
};

// The last middleware. It writes every error response the API sends (Handbook §5.3). Anything
// that is not an ApiError is a 500 whose body names no cause: the cause goes to the log here and
// to Sentry, whose handler runs just before this one.
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (err: unknown, req, res, next) => {
    // Express's own handler closes a connection whose response had already started.
    if (res.headersSent) {
      next(err);
      return;
    }
    if (err instanceof ApiError) {
      if (err.status === 401) {
        // A 401 must name the scheme it wants (RFC 9110 §15.5.2).
        res.set('WWW-Authenticate', 'Bearer');
      }
      if (err.status === 429 && err.retryAfterSeconds !== undefined) {
        res.set('Retry-After', String(err.retryAfterSeconds));
      }
      res.status(err.status).json(errorBody(err.code, err.message));
      return;
    }
    logger.error({ err, method: req.method, path: req.path }, 'request failed');
    res.status(500).json(errorBody('internal_error', 'Internal error'));
  };
}
