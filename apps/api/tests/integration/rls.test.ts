// The negative tests for RLS on health_check, profile, subject, event, venue, sub_event,
// membership and invite (D-73, docs/ARCHITECTURE.md §1), and the tests that need a real database or
// real Auth: the trigger that creates a profile, the cascades, getClaims on a token the project
// signed (D-109), create_event and list_my_events through the API's event store (D-110),
// get_my_event through the same store (D-118), resolve_invite, join_event, the cancel and the join
// request list through the API's stores (D-115), sub_event_schedule, add_sub_event,
// update_sub_event and delete_sub_event through the API's sub-event store (D-121), media,
// start_upload and complete_upload through the API's media store (D-95, D-122),
// event_settings and update_event_settings through the API's event store (D-142), the attendee
// functions through the API's attendee store (D-143), the Pending Approvals functions through
// the API's join request store (D-144), and S-31's event policy, its Realtime delivery,
// album_status, the album write and the consent table through the API's stores (D-161), and S-23's
// face reads through the API's album and face stores (D-176). It needs a real project, so it reads five settings for the dev project from the environment:
//
// - SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY, the anon JWT, for Auth and Realtime, as the app uses
//   them.
// - SUPABASE_SERVICE_ROLE_KEY, the service-role JWT, for Auth's admin API only. The API never reads
//   it.
// - API_DATABASE_URL, the API's own login, which runs as service_role. The stores and every
//   fixture write use it, as the API does (D-164).
// - DATABASE_URL, the postgres login, which may switch to anon and authenticated. A client that
//   skips the API runs as one of those two, with a signed-in user's claims, as PostgREST ran it
//   before D-164 removed PostgREST (tests/support/sql-client.ts).
//
// Postgres listens on the server's loopback only, so both database URLs go through the SSH tunnel
// in Handbook §13.4. Each test makes its own accounts under @momentlens.me and deletes them after,
// and deletes the events it made. No email is sent, because the accounts are created confirmed
// through the admin API.
//
// `pnpm --filter api test:rls` loads them from the root .env when it exists and sets
// REQUIRE_SUPABASE, so a missing value fails there instead of skipping. Plain `pnpm test` skips
// this file. CI runs it against a throwaway Postgres from the server's image, with a stand-in for
// Auth's endpoints and no Realtime (scripts/localdb.mjs, D-197), so the Realtime delivery test
// skips there.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterAll, describe, expect, it as jestIt, jest } from '@jest/globals';
import { REALTIME_SUBSCRIBE_STATES } from '@supabase/supabase-js';
import { pino } from 'pino';
import postgres from 'postgres';
import { z } from 'zod';

import {
  InviteToken,
  MAX_EVENT_SPAN_MS,
  PRIVACY_POLICY_VERSION,
  SHORTCODE_ALPHABET,
  VERIFICATION_RADIUS_DEFAULT_M,
} from '@momentlens/shared-types';
import type {
  AddSubEventRequest,
  CreateEventRequest,
  SubEvent,
  SubEventInput,
  VenueChoice,
} from '@momentlens/shared-types';

import { createSql } from '../../src/db/sql';
import type { Sql } from '../../src/db/sql';
import { createKeyFetcher, createServerClient } from '../../src/db/supabase';
import { avatarKey, uploadKeys } from '../../src/lib/keys';
import { createTokenVerifier } from '../../src/middleware/auth';
import { createAlbumStore, listAlbum, listUploaders } from '../../src/services/album';
import { createBlurRegionStore } from '../../src/services/blur-regions';
import { createFaceStore, listPeople } from '../../src/services/faces';
import { createReferenceStore } from '../../src/services/references';
import {
  createEventParams,
  createEventStore,
  getAlbumStatus,
  markEventViewed,
  MAX_ACTIVE_GUESTS,
  setAlbumOpen,
  updateEventSettingsParams,
} from '../../src/services/events';
import { createPushStore, silentNotifier } from '../../src/services/push';
import {
  accessVersion,
  attendeeMutationParams,
  createAttendeeStore,
  listAttendees,
} from '../../src/services/attendees';
import { createDatabaseCheck } from '../../src/services/health';
import {
  createJoinRequestStore,
  listPendingRequests,
  requestTargetsParam,
} from '../../src/services/join-requests';
import type { RequestTarget } from '../../src/services/join-requests';
import {
  createInviteManagementStore,
  createInviteStore,
  joinEventParams,
  resolveInviteParams,
} from '../../src/services/invites';
import {
  createMediaStore,
  MAX_EVENT_MEDIA,
  preflightUpload,
  startUploadParams,
  UPLOAD_LIMITS,
} from '../../src/services/media';
import type { NewUpload, StartResult } from '../../src/services/media';
import { createPhotoFlagStore } from '../../src/services/photo-flags';
import { createReviewQueueStore } from '../../src/services/review-queue';
import {
  acceptConsent,
  createConsentStore,
  createFindProfile,
  createPushTokenStore,
  createSetAvatar,
  createUpdateProfile,
  deletePushToken,
  getOwnProfile,
  registerPushToken,
  updateOwnProfile,
} from '../../src/services/profiles';
import {
  addSubEventParams,
  createSubEventStore,
  updateSubEventParams,
} from '../../src/services/sub-events';
import { createVenueQrStore } from '../../src/services/venue-qrs';
import { claimsOf, sqlClient } from '../support/sql-client';
import type { SqlClient } from '../support/sql-client';

// A test here makes up to about 20 requests in sequence to the dev project in Frankfurt, two of
// them account creations, and from a GitHub runner that passed Jest's default 5 seconds.
jest.setTimeout(30_000);

// Every test makes its own accounts and events, so the tests of one describe block run side by
// side, up to test:rls's --maxConcurrency. Jest still runs the blocks one after another, and a
// nested block before its parent's tests. One test at a time, the file took seven minutes on a
// GitHub runner. A test added here must not depend on another test's rows, or on running before or
// after it.
const it = jestIt.concurrent;

// CI's throwaway database (scripts/localdb.mjs) sets RLS_LOCAL_DB. It has a stand-in for Auth and
// no Realtime server, so the one test that listens on a Realtime channel skips there and runs
// through the tunnel (D-197). Every other test runs in both places.
const itNeedsRealtime = process.env.RLS_LOCAL_DB === '1' ? jestIt.concurrent.skip : it;

// Jest limits concurrent tests, but a pagination fixture creates 51 accounts inside one test.
// Cap fixture Auth calls separately. Database race tests still send their writes together.
const AUTH_CONCURRENCY = 4;

function limitAuthRequests() {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(request: () => Promise<T>): Promise<T> => {
    if (active < AUTH_CONCURRENCY) {
      active += 1;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await request();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
}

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

const SETTINGS = [
  'SUPABASE_URL',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'API_DATABASE_URL',
  'DATABASE_URL',
] as const;

function projectFromEnv() {
  const [url, publishableKey, serviceRoleKey, apiDatabaseUrl, ownerDatabaseUrl] = SETTINGS.map(
    (name) => process.env[name],
  );
  return url && publishableKey && serviceRoleKey && apiDatabaseUrl && ownerDatabaseUrl
    ? { url, publishableKey, serviceRoleKey, apiDatabaseUrl, ownerDatabaseUrl }
    : null;
}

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
  const silent = pino({ level: 'silent' });
  // The API's login, as the stores use it. No statement deadline, as before D-164, so a slow
  // round trip through the tunnel fails on Jest's timeout with a clear message instead.
  const db = createSql(project.apiDatabaseUrl);
  // The postgres login, which only switches to anon or authenticated here.
  const owner = createSql(project.ownerDatabaseUrl);
  // Reads and writes as service_role through `db`, and Auth's admin API with the service-role JWT.
  const admin = {
    ...sqlClient(db, { role: 'service_role' }),
    auth: createServerClient(project.url, project.serviceRoleKey).auth,
  };
  // A client with only the anon key, which PostgREST ran as anon.
  const anon = sqlClient(owner, { role: 'anon' });
  const created: string[] = [];
  const authRequest = limitAuthRequests();

  // One delete per account the file made, four at a time. One at a time, the 200 or so accounts
  // took a minute from a GitHub runner. A failed delete fails the suite. An account whose media
  // rows outlived their event cannot be deleted, and would otherwise stay on the shared dev project
  // unnoticed. An account a test already deleted answers 404. The connections close either way, or
  // Jest waits on them.
  afterAll(async () => {
    try {
      const failed: string[] = [];
      const queue = [...created];
      const deleteNext = async () => {
        for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
          const { error } = await admin.auth.admin.deleteUser(id);
          if (error && error.status !== 404) {
            failed.push(`${id}: ${error.message}`);
          }
        }
      };
      await Promise.all(Array.from({ length: AUTH_CONCURRENCY }, deleteNext));
      if (failed.length > 0) {
        throw new Error(`Could not delete ${failed.length} test accounts:\n${failed.join('\n')}`);
      }
    } finally {
      await Promise.all([db.end(), owner.end()]);
    }
  }, 300_000);

  function newEmail(): string {
    return `rls-test+${randomUUID()}@momentlens.me`;
  }

  // Creates a confirmed account with this signup metadata, as the app's signUp sends it.
  async function createUser(metadata: Record<string, unknown>, email = newEmail()) {
    const password = randomUUID();
    const result = await authRequest(() =>
      admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: metadata,
      }),
    );
    if (result.data.user) {
      created.push(result.data.user.id);
    }
    return { ...result, email, password };
  }

  async function createNamedUser(fullName = 'Test User') {
    const result = await createUser({ full_name: fullName });
    expect(result.error).toBeNull();
    if (result.data.user === null) {
      throw new Error('createUser returned no user');
    }
    return { id: result.data.user.id, email: result.email, password: result.password };
  }

  // A client that queries as this user, with the claims of the access token Auth signed for them,
  // as the app would if it skipped the API.
  const signedInClient = async (user: { email: string; password: string }) => {
    const session = await createServerClient(
      project.url,
      project.publishableKey,
    ).auth.signInWithPassword({ email: user.email, password: user.password });
    expect(session.error).toBeNull();
    const accessToken = session.data.session?.access_token ?? '';
    return sqlClient(owner, { role: 'authenticated', claims: claimsOf(accessToken) });
  };

  describe('health_check in the dev project', () => {
    it("shows the seeded row to the API's login", async () => {
      const result = await admin.from('health_check').select('id');
      expect(result.error).toBeNull();
      expect(result.data).toEqual([{ id: 1 }]);
    });

    it('shows no rows, and no error, to anon', async () => {
      const result = await anon.from('health_check').select('id');
      expect(result.error).toBeNull();
      expect(result.data).toEqual([]);
    });

    it("reports ok through the real database check with the API's login", async () => {
      await expect(createDatabaseCheck(db, silent)()).resolves.toBe('ok');
    });

    // The check's own guard against a login that RLS hides the row from: it answers error, not ok.
    it('reports error, not ok, when the check runs as anon', async () => {
      const asAnon = postgres(project.ownerDatabaseUrl, { max: 1, connection: { role: 'anon' } });
      try {
        await expect(createDatabaseCheck(asAnon as unknown as Sql, silent)()).resolves.toBe(
          'error',
        );
      } finally {
        await asAnon.end();
      }
    });
  });

  describe('profile and subject in the dev project', () => {
    async function readProfile(userId: string) {
      const result = await admin
        .from('profile')
        .select('user_id, full_name, avatar_key, notify_approval, notify_album')
        .eq('user_id', userId)
        .maybeSingle();
      expect(result.error).toBeNull();
      return result.data;
    }

    async function countSubjects(userId: string): Promise<number> {
      const result = await admin
        .from('subject')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', userId);
      expect(result.error).toBeNull();
      return result.count ?? -1;
    }

    it('creates the profile from the signup name, trimmed, with both notifications on', async () => {
      // U+3000 and U+00A0 are whitespace to String.prototype.trim, which FullName uses.
      const user = await createNamedUser('\u3000 Ayesha Khan\u00a0\t');
      await expect(readProfile(user.id)).resolves.toEqual({
        user_id: user.id,
        full_name: 'Ayesha Khan',
        avatar_key: null,
        notify_approval: true,
        notify_album: true,
      });
    });

    it('counts code points, so a name of 80 emoji is accepted', async () => {
      const name = '\u{1F600}'.repeat(80);
      const user = await createNamedUser(name);
      expect((await readProfile(user.id))?.full_name).toBe(name);
    });

    it.each([
      ['no name', {}],
      ['a blank name', { full_name: ' \u3000\t\u00a0' }],
      ['an 81-character name', { full_name: 'a'.repeat(81) }],
      ['a name that is not a string', { full_name: 42 }],
    ])(
      'refuses signup with %s, so no account exists without a profile',
      async (_case, metadata) => {
        const email = newEmail();
        const refused = await createUser(metadata, email);
        expect(refused.error).not.toBeNull();
        expect(refused.data.user).toBeNull();

        // The same address signs up with a valid name, which it could not if the refused attempt
        // had left an account behind.
        const retried = await createUser({ full_name: 'Valid Name' }, email);
        expect(retried.error).toBeNull();
      },
    );

    // The trigger covers every account made since S-01's migration, and the backfill every live one
    // from before it (supabase/migrations/20260928202314_backfill_profiles.sql). GET /profiles/me
    // answers an account with no profile 401, so one that slips through looks like a broken
    // session. Other test runs may create or delete accounts meanwhile, so an account missing a
    // profile is read again before it counts.
    it('gives every live account a profile, the ones older than the trigger included', async () => {
      const live: string[] = [];
      for (let page = 1; ; page += 1) {
        const result = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        expect(result.error).toBeNull();
        const users = result.data.users;
        live.push(
          ...users.filter((user) => !user.is_anonymous && !user.deleted_at).map((user) => user.id),
        );
        if (users.length < 1000) break;
      }

      const withProfile = new Set<string>();
      for (let start = 0; start < live.length; start += 100) {
        const result = await admin
          .from('profile')
          .select('user_id')
          .in('user_id', live.slice(start, start + 100));
        expect(result.error).toBeNull();
        for (const id of (result.data ?? []).map((row: { user_id: string }) => row.user_id)) {
          withProfile.add(id);
        }
      }

      const missing: string[] = [];
      for (const id of live.filter((userId) => !withProfile.has(userId))) {
        const user = await admin.auth.admin.getUserById(id);
        if (user.data.user && !user.data.user.deleted_at && (await readProfile(id)) === null) {
          missing.push(id);
        }
      }
      expect(missing).toEqual([]);
    });

    it('keeps one subject per user, and any number with no user', async () => {
      const user = await createNamedUser();
      expect((await admin.from('subject').insert({ user_id: user.id })).error).toBeNull();
      const second = await admin.from('subject').insert({ user_id: user.id });
      expect(second.error?.code).toBe('23505');

      const proxies = await admin
        .from('subject')
        .insert([{ user_id: null }, { user_id: null }])
        .select('id');
      expect(proxies.error).toBeNull();
      const proxyIds = (proxies.data ?? []).map((row: { id: string }) => row.id);
      expect(proxyIds).toHaveLength(2);
      expect((await admin.from('subject').delete().in('id', proxyIds)).error).toBeNull();
    });

    it('deletes the profile and the subject with the account (ON DELETE CASCADE)', async () => {
      const user = await createNamedUser();
      expect((await admin.from('subject').insert({ user_id: user.id })).error).toBeNull();
      expect((await admin.auth.admin.deleteUser(user.id)).error).toBeNull();
      await expect(readProfile(user.id)).resolves.toBeNull();
      await expect(countSubjects(user.id)).resolves.toBe(0);
    });

    // Every write is checked by its effect, read back with the secret key, so the test does not
    // depend on whether the refusal arrives as an error or as zero rows.
    async function expectNoAccess(client: SqlClient, ownId: string) {
      const other = await createNamedUser('Other Person');
      await admin.from('subject').insert({ user_id: other.id });

      for (const table of ['profile', 'subject'] as const) {
        const read = await client.from(table).select('*');
        expect(read.error).toBeNull();
        expect(read.data).toEqual([]);
      }

      for (const target of [ownId, other.id]) {
        await client.from('profile').update({ full_name: 'Changed' }).eq('user_id', target);
        await client.from('profile').delete().eq('user_id', target);
        await client.from('subject').update({ user_id: ownId }).eq('user_id', target);
        await client.from('subject').delete().eq('user_id', target);
      }
      expect((await readProfile(other.id))?.full_name).toBe('Other Person');
      expect(await readProfile(ownId)).not.toBeNull();
      await expect(countSubjects(other.id)).resolves.toBe(1);
      const droppedColumn = await admin
        .from('subject')
        .select('dnp_activated_at')
        .eq('user_id', other.id)
        .single();
      expect(droppedColumn.error).not.toBeNull();

      const stranger = randomUUID();
      await client.from('profile').insert({ user_id: stranger, full_name: 'Inserted' });
      await client.from('subject').insert({ user_id: ownId });
      await expect(readProfile(stranger)).resolves.toBeNull();
      await expect(countSubjects(ownId)).resolves.toBe(0);
    }

    // Reads the catalog, so a policy on any table fails here, even one that shows a user only their
    // own row, which the reads below pass when that user has no row yet.
    it('gives the app two SELECT policies, on event and media, with RLS on for every table (root invariant 14)', async () => {
      const policies = await owner`
        select tablename as table, policyname as name, cmd, roles::text[] as roles
        from pg_catalog.pg_policies where schemaname = 'public' order by tablename`;
      expect([...policies]).toEqual([
        { table: 'event', name: 'event_select_realtime', cmd: 'SELECT', roles: ['authenticated'] },
        { table: 'media', name: 'media_select_realtime', cmd: 'SELECT', roles: ['authenticated'] },
      ]);
      const open = await owner`
        select relname from pg_catalog.pg_class
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
          and not relrowsecurity`;
      expect([...open]).toEqual([]);
    });

    // Most functions take the user as a parameter and check no caller, so one a phone could call
    // would act for anyone. active_event_role answers only for the caller, and the policies use it.
    it('lets the app call no function in public but active_event_role (root invariant 14)', async () => {
      const callable = await owner`
        select distinct p.proname as name
        from pg_catalog.pg_proc p
        cross join (values ('anon'), ('authenticated')) as app (role)
        where p.pronamespace = 'public'::regnamespace
          and has_function_privilege(app.role, p.oid, 'execute')`;
      expect([...callable]).toEqual([{ name: 'active_event_role' }]);
    });

    it('shows the publishable key no rows and lets it write nothing', async () => {
      const own = await createNamedUser();
      await expectNoAccess(anon, own.id);
    });

    it('shows a signed-in user no rows, their own included, and lets them write nothing', async () => {
      const own = await createNamedUser();
      await expectNoAccess(await signedInClient(own), own.id);
    });

    it("reads the caller's profile through the API's service", async () => {
      const user = await createNamedUser('Service Reader');
      const find = createFindProfile(db);
      await expect(find(user.id)).resolves.toEqual({
        userId: user.id,
        fullName: 'Service Reader',
        avatarKey: null,
        dnpActive: false,
        notifyApproval: true,
        notifyAlbum: true,
      });
      await expect(find(randomUUID())).resolves.toBeNull();
    });

    it('verifies a token the project signed, locally, with an asymmetric key (arch §7)', async () => {
      const user = await createNamedUser();
      const session = await createServerClient(
        project.url,
        project.publishableKey,
      ).auth.signInWithPassword({ email: user.email, password: user.password });
      const accessToken = session.data.session?.access_token ?? '';

      const header = JSON.parse(
        Buffer.from(accessToken.split('.')[0] ?? '', 'base64url').toString(),
      ) as { alg?: string; kid?: string };
      expect(header.alg).toMatch(/^(ES|RS)256$/);
      expect(header.kid).toEqual(expect.any(String));

      const verify = createTokenVerifier(
        createServerClient(project.url, project.publishableKey),
        createKeyFetcher(project.url, project.publishableKey),
      );
      await expect(verify(accessToken)).resolves.toEqual({ id: user.id });
    });
  });

  // create_event, list_my_events and the four tables S-02 adds (D-110, arch:event, arch:venue,
  // arch:sub_event, arch:membership), through the store the API uses.
  describe('event, venue, sub_event and membership in the dev project', () => {
    const store = createEventStore(db);
    const events: string[] = [];
    const HOUR = 60 * 60 * 1000;
    // A deleted_at `days` days and `beforeMs` more before now. A negative beforeMs is later.
    const daysAgo = (days: number, beforeMs: number) =>
      new Date(Date.now() - days * 24 * HOUR - beforeMs).toISOString();
    const T0 = Date.parse('2026-12-10T14:00:00.000Z');
    const iso = (ms: number) => new Date(ms).toISOString();

    afterAll(async () => {
      // Deleting the event deletes its venues, sub-events, memberships and media with it. A failure
      // fails the suite, since the accounts behind those rows cannot be deleted either.
      if (events.length > 0) {
        const { error } = await admin.from('event').delete().in('id', events);
        if (error) {
          throw new Error(`Could not delete the test events: ${error.message}`);
        }
      }
    });

    // A sub-event at the slider's starting radius, unless the case sets its own (D-111).
    function subEvent(
      fields: Omit<SubEventInput, 'verificationRadiusM'> & { verificationRadiusM?: number },
    ): SubEventInput {
      return { verificationRadiusM: VERIFICATION_RADIUS_DEFAULT_M, ...fields };
    }

    function request(overrides: Partial<CreateEventRequest> = {}): CreateEventRequest {
      return {
        requestId: randomUUID(),
        name: 'RLS Test Wedding',
        type: 'wedding',
        description: '',
        approvalMode: 'auto',
        venues: [
          { name: 'Pearl Continental', lat: 31.5546, lng: 74.3572 },
          { name: 'Family Home', lat: 31.52, lng: 74.35 },
        ],
        subEvents: [
          subEvent({
            name: 'Mehndi',
            description: 'Yellow dress code',
            startsAt: iso(T0),
            endsAt: iso(T0 + 4 * HOUR),
            venueIndex: 1,
            verificationRadiusM: 300,
          }),
          subEvent({
            name: 'Baraat',
            startsAt: iso(T0 + 24 * HOUR),
            endsAt: iso(T0 + 30 * HOUR),
            venueIndex: 0,
            verificationRadiusM: 150,
          }),
          subEvent({
            name: 'Walima',
            startsAt: iso(T0 + 48 * HOUR),
            endsAt: iso(T0 + 52 * HOUR),
            venueIndex: 0,
          }),
        ],
        ...overrides,
      };
    }

    async function create(userId: string, body: CreateEventRequest = request()) {
      const result = await store.create(userId, body);
      if (result.outcome === 'created') {
        events.push(result.event.id);
      }
      return result;
    }

    async function createdEvent(userId: string, body?: CreateEventRequest) {
      const result = await create(userId, body);
      if (result.outcome !== 'created') {
        throw new Error(`expected created, got ${result.outcome}`);
      }
      return result.event;
    }

    async function eventsWithRequestId(requestId: string) {
      const result = await admin.from('event').select('id').eq('create_request_id', requestId);
      expect(result.error).toBeNull();
      return result.data ?? [];
    }

    async function addMember(eventId: string, userId: string, role: string, status: string) {
      const result = await admin
        .from('membership')
        .insert({ event_id: eventId, user_id: userId, role, status });
      expect(result.error).toBeNull();
    }

    it('creates the event, its venues, its sub-events and the Admin row in one call', async () => {
      const a = await createNamedUser();
      const body = request();
      const event = await createdEvent(a.id, body);
      expect(event).toEqual({
        id: expect.any(String),
        name: 'RLS Test Wedding',
        type: 'wedding',
        role: 'admin',
        coverKey: null,
        startsAt: iso(T0),
        endsAt: iso(T0 + 52 * HOUR),
        archivedAt: null,
        albumOpen: false,
        deletedAt: null,
      });

      const row = await admin
        .from('event')
        .select(
          'name, type, description, cover_key, approval_mode, album_open, create_request_id, deleted_at, archived_at',
        )
        .eq('id', event.id)
        .single();
      expect(row.error).toBeNull();
      expect(row.data).toMatchObject({
        name: 'RLS Test Wedding',
        type: 'wedding',
        // An empty description is stored as none.
        description: null,
        cover_key: null,
        approval_mode: 'auto',
        album_open: false,
        create_request_id: body.requestId,
        deleted_at: null,
        archived_at: null,
      });

      const venues = await admin
        .from('venue')
        .select('id, name, lat, lng, qr_secret')
        .eq('event_id', event.id);
      expect(venues.error).toBeNull();
      const venueRows = (venues.data ?? []) as {
        id: string;
        name: string;
        lat: number;
        lng: number;
        qr_secret: string;
      }[];
      expect(venueRows).toHaveLength(2);
      const hotel = venueRows.find((v) => v.name === 'Pearl Continental');
      const home = venueRows.find((v) => v.name === 'Family Home');
      expect([hotel?.lat, hotel?.lng]).toEqual([31.5546, 74.3572]);
      for (const venue of venueRows) {
        // PostgREST returns bytea as \x and its hex: 32 bytes is 64 hex digits.
        expect(venue.qr_secret).toMatch(/^\\x[0-9a-f]{64}$/);
      }
      expect(new Set(venueRows.map((v) => v.qr_secret)).size).toBe(2);

      const subEvents = await admin
        .from('sub_event')
        .select('name, description, starts_at, ends_at, venue_id, verification_radius_m')
        .eq('event_id', event.id);
      expect(subEvents.error).toBeNull();
      const byEvent = new Map(
        (subEvents.data ?? []).map((s: { name: string }) => [s.name, s as Record<string, unknown>]),
      );
      expect(byEvent.get('Mehndi')).toMatchObject({
        description: 'Yellow dress code',
        venue_id: home?.id,
        verification_radius_m: 300,
      });
      expect(new Date(byEvent.get('Mehndi')?.starts_at as string).toISOString()).toBe(iso(T0));
      // Two sub-events at one hall share its one venue row, and so its one QR, and each keeps
      // its own radius (D-111).
      expect(byEvent.get('Baraat')).toMatchObject({
        description: null,
        venue_id: hotel?.id,
        verification_radius_m: 150,
      });
      expect(byEvent.get('Walima')).toMatchObject({
        venue_id: hotel?.id,
        verification_radius_m: VERIFICATION_RADIUS_DEFAULT_M,
      });

      const members = await admin
        .from('membership')
        .select('user_id, role, status, admin_verified_at, last_viewed_at')
        .eq('event_id', event.id);
      expect(members.data).toEqual([
        {
          user_id: a.id,
          role: 'admin',
          status: 'active',
          admin_verified_at: null,
          last_viewed_at: null,
        },
      ]);
    });

    it('stores the approval mode the wizard chose', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
      const row = await admin.from('event').select('approval_mode').eq('id', event.id).single();
      expect(row.error).toBeNull();
      expect(row.data).toEqual({ approval_mode: 'manual' });
    });

    it('returns the first event when the same caller repeats a requestId', async () => {
      const a = await createNamedUser();
      const body = request();
      const first = await createdEvent(a.id, body);
      const again = await create(a.id, { ...body, name: 'Renamed on retry' });
      expect(again).toEqual({ outcome: 'repeated', event: first });
      await expect(eventsWithRequestId(body.requestId)).resolves.toHaveLength(1);
    });

    it('makes one event when two creates with one requestId arrive at once', async () => {
      const a = await createNamedUser();
      const body = request();
      const results = await Promise.all([create(a.id, body), create(a.id, body)]);
      expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'repeated']);
      const ids = results.map((r) => ('event' in r ? r.event.id : null));
      expect(ids[0]).toBe(ids[1]);
      await expect(eventsWithRequestId(body.requestId)).resolves.toHaveLength(1);
    });

    it("never returns A's event to B reusing A's requestId", async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const body = request();
      const first = await createdEvent(a.id, body);
      await expect(create(b.id, { ...body, name: 'B event' })).resolves.toEqual({
        outcome: 'taken',
      });
      await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([{ id: first.id }]);
      await expect(store.listForMember(b.id)).resolves.toEqual([]);
    });

    it('answers no_account for a user id with no account, and leaves nothing behind', async () => {
      const body = request();
      await expect(create(randomUUID(), body)).resolves.toEqual({ outcome: 'no_account' });
      await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
    });

    it('lists an event to active members only, and a deleted one only inside its window', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const body = request();
      const event = await createdEvent(a.id, body);
      await expect(store.listForMember(b.id)).resolves.toEqual([]);

      await addMember(event.id, b.id, 'guest', 'pending');
      for (const status of ['pending', 'blocked', 'removed']) {
        await admin
          .from('membership')
          .update({ status })
          .eq('event_id', event.id)
          .eq('user_id', b.id);
        await expect(store.listForMember(b.id)).resolves.toEqual([]);
      }

      await admin
        .from('membership')
        .update({ status: 'active' })
        .eq('event_id', event.id)
        .eq('user_id', b.id);
      await expect(store.listForMember(b.id)).resolves.toEqual([
        { ...event, role: 'guest', lastViewedAt: null, latestActivityAt: null },
      ]);

      // Inside the 14-day window the Admin and a Guest still find it, marked deleted (D-185).
      const deletedAt = new Date().toISOString();
      await admin.from('event').update({ deleted_at: deletedAt }).eq('id', event.id);
      await expect(store.listForMember(a.id)).resolves.toEqual([
        { ...event, deletedAt, lastViewedAt: null, latestActivityAt: null },
      ]);
      await expect(store.listForMember(b.id)).resolves.toEqual([
        { ...event, role: 'guest', deletedAt, lastViewedAt: null, latestActivityAt: null },
      ]);
      // A retry of the create that made it finds it gone, rather than returning a deleted event,
      // although list_my_events still lists it to the Admin (arch:event).
      await expect(create(a.id, body)).resolves.toEqual({ outcome: 'gone' });

      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', event.id);
      await expect(store.listForMember(a.id)).resolves.toEqual([]);
      await expect(store.listForMember(b.id)).resolves.toEqual([]);
      await expect(create(a.id, body)).resolves.toEqual({ outcome: 'gone' });
    });

    // deleted_event_readable, through list_my_events and get_my_event (D-184, D-185). The window is
    // now() < deleted_at + 14 days, so an hour either side of day 14 tests its edge without
    // depending on the test machine's clock agreeing with the database's to the second.
    it('answers a deleted event to its Admin and Guests for 14 days, and to a Photographer never', async () => {
      const [a, g, p] = [await createNamedUser(), await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      const row = async (userId: string) => {
        const result = await admin.rpc('get_my_event', {
          p_event_id: event.id,
          p_user_id: userId,
        });
        expect(result.error).toBeNull();
        return (result.data as { id: string | null; deleted_at: string | null }[])[0];
      };
      const listed = async (userId: string) =>
        (await store.listForMember(userId)).map((listedEvent) => listedEvent.id);

      const inside = daysAgo(14, -HOUR);
      await admin.from('event').update({ deleted_at: inside }).eq('id', event.id);
      for (const userId of [a.id, g.id]) {
        const shown = await row(userId);
        expect(shown?.id).toBe(event.id);
        expect(new Date(shown?.deleted_at ?? '').toISOString()).toBe(inside);
        await expect(listed(userId)).resolves.toEqual([event.id]);
      }
      await expect(row(p.id)).resolves.toMatchObject({ deleted: true, id: null, deleted_at: null });
      await expect(listed(p.id)).resolves.toEqual([]);

      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', event.id);
      for (const userId of [a.id, g.id, p.id]) {
        await expect(row(userId)).resolves.toMatchObject({
          deleted: true,
          id: null,
          deleted_at: null,
        });
        await expect(listed(userId)).resolves.toEqual([]);
      }
    });

    // The API's readable-member check reads findAccess, which asks deleted_event_readable (D-185).
    // The strict check reads the same row and refuses any deleted event.
    it('reads the window into findAccess for each role, an hour either side of day 14', async () => {
      const [a, g, p, r] = [
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
        await createNamedUser(),
      ];
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'active');
      await addMember(event.id, p.id, 'photographer', 'active');
      await addMember(event.id, r.id, 'guest', 'removed');
      const stranger = (await createNamedUser()).id;
      const readable = async (userId: string) =>
        (await store.findAccess(event.id, userId))?.readable;

      for (const userId of [a.id, g.id, p.id, r.id, stranger]) {
        await expect(readable(userId)).resolves.toBe(true);
      }
      await expect(store.findAccess(event.id, g.id)).resolves.toEqual({
        deleted: false,
        albumOpen: false,
        readable: true,
        membership: { role: 'guest', status: 'active' },
      });

      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, -HOUR) })
        .eq('id', event.id);
      await expect(readable(a.id)).resolves.toBe(true);
      await expect(readable(g.id)).resolves.toBe(true);
      // The function sees the role alone; the check adds that the membership is active.
      await expect(readable(r.id)).resolves.toBe(true);
      await expect(store.findAccess(event.id, r.id)).resolves.toMatchObject({
        deleted: true,
        membership: { role: 'guest', status: 'removed' },
      });
      await expect(readable(p.id)).resolves.toBe(false);
      await expect(store.findAccess(event.id, stranger)).resolves.toEqual({
        deleted: true,
        albumOpen: false,
        readable: false,
        membership: null,
      });

      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', event.id);
      for (const userId of [a.id, g.id, p.id, r.id, stranger]) {
        await expect(readable(userId)).resolves.toBe(false);
      }
      await expect(store.findAccess(randomUUID(), a.id)).resolves.toBeNull();
    });

    // POST /events/{eventId}/delete and /archive, each one update filtered on deleted_at (D-185).
    it('deletes and archives with one filtered update each, answering the time already set on a repeat', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const column = async (name: 'deleted_at' | 'archived_at' | 'album_open') => {
        const row = await admin.from('event').select(name).eq('id', event.id).single();
        expect(row.error).toBeNull();
        return (row.data as Record<string, unknown>)[name];
      };
      await admin.from('event').update({ album_open: true }).eq('id', event.id);

      const archived = await store.markArchived(event.id);
      expect(archived?.changed).toBe(true);
      const archivedAt = archived?.at;
      expect(new Date(String(await column('archived_at'))).toISOString()).toBe(archivedAt);
      // Archive leaves the album as it is (D-122).
      await expect(column('album_open')).resolves.toBe(true);
      // A repeat answers the same time and says it wrote nothing, so it sends no second push.
      await expect(store.markArchived(event.id)).resolves.toEqual({
        at: archivedAt,
        changed: false,
      });

      // An archived event can be deleted, and the archive time stays.
      const deleted = await store.markDeleted(event.id);
      expect(deleted?.changed).toBe(true);
      const deletedAt = deleted?.at;
      expect(new Date(String(await column('deleted_at'))).toISOString()).toBe(deletedAt);
      await expect(store.markDeleted(event.id)).resolves.toEqual({
        at: deletedAt,
        changed: false,
      });
      expect(new Date(String(await column('archived_at'))).toISOString()).toBe(archivedAt);

      // A deleted event takes no archive, inside the window too.
      const second = await createdEvent(a.id);
      const secondDeleted = await store.markDeleted(second.id);
      expect(secondDeleted).not.toBeNull();
      await expect(store.markArchived(second.id)).resolves.toBeNull();
      const row = await admin.from('event').select('archived_at').eq('id', second.id).single();
      expect(row.data).toEqual({ archived_at: null });

      await expect(store.markDeleted(randomUUID())).resolves.toBeNull();
      await expect(store.markArchived(randomUUID())).resolves.toBeNull();
    });

    it('answers two deletes at once with one deleted_at', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const [first, second] = await Promise.all([
        store.markDeleted(event.id),
        store.markDeleted(event.id),
      ]);
      // One write set it; the other found it set. Only one of them sends the push.
      expect(first?.at).toBeDefined();
      expect(second?.at).toBe(first?.at);
      expect([first?.changed, second?.changed].sort()).toEqual([false, true]);
    });

    it('keeps a deleted event from a member who is not active, inside the window too', async () => {
      const [a, g] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      await addMember(event.id, g.id, 'guest', 'pending');
      await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
      for (const status of ['pending', 'blocked', 'removed']) {
        await admin
          .from('membership')
          .update({ status })
          .eq('event_id', event.id)
          .eq('user_id', g.id);
        const result = await admin.rpc('get_my_event', { p_event_id: event.id, p_user_id: g.id });
        expect(result.error).toBeNull();
        expect(result.data).toEqual([
          expect.objectContaining({ deleted: true, status, id: null, deleted_at: null }),
        ]);
        await expect(store.listForMember(g.id)).resolves.toEqual([]);
      }
    });

    // get_my_event, read for GET /events/{eventId} (D-118).
    it('reads one event for an active member, and for nobody once soft-deleted', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
        deleted: false,
        membership: { role: 'admin', status: 'active' },
        event,
        verification: { everySubEvent: true, subEventIds: [] },
        dnpActivatedAt: null,
      });
      await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
        deleted: false,
        membership: null,
        event: null,
        verification: null,
        dnpActivatedAt: null,
      });

      await addMember(event.id, b.id, 'photographer', 'pending');
      for (const status of ['pending', 'blocked', 'removed'] as const) {
        await admin
          .from('membership')
          .update({ status })
          .eq('event_id', event.id)
          .eq('user_id', b.id);
        await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
          deleted: false,
          membership: { role: 'photographer', status },
          event: null,
          verification: null,
          dnpActivatedAt: null,
        });
      }

      await admin
        .from('membership')
        .update({ status: 'active' })
        .eq('event_id', event.id)
        .eq('user_id', b.id);
      const forB = await store.findForCaller(event.id, b.id);
      expect(forB?.event).toEqual({ ...event, role: 'photographer' });
      // The same event, span included, that GET /events lists, plus the dot's two timestamps.
      await expect(store.listForMember(b.id)).resolves.toEqual([
        { ...forB!.event!, lastViewedAt: null, latestActivityAt: null },
      ]);

      const deletedAt = new Date().toISOString();
      await admin.from('event').update({ deleted_at: deletedAt }).eq('id', event.id);
      // Inside the 14-day window the Admin still reads the deleted event; a Photographer loses it
      // immediately, and from day 15 the Admin loses it too (D-185).
      await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
        deleted: true,
        membership: { role: 'admin', status: 'active' },
        event: { ...event, deletedAt },
        verification: { everySubEvent: true, subEventIds: [] },
        dnpActivatedAt: null,
      });
      await expect(store.findForCaller(event.id, b.id)).resolves.toEqual({
        deleted: true,
        membership: { role: 'photographer', status: 'active' },
        event: null,
        verification: null,
        dnpActivatedAt: null,
      });
      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', event.id);
      await expect(store.findForCaller(event.id, a.id)).resolves.toEqual({
        deleted: true,
        membership: { role: 'admin', status: 'active' },
        event: null,
        verification: null,
        dnpActivatedAt: null,
      });
    });

    it('finds nothing for an event id that does not exist', async () => {
      const a = await createNamedUser();
      await expect(store.findForCaller(randomUUID(), a.id)).resolves.toBeNull();
    });

    it("never hands the API a refused caller's view of the event's name or cover", async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const coverKey = `events/${event.id}/cover_${randomUUID()}.jpg`;
      const coverPublicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
      await admin.from('event').update({ cover_key: coverKey }).eq('id', event.id);
      const hidden = {
        id: null,
        name: null,
        type: null,
        cover_key: null,
        starts_at: null,
        ends_at: null,
        archived_at: null,
        every_sub_event: null,
        verified_sub_event_ids: null,
        // Withheld with the rest, so a refused caller learns nothing about the album (D-161).
        album_open: null,
        dnp_activated_at: null,
        deleted_at: null,
      };
      const row = async (userId: string) => {
        const result = await admin.rpc('get_my_event', {
          p_event_id: event.id,
          p_user_id: userId,
        });
        expect(result.error).toBeNull();
        expect(result.data).toHaveLength(1);
        return (result.data as unknown[])[0];
      };

      await expect(row(b.id)).resolves.toEqual({
        deleted: false,
        role: null,
        status: null,
        ...hidden,
      });
      await addMember(event.id, b.id, 'guest', 'pending');
      await expect(row(b.id)).resolves.toEqual({
        deleted: false,
        role: 'guest',
        status: 'pending',
        ...hidden,
      });
      // Unprocessed cover stays withheld until cover_process sets cover_processed_at (D-213).
      await expect(row(a.id)).resolves.toMatchObject({
        name: 'RLS Test Wedding',
        cover_key: null,
        album_open: false,
      });
      await admin
        .from('event')
        .update({
          cover_public_key: coverPublicKey,
          cover_version: 1,
          cover_processed_at: new Date().toISOString(),
        })
        .eq('id', event.id);
      await expect(row(a.id)).resolves.toMatchObject({
        name: 'RLS Test Wedding',
        cover_key: coverPublicKey,
        album_open: false,
      });

      // The Admin keeps the event for 14 days after deletion (D-185), and from day 15 gets nothing.
      await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
      await expect(row(a.id)).resolves.toMatchObject({ deleted: true, cover_key: coverPublicKey });
      await expect(row(b.id)).resolves.toEqual({
        deleted: true,
        role: 'guest',
        status: 'pending',
        ...hidden,
      });
      await admin
        .from('event')
        .update({ deleted_at: daysAgo(14, HOUR) })
        .eq('id', event.id);
      await expect(row(a.id)).resolves.toEqual({
        deleted: true,
        role: 'admin',
        status: 'active',
        ...hidden,
      });
    });

    it('reads an archived event as usual, with the time it was archived', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const archivedAt = '2026-12-20T09:30:00.123Z';
      await admin.from('event').update({ archived_at: archivedAt }).eq('id', event.id);
      const found = await store.findForCaller(event.id, a.id);
      expect(found?.event).toEqual({ ...event, archivedAt });
    });

    it('lists an archived event with the time it was archived', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const archivedAt = '2026-12-20T09:30:00.123Z';
      await admin.from('event').update({ archived_at: archivedAt }).eq('id', event.id);
      await expect(store.listForMember(a.id)).resolves.toEqual([
        { ...event, archivedAt, lastViewedAt: null, latestActivityAt: null },
      ]);
    });

    it.each([
      ['no sub-events', { subEvents: [] }],
      [
        '16 sub-events',
        {
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: Array.from({ length: 16 }, (_, i) =>
            subEvent({
              name: `Sub-event ${i + 1}`,
              startsAt: iso(T0 + i * HOUR),
              endsAt: iso(T0 + i * HOUR + HOUR / 2),
              venueIndex: 0,
            }),
          ),
        },
      ],
      [
        'a span one millisecond over 336 hours',
        {
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: [
            subEvent({ name: 'First', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
            subEvent({
              name: 'Last',
              startsAt: iso(T0 + 2 * HOUR),
              endsAt: iso(T0 + MAX_EVENT_SPAN_MS + 1),
              venueIndex: 0,
            }),
          ],
        },
      ],
      ...[49, 2001, 200.5, null].map((radius): [string, Partial<CreateEventRequest>] => [
        `a sub-event radius of ${radius} m`,
        {
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: [
            {
              name: 'Nikkah',
              startsAt: iso(T0),
              endsAt: iso(T0 + HOUR),
              venueIndex: 0,
              // Cast: the contract refuses each of these before the API ever calls the function.
              verificationRadiusM: radius as unknown as number,
            },
          ],
        },
      ]),
      [
        'a first venue no sub-event uses',
        {
          // Two sub-events for two venues, so the venue count passes and only this check fails.
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 1 }),
            subEvent({
              name: 'Walima',
              startsAt: iso(T0 + 2 * HOUR),
              endsAt: iso(T0 + 3 * HOUR),
              venueIndex: 1,
            }),
          ],
        },
      ],
      [
        'more venues than sub-events',
        {
          venues: [
            { name: 'Hall', lat: 31.5, lng: 74.3 },
            { name: 'Lawn', lat: 31.6, lng: 74.3 },
            { name: 'Home', lat: 31.7, lng: 74.3 },
          ],
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
            subEvent({
              name: 'Walima',
              startsAt: iso(T0 + 2 * HOUR),
              endsAt: iso(T0 + 3 * HOUR),
              venueIndex: 1,
            }),
          ],
        },
      ],
      [
        'an unknown approval mode',
        { approvalMode: 'invite_only' as CreateEventRequest['approvalMode'] },
      ],
      ['no approval mode', { approvalMode: null as unknown as CreateEventRequest['approvalMode'] }],
      [
        'an extra venue no sub-event uses',
        {
          subEvents: [
            subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 0 }),
          ],
        },
      ],
      [
        'a venue index out of range',
        {
          subEvents: [
            subEvent({ name: 'Walima', startsAt: iso(T0), endsAt: iso(T0 + HOUR), venueIndex: 2 }),
          ],
        },
      ],
      [
        'a sub-event ending when it starts',
        {
          venues: [{ name: 'Hall', lat: 31.5, lng: 74.3 }],
          subEvents: [
            subEvent({ name: 'Nikkah', startsAt: iso(T0), endsAt: iso(T0), venueIndex: 0 }),
          ],
        },
      ],
      ['a name with spaces around it', { name: ' Padded ' }],
      ['an 81-character name', { name: 'a'.repeat(81) }],
      ['an unknown type', { type: 'party' as CreateEventRequest['type'] }],
    ])(
      'refuses %s in SQL too, and leaves no rows, if the contract check is ever skipped',
      async (_case, overrides) => {
        const a = await createNamedUser();
        const body = request(overrides);
        const result = await admin.rpc('create_event', createEventParams(a.id, body));
        expect(result.error).not.toBeNull();
        await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
        await expect(store.listForMember(a.id)).resolves.toEqual([]);
      },
    );

    it('keeps exactly one Admin per event, and keeps it active', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const second = await admin
        .from('membership')
        .insert({ event_id: event.id, user_id: b.id, role: 'admin', status: 'active' });
      expect(second.error?.code).toBe('23505');

      const demoted = await admin
        .from('membership')
        .update({ status: 'removed' })
        .eq('event_id', event.id)
        .eq('user_id', a.id);
      expect(demoted.error?.code).toBe('23514');

      const twice = await admin
        .from('membership')
        .insert({ event_id: event.id, user_id: a.id, role: 'guest', status: 'active' });
      expect(twice.error?.code).toBe('23505');
    });

    async function firstVenue(eventId: string): Promise<string> {
      const venue = await admin
        .from('venue')
        .select('id')
        .eq('event_id', eventId)
        .limit(1)
        .single();
      expect(venue.error).toBeNull();
      return (venue.data as { id: string }).id;
    }

    it("refuses a sub-event at another event's venue", async () => {
      const a = await createNamedUser();
      const [mine, theirs] = [await createdEvent(a.id), await createdEvent(a.id)];
      const result = await admin.from('sub_event').insert({
        event_id: mine.id,
        name: 'Borrowed hall',
        starts_at: iso(T0),
        ends_at: iso(T0 + HOUR),
        venue_id: await firstVenue(theirs.id),
      });
      expect(result.error?.code).toBe('23503');
    });

    it('gives a sub-event written with no radius 200 m, and refuses one outside 50 to 2000', async () => {
      const a = await createNamedUser();
      const event = await createdEvent(a.id);
      const venueId = await firstVenue(event.id);
      const row = {
        event_id: event.id,
        name: 'Added later',
        starts_at: iso(T0 + 60 * HOUR),
        ends_at: iso(T0 + 61 * HOUR),
        venue_id: venueId,
      };

      const plain = await admin
        .from('sub_event')
        .insert(row)
        .select('verification_radius_m')
        .single();
      expect(plain.error).toBeNull();
      expect(plain.data).toEqual({ verification_radius_m: VERIFICATION_RADIUS_DEFAULT_M });

      for (const radius of [49, 2001]) {
        const refused = await admin
          .from('sub_event')
          .insert({ ...row, verification_radius_m: radius });
        expect(refused.error?.code).toBe('23514');
      }
    });

    it("sets a cover only inside the event's own cover keys, and never on a deleted event", async () => {
      const a = await createNamedUser();
      const [event, other] = [await createdEvent(a.id), await createdEvent(a.id)];

      const key = `events/${event.id}/cover_${randomUUID()}.jpg`;
      const publicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
      await expect(store.setCover(event.id, key)).resolves.toBe(true);
      // Unprocessed cover stays hidden from list_my_events until cover_process finishes (D-213).
      const [beforeBlur] = (await store.listForMember(a.id)).filter((e) => e.id === event.id);
      expect(beforeBlur?.coverKey).toBeNull();
      await admin
        .from('event')
        .update({
          cover_public_key: publicKey,
          cover_version: 1,
          cover_processed_at: new Date().toISOString(),
        })
        .eq('id', event.id);
      const [listed] = (await store.listForMember(a.id)).filter((e) => e.id === event.id);
      expect(listed?.coverKey).toBe(publicKey);

      const foreign = await admin
        .from('event')
        .update({ cover_key: `events/${other.id}/cover_${randomUUID()}.jpg` })
        .eq('id', event.id);
      expect(foreign.error?.code).toBe('23514');

      await expect(store.findAccess(event.id, a.id)).resolves.toEqual({
        deleted: false,
        albumOpen: false,
        readable: true,
        membership: { role: 'admin', status: 'active' },
      });
      await admin.from('event').update({ deleted_at: new Date().toISOString() }).eq('id', event.id);
      await expect(
        store.setCover(event.id, `events/${event.id}/cover_${randomUUID()}.jpg`),
      ).resolves.toBe(false);
      await expect(store.findAccess(event.id, a.id)).resolves.toEqual({
        deleted: true,
        albumOpen: false,
        readable: true,
        membership: { role: 'admin', status: 'active' },
      });
      await expect(store.findAccess(randomUUID(), a.id)).resolves.toBeNull();
    });

    it('shows the publishable key no rows and a signed-in member only their own event, and lets neither write or call a function', async () => {
      const [a, b] = [await createNamedUser(), await createNamedUser()];
      const event = await createdEvent(a.id);
      const invite = await admin
        .from('invite')
        .select('token, shortcode')
        .eq('event_id', event.id)
        .eq('role', 'guest')
        .single();
      expect(invite.error).toBeNull();
      const { token, shortcode } = invite.data as { token: string; shortcode: string };
      const clients = [
        anon,
        // The event's own Admin, who still reads nothing directly (root invariant 14).
        await signedInClient(a),
      ];

      for (const [index, client] of clients.entries()) {
        for (const table of ['event', 'venue', 'sub_event', 'membership', 'invite'] as const) {
          const read = await client.from(table).select('*');
          expect(read.error).toBeNull();
          // event's SELECT policy shows the signed-in Admin their own event's row, for Realtime
          // alone (D-161). The other four tables have no policy.
          if (table === 'event' && index === 1) {
            expect(
              z
                .array(z.object({ id: z.uuid() }))
                .parse(read.data)
                .map((r) => r.id),
            ).toEqual([event.id]);
          } else {
            expect(read.data).toEqual([]);
          }
        }

        await client.from('event').update({ name: 'Changed', album_open: true }).eq('id', event.id);
        await client.from('venue').update({ name: 'Changed' }).eq('event_id', event.id);
        await client.from('sub_event').update({ name: 'Changed' }).eq('event_id', event.id);
        await client.from('membership').update({ role: 'guest' }).eq('event_id', event.id);
        await client
          .from('invite')
          .update({ revoked_at: new Date().toISOString() })
          .eq('event_id', event.id);
        await client.from('invite').insert({
          event_id: event.id,
          role: 'photographer',
          token: randomBytes(32).toString('base64url'),
          shortcode: 'AB3K7X',
          revoked_at: new Date().toISOString(),
        });
        for (const table of ['invite', 'sub_event', 'venue', 'membership', 'event'] as const) {
          const column = table === 'event' ? 'id' : 'event_id';
          await client.from(table).delete().eq(column, event.id);
        }
        await client.from('membership').insert({
          event_id: event.id,
          user_id: a.id,
          role: 'photographer',
          status: 'active',
        });

        const body = request();
        const createCall = await client.rpc('create_event', createEventParams(a.id, body));
        expect(createCall.error).not.toBeNull();
        await expect(eventsWithRequestId(body.requestId)).resolves.toEqual([]);
        const listCall = await client.rpc('list_my_events', { p_user_id: a.id });
        expect(listCall.error).not.toBeNull();
        expect(listCall.data).toBeNull();
        const getCall = await client.rpc('get_my_event', {
          p_event_id: event.id,
          p_user_id: a.id,
        });
        expect(getCall.error).not.toBeNull();
        expect(getCall.data).toBeNull();
        const albumCall = await client.rpc('album_status', { p_event_id: event.id });
        expect(albumCall.error).not.toBeNull();
        expect(albumCall.data).toBeNull();
        const windowCall = await client.rpc('deleted_event_readable', {
          p_deleted_at: new Date().toISOString(),
          p_role: 'guest',
        });
        expect(windowCall.error).not.toBeNull();
        expect(windowCall.data).toBeNull();
        // join_event takes the user as a parameter, so a caller who could run it could put anyone
        // into any event, past the cap. resolve_invite would read anyone's membership.
        const joinCall = await client.rpc(
          'join_event',
          joinEventParams(b.id, { token }, MAX_ACTIVE_GUESTS),
        );
        expect(joinCall.error).not.toBeNull();
        const resolveCall = await client.rpc(
          'resolve_invite',
          resolveInviteParams({ token }, a.id),
        );
        expect(resolveCall.error).not.toBeNull();
        expect(resolveCall.data).toBeNull();
        const issueCall = await client.rpc('issue_invite', {
          p_event_id: event.id,
          p_role: 'guest',
        });
        expect(issueCall.error).not.toBeNull();
        const tokenCall = await client.rpc('new_invite_token');
        expect(tokenCall.error).not.toBeNull();
        const shortcodeCall = await client.rpc('new_invite_shortcode');
        expect(shortcodeCall.error).not.toBeNull();
      }

      await expect(store.listForMember(a.id)).resolves.toEqual([
        { ...event, lastViewedAt: null, latestActivityAt: null },
      ]);
      const counts = await Promise.all(
        (['venue', 'sub_event', 'membership'] as const).map((table) =>
          admin.from(table).select('id', { count: 'exact', head: true }).eq('event_id', event.id),
        ),
      );
      expect(counts.map((c) => c.count)).toEqual([2, 3, 1]);
      const live = await admin
        .from('invite')
        .select('role, token, shortcode')
        .eq('event_id', event.id)
        .is('revoked_at', null);
      expect(live.data).toHaveLength(2);
      expect(live.data).toContainEqual({ role: 'guest', token, shortcode });
      const all = await admin
        .from('invite')
        .select('id', { count: 'exact', head: true })
        .eq('event_id', event.id);
      expect(all.count).toBe(2);
      const names = await admin.from('venue').select('name').eq('event_id', event.id);
      expect((names.data ?? []).map((v: { name: string }) => v.name).sort()).toEqual([
        'Family Home',
        'Pearl Continental',
      ]);
      // About 60 calls in a row, each a round trip through the SSH tunnel, on a pool other tests
      // share. Alone it takes about 19 s; beside 15 others it passed 30 s in 3 of 6 runs.
    }, 60_000);

    describe('invite, join_event and join requests', () => {
      const invites = createInviteStore(db);

      interface InviteRow {
        id: string;
        role: string;
        token: string;
        shortcode: string;
      }

      interface MembershipRow {
        role: string;
        status: string;
        admin_verified_at: string | null;
        requested_at: string;
      }

      function newToken(): string {
        return randomBytes(32).toString('base64url');
      }

      function newCode(): string {
        return Array.from(randomBytes(6), (byte) => SHORTCODE_ALPHABET[byte % 31]).join('');
      }

      // The event's one live Guest invite and one live Photographer invite.
      async function liveInvites(eventId: string) {
        const result = await admin
          .from('invite')
          .select('id, role, token, shortcode')
          .eq('event_id', eventId)
          .is('revoked_at', null);
        expect(result.error).toBeNull();
        const rows = (result.data ?? []) as InviteRow[];
        const guest = rows.find((r) => r.role === 'guest');
        const photographer = rows.find((r) => r.role === 'photographer');
        if (rows.length !== 2 || guest === undefined || photographer === undefined) {
          throw new Error(`expected one live invite per role, got ${JSON.stringify(rows)}`);
        }
        return { guest, photographer };
      }

      async function membershipRow(eventId: string, userId: string): Promise<MembershipRow | null> {
        const result = await admin
          .from('membership')
          .select('role, status, admin_verified_at, requested_at')
          .eq('event_id', eventId)
          .eq('user_id', userId)
          .maybeSingle();
        expect(result.error).toBeNull();
        return result.data;
      }

      async function setEvent(eventId: string, fields: Record<string, unknown>) {
        const result = await admin.from('event').update(fields).eq('id', eventId);
        expect(result.error).toBeNull();
      }

      async function activeGuests(eventId: string) {
        const result = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eventId)
          .eq('role', 'guest')
          .eq('status', 'active');
        expect(result.error).toBeNull();
        return result.count;
      }

      describe('S-05 invite management', () => {
        const management = createInviteManagementStore(db);

        it('refuses another Admin, wrong roles and inactive or absent members without writes', async () => {
          const owner = await createNamedUser();
          const outsider = await createNamedUser();
          const event = await createdEvent(owner.id);
          await createdEvent(outsider.id);
          const before = await liveInvites(event.id);
          for (const [role, status, outcome] of [
            ['guest', 'active', 'wrong_role'],
            ['photographer', 'active', 'wrong_role'],
            ['guest', 'pending', 'not_member'],
            ['guest', 'blocked', 'not_member'],
            ['guest', 'removed', 'not_member'],
          ] as const) {
            const actor = await createNamedUser();
            const inserted = await admin
              .from('membership')
              .insert({ event_id: event.id, user_id: actor.id, role, status });
            expect(inserted.error).toBeNull();
            await expect(management.list(event.id, actor.id)).resolves.toEqual({ outcome });
            await expect(
              management.regenerate(event.id, actor.id, {
                role: 'guest',
                expectedInviteId: before.guest.id,
              }),
            ).resolves.toEqual({ outcome });
          }
          for (const actor of [outsider.id, randomUUID()]) {
            await expect(management.list(event.id, actor)).resolves.toEqual({
              outcome: 'not_member',
            });
            await expect(
              management.regenerate(event.id, actor, {
                role: 'guest',
                expectedInviteId: before.guest.id,
              }),
            ).resolves.toEqual({ outcome: 'not_member' });
          }
          expect(await liveInvites(event.id)).toEqual(before);
        });

        it('refuses direct management RPCs and invite reads for anon and authenticated clients', async () => {
          const owner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          for (const client of [anon, await signedInClient(owner)]) {
            for (const [name, params] of [
              ['list_event_invites', { p_event_id: event.id, p_actor_id: owner.id }],
              [
                'regenerate_event_invite',
                {
                  p_event_id: event.id,
                  p_actor_id: owner.id,
                  p_role: 'guest',
                  p_expected_invite_id: before.guest.id,
                },
              ],
            ] as const) {
              const result = await client.rpc(name, params);
              expect(result.error?.code).toBe('42501');
            }
            const read = await client.from('invite').select('*').eq('event_id', event.id);
            expect(read.error).toBeNull();
            expect(read.data).toEqual([]);
          }
          expect(await liveInvites(event.id)).toEqual(before);
        });

        it('refuses stale, cross-event and cross-role expected ids without replacing anything', async () => {
          const owner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const other = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          const foreign = await liveInvites(other.id);
          for (const id of [randomUUID(), foreign.guest.id, before.photographer.id]) {
            await expect(
              management.regenerate(event.id, owner.id, { role: 'guest', expectedInviteId: id }),
            ).resolves.toEqual({ outcome: 'invite_changed' });
          }
          expect(await liveInvites(event.id)).toEqual(before);
          expect(await liveInvites(other.id)).toEqual(foreign);
        });

        it('replaces token and code together, preserves memberships and the other role, and kills old credentials', async () => {
          const owner = await createNamedUser();
          const joiner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          const membership = await membershipRow(event.id, owner.id);
          const result = await management.regenerate(event.id, owner.id, {
            role: 'guest',
            expectedInviteId: before.guest.id,
          });
          expect(result.outcome).toBe('regenerated');
          const after = await liveInvites(event.id);
          expect(after.guest.id).not.toBe(before.guest.id);
          expect(after.guest.token).not.toBe(before.guest.token);
          expect(after.guest.shortcode).not.toBe(before.guest.shortcode);
          expect(after.photographer).toEqual(before.photographer);
          expect(await membershipRow(event.id, owner.id)).toEqual(membership);
          await expect(
            management.regenerate(event.id, owner.id, {
              role: 'guest',
              expectedInviteId: before.guest.id,
            }),
          ).resolves.toEqual({ outcome: 'invite_changed' });
          for (const lookup of [{ token: before.guest.token }, { code: before.guest.shortcode }]) {
            await expect(invites.resolve(lookup, null)).resolves.toBeNull();
            await expect(invites.join(joiner.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
              outcome: 'dead',
            });
          }
          await expect(
            invites.join(joiner.id, { token: after.guest.token }, MAX_ACTIVE_GUESTS),
          ).resolves.toMatchObject({
            outcome: 'created',
            membership: { role: 'guest', status: 'active' },
          });
        });

        it('gives concurrent rotations one winner and permits independent role rotations', async () => {
          const owner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          const results = await Promise.all(
            [0, 1].map(() =>
              management.regenerate(event.id, owner.id, {
                role: 'guest',
                expectedInviteId: before.guest.id,
              }),
            ),
          );
          expect(results.map((r) => r.outcome).sort()).toEqual(['invite_changed', 'regenerated']);
          const current = await liveInvites(event.id);
          const independent = await Promise.all(
            ['guest', 'photographer'].map((role) =>
              management.regenerate(event.id, owner.id, {
                role: role as 'guest' | 'photographer',
                expectedInviteId: current[role as 'guest' | 'photographer'].id,
              }),
            ),
          );
          expect(independent.map((r) => r.outcome)).toEqual(['regenerated', 'regenerated']);
        });

        it('serializes rotation with joining and keeps a join that won the lock', async () => {
          const owner = await createNamedUser();
          const joiner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          const [rotation, join] = await Promise.all([
            management.regenerate(event.id, owner.id, {
              role: 'guest',
              expectedInviteId: before.guest.id,
            }),
            invites.join(joiner.id, { token: before.guest.token }, MAX_ACTIVE_GUESTS),
          ]);
          expect(rotation.outcome).toBe('regenerated');
          expect(['dead', 'created']).toContain(join.outcome);
          expect(await membershipRow(event.id, joiner.id)).toEqual(
            join.outcome === 'dead'
              ? null
              : expect.objectContaining({ role: 'guest', status: 'active' }),
          );
          await expect(
            invites.join(joiner.id, { code: before.guest.shortcode }, MAX_ACTIVE_GUESTS),
          ).resolves.toEqual({ outcome: 'dead' });
        });

        it('allows archived management, refuses archived joins and deleted management, and never repairs missing invites', async () => {
          const owner = await createNamedUser();
          const event = await createdEvent(owner.id);
          const before = await liveInvites(event.id);
          await setEvent(event.id, { archived_at: new Date().toISOString() });
          expect((await management.list(event.id, owner.id)).outcome).toBe('listed');
          const result = await management.regenerate(event.id, owner.id, {
            role: 'guest',
            expectedInviteId: before.guest.id,
          });
          if (result.outcome !== 'regenerated') throw new Error('Expected archived replacement');
          await expect(invites.resolve({ token: result.invite.token }, null)).resolves.toBeNull();
          await expect(
            invites.join(owner.id, { code: result.invite.code }, MAX_ACTIVE_GUESTS),
          ).resolves.toEqual({ outcome: 'dead' });
          expect(
            (await admin.from('invite').delete().eq('id', before.photographer.id)).error,
          ).toBeNull();
          await expect(management.list(event.id, owner.id)).resolves.toEqual({
            outcome: 'internal_error',
          });
          const missing = await admin
            .from('invite')
            .select('id')
            .eq('event_id', event.id)
            .is('revoked_at', null);
          expect(missing.error).toBeNull();
          expect(missing.data).toHaveLength(1);
          // Restore this fixture before the existing backfill test checks every event's roles.
          expect(
            (await admin.rpc('issue_invite', { p_event_id: event.id, p_role: 'photographer' }))
              .error,
          ).toBeNull();
          await setEvent(event.id, { deleted_at: new Date().toISOString() });
          for (const id of [event.id, randomUUID()]) {
            await expect(management.list(id, owner.id)).resolves.toEqual({ outcome: 'not_found' });
            await expect(
              management.regenerate(id, owner.id, {
                role: 'guest',
                expectedInviteId: result.invite.id,
              }),
            ).resolves.toEqual({ outcome: 'not_found' });
          }
        });
      });

      it('gives each new event one live Guest and one Photographer invite, and a repeat adds none', async () => {
        const a = await createNamedUser();
        const body = request();
        const event = await createdEvent(a.id, body);
        const { guest, photographer } = await liveInvites(event.id);
        for (const invite of [guest, photographer]) {
          expect(InviteToken.safeParse(invite.token).success).toBe(true);
          expect(invite.shortcode).toMatch(new RegExp(`^[${SHORTCODE_ALPHABET}]{6}$`));
        }
        expect(guest.token).not.toBe(photographer.token);
        expect(guest.shortcode).not.toBe(photographer.shortcode);

        await expect(create(a.id, body)).resolves.toMatchObject({ outcome: 'repeated' });
        const all = await admin
          .from('invite')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', event.id);
        expect(all.count).toBe(2);
      });

      it('keeps one live invite per role, and every token and code unique, revoked ones included', async () => {
        const a = await createNamedUser();
        const [event, other] = [await createdEvent(a.id), await createdEvent(a.id)];
        const { guest } = await liveInvites(event.id);

        const second = await admin
          .from('invite')
          .insert({ event_id: event.id, role: 'guest', token: newToken(), shortcode: newCode() });
        expect(second.error?.code).toBe('23505');

        // Revoke and regenerate, as S-05's share screen will (arch:invite).
        const revokedAt = new Date().toISOString();
        await admin.from('invite').update({ revoked_at: revokedAt }).eq('id', guest.id);
        const regenerated = await admin
          .from('invite')
          .insert({ event_id: event.id, role: 'guest', token: newToken(), shortcode: newCode() });
        expect(regenerated.error).toBeNull();

        // A revoked code or token is never issued again, to this event or another.
        for (const taken of [
          { token: guest.token, shortcode: newCode() },
          { token: newToken(), shortcode: guest.shortcode },
        ]) {
          const reused = await admin
            .from('invite')
            .insert({ event_id: other.id, role: 'guest', revoked_at: revokedAt, ...taken });
          expect(reused.error?.code).toBe('23505');
        }

        for (const bad of [
          { role: 'admin', token: newToken(), shortcode: newCode() },
          { role: 'guest', token: newToken().slice(1), shortcode: newCode() },
          { role: 'guest', token: `${newToken().slice(1)}+`, shortcode: newCode() },
          { role: 'guest', token: newToken(), shortcode: newCode().toLowerCase() },
          { role: 'guest', token: newToken(), shortcode: 'AB3K7O' },
          { role: 'guest', token: newToken(), shortcode: 'AB3K7' },
        ]) {
          const refused = await admin
            .from('invite')
            .insert({ event_id: other.id, revoked_at: revokedAt, ...bad });
          expect(refused.error?.code).toBe('23514');
        }
      });

      // The events are read before their invites, because create_event writes both in one
      // transaction and other tests create events meanwhile: read the other way round, an event
      // created between the two reads would have no invites. Another run's cleanup may delete an
      // event between them, so an event missing an invite is read again before it counts.
      it('has a Guest and a Photographer invite for every event, the ones older than S-03 included', async () => {
        const eventRows = await admin.from('event').select('id');
        expect(eventRows.error).toBeNull();
        const ids = ((eventRows.data ?? []) as { id: string }[]).map((e) => e.id);
        const issued = new Set<string>();
        for (let start = 0; start < ids.length; start += 100) {
          const inviteRows = await admin
            .from('invite')
            .select('event_id, role')
            .in('event_id', ids.slice(start, start + 100));
          expect(inviteRows.error).toBeNull();
          for (const i of (inviteRows.data ?? []) as { event_id: string; role: string }[]) {
            issued.add(`${i.event_id}:${i.role}`);
          }
        }
        const missing: string[] = [];
        for (const id of ids) {
          if (issued.has(`${id}:guest`) && issued.has(`${id}:photographer`)) continue;
          const event = await admin.from('event').select('id').eq('id', id).maybeSingle();
          expect(event.error).toBeNull();
          if (event.data !== null) missing.push(id);
        }
        expect(missing).toEqual([]);
      });

      it('previews a live invite by token and by code, venue names in the order their first sub-event starts', async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const event = await createdEvent(a.id);
        const { guest, photographer } = await liveInvites(event.id);
        // Mehndi at Family Home starts first. Pearl Continental holds two sub-events and is named once.
        const preview = {
          role: 'guest',
          event: {
            id: event.id,
            name: 'RLS Test Wedding',
            coverKey: null,
            startsAt: iso(T0),
            endsAt: iso(T0 + 52 * HOUR),
            venueNames: ['Family Home', 'Pearl Continental'],
          },
          membership: null,
        };
        await expect(invites.resolve({ token: guest.token }, null)).resolves.toEqual(preview);
        await expect(invites.resolve({ code: guest.shortcode }, b.id)).resolves.toEqual(preview);
        await expect(invites.resolve({ token: photographer.token }, a.id)).resolves.toEqual({
          ...preview,
          role: 'photographer',
          membership: { role: 'admin', status: 'active' },
        });

        const key = `events/${event.id}/cover_${randomUUID()}.jpg`;
        const publicKey = `events/${event.id}/cover_public_v1_a1b2c3d4e5f6.jpg`;
        await setEvent(event.id, { cover_key: key });
        // Invite preview never exposes an unprocessed cover (D-213).
        await expect(invites.resolve({ token: guest.token }, null)).resolves.toMatchObject({
          event: { coverKey: null },
        });
        await setEvent(event.id, {
          cover_public_key: publicKey,
          cover_version: 1,
          cover_processed_at: new Date().toISOString(),
        });
        await expect(invites.resolve({ token: guest.token }, null)).resolves.toMatchObject({
          event: { coverKey: publicKey },
        });
      });

      it('treats an unknown, revoked, deleted-event or archived-event invite as dead, for a lookup and a join alike', async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const unknown = { token: newToken() };
        await expect(invites.resolve(unknown, b.id)).resolves.toBeNull();
        await expect(invites.join(b.id, unknown, MAX_ACTIVE_GUESTS)).resolves.toEqual({
          outcome: 'dead',
        });

        const revoked = await createdEvent(a.id);
        const revokedInvites = await liveInvites(revoked.id);
        await admin
          .from('invite')
          .update({ revoked_at: new Date().toISOString() })
          .eq('id', revokedInvites.guest.id);

        const deleted = await createdEvent(a.id);
        await setEvent(deleted.id, { deleted_at: new Date().toISOString() });
        const archived = await createdEvent(a.id);
        await setEvent(archived.id, { archived_at: new Date().toISOString() });

        const dead = [
          { eventId: revoked.id, invite: revokedInvites.guest },
          { eventId: deleted.id, invite: (await liveInvites(deleted.id)).guest },
          { eventId: archived.id, invite: (await liveInvites(archived.id)).photographer },
        ];
        for (const { eventId, invite } of dead) {
          for (const lookup of [{ token: invite.token }, { code: invite.shortcode }]) {
            // The event's own Admin gets nothing either.
            await expect(invites.resolve(lookup, a.id)).resolves.toBeNull();
            await expect(invites.join(b.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
              outcome: 'dead',
            });
          }
          await expect(membershipRow(eventId, b.id)).resolves.toBeNull();
        }

        // Revoking the Guest Link leaves the Photographer Link live.
        await expect(
          invites.resolve({ token: revokedInvites.photographer.token }, null),
        ).resolves.toMatchObject({ role: 'photographer' });
      });

      it('lets a past event that is not archived be joined', async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const now = Date.now();
        const event = await createdEvent(
          a.id,
          request({
            venues: [{ name: 'Pearl Continental', lat: 31.5546, lng: 74.3572 }],
            subEvents: [
              subEvent({
                name: 'Walima',
                startsAt: iso(now - 48 * HOUR),
                endsAt: iso(now - 44 * HOUR),
                venueIndex: 0,
              }),
            ],
          }),
        );
        const { guest } = await liveInvites(event.id);
        await expect(
          invites.join(b.id, { token: guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'created', membership: { role: 'guest', status: 'active' } });
      });

      it("joins an auto event as active and a manual one as pending, with the link's role", async () => {
        const [a, g, p] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const auto = await createdEvent(a.id);
        const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const autoInvites = await liveInvites(auto.id);
        const manualInvites = await liveInvites(manual.id);

        await expect(
          invites.join(g.id, { token: autoInvites.guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'created', membership: { role: 'guest', status: 'active' } });
        await expect(
          invites.join(p.id, { code: autoInvites.photographer.shortcode }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({
          outcome: 'created',
          membership: { role: 'photographer', status: 'active' },
        });
        await expect(
          invites.join(g.id, { token: manualInvites.guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({
          outcome: 'created',
          membership: { role: 'guest', status: 'pending' },
        });

        const row = await membershipRow(manual.id, g.id);
        expect(row).toMatchObject({ role: 'guest', status: 'pending', admin_verified_at: null });
        const requestedAt = Date.parse(row?.requested_at ?? '');
        expect(Math.abs(requestedAt - Date.now())).toBeLessThan(5 * 60 * 1000);

        await expect(store.listForMember(g.id)).resolves.toEqual([
          { ...auto, role: 'guest', lastViewedAt: null, latestActivityAt: null },
        ]);
        await expect(store.listJoinRequests(g.id)).resolves.toEqual([
          {
            eventId: manual.id,
            eventName: 'RLS Test Wedding',
            role: 'guest',
            requestedAt: new Date(requestedAt).toISOString(),
          },
        ]);
      });

      it("returns a member's row unchanged on a repeat, whichever link they open", async () => {
        const [a, p, r] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id);
        const { guest, photographer } = await liveInvites(event.id);
        await addMember(event.id, p.id, 'photographer', 'active');

        await expect(
          invites.join(a.id, { token: guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'member', membership: { role: 'admin', status: 'active' } });
        await expect(
          invites.join(p.id, { token: guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({
          outcome: 'member',
          membership: { role: 'photographer', status: 'active' },
        });

        await setEvent(event.id, { approval_mode: 'manual' });
        await invites.join(r.id, { token: guest.token }, MAX_ACTIVE_GUESTS);
        const requested = await membershipRow(event.id, r.id);
        await setEvent(event.id, { approval_mode: 'auto' });
        await expect(
          invites.join(r.id, { token: photographer.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'member', membership: { role: 'guest', status: 'pending' } });
        await expect(membershipRow(event.id, r.id)).resolves.toEqual(requested);
        await expect(membershipRow(event.id, a.id)).resolves.toMatchObject({ role: 'admin' });
        await expect(membershipRow(event.id, p.id)).resolves.toMatchObject({
          role: 'photographer',
        });
      });

      it('refuses a blocked person, and leaves their row as it was', async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const event = await createdEvent(a.id);
        const { guest, photographer } = await liveInvites(event.id);
        const inserted = await admin.from('membership').insert({
          event_id: event.id,
          user_id: b.id,
          role: 'guest',
          status: 'blocked',
          admin_verified_at: '2026-12-10T15:00:00.000Z',
        });
        expect(inserted.error).toBeNull();
        const before = await membershipRow(event.id, b.id);

        for (const lookup of [{ token: guest.token }, { code: photographer.shortcode }]) {
          await expect(invites.join(b.id, lookup, MAX_ACTIVE_GUESTS)).resolves.toEqual({
            outcome: 'blocked',
          });
        }
        await expect(membershipRow(event.id, b.id)).resolves.toEqual(before);
        await expect(invites.resolve({ token: guest.token }, b.id)).resolves.toMatchObject({
          membership: { role: 'guest', status: 'blocked' },
        });
      });

      it("lets a removed person rejoin by the approval mode, with the link's role and Force Verify cleared", async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const event = await createdEvent(a.id);
        const { guest, photographer } = await liveInvites(event.id);
        const inserted = await admin.from('membership').insert({
          event_id: event.id,
          user_id: b.id,
          role: 'guest',
          status: 'removed',
          admin_verified_at: '2026-12-10T15:00:00.000Z',
          requested_at: '2026-01-01T00:00:00.000Z',
        });
        expect(inserted.error).toBeNull();

        await expect(
          invites.join(b.id, { token: photographer.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({
          outcome: 'rejoined',
          membership: { role: 'photographer', status: 'active' },
        });
        const rejoined = await membershipRow(event.id, b.id);
        expect(rejoined).toMatchObject({
          role: 'photographer',
          status: 'active',
          admin_verified_at: null,
        });
        expect(Date.parse(rejoined?.requested_at ?? '')).toBeGreaterThan(
          Date.parse('2026-01-01T00:00:00.000Z'),
        );

        await admin
          .from('membership')
          .update({ status: 'removed' })
          .eq('event_id', event.id)
          .eq('user_id', b.id);
        await setEvent(event.id, { approval_mode: 'manual' });
        await expect(
          invites.join(b.id, { code: guest.shortcode }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({
          outcome: 'rejoined',
          membership: { role: 'guest', status: 'pending' },
        });
      });

      it('counts only active Guests toward the cap, and never caps a Photographer or a request', async () => {
        const [a, g1, x, g2, g3, p] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id);
        const { guest, photographer } = await liveInvites(event.id);
        await addMember(event.id, g1.id, 'guest', 'active');
        await addMember(event.id, x.id, 'guest', 'pending');

        // A cap of 2: the Admin and the pending request do not count, so one place is left.
        await expect(invites.join(g2.id, { token: guest.token }, 2)).resolves.toMatchObject({
          outcome: 'created',
        });
        await expect(invites.join(g3.id, { token: guest.token }, 2)).resolves.toEqual({
          outcome: 'full',
        });
        await expect(membershipRow(event.id, g3.id)).resolves.toBeNull();
        await expect(invites.join(p.id, { token: photographer.token }, 2)).resolves.toEqual({
          outcome: 'created',
          membership: { role: 'photographer', status: 'active' },
        });

        // A manual event takes a request past the cap, which applies at approval (spec §4.17).
        await setEvent(event.id, { approval_mode: 'manual' });
        await expect(invites.join(g3.id, { token: guest.token }, 2)).resolves.toEqual({
          outcome: 'created',
          membership: { role: 'guest', status: 'pending' },
        });
        await expect(activeGuests(event.id)).resolves.toBe(2);
      });

      it('lets exactly one of two joins in when one place is left', async () => {
        const [a, g1, g2, g3] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id);
        const { guest } = await liveInvites(event.id);
        await addMember(event.id, g1.id, 'guest', 'active');

        const results = await Promise.all([
          invites.join(g2.id, { token: guest.token }, 2),
          invites.join(g3.id, { code: guest.shortcode }, 2),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'full']);
        await expect(activeGuests(event.id)).resolves.toBe(2);
      });

      it('answers no_account for a user id with no account, and joins nothing', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const { guest } = await liveInvites(event.id);
        await expect(
          invites.join(randomUUID(), { token: guest.token }, MAX_ACTIVE_GUESTS),
        ).resolves.toEqual({ outcome: 'no_account' });
        const count = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', event.id);
        expect(count.count).toBe(1);
      });

      it("cancels only the caller's own pending request, and leaves any other row alone", async () => {
        const [a, b, c] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const first = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const second = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const firstGuest = (await liveInvites(first.id)).guest;
        await invites.join(b.id, { token: firstGuest.token }, MAX_ACTIVE_GUESTS);
        await invites.join(c.id, { token: firstGuest.token }, MAX_ACTIVE_GUESTS);
        await invites.join(
          b.id,
          { token: (await liveInvites(second.id)).guest.token },
          MAX_ACTIVE_GUESTS,
        );

        await expect(invites.cancelJoinRequest(first.id, b.id)).resolves.toEqual({
          role: 'guest',
          status: 'removed',
        });
        await expect(membershipRow(first.id, b.id)).resolves.toMatchObject({ status: 'removed' });
        await expect(membershipRow(first.id, c.id)).resolves.toMatchObject({ status: 'pending' });
        await expect(membershipRow(second.id, b.id)).resolves.toMatchObject({ status: 'pending' });
        await expect(invites.cancelJoinRequest(first.id, b.id)).resolves.toEqual({
          role: 'guest',
          status: 'removed',
        });

        await expect(invites.cancelJoinRequest(first.id, a.id)).resolves.toEqual({
          role: 'admin',
          status: 'active',
        });

        // The Admin approved before the cancel arrived: the member stays.
        await admin
          .from('membership')
          .update({ status: 'active' })
          .eq('event_id', first.id)
          .eq('user_id', c.id);
        await expect(invites.cancelJoinRequest(first.id, c.id)).resolves.toEqual({
          role: 'guest',
          status: 'active',
        });
        await expect(membershipRow(first.id, c.id)).resolves.toMatchObject({ status: 'active' });
        await expect(invites.cancelJoinRequest(randomUUID(), b.id)).resolves.toBeNull();
      });

      it("lists the caller's own pending requests, and no active, blocked, removed or deleted one", async () => {
        const [a, b] = [await createNamedUser(), await createNamedUser()];
        const [pending, active, blocked, removed, deleted] = [
          await createdEvent(a.id, request({ name: 'Pending One' })),
          await createdEvent(a.id),
          await createdEvent(a.id),
          await createdEvent(a.id),
          await createdEvent(a.id),
        ];
        await addMember(pending.id, b.id, 'photographer', 'pending');
        await addMember(active.id, b.id, 'guest', 'active');
        await addMember(blocked.id, b.id, 'guest', 'blocked');
        await addMember(removed.id, b.id, 'guest', 'removed');
        await addMember(deleted.id, b.id, 'guest', 'pending');
        await setEvent(deleted.id, { deleted_at: new Date().toISOString() });

        const row = await membershipRow(pending.id, b.id);
        await expect(store.listJoinRequests(b.id)).resolves.toEqual([
          {
            eventId: pending.id,
            eventName: 'Pending One',
            role: 'photographer',
            requestedAt: new Date(row?.requested_at ?? '').toISOString(),
          },
        ]);
        await expect(store.listJoinRequests(a.id)).resolves.toEqual([]);
      });
    });

    describe('the schedule and sub-event writes', () => {
      const subEvents = createSubEventStore(db);

      // The schedule, failing the test when the event has none to read.
      async function scheduleOf(eventId: string): Promise<SubEvent[]> {
        const schedule = await subEvents.schedule(eventId);
        if (schedule === null) {
          throw new Error(`no schedule for event ${eventId}`);
        }
        return schedule;
      }

      // The schedule a write answered with, failing the test when it answered a refusal.
      function written(result: { outcome: string; subEvents?: SubEvent[] }): SubEvent[] {
        if (result.subEvents === undefined) {
          throw new Error(`expected a schedule, got ${result.outcome}`);
        }
        return result.subEvents;
      }

      function named(schedule: SubEvent[], name: string): SubEvent {
        const subEvent = schedule.find((s) => s.name === name);
        if (subEvent === undefined) {
          throw new Error(`no sub-event named ${name}`);
        }
        return subEvent;
      }

      async function venuesOf(eventId: string) {
        const result = await admin
          .from('venue')
          .select('id, name, qr_secret')
          .eq('event_id', eventId)
          .order('name');
        expect(result.error).toBeNull();
        return (result.data ?? []) as { id: string; name: string; qr_secret: string }[];
      }

      async function countSubEvents(eventId: string) {
        const result = await admin
          .from('sub_event')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eventId);
        expect(result.error).toBeNull();
        return result.count;
      }

      async function softDelete(eventId: string) {
        const result = await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', eventId);
        expect(result.error).toBeNull();
      }

      // A dholki the day before request()'s mehndi, unless the case sets its own fields.
      function addRequest(
        venue: VenueChoice,
        overrides: Partial<AddSubEventRequest> = {},
      ): AddSubEventRequest {
        return {
          requestId: randomUUID(),
          name: 'Dholki',
          startsAt: iso(T0 - 24 * HOUR),
          endsAt: iso(T0 - 20 * HOUR),
          venue,
          verificationRadiusM: VERIFICATION_RADIUS_DEFAULT_M,
          ...overrides,
        };
      }

      it('reads the schedule in order, each with its own radius and its venue, and never qr_secret', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        expect(
          schedule.map((s) => [
            s.name,
            s.description,
            s.startsAt,
            s.endsAt,
            s.verificationRadiusM,
            s.venue.name,
            s.venue.lat,
            s.venue.lng,
          ]),
        ).toEqual([
          [
            'Mehndi',
            'Yellow dress code',
            iso(T0),
            iso(T0 + 4 * HOUR),
            300,
            'Family Home',
            31.52,
            74.35,
          ],
          [
            'Baraat',
            null,
            iso(T0 + 24 * HOUR),
            iso(T0 + 30 * HOUR),
            150,
            'Pearl Continental',
            31.5546,
            74.3572,
          ],
          [
            'Walima',
            null,
            iso(T0 + 48 * HOUR),
            iso(T0 + 52 * HOUR),
            VERIFICATION_RADIUS_DEFAULT_M,
            'Pearl Continental',
            31.5546,
            74.3572,
          ],
        ]);
        // Two sub-events at one hall share its venue, and so its QR (spec §4.3).
        expect(named(schedule, 'Walima').venue.id).toBe(named(schedule, 'Baraat').venue.id);
        const venues = await venuesOf(event.id);
        expect(venues.map((v) => v.id).sort()).toEqual(
          [...new Set(schedule.map((s) => s.venue.id))].sort(),
        );

        const raw = await admin.rpc('sub_event_schedule', { p_event_id: event.id });
        expect(raw.error).toBeNull();
        expect(JSON.stringify(raw.data)).not.toMatch(/qr_?secret/i);
        for (const venue of venues) {
          expect(JSON.stringify(raw.data)).not.toContain(venue.qr_secret.replace(/^\\x/, ''));
        }

        await expect(subEvents.findEventId(named(schedule, 'Mehndi').id)).resolves.toBe(event.id);
        await expect(subEvents.findEventId(randomUUID())).resolves.toBeNull();
        await expect(subEvents.schedule(randomUUID())).resolves.toBeNull();
      });

      it('orders sub-events that start together by their end, then by id', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(
          a.id,
          request({
            subEvents: [
              subEvent({
                name: 'Long',
                startsAt: iso(T0),
                endsAt: iso(T0 + 6 * HOUR),
                venueIndex: 0,
              }),
              subEvent({
                name: 'Short',
                startsAt: iso(T0),
                endsAt: iso(T0 + 2 * HOUR),
                venueIndex: 1,
              }),
              subEvent({
                name: 'Twin A',
                startsAt: iso(T0),
                endsAt: iso(T0 + 4 * HOUR),
                venueIndex: 0,
              }),
              subEvent({
                name: 'Twin B',
                startsAt: iso(T0),
                endsAt: iso(T0 + 4 * HOUR),
                venueIndex: 0,
              }),
            ],
          }),
        );
        const schedule = await scheduleOf(event.id);
        // Postgres orders uuids as their lower-case strings sort.
        const twins = schedule
          .filter((s) => s.name.startsWith('Twin'))
          .sort((x, y) => (x.id < y.id ? -1 : 1));
        expect(schedule.map((s) => s.name)).toEqual(['Short', ...twins.map((s) => s.name), 'Long']);
      });

      it('adds at an existing venue and at a new one, and a repeated requestId adds nothing', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const hall = named(await scheduleOf(event.id), 'Baraat').venue;

        const atHall = addRequest({ id: hall.id }, { name: 'Nikah', description: '' });
        const added = await subEvents.add(event.id, atHall);
        expect(added.outcome).toBe('added');
        const nikah = named(written(added), 'Nikah');
        expect(nikah).toMatchObject({ description: null, venue: hall });
        expect(written(added).map((s) => s.name)).toEqual(['Nikah', 'Mehndi', 'Baraat', 'Walima']);

        // A retry after a lost answer: same requestId, whatever else it carries.
        const repeat = await subEvents.add(event.id, { ...atHall, name: 'Changed' });
        expect(repeat).toEqual({ outcome: 'repeated', subEvents: written(added) });
        await expect(countSubEvents(event.id)).resolves.toBe(4);

        const garden = await subEvents.add(
          event.id,
          addRequest(
            { name: 'Garden', lat: 31.7, lng: 74.5 },
            { name: 'Mayun', startsAt: iso(T0 - 48 * HOUR), endsAt: iso(T0 - 44 * HOUR) },
          ),
        );
        expect(named(written(garden), 'Mayun').venue).toMatchObject({
          name: 'Garden',
          lat: 31.7,
          lng: 74.5,
        });
        const venues = await venuesOf(event.id);
        expect(venues.map((v) => v.name)).toEqual(['Family Home', 'Garden', 'Pearl Continental']);
        // A new venue gets its own 32-byte QR secret, as one the wizard made does.
        const secret = venues.find((v) => v.name === 'Garden')?.qr_secret ?? '';
        expect(secret).toMatch(/^\\x[0-9a-f]{64}$/);

        // Another event's sub-event holds this requestId, and nothing about it comes back.
        const other = await createdEvent(a.id);
        const otherHall = named(await scheduleOf(other.id), 'Baraat').venue;
        await expect(
          subEvents.add(other.id, { ...atHall, venue: { id: otherHall.id } }),
        ).resolves.toEqual({ outcome: 'taken' });
        await expect(countSubEvents(other.id)).resolves.toBe(3);
      });

      it('refuses a 16th sub-event, lets one of two adds take the last place, and still finds a retried 15th', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const hall = named(await scheduleOf(event.id), 'Baraat').venue;
        const at = (i: number) =>
          addRequest(
            { id: hall.id },
            {
              name: `Extra ${i}`,
              startsAt: iso(T0 + i * HOUR),
              endsAt: iso(T0 + i * HOUR + HOUR / 2),
            },
          );
        for (let i = 4; i <= 14; i += 1) {
          await expect(subEvents.add(event.id, at(i))).resolves.toMatchObject({ outcome: 'added' });
        }
        await expect(countSubEvents(event.id)).resolves.toBe(14);

        const [first, second] = [at(15), at(16)];
        const results = await Promise.all([
          subEvents.add(event.id, first),
          subEvents.add(event.id, second),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['added', 'too_many']);
        await expect(countSubEvents(event.id)).resolves.toBe(15);

        await expect(subEvents.add(event.id, at(17))).resolves.toEqual({ outcome: 'too_many' });
        const winner = results[0].outcome === 'added' ? first : second;
        await expect(subEvents.add(event.id, winner)).resolves.toMatchObject({
          outcome: 'repeated',
        });
        await expect(countSubEvents(event.id)).resolves.toBe(15);
      });

      it('allows a span of exactly 336 hours and refuses one minute more, on an add and on an edit', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        const hall = named(schedule, 'Baraat').venue;
        const mehndi = named(schedule, 'Mehndi');
        const walima = named(schedule, 'Walima');
        // The event starts at T0, with the mehndi.
        const lastEnd = T0 + MAX_EVENT_SPAN_MS;

        await expect(
          subEvents.add(
            event.id,
            addRequest(
              { id: hall.id },
              { startsAt: iso(lastEnd - HOUR), endsAt: iso(lastEnd + 60_000) },
            ),
          ),
        ).resolves.toEqual({ outcome: 'too_long' });
        await expect(countSubEvents(event.id)).resolves.toBe(3);

        await expect(
          subEvents.update(event.id, walima.id, {
            startsAt: walima.startsAt,
            endsAt: iso(lastEnd + 60_000),
          }),
        ).resolves.toEqual({ outcome: 'too_long' });
        const added = await subEvents.add(
          event.id,
          addRequest({ id: hall.id }, { startsAt: iso(lastEnd - HOUR), endsAt: iso(lastEnd) }),
        );
        expect(added.outcome).toBe('added');
        // The span is now exactly 336 hours, so moving the first start one minute earlier passes it
        // from the other end.
        await expect(
          subEvents.update(event.id, mehndi.id, {
            startsAt: iso(T0 - 60_000),
            endsAt: mehndi.endsAt,
          }),
        ).resolves.toEqual({ outcome: 'too_long' });
        expect(named(await scheduleOf(event.id), 'Mehndi').startsAt).toBe(iso(T0));

        const edited = await subEvents.update(event.id, walima.id, {
          startsAt: iso(lastEnd - 2 * HOUR),
          endsAt: iso(lastEnd),
        });
        expect(named(written(edited), 'Walima').endsAt).toBe(iso(lastEnd));
      });

      it("refuses another event's venue on an add and on an edit, and changes nothing", async () => {
        const a = await createNamedUser();
        const [event, other] = [await createdEvent(a.id), await createdEvent(a.id)];
        const before = await scheduleOf(event.id);
        const foreign = named(await scheduleOf(other.id), 'Baraat').venue;

        await expect(subEvents.add(event.id, addRequest({ id: foreign.id }))).resolves.toEqual({
          outcome: 'no_venue',
        });
        await expect(
          subEvents.update(event.id, named(before, 'Mehndi').id, {
            name: 'Moved',
            venue: { id: foreign.id },
          }),
        ).resolves.toEqual({ outcome: 'no_venue' });
        await expect(subEvents.add(event.id, addRequest({ id: randomUUID() }))).resolves.toEqual({
          outcome: 'no_venue',
        });

        await expect(scheduleOf(event.id)).resolves.toEqual(before);
        await expect(venuesOf(event.id)).resolves.toHaveLength(2);
      });

      it('edits only the fields sent, clears an empty description, and deletes a venue it leaves unused', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        const mehndi = named(schedule, 'Mehndi');
        const hall = named(schedule, 'Baraat').venue;

        const renamed = named(
          written(await subEvents.update(event.id, mehndi.id, { name: 'Mayun' })),
          'Mayun',
        );
        expect(renamed).toEqual({ ...mehndi, name: 'Mayun' });

        const cleared = await subEvents.update(event.id, mehndi.id, { description: '' });
        expect(named(written(cleared), 'Mayun').description).toBeNull();

        // A Delay once it has started: the start stays and the end moves (D-121).
        const delayed = await subEvents.update(event.id, mehndi.id, {
          startsAt: mehndi.startsAt,
          endsAt: iso(T0 + 5 * HOUR),
        });
        expect(named(written(delayed), 'Mayun')).toMatchObject({
          startsAt: iso(T0),
          endsAt: iso(T0 + 5 * HOUR),
          verificationRadiusM: 300,
        });

        // Off the family home, which no other sub-event uses, so its venue goes.
        const moved = await subEvents.update(event.id, mehndi.id, {
          venue: { id: hall.id },
          verificationRadiusM: 500,
        });
        expect(named(written(moved), 'Mayun')).toMatchObject({
          venue: hall,
          verificationRadiusM: 500,
        });
        await expect(venuesOf(event.id)).resolves.toMatchObject([{ name: 'Pearl Continental' }]);

        // Off the hall to a new lawn: the hall stays, because two sub-events still use it.
        const lawn = await subEvents.update(event.id, mehndi.id, {
          venue: { name: 'Lawn', lat: 31.8, lng: 74.6 },
        });
        expect(named(written(lawn), 'Mayun').venue).toMatchObject({ name: 'Lawn' });
        await expect(venuesOf(event.id)).resolves.toMatchObject([
          { name: 'Lawn' },
          { name: 'Pearl Continental' },
        ]);

        // A sub-event of another event, reached through this one.
        const other = await createdEvent(a.id);
        const foreign = named(await scheduleOf(other.id), 'Mehndi');
        await expect(subEvents.update(event.id, foreign.id, { name: 'Hijack' })).resolves.toEqual({
          outcome: 'not_found',
        });
        expect(named(await scheduleOf(other.id), 'Mehndi')).toEqual(foreign);
      });

      it('deletes a sub-event and the venue it leaves unused, and never the last one', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        const mehndi = named(schedule, 'Mehndi');
        const baraat = named(schedule, 'Baraat');
        const walima = named(schedule, 'Walima');

        const first = await subEvents.remove(event.id, mehndi.id);
        expect(written(first).map((s) => s.name)).toEqual(['Baraat', 'Walima']);
        await expect(venuesOf(event.id)).resolves.toMatchObject([{ name: 'Pearl Continental' }]);
        // A retried delete finds nothing to delete.
        await expect(subEvents.remove(event.id, mehndi.id)).resolves.toEqual({
          outcome: 'not_found',
        });

        // The hall stays while the walima uses it.
        await subEvents.remove(event.id, baraat.id);
        await expect(venuesOf(event.id)).resolves.toHaveLength(1);
        await expect(subEvents.remove(event.id, walima.id)).resolves.toEqual({ outcome: 'last' });
        await expect(scheduleOf(event.id)).resolves.toEqual([walima]);

        const other = await createdEvent(a.id);
        const foreign = named(await scheduleOf(other.id), 'Mehndi');
        await expect(subEvents.remove(event.id, foreign.id)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(countSubEvents(other.id)).resolves.toBe(3);
      });

      it('leaves one sub-event when deletes of the last two arrive at once', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        await subEvents.remove(event.id, named(schedule, 'Mehndi').id);

        const results = await Promise.all([
          subEvents.remove(event.id, named(schedule, 'Baraat').id),
          subEvents.remove(event.id, named(schedule, 'Walima').id),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['deleted', 'last']);
        await expect(countSubEvents(event.id)).resolves.toBe(1);
        // list_my_events still finds the event's span (D-121).
        await expect(store.listForMember(a.id)).resolves.toMatchObject([{ id: event.id }]);
      });

      it('refuses every write to a soft-deleted event, and still reads its schedule', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const schedule = await scheduleOf(event.id);
        const mehndi = named(schedule, 'Mehndi');
        await softDelete(event.id);

        // GET /events/{eventId}/sub-events is a windowed read, so the schedule reads as it did, and
        // the API's readable-member check decides who gets it (D-185). An unknown event reads null.
        await expect(subEvents.schedule(event.id)).resolves.toEqual(schedule);
        await expect(subEvents.schedule(randomUUID())).resolves.toBeNull();
        await expect(subEvents.add(event.id, addRequest({ id: mehndi.venue.id }))).resolves.toEqual(
          { outcome: 'not_found' },
        );
        await expect(subEvents.update(event.id, mehndi.id, { name: 'Late' })).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(subEvents.remove(event.id, mehndi.id)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(countSubEvents(event.id)).resolves.toBe(3);
      });

      it('lets neither the publishable key nor a signed-in Admin call the four functions', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const before = await scheduleOf(event.id);
        const mehndi = named(before, 'Mehndi');
        const clients = [
          anon,
          // The event's own Admin, who still writes nothing directly (root invariant 14).
          await signedInClient(a),
        ];

        for (const client of clients) {
          const read = await client.rpc('sub_event_schedule', { p_event_id: event.id });
          expect(read.error).not.toBeNull();
          expect(read.data).toBeNull();
          const add = await client.rpc(
            'add_sub_event',
            addSubEventParams(event.id, addRequest({ id: mehndi.venue.id })),
          );
          expect(add.error).not.toBeNull();
          const update = await client.rpc(
            'update_sub_event',
            updateSubEventParams(event.id, mehndi.id, { name: 'Changed' }),
          );
          expect(update.error).not.toBeNull();
          const remove = await client.rpc('delete_sub_event', {
            p_event_id: event.id,
            p_sub_event_id: mehndi.id,
          });
          expect(remove.error).not.toBeNull();
          const direct = await client
            .from('sub_event')
            .update({ create_request_id: randomUUID() })
            .eq('event_id', event.id);
          expect(direct.error).not.toBeNull();
        }

        await expect(scheduleOf(event.id)).resolves.toEqual(before);
        const stamped = await admin
          .from('sub_event')
          .select('id')
          .eq('event_id', event.id)
          .not('create_request_id', 'is', null);
        expect(stamped.data).toEqual([]);
      });
    });

    describe('media, start_upload and complete_upload', () => {
      const media = createMediaStore(db);
      const subEvents = createSubEventStore(db);

      // A SHA-256 as the phone sends it: 64 lowercase hex characters.
      const hash = () => (randomUUID() + randomUUID()).replaceAll('-', '');

      // An event made by `adminId`, with its three sub-event ids by name. Its album is open, so
      // pre-flight reaches the checks after the album's (D-161).
      async function eventWithSchedule(adminId: string) {
        const event = await createdEvent(adminId);
        await expect(store.setAlbum(event.id, true)).resolves.toEqual({
          albumOpen: true,
          changed: true,
        });
        const schedule = (await subEvents.schedule(event.id)) ?? [];
        const id = (name: string) => {
          const found = schedule.find((s) => s.name === name);
          if (found === undefined) throw new Error(`no sub-event named ${name}`);
          return found.id;
        };
        return { event, mehndi: id('Mehndi'), baraat: id('Baraat'), walima: id('Walima') };
      }

      // A pre-flight's offer to start_upload, with a fresh id and the keys built from it, as the
      // service makes one.
      function newUpload(
        eventId: string,
        subEventId: string,
        userId: string,
        fields: Partial<NewUpload> = {},
      ): NewUpload {
        const mediaId = randomUUID();
        const keys = uploadKeys(mediaId);
        return {
          mediaId,
          eventId,
          subEventId,
          userId,
          role: 'guest',
          contentHash: hash(),
          capturedAt: '2026-12-10T15:42:07.000Z',
          uploadKey: keys.photo,
          uploadThumbKey: keys.thumbnail,
          // These older SQL tests start after the API has accepted a check-in. Gate tests
          // below pass an empty list when the caller has supplied none (D-155).
          verifiedSubEventIds: [subEventId],
          ...fields,
        };
      }

      // The media id start_upload created or resumed, failing the test on a refusal.
      function started(result: StartResult): string {
        if (!('mediaId' in result)) throw new Error(`expected a row, got ${result.outcome}`);
        return result.mediaId;
      }

      async function mediaRow(mediaId: string) {
        const result = await admin
          .from('media')
          .select(
            'id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload, captured_at, content_hash, size_bytes, upload_key, upload_thumb_key, uploaded_at, variant_version, processed_at, deleted_at',
          )
          .eq('id', mediaId)
          .maybeSingle();
        expect(result.error).toBeNull();
        return result.data as Record<string, unknown> | null;
      }

      async function countMedia(eventId: string): Promise<number> {
        const result = await admin
          .from('media')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eventId);
        expect(result.error).toBeNull();
        return result.count ?? -1;
      }

      async function softDeleteMedia(mediaId: string) {
        const result = await admin
          .from('media')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', mediaId);
        expect(result.error).toBeNull();
      }

      async function softDeleteEvent(eventId: string) {
        const result = await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', eventId);
        expect(result.error).toBeNull();
      }

      describe('S-15 venue verification', () => {
        async function checkIns(userId: string) {
          const result = await admin
            .from('venue_verification')
            .select('*')
            .eq('user_id', userId)
            .order('sub_event_id');
          expect(result.error).toBeNull();
          return z
            .array(
              z
                .object({
                  user_id: z.uuid(),
                  sub_event_id: z.uuid(),
                  method: z.literal('gps'),
                  verified_at: z.string(),
                })
                .strict(),
            )
            .parse(result.data);
        }

        const apiDeps = () => ({
          events: store,
          media,
          logger: silent,
          presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
          objectSize: () => Promise.resolve(null),
          deleteObject: () => Promise.resolve(),
        });

        it('answers 409 without a check-in, rejects another users row and ignores a spoofed Photographer role', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const other = await createNamedUser();
          const { event, mehndi } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          await addMember(event.id, other.id, 'guest', 'active');
          await expect(
            preflightUpload(apiDeps(), g.id, event.id, { contentHash: hash(), subEventId: mehndi }),
          ).rejects.toMatchObject({ code: 'unverified', status: 409 });
          const seeded = await admin
            .from('venue_verification')
            .insert({ user_id: other.id, sub_event_id: mehndi, method: 'gps' });
          expect(seeded.error).toBeNull();
          await expect(
            media.start(
              newUpload(event.id, mehndi, g.id, { role: 'photographer', verifiedSubEventIds: [] }),
              UPLOAD_LIMITS,
            ),
          ).resolves.toEqual({ outcome: 'unverified' });
          await expect(checkIns(g.id)).resolves.toEqual([]);
          await expect(countMedia(event.id)).resolves.toBe(0);
        });

        it('records Y before refusing a photo in X, ignores a foreign sub-event and preserves the first check-in on retry', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi, baraat } = await eventWithSchedule(a.id);
          const foreign = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const offer = newUpload(event.id, mehndi, g.id, {
            verifiedSubEventIds: [baraat, foreign.mehndi],
          });
          await expect(media.start(offer, UPLOAD_LIMITS)).resolves.toEqual({
            outcome: 'unverified',
          });
          const before = await checkIns(g.id);
          expect(before).toEqual([
            { user_id: g.id, sub_event_id: baraat, method: 'gps', verified_at: expect.any(String) },
          ]);
          await expect(media.start(offer, UPLOAD_LIMITS)).resolves.toEqual({
            outcome: 'unverified',
          });
          await expect(checkIns(g.id)).resolves.toEqual(before);
          await expect(countMedia(event.id)).resolves.toBe(0);
        });

        it('uses the stored schedule to reject invalid GPS and accepts an old fix at the venues coordinates', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const historical = await admin
            .from('sub_event')
            .update({
              starts_at: '2000-01-01T14:00:00.000Z',
              ends_at: '2000-01-01T18:00:00.000Z',
            })
            .eq('event_id', event.id);
          expect(historical.error).toBeNull();
          const scheduled = (await subEvents.schedule(event.id))!.find((row) => row.id === mehndi)!;
          const fix = {
            kind: 'gps' as const,
            subEventId: mehndi,
            lat: scheduled.venue.lat,
            lng: scheduled.venue.lng,
            accuracyM: 0,
            recordedAt: scheduled.startsAt,
          };
          for (const change of [
            { lat: scheduled.venue.lat + 0.1 },
            { recordedAt: new Date(Date.parse(scheduled.startsAt) - 1).toISOString() },
            { recordedAt: scheduled.endsAt },
            { accuracyM: scheduled.verificationRadiusM + 1 },
            { subEventId: randomUUID() },
          ]) {
            await expect(
              preflightUpload(apiDeps(), g.id, event.id, {
                contentHash: hash(),
                subEventId: mehndi,
                verifications: [{ ...fix, ...change }],
              }),
            ).rejects.toMatchObject({ code: 'unverified', status: 409 });
          }
          await expect(checkIns(g.id)).resolves.toEqual([]);
          await expect(countMedia(event.id)).resolves.toBe(0);
          await expect(
            preflightUpload(apiDeps(), g.id, event.id, {
              contentHash: hash(),
              subEventId: mehndi,
              verifications: [fix],
            }),
          ).resolves.toMatchObject({ created: true });
          expect(await checkIns(g.id)).toEqual([
            { user_id: g.id, sub_event_id: mehndi, method: 'gps', verified_at: expect.any(String) },
          ]);
        }, 60_000);

        it('refuses pending, blocked, removed, non-members and another events Admin without writing a check-in or media', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const foreignAdmin = await createNamedUser();
          const { event, mehndi } = await eventWithSchedule(a.id);
          await eventWithSchedule(foreignAdmin.id);
          await addMember(event.id, g.id, 'guest', 'pending');
          for (const status of ['pending', 'blocked', 'removed'] as const) {
            const changed = await admin
              .from('membership')
              .update({ status })
              .eq('event_id', event.id)
              .eq('user_id', g.id);
            expect(changed.error).toBeNull();
            await expect(
              media.start(newUpload(event.id, mehndi, g.id), UPLOAD_LIMITS),
            ).resolves.toEqual({ outcome: 'not_member' });
          }
          const removed = await admin
            .from('membership')
            .delete()
            .eq('event_id', event.id)
            .eq('user_id', g.id);
          expect(removed.error).toBeNull();
          for (const userId of [g.id, foreignAdmin.id]) {
            await expect(
              media.start(newUpload(event.id, mehndi, userId), UPLOAD_LIMITS),
            ).resolves.toEqual({ outcome: 'not_member' });
            await expect(checkIns(userId)).resolves.toEqual([]);
          }
          await expect(countMedia(event.id)).resolves.toBe(0);
        });

        it('checks unverified before the cap, records a check-in on full or duplicate, and resumes without verification', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi, baraat, walima } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const full = { maxMedia: 0, maxUnfinished: 50 };
          await expect(
            media.start(newUpload(event.id, mehndi, g.id, { verifiedSubEventIds: [] }), full),
          ).resolves.toEqual({ outcome: 'unverified' });
          await expect(media.start(newUpload(event.id, mehndi, g.id), full)).resolves.toEqual({
            outcome: 'full',
          });
          expect((await checkIns(g.id)).map((row) => row.sub_event_id)).toEqual([mehndi]);
          const original = newUpload(event.id, mehndi, g.id, { verifiedSubEventIds: [] });
          started(await media.start(original, UPLOAD_LIMITS));
          const deleted = await admin.from('venue_verification').delete().eq('user_id', g.id);
          expect(deleted.error).toBeNull();
          await expect(
            media.start(
              newUpload(event.id, mehndi, g.id, {
                verifiedSubEventIds: [],
                contentHash: original.contentHash,
              }),
              full,
            ),
          ).resolves.toMatchObject({ outcome: 'resumed', mediaId: original.mediaId });
          const completed = newUpload(event.id, mehndi, a.id, { verifiedSubEventIds: [] });
          started(await media.start(completed, UPLOAD_LIMITS));
          await expect(media.complete(completed.mediaId, a.id, 100)).resolves.toMatchObject({
            outcome: 'completed',
          });
          await expect(
            media.start(
              newUpload(event.id, walima, g.id, {
                contentHash: completed.contentHash,
                verifiedSubEventIds: [baraat],
              }),
              full,
            ),
          ).resolves.toEqual({ outcome: 'duplicate' });
          expect((await checkIns(g.id)).map((row) => row.sub_event_id)).toEqual([baraat]);
        }, 60_000);

        it('lets Admin, Photographer and a manually checked-in Guest create without per-sub-event rows', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const p = await createNamedUser();
          const { event, mehndi } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          await addMember(event.id, p.id, 'photographer', 'active');
          const checked = await admin
            .from('membership')
            .update({ admin_verified_at: new Date().toISOString() })
            .eq('event_id', event.id)
            .eq('user_id', g.id);
          expect(checked.error).toBeNull();
          for (const userId of [a.id, p.id, g.id]) {
            await expect(
              preflightUpload(apiDeps(), userId, event.id, {
                contentHash: hash(),
                subEventId: mehndi,
              }),
            ).resolves.toMatchObject({ created: true });
            await expect(checkIns(userId)).resolves.toEqual([]);
            expect((await store.findForCaller(event.id, userId))?.verification).toEqual({
              everySubEvent: true,
              subEventIds: [],
            });
          }
        });

        it('returns only this users verification rows in this event, with no state for inactive members', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi, baraat } = await eventWithSchedule(a.id);
          const foreign = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const seeded = await admin.from('venue_verification').insert([
            { user_id: g.id, sub_event_id: mehndi, method: 'gps' },
            { user_id: a.id, sub_event_id: baraat, method: 'gps' },
            { user_id: g.id, sub_event_id: foreign.mehndi, method: 'gps' },
          ]);
          expect(seeded.error).toBeNull();
          expect((await store.findForCaller(event.id, g.id))?.verification).toEqual({
            everySubEvent: false,
            subEventIds: [mehndi],
          });
          for (const status of ['pending', 'blocked', 'removed'] as const) {
            const changed = await admin
              .from('membership')
              .update({ status })
              .eq('event_id', event.id)
              .eq('user_id', g.id);
            expect(changed.error).toBeNull();
            expect((await store.findForCaller(event.id, g.id))?.verification).toBeNull();
          }
        });

        it('gives the app keys no verification rows, writes or RPC execution', async () => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi, baraat } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const row = { user_id: g.id, sub_event_id: mehndi, method: 'gps' };
          expect((await admin.from('venue_verification').insert(row)).error).toBeNull();
          const before = await checkIns(g.id);
          const clients = [anon, await signedInClient(g)];
          for (const client of clients) {
            const read = await client.from('venue_verification').select('*');
            expect(read.error).toBeNull();
            expect(read.data).toEqual([]);
            expect(
              (await client.from('venue_verification').insert({ ...row, sub_event_id: baraat }))
                .error,
            ).not.toBeNull();
            expect(
              (
                await client
                  .from('venue_verification')
                  .update({ method: 'gps' })
                  .eq('user_id', g.id)
              ).error,
            ).not.toBeNull();
            expect(
              (await client.from('venue_verification').delete().eq('user_id', g.id)).error,
            ).not.toBeNull();
            const direct = await client.rpc(
              'start_upload',
              startUploadParams(newUpload(event.id, baraat, g.id), UPLOAD_LIMITS),
            );
            expect(direct.error).not.toBeNull();
            expect(
              (await client.rpc('get_my_event', { p_event_id: event.id, p_user_id: g.id })).error,
            ).not.toBeNull();
          }
          await expect(checkIns(g.id)).resolves.toEqual(before);
          await expect(countMedia(event.id)).resolves.toBe(0);
        });
      });

      describe('S-16 venue QR schema', () => {
        const Credential = z.object({
          venue_id: z.uuid(),
          venue_name: z.string(),
          secret: z.string().regex(/^[0-9a-f]{64}$/),
        });

        async function qrList(eventId: string, actorId: string) {
          const result = await createVenueQrStore(db).list(eventId, actorId);
          return z.object({ outcome: z.string(), venue_qrs: z.array(Credential).optional() }).parse(
            result.outcome === 'listed'
              ? {
                  outcome: result.outcome,
                  venue_qrs: result.venueQrs.map((qr) => ({
                    venue_id: qr.venueId,
                    venue_name: qr.venueName,
                    secret: qr.payload.secret,
                  })),
                }
              : result,
          );
        }

        async function rotate(eventId: string, actorId: string, venueId: string, secret: string) {
          const result = await createVenueQrStore(db).regenerate(eventId, actorId, venueId, {
            expectedSecret: secret,
          });
          return z.object({ outcome: z.string(), venue_qr: Credential.optional() }).parse(
            result.outcome === 'regenerated'
              ? {
                  outcome: result.outcome,
                  venue_qr: {
                    venue_id: result.venueQr.venueId,
                    venue_name: result.venueQr.venueName,
                    secret: result.venueQr.payload.secret,
                  },
                }
              : result,
          );
        }

        async function credential(eventId: string, actorId: string, venueId: string) {
          const listed = await qrList(eventId, actorId);
          expect(listed.outcome).toBe('listed');
          const qr = listed.venue_qrs?.find((item) => item.venue_id === venueId);
          if (!qr) throw new Error('Expected a QR for the selected venue');
          return qr;
        }

        async function scansStart(upload: NewUpload, scans: unknown[], limits = UPLOAD_LIMITS) {
          const result = await admin.rpc('start_upload', {
            ...startUploadParams(upload, limits),
            p_qr_scans: scans,
          });
          expect(result.error).toBeNull();
          const rows = z.array(z.object({ outcome: z.string() })).parse(result.data);
          expect(rows).toHaveLength(1);
          return rows[0]?.outcome;
        }

        async function qrRows(userId: string) {
          const result = await admin
            .from('venue_verification')
            .select('*')
            .eq('user_id', userId)
            .order('sub_event_id');
          expect(result.error).toBeNull();
          return z
            .array(
              z.strictObject({
                user_id: z.uuid(),
                sub_event_id: z.uuid(),
                method: z.enum(['gps', 'qr']),
                verified_at: z.string(),
              }),
            )
            .parse(result.data);
        }

        async function fixture() {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const setup = await eventWithSchedule(a.id);
          await addMember(setup.event.id, g.id, 'guest', 'active');
          const schedule = (await subEvents.schedule(setup.event.id)) ?? [];
          const sub = schedule.find((item) => item.id === setup.mehndi);
          if (!sub) throw new Error('Expected Mehndi in the schedule');
          const qr = await credential(setup.event.id, a.id, sub.venue.id);
          const scan = {
            sub_event_id: sub.id,
            venue_id: qr.venue_id,
            secret: qr.secret,
            recorded_at: iso(T0 + HOUR),
          };
          const upload = newUpload(setup.event.id, sub.id, g.id, { verifiedSubEventIds: [] });
          return { ...setup, a, g, sub, qr, scan, upload };
        }

        const qrApiDeps = (mediaStore = media) => ({
          events: store,
          media: mediaStore,
          logger: silent,
          presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
          objectSize: () => Promise.resolve(null),
          deleteObject: () => Promise.resolve(),
        });

        it('accepts QR through API preflight and retains the server method and time on a GPS retry', async () => {
          const f = await fixture();
          const request = {
            contentHash: hash(),
            subEventId: f.mehndi,
            verifications: [
              {
                kind: 'qr' as const,
                version: 1 as const,
                venueId: f.qr.venue_id,
                secret: f.qr.secret,
                recordedAt: f.scan.recorded_at,
              },
            ],
          };
          await expect(
            preflightUpload(qrApiDeps(), f.g.id, f.event.id, request),
          ).resolves.toMatchObject({ created: true });
          const before = await qrRows(f.g.id);
          expect(before).toEqual([
            {
              user_id: f.g.id,
              sub_event_id: f.mehndi,
              method: 'qr',
              verified_at: expect.any(String),
            },
          ]);
          await expect(
            preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
              ...request,
              verifications: [
                {
                  kind: 'gps',
                  subEventId: f.mehndi,
                  lat: f.sub.venue.lat,
                  lng: f.sub.venue.lng,
                  accuracyM: 0,
                  recordedAt: f.scan.recorded_at,
                },
              ],
            }),
          ).resolves.toMatchObject({ created: false });
          await expect(qrRows(f.g.id)).resolves.toEqual(before);
        });

        it('retains a QR check-in for Y when API preflight refuses the photo in X', async () => {
          const f = await fixture();
          await expect(
            preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
              contentHash: hash(),
              subEventId: f.baraat,
              verifications: [
                {
                  kind: 'qr',
                  version: 1,
                  venueId: f.qr.venue_id,
                  secret: f.qr.secret,
                  recordedAt: f.scan.recorded_at,
                },
              ],
            }),
          ).rejects.toMatchObject({ code: 'unverified', status: 409 });
          expect((await qrRows(f.g.id)).map((row) => [row.sub_event_id, row.method])).toEqual([
            [f.mehndi, 'qr'],
          ]);
          await expect(countMedia(f.event.id)).resolves.toBe(0);
        });

        it('refuses another events real QR and accepts valid GPS alongside an incorrect QR secret', async () => {
          const f = await fixture();
          const foreign = await eventWithSchedule(f.a.id);
          const foreignSub = (await subEvents.schedule(foreign.event.id))?.[0];
          if (!foreignSub) throw new Error('Expected the foreign event schedule');
          const foreignQr = await credential(foreign.event.id, f.a.id, foreignSub.venue.id);
          await expect(
            preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
              contentHash: hash(),
              subEventId: f.mehndi,
              verifications: [
                {
                  kind: 'qr',
                  version: 1,
                  venueId: foreignQr.venue_id,
                  secret: foreignQr.secret,
                  recordedAt: foreignSub.startsAt,
                },
              ],
            }),
          ).rejects.toMatchObject({ code: 'unverified' });
          await expect(qrRows(f.g.id)).resolves.toEqual([]);
          const wrongSecret = (f.qr.secret.startsWith('0') ? '1' : '0') + f.qr.secret.slice(1);
          await expect(
            preflightUpload(qrApiDeps(), f.g.id, f.event.id, {
              contentHash: hash(),
              subEventId: f.mehndi,
              verifications: [
                {
                  kind: 'qr',
                  version: 1,
                  venueId: f.qr.venue_id,
                  secret: wrongSecret,
                  recordedAt: f.scan.recorded_at,
                },
                {
                  kind: 'gps',
                  subEventId: f.mehndi,
                  lat: f.sub.venue.lat,
                  lng: f.sub.venue.lng,
                  accuracyM: 0,
                  recordedAt: f.scan.recorded_at,
                },
              ],
            }),
          ).resolves.toMatchObject({ created: true });
          expect((await qrRows(f.g.id)).map((row) => row.method)).toEqual(['gps']);
        });

        it('gives two concurrent API rotations of one displayed secret one winner', async () => {
          const f = await fixture();
          const qrStore = createVenueQrStore(db);
          const results = await Promise.all([
            qrStore.regenerate(f.event.id, f.a.id, f.qr.venue_id, { expectedSecret: f.qr.secret }),
            qrStore.regenerate(f.event.id, f.a.id, f.qr.venue_id, { expectedSecret: f.qr.secret }),
          ]);
          expect(results.map((result) => result.outcome).sort()).toEqual([
            'regenerated',
            'venue_qr_changed',
          ]);
          const winner = results.find((result) => result.outcome === 'regenerated');
          expect(winner?.venueQr.payload.secret).not.toBe(f.qr.secret);
          expect((await credential(f.event.id, f.a.id, f.qr.venue_id)).secret).toBe(
            winner?.venueQr.payload.secret,
          );
        });

        it.each(['rotation', 'schedule', 'removal'] as const)(
          'refuses a %s between API schedule selection and SQL acceptance',
          async (change) => {
            const f = await fixture();
            const raced = {
              ...media,
              async verificationSchedule(eventId: string) {
                const snapshot = await media.verificationSchedule(eventId);
                if (change === 'rotation') {
                  expect(
                    (await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).outcome,
                  ).toBe('regenerated');
                } else if (change === 'schedule') {
                  const updated = await subEvents.update(f.event.id, f.baraat, {
                    venue: { id: f.sub.venue.id },
                    startsAt: iso(T0 + HOUR),
                    endsAt: iso(T0 + 2 * HOUR),
                  });
                  expect(updated.outcome).toBe('updated');
                } else {
                  const removed = await admin
                    .from('membership')
                    .update({ status: 'removed' })
                    .eq('event_id', f.event.id)
                    .eq('user_id', f.g.id);
                  expect(removed.error).toBeNull();
                }
                return snapshot;
              },
            };
            await expect(
              preflightUpload(qrApiDeps(raced), f.g.id, f.event.id, {
                contentHash: hash(),
                subEventId: f.mehndi,
                verifications: [
                  {
                    kind: 'qr',
                    version: 1,
                    venueId: f.qr.venue_id,
                    secret: f.qr.secret,
                    recordedAt: f.scan.recorded_at,
                  },
                ],
              }),
            ).rejects.toMatchObject({ code: change === 'removal' ? 'not_member' : 'unverified' });
            await expect(qrRows(f.g.id)).resolves.toEqual([]);
            await expect(countMedia(f.event.id)).resolves.toBe(0);
          },
        );

        it('lists one credential per venue and permits management on archived events', async () => {
          const f = await fixture();
          const schedule = (await subEvents.schedule(f.event.id)) ?? [];
          const expected = [...new Set(schedule.map((item) => item.venue.id))].sort();
          const before = await qrList(f.event.id, f.a.id);
          expect(before.venue_qrs?.map((qr) => qr.venue_id)).toEqual(expected);
          expect(
            (
              await admin
                .from('event')
                .update({ archived_at: iso(T0) })
                .eq('id', f.event.id)
            ).error,
          ).toBeNull();
          await expect(qrList(f.event.id, f.a.id)).resolves.toEqual(before);
          expect((await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).outcome).toBe(
            'regenerated',
          );
        });

        it('refuses wrong roles, inactive members, outsiders and another events venue without exposing a secret', async () => {
          const f = await fixture();
          for (const role of ['guest', 'photographer']) {
            expect(
              (
                await admin
                  .from('membership')
                  .update({ role })
                  .eq('event_id', f.event.id)
                  .eq('user_id', f.g.id)
              ).error,
            ).toBeNull();
            await expect(qrList(f.event.id, f.g.id)).resolves.toEqual({ outcome: 'wrong_role' });
            await expect(rotate(f.event.id, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
              outcome: 'wrong_role',
            });
          }
          for (const status of ['pending', 'blocked', 'removed']) {
            expect(
              (
                await admin
                  .from('membership')
                  .update({ status })
                  .eq('event_id', f.event.id)
                  .eq('user_id', f.g.id)
              ).error,
            ).toBeNull();
            await expect(qrList(f.event.id, f.g.id)).resolves.toEqual({ outcome: 'not_member' });
            await expect(rotate(f.event.id, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
              outcome: 'not_member',
            });
          }
          const outsider = await createNamedUser();
          const other = await eventWithSchedule(outsider.id);
          await expect(qrList(f.event.id, outsider.id)).resolves.toEqual({ outcome: 'not_member' });
          await expect(
            rotate(f.event.id, outsider.id, f.qr.venue_id, f.qr.secret),
          ).resolves.toEqual({ outcome: 'not_member' });
          const foreign = (await subEvents.schedule(other.event.id))?.[0]?.venue.id;
          if (!foreign) throw new Error('Expected another event venue');
          await expect(rotate(f.event.id, f.a.id, foreign, f.qr.secret)).resolves.toEqual({
            outcome: 'not_found',
          });
          await expect(credential(f.event.id, f.a.id, f.qr.venue_id)).resolves.toEqual(f.qr);
        }, 90_000);

        it('refuses unknown and deleted events before membership checks', async () => {
          const f = await fixture();
          for (const eventId of [randomUUID(), f.event.id]) {
            if (eventId === f.event.id) await softDeleteEvent(eventId);
            await expect(qrList(eventId, f.g.id)).resolves.toEqual({ outcome: 'not_found' });
            await expect(rotate(eventId, f.g.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
              outcome: 'not_found',
            });
          }
        });

        it('rotates once per displayed secret and preserves invites, memberships and recorded check-ins', async () => {
          const f = await fixture();
          expect(await scansStart(f.upload, [f.scan])).toBe('created');
          const before = await qrRows(f.g.id);
          const invites = await admin.from('invite').select('*').eq('event_id', f.event.id);
          const memberships = await admin.from('membership').select('*').eq('event_id', f.event.id);
          expect(invites.error).toBeNull();
          expect(memberships.error).toBeNull();
          const changed = await rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret);
          expect(changed.outcome).toBe('regenerated');
          expect(changed.venue_qr?.secret).not.toBe(f.qr.secret);
          await expect(rotate(f.event.id, f.a.id, f.qr.venue_id, f.qr.secret)).resolves.toEqual({
            outcome: 'venue_qr_changed',
          });
          await expect(qrRows(f.g.id)).resolves.toEqual(before);
          expect((await admin.from('invite').select('*').eq('event_id', f.event.id)).data).toEqual(
            invites.data,
          );
          expect(
            (await admin.from('membership').select('*').eq('event_id', f.event.id)).data,
          ).toEqual(memberships.data);
          const late = await createNamedUser();
          await addMember(f.event.id, late.id, 'guest', 'active');
          expect(
            await scansStart(
              newUpload(f.event.id, f.mehndi, late.id, { verifiedSubEventIds: [] }),
              [f.scan],
            ),
          ).toBe('unverified');
          await expect(qrRows(late.id)).resolves.toEqual([]);
        }, 90_000);

        it('refuses wrong proof and spoofed exemption, and writes nothing for removed membership', async () => {
          const f = await fixture();
          for (const change of [
            { secret: '0'.repeat(64) },
            { venue_id: randomUUID() },
            { sub_event_id: f.baraat },
            { recorded_at: f.sub.endsAt },
            { recorded_at: iso(T0 - 1) },
          ]) {
            expect(
              await scansStart({ ...f.upload, role: 'photographer' }, [{ ...f.scan, ...change }]),
            ).toBe('unverified');
          }
          await expect(qrRows(f.g.id)).resolves.toEqual([]);
          expect(
            (
              await admin
                .from('membership')
                .update({ status: 'removed' })
                .eq('event_id', f.event.id)
                .eq('user_id', f.g.id)
            ).error,
          ).toBeNull();
          expect(await scansStart(f.upload, [f.scan])).toBe('not_member');
          await expect(qrRows(f.g.id)).resolves.toEqual([]);
          await expect(countMedia(f.event.id)).resolves.toBe(0);
        }, 60_000);

        it('rechecks the scan-time winner after a schedule edit, includes the start and excludes the end', async () => {
          const f = await fixture();
          expect(
            (
              await admin
                .from('sub_event')
                .update({
                  venue_id: f.sub.venue.id,
                  starts_at: iso(T0 + HOUR),
                  ends_at: iso(T0 + 2 * HOUR),
                })
                .eq('id', f.baraat)
            ).error,
          ).toBeNull();
          expect(await scansStart(f.upload, [f.scan])).toBe('unverified');
          expect(
            await scansStart({ ...f.upload, subEventId: f.baraat }, [
              { ...f.scan, sub_event_id: f.baraat },
            ]),
          ).toBe('created');
          expect((await qrRows(f.g.id)).map((row) => row.sub_event_id)).toEqual([f.baraat]);
        });

        it('keeps a check-in on photo refusal, preserves its first method/time, and prefers GPS in a first-method tie', async () => {
          const f = await fixture();
          const full = { ...UPLOAD_LIMITS, maxMedia: 0 };
          expect(await scansStart(f.upload, [f.scan], full)).toBe('full');
          const before = await qrRows(f.g.id);
          expect(before).toHaveLength(1);
          expect(before[0]?.method).toBe('qr');
          expect(
            await scansStart({ ...f.upload, verifiedSubEventIds: [f.mehndi] }, [f.scan], full),
          ).toBe('full');
          await expect(qrRows(f.g.id)).resolves.toEqual(before);
          const other = await createNamedUser();
          await addMember(f.event.id, other.id, 'guest', 'active');
          expect(await scansStart(newUpload(f.event.id, f.mehndi, other.id), [f.scan], full)).toBe(
            'full',
          );
          expect((await qrRows(other.id))[0]?.method).toBe('gps');
        }, 60_000);

        it('gives the app keys no QR secrets, table writes or RPC execution', async () => {
          const f = await fixture();
          const clients = [anon, await signedInClient(f.a)];
          for (const client of clients) {
            const read = await client.from('venue').select('qr_secret').eq('event_id', f.event.id);
            expect(read.error).toBeNull();
            expect(read.data).toEqual([]);
            expect(
              (
                await client
                  .from('venue_verification')
                  .insert({ user_id: f.g.id, sub_event_id: f.mehndi, method: 'qr' })
              ).error,
            ).not.toBeNull();
            expect(
              (await client.rpc('list_venue_qrs', { p_event_id: f.event.id, p_actor_id: f.a.id }))
                .error,
            ).not.toBeNull();
            expect(
              (
                await client.rpc('regenerate_venue_qr', {
                  p_event_id: f.event.id,
                  p_actor_id: f.a.id,
                  p_venue_id: f.qr.venue_id,
                  p_expected_secret: f.qr.secret,
                })
              ).error,
            ).not.toBeNull();
            expect(
              (
                await client.rpc('start_upload', {
                  ...startUploadParams(f.upload, UPLOAD_LIMITS),
                  p_qr_scans: [f.scan],
                })
              ).error,
            ).not.toBeNull();
          }
          await expect(qrRows(f.g.id)).resolves.toEqual([]);
          await expect(credential(f.event.id, f.a.id, f.qr.venue_id)).resolves.toEqual(f.qr);
        }, 60_000);
      });

      it("creates the row with the keys built from its id, and resumes the caller's unfinished row with its own id and keys", async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi, baraat } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');

        const first = newUpload(event.id, mehndi, g.id);
        await expect(media.start(first, UPLOAD_LIMITS)).resolves.toEqual({
          outcome: 'created',
          mediaId: first.mediaId,
          uploadKey: `${first.mediaId}/upload.jpg`,
          uploadThumbKey: `${first.mediaId}/upload_thumb.webp`,
        });
        const row = await mediaRow(first.mediaId);
        expect(row).toMatchObject({
          event_id: event.id,
          sub_event_id: mehndi,
          uploader_user_id: g.id,
          uploader_role_at_upload: 'guest',
          content_hash: first.contentHash,
          size_bytes: null,
          uploaded_at: null,
          variant_version: 0,
          processed_at: null,
          deleted_at: null,
        });
        expect(new Date(row?.captured_at as string).toISOString()).toBe(first.capturedAt);

        // The app was killed after pre-flight. The retry offers a new id, another sub-event and
        // another time, and gets the first row back as it was.
        const retry = newUpload(event.id, baraat, g.id, {
          contentHash: first.contentHash,
          capturedAt: null,
        });
        await expect(media.start(retry, UPLOAD_LIMITS)).resolves.toEqual({
          outcome: 'resumed',
          mediaId: first.mediaId,
          uploadKey: first.uploadKey,
          uploadThumbKey: first.uploadThumbKey,
        });
        await expect(countMedia(event.id)).resolves.toBe(1);
        await expect(mediaRow(first.mediaId)).resolves.toMatchObject({ sub_event_id: mehndi });
      });

      it('stamps the time of the pre-flight on a photo with no capture time (D-98)', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const before = Date.now();
        const upload = newUpload(event.id, mehndi, a.id, { role: 'admin', capturedAt: null });
        started(await media.start(upload, UPLOAD_LIMITS));
        const at = Date.parse((await mediaRow(upload.mediaId))?.captured_at as string);
        // A minute either side, for the clocks of this machine and the database.
        expect(Math.abs(at - before)).toBeLessThan(60_000);
      });

      it("refuses another event's sub-event and a deleted one, and a soft-deleted event, writing nothing", async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const other = await eventWithSchedule(a.id);

        await expect(
          media.start(newUpload(event.id, other.mehndi, a.id), UPLOAD_LIMITS),
        ).resolves.toEqual({ outcome: 'sub_event_missing' });
        await expect(
          media.start(newUpload(event.id, randomUUID(), a.id), UPLOAD_LIMITS),
        ).resolves.toEqual({ outcome: 'sub_event_missing' });

        await softDeleteEvent(event.id);
        await expect(
          media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS),
        ).resolves.toEqual({ outcome: 'not_found' });
        await expect(countMedia(event.id)).resolves.toBe(0);
        await expect(countMedia(other.event.id)).resolves.toBe(0);
      });

      it("treats another user's unfinished row as no duplicate, refuses a live finished duplicate, and lets a deleted photo upload again (D-130)", async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const p = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        const contentHash = hash();

        const mine = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
        const theirs = newUpload(event.id, mehndi, g.id, { contentHash });
        const racing = newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash });
        started(await media.start(mine, UPLOAD_LIMITS));
        await expect(media.start(theirs, UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
          mediaId: theirs.mediaId,
        });
        await expect(media.start(racing, UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
          mediaId: racing.mediaId,
        });

        await expect(media.complete(mine.mediaId, a.id, 1000)).resolves.toMatchObject({
          outcome: 'completed',
        });
        // The Guest's own unfinished row resumes, and completion answers duplicate while mine is live (D-122).
        await expect(
          media.start(newUpload(event.id, mehndi, g.id, { contentHash }), UPLOAD_LIMITS),
        ).resolves.toMatchObject({ outcome: 'resumed', mediaId: theirs.mediaId });
        await expect(media.complete(racing.mediaId, p.id, 1000)).resolves.toEqual({
          outcome: 'duplicate',
        });
        await expect(mediaRow(racing.mediaId)).resolves.toBeNull();
        // A new pre-flight with the same hash is refused while mine is live.
        await expect(
          media.start(
            newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash }),
            UPLOAD_LIMITS,
          ),
        ).resolves.toEqual({ outcome: 'duplicate' });

        // Once mine is soft-deleted, the same bytes can be uploaded and completed again (D-130).
        await softDeleteMedia(mine.mediaId);
        const reupload = newUpload(event.id, mehndi, p.id, { role: 'photographer', contentHash });
        await expect(media.start(reupload, UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
          mediaId: reupload.mediaId,
        });
        await expect(media.complete(theirs.mediaId, g.id, 1000)).resolves.toMatchObject({
          outcome: 'completed',
        });
        // With theirs now live, p's racing reupload is refused at completion as a live duplicate.
        await expect(media.complete(reupload.mediaId, p.id, 1000)).resolves.toEqual({
          outcome: 'duplicate',
        });
        await expect(mediaRow(reupload.mediaId)).resolves.toBeNull();
        await expect(countMedia(event.id)).resolves.toBe(2);
      });

      it('takes the same photo into two events (root invariant 7)', async () => {
        const a = await createNamedUser();
        const first = await eventWithSchedule(a.id);
        const second = await eventWithSchedule(a.id);
        const contentHash = hash();
        for (const { event, mehndi } of [first, second]) {
          const upload = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
          await expect(media.start(upload, UPLOAD_LIMITS)).resolves.toMatchObject({
            outcome: 'created',
          });
          await expect(media.complete(upload.mediaId, a.id, 1000)).resolves.toMatchObject({
            outcome: 'completed',
          });
        }
      });

      it('completes once: one message, the size and uploaded_at set, processed_at still null, and a repeat changes nothing', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
        started(await media.start(upload, UPLOAD_LIMITS));

        const first = await media.complete(upload.mediaId, a.id, 2_481_337);
        expect(first).toEqual({ outcome: 'completed', messageId: expect.any(Number) });
        const row = await mediaRow(upload.mediaId);
        expect(row).toMatchObject({ size_bytes: 2_481_337, processed_at: null });
        expect(row?.uploaded_at).not.toBeNull();

        await expect(media.complete(upload.mediaId, a.id, 99)).resolves.toEqual({
          outcome: 'completed',
          messageId: null,
        });
        await expect(mediaRow(upload.mediaId)).resolves.toEqual(row);

        // Two completions of one fresh row at once send one message between them.
        const next = newUpload(event.id, mehndi, a.id, { role: 'admin' });
        started(await media.start(next, UPLOAD_LIMITS));
        const both = await Promise.all([
          media.complete(next.mediaId, a.id, 10),
          media.complete(next.mediaId, a.id, 10),
        ]);
        const sent = both.filter((r) => r.outcome === 'completed' && r.messageId !== null);
        expect(both.map((r) => r.outcome)).toEqual(['completed', 'completed']);
        expect(sent).toHaveLength(1);
      });

      it('completes once by queueing face_process for that photo (root invariant 1)', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
        started(await media.start(upload, UPLOAD_LIMITS));
        // Read before a commit, so the dev server's worker cannot take the message first.
        const undo = new Error('rolled back on purpose');
        await owner
          .begin(async (tx) => {
            const [done] = await tx<{ message_id: string }[]>`
              select message_id from public.complete_upload(
                p_media_id => ${upload.mediaId}, p_user_id => ${a.id}, p_size_bytes => 10
              )`;
            const queued = await tx`
              select message from pgmq.q_jobs where msg_id = ${done!.message_id}`;
            expect([...queued]).toEqual([
              { message: { job: 'face_process', media_id: upload.mediaId } },
            ]);
            throw undo;
          })
          .catch((error: unknown) => {
            if (error !== undo) throw error;
          });
      });

      it.each(['removed', 'blocked'] as const)(
        'refuses completion after membership becomes %s',
        async (status) => {
          const a = await createNamedUser();
          const g = await createNamedUser();
          const { event, mehndi } = await eventWithSchedule(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          const upload = newUpload(event.id, mehndi, g.id);
          started(await media.start(upload, UPLOAD_LIMITS));
          const changed = await admin
            .from('membership')
            .update({ status })
            .eq('event_id', event.id)
            .eq('user_id', g.id);
          expect(changed.error).toBeNull();
          await expect(media.complete(upload.mediaId, g.id, 10)).resolves.toEqual({
            outcome: 'not_member',
          });
          await expect(mediaRow(upload.mediaId)).resolves.toMatchObject({
            uploaded_at: null,
            size_bytes: null,
            processed_at: null,
          });
        },
      );

      it('answers not_uploader to anyone else, not_found for a soft-deleted event, and gone for no row, changing nothing', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const upload = newUpload(event.id, mehndi, g.id);
        started(await media.start(upload, UPLOAD_LIMITS));

        // The event's Admin included.
        await expect(media.complete(upload.mediaId, a.id, 10)).resolves.toEqual({
          outcome: 'not_uploader',
        });
        await expect(media.complete(randomUUID(), g.id, 10)).resolves.toEqual({ outcome: 'gone' });
        await softDeleteEvent(event.id);
        await expect(media.complete(upload.mediaId, g.id, 10)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(mediaRow(upload.mediaId)).resolves.toMatchObject({
          uploaded_at: null,
          size_bytes: null,
        });
      });

      it('ends two users completing one hash at once as one completed and one duplicate, the loser deleted', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const contentHash = hash();
        const mine = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
        const theirs = newUpload(event.id, mehndi, g.id, { contentHash });
        started(await media.start(mine, UPLOAD_LIMITS));
        started(await media.start(theirs, UPLOAD_LIMITS));

        const results = await Promise.all([
          media.complete(mine.mediaId, a.id, 10),
          media.complete(theirs.mediaId, g.id, 10),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['completed', 'duplicate']);
        const loser = results[0]?.outcome === 'duplicate' ? mine : theirs;
        await expect(mediaRow(loser.mediaId)).resolves.toBeNull();
        await expect(countMedia(event.id)).resolves.toBe(1);
      });

      it('ends two devices on one account sending one photo at once with one row', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const contentHash = hash();
        const results = await Promise.all([
          media.start(newUpload(event.id, mehndi, a.id, { contentHash }), UPLOAD_LIMITS),
          media.start(newUpload(event.id, mehndi, a.id, { contentHash }), UPLOAD_LIMITS),
        ]);
        expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'resumed']);
        expect(started(results[0])).toBe(started(results[1]));
        await expect(countMedia(event.id)).resolves.toBe(1);
      });

      it('refuses the 2,001st row, lets one of two pre-flights take the last place, counts unfinished rows and not soft-deleted ones, and still resumes at the cap', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');

        // 1,999 unfinished rows from the Guest, inserted directly in four batches.
        const filler = Array.from({ length: MAX_EVENT_MEDIA - 1 }, () => {
          const id = randomUUID();
          const keys = uploadKeys(id);
          return {
            id,
            event_id: event.id,
            sub_event_id: mehndi,
            uploader_user_id: g.id,
            uploader_role_at_upload: 'guest',
            captured_at: '2026-12-10T15:00:00.000Z',
            content_hash: hash(),
            upload_key: keys.photo,
            upload_thumb_key: keys.thumbnail,
          };
        });
        for (let i = 0; i < filler.length; i += 500) {
          const insert = await admin.from('media').insert(filler.slice(i, i + 500));
          expect(insert.error).toBeNull();
        }

        const offers = [
          newUpload(event.id, mehndi, a.id, { role: 'admin' }),
          newUpload(event.id, mehndi, a.id, { role: 'admin' }),
        ];
        const results = await Promise.all(offers.map((o) => media.start(o, UPLOAD_LIMITS)));
        expect(results.map((r) => r.outcome).sort()).toEqual(['created', 'full']);
        await expect(countMedia(event.id)).resolves.toBe(MAX_EVENT_MEDIA);

        // The winner's own retry resumes at the cap.
        const winner = offers[results.findIndex((r) => r.outcome === 'created')];
        await expect(
          media.start(
            newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash: winner?.contentHash }),
            UPLOAD_LIMITS,
          ),
        ).resolves.toMatchObject({ outcome: 'resumed', mediaId: winner?.mediaId });
        await expect(
          media.start(newUpload(event.id, mehndi, g.id), UPLOAD_LIMITS),
        ).resolves.toEqual({ outcome: 'full' });

        // A soft-deleted row frees its place. The Admin takes it, since the Guest's 1,998 unfinished
        // rows are far past the per-uploader limit.
        await softDeleteMedia(filler[0]?.id ?? '');
        await expect(
          media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), UPLOAD_LIMITS),
        ).resolves.toMatchObject({ outcome: 'created' });
        await expect(
          media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), UPLOAD_LIMITS),
        ).resolves.toEqual({ outcome: 'full' });
      }, 60_000);

      it('refuses a new row once the caller holds the most unfinished rows allowed, and lets a resume, another person and a freed place through', async () => {
        const a = await createNamedUser();
        const g = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const limits = { ...UPLOAD_LIMITS, maxUnfinished: 2 };

        const first = newUpload(event.id, mehndi, g.id);
        const second = newUpload(event.id, mehndi, g.id);
        started(await media.start(first, limits));
        started(await media.start(second, limits));
        await expect(media.start(newUpload(event.id, mehndi, g.id), limits)).resolves.toEqual({
          outcome: 'too_many',
        });
        await expect(
          media.start(
            newUpload(event.id, mehndi, g.id, { contentHash: first.contentHash }),
            limits,
          ),
        ).resolves.toMatchObject({ outcome: 'resumed', mediaId: first.mediaId });
        started(await media.start(newUpload(event.id, mehndi, a.id, { role: 'admin' }), limits));

        // A finished upload frees a place, and so does a soft-deleted unfinished row.
        await media.complete(first.mediaId, g.id, 10);
        started(await media.start(newUpload(event.id, mehndi, g.id), limits));
        await expect(media.start(newUpload(event.id, mehndi, g.id), limits)).resolves.toEqual({
          outcome: 'too_many',
        });
        await softDeleteMedia(second.mediaId);
        started(await media.start(newUpload(event.id, mehndi, g.id), limits));
        await expect(countMedia(event.id)).resolves.toBe(5);
      });

      it('never resumes a soft-deleted unfinished row, and completes it as gone', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const contentHash = hash();
        const deleted = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
        started(await media.start(deleted, UPLOAD_LIMITS));
        await softDeleteMedia(deleted.mediaId);

        const again = newUpload(event.id, mehndi, a.id, { role: 'admin', contentHash });
        await expect(media.start(again, UPLOAD_LIMITS)).resolves.toMatchObject({
          outcome: 'created',
          mediaId: again.mediaId,
        });
        await expect(media.findUpload(deleted.mediaId)).resolves.toBeNull();
        await expect(media.complete(deleted.mediaId, a.id, 10)).resolves.toEqual({
          outcome: 'gone',
        });
        await expect(mediaRow(deleted.mediaId)).resolves.toMatchObject({
          uploaded_at: null,
          size_bytes: null,
        });
        await expect(media.complete(again.mediaId, a.id, 10)).resolves.toMatchObject({
          outcome: 'completed',
        });
      });

      it('refuses to delete a sub-event with an unfinished or a soft-deleted photo, and deletes one with none', async () => {
        const a = await createNamedUser();
        const { event, mehndi, baraat, walima } = await eventWithSchedule(a.id);
        started(await media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS));
        const finished = newUpload(event.id, baraat, a.id);
        started(await media.start(finished, UPLOAD_LIMITS));
        await media.complete(finished.mediaId, a.id, 10);
        await softDeleteMedia(finished.mediaId);

        await expect(subEvents.remove(event.id, mehndi)).resolves.toEqual({
          outcome: 'has_media',
        });
        await expect(subEvents.remove(event.id, baraat)).resolves.toEqual({
          outcome: 'has_media',
        });
        await expect(subEvents.remove(event.id, walima)).resolves.toMatchObject({
          outcome: 'deleted',
        });
        await expect(countMedia(event.id)).resolves.toBe(2);
      });

      it("refuses, in the table itself, another event's sub-event, a key outside the row's own family, a bad hash, and a row published before its upload", async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const other = await eventWithSchedule(a.id);
        const valid = () => {
          const id = randomUUID();
          const keys = uploadKeys(id);
          return {
            id,
            event_id: event.id,
            sub_event_id: mehndi,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: '2026-12-10T15:00:00.000Z',
            content_hash: hash(),
            upload_key: keys.photo,
            upload_thumb_key: keys.thumbnail,
          };
        };
        const insert = (row: Record<string, unknown>) => admin.from('media').insert(row);

        await expect(insert({ ...valid(), sub_event_id: other.mehndi })).resolves.toMatchObject({
          error: { code: '23503' },
        });
        const stolen = valid();
        await expect(insert({ ...valid(), upload_key: stolen.upload_key })).resolves.toMatchObject({
          error: { code: '23514' },
        });
        await expect(
          insert({ ...valid(), upload_thumb_key: `events/${event.id}/cover_${randomUUID()}.jpg` }),
        ).resolves.toMatchObject({ error: { code: '23514' } });
        await expect(
          insert({ ...valid(), content_hash: hash().toUpperCase() }),
        ).resolves.toMatchObject({ error: { code: '23514' } });
        await expect(
          insert({ ...valid(), processed_at: new Date().toISOString() }),
        ).resolves.toMatchObject({ error: { code: '23514' } });
        await expect(
          insert({ ...valid(), uploaded_at: new Date().toISOString() }),
        ).resolves.toMatchObject({ error: { code: '23514' } });
        await expect(countMedia(event.id)).resolves.toBe(0);
      });

      it('blocks deleting an account that has photos (Ukasha, S-12 api build)', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        started(await media.start(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS));

        const deleted = await admin.auth.admin.deleteUser(a.id);
        expect(deleted.error).not.toBeNull();
        const still = await admin.auth.admin.getUserById(a.id);
        expect(still.data.user?.id).toBe(a.id);
        // The event's delete in afterAll removes the row, and the account goes after it.
      });

      it('shows the publishable key and a signed-in uploader no media rows, and lets neither write or call the functions', async () => {
        const a = await createNamedUser();
        const { event, mehndi } = await eventWithSchedule(a.id);
        const upload = newUpload(event.id, mehndi, a.id, { role: 'admin' });
        started(await media.start(upload, UPLOAD_LIMITS));
        const before = await mediaRow(upload.mediaId);
        const clients = [
          anon,
          // The row's own uploader, who still reads and writes nothing directly (root invariant 14).
          await signedInClient(a),
        ];

        for (const client of clients) {
          const read = await client.from('media').select('id').eq('event_id', event.id);
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          const write = await client
            .from('media')
            .update({ processed_at: new Date().toISOString() })
            .eq('id', upload.mediaId);
          expect(write.error).not.toBeNull();
          const insert = await client.from('media').insert({ ...upload, id: randomUUID() });
          expect(insert.error).not.toBeNull();
          const start = await client.rpc(
            'start_upload',
            startUploadParams(newUpload(event.id, mehndi, a.id), UPLOAD_LIMITS),
          );
          expect(start.error).not.toBeNull();
          const complete = await client.rpc('complete_upload', {
            p_media_id: upload.mediaId,
            p_user_id: a.id,
            p_size_bytes: 10,
          });
          expect(complete.error).not.toBeNull();
        }

        await expect(mediaRow(upload.mediaId)).resolves.toEqual(before);
        await expect(countMedia(event.id)).resolves.toBe(1);
      });
    });

    describe('attendee management (D-143)', () => {
      const attendees = createAttendeeStore(db);
      const invites = createInviteStore(db);
      const page = { search: '', role: null, subEventId: null, checkIn: null, after: null };
      async function row(eventId: string, userId: string) {
        const result = await admin
          .from('membership')
          .select('*')
          .eq('event_id', eventId)
          .eq('user_id', userId)
          .single();
        expect(result.error).toBeNull();
        return result.data as {
          id: string;
          access_version: number;
          role: string;
          status: string;
          requested_at: string;
          admin_verified_at: string | null;
          last_viewed_at: string | null;
        };
      }
      async function edit(eventId: string, userId: string, fields: Record<string, unknown>) {
        const result = await admin
          .from('membership')
          .update(fields)
          .eq('event_id', eventId)
          .eq('user_id', userId);
        expect(result.error).toBeNull();
      }
      async function fixture() {
        const a = await createNamedUser('Admin');
        const t = await createNamedUser('Ayesha_% Studio');
        const x = await createNamedUser('Other Member');
        const event = await createdEvent(a.id);
        await addMember(event.id, t.id, 'photographer', 'active');
        const current = await row(event.id, t.id);
        const expected = { id: current.id, version: String(current.access_version) };
        return { a, t, x, event, expected };
      }
      async function call(
        eventId: string,
        actorId: string,
        userId: string,
        action: 'role' | 'remove' | 'block',
        expected: { id: string; version: string },
        role: 'guest' | 'photographer' | null = null,
        cap = 150,
      ) {
        return attendees.mutate(eventId, actorId, userId, action, expected, role, cap);
      }

      it('rechecks every actor, event and target in all attendee RPCs without writing', async () => {
        const { a, t, x, event, expected } = await fixture();
        const other = await createdEvent(x.id);
        const before = await row(event.id, t.id);
        for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
          if (state === 'pending') await addMember(event.id, x.id, 'guest', 'pending');
          else if (state !== null)
            await edit(event.id, x.id, {
              role: state === 'photographer' ? 'photographer' : 'guest',
              status: ['guest', 'photographer'].includes(state) ? 'active' : state,
            });
          const outcome =
            state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
          await expect(attendees.list(event.id, x.id, page)).resolves.toEqual({ outcome });
          for (const action of ['role', 'remove', 'block'] as const)
            await expect(call(event.id, x.id, t.id, action, expected, 'guest')).resolves.toEqual({
              outcome,
            });
        }
        for (const action of ['role', 'remove', 'block'] as const) {
          await expect(call(other.id, x.id, t.id, action, expected, 'guest')).resolves.toEqual({
            outcome: 'not_found',
          });
          await expect(call(event.id, a.id, a.id, action, expected, 'guest')).resolves.toEqual({
            outcome: 'invalid_request',
          });
          await expect(
            call(event.id, a.id, t.id, action, { ...expected, id: randomUUID() }, 'guest'),
          ).resolves.toEqual({ outcome: 'membership_changed' });
        }
        await expect(row(event.id, t.id)).resolves.toEqual(before);
        const deleted = await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', event.id);
        expect(deleted.error).toBeNull();
        await expect(attendees.list(event.id, a.id, page)).resolves.toEqual({
          outcome: 'not_found',
        });
        for (const action of ['role', 'remove', 'block'] as const)
          await expect(call(event.id, a.id, t.id, action, expected, 'guest')).resolves.toEqual({
            outcome: 'not_found',
          });
      }, 120_000);

      it('lists only active names, searches literal pattern characters, orders and paginates without private columns', async () => {
        const { a, t, x, event } = await fixture();
        await addMember(event.id, x.id, 'guest', 'pending');
        const privateAvatarKey = `users/${t.id}/avatar_${randomUUID()}.jpg`;
        const privateAvatar = await admin
          .from('profile')
          .update({ avatar_key: privateAvatarKey })
          .eq('user_id', t.id);
        expect(privateAvatar.error).toBeNull();
        const dnp = await admin
          .from('membership')
          .update({ dnp_activated_at: iso(T0) })
          .eq('event_id', event.id)
          .eq('user_id', t.id);
        expect(dnp.error).toBeNull();
        const listed = await attendees.list(event.id, a.id, page);
        expect(listed).toMatchObject({ outcome: 'listed' });
        if (listed.outcome !== 'listed') throw new Error('No list');
        expect(listed.rows.map((r) => r.userId)).toEqual([a.id, t.id]);
        expect(listed.rows[1]).toMatchObject({
          fullName: 'Ayesha_% Studio',
          version: '1',
          avatarKey: privateAvatarKey,
          dnpActive: true,
        });
        expect(Object.keys(listed.rows[1]!).sort()).toEqual([
          'avatarKey',
          'dnpActive',
          'fullName',
          'id',
          'requestedAt',
          'role',
          'userId',
          'verification',
          'version',
        ]);
        await expect(
          attendees.list(event.id, a.id, { ...page, search: '_% sTuDio' }),
        ).resolves.toMatchObject({ rows: [{ userId: t.id }] });
        await expect(
          attendees.list(event.id, a.id, { ...page, search: 'absent' }),
        ).resolves.toMatchObject({ rows: [] });
        await expect(
          attendees.list(event.id, a.id, { ...page, role: 'guest' }),
        ).resolves.toMatchObject({ rows: [] });
        await expect(
          attendees.list(event.id, a.id, { ...page, after: { name: 'Admin', userId: a.id } }),
        ).resolves.toMatchObject({ rows: [{ userId: t.id }] });
        const archived = await admin
          .from('event')
          .update({ archived_at: new Date().toISOString() })
          .eq('id', event.id);
        expect(archived.error).toBeNull();
        await expect(
          attendees.list(event.id, a.id, { ...page, role: 'admin' }),
        ).resolves.toMatchObject({ rows: [{ userId: a.id }] });
      });

      it('advances versions only for access changes and guards the creator identity and Admin role', async () => {
        const { a, t, x, event, expected } = await fixture();
        const before = await row(event.id, t.id);
        await edit(event.id, t.id, {
          last_viewed_at: iso(T0),
          admin_verified_at: iso(T0),
          access_version: 800,
        });
        expect((await row(event.id, t.id)).access_version).toBe(1);
        const same = await call(event.id, a.id, t.id, 'role', expected, 'photographer');
        expect(same).toMatchObject({
          outcome: 'updated',
          membership: { accessVersion: accessVersion(expected.id, '1') },
        });
        for (const fields of [
          { role: 'guest' },
          { status: 'removed' },
          { user_id: x.id },
          { event_id: randomUUID() },
          { id: randomUUID() },
        ]) {
          const guarded = await admin
            .from('membership')
            .update(fields)
            .eq('event_id', event.id)
            .eq('user_id', a.id);
          expect(guarded.error?.code).toBe('23514');
        }
        const promoted = await admin
          .from('membership')
          .update({ role: 'admin' })
          .eq('id', expected.id);
        expect(promoted.error?.code).toBe('23514');
        const changed = await call(event.id, a.id, t.id, 'role', expected, 'guest');
        expect(changed).toMatchObject({
          outcome: 'updated',
          membership: { role: 'guest', accessVersion: accessVersion(expected.id, '2') },
        });
        await expect(call(event.id, a.id, t.id, 'role', expected, 'guest')).resolves.toEqual({
          outcome: 'membership_changed',
        });
        const after = await row(event.id, t.id);
        expect(after).toEqual({
          ...before,
          role: 'guest',
          access_version: 2,
          last_viewed_at: after.last_viewed_at,
          admin_verified_at: after.admin_verified_at,
        });
        expect(new Date(after.last_viewed_at!).toISOString()).toBe(iso(T0));
        expect(new Date(after.admin_verified_at!).toISOString()).toBe(iso(T0));
      });

      it('retains membership fields and uploads, makes lost responses stale, and protects rejoins and recreated rows', async () => {
        const { a, t, event, expected } = await fixture();
        await edit(event.id, t.id, { admin_verified_at: iso(T0), last_viewed_at: iso(T0) });
        const before = await row(event.id, t.id);
        const mediaId = randomUUID();
        const media = await admin
          .from('media')
          .insert({
            id: mediaId,
            event_id: event.id,
            uploader_user_id: t.id,
            sub_event_id: (
              await admin.from('sub_event').select('id').eq('event_id', event.id).limit(1).single()
            ).data!.id,
            content_hash: 'a'.repeat(64),
            upload_key: `${mediaId}/upload.jpg`,
            upload_thumb_key: `${mediaId}/upload_thumb.webp`,
            captured_at: iso(T0),
            uploader_role_at_upload: 'photographer',
          })
          .select('id')
          .single();
        expect(media.error).toBeNull();
        const [one, two] = await Promise.all([
          call(event.id, a.id, t.id, 'remove', expected),
          call(event.id, a.id, t.id, 'block', expected),
        ]);
        expect([one.outcome, two.outcome].sort()).toEqual(['membership_changed', 'updated']);
        const after = await row(event.id, t.id);
        expect(after).toEqual({ ...before, status: after.status, access_version: 2 });
        const retained = await admin
          .from('media')
          .select('id, deleted_at')
          .eq('id', mediaId)
          .single();
        expect(retained.error).toBeNull();
        expect(retained.data).toEqual({ id: mediaId, deleted_at: null });
        for (const action of ['role', 'remove', 'block'] as const)
          await expect(
            call(event.id, a.id, t.id, action, { id: after.id, version: '2' }, 'guest'),
          ).resolves.toEqual({ outcome: 'membership_changed' });
        await edit(event.id, t.id, { status: 'removed' });
        const link = await admin
          .from('invite')
          .select('token')
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .single();
        expect(link.error).toBeNull();
        await expect(
          invites.join(t.id, { token: (link.data as { token: string }).token }, 150),
        ).resolves.toMatchObject({
          outcome: 'rejoined',
        });
        await expect(call(event.id, a.id, t.id, 'block', expected)).resolves.toEqual({
          outcome: 'membership_changed',
        });
        const rejoined = await row(event.id, t.id);
        const gone = await admin.from('membership').delete().eq('id', rejoined.id);
        expect(gone.error).toBeNull();
        await addMember(event.id, t.id, 'guest', 'active');
        await expect(
          call(event.id, a.id, t.id, 'remove', {
            id: rejoined.id,
            version: String(rejoined.access_version),
          }),
        ).resolves.toEqual({ outcome: 'membership_changed' });
      });

      it('shares the guest cap lock with conversions, joins and automatic admission', async () => {
        const { a, t, x, event, expected } = await fixture();
        await addMember(event.id, x.id, 'guest', 'active');
        const fullBefore = await row(event.id, t.id);
        await expect(call(event.id, a.id, t.id, 'role', expected, 'guest', 1)).resolves.toEqual({
          outcome: 'event_full',
        });
        await expect(row(event.id, t.id)).resolves.toEqual(fullBefore);
        const j = await createNamedUser();
        const invite = await admin
          .from('invite')
          .select('token')
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .single();
        expect(invite.error).toBeNull();
        const [conversion, joined] = await Promise.all([
          call(event.id, a.id, t.id, 'role', expected, 'guest', 2),
          invites.join(j.id, { token: (invite.data as { token: string }).token }, 2),
        ]);
        expect([conversion.outcome, joined.outcome].sort()).toEqual(
          conversion.outcome === 'updated' ? ['full', 'updated'] : ['created', 'event_full'],
        );
        const count = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .eq('status', 'active');
        expect(count.error).toBeNull();
        expect(count.count).toBe(2);

        const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addMember(manual.id, t.id, 'photographer', 'active');
        await addMember(manual.id, x.id, 'guest', 'pending');
        const target = await row(manual.id, t.id);
        const [converted, switched] = await Promise.all([
          call(
            manual.id,
            a.id,
            t.id,
            'role',
            { id: target.id, version: String(target.access_version) },
            'guest',
            1,
          ),
          store.updateSettings(manual.id, { approvalMode: 'auto' }, 1),
        ]);
        expect(converted.outcome).toBe(
          switched.outcome === 'updated' && switched.admitted === 1 ? 'event_full' : 'updated',
        );
        const manualCount = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', manual.id)
          .eq('role', 'guest')
          .eq('status', 'active');
        expect(manualCount.count).toBe(1);
      });

      it('permits archived actions and denies direct RPC and table access to anon and authenticated Admins', async () => {
        const { a, t, event, expected } = await fixture();
        const archived = await admin
          .from('event')
          .update({ archived_at: new Date().toISOString() })
          .eq('id', event.id);
        expect(archived.error).toBeNull();
        const params = attendeeMutationParams(event.id, a.id, t.id, expected);
        for (const client of [anon, await signedInClient(a)]) {
          for (const [name, args] of [
            [
              'list_attendees',
              {
                p_event_id: event.id,
                p_actor_id: a.id,
                p_search: '',
                p_role: null,
                p_after_name: null,
                p_after_user_id: null,
              },
            ],
            ['change_attendee_role', { ...params, p_role: 'guest', p_max_guests: 150 }],
            ['remove_attendee', params],
            ['block_attendee', params],
            [
              'mutate_attendee',
              { ...params, p_action: 'remove', p_role: null, p_max_guests: null },
            ],
          ] as const) {
            const result = await client.rpc(name, args);
            expect(result.error).not.toBeNull();
            expect(result.data).toBeNull();
          }
          const hidden = await client
            .from('membership')
            .select('access_version')
            .eq('event_id', event.id);
          expect(hidden.error).toBeNull();
          expect(hidden.data).toEqual([]);
          const denied = await client
            .from('membership')
            .update({ role: 'guest' })
            .eq('id', expected.id);
          expect(denied.error).not.toBeNull();
        }
        await expect(call(event.id, a.id, t.id, 'role', expected, 'guest')).resolves.toMatchObject({
          outcome: 'updated',
        });
      });
    });

    describe('S-17 manual check-in and coverage (D-157)', () => {
      const attendees = createAttendeeStore(db);
      const invites = createInviteStore(db);
      const page = { search: '', role: null, subEventId: null, checkIn: null, after: null };

      async function member(eventId: string, userId: string) {
        const result = await admin
          .from('membership')
          .select('*')
          .eq('event_id', eventId)
          .eq('user_id', userId)
          .single();
        expect(result.error).toBeNull();
        return result.data as {
          id: string;
          access_version: number;
          role: string;
          status: string;
          admin_verified_at: string | null;
          requested_at: string;
        };
      }
      async function edit(eventId: string, userId: string, fields: Record<string, unknown>) {
        const result = await admin
          .from('membership')
          .update(fields)
          .eq('event_id', eventId)
          .eq('user_id', userId);
        expect(result.error).toBeNull();
      }
      const version = (row: Awaited<ReturnType<typeof member>>) => ({
        id: row.id,
        version: String(row.access_version),
      });
      async function fixture() {
        const a = await createNamedUser('Admin');
        const t = await createNamedUser('Guest');
        const x = await createNamedUser('Other');
        const event = await createdEvent(a.id);
        await addMember(event.id, t.id, 'guest', 'active');
        const schedule = await admin
          .from('sub_event')
          .select('id')
          .eq('event_id', event.id)
          .order('starts_at');
        expect(schedule.error).toBeNull();
        const subEvents = (schedule.data ?? []).map((row: { id: string }) => row.id);
        const before = await member(event.id, t.id);
        return { a, t, x, event, subEvents, before, expected: version(before) };
      }
      async function verificationRows(userId: string) {
        const result = await admin
          .from('venue_verification')
          .select('*')
          .eq('user_id', userId)
          .order('sub_event_id');
        expect(result.error).toBeNull();
        return result.data;
      }
      async function guestLink(eventId: string) {
        const result = await admin
          .from('invite')
          .select('token')
          .eq('event_id', eventId)
          .eq('role', 'guest')
          .single();
        expect(result.error).toBeNull();
        return result.data as { token: string };
      }

      it('refuses wrong-role, inactive, outsider and other-event actors without writing', async () => {
        const { a, t, x, event, before, expected } = await fixture();
        await createdEvent(x.id);
        for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
          if (state === 'pending') await addMember(event.id, x.id, 'guest', 'pending');
          else if (state !== null)
            await edit(event.id, x.id, {
              role: state === 'photographer' ? 'photographer' : 'guest',
              status: ['guest', 'photographer'].includes(state) ? 'active' : state,
            });
          const outcome =
            state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
          await expect(attendees.forceVerify(event.id, x.id, t.id, expected)).resolves.toEqual({
            outcome,
          });
          await expect(attendees.list(event.id, x.id, page)).resolves.toEqual({ outcome });
          await expect(member(event.id, t.id)).resolves.toEqual(before);
        }
        const deleted = await admin
          .from('event')
          .update({ deleted_at: iso(T0) })
          .eq('id', event.id);
        expect(deleted.error).toBeNull();
        for (const eventId of [event.id, randomUUID()]) {
          await expect(attendees.forceVerify(eventId, a.id, t.id, expected)).resolves.toEqual({
            outcome: 'not_found',
          });
          await expect(attendees.list(eventId, a.id, page)).resolves.toEqual({
            outcome: 'not_found',
          });
        }
        await expect(member(event.id, t.id)).resolves.toEqual(before);
      }, 120_000);

      it('refuses absent, Admin, inactive and stale targets without a grant', async () => {
        const { a, t, x, event, before, expected } = await fixture();
        const other = await createdEvent(x.id);
        await addMember(other.id, t.id, 'guest', 'active');
        await expect(attendees.forceVerify(event.id, a.id, x.id, expected)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(attendees.forceVerify(event.id, a.id, a.id, expected)).resolves.toEqual({
          outcome: 'invalid_request',
        });
        for (const stale of [
          { ...expected, id: randomUUID() },
          { ...expected, version: '2' },
        ]) {
          await expect(attendees.forceVerify(event.id, a.id, t.id, stale)).resolves.toEqual({
            outcome: 'membership_changed',
          });
          await expect(member(event.id, t.id)).resolves.toEqual(before);
        }
        for (const status of ['pending', 'removed', 'blocked']) {
          await edit(event.id, t.id, { status });
          const current = await member(event.id, t.id);
          await expect(
            attendees.forceVerify(event.id, a.id, t.id, version(current)),
          ).resolves.toEqual({ outcome: 'membership_changed' });
          await expect(member(event.id, t.id)).resolves.toEqual(current);
        }
      }, 120_000);

      it('preserves the first timestamp, counter, membership fields and venue rows across concurrent repeats', async () => {
        const { a, t, event, subEvents, expected } = await fixture();
        await edit(event.id, t.id, { last_viewed_at: iso(T0) });
        expect(
          (
            await admin
              .from('venue_verification')
              .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'qr' })
          ).error,
        ).toBeNull();
        const before = await member(event.id, t.id);
        const venueBefore = await verificationRows(t.id);
        const [first, second] = await Promise.all([
          attendees.forceVerify(event.id, a.id, t.id, expected),
          attendees.forceVerify(event.id, a.id, t.id, expected),
        ]);
        expect(first.outcome).toBe('verified');
        expect(second).toEqual(first);
        if (first.outcome !== 'verified') throw new Error('Manual grant refused');
        expect(Number.isNaN(Date.parse(first.adminVerifiedAt))).toBe(false);
        const after = await member(event.id, t.id);
        expect(after).toEqual({ ...before, admin_verified_at: after.admin_verified_at });
        expect(after.admin_verified_at).not.toBeNull();
        await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual(first);
        await expect(verificationRows(t.id)).resolves.toEqual(venueBefore);
        expect((await store.findForCaller(event.id, t.id))?.verification).toEqual({
          everySubEvent: true,
          subEventIds: [subEvents[0]!],
        });
        await edit(event.id, t.id, { role: 'photographer' });
        const photographer = await member(event.id, t.id);
        await expect(
          attendees.forceVerify(event.id, a.id, t.id, version(photographer)),
        ).resolves.toMatchObject({
          outcome: 'verified',
          adminVerifiedAt: first.adminVerifiedAt,
          membership: { role: 'photographer' },
        });
      });

      it('invalidates old actions after role changes, removal, blocking, rejoin and row recreation', async () => {
        const { a, t, event, subEvents, expected } = await fixture();
        expect(
          (
            await admin
              .from('venue_verification')
              .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'gps' })
          ).error,
        ).toBeNull();
        const venueBefore = await verificationRows(t.id);
        await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toMatchObject({
          outcome: 'verified',
        });
        for (const fields of [
          { role: 'photographer' },
          { role: 'guest' },
          { status: 'removed' },
          { status: 'blocked' },
        ]) {
          await edit(event.id, t.id, fields);
          await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual({
            outcome: 'membership_changed',
          });
        }
        await edit(event.id, t.id, { status: 'removed' });
        const link = await guestLink(event.id);
        await expect(invites.join(t.id, link, 150)).resolves.toMatchObject({ outcome: 'rejoined' });
        const rejoined = await member(event.id, t.id);
        expect(rejoined.admin_verified_at).toBeNull();
        await expect(verificationRows(t.id)).resolves.toEqual(venueBefore);
        await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toEqual({
          outcome: 'membership_changed',
        });
        expect((await admin.from('membership').delete().eq('id', rejoined.id)).error).toBeNull();
        await addMember(event.id, t.id, 'guest', 'active');
        await expect(
          attendees.forceVerify(event.id, a.id, t.id, version(rejoined)),
        ).resolves.toEqual({ outcome: 'membership_changed' });
      }, 120_000);

      it.each(['remove', 'block'] as const)(
        'serializes manual check-in against %s without granting an inactive target',
        async (action) => {
          const { a, t, event, before, expected } = await fixture();
          const [grant, change] = await Promise.all([
            attendees.forceVerify(event.id, a.id, t.id, expected),
            attendees.mutate(event.id, a.id, t.id, action, expected, null, 150),
          ]);
          expect(change.outcome).toBe('updated');
          expect(['verified', 'membership_changed']).toContain(grant.outcome);
          const after = await member(event.id, t.id);
          expect(after.status).toBe(action === 'remove' ? 'removed' : 'blocked');
          expect(after.access_version).toBe(before.access_version + 1);
          expect(after.admin_verified_at === null).toBe(grant.outcome !== 'verified');
          await expect(
            attendees.forceVerify(event.id, a.id, t.id, version(after)),
          ).resolves.toEqual({ outcome: 'membership_changed' });
        },
      );

      it('refuses an old manual action during remove and rejoin while clearing only manual coverage', async () => {
        const { a, t, event, subEvents, expected } = await fixture();
        expect(
          (
            await admin
              .from('venue_verification')
              .insert({ user_id: t.id, sub_event_id: subEvents[0]!, method: 'qr' })
          ).error,
        ).toBeNull();
        await attendees.forceVerify(event.id, a.id, t.id, expected);
        await attendees.mutate(event.id, a.id, t.id, 'remove', expected, null, 150);
        const link = await guestLink(event.id);
        const [grant, join] = await Promise.all([
          attendees.forceVerify(event.id, a.id, t.id, expected),
          invites.join(t.id, link, 150),
        ]);
        expect(grant).toEqual({ outcome: 'membership_changed' });
        expect(join.outcome).toBe('rejoined');
        expect((await member(event.id, t.id)).admin_verified_at).toBeNull();
        expect((await store.findForCaller(event.id, t.id))?.verification).toEqual({
          everySubEvent: false,
          subEventIds: [subEvents[0]!],
        });
      });

      it('shares the upload lock and permits every sub-event after the grant without fabricating venue rows', async () => {
        const { a, t, event, subEvents, expected } = await fixture();
        const media = createMediaStore(db);
        const offer = (subEventId: string): NewUpload => {
          const mediaId = randomUUID();
          const keys = uploadKeys(mediaId);
          return {
            mediaId,
            eventId: event.id,
            subEventId,
            userId: t.id,
            role: 'guest',
            contentHash: randomBytes(32).toString('hex'),
            capturedAt: null,
            uploadKey: keys.photo,
            uploadThumbKey: keys.thumbnail,
            verifiedSubEventIds: [],
          };
        };
        const upload = offer(subEvents[0]!);
        await expect(media.start(upload, UPLOAD_LIMITS)).resolves.toEqual({
          outcome: 'unverified',
        });
        const [grant, concurrent] = await Promise.all([
          attendees.forceVerify(event.id, a.id, t.id, expected),
          media.start(upload, UPLOAD_LIMITS),
        ]);
        expect(grant.outcome).toBe('verified');
        expect(['created', 'unverified']).toContain(concurrent.outcome);
        const retry = await media.start(upload, UPLOAD_LIMITS);
        expect(retry.outcome).toBe(concurrent.outcome === 'created' ? 'resumed' : 'created');
        for (const subEventId of subEvents.slice(1)) {
          await expect(media.start(offer(subEventId), UPLOAD_LIMITS)).resolves.toMatchObject({
            outcome: 'created',
          });
        }
        await expect(verificationRows(t.id)).resolves.toEqual([]);
      });

      it('filters one selected sub-event with manual coverage, role exemptions and event-scoped GPS or QR rows', async () => {
        const { a, t, x, event, subEvents, expected } = await fixture();
        const p = await createNamedUser('Photographer');
        const u = await createNamedUser('Unverified');
        await addMember(event.id, x.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, u.id, 'guest', 'active');
        const other = await createdEvent(a.id);
        const foreign = await admin
          .from('sub_event')
          .select('id')
          .eq('event_id', other.id)
          .limit(1)
          .single();
        expect(foreign.error).toBeNull();
        const foreignId = (foreign.data as { id: string }).id;
        expect(
          (
            await admin.from('venue_verification').insert([
              { user_id: x.id, sub_event_id: subEvents[0]!, method: 'gps' },
              { user_id: x.id, sub_event_id: foreignId, method: 'qr' },
            ])
          ).error,
        ).toBeNull();
        await attendees.forceVerify(event.id, a.id, t.id, expected);
        const ids = async (subEventId: string, checkIn: 'checked_in' | 'not_checked_in') => {
          const result = await attendees.list(event.id, a.id, { ...page, subEventId, checkIn });
          if (result.outcome !== 'listed') throw new Error('List refused');
          return result.rows.map((row) => row.userId).sort();
        };
        await expect(ids(subEvents[0]!, 'checked_in')).resolves.toEqual(
          [a.id, t.id, x.id, p.id].sort(),
        );
        await expect(ids(subEvents[0]!, 'not_checked_in')).resolves.toEqual([u.id]);
        await expect(ids(subEvents[1]!, 'checked_in')).resolves.toEqual([a.id, t.id, p.id].sort());
        await expect(ids(subEvents[1]!, 'not_checked_in')).resolves.toEqual([u.id, x.id].sort());
        expect(
          (
            await admin
              .from('venue_verification')
              .insert({ user_id: x.id, sub_event_id: subEvents[1]!, method: 'qr' })
          ).error,
        ).toBeNull();
        await expect(ids(subEvents[1]!, 'checked_in')).resolves.toEqual(
          [a.id, t.id, x.id, p.id].sort(),
        );
        const listed = await attendees.list(event.id, a.id, {
          ...page,
          search: 'oThEr',
          role: 'guest',
          subEventId: subEvents[0]!,
          checkIn: 'checked_in',
        });
        expect(listed).toMatchObject({
          outcome: 'listed',
          rows: [
            {
              userId: x.id,
              verification: { everySubEvent: false, subEventIds: subEvents.slice(0, 2).sort() },
            },
          ],
        });
        for (const status of ['pending', 'removed', 'blocked']) {
          await edit(event.id, x.id, { status });
          const result = await attendees.list(event.id, a.id, page);
          if (result.outcome !== 'listed') throw new Error('List refused');
          expect(result.rows.some((row) => row.userId === x.id)).toBe(false);
        }
        const result = await attendees.list(event.id, a.id, page);
        if (result.outcome !== 'listed') throw new Error('List refused');
        expect(Object.keys(result.rows[0]!).sort()).toEqual([
          'avatarKey',
          'dnpActive',
          'fullName',
          'id',
          'requestedAt',
          'role',
          'userId',
          'verification',
          'version',
        ]);
      }, 120_000);

      it('refuses foreign, unknown and deleted filter targets and invalid direct filter arguments', async () => {
        const { a, event, subEvents } = await fixture();
        const other = await createdEvent(a.id);
        const foreign = await admin
          .from('sub_event')
          .select('id')
          .eq('event_id', other.id)
          .limit(1)
          .single();
        expect(foreign.error).toBeNull();
        expect((await admin.from('sub_event').delete().eq('id', subEvents[0]!)).error).toBeNull();
        for (const subEventId of [
          subEvents[0]!,
          (foreign.data as { id: string }).id,
          randomUUID(),
        ]) {
          await expect(attendees.list(event.id, a.id, { ...page, subEventId })).resolves.toEqual({
            outcome: 'not_found',
          });
        }
        await expect(
          attendees.list(event.id, a.id, { ...page, checkIn: 'checked_in' }),
        ).resolves.toEqual({ outcome: 'invalid_request' });
        const direct = await admin.rpc('list_attendees', {
          p_event_id: event.id,
          p_actor_id: a.id,
          p_search: '',
          p_role: null,
          p_after_name: null,
          p_after_user_id: null,
          p_sub_event_id: subEvents[1]!,
          p_check_in: 'unknown',
        });
        expect(direct.error).toBeNull();
        expect(direct.data).toEqual({ outcome: 'invalid_request' });
      });

      it('keeps literal search and name/user pagination bounded at 0, 1, 50 and 51 rows', async () => {
        const { a, t, event } = await fixture();
        const filtered = { ...page, role: 'photographer' as const };
        await expect(attendees.list(event.id, a.id, filtered)).resolves.toMatchObject({ rows: [] });
        await edit(event.id, t.id, { role: 'photographer' });
        await expect(attendees.list(event.id, a.id, filtered)).resolves.toMatchObject({
          rows: [{ userId: t.id }],
        });
        expect(
          (await admin.from('profile').update({ full_name: 'Duplicate Name' }).eq('user_id', t.id))
            .error,
        ).toBeNull();
        const people = await Promise.all(
          Array.from({ length: 51 }, () => createNamedUser('Duplicate Name')),
        );
        expect(
          (
            await admin.from('membership').insert(
              people.slice(0, 49).map((person) => ({
                event_id: event.id,
                user_id: person.id,
                role: 'photographer',
                status: 'active',
              })),
            )
          ).error,
        ).toBeNull();
        const fifty = await attendees.list(event.id, a.id, filtered);
        if (fifty.outcome !== 'listed') throw new Error('List refused');
        expect(fifty.rows).toHaveLength(50);
        await addMember(event.id, people[49]!.id, 'photographer', 'active');
        const fiftyOne = await attendees.list(event.id, a.id, filtered);
        if (fiftyOne.outcome !== 'listed') throw new Error('List refused');
        expect(fiftyOne.rows).toHaveLength(51);
        await addMember(event.id, people[50]!.id, 'photographer', 'active');
        const first = await attendees.list(event.id, a.id, filtered);
        if (first.outcome !== 'listed') throw new Error('List refused');
        expect(first.rows).toHaveLength(51);
        const last = first.rows[49]!;
        const second = await attendees.list(event.id, a.id, {
          ...filtered,
          after: { name: last.fullName, userId: last.userId },
        });
        if (second.outcome !== 'listed') throw new Error('List refused');
        expect(second.rows).toHaveLength(2);
        expect([...first.rows.slice(0, 50), ...second.rows].map((row) => row.userId)).toEqual(
          [t.id, ...people.map((person) => person.id)].sort(),
        );
      }, 120_000);

      it('permits archived grants but denies anon and authenticated RPC execution and table access', async () => {
        const { a, t, event, subEvents, expected } = await fixture();
        expect(
          (
            await admin
              .from('event')
              .update({ archived_at: iso(T0) })
              .eq('id', event.id)
          ).error,
        ).toBeNull();
        const params = attendeeMutationParams(event.id, a.id, t.id, expected);
        for (const client of [anon, await signedInClient(a)]) {
          const base = {
            p_event_id: event.id,
            p_actor_id: a.id,
            p_search: '',
            p_role: null,
            p_after_name: null,
            p_after_user_id: null,
          };
          for (const [name, args] of [
            ['force_verify_attendee', params],
            ['list_attendees', base],
            [
              'list_attendees',
              { ...base, p_sub_event_id: subEvents[0]!, p_check_in: 'checked_in' },
            ],
          ] as const) {
            const result = await client.rpc(name, args);
            expect(result.data).toBeNull();
            expect(result.error?.code).toBe('42501');
          }
          for (const table of ['membership', 'venue_verification']) {
            const result = await client.from(table).select('*');
            expect(result.error).toBeNull();
            expect(result.data).toEqual([]);
          }
        }
        expect((await member(event.id, t.id)).admin_verified_at).toBeNull();
        await expect(attendees.forceVerify(event.id, a.id, t.id, expected)).resolves.toMatchObject({
          outcome: 'verified',
        });
        await expect(
          attendees.list(event.id, a.id, {
            ...page,
            subEventId: subEvents[0]!,
            checkIn: 'checked_in',
          }),
        ).resolves.toMatchObject({ outcome: 'listed' });
      });
    });

    describe('event_settings and update_event_settings', () => {
      const invites = createInviteStore(db);
      // A small cap, as the join_event tests pass, so the last place costs a few accounts.
      const CAP = 3;

      async function setEvent(eventId: string, fields: Record<string, unknown>) {
        const result = await admin.from('event').update(fields).eq('id', eventId);
        expect(result.error).toBeNull();
      }

      // A join request made at this time, so a test sets the order a switch admits in.
      async function addRequest(
        eventId: string,
        userId: string,
        role: string,
        requestedAt: string,
      ) {
        const result = await admin.from('membership').insert({
          event_id: eventId,
          user_id: userId,
          role,
          status: 'pending',
          requested_at: requestedAt,
        });
        expect(result.error).toBeNull();
      }

      // Each user's status in the event, in the order given, null for no row.
      async function statuses(eventId: string, users: { id: string }[]) {
        const result = await admin
          .from('membership')
          .select('user_id, status')
          .eq('event_id', eventId);
        expect(result.error).toBeNull();
        const rows = (result.data ?? []) as { user_id: string; status: string }[];
        return users.map((user) => rows.find((row) => row.user_id === user.id)?.status ?? null);
      }

      async function eventRow(eventId: string) {
        const result = await admin
          .from('event')
          .select('name, description, approval_mode')
          .eq('id', eventId)
          .single();
        expect(result.error).toBeNull();
        return result.data;
      }

      async function activeGuests(eventId: string) {
        const result = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eventId)
          .eq('role', 'guest')
          .eq('status', 'active');
        expect(result.error).toBeNull();
        return result.count;
      }

      it('reads the form and the pending requests, and nothing for a deleted or unknown event', async () => {
        const [a, p1, p2, g, b] = [
          await createNamedUser(),
          await createNamedUser('Bilal Studio'),
          await createNamedUser('Ayesha Lens'),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(
          a.id,
          request({ approvalMode: 'manual', description: 'Mehndi at home' }),
        );
        await addRequest(event.id, p1.id, 'photographer', iso(T0 + HOUR));
        await addRequest(event.id, p2.id, 'photographer', iso(T0));
        await addRequest(event.id, g.id, 'guest', iso(T0));
        await addMember(event.id, b.id, 'photographer', 'blocked');

        const expected = {
          name: 'RLS Test Wedding',
          description: 'Mehndi at home',
          approvalMode: 'manual',
          coverKey: null,
          pendingCount: 3,
          pendingPhotographers: ['Ayesha Lens', 'Bilal Studio'],
        };
        await expect(store.settings(event.id)).resolves.toEqual(expected);
        await setEvent(event.id, { archived_at: new Date().toISOString() });
        await expect(store.settings(event.id)).resolves.toEqual(expected);
        await setEvent(event.id, { deleted_at: new Date().toISOString() });
        await expect(store.settings(event.id)).resolves.toBeNull();
        await expect(store.settings(randomUUID())).resolves.toBeNull();
      });

      it('admits every pending Photographer, then Guests oldest first up to the cap, on a switch to auto', async () => {
        const [a, g, x1, x2, x3, p1, p2, blocked, removed] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser('Late Photographer'),
          await createNamedUser('Early Photographer'),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addMember(event.id, g.id, 'guest', 'active');
        await addRequest(event.id, x3.id, 'guest', iso(T0 + 3 * HOUR));
        await addRequest(event.id, x1.id, 'guest', iso(T0 + HOUR));
        await addRequest(event.id, x2.id, 'guest', iso(T0 + 2 * HOUR));
        // Later than every Guest, and still in: Photographers never count toward the cap.
        await addRequest(event.id, p1.id, 'photographer', iso(T0 + 4 * HOUR));
        await addRequest(event.id, p2.id, 'photographer', iso(T0));
        await addMember(event.id, blocked.id, 'guest', 'blocked');
        await addMember(event.id, removed.id, 'guest', 'removed');
        // x1 also waits on another of A's events, which this switch must not touch.
        const other = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(other.id, x1.id, 'guest', iso(T0));

        // A cap of 3 with one Guest active leaves two places, for x1 and x2.
        const admittedSwitch = await store.updateSettings(event.id, { approvalMode: 'auto' }, CAP);
        expect(admittedSwitch).toEqual({
          outcome: 'updated',
          admitted: 4,
          admittedUserIds: expect.arrayContaining([p1.id, p2.id, x1.id, x2.id]),
          settings: {
            name: 'RLS Test Wedding',
            description: null,
            approvalMode: 'auto',
            coverKey: null,
            pendingCount: 1,
            pendingPhotographers: [],
          },
        });
        if (admittedSwitch.outcome === 'updated') {
          expect(admittedSwitch.admittedUserIds.slice(0, 2).sort()).toEqual([p1.id, p2.id].sort());
          expect(admittedSwitch.admittedUserIds.slice(2).sort()).toEqual([x1.id, x2.id].sort());
        }
        await expect(
          statuses(event.id, [a, g, x1, x2, x3, p1, p2, blocked, removed]),
        ).resolves.toEqual([
          'active',
          'active',
          'active',
          'active',
          'pending',
          'active',
          'active',
          'blocked',
          'removed',
        ]);
        await expect(statuses(other.id, [x1])).resolves.toEqual(['pending']);
        await expect(eventRow(other.id)).resolves.toMatchObject({ approval_mode: 'manual' });

        // An event already past the cap admits no Guest, and still admits a Photographer.
        await setEvent(event.id, { approval_mode: 'manual' });
        await admin
          .from('membership')
          .update({ status: 'pending' })
          .eq('event_id', event.id)
          .eq('user_id', p1.id);
        await expect(
          store.updateSettings(event.id, { approvalMode: 'auto' }, 1),
        ).resolves.toMatchObject({ outcome: 'updated', admitted: 1 });
        await expect(statuses(event.id, [x3, p1])).resolves.toEqual(['pending', 'active']);
      });

      it('changes no membership on a switch to manual, on auto sent to an auto event, or on a name change', async () => {
        const [a, x, p] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser('Waiting Photographer'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, x.id, 'guest', iso(T0));
        await addRequest(event.id, p.id, 'photographer', iso(T0));
        const unchanged = {
          pendingCount: 2,
          pendingPhotographers: ['Waiting Photographer'],
        };

        await expect(store.updateSettings(event.id, { name: 'Renamed' }, CAP)).resolves.toEqual({
          outcome: 'updated',
          admitted: 0,
          admittedUserIds: [],
          settings: expect.objectContaining({
            name: 'Renamed',
            approvalMode: 'manual',
            ...unchanged,
          }),
        });
        await expect(
          store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
        ).resolves.toMatchObject({ admitted: 0, settings: unchanged });

        // An auto event with requests still pending, as the cap leaves them: auto again admits
        // nobody, and manual changes nobody.
        await setEvent(event.id, { approval_mode: 'auto' });
        await expect(
          store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
        ).resolves.toMatchObject({ admitted: 0, settings: { approvalMode: 'auto', ...unchanged } });
        await expect(
          store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
        ).resolves.toMatchObject({
          admitted: 0,
          settings: { approvalMode: 'manual', ...unchanged },
        });
        await expect(statuses(event.id, [x, p])).resolves.toEqual(['pending', 'pending']);
      });

      it('writes the name and the description, clears an empty description, and edits an archived event', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id, request({ description: 'Old description' }));

        await expect(
          store.updateSettings(event.id, { name: 'New Name', description: 'New description' }, CAP),
        ).resolves.toMatchObject({
          settings: { name: 'New Name', description: 'New description', approvalMode: 'auto' },
        });
        await expect(
          store.updateSettings(event.id, { description: '' }, CAP),
        ).resolves.toMatchObject({ settings: { name: 'New Name', description: null } });
        await expect(eventRow(event.id)).resolves.toEqual({
          name: 'New Name',
          description: null,
          approval_mode: 'auto',
        });

        await setEvent(event.id, { archived_at: new Date().toISOString() });
        await expect(
          store.updateSettings(event.id, { approvalMode: 'manual' }, CAP),
        ).resolves.toMatchObject({ outcome: 'updated', settings: { approvalMode: 'manual' } });
      });

      it('answers not_found for a deleted or unknown event, and writes nothing', async () => {
        const [a, x] = [await createNamedUser(), await createNamedUser()];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, x.id, 'guest', iso(T0));
        await setEvent(event.id, { deleted_at: new Date().toISOString() });

        await expect(
          store.updateSettings(event.id, { name: 'Changed', approvalMode: 'auto' }, CAP),
        ).resolves.toEqual({ outcome: 'not_found' });
        await expect(eventRow(event.id)).resolves.toEqual({
          name: 'RLS Test Wedding',
          description: null,
          approval_mode: 'manual',
        });
        await expect(statuses(event.id, [x])).resolves.toEqual(['pending']);
        await expect(
          store.updateSettings(randomUUID(), { approvalMode: 'auto' }, CAP),
        ).resolves.toEqual({ outcome: 'not_found' });
      });

      it('refuses what the contract refuses, with nothing written', async () => {
        const a = await createNamedUser();
        const event = await createdEvent(a.id);
        const params = updateEventSettingsParams(event.id, { name: 'Valid' }, CAP);
        for (const refused of [
          { ...params, p_name: '   ' },
          { ...params, p_name: 'a'.repeat(81) },
          { ...params, p_description: ' padded ' },
          { ...params, p_description: 'a'.repeat(501) },
          { ...params, p_approval_mode: 'open' },
          { ...params, p_max_guests: -1 },
          { ...params, p_name: null },
        ]) {
          const call = await admin.rpc('update_event_settings', refused);
          expect(call.error).not.toBeNull();
        }
        await expect(eventRow(event.id)).resolves.toEqual({
          name: 'RLS Test Wedding',
          description: null,
          approval_mode: 'auto',
        });
      });

      it('lets two switches at once admit each request once, and never past the cap', async () => {
        const [a, g, x1, x2, x3] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addMember(event.id, g.id, 'guest', 'active');
        await addRequest(event.id, x1.id, 'guest', iso(T0));
        await addRequest(event.id, x2.id, 'guest', iso(T0 + HOUR));
        await addRequest(event.id, x3.id, 'guest', iso(T0 + 2 * HOUR));

        const results = await Promise.all([
          store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
          store.updateSettings(event.id, { approvalMode: 'auto' }, CAP),
        ]);
        expect(results.map((r) => ('admitted' in r ? r.admitted : null)).sort()).toEqual([0, 2]);
        await expect(activeGuests(event.id)).resolves.toBe(CAP);
        await expect(statuses(event.id, [x1, x2, x3])).resolves.toEqual([
          'active',
          'active',
          'pending',
        ]);
      });

      it('lets a switch and a join for the last place leave the event at the cap', async () => {
        const [a, g, x, j] = [
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
          await createNamedUser(),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addMember(event.id, g.id, 'guest', 'active');
        // An hour ago, so x asked before the join below, which stamps now(). T0 is in December,
        // and a join that took the lock first was then the older request and took x's place.
        await addRequest(event.id, x.id, 'guest', iso(Date.now() - HOUR));
        const invite = await admin
          .from('invite')
          .select('token')
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .is('revoked_at', null)
          .single();
        expect(invite.error).toBeNull();
        const { token } = invite.data as { token: string };

        // A cap of 2 leaves one place. The switch first admits x and the join finds the event
        // full; the join first waits as a request, and the switch admits x, who asked earlier.
        const [switched, joined] = await Promise.all([
          store.updateSettings(event.id, { approvalMode: 'auto' }, 2),
          invites.join(j.id, { token }, 2),
        ]);
        expect(switched).toMatchObject({ outcome: 'updated', admitted: 1 });
        expect(['full', 'created']).toContain(joined.outcome);
        await expect(activeGuests(event.id)).resolves.toBe(2);
        await expect(statuses(event.id, [x])).resolves.toEqual(['active']);
      });

      it('lets neither the publishable key nor a signed-in Admin call either function', async () => {
        const [a, x] = [await createNamedUser(), await createNamedUser()];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, x.id, 'guest', iso(T0));
        const clients = [
          anon,
          // The event's own Admin, who still reads and writes nothing directly (root invariant 14).
          await signedInClient(a),
        ];

        for (const client of clients) {
          const read = await client.rpc('event_settings', { p_event_id: event.id });
          expect(read.error).not.toBeNull();
          expect(read.data).toBeNull();
          const write = await client.rpc(
            'update_event_settings',
            updateEventSettingsParams(
              event.id,
              { name: 'Changed', approvalMode: 'auto' },
              MAX_ACTIVE_GUESTS,
            ),
          );
          expect(write.error).not.toBeNull();
          expect(write.data).toBeNull();
        }

        await expect(eventRow(event.id)).resolves.toEqual({
          name: 'RLS Test Wedding',
          description: null,
          approval_mode: 'manual',
        });
        await expect(statuses(event.id, [x])).resolves.toEqual(['pending']);
      });
    });

    describe('pending approvals (D-144)', () => {
      const joinRequests = createJoinRequestStore(db);
      const invites = createInviteStore(db);
      // A small cap, as the join_event tests pass, so the last place costs a few accounts.
      const CAP = 3;

      interface Row {
        id: string;
        user_id: string;
        role: string;
        status: string;
        access_version: number;
        requested_at: string;
        admin_verified_at: string | null;
        last_viewed_at: string | null;
      }
      async function row(eventId: string, userId: string): Promise<Row | null> {
        const result = await admin
          .from('membership')
          .select(
            'id, user_id, role, status, access_version, requested_at, admin_verified_at, last_viewed_at',
          )
          .eq('event_id', eventId)
          .eq('user_id', userId)
          .maybeSingle();
        expect(result.error).toBeNull();
        return result.data;
      }
      // Every membership of the event, so a refusal can be checked to have written nothing.
      async function snapshot(eventId: string) {
        const result = await admin
          .from('membership')
          .select('id, user_id, role, status, access_version, requested_at')
          .eq('event_id', eventId)
          .order('user_id');
        expect(result.error).toBeNull();
        return result.data;
      }
      async function addRequest(
        eventId: string,
        userId: string,
        role: string,
        requestedAt = new Date().toISOString(),
        status = 'pending',
      ) {
        const result = await admin
          .from('membership')
          .insert({ event_id: eventId, user_id: userId, role, status, requested_at: requestedAt });
        expect(result.error).toBeNull();
      }
      // The person with the row id and counter the list would have handed the app.
      async function target(eventId: string, userId: string) {
        const current = await row(eventId, userId);
        if (current === null) throw new Error('No membership to target');
        return { userId, expected: { id: current.id, version: String(current.access_version) } };
      }
      async function token(eventId: string, role: 'guest' | 'photographer') {
        const link = await admin
          .from('invite')
          .select('token')
          .eq('event_id', eventId)
          .eq('role', role)
          .is('revoked_at', null)
          .single();
        expect(link.error).toBeNull();
        return (link.data as { token: string }).token;
      }
      async function activeGuests(eventId: string) {
        const count = await admin
          .from('membership')
          .select('id', { count: 'exact', head: true })
          .eq('event_id', eventId)
          .eq('role', 'guest')
          .eq('status', 'active');
        expect(count.error).toBeNull();
        return count.count;
      }
      const approve = (eventId: string, actorId: string, targets: RequestTarget[], cap = CAP) =>
        joinRequests.act(eventId, actorId, 'approve', targets, cap);
      const reject = (eventId: string, actorId: string, targets: RequestTarget[]) =>
        joinRequests.act(eventId, actorId, 'reject', targets, CAP);
      const block = (eventId: string, actorId: string, one: RequestTarget) =>
        joinRequests.act(eventId, actorId, 'block', [one], CAP);

      it('lists pending requests oldest first to the microsecond, with no avatar or private column', async () => {
        const [a, g1, g2, p, x, r] = [
          await createNamedUser('Admin'),
          await createNamedUser('Guest One'),
          await createNamedUser('Guest Two'),
          await createNamedUser('Photographer'),
          await createNamedUser('Active Guest'),
          await createNamedUser('Removed Guest'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        // Two requests in one microsecond, and one a microsecond later.
        await addRequest(event.id, g1.id, 'guest', '2026-10-04T10:00:00.000001Z');
        await addRequest(event.id, g2.id, 'guest', '2026-10-04T10:00:00.000001Z');
        await addRequest(event.id, p.id, 'photographer', '2026-10-04T10:00:00.000002Z');
        await addMember(event.id, x.id, 'guest', 'active');
        await addMember(event.id, r.id, 'guest', 'removed');
        // A Do Not Publish subject with an avatar: list_pending_requests returns dnpActive: true so
        // presignAvatar hides it from the Admin (D-143, D-144, D-183).
        const g1AvatarKey = `users/${g1.id}/avatar_${randomUUID()}.jpg`;
        const avatar = await admin
          .from('profile')
          .update({ avatar_key: g1AvatarKey })
          .eq('user_id', g1.id);
        expect(avatar.error).toBeNull();
        const dnp = await admin
          .from('membership')
          .update({ dnp_activated_at: iso(T0) })
          .eq('event_id', event.id)
          .eq('user_id', g1.id);
        expect(dnp.error).toBeNull();

        const listed = await joinRequests.list(event.id, a.id, null);
        if (listed.outcome !== 'listed') throw new Error(`expected listed, got ${listed.outcome}`);
        const tied = [g1.id, g2.id].sort();
        expect(listed.rows.map((one) => one.userId)).toEqual([...tied, p.id]);
        expect(listed.rows.find((one) => one.userId === g1.id)).toMatchObject({
          avatarKey: g1AvatarKey,
          dnpActive: true,
        });
        expect(listed.rows.map((one) => one.requestedAt)).toEqual([
          '2026-10-04T10:00:00.000001Z',
          '2026-10-04T10:00:00.000001Z',
          '2026-10-04T10:00:00.000002Z',
        ]);
        expect(listed.activeGuests).toBe(1);
        expect(listed.rows[2]).toMatchObject({
          role: 'photographer',
          fullName: 'Photographer',
          version: '1',
        });
        expect(Object.keys(listed.rows[0]!).sort()).toEqual([
          'avatarKey',
          'dnpActive',
          'fullName',
          'id',
          'requestedAt',
          'role',
          'userId',
          'version',
        ]);
        await expect(
          joinRequests.list(event.id, a.id, {
            requestedAt: listed.rows[0]!.requestedAt,
            userId: tied[0]!,
          }),
        ).resolves.toMatchObject({ rows: [{ userId: tied[1] }, { userId: p.id }] });

        // A pending Guest who opens the Photographer link keeps their request as it was.
        await expect(
          invites.join(g1.id, { token: await token(event.id, 'photographer') }, CAP),
        ).resolves.toMatchObject({
          outcome: 'member',
          membership: { role: 'guest', status: 'pending' },
        });

        const archived = await admin
          .from('event')
          .update({ archived_at: new Date().toISOString() })
          .eq('id', event.id);
        expect(archived.error).toBeNull();
        await expect(joinRequests.list(event.id, a.id, null)).resolves.toMatchObject({
          outcome: 'listed',
        });
      });

      it('rechecks the event and the actor in every function and writes nothing', async () => {
        const [a, t, x] = [
          await createNamedUser('Admin'),
          await createNamedUser('Requester'),
          await createNamedUser('Actor'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const other = await createdEvent(x.id);
        await addRequest(event.id, t.id, 'guest');
        const one = await target(event.id, t.id);
        const everything = (eventId: string, actorId: string) =>
          Promise.all([
            joinRequests.list(eventId, actorId, null),
            approve(eventId, actorId, [one]),
            reject(eventId, actorId, [one]),
            block(eventId, actorId, one),
          ]);
        // x is the Admin of `other`, and holds each state in this event in turn.
        for (const state of [null, 'pending', 'removed', 'blocked', 'guest', 'photographer']) {
          if (state === 'pending') await addRequest(event.id, x.id, 'guest');
          else if (state !== null) {
            const edited = await admin
              .from('membership')
              .update({
                role: state === 'photographer' ? 'photographer' : 'guest',
                status: ['guest', 'photographer'].includes(state) ? 'active' : state,
              })
              .eq('event_id', event.id)
              .eq('user_id', x.id);
            expect(edited.error).toBeNull();
          }
          const outcome =
            state === 'guest' || state === 'photographer' ? 'wrong_role' : 'not_member';
          for (const result of await everything(event.id, x.id))
            expect(result).toEqual({ outcome });
        }
        for (const result of await everything(other.id, a.id))
          expect(result).toEqual({ outcome: 'not_member' });
        for (const result of await everything(randomUUID(), a.id))
          expect(result).toEqual({ outcome: 'not_found' });
        await expect(row(event.id, t.id)).resolves.toMatchObject({
          status: 'pending',
          access_version: 1,
        });
        await expect(row(event.id, a.id)).resolves.toMatchObject({
          role: 'admin',
          status: 'active',
          access_version: 1,
        });

        const deleted = await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', event.id);
        expect(deleted.error).toBeNull();
        for (const result of await everything(event.id, a.id))
          expect(result).toEqual({ outcome: 'not_found' });
        await expect(row(event.id, t.id)).resolves.toMatchObject({
          status: 'pending',
          access_version: 1,
        });
      }, 120_000);

      it('refuses a whole batch for one target that is not a live request, and writes nothing', async () => {
        const [a, t, gone, elsewhere, active, stale, remade] = [
          await createNamedUser('Admin'),
          await createNamedUser('Requester'),
          await createNamedUser('No Row'),
          await createNamedUser('Elsewhere'),
          await createNamedUser('Active'),
          await createNamedUser('Stale'),
          await createNamedUser('Remade'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const other = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, t.id, 'guest');
        await addRequest(other.id, elsewhere.id, 'guest');
        await addMember(event.id, active.id, 'guest', 'active');
        await addRequest(event.id, stale.id, 'guest');
        await addRequest(event.id, remade.id, 'photographer');
        const good = await target(event.id, t.id);
        const staleToken = await target(event.id, stale.id);
        // A rejoin or a role change advances the counter, so the loaded token is stale.
        const bumped = await admin
          .from('membership')
          .update({ requested_at: new Date().toISOString() })
          .eq('event_id', event.id)
          .eq('user_id', stale.id);
        expect(bumped.error).toBeNull();
        // A request cancelled and made again through the link keeps the row as removed and
        // advances access_version, so the loaded token is stale (D-143, D-183).
        const remadeToken = await target(event.id, remade.id);
        const cancelled = await invites.cancelJoinRequest(event.id, remade.id);
        expect(cancelled).toEqual({ role: 'photographer', status: 'removed' });
        await expect(
          invites.join(remade.id, { token: await token(event.id, 'guest') }, CAP),
        ).resolves.toMatchObject({
          outcome: 'rejoined',
          membership: { role: 'guest', status: 'pending' },
        });
        await expect(row(event.id, remade.id)).resolves.toMatchObject({ access_version: 3 });

        const elsewhereRow = await row(other.id, elsewhere.id);
        const adminRow = await row(event.id, a.id);
        const bad = [
          { userId: gone.id, expected: { id: randomUUID(), version: '1' } },
          { userId: elsewhere.id, expected: { id: elsewhereRow!.id, version: '1' } },
          {
            userId: a.id,
            expected: { id: adminRow!.id, version: String(adminRow!.access_version) },
          },
          await target(event.id, active.id),
          staleToken,
          remadeToken,
        ];
        const before = await snapshot(event.id);
        const otherBefore = await snapshot(other.id);
        for (const wrong of bad) {
          await expect(approve(event.id, a.id, [good, wrong], 150)).resolves.toEqual({
            outcome: 'membership_changed',
          });
          await expect(reject(event.id, a.id, [wrong, good])).resolves.toEqual({
            outcome: 'membership_changed',
          });
          await expect(block(event.id, a.id, wrong)).resolves.toEqual({
            outcome: 'membership_changed',
          });
        }
        await expect(snapshot(event.id)).resolves.toEqual(before);
        await expect(snapshot(other.id)).resolves.toEqual(otherBefore);
        // The same good target alone still goes through.
        await expect(approve(event.id, a.id, [good], 150)).resolves.toMatchObject({
          outcome: 'updated',
          memberships: [{ userId: t.id, status: 'active' }],
        });
      }, 120_000);

      it('admits Guests only within the cap and never part of a batch, and Photographers at it', async () => {
        const [a, x, y, g1, g2, p] = [
          await createNamedUser('Admin'),
          await createNamedUser('Active One'),
          await createNamedUser('Active Two'),
          await createNamedUser('Guest One'),
          await createNamedUser('Guest Two'),
          await createNamedUser('Photographer'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        // CAP - 1 active Guests, then two pending Guests: the 149-plus-2 case at a cap of 3.
        await addMember(event.id, x.id, 'guest', 'active');
        await addMember(event.id, y.id, 'guest', 'active');
        await addRequest(event.id, g1.id, 'guest');
        await addRequest(event.id, g2.id, 'guest');
        await addRequest(event.id, p.id, 'photographer');
        const [t1, t2, tp] = [
          await target(event.id, g1.id),
          await target(event.id, g2.id),
          await target(event.id, p.id),
        ];
        const before = await snapshot(event.id);
        await expect(approve(event.id, a.id, [t1, t2, tp])).resolves.toEqual({
          outcome: 'event_full',
        });
        await expect(snapshot(event.id)).resolves.toEqual(before);

        const one = await approve(event.id, a.id, [t1]);
        expect(one).toEqual({
          outcome: 'updated',
          memberships: [
            {
              userId: g1.id,
              role: 'guest',
              status: 'active',
              accessVersion: accessVersion(t1.expected.id, '2'),
            },
          ],
        });
        await expect(activeGuests(event.id)).resolves.toBe(CAP);
        await expect(approve(event.id, a.id, [t2])).resolves.toEqual({ outcome: 'event_full' });
        await expect(approve(event.id, a.id, [tp])).resolves.toMatchObject({
          outcome: 'updated',
          memberships: [{ userId: p.id, role: 'photographer', status: 'active' }],
        });
        await expect(row(event.id, g2.id)).resolves.toMatchObject({
          status: 'pending',
          access_version: 1,
        });
        await expect(activeGuests(event.id)).resolves.toBe(CAP);
      }, 120_000);

      it('rejects into a removed row that may ask again, and blocks so join_event answers blocked', async () => {
        const [a, r, b] = [
          await createNamedUser('Admin'),
          await createNamedUser('Rejected'),
          await createNamedUser('Blocked'),
        ];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, r.id, 'photographer');
        await addRequest(event.id, b.id, 'guest');
        const viewed = await admin
          .from('membership')
          .update({ last_viewed_at: iso(T0) })
          .eq('event_id', event.id)
          .in('user_id', [r.id, b.id]);
        expect(viewed.error).toBeNull();
        const [beforeR, beforeB] = [await row(event.id, r.id), await row(event.id, b.id)];

        await expect(reject(event.id, a.id, [await target(event.id, r.id)])).resolves.toMatchObject(
          {
            outcome: 'updated',
            memberships: [{ userId: r.id, role: 'photographer', status: 'removed' }],
          },
        );
        await expect(row(event.id, r.id)).resolves.toEqual({
          ...beforeR,
          status: 'removed',
          access_version: 2,
        });
        await expect(
          invites.join(r.id, { token: await token(event.id, 'guest') }, CAP),
        ).resolves.toMatchObject({
          outcome: 'rejoined',
          membership: { role: 'guest', status: 'pending' },
        });
        await expect(row(event.id, r.id)).resolves.toMatchObject({
          id: beforeR!.id,
          access_version: 3,
        });

        await expect(block(event.id, a.id, await target(event.id, b.id))).resolves.toMatchObject({
          outcome: 'updated',
          memberships: [{ userId: b.id, status: 'blocked' }],
        });
        await expect(row(event.id, b.id)).resolves.toEqual({
          ...beforeB,
          status: 'blocked',
          access_version: 2,
        });
        for (const role of ['guest', 'photographer'] as const)
          await expect(
            invites.join(b.id, { token: await token(event.id, role) }, CAP),
          ).resolves.toEqual({ outcome: 'blocked' });
      }, 120_000);

      it('lets one of two racing approvals, joins, cancels or switches win, never both', async () => {
        const [a, x, p, j] = [
          await createNamedUser('Admin'),
          await createNamedUser('Active'),
          await createNamedUser('Pending'),
          await createNamedUser('Joiner'),
        ];

        // Approve against a join for the last place, on an auto event the cap left a request on
        // (D-142).
        const auto = await createdEvent(a.id);
        await addMember(auto.id, x.id, 'guest', 'active');
        await addRequest(auto.id, p.id, 'guest');
        const [approved, joined] = await Promise.all([
          approve(auto.id, a.id, [await target(auto.id, p.id)], 2),
          invites.join(j.id, { token: await token(auto.id, 'guest') }, 2),
        ]);
        expect([approved.outcome, joined.outcome].sort()).toEqual(
          approved.outcome === 'updated' ? ['full', 'updated'] : ['created', 'event_full'],
        );
        await expect(activeGuests(auto.id)).resolves.toBe(2);

        // Two approvals of one request.
        const twice = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(twice.id, p.id, 'guest');
        const same = await target(twice.id, p.id);
        const both = await Promise.all([
          approve(twice.id, a.id, [same]),
          approve(twice.id, a.id, [same]),
        ]);
        expect(both.map((one) => one.outcome).sort()).toEqual(['membership_changed', 'updated']);
        await expect(row(twice.id, p.id)).resolves.toMatchObject({
          status: 'active',
          access_version: 2,
        });

        // Approve against Cancel Request.
        const cancel = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(cancel.id, p.id, 'guest');
        const [kept, left] = await Promise.all([
          approve(cancel.id, a.id, [await target(cancel.id, p.id)]),
          invites.cancelJoinRequest(cancel.id, p.id),
        ]);
        if (kept.outcome === 'updated') {
          expect(left).toEqual({ role: 'guest', status: 'active' });
          await expect(row(cancel.id, p.id)).resolves.toMatchObject({ status: 'active' });
        } else {
          expect(kept).toEqual({ outcome: 'membership_changed' });
          expect(left).toEqual({ role: 'guest', status: 'removed' });
          await expect(row(cancel.id, p.id)).resolves.toMatchObject({
            status: 'removed',
            access_version: 2,
          });
        }

        // Approve against a switch to auto, which admits the oldest pending Guest first.
        const manual = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addMember(manual.id, x.id, 'guest', 'active');
        await addRequest(manual.id, j.id, 'guest', iso(T0));
        await addRequest(manual.id, p.id, 'guest', iso(T0 + HOUR));
        const [byHand, switched] = await Promise.all([
          approve(manual.id, a.id, [await target(manual.id, p.id)], 2),
          store.updateSettings(manual.id, { approvalMode: 'auto' }, 2),
        ]);
        expect(switched).toMatchObject({
          outcome: 'updated',
          admitted: byHand.outcome === 'updated' ? 0 : 1,
        });
        expect(byHand.outcome).toBe(
          switched.outcome === 'updated' && switched.admitted === 1 ? 'event_full' : 'updated',
        );
        await expect(activeGuests(manual.id)).resolves.toBe(2);
      }, 120_000);

      it('lets neither the publishable key nor a signed-in Admin call any of the functions', async () => {
        const [a, t] = [await createNamedUser('Admin'), await createNamedUser('Requester')];
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        await addRequest(event.id, t.id, 'guest');
        const one = await target(event.id, t.id);
        const targets = requestTargetsParam([one]);
        const actor = { p_event_id: event.id, p_actor_id: a.id };
        for (const client of [
          anon,
          // The event's own Admin, who still reads and writes nothing directly (root invariant 14).
          await signedInClient(a),
        ]) {
          for (const [name, args] of [
            [
              'list_pending_requests',
              { ...actor, p_after_requested_at: null, p_after_user_id: null },
            ],
            ['approve_requests', { ...actor, p_targets: targets, p_max_guests: 150 }],
            ['reject_requests', { ...actor, p_targets: targets }],
            [
              'block_request',
              {
                ...actor,
                p_user_id: t.id,
                p_expected_id: one.expected.id,
                p_expected_version: one.expected.version,
              },
            ],
            [
              'act_on_join_requests',
              { ...actor, p_targets: targets, p_action: 'approve', p_max_guests: 150 },
            ],
          ] as const) {
            const result = await client.rpc(name, args);
            expect(result.error).not.toBeNull();
            expect(result.data).toBeNull();
          }
        }
        await expect(row(event.id, t.id)).resolves.toMatchObject({
          status: 'pending',
          access_version: 1,
        });
      });
    });

    describe('media SELECT policy and list_album (S-13)', () => {
      const albumStore = createAlbumStore(db);
      const subEvents = createSubEventStore(db);

      async function eventWithSchedule(adminId: string) {
        const event = await createdEvent(adminId);
        const schedule = (await subEvents.schedule(event.id)) ?? [];
        const found = schedule[0];
        if (!found) throw new Error('no sub-event found');
        return { event, subEventId: found.id };
      }

      it('enforces active_event_role and the media SELECT policy for Realtime across roles and statuses', async () => {
        const [a, g, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Photographer'),
          createNamedUser('Pending'),
          createNamedUser('Blocked'),
          createNamedUser('Removed'),
          createNamedUser('Outsider'),
        ]);

        const { event, subEventId } = await eventWithSchedule(a.id);

        // Set up memberships
        await admin.from('membership').insert([
          { event_id: event.id, user_id: g.id, role: 'guest', status: 'active' },
          { event_id: event.id, user_id: p.id, role: 'photographer', status: 'active' },
          { event_id: event.id, user_id: pen.id, role: 'guest', status: 'pending' },
          { event_id: event.id, user_id: blk.id, role: 'guest', status: 'blocked' },
          { event_id: event.id, user_id: rem.id, role: 'guest', status: 'removed' },
        ]);

        // Insert media rows:
        // 1. Unfinished row (uploaded_at is null) - visible to NO ONE
        const unfinishedId = randomUUID();
        // 2. Admin's own uploaded but unprocessed row
        const adminUnprocessedId = randomUUID();
        // 3. Guest's own uploaded but unprocessed row
        const guestUnprocessedId = randomUUID();
        // 4. Admin's published row
        const adminPublishedId = randomUUID();
        // 5. Photographer's published row
        const photoPublishedId = randomUUID();
        // 6. Published row that is soft-deleted
        const softDeletedId = randomUUID();

        const now = new Date().toISOString();
        const seeded = await admin.from('media').insert([
          {
            id: unfinishedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: 'a'.repeat(64),
            size_bytes: null,
            upload_key: `${unfinishedId}/upload.jpg`,
            upload_thumb_key: `${unfinishedId}/upload_thumb.webp`,
            public_key: null,
            public_thumb_key: null,
            variant_version: 0,
            uploaded_at: null,
            processed_at: null,
            deleted_at: null,
          },
          {
            id: adminUnprocessedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: 'b'.repeat(64),
            size_bytes: 100,
            upload_key: `${adminUnprocessedId}/upload.jpg`,
            upload_thumb_key: `${adminUnprocessedId}/upload_thumb.webp`,
            public_key: null,
            public_thumb_key: null,
            variant_version: 0,
            uploaded_at: now,
            processed_at: null,
            deleted_at: null,
          },
          {
            id: guestUnprocessedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: g.id,
            uploader_role_at_upload: 'guest',
            captured_at: now,
            content_hash: 'c'.repeat(64),
            size_bytes: 100,
            upload_key: `${guestUnprocessedId}/upload.jpg`,
            upload_thumb_key: `${guestUnprocessedId}/upload_thumb.webp`,
            public_key: null,
            public_thumb_key: null,
            variant_version: 0,
            uploaded_at: now,
            processed_at: null,
            deleted_at: null,
          },
          {
            id: adminPublishedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: 'd'.repeat(64),
            size_bytes: 100,
            upload_key: `${adminPublishedId}/upload.jpg`,
            upload_thumb_key: `${adminPublishedId}/upload_thumb.webp`,
            public_key: `${adminPublishedId}/upload.jpg`,
            public_thumb_key: `${adminPublishedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
            variant_version: 1,
            uploaded_at: now,
            processed_at: now,
            deleted_at: null,
          },
          {
            id: photoPublishedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: p.id,
            uploader_role_at_upload: 'photographer',
            captured_at: now,
            content_hash: 'e'.repeat(64),
            size_bytes: 100,
            upload_key: `${photoPublishedId}/upload.jpg`,
            upload_thumb_key: `${photoPublishedId}/upload_thumb.webp`,
            public_key: `${photoPublishedId}/upload.jpg`,
            public_thumb_key: `${photoPublishedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
            variant_version: 1,
            uploaded_at: now,
            processed_at: now,
            deleted_at: null,
          },
          {
            id: softDeletedId,
            event_id: event.id,
            sub_event_id: subEventId,
            uploader_user_id: a.id,
            uploader_role_at_upload: 'admin',
            captured_at: now,
            content_hash: 'f'.repeat(64),
            size_bytes: 100,
            upload_key: `${softDeletedId}/upload.jpg`,
            upload_thumb_key: `${softDeletedId}/upload_thumb.webp`,
            public_key: `${softDeletedId}/upload.jpg`,
            public_thumb_key: `${softDeletedId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
            variant_version: 1,
            uploaded_at: now,
            processed_at: now,
            deleted_at: now,
          },
        ]);
        expect(seeded.error).toBeNull();

        // Non-member, pending, blocked, removed, outsider: receive NOTHING (empty array)
        for (const user of [pen, blk, rem, out]) {
          const client = await signedInClient(user);
          const res = await client.from('media').select('id').eq('event_id', event.id);
          expect(res.error).toBeNull();
          expect(res.data).toEqual([]);
        }

        // Guest sees:
        // - guestUnprocessedId (their own unprocessed row)
        // - adminPublishedId (published row)
        // - photoPublishedId (published row)
        // - softDeletedId (soft delete reaches members)
        // But NOT:
        // - unfinishedId (no uploaded_at)
        // - adminUnprocessedId (another user's unprocessed row)
        const guestClient = await signedInClient(g);
        const guestRes = await guestClient.from('media').select('id').eq('event_id', event.id);
        expect(guestRes.error).toBeNull();
        const guestIds = new Set(guestRes.data!.map((r: { id: string }) => r.id));
        expect(guestIds.has(guestUnprocessedId)).toBe(true);
        expect(guestIds.has(adminPublishedId)).toBe(true);
        expect(guestIds.has(photoPublishedId)).toBe(true);
        expect(guestIds.has(softDeletedId)).toBe(true);
        expect(guestIds.has(unfinishedId)).toBe(false);
        expect(guestIds.has(adminUnprocessedId)).toBe(false);

        // Photographer sees ONLY their own uploads:
        // - photoPublishedId
        // But NOT adminPublishedId, guestUnprocessedId, softDeletedId, etc.
        const photoClient = await signedInClient(p);
        const photoRes = await photoClient.from('media').select('id').eq('event_id', event.id);
        expect(photoRes.error).toBeNull();
        expect(photoRes.data!.map((r: { id: string }) => r.id)).toEqual([photoPublishedId]);

        // Admin sees:
        // - adminUnprocessedId (own unprocessed)
        // - adminPublishedId
        // - photoPublishedId
        // - softDeletedId
        // But NOT unfinishedId or guestUnprocessedId
        const adminClient = await signedInClient(a);
        const adminRes = await adminClient.from('media').select('id').eq('event_id', event.id);
        expect(adminRes.error).toBeNull();
        const adminIds = new Set(adminRes.data!.map((r: { id: string }) => r.id));
        expect(adminIds.has(adminUnprocessedId)).toBe(true);
        expect(adminIds.has(adminPublishedId)).toBe(true);
        expect(adminIds.has(photoPublishedId)).toBe(true);
        expect(adminIds.has(softDeletedId)).toBe(true);
        expect(adminIds.has(unfinishedId)).toBe(false);
        expect(adminIds.has(guestUnprocessedId)).toBe(false);
      });

      it('protects list_album and list_uploaders from publishable key and authenticated clients', async () => {
        const a = await createNamedUser('Admin');
        const event = await createdEvent(a.id);
        const clients = [anon, await signedInClient(a)];

        for (const client of clients) {
          const resAlbum = await client.rpc('list_album', { p_event_id: event.id });
          expect(resAlbum.error).not.toBeNull();
          const resUploaders = await client.rpc('list_uploaders', { p_event_id: event.id });
          expect(resUploaders.error).not.toBeNull();
        }
      });

      it('executes list_album and list_uploaders via the service role', async () => {
        const a = await createNamedUser('Admin');
        const event = await createdEvent(a.id);
        const albumResult = await albumStore.query(event.id, { viewerId: a.id, limit: 50 });
        expect(albumResult.media).toEqual([]);
        expect(albumResult.sectionCounts).toEqual([]);
        const uploadersResult = await albumStore.uploaders(event.id);
        expect(uploadersResult).toEqual([]);
      });

      // The album query against real rows (hb §11.3, D-55, D-148). Pages are read through the
      // service, so the cursor goes out and back the way the app sends it.
      it('pages every published row once, in section order, newest capture first, and nothing else', async () => {
        const [a, g] = await Promise.all([createNamedUser('Admin'), createNamedUser('Guest')]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        const schedule = (await subEvents.schedule(event.id)) ?? [];
        const mehndi = schedule.find((sub) => sub.name === 'Mehndi')!.id;
        const baraat = schedule.find((sub) => sub.name === 'Baraat')!.id;
        const other = await createdEvent(a.id);
        const otherSchedule = (await subEvents.schedule(other.id)) ?? [];

        const minute = (base: number, n: number) => new Date(base + n * 60_000).toISOString();
        // Microseconds, as now() writes a capture time when pre-flight has none (D-98).
        const micro = (base: number, n: number, digits: string) =>
          `${new Date(base + n * 60_000).toISOString().slice(0, 19)}.${digits}+00:00`;

        interface Seed {
          id: string;
          eventId: string;
          subEventId: string;
          uploader: string;
          capturedAt: string;
          uploaded: boolean;
          processed: boolean;
          deleted: boolean;
          version: number;
        }
        const seed = (fields: Partial<Seed> & Pick<Seed, 'subEventId' | 'capturedAt'>): Seed => ({
          id: randomUUID(),
          eventId: event.id,
          uploader: a.id,
          uploaded: true,
          processed: true,
          deleted: false,
          version: 1,
          ...fields,
        });

        // 30 Mehndi photos, then 30 Baraat photos, so page one ends inside Baraat. Rows 50 and 51
        // overall share a millisecond, and only their microseconds order them.
        const mehndiRows = Array.from({ length: 30 }, (_, k) =>
          seed({
            subEventId: mehndi,
            capturedAt: minute(T0, 60 - k),
            uploader: k % 3 ? a.id : g.id,
          }),
        );
        const baraatBase = T0 + 25 * HOUR;
        const baraatRows = Array.from({ length: 30 }, (_, k) =>
          seed({
            subEventId: baraat,
            capturedAt:
              k === 19
                ? micro(baraatBase, 10, '123456')
                : k === 20
                  ? micro(baraatBase, 10, '123200')
                  : minute(baraatBase, 29 - k),
            version: k === 0 ? 2 : 1,
          }),
        );
        const hidden = [
          seed({ subEventId: mehndi, capturedAt: minute(T0, 90), processed: false }),
          seed({
            subEventId: mehndi,
            capturedAt: minute(T0, 91),
            uploaded: false,
            processed: false,
          }),
          seed({ subEventId: baraat, capturedAt: minute(baraatBase, 90), deleted: true }),
          seed({
            eventId: other.id,
            subEventId: otherSchedule[0]!.id,
            capturedAt: minute(T0, 92),
          }),
        ];

        const now = new Date().toISOString();
        const inserted = await admin.from('media').insert(
          [...mehndiRows, ...baraatRows, ...hidden].map((row) => ({
            id: row.id,
            event_id: row.eventId,
            sub_event_id: row.subEventId,
            uploader_user_id: row.uploader,
            uploader_role_at_upload: row.uploader === a.id ? 'admin' : 'guest',
            captured_at: row.capturedAt,
            content_hash: randomBytes(32).toString('hex'),
            size_bytes: row.uploaded ? 100 : null,
            upload_key: `${row.id}/upload.jpg`,
            upload_thumb_key: `${row.id}/upload_thumb.webp`,
            public_key: row.processed ? `${row.id}/upload.jpg` : null,
            public_thumb_key: row.processed
              ? `${row.id}/public_thumb_v${row.version}_a1b2c3d4e5f6.webp`
              : null,
            uploaded_at: row.uploaded ? now : null,
            processed_at: row.processed ? now : null,
            deleted_at: row.deleted ? now : null,
            variant_version: row.processed ? row.version : 0,
            width: row.processed ? 1200 : null,
            height: row.processed ? 800 : null,
          })),
        );
        expect(inserted.error).toBeNull();

        const pages = [];
        let cursor: string | undefined;
        do {
          const page = await listAlbum(store, albumStore, event.id, g.id, { cursor });
          pages.push(page);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && pages.length < 5);

        expect(pages.map((page) => page.media.length)).toEqual([50, 10]);
        expect(pages[0]!.sectionCounts).toEqual([
          { subEventId: mehndi, count: 30 },
          { subEventId: baraat, count: 30 },
        ]);
        expect(pages[1]!.sectionCounts).toBeNull();
        const served = pages.flatMap((page) => page.media);
        // Within a section the rows were seeded newest first, so the seed order is the album order.
        expect(served.map((item) => item.id)).toEqual(
          [...mehndiRows, ...baraatRows].map((r) => r.id),
        );
        expect(served.find((item) => item.id === baraatRows[0]!.id)?.variantVersion).toBe(2);
        // D-179: list_album joins profile for uploader identity on every item.
        expect(served.find((item) => item.id === mehndiRows[0]!.id)).toMatchObject({
          uploaderUserId: g.id,
          uploaderName: 'Guest',
        });
        expect(served.find((item) => item.id === mehndiRows[1]!.id)).toMatchObject({
          uploaderUserId: a.id,
          uploaderName: 'Admin',
        });

        const guestInMehndi = await listAlbum(store, albumStore, event.id, g.id, {
          uploaderId: g.id,
          subEventId: mehndi,
        });
        expect(guestInMehndi.media.map((item) => item.id)).toEqual(
          mehndiRows.filter((row) => row.uploader === g.id).map((row) => row.id),
        );
        expect(guestInMehndi.sectionCounts).toEqual([{ subEventId: mehndi, count: 10 }]);
      });
    });

    describe('S-19 manual_blur_region, add_blur_region and remove_blur_region (D-83, D-170)', () => {
      const subEvents = createSubEventStore(db);
      const regions = createBlurRegionStore(db);
      const RECT = { x: 0.1, y: 0.2, width: 0.3, height: 0.25 };

      class Rollback extends Error {}

      // An event with every role and status the card names, and one published photo.
      async function fixture() {
        const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('Blur Admin'),
          createNamedUser('Blur Guest'),
          createNamedUser('Blur Other Guest'),
          createNamedUser('Blur Photographer'),
          createNamedUser('Blur Pending'),
          createNamedUser('Blur Blocked'),
          createNamedUser('Blur Removed'),
          createNamedUser('Blur Outsider'),
        ]);
        const event = await createdEvent(a.id);
        const other = await createdEvent(out.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, g2.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, pen.id, 'guest', 'pending');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'guest', 'removed');
        const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
        if (subEventId === undefined) throw new Error('no sub-event found');
        const photo = await seedPhoto(event.id, subEventId, a.id);
        return { a, g, g2, p, pen, blk, rem, out, event, other, subEventId, photo };
      }

      // A finished, published photo by `uploader`, as the worker leaves one.
      async function seedPhoto(
        eventId: string,
        subEventId: string,
        uploader: string,
        { processed = true } = {},
      ) {
        const id = randomUUID();
        const now = new Date().toISOString();
        const result = await admin.from('media').insert({
          id,
          event_id: eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploader,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now,
          public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
          public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
          variant_version: processed ? 1 : 0,
          processed_at: processed ? now : null,
        });
        expect(result.error).toBeNull();
        return id;
      }

      async function seedRegion(mediaId: string, drawnBy: string) {
        const id = randomUUID();
        const result = await admin
          .from('manual_blur_region')
          .insert({ id, media_id: mediaId, drawn_by_user_id: drawnBy, ...RECT });
        expect(result.error).toBeNull();
        return id;
      }

      async function regionIds(mediaId: string) {
        const result = await admin.from('manual_blur_region').select('id').eq('media_id', mediaId);
        expect(result.error).toBeNull();
        return ((result.data ?? []) as { id: string }[]).map((r) => r.id).sort();
      }

      // blur_region messages for this photo, queued or archived. The dev server's worker has no
      // blur_region job until S-19a, so it archives one on its first read (D-170).
      async function messagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
        const rows = await sql`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}
          union all
          select msg_id from pgmq.a_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
        return rows.length;
      }

      // Deletes the photo's queued messages, so the dev worker does not archive them and report
      // each to Sentry. One it has already read is archived anyway.
      async function dropMessages(mediaId: string) {
        await owner`
          select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
      }

      // Runs `body` in a transaction on the owner login that always rolls back, so no message it
      // sends reaches the worker. `api` calls a function as the API's role.
      async function rolledBack(
        body: (tx: postgres.TransactionSql, api: ApiCalls) => Promise<void>,
      ): Promise<void> {
        try {
          await owner.begin(async (tx) => {
            await body(tx, apiCalls(tx));
            throw new Rollback();
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
      }

      interface ApiCalls {
        add(
          userId: string,
          mediaId: string,
          regionId?: string,
          rect?: typeof RECT,
        ): Promise<Record<string, unknown>>;
        remove(userId: string, regionId: string): Promise<Record<string, unknown>>;
      }

      function apiCalls(tx: postgres.TransactionSql): ApiCalls {
        const asApi = async (query: () => Promise<Record<string, unknown>[]>) => {
          await tx`set local role service_role`;
          try {
            const [row, ...rest] = await query();
            if (row === undefined || rest.length > 0) throw new Error('expected one row');
            return row;
          } finally {
            await tx`reset role`;
          }
        };
        return {
          add: (userId, mediaId, regionId = randomUUID(), rect = RECT) =>
            asApi(
              () => tx`
                select * from public.add_blur_region(
                  p_region_id => ${regionId}, p_media_id => ${mediaId}, p_user_id => ${userId},
                  p_x => ${rect.x}, p_y => ${rect.y}, p_width => ${rect.width},
                  p_height => ${rect.height})`,
            ),
          remove: (userId, regionId) =>
            asApi(
              () =>
                tx`select * from public.remove_blur_region(p_region_id => ${regionId}, p_user_id => ${userId})`,
            ),
        };
      }

      it('shows manual_blur_region to neither anon nor a signed-in member, and refuses their writes', async () => {
        const f = await fixture();
        const theirs = await seedRegion(f.photo, f.g.id);
        const guest = await signedInClient(f.g);

        for (const client of [anon, guest]) {
          const read = await client.from('manual_blur_region').select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          await client
            .from('manual_blur_region')
            .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...RECT });
          await client.from('manual_blur_region').update({ x: 0.5 }).eq('id', theirs);
          await client.from('manual_blur_region').delete().eq('id', theirs);
          const add = await client.rpc('add_blur_region', {
            p_region_id: randomUUID(),
            p_media_id: f.photo,
            p_user_id: f.g.id,
            p_x: 0.1,
            p_y: 0.1,
            p_width: 0.1,
            p_height: 0.1,
          });
          expect(add.error).not.toBeNull();
          const remove = await client.rpc('remove_blur_region', {
            p_region_id: theirs,
            p_user_id: f.g.id,
          });
          expect(remove.error).not.toBeNull();
        }
        await expect(regionIds(f.photo)).resolves.toEqual([theirs]);
        const row = await admin.from('manual_blur_region').select('x').eq('id', theirs).single();
        expect(row.data).toEqual({ x: RECT.x });
        expect(await messagesFor(owner, f.photo)).toBe(0);
      });

      it('refuses a rectangle with no size or past an edge with its check constraint', async () => {
        const f = await fixture();
        for (const rect of [
          { x: 0.8, y: 0, width: 0.3, height: 0.1 },
          { x: 0, y: 0.9, width: 0.1, height: 0.2 },
          { x: 0.1, y: 0.1, width: 0, height: 0.1 },
          { x: 0.1, y: 0.1, width: 0.1, height: 0 },
          { x: -0.1, y: 0.1, width: 0.1, height: 0.1 },
        ]) {
          const result = await admin
            .from('manual_blur_region')
            .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...rect });
          expect(result.error?.code).toBe('23514');
        }
        // The whole image is a valid region; the server sets no minimum (D-170).
        const whole = { x: 0, y: 0, width: 1, height: 1 };
        const ok = await admin
          .from('manual_blur_region')
          .insert({ id: randomUUID(), media_id: f.photo, drawn_by_user_id: f.g.id, ...whole });
        expect(ok.error).toBeNull();
      });

      it('refuses in the contract order, and sends no second message while one waits', async () => {
        const f = await fixture();
        const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.a.id, { processed: false });
        const deleted = await seedPhoto(f.event.id, f.subEventId, f.a.id);
        await admin
          .from('media')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', deleted);
        const departed = await seedRegion(f.photo, f.rem.id);

        await rolledBack(async (tx, api) => {
          // 404 first, for everyone, members and outsiders alike.
          for (const mediaId of [randomUUID(), unprocessed, deleted]) {
            for (const user of [f.a, f.out]) {
              await expect(api.add(user.id, mediaId)).resolves.toMatchObject({
                outcome: 'not_found',
                message_id: null,
              });
            }
          }
          await expect(api.remove(f.a.id, randomUUID())).resolves.toMatchObject({
            outcome: 'not_found',
          });

          for (const user of [f.pen, f.blk, f.rem, f.out]) {
            await expect(api.add(user.id, f.photo)).resolves.toEqual({
              outcome: 'not_member',
              role: null,
              message_id: null,
            });
            await expect(api.remove(user.id, departed)).resolves.toMatchObject({
              outcome: 'not_member',
              media_id: null,
            });
          }
          await expect(api.add(f.p.id, f.photo)).resolves.toMatchObject({ outcome: 'wrong_role' });
          await expect(api.remove(f.p.id, departed)).resolves.toMatchObject({
            outcome: 'wrong_role',
          });
          expect(await messagesFor(tx, f.photo)).toBe(0);

          // A Guest adds; a repeat of the id stores and sends nothing new.
          const mine = randomUUID();
          const added = await api.add(f.g.id, f.photo, mine);
          expect(added).toEqual({
            outcome: 'added',
            role: 'guest',
            message_id: expect.any(Number),
          });
          expect(await messagesFor(tx, f.photo)).toBe(1);
          await expect(
            api.add(f.g.id, f.photo, mine, { x: 0.5, y: 0.5, width: 0.1, height: 0.1 }),
          ).resolves.toEqual({ outcome: 'repeat', role: 'guest', message_id: null });
          const [stored] = await tx`select x from public.manual_blur_region where id = ${mine}`;
          expect(stored).toEqual({ x: RECT.x });

          // The same id from another person, or on another photo, is taken.
          await expect(api.add(f.g2.id, f.photo, mine)).resolves.toMatchObject({
            outcome: 'duplicate',
          });
          const second = await seedPhoto(f.event.id, f.subEventId, f.a.id);
          await expect(api.add(f.g.id, second, mine)).resolves.toMatchObject({
            outcome: 'duplicate',
          });
          expect(await messagesFor(tx, f.photo)).toBe(1);

          // A closed album takes a region (D-170).
          await tx`update public.event set album_open = false where id = ${f.event.id}`;
          // The first message still waits, so it covers this region and nothing else is sent.
          await expect(api.add(f.a.id, f.photo)).resolves.toEqual({
            outcome: 'added',
            role: 'admin',
            message_id: null,
          });
          expect(await messagesFor(tx, f.photo)).toBe(1);

          // Another Guest cannot remove it; its drawer can, once.
          await expect(api.remove(f.g2.id, mine)).resolves.toMatchObject({
            outcome: 'not_drawer',
            media_id: null,
          });
          // Once a worker has read the message it may have missed the change, so a new one is sent.
          await tx`
            update pgmq.q_jobs set read_ct = 1
            where message->>'job' = 'blur_region' and message->>'media_id' = ${f.photo}`;
          await expect(api.remove(f.g.id, mine)).resolves.toEqual({
            outcome: 'removed',
            role: 'guest',
            media_id: f.photo,
            message_id: expect.any(Number),
          });
          await expect(api.remove(f.g.id, mine)).resolves.toMatchObject({ outcome: 'not_found' });
          expect(await messagesFor(tx, f.photo)).toBe(2);

          // The Admin removes a departed drawer's region.
          await expect(api.remove(f.a.id, departed)).resolves.toMatchObject({
            outcome: 'removed',
            role: 'admin',
            message_id: null,
          });
          expect(await messagesFor(tx, f.photo)).toBe(2);

          // A message for another photo covers nothing here.
          await expect(api.add(f.g.id, second)).resolves.toMatchObject({
            outcome: 'added',
            message_id: expect.any(Number),
          });

          // A deleted event is 404 for its Admin too.
          await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
          await expect(api.add(f.a.id, f.photo)).resolves.toMatchObject({ outcome: 'not_found' });
        });
        // Nothing of the above committed.
        expect(await messagesFor(owner, f.photo)).toBe(0);
        await expect(regionIds(f.photo)).resolves.toEqual([departed]);
      });

      it('keeps a drawer’s regions after they leave, and their account cannot be deleted under them', async () => {
        const f = await fixture();
        const id = await seedRegion(f.photo, f.g.id);
        await admin
          .from('membership')
          .update({ status: 'removed' })
          .eq('event_id', f.event.id)
          .eq('user_id', f.g.id);
        await expect(regionIds(f.photo)).resolves.toEqual([id]);
        const deleted = await admin.auth.admin.deleteUser(f.g.id);
        expect(deleted.error).not.toBeNull();
        await expect(regionIds(f.photo)).resolves.toEqual([id]);
      });

      it('runs through the store: access, lists by role with names, one message per write', async () => {
        const f = await fixture();
        await expect(regions.access(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'active',
          role: 'guest',
        });
        await expect(regions.access(f.photo, f.p.id)).resolves.toEqual({
          outcome: 'active',
          role: 'photographer',
        });
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(regions.access(f.photo, user.id)).resolves.toEqual({
            outcome: 'not_member',
          });
        }
        await expect(regions.access(randomUUID(), f.a.id)).resolves.toEqual({
          outcome: 'not_found',
        });

        // The dev worker has no blur_region job until S-19a and unpublishes a photo whose message it
        // reads (D-170), so each photo here takes at most one write, and that write comes last.
        const id = randomUUID();
        // Two sends of one id at once store one row and send one message (D-170).
        const both = await Promise.all([
          regions.add(f.g.id, f.photo, { id, ...RECT }),
          regions.add(f.g.id, f.photo, { id, ...RECT }),
        ]);
        expect(both.map((r) => r.outcome).sort()).toEqual(['added', 'repeat']);
        await expect(regionIds(f.photo)).resolves.toEqual([id]);
        expect(await messagesFor(owner, f.photo)).toBe(1);
        await dropMessages(f.photo);

        const photo = await seedPhoto(f.event.id, f.subEventId, f.a.id);
        const mine = await seedRegion(photo, f.g.id);
        const theirs = await seedRegion(photo, f.g2.id);
        await expect(regions.list(photo, f.g.id)).resolves.toEqual([
          {
            id: mine,
            ...RECT,
            drawnBy: { userId: f.g.id, fullName: 'Blur Guest' },
            createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
          },
        ]);
        const all = await regions.list(photo, null);
        expect(all.map((r) => r.drawnBy.fullName).sort()).toEqual([
          'Blur Guest',
          'Blur Other Guest',
        ]);
        expect(all.map((r) => r.id).sort()).toEqual([mine, theirs].sort());

        await expect(regions.remove(theirs, f.g.id)).resolves.toEqual({ outcome: 'not_drawer' });
        expect(await messagesFor(owner, photo)).toBe(0);
        await expect(regions.remove(theirs, f.a.id)).resolves.toEqual({
          outcome: 'removed',
          role: 'admin',
          mediaId: photo,
        });
        await expect(regionIds(photo)).resolves.toEqual([mine]);
        expect(await messagesFor(owner, photo)).toBe(1);
        await dropMessages(photo);
      });

      // Root invariant 6: a worker that read the waiting message before the new region committed
      // would rebuild the photo without it, and nothing would rebuild it again.
      it('keeps the waiting message from every worker until the region it covers is saved', async () => {
        const f = await fixture();
        // Hidden for ten minutes, so the dev server's worker leaves it alone. It counts as waiting.
        await owner`
          select pgmq.send(
            'jobs', jsonb_build_object('job', 'blur_region', 'media_id', ${f.photo}::text), 600)`;
        // What pgmq.read does to take a message, for this photo's alone. The definition is checked, so
        // a pgmq that takes messages another way fails here.
        const [read] = await owner<{ body: string }[]>`
          select string_agg(pg_get_functiondef(p.oid), '') as body
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'pgmq' and p.proname = 'read'`;
        expect(read?.body).toMatch(/FOR UPDATE SKIP LOCKED/i);
        const take = (sql: Sql | postgres.TransactionSql) => sql`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${f.photo}
          for update skip locked`;
        expect(await take(owner)).toHaveLength(1);

        await rolledBack(async (_tx, api) => {
          await expect(api.add(f.g.id, f.photo)).resolves.toMatchObject({
            outcome: 'added',
            message_id: null,
          });
          expect(await take(owner)).toHaveLength(0);
        });
        expect(await take(owner)).toHaveLength(1);

        // The other way round: a worker is taking the message, so the region sends its own at once.
        await owner.begin(async (worker) => {
          expect(await take(worker)).toHaveLength(1);
          await rolledBack(async (_tx, api) => {
            await expect(api.add(f.g.id, f.photo)).resolves.toMatchObject({
              outcome: 'added',
              message_id: expect.any(Number),
            });
          });
        });
        await dropMessages(f.photo);
      });

      it('answers not_found to an add that waited on a delete of its photo (the media row lock)', async () => {
        const f = await fixture();
        let release = () => undefined as void;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let locked = () => undefined as void;
        const isLocked = new Promise<void>((resolve) => {
          locked = resolve;
        });
        // A delete in flight: the media row updated and not yet committed.
        const deleting = owner.begin(async (tx) => {
          await tx`update public.media set deleted_at = now() where id = ${f.photo}`;
          locked();
          await released;
        });
        await isLocked;
        let settled = false;
        const adding = regions.add(f.g.id, f.photo, { id: randomUUID(), ...RECT }).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 500));
        expect(settled).toBe(false);
        release();
        await deleting;
        await expect(adding).resolves.toEqual({ outcome: 'not_found' });
        await expect(regionIds(f.photo)).resolves.toEqual([]);
        expect(await messagesFor(owner, f.photo)).toBe(0);
      });
    });

    describe('S-20 face_reference, face, add_face_reference and delete_face_reference (D-141, D-172)', () => {
      const subEvents = createSubEventStore(db);
      const references = createReferenceStore(db);
      const setAvatar = createSetAvatar(db);

      class Rollback extends Error {}

      // An event with every role and status the card names, and another event the owner is in.
      async function fixture() {
        const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('Reference Admin'),
          createNamedUser('Reference Guest'),
          createNamedUser('Reference Other Guest'),
          createNamedUser('Reference Photographer'),
          createNamedUser('Reference Pending'),
          createNamedUser('Reference Blocked'),
          createNamedUser('Reference Removed'),
          createNamedUser('Reference Outsider'),
        ]);
        const event = await createdEvent(a.id);
        const other = await createdEvent(out.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, g2.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, pen.id, 'guest', 'pending');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'guest', 'removed');
        await addMember(other.id, g.id, 'guest', 'active');
        return { a, g, g2, p, pen, blk, rem, out, event, other };
      }

      const key = (userId: string, eventId: string, id: string) =>
        `users/${userId}/events/${eventId}/reference_${id}.jpg`;

      // reference_process messages for these references, queued or archived.
      async function messagesFor(sql: Sql | postgres.TransactionSql, ids: string[]) {
        const rows = await sql`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'reference_process'
            and message->>'face_reference_id' = any(${ids}::text[])
          union all
          select msg_id from pgmq.a_jobs
          where message->>'job' = 'reference_process'
            and message->>'face_reference_id' = any(${ids}::text[])`;
        return rows.length;
      }

      // Adds a reference through the store, as the API's role, in a transaction that counts the
      // reference_process messages the call sent for this id and then deletes them before the
      // commit. The dev server's worker runs reference_process: it would find no photo at the
      // key, archive the message and reject the reference as `failed`, or delete a message
      // whose row is gone, so a count or a status read after the commit races it. Here no
      // message ever reaches the queue, and the row stays `pending`.
      async function addUnseen(
        id: string,
        eventId: string,
        userId: string,
      ): Promise<{ outcome: string; sent: number }> {
        return owner.begin(async (tx) => {
          await tx`set local role service_role`;
          const store = createReferenceStore(tx as unknown as Sql);
          const outcome = await store.add(id, eventId, userId, key(userId, eventId, id));
          await tx`reset role`;
          const sent = await messagesFor(tx, [id]);
          await tx`
            select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
            where message->>'job' = 'reference_process'
              and message->>'face_reference_id' = ${id}`;
          return { outcome, sent };
        });
      }

      async function referenceIds(eventId: string) {
        const rows = await owner`
          select id from public.face_reference where event_id = ${eventId} order by id`;
        return rows.map((r) => r.id as string);
      }

      // Runs `body` in a transaction on the owner login that always rolls back, so no message it
      // sends reaches the worker. `api` calls a function as the API's role.
      async function rolledBack(
        body: (tx: postgres.TransactionSql, api: ApiCalls) => Promise<void>,
      ): Promise<void> {
        try {
          await owner.begin(async (tx) => {
            await body(tx, apiCalls(tx));
            throw new Rollback();
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
      }

      interface ApiCalls {
        add(userId: string, eventId: string, id?: string): Promise<Record<string, unknown>>;
        remove(userId: string, eventId: string, id: string): Promise<Record<string, unknown>>;
      }

      function apiCalls(tx: postgres.TransactionSql): ApiCalls {
        const asApi = async (query: () => Promise<Record<string, unknown>[]>) => {
          await tx`set local role service_role`;
          try {
            const [row, ...rest] = await query();
            if (row === undefined || rest.length > 0) throw new Error('expected one row');
            return row;
          } finally {
            await tx`reset role`;
          }
        };
        return {
          add: (userId, eventId, id = randomUUID()) =>
            asApi(
              () => tx`
                select * from public.add_face_reference(
                  p_reference_id => ${id}, p_event_id => ${eventId}, p_user_id => ${userId},
                  p_photo_key => ${key(userId, eventId, id)})`,
            ),
          remove: (userId, eventId, id) =>
            asApi(
              () => tx`
                select * from public.delete_face_reference(
                  p_reference_id => ${id}, p_event_id => ${eventId}, p_user_id => ${userId})`,
            ),
        };
      }

      it('shows face_reference, face and dnp_subject to neither anon nor a signed-in member, and refuses their writes', async () => {
        const f = await fixture();
        const id = randomUUID();
        await expect(addUnseen(id, f.event.id, f.g.id)).resolves.toEqual({
          outcome: 'added',
          sent: 1,
        });
        // A face on a published photo, as the worker writes one from S-21.
        const subEventId = ((await subEvents.schedule(f.event.id)) ?? [])[0]?.id;
        if (subEventId === undefined) throw new Error('no sub-event found');
        const mediaId = randomUUID();
        const now = new Date().toISOString();
        const media = await admin.from('media').insert({
          id: mediaId,
          event_id: f.event.id,
          sub_event_id: subEventId,
          uploader_user_id: f.a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${mediaId}/upload.jpg`,
          upload_thumb_key: `${mediaId}/upload_thumb.webp`,
          uploaded_at: now,
          public_key: `${mediaId}/public_v1_a1b2c3d4e5f6.jpg`,
          public_thumb_key: `${mediaId}/public_thumb_v1_a1b2c3d4e5f6.webp`,
          variant_version: 1,
          processed_at: now,
        });
        expect(media.error).toBeNull();
        await owner`
          insert into public.face (media_id, x, y, width, height, embedding)
          values (${mediaId}, 0.1, 0.1, 0.2, 0.2,
            array_fill(0.01::real, array[512])::extensions.vector)`;
        // The guest's own subject file, as face_process writes one from S-21 (arch:dnp_subject).
        // add_face_reference made the guest's subject row.
        const [subject] = await owner`select id from public.subject where user_id = ${f.g.id}`;
        const subjectId = subject?.id as string;
        await owner`
          insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
          values (${mediaId}, ${subjectId}, ${`${mediaId}/${subjectId}_v1_a1b2c3d4e5f6.jpg`},
            ${`${mediaId}/${subjectId}_thumb_v1_a1b2c3d4e5f6.webp`})`;

        const guest = await signedInClient(f.g);
        for (const client of [anon, guest]) {
          for (const table of ['face_reference', 'face', 'dnp_subject']) {
            const read = await client.from(table).select('*');
            expect(read.error).toBeNull();
            expect(read.data).toEqual([]);
          }
          await client.from('face_reference').update({ status: 'accepted' }).eq('id', id);
          await client.from('face_reference').delete().eq('id', id);
          await client.from('face').delete().eq('media_id', mediaId);
          await client.from('dnp_subject').delete().eq('media_id', mediaId);
          await client
            .from('dnp_subject')
            .update({ variant_key: `${mediaId}/upload.jpg` })
            .eq('media_id', mediaId);
          const add = await client.rpc('add_face_reference', {
            p_reference_id: randomUUID(),
            p_event_id: f.event.id,
            p_user_id: f.g.id,
            p_photo_key: key(f.g.id, f.event.id, randomUUID()),
          });
          expect(add.error).not.toBeNull();
          const remove = await client.rpc('delete_face_reference', {
            p_reference_id: id,
            p_event_id: f.event.id,
            p_user_id: f.g.id,
          });
          expect(remove.error).not.toBeNull();
        }
        const [stored] = await owner`select status from public.face_reference where id = ${id}`;
        expect(stored).toEqual({ status: 'pending' });
        const faces = await owner`select id from public.face where media_id = ${mediaId}`;
        expect(faces).toHaveLength(1);
        const files = await owner`
          select variant_key from public.dnp_subject where media_id = ${mediaId}`;
        expect(files).toEqual([{ variant_key: `${mediaId}/${subjectId}_v1_a1b2c3d4e5f6.jpg` }]);
      });

      it('refuses in the contract order and sends exactly one message per new reference', async () => {
        const f = await fixture();
        const theirs = randomUUID();
        const elsewhere = randomUUID();

        await rolledBack(async (tx, api) => {
          // 404 first, for an unknown event, members and outsiders alike.
          for (const user of [f.g, f.out]) {
            await expect(api.add(user.id, randomUUID())).resolves.toEqual({
              outcome: 'not_found',
              message_id: null,
            });
            await expect(api.remove(user.id, randomUUID(), randomUUID())).resolves.toEqual({
              outcome: 'not_found',
              photo_key: null,
            });
          }
          for (const user of [f.pen, f.blk, f.rem, f.out]) {
            await expect(api.add(user.id, f.event.id)).resolves.toEqual({
              outcome: 'not_member',
              message_id: null,
            });
            await expect(api.remove(user.id, f.event.id, randomUUID())).resolves.toEqual({
              outcome: 'not_member',
              photo_key: null,
            });
          }
          // No subject was made for anyone refused.
          const subjects = await tx`
            select user_id from public.subject
            where user_id = any(${[f.pen.id, f.blk.id, f.rem.id, f.out.id]}::uuid[])`;
          expect(subjects).toEqual([]);

          // Every role keeps references; the first one makes the caller's subject.
          for (const user of [f.a, f.p]) {
            await expect(api.add(user.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
          }

          // A Guest adds one; a repeat of the id stores and sends nothing new.
          const mine = randomUUID();
          await expect(api.add(f.g.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'added',
            message_id: expect.any(Number),
          });
          expect(await messagesFor(tx, [mine])).toBe(1);
          await expect(api.add(f.g.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'repeat',
            message_id: null,
          });
          expect(await messagesFor(tx, [mine])).toBe(1);
          const [row] = await tx`
            select status, reject_reason, embedding, photo_key
            from public.face_reference where id = ${mine}`;
          expect(row).toEqual({
            status: 'pending',
            reject_reason: null,
            embedding: null,
            photo_key: key(f.g.id, f.event.id, mine),
          });

          // The same id from another person, or in another event, is taken.
          await expect(api.add(f.g2.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'taken',
            message_id: null,
          });
          await expect(api.add(f.g.id, f.other.id, mine)).resolves.toEqual({
            outcome: 'taken',
            message_id: null,
          });

          // A key built for anyone but the caller, this event and this id raises.
          await tx`savepoint wrong_key`;
          await expect(
            tx`select * from public.add_face_reference(
              p_reference_id => ${theirs}, p_event_id => ${f.event.id}, p_user_id => ${f.g.id},
              p_photo_key => ${key(f.g2.id, f.event.id, theirs)})`,
          ).rejects.toMatchObject({ code: '22023' });
          await tx`rollback to savepoint wrong_key`;

          // Five kept references; a rejected one does not count; a 6th is refused.
          for (let i = 0; i < 4; i += 1) {
            await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
          }
          await expect(api.add(f.g.id, f.event.id)).resolves.toEqual({
            outcome: 'too_many',
            message_id: null,
          });
          await tx`
            update public.face_reference set status = 'rejected', reject_reason = 'no_face'
            where id = ${mine}`;
          await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({ outcome: 'added' });
          await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({
            outcome: 'too_many',
          });
          // Another event counts its own.
          await expect(api.add(f.g.id, f.other.id, elsewhere)).resolves.toMatchObject({
            outcome: 'added',
          });

          // Delete: another person's, or the caller's from another event, matches nothing.
          await expect(api.remove(f.g2.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'not_found',
            photo_key: null,
          });
          await expect(api.remove(f.a.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'not_found',
            photo_key: null,
          });
          await expect(api.remove(f.g.id, f.event.id, elsewhere)).resolves.toEqual({
            outcome: 'not_found',
            photo_key: null,
          });
          await expect(api.remove(f.g.id, f.event.id, mine)).resolves.toEqual({
            outcome: 'removed',
            photo_key: key(f.g.id, f.event.id, mine),
          });
          await expect(api.remove(f.g.id, f.event.id, mine)).resolves.toMatchObject({
            outcome: 'not_found',
          });
          // A delete sends nothing until S-25 (D-172).
          expect(await messagesFor(tx, [mine])).toBe(1);

          // Removal from the event keeps the rows, and refuses the removed member (D-84).
          await tx`
            update public.membership set status = 'removed'
            where event_id = ${f.event.id} and user_id = ${f.g.id}`;
          const kept = await tx`
            select count(*)::int as n from public.face_reference fr
            join public.subject s on s.id = fr.subject_id
            where s.user_id = ${f.g.id} and fr.event_id = ${f.event.id}`;
          expect(kept).toEqual([{ n: 5 }]);
          await expect(api.add(f.g.id, f.event.id)).resolves.toMatchObject({
            outcome: 'not_member',
          });

          // A deleted event is 404 for its Admin too.
          await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
          await expect(api.add(f.a.id, f.event.id)).resolves.toMatchObject({
            outcome: 'not_found',
          });
          await expect(api.remove(f.a.id, f.event.id, randomUUID())).resolves.toMatchObject({
            outcome: 'not_found',
          });
        });
        // Nothing of the above committed.
        await expect(referenceIds(f.event.id)).resolves.toEqual([]);
        await expect(referenceIds(f.other.id)).resolves.toEqual([]);
      });

      it('runs through the store, and stores one of a 5th and 6th sent at once (D-95)', async () => {
        const f = await fixture();
        const ids: string[] = [];
        const addOne = async () => {
          const id = randomUUID();
          ids.push(id);
          return addUnseen(id, f.event.id, f.g.id);
        };
        for (let i = 0; i < 4; i += 1) {
          await expect(addOne()).resolves.toEqual({ outcome: 'added', sent: 1 });
        }
        // Two transactions on two connections; the event lock lets one in at a time.
        const both = await Promise.all([addOne(), addOne()]);
        expect(both.sort((x, y) => x.outcome.localeCompare(y.outcome))).toEqual([
          { outcome: 'added', sent: 1 },
          { outcome: 'too_many', sent: 0 },
        ]);
        // Each transaction deleted its message before the commit, so the worker saw none.
        expect(await messagesFor(owner, ids)).toBe(0);
        await expect(references.countKept(f.event.id, f.g.id)).resolves.toBe(5);
        await expect(references.countKept(f.event.id, f.g2.id)).resolves.toBe(0);

        const listed = await references.list(f.event.id, f.g.id);
        expect(listed).toHaveLength(5);
        expect(listed[0]).toEqual({
          id: expect.any(String),
          status: 'pending',
          rejectReason: null,
          photoKey: key(f.g.id, f.event.id, listed[0]?.id ?? ''),
          createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
        });
        await expect(references.list(f.event.id, f.g2.id)).resolves.toEqual([]);
        await expect(references.list(f.other.id, f.g.id)).resolves.toEqual([]);

        const first = listed[0]?.id ?? '';
        await expect(references.findOwner(first)).resolves.toEqual({
          userId: f.g.id,
          eventId: f.event.id,
        });
        await expect(references.findOwner(randomUUID())).resolves.toBeNull();

        await expect(references.remove(first, f.event.id, f.g2.id)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(references.remove(first, f.event.id, f.g.id)).resolves.toEqual({
          outcome: 'removed',
          photoKey: key(f.g.id, f.event.id, first),
        });
        await expect(references.countKept(f.event.id, f.g.id)).resolves.toBe(4);
        // A delete sends no reference_process message.
        expect(await messagesFor(owner, ids)).toBe(0);
      });

      it('sets an avatar only in the caller’s own folder, and answers false with no profile', async () => {
        const [a, b] = await Promise.all([
          createNamedUser('Avatar Owner'),
          createNamedUser('Avatar Other'),
        ]);
        const mine = avatarKey(a.id, randomUUID());
        await expect(setAvatar(a.id, mine)).resolves.toBe(true);
        await expect(setAvatar(a.id, avatarKey(b.id, randomUUID()))).rejects.toMatchObject({
          code: '23514',
        });
        const [row] = await owner`select avatar_key from public.profile where user_id = ${a.id}`;
        expect(row).toEqual({ avatar_key: mine });
        await expect(setAvatar(randomUUID(), mine)).resolves.toBe(false);
        // Setting an avatar makes no subject and queues no job (D-141).
        const subjects = await owner`select id from public.subject where user_id = ${a.id}`;
        expect(subjects).toEqual([]);
      });
    });

    // S-23's reads of matched faces, all through face_hidden (D-46, D-176, spec §4.11.3). The
    // subject has Do Not Publish on in one event and off in another. face rows are written here as
    // the worker writes them from S-21 on, since nothing matches before S-26 (D-176).
    describe('S-23 face_hidden, the person and cluster filters, list_people and list_photo_faces (D-46, D-176)', () => {
      const subEvents = createSubEventStore(db);
      const albumStore = createAlbumStore(db);
      const faceStore = createFaceStore(db);
      const IdRow = z.object({ id: z.uuid() });

      // One subject per user, in one statement, in the order given.
      async function subjectsOf(userIds: string[]): Promise<string[]> {
        const rows = await owner`
          insert into public.subject (user_id)
          select u.id from unnest(${userIds}::uuid[]) with ordinality as u(id, n)
          order by u.n
          returning id, user_id`;
        const byUser = new Map(
          z
            .array(z.object({ id: z.uuid(), user_id: z.uuid() }))
            .parse(rows)
            .map((r) => [r.user_id, r.id]),
        );
        return userIds.map((u) => byUser.get(u)!);
      }

      async function setDnp(eventId: string, userId: string): Promise<void> {
        const result = await admin
          .from('membership')
          .update({ dnp_activated_at: new Date().toISOString() })
          .eq('event_id', eventId)
          .eq('user_id', userId);
        expect(result.error).toBeNull();
      }

      async function firstSubEvent(eventId: string): Promise<string> {
        const id = ((await subEvents.schedule(eventId)) ?? [])[0]?.id;
        if (id === undefined) throw new Error('no sub-event found');
        return id;
      }

      // A media row uploaded by the event's Admin: published unless told otherwise. The fixture
      // inserts every row in one call, because the dev project is a round trip away.
      function photo(
        eventId: string,
        subEventId: string,
        uploader: string,
        state: { processed?: boolean; deleted?: boolean } = {},
      ) {
        const id = randomUUID();
        const now = new Date().toISOString();
        const processed = state.processed ?? true;
        return {
          id,
          event_id: eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploader,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now,
          public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
          public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
          variant_version: processed ? 1 : 0,
          processed_at: processed ? now : null,
          deleted_at: state.deleted ? now : null,
        };
      }

      interface FaceSeed {
        mediaId: string;
        x: number;
        subjectId?: string;
        clusterId?: string;
        dnpShared?: boolean;
      }

      // Face rows as the worker writes them, in one statement: a match carries its similarity.
      async function faces(seeds: FaceSeed[]): Promise<void> {
        const rows = seeds.map((f) => ({
          media_id: f.mediaId,
          x: f.x,
          matched_subject_id: f.subjectId ?? null,
          similarity: f.subjectId === undefined ? null : 0.9,
          cluster_id: f.clusterId ?? null,
          dnp_shared: f.dnpShared ?? false,
        }));
        await owner`
          insert into public.face
            (media_id, x, y, width, height, embedding, matched_subject_id, similarity, cluster_id,
              dnp_shared)
          select r.media_id, r.x, 0.1, 0.05, 0.05,
            array_fill(0.01::real, array[512])::extensions.vector,
            r.matched_subject_id, r.similarity, r.cluster_id, r.dnp_shared
          from jsonb_to_recordset(${owner.json(rows)}) as r(
            media_id uuid, x double precision, matched_subject_id uuid,
            similarity double precision, cluster_id uuid, dnp_shared boolean)`;
      }

      // One event where the subject has Do Not Publish on, with every case the card names, and
      // another event where the same subject has it off.
      async function fixture() {
        const [a, s, g, rem, blk, out] = await Promise.all([
          createNamedUser('Faces Admin'),
          createNamedUser('Faces Subject'),
          createNamedUser('Faces Guest'),
          createNamedUser('Faces Removed'),
          createNamedUser('Faces Blocked'),
          createNamedUser('Faces Stranger'),
        ]);
        const [event, other] = await Promise.all([createdEvent(a.id), createdEvent(a.id)]);
        const members = await admin.from('membership').insert([
          { event_id: event.id, user_id: s.id, role: 'guest', status: 'active' },
          { event_id: event.id, user_id: g.id, role: 'guest', status: 'active' },
          { event_id: event.id, user_id: rem.id, role: 'guest', status: 'removed' },
          { event_id: event.id, user_id: blk.id, role: 'guest', status: 'blocked' },
          { event_id: other.id, user_id: s.id, role: 'guest', status: 'active' },
        ]);
        expect(members.error).toBeNull();
        const [[sSub, gSub, remSub, blkSub], subEventId, otherSubEventId] = await Promise.all([
          subjectsOf([s, g, rem, blk, out].map((u) => u.id)),
          firstSubEvent(event.id),
          firstSubEvent(other.id),
          setDnp(event.id, s.id),
        ]);
        const cluster = randomUUID();

        // m1: the guest at 0.1, an Unknown at 0.3, the subject at 0.5 and again at 0.7.
        // m2: the subject alone.
        // m3: the guest, the removed and the blocked member, and a face with no match and no
        // cluster.
        // m4 unprocessed and m5 deleted, each with the subject, the guest and the Unknown.
        // o1: the other event, where the subject has Do Not Publish off.
        const rows = [
          photo(event.id, subEventId, a.id),
          photo(event.id, subEventId, a.id),
          photo(event.id, subEventId, a.id),
          photo(event.id, subEventId, a.id, { processed: false }),
          photo(event.id, subEventId, a.id, { deleted: true }),
          photo(other.id, otherSubEventId, a.id),
        ];
        const media = await admin.from('media').insert(rows);
        expect(media.error).toBeNull();
        const [m1, m2, m3, m4, m5, o1] = rows.map((r) => r.id) as [
          string,
          string,
          string,
          string,
          string,
          string,
        ];
        await faces([
          { mediaId: m1, x: 0.5, subjectId: sSub },
          { mediaId: m1, x: 0.1, subjectId: gSub },
          { mediaId: m1, x: 0.3, clusterId: cluster },
          { mediaId: m1, x: 0.7, subjectId: sSub },
          { mediaId: m2, x: 0.4, subjectId: sSub },
          { mediaId: m3, x: 0.6, subjectId: gSub },
          { mediaId: m3, x: 0.2, subjectId: remSub },
          { mediaId: m3, x: 0.4, subjectId: blkSub },
          { mediaId: m3, x: 0.05 },
          ...[m4, m5].flatMap((m) => [
            { mediaId: m, x: 0.1, subjectId: sSub },
            { mediaId: m, x: 0.3, subjectId: gSub },
            { mediaId: m, x: 0.5, clusterId: cluster },
          ]),
          { mediaId: o1, x: 0.2, subjectId: sSub },
        ]);

        return {
          a,
          s,
          g,
          rem,
          blk,
          out,
          event,
          other,
          subEventId,
          cluster,
          m1,
          m2,
          m3,
          m4,
          m5,
          o1,
        };
      }

      const ids = (page: { media: { id: string }[] }) => page.media.map((m) => m.id).sort();
      const person = (userId: string, fullName: string) => ({ kind: 'person', userId, fullName });

      it("returns the subject their own photos, and everyone else the page a stranger's id gets", async () => {
        const f = await fixture();
        const query = (viewerId: string, personId: string, extra = {}) =>
          albumStore.query(f.event.id, { viewerId, personId, limit: 50, ...extra });

        // Find My Photos: the subject's published photos only (D-46).
        const mine = await query(f.s.id, f.s.id);
        expect(ids(mine)).toEqual([f.m1, f.m2].sort());
        expect(mine.sectionCounts).toEqual([{ subEventId: f.subEventId, count: 2 }]);

        // The Admin and another Guest: identical to a stranger with a subject and no face, and to
        // an id that names nobody, so the answer never says who turned Do Not Publish on (D-176).
        for (const viewer of [f.a.id, f.g.id]) {
          const hidden = await query(viewer, f.s.id);
          expect(hidden).toEqual({ media: [], sectionCounts: [] });
          expect(await query(viewer, f.out.id)).toEqual(hidden);
          expect(await query(viewer, randomUUID())).toEqual(hidden);
          expect(
            await query(viewer, f.s.id, { subEventId: f.subEventId, uploaderId: f.a.id }),
          ).toEqual(hidden);
        }

        // A person nobody hides is found by every viewer, stacked with the uploader filter.
        for (const viewer of [f.a.id, f.g.id, f.s.id]) {
          expect(ids(await query(viewer, f.g.id, { uploaderId: f.a.id }))).toEqual(
            [f.m1, f.m3].sort(),
          );
        }
        // A removed member's photos stay findable by person, as by uploader (D-148).
        expect(ids(await query(f.a.id, f.rem.id))).toEqual([f.m3]);

        // The rule is per event: in the other event the subject has it off, so the Admin finds
        // them, and the subject's photos there never leak into this event.
        const elsewhere = await albumStore.query(f.other.id, {
          viewerId: f.a.id,
          personId: f.s.id,
          limit: 50,
        });
        expect(ids(elsewhere)).toEqual([f.o1]);
      }, 120_000);

      it('keeps a former member with Do Not Publish on hidden from everyone but themselves (D-175, D-176)', async () => {
        const f = await fixture();
        await Promise.all([setDnp(f.event.id, f.rem.id), setDnp(f.event.id, f.blk.id)]);

        for (const former of [f.rem, f.blk]) {
          const find = (viewerId: string) =>
            albumStore.query(f.event.id, { viewerId, personId: former.id, limit: 50 });
          // The page an id that names nobody gets, for the Admin and for a Guest.
          for (const viewer of [f.a.id, f.g.id]) {
            expect(await find(viewer)).toEqual({ media: [], sectionCounts: [] });
          }
          expect(ids(await find(former.id))).toEqual([f.m3]);

          const [subject] = await owner`
            select public.face_hidden(s.id, ${f.event.id}, ${f.g.id}) as from_guest,
              public.face_hidden(s.id, ${f.event.id}, null) as from_nobody,
              public.face_hidden(s.id, ${f.event.id}, ${former.id}) as from_self
            from public.subject s where s.user_id = ${former.id}`;
          expect(subject).toEqual({ from_guest: true, from_nobody: true, from_self: false });
        }
      }, 120_000);

      it('names the subject in the strip to the subject only, left to right, each identity once, and restricts Unknown clusters to the Admin (D-176, D-213)', async () => {
        const f = await fixture();
        const unknown = { kind: 'unknown', clusterId: f.cluster };
        const guest = person(f.g.id, 'Faces Guest');

        // Guests (including the subject) never receive Unknown clusters (D-213).
        expect(await faceStore.photoFaces(f.event.id, f.m1, f.s.id)).toEqual([
          guest,
          person(f.s.id, 'Faces Subject'),
        ]);
        expect(await faceStore.photoFaces(f.event.id, f.m1, f.g.id)).toEqual([guest]);
        expect(await faceStore.photoFaces(f.event.id, f.m1, f.a.id)).toEqual([guest, unknown]);
        for (const viewer of [f.a.id, f.g.id]) {
          expect(await faceStore.photoFaces(f.event.id, f.m2, viewer)).toEqual([]);
        }

        // m3: the removed and the blocked member, and the face with neither a match nor a cluster,
        // are left off for every viewer, the Admin included (D-176).
        for (const viewer of [f.a.id, f.g.id, f.s.id]) {
          expect(await faceStore.photoFaces(f.event.id, f.m3, viewer)).toEqual([guest]);
        }

        // In the other event Do Not Publish is off, so the Admin sees the subject named.
        expect(await faceStore.photoFaces(f.other.id, f.o1, f.a.id)).toEqual([
          person(f.s.id, 'Faces Subject'),
        ]);
      }, 120_000);

      it('answers null for a photo that is not a published, undeleted photo of this event', async () => {
        const f = await fixture();
        for (const mediaId of [f.m4, f.m5, f.o1, randomUUID()]) {
          for (const viewer of [f.a.id, f.s.id]) {
            await expect(faceStore.photoFaces(f.event.id, mediaId, viewer)).resolves.toBeNull();
          }
        }
        // This event's photo asked for under the other event is null too.
        await expect(faceStore.photoFaces(f.other.id, f.m1, f.a.id)).resolves.toBeNull();
      }, 120_000);

      it('lists the subject in People to the subject only, and never a removed or blocked member', async () => {
        const f = await fixture();
        const guest = {
          userId: f.g.id,
          fullName: 'Faces Guest',
          photoCount: 2,
          avatarKey: null,
          dnpActive: false,
        };
        const subject = {
          userId: f.s.id,
          fullName: 'Faces Subject',
          photoCount: 2,
          avatarKey: null,
          dnpActive: true,
        };

        // Both have two published photos; the tie sorts by name.
        expect(await faceStore.people(f.event.id, f.s.id)).toEqual([guest, subject]);
        for (const viewer of [f.a.id, f.g.id]) {
          expect(await faceStore.people(f.event.id, viewer)).toEqual([guest]);
        }
        expect(await faceStore.people(f.other.id, f.a.id)).toEqual([
          { ...subject, photoCount: 1, dnpActive: false },
        ]);
      }, 120_000);

      it('finds an Unknown cluster only in published photos for the Admin, never for Guests and never through a matched face (D-213)', async () => {
        const f = await fixture();
        const adminPage = await albumStore.query(f.event.id, {
          viewerId: f.a.id,
          clusterId: f.cluster,
          limit: 50,
        });
        expect(ids(adminPage)).toEqual([f.m1]);
        expect(
          await albumStore.query(f.event.id, {
            viewerId: f.a.id,
            clusterId: randomUUID(),
            limit: 50,
          }),
        ).toEqual({ media: [], sectionCounts: [] });

        // Guests cannot filter by Unknown clusters (spec-product-02, D-213).
        for (const viewer of [f.g.id, f.s.id]) {
          const guestPage = await albumStore.query(f.event.id, {
            viewerId: viewer,
            clusterId: f.cluster,
            limit: 50,
          });
          expect(guestPage).toEqual({ media: [], sectionCounts: [] });
        }
        // A matched face cannot carry a cluster, so a cluster never leads to a named person.
        const sSub = IdRow.parse(
          (await owner`select id from public.subject where user_id = ${f.s.id}`)[0],
        ).id;
        await expect(
          faces([{ mediaId: f.m2, x: 0.8, subjectId: sSub, clusterId: f.cluster }]),
        ).rejects.toMatchObject({ code: '23514', constraint_name: 'face_cluster_check' });
        // Both filters at once is refused in the database too, not only by the contract.
        await expect(
          albumStore.query(f.event.id, {
            viewerId: f.a.id,
            personId: f.g.id,
            clusterId: f.cluster,
            limit: 50,
          }),
        ).rejects.toMatchObject({ code: '22023' });
      }, 120_000);

      it('hides dnp_shared faces in list_album, list_people and list_photo_faces for every viewer without surfacing them as Unknown (D-212)', async () => {
        const f = await fixture();
        const sharedOnly = photo(f.event.id, f.subEventId, f.a.id);
        const sharedClusterPhoto = photo(f.event.id, f.subEventId, f.a.id);
        const inserted = await admin.from('media').insert([sharedOnly, sharedClusterPhoto]);
        expect(inserted.error).toBeNull();
        const sSub = IdRow.parse(
          (await owner`select id from public.subject where user_id = ${f.s.id}`)[0],
        ).id;
        const sharedCluster = randomUUID();
        await faces([
          { mediaId: sharedOnly.id, x: 0.25, subjectId: sSub, dnpShared: true },
          { mediaId: sharedClusterPhoto.id, x: 0.5, clusterId: sharedCluster, dnpShared: true },
        ]);

        // Even the matched DNP subject cannot find the shared-only photo via Find My Photos,
        // People count excludes it, and Recognized Faces never lists it as person or Unknown.
        for (const viewer of [f.s.id, f.a.id, f.g.id]) {
          const byPerson = await albumStore.query(f.event.id, {
            viewerId: viewer,
            personId: f.s.id,
            limit: 50,
          });
          expect(ids(byPerson)).not.toContain(sharedOnly.id);
          if (viewer === f.s.id) {
            expect(ids(byPerson)).toEqual([f.m1, f.m2].sort());
            expect(byPerson.sectionCounts).toEqual([{ subEventId: f.subEventId, count: 2 }]);
          }

          const byCluster = await albumStore.query(f.event.id, {
            viewerId: viewer,
            clusterId: sharedCluster,
            limit: 50,
          });
          expect(byCluster).toEqual({ media: [], sectionCounts: [] });

          expect(await faceStore.photoFaces(f.event.id, sharedOnly.id, viewer)).toEqual([]);
          expect(await faceStore.photoFaces(f.event.id, sharedClusterPhoto.id, viewer)).toEqual([]);
        }

        const peopleForSelf = await faceStore.people(f.event.id, f.s.id);
        expect(peopleForSelf.find((p) => p.userId === f.s.id)?.photoCount).toBe(2);
      }, 120_000);

      it('keeps the new functions from the publishable key and signed-in clients', async () => {
        const f = await fixture();
        for (const client of [anon, await signedInClient(f.s)]) {
          const calls = [
            client.rpc('face_hidden', {
              p_subject_id: randomUUID(),
              p_event_id: f.event.id,
              p_viewer_id: f.s.id,
            }),
            client.rpc('list_people', { p_event_id: f.event.id, p_viewer_id: f.s.id }),
            client.rpc('list_photo_faces', {
              p_event_id: f.event.id,
              p_media_id: f.m1,
              p_viewer_id: f.s.id,
            }),
            client.rpc('list_album', {
              p_event_id: f.event.id,
              p_viewer_id: f.s.id,
              p_person_id: f.s.id,
            }),
          ];
          for (const result of await Promise.all(calls)) {
            expect(result.error).not.toBeNull();
          }
        }
      }, 120_000);
    });

    describe('S-31: the event policy, Realtime on event, the album state and consent', () => {
      const subEvents = createSubEventStore(db);
      const media = createMediaStore(db);
      const consent = createConsentStore(db);
      const findProfile = createFindProfile(db);
      const hash = () => randomBytes(32).toString('hex');

      async function firstSubEvent(eventId: string): Promise<string> {
        const found = ((await subEvents.schedule(eventId)) ?? [])[0];
        if (found === undefined) throw new Error('no sub-event found');
        return found.id;
      }

      // One media row by `uploader`, finished unless `uploaded` is false.
      async function seedMedia(
        eventId: string,
        subEventId: string,
        uploader: string,
        role: string,
        { uploaded = true, deleted = false } = {},
      ) {
        const id = randomUUID();
        const now = new Date().toISOString();
        const result = await admin.from('media').insert({
          id,
          event_id: eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploader,
          uploader_role_at_upload: role,
          captured_at: now,
          content_hash: hash(),
          size_bytes: uploaded ? 100 : null,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: uploaded ? now : null,
          processed_at: null,
          deleted_at: deleted ? now : null,
        });
        expect(result.error).toBeNull();
      }

      async function eventColumns(eventId: string) {
        const row = await admin.from('event').select('name, album_open').eq('id', eventId).single();
        expect(row.error).toBeNull();
        return row.data;
      }

      async function setEventColumns(eventId: string, fields: Record<string, unknown>) {
        const result = await admin.from('event').update(fields).eq('id', eventId);
        expect(result.error).toBeNull();
      }

      // The ids of the event rows this client can read.
      async function visibleEvents(client: SqlClient) {
        const read = await client.from('event').select('id');
        expect(read.error).toBeNull();
        return z
          .array(z.object({ id: z.uuid() }))
          .parse(read.data)
          .map((row) => row.id);
      }

      // A Realtime subscription to UPDATEs on one event's row, as `user`, signed in on the client
      // that subscribes, as the app opens one per open event. Every row it hears is kept in
      // `received`.
      const listen = async (user: { email: string; password: string }, eventId: string) => {
        const client = createServerClient(project.url, project.publishableKey);
        const session = await client.auth.signInWithPassword({
          email: user.email,
          password: user.password,
        });
        expect(session.error).toBeNull();
        await client.realtime.setAuth(session.data.session?.access_token ?? null);
        const received: Record<string, unknown>[] = [];
        const channel = client
          .channel(`event-${eventId}-${randomUUID()}`)
          .on(
            'postgres_changes',
            { event: 'UPDATE', schema: 'public', table: 'event', filter: `id=eq.${eventId}` },
            (payload) => {
              received.push(payload.new);
            },
          );
        await new Promise<void>((resolve, reject) => {
          channel.subscribe((status, error) => {
            if (status === REALTIME_SUBSCRIBE_STATES.SUBSCRIBED) resolve();
            if (
              status === REALTIME_SUBSCRIBE_STATES.CHANNEL_ERROR ||
              status === REALTIME_SUBSCRIBE_STATES.TIMED_OUT
            ) {
              reject(error ?? new Error(`Realtime subscription ${status}`));
            }
          });
        });
        return {
          received,
          async close() {
            await client.removeAllChannels();
            await client.realtime.disconnect();
          },
        };
      };

      async function waitFor(condition: () => boolean, ms: number) {
        const until = Date.now() + ms;
        while (!condition() && Date.now() < until) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      it('shows an event row to its active members only, deleted or not, and lets no client write it', async () => {
        const [a, g, p, pen, blk, rem, out, b] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Photographer'),
          createNamedUser('Pending'),
          createNamedUser('Blocked'),
          createNamedUser('Removed'),
          createNamedUser('Outsider'),
          createNamedUser('Other Admin'),
        ]);
        const event = await createdEvent(a.id);
        // g and p are active here too, so each reads exactly the events they belong to.
        const other = await createdEvent(b.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, pen.id, 'guest', 'pending');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'photographer', 'removed');
        await addMember(other.id, rem.id, 'guest', 'active');

        const ca = await signedInClient(a);
        const cg = await signedInClient(g);
        const cp = await signedInClient(p);
        const cpen = await signedInClient(pen);
        const cblk = await signedInClient(blk);
        const crem = await signedInClient(rem);
        const cout = await signedInClient(out);
        for (const client of [ca, cg, cp]) {
          await expect(visibleEvents(client)).resolves.toEqual([event.id]);
        }
        for (const client of [cpen, cblk, cout]) {
          await expect(visibleEvents(client)).resolves.toEqual([]);
        }
        // Removed here and active in another event: that event's row and not this one.
        await expect(visibleEvents(crem)).resolves.toEqual([other.id]);
        await expect(visibleEvents(anon)).resolves.toEqual([]);

        // The policy grants reads only. Not even the Admin writes the row; the album write goes
        // through the API (root invariant 14).
        for (const client of [ca, cg]) {
          await client
            .from('event')
            .update({ album_open: true, name: 'Changed' })
            .eq('id', event.id);
          await client.from('event').delete().eq('id', event.id);
          const insert = await client.from('event').insert({ name: 'Mine', type: 'wedding' });
          expect(insert.error).not.toBeNull();
        }
        await expect(eventColumns(event.id)).resolves.toEqual({
          name: 'RLS Test Wedding',
          album_open: false,
        });

        // A soft-deleted event still reaches its active members, so an open phone hears of the
        // deletion and refetches into the 14-day deleted state for Guests/Admin, or 404 from day 15
        // (D-161, D-185).
        const deletedAt = new Date().toISOString();
        await setEventColumns(event.id, { deleted_at: deletedAt });
        await expect(visibleEvents(cg)).resolves.toEqual([event.id]);
        await expect(visibleEvents(cout)).resolves.toEqual([]);
        await expect(store.findForCaller(event.id, g.id)).resolves.toMatchObject({
          deleted: true,
          event: expect.objectContaining({ id: event.id, deletedAt }),
        });
        await setEventColumns(event.id, { deleted_at: daysAgo(14, HOUR) });
        await expect(visibleEvents(cg)).resolves.toEqual([event.id]);
        await expect(store.findForCaller(event.id, g.id)).resolves.toMatchObject({
          deleted: true,
          event: null,
        });
      });

      itNeedsRealtime(
        'delivers an album change to an active member through Realtime, and nothing to an outsider or a removed member',
        async () => {
          const [a, g, rem, out] = await Promise.all([
            createNamedUser('Admin'),
            createNamedUser('Guest'),
            createNamedUser('Removed'),
            createNamedUser('Outsider'),
          ]);
          const event = await createdEvent(a.id);
          await addMember(event.id, g.id, 'guest', 'active');
          await addMember(event.id, rem.id, 'guest', 'removed');

          const listeners = await Promise.all([g, rem, out].map((user) => listen(user, event.id)));
          const [member, removed, outsider] = listeners as [
            (typeof listeners)[number],
            (typeof listeners)[number],
            (typeof listeners)[number],
          ];
          try {
            // A change made just after the subscription answers can still be missed while Realtime
            // registers it, so the album is toggled until the member hears one, five times at most.
            let open = false;
            for (let attempt = 0; attempt < 5 && member.received.length === 0; attempt += 1) {
              open = !open;
              await expect(store.setAlbum(event.id, open)).resolves.toEqual({
                albumOpen: open,
                changed: true,
              });
              await waitFor(() => member.received.length > 0, 4_000);
            }
            expect(member.received[0]).toMatchObject({ id: event.id });
            expect(typeof member.received[0]?.album_open).toBe('boolean');
            // Time for a delivery to the other two, if the policy let one through, to arrive.
            await new Promise((resolve) => setTimeout(resolve, 4_000));
            expect(removed.received).toEqual([]);
            expect(outsider.received).toEqual([]);
          } finally {
            await Promise.all(listeners.map((listener) => listener.close()));
          }
        },
        90_000,
      );

      it('counts finished uploads and names each active Photographer with none, through album_status', async () => {
        const [a, g, b, p1, p2, p3, p4, pending, removed] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Other Admin'),
          createNamedUser('Zara Lens'),
          createNamedUser('bilal studio'),
          createNamedUser('Asad Photos'),
          createNamedUser('Kamran Clicks'),
          createNamedUser('Pending Photographer'),
          createNamedUser('Removed Photographer'),
        ]);
        const event = await createdEvent(a.id);
        const subEventId = await firstSubEvent(event.id);
        await addMember(event.id, g.id, 'guest', 'active');
        for (const p of [p1, p2, p3, p4]) {
          await addMember(event.id, p.id, 'photographer', 'active');
        }
        await addMember(event.id, pending.id, 'photographer', 'pending');
        await addMember(event.id, removed.id, 'photographer', 'removed');

        // Finished: the Admin's, the Guest's and p1's. The rest do not count: an unfinished row, a
        // soft-deleted one, and p2's finished upload to another event.
        await seedMedia(event.id, subEventId, a.id, 'admin');
        await seedMedia(event.id, subEventId, g.id, 'guest');
        await seedMedia(event.id, subEventId, p1.id, 'photographer');
        await seedMedia(event.id, subEventId, g.id, 'guest', { uploaded: false });
        await seedMedia(event.id, subEventId, g.id, 'guest', { deleted: true });
        await seedMedia(event.id, subEventId, p3.id, 'photographer', { uploaded: false });
        await seedMedia(event.id, subEventId, p4.id, 'photographer', { deleted: true });
        const other = await createdEvent(b.id);
        await addMember(other.id, p2.id, 'photographer', 'active');
        await seedMedia(other.id, await firstSubEvent(other.id), p2.id, 'photographer');

        // Sorted by name, ignoring case. The pending and removed Photographers are not active.
        const expected = {
          albumOpen: false,
          uploadCount: 3,
          photographersWithoutUploads: ['Asad Photos', 'bilal studio', 'Kamran Clicks'],
        };
        await expect(store.albumStatus(event.id)).resolves.toEqual(expected);
        await expect(getAlbumStatus(store, a.id, event.id)).resolves.toEqual(expected);
        await expect(getAlbumStatus(store, g.id, event.id)).rejects.toMatchObject({
          code: 'wrong_role',
        });
        await expect(getAlbumStatus(store, b.id, event.id)).rejects.toMatchObject({
          code: 'not_member',
        });

        await setEventColumns(event.id, { archived_at: new Date().toISOString() });
        await expect(store.albumStatus(event.id)).resolves.toEqual(expected);
        await setEventColumns(event.id, { deleted_at: new Date().toISOString() });
        await expect(store.albumStatus(event.id)).resolves.toBeNull();
        await expect(store.albumStatus(randomUUID())).resolves.toBeNull();
      });

      it('opens and closes the album with one write that every read then carries, and refuses a deleted event', async () => {
        const [a, g, p, pending] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Photographer'),
          createNamedUser('Pending'),
        ]);
        const body = request();
        const event = await createdEvent(a.id, body);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'pending');
        await addMember(event.id, pending.id, 'guest', 'pending');

        // A Guest is refused before the write.
        await expect(
          setAlbumOpen(store, silentNotifier, g.id, event.id, { open: true }),
        ).rejects.toMatchObject({
          code: 'wrong_role',
        });
        await expect(
          setAlbumOpen(store, silentNotifier, pending.id, event.id, { open: true }),
        ).rejects.toMatchObject({ code: 'not_member' });
        await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: false });

        await expect(
          setAlbumOpen(store, silentNotifier, a.id, event.id, { open: true }),
        ).resolves.toEqual({
          albumOpen: true,
        });
        await expect(store.findAccess(event.id, g.id)).resolves.toMatchObject({ albumOpen: true });
        expect((await store.findForCaller(event.id, g.id))?.event?.albumOpen).toBe(true);
        expect((await store.listForMember(g.id)).map((e) => e.albumOpen)).toEqual([true]);
        // get_my_event withholds it, with the event's other columns, from a caller not active.
        expect((await store.findForCaller(event.id, pending.id))?.event).toBeNull();
        // A repeated create answers the state at the repeat.
        await expect(store.create(a.id, body)).resolves.toEqual({
          outcome: 'repeated',
          event: { ...event, albumOpen: true },
        });

        // A repeat sets the same state again and reports no change, so it pushes nothing, and the
        // last of two writes stays (D-142, D-185).
        await expect(store.setAlbum(event.id, true)).resolves.toEqual({
          albumOpen: true,
          changed: false,
        });
        await expect(store.setAlbum(event.id, false)).resolves.toEqual({
          albumOpen: false,
          changed: true,
        });
        await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: false });

        // An archived event takes it. A deleted one is refused and keeps its state.
        await setEventColumns(event.id, { archived_at: new Date().toISOString() });
        await expect(store.setAlbum(event.id, true)).resolves.toEqual({
          albumOpen: true,
          changed: true,
        });
        await setEventColumns(event.id, { deleted_at: new Date().toISOString() });
        await expect(store.setAlbum(event.id, false)).resolves.toBeNull();
        await expect(eventColumns(event.id)).resolves.toMatchObject({ album_open: true });
        await expect(store.setAlbum(randomUUID(), true)).resolves.toBeNull();
      });

      it('refuses every role at pre-flight while the album is closed, a resume included', async () => {
        const [a, g, p] = await Promise.all([
          createNamedUser('Admin'),
          createNamedUser('Guest'),
          createNamedUser('Photographer'),
        ]);
        const event = await createdEvent(a.id);
        const subEventId = await firstSubEvent(event.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        const deps = {
          events: store,
          media,
          logger: silent,
          presignPut: () => Promise.resolve('https://uploads.invalid/signed'),
          objectSize: () => Promise.resolve(null),
          deleteObject: () => Promise.resolve(),
        };
        const count = async () => {
          const result = await admin
            .from('media')
            .select('id', { count: 'exact', head: true })
            .eq('event_id', event.id);
          expect(result.error).toBeNull();
          return result.count;
        };

        for (const user of [a, g, p]) {
          await expect(
            preflightUpload(deps, user.id, event.id, { contentHash: hash(), subEventId }),
          ).rejects.toMatchObject({ code: 'album_closed', status: 409 });
        }
        await expect(count()).resolves.toBe(0);

        // The Photographer starts a row while the album is open, and the album closes before the
        // files reach R2. The retry is refused, and the unfinished row waits for the album.
        await store.setAlbum(event.id, true);
        const contentHash = hash();
        const first = await preflightUpload(deps, p.id, event.id, { contentHash, subEventId });
        expect(first.created).toBe(true);
        await store.setAlbum(event.id, false);
        await expect(
          preflightUpload(deps, p.id, event.id, { contentHash, subEventId }),
        ).rejects.toMatchObject({ code: 'album_closed', status: 409 });
        await store.setAlbum(event.id, true);
        await expect(
          preflightUpload(deps, p.id, event.id, { contentHash, subEventId }),
        ).resolves.toMatchObject({ created: false, upload: { mediaId: first.upload.mediaId } });
        await expect(count()).resolves.toBe(1);
      });

      it('records consent once per version for the caller only, and shows clients none of it', async () => {
        const [a, b] = await Promise.all([createNamedUser('Ayesha'), createNamedUser('Bilal')]);
        const presignGet = () => Promise.resolve('https://unused.invalid/signed');

        await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);
        await expect(
          acceptConsent(consent, a.id, { policyVersion: PRIVACY_POLICY_VERSION }),
        ).resolves.toEqual({ created: true, response: { policyVersion: PRIVACY_POLICY_VERSION } });
        const firstRow = await admin.from('consent').select('*').eq('user_id', a.id);
        expect(firstRow.error).toBeNull();
        expect(firstRow.data).toEqual([
          {
            user_id: a.id,
            policy_version: PRIVACY_POLICY_VERSION,
            accepted_at: expect.any(String),
          },
        ]);
        // A repeat keeps the one row and its first time.
        await expect(consent.accept(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe('repeated');
        const again = await admin.from('consent').select('*').eq('user_id', a.id);
        expect(again.data).toEqual(firstRow.data);

        await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe(true);
        await expect(consent.accepted(a.id, PRIVACY_POLICY_VERSION + 1)).resolves.toBe(false);
        // A's row never clears B's.
        await expect(consent.accepted(b.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);
        await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
          consentRequired: false,
        });
        await expect(getOwnProfile(findProfile, consent, presignGet, b.id)).resolves.toMatchObject({
          consentRequired: true,
        });

        // RLS is on with no policy: a client reads nothing and writes nothing, A included.
        for (const client of [anon, await signedInClient(a), await signedInClient(b)]) {
          const read = await client.from('consent').select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          const insert = await client
            .from('consent')
            .insert({ user_id: b.id, policy_version: PRIVACY_POLICY_VERSION });
          expect(insert.error).not.toBeNull();
          await client.from('consent').delete().eq('user_id', a.id);
          await client.from('consent').update({ policy_version: 7 }).eq('user_id', a.id);
        }
        await expect(admin.from('consent').select('*').eq('user_id', a.id)).resolves.toMatchObject({
          data: firstRow.data,
        });
        await expect(consent.accepted(b.id, PRIVACY_POLICY_VERSION)).resolves.toBe(false);

        const zero = await admin.from('consent').insert({ user_id: b.id, policy_version: 0 });
        expect(zero.error?.code).toBe('23514');

        // An account deleted since its token was issued: its rows go with it, and a late accept
        // answers no_account, which the endpoint turns into 401.
        const deleted = await admin.auth.admin.deleteUser(a.id);
        expect(deleted.error).toBeNull();
        const gone = await admin.from('consent').select('user_id').eq('user_id', a.id);
        expect(gone.data).toEqual([]);
        await expect(consent.accept(a.id, PRIVACY_POLICY_VERSION)).resolves.toBe('no_account');
      });

      it("moves a push token to the caller, deletes only the caller's own, and shows clients none of it", async () => {
        const [a, b] = await Promise.all([createNamedUser('Ayesha'), createNamedUser('Bilal')]);
        const tokens = createPushTokenStore(db);
        const phone = `ExponentPushToken[${randomUUID()}]`;
        const rowOf = async () =>
          (await admin.from('push_token').select('user_id').eq('expo_push_token', phone)).data;

        await expect(registerPushToken(tokens, a.id, { token: phone })).resolves.toEqual({
          updatedAt: expect.any(String),
        });
        await expect(rowOf()).resolves.toEqual([{ user_id: a.id }]);
        // B signs in on the same phone: the row moves to B, and the answer names nobody.
        await expect(registerPushToken(tokens, b.id, { token: phone })).resolves.toEqual({
          updatedAt: expect.any(String),
        });
        await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);
        // A's late sign-out deletes nothing of B's.
        await expect(deletePushToken(tokens, a.id, { token: phone })).resolves.toEqual({
          deleted: false,
        });
        await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);

        // RLS is on with no policy: a client reads nothing and writes nothing, the holder included.
        for (const client of [anon, await signedInClient(a), await signedInClient(b)]) {
          const read = await client.from('push_token').select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          const insert = await client
            .from('push_token')
            .insert({ expo_push_token: `ExpoPushToken[${randomUUID()}]`, user_id: a.id });
          expect(insert.error).not.toBeNull();
          await client.from('push_token').update({ user_id: a.id }).eq('expo_push_token', phone);
          await client.from('push_token').delete().eq('expo_push_token', phone);
        }
        await expect(rowOf()).resolves.toEqual([{ user_id: b.id }]);

        // The table refuses what ExpoPushToken refuses.
        const bad = await admin
          .from('push_token')
          .insert({ expo_push_token: 'fcm:1', user_id: a.id });
        expect(bad.error?.code).toBe('23514');

        await expect(deletePushToken(tokens, b.id, { token: phone })).resolves.toEqual({
          deleted: true,
        });
        await expect(rowOf()).resolves.toEqual([]);
        // An account deleted since its token was issued cannot register, and its tokens go with it.
        await registerPushToken(tokens, a.id, { token: phone });
        expect((await admin.auth.admin.deleteUser(a.id)).error).toBeNull();
        await expect(rowOf()).resolves.toEqual([]);
        await expect(registerPushToken(tokens, a.id, { token: phone })).rejects.toMatchObject({
          code: 'no_session',
        });
      });

      it('sends no event push to a phone whose owner was removed or blocked, or is still pending', async () => {
        const [a, g, blk, rem, pen] = await Promise.all([
          createNamedUser('Push Admin'),
          createNamedUser('Push Guest'),
          createNamedUser('Push Blocked'),
          createNamedUser('Push Removed'),
          createNamedUser('Push Pending'),
        ]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'guest', 'removed');
        await addMember(event.id, pen.id, 'guest', 'pending');
        const tokens = createPushTokenStore(db);
        for (const user of [a, g, blk, rem, pen]) {
          await registerPushToken(tokens, user.id, { token: `ExponentPushToken[${randomUUID()}]` });
        }
        const push = createPushStore(db);
        // Every one of them has a phone the API could reach.
        await expect(push.recipients([a, g, blk, rem, pen].map((u) => u.id))).resolves.toHaveLength(
          5,
        );
        const members = await push.activeMembers(event.id);
        expect(members.map((r) => r.userId).sort()).toEqual([a.id, g.id].sort());
      });

      it('computes dot timestamps per role, advances last_viewed_at forward only, and serves push lookups (D-186)', async () => {
        const [a, g, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('Dot Admin'),
          createNamedUser('Dot Guest'),
          createNamedUser('Dot Photographer'),
          createNamedUser('Dot Pending'),
          createNamedUser('Dot Blocked'),
          createNamedUser('Dot Removed'),
          createNamedUser('Dot Outsider'),
        ]);
        const event = await createdEvent(
          a.id,
          request({ name: 'Dot Wedding', approvalMode: 'manual' }),
        );
        const other = await createdEvent(out.id, request({ name: 'Other Wedding' }));
        await Promise.all([
          addMember(event.id, g.id, 'guest', 'active'),
          addMember(event.id, p.id, 'photographer', 'active'),
          addMember(event.id, blk.id, 'guest', 'blocked'),
          addMember(event.id, rem.id, 'guest', 'removed'),
        ]);
        const subId = await firstSubEvent(event.id);
        const pushStore = createPushStore(db);
        const tokens = createPushTokenStore(db);

        const tPhotoPhotographer = '2026-12-10T11:00:00.000Z';
        const tPhotoGuest = '2026-12-10T12:00:00.000Z';
        const tDeletedPhoto = '2026-12-10T14:00:00.000Z';
        const insertMedia = async (
          uploaderId: string,
          role: 'guest' | 'photographer',
          processedAt: string | null,
          deletedAt: string | null = null,
        ) => {
          const id = randomUUID();
          const res = await admin.from('media').insert({
            id,
            event_id: event.id,
            sub_event_id: subId,
            uploader_user_id: uploaderId,
            uploader_role_at_upload: role,
            captured_at: tPhotoPhotographer,
            content_hash: hash(),
            size_bytes: 100,
            upload_key: `${id}/upload.jpg`,
            upload_thumb_key: `${id}/upload_thumb.webp`,
            public_key: processedAt ? `${id}/upload.jpg` : null,
            public_thumb_key: processedAt ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
            variant_version: processedAt ? 1 : 0,
            uploaded_at: tPhotoPhotographer,
            processed_at: processedAt,
            deleted_at: deletedAt,
          });
          expect(res.error).toBeNull();
        };
        await Promise.all([
          insertMedia(p.id, 'photographer', tPhotoPhotographer),
          insertMedia(g.id, 'guest', tPhotoGuest),
          // Unprocessed and soft-deleted photos never light the dot.
          insertMedia(g.id, 'guest', null),
          insertMedia(p.id, 'photographer', tDeletedPhoto, tDeletedPhoto),
        ]);

        const pendingAt = '2026-12-10T13:00:00.000Z';
        expect(
          (
            await admin.from('membership').insert({
              event_id: event.id,
              user_id: pen.id,
              role: 'guest',
              status: 'pending',
              requested_at: pendingAt,
            })
          ).error,
        ).toBeNull();

        const dotFor = async (userId: string) =>
          (await store.listForMember(userId)).find((e) => e.id === event.id);

        // Photographer sees only own published photo; Guest sees newest published photo; Admin sees
        // the later pending request.
        await expect(dotFor(p.id)).resolves.toMatchObject({
          lastViewedAt: null,
          latestActivityAt: tPhotoPhotographer,
        });
        await expect(dotFor(g.id)).resolves.toMatchObject({
          lastViewedAt: null,
          latestActivityAt: tPhotoGuest,
        });
        await expect(dotFor(a.id)).resolves.toMatchObject({
          lastViewedAt: null,
          latestActivityAt: pendingAt,
        });

        // markEventViewed updates Admin and Guest without changing access_version, never moves back,
        // and refuses non-active callers and other events.
        const adminViewed = await markEventViewed(store, a.id, event.id);
        expect(adminViewed.lastViewedAt).toMatch(/Z$/);
        const adminRow = await admin
          .from('membership')
          .select('access_version, last_viewed_at')
          .eq('event_id', event.id)
          .eq('user_id', a.id)
          .single();
        expect(adminRow.data).toMatchObject({ access_version: 1 });
        await expect(dotFor(a.id)).resolves.toMatchObject({
          lastViewedAt: adminViewed.lastViewedAt,
        });

        const futureVisit = new Date(Date.now() + HOUR).toISOString();
        await admin
          .from('membership')
          .update({ last_viewed_at: futureVisit })
          .eq('event_id', event.id)
          .eq('user_id', g.id);
        await expect(markEventViewed(store, g.id, event.id)).resolves.toEqual({
          lastViewedAt: futureVisit,
        });

        // Clients cannot write membership.last_viewed_at directly.
        for (const client of [anon, await signedInClient(p), await signedInClient(a)]) {
          await client
            .from('membership')
            .update({ last_viewed_at: futureVisit })
            .eq('event_id', event.id)
            .eq('user_id', p.id);
        }
        await expect(dotFor(p.id)).resolves.toMatchObject({ lastViewedAt: null });

        for (const refusedId of [pen.id, blk.id, rem.id, out.id]) {
          await expect(markEventViewed(store, refusedId, event.id)).rejects.toMatchObject({
            code: 'not_member',
          });
        }
        await expect(markEventViewed(store, a.id, other.id)).rejects.toMatchObject({
          code: 'not_member',
        });

        // PushStore queries read tokens, toggles, event, full_name and invite event_id accurately.
        const adminToken = `ExponentPushToken[${randomUUID()}]`;
        const guestToken = `ExpoPushToken[${randomUUID()}]`;
        const photographerToken = `ExpoPushToken[${randomUUID()}]`;
        await registerPushToken(tokens, a.id, { token: adminToken });
        await registerPushToken(tokens, g.id, { token: guestToken });
        await registerPushToken(tokens, p.id, { token: photographerToken });
        await admin.from('profile').update({ notify_album: false }).eq('user_id', g.id);

        const liveInvite = await admin
          .from('invite')
          .select('token, shortcode')
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .is('revoked_at', null)
          .single();
        const inv = liveInvite.data as { token: string; shortcode: string };
        await expect(pushStore.eventForInvite({ token: inv.token })).resolves.toBe(event.id);
        await expect(pushStore.eventForInvite({ code: inv.shortcode })).resolves.toBe(event.id);
        await expect(pushStore.fullName(pen.id)).resolves.toBe('Dot Pending');
        await expect(pushStore.event(event.id)).resolves.toEqual({
          name: 'Dot Wedding',
          deleted: false,
        });
        await expect(pushStore.admins(event.id)).resolves.toEqual([
          { userId: a.id, token: adminToken, notifyApproval: true, notifyAlbum: true },
        ]);
        await expect(pushStore.recipients([g.id, pen.id])).resolves.toEqual([
          { userId: g.id, token: guestToken, notifyApproval: true, notifyAlbum: false },
        ]);
        const activeUserIds = (await pushStore.activeMembers(event.id)).map((r) => r.userId).sort();
        expect(activeUserIds).toEqual([a.id, g.id, p.id].sort());
        // The delete push's recipients: no Photographer (D-185).
        const withoutPhotographers = await pushStore.activeMembers(event.id, {
          photographers: false,
        });
        expect(withoutPhotographers.map((r) => r.userId).sort()).toEqual([a.id, g.id].sort());
        await pushStore.deleteTokens([adminToken, guestToken, photographerToken]);
        await expect(pushStore.recipients([a.id, g.id, p.id])).resolves.toEqual([]);
      });
    });

    describe('S-22 delete_media, photo_flag, flag_photo and media detail (D-130, D-160, D-179)', () => {
      const subEvents = createSubEventStore(db);
      const media = createMediaStore(db);
      const photoFlags = createPhotoFlagStore(db);

      class Rollback extends Error {}

      async function seedPhoto(
        eventId: string,
        subEventId: string,
        uploader: string,
        role: 'admin' | 'guest' | 'photographer',
        { uploaded = true, processed = true, contentHash = randomBytes(32).toString('hex') } = {},
      ) {
        const id = randomUUID();
        const now = new Date().toISOString();
        const result = await admin.from('media').insert({
          id,
          event_id: eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploader,
          uploader_role_at_upload: role,
          captured_at: now,
          content_hash: contentHash,
          size_bytes: uploaded ? 100 : null,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: uploaded ? now : null,
          public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
          public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
          variant_version: processed ? 1 : 0,
          processed_at: processed ? now : null,
        });
        expect(result.error).toBeNull();
        return id;
      }

      async function fixture() {
        const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('S22 Admin'),
          createNamedUser('S22 Guest'),
          createNamedUser('S22 Other Guest'),
          createNamedUser('S22 Photographer'),
          createNamedUser('S22 Pending'),
          createNamedUser('S22 Blocked'),
          createNamedUser('S22 Removed'),
          createNamedUser('S22 Outsider'),
        ]);
        const event = await createdEvent(a.id);
        await createdEvent(out.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, g2.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, pen.id, 'guest', 'pending');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'guest', 'removed');
        const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
        if (subEventId === undefined) throw new Error('no sub-event found');
        const photo = await seedPhoto(event.id, subEventId, g.id, 'guest');
        return { a, g, g2, p, pen, blk, rem, out, event, subEventId, photo };
      }

      async function deleteMessagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
        const rows = await sql`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'media_delete' and message->>'media_id' = ${mediaId}
          union all
          select msg_id from pgmq.a_jobs
          where message->>'job' = 'media_delete' and message->>'media_id' = ${mediaId}`;
        return rows.length;
      }

      async function rolledBack(body: (tx: postgres.TransactionSql) => Promise<void>) {
        try {
          await owner.begin(async (tx) => {
            await body(tx);
            throw new Rollback();
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
      }

      async function callDeleteInTx(tx: postgres.TransactionSql, mediaId: string, userId: string) {
        await tx`set local role service_role`;
        try {
          const [row] = await tx`
            select * from public.delete_media(p_media_id => ${mediaId}, p_user_id => ${userId})`;
          if (row === undefined) throw new Error('delete_media returned no row');
          return row as { outcome: string; deleted_at: string | null; message_id: number | null };
        } finally {
          await tx`reset role`;
        }
      }

      it('shows photo_flag to neither anon nor signed-in clients and blocks direct writes and RPCs', async () => {
        const f = await fixture();
        const seeded = await admin
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
        expect(seeded.error).toBeNull();

        const guest = await signedInClient(f.g);
        const adminClient = await signedInClient(f.a);
        for (const client of [anon, guest, adminClient]) {
          const read = await client.from('photo_flag').select('*');
          expect(read.error).toBeNull();
          expect(read.data).toEqual([]);
          const ins = await client
            .from('photo_flag')
            .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id });
          expect(ins.error).not.toBeNull();
          await client.from('photo_flag').update({ state: 'kept' }).eq('media_id', f.photo);
          await client.from('photo_flag').delete().eq('media_id', f.photo);
          const rpcFlag = await client.rpc('flag_photo', {
            p_media_id: f.photo,
            p_user_id: f.g2.id,
          });
          expect(rpcFlag.error).not.toBeNull();
          const rpcDel = await client.rpc('delete_media', {
            p_media_id: f.photo,
            p_user_id: f.g.id,
          });
          expect(rpcDel.error).not.toBeNull();
        }

        // Check constraint refuses invalid states, and unique constraint refuses duplicate rows.
        const badState = await admin
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id, state: 'deleted' });
        expect(badState.error?.code).toBe('23514');
        const dup = await admin
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
        expect(dup.error?.code).toBe('23505');

        const remaining = await admin.from('photo_flag').select('state').eq('media_id', f.photo);
        expect(remaining.data).toEqual([{ state: 'open' }]);
        expect(await deleteMessagesFor(owner, f.photo)).toBe(0);
      });

      it('enforces flag_photo access order, role checks, idempotency, and kept preservation', async () => {
        const f = await fixture();
        const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
          processed: false,
        });
        const deleted = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
        await admin
          .from('media')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', deleted);

        // 404 for unknown, unprocessed, deleted photo.
        for (const id of [randomUUID(), unprocessed, deleted]) {
          await expect(photoFlags.flag(id, f.g.id)).resolves.toEqual({ outcome: 'not_found' });
        }
        // 403 not_member for non-active members.
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(photoFlags.flag(f.photo, user.id)).resolves.toEqual({
            outcome: 'not_member',
          });
        }
        // 403 wrong_role for Admin and Photographer.
        for (const user of [f.a, f.p]) {
          await expect(photoFlags.flag(f.photo, user.id)).resolves.toEqual({
            outcome: 'wrong_role',
          });
        }

        // Allowed while album is closed (default on createdEvent) and while archived.
        await admin
          .from('event')
          .update({ archived_at: new Date().toISOString() })
          .eq('id', f.event.id);
        await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({ outcome: 'flagged' });
        await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'already_flagged',
        });

        // Kept flag stays kept on repeat.
        await admin
          .from('photo_flag')
          .update({ state: 'kept' })
          .eq('media_id', f.photo)
          .eq('flagged_by_user_id', f.g.id);
        await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'already_flagged',
        });
        const afterKept = await admin
          .from('photo_flag')
          .select('state')
          .eq('media_id', f.photo)
          .eq('flagged_by_user_id', f.g.id)
          .single();
        expect(afterKept.data).toEqual({ state: 'kept' });

        // Soft-deleted event answers not_found.
        await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', f.event.id);
        await expect(photoFlags.flag(f.photo, f.g2.id)).resolves.toEqual({
          outcome: 'not_found',
        });
      });

      it('enforces delete_media authorization, unfinished-row rule, single media_delete job and re-upload after delete', async () => {
        const f = await fixture();
        const contentHash = randomBytes(32).toString('hex');
        const finished = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
          contentHash,
        });
        const unfinished = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
          uploaded: false,
          processed: false,
        });

        // Rolled-back transaction checks every refusal and verifies exactly one media_delete job
        // without leaving messages for the dev worker.
        await rolledBack(async (tx) => {
          await expect(callDeleteInTx(tx, randomUUID(), f.g.id)).resolves.toMatchObject({
            outcome: 'not_found',
            message_id: null,
          });
          for (const user of [f.pen, f.blk, f.rem, f.out]) {
            await expect(callDeleteInTx(tx, finished, user.id)).resolves.toMatchObject({
              outcome: 'not_member',
              message_id: null,
            });
          }
          // Admin gets not_found on another user's unfinished row; other Guest/Photographer get not_uploader.
          await expect(callDeleteInTx(tx, unfinished, f.a.id)).resolves.toMatchObject({
            outcome: 'not_found',
            message_id: null,
          });
          await expect(callDeleteInTx(tx, finished, f.g2.id)).resolves.toMatchObject({
            outcome: 'not_uploader',
            message_id: null,
          });
          await expect(callDeleteInTx(tx, finished, f.p.id)).resolves.toMatchObject({
            outcome: 'not_uploader',
            message_id: null,
          });
          expect(await deleteMessagesFor(tx, finished)).toBe(0);

          // First delete by uploader sets deleted_at and sends exactly one media_delete message.
          const first = await callDeleteInTx(tx, finished, f.g.id);
          expect(first.outcome).toBe('deleted');
          expect(first.deleted_at).not.toBeNull();
          expect(first.message_id).not.toBeNull();
          expect(await deleteMessagesFor(tx, finished)).toBe(1);

          // Repeat by uploader and by Admin returns the same deleted_at with no second message.
          const byUploaderAgain = await callDeleteInTx(tx, finished, f.g.id);
          expect(byUploaderAgain).toEqual({
            outcome: 'deleted',
            deleted_at: first.deleted_at,
            message_id: null,
          });
          const byAdminAgain = await callDeleteInTx(tx, finished, f.a.id);
          expect(byAdminAgain).toEqual({
            outcome: 'deleted',
            deleted_at: first.deleted_at,
            message_id: null,
          });
          expect(await deleteMessagesFor(tx, finished)).toBe(1);

          // Other active members still get not_uploader after deletion.
          await expect(callDeleteInTx(tx, finished, f.g2.id)).resolves.toMatchObject({
            outcome: 'not_uploader',
            message_id: null,
          });
          await expect(callDeleteInTx(tx, finished, f.p.id)).resolves.toMatchObject({
            outcome: 'not_uploader',
            message_id: null,
          });

          // Uploader may soft-delete their own unfinished row.
          const delUnfinished = await callDeleteInTx(tx, unfinished, f.g.id);
          expect(delUnfinished.outcome).toBe('deleted');
          expect(delUnfinished.message_id).not.toBeNull();
          expect(await deleteMessagesFor(tx, unfinished)).toBe(1);

          // Soft-deleted event answers not_found even for authorized deleters.
          await tx`update public.event set deleted_at = now() where id = ${f.event.id}`;
          await expect(callDeleteInTx(tx, finished, f.g.id)).resolves.toMatchObject({
            outcome: 'not_found',
            message_id: null,
          });
        });

        // Re-upload of the same bytes succeeds after delete_media (D-130) through the real store,
        // and clean up the queued media_delete job afterwards.
        await admin
          .from('event')
          .update({ archived_at: new Date().toISOString() })
          .eq('id', f.event.id);
        const removed = await media.remove(finished, f.a.id);
        expect(removed).toEqual({
          outcome: 'deleted',
          deletedAt: expect.any(String),
          messageId: expect.any(Number),
        });
        await owner`
          select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
          where message->>'job' = 'media_delete' and message->>'media_id' = ${finished}`;

        const reuploadId = randomUUID();
        const keys = uploadKeys(reuploadId);
        const started = await media.start(
          {
            mediaId: reuploadId,
            eventId: f.event.id,
            subEventId: f.subEventId,
            userId: f.a.id,
            role: 'admin',
            contentHash,
            capturedAt: new Date().toISOString(),
            uploadKey: keys.photo,
            uploadThumbKey: keys.thumbnail,
          },
          UPLOAD_LIMITS,
        );
        expect(started).toMatchObject({ outcome: 'created', mediaId: reuploadId });
        const completed = await media.complete(reuploadId, f.a.id, 1234);
        expect(completed).toEqual({ outcome: 'completed', messageId: expect.any(Number) });
        await owner`
          select pgmq.delete('jobs', msg_id) from pgmq.q_jobs
          where message->>'job' = 'face_process' and message->>'media_id' = ${reuploadId}`;
      });

      it('computes viewer-scoped media.detail booleans against real dnp_subject, manual_blur_region and photo_flag', async () => {
        const f = await fixture();
        const subjects = await owner<{ id: string; user_id: string }[]>`
          insert into public.subject (user_id) values (${f.g.id}), (${f.g2.id})
          on conflict (user_id) do update set user_id = excluded.user_id
          returning id, user_id`;
        const gSubject = subjects.find((s) => s.user_id === f.g.id)!.id;
        const g2Subject = subjects.find((s) => s.user_id === f.g2.id)!.id;

        // Sole DNP subject: false for f.g, true for f.g2 and f.a.
        await owner`
          insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
          values (
            ${f.photo}, ${gSubject},
            ${`${f.photo}/${gSubject}_v1_a1b2c3d4e5f6.jpg`},
            ${`${f.photo}/${gSubject}_thumb_v1_a1b2c3d4e5f6.webp`}
          )`;
        await expect(media.detail(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'active',
          role: 'guest',
          detail: { hasPrivacyBlur: false, hasManualBlur: false, flaggedByMe: false },
        });
        await expect(media.detail(f.photo, f.g2.id)).resolves.toEqual({
          outcome: 'active',
          role: 'guest',
          detail: { hasPrivacyBlur: true, hasManualBlur: false, flaggedByMe: false },
        });

        // Second DNP subject + manual blur region + kept flag by f.g.
        await owner`
          insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
          values (
            ${f.photo}, ${g2Subject},
            ${`${f.photo}/${g2Subject}_v1_a1b2c3d4e5f6.jpg`},
            ${`${f.photo}/${g2Subject}_thumb_v1_a1b2c3d4e5f6.webp`}
          )`;
        await admin.from('manual_blur_region').insert({
          id: randomUUID(),
          media_id: f.photo,
          drawn_by_user_id: f.a.id,
          x: 0.1,
          y: 0.1,
          width: 0.2,
          height: 0.2,
        });
        await admin
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g.id, state: 'kept' });

        await expect(media.detail(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'active',
          role: 'guest',
          detail: { hasPrivacyBlur: true, hasManualBlur: true, flaggedByMe: true },
        });
        await expect(media.detail(f.photo, f.a.id)).resolves.toEqual({
          outcome: 'active',
          role: 'admin',
          detail: { hasPrivacyBlur: true, hasManualBlur: true, flaggedByMe: false },
        });
        await expect(media.detail(f.photo, f.p.id)).resolves.toMatchObject({
          outcome: 'active',
          role: 'photographer',
        });
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_member' });
        }
        await expect(media.detail(randomUUID(), f.g.id)).resolves.toEqual({ outcome: 'not_found' });
      });

      it('counts face.dnp_shared toward media.detail hasPrivacyBlur for every viewer, sole subject included (D-212)', async () => {
        const f = await fixture();
        const subjects = await owner<{ id: string; user_id: string }[]>`
          insert into public.subject (user_id) values (${f.g.id})
          on conflict (user_id) do update set user_id = excluded.user_id
          returning id, user_id`;
        const gSubject = subjects[0]!.id;

        // Sole DNP subject with no shared face: false for f.g, true for others.
        await owner`
          insert into public.dnp_subject (media_id, subject_id, variant_key, variant_thumb_key)
          values (
            ${f.photo}, ${gSubject},
            ${`${f.photo}/${gSubject}_v1_a1b2c3d4e5f6.jpg`},
            ${`${f.photo}/${gSubject}_thumb_v1_a1b2c3d4e5f6.webp`}
          )`;
        await expect(media.detail(f.photo, f.g.id)).resolves.toMatchObject({
          outcome: 'active',
          detail: { hasPrivacyBlur: false },
        });

        // Adding a dnp_shared face makes hasPrivacyBlur true for f.g too, and even with no
        // dnp_subject rows at all every viewer sees hasPrivacyBlur true.
        await owner`
          insert into public.face
            (media_id, x, y, width, height, embedding, matched_subject_id, similarity, dnp_shared)
          values (
            ${f.photo}, 0.2, 0.2, 0.1, 0.1,
            array_fill(0.01::real, array[512])::extensions.vector,
            ${gSubject}, 0.9, true
          )`;
        for (const viewer of [f.g.id, f.g2.id, f.a.id]) {
          await expect(media.detail(f.photo, viewer)).resolves.toMatchObject({
            outcome: 'active',
            detail: { hasPrivacyBlur: true },
          });
        }

        await owner`delete from public.dnp_subject where media_id = ${f.photo}`;
        for (const viewer of [f.g.id, f.g2.id, f.a.id]) {
          await expect(media.detail(f.photo, viewer)).resolves.toMatchObject({
            outcome: 'active',
            detail: { hasPrivacyBlur: true },
          });
        }
      });

      // GET /media/{mediaId} is a read in D-184's window, and DELETE /media/{mediaId} a write that
      // stays refused (D-185).
      it('reads a deleted event photo for its Admin and Guests for 14 days, and deletes it for nobody', async () => {
        const f = await fixture();
        await admin
          .from('event')
          .update({ deleted_at: daysAgo(14, -HOUR) })
          .eq('id', f.event.id);
        await expect(media.detail(f.photo, f.g.id)).resolves.toMatchObject({
          outcome: 'active',
          role: 'guest',
        });
        await expect(media.detail(f.photo, f.a.id)).resolves.toMatchObject({
          outcome: 'active',
          role: 'admin',
        });
        for (const user of [f.p, f.pen, f.blk, f.rem, f.out]) {
          await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_found' });
        }
        for (const user of [f.g, f.a]) {
          await expect(media.remove(f.photo, user.id)).resolves.toMatchObject({
            outcome: 'not_found',
          });
        }
        const row = await admin.from('media').select('deleted_at').eq('id', f.photo).single();
        expect(row.data).toEqual({ deleted_at: null });
        expect(await deleteMessagesFor(owner, f.photo)).toBe(0);

        await admin
          .from('event')
          .update({ deleted_at: daysAgo(14, HOUR) })
          .eq('id', f.event.id);
        for (const user of [f.g, f.a]) {
          await expect(media.detail(f.photo, user.id)).resolves.toEqual({ outcome: 'not_found' });
        }
      });
    });

    describe('S-24 review queue: manual_blur_region.state, keep_photo_flags, keep_blur_region and list queries (D-181)', () => {
      const subEvents = createSubEventStore(db);
      const blurRegions = createBlurRegionStore(db);
      const photoFlags = createPhotoFlagStore(db);
      const reviewQueue = createReviewQueueStore(db);
      const RECT = { x: 0.1, y: 0.2, width: 0.3, height: 0.25 };

      class Rollback extends Error {}

      async function seedPhoto(
        eventId: string,
        subEventId: string,
        uploader: string,
        role: 'admin' | 'guest' | 'photographer',
        { processed = true, capturedAt = new Date().toISOString() } = {},
      ) {
        const id = randomUUID();
        const now = new Date().toISOString();
        const result = await admin.from('media').insert({
          id,
          event_id: eventId,
          sub_event_id: subEventId,
          uploader_user_id: uploader,
          uploader_role_at_upload: role,
          captured_at: capturedAt,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now,
          public_key: processed ? `${id}/public_v1_a1b2c3d4e5f6.jpg` : null,
          public_thumb_key: processed ? `${id}/public_thumb_v1_a1b2c3d4e5f6.webp` : null,
          variant_version: processed ? 1 : 0,
          processed_at: processed ? now : null,
        });
        expect(result.error).toBeNull();
        return id;
      }

      async function fixture() {
        const [a, g, g2, p, pen, blk, rem, out] = await Promise.all([
          createNamedUser('S24 Admin'),
          createNamedUser('S24 Guest'),
          createNamedUser('S24 Other Guest'),
          createNamedUser('S24 Photographer'),
          createNamedUser('S24 Pending'),
          createNamedUser('S24 Blocked'),
          createNamedUser('S24 Removed'),
          createNamedUser('S24 Outsider'),
        ]);
        const event = await createdEvent(a.id);
        await createdEvent(out.id);
        await addMember(event.id, g.id, 'guest', 'active');
        await addMember(event.id, g2.id, 'guest', 'active');
        await addMember(event.id, p.id, 'photographer', 'active');
        await addMember(event.id, pen.id, 'guest', 'pending');
        await addMember(event.id, blk.id, 'guest', 'blocked');
        await addMember(event.id, rem.id, 'guest', 'removed');
        const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]?.id;
        if (subEventId === undefined) throw new Error('no sub-event found');
        const photo = await seedPhoto(event.id, subEventId, g.id, 'guest');
        return { a, g, g2, p, pen, blk, rem, out, event, subEventId, photo };
      }

      async function blurMessagesFor(sql: Sql | postgres.TransactionSql, mediaId: string) {
        const rows = await sql`
          select msg_id from pgmq.q_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}
          union all
          select msg_id from pgmq.a_jobs
          where message->>'job' = 'blur_region' and message->>'media_id' = ${mediaId}`;
        return rows.length;
      }

      async function rolledBack(body: (tx: postgres.TransactionSql) => Promise<void>) {
        try {
          await owner.begin(async (tx) => {
            await body(tx);
            throw new Rollback();
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
      }

      it('denies anon/authenticated read/write on photo_flag & manual_blur_region and execute on keep_photo_flags & keep_blur_region, and enforces state check', async () => {
        const f = await fixture();
        const regionId = randomUUID();
        const seededRegion = await admin.from('manual_blur_region').insert({
          id: regionId,
          media_id: f.photo,
          drawn_by_user_id: f.g.id,
          ...RECT,
        });
        expect(seededRegion.error).toBeNull();
        const seededFlag = await admin
          .from('photo_flag')
          .insert({ media_id: f.photo, flagged_by_user_id: f.g.id });
        expect(seededFlag.error).toBeNull();

        const guest = await signedInClient(f.g);
        const adminClient = await signedInClient(f.a);
        for (const client of [anon, guest, adminClient]) {
          for (const table of ['photo_flag', 'manual_blur_region'] as const) {
            const read = await client.from(table).select('*');
            expect(read.error).toBeNull();
            expect(read.data).toEqual([]);
          }
          const insFlag = await client
            .from('photo_flag')
            .insert({ media_id: f.photo, flagged_by_user_id: f.g2.id });
          expect(insFlag.error).not.toBeNull();
          await client.from('photo_flag').update({ state: 'kept' }).eq('media_id', f.photo);
          await client.from('photo_flag').delete().eq('media_id', f.photo);

          const insRegion = await client.from('manual_blur_region').insert({
            id: randomUUID(),
            media_id: f.photo,
            drawn_by_user_id: f.g2.id,
            ...RECT,
          });
          expect(insRegion.error).not.toBeNull();
          await client.from('manual_blur_region').update({ state: 'kept' }).eq('id', regionId);
          await client.from('manual_blur_region').delete().eq('id', regionId);

          const rpcKeepFlags = await client.rpc('keep_photo_flags', {
            p_media_id: f.photo,
            p_user_id: f.a.id,
          });
          expect(rpcKeepFlags.error).not.toBeNull();
          const rpcKeepRegion = await client.rpc('keep_blur_region', {
            p_region_id: regionId,
            p_user_id: f.a.id,
          });
          expect(rpcKeepRegion.error).not.toBeNull();
        }

        // manual_blur_region_state_check rejects invalid state and defaults to open.
        const badState = await admin.from('manual_blur_region').insert({
          id: randomUUID(),
          media_id: f.photo,
          drawn_by_user_id: f.g2.id,
          state: 'removed',
          ...RECT,
        });
        expect(badState.error?.code).toBe('23514');

        const regionRow = await admin
          .from('manual_blur_region')
          .select('state')
          .eq('id', regionId)
          .single();
        expect(regionRow.data).toEqual({ state: 'open' });
      });

      it('sets open vs kept state in add_blur_region for Guest vs Admin while BlurRegionStore.list returns both', async () => {
        const f = await fixture();
        const guestRegionId = randomUUID();
        const adminRegionId = randomUUID();

        await rolledBack(async (tx) => {
          await tx`set local role service_role`;
          try {
            const [guestRow] = await tx`
              select * from public.add_blur_region(
                p_region_id => ${guestRegionId}, p_media_id => ${f.photo}, p_user_id => ${f.g.id},
                p_x => ${RECT.x}, p_y => ${RECT.y}, p_width => ${RECT.width}, p_height => ${RECT.height}
              )`;
            expect(guestRow?.outcome).toBe('added');

            const [adminRow] = await tx`
              select * from public.add_blur_region(
                p_region_id => ${adminRegionId}, p_media_id => ${f.photo}, p_user_id => ${f.a.id},
                p_x => ${RECT.x}, p_y => ${RECT.y}, p_width => ${RECT.width}, p_height => ${RECT.height}
              )`;
            expect(adminRow?.outcome).toBe('added');

            const states = await tx<{ id: string; state: string }[]>`
              select id, state from public.manual_blur_region
              where id in (${guestRegionId}, ${adminRegionId})`;
            expect(new Map(states.map((s) => [s.id, s.state]))).toEqual(
              new Map([
                [guestRegionId, 'open'],
                [adminRegionId, 'kept'],
              ]),
            );
          } finally {
            await tx`reset role`;
          }
        });

        // Verify BlurRegionStore.list returns both open and kept regions for Admin.
        await admin.from('manual_blur_region').insert([
          {
            id: guestRegionId,
            media_id: f.photo,
            drawn_by_user_id: f.g.id,
            state: 'open',
            ...RECT,
          },
          {
            id: adminRegionId,
            media_id: f.photo,
            drawn_by_user_id: f.a.id,
            state: 'kept',
            ...RECT,
          },
        ]);
        const allForAdmin = await blurRegions.list(f.photo, null);
        expect(allForAdmin.map((r) => r.id).sort()).toEqual([adminRegionId, guestRegionId].sort());
      });

      it('enforces keep_photo_flags and keep_blur_region refusal order, idempotency, closed/archived allowance, and re-flagging', async () => {
        const f = await fixture();
        const unprocessed = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest', {
          processed: false,
        });
        const deleted = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
        await admin
          .from('media')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', deleted);

        const openRegionId = randomUUID();
        const deletedPhotoRegionId = randomUUID();
        await admin.from('manual_blur_region').insert([
          { id: openRegionId, media_id: f.photo, drawn_by_user_id: f.g.id, state: 'open', ...RECT },
          {
            id: deletedPhotoRegionId,
            media_id: deleted,
            drawn_by_user_id: f.g.id,
            state: 'open',
            ...RECT,
          },
        ]);

        // Two Guests flag the photo.
        await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({ outcome: 'flagged' });
        await expect(photoFlags.flag(f.photo, f.g2.id)).resolves.toEqual({ outcome: 'flagged' });

        // 404 not_found for unknown, unprocessed, deleted photo/region.
        for (const badMedia of [randomUUID(), unprocessed, deleted]) {
          await expect(reviewQueue.keepPhotoFlags(badMedia, f.a.id)).resolves.toEqual({
            outcome: 'not_found',
          });
        }
        for (const badRegion of [randomUUID(), deletedPhotoRegionId]) {
          await expect(reviewQueue.keepBlurRegion(badRegion, f.a.id)).resolves.toEqual({
            outcome: 'not_found',
          });
        }

        // 403 not_member for non-active members.
        for (const user of [f.pen, f.blk, f.rem, f.out]) {
          await expect(reviewQueue.keepPhotoFlags(f.photo, user.id)).resolves.toEqual({
            outcome: 'not_member',
          });
          await expect(reviewQueue.keepBlurRegion(openRegionId, user.id)).resolves.toEqual({
            outcome: 'not_member',
          });
        }

        // 403 wrong_role for active Guest and Photographer.
        for (const user of [f.g, f.p]) {
          await expect(reviewQueue.keepPhotoFlags(f.photo, user.id)).resolves.toEqual({
            outcome: 'wrong_role',
          });
          await expect(reviewQueue.keepBlurRegion(openRegionId, user.id)).resolves.toEqual({
            outcome: 'wrong_role',
          });
        }

        // Allowed while album is closed and event is archived.
        await admin
          .from('event')
          .update({ album_open: false, archived_at: new Date().toISOString() })
          .eq('id', f.event.id);

        await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
          outcome: 'kept',
          keptCount: 2,
        });
        await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
          outcome: 'kept',
          keptCount: 0,
        });

        // Guest whose flag is kept stays blocked from re-flagging; a third Guest brings photo back.
        await expect(photoFlags.flag(f.photo, f.g.id)).resolves.toEqual({
          outcome: 'already_flagged',
        });
        const g3 = await createNamedUser('S24 Third Guest');
        await addMember(f.event.id, g3.id, 'guest', 'active');
        await expect(photoFlags.flag(f.photo, g3.id)).resolves.toEqual({ outcome: 'flagged' });
        const flagsPage = await reviewQueue.listFlags(f.event.id, { limit: 50 });
        expect(flagsPage.openCount).toBe(1);
        expect(flagsPage.rows[0]?.flagCount).toBe(1);

        // keep_blur_region sets state='kept' without enqueuing blur_region, and is idempotent.
        await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
          outcome: 'kept',
        });
        await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
          outcome: 'kept',
        });
        expect(await blurMessagesFor(owner, f.photo)).toBe(0);
        const keptRegion = await admin
          .from('manual_blur_region')
          .select('state')
          .eq('id', openRegionId)
          .single();
        expect(keptRegion.data).toEqual({ state: 'kept' });

        // Soft-deleted event answers not_found.
        await admin
          .from('event')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', f.event.id);
        await expect(reviewQueue.keepPhotoFlags(f.photo, f.a.id)).resolves.toEqual({
          outcome: 'not_found',
        });
        await expect(reviewQueue.keepBlurRegion(openRegionId, f.a.id)).resolves.toEqual({
          outcome: 'not_found',
        });
      });

      it('lists and keyset-paginates open flags and blur regions against Postgres, excluding unpublished and deleted media', async () => {
        const f = await fixture();
        // Departed Guest uploaded and drew regions, then left; their name must still resolve.
        const departedPhoto = await seedPhoto(f.event.id, f.subEventId, f.rem.id, 'guest');
        const clearedPhoto = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
        const deletedPhoto = await seedPhoto(f.event.id, f.subEventId, f.g.id, 'guest');
        await admin.from('media').update({ processed_at: null }).eq('id', clearedPhoto);
        await admin
          .from('media')
          .update({ deleted_at: new Date().toISOString() })
          .eq('id', deletedPhoto);

        // Two photos sharing the exact same millisecond in created_at to test tie-breaking.
        const sharedTs = '2026-12-10T15:00:00.123456+00:00';
        const olderTs = '2026-12-10T14:59:59.999999+00:00';
        await admin.from('photo_flag').insert([
          { media_id: f.photo, flagged_by_user_id: f.g.id, created_at: olderTs },
          { media_id: departedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
          { media_id: departedPhoto, flagged_by_user_id: f.g2.id, created_at: olderTs },
          { media_id: clearedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
          { media_id: deletedPhoto, flagged_by_user_id: f.g.id, created_at: sharedTs },
        ]);

        const flagPage1 = await reviewQueue.listFlags(f.event.id, { limit: 1 });
        expect(flagPage1.openCount).toBe(2);
        expect(flagPage1.rows).toHaveLength(2);
        expect(flagPage1.rows[0]?.media.id).toBe(departedPhoto);
        expect(flagPage1.rows[0]?.media.uploaderName).toBe('S24 Removed');
        expect(flagPage1.rows[0]?.flagCount).toBe(2);

        const flagPage2 = await reviewQueue.listFlags(f.event.id, {
          limit: 1,
          cursor: {
            latestFlaggedAt: flagPage1.rows[0]!.latestFlaggedAt,
            mediaId: flagPage1.rows[0]!.media.id,
          },
        });
        expect(flagPage2.openCount).toBe(2);
        expect(flagPage2.rows).toHaveLength(1);
        expect(flagPage2.rows[0]?.media.id).toBe(f.photo);

        // Blur regions: 2 open (same timestamp tie-break), 1 kept, 1 on cleared photo, 1 on deleted photo.
        const r1 = randomUUID();
        const r2 = randomUUID();
        const [firstId, secondId] = r1 > r2 ? [r1, r2] : [r2, r1];
        await admin.from('manual_blur_region').insert([
          {
            id: firstId,
            media_id: departedPhoto,
            drawn_by_user_id: f.rem.id,
            state: 'open',
            created_at: sharedTs,
            ...RECT,
          },
          {
            id: secondId,
            media_id: f.photo,
            drawn_by_user_id: f.g.id,
            state: 'open',
            created_at: sharedTs,
            ...RECT,
          },
          {
            id: randomUUID(),
            media_id: f.photo,
            drawn_by_user_id: f.a.id,
            state: 'kept',
            created_at: sharedTs,
            ...RECT,
          },
          {
            id: randomUUID(),
            media_id: clearedPhoto,
            drawn_by_user_id: f.g.id,
            state: 'open',
            created_at: sharedTs,
            ...RECT,
          },
          {
            id: randomUUID(),
            media_id: deletedPhoto,
            drawn_by_user_id: f.g.id,
            state: 'open',
            created_at: sharedTs,
            ...RECT,
          },
        ]);

        const regPage1 = await reviewQueue.listBlurRegions(f.event.id, { limit: 1 });
        expect(regPage1.openCount).toBe(2);
        expect(regPage1.rows).toHaveLength(2);
        expect(regPage1.rows[0]?.region.id).toBe(firstId);

        const regPage2 = await reviewQueue.listBlurRegions(f.event.id, {
          limit: 1,
          cursor: {
            createdAt: regPage1.rows[0]!.region.createdAt,
            regionId: regPage1.rows[0]!.region.id,
          },
        });
        expect(regPage2.openCount).toBe(2);
        expect(regPage2.rows).toHaveLength(1);
        expect(regPage2.rows[0]?.region.id).toBe(secondId);
      });

      it('sets regions the Admin drew before S-24 to kept and leaves Guest regions open', async () => {
        const f = await fixture();
        const adminRegionId = randomUUID();
        const guestRegionId = randomUUID();
        const migration = readFileSync(
          path.resolve(
            __dirname,
            '../../../../supabase/migrations/20261128144156_review_queue_admin_regions_kept.sql',
          ),
          'utf8',
        );

        await rolledBack(async (tx) => {
          // Both rows as S-19 wrote them, before add_blur_region knew the drawer's role.
          await tx`
            insert into public.manual_blur_region
              (id, media_id, drawn_by_user_id, x, y, width, height, state)
            values
              (${adminRegionId}, ${f.photo}, ${f.a.id}, 0.1, 0.2, 0.3, 0.25, 'open'),
              (${guestRegionId}, ${f.photo}, ${f.g.id}, 0.1, 0.2, 0.3, 0.25, 'open')`;
          const before = await blurMessagesFor(tx, f.photo);

          await tx.unsafe(migration);
          await tx.unsafe(migration);

          const rows = await tx`
            select id, state from public.manual_blur_region
            where id in (${adminRegionId}, ${guestRegionId})`;
          const state = new Map(rows.map((row) => [row.id as string, row.state as string]));
          expect(state.get(adminRegionId)).toBe('kept');
          expect(state.get(guestRegionId)).toBe('open');
          // The blur stays on the photo, so nothing is regenerated.
          expect(await blurMessagesFor(tx, f.photo)).toBe(before);
        });
      });
    });

    describe('S-29: activate_dnp, last-reference guard, event-scoped avatars and cancelJoinRequest retention (D-183)', () => {
      const events = createEventStore(db);
      const attendees = createAttendeeStore(db);
      const joinRequests = createJoinRequestStore(db);
      const albumStore = createAlbumStore(db);
      const faceStore = createFaceStore(db);
      const subEvents = createSubEventStore(db);
      const findProfile = createFindProfile(db);
      const updateProfile = createUpdateProfile(db);
      const consent = createConsentStore(db);
      const setAvatar = createSetAvatar(db);
      const invites = createInviteStore(db);

      class Rollback extends Error {}

      async function rolledBack(
        body: (tx: postgres.TransactionSql) => Promise<void>,
      ): Promise<void> {
        try {
          await owner.begin(async (tx) => {
            await body(tx);
            throw new Rollback();
          });
        } catch (error) {
          if (!(error instanceof Rollback)) throw error;
        }
      }

      async function reprocessCount(
        tx: postgres.TransactionSql,
        eventId: string,
        subjectId: string,
      ): Promise<number> {
        await tx`reset role`;
        try {
          const rows = await tx`
            select msg_id from pgmq.q_jobs
            where message->>'job' = 'reprocess'
              and message->>'event_id' = ${eventId}
              and message->>'subject_id' = ${subjectId}
            union all
            select msg_id from pgmq.a_jobs
            where message->>'job' = 'reprocess'
              and message->>'event_id' = ${eventId}
              and message->>'subject_id' = ${subjectId}`;
          return rows.length;
        } finally {
          await tx`set local role service_role`;
        }
      }

      it('persists profile notification toggles for the caller only', async () => {
        const [a, b] = await Promise.all([
          createNamedUser('Notify A'),
          createNamedUser('Notify B'),
        ]);
        const presignGet = (key: string) => Promise.resolve(`https://signed.test/${key}`);

        await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
          notifyApproval: true,
          notifyAlbum: true,
        });
        await expect(
          updateOwnProfile(updateProfile, a.id, { notifyApproval: false }),
        ).resolves.toEqual({
          notifyApproval: false,
          notifyAlbum: true,
        });
        await expect(getOwnProfile(findProfile, consent, presignGet, a.id)).resolves.toMatchObject({
          notifyApproval: false,
          notifyAlbum: true,
        });
        await expect(getOwnProfile(findProfile, consent, presignGet, b.id)).resolves.toMatchObject({
          notifyApproval: true,
          notifyAlbum: true,
        });
        await expect(
          updateOwnProfile(updateProfile, randomUUID(), { notifyAlbum: false }),
        ).rejects.toMatchObject({ code: 'no_session' });
      });

      it('blocks activate_dnp and direct membership.dnp_activated_at writes for anon and authenticated', async () => {
        const [a, g] = await Promise.all([
          createNamedUser('DNP Admin'),
          createNamedUser('DNP Guest'),
        ]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');

        for (const client of [anon, await signedInClient(g), await signedInClient(a)]) {
          const rpc = await client.rpc('activate_dnp', {
            p_event_id: event.id,
            p_user_id: g.id,
          });
          expect(rpc.error).not.toBeNull();
          await client
            .from('membership')
            .update({ dnp_activated_at: new Date().toISOString() })
            .eq('event_id', event.id)
            .eq('user_id', g.id);
        }
        const row = await admin
          .from('membership')
          .select('dnp_activated_at')
          .eq('event_id', event.id)
          .eq('user_id', g.id)
          .single();
        expect(row.data).toEqual({ dnp_activated_at: null });
      });

      it('enforces activate_dnp preconditions, idempotency, archived vs deleted, and last-reference guard', async () => {
        const [a, g, pen, rem, blk, out] = await Promise.all([
          createNamedUser('S29 Admin'),
          createNamedUser('S29 Guest'),
          createNamedUser('S29 Pending'),
          createNamedUser('S29 Removed'),
          createNamedUser('S29 Blocked'),
          createNamedUser('S29 Outsider'),
        ]);
        const [event, other] = await Promise.all([createdEvent(a.id), createdEvent(a.id)]);
        await Promise.all([
          addMember(event.id, g.id, 'guest', 'active'),
          addMember(event.id, pen.id, 'guest', 'pending'),
          addMember(event.id, rem.id, 'guest', 'removed'),
          addMember(event.id, blk.id, 'guest', 'blocked'),
          addMember(other.id, g.id, 'guest', 'active'),
        ]);

        await rolledBack(async (tx) => {
          const txSql = tx as unknown as Sql;
          const txEvents = createEventStore(txSql);
          const txRefs = createReferenceStore(txSql);

          await tx`set local role service_role`;
          // 0 references -> no_accepted_reference
          await expect(txEvents.activateDoNotPublish(event.id, g.id)).resolves.toEqual({
            outcome: 'no_accepted_reference',
          });

          // Pending + rejected references only -> no_accepted_reference; accepted in other event -> still refused
          const [sub] = await tx`
            insert into public.subject (user_id) values (${g.id}) returning id`;
          const subjectId = (sub as { id: string }).id;
          const unitEmbedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
          const pendingRef = randomUUID();
          const rejectedRef = randomUUID();
          const otherAcceptedRef = randomUUID();
          await tx`
            insert into public.face_reference (id, subject_id, event_id, photo_key, status, reject_reason, embedding)
            values
              (${pendingRef}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${pendingRef}.jpg`}, 'pending', null, null),
              (${rejectedRef}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${rejectedRef}.jpg`}, 'rejected', 'no_face', null),
              (${otherAcceptedRef}, ${subjectId}, ${other.id}, ${`users/${g.id}/events/${other.id}/reference_${otherAcceptedRef}.jpg`}, 'accepted', null, ${unitEmbedding}::vector)`;

          await expect(txEvents.activateDoNotPublish(event.id, g.id)).resolves.toEqual({
            outcome: 'no_accepted_reference',
          });

          // Non-active members -> not_member
          for (const userId of [pen.id, rem.id, blk.id, out.id]) {
            await expect(txEvents.activateDoNotPublish(event.id, userId)).resolves.toEqual({
              outcome: 'not_member',
            });
          }

          // Add two accepted references in this event, activate DNP, verify idempotency and get_my_event
          const accepted1 = randomUUID();
          const accepted2 = randomUUID();
          await tx`
            insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)
            values
              (${accepted1}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${accepted1}.jpg`}, 'accepted', ${unitEmbedding}::vector),
              (${accepted2}, ${subjectId}, ${event.id}, ${`users/${g.id}/events/${event.id}/reference_${accepted2}.jpg`}, 'accepted', ${unitEmbedding}::vector)`;

          const first = await txEvents.activateDoNotPublish(event.id, g.id);
          expect(first.outcome).toBe('activated');
          if (first.outcome !== 'activated') throw new Error('expected activated');
          expect(await reprocessCount(tx, event.id, subjectId)).toBe(1);

          const repeat = await txEvents.activateDoNotPublish(event.id, g.id);
          expect(repeat).toEqual({
            outcome: 'already_active',
            dnpActivatedAt: first.dnpActivatedAt,
          });
          expect(await reprocessCount(tx, event.id, subjectId)).toBe(1);

          const caller = await txEvents.findForCaller(event.id, g.id);
          expect(caller?.dnpActivatedAt).toBe(first.dnpActivatedAt);

          // Pending/rejected reference can still be deleted while DNP is active
          await expect(txRefs.remove(pendingRef, event.id, g.id)).resolves.toMatchObject({
            outcome: 'removed',
          });
          await expect(txRefs.remove(rejectedRef, event.id, g.id)).resolves.toMatchObject({
            outcome: 'removed',
          });
          // Deleting 1 of 2 accepted references succeeds and enqueues reprocess
          await expect(txRefs.remove(accepted1, event.id, g.id)).resolves.toMatchObject({
            outcome: 'removed',
          });
          expect(await reprocessCount(tx, event.id, subjectId)).toBe(2);

          // Deleting the last accepted reference while DNP is active in this event is refused
          await expect(txRefs.remove(accepted2, event.id, g.id)).resolves.toEqual({
            outcome: 'last_accepted_reference',
          });
          expect(await reprocessCount(tx, event.id, subjectId)).toBe(2);

          // Deleting the only accepted reference in `other` (where DNP is off) succeeds
          await expect(txRefs.remove(otherAcceptedRef, other.id, g.id)).resolves.toMatchObject({
            outcome: 'removed',
          });

          // Archived event allows activation; soft-deleted event returns not_found
          const archivedRef = randomUUID();
          await tx`update public.event set archived_at = now() where id = ${other.id}`;
          await tx`
            insert into public.face_reference (id, subject_id, event_id, photo_key, status, embedding)
            values (${archivedRef}, ${subjectId}, ${other.id}, ${`users/${g.id}/events/${other.id}/reference_${archivedRef}.jpg`}, 'accepted', ${unitEmbedding}::vector)`;
          await expect(txEvents.activateDoNotPublish(other.id, g.id)).resolves.toMatchObject({
            outcome: 'activated',
          });

          await tx`update public.event set deleted_at = now() where id = ${other.id}`;
          await expect(txEvents.activateDoNotPublish(other.id, g.id)).resolves.toEqual({
            outcome: 'not_found',
          });
        });
      });

      it('refuses to delete the last accepted reference while another is only pending or rejected (root invariant 8)', async () => {
        const [a, g] = await Promise.all([
          createNamedUser('Last Reference Admin'),
          createNamedUser('Last Reference Guest'),
        ]);
        const event = await createdEvent(a.id);
        await addMember(event.id, g.id, 'guest', 'active');

        await rolledBack(async (tx) => {
          const txSql = tx as unknown as Sql;
          const txRefs = createReferenceStore(txSql);
          await tx`set local role service_role`;
          const [sub] = await tx`
            insert into public.subject (user_id) values (${g.id}) returning id`;
          const subjectId = (sub as { id: string }).id;
          const embedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
          const add = async (status: string, reason: string | null) => {
            const id = randomUUID();
            await tx`
              insert into public.face_reference
                (id, subject_id, event_id, photo_key, status, reject_reason, embedding)
              values (${id}, ${subjectId}, ${event.id},
                ${`users/${g.id}/events/${event.id}/reference_${id}.jpg`}, ${status}, ${reason},
                ${status === 'accepted' ? embedding : null}::vector)`;
            return id;
          };
          const accepted = await add('accepted', null);
          const pending = await add('pending', null);
          await add('rejected', 'no_face');
          await expect(
            createEventStore(txSql).activateDoNotPublish(event.id, g.id),
          ).resolves.toMatchObject({ outcome: 'activated' });

          // The pending photo protects nobody until the worker accepts it.
          await expect(txRefs.remove(accepted, event.id, g.id)).resolves.toEqual({
            outcome: 'last_accepted_reference',
          });
          await tx`
            update public.face_reference set status = 'accepted', embedding = ${embedding}::vector
            where id = ${pending}`;
          await expect(txRefs.remove(accepted, event.id, g.id)).resolves.toMatchObject({
            outcome: 'removed',
          });
        });
      });

      it('retains removed row with dnp_activated_at intact and advances access_version on cancelJoinRequest', async () => {
        const [a, g] = await Promise.all([
          createNamedUser('Cancel Admin'),
          createNamedUser('Cancel Guest'),
        ]);
        const event = await createdEvent(a.id, request({ approvalMode: 'manual' }));
        const { guest } = await admin
          .from('invite')
          .select('token')
          .eq('event_id', event.id)
          .eq('role', 'guest')
          .is('revoked_at', null)
          .single()
          .then((r) => ({ guest: r.data as { token: string } }));
        await invites.join(g.id, { token: guest.token }, MAX_ACTIVE_GUESTS);
        const dnpTime = '2026-11-29T10:00:00.000Z';
        await admin
          .from('membership')
          .update({ dnp_activated_at: dnpTime })
          .eq('event_id', event.id)
          .eq('user_id', g.id);

        const result = await invites.cancelJoinRequest(event.id, g.id);
        expect(result).toEqual({ role: 'guest', status: 'removed' });

        const row = await admin
          .from('membership')
          .select('status, access_version, dnp_activated_at')
          .eq('event_id', event.id)
          .eq('user_id', g.id)
          .single();
        expect(row.data).toMatchObject({ status: 'removed', access_version: 2 });
        expect(
          new Date((row.data as { dnp_activated_at: string }).dnp_activated_at).toISOString(),
        ).toBe(dnpTime);
      });

      it('returns event-scoped avatars across attendees, join-requests, uploaders, and people', async () => {
        const [a, subject, viewer, rejoiner] = await Promise.all([
          createNamedUser('Avatar Admin'),
          createNamedUser('Avatar Subject'),
          createNamedUser('Avatar Viewer'),
          createNamedUser('Avatar Rejoiner'),
        ]);
        const [event1, event2] = await Promise.all([
          createdEvent(a.id, request({ approvalMode: 'manual' })),
          createdEvent(a.id),
        ]);
        await Promise.all([
          addMember(event1.id, subject.id, 'guest', 'active'),
          addMember(event1.id, viewer.id, 'guest', 'active'),
          addMember(event1.id, rejoiner.id, 'guest', 'pending'),
          addMember(event2.id, subject.id, 'guest', 'active'),
          addMember(event2.id, viewer.id, 'guest', 'active'),
        ]);
        const subjectKey = avatarKey(subject.id, randomUUID());
        const viewerKey = avatarKey(viewer.id, randomUUID());
        const rejoinerKey = avatarKey(rejoiner.id, randomUUID());
        await Promise.all([
          setAvatar(subject.id, subjectKey),
          setAvatar(viewer.id, viewerKey),
          setAvatar(rejoiner.id, rejoinerKey),
        ]);
        // Enable DNP only in event1 for subject and rejoiner; event2 has DNP off for everyone.
        await Promise.all([
          admin
            .from('membership')
            .update({ dnp_activated_at: iso(T0) })
            .eq('event_id', event1.id)
            .in('user_id', [subject.id, rejoiner.id]),
        ]);

        const [sub1] = (await subEvents.schedule(event1.id)) ?? [];
        const [sub2] = (await subEvents.schedule(event2.id)) ?? [];
        const [subjectRow] = await owner`
          insert into public.subject (user_id) values (${subject.id}) returning id`;
        const subjectId = (subjectRow as { id: string }).id;
        const m1 = randomUUID();
        const m2 = randomUUID();
        await owner`
          insert into public.media (
            id, event_id, sub_event_id, uploader_user_id, uploader_role_at_upload,
            captured_at, content_hash, size_bytes, upload_key, upload_thumb_key,
            public_key, public_thumb_key, uploaded_at, processed_at, variant_version
          ) values
            (${m1}, ${event1.id}, ${sub1!.id}, ${subject.id}, 'guest', now(), ${randomBytes(32).toString('hex')}, 100, ${`${m1}/upload.jpg`}, ${`${m1}/upload_thumb.webp`}, ${`${m1}/public_v1_a1b2c3d4e5f6.jpg`}, ${`${m1}/public_thumb_v1_a1b2c3d4e5f6.webp`}, now(), now(), 1),
            (${m2}, ${event2.id}, ${sub2!.id}, ${subject.id}, 'guest', now(), ${randomBytes(32).toString('hex')}, 100, ${`${m2}/upload.jpg`}, ${`${m2}/upload_thumb.webp`}, ${`${m2}/public_v1_a1b2c3d4e5f6.jpg`}, ${`${m2}/public_thumb_v1_a1b2c3d4e5f6.webp`}, now(), now(), 1)`;
        const faceEmbedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
        await owner`
          insert into public.face (media_id, x, y, width, height, embedding, matched_subject_id, similarity)
          values
            (${m1}, 0.1, 0.1, 0.2, 0.2, ${faceEmbedding}::vector, ${subjectId}, 0.95),
            (${m2}, 0.1, 0.1, 0.2, 0.2, ${faceEmbedding}::vector, ${subjectId}, 0.95)`;

        const presignGet = (key: string) => Promise.resolve(`https://signed.test/${key}`);

        // Attendees (Admin view): DNP subject's avatar is null; non-DNP viewer's is presigned.
        const attendeesRes = await listAttendees(
          events,
          attendees,
          event1.id,
          a.id,
          {},
          presignGet,
        );
        expect(attendeesRes.attendees.find((x) => x.userId === subject.id)?.avatar).toBeNull();
        expect(attendeesRes.attendees.find((x) => x.userId === viewer.id)?.avatar?.cacheKey).toBe(
          viewerKey,
        );

        // Pending Approvals (Admin view): returning DNP rejoiner's avatar is null.
        const pendingRes = await listPendingRequests(
          events,
          joinRequests,
          event1.id,
          a.id,
          {},
          presignGet,
        );
        expect(pendingRes.requests.find((x) => x.userId === rejoiner.id)?.avatar).toBeNull();

        // Uploaders in event1: subject sees own avatar; viewer/Admin see null.
        const upSelf = await listUploaders(events, albumStore, event1.id, subject.id, presignGet);
        expect(upSelf.uploaders[0]?.avatar?.cacheKey).toBe(subjectKey);
        const upOther = await listUploaders(events, albumStore, event1.id, viewer.id, presignGet);
        expect(upOther.uploaders[0]?.avatar).toBeNull();

        // Uploaders in event2 (no DNP): viewer sees subject's presigned avatar.
        const upEvent2 = await listUploaders(events, albumStore, event2.id, viewer.id, presignGet);
        expect(upEvent2.uploaders[0]?.avatar?.cacheKey).toBe(subjectKey);

        // People in event1: subject sees self with avatar; viewer does not see DNP subject.
        const pplSelf = await listPeople(events, faceStore, event1.id, subject.id, presignGet);
        expect(pplSelf.people).toHaveLength(1);
        expect(pplSelf.people[0]?.avatar?.cacheKey).toBe(subjectKey);
        const pplOther = await listPeople(events, faceStore, event1.id, viewer.id, presignGet);
        expect(pplOther.people).toEqual([]);

        // People in event2 (no DNP): viewer sees subject with presigned avatar.
        const pplEvent2 = await listPeople(events, faceStore, event2.id, viewer.id, presignGet);
        expect(pplEvent2.people[0]?.avatar?.cacheKey).toBe(subjectKey);
      });
    });

    describe('S-41: DB hardening, cover blur, QR future cap, concurrency, sweep and retention (D-213)', () => {
      const subEvents = createSubEventStore(db);
      const references = createReferenceStore(db);
      const events = createEventStore(db);
      const media = createMediaStore(db);
      const ATTEMPT = 'a1b2c3d4e5f6';

      it('revokes anon/authenticated write privileges on manual_blur_region, health_check, and any newly created table (backlog #31, invariant 14)', async () => {
        for (const table of ['public.manual_blur_region', 'public.health_check']) {
          for (const role of ['anon', 'authenticated']) {
            const [priv] = await owner`
              select
                has_table_privilege(${role}, ${table}, 'insert') as ins,
                has_table_privilege(${role}, ${table}, 'update') as upd,
                has_table_privilege(${role}, ${table}, 'delete') as del,
                has_table_privilege(${role}, ${table}, 'truncate') as trn`;
            expect(priv).toEqual({ ins: false, upd: false, del: false, trn: false });
          }
        }

        // Verify ALTER DEFAULT PRIVILEGES keeps a newly created public table closed to app roles.
        class Rollback extends Error {}
        let freshPrivs: Record<string, unknown> | undefined;
        await owner
          .begin(async (tx) => {
            await tx`create table public.s41_default_priv_probe (id integer primary key)`;
            const [row] = await tx`
              select
                has_table_privilege('anon', 'public.s41_default_priv_probe', 'select') as anon_sel,
                has_table_privilege('anon', 'public.s41_default_priv_probe', 'insert') as anon_ins,
                has_table_privilege('authenticated', 'public.s41_default_priv_probe', 'select') as auth_sel,
                has_table_privilege('authenticated', 'public.s41_default_priv_probe', 'insert') as auth_ins`;
            freshPrivs = row;
            throw new Rollback();
          })
          .catch((error: unknown) => {
            if (!(error instanceof Rollback)) throw error;
          });
        expect(freshPrivs).toEqual({
          anon_sel: false,
          anon_ins: false,
          auth_sel: false,
          auth_ins: false,
        });
      });

      it('revokes pg_net usage from momentlens_api when the net schema is present (backlog #31)', async () => {
        const [netSchema] = await owner`
          select 1 as present from pg_catalog.pg_namespace where nspname = 'net'`;
        if (netSchema === undefined) return;
        const [priv] = await owner`
          select
            has_schema_privilege('momentlens_api', 'net', 'usage') as api_net,
            has_schema_privilege('service_role', 'net', 'usage') as srv_net`;
        expect(priv).toEqual({ api_net: false, srv_net: false });
        await expect(db`select net.http_post(url => 'http://127.0.0.1:1')`).rejects.toMatchObject({
          code: '42501',
        });
      });

      it('indexes the three foreign keys and deleted_at for retention (backlog #32, #309)', async () => {
        const indexes = await owner`
          select indexname from pg_catalog.pg_indexes
          where schemaname = 'public'
            and indexname in (
              'media_uploader_user_id_idx',
              'manual_blur_region_drawn_by_user_id_idx',
              'photo_flag_flagged_by_user_id_idx',
              'event_deleted_at_idx'
            )
          order by indexname`;
        expect(indexes.map((row) => String(row.indexname))).toEqual([
          'event_deleted_at_idx',
          'manual_blur_region_drawn_by_user_id_idx',
          'media_uploader_user_id_idx',
          'photo_flag_flagged_by_user_id_idx',
        ]);
      });

      it('enforces media worker key/publish checks, dnp_subject display checks, and blur min size (#309, backlog #18)', async () => {
        const a = await createNamedUser('S41 Check Admin');
        const event = await createdEvent(a.id);
        const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]!.id;
        const id = randomUUID();
        const now = new Date().toISOString();
        const base = {
          id,
          event_id: event.id,
          sub_event_id: subEventId,
          uploader_user_id: a.id,
          uploader_role_at_upload: 'admin',
          captured_at: now,
          content_hash: randomBytes(32).toString('hex'),
          size_bytes: 100,
          upload_key: `${id}/upload.jpg`,
          upload_thumb_key: `${id}/upload_thumb.webp`,
          uploaded_at: now,
        };
        expect((await admin.from('media').insert(base)).error).toBeNull();

        // Missing attempt token, malformed display key, and processed_at without keys/version fail.
        for (const bad of [
          { public_key: `${id}/public_v1.jpg` },
          { public_thumb_key: `${id}/public_thumb_v1.webp` },
          { public_display_key: `${id}/public_display_v1.jpg` },
          { processed_at: now },
          {
            public_key: `${id}/upload.jpg`,
            public_thumb_key: `${id}/public_thumb_v1_${ATTEMPT}.webp`,
            variant_version: 0,
            processed_at: now,
          },
        ]) {
          const res = await admin.from('media').update(bad).eq('id', id);
          expect(res.error?.code).toBe('23514');
        }

        // Valid keys + display key publish cleanly.
        const published = await admin
          .from('media')
          .update({
            public_key: `${id}/public_v1_${ATTEMPT}.jpg`,
            public_thumb_key: `${id}/public_thumb_v1_${ATTEMPT}.webp`,
            public_display_key: `${id}/public_display_v1_${ATTEMPT}.jpg`,
            variant_version: 1,
            processed_at: now,
          })
          .eq('id', id);
        expect(published.error).toBeNull();

        // manual_blur_region rejects width or height below 0.01 and accepts 0.01 x 0.01.
        for (const badRect of [
          { width: 0.009, height: 0.05 },
          { width: 0.05, height: 0.009 },
        ]) {
          const res = await admin.from('manual_blur_region').insert({
            id: randomUUID(),
            media_id: id,
            drawn_by_user_id: a.id,
            x: 0.1,
            y: 0.1,
            ...badRect,
          });
          expect(res.error?.code).toBe('23514');
        }
        const minOk = await admin.from('manual_blur_region').insert({
          id: randomUUID(),
          media_id: id,
          drawn_by_user_id: a.id,
          x: 0.1,
          y: 0.1,
          width: 0.01,
          height: 0.01,
        });
        expect(minOk.error).toBeNull();
      });

      it('enqueues cover_process via set_event_cover, hides unprocessed covers, and clears deleted event activity dot (D-213)', async () => {
        const a = await createNamedUser('S41 Cover Admin');
        const event = await createdEvent(a.id);
        const subEventId = ((await subEvents.schedule(event.id)) ?? [])[0]!.id;
        const rawCover = `events/${event.id}/cover_${randomUUID()}.jpg`;
        const [first] = await db`
          select * from public.set_event_cover(${event.id}, ${rawCover})`;
        expect(first).toMatchObject({
          outcome: 'updated',
          cover_version: 1,
          cover_processed_at: null,
        });
        expect(first?.message_id).not.toBeNull();

        // Repeat with the same key is idempotent and sends no second message.
        const [repeat] = await db`
          select * from public.set_event_cover(${event.id}, ${rawCover})`;
        expect(repeat).toEqual({
          outcome: 'unchanged',
          cover_version: 1,
          cover_processed_at: null,
          message_id: null,
        });

        // event_settings withholds the unprocessed cover until cover_process sets cover_processed_at.
        expect((await events.settings(event.id))?.coverKey).toBeNull();
        const blurredCover = `events/${event.id}/cover_public_v1_${ATTEMPT}.jpg`;
        await admin
          .from('event')
          .update({
            cover_public_key: blurredCover,
            cover_processed_at: new Date().toISOString(),
          })
          .eq('id', event.id);
        expect((await events.settings(event.id))?.coverKey).toBe(blurredCover);

        // Published photo lights latestActivityAt while live, then becomes null on soft-delete (p6-lifecycle-02).
        const photoId = randomUUID();
        const now = new Date().toISOString();
        expect(
          (
            await admin.from('media').insert({
              id: photoId,
              event_id: event.id,
              sub_event_id: subEventId,
              uploader_user_id: a.id,
              uploader_role_at_upload: 'admin',
              captured_at: now,
              content_hash: randomBytes(32).toString('hex'),
              size_bytes: 100,
              upload_key: `${photoId}/upload.jpg`,
              upload_thumb_key: `${photoId}/upload_thumb.webp`,
              public_key: `${photoId}/upload.jpg`,
              public_thumb_key: `${photoId}/public_thumb_v1_${ATTEMPT}.webp`,
              variant_version: 1,
              uploaded_at: now,
              processed_at: now,
            })
          ).error,
        ).toBeNull();
        const liveListed = (await events.listForMember(a.id)).find((e) => e.id === event.id);
        expect(liveListed?.latestActivityAt).not.toBeNull();

        await admin.from('event').update({ deleted_at: now }).eq('id', event.id);
        const deletedListed = (await events.listForMember(a.id)).find((e) => e.id === event.id);
        expect(deletedListed?.latestActivityAt).toBeNull();
      });

      it('refuses Venue QR scans more than 5 minutes in the future while keeping no past cutoff (fu-4-03, D-213)', async () => {
        const [a, g] = await Promise.all([
          createNamedUser('S41 QR Admin'),
          createNamedUser('S41 QR Guest'),
        ]);
        const nowMs = Date.now();
        const startsAt = new Date(nowMs - 4 * 24 * HOUR).toISOString();
        const endsAt = new Date(nowMs + 2 * HOUR).toISOString();
        const event = await createdEvent(
          a.id,
          request({
            venues: [{ name: 'Hall', lat: 31.5204, lng: 74.3587 }],
            subEvents: [
              {
                name: 'Mehndi',
                startsAt,
                endsAt,
                venueIndex: 0,
                verificationRadiusM: VERIFICATION_RADIUS_DEFAULT_M,
              },
            ],
          }),
        );
        await addMember(event.id, g.id, 'guest', 'active');
        const sub = ((await subEvents.schedule(event.id)) ?? [])[0]!;
        const [venueRow] = await owner`
          select encode(qr_secret, 'hex') as secret from public.venue where id = ${sub.venue.id}`;
        const secret = venueRow?.secret as string;

        // 6 minutes in the future is refused -> Guest stays unverified.
        const makeOffer = (recordedAt: string) => {
          const mediaId = randomUUID();
          const keys = uploadKeys(mediaId);
          return {
            mediaId,
            eventId: event.id,
            subEventId: sub.id,
            userId: g.id,
            role: 'guest' as const,
            contentHash: randomBytes(32).toString('hex'),
            capturedAt: new Date(nowMs).toISOString(),
            uploadKey: keys.photo,
            uploadThumbKey: keys.thumbnail,
            qrScans: [
              {
                subEventId: sub.id,
                venueId: sub.venue.id,
                secret,
                recordedAt,
              },
            ],
          };
        };
        const futureScan = await media.start(
          makeOffer(new Date(nowMs + 6 * 60_000).toISOString()),
          UPLOAD_LIMITS,
        );
        expect(futureScan).toEqual({ outcome: 'unverified' });

        // 3 days in the past (offline guest) succeeds with no past cutoff.
        const pastScan = await media.start(
          makeOffer(new Date(nowMs - 3 * 24 * HOUR).toISOString()),
          UPLOAD_LIMITS,
        );
        expect(pastScan.outcome).toBe('created');
      });

      it('serializes concurrent last-reference deletes and activation-vs-delete races under row locks (p5-detect-03, invariant 8)', async () => {
        const [a, g1, g2] = await Promise.all([
          createNamedUser('S41 Race Admin'),
          createNamedUser('S41 Race Guest 1'),
          createNamedUser('S41 Race Guest 2'),
        ]);
        const event = await createdEvent(a.id);
        await Promise.all([
          addMember(event.id, g1.id, 'guest', 'active'),
          addMember(event.id, g2.id, 'guest', 'active'),
        ]);

        // Helper to seed an accepted reference for user in event.
        const seedAcceptedRef = async (userId: string) => {
          const refId = randomUUID();
          const key = `users/${userId}/events/${event.id}/reference_${refId}.jpg`;
          const added = await references.add(refId, event.id, userId, key);
          expect(added).toBe('added');
          const embedding = `[${[1, ...Array<number>(511).fill(0)].join(',')}]`;
          await owner`
            update public.face_reference
            set status = 'accepted', embedding = ${embedding}::extensions.vector
            where id = ${refId}`;
          return refId;
        };

        // Case 1: Two simultaneous deletes of the last two accepted references while DNP is active.
        const [r1, r2] = await Promise.all([seedAcceptedRef(g1.id), seedAcceptedRef(g1.id)]);
        expect((await events.activateDoNotPublish(event.id, g1.id)).outcome).toBe('activated');

        const sqlA = createSql(project.apiDatabaseUrl);
        const sqlB = createSql(project.apiDatabaseUrl);
        try {
          const [del1, del2] = await Promise.all([
            createReferenceStore(sqlA).remove(r1, event.id, g1.id),
            createReferenceStore(sqlB).remove(r2, event.id, g1.id),
          ]);
          const outcomes = [del1.outcome, del2.outcome].sort();
          expect(outcomes).toEqual(['last_accepted_reference', 'removed']);
          const left = await references.list(event.id, g1.id);
          expect(left.filter((r) => r.status === 'accepted')).toHaveLength(1);

          // Case 2: Activation racing deletion of the sole accepted reference.
          const soleRef = await seedAcceptedRef(g2.id);
          const [actRes, delRes] = await Promise.all([
            createEventStore(sqlA).activateDoNotPublish(event.id, g2.id),
            createReferenceStore(sqlB).remove(soleRef, event.id, g2.id),
          ]);
          const [memberRow] = await owner`
            select dnp_activated_at from public.membership
            where event_id = ${event.id} and user_id = ${g2.id}`;
          const remaining = (await references.list(event.id, g2.id)).filter(
            (r) => r.status === 'accepted',
          );
          if (memberRow?.dnp_activated_at !== null) {
            // Activation won first -> delete MUST have been refused, keeping the accepted reference.
            expect(actRes.outcome).toBe('activated');
            expect(delRes.outcome).toBe('last_accepted_reference');
            expect(remaining).toHaveLength(1);
          } else {
            // Delete won first -> activation MUST have been refused with no_accepted_reference.
            expect(delRes.outcome).toBe('removed');
            expect(actRes.outcome).toBe('no_accepted_reference');
            expect(remaining).toHaveLength(0);
          }
        } finally {
          await Promise.all([sqlA.end(), sqlB.end()]);
        }
      }, 60_000);

      it('retention helpers hard-delete expired events only and keep active and in-window events (Q19, D-213)', async () => {
        const a = await createNamedUser('S41 Retention Admin');
        const [activeEv, inWindowEv, expiredEv] = await Promise.all([
          createdEvent(a.id),
          createdEvent(a.id),
          createdEvent(a.id),
        ]);
        const nowMs = Date.now();
        await admin
          .from('event')
          .update({ deleted_at: new Date(nowMs - (14 * 24 - 1) * HOUR).toISOString() })
          .eq('id', inWindowEv.id);
        await admin
          .from('event')
          .update({ deleted_at: new Date(nowMs - (14 * 24 + 1) * HOUR).toISOString() })
          .eq('id', expiredEv.id);

        const expiredRows = await db`
          select id from public.expired_deleted_events()
          where id = any(${[activeEv.id, inWindowEv.id, expiredEv.id]}::uuid[])`;
        expect(expiredRows.map((r) => String(r.id))).toEqual([expiredEv.id]);

        const [delActive] = await db`select public.delete_expired_event(${activeEv.id}) as deleted`;
        const [delWindow] =
          await db`select public.delete_expired_event(${inWindowEv.id}) as deleted`;
        const [delExpired] =
          await db`select public.delete_expired_event(${expiredEv.id}) as deleted`;
        expect(delActive?.deleted).toBe(false);
        expect(delWindow?.deleted).toBe(false);
        expect(delExpired?.deleted).toBe(true);

        const surviving = await owner`
          select id from public.event
          where id = any(${[activeEv.id, inWindowEv.id, expiredEv.id]}::uuid[])`;
        expect(surviving.map((r) => String(r.id)).sort()).toEqual(
          [activeEv.id, inWindowEv.id].sort(),
        );
      });
    });
  });
}
