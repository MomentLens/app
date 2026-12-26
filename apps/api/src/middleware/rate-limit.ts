import type { Request, RequestHandler } from 'express';

import { authenticatedUser } from './auth';
import { ApiError } from './errors';

// In-memory sliding-window rate limits (backlog #6, Q8, D-213 amending D-115).
//
// - Failed invite lookups count per IP so unauthenticated brute-force scans are throttled while
//   150 guests opening a valid invite over shared venue Wi-Fi never hit the limit.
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

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export function createRateLimiter(options: { now?: () => number } = {}): RateLimiter {
  const now = options.now ?? (() => Date.now());
  const failedInviteBucket = new SlidingWindowBucket([{ max: 10, windowMs: MINUTE }], now);

  const failedInviteLookup: RequestHandler = (req, res, next) => {
    const ip = clientIp(req);
    const retryAfter = failedInviteBucket.retryAfterSeconds(ip);
    if (retryAfter !== null) {
      next(
        new ApiError('rate_limited', 'Too many failed invite lookups', {
          retryAfterSeconds: retryAfter,
        }),
      );
      return;
    }
    res.once('finish', () => {
      if (res.statusCode === 404 || res.statusCode === 400) {
        failedInviteBucket.record(ip);
      }
    });
    next();
  };

  return {
    failedInviteLookup,
    createEvent: perAccountLimiter(
      [{ max: 5, windowMs: HOUR }],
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
