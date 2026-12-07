import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkServerReady,
  findLeftoverSmokeEvents,
  guestEmailFor,
  isSmokeEventName,
  smokeEventPayload,
} from './setup.mjs';

test('isSmokeEventName matches only E2E Smoke events', () => {
  assert.equal(isSmokeEventName('E2E Smoke 2026-12-07T15:40:00'), true);
  assert.equal(isSmokeEventName('Bench album 1'), false);
  assert.equal(isSmokeEventName(null), false);
});

test('findLeftoverSmokeEvents skips already deleted events and non-smoke events', () => {
  const leftovers = findLeftoverSmokeEvents([
    { id: '1', name: 'E2E Smoke 2026-12-07T10:00:00', deletedAt: null },
    { id: '2', name: 'E2E Smoke 2026-12-07T09:00:00', deletedAt: '2026-12-07T09:30:00Z' },
    { id: '3', name: 'Bench album 1', deletedAt: null },
  ]);
  assert.deepEqual(
    leftovers.map((e) => e.id),
    ['1'],
  );
});

test('guestEmailFor isolates Android and iOS e2e Guests', () => {
  assert.equal(guestEmailFor('android'), 'e2e-guest-android@momentlens.me');
  assert.equal(guestEmailFor('ios'), 'e2e-guest-ios@momentlens.me');
  assert.throws(() => guestEmailFor('web'), /android or ios/);
});

test('checkServerReady rejects 503 with the D-190 stable-stack guard', async () => {
  await assert.rejects(
    checkServerReady('https://api.momentlens.me', async () => ({ status: 503 })),
    /503.*D-190/,
  );
  await assert.doesNotReject(
    checkServerReady('https://api.momentlens.me', async () => ({ status: 200 })),
  );
});

test('smokeEventPayload creates one live 24h sub-event with auto approval', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const payload = smokeEventPayload('E2E Smoke 2026-12-07T12:00:00', now);
  assert.equal(payload.approvalMode, 'auto');
  assert.equal(payload.subEvents.length, 1);
  assert.equal(payload.subEvents[0].startsAt, '2026-12-07T11:00:00.000Z');
  assert.equal(payload.subEvents[0].endsAt, '2026-12-08T12:00:00.000Z');
});
