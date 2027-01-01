#!/usr/bin/env node
// Makes the accounts and events a load test run needs, through the same Auth and API endpoints
// the app uses, and records them in loadtest/.seed/<host>.json for guests.js. Safe to run again:
// it keeps what the file already holds and adds only what is missing. README.md, "Seeding".
//
// With --phones it prepares a stress run instead: a second file, accounts that each join five events
// (lib/plan.mjs), check-ins for the phones that upload, and a fresh sign-in for every account.
//
// Usage: SUPABASE_PUBLISHABLE_KEY=... node loadtest/seed.mjs --guests 300 [options]

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { EVENTS_PER_ACCOUNT, GUESTS_PER_EVENT, seating, UPLOADS_PER_EVENT } from './lib/plan.mjs';

// PRIVACY_POLICY_VERSION in packages/shared-types/src/consent.ts.
const PRIVACY_POLICY_VERSION = 1;

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    guests: { type: 'string' },
    phones: { type: 'string' },
    'guests-per-event': { type: 'string', default: String(GUESTS_PER_EVENT) },
    'upload-share': { type: 'string', default: '0.05' },
    'base-url': { type: 'string', default: 'https://api.momentlens.me' },
    'auth-url': { type: 'string' },
    concurrency: { type: 'string', default: '16' },
    'photos-per-event': { type: 'string', default: '0' },
    'upload-budget': { type: 'string', default: '1000' },
    'new-events': { type: 'boolean', default: false },
  },
});

function count(name, min) {
  const value = Number(args[name]);
  if (!Number.isInteger(value) || value < min) {
    console.error(`--${name} must be a whole number of at least ${min}`);
    process.exit(2);
  }
  return value;
}

if ((args.guests === undefined) === (args.phones === undefined)) {
  console.error('Usage: node loadtest/seed.mjs --guests N | --phones N [--upload-share 0.05]');
  console.error('       [--guests-per-event 150, with --phones only]');
  console.error('       [--base-url URL] [--auth-url URL] [--concurrency 16]');
  console.error('       [--photos-per-event 0] [--upload-budget 1000] [--new-events]');
  process.exit(2);
}
const phones = args.phones === undefined ? null : count('phones', 1);
const guestsPerEvent = count('guests-per-event', 1);
// guests.js puts 150 in every event and takes no other number.
if (phones === null && guestsPerEvent !== GUESTS_PER_EVENT) {
  console.error('--guests-per-event goes with --phones.');
  process.exit(2);
}
const seats = seating(guestsPerEvent);
const guests = phones === null ? count('guests', 1) : seats.accountCount(phones);
const uploadShare = Number(args['upload-share']);
const concurrency = count('concurrency', 1);
const photosPerEvent = count('photos-per-event', 0);
const uploadBudget = count('upload-budget', 0);
const baseUrl = args['base-url'].replace(/\/+$/, '');
// Where sign-ins and sign-ups go. run-stress.mjs passes the server's inside address, because nginx
// lets one outside address sign in 300 times a minute (D-227).
const authUrl = (args['auth-url'] ?? baseUrl).replace(/\/+$/, '');
const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
if (!publishableKey) {
  console.error('Set SUPABASE_PUBLISHABLE_KEY (README, "Setup").');
  process.exit(2);
}
if (photosPerEvent + uploadBudget > UPLOADS_PER_EVENT) {
  console.error(`--photos-per-event plus --upload-budget must stay within ${UPLOADS_PER_EVENT}.`);
  process.exit(2);
}

const host = new URL(baseUrl).host.replace(':', '_');
const seedFile = join(here, '.seed', `${host}${phones === null ? '' : '-phones'}.json`);
const tokenFile = seedFile.replace(/\.json$/, '-tokens.json');

// Where the two kinds of run differ. A ladder run has one account per guest and checks every one
// in. A stress run reuses each account, and one Admin, across five events.
const shape =
  phones === null
    ? {
        events: Math.ceil(guests / GUESTS_PER_EVENT),
        admin: (slot) => slot,
        guestStart: (slot) => slot * GUESTS_PER_EVENT,
        joined: (slot) => Math.min(GUESTS_PER_EVENT, guests - slot * GUESTS_PER_EVENT),
        verified: (slot) => shape.joined(slot),
        prefix: 'lt',
      }
    : {
        events: seats.eventCount(phones),
        admin: (slot) => Math.floor(slot / EVENTS_PER_ACCOUNT),
        guestStart: seats.firstAccount,
        joined: (slot) => seats.guestsIn(slot, phones),
        verified: (slot) =>
          Math.min(seats.guestsIn(slot, phones), seats.uploadersIn(slot, uploadShare)),
        prefix: 'lt-phone',
      };
const eventCount = shape.events;

async function loadSeed() {
  try {
    return JSON.parse(await readFile(seedFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // One password for every test account, kept only in this git-ignored file.
    return {
      baseUrl,
      password: randomBytes(18).toString('base64url'),
      guests: [],
      admins: [],
      events: [],
    };
  }
}

const seed = await loadSeed();

// A replaced event leaves this file, and cleanup.mjs deletes only what the file names. So an event
// that seats its Guests in another way is deleted by the developer first, and never dropped here.
if (phones !== null && !args['new-events']) {
  const other = seed.events
    .slice(0, shape.events)
    .filter((event, slot) => !seats.fits(event, slot));
  if (other.length) {
    console.error(
      `${other.length} events in ${seedFile} are from a run with another --guests-per-event.`,
    );
    console.error('Delete them first: node loadtest/cleanup.mjs --events --yes');
    process.exit(1);
  }
}

async function writePrivate(file, value) {
  await mkdir(dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

// One write at a time, because several events are prepared at once.
let saving = Promise.resolve();
function save() {
  saving = saving.then(() => writePrivate(seedFile, seed));
  return saving;
}

async function pool(items, limit, task) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next];
      next += 1;
      await task(item);
    }
  });
  await Promise.all(workers);
}

// R2 answers a stored file with 200, or 412 when it already has it. The server's own disk answers 201,
// or 204 over an earlier try (D-209, D-212).
const STORED = [200, 201, 204, 412];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One HTTP call, retried on a network failure, a 429 or a 5xx. Returns { status, body }. A PUT to
// R2 whose first answer was lost gets a 412 on the retry: the object is stored (D-212).
async function call(method, path, { token, body, auth = false, raw, contentType } = {}) {
  const url = path.startsWith('http') ? path : `${auth ? authUrl : baseUrl}${path}`;
  const headers = {};
  if (auth) headers.apikey = publishableKey;
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  // Only an upload to a signed link sends raw bytes. A link to R2 signs both headers (D-212).
  if (raw !== undefined) {
    headers['Content-Type'] = contentType;
    headers['If-None-Match'] = '*';
  }
  for (let attempt = 0; ; attempt += 1) {
    let res;
    try {
      res = await fetch(url, {
        method,
        headers,
        body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      if (attempt >= 5) throw new Error(`${method} ${path}: ${error.message}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      // The API says how long its limits last, a minute for joins. Longer than two is not waited out.
      const after = Number(res.headers.get('retry-after')) * 1000;
      if (after > 120_000) return { status: res.status, body: await res.json().catch(() => null) };
      await sleep(Math.max(after || 0, 1000 * 2 ** attempt));
      continue;
    }
    const text = await res.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
    return { status: res.status, body: parsed };
  }
}

function expect(result, statuses, what) {
  if (!statuses.includes(result.status)) {
    throw new Error(
      `${what} answered ${result.status}: ${JSON.stringify(result.body).slice(0, 400)}`,
    );
  }
  return result.body;
}

async function signIn(email) {
  const result = await call('POST', '/auth/v1/token?grant_type=password', {
    auth: true,
    body: { email, password: seed.password },
  });
  const body = expect(result, [200], `Sign-in for ${email}`);
  return { token: body.access_token, userId: body.user.id, at: Date.now() };
}

// Signs the account up, or signs it in when it already exists. Email autoconfirm is on (arch §7),
// so a sign-up answers with a session and sends no mail.
async function account(email, fullName) {
  const result = await call('POST', '/auth/v1/signup', {
    auth: true,
    body: { email, password: seed.password, data: { full_name: fullName } },
  });
  if (result.status === 200 && result.body && result.body.access_token) {
    return { token: result.body.access_token, userId: result.body.user.id, at: Date.now() };
  }
  if (result.status === 422 || result.status === 400) return signIn(email);
  expect(result, [200], `Sign-up for ${email}`);
  throw new Error(`Sign-up for ${email} returned no session. Is email autoconfirm off?`);
}

const sessions = new Map();

async function ensureAccounts(list, total, makeEmail, makeName, label) {
  const missing = [];
  for (let i = list.length; i < total; i += 1) missing.push(i);
  if (!missing.length) return;
  console.log(`Creating ${missing.length} ${label} accounts`);
  let done = 0;
  await pool(missing, concurrency, async (i) => {
    const email = makeEmail(i);
    const session = await account(email, makeName(i));
    list[i] = { email, userId: session.userId };
    sessions.set(email, session);
    done += 1;
    if (done % 100 === 0) console.log(`  ${done} of ${missing.length}`);
  });
  await save();
}

async function sessionFor(email) {
  if (!sessions.has(email)) sessions.set(email, await signIn(email));
  return sessions.get(email);
}

function hours(n) {
  return new Date(Date.now() + n * 3600 * 1000).toISOString();
}

async function createEvent(slot, admin) {
  const created = expect(
    await call('POST', '/events', {
      token: admin.token,
      body: {
        requestId: randomUUID(),
        name: `Load test ${new Date().toISOString().slice(0, 10)} event ${slot + 1}`,
        type: 'wedding',
        approvalMode: 'auto',
        venues: [{ name: 'Load test hall', lat: 31.5204, lng: 74.3587 }],
        subEvents: [
          {
            name: 'Mehndi',
            startsAt: hours(-2),
            endsAt: hours(2),
            venueIndex: 0,
            verificationRadiusM: 200,
          },
          {
            name: 'Baraat',
            startsAt: hours(2),
            endsAt: hours(6),
            venueIndex: 0,
            verificationRadiusM: 200,
          },
          {
            name: 'Walima',
            startsAt: hours(24),
            endsAt: hours(28),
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
  const subEvents = expect(
    await call('GET', `/events/${id}/sub-events`, { token: admin.token }),
    [200],
    'GET sub-events',
  );
  expect(
    await call('PUT', `/events/${id}/album`, { token: admin.token, body: { open: true } }),
    [200],
    'PUT album',
  );
  const invites = expect(
    await call('GET', `/events/${id}/invites`, { token: admin.token }),
    [200],
    'GET invites',
  );
  const guestInvite = invites.invites.find((invite) => invite.role === 'guest');
  return {
    id,
    subEventIds: subEvents.subEvents.map((subEvent) => subEvent.id),
    inviteToken: guestInvite.token,
    guestStart: shape.guestStart(slot),
    admin: shape.admin(slot),
    joined: 0,
    verified: 0,
  };
}

async function uploadCount(event, admin) {
  const result = await call('GET', `/events/${event.id}/album`, { token: admin.token });
  return result.status === 200 ? result.body.uploadCount : null;
}

const slots = Array.from({ length: eventCount }, (_, slot) => slot);

async function ensureEvents() {
  await pool(slots, 4, async (slot) => {
    const admin = await sessionFor(seed.admins[shape.admin(slot)].email);
    const current = seed.events[slot];
    if (current && !args['new-events']) {
      const used = await uploadCount(current, admin);
      if (used !== null && used + uploadBudget <= UPLOADS_PER_EVENT - photosPerEvent) {
        current.uploadCount = used;
        return;
      }
      console.log(
        `Event ${slot + 1} has ${used ?? 'an unknown number of'} uploads, so it gets a new event`,
      );
    }
    seed.events[slot] = await createEvent(slot, admin);
    seed.events[slot].uploadCount = 0;
    console.log(`Created event ${slot + 1}: ${seed.events[slot].id}`);
    await save();
  });
}

// Guests join with the event's Guest invite, as a phone does after opening the link.
async function joinGuests() {
  for (let slot = 0; slot < eventCount; slot += 1) {
    const event = seed.events[slot];
    const target = shape.joined(slot);
    if (event.joined >= target) continue;
    const indexes = [];
    for (let i = event.guestStart + event.joined; i < event.guestStart + target; i += 1) {
      indexes.push(i);
    }
    console.log(`Event ${slot + 1}: ${indexes.length} guests joining`);
    await pool(indexes, concurrency, async (i) => {
      const session = await sessionFor(seed.guests[i].email);
      // The API refuses a join before consent (D-213). A repeat answers 200.
      expect(
        await call('POST', '/profiles/me/consent', {
          token: session.token,
          body: { policyVersion: PRIVACY_POLICY_VERSION },
        }),
        [200, 201],
        `Consent for guest ${i}`,
      );
      const joined = expect(
        await call('POST', '/invites/join', {
          token: session.token,
          body: { token: event.inviteToken },
        }),
        [200, 201],
        `Join for guest ${i}`,
      );
      if (joined.membership.status !== 'active') {
        throw new Error(
          `Guest ${i} is ${joined.membership.status}, not active. Is the event full?`,
        );
      }
    });
    event.joined = target;
    await save();
  }
}

// The Admin marks every Guest checked in (D-157), so pre-flight accepts their uploads without a
// GPS reading or a QR scan.
async function verifyGuests() {
  for (let slot = 0; slot < eventCount; slot += 1) {
    const event = seed.events[slot];
    const target = shape.verified(slot);
    if (event.verified >= target) continue;
    const admin = await sessionFor(seed.admins[shape.admin(slot)].email);
    const versions = new Map();
    let cursor;
    do {
      const query = `role=guest${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = expect(
        await call('GET', `/events/${event.id}/attendees?${query}`, { token: admin.token }),
        [200],
        'GET attendees',
      );
      for (const attendee of page.attendees) versions.set(attendee.userId, attendee.accessVersion);
      cursor = page.nextCursor;
    } while (cursor);
    const todo = [];
    for (let i = event.guestStart + event.verified; i < event.guestStart + target; i += 1) {
      todo.push(seed.guests[i].userId);
    }
    console.log(`Event ${slot + 1}: checking in ${todo.length} guests`);
    await pool(todo, concurrency, async (userId) => {
      if (!versions.has(userId)) throw new Error(`Guest ${userId} is not in the attendee list`);
      expect(
        await call('POST', `/events/${event.id}/attendees/${userId}/force-verify`, {
          token: admin.token,
          body: { expectedVersion: versions.get(userId) },
        }),
        [200],
        `Force-verify for ${userId}`,
      );
    });
    event.verified = target;
    await save();
  }
}

// guests.js's uniqueJpeg, for Node: a comment segment after the JFIF header gives each photo its
// own SHA-256.
function uniqueJpeg(base, nonce) {
  let at = 2;
  if (base[2] === 0xff && base[3] === 0xe0) at = 4 + base.readUInt16BE(4);
  const text = Buffer.from(`momentlens-loadtest ${nonce}`, 'ascii');
  const header = Buffer.from([0xff, 0xfe, (text.length + 2) >> 8, (text.length + 2) & 0xff]);
  return Buffer.concat([base.subarray(0, at), header, text, base.subarray(at)]);
}

// Gives each event an album to browse, uploaded by its Admin, who needs no check-in.
async function prefillPhotos() {
  if (photosPerEvent === 0) return;
  const photo = await readFile(join(here, 'fixtures', 'photo.jpg'));
  const thumbnail = await readFile(join(here, 'fixtures', 'thumb.webp'));
  for (let slot = 0; slot < eventCount; slot += 1) {
    const event = seed.events[slot];
    const admin = await sessionFor(seed.admins[shape.admin(slot)].email);
    const have = (await uploadCount(event, admin)) ?? 0;
    const need = Math.max(0, photosPerEvent - have);
    if (!need) continue;
    console.log(`Event ${slot + 1}: uploading ${need} photos`);
    await pool(
      Array.from({ length: need }, (_, i) => i),
      Math.min(concurrency, 4),
      async (i) => {
        const bytes = uniqueJpeg(photo, `${event.id}-${Date.now()}-${i}-${randomUUID()}`);
        const pre = expect(
          await call('POST', `/events/${event.id}/media/preflight`, {
            token: admin.token,
            body: {
              contentHash: createHash('sha256').update(bytes).digest('hex'),
              subEventId: event.subEventIds[i % event.subEventIds.length],
            },
          }),
          [201, 200],
          'Pre-flight',
        );
        expect(
          await call('PUT', pre.photoUploadUrl, { raw: bytes, contentType: 'image/jpeg' }),
          STORED,
          'Photo PUT',
        );
        expect(
          await call('PUT', pre.thumbnailUploadUrl, { raw: thumbnail, contentType: 'image/webp' }),
          STORED,
          'Thumbnail PUT',
        );
        expect(
          await call('POST', `/media/${pre.mediaId}/complete`, { token: admin.token }),
          [200],
          'Completion',
        );
      },
    );
    event.uploadCount = have + need;
    await save();
  }
  console.log('Photos uploaded. The worker publishes them over the next minutes.');
}

// A stress run signs in nobody. Real phones keep a session for weeks, and 25,000 password checks at
// once would stop Auth before anything else was measured. Tokens last an hour (arch §7), so every
// account gets a new one before each run.
async function writeTokens() {
  const tokens = [];
  console.log(`Getting a sign-in for ${guests} accounts`);
  await pool(
    Array.from({ length: guests }, (_, i) => i),
    concurrency,
    async (i) => {
      const { email } = seed.guests[i];
      const session = sessions.get(email);
      const fresh = session && Date.now() - session.at < 10 * 60 * 1000;
      tokens[i] = (fresh ? session : await signIn(email)).token;
    },
  );
  await writePrivate(tokenFile, tokens);
}

await ensureAccounts(
  seed.admins,
  shape.admin(eventCount - 1) + 1,
  (i) => `${shape.prefix}-admin-${String(i + 1).padStart(4, '0')}@momentlens.me`,
  (i) => `Load Admin ${i + 1}`,
  'Admin',
);
await ensureAccounts(
  seed.guests,
  guests,
  (i) => `${shape.prefix}-guest-${String(i + 1).padStart(6, '0')}@momentlens.me`,
  (i) => `Load Guest ${i + 1}`,
  'Guest',
);
await ensureEvents();
await joinGuests();
await verifyGuests();
await prefillPhotos();
if (phones !== null) await writeTokens();
console.log(`Ready: ${phones ?? guests} guests in ${eventCount} events. Seed file: ${seedFile}`);
