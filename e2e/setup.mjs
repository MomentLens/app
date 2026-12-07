#!/usr/bin/env node
// Prepares a fresh event and runs the Maestro smoke flow (e2e/smoke.yaml) against the dev
// server, checking the platform's e2e Guest in via the API (D-157, D-198) and deleting the event
// afterwards. Any leftover E2E Smoke events from a killed run are cleaned up before starting.
//
//   SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform android
//   SUPABASE_PUBLISHABLE_KEY=... node e2e/setup.mjs --platform ios
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createApi } from '../bench/lib/api.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const SMOKE_PREFIX = 'E2E Smoke ';
const APP_ID = 'me.momentlens.app.test';
const ADMIN_EMAIL = 'e2e-admin@momentlens.me';
const PRIVACY_POLICY_VERSION = 1;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function isSmokeEventName(name) {
  return typeof name === 'string' && name.startsWith(SMOKE_PREFIX);
}

export function findLeftoverSmokeEvents(events) {
  return (events ?? []).filter((e) => !e.deletedAt && isSmokeEventName(e.name));
}

export function guestEmailFor(platform) {
  if (platform === 'android') return 'e2e-guest-android@momentlens.me';
  if (platform === 'ios') return 'e2e-guest-ios@momentlens.me';
  throw new Error(`--platform must be android or ios (got ${platform})`);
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

// Checks /health once without retry-on-5xx so a 503 from the stable stack stops immediately (D-190).
export async function checkServerReady(baseUrl, fetchImpl = fetch) {
  const root = baseUrl.replace(/\/+$/, '');
  const res = await fetchImpl(`${root}/health`);
  if (res.status === 503) {
    throw new Error(
      'Server answered 503 — the stable stack may be running (D-190); smoke runs only against the dev server.',
    );
  }
  if (res.status !== 200) {
    throw new Error(`GET /health answered ${res.status}; expected 200 from the dev server.`);
  }
}

function statePath(baseUrl) {
  return join(HERE, '.state', `${new URL(baseUrl).host.replace(':', '_')}.json`);
}

async function loadState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { password: randomBytes(18).toString('base64url') };
  }
}

async function saveState(file, state) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(`${file}.tmp`, file);
}

async function deleteSmokeEvents(api, token) {
  const list = api.expect(await api.call('GET', '/events', { token }), [200], 'GET /events');
  const leftovers = findLeftoverSmokeEvents(list.events);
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

  const file = statePath(baseUrl);
  const state = await loadState(file);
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

  state.admin = { email: ADMIN_EMAIL, userId: admin.userId };
  state.guests = {
    ...(state.guests ?? {}),
    [args.platform]: { email: guestEmail, userId: guest.userId },
  };
  await saveState(file, state);

  await deleteSmokeEvents(api, admin.token);
  if (args['cleanup-only']) return;

  const eventName = `${SMOKE_PREFIX}${new Date().toISOString().slice(0, 19)}`;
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
  const cleanup = () => deleteEventSafe(api, admin.token, eventId, eventName);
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
      await runMaestro({
        device: args.device,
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
