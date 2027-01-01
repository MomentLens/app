import type { Request, RequestHandler, Response } from 'express';

import { authenticatedUser } from './auth';
import { ApiError } from './errors';

// In-memory sliding-window rate limits (backlog #6, Q8, D-213 amending D-115).
//
// - Failed invite lookups count per IP, so guessing codes is slow and 1,500 guests opening a valid
//   invite over a venue's Wi-Fi do not count. Past the limit every lookup from that address waits,
//   valid ones included, because only the lookup itself can tell them apart.
// - Authenticated writes count per account (req.user.id), never per IP, so one guest on shared
//   venue Wi-Fi cannot lock out other guests or the Admin.
export interface RateLimiter {
  failedInviteLookup: RequestHandler;
  createEvent: RequestHandler;
  joinEvent: RequestHandler;
  referenceUpload: RequestHandler;
  blurRegionWrite: RequestHandler;
}

interface WindowRule {
  max: number;
  windowMs: number;
}

const MAX_KEYS_PER_BUCKET = 10_000;

class SlidingWindowBucket {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly rules: readonly WindowRule[],
    private readonly now: () => number,
  ) {}

  private maxWindowMs(): number {
    let max = 0;
    for (const rule of this.rules) {
      if (rule.windowMs > max) max = rule.windowMs;
    }
    return max;
  }

  private prune(key: string, current: number): number[] {
    const existing = this.hits.get(key);
    if (existing === undefined) return [];
    const cutoff = current - this.maxWindowMs();
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      this.hits.delete(key);
    } else if (kept.length !== existing.length) {
      this.hits.set(key, kept);
    }
    return kept;
  }

  private evictIfFull(current: number): void {
    if (this.hits.size < MAX_KEYS_PER_BUCKET) return;
    const cutoff = current - this.maxWindowMs();
    for (const [k, timestamps] of this.hits) {
      if (timestamps.length === 0 || (timestamps[timestamps.length - 1] ?? 0) <= cutoff) {
        this.hits.delete(k);
      }
      if (this.hits.size < MAX_KEYS_PER_BUCKET) return;
    }
    // Still full under a random-IP flood: evict the oldest key (Map preserves insertion order).
    const oldest = this.hits.keys().next().value;
    if (oldest !== undefined) this.hits.delete(oldest);
  }

  // Returns null when within every window, or the integer Retry-After seconds (>= 1) when over.
  retryAfterSeconds(key: string): number | null {
    const current = this.now();
    const timestamps = this.prune(key, current);
    let waitMs = 0;
    for (const rule of this.rules) {
      const cutoff = current - rule.windowMs;
      const inWindow = timestamps.filter((ts) => ts > cutoff);
      if (inWindow.length >= rule.max) {
        const oldest = inWindow[0] ?? current;
        const remaining = oldest + rule.windowMs - current;
        if (remaining > waitMs) waitMs = remaining;
      }
    }
    return waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : null;
  }

  // How many hits the longest window holds.
  used(key: string): number {
    return this.prune(key, this.now()).length;
  }

  record(key: string): void {
    const current = this.now();
    const timestamps = this.prune(key, current);
    if (timestamps.length === 0) {
      this.evictIfFull(current);
    }
    timestamps.push(current);
    this.hits.set(key, timestamps);
  }
}

// How many requests each key has in the middle of being answered.
class InFlight {
  private readonly counts = new Map<string, number>();

  count(key: string): number {
    return this.counts.get(key) ?? 0;
  }

  // Holds a place until the response has gone or the caller has hung up.
  hold(key: string, res: Response): void {
    this.counts.set(key, this.count(key) + 1);
    res.once('close', () => {
      const left = this.count(key) - 1;
      if (left > 0) this.counts.set(key, left);
      else this.counts.delete(key);
    });
  }
}

function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

function perAccountLimiter(
  rules: readonly WindowRule[],
  now: () => number,
  message: string,
): RequestHandler {
  const bucket = new SlidingWindowBucket(rules, now);
  return (req, _res, next) => {
    const { id } = authenticatedUser(req);
    const retryAfter = bucket.retryAfterSeconds(id);
    if (retryAfter !== null) {
      next(new ApiError('rate_limited', message, { retryAfterSeconds: retryAfter }));
      return;
    }
    bucket.record(id);
    next();
  };
}

// Counts the events an account made and nothing else: a body the contract refuses makes none, and
// neither does the app's retry of a request whose answer was lost, which has the same requestId
// (D-110). It runs after the body is read.
function createEventLimiter(rule: WindowRule, now: () => number, message: string): RequestHandler {
  const made = new SlidingWindowBucket([rule], now);
  const requests = new SlidingWindowBucket([{ max: 1, windowMs: rule.windowMs }], now);
  const inFlight = new InFlight();
  return (req, res, next) => {
    const { id } = authenticatedUser(req);
    const { requestId } = (req.body ?? {}) as { requestId?: unknown };
    const request = typeof requestId === 'string' ? `${id}:${requestId.toLowerCase()}` : null;
    if (request !== null && requests.retryAfterSeconds(request) !== null) {
      next();
      return;
    }
    const retryAfter =
      made.retryAfterSeconds(id) ?? (made.used(id) + inFlight.count(id) >= rule.max ? 1 : null);
    if (retryAfter !== null) {
      next(new ApiError('rate_limited', message, { retryAfterSeconds: retryAfter }));
      return;
    }
    inFlight.hold(id, res);
    res.once('close', () => {
      // A caller who hung up before the answer may still have made an event, so that one counts.
      if (res.writableFinished && res.statusCode !== 201) return;
      made.record(id);
      if (request !== null) requests.record(request);
    });
    next();
  };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// From one address. A lookup takes milliseconds, so a venue's guests never have this many under way.
const MAX_LOOKUPS_AT_ONCE = 40;

export function createRateLimiter(options: { now?: () => number } = {}): RateLimiter {
  const now = options.now ?? (() => Date.now());
  const failedInviteBucket = new SlidingWindowBucket([{ max: 60, windowMs: MINUTE }], now);
  const lookups = new InFlight();

  const failedInviteLookup: RequestHandler = (req, res, next) => {
    const ip = clientIp(req);
    // A failure counts only once it is known, so without a cap on lookups under way a caller could
    // send thousands of guesses at once and have each one answered.
    const retryAfter =
      failedInviteBucket.retryAfterSeconds(ip) ??
      (lookups.count(ip) >= MAX_LOOKUPS_AT_ONCE ? 1 : null);
    if (retryAfter !== null) {
      next(
        new ApiError('rate_limited', 'Too many failed invite lookups', {
          retryAfterSeconds: retryAfter,
        }),
      );
      return;
    }
    lookups.hold(ip, res);
    res.once('finish', () => {
      if (res.statusCode === 404 || res.statusCode === 400) {
        failedInviteBucket.record(ip);
      }
    });
    next();
  };

  return {
    failedInviteLookup,
    createEvent: createEventLimiter(
      { max: 5, windowMs: HOUR },
      now,
      'Too many events created; try again later',
    ),
    joinEvent: perAccountLimiter(
      [
        { max: 5, windowMs: MINUTE },
        { max: 50, windowMs: DAY },
      ],
      now,
      'Too many join attempts; try again later',
    ),
    referenceUpload: perAccountLimiter(
      [{ max: 15, windowMs: HOUR }],
      now,
      'Too many reference photo uploads; try again later',
    ),
    blurRegionWrite: perAccountLimiter(
      [{ max: 60, windowMs: MINUTE }],
      now,
      'Too many blur region updates; try again later',
    ),
  };
}

const passThrough: RequestHandler = (_req, _res, next) => next();

// No-op limiter for unit/integration tests that reuse one running app across many test cases.
export const unlimitedRateLimiter: RateLimiter = {
  failedInviteLookup: passThrough,
  createEvent: passThrough,
  joinEvent: passThrough,
  referenceUpload: passThrough,
  blurRegionWrite: passThrough,
};
