#!/usr/bin/env node
// Prepares a fresh event and runs the Maestro smoke flow (e2e/smoke.yaml) against the dev
// server, checking the platform's e2e Guest in via the API (D-157, D-198) and deleting the event
// afterwards. Leftover E2E Smoke events for the same platform are cleaned up before starting,
// so Android and iOS runs can execute concurrently without interfering with each other.
//
//   SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform android
//   SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform ios
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

import { createApi } from '../bench/lib/api.mjs';

const execFileAsync = promisify(execFile);

const HERE = dirname(fileURLToPath(import.meta.url));
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SMOKE_PREFIX = 'E2E Smoke ';
const APP_ID = 'me.momentlens.app.test';
const ADMIN_EMAIL = 'e2e-admin@momentlens.me';
const PRIVACY_POLICY_VERSION = 1;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function assertPlatform(platform) {
  if (platform !== 'android' && platform !== 'ios') {
    throw new Error(`--platform must be android or ios (got ${platform})`);
  }
}

export function smokePrefixFor(platform) {
  assertPlatform(platform);
  return `${SMOKE_PREFIX}${platform} `;
}

export function isSmokeEventName(name, platform) {
  if (typeof name !== 'string') return false;
  if (!name.startsWith(SMOKE_PREFIX)) return false;
  if (platform === undefined) return true;
  // Names from before the per-platform prefix ("E2E Smoke 2026-...") belong to no live run of
  // either platform, so either platform's cleanup deletes them.
  return name.startsWith(smokePrefixFor(platform)) || /^\d/.test(name.slice(SMOKE_PREFIX.length));
}

export function findLeftoverSmokeEvents(events, platform) {
  return (events ?? []).filter((e) => !e.deletedAt && isSmokeEventName(e.name, platform));
}

export function guestEmailFor(platform) {
  assertPlatform(platform);
  return platform === 'android' ? 'e2e-guest-android@momentlens.me' : 'e2e-guest-ios@momentlens.me';
}

export function parseAdbDevices(stdout) {
  const serials = [];
  for (const raw of String(stdout ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const [serial, state] = line.split(/\s+/);
    if (serial && state === 'device') serials.push(serial);
  }
  return serials;
}

export function parseBootedIosSimulators(jsonText) {
  const parsed = JSON.parse(String(jsonText ?? '{}'));
  const udids = [];
  for (const runtimeDevices of Object.values(parsed.devices ?? {})) {
    if (!Array.isArray(runtimeDevices)) continue;
    for (const dev of runtimeDevices) {
      if (dev?.state === 'Booted' && typeof dev.udid === 'string') {
        udids.push(dev.udid);
      }
    }
  }
  return udids;
}

async function resolveDevice(platform, explicitDevice) {
  if (explicitDevice) return explicitDevice;
  if (platform === 'android') {
    const { stdout } = await execFileAsync('adb', ['devices']);
    const devices = parseAdbDevices(stdout);
    if (devices.length === 0) {
      throw new Error('No connected Android device found; connect one or pass --device <serial>.');
    }
    if (devices.length > 1) {
      throw new Error(
        `Multiple Android devices connected (${devices.join(', ')}); pass --device <serial>.`,
      );
    }
    return devices[0];
  }
  const { stdout } = await execFileAsync('xcrun', ['simctl', 'list', 'devices', 'booted', '-j']);
  const devices = parseBootedIosSimulators(stdout);
  if (devices.length === 0) {
    throw new Error('No booted iOS simulator found; boot one or pass --device <udid>.');
  }
  if (devices.length > 1) {
    throw new Error(
      `Multiple booted iOS simulators found (${devices.join(', ')}); pass --device <udid>.`,
    );
  }
  return devices[0];
}

export function smokeEventPayload(name, now = Date.now()) {
  const startsAt = now - HOUR;
  const endsAt = now + DAY;
  return {
    requestId: randomUUID(),
    name,
    type: 'wedding',
    approvalMode: 'auto',
    venues: [{ name: 'E2E Hall', lat: 31.5204, lng: 74.3587 }],
    subEvents: [
      {
        name: 'E2E Ceremony',
        startsAt: new Date(startsAt).toISOString(),
        endsAt: new Date(endsAt).toISOString(),
        venueIndex: 0,
        verificationRadiusM: 200,
      },
    ],
  };
}

// Checks /health once, without retrying, so a server that is down stops the run at once.
export async function checkServerReady(baseUrl, fetchImpl = fetch) {
  const root = baseUrl.replace(/\/+$/, '');
  const res = await fetchImpl(`${root}/health`);
  if (res.status !== 200) {
    throw new Error(`GET /health answered ${res.status}; expected 200 from the dev server.`);
  }
}

function hostKey(baseUrl) {
  return new URL(baseUrl).host.replace(':', '_');
}

function statePath(baseUrl) {
  return join(HERE, '.state', `${hostKey(baseUrl)}.json`);
}

function platformStatePath(baseUrl, platform) {
  return join(HERE, '.state', `${hostKey(baseUrl)}-${platform}.json`);
}

// Creates the shared password file exclusively ('wx') so concurrent runs agree on one password.
async function loadOrCreateSharedState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  await mkdir(dirname(file), { recursive: true });
  const initial = { password: randomBytes(18).toString('base64url') };
  try {
    await writeFile(file, `${JSON.stringify(initial, null, 2)}\n`, {
      flag: 'wx',
      mode: 0o600,
    });
    return initial;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return JSON.parse(await readFile(file, 'utf8'));
  }
}

async function saveStateAtomic(file, state) {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

async function deleteSmokeEvents(api, token, platform) {
  const list = api.expect(await api.call('GET', '/events', { token }), [200], 'GET /events');
  const leftovers = findLeftoverSmokeEvents(list.events, platform);
  for (const ev of leftovers) {
    api.expect(
      await api.call('POST', `/events/${ev.id}/delete`, { token }),
      [200],
      `Delete leftover ${ev.name}`,
    );
    console.log(`Deleted leftover smoke event ${ev.name} (${ev.id})`);
  }
}

async function deleteEventSafe(api, token, eventId, name) {
  try {
    const res = await api.call('POST', `/events/${eventId}/delete`, { token });
    if (res.status === 200 || res.status === 404) {
      console.log(`Cleaned up smoke event ${name} (${eventId})`);
    } else {
      console.error(`Warning: failed to delete ${name} (${eventId}): status ${res.status}`);
    }
  } catch (error) {
    console.error(`Warning: failed to delete ${name} (${eventId}): ${error.message}`);
  }
}

async function adbShell(device, ...command) {
  const { stdout } = await execFileAsync('adb', ['-s', device, 'shell', ...command]);
  return stdout.trim();
}

// Turns Android's autofill service off and returns what puts it back. With it on, Google's saved
// password for the app can replace the one Maestro typed, and the sign-in fails. The phone's own
// service is written to `file` first, so when a run is killed the next one still restores it.
export async function pauseAutofill(device, file, shell = adbShell) {
  let service;
  try {
    ({ service } = JSON.parse(await readFile(file, 'utf8')));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    service = await shell(device, 'settings', 'get', 'secure', 'autofill_service');
    // Android prints `null` for a phone with no autofill service, which needs no change.
    if (service === '' || service === 'null') return async () => {};
    await saveStateAtomic(file, { service });
  }
  const restore = async () => {
    await shell(device, 'settings', 'put', 'secure', 'autofill_service', service);
    await rm(file, { force: true });
  };
  try {
    await shell(device, 'settings', 'put', 'secure', 'autofill_service', 'null');
  } catch (error) {
    await restore().catch(() => {});
    throw error;
  }
  return restore;
}

function runMaestro({ device, env }) {
  return new Promise((resolve, reject) => {
    const args = [];
    if (device) args.push('--device', device);
    args.push('test');
    for (const [k, v] of Object.entries(env)) {
      args.push('-e', `${k}=${v}`);
    }
    args.push(join(HERE, 'smoke.yaml'));

    const child = spawn('maestro', args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`maestro test exited with ${code ?? signal}`));
    });
  });
}

async function main() {
  const { values: args } = parseArgs({
    options: {
      platform: { type: 'string' },
      'base-url': { type: 'string', default: 'https://api.momentlens.me' },
      device: { type: 'string' },
      'cleanup-only': { type: 'boolean', default: false },
    },
  });

  if (args.platform !== 'android' && args.platform !== 'ios') {
    throw new Error('Pass --platform android or --platform ios.');
  }
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  if (!publishableKey) {
    throw new Error('Set SUPABASE_PUBLISHABLE_KEY, from apps/mobile/.env.');
  }

  const baseUrl = args['base-url'].replace(/\/+$/, '');
  await checkServerReady(baseUrl);
  const api = createApi({ baseUrl, publishableKey });

  const device = args['cleanup-only']
    ? args.device
    : await resolveDevice(args.platform, args.device);

  const sharedFile = statePath(baseUrl);
  const state = await loadOrCreateSharedState(sharedFile);
  const guestEmail = guestEmailFor(args.platform);

  const admin = await api.account(ADMIN_EMAIL, state.password, 'E2E Admin');
  const guest = await api.account(
    guestEmail,
    state.password,
    args.platform === 'android' ? 'E2E Guest Android' : 'E2E Guest iOS',
  );
  api.expect(
    await api.call('POST', '/profiles/me/consent', {
      token: guest.token,
      body: { policyVersion: PRIVACY_POLICY_VERSION },
    }),
    [200, 201],
    'Accept consent for e2e Guest',
  );

  await saveStateAtomic(platformStatePath(baseUrl, args.platform), {
    admin: { email: ADMIN_EMAIL, userId: admin.userId },
    guest: { email: guestEmail, userId: guest.userId },
  });

  await deleteSmokeEvents(api, admin.token, args.platform);
  if (args['cleanup-only']) return;

  const eventName = `${smokePrefixFor(args.platform)}${new Date().toISOString().slice(0, 19)}`;
  const created = api.expect(
    await api.call('POST', '/events', {
      token: admin.token,
      body: smokeEventPayload(eventName),
    }),
    [201, 200],
    'POST /events',
  );
  const eventId = created.event.id;
  console.log(`Created ${eventName} (${eventId})`);

  let stopPolling = false;
  let checkedIn = false;
  let restoreAutofill = async () => {};
  const cleanup = async () => {
    try {
      await restoreAutofill();
    } catch (error) {
      console.error(
        `Warning: autofill is still off on ${device}; the next run turns it on: ${error.message}`,
      );
    }
    await deleteEventSafe(api, admin.token, eventId, eventName);
  };
  const onSignal = (sig) => {
    stopPolling = true;
    void cleanup().finally(() => {
      console.error(`Interrupted by ${sig}`);
      process.exit(130);
    });
  };
  process.on('SIGINT', () => onSignal('SIGINT'));
  process.on('SIGTERM', () => onSignal('SIGTERM'));

  try {
    api.expect(
      await api.call('PUT', `/events/${eventId}/album`, {
        token: admin.token,
        body: { open: true },
      }),
      [200],
      'PUT album',
    );
    const invites = api.expect(
      await api.call('GET', `/events/${eventId}/invites`, { token: admin.token }),
      [200],
      'GET invites',
    );
    const guestInvite = invites.invites.find((i) => i.role === 'guest');
    if (!guestInvite?.code) {
      throw new Error(`No Guest invite short code returned for ${eventId}`);
    }

    const poller = (async () => {
      while (!stopPolling && !checkedIn) {
        try {
          const res = await api.call('GET', `/events/${eventId}/attendees?role=guest`, {
            token: admin.token,
          });
          if (res.status === 200) {
            const me = res.body.attendees?.find((a) => a.userId === guest.userId);
            if (me) {
              const verify = await api.call(
                'POST',
                `/events/${eventId}/attendees/${guest.userId}/force-verify`,
                { token: admin.token, body: { expectedVersion: me.accessVersion } },
              );
              if (verify.status === 200) {
                checkedIn = true;
                console.log(`Checked in ${guestEmail} for ${eventName}`);
                return;
              }
            }
          }
        } catch {
          // Retry until the smoke run ends or the Guest checks in.
        }
        await sleep(500);
      }
    })();

    try {
      if (args.platform === 'android') {
        restoreAutofill = await pauseAutofill(
          device,
          join(HERE, '.state', `autofill-${device.replace(/[^\w.-]/g, '_')}.json`),
        );
      }
      await runMaestro({
        device,
        env: {
          APP_ID,
          EMAIL: guestEmail,
          PASSWORD: state.password,
          INVITE_CODE: guestInvite.code,
          EVENT_NAME: eventName,
          SKIP_CAPTURE: args.platform === 'ios' ? 'true' : 'false',
        },
      });
    } finally {
      stopPolling = true;
      await poller;
    }
  } finally {
    stopPolling = true;
    await cleanup();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.message ?? error);
    process.exit(1);
  });
}
