// Entry point for the Supabase/Postgres RLS and SQL integration suites (D-73, D-164, D-197, D-213).
// Split by domain under tests/integration/rls/ so every suite runs under pnpm --filter api test:rls
// and scripts/verify.mjs rls while keeping each domain file manageable.
import { describe, expect, it as jestIt, jest } from '@jest/globals';

import { registerChangeRlsTests } from './rls/changes';
import { registerCoreRlsTests } from './rls/core';
import { registerEventRlsTests } from './rls/events';
import {
  AUTH_CONCURRENCY,
  createEventHarness,
  createRlsHarness,
  limitAuthRequests,
  projectFromEnv,
  SETTINGS,
} from './rls/harness';
import { registerInviteRlsTests } from './rls/invites';
import { registerLiveRlsTests } from './rls/live';
import { registerMediaRlsTests } from './rls/media';
import { registerMediaCountRlsTests } from './rls/media-count';
import { registerPrivacyRlsTests } from './rls/privacy';
import { registerS41HardeningRlsTests } from './rls/s41-hardening';
import { registerScheduleRlsTests } from './rls/schedule';

jest.setTimeout(30_000);

jestIt('bounds a 51-account Auth burst and releases slots after a failed request', async () => {
  const limited = limitAuthRequests();
  let active = 0;
  let peak = 0;
  const failure = new Error('fixture request failed');
  const results = await Promise.allSettled(
    Array.from({ length: 51 }, (_, index) =>
      limited(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await Promise.resolve();
        active -= 1;
        if (index === 0) throw failure;
        return index;
      }),
    ),
  );
  expect(peak).toBe(AUTH_CONCURRENCY);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(50);
  expect(results[0]).toEqual({ status: 'rejected', reason: failure });
  await expect(limited(() => Promise.resolve('next request'))).resolves.toBe('next request');
});

const project = projectFromEnv();
const required = process.env.REQUIRE_SUPABASE === '1';

if (project === null) {
  if (required) {
    jestIt('has the dev project settings it needs', () => {
      throw new Error(`Set ${SETTINGS.join(', ')} for the dev project in the root .env`);
    });
  } else {
    jestIt.skip('needs the dev project; run pnpm --filter api test:rls', () => undefined);
  }
} else {
  const harness = createRlsHarness(project);
  registerCoreRlsTests(harness);

  describe('event, venue, sub_event and membership in the dev project', () => {
    const eventHarness = createEventHarness(harness);
    registerEventRlsTests(eventHarness);
    registerInviteRlsTests(eventHarness);
    registerScheduleRlsTests(eventHarness);
    registerMediaRlsTests(eventHarness);
    registerPrivacyRlsTests(eventHarness);
    registerS41HardeningRlsTests(eventHarness);
    registerChangeRlsTests(eventHarness);
    registerMediaCountRlsTests(eventHarness);
    registerLiveRlsTests(eventHarness);
  });
}
