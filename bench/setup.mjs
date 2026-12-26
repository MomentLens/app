#!/usr/bin/env node
// Makes the accounts and events the bench runs use, through the same Auth and API endpoints as the
// app, and records them in bench/.state/<host>.json. Safe to run again: it keeps what the file
// holds and makes only what is missing or used up. README.md, "Setup".
//
//   SUPABASE_PUBLISHABLE_KEY=... node bench/setup.mjs
//
// - bench-admin and bench-guest accounts. The phone's bench app signs in as bench-guest, once, by
//   hand. The password is in the state file, which git ignores; keep it out of chat.
// - "Bench album N": 200 published photos, uploaded by the Admin through pre-flight, R2 and
//   completion (invariant 1), so the worker publishes them as it would any photo. The app runs
//   browse it. Nothing is uploaded to it after setup, so Home shows the same album on every run.
// - "Bench capture N": the Guest's camera target for shutter to album. The Admin checks the Guest
//   in (spec §5.2, D-157), so pre-flight accepts the Guest's photos with no GPS or QR step.
// - "Bench worker N": where worker.mjs uploads its bursts.
//
// Each event has one sub-event that starts an hour before setup makes it and runs 14 days, the
// most spec §4.17 allows (D-88). Home shows the album only once the first sub-event has started,
// and the camera opens only while one is live (my-media-screen.tsx), so a schedule entirely in the
// future, as D-196 words it, would show neither. With one live sub-event, no status changes during
// a run, which is what D-196 asks for. Any event gets the next number once less than 2 days of it
// are left, the album included (with 200 fresh uploads), and capture and worker events also when
// their 2,000-upload cap (spec §4.17) comes within the budget (card revision 4, lib/state.mjs).
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { createApi, pool, uniqueJpeg } from './lib/api.mjs';
import { EVENT_SPAN_MS, replaceReason, statePath } from './lib/state.mjs';

const UPLOADS_PER_EVENT = 2000;
// PRIVACY_POLICY_VERSION in packages/shared-types/src/consent.ts.
const PRIVACY_POLICY_VERSION = 1;
const HOUR = 3600 * 1000;
const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);

const { values: args } = parseArgs({
  options: {
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    photos: { type: 'string', default: '200' },
    'capture-budget': { type: 'string', default: '200' },
    'worker-budget': { type: 'string', default: '200' },
    'new-album': { type: 'boolean', default: false },
  },
});
const albumPhotos = Number(args.photos);
const captureBudget = Number(args['capture-budget']);
const workerBudget = Number(args['worker-budget']);
for (const [name, n] of Object.entries({ albumPhotos, captureBudget, workerBudget }))
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a whole number above 0`);

const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!publishableKey)
  throw new Error('Set SUPABASE_PUBLISHABLE_KEY, from apps/mobile/.env (README.md, "Setup").');
const baseUrl = args['base-url'].replace(/\/+$/, '');
const api = createApi({ baseUrl, publishableKey });

const stateFile = statePath(baseUrl);

async function loadState() {
  try {
    return JSON.parse(await readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { password: randomBytes(18).toString('base64url') };
  }
}
const state = await loadState();
async function save() {
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(`${stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(`${stateFile}.tmp`, stateFile);
}

const admin = await api.account('bench-admin@momentlens.me', state.password, 'Bench Admin');
const guest = await api.account('bench-guest@momentlens.me', state.password, 'Bench Guest');
state.admin = { email: 'bench-admin@momentlens.me', userId: admin.userId };
state.guest = { email: 'bench-guest@momentlens.me', userId: guest.userId };
await save();

async function createEvent(name) {
  const startsAt = Date.now() - HOUR;
  const created = api.expect(
    await api.call('POST', '/events', {
      token: admin.token,
      body: {
        requestId: crypto.randomUUID(),
        name,
        type: 'wedding',
        approvalMode: 'auto',
        venues: [{ name: 'Bench hall', lat: 31.5204, lng: 74.3587 }],
        subEvents: [
          {
            name: 'Bench',
            startsAt: new Date(startsAt).toISOString(),
            endsAt: new Date(startsAt + EVENT_SPAN_MS).toISOString(),
            venueIndex: 0,
            verificationRadiusM: 200,
          },
        ],
      },
    }),
    [201, 200],
    'POST /events',
  );
  const id = created.event.id;
  const subEvents = api.expect(
    await api.call('GET', `/events/${id}/sub-events`, { token: admin.token }),
    [200],
    'GET sub-events',
  );
  api.expect(
    await api.call('PUT', `/events/${id}/album`, { token: admin.token, body: { open: true } }),
    [200],
    'PUT album',
  );
  const [only] = subEvents.subEvents;
  console.log(`Created ${name}, live until ${only.endsAt}`);
  return { id, name, subEventId: only.id, endsAt: only.endsAt };
}

async function uploadCount(event) {
  const r = await api.call('GET', `/events/${event.id}/album`, { token: admin.token });
  return r.status === 200 ? r.body.uploadCount : null;
}

// The Guest joins with the event's Guest invite and the Admin checks them in (D-157).
async function joinAndCheckIn(event) {
  const invites = api.expect(
    await api.call('GET', `/events/${event.id}/invites`, { token: admin.token }),
    [200],
    'GET invites',
  );
  const invite = invites.invites.find((i) => i.role === 'guest');
  // The API refuses a join before consent (D-213). A repeat answers 200.
  api.expect(
    await api.call('POST', '/profiles/me/consent', {
      token: guest.token,
      body: { policyVersion: PRIVACY_POLICY_VERSION },
    }),
    [200, 201],
    'Consent',
  );
  const joined = api.expect(
    await api.call('POST', '/invites/join', { token: guest.token, body: { token: invite.token } }),
    [200, 201],
    'Join',
  );
  if (joined.membership.status !== 'active')
    throw new Error(`bench-guest is ${joined.membership.status} in ${event.name}`);
  const page = api.expect(
    await api.call('GET', `/events/${event.id}/attendees?role=guest`, { token: admin.token }),
    [200],
    'GET attendees',
  );
  const me = page.attendees.find((a) => a.userId === guest.userId);
  if (!me) throw new Error(`bench-guest is not in ${event.name}'s attendee list`);
  api.expect(
    await api.call('POST', `/events/${event.id}/attendees/${guest.userId}/force-verify`, {
      token: admin.token,
      body: { expectedVersion: me.accessVersion },
    }),
    [200],
    'Force-verify',
  );
}

// An event with 2 days left and room for `budget` more uploads, or the next numbered one.
async function rotating(key, label, budget, withGuest) {
  const current = state[key];
  const used = current ? await uploadCount(current) : null;
  const reason = replaceReason(current, { now: Date.now(), used, budget, cap: UPLOADS_PER_EVENT });
  if (!reason) return;
  if (current) console.log(`${current.name} gets a new event: ${reason}`);
  const n = (current?.n ?? 0) + 1;
  state[key] = { ...(await createEvent(`${label} ${n}`)), n };
  if (withGuest) await joinAndCheckIn(state[key]);
  await save();
}

async function publishedCount(event) {
  const page = api.expect(
    await api.call('GET', `/events/${event.id}/media`, { token: guest.token }),
    [200],
    'GET album',
  );
  return (page.sectionCounts ?? []).reduce((sum, s) => sum + s.count, 0);
}

// The album never takes uploads after setup, so only time and --new-album replace it.
async function ensureAlbum() {
  const reason = args['new-album']
    ? '--new-album asked for one'
    : replaceReason(state.album, { now: Date.now() });
  if (reason) {
    if (state.album) console.log(`${state.album.name} gets a new album: ${reason}`);
    const n = (state.album?.n ?? 0) + 1;
    state.album = { ...(await createEvent(`Bench album ${n}`)), n, mediaIds: [] };
    await joinAndCheckIn(state.album);
    await save();
  }
  const have = await uploadCount(state.album);
  // An unknown count is not zero: uploading the full set again would double the album.
  if (have === null)
    throw new Error(`Could not read ${state.album.name}'s upload count. Is the API up?`);
  const need = Math.max(0, albumPhotos - have);
  if (need) {
    const photo = await readFile(join(root, 'loadtest', 'fixtures', 'photo.jpg'));
    const thumbnail = await readFile(join(root, 'loadtest', 'fixtures', 'thumb.webp'));
    console.log(`Uploading ${need} photos to ${state.album.name}`);
    await pool(
      Array.from({ length: need }, (_, i) => i),
      4,
      async () => {
        const id = await api.upload(
          admin.token,
          state.album.id,
          state.album.subEventId,
          uniqueJpeg(photo),
          thumbnail,
        );
        state.album.mediaIds.push(id);
      },
    );
    await save();
  }
  // Wait for the worker to publish all of them, so the first run sees the whole album.
  const deadline = Date.now() + 20 * 60 * 1000;
  for (;;) {
    const published = await publishedCount(state.album);
    if (published >= albumPhotos) break;
    if (Date.now() > deadline)
      throw new Error(
        `${state.album.name} has ${published} of ${albumPhotos} photos published after 20 minutes. Is the worker running?`,
      );
    console.log(`  ${published} of ${albumPhotos} published`);
    await new Promise((resolve) => setTimeout(resolve, 10000));
  }
}

await ensureAlbum();
await rotating('capture', 'Bench capture', captureBudget, true);
await rotating('worker', 'Bench worker', workerBudget, false);
console.log(
  `Ready. Album: ${state.album.name}. Capture: ${state.capture.name}. Worker: ${state.worker.name}.`,
);
console.log(
  `State file: ${stateFile}. Sign the bench app in as ${state.guest.email} with the password in that file.`,
);
