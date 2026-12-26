// Shared Supabase/Postgres harness for the RLS and SQL integration suites (D-73, D-164, D-213).
import { randomUUID } from 'node:crypto';

import { afterAll, expect, it as jestIt } from '@jest/globals';
import { pino } from 'pino';

import { VERIFICATION_RADIUS_DEFAULT_M } from '@momentlens/shared-types';
import type { CreateEventRequest, SubEventInput } from '@momentlens/shared-types';

import { createSql } from '../../../src/db/sql';
import { createServerClient } from '../../../src/db/supabase';
import { createEventStore } from '../../../src/services/events';
import { claimsOf, sqlClient } from '../../support/sql-client';

export const it = jestIt.concurrent;
export const itNeedsRealtime = process.env.RLS_LOCAL_DB === '1' ? jestIt.concurrent.skip : it;
export const AUTH_CONCURRENCY = 4;

export function limitAuthRequests() {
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

export const SETTINGS = [
  'SUPABASE_URL',
  'SUPABASE_PUBLISHABLE_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'API_DATABASE_URL',
  'DATABASE_URL',
] as const;

export interface RlsProject {
  url: string;
  publishableKey: string;
  serviceRoleKey: string;
  apiDatabaseUrl: string;
  ownerDatabaseUrl: string;
}

export function projectFromEnv(): RlsProject | null {
  const [url, publishableKey, serviceRoleKey, apiDatabaseUrl, ownerDatabaseUrl] = SETTINGS.map(
    (name) => process.env[name],
  );
  return url && publishableKey && serviceRoleKey && apiDatabaseUrl && ownerDatabaseUrl
    ? { url, publishableKey, serviceRoleKey, apiDatabaseUrl, ownerDatabaseUrl }
    : null;
}

export function createRlsHarness(project: RlsProject) {
  const silent = pino({ level: 'silent' });
  const db = createSql(project.apiDatabaseUrl);
  const owner = createSql(project.ownerDatabaseUrl);
  const admin = {
    ...sqlClient(db, { role: 'service_role' }),
    auth: createServerClient(project.url, project.serviceRoleKey).auth,
  };
  const anon = sqlClient(owner, { role: 'anon' });
  const created: string[] = [];
  const authRequest = limitAuthRequests();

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

  const signedInClient = async (user: { email: string; password: string }) => {
    const session = await createServerClient(
      project.url,
      project.publishableKey,
    ).auth.signInWithPassword({ email: user.email, password: user.password });
    expect(session.error).toBeNull();
    const accessToken = session.data.session?.access_token ?? '';
    return sqlClient(owner, { role: 'authenticated', claims: claimsOf(accessToken) });
  };

  return {
    project,
    silent,
    db,
    owner,
    admin,
    anon,
    created,
    authRequest,
    newEmail,
    createUser,
    createNamedUser,
    signedInClient,
  };
}

export type RlsHarness = ReturnType<typeof createRlsHarness>;

export function createEventHarness(ctx: RlsHarness) {
  const store = createEventStore(ctx.db);
  const events: string[] = [];
  const HOUR = 60 * 60 * 1000;
  const daysAgo = (days: number, beforeMs: number) =>
    new Date(Date.now() - days * 24 * HOUR - beforeMs).toISOString();
  const T0 = Date.parse('2026-12-10T14:00:00.000Z');
  const iso = (ms: number) => new Date(ms).toISOString();

  afterAll(async () => {
    if (events.length > 0) {
      const { error } = await ctx.admin.from('event').delete().in('id', events);
      if (error) {
        throw new Error(`Could not delete the test events: ${error.message}`);
      }
    }
  });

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
    const result = await ctx.admin.from('event').select('id').eq('create_request_id', requestId);
    expect(result.error).toBeNull();
    return result.data ?? [];
  }

  async function addMember(eventId: string, userId: string, role: string, status: string) {
    const result = await ctx.admin
      .from('membership')
      .insert({ event_id: eventId, user_id: userId, role, status });
    expect(result.error).toBeNull();
  }

  return {
    ...ctx,
    store,
    events,
    HOUR,
    daysAgo,
    T0,
    iso,
    subEvent,
    request,
    create,
    createdEvent,
    eventsWithRequestId,
    addMember,
  };
}

export type RlsEventHarness = ReturnType<typeof createEventHarness>;
