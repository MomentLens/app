import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  checkServerReady,
  findLeftoverSmokeEvents,
  guestEmailFor,
  isSmokeEventName,
  parseAdbDevices,
  parseBootedIosSimulators,
  pauseAutofill,
  smokeEventPayload,
  smokePrefixFor,
} from './setup.mjs';

test('smokePrefixFor scopes event names per platform', () => {
  assert.equal(smokePrefixFor('android'), 'E2E Smoke android ');
  assert.equal(smokePrefixFor('ios'), 'E2E Smoke ios ');
  assert.throws(() => smokePrefixFor('web'), /android or ios/);
});

test('isSmokeEventName matches only E2E Smoke events and scopes by platform when given', () => {
  assert.equal(isSmokeEventName('E2E Smoke 2026-12-07T15:40:00'), true);
  assert.equal(isSmokeEventName('E2E Smoke android 2026-12-07T15:40:00', 'android'), true);
  assert.equal(isSmokeEventName('E2E Smoke android 2026-12-07T15:40:00', 'ios'), false);
  assert.equal(isSmokeEventName('E2E Smoke ios 2026-12-07T15:40:00', 'ios'), true);
  assert.equal(isSmokeEventName('E2E Smoke ios 2026-12-07T15:40:00', 'android'), false);
  assert.equal(isSmokeEventName('E2E Smoke 2026-12-07T15:40:00', 'android'), true);
  assert.equal(isSmokeEventName('E2E Smoke 2026-12-07T15:40:00', 'ios'), true);
  assert.equal(isSmokeEventName('Bench album 1'), false);
  assert.equal(isSmokeEventName(null), false);
});

test('findLeftoverSmokeEvents skips deleted events, non-smoke events, and other platforms', () => {
  const events = [
    { id: '1', name: 'E2E Smoke android 2026-12-07T10:00:00', deletedAt: null },
    { id: '2', name: 'E2E Smoke ios 2026-12-07T10:00:00', deletedAt: null },
    { id: '3', name: 'E2E Smoke android 2026-12-07T09:00:00', deletedAt: '2026-12-07T09:30:00Z' },
    { id: '4', name: 'Bench album 1', deletedAt: null },
  ];
  assert.deepEqual(
    findLeftoverSmokeEvents(events, 'android').map((e) => e.id),
    ['1'],
  );
  assert.deepEqual(
    findLeftoverSmokeEvents(events, 'ios').map((e) => e.id),
    ['2'],
  );
  assert.deepEqual(
    findLeftoverSmokeEvents(events).map((e) => e.id),
    ['1', '2'],
  );
});

test('guestEmailFor isolates Android and iOS e2e Guests', () => {
  assert.equal(guestEmailFor('android'), 'e2e-guest-android@momentlens.me');
  assert.equal(guestEmailFor('ios'), 'e2e-guest-ios@momentlens.me');
  assert.throws(() => guestEmailFor('web'), /android or ios/);
});

test('parseAdbDevices returns only ready device serials', () => {
  const sample = [
    'List of devices attached',
    '28161FDH300LZD         device usb:1-1 product:cheetah model:Pixel_7_Pro',
    'emulator-5554          offline',
    '12345678               unauthorized',
    '',
  ].join('\n');
  assert.deepEqual(parseAdbDevices(sample), ['28161FDH300LZD']);
});

test('parseBootedIosSimulators returns only Booted simulator UDIDs', () => {
  const sample = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
        { udid: 'EFCDB7FD-BBF6-46BB-A599-24823C5838CF', state: 'Booted', name: 'iPhone 17' },
        { udid: '00000000-0000-0000-0000-000000000000', state: 'Shutdown', name: 'iPhone 16' },
      ],
    },
  });
  assert.deepEqual(parseBootedIosSimulators(sample), ['EFCDB7FD-BBF6-46BB-A599-24823C5838CF']);
});

test('checkServerReady rejects any answer but 200', async () => {
  await assert.rejects(
    checkServerReady('https://api.momentlens.me', async () => ({ status: 503 })),
    /answered 503/,
  );
  await assert.doesNotReject(
    checkServerReady('https://api.momentlens.me', async () => ({ status: 200 })),
  );
});

test('smokeEventPayload creates one live 24h sub-event with auto approval', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const payload = smokeEventPayload('E2E Smoke android 2026-12-07T12:00:00', now);
  assert.equal(payload.approvalMode, 'auto');
  assert.equal(payload.subEvents.length, 1);
  assert.equal(payload.subEvents[0].startsAt, '2026-12-07T11:00:00.000Z');
  assert.equal(payload.subEvents[0].endsAt, '2026-12-08T12:00:00.000Z');
});

const GOOGLE = 'com.google.android.gms/.autofill.service.AutofillService';

// A phone whose one setting is the autofill service.
function phone(service) {
  const state = { service, failPut: null };
  state.shell = async (_device, _settings, verb, _secure, _name, value) => {
    if (verb === 'get') return state.service;
    if (state.failPut === value) throw new Error('adb: device offline');
    state.service = value;
    return '';
  };
  return state;
}
const stateFile = () => join(mkdtempSync(join(tmpdir(), 'autofill-')), 'autofill.json');

test('pauseAutofill turns autofill off and puts the same service back', async () => {
  const p = phone(GOOGLE);
  const file = stateFile();
  const restore = await pauseAutofill('serial', file, p.shell);
  assert.equal(p.service, 'null');
  assert.equal(existsSync(file), true);
  await restore();
  assert.equal(p.service, GOOGLE);
  assert.equal(existsSync(file), false);
});

test('pauseAutofill restores the service a killed run left off', async () => {
  const p = phone('null');
  const file = stateFile();
  writeFileSync(file, JSON.stringify({ service: GOOGLE }));
  await (
    await pauseAutofill('serial', file, p.shell)
  )();
  assert.equal(p.service, GOOGLE);
});

test('pauseAutofill keeps the saved service when the restore fails', async () => {
  const p = phone(GOOGLE);
  const file = stateFile();
  const restore = await pauseAutofill('serial', file, p.shell);
  p.failPut = GOOGLE;
  await assert.rejects(restore(), /offline/);
  assert.equal(existsSync(file), true);
});

test('pauseAutofill changes nothing on a phone with no autofill service', async () => {
  const p = phone('null');
  const file = stateFile();
  await (
    await pauseAutofill('serial', file, p.shell)
  )();
  assert.equal(p.service, 'null');
  assert.equal(existsSync(file), false);
});
